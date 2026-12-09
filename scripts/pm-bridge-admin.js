#!/usr/bin/env node
// PM 連携の管理コマンド。ロックの状態を見る（status）・止まったロックを本人が解く（unlock）。
// 解除はここだけ。自動起動のセッションが使う pm-bridge.js には解除の経路を置かない。
// 本人が、claude.ai のタスクの実行履歴で旧セッションの停止を確かめたうえで、Claude Code の対話セッションから使う。
//
//   node scripts/pm-bridge-admin.js status
//   node scripts/pm-bridge-admin.js unlock --claim <uuid> --issue <n> --attempt <n> --confirm-stopped
//
// 環境変数 PM_BRIDGE_AUTOMATION が空でなければ（自動起動用の環境の印）、unlock は拒否する。
// 解除の正本はロックのブランチの履歴（free のコミットに by=manual・releasedClaim・issue・attempt・at）。Issue のコメントは監査の補助。
import { fileURLToPath } from 'node:url';
import {
  UUID_RE, createGh, createGitLockStore, fetchComments, loadConfig, makeMarker, readMarkers,
} from './pm-bridge.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HISTORY_DAYS = 30;
const HISTORY_LIMIT = 20;

export function createAdmin({
  gh = createGh(), now = () => Date.now(), config = loadConfig(), lockStore, env = process.env, warn = (m) => console.error(m),
} = {}) {
  const store = lockStore ?? createGitLockStore({ cwd: ROOT, branch: config.lock.branch });
  const minutesSince = (at) => Math.round((now() - Date.parse(at)) / 60000);
  const brief = (s) => (s.state === 'held'
    ? { state: 'held', issue: s.issue, attempt: s.attempt, claim: s.claim, at: s.at }
    : { state: 'free', at: s.at, by: s.by ?? null, releasedClaim: s.releasedClaim ?? null, issue: s.issue ?? null, attempt: s.attempt ?? null });

  // 読み取りだけ。
  async function status() {
    const { sha, state } = await store.read();
    const history = (await store.history(new Date(now() - HISTORY_DAYS * 24 * 3600 * 1000).toISOString())).slice(0, HISTORY_LIMIT).map(brief);
    if (sha === null) return { ok: true, action: 'status', lock: null, history };
    if (!state) return { ok: true, action: 'status', lock: { unreadable: true, sha }, history };
    return { ok: true, action: 'status', lock: { ...brief(state), sha, ageMinutes: minutesSince(state.at) }, history };
  }

  async function unlock({ claim, issue, attempt, confirmStopped }) {
    if (typeof env.PM_BRIDGE_AUTOMATION === 'string' && env.PM_BRIDGE_AUTOMATION !== '') return { ok: false, action: 'refused', reason: 'automation_session' };
    const problems = [];
    if (typeof claim !== 'string' || !UUID_RE.test(claim)) problems.push('--claim に着手 ID（UUID）を指定してください。');
    if (!Number.isInteger(issue) || issue <= 0) problems.push('--issue に正の整数を指定してください。');
    if (!Number.isInteger(attempt) || attempt <= 0) problems.push('--attempt に正の整数を指定してください。');
    if (!confirmStopped) problems.push('旧セッションが止まったことを確かめたうえで --confirm-stopped を付けてください。');
    if (problems.length) return { ok: false, action: 'refused', reason: 'invalid_arguments', problems };

    const { sha, state } = await store.read();
    if (sha !== null && !state) return { ok: false, action: 'refused', reason: 'lock_unreadable' };
    if (sha === null || state.state === 'free') return { ok: true, action: 'not_needed' };
    if (state.claim !== claim || state.issue !== issue || state.attempt !== attempt) {
      return { ok: false, action: 'refused', reason: 'mismatch', current: brief(state) };
    }
    // 所有者の result があれば、読み手はもう空きとして扱う。何も書かない。
    const cs = await fetchComments(gh, config, state.issue);
    if (readMarkers(cs, config).some((m) => m.kind === 'result' && m.claim === state.claim)) return { ok: true, action: 'not_needed' };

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

  return { status, unlock };
}

function option(args, name) {
  const i = args.indexOf(name);
  const v = i >= 0 ? args[i + 1] : undefined;
  return v === undefined || v.startsWith('--') ? undefined : v;
}

const USAGE = '使い方: pm-bridge-admin.js status | unlock --claim <uuid> --issue <n> --attempt <n> --confirm-stopped';

export async function main(argv, out = (s) => process.stdout.write(`${s}\n`), deps = {}) {
  const [cmd, ...args] = argv;
  if (cmd !== 'status' && cmd !== 'unlock') { console.error(USAGE); return 1; }
  const admin = createAdmin(deps);
  const print = (v) => out(JSON.stringify(v, null, 2));
  if (cmd === 'status') { print(await admin.status()); return 0; }
  const num = (name) => (/^\d+$/.test(option(args, name) ?? '') ? Number(option(args, name)) : NaN);
  const result = await admin.unlock({ claim: option(args, '--claim'), issue: num('--issue'), attempt: num('--attempt'), confirmStopped: args.includes('--confirm-stopped') });
  print(result);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(error.message);
    process.exit(2);
  });
}
