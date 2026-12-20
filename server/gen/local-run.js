// ローカル生成ランナー（外部プログラム）を直接の子として起動し、時間切れ・取り消し・close で止め、止まったことを確かめる監督。
// stopped:true は「直接の子の終了と、そのプロセスグループが空になったこと」を確かめた、という意味で、子孫全体が止まった保証ではない
// （setsid などでグループを抜けた子孫は止められず、検知もできない）。確かめられるかは init がゾンビを回収するかによる
// （コンテナでは init が要る。無ければ unconfirmed になる見込み。実 Docker では未検証）。
// unconfirmed のあとは、裏で確認を続け、確認できるまで次の run を起動しない（gen_unconfirmed）。
// 3a: 未結線（製品のどこからも import しない）。出力の読み取り・作業ディレクトリの削除・資源の上限は次の段（3b 以降）。
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../errors.js';

const JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const POLL_MS = 10; // 停止確認（前面）の間隔
const BG_POLL_MS = 250; // unconfirmed のあとの裏の確認の間隔
const MAX_MS = 24 * 60 * 60 * 1000;

// message は固定の日本語。command・パス・子の stderr・例外の文は入れない。
const ERRORS = {
  timeout: () => new AppError(504, 'gen_timeout', '生成に時間がかかりすぎたため、中止しました。'),
  cancelled: () => new AppError(409, 'gen_cancelled', '生成を取り消しました。'),
  failed: () => new AppError(502, 'gen_failed', '生成に失敗しました。'),
  closed: () => new AppError(503, 'gen_closed', '処理の受付を終了しています。'),
  unconfirmed: () => new AppError(503, 'gen_unconfirmed', '前の生成の停止を確かめられていないため、いまは新しい生成を始められません。'),
  busy: () => new AppError(503, 'gen_busy', '別の生成を実行中です。しばらくしてからやり直してください。'),
};
const CONFIG_ERROR = 'ローカル生成ランナーの設定が正しくありません。';

function checkConfig(config) {
  const bad = () => { throw new Error(CONFIG_ERROR); };
  if (!config || typeof config !== 'object' || Array.isArray(config)) bad();
  const { command, args, workRoot, env = {}, timeoutMs, stopConfirmMs } = config;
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
  return { command, args: [...args], workRoot: path.resolve(workRoot), env: { ...env }, timeoutMs, stopConfirmMs };
}

function defaultSignalGroup(pgid, sig) { process.kill(-pgid, sig); }

const isSignal = (s) => !!s && typeof s === 'object' && typeof s.aborted === 'boolean'
  && typeof s.addEventListener === 'function' && typeof s.removeEventListener === 'function';

/** 試験専用の入口（spawn・signalGroup・now を差し替える）。製品から import しない。 */
export function createLocalRunnerForTest(config, { spawn = nodeSpawn, signalGroup = defaultSignalGroup, now = Date.now } = {}) {
  const cfg = checkConfig(config);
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
    let signal;
    let onStarted;
    let signalOk = true;
    try {
      jobId = input && typeof input === 'object' ? input.jobId : undefined;
      const o = opts && typeof opts === 'object' ? opts : {};
      signal = o.signal;
      onStarted = o.onStarted;
      if (signal !== undefined && !isSignal(signal)) signalOk = false;
    } catch { signalOk = false; }

    if (closed) { notStarted('closed', ERRORS.closed()); return handle; }
    if (active?.unconfirmed) { notStarted('unconfirmed', ERRORS.unconfirmed()); return handle; }
    if (active) { notStarted('busy', ERRORS.busy()); return handle; }
    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId) || jobId === '.' || jobId === '..') { notStarted('invalid_job_id', ERRORS.failed()); return handle; }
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

    /** 確認できなかった。枠は持ったまま、裏で 'exit' とグループが空の両方を確かめ、確かめられたら枠を解放する。 */
    function startBackground() {
      entry.unconfirmed = true;
      if (closed) return; // close のあとは確認を続けない
      let stopped = false;
      let wake = null;
      const bg = { stop() { stopped = true; wake?.(); }, done: null };
      bg.done = (async () => {
        while (!stopped) {
          if (exitInfo && groupEmpty(pid)) { if (active === entry) active = null; return; }
          killGroup(pid);
          await new Promise((resolve) => { wake = resolve; setTimeout(resolve, BG_POLL_MS).unref(); });
        }
      })().catch(() => {});
      entry.bg = bg;
    }

    (async () => {
      const cwd = path.join(cfg.workRoot, jobId);
      try {
        await mkdir(cfg.workRoot, { recursive: true, mode: 0o700 });
        await mkdir(cwd, { mode: 0o700 }); // 既存（ディレクトリ・リンクを含む）は EEXIST で失敗させる
        const st = await lstat(cwd);
        if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('not a directory');
      } catch {
        cleanupSignal();
        return notStarted('workdir_failed', ERRORS.failed());
      }
      if (earlyStop) {
        cleanupSignal();
        return notStarted('aborted_before_start', earlyStop === 'closed' ? ERRORS.closed() : ERRORS.cancelled());
      }

      let child;
      try {
        child = spawn(cfg.command, cfg.args, { shell: false, detached: true, env: cfg.env, cwd, stdio: ['ignore', 'ignore', 'ignore'] });
      } catch {
        cleanupSignal();
        return notStarted('spawn_failed', ERRORS.failed());
      }

      let onExitWaiter = null;
      pid = Number.isInteger(child?.pid) ? child.pid : null;
      const exited = new Promise((resolve) => { onExitWaiter = resolve; });
      child.on('error', () => { if (pid === null) { cleanupSignal(); notStarted('spawn_failed', ERRORS.failed()); onExitWaiter(); } });
      if (pid === null) return; // 'error' を待つ（ENOENT など）
      child.once('exit', (code, sig) => { exitInfo = { code, signal: sig }; onExitWaiter(); });

      try { Promise.resolve(onStarted?.({ pid })).catch(() => {}); } catch { /* 監督を壊さない（非同期の拒否も握りつぶす） */ }

      let stopping = false;
      const stop = (reason) => {
        if (stopping) return;
        stopping = true;
        stopReason = reason;
        if (timer) clearTimeout(timer);
        killGroup(pid);
        signalStopped.resolve?.();
      };
      const signalStopped = {};
      const stoppedP = new Promise((r) => { signalStopped.resolve = r; });
      entry.stop = stop;
      if (earlyStop) stop(earlyStop);
      timer = setTimeout(() => stop('timeout'), cfg.timeoutMs);
      timer.unref();

      await Promise.race([exited, stoppedP]);
      if (timer) clearTimeout(timer);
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

      // グループが空だと確かめた後は、pid が再利用されうる。以後の中断（外さずに残った listener など）で、このグループへ信号を送らない。
      if (confirmed) { stopping = true; entry.stop = () => {}; }
      const disp = { kind: confirmed ? 'exited' : 'unconfirmed', stopped: confirmed, pid, exit: exitInfo, reason: stopReason };
      let error = null;
      if (stopReason === 'timeout') error = ERRORS.timeout();
      else if (stopReason === 'cancelled') error = ERRORS.cancelled();
      else if (stopReason === 'closed') error = ERRORS.closed();
      else if (!confirmed || stopReason === 'residue' || !exitInfo || exitInfo.code !== 0) error = ERRORS.failed();
      if (!confirmed) startBackground();
      if (error) finish(disp, { ok: false, error }, !confirmed);
      else finish(disp, { ok: true, value: { exit: exitInfo } });
    })().catch(() => {
      // 想定外の失敗。起動済み（pid が分かる）なら止めてから unconfirmed にして裏で確認する。起動していなければ not_started。
      cleanupSignal();
      if (timer) clearTimeout(timer);
      if (finished) return;
      if (pid === null) { notStarted('internal', ERRORS.failed()); return; }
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

  return { run, close };
}

export function createLocalRunner(config) {
  return createLocalRunnerForTest(config, {});
}
