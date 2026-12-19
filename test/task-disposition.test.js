// プールの件ごとの通知（run の onDispatch / onDisposition）。実物の子プロセスで、件が終わる経路ごとに「その件の子がどうなったか」を確かめる。
// 製品の呼び出し元には未結線（Phase 7B の占有が使う予定）。docs/architecture.md「件ごとの通知」。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTaskPool, createTaskPoolForTest } from '../server/tasks/pool.js';

const FIXTURE = new URL('./task-worker.fixture.js', import.meta.url);
const LATE_READY = new URL('./task-lateready.fixture.js', import.meta.url);
const BAD_LIMIT = new URL('./task-badlimit.fixture.js', import.meta.url);
const MB = 1048576;
const T = { timeout: 30000 }; // 待ちが終わらない退行（通知が来ない）を、ハングではなく失敗として出す
const NO_PROC = !existsSync('/proc/self/status');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const turns = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
// 条件が成り立つまで待つ（固定の時間ではなく事象を待つ。上限は失敗の診断のため）。
const waitUntil = async (fn, label = '条件') => {
  for (let i = 0; i < 1000; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`${label} が成り立たない`);
};
// 子と確認のタイマーは unref 済み（プロセスの終了を妨げない）。試験のあいだは、終了の通知を待てるようにイベントループを保持する。
let hold = null;
before(() => { hold = setInterval(() => {}, 1000); });
after(() => { clearInterval(hold); });
const mem = (rssMb, hwmMb = rssMb) => ({ rssBytes: rssMb * MB, hwmBytes: hwmMb * MB });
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

// 件ごとの記録。共有の log に、通知と run の決着を起きた順に積む。
function recorder(log = []) {
  const tag = Symbol('job');
  let resolveDisposition;
  const disposition = new Promise((r) => { resolveDisposition = r; });
  const rec = {
    log,
    disposition,
    opts: {
      onDispatch: (a) => { log.push({ tag, type: 'dispatch', value: a }); },
      onDisposition: (d) => { log.push({ tag, type: 'disposition', value: d }); resolveDisposition(d); },
    },
    track(promise) {
      return promise.then(
        (value) => { log.push({ tag, type: 'resolved', value }); return { value }; },
        (error) => { log.push({ tag, type: 'rejected', value: error }); return { error }; },
      );
    },
    entries: () => log.filter((e) => e.tag === tag),
    dispatches: () => rec.entries().filter((e) => e.type === 'dispatch').map((e) => e.value),
    dispositions: () => rec.entries().filter((e) => e.type === 'disposition').map((e) => e.value),
    types: () => rec.entries().map((e) => e.type),
  };
  return rec;
}
const KEYS = ['id', 'kind', 'outcome', 'reason', 'dispatched', 'pid', 'child', 'exit', 'stopped'].sort();

// 1 回だけ・形・順序（onDispatch は 0〜1 回で、必ず onDisposition より先）の共通の確認。
function checkOnce(rec) {
  const ds = rec.dispositions();
  assert.equal(ds.length, 1, `通知はちょうど 1 回: ${JSON.stringify(rec.types())}`);
  const d = ds[0];
  assert.deepEqual(Object.keys(d).sort(), KEYS);
  const dispatches = rec.dispatches();
  assert.ok(dispatches.length <= 1, 'onDispatch は最大 1 回');
  const types = rec.types().filter((t) => t === 'dispatch' || t === 'disposition');
  if (dispatches.length === 1) {
    assert.deepEqual(types, ['dispatch', 'disposition'], 'onDispatch が先');
    assert.equal(d.dispatched, true);
    assert.equal(dispatches[0].pid, d.pid);
    assert.equal(dispatches[0].id, d.id);
  } else assert.equal(d.dispatched, false);
  assert.equal(d.stopped, d.child !== 'unconfirmed');
  if (d.child === 'exited') assert.ok(d.exit && 'code' in d.exit && 'signal' in d.exit);
  else assert.equal(d.exit, null);
  return d;
}

const make = (options = {}) => {
  const events = [];
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, onEvent: (e) => events.push(e), ...options });
  return { pool, events };
};

test('通知: exitConfirmMs の検証（製品は 1000〜600000、試験用は 1 以上）。製品の工場関数は killChild を渡さない', T, () => {
  for (const bad of [999, 600001, 1.5, '5000', null]) {
    assert.throws(() => createTaskPool({ exitConfirmMs: bad }), (e) => e instanceof RangeError || e instanceof TypeError, String(bad));
  }
  assert.doesNotThrow(() => createTaskPool({ exitConfirmMs: 1000 }).close());
  assert.doesNotThrow(() => createTaskPool({ exitConfirmMs: 600000 }).close());
  assert.throws(() => createTaskPoolForTest({ workerFile: FIXTURE, exitConfirmMs: 0 }), RangeError);
  assert.doesNotThrow(() => createTaskPoolForTest({ workerFile: FIXTURE, exitConfirmMs: 1 }).close());
  const src = readFileSync(new URL('../server/tasks/pool.js', import.meta.url), 'utf8');
  const body = /export function createTaskPool\(options = \{\}\) \{[\s\S]*?\n\}/.exec(src)[0];
  assert.ok(!/killChild/.test(body), 'createTaskPool は killChild を makePool へ渡さない');
});

test('通知 1: 成功は retained・ok。onDispatch は 1 回で pid は子の pid', T, async () => {
  const { pool } = make();
  const rec = recorder();
  try {
    const { value } = await rec.track(pool.run('pid', null, rec.opts));
    const d = await rec.disposition;
    checkOnce(rec);
    assert.deepEqual([d.kind, d.outcome, d.reason, d.dispatched, d.child, d.stopped], ['retained', 'ok', null, true, 'alive', true]);
    assert.equal(d.pid, value);
    assert.equal(rec.dispatches()[0].pid, value);
    assert.ok(Number.isInteger(d.id) && d.id > 0);
  } finally { await pool.close(); }
  checkOnce(rec);
});

test('通知 2: タスクの例外・未知のタスクは retained（子は使い回す）', T, async () => {
  const { pool } = make();
  try {
    const pid = await pool.run('pid', null);
    for (const [task, code] of [['throws', 'task_failed'], ['nope', 'unknown_task']]) {
      const rec = recorder();
      const { error } = await rec.track(pool.run(task, { secret: 1 }, rec.opts));
      assert.equal(error.code, code);
      const d = await rec.disposition;
      assert.deepEqual([d.kind, d.outcome, d.reason, d.dispatched, d.child, d.pid], ['retained', code, null, true, 'alive', pid]);
      checkOnce(rec);
    }
    assert.equal(await pool.run('pid', null), pid, '同じ子が続けて使われる');
  } finally { await pool.close(); }
});

test('通知 3: 件の時間切れは、拒否のあとに子の終了（SIGKILL）を確かめてから exited。その pid のプロセスは居ない', T, async () => {
  const { pool } = make();
  try {
    const rec = recorder();
    const { error } = await rec.track(pool.run('spin', null, { timeoutMs: 200, ...rec.opts }));
    assert.equal(error.code, 'task_timeout');
    const d = await rec.disposition;
    assert.equal(alive(d.pid), false, '通知の時点で子はもう居ない（exit を見てから通知している）');
    assert.deepEqual([d.kind, d.outcome, d.dispatched, d.child, d.stopped], ['exited', 'task_timeout', true, 'exited', true]);
    assert.deepEqual(d.exit, { code: null, signal: 'SIGKILL' });
    assert.deepEqual(rec.types(), ['dispatch', 'rejected', 'disposition'], '通知は run の拒否より後');
    checkOnce(rec);
  } finally { await pool.close(); }
});

test('通知 4・5: ヒープ超過で落ちる・自分で終了・自分を kill は exited（task_out_of_memory / task_crashed）', T, async () => {
  const { pool } = make({ maxOldGenerationSizeMb: 32, timeoutMs: 20000 });
  try {
    for (const [task, code, exit] of [
      ['alloc', 'task_out_of_memory', { code: null, signal: 'SIGABRT' }],
      ['exit', 'task_crashed', { code: 3, signal: null }],
      ['selfkill', 'task_crashed', { code: null, signal: 'SIGKILL' }],
    ]) {
      const rec = recorder();
      const { error } = await rec.track(pool.run(task, null, rec.opts));
      assert.equal(error.code, code, task);
      const d = await rec.disposition;
      assert.deepEqual([d.kind, d.outcome, d.dispatched, d.child], ['exited', code, true, 'exited'], task);
      assert.deepEqual(d.exit, exit, task);
      if (code === 'task_out_of_memory') assert.equal(d.reason, 'heap');
      checkOnce(rec);
    }
  } finally { await pool.close(); }
});

test('通知 6・7: RSS の監視の超過（rss_poll）・結果の時点のピーク超過（rss_peak）は exited', T, async () => {
  const poll = make({ readMemory: fake((pid, nth) => (nth === 1 ? mem(20) : mem(150))), rssPollMs: 10, maxRssMb: 100 });
  try {
    const rec = recorder();
    const { error } = await rec.track(poll.pool.run('spin', null, { timeoutMs: 10000, ...rec.opts }));
    assert.equal(error.code, 'task_out_of_memory');
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.outcome, d.reason, d.dispatched, d.child], ['exited', 'task_out_of_memory', 'rss_poll', true, 'exited']);
    assert.deepEqual(d.exit, { code: null, signal: 'SIGKILL' });
    checkOnce(rec);
  } finally { await poll.pool.close(); }
  const peak = make({ readMemory: fake((pid, nth) => (nth === 1 ? mem(20) : mem(20, 180))), rssPollMs: 10000, maxRssMb: 100 });
  try {
    const rec = recorder();
    await rec.track(peak.pool.run('echo', 1, rec.opts));
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.outcome, d.reason, d.dispatched, d.child], ['exited', 'task_out_of_memory', 'rss_peak', true, 'exited']);
    checkOnce(rec);
  } finally { await peak.pool.close(); }
});

test('通知 6（実際の /proc）: RSS の上限を超えた子は exited・rss_poll', { ...T, skip: NO_PROC }, async () => {
  const { pool } = make({ maxRssMb: 96, rssPollMs: 10, timeoutMs: 20000 });
  try {
    const rec = recorder();
    const { error } = await rec.track(pool.run('hold', { mb: 160, ms: 5000 }, rec.opts));
    assert.equal(error.code, 'task_out_of_memory');
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.reason, d.child], ['exited', 'rss_poll', 'exited']);
    assert.equal(alive(d.pid), false);
    checkOnce(rec);
  } finally { await pool.close(); }
});

test('通知 8: メモリを計測できない（ready の時点）は、入力を送らずに子を捨てるので dispatched:false・exited・task_unlimited', T, async () => {
  const { pool } = make({ readMemory: fake(() => null), rssUnmeasured: 'reject' });
  try {
    const rec = recorder();
    const { error } = await rec.track(pool.run('echo', 1, rec.opts));
    assert.equal(error.code, 'task_unlimited');
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.outcome, d.reason, d.dispatched, d.child], ['exited', 'task_unlimited', 'rss_unmeasured', false, 'exited']);
    assert.equal(rec.dispatches().length, 0);
    assert.ok(Number.isInteger(d.pid));
    checkOnce(rec);
  } finally { await pool.close(); }
});

test('通知 9: 例外で終わり、結果の時点でピーク超過（子を捨てる task_failed）は exited。超過が無ければ retained（code から推測しない）', T, async () => {
  let first = null;
  const { pool } = make({ readMemory: fake((pid, nth) => { first ??= pid; return nth === 1 || pid !== first ? mem(20) : mem(20, 180); }), rssPollMs: 10000, maxRssMb: 100 });
  try {
    const rec = recorder();
    const { error } = await rec.track(pool.run('throws', 1, rec.opts));
    assert.equal(error.code, 'task_failed');
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.outcome, d.reason, d.dispatched, d.child, d.pid], ['exited', 'task_failed', null, true, 'exited', first]);
    checkOnce(rec);
    const again = recorder();
    await again.track(pool.run('throws', 1, again.opts)); // 新しい子は上限内 → 同じ task_failed でも使い回す
    const d2 = await again.disposition;
    assert.deepEqual([d2.kind, d2.outcome, d2.child], ['retained', 'task_failed', 'alive']);
    assert.notEqual(d2.pid, first);
  } finally { await pool.close(); }
});

test('通知 10: close() は、実行中の件を exited・task_closed、待ち行列の件を not_started・task_closed にし、両方の通知の後に戻る', T, async () => {
  const { pool } = make({ size: 1, timeoutMs: 20000 });
  const log = [];
  const running = recorder(log);
  const waiting = recorder(log);
  const r1 = running.track(pool.run('spin', null, running.opts));
  const r2 = waiting.track(pool.run('echo', 1, waiting.opts));
  await waitUntil(() => running.dispatches().length === 1, '実行中の件の送信');
  await pool.close();
  log.push({ tag: null, type: 'close' });
  assert.equal((await r1).error.code, 'task_closed');
  assert.equal((await r2).error.code, 'task_closed');
  const at = (rec) => log.findIndex((e) => e.tag !== null && rec.entries().includes(e) && e.type === 'disposition');
  const closeAt = log.findIndex((e) => e.type === 'close');
  assert.ok(at(running) >= 0 && at(running) < closeAt, 'close() の resolve は実行中の件の通知の後');
  assert.ok(at(waiting) >= 0 && at(waiting) < closeAt, 'close() の resolve は待ち行列の件の通知の後');
  const d1 = checkOnce(running);
  assert.deepEqual([d1.kind, d1.outcome, d1.dispatched, d1.child], ['exited', 'task_closed', true, 'exited']);
  assert.equal(alive(d1.pid), false);
  const d2 = checkOnce(waiting);
  assert.deepEqual([d2.kind, d2.outcome, d2.dispatched, d2.child, d2.pid], ['not_started', 'task_closed', false, 'none', null]);
});

test('通知 11: 事前の拒否（closed・unknown・unlimited）は not_started・dispatched:false・id null で 1 回', T, async () => {
  const { pool } = make();
  await pool.close();
  const closedRec = recorder();
  assert.equal((await closedRec.track(pool.run('echo', 1, closedRec.opts))).error.code, 'task_closed');
  const product = createTaskPool({ size: 1 });
  const unknownRec = recorder();
  assert.equal((await unknownRec.track(product.run('nope', 1, unknownRec.opts))).error.code, 'unknown_task');
  await product.close();
  // unlimited: ヒープ上限が効かない子を見たあとの件は、事前に拒否する
  const bad = createTaskPoolForTest({ size: 1, workerFile: BAD_LIMIT });
  const firstRec = recorder();
  const unlimitedRec = recorder();
  try {
    assert.equal((await firstRec.track(bad.run('echo', 1, firstRec.opts))).error.code, 'task_unlimited');
    assert.equal((await unlimitedRec.track(bad.run('echo', 2, unlimitedRec.opts))).error.code, 'task_unlimited');
  } finally { await bad.close(); }
  const d0 = checkOnce(firstRec);
  assert.deepEqual([d0.kind, d0.outcome, d0.dispatched, d0.child], ['exited', 'task_unlimited', false, 'exited'], '上限の確認で捨てた子は exited');
  await turns();
  for (const [label, r, code] of [['closed', closedRec, 'task_closed'], ['unknown', unknownRec, 'unknown_task'], ['unlimited', unlimitedRec, 'task_unlimited']]) {
    const d = checkOnce(r);
    assert.deepEqual([d.kind, d.outcome, d.dispatched, d.child, d.pid, d.id, d.stopped], ['not_started', code, false, 'none', null, null, true], label);
  }
});

test('通知 11（続き）: busy・不正な timeoutMs・不正な通知の関数の事前の拒否も not_started で 1 回（onDispatch は呼ばない）', T, async () => {
  const { pool } = make({ size: 1, maxQueue: 0, timeoutMs: 20000 });
  const spin = pool.run('spin', null).catch((e) => e);
  const recs = [recorder(), recorder(), recorder()];
  const calls = [
    pool.run('echo', 1, recs[0].opts),
    pool.run('echo', 1, { timeoutMs: 0, ...recs[1].opts }),
    pool.run('echo', 1, { onDispatch: 'x', onDisposition: recs[2].opts.onDisposition }),
  ];
  const codes = [];
  for (const [i, p] of calls.entries()) codes.push((await recs[i].track(p)).error.code);
  assert.deepEqual(codes, ['task_busy', 'task_bad_input', 'task_bad_input']);
  await pool.close();
  await spin;
  for (const r of recs) {
    const d = checkOnce(r);
    assert.deepEqual([d.kind, d.dispatched, d.child, d.id], ['not_started', false, 'none', null]);
    assert.equal(r.dispatches().length, 0);
  }
});

test('通知 12: 入力を複製できないときは not_started・task_bad_input・onDispatch 0 回。次の件は同じ子で通る', T, async () => {
  const { pool } = make();
  try {
    const pid = await pool.run('pid', null);
    const rec = recorder();
    const { error } = await rec.track(pool.run('echo', { fn() {} }, rec.opts));
    assert.equal(error.code, 'task_bad_input');
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.outcome, d.dispatched, d.child, d.pid, d.stopped], ['not_started', 'task_bad_input', false, 'alive', pid, true]);
    assert.equal(rec.dispatches().length, 0);
    checkOnce(rec);
    assert.equal(await pool.run('pid', null), pid);
  } finally { await pool.close(); }
});

test('通知 13: 起動の時間切れ（ready が来ない子を kill）は dispatched:false で、子の終了を確かめて exited', T, async () => {
  const { pool } = make({ workerFile: LATE_READY, startTimeoutMs: 50 });
  try {
    const rec = recorder();
    const { error } = await rec.track(pool.run('echo', 1, rec.opts));
    assert.equal(error.code, 'task_unlimited');
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.outcome, d.dispatched, d.child], ['exited', 'task_unlimited', false, 'exited']);
    assert.deepEqual(d.exit, { code: null, signal: 'SIGKILL' });
    assert.equal(alive(d.pid), false);
    assert.equal(rec.dispatches().length, 0);
    checkOnce(rec);
  } finally { await pool.close(); }
});

test('通知 14: 送信の直前の取り替え（replace）では、onDispatch の pid は新しい子。古い子の終了では通知しない。結果は retained・ok', T, async () => {
  let first = null;
  let armed = false;
  const { pool, events } = make({ size: 1, rssPollMs: 10000, maxRssMb: 100, readMemory: fake((pid) => { first ??= pid; return armed && pid === first ? mem(150) : mem(20); }) });
  try {
    const old = await pool.run('pid', null);
    assert.equal(old, first);
    armed = true;
    const rec = recorder();
    const { value } = await rec.track(pool.run('pid', null, rec.opts));
    assert.notEqual(value, old);
    assert.ok(events.some((e) => e.reason === 'rss_poll' && e.phase === 'dispatch'), JSON.stringify(events));
    await waitUntil(() => !alive(old), '古い子の終了');
    await turns();
    const d = checkOnce(rec);
    assert.deepEqual([d.kind, d.outcome, d.dispatched, d.child, d.pid], ['retained', 'ok', true, 'alive', value]);
    assert.equal(rec.dispatches()[0].pid, value, 'onDispatch の pid は新しい子');
  } finally { await pool.close(); }
});

test('通知 15: 子の終了を確かめられない（kill しても終わらない子・exitConfirmMs: 1）は unconfirmed・stopped:false。あとの exit は exit_late だけで通知は 1 回のまま', T, async () => {
  const { pool, events } = make({ exitConfirmMs: 1, killChild: () => {} });
  const rec = recorder();
  let childPid = null;
  try {
    const { error } = await rec.track(pool.run('spin', null, { timeoutMs: 200, ...rec.opts, onDispatch: (a) => { childPid = a.pid; rec.opts.onDispatch(a); } }));
    assert.equal(error.code, 'task_timeout');
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.outcome, d.reason, d.dispatched, d.child, d.exit, d.stopped], ['unconfirmed', 'task_timeout', 'exit_unconfirmed', true, 'unconfirmed', null, false]);
    assert.equal(alive(d.pid), true, '子は動き続けている（終了を確かめられないので stopped:false）');
    process.kill(d.pid, 'SIGKILL');
    await waitUntil(() => events.some((e) => e.event === 'task_notify' && e.reason === 'exit_late' && e.pid === d.pid), 'exit_late の記録');
  } finally {
    // 断言が先に落ちても、kill しても終わらない子を残して close() が戻らなくならないようにする。
    if (childPid !== null) { try { process.kill(childPid, 'SIGKILL'); } catch { /* すでに終了 */ } }
    await pool.close();
  }
  await turns();
  checkOnce(rec);
});

test('通知 15（安全網）: 分類の経路を通らない件は、unconfirmed・unclassified・stopped:false がちょうど 1 回。製品の工場関数は classify を渡さない', T, async () => {
  const { pool } = make({ classify: () => false });
  try {
    for (const [task, input, extra] of [['echo', 1, {}], ['spin', null, { timeoutMs: 100 }]]) {
      const rec = recorder();
      await rec.track(pool.run(task, input, { ...extra, ...rec.opts }));
      const d = await rec.disposition;
      await turns();
      assert.deepEqual([d.kind, d.reason, d.child, d.stopped, d.dispatched], ['unconfirmed', 'unclassified', 'unconfirmed', false, true], task);
      checkOnce(rec);
    }
  } finally { await pool.close(); }
  const src = readFileSync(new URL('../server/tasks/pool.js', import.meta.url), 'utf8');
  assert.ok(!/classify/.test(/export function createTaskPool\(options = \{\}\) \{[\s\S]*?\n\}/.exec(src)[0]), 'createTaskPool は classify を渡さない');
});

test('通知 16: 通知の関数が例外を投げてもプールは続き、onEvent に callback_threw を残す', T, async () => {
  const { pool, events } = make();
  try {
    const p = pool.run('echo', 1, { onDispatch: () => { throw new Error('dispatch'); }, onDisposition: () => { throw new Error('disposition'); } });
    assert.equal(await p, 1);
    await waitUntil(() => events.filter((e) => e.event === 'task_notify' && e.reason === 'callback_threw').length === 2, 'callback_threw の記録');
    const rec = recorder();
    assert.equal(await pool.run('echo', 2, rec.opts), 2);
    const d = await rec.disposition;
    assert.equal(d.kind, 'retained');
    const thrower = pool.run('spin', null, { timeoutMs: 100, onDisposition: () => { throw new Error('x'); } }).catch((e) => e.code);
    assert.equal(await thrower, 'task_timeout');
    assert.equal(await pool.run('echo', 3), 3);
  } finally { await pool.close(); }
  assert.ok(events.filter((e) => e.reason === 'callback_threw').length >= 3);
});

test('通知 17: 事象を混ぜた多数の件で、件ごとに通知はちょうど 1 回、onDispatch は 0〜1 回で必ず先', { timeout: 120000 }, async () => {
  const { pool } = make({ size: 2, maxQueue: 1000, timeoutMs: 20000 });
  const log = [];
  const plan = [];
  for (let i = 0; i < 6; i++) {
    plan.push(['echo', i, {}, 'retained']);
    plan.push(['throws', i, {}, 'retained']);
    plan.push(['spin', null, { timeoutMs: 150 }, 'exited']);
    plan.push(['exit', null, {}, 'exited']);
    plan.push(['selfkill', null, {}, 'exited']);
    plan.push(['echo', { fn() {} }, {}, 'not_started']);
    plan.push(['echo', i, { timeoutMs: -1 }, 'not_started']);
  }
  const recs = plan.map(([task, input, extra, kind]) => {
    const r = recorder(log);
    r.kind = kind;
    r.done = r.track(pool.run(task, input, { ...extra, ...r.opts }));
    return r;
  });
  await Promise.all(recs.map((r) => r.done));
  await Promise.all(recs.map((r) => r.disposition));
  await pool.close();
  await turns();
  const ids = new Set();
  for (const r of recs) {
    const d = checkOnce(r);
    assert.equal(d.kind, r.kind, JSON.stringify(d));
    if (d.id !== null) { assert.ok(!ids.has(d.id)); ids.add(d.id); }
  }
});

// 意図（2026 の変更）: 以前は「関数を渡さない run では 'exit' の listener を 0 にする」だった。子が先に終わったあとの孫を、通知の有無に関係なく止める
// ため（docs/architecture.md「子孫の停止」）、グループ停止のときは spawn で子ごとに 'exit' の listener を 1 つだけ付ける。
// 変わらないこと: 件ごとの足し増し（通知のためのマイクロタスク・listener・タイマー）は、関数を渡さない run ではゼロ。
// 固定の仕方: 子の起動を伴わない run（待機中の子を使い回す）で listener が 0、子 1 体につきちょうど 1、グループ停止が無効なら 0。
test('通知 18: 関数を渡さない run は、件ごとには通知のためのマイクロタスク・exit の listener・タイマーを足さない（グループ停止の exit の listener は子ごとに 1 つ）', T, async () => {
  const fromPool = () => /server[\\/]tasks[\\/]pool\.js/.test(new Error().stack);
  const realSetTimeout = globalThis.setTimeout;
  const realQueueMicrotask = globalThis.queueMicrotask;
  const realOn = Object.getOwnPropertyDescriptor(ChildProcess.prototype, 'on');
  const count = { timeouts: 0, microtasks: 0, exitListeners: 0, spawns: 0 };
  const workers = []; // 起動した子（listenerCount で、addListener・prependListener 経由の登録も見る）
  globalThis.setTimeout = function (...args) { if (fromPool()) count.timeouts++; return realSetTimeout.apply(this, args); };
  globalThis.queueMicrotask = function (...args) { if (fromPool()) count.microtasks++; return realQueueMicrotask.apply(this, args); };
  ChildProcess.prototype.on = function (event, ...rest) {
    if (event === 'exit' && fromPool()) count.exitListeners++;
    if (event === 'error' && fromPool()) { count.spawns++; workers.push(this); } // spawn が子ごとに必ず 1 回付ける 'error' で、起動した子の数を数える
    return Object.getPrototypeOf(ChildProcess.prototype).on.call(this, event, ...rest);
  };
  const scenario = async (withNotify, options = {}) => {
    for (const k of Object.keys(count)) count[k] = 0;
    workers.length = 0;
    const { pool } = make({ size: 1, ...options });
    const rec = recorder();
    const opts = withNotify ? rec.opts : {};
    assert.equal(await pool.run('echo', 1, opts), 1); // 子を起動する
    const first = { ...count };
    const before2 = { ...count };
    assert.equal(await pool.run('echo', 2, opts), 2); // 待機中の子を使い回す（子の起動なし）
    const held = workers[0].listenerCount('exit');
    for (let i = 0; i < 3; i++) assert.equal(await pool.run('echo', 10 + i, opts), 10 + i); // 使い回しを重ねる
    const heldAfter = workers[0].listenerCount('exit'); // 件ごとに増えない（どの登録経路でも）
    const reuse = { held, heldAfter, exit: count.exitListeners - before2.exitListeners, spawns: count.spawns - before2.spawns };
    assert.equal((await pool.run('spin', null, { timeoutMs: 100, ...opts }).catch((e) => e)).code, 'task_timeout'); // 子を捨てる
    assert.equal((await pool.run('echo', { fn() {} }, opts).catch((e) => e)).code, 'task_bad_input');
    assert.equal(await pool.run('echo', 3, opts), 3); // 新しい子を起動する
    if (withNotify) await rec.disposition;
    await pool.close();
    await turns();
    return { ...count, first, reuse };
  };
  let without;
  let withFns;
  let noGroup;
  try {
    without = await scenario(false);
    withFns = await scenario(true);
    noGroup = await scenario(false, { killGroup: false });
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.queueMicrotask = realQueueMicrotask;
    if (realOn) Object.defineProperty(ChildProcess.prototype, 'on', realOn);
    else delete ChildProcess.prototype.on;
  }
  const info = JSON.stringify({ without, withFns, noGroup });
  assert.equal(without.microtasks, 0, info);
  assert.equal(without.spawns, 2, `計測が効いている（子を 2 体起動）: ${info}`);
  assert.deepEqual([without.reuse.spawns, without.reuse.exit], [0, 0], `子の起動を伴わない run は listener を足さない（件ごとの登録は 0）: ${info}`);
  assert.equal(without.reuse.heldAfter, without.reuse.held, `使い回す子の exit の listener は件ごとに増えない: ${info}`);
  assert.equal(without.first.exitListeners, 1, `子 1 体につき登録はちょうど 1: ${info}`);
  assert.equal(without.exitListeners, without.spawns, `登録の総数は起動した子の数と等しい: ${info}`);
  assert.ok(withFns.microtasks > 0 && withFns.exitListeners === withFns.spawns + 1, `計測が効いている（通知の件の分だけ増える）: ${info}`);
  assert.equal(without.timeouts, withFns.timeouts - 1, `確認のタイマーは通知の関数を持つ件の分だけ: ${info}`);
  assert.equal(noGroup.exitListeners, 0, `グループ停止が無効なら listener を付けない: ${info}`);
});

// 通知の関数が async で拒否しても、親が落ちない（未処理の拒否で終了コード 1 にならない）。別プロセスで確かめる。
const ASYNC_NOTIFY = fileURLToPath(new URL('./task-asyncnotify.fixture.js', import.meta.url));
for (const mode of ['reject', 'thenGetter', 'thenThrows', 'unclassified']) {
  test(`通知: async の通知が拒否しても親は落ちない・件の結果と回数は変わらない（${mode}）`, T, () => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ASYNC_NOTIFY, mode], { encoding: 'utf8', timeout: 25000 });
    assert.equal(r.status, 0, `status=${r.status} stderr=${r.stderr}`);
    assert.doesNotMatch(r.stderr, /unhandled|UnhandledPromiseRejection|secret-token/i);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.first, { ok: 1 });
    assert.deepEqual(out.second, { ok: 2 }); // 次の件も正常
    assert.equal(out.calls.disposition, 1);
    assert.equal(out.calls.dispatch, 1);
    // 記録: 通知の関数ごとに 1 回（dispatch と disposition で計 2 回）。中身（秘密）は出さない。
    assert.deepEqual(out.events, [{ event: 'task_notify', reason: 'callback_threw' }, { event: 'task_notify', reason: 'callback_threw' }]);
    assert.doesNotMatch(r.stdout, /secret-token/);
  });
}
