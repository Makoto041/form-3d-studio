// 子プロセスのメモリ（ヒープ外を含む常駐量）と cgroup の OOM kill を読む下準備のモジュール。依存なし。
// 子プロセスのプール（server/tasks/pool.js）が、実行中の子の RSS の監視と、子の生死の判定に使う。
import { readFileSync, readdirSync } from 'node:fs';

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

// 子の生死を /proc/<pid>/status の本文で 3 値に分ける純関数。
// 'dead': State が Z / X で Threads が 1（終了していて、親がまだ回収していないだけ）。
// 'dying': State が Z / X だが Threads が 1 でない・読めない（先頭スレッドは終了したが、ほかのスレッドの片付け中の過渡状態。
//          主スレッドだけ終了して別スレッドが動き続けているプロセスも同じ見た目になるため、死んだとは断じない）。
// 'alive': それ以外（読めない本文を含む。死んだと推測しない）。
export function parseProcLiveness(text) {
  if (typeof text !== 'string' || text.length > MAX_STATUS_CHARS) return 'alive';
  const state = /^State:[ \t]*([A-Za-z])/m.exec(text);
  if (state === null || (state[1] !== 'Z' && state[1] !== 'X')) return 'alive';
  const threads = /^Threads:[ \t]*([0-9]{1,9})[ \t]*$/m.exec(text);
  return threads !== null && Number(threads[1]) === 1 ? 'dead' : 'dying';
}

export function procLiveness(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'alive';
  try {
    return parseProcLiveness(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return 'alive';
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

const MAX_STAT_CHARS = 4096; // /proc/<pid>/stat の本文の上限（comm は 16 文字まで。超える入力は信用しない）。

// /proc/<pid>/stat の 1 行から { pid, pgrp, session, state } を取り出す純関数。形式は "pid (comm) state ppid pgrp session ..."。
// comm には空白や括弧が入りうるので、最後の ')' より後ろだけを空白で分けて読む。壊れた入力は null（推測しない）。
export function parseProcStat(text) {
  if (typeof text !== 'string' || text.length > MAX_STAT_CHARS) return null;
  const open = text.indexOf(' (');
  const close = text.lastIndexOf(')');
  if (open < 1 || close < open + 2) return null;
  const head = text.slice(0, open);
  if (!/^[0-9]{1,10}$/.test(head)) return null;
  const rest = text.slice(close + 1).replace(/\n$/, '').split(' ');
  // rest[0] は ')' の直後の空白の前の空文字。続いて state ppid pgrp session。
  if (rest[0] !== '' || rest.length < 5) return null;
  const [, state, ppid, pgrp, session] = rest;
  if (!/^[A-Za-z]$/.test(state)) return null;
  for (const n of [ppid, pgrp, session]) if (!/^-?[0-9]{1,10}$/.test(n)) return null;
  return { pid: Number(head), pgrp: Number(pgrp), session: Number(session), state };
}

// プロセスグループ pgid に属するプロセスの pid の一覧（/proc を走査したその時点の写し。ゾンビ〔state Z〕も構成員に数える）。
// 読めない（/proc が無い・権限・壊れた stat）ときは null（空とは区別する。fail closed）。走査の途中で消えたプロセス（ENOENT・ESRCH）は構成員に数えない。
// あとから起きる子孫は見えない。procRoot は試験のために差し替えられる。
export function listGroupMembers(pgid, { procRoot = '/proc' } = {}) {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return null;
  let names;
  try {
    names = readdirSync(procRoot);
  } catch {
    return null;
  }
  const members = [];
  for (const name of names) {
    if (!/^[0-9]{1,10}$/.test(name)) continue;
    let text;
    try {
      text = readFileSync(`${procRoot}/${name}/stat`, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ESRCH') continue;
      return null;
    }
    const stat = parseProcStat(text);
    if (stat === null || stat.pid !== Number(name)) return null;
    if (stat.pgrp === pgid) members.push(stat.pid);
  }
  return members;
}
