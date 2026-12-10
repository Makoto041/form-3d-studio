// Read-only evidence snapshot. Never grants permission to merge or launch work.
import { execFileSync } from 'node:child_process';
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
export function collectSnapshot(read, threads, now=()=>new Date().toISOString()) {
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
function api(args) {
  const raw=execFileSync('gh',['api','--hostname','github.com',...args],{
    encoding:'utf8',timeout:8000,maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe'],
    env:{...process.env,GH_DEBUG:'',GH_PROMPT_DISABLED:'1'}
  });
  return JSON.parse(raw);
}
export function run() {
  return collectSnapshot(
    path=>api(['--method','GET',path]),
    number=>api(['graphql','-f','query='+THREAD_QUERY,'-F','owner=Makoto041','-F','repo=form-3d-studio','-F','number='+number])
  );
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  // No raw comments, tokens, arbitrary user input, or API errors are printed.
  process.stdout.write(JSON.stringify(run(),null,2)+'\n');
}
