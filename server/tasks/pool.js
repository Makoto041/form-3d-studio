// 重い処理を子プロセス（child_process.fork）に隔離して実行するプール。時間切れ・ヒープ超過・異常終了を決まったコードで返す。
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AppError } from '../errors.js';
import { findTask } from '../../shared/tasks.js';
import { readProcMemory, procLiveness, listGroupMembers } from './procmem.js';

// ポーリングで読めなくなった（null）とき、子の終了（close）を待つために見逃す連続の回数。子が死んだ直後は /proc に VmRSS が無く、親がまだ回収していない。
const POLL_NULL_GRACE = 3;

// 猶予を使い切ったとき、子が 'dying'（終了したが片付け中）と確かめられれば、追加で待つ連続の回数（既定 100ms で約 2 秒）。生きて計測不能な子には与えない。
const POLL_DYING_GRACE = 20;

/**
 * 子を自分のプロセスグループの先頭にして起動し、グループ全体（子と子孫）を止めるか（純粋な関数）。
 * Linux などの POSIX は true。win32 には負の pid へのシグナルが無く、detached は別の意味（コンソールの切り離し）になるので false（従来どおり直接の子だけ）。
 */
export function usesProcessGroup(platform = process.platform) {
  return platform !== 'win32';
}

// グループの確認の間隔。上限は exitConfirmMs の枠内（確認のタイマーが先に来れば unconfirmed）。
const GROUP_POLL_MS = 20;

const DEFAULT_WORKER = fileURLToPath(new URL('./worker.js', import.meta.url));

const fail = (status, code, message) => new AppError(status, code, message);
const ERRORS = {
  busy: () => fail(503, 'task_busy', '処理が混み合っています。しばらくしてからやり直してください。'),
  closed: () => fail(503, 'task_closed', '処理の受付を終了しています。'),
  timeout: () => fail(504, 'task_timeout', '処理が時間内に終わらなかったため、中止しました。'),
  oom: (reason = 'heap') => new AppError(500, 'task_out_of_memory', '処理がメモリの上限を超えたため、中止しました。', { reason }), // reason は内部の区別（heap / rss_poll / rss_peak）。HTTP の応答には出ない。
  crashed: () => fail(500, 'task_crashed', '処理が異常終了しました。'),
  unknown: () => fail(400, 'unknown_task', '未対応のタスクです。'),
  failed: () => fail(500, 'task_failed', 'タスクの実行に失敗しました。'),
  unlimited: () => fail(503, 'task_unlimited', '処理のメモリ上限を設定できないため、実行しません。'),
  unmeasured: () => new AppError(503, 'task_unlimited', '処理のメモリ上限を設定できないため、実行しません。', { reason: 'rss_unmeasured' }),
  badInput: () => fail(400, 'task_bad_input', 'タスクの入力が不正です。'),
  cancelled: () => fail(499, 'task_cancelled', '処理は取り消されました。'),
};

const MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout の上限
const START_TIMEOUT_MS = 10000; // 子プロセスの起動の知らせ（ready）を待つ上限
const STDERR_TAIL_BYTES = 8192; // 子の標準エラーのうち、終了の理由の判定に残す末尾の大きさ。親のログには流さない。
// 実行単位は child_process.fork の子プロセス。V8 のヒープは、起動引数 --max-old-space-size（old generation）と
// --max-semi-space-size（young generation）で明示し、子の環境変数は NODE_OPTIONS を含まない最小限（空）にする。
// 親の NODE_OPTIONS / 起動引数のヒープ指定は子には効かない（worker_threads の resourceLimits は親の指定で黙って上書きされ、
// その確認のために較正用のワーカーを 2 体目として起動していたが、子プロセスでは不要になった。実測: Node 22.23・24.22 で
// 親が NODE_OPTIONS=--max-old-space-size=8192 でも、子の heap_size_limit は old + 48MB）。
// それでも、子の中で v8.getHeapStatistics().heap_size_limit を測って親に知らせ、上限が効いていなければ件を送らない（fail closed）。
// heap_size_limit は「old + young の分」。young の分は semi-space の 3 倍（semi 16MB → 48MB。実測 Node 22.16・22.23・24.22）。
// Node の版の差の余裕として、old + 64MB までを「効いている」と見なす。それより大きい・数値でないときは task_unlimited で拒否する。
// 対象は V8 のヒープだけ。ヒープ外（ArrayBuffer・WASM のメモリなど）は、子プロセスに分かれても RSS の上限は無い。
const SEMI_SPACE_MB = 16;
const YOUNG_ALLOWANCE_MB = 64;
const MB = 1048576;
// RSS の監視（段階②）。親が実行中の子の VmRSS を rssPollMs ごとに /proc で読み、maxRssMb を超えたら子を kill して捨てる（再利用しない）。
// 結果を受け取る時点でも VmHWM（ピーク）を確かめ、超えていれば出力を捨てる。
// 限界: これは補助で、OS が強制する上限ではない。ポーリングの間隔のあいだの短時間のピーク、子孫プロセスの合算は保証しない
// （VmHWM も子 1 体の分だけ）。親のイベントループが同期の処理で止まっている間は、ポーリングも止まる
// （そのあいだに子が上限を超えても、結果の段階の VmHWM の確認で出力を捨てるまで止められない）。
// OS による強制（コンテナの memory など）は別の段階で行う。
// 既定値は実測と独立レビューのあとに決める暫定値。既存の制限（ヒープ 256MB など）は緩めない。
const DEFAULT_MAX_RSS_MB = 768;
const DEFAULT_RSS_POLL_MS = 100;
// 件ごとの通知（onDisposition）で、捨てた子の終了（'exit'）を待つ上限の既定。過ぎたら unconfirmed（fail closed）。
const DEFAULT_EXIT_CONFIRM_MS = 10000;
const MAX_EXIT_CONFIRM_MS = 600000;

/**
 * 上限が効いているかの判定（純粋な関数）。limitBytes は子の heap_size_limit。
 * 数値でない・有限でない・0 以下は「分からない」として false。old + YOUNG_ALLOWANCE_MB 以下なら true。
 */
export function heapLimitEffective({ maxOldGenerationSizeMb, limitBytes }) {
  if (typeof limitBytes !== 'number' || !Number.isFinite(limitBytes) || limitBytes <= 0) return false;
  return limitBytes <= (maxOldGenerationSizeMb + YOUNG_ALLOWANCE_MB) * MB;
}

function integer(name, value, min, max) {
  if (!Number.isInteger(value)) throw new TypeError(`${name} は整数にしてください。`);
  if (value < min || value > max) throw new RangeError(`${name} は ${min}〜${max} の範囲にしてください。`);
  return value;
}

/**
 * @param {object} [options]
 * @param {number} [options.size] 同時に動かす子プロセスの数（1〜64）
 * @param {number} [options.timeoutMs] 1 件あたりの既定の制限時間（1〜2^31-1）
 * @param {number} [options.maxOldGenerationSizeMb] 子 1 体の V8 ヒープ上限（16〜65536）。
 *   ヒープ外（ArrayBuffer・WASM のメモリ）は対象外。子の heap_size_limit が上限に合わないときは task_unlimited で拒否する。
 * @param {number} [options.maxQueue] 待ち行列の上限（0〜100000。超えたら task_busy で即拒否）
 * @param {number} [options.maxRssMb] 子 1 体の常駐メモリ（RSS）の上限（64〜65536）。超えたら task_out_of_memory（内部の理由は rss_poll / rss_peak）。
 * @param {number} [options.rssPollMs] RSS を読む間隔（10〜10000）
 * @param {(event: object) => void} [options.onEvent] メモリの超過・計測不能などの内部の記録。既定は標準エラーに JSON 1 行。
 * @param {number} [options.exitConfirmMs] 件ごとの通知（run の onDisposition）で、捨てた子の終了を待つ上限（1000〜600000。既定 10000）。
 * 子のメモリを読めないとき（/proc が無いなど）は、常に実行しない（task_unlimited）。製品には解除が無い。
 * 子は自分のプロセスグループの先頭として起動し（POSIX。win32 は従来どおり直接の子だけ）、止めるときはグループ全体に SIGKILL を送り、
 * 件ごとの通知の確認は「子の 'exit' ＋ グループに生きているプロセスが残っていない」まで広げる（docs/architecture.md「子孫の停止」）。
 * 限界: 通知の関数が無い件が終わって子が使い回される経路では、その件が起こした子孫が残っていても検出しない（通知のある件は retained の前に /proc を走査する）。子が先に終わった（自己終了・外部の kill など）あとに残った子孫は、子ごとの 'exit' の
 * listener が、存在確認（kill(-pid, 0)）に成功したときだけ SIGKILL を送って止める（回収後の -pid への送信。pid 再利用の窓は理論上のみ・未実測）。
 * 止まらなければ unconfirmed（group_unconfirmed）。グループ停止が使えない環境（win32）の通知は unconfirmed（group_unsupported）。
 * 不正な値は TypeError / RangeError。
 */
export function createTaskPool(options = {}) {
  if (options.rssUnmeasured !== undefined) throw new TypeError('rssUnmeasured という options は無い（製品のプールは、メモリを読めなければ常に実行しない）。');
  const { size, timeoutMs, maxOldGenerationSizeMb, maxQueue, maxRssMb, rssPollMs, onEvent, exitConfirmMs } = options;
  return makePool({ size, timeoutMs, maxOldGenerationSizeMb, maxQueue, maxRssMb, rssPollMs, onEvent, exitConfirmMs }, { file: DEFAULT_WORKER, custom: false, checkHeap: true, startTimeoutMs: START_TIMEOUT_MS, exitConfirmMin: 1000, groupStop: usesProcessGroup() });
}

/**
 * 試験専用。子プロセスの入口（workerFile。パスか file URL）を差し替える。製品のコード・設定・HTTP の入力からは使わない。
 * 差し替えたときは、タスク名の事前照合（shared/tasks.js）を行わず、子の側の判定に任せる。
 * checkHeap: false にすると、ヒープ上限が効いているかの確認（task_unlimited）を行わない。
 * startTimeoutMs は起動の知らせ（ready）を待つ上限（既定は製品と同じ）。
 * exitConfirmMs は 1 以上（製品は 1000 以上）。killChild は子を止める操作（worker → void）の差し替え（kill しても終了しない子を決定論的に作り、終了を確かめられない場合の通知を試すため）。classify は件の分類（awaitExit / retained / notStarted）を行うかの判定（job → boolean）の差し替え（false を返すと分類の経路を通らない件を作り、安全網の unconfirmed / unclassified を試すため。createTaskPool からは渡せない）。
killGroup（boolean。既定は usesProcessGroup()）は、グループで止めるかの切り替え（false は従来の直接の子だけ。変異・退行の試験用）。signalGroup は (pid, signal) → void の差し替え（既定は process.kill(-pid, signal)。グループへの送信の失敗・「グループに残っている」を決定論的に作る）。
 * liveness は子の生死の判定（pid → 'dead' | 'dying' | 'alive'）の差し替え。isExited は子がすでに終了しているかの判定（worker → boolean。結果の段階の「終了済みなら拒否」を、処理順に頼らず決定論的に試すため）の差し替え。readMemory は子のメモリを読む関数（pid → {rssBytes, hwmBytes} | null）の差し替え。rssUnmeasured: 'allow-dev' は試験だけの解除（既定。/proc の無い開発機でも試験が動くように）。製品の createTaskPool には、この解除への経路が無い。
 */
export function createTaskPoolForTest({ workerFile, checkHeap = true, startTimeoutMs = START_TIMEOUT_MS, readMemory, liveness, isExited, killChild, classify, killGroup, signalGroup, groupMembers, ...options } = {}) {
  if (workerFile === undefined) throw new TypeError('workerFile が必要です。');
  const file = workerFile instanceof URL ? fileURLToPath(workerFile) : String(workerFile);
  return makePool({ rssUnmeasured: 'allow-dev', onEvent: () => {}, ...options }, { file, custom: true, checkHeap, startTimeoutMs, readMemory, liveness, isExited, killChild, classify, exitConfirmMin: 1, groupStop: killGroup === undefined ? usesProcessGroup() : killGroup === true, signalGroup, groupMembers });
}

function defaultKill(w) { return w.kill('SIGKILL'); }

function makePool(options, { file, custom, checkHeap, startTimeoutMs, exitConfirmMin, readMemory = readProcMemory, liveness = procLiveness, isExited = (w) => w.exitCode !== null || w.signalCode !== null, killChild = defaultKill, classify = () => true, groupStop = false, signalGroup = (pid, signal) => process.kill(-pid, signal), groupMembers = (pgid) => listGroupMembers(pgid) }) {
  if (typeof signalGroup !== 'function') throw new TypeError('signalGroup は関数にしてください。');
  if (typeof groupMembers !== 'function') throw new TypeError('groupMembers は関数にしてください。');
  const size = integer('size', options.size === undefined ? 1 : options.size, 1, 64);
  const timeoutMs = integer('timeoutMs', options.timeoutMs === undefined ? 30000 : options.timeoutMs, 1, MAX_TIMER_MS);
  const maxOldGenerationSizeMb = integer('maxOldGenerationSizeMb', options.maxOldGenerationSizeMb === undefined ? 256 : options.maxOldGenerationSizeMb, 16, 65536);
  const maxQueue = integer('maxQueue', options.maxQueue === undefined ? 16 : options.maxQueue, 0, 100000);
  const maxRssMb = integer('maxRssMb', options.maxRssMb === undefined ? DEFAULT_MAX_RSS_MB : options.maxRssMb, 64, 65536);
  const rssPollMs = integer('rssPollMs', options.rssPollMs === undefined ? DEFAULT_RSS_POLL_MS : options.rssPollMs, 10, 10000);
  const exitConfirmMs = integer('exitConfirmMs', options.exitConfirmMs === undefined ? DEFAULT_EXIT_CONFIRM_MS : options.exitConfirmMs, exitConfirmMin, MAX_EXIT_CONFIRM_MS);
  const unmeasuredPolicy = options.rssUnmeasured === undefined ? 'reject' : options.rssUnmeasured;
  if (unmeasuredPolicy !== 'reject' && unmeasuredPolicy !== 'allow-dev') throw new RangeError("rssUnmeasured は 'reject' か 'allow-dev' にしてください。");
  if (options.onEvent !== undefined && typeof options.onEvent !== 'function') throw new TypeError('onEvent は関数にしてください。');
  const onEvent = options.onEvent ?? ((event) => { process.stderr.write(`${JSON.stringify({ level: 'warn', ...event })}\n`); });
  const maxRssBytes = maxRssMb * MB;
  let warnedUnmeasured = false;
  const slots = Array.from({ length: size }, () => ({ worker: null, job: null, ready: false, startTimer: null, pollTimer: null, nullPolls: 0, dyingPolls: 0 }));
  const queue = [];
  const alive = new Set(); // 起動してから終了（close）するまでの子。捨てた子も、終了を確かめるまで入れておく。
  let closed = false;
  let unlimited = false; // ヒープ上限が効かないと分かったら、以後は実行しない（fail closed）
  let nextId = 1;
  const outstanding = new Set(); // 通知の関数を持つ件のうち、通知を配り終えていないもの（close() が待つ）。関数の無い件は入らない。

  function spawn(slot) {
    // env は空（NODE_OPTIONS も、秘密を含みうる親の環境変数も渡さない）。標準出力は捨て、標準エラーは末尾だけ読む（親のログに流さない）。
    const worker = fork(file, [], {
      serialization: 'advanced',
      execArgv: [`--max-old-space-size=${maxOldGenerationSizeMb}`, `--max-semi-space-size=${SEMI_SPACE_MB}`],
      env: {},
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
      // グループ停止のとき、子を新しいセッション・プロセスグループの先頭にする（setsid。pgid = 子の pid）。unref はしない（下の unref は従来どおり）。
      // 副作用: 端末の Ctrl-C（フォアグラウンドのグループへの SIGINT）が子へ届かなくなる。親が落ちたときの子は、従来どおり IPC の切断と見張りで自分で終わる（子孫は残りうる）。
      detached: groupStop,
    });
    alive.add(worker);
    // グループ停止のとき、子ごとに 'exit' の listener を 1 つだけ付ける（件の通知の有無に関係なく。件ごとには何も足さない）。
    // 子が先に終わった（自己 SIGKILL・process.exit・ヒープ超過・外部の kill）あとに残った孫を止める。
    // 存在確認（kill(-pid, 0)）が成功したときだけ SIGKILL を送る。この 2 つの間に await・タイマー・他の処理を挟まない（同じ同期の区間）。
    // pid の再利用: この時点で子は回収済みだが、グループに 1 人でも残っていれば番号は再利用されない（確認が成功した = 残っている）。
    // 残る窓は、回収から確認までにグループが空になり、同じ番号が新しいグループの先頭に割り当てられた場合だけ（理論上。未実測）。
    // 失敗（ESRCH・EPERM など）は送らない・または記録だけ（例外を外へ出さない）。そのあとの確認は awaitExit の groupGone のまま。
    if (groupStop && worker.pid !== undefined) {
      worker.on('exit', () => {
        const pid = worker.pid;
        try { signalGroup(pid, 0); } catch { return; }
        try { signalGroup(pid, 'SIGKILL'); } catch (error) { note({ reason: 'group_kill_failed', phase: 'after_exit', pid, code: error?.code ?? null }); }
      });
    }
    let stderrTail = '';
    slot.worker = worker;
    // fork の直後に付ける。fork の失敗（EMFILE など）は同期の例外でなく 'error' で届くことがあり、付けないと親の未捕捉の例外になる。
    worker.on('error', () => {
      if (worker.pid === undefined) alive.delete(worker); // 起動できていない子（pid なし）は終了を待たない
      if (slot.worker !== worker) return;
      discard(slot, ERRORS.crashed());
    });
    if (worker.stderr) {
      worker.stderr.setEncoding('utf8');
      worker.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES); });
    }
    slot.ready = false;
    slot.nullPolls = 0;
    slot.dyingPolls = 0;
    slot.startTimer = setTimeout(() => {
      // 起動の知らせが来ない。上限を確かめられないので実行しない。子は捨てるので、次の割り当てで新しい子を起動して確かめ直す。
      if (slot.worker === worker && !slot.ready) discard(slot, ERRORS.unlimited());
    }, startTimeoutMs);
    worker.on('message', (msg) => {
      if (slot.worker !== worker) return;
      if (msg?.ready === true) {
        if (checkHeap && !heapLimitEffective({ maxOldGenerationSizeMb, limitBytes: msg.heapLimit })) {
          unlimited = true;
          discard(slot, ERRORS.unlimited());
          return;
        }
        clearTimeout(slot.startTimer);
        if (checkMemory(slot, worker, 'ready')) return; // 件を送る前に、子のメモリを読めることを確かめる（読めなければ実入力を送らない）
        slot.ready = true;
        if (slot.job) dispatch(slot, slot.job);
        return;
      }
      const job = slot.job;
      if (!job || msg?.id !== job.id) return;
      if (msg.ok) {
        if (checkMemory(slot, worker, 'result')) return; // ピーク（VmHWM）が上限を超えていれば出力を捨て、子も再利用しない
        finish(slot, job, null, msg.result);
      }
      else {
        // 失敗でも、結果の段階と同じ確認をする。確保してから例外で終わった子は、上限を超えたまま待機に戻り、次の無関係な件を巻き込むため。
        // 上限超え・計測不能なら子を捨てる。ただし呼び出し元へ返すのは元の失敗のまま（task_failed / unknown_task）にする。
        // 失敗には返す出力が無く（漏れるものが無い）、原因は件自身の例外で、メモリの超過が原因だと確かめられたわけではないため。
        // 超過の事実は onEvent（rss_peak / rss_unmeasured）に残る。
        const code = msg.error?.code;
        const error = code === 'unknown_task' ? ERRORS.unknown() : ERRORS.failed();
        if (checkMemory(slot, worker, 'result', error)) return;
        finish(slot, job, error);
      }
    });
    // 'close' は終了と標準エラーの読み切りのあと。終了の理由（ヒープ超過か）は標準エラーの末尾も見て決める。
    worker.on('close', (code, signal) => {
      alive.delete(worker);
      if (slot.worker !== worker) return;
      // V8 のヒープ超過は SIGABRT で落ち、標準エラーに "JavaScript heap out of memory" を出す（Node 22・24 で実測）。
      // 両方がそろったときだけ task_out_of_memory。それ以外の終了（終了コード・他のシグナル・コンテナの OOM kill の SIGKILL）は task_crashed。
      const oom = signal === 'SIGABRT' && /heap out of memory/i.test(stderrTail);
      discard(slot, oom ? ERRORS.oom() : ERRORS.crashed());
    });
    // listener を付け終えてから unref する（あとから 'message' を付けると IPC が再び ref されるため）。
    // 子がプロセスの終了を妨げない。実行中は各件のタイマーが保持する。
    worker.unref();
    worker.channel?.unref();
    worker.stderr?.unref();
    return worker;
  }

  function emit(event) {
    try { onEvent({ event: 'task_memory', limitMb: maxRssMb, ...event }); } catch { /* 記録の失敗で処理を止めない */ }
  }

  // ---- 件ごとの通知（run の onDispatch / onDisposition）。docs/architecture.md「件ごとの通知」----
  // 通知の関数を持つ件（job.notify）にだけ働く。持たない件には、通知のためのマイクロタスク・'exit' の listener・タイマーを一切足さない
  // （spawn で子ごとに 1 つ付けるグループ停止の 'exit' の listener は、件ごとの足し増しではない）。
  // 通知は門ではない: 呼び出し先の例外はプールの状態に影響させず、onEvent に残すだけ。
  // stopped: true の意味: その件の入力を受け取った子と、その子のプロセスグループ（pgid = 子の pid）の全員が、この件のためにもう動かないとプールが確かめた。
  // 確かめられないときは stopped: false（unconfirmed）。保証しないもの: setsid などでグループから出た子孫、GPU・ドライバの資源、外部への副作用。
  // retained（子を使い回す）は、通知の関数がある件に限り、報告の前にグループの構成員を /proc で走査し「子だけ」と確かめたときだけ（finish）。
  // 子以外がいる・読めない・グループ停止が無効なら、子を捨てて exited / unconfirmed にする。走査はその時点の写しで、あとから起きる子孫は見えない。
  // 通知の関数が無い件は走査しない（件ごとの足し増しゼロ）。run の retain: false なら、結果を受け取ったあとに必ず子を捨てる（生成の経路はこちらを推奨）。

  function note(event) {
    try { onEvent({ event: 'task_notify', ...event }); } catch { /* 記録の失敗で処理を止めない */ }
  }

  function deliver(fn, arg, done) {
    queueMicrotask(() => {
      try {
        const r = fn ? fn(arg) : undefined;
        // async の通知の拒否も同じ形で記録する（未処理の拒否で親を落とさない）。完了は待たない。
        if (typeof r?.then === 'function') r.then(undefined, () => note({ reason: 'callback_threw' }));
      } catch { note({ reason: 'callback_threw' }); } // then の取得・呼び出しが投げる値もここ
      if (done) done();
    });
  }

  /** 件の通知の状態を付ける（run で、関数を渡したときだけ）。resolve / reject を包み、決着の code を記録して安全網を張る。 */
  function attachNotify(job, notify) {
    const { resolve, reject } = job;
    Object.assign(job, { notify, disposed: false, waitingExit: false, dispatched: false, sentTo: null, pid: null, outcome: null, reason: null });
    job.settled = new Promise((r) => { job.done = () => { outstanding.delete(job); r(); }; });
    outstanding.add(job);
    job.resolve = (value) => {
      if (job.outcome === null) job.outcome = 'ok';
      resolve(value);
      guard(job);
    };
    job.reject = (error) => {
      if (job.outcome === null) { job.outcome = error.code; job.reason = error.extra?.reason ?? null; }
      reject(error);
      guard(job);
    };
  }

  /** 安全網: 決着したのに、決める経路を通らなかった件（将来の経路の追加など）は unconfirmed にする（fail closed）。終了を待っている最中は正常。 */
  function guard(job) {
    queueMicrotask(() => {
      if (!job.disposed && !job.waitingExit) report(job, 'unconfirmed', { child: 'unconfirmed', pid: job.pid, reason: 'unclassified' });
    });
  }

  /** 通知の唯一の出口。件ごとに 1 回だけ。 */
  function report(job, kind, { child, pid = null, exit = null, reason = job.reason }) {
    if (!job.notify || job.disposed) return;
    job.disposed = true;
    job.waitingExit = false;
    const d = Object.freeze({ id: job.id, kind, outcome: job.outcome, reason, dispatched: job.dispatched, pid, child, exit, stopped: child !== 'unconfirmed' });
    deliver(job.notify.onDisposition, d, job.done);
  }

  function notStarted(job, { child = 'none', pid = null, reason } = {}) {
    if (!job.notify || !classify(job)) return;
    report(job, 'not_started', { child, pid, reason: reason ?? job.reason });
  }

  function retained(job, worker) {
    if (!job.notify || !classify(job)) return;
    report(job, 'retained', { child: 'alive', pid: worker?.pid ?? null });
  }

  /** その件の子（入力を送った子、または送る前にその件のために捨てた子）の 'exit' を見てから exited。exitConfirmMs を過ぎたら unconfirmed。 */
  function awaitExit(job, worker) {
    if (!job.notify || job.disposed || job.waitingExit || !classify(job)) return;
    if (!worker || worker.pid === undefined) {
      if (job.dispatched) report(job, 'unconfirmed', { child: 'unconfirmed', pid: job.pid, reason: 'unclassified' }); // 送った件で子が分からないことは無いはず（fail closed）
      else notStarted(job, { reason: 'spawn_failed' });
      return;
    }
    const pid = worker.pid;
    // 直接の子の終了を見たあと、グループ停止なら「グループに生きているプロセスが残っていない」まで確かめてから exited にする。
    // 残っていれば exitConfirmMs の枠内で GROUP_POLL_MS ごとに確かめ直し、過ぎたら unconfirmed（reason: group_unconfirmed。stopped: false）。
    // このあいだ -pid へ送るのはシグナル 0（存在確認）だけ。子が先に終わった場合の残りの孫への SIGKILL は、spawn の 'exit' の listener が確認成功のときだけ送る（そこに理由）。
    // グループ停止が使えない（groupStop が false）なら、孫を止めも確かめもできないので exited にせず unconfirmed（reason: group_unsupported）。
    let late = false;
    let childExited = worker.exitCode !== null || worker.signalCode !== null;
    let exitInfo = childExited ? { code: worker.exitCode, signal: worker.signalCode } : null;
    let timer = null;
    let poll = null;
    const settle = (code, signal) => {
      if (!groupStop) {
        // グループで止められない環境（win32・groupStop 無効）: 子孫を止めも確かめもできないので、exited（stopped: true）とは言わない（fail closed）。
        clearTimeout(timer);
        report(job, 'unconfirmed', { child: 'unconfirmed', pid, reason: 'group_unsupported', exit: { code, signal } });
        return;
      }
      if (groupGone(pid)) {
        clearTimeout(timer);
        report(job, 'exited', { child: 'exited', pid, exit: { code, signal } });
        return;
      }
      poll = setTimeout(() => settle(code, signal), GROUP_POLL_MS);
      poll.unref();
    };
    job.waitingExit = true;
    timer = setTimeout(() => {
      late = true;
      clearTimeout(poll);
      report(job, 'unconfirmed', { child: 'unconfirmed', pid, reason: childExited ? 'group_unconfirmed' : 'exit_unconfirmed', exit: exitInfo }); // 直接の子が終了済みなら、その終了も添える（任意。stopped は false のまま）
    }, exitConfirmMs);
    timer.unref();
    if (childExited) {
      settle(worker.exitCode, worker.signalCode);
      return;
    }
    worker.once('exit', (code, signal) => {
      if (late) { note({ reason: 'exit_late', pid }); return; }
      childExited = true;
      exitInfo = { code, signal };
      settle(code, signal);
    });
  }

  /**
   * 子のメモリを 1 回読み、上限を超えていれば子を捨てて件を拒否する（true を返す）。phase は ready / poll / result。
   * 読めない（null）ときは、既定では実行しない（task_unlimited）。allow-dev（試験だけ）のときは警告を 1 回出して続ける。
   * - ready: 読めなければ即拒否（件を送る前）。
   * - poll: ready で読めた子が読めなくなっても、すぐには断じない。子が死んだ直後は /proc に VmRSS が無く、親がまだ回収していないだけのことがある
   *   （断じると、異常終了・ヒープ超過が task_unlimited に化ける）。終了の処理（close）に任せ、連続 POLL_NULL_GRACE 回を超えたら拒否する。
   * - dispatch: 待機中の子（再利用）へ件を送る直前。読めなければ入力を送らず拒否する（子は捨てる）。上限を超えていれば、子を捨てて
   *   同じ件を新しい子で実行する（超過は件のせいではなく、待機のあいだに起きたため。件を task_out_of_memory にしない）。新しい子は ready の確認を通るので、無限の作り直しにはならない。
   *   子がすでに死んでいる（終了済み・ゾンビ）なら、終了の処理（close）に任せる（死んだ子は入力を処理できない）。
   * - result: 読めなければ、また子がすでに終了済みなら、ピークを確かめられないので拒否する（出力を通さない）。
   * rejectWith を渡すと、子を捨てるとき件にはその失敗を返す（件自身の失敗の段階で使う。理由は onEvent にだけ残る）。
   */
  function checkMemory(slot, worker, phase, rejectWith) {
    if (slot.worker !== worker) return false;
    const exited = isExited(worker);
    if (exited && phase !== 'result') return false; // 理由の判定は close の処理に任せる
    const m = exited ? null : readMemory(worker.pid);
    if (m === null) {
      if (phase === 'poll' && ++slot.nullPolls <= POLL_NULL_GRACE) return false;
      // 猶予を使い切っても、子が死んでいる（ゾンビ）と /proc で確かめられれば、終了の処理（close）に任せる。
      // 高負荷で親が子の終了を処理するのが遅れただけで、死んだ子は実入力を処理できない。
      // 'dying'（終了の片付け中）は POLL_DYING_GRACE 回だけ追加で待つ。'alive'（生きて計測不能の子）の猶予は延ばさない。
      if (phase === 'poll') {
        const state = liveness(worker.pid);
        if (state === 'dead') return false;
        if (state === 'dying' && ++slot.dyingPolls <= POLL_DYING_GRACE) return false;
      }
      if (phase === 'dispatch' && liveness(worker.pid) === 'dead') return false;
      if (unmeasuredPolicy === 'reject') {
        emit({ reason: 'rss_unmeasured', phase });
        discard(slot, rejectWith ?? ERRORS.unmeasured());
        return true;
      }
      if (!warnedUnmeasured) { warnedUnmeasured = true; emit({ reason: 'rss_unmeasured_allowed_dev', phase }); }
      return false;
    }
    slot.nullPolls = 0;
    slot.dyingPolls = 0;
    if (m.rssBytes <= maxRssBytes && m.hwmBytes <= maxRssBytes) return false;
    const reason = phase !== 'result' && m.rssBytes > maxRssBytes ? 'rss_poll' : 'rss_peak';
    emit({ reason, phase, rssMb: Math.round(m.rssBytes / MB), peakMb: Math.round(m.hwmBytes / MB) });
    if (phase === 'dispatch') {
      replace(slot);
      return true;
    }
    discard(slot, rejectWith ?? ERRORS.oom(reason)); // kill して slot から外す = 再利用しない
    return true;
  }

  /** 待機中の子を捨て、割り当て済みの件（slot.job）はそのまま、新しい子で実行する。件の制限時間のタイマーは動き続ける。 */
  function replace(slot) {
    const worker = slot.worker;
    clearTimeout(slot.startTimer);
    clearInterval(slot.pollTimer);
    slot.worker = null;
    slot.ready = false;
    kill(worker);
    try {
      spawn(slot);
    } catch {
      discard(slot, ERRORS.crashed());
    }
  }

  /** 実行中の件の間、rssPollMs ごとに子のメモリを読む。 */
  function startPoll(slot, worker) {
    clearInterval(slot.pollTimer);
    slot.pollTimer = setInterval(() => { checkMemory(slot, worker, 'poll'); }, rssPollMs);
  }

  /** 子が準備できたあとに、件を送る。 */
  function dispatch(slot, job) {
    const worker = slot.worker;
    startPoll(slot, worker);
    try {
      worker.send({ id: job.id, task: job.task, input: job.input }, (error) => {
        if (error && slot.worker === worker && slot.job === job) discard(slot, ERRORS.crashed());
      });
    } catch {
      if (!worker.connected) {
        discard(slot, ERRORS.crashed());
        return;
      }
      // 複製（シリアライズ）できない入力など。子は無傷なので使い続ける。
      clearTimeout(job.timer);
      clearInterval(slot.pollTimer);
      slot.job = null;
      job.reject(ERRORS.badInput());
      notStarted(job, { child: 'alive', pid: worker.pid ?? null }); // 子は入力を受け取っていない
      pump();
      return;
    }
    job.sent = true; // 通知の有無に関わらず、送信済みかの印（取り消しの phase の判定用）
    // send が同期の例外なく戻った = 入力を子へ渡した。以後、この件の終了の確認はこの子で行う（replace で捨てた古い子ではない）。
    if (job.notify && slot.job === job && !job.dispatched && !job.disposed && !job.waitingExit) {
      job.dispatched = true;
      job.sentTo = worker;
      job.pid = worker.pid ?? null;
      if (job.notify.onDispatch) deliver(job.notify.onDispatch, Object.freeze({ id: job.id, pid: job.pid }));
    }
  }

  // ---- 取り消し（run の signal）。docs/architecture.md「取り消し（signal）」----
  // 待ち行列にいる件は外して拒否（not_started）。子に割り当て済みの件は discard（時間切れと同じ止め方。送った後なら exited / unconfirmed）。
  // すでに決着した件（listener は決着のときに外れている）や、行列にも slot にもいない件には何もしない。止めるのは子と、その子のプロセスグループ（グループ停止が使えない環境では直接の子だけ。その場合の通知は unconfirmed・group_unsupported）。
  function cancel(job) {
    const at = queue.indexOf(job);
    if (at >= 0) {
      queue.splice(at, 1);
      cancelEvent(job, 'queued');
      job.reject(ERRORS.cancelled());
      notStarted(job);
      return;
    }
    const slot = slots.find((s) => s.job === job);
    if (!slot) return;
    cancelEvent(job, job.sent ? 'running' : 'starting');
    discard(slot, ERRORS.cancelled());
  }

  function cancelEvent(job, phase) {
    try { onEvent({ event: 'task_cancel', reason: 'cancelled', phase, id: job.id }); } catch { /* 記録の失敗で処理を止めない */ }
  }

  function kill(worker) {
    try { killChild(worker); } catch { /* すでに終了 */ }
  }

  /**
   * グループ停止の既定の killChild。子（pgid = 子の pid）のグループ全体へ SIGKILL。
   * 子の終了（'exit'。親が回収済み）を見たあとは、ここでは送らない（spawn の 'exit' の listener が、存在確認が成功したときだけ送る）。
   * exitCode / signalCode の確認と process.kill は同じ同期の区間で行うので、単体の子の回収では安全
   * （「確認した時点で回収前」なら送る時点でも子は pid を保持している。ゾンビでも pid・pgid は残る）。
   * まとめて回収されたときは理論上の窓が残る（従来の直接の kill と同じ）。
   * 送信に失敗（ESRCH・EPERM など）したら、直接の子への SIGKILL にフォールバックし、記録する。
   */
  function killGroupOf(worker) {
    if (worker.pid === undefined || worker.exitCode !== null || worker.signalCode !== null) return;
    try {
      signalGroup(worker.pid, 'SIGKILL');
    } catch (error) {
      note({ reason: 'group_kill_failed', pid: worker.pid, code: error?.code ?? null });
      worker.kill('SIGKILL');
    }
  }
  if (groupStop && killChild === defaultKill) killChild = killGroupOf;

  /** グループに生きているプロセス（ゾンビを含む。init が回収するまで）が無い。ESRCH だけを「無い」とする（EPERM・不明は fail closed）。 */
  function groupGone(pid) {
    try { signalGroup(pid, 0); return false; } catch (error) { return error?.code === 'ESRCH'; }
  }

  /** 異常のあった子を捨て（kill）、実行中の件を拒否する。補充は次の割り当てで行う。 */
  function discard(slot, error) {
    const worker = slot.worker;
    const job = slot.job;
    clearTimeout(slot.startTimer);
    clearInterval(slot.pollTimer);
    slot.worker = null;
    slot.job = null;
    slot.ready = false;
    if (job) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    if (worker) kill(worker);
    if (job) awaitExit(job, job.sentTo ?? worker); // 拒否 → kill の順は変えない。通知は子の終了の後
    if (unlimited) {
      for (const queued of queue.splice(0)) {
        queued.reject(ERRORS.unlimited());
        notStarted(queued);
      }
    }
    pump();
  }

  /** 子だけがグループにいると確かめられたか（通知の関数がある件の retained の条件）。 */
  function groupIsOnlyChild(worker) {
    if (!groupStop || !worker || worker.pid === undefined) return false;
    let members;
    try { members = groupMembers(worker.pid); } catch { return false; }
    return Array.isArray(members) && members.length === 1 && members[0] === worker.pid;
  }

  /** 結果を受け取ったあとに子を捨てる（run の決着は変えない）。kill → 終了の確認の順は discard と同じ。 */
  function dropAfterResult(slot, job) {
    const worker = slot.worker;
    clearTimeout(slot.startTimer);
    slot.worker = null;
    slot.ready = false;
    if (worker) kill(worker);
    awaitExit(job, job.sentTo ?? worker);
  }

  function finish(slot, job, error, result) {
    clearTimeout(job.timer);
    clearInterval(slot.pollTimer);
    slot.job = null;
    if (error) job.reject(error);
    else job.resolve(result);
    // 子を使い回すのは、retain が false でなく、通知の関数が無い、または通知のある件でグループに子しかいないと確かめられたとき。
    if (job.retain === false || (job.notify && classify(job) && !groupIsOnlyChild(job.sentTo ?? slot.worker))) dropAfterResult(slot, job);
    else retained(job, job.sentTo ?? slot.worker);
    pump();
  }

  function pump() {
    if (closed) return;
    for (const slot of slots) {
      if (slot.job || queue.length === 0) continue;
      const job = queue.shift();
      // 同じ signal の件が行列に残っていて、先に abort の listener が回った件の discard から pump が呼ばれた場合。子を起動せずに断る。
      if (job.signal?.aborted) {
        cancelEvent(job, 'queued');
        job.reject(ERRORS.cancelled());
        notStarted(job);
        continue;
      }
      try {
        if (!slot.worker) spawn(slot);
      } catch {
        job.reject(ERRORS.crashed());
        const w = slot.worker;
        notStarted(job, { reason: 'spawn_failed', child: w && w.pid !== undefined ? 'alive' : 'none', pid: w?.pid ?? null });
        continue;
      }
      slot.job = job;
      job.timer = setTimeout(() => {
        if (slot.job === job) discard(slot, ERRORS.timeout());
      }, job.timeoutMs);
      // 待機中の子へ送る直前にも、メモリを確かめる（ready の確認のあと、待機のあいだに状態が変わりうる）。
      // true なら、件は拒否された（計測不能）か、新しい子へ移った（超過。ready の後に送られる）。
      if (slot.ready && !checkMemory(slot, slot.worker, 'dispatch')) dispatch(slot, job);
    }
  }

  return {
    /**
     * @param {string} task shared/tasks.js の名前
     * @param {*} input 構造化複製（advanced シリアライズ）できるデータ
     * @param {{timeoutMs?: number, transfer?: ArrayBuffer[], onDispatch?: Function, onDisposition?: Function, signal?: AbortSignal, retain?: boolean}} [opts] transfer は互換のために受け付けるが、子プロセスへは常にコピーで渡す（呼び出し側のバッファは空にならない）
     *   onDispatch({ id, pid }): 入力を子へ渡した直後に最大 1 回。
     *   onDisposition({ id, kind, outcome, reason, dispatched, pid, child, exit, stopped }): run を 1 回呼ぶごとにちょうど 1 回。
     *   kind は not_started | retained | exited | unconfirmed。stopped: true は「入力を受け取った子と、その子のプロセスグループの全員が、この件のためにもう動かないと確かめた」。retained は通知の関数がある件では、グループに子しかいないと /proc の走査で確かめたときだけ（その時点の写し。あとから起きる子孫は見えない）。子以外がいる・読めない・グループ停止が無効なら子を捨てて exited / unconfirmed。通知の関数が無い件は走査しない。retain: false（既定 true。真偽値以外は task_bad_input）は結果を受け取ったあとに必ず子を捨てる（run の決着は変えない。通知は exited / unconfirmed）。保証しないもの: グループから出た子孫・GPU メモリの解放・外部への副作用は保証しない。
     *   signal: abort で件を取り消す（task_cancelled）。渡す前に abort 済みなら子へ送らず拒否。行列にいれば外して not_started。子に割り当て済みならその子を kill し、'exit' を確かめて通知（時間切れと同じ止め方）。止めるのは子とそのプロセスグループ（使えない環境では直接の子だけで、通知は unconfirmed）。AbortSignal でない値は task_bad_input。
     *   どちらもマイクロタスクで呼び、例外は onEvent（task_notify / callback_threw）に残すだけ。run の決着との前後は約束しない。
     */
    run(task, input, { timeoutMs: limit = timeoutMs, onDispatch, onDisposition, signal, retain } = {}) {
      const notify = typeof onDispatch === 'function' || typeof onDisposition === 'function'
        ? { onDispatch: typeof onDispatch === 'function' ? onDispatch : undefined, onDisposition: typeof onDisposition === 'function' ? onDisposition : undefined }
        : null;
      const early = (error) => {
        if (notify) notStarted({ id: null, notify, disposed: false, dispatched: false, outcome: error.code, reason: error.extra?.reason ?? null, done: null });
        return Promise.reject(error);
      };
      if (closed) return early(ERRORS.closed());
      if (unlimited) return early(ERRORS.unlimited());
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TIMER_MS) return early(ERRORS.badInput());
      if ((onDispatch !== undefined && typeof onDispatch !== 'function') || (onDisposition !== undefined && typeof onDisposition !== 'function')) return early(ERRORS.badInput());
      if (signal !== undefined && !(signal instanceof AbortSignal)) return early(ERRORS.badInput());
      if (retain !== undefined && typeof retain !== 'boolean') return early(ERRORS.badInput());
      if (!custom && !findTask(task)) return early(ERRORS.unknown());
      if (signal?.aborted) return early(ERRORS.cancelled()); // 子へは送らない
      // 空いている子があれば待たずに始まるので、待ちに数えない（maxQueue: 0 は「待たせない」）。
      const idle = slots.filter((s) => !s.job).length;
      if (queue.length - idle >= maxQueue) return early(ERRORS.busy());
      return new Promise((resolve, reject) => {
        const job = { id: nextId++, task, input, timeoutMs: limit, resolve, reject, timer: null, signal, sent: false, retain: retain !== false };
        if (signal) {
          // 件が決着したら（成功・失敗・時間切れ・close のどれでも）listener を外す。signal を渡さない件には何も足さない。
          const onAbort = () => cancel(job);
          const settle = { resolve: job.resolve, reject: job.reject };
          job.resolve = (value) => { signal.removeEventListener('abort', onAbort); settle.resolve(value); };
          job.reject = (error) => { signal.removeEventListener('abort', onAbort); settle.reject(error); };
          signal.addEventListener('abort', onAbort, { once: true });
        }
        if (notify) attachNotify(job, notify);
        queue.push(job);
        pump();
      });
    },
    /** 全ての子を止め（kill し、終了を待つ）、待ちと実行中の件を拒否する。通知の関数を渡した件があれば、その通知を配り終えてから戻る（通知の確認は exitConfirmMs が上限。close() 自体は子の 'close' を上限なしで待つ）。 */
    async close() {
      if (closed) return;
      closed = true;
      for (const job of queue.splice(0)) {
        job.reject(ERRORS.closed());
        notStarted(job);
      }
      for (const slot of slots) {
        const { worker, job } = slot;
        clearTimeout(slot.startTimer);
        clearInterval(slot.pollTimer);
        slot.worker = null;
        slot.job = null;
        slot.ready = false;
        if (job) {
          clearTimeout(job.timer);
          job.reject(ERRORS.closed());
        }
        if (worker) kill(worker);
        if (job) awaitExit(job, job.sentTo ?? worker);
      }
      // 捨てた子（時間切れなどで kill 済み）も含め、終了を待つ。
      // 子は unref 済みなので、終了を待つあいだはタイマーでプロセスを保持する（保持しないと、待ちが終わらないままプロセスが終了する）。
      const hold = setInterval(() => {}, 1000);
      try {
        await Promise.all([...alive].map((w) => new Promise((resolve) => {
          if (w.exitCode !== null || w.signalCode !== null) resolve();
          else w.once('close', resolve);
        })).concat([...outstanding].map((job) => job.settled)));
      } finally { clearInterval(hold); }
    },
    stats() {
      return {
        size,
        workers: slots.filter((s) => s.worker).length,
        busy: slots.filter((s) => s.job).length,
        queued: queue.length,
        closed,
      };
    },
  };
}
