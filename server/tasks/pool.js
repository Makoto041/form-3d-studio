// 重い処理を worker_threads に隔離して実行するプール。時間切れ・ヒープ超過・異常終了を決まったコードで返す。
// まだ既存の処理（server/app.js など）には配線していない。
import { Worker } from 'node:worker_threads';
import { AppError } from '../errors.js';
import { findTask } from '../../shared/tasks.js';

const DEFAULT_WORKER = new URL('./worker.js', import.meta.url);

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
const PROBE_TIMEOUT_MS = 10000; // 確認用のワーカーの起動を待つ上限
// ヒープ全体の上限（heap_size_limit）は「old generation の上限 + young generation の分」。young generation の既定値は
// Node の版で違うので、young generation も明示する（実測 Node 22.16 / 22.23 / 24.22: young 32 → old + 48MB）。
//
// 親プロセスのヒープ指定は、ワーカーの resourceLimits を黙って上書きする（NODE_OPTIONS でも起動引数でも同じ。実測）:
//   --max-old-space-size=N（_ 区切りも同じ） → ワーカーの old は N になる（設定より大きくも小さくもなる）
//   --max-heap-size=N                         → 合計が N になる
//   --max-semi-space-size=N                   → old は設定どおりだが、young が大きくなる
// そこで、上限が効いているかを「実測」で確かめてから件を送る（fail closed）。効いていると見なすのは次のどちらか:
//   (1) 設定に従っている: old を HEAP_PROBE_STEP_MB だけ小さくした確認用のワーカーとの heap_size_limit の差が、ちょうどその分で、
//       かつ young の分（heap_size_limit - old）が 0 以上・young の指定の 2 倍以下（実測は 1.5 倍。版の差の余裕を少しだけ見る）。
//       上書きされていると、old を変えても heap_size_limit が変わらない（差が 0 になる）ので、上書きの大きさによらず見分けられる。
//   (2) 設定より厳しい: heap_size_limit が、設定した old 以下（親の指定が小さいとき。ヒープ全体が設定より小さい）。
// どちらでもない・確かめられないときは task_unlimited で拒否する。親の指定が設定よりわずかに小さいとき（例: old 256 に対して 250）も
// (1)(2) のどちらにも当たらないので拒否する（安全側。指定を外すか、FORM_TASK_HEAP_MB を合わせる）。
// 対象は V8 のヒープだけ。ヒープ外（ArrayBuffer・WASM のメモリなど）とプロセス全体のメモリは、この上限の対象外。
const YOUNG_GENERATION_MB = 32;
const HEAP_PROBE_STEP_MB = 8;
const MB = 1048576;

/**
 * 上限が効いているかの判定（純粋な関数）。limitBytes は対象のワーカー、probeLimitBytes は old を HEAP_PROBE_STEP_MB 小さくした
 * 確認用のワーカーの heap_size_limit。数値でない・有限でないものは「分からない」として false。
 */
export function heapLimitEffective({ maxOldGenerationSizeMb, limitBytes, probeLimitBytes }) {
  if (![limitBytes, probeLimitBytes].every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)) return false;
  const old = maxOldGenerationSizeMb * MB;
  if (limitBytes <= old) return true; // (2) 設定より厳しい
  const young = limitBytes - old;
  return limitBytes - probeLimitBytes === HEAP_PROBE_STEP_MB * MB && young <= 2 * YOUNG_GENERATION_MB * MB; // (1)
}

function integer(name, value, min, max) {
  if (!Number.isInteger(value)) throw new TypeError(`${name} は整数にしてください。`);
  if (value < min || value > max) throw new RangeError(`${name} は ${min}〜${max} の範囲にしてください。`);
  return value;
}

/**
 * @param {object} [options]
 * @param {number} [options.size] 同時に動かすワーカー数（1〜64）
 * @param {number} [options.timeoutMs] 1 件あたりの既定の制限時間（1〜2^31-1）
 * @param {number} [options.maxOldGenerationSizeMb] ワーカー 1 体のヒープ上限（16〜65536）。
 *   ヒープ外（ArrayBuffer など）は対象外。NODE_OPTIONS のヒープ指定で上限が効かないときは task_unlimited で拒否する。
 * @param {number} [options.maxQueue] 待ち行列の上限（0〜100000。超えたら task_busy で即拒否）
 * 不正な値は TypeError / RangeError。
 */
export function createTaskPool(options = {}) {
  const { size, timeoutMs, maxOldGenerationSizeMb, maxQueue } = options;
  return makePool({ size, timeoutMs, maxOldGenerationSizeMb, maxQueue }, { file: DEFAULT_WORKER, custom: false, checkHeap: true });
}

/**
 * 試験専用。ワーカーの入口（workerFile）を差し替える。製品のコード・設定・HTTP の入力からは使わない。
 * 差し替えたときは、タスク名の事前照合（shared/tasks.js）を行わず、ワーカー側の判定に任せる。
 * checkHeap: false にすると、ヒープ上限が効いているかの確認（task_unlimited）を行わない。
 */
export function createTaskPoolForTest({ workerFile, checkHeap = true, ...options } = {}) {
  if (workerFile === undefined) throw new TypeError('workerFile が必要です。');
  return makePool(options, { file: workerFile, custom: true, checkHeap });
}

function makePool(options, { file, custom, checkHeap }) {
  const size = integer('size', options.size === undefined ? 1 : options.size, 1, 64);
  const timeoutMs = integer('timeoutMs', options.timeoutMs === undefined ? 30000 : options.timeoutMs, 1, MAX_TIMER_MS);
  const maxOldGenerationSizeMb = integer('maxOldGenerationSizeMb', options.maxOldGenerationSizeMb === undefined ? 256 : options.maxOldGenerationSizeMb, 16, 65536);
  const maxQueue = integer('maxQueue', options.maxQueue === undefined ? 16 : options.maxQueue, 0, 100000);
  const slots = Array.from({ length: size }, () => ({ worker: null, job: null, ready: false }));
  const queue = [];
  let closed = false;
  let unlimited = false; // ヒープ上限が効かないと分かったら、以後は実行しない（fail closed）
  let nextId = 1;

  /**
   * old を HEAP_PROBE_STEP_MB 小さくした確認用のワーカーを 1 回だけ起動し、その heap_size_limit を得る（プールごとに 1 回）。
   * 得られなければ null。件は送らない（起動の知らせを受けたら止める）。
   */
  let probe = null;
  function calibrate() {
    probe ??= new Promise((resolve) => {
      let done = false;
      let worker;
      const end = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        worker?.terminate().catch(() => {});
        resolve(value);
      };
      const timer = setTimeout(() => end(null), PROBE_TIMEOUT_MS);
      timer.unref?.();
      try {
        worker = new Worker(file, { resourceLimits: { maxOldGenerationSizeMb: maxOldGenerationSizeMb - HEAP_PROBE_STEP_MB, maxYoungGenerationSizeMb: YOUNG_GENERATION_MB } });
      } catch {
        end(null);
        return;
      }
      worker.on('message', (msg) => { if (msg?.ready === true) end(typeof msg.heapLimit === 'number' ? msg.heapLimit : null); });
      worker.on('error', () => end(null));
      worker.on('exit', () => end(null));
      worker.unref();
    });
    return probe;
  }

  function spawn(slot) {
    const worker = new Worker(file, { resourceLimits: { maxOldGenerationSizeMb, maxYoungGenerationSizeMb: YOUNG_GENERATION_MB } });
    slot.worker = worker;
    slot.ready = false;
    worker.on('message', (msg) => {
      if (slot.worker !== worker) return;
      if (msg?.ready === true) {
        if (!checkHeap) {
          slot.ready = true;
          if (slot.job) dispatch(slot, slot.job);
          return;
        }
        calibrate().then((probeLimitBytes) => {
          if (slot.worker !== worker) return;
          if (probeLimitBytes === null) {
            // 確かめられなかった（確認用のワーカーが起動しない・応答しない）。分からないまま実行しない。次の割り当てで確かめ直す。
            probe = null;
            discard(slot, ERRORS.unlimited());
            return;
          }
          if (!heapLimitEffective({ maxOldGenerationSizeMb, limitBytes: Number(msg.heapLimit), probeLimitBytes })) {
            unlimited = true;
            discard(slot, ERRORS.unlimited());
            return;
          }
          slot.ready = true;
          if (slot.job) dispatch(slot, slot.job);
        });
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
    worker.on('error', (error) => {
      if (slot.worker !== worker) return;
      const oom = error?.code === 'ERR_WORKER_OUT_OF_MEMORY';
      discard(slot, oom ? ERRORS.oom() : ERRORS.crashed());
    });
    worker.on('exit', () => {
      if (slot.worker !== worker) return;
      discard(slot, ERRORS.crashed());
    });
    // listener を付け終えてから unref する（あとから 'message' を付けると再び ref されるため）。
    // ワーカーがプロセスの終了を妨げない。実行中は各件のタイマーが保持する。
    worker.unref();
    return worker;
  }

  /** ワーカーの準備ができたあとに、件を送る。 */
  function dispatch(slot, job) {
    try {
      slot.worker.postMessage({ id: job.id, task: job.task, input: job.input }, job.transfer);
    } catch {
      // 構造化複製できない入力など。ワーカーは無傷なので使い続ける。
      clearTimeout(job.timer);
      slot.job = null;
      job.reject(ERRORS.badInput());
      pump();
    }
  }

  /** 異常のあったワーカーを捨て、実行中の件を拒否する。補充は次の割り当てで行う。 */
  function discard(slot, error) {
    const worker = slot.worker;
    const job = slot.job;
    slot.worker = null;
    slot.job = null;
    slot.ready = false;
    if (job) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    if (worker) worker.terminate().catch(() => {});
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
     * @param {*} input 構造化複製できるデータ
     * @param {{timeoutMs?: number, transfer?: ArrayBuffer[]}} [opts] transfer の ArrayBuffer は呼び出し側で使えなくなる
     */
    run(task, input, { timeoutMs: limit = timeoutMs, transfer = [] } = {}) {
      if (closed) return Promise.reject(ERRORS.closed());
      if (unlimited) return Promise.reject(ERRORS.unlimited());
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TIMER_MS) return Promise.reject(ERRORS.badInput());
      if (!custom && !findTask(task)) return Promise.reject(ERRORS.unknown());
      // 空いているワーカーがあれば待たずに始まるので、待ちに数えない（maxQueue: 0 は「待たせない」）。
      const idle = slots.filter((s) => !s.job).length;
      if (queue.length - idle >= maxQueue) return Promise.reject(ERRORS.busy());
      return new Promise((resolve, reject) => {
        queue.push({ id: nextId++, task, input, transfer, timeoutMs: limit, resolve, reject, timer: null });
        pump();
      });
    },
    /** 全ワーカーを止め、待ちと実行中の件を拒否する。 */
    async close() {
      if (closed) return;
      closed = true;
      for (const job of queue.splice(0)) job.reject(ERRORS.closed());
      const stops = [];
      for (const slot of slots) {
        const { worker, job } = slot;
        slot.worker = null;
        slot.job = null;
        if (job) {
          clearTimeout(job.timer);
          job.reject(ERRORS.closed());
        }
        if (worker) stops.push(worker.terminate().catch(() => {}));
      }
      await Promise.all(stops);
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
