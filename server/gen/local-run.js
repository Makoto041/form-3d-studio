// ローカル生成ランナー（外部プログラム）を直接の子として起動し、時間切れ・取り消し・close で止め、止まったことを確かめる監督。
// stopped:true は「直接の子の終了と、そのプロセスグループが空になったこと」を確かめた、という意味で、子孫全体が止まった保証ではない
// （setsid などでグループを抜けた子孫は止められず、検知もできない）。確かめられるかは init がゾンビを回収するかによる
// （コンテナでは init が要る。無ければ unconfirmed になる見込み。実 Docker では未検証）。
// unconfirmed のあとは、裏で確認を続け、確認できるまで次の run を起動しない（gen_unconfirmed）。
// 3a: 未結線（製品のどこからも import しない）。
// 3b: 入力ファイルの受け渡し（in/）、出力の読み取り（out/<outputName>）、メモリの補助監視、作業ディレクトリの削除、残骸の一覧。
//   - 出力は不信入力のまま返す（bytes）。中身（GLB として正しいか）は検査しない。呼び出し側の既存の不信入力の検査に渡すこと。
//   - メモリ監視（maxRssMb）は補助であって強制の上限ではない。定期の測定のあいだの急な確保・グループを抜けた子孫・/proc を読めない環境では
//     効かない。本当の上限は cgroup など外側の仕組みで掛ける（実 Docker・cgroup は未検証）。
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, lstat, open, rm, readdir } from 'node:fs/promises';
import { readdirSync, readFileSync, constants as fsc } from 'node:fs';
import path from 'node:path';
import { AppError } from '../errors.js';
import { readProcMemory } from '../tasks/procmem.js';

const JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const POLL_MS = 10; // 停止確認（前面）の間隔
const BG_POLL_MS = 250; // unconfirmed のあとの裏の確認の間隔
const MAX_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 1024 ** 3;
const DEFAULT_MAX_INPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const DEFAULT_RSS_POLL_MS = 250;
const MB = 1024 * 1024;
const MAX_INPUT_FILES = 64;
const FILE_NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/; // 先頭は . にしない

// message は固定の日本語。command・パス・子の stderr・例外の文は入れない。
const ERRORS = {
  timeout: () => new AppError(504, 'gen_timeout', '生成に時間がかかりすぎたため、中止しました。'),
  cancelled: () => new AppError(409, 'gen_cancelled', '生成を取り消しました。'),
  failed: () => new AppError(502, 'gen_failed', '生成に失敗しました。'),
  closed: () => new AppError(503, 'gen_closed', '処理の受付を終了しています。'),
  unconfirmed: () => new AppError(503, 'gen_unconfirmed', '前の生成の停止を確かめられていないため、いまは新しい生成を始められません。'),
  invalidOutput: () => new AppError(502, 'gen_invalid_output', '生成の出力を受け取れませんでした。'),
  oom: () => new AppError(502, 'gen_out_of_memory', '生成がメモリの上限を超えたため、中止しました。'),
  busy: () => new AppError(503, 'gen_busy', '別の生成を実行中です。しばらくしてからやり直してください。'),
};
const CONFIG_ERROR = 'ローカル生成ランナーの設定が正しくありません。';

function checkConfig(config) {
  const bad = () => { throw new Error(CONFIG_ERROR); };
  if (!config || typeof config !== 'object' || Array.isArray(config)) bad();
  const { command, args, workRoot, env = {}, timeoutMs, stopConfirmMs, outputName, maxRssMb, removeWorkDir = false } = config;
  const { maxInputBytes = DEFAULT_MAX_INPUT_BYTES, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES, rssPollMs = DEFAULT_RSS_POLL_MS } = config;
  if (typeof command !== 'string' || !path.isAbsolute(command) || command.includes('\0')) bad();
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || a.includes('\0'))) bad();
  if (typeof workRoot !== 'string' || !path.isAbsolute(workRoot) || workRoot.includes('\0')) bad();
  if (!env || typeof env !== 'object' || Array.isArray(env)) bad();
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_KEY_RE.test(k) || typeof v !== 'string' || v.includes('\0')) bad();
  }
  for (const n of [timeoutMs, stopConfirmMs]) {
    if (!Number.isInteger(n) || n < 1 || n > MAX_MS) bad();
  }
  for (const n of [maxInputBytes, maxOutputBytes]) if (!Number.isInteger(n) || n < 1 || n > MAX_BYTES) bad();
  // outputName 未指定なら出力は読まない（result は { exit } のまま）。指定したときだけ out/<outputName> を読む。
  if (outputName !== undefined && (typeof outputName !== 'string' || !FILE_NAME_RE.test(outputName))) bad();
  // maxRssMb 未指定ならメモリの監視なし。
  if (maxRssMb !== undefined && (!Number.isInteger(maxRssMb) || maxRssMb < 64 || maxRssMb > 65536)) bad();
  if (!Number.isInteger(rssPollMs) || rssPollMs < 10 || rssPollMs > 60000) bad();
  if (typeof removeWorkDir !== 'boolean') bad(); // 既定 false（作業ディレクトリを残す）。true で、確認済みの停止のあとに消す
  return { command, args: [...args], workRoot: path.resolve(workRoot), env: { ...env }, timeoutMs, stopConfirmMs, outputName, maxInputBytes, maxOutputBytes, maxRssMb, rssPollMs, removeWorkDir };
}

function defaultSignalGroup(pgid, sig) { process.kill(-pgid, sig); }

/** プロセスグループ pgid の RSS の合計（バイト）。/proc を読めなければ null。読めたプロセスだけを数える（補助の値）。 */
function procGroupRss(pgid) {
  let names;
  try { names = readdirSync('/proc'); } catch { return null; }
  let total = 0;
  for (const name of names) {
    if (!/^[1-9][0-9]{0,9}$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // state ppid pgrp ...（comm は空白・括弧を含みうるので最後の ) から数える）
      if (Number(rest[2]) !== pgid) continue;
      total += readProcMemory(Number(name))?.rssBytes ?? 0;
    } catch { /* 消えた・読めないプロセスは数えない */ }
  }
  return total;
}
function procAvailableDefault() {
  try { readFileSync('/proc/self/stat'); return true; } catch { return false; }
}

/** files の検証。通れば { name, data（コピー） } の配列、だめなら null。 */
function checkFiles(files, maxInputBytes) {
  if (files === undefined) return [];
  if (!Array.isArray(files) || files.length > MAX_INPUT_FILES) return null;
  const seen = new Set();
  const out = [];
  let total = 0;
  for (const f of files) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
    const keys = Object.keys(f);
    if (keys.length !== 2 || !keys.includes('name') || !keys.includes('data')) return null;
    if (typeof f.name !== 'string' || !FILE_NAME_RE.test(f.name) || !(f.data instanceof Uint8Array)) return null;
    const key = f.name.toLowerCase(); // 大文字小文字を区別しない保存先でも重ならないように
    if (seen.has(key)) return null;
    seen.add(key);
    total += f.data.byteLength;
    if (total > maxInputBytes) return null;
    out.push({ name: f.name, data: new Uint8Array(f.data) });
  }
  return out;
}

const isSignal = (s) => !!s && typeof s === 'object' && typeof s.aborted === 'boolean'
  && typeof s.addEventListener === 'function' && typeof s.removeEventListener === 'function';

/** 試験専用の入口（spawn・signalGroup・now・readGroupRss・procAvailable を差し替える）。製品から import しない。 */
export function createLocalRunnerForTest(config, { spawn = nodeSpawn, signalGroup = defaultSignalGroup, now = Date.now, readGroupRss = procGroupRss, procAvailable = procAvailableDefault } = {}) {
  const cfg = checkConfig(config);
  // 読み取り専用の能力。rssMonitor は「maxRssMb を設定し、かつ /proc を読める」ときだけ true（Linux 以外では監視なしで動く）。
  const capabilities = Object.freeze({ rssMonitor: cfg.maxRssMb !== undefined && !!procAvailable() });
  let cleanupFailures = 0;
  let active = null; // { stop(reason), disposition, unconfirmed?, bg? }。unconfirmed のあいだは確認できるまで解放しない
  let closed = false;

  // 前面の停止確認の待ち（stopConfirmMs で必ず終わる短いタイマー）は unref しない。unref すると、子が消えた後にイベントループが空になり確認が終わらない。
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const frozen = (d) => Object.freeze({ pid: null, exit: null, reason: null, ...d });

  /** グループが空か（kill(-pgid, 0) が ESRCH）。確かめられない（EPERM など）ときは false。 */
  function groupEmpty(pid) {
    try { signalGroup(pid, 0); return false; } catch (e) { return e?.code === 'ESRCH'; }
  }
  function killGroup(pid) {
    try { signalGroup(pid, 'SIGKILL'); } catch { /* すでに空、または権限なし（あとの確認で判定する） */ }
  }

  /** 作業ディレクトリの削除。rm recursive はリンクを辿らず（リンク自体を消す）、失敗は計数に残す（握りつぶさない）。 */
  async function removeDir(dir) {
    if (!cfg.removeWorkDir || !dir) return;
    try {
      const st = await lstat(dir);
      if (!st.isDirectory()) throw new Error('not a directory');
      await rm(dir, { recursive: true });
    } catch { cleanupFailures++; }
  }

  /** out/<outputName> を読む。読む前（lstat）と開いた後（fstat）の両方で、通常ファイル・nlink 1・大きさの範囲を確かめる。中身は検査しない。 */
  async function readOutput(dir) {
    const bad = ERRORS.invalidOutput;
    const okStat = (st) => st.isFile() && st.nlink === 1 && st.size >= 1 && st.size <= cfg.maxOutputBytes;
    try {
      const outDir = path.join(dir, 'out');
      const ds = await lstat(outDir);
      if (!ds.isDirectory() || ds.isSymbolicLink()) throw bad();
      const file = path.join(outDir, cfg.outputName);
      const before = await lstat(file);
      if (!okStat(before)) throw bad();
      const fh = await open(file, fsc.O_RDONLY | fsc.O_NOFOLLOW);
      try {
        const st = await fh.stat();
        if (!okStat(st) || st.ino !== before.ino || st.dev !== before.dev) throw bad();
        const bytes = new Uint8Array(st.size);
        let got = 0;
        while (got < bytes.length) {
          const { bytesRead } = await fh.read(bytes, got, bytes.length - got, got);
          if (bytesRead === 0) throw bad();
          got += bytesRead;
        }
        return bytes;
      } finally { await fh.close().catch(() => {}); }
    } catch { throw bad(); }
  }

  /** どんな入力でも同期で投げない。 */
  function run(input, opts) {
    let settleResult;
    let settleDisp;
    const result = new Promise((resolve, reject) => { settleResult = { resolve, reject }; });
    const disposition = new Promise((resolve) => { settleDisp = resolve; });
    result.catch(() => {}); // 誰も待たなくても unhandledRejection にしない

    let finished = false;
    const entry = { stop: () => {}, disposition, unconfirmed: false, bg: null };
    // keepActive: unconfirmed のとき枠を解放せず、裏の確認が終わるまで持つ。
    const finish = (disp, outcome, keepActive = false) => {
      if (finished) return;
      finished = true;
      if (!keepActive && active === entry) active = null;
      settleDisp(frozen(disp));
      if (outcome.ok) settleResult.resolve(outcome.value); else settleResult.reject(outcome.error);
    };
    const notStarted = (reason, error) => finish({ kind: 'not_started', stopped: true, reason }, { ok: false, error });
    const handle = { result, disposition };

    let jobId;
    let files;
    let signal;
    let onStarted;
    let signalOk = true;
    try {
      jobId = input && typeof input === 'object' ? input.jobId : undefined;
      files = checkFiles(input && typeof input === 'object' ? input.files : undefined, cfg.maxInputBytes);
      const o = opts && typeof opts === 'object' ? opts : {};
      signal = o.signal;
      onStarted = o.onStarted;
      if (signal !== undefined && !isSignal(signal)) signalOk = false;
    } catch { signalOk = false; }

    if (closed) { notStarted('closed', ERRORS.closed()); return handle; }
    if (active?.unconfirmed) { notStarted('unconfirmed', ERRORS.unconfirmed()); return handle; }
    if (active) { notStarted('busy', ERRORS.busy()); return handle; }
    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId) || jobId === '.' || jobId === '..') { notStarted('invalid_job_id', ERRORS.failed()); return handle; }
    if (files === null || (files === undefined)) { notStarted('invalid_input', ERRORS.failed()); return handle; }
    if (!signalOk) { notStarted('invalid_signal', ERRORS.failed()); return handle; }
    try { if (signal?.aborted) { notStarted('aborted_before_start', ERRORS.cancelled()); return handle; } } catch { notStarted('invalid_signal', ERRORS.failed()); return handle; }

    active = entry;
    let stopReason = null;
    let earlyStop = null;
    entry.stop = (reason) => { earlyStop ??= reason; };
    const onAbort = () => entry.stop('cancelled');
    const cleanupSignal = () => { try { signal?.removeEventListener('abort', onAbort); } catch { /* 無視 */ } };
    try { signal?.addEventListener('abort', onAbort, { once: true }); } catch {
      notStarted('invalid_signal', ERRORS.failed());
      return handle;
    }

    // 内側と、想定外の失敗の経路で共有する状態。
    let pid = null;
    let exitInfo = null;
    let timer = null;
    let rssTimer = null;
    let cwd = null;
    let created = false; // 自分が作ったジョブのディレクトリか（既存のものは消さない）

    /** 確認できなかった。枠は持ったまま、裏で 'exit' とグループが空の両方を確かめ、確かめられたら枠を解放する。 */
    function startBackground() {
      entry.unconfirmed = true;
      if (closed) return; // close のあとは確認を続けない
      let stopped = false;
      let wake = null;
      const bg = { stop() { stopped = true; wake?.(); }, done: null };
      bg.done = (async () => {
        while (!stopped) {
          if (exitInfo && groupEmpty(pid)) {
            if (created) await removeDir(cwd); // 裏の確認ができたあとに消す（枠の解放より前）
            if (active === entry) active = null;
            return;
          }
          killGroup(pid);
          await new Promise((resolve) => { wake = resolve; setTimeout(resolve, BG_POLL_MS).unref(); });
        }
      })().catch(() => {});
      entry.bg = bg;
    }

    (async () => {
      cwd = path.join(cfg.workRoot, jobId);
      try {
        await mkdir(cfg.workRoot, { recursive: true, mode: 0o700 });
        await mkdir(cwd, { mode: 0o700 }); // 既存（ディレクトリ・リンクを含む）は EEXIST で失敗させる
        created = true;
        const st = await lstat(cwd);
        if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('not a directory');
      } catch {
        cleanupSignal();
        if (created) await removeDir(cwd);
        return notStarted('workdir_failed', ERRORS.failed());
      }
      try {
        await mkdir(path.join(cwd, 'out'), { mode: 0o700 });
        if (files.length > 0) {
          const inDir = path.join(cwd, 'in');
          await mkdir(inDir, { mode: 0o700 });
          for (const f of files) {
            const fh = await open(path.join(inDir, f.name), 'wx', 0o600);
            try { await fh.writeFile(f.data); } finally { await fh.close(); }
          }
        }
      } catch {
        cleanupSignal();
        await removeDir(cwd);
        return notStarted('input_failed', ERRORS.failed());
      }
      if (earlyStop) {
        cleanupSignal();
        await removeDir(cwd);
        return notStarted('aborted_before_start', earlyStop === 'closed' ? ERRORS.closed() : ERRORS.cancelled());
      }

      let child;
      try {
        child = spawn(cfg.command, cfg.args, { shell: false, detached: true, env: cfg.env, cwd, stdio: ['ignore', 'ignore', 'ignore'] });
      } catch {
        cleanupSignal();
        await removeDir(cwd);
        return notStarted('spawn_failed', ERRORS.failed());
      }

      let onExitWaiter = null;
      pid = Number.isInteger(child?.pid) ? child.pid : null;
      const exited = new Promise((resolve) => { onExitWaiter = resolve; });
      child.on('error', () => {
        if (pid !== null) return;
        cleanupSignal();
        onExitWaiter();
        removeDir(cwd).then(() => notStarted('spawn_failed', ERRORS.failed()));
      });
      if (pid === null) return; // 'error' を待つ（ENOENT など）
      child.once('exit', (code, sig) => { exitInfo = { code, signal: sig }; onExitWaiter(); });

      try { onStarted?.({ pid }); } catch { /* 監督を壊さない */ }

      let stopping = false;
      const stop = (reason) => {
        if (stopping) return;
        stopping = true;
        stopReason = reason;
        if (timer) clearTimeout(timer);
        if (rssTimer) clearInterval(rssTimer);
        killGroup(pid);
        signalStopped.resolve?.();
      };
      const signalStopped = {};
      const stoppedP = new Promise((r) => { signalStopped.resolve = r; });
      entry.stop = stop;
      if (earlyStop) stop(earlyStop);
      timer = setTimeout(() => stop('timeout'), cfg.timeoutMs);
      timer.unref();
      // 補助のメモリ監視（強制の上限ではない）。測定できない回は何もしない。
      if (capabilities.rssMonitor) {
        const limit = cfg.maxRssMb * MB;
        rssTimer = setInterval(() => {
          let bytes = null;
          try { bytes = readGroupRss(pid); } catch { /* 測定できない回は無視 */ }
          if (typeof bytes === 'number' && bytes > limit) stop('oom');
        }, cfg.rssPollMs);
        rssTimer.unref();
      }

      await Promise.race([exited, stoppedP]);
      if (timer) clearTimeout(timer);
      if (rssTimer) clearInterval(rssTimer);
      cleanupSignal();

      // 'exit' 後にグループが残っていれば止める。止める判定の期限は stopConfirmMs。
      const deadline = now() + cfg.stopConfirmMs;
      if (!stopping && !groupEmpty(pid)) { stopping = true; stopReason = stopReason ?? 'residue'; }
      let lastKill = now();
      if (stopping) killGroup(pid);

      let confirmed = false;
      for (;;) {
        if (exitInfo && groupEmpty(pid)) { confirmed = true; break; }
        if (now() >= deadline) break;
        if (stopping && now() - lastKill >= 100) { killGroup(pid); lastKill = now(); }
        await (exitInfo ? sleep(POLL_MS) : Promise.race([exited, sleep(POLL_MS)]));
      }

      const disp = { kind: confirmed ? 'exited' : 'unconfirmed', stopped: confirmed, pid, exit: exitInfo, reason: stopReason };
      let error = null;
      if (stopReason === 'timeout') error = ERRORS.timeout();
      else if (stopReason === 'cancelled') error = ERRORS.cancelled();
      else if (stopReason === 'closed') error = ERRORS.closed();
      else if (stopReason === 'oom') error = ERRORS.oom();
      else if (!confirmed || stopReason === 'residue' || !exitInfo || exitInfo.code !== 0) error = ERRORS.failed();
      // 出力は、確認済み・code 0・残りなしのときだけ読む。
      let value = { exit: exitInfo };
      if (!error && cfg.outputName !== undefined) {
        try { value = { exit: exitInfo, bytes: await readOutput(cwd) }; } catch (e) { error = e; }
      }
      if (!confirmed) startBackground();
      else await removeDir(cwd); // 確認済みのときだけ、読み終えたあとに消す。unconfirmed は裏の確認のあと
      if (error) finish(disp, { ok: false, error }, !confirmed);
      else finish(disp, { ok: true, value });
    })().catch(() => {
      // 想定外の失敗。起動済み（pid が分かる）なら止めてから unconfirmed にして裏で確認する。起動していなければ not_started。
      cleanupSignal();
      if (timer) clearTimeout(timer);
      if (rssTimer) clearInterval(rssTimer);
      if (finished) return;
      if (pid === null) { (created ? removeDir(cwd) : Promise.resolve()).then(() => notStarted('internal', ERRORS.failed())); return; }
      killGroup(pid);
      startBackground();
      finish({ kind: 'unconfirmed', stopped: false, pid, exit: exitInfo, reason: 'internal' }, { ok: false, error: ERRORS.failed() }, true);
    });

    return handle;
  }

  async function close() {
    closed = true;
    const cur = active;
    if (!cur) return;
    if (!cur.unconfirmed) {
      cur.stop('closed');
      await cur.disposition;
    }
    // 裏の確認は止めて戻る（確認できていなくても永久には待たない）。
    if (cur.bg) { cur.bg.stop(); await cur.bg.done; }
  }

  /** workRoot の直下の名前の一覧を返すだけ（消さない。消すかは呼び出し側が決める）。無ければ空。 */
  async function listLeftovers() {
    try { return (await readdir(cfg.workRoot)).sort(); } catch { return []; }
  }
  const stats = () => Object.freeze({ cleanupFailures });

  return { run, close, listLeftovers, stats, capabilities };
}

export function createLocalRunner(config) {
  return createLocalRunnerForTest(config, {});
}
