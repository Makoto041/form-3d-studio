// プールの子孫の停止。実物のプロセスで、時間切れ・取り消し・close のあとに、子の子（孫）までプロセスグループごと止まり、
// 通知が exited（stopped: true）になることを確かめる。グループに残っているときは unconfirmed。製品の呼び出し元には未結線。
// docs/architecture.md「子孫の停止」。Linux 前提（/proc を読む）。プラットフォームの分岐は usesProcessGroup を単体で試す。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskPool, createTaskPoolForTest, usesProcessGroup } from '../server/tasks/pool.js';

const FIXTURE = new URL('./task-descendants.fixture.js', import.meta.url);
const T = { timeout: 30000 };
// 時間切れで止める試験の上限。子が孫を起こす前に時間切れになると孫の pid が書かれず試験が落ちる（負荷の高い実行機で 300ms では 1 回起きた）ので、余裕を持たせる。
const HANG_MS = 1500;
const dir = mkdtempSync(join(tmpdir(), 'desc-'));
let seq = 0;
const pidFile = () => join(dir, `g${seq++}`);
const spawned = new Set(); // 後始末のために、起こした孫・子の pid を控える

let hold = null;
before(() => { hold = setInterval(() => {}, 1000); });
after(async () => {
  clearInterval(hold);
  // 試験の後始末: 控えた孫・子を必ず SIGKILL し、残っていないことを確かめる。
  for (const pid of spawned) { try { process.kill(pid, 'SIGKILL'); } catch { /* すでに無い */ } }
  await waitUntil(() => [...spawned].every(dead), '孫・子の停止');
  rmSync(dir, { recursive: true, force: true });
});

// /proc/<pid>/stat の状態文字（comm に ')' があっても最後の ')' の後ろを読む）。無ければ null。
function procState(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).split(' ');
  } catch { return null; }
}
// 孫が止まっている: プロセスが無い、または Z / X（死んでいて、init に回収されるのを待つだけ。kill(pid, 0) は成功するので /proc で見る）。
const dead = (pid) => { const s = procState(pid); return s === null || s[0] === 'Z' || s[0] === 'X'; };
const waitUntil = async (fn, label) => {
  for (let i = 0; i < 1000; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`${label} が成り立たない`);
};
const readPid = async (path) => {
  await waitUntil(() => { try { return readFileSync(path, 'utf8') !== ''; } catch { return false; } }, '孫の pid');
  const pid = Number(readFileSync(path, 'utf8'));
  spawned.add(pid);
  return pid;
};
function recorder() {
  let resolve;
  const disposition = new Promise((r) => { resolve = r; });
  const rec = { dispatched: null, disposition, opts: { onDispatch: (a) => { rec.dispatched = a; }, onDisposition: resolve } };
  return rec;
}
const settled = (p) => p.then((value) => ({ value }), (error) => ({ error }));
const make = (options = {}) => {
  const events = [];
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, onEvent: (e) => events.push(e), ...options });
  return { pool, events };
};

test('子孫 1: usesProcessGroup は win32 だけ false（分岐の関数を単体で）。製品の既定は platform に従う', () => {
  assert.equal(usesProcessGroup('linux'), true);
  assert.equal(usesProcessGroup('darwin'), true);
  assert.equal(usesProcessGroup('freebsd'), true);
  assert.equal(usesProcessGroup('win32'), false);
  assert.equal(usesProcessGroup(), process.platform !== 'win32');
  assert.doesNotThrow(() => createTaskPool({ size: 1 }).close());
});

test('子孫 2: 時間切れで孫まで止まる。子はグループの先頭（pgid = 子の pid）、孫は同じグループ。通知は exited・stopped: true', T, async () => {
  const { pool } = make();
  const path = pidFile();
  const rec = recorder();
  try {
    const { error } = await settled(pool.run('hang', { path }, { timeoutMs: HANG_MS, ...rec.opts }));
    assert.equal(error.code, 'task_timeout');
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped, d.reason], ['exited', 'exited', true, null]);
    assert.deepEqual(d.exit, { code: null, signal: 'SIGKILL' });
    assert.ok(dead(g), '通知の時点で孫も止まっている（exited は孫の停止の確認のあと）');
  } finally { await pool.close(); }
});

test('子孫 3: 孫は子と同じ新しいグループに入る（pgid は子の pid で、親のグループではない）', T, async () => {
  const { pool } = make();
  const path = pidFile();
  const rec = recorder();
  try {
    const running = settled(pool.run('hang', { path }, { timeoutMs: 20000, ...rec.opts }));
    const g = await readPid(path);
    await waitUntil(() => rec.dispatched !== null, 'onDispatch');
    const child = rec.dispatched.pid;
    spawned.add(child);
    assert.equal(procState(g)[2], String(child), '孫の pgid = 子の pid');
    assert.equal(procState(child)[2], String(child), '子の pgid = 子の pid');
    assert.notEqual(procState(process.pid)[2], String(child));
    await pool.close();
    await running;
    await waitUntil(() => dead(g), '孫の停止'); // 通知を待たない経路（件の通知なし）は、SIGKILL の配達までの短い間を待つ
  } finally { await pool.close(); }
});

test('子孫 4: 取り消し（実行中）で孫まで止まる。通知は exited・stopped: true', T, async () => {
  const { pool } = make();
  const path = pidFile();
  const rec = recorder();
  const ac = new AbortController();
  try {
    const running = settled(pool.run('hang', { path }, { signal: ac.signal, timeoutMs: 20000, ...rec.opts }));
    const g = await readPid(path);
    assert.ok(!dead(g), '取り消す前は孫が生きている');
    ac.abort();
    const { error } = await running;
    assert.equal(error.code, 'task_cancelled');
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped, d.dispatched], ['exited', 'exited', true, true]);
    assert.ok(dead(g));
  } finally { await pool.close(); }
});

test('子孫 5: close で孫まで止まる。実行中の件の通知は exited・stopped: true。待機中の子（使い回し中）の孫も止まる', T, async () => {
  const { pool } = make({ size: 2 });
  const running = pidFile();
  const idle = pidFile();
  const rec = recorder();
  try {
    const kept = await pool.run('grandchild', { path: idle }); // 完了して待機に戻る子（その件の孫が残る）
    assert.ok(Number.isInteger(kept));
    const gIdle = await readPid(idle);
    const p = settled(pool.run('hang', { path: running }, { timeoutMs: 20000, ...rec.opts }));
    const g = await readPid(running);
    await pool.close();
    const { error } = await p;
    assert.equal(error.code, 'task_closed');
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped], ['exited', 'exited', true]);
    assert.ok(dead(g), '実行中の件の孫');
    await waitUntil(() => dead(gIdle), '待機中の子の孫（close は全ての子のグループを止める）'); // 通知の無い子は、SIGKILL の配達までの短い間を待つ
  } finally { await pool.close(); }
});

test('子孫 6: killGroup: false（win32 相当）だと子は止まるが孫は残る。通知は unconfirmed・group_unsupported（stopped: false）', T, async () => {
  const { pool } = make({ killGroup: false });
  const path = pidFile();
  const rec = recorder();
  try {
    const { error } = await settled(pool.run('hang', { path }, { timeoutMs: HANG_MS, ...rec.opts }));
    assert.equal(error.code, 'task_timeout');
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped, d.reason], ['unconfirmed', 'unconfirmed', false, 'group_unsupported'], 'グループで止められない環境は exited と言わない');
    assert.equal(d.exit.signal, 'SIGKILL', '直接の子の終了は添える');
    assert.ok(!dead(g), '孫が残っている（この環境では止めない・確かめない）');
    assert.notEqual(procState(g)[2], String(d.pid), '子はグループの先頭ではない');
  } finally { await pool.close(); }
});

test('子孫 7: グループに残っているときは unconfirmed（reason: group_unconfirmed・stopped: false）。差し替えで固定', T, async () => {
  const sent = [];
  const signalGroup = (pid, signal) => {
    sent.push(signal);
    if (signal === 0) return; // いつまでも「グループに生きている」
    process.kill(-pid, signal);
  };
  const { pool, events } = make({ signalGroup, exitConfirmMs: 300 });
  const path = pidFile();
  const rec = recorder();
  try {
    await settled(pool.run('hang', { path }, { timeoutMs: HANG_MS, ...rec.opts }));
    await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped, d.reason], ['unconfirmed', 'unconfirmed', false, 'group_unconfirmed']);
    assert.equal(d.outcome, 'task_timeout');
    assert.ok(sent.includes('SIGKILL') && sent.includes(0));
    assert.deepEqual(events.filter((e) => e.reason === 'exit_late'), []);
  } finally { await pool.close(); }
});

test('子孫 8: 子の終了が確かめられないときは従来どおり exit_unconfirmed（group_unconfirmed と区別できる）', T, async () => {
  const { pool } = make({ killChild: () => {}, exitConfirmMs: 300 });
  const path = pidFile();
  const rec = recorder();
  try {
    await settled(pool.run('hang', { path }, { timeoutMs: HANG_MS, ...rec.opts }));
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.stopped, d.reason], ['unconfirmed', false, 'exit_unconfirmed']);
    process.kill(-d.pid, 'SIGKILL'); // 後始末（killChild を無効にしたので自分で止める）
    await waitUntil(() => dead(g), '孫の停止');
  } finally {
    // assert が途中で落ちても、killChild を無効にした子が残って close() が終わらないことのないように、グループを止めてから閉じる。
    const pid = rec.dispatched?.pid;
    if (pid) { spawned.add(pid); try { process.kill(-pid, 'SIGKILL'); } catch { /* すでに無い */ } }
    await pool.close();
  }
});

test('子孫 9: グループへの送信が失敗したら直接の子へ SIGKILL にフォールバックし、記録する（孫は残るので unconfirmed）', T, async () => {
  const signalGroup = (pid, signal) => {
    if (signal === 'SIGKILL') throw Object.assign(new Error('x'), { code: 'EPERM' });
    process.kill(-pid, signal);
  };
  const { pool, events } = make({ signalGroup, exitConfirmMs: 400 });
  const path = pidFile();
  const rec = recorder();
  try {
    const { error } = await settled(pool.run('hang', { path }, { timeoutMs: HANG_MS, ...rec.opts }));
    assert.equal(error.code, 'task_timeout');
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual(d.exit, { code: null, signal: 'SIGKILL' }, '直接の子は止まった');
    assert.deepEqual([d.kind, d.stopped, d.reason], ['unconfirmed', false, 'group_unconfirmed'], '孫が残るので exited と言わない');
    assert.ok(!dead(g));
    const notes = events.filter((e) => e.event === 'task_notify' && e.reason === 'group_kill_failed');
    // 1 回は kill() の送信（フォールバックあり）、もう 1 回は子が先に終わったあとの listener の送信（phase: after_exit。記録だけ）。
    assert.equal(notes.length, 2);
    assert.deepEqual(notes.map((n) => n.phase), [undefined, 'after_exit']);
    assert.ok(notes.every((n) => n.code === 'EPERM'));
  } finally { await pool.close(); }
});

test('子孫 10: 子が自分で終わったあと（回収後）は、存在確認（0）が成功したときだけ -pid へ SIGKILL を送る（0 → SIGKILL の順）。孫が止まり exited・stopped: true', T, async () => {
  const sent = [];
  const signalGroup = (pid, signal) => { sent.push([pid, signal]); process.kill(-pid, signal); };
  const { pool } = make({ signalGroup, exitConfirmMs: 2000 });
  const path = pidFile();
  const rec = recorder();
  try {
    const { error } = await settled(pool.run('crash', { path }, { ...rec.opts }));
    assert.equal(error.code, 'task_crashed');
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped, d.reason, d.exit.code], ['exited', 'exited', true, null, 3]);
    assert.ok(dead(g), '孫が止まっている（子が先に終わった経路でも止める）');
    const i = sent.findIndex(([, s]) => s === 'SIGKILL');
    assert.ok(i > 0 && sent[i - 1][1] === 0 && sent[i - 1][0] === sent[i][0] && sent[i][0] === d.pid, `存在確認 → SIGKILL の順で、子の pid のグループへ: ${JSON.stringify(sent)}`);
  } finally { await pool.close(); }
});

test('子孫 10b: 子が先に終わったあとの存在確認が ESRCH なら SIGKILL を送らない（グループは無いと見る）。通知は exited', T, async () => {
  const sent = [];
  const signalGroup = (pid, signal) => {
    sent.push(signal);
    if (signal === 0) throw Object.assign(new Error('x'), { code: 'ESRCH' });
    process.kill(-pid, signal);
  };
  const { pool } = make({ signalGroup, exitConfirmMs: 500 });
  const path = pidFile();
  const rec = recorder();
  try {
    const { error } = await settled(pool.run('crash', { path }, { ...rec.opts }));
    assert.equal(error.code, 'task_crashed');
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.stopped], ['exited', true]);
    assert.deepEqual(sent.filter((s) => s !== 0), [], 'SIGKILL を送っていない');
    assert.ok(!dead(g), '孫は（差し替えの上では存在しないことにした）実際には残る。後始末は after');
  } finally { await pool.close(); }
});

test('子孫 10c: 子が先に終わったあとの存在確認が EPERM なら SIGKILL を送らず、unconfirmed・group_unconfirmed（fail closed）', T, async () => {
  const sent = [];
  const signalGroup = (pid, signal) => {
    sent.push(signal);
    if (signal === 0) throw Object.assign(new Error('x'), { code: 'EPERM' });
    process.kill(-pid, signal);
  };
  const { pool } = make({ signalGroup, exitConfirmMs: 300 });
  const path = pidFile();
  const rec = recorder();
  try {
    await settled(pool.run('crash', { path }, { ...rec.opts }));
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.stopped, d.reason, d.exit.code], ['unconfirmed', false, 'group_unconfirmed', 3]);
    assert.deepEqual(sent.filter((s) => s !== 0), [], 'SIGKILL を送っていない');
    assert.ok(!dead(g));
  } finally { await pool.close(); }
});

test('子孫 10d: 待機中の子（使い回し中。通知なし）が外から kill されて落ちても、残った孫は止まる', T, async () => {
  const { pool } = make();
  const path = pidFile();
  try {
    // 通知の関数を一切渡さない（onDispatch だけでも「通知のある件」になり、孫を見つけて子を捨てる）。子の pid は孫なしのタスクで知る。
    const child = await pool.run('pid', null);
    await pool.run('grandchild', { path });
    const g = await readPid(path);
    spawned.add(child);
    assert.ok(!dead(g));
    process.kill(child, 'SIGKILL'); // 子だけを外から kill（グループへは送らない）
    await waitUntil(() => dead(g), '孫の停止（子の exit の listener が止める）');
  } finally { await pool.close(); }
});

test('子孫 11: 通知のある件が孫を残して正常に終わったら、retained と言わず子を捨てる。exited・stopped: true で孫が止まり、run は成功のまま。子は使い回されない', T, async () => {
  const { pool } = make();
  const path = pidFile();
  const rec = recorder();
  try {
    const value = await pool.run('grandchild', { path }, { ...rec.opts });
    assert.ok(Number.isInteger(value), 'run の決着は成功のまま');
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped, d.outcome], ['exited', 'exited', true, 'ok']);
    assert.ok(dead(g), '通知の時点で孫も止まっている');
    assert.ok(dead(d.pid), '子も止まっている');
    const next = await pool.run('pid', null);
    assert.notEqual(next, d.pid, '子は使い回されない');
  } finally { await pool.close(); }
});

test('子孫 11b: 孫のいない正常完了は従来どおり retained で、同じ子を使い回す（グループは子だけ）', T, async () => {
  const { pool } = make();
  const rec = recorder();
  try {
    const pid = await pool.run('pid', null, { ...rec.opts });
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped, d.pid], ['retained', 'alive', true, pid]);
    assert.equal(await pool.run('pid', null), pid, '同じ子');
  } finally { await pool.close(); }
});

test('子孫 11c: 孫を残した task_failed も、通知のある件は子を捨てる（exited・outcome: task_failed）', T, async () => {
  const { pool } = make();
  const path = pidFile();
  const rec = recorder();
  try {
    const { error } = await settled(pool.run('grandchildthrow', { path }, { ...rec.opts }));
    assert.equal(error.code, 'task_failed');
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.stopped, d.outcome], ['exited', true, 'task_failed']);
    assert.ok(dead(g));
  } finally { await pool.close(); }
});

test('子孫 11d: 走査を差し替えて null（読めない）なら retained と言わず子を捨てる（exited）。run は成功のまま。子は使い回されない', T, async () => {
  const { pool } = make({ groupMembers: () => null });
  const rec = recorder();
  try {
    const pid = await pool.run('pid', null, { ...rec.opts });
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped, d.pid], ['exited', 'exited', true, pid]);
    assert.ok(dead(pid));
    assert.notEqual(await pool.run('pid', null), pid);
  } finally { await pool.close(); }
});

test('子孫 11e: 走査が子以外を返す・子を含まない・例外を投げるときも捨てる。子だけなら retained', T, async () => {
  for (const [label, members, kind] of [['子以外', (pgid) => [pgid, pgid + 1], 'exited'], ['子を含まない', () => [], 'exited'], ['子でない 1 人だけ', (pgid) => [pgid + 1], 'exited'], ['例外', () => { throw new Error('x'); }, 'exited'], ['子だけ', (pgid) => [pgid], 'retained']]) {
    const { pool } = make({ groupMembers: members });
    const rec = recorder();
    try {
      await pool.run('pid', null, { ...rec.opts });
      const d = await rec.disposition;
      assert.equal(d.kind, kind, label);
    } finally { await pool.close(); }
  }
});

test('子孫 11f: グループ停止が無効（killGroup: false）なら、通知のある件は retained と言わず unconfirmed・group_unsupported（走査は呼ばない）', T, async () => {
  let calls = 0;
  const { pool } = make({ killGroup: false, groupMembers: () => { calls++; return null; } });
  const rec = recorder();
  try {
    const pid = await pool.run('pid', null, { ...rec.opts });
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.stopped, d.reason, d.pid], ['unconfirmed', false, 'group_unsupported', pid]);
    assert.equal(calls, 0);
  } finally { await pool.close(); }
});

test('子孫 11g: 通知の関数が無い件では走査を呼ばない（子は使い回す）。通知のある件では 1 件につき 1 回、子の pid で', T, async () => {
  const calls = [];
  const { pool } = make({ groupMembers: (pgid) => { calls.push(pgid); return [pgid]; } });
  try {
    const pid = await pool.run('pid', null);
    assert.equal(await pool.run('pid', null), pid);
    assert.deepEqual(calls, [], '通知なしでは呼ばれない');
    const rec = recorder();
    await pool.run('pid', null, { ...rec.opts });
    await rec.disposition;
    assert.deepEqual(calls, [pid]);
  } finally { await pool.close(); }
});

test('R2-1: retain: false は、結果が成功でも孫ごと子を捨てる。run は成功、通知は exited・stopped: true。次の run は別の子', T, async () => {
  const { pool } = make({ groupMembers: (pgid) => [pgid] }); // 走査は「子だけ」と答える差し替え。捨てるのは retain: false の効果だけにする
  const path = pidFile();
  const rec = recorder();
  try {
    const value = await pool.run('grandchild', { path }, { retain: false, ...rec.opts });
    assert.ok(Number.isInteger(value));
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped, d.outcome, d.dispatched], ['exited', 'exited', true, 'ok', true]);
    assert.deepEqual(d.exit, { code: null, signal: 'SIGKILL' });
    assert.ok(dead(g), '孫が止まっている');
    const next = await pool.run('pid', null);
    assert.notEqual(next, d.pid, '次の run は別の子');
    assert.equal(await pool.run('pid', null), next, '補充された子は（retain 省略なので）使い回される');
  } finally { await pool.close(); }
});

test('R2-2: retain: false は task_failed でも同じ（run は task_failed のまま。exited・stopped: true・孫が止まる）', T, async () => {
  const { pool } = make({ groupMembers: (pgid) => [pgid] }); // 走査は「子だけ」と答える差し替え。捨てるのは retain: false の効果だけにする
  const path = pidFile();
  const rec = recorder();
  try {
    const { error } = await settled(pool.run('grandchildthrow', { path }, { retain: false, ...rec.opts }));
    assert.equal(error.code, 'task_failed');
    const g = await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.stopped, d.outcome], ['exited', true, 'task_failed']);
    assert.ok(dead(g));
    assert.notEqual(await pool.run('pid', null), d.pid);
  } finally { await pool.close(); }
});

test('R2-3: 通知の関数が無い件でも retain: false は子を捨てる（孫も止まる。次の run は別の子）', T, async () => {
  const { pool } = make();
  const path = pidFile();
  const rec = recorder();
  try {
    const first = await pool.run('pid', null, { retain: false, onDispatch: rec.opts.onDispatch });
    const child = rec.dispatched.pid;
    assert.equal(first, child);
    spawned.add(child);
    await waitUntil(() => dead(child), '子の停止');
    await pool.run('grandchild', { path }, { retain: false });
    const g = await readPid(path);
    await waitUntil(() => dead(g), '孫の停止（件の通知なし。SIGKILL の配達を待つ）');
    assert.notEqual(await pool.run('pid', null), child);
  } finally { await pool.close(); }
});

test('R2-4: retain が真偽値でなければ task_bad_input（子へ送らない）。省略・true は従来どおり retained で子を使い回す', T, async () => {
  const { pool } = make();
  try {
    const pid = await pool.run('pid', null);
    for (const bad of [null, 0, 1, 'false', {}, []]) {
      const rec = recorder();
      const { error } = await settled(pool.run('pid', null, { retain: bad, ...rec.opts }));
      assert.equal(error.code, 'task_bad_input', String(bad));
      const d = await rec.disposition;
      assert.deepEqual([d.kind, d.dispatched], ['not_started', false]);
    }
    for (const opts of [{}, { retain: true }, { retain: undefined }]) {
      const rec = recorder();
      assert.equal(await pool.run('pid', null, { ...opts, ...rec.opts }), pid, '同じ子');
      const d = await rec.disposition;
      assert.deepEqual([d.kind, d.stopped], ['retained', true]);
    }
  } finally { await pool.close(); }
});

test('子孫 12: グループの存在確認が EPERM のときは「いない」と扱わない（ESRCH だけが「いない」。fail closed）→ unconfirmed・group_unconfirmed', T, async () => {
  const signalGroup = (pid, signal) => {
    if (signal === 0) throw Object.assign(new Error('x'), { code: 'EPERM' });
    process.kill(-pid, signal);
  };
  const { pool } = make({ signalGroup, exitConfirmMs: 300 });
  const path = pidFile();
  const rec = recorder();
  try {
    await settled(pool.run('hang', { path }, { timeoutMs: HANG_MS, ...rec.opts }));
    await readPid(path);
    const d = await rec.disposition;
    assert.deepEqual([d.kind, d.child, d.stopped, d.reason], ['unconfirmed', 'unconfirmed', false, 'group_unconfirmed']);
  } finally { await pool.close(); }
});

test('子孫 13: 製品の既定の createTaskPool（差し替えなし）の子は、グループの先頭（pgid = pid）。win32 など usesProcessGroup() が false なら先頭にならない', T, async () => {
  const pool = createTaskPool({ size: 1 });
  const rec = recorder();
  try {
    const cube = { v: [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0], [0, 0, 2], [2, 0, 2], [2, 2, 2], [0, 2, 2]],
      f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]] };
    await pool.run('mesh.check', { mesh: cube }, { ...rec.opts });
    const child = rec.dispatched.pid;
    spawned.add(child);
    const state = procState(child);
    assert.notEqual(state, null, '使い回しの子が生きている');
    if (usesProcessGroup()) assert.equal(state[2], String(child), '子の pgid = 子の pid');
    else assert.notEqual(state[2], String(child));
  } finally { await pool.close(); }
});
