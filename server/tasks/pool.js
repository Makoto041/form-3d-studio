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
};

/**
 * @param {object} [options]
 * @param {number} [options.size] 同時に動かすワーカー数
 * @param {number} [options.timeoutMs] 1 件あたりの既定の制限時間
 * @param {number} [options.maxOldGenerationSizeMb] ワーカー 1 体のヒープ上限
 * @param {number} [options.maxQueue] 待ち行列の上限（超えたら task_busy で即拒否）
 * @param {URL|string} [options.workerFile] 試験専用: ワーカーの入口を差し替える。設定・HTTP の入力からは渡さない。
 *   差し替えたときは、タスク名の事前照合（shared/tasks.js）を行わず、ワーカー側の判定に任せる。
 */
export function createTaskPool({ size = 1, timeoutMs = 30000, maxOldGenerationSizeMb = 256, maxQueue = 16, workerFile } = {}) {
  const custom = workerFile !== undefined;
  const file = custom ? workerFile : DEFAULT_WORKER;
  const slots = Array.from({ length: size }, () => ({ worker: null, job: null }));
  const queue = [];
  let closed = false;
  let nextId = 1;

  function spawn(slot) {
    const worker = new Worker(file, { resourceLimits: { maxOldGenerationSizeMb } });
    worker.unref(); // ワーカーがプロセスの終了を妨げない（実行中は各件のタイマーが保持する）
    slot.worker = worker;
    worker.on('message', (msg) => {
      const job = slot.job;
      if (slot.worker !== worker || !job || msg?.id !== job.id) return;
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
    return worker;
  }

  /** 異常のあったワーカーを捨て、実行中の件を拒否する。補充は次の割り当てで行う。 */
  function discard(slot, error) {
    const worker = slot.worker;
    const job = slot.job;
    slot.worker = null;
    slot.job = null;
    if (job) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    if (worker) worker.terminate().catch(() => {});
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
      let worker = slot.worker;
      try {
        worker ??= spawn(slot);
      } catch {
        job.reject(ERRORS.crashed());
        continue;
      }
      slot.job = job;
      job.timer = setTimeout(() => {
        if (slot.job === job) discard(slot, ERRORS.timeout());
      }, job.timeoutMs);
      try {
        worker.postMessage({ id: job.id, task: job.task, input: job.input }, job.transfer);
      } catch {
        // 構造化複製できない入力など。ワーカーは無傷なので使い続ける。
        clearTimeout(job.timer);
        slot.job = null;
        job.reject(fail(400, 'task_bad_input', 'タスクの入力が不正です。'));
        pump();
      }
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
