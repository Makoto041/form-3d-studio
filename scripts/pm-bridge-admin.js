#!/usr/bin/env node
// PM 連携の管理コマンド。ロックの状態を見る（status）・初回作成（init）・止まったロックを本人が解く（unlock）・読めなくなったロックを戻す（reset-unreadable）。
// ロックを書き換える操作はここだけ。自動起動のセッションが使う pm-bridge.js には、解除も初回作成も無い。
// 本人が、claude.ai のタスクの実行履歴で旧セッションの停止を確かめたうえで、Claude Code の対話セッションから使う。
//
//   node scripts/pm-bridge-admin.js status
//   node scripts/pm-bridge-admin.js init --confirm --confirm-stopped [--abandon <着手 ID>]...
//   node scripts/pm-bridge-admin.js unlock --claim <32 文字の 16 進> --issue <n> --attempt <n> --confirm-stopped
//   node scripts/pm-bridge-admin.js reset-unreadable --sha <先頭の完全な sha> --confirm-stopped
//
// 書き込む操作は、環境変数 PM_BRIDGE_AUTOMATION が空でなければ（自動起動用の環境の印）拒否する。
// 記録の正本はロックのブランチの履歴（free のコミットに by=manual・releasedClaim・issue・attempt・at）。Issue のコメントは監査の補助。
import { fileURLToPath } from 'node:url';
import {
  CLAIM_RE, FUTURE_SKEW_MS, createGh, createGitLockStore, fetchComments, loadConfig, makeMarker, readMarkers,
} from './pm-bridge.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HISTORY_DAYS = 30;
const HISTORY_LIMIT = 20;
const SHA_RE = /^[0-9a-f]{40}$/;
const ORPHAN_SCAN_ISSUES = 50;

export function createAdmin({
  gh = createGh(), now = () => Date.now(), config = loadConfig(), lockStore, env = process.env, warn = (m) => console.error(m),
} = {}) {
  const store = lockStore ?? createGitLockStore({ cwd: ROOT, branch: config.lock.branch });
  const minutesSince = (at) => Math.round((now() - Date.parse(at)) / 60000);
  const brief = (s) => (s.state === 'held'
    ? { state: 'held', issue: s.issue, attempt: s.attempt, claim: s.claim, at: s.at }
    : { state: 'free', at: s.at, by: s.by ?? null, releasedClaim: s.releasedClaim ?? null, issue: s.issue ?? null, attempt: s.attempt ?? null });

  const automation = () => typeof env.PM_BRIDGE_AUTOMATION === 'string' && env.PM_BRIDGE_AUTOMATION !== '';
  const refuse = (reason, extra = {}) => ({ ok: false, action: 'refused', reason, ...extra });

  // 読み取りだけ。
  async function status() {
    const { sha, state, text } = await store.read();
    const history = (await store.history(new Date(now() - HISTORY_DAYS * 24 * 3600 * 1000).toISOString())).slice(0, HISTORY_LIMIT).map(brief);
    if (sha === null) return { ok: true, action: 'status', lock: { state: 'missing' }, history };
    if (!state) return { ok: true, action: 'status', lock: { state: 'unreadable', sha, message: String(text ?? '').slice(0, 200) }, history };
    return { ok: true, action: 'status', lock: { ...brief(state), sha, ageMinutes: minutesSince(state.at) }, history };
  }

  // 直近に更新された Issue（state=all・更新の新しい順・最大 50 件。題名やラベルでは絞らない）から、
  // 「許可された作者の claim の印があり、同じ claim の result も unlock も無い」着手（孤立した着手）を集める。
  async function findOrphans() {
    const issues = await gh('GET', `repos/${config.repo}/issues?state=all&sort=updated&direction=desc&per_page=100`);
    if (!Array.isArray(issues)) throw new Error('Issue の一覧を読めません。');
    const orphans = [];
    // 一覧には PR も入るので除き、Issue だけで数える（PR が枠を埋めて、孤立した着手が見えなくなるのを減らす）
    for (const i of issues.filter((x) => !x.pull_request).slice(0, ORPHAN_SCAN_ISSUES)) {
      const cs = await fetchComments(gh, config, i.number);
      const markers = readMarkers(cs, config);
      const closed = new Set(markers.filter((m) => m.kind === 'result' || m.kind === 'unlock').map((m) => m.claim));
      for (const m of markers) {
        if (m.kind === 'claim' && !closed.has(m.claim)) orphans.push({ issue: i.number, attempt: m.attempt, claim: m.claim, at: new Date(m.at).toISOString() });
      }
    }
    return orphans;
  }

  // ブランチが無いときだけ、初回の free を作る。ブランチが消えたあとの再作成は、動いているかもしれない着手を
  // 「無かったこと」にしかねないので、孤立した着手が 1 件でもあれば、本人が全件を --abandon で明示するまで作らない。
  async function init({ confirm, confirmStopped, abandon = [] }) {
    if (automation()) return refuse('automation_session');
    const problems = [];
    if (!confirm) problems.push('--confirm を付けてください。');
    if (!confirmStopped) problems.push('旧セッションが止まったことを確かめたうえで --confirm-stopped を付けてください。');
    if (!Array.isArray(abandon) || abandon.some((c) => typeof c !== 'string' || !CLAIM_RE.test(c))) problems.push('--abandon には着手 ID（32 文字の小文字 16 進）を指定してください。');
    if (problems.length) return refuse('invalid_arguments', { problems });
    const { sha } = await store.read();
    if (sha !== null) return { ok: true, action: 'not_needed' };
    let orphans;
    try { orphans = await findOrphans(); } catch (e) { return refuse('issues_unreadable', { message: String(e.message).split('\n')[0] }); }
    if (orphans.some((o) => !abandon.includes(o.claim))) return refuse('orphan_claims', { orphans });
    // 監査コメントを先に書く（失敗したらブランチは作らない）。状態には放棄した着手の記録を入れない。
    const at = new Date(now()).toISOString();
    for (const o of orphans) {
      await gh('POST', `repos/${config.repo}/issues/${o.issue}/comments`, {
        body: `${makeMarker('unlock', { attempt: o.attempt, claim: o.claim, status: 'manual' })}\n実行ロックのブランチが消えたあとの再作成にあたり、この着手を放棄として扱います（監査の記録）。\n\n`
          + `- 時刻: ${at}\n- 着手 ID: \`${o.claim}\`\n- Issue: #${o.issue}\n- 試行: ${o.attempt}\n\n本人が旧セッションの停止を確かめたうえで、対話セッションから行いました。`,
      });
    }
    const r = await store.cas(null, { v: 1, state: 'free', at, by: 'manual' });
    return r.ok ? { ok: true, action: 'initialized', sha: r.sha, abandoned: orphans.map((o) => o.claim) } : { ok: false, action: 'lost_race' };
  }

  async function unlock({ claim, issue, attempt, confirmStopped }) {
    if (automation()) return refuse('automation_session');
    const problems = [];
    if (typeof claim !== 'string' || !CLAIM_RE.test(claim)) problems.push('--claim に着手 ID（32 文字の小文字 16 進）を指定してください。');
    if (!Number.isInteger(issue) || issue <= 0) problems.push('--issue に正の整数を指定してください。');
    if (!Number.isInteger(attempt) || attempt <= 0) problems.push('--attempt に正の整数を指定してください。');
    if (!confirmStopped) problems.push('旧セッションが止まったことを確かめたうえで --confirm-stopped を付けてください。');
    if (problems.length) return refuse('invalid_arguments', { problems });

    const { sha, state } = await store.read();
    if (sha === null) return refuse('lock_missing');
    if (!state) return refuse('lock_unreadable');
    if (state.state === 'free') return { ok: true, action: 'not_needed' };
    if (state.claim !== claim || state.issue !== issue || state.attempt !== attempt) return refuse('mismatch', { current: brief(state) });

    // 着手の直後（猶予の間）は、まだ動いている可能性が高いので解除しない。時計が少し進んだセッションのロック（5 分以内の未来。next は busy と見る）も同じ。
    // それを超えて未来のロックは拒否しない（承認待ちからの復帰手段）。
    const ageMs = now() - Date.parse(state.at);
    const graceMs = config.limits.claimGraceMinutes * 60 * 1000;
    if (ageMs >= -FUTURE_SKEW_MS && ageMs <= graceMs) return refuse('too_recent', { minutesLeft: Math.ceil((graceMs - ageMs) / 60000), current: brief(state) });
    const at = new Date(now()).toISOString();
    const r = await store.cas(sha, { v: 1, state: 'free', at, releasedClaim: claim, issue, attempt, by: 'manual' });
    if (!r.ok) return { ok: false, action: 'lost_race' };
    try {
      await gh('POST', `repos/${config.repo}/issues/${issue}/comments`, {
        body: `${makeMarker('unlock', { attempt, claim, status: 'manual' })}\n実行ロックを解除しました（監査の記録）。\n\n`
          + `- 解除した時刻: ${at}\n- 着手 ID: \`${claim}\`\n- Issue: #${issue}\n- 試行: ${attempt}\n\n本人が対話セッションから解除しました。`,
      });
    } catch (e) {
      warn(`監査コメントを投稿できませんでした（解除は成立しています。ロックのブランチの履歴が正本です）: ${e.message}`);
    }
    return { ok: true, action: 'unlocked', issue, attempt, claim, sha: r.sha };
  }

  // 先頭が「読めない状態」で、sha が完全一致するときだけ、その子として free を push する（監査はコミットの親で追える）。
  async function resetUnreadable({ sha: want, confirmStopped }) {
    if (automation()) return refuse('automation_session');
    const problems = [];
    if (typeof want !== 'string' || !SHA_RE.test(want)) problems.push('--sha に、status が示す先頭の完全な sha（40 文字の小文字 16 進）を指定してください。');
    if (!confirmStopped) problems.push('旧セッションが止まったことを確かめたうえで --confirm-stopped を付けてください。');
    if (problems.length) return refuse('invalid_arguments', { problems });
    const { sha, state } = await store.read();
    if (sha === null) return refuse('lock_missing');
    if (state) return refuse('readable', { current: brief(state) });
    if (sha !== want) return refuse('mismatch', { currentSha: sha });
    const r = await store.cas(sha, { v: 1, state: 'free', at: new Date(now()).toISOString(), by: 'manual' });
    return r.ok ? { ok: true, action: 'reset', sha: r.sha } : { ok: false, action: 'lost_race' };
  }

  return { status, init, unlock, resetUnreadable };
}

function option(args, name) {
  const i = args.indexOf(name);
  const v = i >= 0 ? args[i + 1] : undefined;
  return v === undefined || v.startsWith('--') ? undefined : v;
}

const USAGE = '使い方: pm-bridge-admin.js status | init --confirm --confirm-stopped [--abandon <id>]... | unlock --claim <id> --issue <n> --attempt <n> --confirm-stopped | reset-unreadable --sha <sha> --confirm-stopped';

export async function main(argv, out = (s) => process.stdout.write(`${s}\n`), deps = {}) {
  const [cmd, ...args] = argv;
  if (!['status', 'init', 'unlock', 'reset-unreadable'].includes(cmd)) { console.error(USAGE); return 1; }
  const admin = createAdmin(deps);
  const print = (v) => out(JSON.stringify(v, null, 2));
  if (cmd === 'status') { print(await admin.status()); return 0; }
  // 数値は 10 進の正の整数だけ（1e0・0x1・+1・空白つき・1.0 は引数エラー）
  const num = (name) => (/^[1-9]\d*$/.test(option(args, name) ?? '') ? Number(option(args, name)) : NaN);
  let result;
  if (cmd === 'init') {
    const abandon = args.flatMap((a, i) => (a === '--abandon' ? [args[i + 1] ?? ''] : []));
    result = await admin.init({ confirm: args.includes('--confirm'), confirmStopped: args.includes('--confirm-stopped'), abandon });
  }
  else if (cmd === 'reset-unreadable') result = await admin.resetUnreadable({ sha: option(args, '--sha'), confirmStopped: args.includes('--confirm-stopped') });
  else result = await admin.unlock({ claim: option(args, '--claim'), issue: num('--issue'), attempt: num('--attempt'), confirmStopped: args.includes('--confirm-stopped') });
  print(result);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(error.message);
    process.exit(2);
  });
}
