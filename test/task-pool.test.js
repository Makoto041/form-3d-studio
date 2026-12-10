// 別スレッドのタスクプール（server/tasks/）。危険なタスクは test/task-worker.fixture.js 側にだけある。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createTaskPool, createTaskPoolForTest, heapLimitEffective } from '../server/tasks/pool.js';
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

const child = (scenario, nodeOptions, timeout = 60000, { execArgv = [], args = [] } = {}) => {
  const env = { ...process.env, NODE_OPTIONS: nodeOptions };
  const started = Date.now();
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...execArgv, CHILD.pathname, scenario, ...args], { env, encoding: 'utf8', timeout });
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

test('ヒープ上限の判定（純粋な関数）: 設定に従っているか、設定より厳しいときだけ「効いている」', () => {
  const MB = 1048576;
  const ok = (limitMb, probeMb, old = 256) => heapLimitEffective({ maxOldGenerationSizeMb: old, limitBytes: limitMb * MB, probeLimitBytes: probeMb * MB });
  assert.equal(ok(304, 296), true); // 実測の通常の値（old 256 + young の分 48。確認用は old 248）
  assert.equal(ok(256 + 64, 248 + 64), true); // young の分が指定の 2 倍まで（版の差の余裕）
  assert.equal(ok(256 + 65, 248 + 65), false); // それを超える young（--max-semi-space-size の上書きなど）
  assert.equal(ok(448, 440), false); // old は従っているが young が 192MB（実測: --max-semi-space-size=64）
  // 親のヒープ指定による上書き: old を変えても変わらない（差が 0）。大きさによらず拒否する。
  for (const overridden of [298, 348, 368, 400, 448, 8240]) assert.equal(ok(overridden, overridden), false, String(overridden));
  // 設定より厳しい（ヒープ全体が old の設定以下）なら実行してよい。
  assert.equal(ok(148, 148), true);
  assert.equal(ok(256, 256), true);
  assert.equal(ok(257, 257), false);
  // 差が合わない・分からない値は拒否する。
  assert.equal(ok(304, 272), false);
  assert.equal(ok(304, 304.5), false);
  for (const bad of [NaN, Infinity, 0, -1, undefined, null, '304']) {
    assert.equal(heapLimitEffective({ maxOldGenerationSizeMb: 256, limitBytes: bad, probeLimitBytes: 296 * MB }), false, String(bad));
    assert.equal(heapLimitEffective({ maxOldGenerationSizeMb: 256, limitBytes: 304 * MB, probeLimitBytes: bad }), false, String(bad));
  }
});

test('ヒープ上限: 効いていれば heap_size_limit は「old + young の分」で、超過は task_out_of_memory（数 GB を確保しない）', () => {
  const r = child('heap-limit', '');
  assert.equal(r.status, 0, r.stderr);
  const { limit, oom } = JSON.parse(r.stdout);
  const mb = limit.value / 1048576;
  // young generation を明示しているので、合計は Node の版の既定値によらない（実測 Node 22・24: old + 48MB）。
  assert.ok(mb >= 32 && mb <= 32 + 64, `heap_size_limit ${mb}MB`);
  assert.equal(oom.code, 'task_out_of_memory');
});

// 製品の createTaskPool（old は既定の 256MB）を、親のヒープ指定を変えた子プロセスで起動する。
const productHeap = (nodeOptions, execArgv = []) => {
  const r = child('product-heap', nodeOptions, 60000, { execArgv, args: ['256'] });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const REFUSED = { ok: false, code: 'task_unlimited' };

test('ヒープ上限: 親の指定が無ければ実行し、設定より大きい上書きは、中程度でも極端でも task_unlimited で拒否する（fail closed）', () => {
  assert.equal(productHeap('').ok, true);
  // 中程度の上書き（設定 256MB に対して 300・320・400）も、極端な上書き（8192）も通さない。
  for (const mb of [300, 320, 400, 8192]) assert.deepEqual(productHeap(`--max-old-space-size=${mb}`), REFUSED, `NODE_OPTIONS ${mb}`);
});

test('ヒープ上限: 親の起動引数での上書き（old・合計・young）も同じく拒否する', () => {
  assert.deepEqual(productHeap('', ['--max-old-space-size=400']), REFUSED);
  assert.deepEqual(productHeap('', ['--max_old_space_size=400']), REFUSED);
  assert.deepEqual(productHeap('', ['--max-heap-size=400']), REFUSED);
  assert.deepEqual(productHeap('', ['--max-semi-space-size=64']), REFUSED);
});

test('ヒープ上限: 親の指定が設定より十分小さければ（ヒープ全体が設定以下）実行する。わずかに小さいだけの指定は、確かめられないので拒否する', () => {
  assert.equal(productHeap('--max-old-space-size=100').ok, true);
  assert.equal(productHeap('', ['--max-old-space-size=100']).ok, true);
  assert.deepEqual(productHeap('--max-old-space-size=250'), REFUSED); // old 250 + young の分 > 256。安全だが、従っているとは確かめられない
});

test('ヒープ上限: 確認用のワーカーが応答しないときは、分からないまま実行せず task_unlimited で拒否する', async () => {
  // 対象のワーカーは起動を知らせるが、確認用のワーカーだけが応答しない入口。確認の待ち時間（10 秒）のあとに拒否される。
  const pool = createTaskPoolForTest({ size: 1, timeoutMs: 30000, maxOldGenerationSizeMb: 64, workerFile: new URL('./task-noprobe.fixture.js', import.meta.url) });
  try {
    const error = await rejection(pool.run('echo', { value: 1 }));
    assert.equal(error.code, 'task_unlimited'); // 'ran' が返れば、確かめずに実行したことになる
  } finally { await pool.close(); }
});

test('試験用のワーカー差し替えは、製品のコードから import されない', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const f of ['../server/app.js', '../server/config.js', '../server/index.js', '../server/tasks/worker.js', '../shared/tasks.js']) {
    const src = await readFile(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/createTaskPoolForTest|workerFile/.test(src), f);
  }
});
