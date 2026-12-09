#!/usr/bin/env node
// PM 連携の管理コマンド。ロックの状態を見る（status）・初回作成（init）・止まったロックを本人が解く（unlock）・読めなくなったロックを戻す（reset-unreadable）。
// ロックを書き換える操作はここだけ。自動起動のセッションが使う pm-bridge.js には、解除も初回作成も無い。
// 本人が、claude.ai のタスクの実行履歴で旧セッションの停止を確かめたうえで、Claude Code の対話セッションから使う。
//
//   node scripts/pm-bridge-admin.js status
//   node scripts/pm-bridge-admin.js init --confirm
//   node scripts/pm-bridge-admin.js unlock --claim <32 文字の 16 進> --issue <n> --attempt <n> --confirm-stopped
//   node scripts/pm-bridge-admin.js reset-unreadable --sha <先頭の完全な sha> --confirm-stopped
//
// 書き込む操作は、環境変数 PM_BRIDGE_AUTOMATION が空でなければ（自動起動用の環境の印）拒否する。
// 記録の正本はロックのブランチの履歴（free のコミットに by=manual・releasedClaim・issue・attempt・at）。Issue のコメントは監査の補助。
import { fileURLToPath } from 'node:url';
import {
  CLAIM_RE, createGh, createGitLockStore, loadConfig, makeMarker,
} from './pm-bridge.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HISTORY_DAYS = 30;
const HISTORY_LIMIT = 20;
const SHA_RE = /^[0-9a-f]{40}$/;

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

  // ブランチが無いときだけ、初回の free を作る。
  async function init({ confirm }) {
    if (automation()) return refuse('automation_session');
    if (!confirm) return refuse('invalid_arguments', { problems: ['--confirm を付けてください。'] });
    const { sha } = await store.read();
    if (sha !== null) return { ok: true, action: 'not_needed' };
    const r = await store.cas(null, { v: 1, state: 'free', at: new Date(now()).toISOString(), by: 'manual' });
    return r.ok ? { ok: true, action: 'initialized', sha: r.sha } : { ok: false, action: 'lost_race' };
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

const USAGE = '使い方: pm-bridge-admin.js status | init --confirm | unlock --claim <id> --issue <n> --attempt <n> --confirm-stopped | reset-unreadable --sha <sha> --confirm-stopped';

export async function main(argv, out = (s) => process.stdout.write(`${s}\n`), deps = {}) {
  const [cmd, ...args] = argv;
  if (!['status', 'init', 'unlock', 'reset-unreadable'].includes(cmd)) { console.error(USAGE); return 1; }
  const admin = createAdmin(deps);
  const print = (v) => out(JSON.stringify(v, null, 2));
  if (cmd === 'status') { print(await admin.status()); return 0; }
  // 数値は 10 進の正の整数だけ（1e0・0x1・+1・空白つき・1.0 は引数エラー）
  const num = (name) => (/^[1-9]\d*$/.test(option(args, name) ?? '') ? Number(option(args, name)) : NaN);
  let result;
  if (cmd === 'init') result = await admin.init({ confirm: args.includes('--confirm') });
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
