// 別スレッドのタスクプール（server/tasks/）。危険なタスクは test/task-worker.fixture.js 側にだけある。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskPool } from '../server/tasks/pool.js';
import { findTask, taskNames } from '../shared/tasks.js';
import { loadConfig } from '../server/config.js';
import { AppError } from '../server/errors.js';

const FIXTURE = new URL('./task-worker.fixture.js', import.meta.url);
const rejection = async (promise) => {
  try { await promise; } catch (error) { return error; }
  return assert.fail('拒否されるはずが成功した');
};
const withPool = async (options, fn) => {
  const pool = createTaskPool(options);
  try { return await fn(pool); } finally { await pool.close(); }
};
const cube = () => ({
  v: [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0], [0, 0, 2], [2, 0, 2], [2, 2, 2], [0, 2, 2]],
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});

test('固定の一覧: 名前の照合は一覧の中だけ', () => {
  assert.deepEqual([...taskNames()].sort(), ['echo', 'mesh.check', 'sum']);
  for (const bad of ['constructor', '__proto__', 'toString', '../x.js', 'file:///etc/passwd', '', 5, null]) assert.equal(findTask(bad), null, String(bad));
});

test('正常: 製品の一覧のタスクが別スレッドで動く', async () => {
  await withPool({ size: 1 }, async (pool) => {
    assert.deepEqual(await pool.run('echo', { a: [1, 2, { b: 'c' }] }), { a: [1, 2, { b: 'c' }] });
    assert.equal(await pool.run('sum', { n: 100 }), 5050);
    const check = await pool.run('mesh.check', { mesh: cube() });
    assert.equal(check.watertight, true);
  });
});

test('未知のタスク名は、ワーカーに送らず拒否する', async () => {
  await withPool({ size: 1 }, async (pool) => {
    for (const name of ['nope', 'constructor', '../worker.js', 'spin']) {
      const error = await rejection(pool.run(name, {}));
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'unknown_task');
    }
    assert.equal(pool.stats().workers, 0);
  });
});

test('タスクの例外: task_failed で、メッセージに入力の中身を含めない。ワーカーは使い続けられる', async () => {
  await withPool({ size: 1, workerFile: FIXTURE }, async (pool) => {
    const error = await rejection(pool.run('throws', { password: 'hunter2' }));
    assert.equal(error.code, 'task_failed');
    assert.ok(!error.message.includes('hunter2') && !error.message.includes('secret'));
    assert.equal(await pool.run('echo', 7), 7);
  });
});

test('時間切れ: 無限ループを止め、task_timeout で拒否し、その後のタスクが動く', async () => {
  await withPool({ size: 1, timeoutMs: 5000, workerFile: FIXTURE }, async (pool) => {
    const started = Date.now();
    const error = await rejection(pool.run('spin', null, { timeoutMs: 300 }));
    assert.equal(error.code, 'task_timeout');
    assert.ok(Date.now() - started < 4000);
    assert.equal(await pool.run('echo', 'after'), 'after');
  });
});

test('ワーカーの異常終了: task_crashed で拒否し、プールは使い続けられる', async () => {
  await withPool({ size: 1, workerFile: FIXTURE }, async (pool) => {
    assert.equal((await rejection(pool.run('exit', null))).code, 'task_crashed');
    assert.equal(await pool.run('echo', 'ok'), 'ok');
  });
});

test('ヒープ上限の超過: task_out_of_memory で拒否し、プールは使い続けられる', async () => {
  await withPool({ size: 1, timeoutMs: 20000, maxOldGenerationSizeMb: 32, workerFile: FIXTURE }, async (pool) => {
    const error = await rejection(pool.run('alloc', null));
    assert.equal(error.code, 'task_out_of_memory');
    assert.equal(await pool.run('echo', 'alive'), 'alive');
  });
});

test('待ち行列の上限: 超えた分は task_busy で即拒否し、受け付けた分は完了する', async () => {
  await withPool({ size: 1, maxQueue: 2, workerFile: FIXTURE }, async (pool) => {
    const first = pool.run('slow', { ms: 300, tag: 'a' }); // すぐワーカーに割り当てられる
    const q1 = pool.run('echo', 'b');
    const q2 = pool.run('echo', 'c');
    const error = await rejection(pool.run('echo', 'd'));
    assert.equal(error.code, 'task_busy');
    assert.deepEqual(await Promise.all([first, q1, q2]), ['a', 'b', 'c']);
  });
});

test('待ち行列 0: 空きがあれば実行し、ふさがっていれば即拒否する', async () => {
  await withPool({ size: 1, maxQueue: 0, workerFile: FIXTURE }, async (pool) => {
    const first = pool.run('slow', { ms: 300, tag: 'a' });
    assert.equal((await rejection(pool.run('echo', 'b'))).code, 'task_busy');
    assert.equal(await first, 'a');
    assert.equal(await pool.run('echo', 'c'), 'c');
  });
});

test('close(): 待ちと実行中を拒否し、以後は task_closed。二重の close も安全', async () => {
  const pool = createTaskPool({ size: 1, timeoutMs: 20000, workerFile: FIXTURE });
  const running = rejection(pool.run('spin', null));
  const waiting = rejection(pool.run('echo', 1));
  await new Promise((r) => setTimeout(r, 200));
  await pool.close();
  assert.equal((await running).code, 'task_closed');
  assert.equal((await waiting).code, 'task_closed');
  assert.equal((await rejection(pool.run('echo', 1))).code, 'task_closed');
  await pool.close();
  assert.equal(pool.stats().workers, 0);
});

test('同時実行: 結果を取り違えない', async () => {
  await withPool({ size: 3, maxQueue: 100 }, async (pool) => {
    const inputs = Array.from({ length: 40 }, (_, i) => i * 1000 + 10);
    const results = await Promise.all(inputs.map((n) => pool.run('sum', { n })));
    results.forEach((value, i) => assert.equal(value, (inputs[i] * (inputs[i] + 1)) / 2));
    assert.ok(pool.stats().workers <= 3);
  });
});

test('時間切れの影響は、同時に動いている別のタスクに及ばない', async () => {
  await withPool({ size: 2, workerFile: FIXTURE }, async (pool) => {
    const slow = pool.run('slow', { ms: 600, tag: 'kept' });
    const spin = rejection(pool.run('spin', null, { timeoutMs: 200 }));
    assert.equal((await spin).code, 'task_timeout');
    assert.equal(await slow, 'kept');
  });
});

test('TypedArray は transfer でき、構造化複製できない入力は task_bad_input', async () => {
  await withPool({ size: 1, workerFile: FIXTURE }, async (pool) => {
    const buf = new Float32Array(1000).buffer;
    assert.equal(await pool.run('bytes', { buf }, { transfer: [buf] }), 4000);
    assert.equal(buf.byteLength, 0); // 転送されて呼び出し側では空になる
    assert.equal((await rejection(pool.run('echo', { fn() {} }))).code, 'task_bad_input');
    assert.equal(await pool.run('echo', 1), 1);
  });
});

test('設定: 既定値と範囲の検証', () => {
  assert.deepEqual(loadConfig({}).tasks, { workers: 1, timeoutMs: 30000, heapMb: 256, maxQueue: 16 });
  assert.equal(loadConfig({ FORM_TASK_HEAP_MB: '512' }).tasks.heapMb, 512);
  for (const [key, value] of [['FORM_TASK_WORKERS', '0'], ['FORM_TASK_TIMEOUT_MS', '10'], ['FORM_TASK_HEAP_MB', '1'], ['FORM_TASK_MAX_QUEUE', '-1'], ['FORM_TASK_WORKERS', '1.5']]) {
    assert.throws(() => loadConfig({ [key]: value }), new RegExp(key));
  }
});

test('試験用のワーカー差し替えは、設定からも HTTP からも届かない', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const f of ['../server/app.js', '../server/config.js', '../server/index.js']) {
    assert.ok(!(await readFile(new URL(f, import.meta.url), 'utf8')).includes('workerFile'), f);
  }
});
