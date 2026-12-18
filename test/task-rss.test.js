// プールの RSS 監視（段階②）。差し替えた読み取り（readMemory）で決定論的に、実際の /proc では数十 MB の小さな合成の負荷だけで確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTaskPool, createTaskPoolForTest } from '../server/tasks/pool.js';
import { readProcMemory } from '../server/tasks/procmem.js';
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

test('RSS 設定: 既定値・環境変数・範囲・解除の設定が無いこと', () => {
  const t = loadConfig({}).tasks;
  assert.deepEqual([t.maxRssMb, t.rssPollMs], [768, 100]);
  const c = loadConfig({ FORM_TASK_RSS_MB: '1024', FORM_TASK_RSS_POLL_MS: '50' }).tasks;
  assert.deepEqual([c.maxRssMb, c.rssPollMs], [1024, 50]);
  assert.ok(!('rssUnmeasured' in t), '製品の設定に、メモリ計測不能の解除は無い');
  for (const bad of [{ FORM_TASK_RSS_MB: '63' }, { FORM_TASK_RSS_MB: '1.5' }, { FORM_TASK_RSS_MB: 'x' }, { FORM_TASK_RSS_MB: '256' }, { FORM_TASK_RSS_MB: '100', FORM_TASK_HEAP_MB: '100' }, { FORM_TASK_RSS_POLL_MS: '9' }, { FORM_TASK_RSS_POLL_MS: '10001' }]) {
    assert.throws(() => loadConfig(bad), Error, JSON.stringify(bad));
  }
  assert.equal(loadConfig({ FORM_TASK_RSS_MB: '100', FORM_TASK_HEAP_MB: '64' }).tasks.maxRssMb, 100);
  // 解除の環境変数は無い。設定されても効かない（読めない環境では実行しない）。
  assert.ok(!('rssUnmeasured' in loadConfig({ FORM_TASK_RSS_UNMEASURED: 'allow-dev' }).tasks));
  assert.ok(!('rssUnmeasured' in loadConfig({ FORM_TASK_RSS_UNMEASURED: 'allow-dev', NODE_ENV: 'production' }).tasks));
});

test('RSS 設定: プールの options の検証', () => {
  for (const bad of [{ maxRssMb: 63 }, { maxRssMb: 1.5 }, { rssPollMs: 9 }, { rssPollMs: 10001 }, { rssUnmeasured: 'allow-dev' }, { rssUnmeasured: 'reject' }, { rssUnmeasured: true }, { onEvent: 1 }]) {
    assert.throws(() => createTaskPool(bad), (e) => e instanceof RangeError || e instanceof TypeError, JSON.stringify(bad));
  }
  assert.doesNotThrow(() => createTaskPool({ maxRssMb: 64, rssPollMs: 10 }).close());
});

test('ポーリング: RSS が上限を超えたら子を kill して task_out_of_memory（内部の理由は rss_poll）。その子は再利用せず、次の件は新しい子で動く', async () => {
  let over = false; // 1 件目が終わったあとに切り替える（読み取りの回数では決めない。負荷でポーリングの回数が増えても結果が変わらない）
  let after = 0; // 切り替えたあとの読み取りの数。1 回目は必ず 2 件目の送信直前（1 件目が終わるとポーリングは止まるので、あいだに読み取りは入らない）
  const read = fake(() => (over && ++after >= 2 ? mem(150) : mem(20))); // 送信直前は上限内、そのあとのポーリングで超過。1 件目のあいだにポーリングが何回入っても変わらない
  const { pool, events } = make(read);
  try {
    const first = await pool.run('pid', null); // 上限内の件は通る
    over = true;
    assert.equal(typeof first, 'number');
    const error = await rejection(pool.run('spin', null, { timeoutMs: 3000 })); // kill しなければ時間切れ（task_timeout）で落ちる
    assert.equal(error.code, 'task_out_of_memory');
    assert.equal(error.status, 500);
    assert.equal(error.extra.reason, 'rss_poll');
    assert.equal(pool.stats().workers, 0); // 子は slot から外れている（再利用されない）
    const spinPid = first; // 同じ子が spin を実行して超過した（pool.run('pid') の結果）
    assert.deepEqual(read.pids(), [first], '監視していた子はこの 1 体だけ');
    assert.ok(Number.isInteger(spinPid) && spinPid > 0);
    await waitUntil(() => !alive(spinPid));
    assert.equal(alive(spinPid), false, '超過した子は回収されている（ゾンビを残さない）');
    over = false; // 新しい子は上限内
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

// 子が死んで親がまだ回収していない（ゾンビ）状態になるまで、親を同期で忙しくする（レビュアーの再現: 子が自分を SIGKILL、親を忙しくする）。
const busyUntilZombie = (pid) => {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    try { if (/^State:\s*Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'))) return; } catch { return; }
  }
};
// ready の読み取りは正常。件の最中の最初のポーリングで、親が子の死を処理する前に（ゾンビを）読む = 読み取りは null。
const zombiePoll = (alarm = 'once') => fake((pid, nth) => {
  if (nth === 1) return mem(20);
  if (nth === 2 || alarm === 'always') busyUntilZombie(pid);
  return null;
});

test('子が死んだ直後のポーリング（まだ回収されていない）で null でも、異常終了は task_crashed のまま（task_unlimited に化けない）', { skip: NO_PROC }, async () => {
  for (let i = 0; i < 5; i++) {
    const { pool } = make(zombiePoll(), { rssPollMs: 10, rssUnmeasured: 'reject' });
    try {
      const error = await rejection(pool.run('dieLater', null));
      assert.equal(error.code, 'task_crashed', `${i}`);
      assert.equal(error.extra?.reason, undefined);
    } finally { await pool.close(); }
  }
});

test('子が死んだ直後のポーリングで null でも、ヒープ超過は task_out_of_memory（heap）のまま', { skip: NO_PROC }, async () => {
  const { pool } = make(zombiePoll(), { rssUnmeasured: 'reject', rssPollMs: 10, maxOldGenerationSizeMb: 16, maxRssMb: 512 });
  try {
    const error = await rejection(pool.run('alloc', null, { timeoutMs: 20000 }));
    assert.equal(error.code, 'task_out_of_memory');
    assert.equal(error.extra.reason, 'heap');
  } finally { await pool.close(); }
});

test('ポーリングで読めない状態が続く（子は生きている）なら、短い猶予のあと task_unlimited で止める', async () => {
  const { pool, events } = make(fake((pid, nth) => (nth === 1 ? mem(20) : null)), { rssPollMs: 10, rssUnmeasured: 'reject' });
  try {
    const error = await rejection(pool.run('spin', null, { timeoutMs: 3000 }));
    assert.equal(error.code, 'task_unlimited');
    assert.equal(error.extra.reason, 'rss_unmeasured');
    assert.ok(events.some((e) => e.phase === 'poll'));
  } finally { await pool.close(); }
});

// 注意: この試験の主題は読み取りの回数。件（1500ms）は 10ms 間隔のポーリング 9 回より十分に長く、負荷で回数が増えても列の末尾（読める）に収まる。
test('読めたら猶予の回数を戻す: 連続 3 回の null → 読める → 連続 3 回の null でも拒否されない（通算なら拒否される）', async () => {
  // 読み取りの列: 1=ready（読める）, 2-4=null, 5=読める, 6-8=null, 9 以降=読める（result の確認を含む）
  const read = fake((pid, nth) => ((nth >= 2 && nth <= 4) || (nth >= 6 && nth <= 8) ? null : mem(20)));
  const { pool, events } = make(read, { rssPollMs: 10, rssUnmeasured: 'reject' });
  try {
    assert.deepEqual(await pool.run('slow', { ms: 1500, tag: 'a' }), await pool.run('slow', { ms: 0, tag: 'a' }));
    assert.ok(!events.some((e) => e.reason === 'rss_unmeasured'), '拒否の記録が無い');
  } finally { await pool.close(); }
});

test('結果の段階: 子がすでに終了していれば、読み取りを試さず拒否する（終了の判定を差し替えて決定論的に）', async () => {
  const read = fake(() => mem(20)); // 読めば上限内。終了済みの判定が効かなければ、出力は通ってしまう
  let checks = 0;
  const { pool, events } = make(read, { rssUnmeasured: 'reject', rssPollMs: 10000, isExited: () => ++checks >= 2 }); // 1 回目（ready）は生きている、2 回目（result）は終了済み
  try {
    const error = await rejection(pool.run('echo', { secret: 'x' }));
    assert.equal(error.code, 'task_unlimited');
    assert.equal(error.extra.reason, 'rss_unmeasured');
    assert.equal(read.pids().length, 1);
    assert.ok(events.some((e) => e.reason === 'rss_unmeasured' && e.phase === 'result'), JSON.stringify(events));
    assert.equal(pool.stats().workers, 0);
  } finally { await pool.close(); }
});

test('計測不能: 件が子に送られていない（ready の時点で止める）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-rss-'));
  const mark = path.join(dir, 'touched');
  const { pool } = make(fake(() => null), { rssUnmeasured: 'reject' });
  try {
    const error = await rejection(pool.run('touch', { path: mark }));
    assert.equal(error.code, 'task_unlimited');
    await new Promise((r) => setTimeout(r, 400)); // 送られていれば、この間に子が印を書く
    assert.equal(existsSync(mark), false, '件は子に届いていない');
  } finally { await pool.close(); rmSync(dir, { recursive: true, force: true }); }
});

// 再利用（待機中）の子への送信の直前の確認。待機のあいだに状態が変わった子へ、入力を送らない。
test('送信直前（再利用の子）: 待機中に計測不能になった子へは入力を送らず task_unlimited。子は捨て、以後の件は新しい子の ready の確認（fail closed）で止まる', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-rss-'));
  const mark = path.join(dir, 'touched');
  let mode = 'ok';
  const read = fake(() => (mode === 'ok' ? mem(20) : null));
  const { pool, events } = make(read, { rssUnmeasured: 'reject', rssPollMs: 10000 });
  try {
    const first = await pool.run('pid', null); // 子は待機に戻る（ready の確認は済み）
    assert.equal(pool.stats().workers, 1);
    mode = 'none';
    const error = await rejection(pool.run('touch', { path: mark }));
    assert.equal(error.code, 'task_unlimited');
    assert.equal(error.status, 503);
    assert.equal(error.extra.reason, 'rss_unmeasured');
    assert.ok(events.some((e) => e.reason === 'rss_unmeasured' && e.phase === 'dispatch'), JSON.stringify(events));
    await new Promise((r) => setTimeout(r, 400)); // 送られていれば、この間に子が印を書く
    assert.equal(existsSync(mark), false, '入力は子に届いていない');
    await waitUntil(() => !alive(first));
    assert.equal(alive(first), false, '計測不能になった子は捨てられている');
    assert.equal(pool.stats().workers, 0);
    assert.equal((await rejection(pool.run('echo', 1))).code, 'task_unlimited', '読めない間は新しい子の ready の確認で止まる（無限に作り直さない）');
    mode = 'ok';
    assert.notEqual(await pool.run('pid', null), first, '読めるように戻れば、新しい子で通る');
  } finally { await pool.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('送信直前（再利用の子）: 待機中に上限を超えた子へは入力を送らず捨て、同じ件は新しい子で実行する。待っていた件も巻き込まれない', async () => {
  let overPid = null; // 超過にするのは、待機している最初の子だけ（新しい子は正常）
  let armed = false;
  let first = null;
  const read = fake((pid) => { first ??= pid; return armed && pid === first ? mem(150) : mem(20); });
  const { pool, events } = make(read, { size: 1, rssPollMs: 10000 });
  try {
    assert.equal(await pool.run('tally', null), 1); // 最初の子の 1 件目。待機に戻る
    overPid = first;
    armed = true;
    const results = await Promise.all([pool.run('tally', null), pool.run('pid', null), pool.run('tally', null)]); // 後ろに待ちがある
    assert.equal(results[0], 1, '入力は超過した子へ送られず、新しい子（tally が 1 から数え直し）で実行された');
    assert.notEqual(results[1], overPid);
    assert.equal(results[2], 2, '待っていた件は同じ新しい子で、巻き込まれずに成功した');
    assert.ok(events.some((e) => e.reason === 'rss_poll' && e.phase === 'dispatch' && e.rssMb === 150), JSON.stringify(events));
    await waitUntil(() => !alive(overPid));
    assert.equal(alive(overPid), false, '超過した子は捨てられている');
    assert.equal(read.pids().length, 2, '子は 2 体だけ（作り直しは 1 回）');
  } finally { await pool.close(); }
  // 新しい子も超過なら、無限に作り直さず、ready の確認で task_out_of_memory にする
  let startPid = null;
  let tight = false;
  const all = make(fake((pid) => { startPid ??= pid; return tight || pid !== startPid ? mem(150) : mem(20); }), { size: 1, rssPollMs: 10000 });
  try {
    await all.pool.run('echo', 1);
    tight = true;
    const error = await rejection(all.pool.run('echo', 2));
    assert.equal(error.code, 'task_out_of_memory');
    assert.equal(all.pool.stats().workers, 0, '作り直した子も超過なら捨てて止まる');
  } finally { await all.pool.close(); }
});

test('送信の直前: 待機していた子がすでに死んでいる（ゾンビ）なら、計測不能として扱わず task_crashed（task_unlimited に化けない。件は宙に浮かない）', { skip: NO_PROC }, async () => {
  for (let i = 0; i < 5; i++) {
    const events = [];
    const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, rssUnmeasured: 'reject', rssPollMs: 10000, onEvent: (e) => events.push(e) }); // 実際の /proc を読む
    try {
      const pid = await pool.run('pid', null);
      process.kill(pid, 'SIGKILL');
      // 親は同期のまま（子の終了をまだ処理していない）。全スレッドが終わったゾンビ（State: Z・Threads: 1）になるまで待つ。スレッドが残るあいだは「終了の途中」の扱いで、別の経路になる
      let status = '';
      for (const end = Date.now() + 5000; Date.now() < end;) {
        status = readFileSync(`/proc/${pid}/status`, 'utf8');
        if (/^State:\s*Z/m.test(status) && /^Threads:\s*1\s*$/m.test(status)) break;
      }
      assert.match(status, /^State:\s*Z/m, `${i}: ゾンビになっている`);
      assert.match(status, /^Threads:\s*1\s*$/m, `${i}: スレッドは残っていない`);
      const error = await rejection(pool.run('echo', 1)); // 同じ tick で次の件: 待機中の（死んだ）子へ回る
      assert.equal(error.code, 'task_crashed', `${i}`);
      assert.equal(error.extra?.reason, undefined, `${i}`);
      assert.deepEqual(events, [], `${i}: 計測不能の記録は出ない`);
      assert.equal(await pool.run('echo', 2), 2, `${i}: 次の件は新しい子で動く`);
    } finally { await pool.close(); }
  }
});

test('件が終わったらポーリングのタイマーが止まる（子は生きたまま、読み取りが増え続けない）', async () => {
  let reads = 0;
  const { pool } = make(fake(() => { reads += 1; return mem(20); }), { rssPollMs: 10 });
  try {
    await pool.run('slow', { ms: 120, tag: 'a' });
    assert.ok(reads >= 3, `件の最中は読み取りが重なる（${reads}）`);
    await new Promise((r) => setTimeout(r, 30)); // 完了の直後の取りこぼしを待つ
    const settled = reads;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(reads, settled, '完了後に読み取りが続いていない');
  } finally { await pool.close(); }
});

test('プールの既定は拒否: メモリを読めなければ、解除を指定しない限り実行しない（試験の解除も既定ではない）', async () => {
  const read = fake(() => null);
  const events = [];
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, readMemory: read, rssUnmeasured: undefined, onEvent: (e) => events.push(e) });
  try {
    assert.equal((await rejection(pool.run('echo', 1))).code, 'task_unlimited');
  } finally { await pool.close(); }
});

test('製品のコードに、メモリ計測不能の解除への経路が無い（環境変数・設定・createTaskPool の options）', () => {
  const root = path.resolve(new URL('..', import.meta.url).pathname);
  const hits = [];
  for (const dir of ['server', 'shared', 'web', 'scripts']) {
    for (const f of readdirSync(path.join(root, dir), { recursive: true })) {
      if (!/\.(m?js|cjs)$/.test(f) || f.includes('vendor')) continue;
      const code = readFileSync(path.join(root, dir, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
      if (/FORM_TASK_RSS_UNMEASURED|allow-dev|createTaskPoolForTest/.test(code)) hits.push(`${dir}/${f}`);
    }
  }
  assert.deepEqual(hits, ['server/tasks/pool.js'], '解除の語が出るのは、試験だけが届く createTaskPoolForTest の側（pool.js）だけ');
  assert.throws(() => createTaskPool({ rssUnmeasured: 'allow-dev' }), TypeError);
});

test('実際の /proc: 数十 MB の Buffer（ヒープ外）の保持を RSS の上限（96MB）で止める。上限内の件は通り、子は回収される', { skip: NO_PROC }, async () => {
  const events = [];
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, maxRssMb: 96, rssPollMs: 10, rssUnmeasured: 'reject', onEvent: (e) => events.push(e), timeoutMs: 20000 });
  try {
    const pid = await pool.run('pid', null);
    assert.equal(await pool.run('echo', 1), 1); // 小さな件は上限内
    const error = await rejection(pool.run('hold', { mb: 200, ms: 1500 }));
    assert.equal(error.code, 'task_out_of_memory');
    assert.match(error.extra.reason, /^rss_(poll|peak)$/);
    assert.ok(events.some((e) => /^rss_(poll|peak)$/.test(e.reason)));
    assert.equal(pool.stats().workers, 0);
    assert.equal(await pool.run('echo', 2), 2); // 後続は新しい子で正常に動く
    assert.ok(pid > 0);
  } finally { await pool.close(); }
});

test('失敗の段階: 確保してから例外で終わった子は、上限を超えたまま待機に戻さず捨てる。件には元の失敗（task_failed）を返し、次の無関係な件は新しい子で通る（読み取りを差し替えて決定論的に）', async () => {
  let first = null; // 最初の子だけが、失敗の時点で peak 超過（ready は正常）。次の子は正常
  const read = fake((pid, nth) => { first ??= pid; return nth === 1 || pid !== first ? mem(20) : mem(20, 180); });
  const { pool, events } = make(read, { rssPollMs: 10000 });
  try {
    const error = await rejection(pool.run('throws', 1));
    assert.equal(error.code, 'task_failed'); // 原因の取り違えなし（出力も無い）
    assert.equal(error.extra?.reason, undefined);
    assert.equal(pool.stats().workers, 0, '上限を超えた子は slot に残らない');
    assert.ok(events.some((e) => e.reason === 'rss_peak' && e.phase === 'result'), '超過は記録に残る');
    await waitUntil(() => !alive(first));
    assert.equal(alive(first), false);
    assert.equal(await pool.run('echo', 5), 5); // 無関係な次の件は task_out_of_memory にならない
  } finally { await pool.close(); }
  // 失敗のあと読めない（reject）ときも、子を捨てて元の失敗を返す
  const none = make(fake((pid, nth) => (nth === 1 ? mem(20) : null)), { rssUnmeasured: 'reject', rssPollMs: 10000 });
  try {
    assert.equal((await rejection(none.pool.run('throws', 1))).code, 'task_failed');
    assert.equal(none.pool.stats().workers, 0);
  } finally { await none.pool.close(); }
  // 上限内なら、子は捨てず再利用する
  const ok = make(fake(() => mem(20)), { rssPollMs: 10000 });
  try {
    const pid = await ok.pool.run('pid', null);
    assert.equal((await rejection(ok.pool.run('throws', 1))).code, 'task_failed');
    assert.equal(await ok.pool.run('pid', null), pid);
  } finally { await ok.pool.close(); }
});

test('失敗の段階の順序: 後ろに件が待っていても、上限を超えて失敗した件は task_failed、待っていた無関係な件は新しい子で成功する（捨てる確認が、次の件の割り当てより先）', async () => {
  let first = null; // 最初の子だけが、失敗の時点で peak 超過（ready は正常）。次の子は正常
  const read = fake((pid, nth) => { first ??= pid; return nth === 1 || pid !== first ? mem(20) : mem(20, 180); });
  const { pool, events } = make(read, { size: 1, rssPollMs: 10000 }); // 1 体だけ。2 件目は 1 件目の終わりを待つ
  try {
    const failing = pool.run('throws', 1);
    const queued = pool.run('pid', null); // 同時に投入（待ち行列に入る）
    const [a, b] = await Promise.allSettled([failing, queued]);
    assert.equal(a.status, 'rejected');
    assert.equal(a.reason.code, 'task_failed'); // 元の失敗のまま（task_out_of_memory にならない）
    assert.equal(a.reason.extra?.reason, undefined);
    assert.equal(b.status, 'fulfilled', `待っていた件は成功する: ${JSON.stringify(b.reason?.code)}`); // 順序が逆だと、上限超過の子に割り当てられて task_out_of_memory になる
    assert.notEqual(b.value, first, '待っていた件は、捨てた子ではなく新しい子で動いた');
    assert.ok(events.some((e) => e.reason === 'rss_peak' && e.phase === 'result'), '超過は記録に残る');
    await waitUntil(() => !alive(first));
    assert.equal(alive(first), false);
  } finally { await pool.close(); }
});

test('実際の /proc: 200MB を確保して保持したまま例外で終わっても、その子は残らず、次の無関係な件は新しい子で正常に通る', { skip: NO_PROC }, async () => {
  const pids = new Set();
  const pool = createTaskPoolForTest({ workerFile: FIXTURE, checkHeap: false, maxRssMb: 96, rssPollMs: 10000, rssUnmeasured: 'reject', onEvent: () => {}, timeoutMs: 20000, readMemory: (pid) => { pids.add(pid); return readProcMemory(pid); } });
  try {
    const first = await pool.run('pid', null);
    const error = await rejection(pool.run('holdThrow', { mb: 200 }));
    assert.equal(error.code, 'task_failed');
    assert.equal(pool.stats().workers, 0);
    await waitUntil(() => !alive(first));
    assert.equal(alive(first), false, '上限を超えた子は捨てられ、回収されている');
    const next = await pool.run('pid', null);
    assert.notEqual(next, first);
    assert.equal(await pool.run('echo', 2), 2);
    assert.ok(pids.has(first));
  } finally { await pool.close(); }
});

test('procLiveness: 不正な pid・自分自身・存在しない pid は alive（死んだと推測しない）', { skip: NO_PROC }, async () => {
  const { procLiveness } = await import('../server/tasks/procmem.js');
  assert.equal(procLiveness(process.pid), 'alive');
  for (const bad of [0, -1, 1.5, NaN, '1', undefined]) assert.equal(procLiveness(bad), 'alive');
  assert.equal(procLiveness(2 ** 22 + 12345), 'alive');
});

test('parseProcLiveness: Z/X かつ Threads 1 は dead、Z/X でスレッドが残る・不明は dying、それ以外は alive', async () => {
  const { parseProcLiveness } = await import('../server/tasks/procmem.js');
  const st = (state, threads) => `Name:\tx\nState:\t${state}\n${threads === undefined ? '' : `Threads:\t${threads}\n`}`;
  assert.equal(parseProcLiveness(st('Z (zombie)', 1)), 'dead');
  assert.equal(parseProcLiveness(st('X (dead)', 1)), 'dead');
  assert.equal(parseProcLiveness(st('Z (zombie)', 2)), 'dying');
  assert.equal(parseProcLiveness(st('Z (zombie)', undefined)), 'dying');
  assert.equal(parseProcLiveness(st('Z (zombie)', 'x')), 'dying');
  for (const s of ['S (sleeping)', 'R (running)', 'D (disk sleep)', 'T (stopped)']) assert.equal(parseProcLiveness(st(s, 1)), 'alive', s);
  assert.equal(parseProcLiveness('Name:\tx\n'), 'alive');
  assert.equal(parseProcLiveness(undefined), 'alive');
});

test('procLiveness: 本物のゾンビは dead、眠っている生きたプロセスは alive', { skip: NO_PROC }, async () => {
  const { procLiveness } = await import('../server/tasks/procmem.js');
  const { spawn } = await import('node:child_process');
  // sleep 60 に exec した親は子を回収しないので、子がゾンビのまま残る。子は親が exec を終えたあとに死ぬよう 2 秒眠らせる（先に死ぬと、sh が exec の前に回収してしまうことがある）。
  const sh = spawn('sh', ['-c', 'sleep 2 & echo $!; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    let out = '';
    for await (const chunk of sh.stdout) { out += chunk; if (out.includes('\n')) break; }
    const zombie = Number(out.trim());
    assert.ok(Number.isInteger(zombie) && zombie > 0);
    for (let i = 0; i < 1000 && procLiveness(zombie) !== 'dead'; i++) await new Promise((r) => setTimeout(r, 20)); // 高負荷でも待てるよう最長 20 秒（親は finally で止める）
    assert.equal(procLiveness(zombie), 'dead');
    assert.equal(procLiveness(sh.pid), 'alive'); // 眠っている（State S）
  } finally { sh.kill('SIGKILL'); await new Promise((r) => (sh.exitCode !== null || sh.signalCode !== null ? r() : sh.once('close', r))); }
});

const nullAfterReady = () => fake((pid, nth) => (nth === 1 ? mem(20) : null));
const POLL = 10;

test('猶予を使い切ったとき: dead は拒否せず終了の処理に任せる（timeout まで待つ）', async () => {
  const { pool } = make(nullAfterReady(), { rssPollMs: POLL, rssUnmeasured: 'reject', liveness: () => 'dead' });
  try {
    assert.equal((await rejection(pool.run('spin', null, { timeoutMs: 800 }))).code, 'task_timeout');
  } finally { await pool.close(); }
});

test('猶予を使い切ったとき: alive は猶予 3 回のまま延ばさず拒否（読み取りは ready 1 + 猶予 3 + 拒否 1 = 5 回まで）', async () => {
  const calls = [];
  const read = fake((pid, nth) => { calls.push(nth); return nth === 1 ? mem(20) : null; });
  const { pool } = make(read, { rssPollMs: POLL, rssUnmeasured: 'reject', liveness: () => 'alive' });
  try {
    const error = await rejection(pool.run('spin', null, { timeoutMs: 3000 }));
    assert.equal(error.code, 'task_unlimited');
    assert.equal(error.extra.reason, 'rss_unmeasured');
    assert.equal(Math.max(...calls), 1 + 3 + 1);
  } finally { await pool.close(); }
});

test('ready の段階: 最初の読み取りが null なら、liveness が何であっても task_unlimited。件は子へ送られない', async () => {
  for (const state of ['dead', 'dying', 'alive']) {
    const dir = mkdtempSync(path.join(tmpdir(), 'form-rss-'));
    const mark = path.join(dir, 'touched');
    const { pool } = make(fake(() => null), { rssUnmeasured: 'reject', liveness: () => state });
    try {
      const error = await rejection(pool.run('touch', { path: mark }));
      assert.equal(error.code, 'task_unlimited', state);
      assert.equal(error.extra.reason, 'rss_unmeasured', state);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(existsSync(mark), false, `${state}: 件は子に届いていない`);
    } finally { await pool.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('猶予を使い切ったとき: dying が続くと 3 + 20 回を超えた次の読み取りで拒否（それまでは拒否しない）', async () => {
  const calls = [];
  const read = fake((pid, nth) => { calls.push(nth); return nth === 1 ? mem(20) : null; });
  const { pool } = make(read, { rssPollMs: POLL, rssUnmeasured: 'reject', liveness: () => 'dying' });
  try {
    const error = await rejection(pool.run('spin', null, { timeoutMs: 5000 }));
    assert.equal(error.code, 'task_unlimited');
    assert.equal(error.extra.reason, 'rss_unmeasured');
    assert.equal(Math.max(...calls), 1 + 3 + 20 + 1, 'ready 1 回 + 猶予 3 + dying の猶予 20 + 拒否の 1 回');
  } finally { await pool.close(); }
});

test('猶予を使い切ったとき: dying のあと子の終了（close）が来れば task_crashed（task_unlimited にならない）', async () => {
  let n = 0;
  const { pool } = make(nullAfterReady(), { rssPollMs: POLL, rssUnmeasured: 'reject', liveness: () => (++n < 8 ? 'dying' : 'dead') });
  try {
    assert.equal((await rejection(pool.run('dieLater', null))).code, 'task_crashed');
  } finally { await pool.close(); }
});

test('結果の段階（result）では、liveness が何であっても読めなければ拒否のまま', async () => {
  for (const state of ['dead', 'dying', 'alive']) {
    const { pool } = make(fake((pid, nth) => (nth === 1 ? mem(20) : null)), { rssUnmeasured: 'reject', rssPollMs: 10000, liveness: () => state });
    try {
      assert.equal((await rejection(pool.run('echo', 1))).code, 'task_unlimited', state);
    } finally { await pool.close(); }
  }
});

test('製品の createTaskPool に readMemory / liveness を渡しても効かない: 実際に 1 件流すと、実際の /proc の読み取りで成功する', { skip: NO_PROC }, async () => {
  const huge = () => ({ rssBytes: 1e15, hwmBytes: 1e15 }); // 効いていれば ready の時点で task_out_of_memory
  const pool = createTaskPool({ size: 1, readMemory: huge, liveness: () => 'dead', isExited: () => true, isDead: () => true, rssUnmeasured: undefined }); // isExited が効けば、結果の段階で task_unlimited になる
  try {
    const result = await pool.run('asset.ingest', { bytes: new Uint8Array([1, 2, 3]) });
    assert.equal(result.ok, false); // 取り込めない入力への通常の結果（拒否ではなく成功の応答）
  } finally { await pool.close(); }
  const src = readFileSync(new URL('../server/tasks/pool.js', import.meta.url), 'utf8');
  const body = /export function createTaskPool\(options = \{\}\) \{[\s\S]*?\n\}/.exec(src)[0];
  assert.ok(!/liveness|readMemory|isExited/.test(body.replace(/\/\/.*$/gm, '').replace(/const \{ size[^}]*\} = options;/, '')), 'createTaskPool は liveness を makePool へ渡さない');
});
