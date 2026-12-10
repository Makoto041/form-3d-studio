// 試験専用: 子プロセスで動かし、終了の挙動・ヒープ上限を確かめるための小さなスクリプト。node test/task-child.fixture.js <場面>
import { createTaskPool, createTaskPoolForTest } from '../server/tasks/pool.js';

const FIXTURE = new URL('./task-worker.fixture.js', import.meta.url);
const cube = {
  v: [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0], [0, 0, 2], [2, 0, 2], [2, 2, 2], [0, 2, 2]],
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
};
const code = (promise) => promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, code: error.code ?? error.name }));
const out = (value) => console.log(JSON.stringify(value));

const scenario = process.argv[2];
if (scenario === 'idle-exit') {
  // 製品のワーカーで 1 件動かし、close せずに main を抜ける。プロセスは終了するはず。
  const pool = createTaskPool({ size: 1 });
  out(await code(pool.run('mesh.check', { mesh: cube })));
} else if (scenario === 'running-keeps-alive') {
  // 実行中の件があるまま main を抜ける。結果が返るまでプロセスは残るはず。
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false });
  code(pool.run('slow', { ms: 800, tag: 'done' })).then(out);
} else if (scenario === 'product-heap') {
  // 製品の createTaskPool。NODE_OPTIONS の有無で、実行できるか task_unlimited で拒否されるか。
  // 3 つ目の引数で old の上限（MB）を変えられる（既定は 64）。
  const pool = createTaskPool({ size: 1, maxOldGenerationSizeMb: process.argv[3] ? Number(process.argv[3]) : 64 });
  out(await code(pool.run('mesh.check', { mesh: cube })));
  await pool.close();
} else if (scenario === 'heap-limit') {
  // ワーカーの heap_size_limit と、上限超過の実際の停止。
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, maxOldGenerationSizeMb: 32, timeoutMs: 20000 });
  const limit = await code(pool.run('heapLimit', null));
  const oom = await code(pool.run('alloc', null));
  out({ limit, oom });
  await pool.close();
} else {
  throw new Error('unknown scenario');
}
