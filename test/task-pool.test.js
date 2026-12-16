// 子プロセス（child_process.fork）のタスクプール（server/tasks/）。危険なタスクは test/task-worker.fixture.js 側にだけある。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createTaskPool, createTaskPoolForTest, heapLimitEffective } from '../server/tasks/pool.js';
import { findTask, taskNames } from '../shared/tasks.js';
import { loadConfig } from '../server/config.js';
import { AppError } from '../server/errors.js';

const FIXTURE = new URL('./task-worker.fixture.js', import.meta.url);
const MB = 1048576;
const rejection = async (promise) => {
  try { await promise; } catch (error) { return error; }
  return assert.fail('拒否されるはずが成功した');
};
const PRODUCT_WORKER = new URL('../server/tasks/worker.js', import.meta.url);
const CHILD = new URL('./task-child.fixture.js', import.meta.url);
// 子プロセスは親の NODE_OPTIONS を引き継がないが、速さのため、ヒープ上限の確認（task_unlimited）は専用の試験だけで行う。
const withPool = async (options, fn) => {
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, ...options });
  try { return await fn(pool); } finally { await pool.close(); }
};
const cube = () => ({
  v: [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0], [0, 0, 2], [2, 0, 2], [2, 2, 2], [0, 2, 2]],
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});

test('固定の一覧: 名前の照合は一覧の中だけ', () => {
  assert.deepEqual([...taskNames()], ['mesh.check', 'asset.ingest', 'asset.build', 'mesh.selfIntersections', 'asset.export']);
  for (const bad of ['constructor', '__proto__', 'toString', '../x.js', 'file:///etc/passwd', '', 5, null]) assert.equal(findTask(bad), null, String(bad));
});

test('正常: 製品の一覧のタスクが子プロセスで動く', async () => {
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

test('task_busy は処理の開始前の拒否: 待ち行列にも子にも入らず（副作用なし）、同じ呼び出しの中で拒否が決まる（取り込みの 1 回だけの再試行の前提）', async () => {
  await withPool({ size: 1, maxQueue: 0 }, async (pool) => {
    const first = pool.run('slow', { ms: 400, tag: 'a' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const before = pool.stats();
    let settled = false;
    const busy = pool.run('tally', null);
    busy.catch(() => {}).finally(() => { settled = true; });
    await Promise.resolve(); await Promise.resolve(); // 同じ呼び出しの中で決まった拒否は、マイクロタスクだけで届く（I/O を待たない）
    assert.equal(settled, true, '子とのやり取りの前に拒否が決まっている');
    assert.equal((await rejection(busy)).code, 'task_busy');
    assert.deepEqual(pool.stats(), before, '待ち行列・子の数・実行中の数は変わらない');
    assert.equal(await first, 'a');
    assert.equal(await pool.run('tally', null), 1, '断られた件は子で実行されていない（この子の tally は 1 回目）');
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

test('TypedArray は子プロセスへコピーで渡り（transfer を指定しても呼び出し側は空にならない）、複製できない入力は task_bad_input', async () => {
  await withPool({ size: 1 }, async (pool) => {
    const buf = new Float32Array(1000).buffer;
    assert.equal(await pool.run('bytes', { buf }, { transfer: [buf] }), 4000);
    assert.equal(buf.byteLength, 4000); // worker_threads と違い、プロセス間では転送できないのでコピー。呼び出し側のバッファは残る
    assert.equal((await rejection(pool.run('echo', { fn() {} }))).code, 'task_bad_input');
    assert.equal(await pool.run('echo', 1), 1);
  });
});

test('設定: 既定値と範囲の検証。config.tasks は createTaskPool にそのまま渡せる', async () => {
  assert.deepEqual(loadConfig({}).tasks, { size: 1, timeoutMs: 30000, maxOldGenerationSizeMb: 256, maxQueue: 16, maxRssMb: 768, rssPollMs: 100, rssUnmeasured: 'reject' });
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

// 実行中の件の最中に親の IPC が切れても、子は自分への SIGKILL で終わる（送信の EPIPE が未捕捉の例外になって、通常の終了処理〔exit code 1〕に入らない）。
test('実行中の件の最中に親が disconnect しても、子は SIGKILL で終わり、標準エラーに未捕捉の error を出さない', { timeout: 30000 }, async () => {
  const worker = fork(FIXTURE.pathname, [], { serialization: 'advanced', env: {}, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  worker.stderr.on('data', (d) => { stderr += d; });
  const timer = setTimeout(() => worker.kill('SIGKILL'), 20000);
  try {
    await new Promise((resolve, reject) => {
      worker.on('message', (m) => { if (m?.ready) resolve(); });
      worker.once('exit', () => reject(new Error('ready の前に終了した')));
    });
    const closed = new Promise((resolve) => worker.once('exit', (code, signal) => resolve({ code, signal })));
    worker.send({ id: 1, task: 'slow', input: { ms: 300, tag: 'x' } });
    await new Promise((r) => setTimeout(r, 50));
    worker.disconnect();
    const { code, signal } = await closed;
    await new Promise((r) => setTimeout(r, 100)); // 標準エラーの残りを受ける
    assert.equal(signal, 'SIGKILL', `code=${code} stderr=${stderr}`);
    assert.doesNotMatch(stderr, /Unhandled|EPIPE|ERR_IPC/);
    assert.equal(stderr, '');
  } finally {
    clearTimeout(timer);
    worker.kill('SIGKILL');
  }
});

// 子の pid と /proc/<pid>/stat の starttime（22 番目）。PID の再利用で無関係のプロセスを殺さないための印（/proc が無ければ null）。
const startTime = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null; // ')' の後ろの先頭が 3 番目の項目
  } catch { return null; }
};
const tag = (pid) => ({ pid, start: startTime(pid) });
// starttime が記録と一致するときだけ kill する（記録が無い・/proc が読めないときは従来どおり pid だけで kill）。
const killTagged = ({ pid, start }) => {
  if (start !== null) {
    const now = startTime(pid);
    if (now !== null && now !== start) return; // 別のプロセスに再利用された
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* 終了済み */ }
};

// 正常な終了で子が残らないことの確認。終了処理の途中で止まる元の現象は開発環境で稀に観測したもの（数字は docs/architecture.md の「子の寿命」）で、
// レビュー環境（4 コア、Node 22.23・24.22）では process.exit に戻しても再現せず、このテストは確実な検出器ではない。検出できる回帰は上の disconnect のテスト。
test('親が close() せずに正常に終わったら、待機中の子も終了する（多数を同時に動かしても子が残らない）', { timeout: 60000 }, async () => {
  // 親を同時に 12 体起動し、それぞれ製品のプールで 1 件動かして close せずに終わらせる。子は IPC の切断で終了するはず。
  const parents = [];
  const kids = [];
  try {
    const runs = await Promise.all(Array.from({ length: 12 }, () => new Promise((resolve) => {
      const parent = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CHILD.pathname, 'idle-exit-kids'], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, NODE_OPTIONS: '' } });
      parents.push(parent);
      const timer = setTimeout(() => parent.kill('SIGKILL'), 20000);
      let buf = '';
      parent.stdout.on('data', (d) => {
        buf += d;
        if (buf.includes('\n')) for (const pid of JSON.parse(buf.trim()).kids) kids.push(tag(pid)); // 親が終わる前に印を取る
      });
      parent.once('close', (status, signal) => { clearTimeout(timer); resolve({ status, signal, buf }); });
    })));
    for (const { status, signal, buf } of runs) {
      assert.equal(status, 0, `signal=${signal}`);
      const parsed = JSON.parse(buf.trim());
      assert.equal(parsed.ok, true);
      assert.equal(parsed.kids.length, 1);
    }
    assert.equal(kids.length, 12);
    const left = await waitGone(kids.map((k) => k.pid), 8000);
    for (const k of kids) if (left.includes(k.pid)) killTagged(k);
    assert.deepEqual(left, []);
  } finally {
    for (const parent of parents) parent.kill('SIGKILL');
    for (const k of kids) killTagged(k);
  }
});

test('ヒープ上限の判定（純粋な関数）: old + 64MB 以下のときだけ「効いている」', () => {
  const ok = (limitMb, old = 256) => heapLimitEffective({ maxOldGenerationSizeMb: old, limitBytes: limitMb * MB });
  assert.equal(ok(304), true); // 実測の通常の値（old 256 + young の分 48）
  assert.equal(ok(320), true); // 境界（old + 64）
  assert.equal(ok(321), false);
  assert.equal(ok(448), false); // young が大きい
  for (const overridden of [368, 400, 8240]) assert.equal(ok(overridden), false, String(overridden));
  assert.equal(ok(148), true); // 設定より厳しいのは安全
  for (const bad of [NaN, Infinity, 0, -1, undefined, null, '304']) {
    assert.equal(heapLimitEffective({ maxOldGenerationSizeMb: 256, limitBytes: bad }), false, String(bad));
  }
});

test('ヒープ上限: 効いていれば heap_size_limit は「old + young の分」で、超過は task_out_of_memory（数 GB を確保しない）。親の NODE_OPTIONS があっても同じ', () => {
  for (const nodeOptions of ['', '--max-old-space-size=8192', '--max-old-space-size=100 --max-semi-space-size=64']) {
    const r = child('heap-limit', nodeOptions);
    assert.equal(r.status, 0, r.stderr);
    const { limit, oom } = JSON.parse(r.stdout);
    const mb = limit.value / MB;
    // 子の old は 32MB。young の分は semi-space の 3 倍（実測 Node 22・24: 48MB）。親の指定は効かない。
    assert.ok(mb >= 32 && mb <= 32 + 64, `heap_size_limit ${mb}MB (NODE_OPTIONS: ${nodeOptions})`);
    assert.equal(oom.code, 'task_out_of_memory', nodeOptions);
  }
});

// 製品の createTaskPool（old は既定の 256MB）を、親のヒープ指定を変えた子プロセスで起動する。
const productHeap = (nodeOptions, execArgv = []) => {
  const r = child('product-heap', nodeOptions, 60000, { execArgv, args: ['256'] });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

test('ヒープ上限: 親に NODE_OPTIONS・起動引数の大きなヒープ指定があっても、製品のプールは実行できる（task_unlimited にならない）', () => {
  assert.equal(productHeap('').ok, true);
  for (const mb of [100, 250, 256, 300, 400, 8192]) assert.equal(productHeap(`--max-old-space-size=${mb}`).ok, true, `NODE_OPTIONS ${mb}`);
  assert.equal(productHeap('', ['--max-old-space-size=8192']).ok, true);
  assert.equal(productHeap('', ['--max-heap-size=400']).ok, true);
  assert.equal(productHeap('', ['--max-semi-space-size=64']).ok, true);
});

test('ヒープ上限: 子が上限より大きい heap_size_limit を知らせたら、件を実行せず task_unlimited で拒否し、以後も拒否する（fail closed）', async () => {
  const pool = createTaskPoolForTest({ size: 1, workerFile: new URL('./task-badlimit.fixture.js', import.meta.url) });
  try {
    assert.equal((await rejection(pool.run('echo', 1))).code, 'task_unlimited');
    assert.equal(pool.stats().workers, 0); // 拒否した子は捨てた
    const before = new Set(childrenOf(process.pid));
    assert.equal((await rejection(pool.run('echo', 2))).code, 'task_unlimited');
    assert.equal(pool.stats().workers, 0);
    assert.deepEqual(childrenOf(process.pid).filter((pid) => !before.has(pid)), []); // 2 件目では子を起動していない
  } finally { await pool.close(); }
});

test('ヒープ上限: 起動の知らせが来ないときは、実行せず task_unlimited で拒否し、次の割り当てでは新しい子で確かめ直して実行する', async () => {
  const { rmSync } = await import('node:fs');
  const mark = `/tmp/form-task-noready-${process.pid}`; // 子（task-noprobe.fixture.js）と同じ規則
  rmSync(mark, { force: true });
  const pool = createTaskPoolForTest({ size: 1, startTimeoutMs: 2000, workerFile: new URL('./task-noprobe.fixture.js', import.meta.url) });
  try {
    const first = await rejection(pool.run('echo', { value: 1 }));
    assert.equal(first.code, 'task_unlimited');
    assert.equal(pool.stats().workers, 0); // 固まった子は捨てた
    assert.deepEqual(await pool.run('echo', { value: 2 }), { value: 2 }); // 確かめ直して通った
  } finally { await pool.close(); rmSync(mark, { force: true }); }
});

test('子は ready の前に件を受け取らない（ready を遅らせる入口に、ready 後にだけ件が届く）', async () => {
  const pool = createTaskPoolForTest({ size: 1, workerFile: new URL('./task-lateready.fixture.js', import.meta.url) });
  try {
    assert.equal(await pool.run('echo', 1), 'ok'); // 'early' なら、ready 前に送っている
  } finally { await pool.close(); }
});

test('子は ready の前に届いた件を実行しない（FAILED を返す）。ready のあとの件は普通に動く', async () => {
  const { fork } = await import('node:child_process');
  const child = fork(new URL('./task-slowprepare.fixture.js', import.meta.url), { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const messages = [];
  const waitFor = (predicate) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子の応答が来ない')), 10000);
    const check = () => { const hit = messages.find(predicate); if (hit) { clearTimeout(timer); resolve(hit); } };
    child.on('message', (m) => { messages.push(m); check(); });
    check();
  });
  try {
    child.send({ id: 1, task: 'echo', input: 'early' }); // 準備（約 500ms）が終わる前に送る
    const early = await waitFor((m) => m.id === 1);
    assert.deepEqual(early, { id: 1, ok: false, error: { code: 'task_failed', message: 'タスクの実行に失敗しました。' } });
    assert.equal(messages.some((m) => m.ready), false, '失敗の応答は ready より前');
    await waitFor((m) => m.ready === true);
    child.send({ id: 2, task: 'echo', input: 'late' });
    assert.deepEqual(await waitFor((m) => m.id === 2), { id: 2, ok: true, result: 'late' });
  } finally { child.kill('SIGKILL'); }
});

test('ヒープ超過で落ちた子は task_out_of_memory、それ以外の異常終了（終了コード）は task_crashed で、どちらもプールは続行できる', async () => {
  await withPool({ size: 1, maxOldGenerationSizeMb: 32, timeoutMs: 20000 }, async (pool) => {
    assert.equal((await rejection(pool.run('alloc', null))).code, 'task_out_of_memory');
    assert.equal((await rejection(pool.run('exit', null))).code, 'task_crashed');
    assert.equal(await pool.run('echo', 'ok'), 'ok');
  });
});

test('OOM 判定の否定側: process.abort()・自分への SIGKILL は task_crashed（task_out_of_memory ではない）', async () => {
  await withPool({ size: 1 }, async (pool) => {
    assert.equal((await rejection(pool.run('abort', null))).code, 'task_crashed');
    assert.equal((await rejection(pool.run('selfkill', null))).code, 'task_crashed');
    assert.equal(await pool.run('echo', 'ok'), 'ok');
  });
});

test('子を起動できない（存在しない execPath）ときも、未捕捉の例外を出さず task_crashed になり、close() が戻る', () => {
  const r = child('badexec', '', 20000);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { result: { ok: false, code: 'task_crashed' }, uncaught: null });
});

test('子の環境変数は空: 親の NODE_OPTIONS も、秘密を含みうる環境変数も渡さない', async () => {
  process.env.FORM_TEST_SECRET = 'hunter2';
  process.env.NODE_OPTIONS ||= '--max-old-space-size=8192';
  try {
    await withPool({ size: 1 }, async (pool) => assert.deepEqual(await pool.run('env', null), []));
  } finally { delete process.env.FORM_TEST_SECRET; }
});

// 動いているプロセスか。終了済みで回収待ち（ゾンビ）のものは「止まった」と数える: 親が先に終わった子は PID 1 に引き取られ、
// PID 1 が回収しないコンテナではゾンビのまま残る（kill(pid, 0) は成功する）。Linux では /proc の状態（Z・X）で見分ける。
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    return state !== 'Z' && state !== 'X';
  } catch { return true; } // /proc が無い OS・読めないときは、kill の結果に従う
};
const childrenOf = (pid) => spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
const waitGone = async (pids, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end && pids.some(alive)) await new Promise((r) => setTimeout(r, 50));
  return pids.filter(alive);
};

test('close(): 待ち行列・実行中（無限ループ中）の子まで、子プロセスを残さない', async () => {
  const baseline = new Set(childrenOf(process.pid));
  const pool = createTaskPoolForTest({ size: 2, timeoutMs: 20000, workerFile: FIXTURE, checkHeap: false });
  const running = [rejection(pool.run('spin', null)), rejection(pool.run('spin', null)), rejection(pool.run('echo', 1))];
  await new Promise((r) => setTimeout(r, 400));
  const pids = childrenOf(process.pid).filter((pid) => !baseline.has(pid));
  assert.equal(pids.length, 2);
  await pool.close();
  assert.deepEqual(await Promise.all(running.map(async (p) => (await p).code)), ['task_closed', 'task_closed', 'task_closed']);
  assert.deepEqual(pids.filter(alive), []); // close() が戻った時点で子は終了している
});

// 親（task-child.fixture.js の orphan 場面）を起こし、親が close() を待たずに終わったあとに、子が消えるかを見る。
// 'throw' 場面の親は stdin に 1 行が来るまで落ちない（end が合図を送る）。子を数える前に親が落ちる競合を避ける。
const orphanCase = async (args, end) => {
  const stdin = args.includes('throw') ? 'pipe' : 'ignore';
  const parent = spawn(process.execPath, [CHILD.pathname, 'orphan', ...args], { stdio: [stdin, 'pipe', 'ignore'] });
  let kids = [];
  try {
    const line = await new Promise((resolve, reject) => {
      let buf = '';
      parent.stdout.on('data', (d) => { buf += d; if (buf.includes('\n')) resolve(buf); });
      parent.once('exit', () => reject(new Error('親が先に終了した')));
    });
    kids = childrenOf(JSON.parse(line).pid).map(tag);
    assert.equal(kids.length, 1);
    await end(parent);
    assert.deepEqual(await waitGone(kids.map((k) => k.pid), 8000), []);
  } finally {
    parent.kill('SIGKILL');
    for (const k of kids) killTagged(k);
  }
};
const exited = (parent) => new Promise((resolve) => { if (parent.exitCode !== null || parent.signalCode !== null) resolve(); else parent.once('exit', resolve); });

test('親が SIGKILL で落ちたら、IPC の切断で子も終了する（待機中の子）', async () => {
  await orphanCase([], async (parent) => { parent.kill('SIGKILL'); await exited(parent); });
});

test('親が SIGKILL で落ちたら、無限ループ中の子も見張りで終了する', async () => {
  await orphanCase(['spin'], async (parent) => { parent.kill('SIGKILL'); await exited(parent); });
});

test('親が未捕捉の例外で落ちたら、無限ループ中の子も見張りで終了する', async () => {
  await orphanCase(['spin', 'throw'], async (parent) => { parent.stdin.write('throw\n'); await exited(parent); });
});

test('試験用のワーカー差し替えは、製品のコードから import されない（server/ と shared/ の全ファイル）', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  const root = new URL('../', import.meta.url).pathname;
  const files = [];
  for (const dir of ['server', 'shared']) {
    for (const f of await readdir(`${root}${dir}`, { recursive: true })) if (/\.(m?js|cjs|ts)$/.test(f)) files.push(`${dir}/${f}`);
  }
  assert.ok(files.length > 20 && files.includes('server/tasks/worker.js'), `${files.length} files`);
  for (const f of files) {
    if (f === 'server/tasks/pool.js') continue; // 定義の場所
    const src = await readFile(`${root}${f}`, 'utf8');
    assert.ok(!/createTaskPoolForTest|workerFile/.test(src), f);
  }
});
