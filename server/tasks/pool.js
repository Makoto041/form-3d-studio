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
// ヒープ全体の上限（heap_size_limit）は「old generation の上限 + young generation の分」。young generation の既定値は
// Node の版で違う（Node 22 は 32MB で、合計は old + 約 48MB。より新しい版では既定が大きく、old 32 で合計 224MB になる例がある）ので、
// young generation も明示して、合計が版によらず見積もれるようにする（実測 Node 22: young 32 → old + 48MB、young 16 → old + 24MB）。
// NODE_OPTIONS=--max-old-space-size=… は、ワーカーの resourceLimits を黙って上書きする（実測: 約 8.6GB になる）。
// 合計が「old の上限 + young の 4 倍 + 64MB」を超えるときは、上限が効いていないと見なして使わない。
const YOUNG_GENERATION_MB = 32;
const HEAP_SLACK_MB = 64;
/** 上限が効いていると見なす heap_size_limit の最大（MB）。 */
export const heapCeilingMb = (maxOldGenerationSizeMb) => maxOldGenerationSizeMb + 4 * YOUNG_GENERATION_MB + HEAP_SLACK_MB;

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

  function spawn(slot) {
    const worker = new Worker(file, { resourceLimits: { maxOldGenerationSizeMb, maxYoungGenerationSizeMb: YOUNG_GENERATION_MB } });
    slot.worker = worker;
    slot.ready = false;
    worker.on('message', (msg) => {
      if (slot.worker !== worker) return;
      if (msg?.ready === true) {
        const limitMb = Number(msg.heapLimit) / 1048576;
        if (checkHeap && !(limitMb <= heapCeilingMb(maxOldGenerationSizeMb))) {
          unlimited = true;
          discard(slot, ERRORS.unlimited());
          return;
        }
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
