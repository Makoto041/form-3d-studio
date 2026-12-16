// プールの RSS 監視（段階②）。差し替えた読み取り（readMemory）で決定論的に、実際の /proc では数十 MB の小さな合成の負荷だけで確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createTaskPool, createTaskPoolForTest } from '../server/tasks/pool.js';
import { loadConfig } from '../server/config.js';

const FIXTURE = new URL('./task-worker.fixture.js', import.meta.url);
const MB = 1048576;
const NO_PROC = !existsSync('/proc/self/status');
const rejection = (promise) => promise.then(() => assert.fail('拒否されるはず'), (error) => error);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitUntil = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); };

// 差し替えの読み取り。pid ごとの呼び出しの回数を数え、script(pid, nth) が値（または null）を返す。
function fake(script) {
  const calls = new Map();
  const read = (pid) => {
    const nth = (calls.get(pid) ?? 0) + 1;
    calls.set(pid, nth);
    return script(pid, nth);
  };
  read.pids = () => [...calls.keys()];
  return read;
}
const mem = (rssMb, hwmMb = rssMb) => ({ rssBytes: rssMb * MB, hwmBytes: hwmMb * MB });
const make = (readMemory, options = {}) => {
  const events = [];
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, readMemory, rssPollMs: 10, maxRssMb: 100, onEvent: (e) => events.push(e), ...options });
  return { pool, events };
};

test('RSS 設定: 既定値・環境変数・範囲・本番での解除の拒否', () => {
  const t = loadConfig({}).tasks;
  assert.deepEqual([t.maxRssMb, t.rssPollMs, t.rssUnmeasured], [768, 100, 'reject']);
  const c = loadConfig({ FORM_TASK_RSS_MB: '1024', FORM_TASK_RSS_POLL_MS: '50', FORM_TASK_RSS_UNMEASURED: 'allow-dev' }).tasks;
  assert.deepEqual([c.maxRssMb, c.rssPollMs, c.rssUnmeasured], [1024, 50, 'allow-dev']);
  for (const bad of [{ FORM_TASK_RSS_MB: '63' }, { FORM_TASK_RSS_MB: '1.5' }, { FORM_TASK_RSS_MB: 'x' }, { FORM_TASK_RSS_MB: '256' }, { FORM_TASK_RSS_MB: '100', FORM_TASK_HEAP_MB: '100' }, { FORM_TASK_RSS_POLL_MS: '9' }, { FORM_TASK_RSS_POLL_MS: '10001' }, { FORM_TASK_RSS_UNMEASURED: 'yes' }, { FORM_TASK_RSS_UNMEASURED: 'ALLOW-DEV' }]) {
    assert.throws(() => loadConfig(bad), Error, JSON.stringify(bad));
  }
  assert.equal(loadConfig({ FORM_TASK_RSS_MB: '100', FORM_TASK_HEAP_MB: '64' }).tasks.maxRssMb, 100);
  assert.throws(() => loadConfig({ FORM_TASK_RSS_UNMEASURED: 'allow-dev', NODE_ENV: 'production' }), /本番/);
  assert.equal(loadConfig({ NODE_ENV: 'production' }).tasks.rssUnmeasured, 'reject');
});

test('RSS 設定: プールの options の検証', () => {
  for (const bad of [{ maxRssMb: 63 }, { maxRssMb: 1.5 }, { rssPollMs: 9 }, { rssPollMs: 10001 }, { rssUnmeasured: 'x' }, { rssUnmeasured: true }, { onEvent: 1 }]) {
    assert.throws(() => createTaskPool(bad), (e) => e instanceof RangeError || e instanceof TypeError, JSON.stringify(bad));
  }
  assert.doesNotThrow(() => createTaskPool({ maxRssMb: 64, rssPollMs: 10, rssUnmeasured: 'allow-dev' }).close());
});

test('ポーリング: RSS が上限を超えたら子を kill して task_out_of_memory（内部の理由は rss_poll）。その子は再利用せず、次の件は新しい子で動く', async () => {
  const read = fake((pid, nth) => (nth >= 3 ? mem(150) : mem(20)));
  const { pool, events } = make(read);
  try {
    const first = await pool.run('pid', null); // 上限内の件は通る
    assert.equal(typeof first, 'number');
    const error = await rejection(pool.run('spin', null, { timeoutMs: 20000 }));
    assert.equal(error.code, 'task_out_of_memory');
    assert.equal(error.status, 500);
    assert.equal(error.extra.reason, 'rss_poll');
    assert.equal(pool.stats().workers, 0); // 子は slot から外れている（再利用されない）
    const spinPid = read.pids().find((p) => p !== first);
    await waitUntil(() => !alive(spinPid));
    assert.equal(alive(spinPid), false, '超過した子は回収されている（ゾンビを残さない）');
    const next = await pool.run('pid', null);
    assert.notEqual(next, spinPid);
    assert.ok(events.some((e) => e.event === 'task_memory' && e.reason === 'rss_poll' && e.rssMb === 150 && e.limitMb === 100), JSON.stringify(events));
  } finally { await pool.close(); }
});

test('ピーク: 結果を返す時点で VmHWM が上限を超えていれば、出力を捨てて task_out_of_memory（rss_peak）。その子は再利用しない', async () => {
  let pidSeen = null;
  const read = fake((pid, nth) => { pidSeen ??= pid; return nth === 1 ? mem(20) : mem(20, 180); }); // 1 回目（ready）は正常、結果の時点で peak 超過
  const { pool } = make(read, { rssPollMs: 10000 }); // ポーリングは効かせず、ピークの確認だけを試す
  try {
    const error = await rejection(pool.run('echo', { secret: 'x' }));
    assert.equal(error.code, 'task_out_of_memory');
    assert.equal(error.extra.reason, 'rss_peak');
    assert.equal(pool.stats().workers, 0);
    await waitUntil(() => !alive(pidSeen));
    assert.equal(alive(pidSeen), false);
  } finally { await pool.close(); }
});

test('計測不能: 既定（reject）では件を子に送らず task_unlimited（rss_unmeasured）。以後の件も同様で、プールは壊れない', async () => {
  const read = fake(() => null);
  const { pool, events } = make(read, { rssUnmeasured: 'reject' });
  try {
    for (let i = 0; i < 2; i++) {
      const error = await rejection(pool.run('tally', null));
      assert.equal(error.code, 'task_unlimited');
      assert.equal(error.status, 503);
      assert.equal(error.extra.reason, 'rss_unmeasured');
    }
    assert.equal(pool.stats().workers, 0);
    assert.ok(events.every((e) => e.reason === 'rss_unmeasured'));
    for (const pid of read.pids()) { await waitUntil(() => !alive(pid)); assert.equal(alive(pid), false); }
  } finally { await pool.close(); }
});

test('計測不能: 結果を返す時点で読めなければ（reject）出力を捨てる', async () => {
  const read = fake((pid, nth) => (nth === 1 ? mem(20) : null));
  const { pool } = make(read, { rssUnmeasured: 'reject', rssPollMs: 10000 });
  try {
    const error = await rejection(pool.run('echo', 1));
    assert.equal(error.code, 'task_unlimited');
  } finally { await pool.close(); }
});

test('計測不能: allow-dev（開発用の明示の解除）なら実行し、警告を 1 回だけ記録する。上限超過の判定は読めるときは効く', async () => {
  const { pool, events } = make(fake(() => null), { rssUnmeasured: 'allow-dev' });
  try {
    assert.equal(await pool.run('echo', 7), 7);
    assert.equal(await pool.run('echo', 8), 8);
    assert.equal(events.filter((e) => e.reason === 'rss_unmeasured_allowed_dev').length, 1);
  } finally { await pool.close(); }
  const over = make(fake(() => mem(500)), { rssUnmeasured: 'allow-dev' });
  try {
    assert.equal((await rejection(over.pool.run('echo', 1))).code, 'task_out_of_memory'); // 読めて超過していれば、解除でも拒否
  } finally { await over.pool.close(); }
});

test('実際の /proc: 数十 MB の Buffer（ヒープ外）の保持を RSS の上限（64MB）で止める。上限内の件は通り、子は回収される', { skip: NO_PROC }, async () => {
  const events = [];
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, maxRssMb: 64, rssPollMs: 10, rssUnmeasured: 'reject', onEvent: (e) => events.push(e), timeoutMs: 20000 });
  try {
    const pid = await pool.run('pid', null);
    assert.equal(await pool.run('echo', 1), 1); // 小さな件は上限内
    const error = await rejection(pool.run('hold', { mb: 120, ms: 1500 }));
    assert.equal(error.code, 'task_out_of_memory');
    assert.match(error.extra.reason, /^rss_(poll|peak)$/);
    assert.ok(events.some((e) => /^rss_(poll|peak)$/.test(e.reason)));
    assert.equal(pool.stats().workers, 0);
    assert.equal(await pool.run('echo', 2), 2); // 後続は新しい子で正常に動く
    assert.ok(pid > 0);
  } finally { await pool.close(); }
});
