// 子プロセスのメモリ（ヒープ外を含む常駐量）と cgroup の OOM kill を読む下準備のモジュール。依存なし。
// まだ既存の処理（server/tasks/pool.js など）には配線していない。
import { readFileSync } from 'node:fs';

const MAX_STATUS_CHARS = 65536; // /proc/<pid>/status の本文の上限。超えたら読まない（正規表現の入力を有限にする）。
const MAX_EVENTS_CHARS = 65536; // memory.events などの本文の上限
const KB_LINE = /^(VmRSS|VmHWM):[ \t]*([0-9]{1,18})[ \t]+kB[ \t]*$/; // 行ごとに照合する。入力が有限で、入れ子の繰り返しは無い。
const COUNT_LINE = /^oom_kill[ \t]+([0-9]{1,18})[ \t]*$/;

export const DEFAULT_CGROUP_V2_EVENTS = '/sys/fs/cgroup/memory.events';
export const DEFAULT_CGROUP_V1_OOM_CONTROL = '/sys/fs/cgroup/memory/memory.oom_control';

// 本文から VmRSS と VmHWM（kB）を読む。どちらかが無い・不正・単位違いなら null（推測で 0 にしない）。
export function parseProcStatus(text) {
  if (typeof text !== 'string' || text.length > MAX_STATUS_CHARS) return null;
  const found = {};
  for (const line of text.split('\n')) {
    if (!line.startsWith('VmRSS:') && !line.startsWith('VmHWM:')) continue;
    const m = KB_LINE.exec(line.replace(/\r$/, ''));
    if (!m) return null; // 該当の行が不正（数値でない・負・単位違い）
    if (m[1] in found) return null; // 重複は信用しない
    const bytes = Number(m[2]) * 1024;
    if (!Number.isSafeInteger(bytes)) return null;
    found[m[1]] = bytes;
  }
  if (found.VmRSS === undefined || found.VmHWM === undefined) return null;
  return { rssBytes: found.VmRSS, hwmBytes: found.VmHWM };
}

// 同期で読む理由: 監視の 1 回分は小さなファイルの読み取りだけで軽く、非同期にすると、
// 読み取りの完了と子の終了の処理の順序があいまいになる（終了済みの子の値を後から受け取りうる）ため。
// 読めない（ENOENT・EACCES・ESRCH・/proc が無い環境）は例外にせず null。
export function readProcMemory(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    return parseProcStatus(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return null;
  }
}

// 子が終了済み（ゾンビ = 死んだが親がまだ回収していない）かを /proc/<pid>/status の本文で判定する純関数。
// State が Z / X で、かつ Threads が 1 のときだけ true。主スレッドだけ終了して別スレッドが動いているプロセスも State Z になるため、
// Threads が 1 以外・読めないときは false（死んだと推測しない）。
export function parseProcDead(text) {
  if (typeof text !== 'string' || text.length > MAX_STATUS_CHARS) return false;
  const state = /^State:[ \t]*([A-Za-z])/m.exec(text);
  const threads = /^Threads:[ \t]*([0-9]{1,9})[ \t]*$/m.exec(text);
  return state !== null && (state[1] === 'Z' || state[1] === 'X') && threads !== null && Number(threads[1]) === 1;
}

export function isProcDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    return parseProcDead(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return false;
  }
}

// memory.events（v2）/ memory.oom_control（v1）の本文から oom_kill の累計を読む。無い・不正なら null。
export function parseOomKills(text) {
  if (typeof text !== 'string' || text.length > MAX_EVENTS_CHARS) return null;
  for (const line of text.split('\n')) {
    if (!/^oom_kill[ \t]/.test(line)) continue; // oom_kill_disable などは除く
    const m = COUNT_LINE.exec(line.replace(/\r$/, ''));
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

// cgroup v2 を先に、無ければ v1 を読む。パスは試験のために差し替えられる。
export function readCgroupOomKills({ v2Path = DEFAULT_CGROUP_V2_EVENTS, v1Path = DEFAULT_CGROUP_V1_OOM_CONTROL } = {}) {
  for (const path of [v2Path, v1Path]) {
    try {
      return parseOomKills(readFileSync(path, 'utf8'));
    } catch {
      // 次の候補へ
    }
  }
  return null;
}
