// プールの取り消し（run の signal）。実物の子プロセスで、取り消しの時点（送る前・行列・起動中・実行中）と競合ごとに、
// 決着・通知がちょうど 1 回で、listener が残らないことを確かめる。製品の呼び出し元には未結線。docs/architecture.md「取り消し（signal）」。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { existsSync } from 'node:fs';
import { createTaskPoolForTest } from '../server/tasks/pool.js';

const FIXTURE = new URL('./task-worker.fixture.js', import.meta.url);
const LATE_READY = new URL('./task-lateready.fixture.js', import.meta.url);
const T = { timeout: 30000 };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const turns = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const waitUntil = async (fn, label = '条件') => {
  for (let i = 0; i < 1000; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`${label} が成り立たない`);
};
const listeners = (signal) => getEventListeners(signal, 'abort').length;
let hold = null;
before(() => { hold = setInterval(() => {}, 1000); });
after(() => { clearInterval(hold); });

function recorder() {
  const log = [];
  let resolveDisposition;
  const disposition = new Promise((r) => { resolveDisposition = r; });
  let resolveDispatch;
  const dispatched = new Promise((r) => { resolveDispatch = r; });
  return {
    log,
    disposition,
    dispatched,
    opts: {
      onDispatch: (a) => { log.push('dispatch'); resolveDispatch(a); },
      onDisposition: (d) => { log.push(d); resolveDisposition(d); },
    },
    track(promise) {
      return promise.then((value) => ({ value }), (error) => ({ error }));
    },
    dispositions: () => rec_filter(log),
  };
}
const rec_filter = (log) => log.filter((e) => e !== 'dispatch');
const once = (rec) => { assert.equal(rec.dispositions().length, 1, `通知はちょうど 1 回: ${JSON.stringify(rec.log)}`); return rec.dispositions()[0]; };

const make = (options = {}) => {
  const events = [];
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, onEvent: (e) => events.push(e), ...options });
  return { pool, events };
};

test('取り消し 1: signal が AbortSignal でない値は task_bad_input（not_started）。渡さない件は従来どおり', T, async () => {
  const { pool } = make();
  try {
    for (const bad of [null, {}, 'abort', 1, { aborted: false, addEventListener() {} }]) {
      const rec = recorder();
      const { error } = await rec.track(pool.run('echo', 1, { signal: bad, ...rec.opts }));
      assert.equal(error.code, 'task_bad_input', String(bad));
      const d = await rec.disposition;
      await turns();
      assert.deepEqual([once(rec).kind, d.child, d.dispatched, d.id], ['not_started', 'none', false, null]);
    }
    assert.equal(await pool.run('echo', 7), 7);
    assert.equal(await pool.run('echo', 8, { signal: undefined }), 8);
  } finally { await pool.close(); }
});

test('取り消し 2: 呼ぶ前に abort 済みなら子へ送らず task_cancelled。通知は not_started が 1 回。listener は付かない', T, async () => {
  const { pool } = make();
  try {
    const ac = new AbortController();
    ac.abort();
    const rec = recorder();
    const { error } = await rec.track(pool.run('echo', 1, { signal: ac.signal, ...rec.opts }));
    assert.equal(error.code, 'task_cancelled');
    assert.equal(error.status, 499);
    const d = await rec.disposition;
    await turns();
    assert.deepEqual([once(rec).kind, d.outcome, d.child, d.dispatched, d.id], ['not_started', 'task_cancelled', 'none', false, null]);
    assert.ok(!rec.log.includes('dispatch'));
    assert.equal(listeners(ac.signal), 0);
    assert.equal(pool.stats().workers, 0, '子は起動していない');
  } finally { await pool.close(); }
});

test('取り消し 3: 行列で abort すると、行列から外れて not_started。ほかの件の順番・子には影響しない', T, async () => {
  const { pool, events } = make({ size: 1, maxQueue: 10 });
  try {
    const recA = recorder();
    const a = recA.track(pool.run('spin', null, { timeoutMs: 400, ...recA.opts }));
    const acB = new AbortController();
    const recB = recorder();
    const b = recB.track(pool.run('echo', 'B', { signal: acB.signal, ...recB.opts }));
    const acC = new AbortController();
    const recC = recorder();
    const c = recC.track(pool.run('pid', null, { signal: acC.signal, ...recC.opts }));
    assert.equal(pool.stats().queued, 2);
    acB.abort();
    assert.equal(pool.stats().queued, 1, '行列から外れた');
    assert.equal((await b).error.code, 'task_cancelled');
    const dB = await recB.disposition;
    assert.deepEqual([dB.kind, dB.child, dB.dispatched, dB.outcome], ['not_started', 'none', false, 'task_cancelled']);
    assert.equal(listeners(acB.signal), 0);
    assert.equal((await a).error.code, 'task_timeout', '実行中の件は影響を受けない');
    const { value: cPid } = await c;
    assert.ok(Number.isInteger(cPid), '後続の件は実行される');
    assert.equal(listeners(acC.signal), 0, '成功のあとに外れる');
    assert.ok(!recB.log.includes('dispatch'));
    await turns();
    assert.equal(once(recB).kind, 'not_started');
    assert.equal(once(recC).kind, 'retained');
    assert.ok(events.some((e) => e.event === 'task_cancel' && e.phase === 'queued'));
  } finally { await pool.close(); }
});

test('取り消し 4: 実行中に abort すると、子を止め（SIGKILL）、exit を確かめて exited。pid が変わり、次の件は新しい子で通る', T, async () => {
  const { pool, events } = make();
  const ac = new AbortController();
  const rec = recorder();
  try {
    const p = rec.track(pool.run('spin', null, { signal: ac.signal, ...rec.opts }));
    const { pid } = await rec.dispatched;
    assert.equal(listeners(ac.signal), 1);
    ac.abort();
    const { error } = await p;
    assert.equal(error.code, 'task_cancelled');
    const d = await rec.disposition;
    assert.equal(alive(pid), false, '通知の時点で子はもう居ない');
    assert.deepEqual([d.kind, d.outcome, d.dispatched, d.child, d.stopped, d.pid], ['exited', 'task_cancelled', true, 'exited', true, pid]);
    assert.deepEqual(d.exit, { code: null, signal: 'SIGKILL' });
    assert.equal(listeners(ac.signal), 0);
    await turns();
    once(rec);
    assert.notEqual(await pool.run('pid', null), pid, '取り替えた子で動く');
    assert.ok(events.some((e) => e.event === 'task_cancel' && e.phase === 'running'));
  } finally { await pool.close(); }
});

test('取り消し 5: 起動中（ready 待ち・入力は未送信）の abort は dispatched:false。その件のために起動した子の exit を確かめて exited', T, async () => {
  const { pool, events } = make({ workerFile: LATE_READY });
  const ac = new AbortController();
  const rec = recorder();
  try {
    const p = rec.track(pool.run('echo', 1, { signal: ac.signal, ...rec.opts }));
    assert.equal(pool.stats().workers, 1);
    ac.abort();
    const { error } = await p;
    assert.equal(error.code, 'task_cancelled');
    const d = await rec.disposition;
    await turns();
    assert.deepEqual([once(rec).kind, d.dispatched, d.child, d.outcome], ['exited', false, 'exited', 'task_cancelled']);
    assert.equal(alive(d.pid), false);
    assert.ok(!rec.log.includes('dispatch'), '入力は送られていない');
    assert.equal(listeners(ac.signal), 0);
    assert.ok(events.some((e) => e.event === 'task_cancel' && e.phase === 'starting'));
  } finally { await pool.close(); }
});

test('取り消し 6: 時間切れとの競合。先に確定したほうが勝ち、決着も通知も 1 回', T, async () => {
  const { pool } = make({ size: 1 });
  try {
    // 時間切れが先: あとの abort は何もしない
    {
      const ac = new AbortController();
      const rec = recorder();
      const { error } = await rec.track(pool.run('spin', null, { timeoutMs: 100, signal: ac.signal, ...rec.opts }));
      assert.equal(error.code, 'task_timeout');
      assert.equal(listeners(ac.signal), 0);
      ac.abort();
      const d = await rec.disposition;
      await turns();
      assert.deepEqual([once(rec).kind, d.outcome], ['exited', 'task_timeout']);
    }
    // abort が先: あとの時間切れのタイマーは働かない
    {
      const ac = new AbortController();
      const rec = recorder();
      const p = rec.track(pool.run('spin', null, { timeoutMs: 600, signal: ac.signal, ...rec.opts }));
      await rec.dispatched;
      ac.abort();
      assert.equal((await p).error.code, 'task_cancelled');
      await new Promise((r) => setTimeout(r, 700)); // 元の時間切れの時刻を過ぎても、通知は増えない
      const d = once(rec);
      assert.deepEqual([d.kind, d.outcome], ['exited', 'task_cancelled']);
    }
    // ほぼ同時: どちらが勝っても 1 回
    for (let i = 0; i < 5; i++) {
      const ac = new AbortController();
      const rec = recorder();
      setTimeout(() => ac.abort(), 300);
      const p = rec.track(pool.run('spin', null, { timeoutMs: 300, signal: ac.signal, ...rec.opts }));
      const { error } = await p;
      assert.ok(['task_timeout', 'task_cancelled'].includes(error.code), error.code);
      const d = await rec.disposition;
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(once(rec).outcome, error.code);
      assert.equal(d.kind, 'exited');
      assert.equal(listeners(ac.signal), 0);
    }
    assert.equal(typeof await pool.run('pid', null), 'number', '競合のあとも動く');
  } finally { await pool.close(); }
});

test('取り消し 7: 結果が届いたあとの abort は何もしない（子は使い回され、通知は retained のまま 1 回）', T, async () => {
  const { pool, events } = make();
  try {
    const ac = new AbortController();
    const rec = recorder();
    const pid = await pool.run('pid', null, { signal: ac.signal, ...rec.opts });
    assert.equal(listeners(ac.signal), 0, '決着で listener が外れる');
    ac.abort();
    await turns();
    const d = await rec.disposition;
    assert.deepEqual([once(rec).kind, d.outcome], ['retained', 'ok']);
    assert.equal(await pool.run('pid', null), pid, '子は止められていない');
    assert.ok(!events.some((e) => e.event === 'task_cancel'));
  } finally { await pool.close(); }
});

test('取り消し 8: 成功・失敗・時間切れ・close のどれでも listener が元に戻る。同じ signal を複数の件で共有できる', T, async () => {
  const { pool } = make({ size: 1, maxQueue: 10 });
  const ac = new AbortController();
  try {
    assert.equal(listeners(ac.signal), 0);
    await pool.run('echo', 1, { signal: ac.signal });
    await assert.rejects(pool.run('throws', 1, { signal: ac.signal }), { code: 'task_failed' });
    await assert.rejects(pool.run('spin', null, { timeoutMs: 100, signal: ac.signal }), { code: 'task_timeout' });
    await assert.rejects(pool.run('echo', { fn() {} }, { signal: ac.signal }), { code: 'task_bad_input' });
    await assert.rejects(pool.run('exit', null, { signal: ac.signal }), { code: 'task_crashed' });
    assert.equal(listeners(ac.signal), 0);
    const hung = pool.run('spin', null, { timeoutMs: 20000, signal: ac.signal });
    const queued = pool.run('echo', 1, { signal: ac.signal });
    assert.equal(listeners(ac.signal), 2);
    const settled = Promise.allSettled([hung, queued]);
    await pool.close();
    assert.deepEqual((await settled).map((r) => r.reason.code), ['task_closed', 'task_closed']);
    assert.equal(listeners(ac.signal), 0, 'close のあとも残らない');
    ac.abort();
  } finally { await pool.close(); }
});

test('取り消し 9: 取り消した件と並行して、signal なしの件は従来どおり', T, async () => {
  const { pool } = make({ size: 2 });
  try {
    const ac = new AbortController();
    const p = pool.run('spin', null, { signal: ac.signal }).catch((e) => e.code);
    const results = await Promise.all([pool.run('echo', 1), pool.run('sum', { n: 10 })]);
    assert.deepEqual(results, [1, 55]);
    ac.abort();
    assert.equal(await p, 'task_cancelled');
    assert.equal(await pool.run('echo', 2), 2);
  } finally { await pool.close(); }
});

test('取り消し 10: close との併用。行列・実行中の abort と close が重なっても、各件の通知はちょうど 1 回で、close は配り終えて戻る', T, async () => {
  const { pool } = make({ size: 1, maxQueue: 10 });
  const items = [];
  for (const task of ['spin', 'echo', 'echo']) {
    const ac = new AbortController();
    const rec = recorder();
    items.push({ ac, rec, p: rec.track(pool.run(task, 1, { signal: ac.signal, ...rec.opts })) });
  }
  await items[0].rec.dispatched;
  items[1].ac.abort(); // 行列の件を abort
  const closing = pool.close();
  items[0].ac.abort(); // close の最中の abort（すでに拒否された件には何もしない）
  items[2].ac.abort();
  await closing;
  const codes = (await Promise.all(items.map((i) => i.p))).map((r) => r.error.code);
  assert.deepEqual(codes, ['task_closed', 'task_cancelled', 'task_closed']);
  for (const { rec, ac } of items) {
    assert.ok(rec.dispositions().length >= 1, 'close が戻った時点で通知は配られている');
    await turns();
    once(rec);
    assert.equal(listeners(ac.signal), 0);
  }
  assert.equal(items[0].rec.dispositions()[0].kind, 'exited');
  assert.equal(items[1].rec.dispositions()[0].kind, 'not_started');
});

test('取り消し 11: kill しても終わらない子（killChild の差し替え）は unconfirmed・stopped:false。あとの exit は通知を増やさない', T, async () => {
  const { pool, events } = make({ exitConfirmMs: 1, killChild: () => {} });
  const ac = new AbortController();
  const rec = recorder();
  let childPid = null;
  try {
    const p = rec.track(pool.run('spin', null, { signal: ac.signal, ...rec.opts, onDispatch: (a) => { childPid = a.pid; rec.opts.onDispatch(a); } }));
    await rec.dispatched;
    ac.abort();
    assert.equal((await p).error.code, 'task_cancelled');
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.outcome, d.reason, d.child, d.stopped, d.exit], ['unconfirmed', 'task_cancelled', 'exit_unconfirmed', 'unconfirmed', false, null]);
    assert.equal(alive(d.pid), true);
    process.kill(d.pid, 'SIGKILL');
    await waitUntil(() => events.some((e) => e.event === 'task_notify' && e.reason === 'exit_late'), 'exit_late');
  } finally {
    if (childPid !== null) { try { process.kill(childPid, 'SIGKILL'); } catch { /* すでに終了 */ } }
    await pool.close();
  }
  await turns();
  once(rec);
});

test('取り消し 12: 通知の関数なしでも abort で止まる（task_cancelled・子は止まる）', T, async () => {
  const { pool, events } = make();
  try {
    await pool.run('pid', null); // 子を温めておく（件は割り当ての時点で送られる）
    const ac = new AbortController();
    const p = pool.run('spin', null, { signal: ac.signal }).catch((e) => e.code);
    await waitUntil(() => pool.stats().busy === 1, '割り当て');
    ac.abort();
    assert.equal(await p, 'task_cancelled');
    assert.equal(listeners(ac.signal), 0);
    assert.equal(typeof await pool.run('pid', null), 'number');
    assert.deepEqual(events.filter((e) => e.event === 'task_cancel').map((e) => e.phase), ['running'], '通知の関数なしでも、送信済みなら running');
  } finally { await pool.close(); }
});

test('取り消し 13: 同じ signal を共有した実行中 1 件＋行列 5 件を abort すると、行列の件は子を起動せず not_started（phase: queued）、実行中の件だけ exited', T, async () => {
  const { pool, events } = make({ size: 1, maxQueue: 10 });
  const ac = new AbortController();
  const recs = [];
  const ps = [];
  for (let i = 0; i < 6; i++) {
    const rec = recorder();
    recs.push(rec);
    ps.push(rec.track(pool.run(i === 0 ? 'spin' : 'echo', i, { signal: ac.signal, ...rec.opts })));
  }
  try {
    await recs[0].dispatched;
    ac.abort();
    const codes = (await Promise.all(ps)).map((r) => r.error.code);
    assert.deepEqual(codes, Array(6).fill('task_cancelled'));
    const ds = await Promise.all(recs.map((r) => r.disposition));
    await turns();
    recs.forEach((r) => once(r));
    assert.deepEqual([ds[0].kind, ds[0].dispatched, ds[0].child], ['exited', true, 'exited']);
    for (const d of ds.slice(1)) {
      assert.deepEqual([d.kind, d.child, d.dispatched, d.pid, d.outcome], ['not_started', 'none', false, null, 'task_cancelled']);
    }
    assert.ok(!recs.slice(1).some((r) => r.log.includes('dispatch')), '行列の件は送られていない');
    assert.deepEqual(events.filter((e) => e.event === 'task_cancel').map((e) => [e.id, e.phase]).sort(), [[1, 'running'], [2, 'queued'], [3, 'queued'], [4, 'queued'], [5, 'queued'], [6, 'queued']]);
    assert.equal(pool.stats().workers, 0, '余分な子は起動していない');
    assert.equal(listeners(ac.signal), 0);
  } finally { await pool.close(); }
});
