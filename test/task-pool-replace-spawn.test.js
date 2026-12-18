// プールの「待機中の子の作り直し」（server/tasks/pool.js の replace。送信の直前に、待機中の子が RSS の上限を超えていたとき、
// 子を捨てて新しい子で同じ件を実行する経路）で、新しい子の起動（fork）が同期の例外になったときの後始末を固定する。
// 件は task_crashed（500）で終わり（生の例外にならない）、スロットは空き（busy 0・子 0）、件の制限時間のタイマーも子の監視のタイマーも
// 残らず、古い子は捨てられている。起動が直れば、次の件は同じプールで正常に実行できる（起動が続けて失敗しても、件は宙に浮かない）。
// fork は試験のあいだだけ child_process.fork を差し替えて失敗させる（製品のコードに試験用の入口は無い）。実 API・鍵・外部通信は無い。
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createTaskPoolForTest } from '../server/tasks/pool.js';

const FIXTURE = new URL('./task-worker.fixture.js', import.meta.url);
const MB = 1048576;
// 試験が起動する値と衝突しない、この試験だけの制限時間・間隔（プールのタイマーだけを見分けるため）
const JOB_TIMEOUT_MS = 31337;
const POLL_MS = 9876;
const START_TIMEOUT_MS = 4242;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitUntil = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); };
const rejection = (promise) => promise.then(() => assert.fail('拒否されるはず'), (error) => error);
const mem = (rssMb) => ({ rssBytes: rssMb * MB, hwmBytes: rssMb * MB });

/** fork の差し替えと、プールのタイマー（上の固有の値のもの）の取り残しの記録。restore() で必ず元に戻す。 */
function instrument() {
  const real = { fork: childProcess.fork, setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval, clearTimeout: globalThis.clearTimeout, clearInterval: globalThis.clearInterval };
  const state = { failures: 0, forks: 0, thrown: 0, open: new Map() };
  const track = (make) => (fn, delay, ...rest) => {
    const handle = make(fn, delay, ...rest);
    if (delay === JOB_TIMEOUT_MS || delay === POLL_MS || delay === START_TIMEOUT_MS) state.open.set(handle, delay);
    return handle;
  };
  const untrack = (clear) => (handle) => { state.open.delete(handle); return clear(handle); };
  childProcess.fork = (...args) => {
    state.forks += 1;
    if (state.failures > 0) { state.failures -= 1; state.thrown += 1; throw new Error('simulated fork failure (EAGAIN)'); }
    return real.fork(...args);
  };
  syncBuiltinESMExports();
  globalThis.setTimeout = track(real.setTimeout);
  globalThis.setInterval = track(real.setInterval);
  globalThis.clearTimeout = untrack(real.clearTimeout);
  globalThis.clearInterval = untrack(real.clearInterval);
  state.restore = () => {
    childProcess.fork = real.fork;
    syncBuiltinESMExports();
    Object.assign(globalThis, { setTimeout: real.setTimeout, setInterval: real.setInterval, clearTimeout: real.clearTimeout, clearInterval: real.clearInterval });
  };
  state.leftover = () => [...state.open.values()].sort();
  return state;
}

test('待機中の子の作り直し（replace）で新しい子の起動が同期例外: task_crashed・スロットは空き・タイマーは残らない・古い子は捨て済み。起動が直れば次の件は通る', async () => {
  const probe = instrument();
  let first = null;
  let armed = false;
  const reads = new Set();
  const pool = createTaskPoolForTest({
    workerFile: FIXTURE, checkHeap: false, size: 1, timeoutMs: JOB_TIMEOUT_MS, rssPollMs: POLL_MS, startTimeoutMs: START_TIMEOUT_MS, maxRssMb: 100,
    readMemory: (pid) => { reads.add(pid); first ??= pid; return armed && pid === first ? mem(150) : mem(20); }, // 超過にするのは、待機している最初の子だけ
  });
  try {
    assert.equal(await pool.run('tally', null), 1, '最初の子の 1 件目。待機に戻る');
    assert.deepEqual(probe.leftover(), [], '正常に終えた件のタイマーは残らない');
    const forksBefore = probe.forks;

    // 待機中の子が超過 → replace → 新しい子の fork が同期例外
    armed = true;
    probe.failures = 1;
    const error = await rejection(pool.run('tally', null));
    assert.deepEqual([error.status, error.code, error.message], [500, 'task_crashed', '処理が異常終了しました。'], '生の例外ではなく、固定の task_crashed');
    assert.equal(error.message.includes('EAGAIN'), false, '例外の文を出さない');
    assert.deepEqual([probe.forks - forksBefore, probe.thrown], [1, 1], '起動を試みたのは 1 回');
    assert.deepEqual(pool.stats(), { size: 1, workers: 0, busy: 0, queued: 0, closed: false }, 'スロットは空き・子は 0・待ちは 0');
    assert.deepEqual(probe.leftover(), [], '件の制限時間・子の監視・起動待ちのタイマーが残らない');
    await waitUntil(() => !alive(first));
    assert.equal(alive(first), false, '超過した古い子は捨てられている');

    // 起動が直れば、同じプールで次の件が通る（新しい子は tally を 1 から数える）
    assert.equal(await pool.run('tally', null), 1);
    assert.deepEqual(pool.stats(), { size: 1, workers: 1, busy: 0, queued: 0, closed: false });
    assert.equal(await pool.run('tally', null), 2, '新しい子は再利用される');
    assert.equal(reads.size, 2, '子は 2 体（最初の子と、直った後の子）だけ');
    assert.deepEqual(probe.leftover(), []);
  } finally {
    await pool.close();
    probe.restore();
  }
});

test('新しい子の起動が続けて失敗しても、件はそれぞれ task_crashed で終わり宙に浮かない（待ちも残らない）。直れば通る', async () => {
  const probe = instrument();
  let first = null;
  let armed = false;
  const pool = createTaskPoolForTest({
    workerFile: FIXTURE, checkHeap: false, size: 1, timeoutMs: JOB_TIMEOUT_MS, rssPollMs: POLL_MS, startTimeoutMs: START_TIMEOUT_MS, maxRssMb: 100,
    readMemory: (pid) => { first ??= pid; return armed && pid === first ? mem(150) : mem(20); },
  });
  try {
    assert.equal(await pool.run('echo', 1), 1);
    armed = true;
    probe.failures = 3;
    // replace の起動の失敗（1 件目）→ 次の件の通常の起動（pump の spawn）の失敗（2 件目）→ もう 1 回の失敗（3 件目）
    const outcomes = [];
    for (let i = 0; i < 3; i += 1) outcomes.push((await rejection(pool.run('echo', i))).code);
    assert.deepEqual(outcomes, ['task_crashed', 'task_crashed', 'task_crashed']);
    assert.equal(probe.thrown, 3);
    assert.deepEqual(pool.stats(), { size: 1, workers: 0, busy: 0, queued: 0, closed: false });
    assert.deepEqual(probe.leftover(), [], 'タイマーが残らない');
    assert.equal(await pool.run('echo', 'ok'), 'ok', '起動が直れば通る');
    assert.deepEqual(probe.leftover(), []);
  } finally {
    await pool.close();
    probe.restore();
  }
});
