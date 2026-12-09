// 別スレッドのタスクプール（server/tasks/）。危険なタスクは test/task-worker.fixture.js 側にだけある。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createTaskPool, createTaskPoolForTest, heapCeilingMb } from '../server/tasks/pool.js';
import { findTask, taskNames } from '../shared/tasks.js';
import { loadConfig } from '../server/config.js';
import { AppError } from '../server/errors.js';

const FIXTURE = new URL('./task-worker.fixture.js', import.meta.url);
const rejection = async (promise) => {
  try { await promise; } catch (error) { return error; }
  return assert.fail('拒否されるはずが成功した');
};
const PRODUCT_WORKER = new URL('../server/tasks/worker.js', import.meta.url);
const CHILD = new URL('./task-child.fixture.js', import.meta.url);
// 同じプロセス内の試験では、NODE_OPTIONS のヒープ指定の有無に左右されないよう、ヒープ上限の確認（task_unlimited）を外す。
// 確認そのものは、子プロセスの試験（環境変数を明示）で行う。
const withPool = async (options, fn) => {
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, ...options });
  try { return await fn(pool); } finally { await pool.close(); }
};
const cube = () => ({
  v: [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0], [0, 0, 2], [2, 0, 2], [2, 2, 2], [0, 2, 2]],
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});

test('固定の一覧: 名前の照合は一覧の中だけ', () => {
  assert.deepEqual([...taskNames()], ['mesh.check']);
  for (const bad of ['constructor', '__proto__', 'toString', '../x.js', 'file:///etc/passwd', '', 5, null]) assert.equal(findTask(bad), null, String(bad));
});

test('正常: 製品の一覧のタスクが別スレッドで動く', async () => {
  await withPool({ size: 1, workerFile: PRODUCT_WORKER }, async (pool) => {
    const check = await pool.run('mesh.check', { mesh: cube() });
    assert.equal(check.watertight, true);
  });
});

test('未知のタスク名は、ワーカーに送らず拒否する', async () => {
  const pool = createTaskPool({ size: 1 });
  try {
    for (const name of ['nope', 'constructor', '../worker.js', 'spin', 'echo', 'sum']) {
      const error = await rejection(pool.run(name, {}));
      assert.equal(error.code, 'unknown_task');
    }
    assert.equal(pool.stats().workers, 0);
  } finally { await pool.close(); }
  await withPool({ size: 1, workerFile: PRODUCT_WORKER }, async (pool) => {
    for (const name of ['nope', 'constructor', '../worker.js', 'spin']) {
      const error = await rejection(pool.run(name, {}));
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'unknown_task'); // ワーカー側の照合でも拒否される
    }
  });
});

test('タスクの例外: task_failed で、メッセージに入力の中身を含めない。ワーカーは使い続けられる', async () => {
  await withPool({ size: 1 }, async (pool) => {
    const error = await rejection(pool.run('throws', { password: 'hunter2' }));
    assert.equal(error.code, 'task_failed');
    assert.ok(!error.message.includes('hunter2') && !error.message.includes('secret'));
    assert.equal(await pool.run('echo', 7), 7);
  });
});

test('時間切れ: 無限ループを止め、task_timeout で拒否し、その後のタスクが動く', async () => {
  await withPool({ size: 1, timeoutMs: 5000 }, async (pool) => {
    const started = Date.now();
    const error = await rejection(pool.run('spin', null, { timeoutMs: 300 }));
    assert.equal(error.code, 'task_timeout');
    assert.ok(Date.now() - started < 4000);
    assert.equal(await pool.run('echo', 'after'), 'after');
  });
});

test('ワーカーの異常終了: task_crashed で拒否し、プールは使い続けられる', async () => {
  await withPool({ size: 1 }, async (pool) => {
    assert.equal((await rejection(pool.run('exit', null))).code, 'task_crashed');
    assert.equal(await pool.run('echo', 'ok'), 'ok');
  });
});

test('待ち行列の上限: 超えた分は task_busy で即拒否し、受け付けた分は完了する', async () => {
  await withPool({ size: 1, maxQueue: 2 }, async (pool) => {
    const first = pool.run('slow', { ms: 300, tag: 'a' }); // すぐワーカーに割り当てられる
    const q1 = pool.run('echo', 'b');
    const q2 = pool.run('echo', 'c');
    const error = await rejection(pool.run('echo', 'd'));
    assert.equal(error.code, 'task_busy');
    assert.deepEqual(await Promise.all([first, q1, q2]), ['a', 'b', 'c']);
  });
});

test('待ち行列 0: 空きがあれば実行し、ふさがっていれば即拒否する', async () => {
  await withPool({ size: 1, maxQueue: 0 }, async (pool) => {
    const first = pool.run('slow', { ms: 300, tag: 'a' });
    assert.equal((await rejection(pool.run('echo', 'b'))).code, 'task_busy');
    assert.equal(await first, 'a');
    assert.equal(await pool.run('echo', 'c'), 'c');
  });
});

test('close(): 待ちと実行中を拒否し、以後は task_closed。二重の close も安全', async () => {
  const pool = createTaskPoolForTest({ size: 1, timeoutMs: 20000, workerFile: FIXTURE, checkHeap: false });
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
  await withPool({ size: 2 }, async (pool) => {
    const slow = pool.run('slow', { ms: 600, tag: 'kept' });
    const spin = rejection(pool.run('spin', null, { timeoutMs: 200 }));
    assert.equal((await spin).code, 'task_timeout');
    assert.equal(await slow, 'kept');
  });
});

test('TypedArray は transfer でき、構造化複製できない入力は task_bad_input', async () => {
  await withPool({ size: 1 }, async (pool) => {
    const buf = new Float32Array(1000).buffer;
    assert.equal(await pool.run('bytes', { buf }, { transfer: [buf] }), 4000);
    assert.equal(buf.byteLength, 0); // 転送されて呼び出し側では空になる
    assert.equal((await rejection(pool.run('echo', { fn() {} }))).code, 'task_bad_input');
    assert.equal(await pool.run('echo', 1), 1);
  });
});

test('設定: 既定値と範囲の検証。config.tasks は createTaskPool にそのまま渡せる', async () => {
  assert.deepEqual(loadConfig({}).tasks, { size: 1, timeoutMs: 30000, maxOldGenerationSizeMb: 256, maxQueue: 16 });
  assert.equal(loadConfig({ FORM_TASK_HEAP_MB: '512' }).tasks.maxOldGenerationSizeMb, 512);
  assert.equal(loadConfig({ FORM_TASK_WORKERS: '2' }).tasks.size, 2);
  for (const [key, value] of [['FORM_TASK_WORKERS', '0'], ['FORM_TASK_TIMEOUT_MS', '10'], ['FORM_TASK_HEAP_MB', '1'], ['FORM_TASK_MAX_QUEUE', '-1'], ['FORM_TASK_WORKERS', '1.5']]) {
    assert.throws(() => loadConfig({ [key]: value }), new RegExp(key));
  }
  const pool = createTaskPool(loadConfig({}).tasks); // 例外を投げない
  assert.equal(pool.stats().size, 1);
  await pool.close();
});

test('createTaskPool の options と run の timeoutMs の検証', async () => {
  for (const bad of [{ size: 0 }, { size: 65 }, { timeoutMs: 0 }, { timeoutMs: 2 ** 31 }, { maxOldGenerationSizeMb: 1 }, { maxQueue: -1 }]) {
    assert.throws(() => createTaskPool(bad), RangeError, JSON.stringify(bad));
  }
  for (const bad of [{ size: 1.5 }, { size: '2' }, { timeoutMs: NaN }, { maxQueue: Infinity }, { maxOldGenerationSizeMb: null }]) {
    assert.throws(() => createTaskPool(bad), TypeError, JSON.stringify(bad));
  }
  assert.doesNotThrow(() => createTaskPool({ timeoutMs: 2 ** 31 - 1 }).close());
  await withPool({ size: 1 }, async (pool) => {
    for (const bad of [0, -1, 1.5, NaN, 2 ** 31, '100']) {
      assert.equal((await rejection(pool.run('echo', 1, { timeoutMs: bad }))).code, 'task_bad_input', String(bad));
    }
    assert.equal(await pool.run('echo', 1, { timeoutMs: 2 ** 31 - 1 }), 1);
  });
});

const child = (scenario, nodeOptions, timeout = 60000) => {
  const env = { ...process.env, NODE_OPTIONS: nodeOptions };
  const started = Date.now();
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CHILD.pathname, scenario], { env, encoding: 'utf8', timeout });
  return { status: r.status, signal: r.signal, stdout: r.stdout.trim(), stderr: r.stderr, ms: Date.now() - started };
};

test('unref: 空いているプールはプロセスの終了を妨げず、実行中の件があれば結果が返るまで残る', () => {
  const idle = child('idle-exit', '', 20000);
  assert.equal(idle.status, 0, idle.stderr);
  assert.equal(JSON.parse(idle.stdout).value.watertight, true);
  assert.ok(idle.ms < 10000, `終了まで ${idle.ms}ms`);
  const running = child('running-keeps-alive', '', 20000);
  assert.equal(running.status, 0, running.stderr);
  assert.deepEqual(JSON.parse(running.stdout), { ok: true, value: 'done' });
});

test('ヒープ上限: 効いていれば heap_size_limit は上限の近くで、超過は task_out_of_memory（数 GB を確保しない）', () => {
  const r = child('heap-limit', '');
  assert.equal(r.status, 0, r.stderr);
  const { limit, oom } = JSON.parse(r.stdout);
  const mb = limit.value / 1048576;
  assert.ok(mb >= 32 && mb <= heapCeilingMb(32), `heap_size_limit ${mb}MB`);
  // young generation を明示しているので、合計は Node の版の既定値によらない（Node 22 の実測は old + 48MB）。
  assert.equal(heapCeilingMb(32), 224);
  assert.equal(oom.code, 'task_out_of_memory');
});

test('ヒープ上限: NODE_OPTIONS のヒープ指定で上限が効かないときは task_unlimited で拒否する（fail closed）', () => {
  const big = child('product-heap', '--max-old-space-size=8192');
  assert.equal(big.status, 0, big.stderr);
  assert.deepEqual(JSON.parse(big.stdout), { ok: false, code: 'task_unlimited' });
  // 指定が上限より小さければ、実際のヒープはさらに小さいので実行してよい。
  const small = child('product-heap', '--max-old-space-size=100');
  assert.equal(JSON.parse(small.stdout).ok, true, small.stdout + small.stderr);
  const none = child('product-heap', '');
  assert.equal(JSON.parse(none.stdout).ok, true, none.stdout + none.stderr);
});

test('試験用のワーカー差し替えは、製品のコードから import されない', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const f of ['../server/app.js', '../server/config.js', '../server/index.js', '../server/tasks/worker.js', '../shared/tasks.js']) {
    const src = await readFile(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/createTaskPoolForTest|workerFile/.test(src), f);
  }
});
