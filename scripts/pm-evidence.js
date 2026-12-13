// Read-only evidence snapshot. Never grants permission to merge or launch work.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const REPO = 'Makoto041/form-3d-studio';
const ROOT = 'repos/' + REPO;
const SHA = /^[0-9a-f]{40}$/;
const BOT = 'chatgpt-codex-connector[bot]';
const CI_STATES = ['queued', 'in_progress', 'completed', 'requested', 'waiting', 'pending'];
const CONCLUSIONS = ['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'neutral', 'action_required', 'stale', 'startup_failure'];
const THREAD_QUERY = 'query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){pageInfo{hasNextPage}nodes{isResolved}}}}}';
const safe = (v, allowed) => allowed.includes(v) ? v : 'unknown';
const validId = v => Number.isSafeInteger(v) && v > 0;
const unknown = (reason) => ({ state: 'unknown', reason });
function attempt(fn) { try { return fn(); } catch { return unknown('read_failed_or_invalid'); } }
function readArray(value) {
  if (!Array.isArray(value) || value.length >= 100) throw Error('incomplete list');
  return value;
}
export function ciEvidence(data, sha, event) {
  if (!data || !Array.isArray(data.workflow_runs) || !Number.isInteger(data.total_count)
      || data.total_count !== data.workflow_runs.length || data.total_count > 100) return unknown('incomplete_runs');
  const runs = data.workflow_runs;
  if (runs.some(r => r.head_sha !== sha || r.event !== event || r.name !== 'CI' || !validId(r.id)
      || !Number.isFinite(Date.parse(r.created_at)))) return unknown('invalid_run');
  if (!runs.length) return unknown('no_run');
  runs.sort((a,b) => Date.parse(b.created_at)-Date.parse(a.created_at) || b.id-a.id);
  const r = runs[0];
  return {state:safe(r.status, CI_STATES), conclusion:r.conclusion === null ? null : safe(r.conclusion, CONCLUSIONS), runId:r.id};
}
export function codexEvidence(comments, sha) {
  // Only the existing authenticated app's summary marker is evidence, not PR text.
  const list = readArray(comments);
  const matches = list.filter(c => c?.user?.login === BOT && c?.user?.type === 'Bot'
    && typeof c.body === 'string' && c.body.includes('<!-- codex-review-state:v1 '));
  if (matches.length !== 1 || !validId(matches[0].id)) return unknown('missing_or_ambiguous_summary');
  const marker = /<!-- codex-review-state:v1 ([^\r\n]+?) -->/g;
  const parts = [...matches[0].body.matchAll(marker)];
  if (parts.length !== 1) return unknown('ambiguous_marker');
  let review;
  try { review=JSON.parse(parts[0][1]).code_review; } catch { return unknown('invalid_marker'); }
  if (!review || review.commit_sha !== sha) return unknown('stale_or_invalid_head');
  if (review.status === 'completed') {
    if (typeof review.has_any_findings !== 'boolean' || typeof review.has_unresolved_findings !== 'boolean') return unknown('invalid_findings');
    return {state:'completed', findings:review.has_any_findings, unresolved:review.has_unresolved_findings, commentId:matches[0].id};
  }
  return {state:safe(review.status,['running','in_progress','unavailable','failed']), commentId:matches[0].id};
}
export function threadEvidence(data) {
  const t=data?.data?.repository?.pullRequest?.reviewThreads;
  if (data?.errors || t?.pageInfo?.hasNextPage !== false || !Array.isArray(t.nodes) || t.nodes.some(n=>typeof n?.isResolved !== 'boolean')) return unknown('incomplete_threads');
  return {state:'observed', unresolved:t.nodes.filter(n=>!n.isResolved).length};
}
function ciPath(sha,event) { return ROOT+'/actions/workflows/ci.yml/runs?head_sha='+sha+'&event='+event+'&per_page=100'; }
export function collectSnapshot(read, threads, now=()=>new Date().toISOString(), observe=null) {
  // observe(number, {title, branch, mergeableState, comments}) is optional and only feeds the queue; the returned snapshot is unchanged.
  const startedAt=now();
  const main=attempt(()=>{
    const x=read(ROOT+'/commits/main');
    if (!SHA.test(x?.sha)) throw Error('invalid main');
    return {sha:x.sha, ci:attempt(()=>ciEvidence(read(ciPath(x.sha,'push')),x.sha,'push'))};
  });
  const list=attempt(()=>readArray(read(ROOT+'/pulls?state=open&base=main&per_page=100')));
  if (!Array.isArray(list)) return {schema:1,startedAt,finishedAt:now(),main,pullRequests:list,decision:'PM_REQUIRED'};
  if (list.length>10 || list.some(x=>!validId(x?.number))) return {schema:1,startedAt,finishedAt:now(),main,pullRequests:unknown('list_limit_or_invalid'),decision:'PM_REQUIRED'};
  const pullRequests=list.map(({number})=>attempt(()=>{
    const p=read(ROOT+'/pulls/'+number);
    if (p?.number!==number || !SHA.test(p?.head?.sha) || !SHA.test(p?.base?.sha) || p.base.ref!=='main'
        || p.head.repo?.full_name!==REPO || typeof p.draft!=='boolean' || p.state!=='open') return {number,...unknown('changed_or_unsupported_pr')};
    const sha=p.head.sha;
    const comments=attempt(()=>readArray(read(ROOT+'/issues/'+number+'/comments?per_page=100')));
    if (observe) { try { observe(number,{...prMeta(p),comments}); } catch { /* queue-only side channel */ } }
    return {number,head:sha,base:p.base.sha,draft:p.draft,
      mergeable:p.mergeable===true?true:p.mergeable===false?false:null,
      ci:attempt(()=>ciEvidence(read(ciPath(sha,'pull_request')),sha,'pull_request')),
      codex:Array.isArray(comments)?attempt(()=>codexEvidence(comments,sha)):comments,
      threads:attempt(()=>threadEvidence(threads(number))),
      // Independent review records must be read and assessed by PM; never auto-approved.
      independentReview:'PM_REQUIRED'};
  })).map((p,i)=>({...p,number:list[i].number}));
  const endMain=attempt(()=>read(ROOT+'/commits/main').sha);
  return {schema:1,startedAt,finishedAt:now(),main,pullRequests,
    mainChangedDuringRead:typeof endMain!=='string'||endMain!==main.sha,
    decision:'PM_REQUIRED'};
}
// ---- PM queue (stage 1). Read-only cache; never an approval or a permission to merge. ----
const STATUS = ['PASS', 'FAIL', 'PENDING', 'UNKNOWN', 'NOT_APPLICABLE'];
const RISKS = ['L', 'M', 'H', 'C'];
const MERGEABLE_STATES = ['clean', 'dirty', 'unstable', 'blocked', 'behind', 'draft', 'has_hooks', 'unknown'];
const BRANCH = /^[A-Za-z0-9._/-]+$/;
const DECISIONS = ['APPROVE', 'REVISE', 'REJECT', 'HOLD'];
// Only the first non-empty line may mark a request/answer; the ID must end at a delimiter.
const HEAD_RE = /^#{1,6}\s*PM_(REQUEST|DECISION)\b[^\n]*?(FORM-[A-Z0-9-]+)(?=$|[\s:：（(])/;
const AFTER_ID_RE = /^\s*[:：]\s*([A-Z_]+)/;
const PR_KEY = /^[1-9][0-9]{0,6}$/;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export function prMeta(p) {
  return {
    // Safe to paste into a public Issue: no control/bidi characters, backticks or @.
    title: typeof p?.title === 'string' ? p.title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069`@]/g, '').slice(0, 120) : null,
    branch: typeof p?.head?.ref === 'string' && BRANCH.test(p.head.ref) ? p.head.ref : null,
    mergeableState: MERGEABLE_STATES.includes(p?.mergeable_state) ? p.mergeable_state : null
  };
}
// Only the first block is read. No block = LEGACY (older header-only format); a block that is
// broken, foreign, for another id, or lacks the required head = MALFORMED. Neither is read as structured.
function jsonBlock(body, key, id) {
  const m = body.slice(0, 20000).match(/```json\s*\n([\s\S]*?)```/);
  if (!m) return { format: 'LEGACY', o: null };
  try {
    const o = JSON.parse(m[1]);
    if (isObj(o) && o[key] === 1 && (o.id === undefined || o.id === id) && SHA.test(o.head)) return { format: 'STRUCTURED', o };
  } catch { /* falls through */ }
  return { format: 'MALFORMED', o: null };
}
// Pairs owner-authored requests with answers. Raw comment text is never returned.
export function pmPairing(comments) {
  // Scope is always stated: one page of up to 100 comments; 100 or more may be cut off, so it is not trusted.
  if (!Array.isArray(comments)) return { state: 'UNKNOWN', reason: 'comments_unavailable', scope: { commentsRead: null, pagesRead: 0, perPage: 100, truncated: 'UNKNOWN' } };
  const scope = { commentsRead: comments.length, pagesRead: 1, perPage: 100, truncated: comments.length >= 100 };
  if (scope.truncated) return { state: 'UNKNOWN', reason: 'comments_truncated', scope };
  const reqs = new Map(); const decs = new Map();
  for (const c of [...comments].filter(x => validId(x?.id)).sort((a, b) => a.id - b.id)) {
    if (c.author_association !== 'OWNER' || typeof c.body !== 'string') continue;
    const at = typeof c.created_at === 'string' && c.created_at.length <= 40 ? c.created_at : null;
    const first = (c.body.split('\n').find(l => l.trim() !== '') ?? '').trim().slice(0, 300);
    const h = first.match(HEAD_RE);
    if (!h) continue;
    const d = h[1] === 'DECISION' ? [h[0], h[2], first.slice(h.index + h[0].length).match(AFTER_ID_RE)?.[1]] : null;
    const r = h[1] === 'REQUEST' ? [h[0], h[2]] : null;
    if (d && d[2] === undefined) continue;
    if (d) {
      const { format, o: j } = jsonBlock(c.body, 'pm_decision', d[1]);
      const head = SHA.test(j?.head) ? j.head : null;
      const requestComment = validId(j?.request_comment) ? j.request_comment : null;
      const list = decs.get(d[1]) ?? []; list.push({ commentId: c.id, at, format, decision: DECISIONS.includes(d[2]) && (j?.decision === undefined || j.decision === d[2]) ? d[2] : 'UNKNOWN', head, requestComment });
      decs.set(d[1], list);
    } else if (r) {
      const { format, o: j } = jsonBlock(c.body, 'pm_request', r[1]);
      reqs.set(r[1], { id: r[1], commentId: c.id, at, format, head: SHA.test(j?.head) ? j.head : null,
        type: typeof j?.type === 'string' && /^[a-z_]{1,40}$/.test(j.type) ? j.type : null, pr: validId(j?.pr) ? j.pr : null });
    }
  }
  const requests = [...reqs.values()].sort((a, b) => a.commentId - b.commentId).map(q => {
    // Only answers written after this very request count; an answer to an earlier request with the same id never does.
    const later = (decs.get(q.id) ?? []).filter(x => x.commentId > q.commentId);
    const last = later[later.length - 1];
    // A decision that names a different request comment does not answer this one (flagged, not hidden).
    const matched = !!last && (last.requestComment === null || last.requestComment === q.commentId);
    return { ...q, decision: matched ? { ...last, mapping: last.requestComment === null ? 'BY_ORDER' : 'EXPLICIT' } : null, misdirectedAnswer: !!last && !matched };
  });
  return { state: 'OBSERVED', requests, scope };
}
// CURRENT only when the answer names exactly the PR's present head.
export function decisionValidity(request, headSha) {
  const h = request?.decision?.head;
  if (!SHA.test(h) || !SHA.test(headSha)) return 'UNKNOWN';
  return h === headSha ? 'CURRENT' : 'STALE';
}
// Request head vs the PR's present head. A request for an older head must be re-issued.
export function requestValidity(request, headSha) {
  if (!SHA.test(request?.head) || !SHA.test(headSha)) return 'UNKNOWN';
  return request.head === headSha ? 'CURRENT' : 'STALE';
}
// Request, answer and present head must all agree. NONE = unanswered; MISMATCH = the answer names the
// present head but its request does not: never an approval of the current request.
export function judgementValidity(request, headSha) {
  const d = request?.decision;
  if (!d) return 'NONE';
  if (!SHA.test(d.head) || !SHA.test(headSha)) return 'UNKNOWN';
  if (d.head !== headSha) return 'STALE';
  const r = requestValidity(request, headSha);
  return r === 'CURRENT' ? 'CURRENT' : r === 'STALE' ? 'MISMATCH' : 'UNKNOWN';
}
export const ciStatus = c => !c || c.state === 'unknown' ? 'UNKNOWN' : c.state !== 'completed' ? 'PENDING' : c.conclusion === 'success' ? 'PASS' : 'FAIL';
export const codexStatus = c => !c || c.state === 'unknown' ? 'UNKNOWN' : c.state === 'completed' ? (c.unresolved === true ? 'FAIL' : c.unresolved === false ? 'PASS' : 'UNKNOWN') : ['running', 'in_progress'].includes(c.state) ? 'PENDING' : 'UNKNOWN';
export const threadStatus = t => t?.state === 'observed' && Number.isInteger(t.unresolved) ? t.unresolved : 'UNKNOWN';
export const conflictStatus = m => m === true ? 'PASS' : m === false ? 'FAIL' : 'UNKNOWN';

// Overlay = hand-written claims by the implementer. Bad parts are dropped and counted, never thrown.
export function validateOverlay(value) {
  let issues = 0;
  const bad = () => { issues++; return undefined; };
  const str = v => typeof v === 'string' && v.length <= 300 ? v : bad();
  const state = v => STATUS.includes(v) ? v : (bad(), 'UNKNOWN');
  const strList = v => Array.isArray(v) && v.length <= 30 ? v.map(str).filter(x => x !== undefined) : (bad(), []);
  const pick = (o, keys) => { for (const k of Object.keys(o)) if (!keys.includes(k)) issues++; return o; };
  const sub = (v, keys, f) => isObj(v) ? f(pick(v, keys)) : bad();
  const out = {};
  if (!isObj(value)) { return { overlay: out, overlayIssues: value === undefined || value === null ? 0 : 1 }; }
  pick(value, ['ownerStop', 'prs', 'otherRequests', 'pipeline', 'ownerActions']);
  if ('ownerStop' in value) out.ownerStop = sub(value.ownerStop, ['state', 'note'], o => ({
    state: ['OBSERVED', 'NOT_OBSERVED', 'UNKNOWN'].includes(o.state) ? o.state : (bad(), 'UNKNOWN'), note: 'note' in o ? str(o.note) ?? null : null }));
  if ('prs' in value) out.prs = sub(value.prs, Object.keys(value.prs ?? {}).filter(k => PR_KEY.test(k)), prs => {
    const r = Object.create(null);
    for (const [k, p] of Object.entries(prs).filter(([k]) => PR_KEY.test(k)).slice(0, 30)) {
      r[k] = sub(p, ['risk', 'riskBasis', 'independentReview', 'uxReview', 'dependsOn', 'next', 'blocked'], o => {
        const e = {};
        if ('risk' in o) { e.risk = RISKS.includes(o.risk) ? o.risk : (bad(), 'UNKNOWN'); }
        if ('riskBasis' in o) e.riskBasis = str(o.riskBasis) ?? null;
        if ('independentReview' in o) e.independentReview = sub(o.independentReview, ['state', 'evidence', 'head'], x => ({
          state: state(x.state), evidence: 'evidence' in x ? str(x.evidence) ?? null : null, head: SHA.test(x.head) ? x.head : ('head' in x ? (bad(), null) : null) }));
        if ('uxReview' in o) e.uxReview = sub(o.uxReview, ['state'], x => ({ state: state(x.state) }));
        if ('dependsOn' in o) e.dependsOn = strList(o.dependsOn);
        if ('next' in o) e.next = sub(o.next, ['actor', 'action'], x => ({ actor: str(x.actor) ?? 'UNKNOWN', action: 'action' in x ? str(x.action) ?? null : null }));
        if ('blocked' in o) e.blocked = o.blocked === null ? null : sub(o.blocked, ['reason', 'resume'], x => ({ reason: str(x.reason) ?? null, resume: str(x.resume) ?? null }));
        return e;
      }) ?? {};
    }
    return r;
  }) ?? {};
  const list = (v, keys, f) => Array.isArray(v) && v.length <= 30 ? v.map(x => sub(x, keys, f)).filter(x => x !== undefined) : (bad(), []);
  if ('otherRequests' in value) out.otherRequests = list(value.otherRequests, ['id', 'what', 'state'], o => ({ id: str(o.id) ?? null, what: str(o.what) ?? null, state: state(o.state) }));
  if ('pipeline' in value) out.pipeline = list(value.pipeline, ['order', 'name', 'risk', 'riskBasis', 'state', 'dependsOn'], o => {
    const e = { order: Number.isInteger(o.order) && o.order >= 0 && o.order <= 1000 ? o.order : (bad(), null), name: str(o.name) ?? null,
      risk: RISKS.includes(o.risk) ? o.risk : (bad(), 'UNKNOWN'), state: str(o.state) ?? null, dependsOn: 'dependsOn' in o ? strList(o.dependsOn) : [] };
    if ('riskBasis' in o) e.riskBasis = str(o.riskBasis) ?? null;
    return e;
  });
  if ('ownerActions' in value) out.ownerActions = list(value.ownerActions, ['issue', 'what', 'state'], o => ({
    issue: validId(o.issue) ? o.issue : (bad(), null), what: str(o.what) ?? null, state: state(o.state) }));
  return { overlay: out, overlayIssues: issues };
}

const AUTHORITY = 'CACHE_ONLY — 承認や権限の正本ではない。統合の前に、最新の main・対象 head・必須条件を必ず取り直す。mergeCandidate は機械的に分かる条件がそろったという印で、統合の許可ではない。mergeCandidate が true でも、独立レビューは機械では確かめられず（gate は CLAIMED）、PM が実物で確かめる。overlay 由来の項目は実装者側の主張（claimed）であり、独立した証拠ではない';
const CLAIMED = ['risk', 'riskBasis', 'independentReview', 'uxReview', 'dependsOn', 'next', 'blocked'];
function decisionGate(pm, number) {
  if (pm?.state !== 'OBSERVED' || !pm.requests.length) return 'UNKNOWN';
  const q = pm.requests[pm.requests.length - 1];
  if (!q.decision) return q.requestValidity === 'STALE' ? 'STALE' : q.requestValidity === 'UNKNOWN' ? 'UNKNOWN' : 'PENDING';
  if (q.decision.decision === 'UNKNOWN') return 'UNKNOWN';
  // An answer for an older head (or an unmatched request) is re-check material even when it is not an approval.
  if (q.judgement === 'STALE' || q.judgement === 'MISMATCH') return 'STALE';
  if (q.decision.decision !== 'APPROVE') return 'FAIL';
  // The approved request must be a merge request for this very PR (legacy requests carry no type: UNKNOWN).
  if (q.type === null || q.type === undefined || q.pr === null || q.pr === undefined) return 'UNKNOWN';
  if (q.type !== 'merge' || q.pr !== number) return 'FAIL';
  return q.judgement === 'CURRENT' ? 'PASS' : 'UNKNOWN';
}
// What must be (re)done about PM requests. Unanswered, stale or unverifiable ones are all targets.
function pmAttention(pm) {
  if (pm.state !== 'OBSERVED') return null;
  const open = pm.requests.find(q => !q.decision);
  if (open) return open.requestValidity === 'STALE'
    ? { kind: 'RE_REQUEST', id: open.id, commentId: open.commentId, reason: 'request_head_not_current' }
    : { kind: 'ANSWER', id: open.id, commentId: open.commentId, reason: open.requestValidity === 'UNKNOWN' ? 'request_head_unknown' : 'unanswered' };
  const last = pm.requests[pm.requests.length - 1];
  if (last && (last.judgement === 'STALE' || last.judgement === 'MISMATCH')) return { kind: 'RE_REQUEST', id: last.id, commentId: last.commentId, reason: last.judgement === 'STALE' ? 'decision_head_not_current' : 'request_decision_head_mismatch' };
  if (last && last.judgement === 'UNKNOWN') return { kind: 'RECHECK', id: last.id, commentId: last.commentId, reason: 'validity_unknown' };
  return null;
}
function pmNext(a) {
  if (!a) return null;
  const t = a.id + '（コメント ' + a.commentId + '）';
  return a.kind === 'ANSWER' ? { actor: 'PM', action: a.id + ' に回答（コメント ' + a.commentId + '）' }
    : a.kind === 'RE_REQUEST' ? { actor: 'REQUESTER', action: t + 'は現在の head に対して有効でない。現在 head で再依頼し、PM が再判断する' }
    : { actor: 'PM', action: t + 'の判断が現在 head に有効か不明。現在 head で再確認する' };
}
// Required conditions that are not confirmed (unknown, pending, stale or only claimed): listed, never dropped.
function unconfirmedGates(g) {
  const names = ['ci', 'codex', 'threads', 'conflict', 'mainCi', 'independentReview', 'decisionCurrent'];
  return names.filter(k => k === 'independentReview' ? g[k] !== 'CLAIMED' : !['PASS', 'FAIL'].includes(g[k]));
}
// Pure: snapshot (collectSnapshot result) + claims -> queue. All facts come from the snapshot only.
export function buildQueue(snapshot, { overlay = null, pairings = {}, bridge = null, meta = {}, now = () => new Date().toISOString(), extraOverlayIssues = 0 } = {}) {
  const v = validateOverlay(overlay);
  const ov = v.overlay;
  // The hand-written overlay may be absent or broken: say so, never read it as "nothing to report".
  const overlayState = overlay === null || overlay === undefined ? (extraOverlayIssues > 0 ? 'INVALID' : 'MISSING')
    : !isObj(overlay) ? 'INVALID' : v.overlayIssues + extraOverlayIssues > 0 ? 'PARTIAL' : 'OBSERVED';
  const main = snapshot?.main;
  const mainCi = ciStatus(main?.ci);
  const prs = Array.isArray(snapshot?.pullRequests) ? snapshot.pullRequests.map(p => {
    const o = ov.prs?.[p.number] ?? {};
    const hasOverlay = ov.prs?.[p.number] !== undefined;
    const m = meta[p.number] ?? {};
    const head = SHA.test(p.head) ? p.head : null;
    const pm0 = pairings[p.number] ?? { state: 'UNKNOWN' };
    const pm = pm0.state === 'OBSERVED'
      ? { state: 'OBSERVED', scope: pm0.scope ?? null, requests: pm0.requests.map(q => ({ ...q, requestValidity: requestValidity(q, head),
          decision: q.decision ? { ...q.decision, validity: decisionValidity(q, head) } : null, judgement: judgementValidity(q, head) })) }
      : { state: 'UNKNOWN', reason: pm0.reason ?? 'not_collected', scope: pm0.scope ?? { commentsRead: null, pagesRead: 0, perPage: 100, truncated: 'UNKNOWN' } };
    pm.attention = pmAttention(pm);
    const computedNext = pmNext(pm.attention);
    let ir = o.independentReview ?? { state: 'UNKNOWN' };
    if (['PASS', 'FAIL', 'PENDING'].includes(ir.state) && (head === null || ir.head !== head)) ir = { ...ir, state: 'UNKNOWN', ...(ir.head ? { staleHead: true } : { headMissing: true }) };
    const ci = ciStatus(p.ci); const codex = codexStatus(p.codex); const threads = threadStatus(p.threads); const conflict = conflictStatus(p.mergeable);
    const gates = { ci, codex, threads: threads === 0 ? 'PASS' : threads === 'UNKNOWN' ? 'UNKNOWN' : 'FAIL', conflict, mainCi,
      notDraft: p.draft === false ? 'PASS' : p.draft === true ? 'FAIL' : 'UNKNOWN', // An overlay PASS is only a claim; it can never be a machine PASS.
      independentReview: ir.state === 'PASS' ? 'CLAIMED' : ir.state, decisionCurrent: decisionGate(pm, p.number) };
    const blockers = [];
    if (ov.ownerStop?.state !== 'NOT_OBSERVED') blockers.push('owner_stop');
    if (snapshot?.mainChangedDuringRead !== false) blockers.push('main_changed');
    if (o.risk === 'H' || o.risk === 'C') blockers.push('risk_high'); else if (!RISKS.includes(o.risk)) blockers.push('risk_unknown');
    if (o.uxReview?.state === 'FAIL') blockers.push('ux_fail');
    if (o.blocked) blockers.push('blocked');
    if (o.dependsOn?.length) blockers.push('depends');
    return {
      number: p.number, title: m.title ?? null, branch: m.branch ?? null, head, base: SHA.test(p.base) ? p.base : null, draft: typeof p.draft === 'boolean' ? p.draft : null,
      conflict, mergeableState: m.mergeableState ?? null, risk: o.risk ?? 'UNKNOWN', riskBasis: o.riskBasis ?? null,
      ci, ciRunId: p.ci?.runId ?? null, codex, codexCommentId: p.codex?.commentId ?? null, unresolvedThreads: threads,
      independentReview: ir, uxReview: o.uxReview ?? { state: 'UNKNOWN' }, dependsOn: o.dependsOn ?? 'UNKNOWN', pm,
      overlay: hasOverlay ? 'OBSERVED' : 'MISSING',
      // A computed "PM must answer" is never replaced by the implementer's claim.
      next: computedNext ?? o.next ?? { actor: 'UNKNOWN', action: null },
      ...(computedNext && o.next ? { claimedNext: o.next } : {}),
      blocked: o.blocked !== undefined ? o.blocked : 'UNKNOWN',
      claimed: CLAIMED.filter(k => k in o), overlayMissing: CLAIMED.filter(k => o[k] === undefined),
      gates, unconfirmed: unconfirmedGates(gates), candidateBlockers: blockers,
      // Never a permission to merge; independentReview is CLAIMED (unverifiable by machine) and PM checks it.
      mergeCandidate: blockers.length === 0 && gates.independentReview === 'CLAIMED' && Object.entries(gates).every(([k, x]) => k === 'independentReview' || x === 'PASS')
    };
  }) : 'UNKNOWN';
  return {
    schema: 'form-pm-queue/1', generatedAt: snapshot?.finishedAt ?? now(), generator: 'pm-evidence.js --queue (stage 1: collectSnapshot + overlay)', authority: AUTHORITY,
    main: { sha: SHA.test(main?.sha) ? main.sha : null, ci: mainCi, ciRunId: main?.ci?.runId ?? null, changedDuringRead: typeof snapshot?.mainChangedDuringRead === 'boolean' ? snapshot.mainChangedDuringRead : null },
    bridge: bridge ?? { state: 'UNKNOWN', reason: 'not_collected' },
    wip: { openClaudePrs: Array.isArray(prs) ? prs.filter(p => (p.branch ?? '').startsWith('claude/')).length : 'UNKNOWN', limit: 2 },
    ownerStop: ov.ownerStop ?? { state: 'UNKNOWN', note: null }, pullRequests: prs,
    overlay: { state: overlayState, issues: v.overlayIssues + extraOverlayIssues },
    otherRequests: ov.otherRequests ?? 'UNKNOWN', pipeline: ov.pipeline ?? 'UNKNOWN', ownerActions: ov.ownerActions ?? 'UNKNOWN',
    overlayIssues: v.overlayIssues + extraOverlayIssues
  };
}

function api(args) {
  const raw=execFileSync('gh',['api','--hostname','github.com',...args],{
    encoding:'utf8',timeout:8000,maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe'],
    env:{...process.env,GH_DEBUG:'',GH_PROMPT_DISABLED:'1'}
  });
  return JSON.parse(raw);
}
export function run(observe=null) {
  return collectSnapshot(
    path=>api(['--method','GET',path]),
    number=>api(['graphql','-f','query='+THREAD_QUERY,'-F','owner=Makoto041','-F','repo=form-3d-studio','-F','number='+number]),
    undefined, observe
  );
}
export function runQueue(overlayPath, overlayArgMissing=false) {
  let overlay=null, extra=overlayArgMissing?1:0;
  if (overlayPath!==undefined) {
    try { overlay=JSON.parse(readFileSync(overlayPath,'utf8')); } catch { extra=1; }
  }
  const meta={}, pairings={};
  const snapshot=run((number,info)=>{ const {comments,...m}=info; meta[number]=m; pairings[number]=pmPairing(comments); });
  return buildQueue(snapshot,{overlay,pairings,meta,extraOverlayIssues:extra});
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  // No raw comments, tokens, arbitrary user input, or API errors are printed.
  const args=process.argv.slice(2), oi=args.indexOf('--overlay');
  const pathArg=oi>=0?args[oi+1]:undefined, missing=oi>=0&&(pathArg===undefined||pathArg.startsWith('--'));
  const out=args.includes('--queue')?runQueue(missing?undefined:pathArg,missing):run();
  process.stdout.write(JSON.stringify(out,null,2)+'\n');
}
