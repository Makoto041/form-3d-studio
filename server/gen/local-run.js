// ローカル生成ランナー（外部プログラム）を直接の子として起動し、時間切れ・取り消し・close で止め、止まったことを確かめる監督。
// stopped:true は「直接の子の終了と、そのプロセスグループが空になったこと」を確かめた、という意味で、子孫全体が止まった保証ではない
// （setsid などでグループを抜けた子孫は止められず、検知もできない）。確かめられるかは init がゾンビを回収するかによる
// （コンテナでは init が要る。無ければ unconfirmed になる見込み。実 Docker では未検証）。
// unconfirmed のあとは、裏で確認を続け、確認できるまで次の run を起動しない（gen_unconfirmed）。
// 3a: 未結線（製品のどこからも import しない）。
// 3b: 入力ファイルの受け渡し（in/）、出力の読み取り（out/<outputName>）、メモリの補助監視、残骸の一覧。
//   - 作業ディレクトリは消さない（自動の削除の機能は持たない）。残ったものは listLeftovers() で見え、消すかは呼び出し側が決める。
//   - ジョブのディレクトリ・out/・in/ と入力ファイルは、workRoot を開いた fd を起点に /proc/self/fd/<fd>/<name> で 1 要素ずつ作る
//     （パスを起点に書かない）。/proc/self/fd が働くこと・開いたものの同一性を確かめられなければ、何も書かずに起動しない。
//   - 出力は不信入力のまま返す（bytes）。中身（GLB として正しいか）は検査しない。呼び出し側の既存の不信入力の検査に渡すこと。
//   - 出力の読み取りは outputReadMs（既定 10 秒）の期限つき。ジョブのディレクトリと out/ は作成直後の (dev, ino) と照合してから読む。
//   - メモリ監視（maxRssMb）は補助であって強制の上限ではない。定期の測定のあいだの急な確保・グループを抜けた子孫・/proc を読めない環境では
//     効かない。本当の上限は cgroup など外側の仕組みで掛ける（実 Docker・cgroup は未検証）。
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, lstat, stat, open, readdir } from 'node:fs/promises';
import { readdirSync, readFileSync, constants as fsc } from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';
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
const FILE_NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/; // 先頭は . にしない（outputName 用）
const INPUT_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/; // 入力の名前は先頭を . と - にしない（オプションに読まれない）
const DEFAULT_OUTPUT_READ_MS = 10000;
const MAX_LEFTOVERS = 1000;
const DIR_FLAGS = fsc.O_RDONLY | fsc.O_DIRECTORY | fsc.O_NOFOLLOW;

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
  // 作業ディレクトリの自動の削除は機能ごと外した。古い設定（true でも false でも）を黙って無視せず拒否する。
  if ('removeWorkDir' in config) bad();
  const { command, args, workRoot, env = {}, timeoutMs, stopConfirmMs, outputName, maxRssMb, requireRssMonitor = false } = config;
  const { maxInputBytes = DEFAULT_MAX_INPUT_BYTES, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES, rssPollMs = DEFAULT_RSS_POLL_MS, outputReadMs = DEFAULT_OUTPUT_READ_MS } = config;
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
  if (!Number.isInteger(outputReadMs) || outputReadMs < 10 || outputReadMs > 600000) bad();
  if (typeof requireRssMonitor !== 'boolean') bad();
  return { command, args: [...args], workRoot: path.resolve(workRoot), env: { ...env }, timeoutMs, stopConfirmMs, outputName, maxInputBytes, maxOutputBytes, maxRssMb, rssPollMs, outputReadMs, requireRssMonitor };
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

const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get;
const ownData = (o, k) => { const d = Object.getOwnPropertyDescriptor(o, k); return d && 'value' in d ? d : null; };

/**
 * files の検証。通れば { name, data（コピー）} の配列、だめなら null。
 * 呼び出し側の getter・差し替えた iterator・偽の length を信用しない: 配列は length を一度読んで添字で回し、
 * 各要素は自分のデータプロパティだけを一度ずつ読んでローカルの値で検査・コピーする。
 */
function checkFiles(files, maxInputBytes) {
  if (files === undefined) return [];
  try {
    if (!Array.isArray(files) || types.isProxy(files)) return null;
    const len = files.length;
    if (!Number.isInteger(len) || len < 0 || len > MAX_INPUT_FILES) return null;
    const seen = new Set();
    const out = [];
    let total = 0;
    for (let i = 0; i < len; i++) {
      const slot = ownData(files, String(i));
      const f = slot ? slot.value : null;
      if (!f || typeof f !== 'object' || Array.isArray(f) || types.isProxy(f)) return null;
      const proto = Object.getPrototypeOf(f);
      if (proto !== Object.prototype && proto !== null) return null;
      const keys = Reflect.ownKeys(f);
      if (keys.length !== 2 || !keys.includes('name') || !keys.includes('data')) return null;
      const nameD = ownData(f, 'name');
      const dataD = ownData(f, 'data');
      if (!nameD || !dataD) return null;
      const name = nameD.value;
      const data = dataD.value;
      if (typeof name !== 'string' || !INPUT_NAME_RE.test(name) || !(data instanceof Uint8Array) || types.isProxy(data)) return null;
      const key = name.toLowerCase(); // 大文字小文字を区別しない保存先でも重ならないように
      if (seen.has(key)) return null;
      seen.add(key);
      total += typedArrayByteLength.call(data);
      if (total > maxInputBytes) return null;
      out.push({ name, data: new Uint8Array(data) });
    }
    return out;
  } catch { return null; }
}

const isSignal = (s) => !!s && typeof s === 'object' && typeof s.aborted === 'boolean'
  && typeof s.addEventListener === 'function' && typeof s.removeEventListener === 'function';

const defaultFdPath = (fd) => `/proc/self/fd/${fd}`;

/**
 * 試験専用の入口（spawn・signalGroup・now・readGroupRss・procAvailable・openOutput・fdPath・prepareStep を差し替える）。製品から import しない。
 * fdPath: 開いたディレクトリの fd を起点にするパス（既定 /proc/self/fd/<fd>）。prepareStep: 作業場所の準備の各段の直後に呼ぶ（差し替えの競合を決定論的に作る）。
 */
export function createLocalRunnerForTest(config, { spawn = nodeSpawn, signalGroup = defaultSignalGroup, now = Date.now, readGroupRss = procGroupRss, procAvailable = procAvailableDefault, openOutput = (f, flags) => open(f, flags), fdPath = defaultFdPath, prepareStep = () => {} } = {}) {
  const cfg = checkConfig(config);
  // 読み取り専用の能力。rssMonitor は「maxRssMb を設定し、かつ /proc を読める」ときだけ true（読めなければ監視なし。なお /proc/self/fd が無ければ run は起動しない）。
  const capabilities = Object.freeze({ rssMonitor: cfg.maxRssMb !== undefined && !!procAvailable() });
  // maxRssMb を設定したのに監視できない環境を、設定で拒否できる（結線のときは true を勧める）。
  if (cfg.requireRssMonitor && cfg.maxRssMb !== undefined && !capabilities.rssMonitor) throw new Error(CONFIG_ERROR);
  let rootId = null; // 最初に確かめた workRoot の (dev, ino)。以後の run は同じものでなければ起動しない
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

  /** ジョブのディレクトリと out/（と in/）が、リンクでないディレクトリで、作成直後に記録したものと同じか。 */
  async function sameDirs(dir, ids) {
    if (!ids.job) return false;
    const list = [[dir, ids.job], [path.join(dir, 'out'), ids.out], [path.join(dir, 'in'), ids.in]];
    for (const [p, rec] of list) {
      if (!rec) continue; // まだ作っていない（作成の途中の失敗）
      try {
        const st = await lstat(p, { bigint: true });
        if (!st.isDirectory() || st.dev !== rec.dev || st.ino !== rec.ino) return false;
      } catch { return false; }
    }
    return true;
  }

  const at = (fh, name) => `${fdPath(fh.fd)}/${name}`; // name は検証済み（区切りを含まない）
  const sameId = (a, b) => a.dev === b.dev && a.ino === b.ino;
  const changed = () => new Error('changed');

  /**
   * 開いたディレクトリ parent の直下に name を 0700 で新規に作り（既存は EEXIST で失敗）、リンクを辿らずに開く。
   * 開いたものがディレクトリで、いまその名前が指すもの（lstat。リンクならディレクトリでない）と同じ (dev, ino) であることを確かめる。
   * 開いた fd は opened に入れる（呼び出し側が必ず閉じる）。
   */
  async function makeChildDir(parent, name, step, opened) {
    await mkdir(at(parent, name), { mode: 0o700 });
    await prepareStep(`${step}-created`);
    const fh = await open(at(parent, name), DIR_FLAGS);
    opened.push(fh);
    await prepareStep(`${step}-opened`);
    const st = await fh.stat({ bigint: true });
    const named = await lstat(at(parent, name), { bigint: true });
    if (!st.isDirectory() || !named.isDirectory() || !sameId(named, st)) throw changed();
    await prepareStep(`${step}-checked`);
    return { fh, st };
  }

  /**
   * 作業場所の準備。workRoot を O_DIRECTORY|O_NOFOLLOW で開いた fd を起点に、ジョブのディレクトリ・out/・in/・入力ファイルを作る。
   * /proc/self/fd/<fd> が開いた workRoot と同じものを指すと確かめられなければ、何も作らずに失敗する。
   * 成功なら null、失敗なら not_started の reason を返す（ids に作成直後の (dev, ino) を記録する）。fd はすべての経路で閉じる。
   */
  async function prepare(jobId, files, ids) {
    const opened = [];
    let reason = 'workdir_failed';
    try {
      await mkdir(cfg.workRoot, { recursive: true, mode: 0o700 }); // workRoot（設定の場所）だけはパスで作る
      const root = await open(cfg.workRoot, DIR_FLAGS);
      opened.push(root);
      const rootSt = await root.stat({ bigint: true });
      if (!rootSt.isDirectory() || (rootId && !sameId(rootSt, rootId))) throw changed();
      const viaFd = await stat(fdPath(root.fd), { bigint: true }); // fd 起点のパスが働くことの確証
      if (!viaFd.isDirectory() || !sameId(viaFd, rootSt)) throw changed();
      rootId ??= { dev: rootSt.dev, ino: rootSt.ino };
      await prepareStep('root-opened');
      const job = await makeChildDir(root, jobId, 'job', opened);
      ids.job = { dev: job.st.dev, ino: job.st.ino };
      reason = 'input_failed';
      const out = await makeChildDir(job.fh, 'out', 'out', opened);
      ids.out = { dev: out.st.dev, ino: out.st.ino };
      if (files.length > 0) {
        const inDir = await makeChildDir(job.fh, 'in', 'in', opened);
        ids.in = { dev: inDir.st.dev, ino: inDir.st.ino };
        for (const f of files) {
          const fh = await open(at(inDir.fh, f.name), fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
          opened.push(fh);
          await fh.writeFile(f.data); // O_CREAT|O_EXCL: 新しく作った通常のファイルだけ（既存・リンクは EEXIST）
        }
      }
      return null;
    } catch {
      return reason;
    } finally {
      for (const fh of opened.reverse()) await fh.close().catch(() => {});
    }
  }

  /**
   * out/<outputName> を読む。全体（lstat から読み終わりまで）に outputReadMs の期限を置き、超えたら gen_invalid_output。
   * 読む前にジョブのディレクトリと out/ の同一性を確かめ、out/ は記録と同じものを fd で開いて、その fd を起点にファイルを開く
   * （/proc/self/fd が働くことは準備のときに確かめ済み。働かなければ起動していない）。
   * ファイルは O_NONBLOCK で開き（FIFO で止まらない）、開いたあとの fstat で通常ファイル・nlink 1・大きさの範囲を確かめる。中身は検査しない。
   */
  async function readOutput(dir, ids) {
    const bad = ERRORS.invalidOutput;
    const okStat = (st) => st.isFile() && st.nlink === 1 && st.size >= 1 && st.size <= cfg.maxOutputBytes;
    const state = { abandoned: false };
    const live = () => { if (state.abandoned) throw bad(); };
    const work = (async () => {
      let dh = null;
      let fh = null;
      try {
        if (!(await sameDirs(dir, ids))) throw bad();
        const outDir = path.join(dir, 'out');
        dh = await open(outDir, fsc.O_RDONLY | fsc.O_DIRECTORY | fsc.O_NOFOLLOW);
        const dst = await dh.stat({ bigint: true });
        if (!dst.isDirectory() || dst.dev !== ids.out.dev || dst.ino !== ids.out.ino) throw bad();
        live();
        const file = at(dh, cfg.outputName);
        const before = await lstat(file);
        if (!okStat(before)) throw bad();
        live();
        fh = await openOutput(file, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
        live();
        const st = await fh.stat();
        if (!okStat(st) || st.ino !== before.ino || st.dev !== before.dev) throw bad();
        const bytes = new Uint8Array(st.size);
        let got = 0;
        while (got < bytes.length) {
          live();
          const { bytesRead } = await fh.read(bytes, got, bytes.length - got, got);
          if (bytesRead === 0) throw bad();
          got += bytesRead;
        }
        return bytes;
      } finally {
        await fh?.close().catch(() => {});
        await dh?.close().catch(() => {});
      }
    })();
    work.catch(() => {}); // 期限で見限ったあとの失敗・遅れた完了は捨てる（fd は上の finally で閉じる）
    let timer;
    const expired = new Promise((_, reject) => { timer = setTimeout(() => { state.abandoned = true; reject(bad()); }, cfg.outputReadMs); });
    try { return await Promise.race([work, expired]); } catch { throw bad(); } finally { clearTimeout(timer); }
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
    const ids = {}; // 作成直後に記録した job・out・in の (dev, ino)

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
      // 作業場所は消さない（失敗しても残し、listLeftovers で見える）。
      const prepFailed = await prepare(jobId, files, ids);
      if (prepFailed) {
        cleanupSignal();
        return notStarted(prepFailed, ERRORS.failed());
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
      child.on('error', () => {
        if (pid !== null) return;
        cleanupSignal();
        onExitWaiter();
        notStarted('spawn_failed', ERRORS.failed());
      });
      if (pid === null) return; // 'error' を待つ（ENOENT など）
      child.once('exit', (code, sig) => { exitInfo = { code, signal: sig }; onExitWaiter(); });

      try { Promise.resolve(onStarted?.({ pid })).catch(() => {}); } catch { /* 監督を壊さない（非同期の拒否も握りつぶす） */ }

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

      // グループが空だと確かめた後は、pid が再利用されうる。以後（出力の読み取りの間）の close や中断で、このグループへ信号を送らない。
      if (confirmed) { stopping = true; entry.stop = () => {}; }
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
        try { value = { exit: exitInfo, bytes: await readOutput(cwd, ids) }; } catch (e) { error = e; }
      }
      if (!confirmed) startBackground();
      if (error) finish(disp, { ok: false, error }, !confirmed);
      else finish(disp, { ok: true, value });
    })().catch(() => {
      // 想定外の失敗。起動済み（pid が分かる）なら止めてから unconfirmed にして裏で確認する。起動していなければ not_started。
      cleanupSignal();
      if (timer) clearTimeout(timer);
      if (rssTimer) clearInterval(rssTimer);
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

  /**
   * workRoot の直下の名前のうち jobId の形に合うものだけを、最大 1000 件（名前順）返す。消さない（消すかは呼び出し側が決める）。
   * 合わなかった名前の数を skipped、1000 件で打ち切ったかを truncated で返す。無ければ空。
   */
  async function listLeftovers() {
    try {
      const all = (await readdir(cfg.workRoot)).sort();
      const fit = all.filter((n) => JOB_ID_RE.test(n));
      return { names: fit.slice(0, MAX_LEFTOVERS), skipped: all.length - fit.length, truncated: fit.length > MAX_LEFTOVERS };
    } catch { return { names: [], skipped: 0, truncated: false }; }
  }

  return { run, close, listLeftovers, capabilities };
}

export function createLocalRunner(config) {
  return createLocalRunnerForTest(config, {});
}
