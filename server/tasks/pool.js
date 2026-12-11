// 重い処理を子プロセス（child_process.fork）に隔離して実行するプール。時間切れ・ヒープ超過・異常終了を決まったコードで返す。
// まだ既存の処理（server/app.js など）には配線していない。
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AppError } from '../errors.js';
import { findTask } from '../../shared/tasks.js';

const DEFAULT_WORKER = fileURLToPath(new URL('./worker.js', import.meta.url));

const fail = (status, code, message) => new AppError(status, code, message);
const ERRORS = {
  busy: () => fail(503, 'task_busy', '処理が混み合っています。しばらくしてからやり直してください。'),
  closed: () => fail(503, 'task_closed', '処理の受付を終了しています。'),
  timeout: () => fail(504, 'task_timeout', '処理が時間内に終わらなかったため、中止しました。'),
  oom: () => fail(500, 'task_out_of_memory', '処理がメモリの上限を超えたため、中止しました。'),
  crashed: () => fail(500, 'task_crashed', '処理が異常終了しました。'),
  unknown: () => fail(400, 'unknown_task', '未対応のタスクです。'),
  failed: () => fail(500, 'task_failed', 'タスクの実行に失敗しました。'),
  unlimited: () => fail(503, 'task_unlimited', '処理のメモリ上限を設定できないため、実行しません。'),
  badInput: () => fail(400, 'task_bad_input', 'タスクの入力が不正です。'),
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
 * 不正な値は TypeError / RangeError。
 */
export function createTaskPool(options = {}) {
  const { size, timeoutMs, maxOldGenerationSizeMb, maxQueue } = options;
  return makePool({ size, timeoutMs, maxOldGenerationSizeMb, maxQueue }, { file: DEFAULT_WORKER, custom: false, checkHeap: true, startTimeoutMs: START_TIMEOUT_MS });
}

/**
 * 試験専用。子プロセスの入口（workerFile。パスか file URL）を差し替える。製品のコード・設定・HTTP の入力からは使わない。
 * 差し替えたときは、タスク名の事前照合（shared/tasks.js）を行わず、子の側の判定に任せる。
 * checkHeap: false にすると、ヒープ上限が効いているかの確認（task_unlimited）を行わない。
 * startTimeoutMs は起動の知らせ（ready）を待つ上限（既定は製品と同じ）。
 */
export function createTaskPoolForTest({ workerFile, checkHeap = true, startTimeoutMs = START_TIMEOUT_MS, ...options } = {}) {
  if (workerFile === undefined) throw new TypeError('workerFile が必要です。');
  const file = workerFile instanceof URL ? fileURLToPath(workerFile) : String(workerFile);
  return makePool(options, { file, custom: true, checkHeap, startTimeoutMs });
}

function makePool(options, { file, custom, checkHeap, startTimeoutMs }) {
  const size = integer('size', options.size === undefined ? 1 : options.size, 1, 64);
  const timeoutMs = integer('timeoutMs', options.timeoutMs === undefined ? 30000 : options.timeoutMs, 1, MAX_TIMER_MS);
  const maxOldGenerationSizeMb = integer('maxOldGenerationSizeMb', options.maxOldGenerationSizeMb === undefined ? 256 : options.maxOldGenerationSizeMb, 16, 65536);
  const maxQueue = integer('maxQueue', options.maxQueue === undefined ? 16 : options.maxQueue, 0, 100000);
  const slots = Array.from({ length: size }, () => ({ worker: null, job: null, ready: false, startTimer: null }));
  const queue = [];
  const alive = new Set(); // 起動してから終了（close）するまでの子。捨てた子も、終了を確かめるまで入れておく。
  let closed = false;
  let unlimited = false; // ヒープ上限が効かないと分かったら、以後は実行しない（fail closed）
  let nextId = 1;

  function spawn(slot) {
    // env は空（NODE_OPTIONS も、秘密を含みうる親の環境変数も渡さない）。標準出力は捨て、標準エラーは末尾だけ読む（親のログに流さない）。
    const worker = fork(file, [], {
      serialization: 'advanced',
      execArgv: [`--max-old-space-size=${maxOldGenerationSizeMb}`, `--max-semi-space-size=${SEMI_SPACE_MB}`],
      env: {},
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    });
    alive.add(worker);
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
        slot.ready = true;
        if (slot.job) dispatch(slot, slot.job);
        return;
      }
      const job = slot.job;
      if (!job || msg?.id !== job.id) return;
      if (msg.ok) finish(slot, job, null, msg.result);
      else {
        const code = msg.error?.code;
        finish(slot, job, code === 'unknown_task' ? ERRORS.unknown() : ERRORS.failed());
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

  /** 子が準備できたあとに、件を送る。 */
  function dispatch(slot, job) {
    const worker = slot.worker;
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
      slot.job = null;
      job.reject(ERRORS.badInput());
      pump();
    }
  }

  function kill(worker) {
    try { worker.kill('SIGKILL'); } catch { /* すでに終了 */ }
  }

  /** 異常のあった子を捨て（kill）、実行中の件を拒否する。補充は次の割り当てで行う。 */
  function discard(slot, error) {
    const worker = slot.worker;
    const job = slot.job;
    clearTimeout(slot.startTimer);
    slot.worker = null;
    slot.job = null;
    slot.ready = false;
    if (job) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    if (worker) kill(worker);
    if (unlimited) for (const queued of queue.splice(0)) queued.reject(ERRORS.unlimited());
    pump();
  }

  function finish(slot, job, error, result) {
    clearTimeout(job.timer);
    slot.job = null;
    if (error) job.reject(error);
    else job.resolve(result);
    pump();
  }

  function pump() {
    if (closed) return;
    for (const slot of slots) {
      if (slot.job || queue.length === 0) continue;
      const job = queue.shift();
      try {
        if (!slot.worker) spawn(slot);
      } catch {
        job.reject(ERRORS.crashed());
        continue;
      }
      slot.job = job;
      job.timer = setTimeout(() => {
        if (slot.job === job) discard(slot, ERRORS.timeout());
      }, job.timeoutMs);
      if (slot.ready) dispatch(slot, job);
    }
  }

  return {
    /**
     * @param {string} task shared/tasks.js の名前
     * @param {*} input 構造化複製（advanced シリアライズ）できるデータ
     * @param {{timeoutMs?: number, transfer?: ArrayBuffer[]}} [opts] transfer は互換のために受け付けるが、子プロセスへは常にコピーで渡す（呼び出し側のバッファは空にならない）
     */
    run(task, input, { timeoutMs: limit = timeoutMs } = {}) {
      if (closed) return Promise.reject(ERRORS.closed());
      if (unlimited) return Promise.reject(ERRORS.unlimited());
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TIMER_MS) return Promise.reject(ERRORS.badInput());
      if (!custom && !findTask(task)) return Promise.reject(ERRORS.unknown());
      // 空いている子があれば待たずに始まるので、待ちに数えない（maxQueue: 0 は「待たせない」）。
      const idle = slots.filter((s) => !s.job).length;
      if (queue.length - idle >= maxQueue) return Promise.reject(ERRORS.busy());
      return new Promise((resolve, reject) => {
        queue.push({ id: nextId++, task, input, timeoutMs: limit, resolve, reject, timer: null });
        pump();
      });
    },
    /** 全ての子を止め（kill し、終了を待つ）、待ちと実行中の件を拒否する。 */
    async close() {
      if (closed) return;
      closed = true;
      for (const job of queue.splice(0)) job.reject(ERRORS.closed());
      for (const slot of slots) {
        const { worker, job } = slot;
        clearTimeout(slot.startTimer);
        slot.worker = null;
        slot.job = null;
        slot.ready = false;
        if (job) {
          clearTimeout(job.timer);
          job.reject(ERRORS.closed());
        }
        if (worker) kill(worker);
      }
      // 捨てた子（時間切れなどで kill 済み）も含め、終了を待つ。
      // 子は unref 済みなので、終了を待つあいだはタイマーでプロセスを保持する（保持しないと、待ちが終わらないままプロセスが終了する）。
      const hold = setInterval(() => {}, 1000);
      try {
        await Promise.all([...alive].map((w) => new Promise((resolve) => {
          if (w.exitCode !== null || w.signalCode !== null) resolve();
          else w.once('close', resolve);
        })));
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
