// 試験専用: 子プロセスで動かし、終了の挙動・ヒープ上限を確かめるための小さなスクリプト。node test/task-child.fixture.js <場面>
import { createTaskPoolForTest } from '../server/tasks/pool.js';
import { createDevTaskPool as createTaskPool } from './task-dev-pool.js';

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
} else if (scenario === 'idle-exit-kids') {
  // idle-exit と同じく close せずに main を抜ける。抜ける前に、自分の子（プールの子）の pid を知らせる（試験が、子が残らないかを見る）。
  const { execFileSync } = await import('node:child_process');
  const pool = createTaskPool({ size: 1 });
  const result = await code(pool.run('mesh.check', { mesh: cube }));
  const kids = execFileSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
  out({ ok: result.ok, kids });
} else if (scenario === 'running-keeps-alive') {
  // 実行中の件があるまま main を抜ける。結果が返るまでプロセスは残るはず。
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false });
  code(pool.run('slow', { ms: 800, tag: 'done' })).then(out);
} else if (scenario === 'product-heap') {
  // 製品のワーカーを起こす createDevTaskPool（test/task-dev-pool.js。製品の createTaskPool に、メモリを読めない開発機向けの解除だけを足したもの）。NODE_OPTIONS の有無で、実行できるか task_unlimited で拒否されるか。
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
} else if (scenario === 'orphan') {
  // 子を 1 体起動して親の pid を知らせ、そのまま生き続ける（試験が親を SIGKILL して、子が残らないかを見る）。
  // 3 つ目の引数が 'spin' なら、子は無限ループの最中。
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, timeoutMs: 600000 });
  await pool.run('echo', 1);
  if (process.argv[3] === 'spin') { pool.run('spin', null).catch(() => {}); await new Promise((r) => setTimeout(r, 300)); }
  out({ pid: process.pid });
  // 3 つ目の引数が 'spin' のあとの 4 つ目が 'throw' なら、親は stdin に 1 行（試験の合図）が来たら未捕捉の例外で落ちる。
  // 落ちる時機は試験が決める（時間待ちにすると、遅い環境で子を数える前に親が落ちる）。
  if (process.argv[4] === 'throw') process.stdin.once('data', () => { throw new Error('boom'); });
  else setInterval(() => {}, 1 << 30);
} else if (scenario === 'badexec') {
  // 子を起動できない（存在しない execPath）。未捕捉の例外を出さず task_crashed になり、close() が戻るはず。
  let uncaught = null;
  process.on('uncaughtException', (e) => { uncaught = e.code ?? e.name; });
  process.execPath = '/nonexistent/node';
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, timeoutMs: 5000 });
  const result = await code(pool.run('echo', 1));
  await pool.close();
  await new Promise((r) => setTimeout(r, 100));
  out({ result, uncaught });
} else {
  throw new Error('unknown scenario');
}
