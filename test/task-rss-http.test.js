// タスクのプールの RSS 監視（Phase 6 段階②）を、HTTP の経路から確かめる（段階③）。
// 試験専用の入口（createTaskPoolForTest ← test/task-dev-pool.js）で「読み取りを差し替えたプール」を作り、実際の子プロセス（製品の worker）と
// 実際の HTTP サーバーを通す。負荷には頼らない（実際に大きなメモリは確保しない。子の RSS の値は差し替えた読み取りが決める）。
//
// 確かめること（経路ごと）:
//   - 超過（rss_poll / rss_peak 相当）→ 500 task_out_of_memory、計測不能 → 503 task_unlimited。固定の文だけで、内部の理由・pid・RSS の数値・パス・スタックを出さない。
//   - 失敗しても DB は 1 行も変わらない（確定版・作品の版・費用の記録を含む）。生成ジョブは failed で保存しない（費用は invalid_output と同じ扱い）。
//   - 失敗した子は捨てられて残らず、プールを正常な読み取りに戻すと、新しい子で同じ要求が通る。失敗は結果（builds）として残さない。
//   - 製品の設定（loadConfig / 環境変数）からは解除できない。
// 鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { startTestApp } from './helpers.js';
import { createDevTaskPool } from './task-dev-pool.js';
import { createTaskPool } from '../server/tasks/pool.js';
import { loadConfig } from '../server/config.js';
import { defineProvider } from '../shared/gen/providers.js';
import { toGlb } from '../shared/geometry/export.js';
import { blobMesh } from '../server/gen/mock.js';

const MB = 1048576;
const OVER_RSS_MB = 321; // 子の RSS として差し替える値（応答に出てはいけない。ほかの数と紛れないよう、半端な値にする）
const OVER_PEAK_MB = 777;
const MAX_RSS_MB = 100; // この試験のプールの上限
const NO_PROC = !existsSync('/proc/self/status');

// 応答の固定の文（docs/architecture.md「プールのエラー → HTTP」）。実装の表を写さず、文書の文を直接書く。
const OOM_MESSAGE = 'この形は大きすぎるため、この操作を処理できませんでした。面の数を減らすか、操作を減らしてください。';
const UNLIMITED_MESSAGE = '形の処理を安全に実行できないため、実行しませんでした。';

const MODES = {
  poll: { label: 'RSS 超過（rss_poll 相当）', status: 500, code: 'task_out_of_memory', message: OOM_MESSAGE, reasons: ['rss_poll', 'rss_peak'] }, // 読み取りの時機で poll か peak（どちらでも同じ応答）
  peak: { label: 'ピーク超過（rss_peak 相当）', status: 500, code: 'task_out_of_memory', message: OOM_MESSAGE, reasons: ['rss_peak'] },
  unmeasured: { label: '計測不能（起動直後から）', status: 503, code: 'task_unlimited', message: UNLIMITED_MESSAGE, reasons: ['rss_unmeasured'] },
  late: { label: '計測不能（起動後に読めなくなる）', status: 503, code: 'task_unlimited', message: UNLIMITED_MESSAGE, reasons: ['rss_unmeasured'] },
};
const MODE_KEYS = Object.keys(MODES);

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitUntil = async (fn, ms = 4000) => { for (let t = 0; t < ms && !fn(); t += 20) await new Promise((r) => setTimeout(r, 20)); };
const childrenOf = () => spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
const scale = (to) => [{ op: 'scale', axis: 'z', to }];

/**
 * 子のメモリの読み取りの差し替え（pid → {rssBytes, hwmBytes} | null）。mode で値を決める。
 * 子ごとの最初の読み取りは「準備完了の直後（件を送る前）」の確認。どの mode でも、そこは正常に読めたことにする（ok と同じ）ので、
 * 件を実行している最中・結果を返す時点の読み取りだけが超過・計測不能になる（unmeasured だけは最初から読めない）。
 * 結果は読み取りの回数や時機に依存しない（その子の 2 回目以降は常に mode のとおり）。
 */
function memoryGate() {
  const counts = new Map();
  const gate = { mode: 'ok', only: null, current: 'ok' };
  const mem = (rss, hwm = rss) => ({ rssBytes: rss * MB, hwmBytes: hwm * MB });
  gate.read = (pid) => {
    const nth = (counts.get(pid) ?? 0) + 1;
    counts.set(pid, nth);
    switch (gate.current) {
      case 'poll': return nth === 1 ? mem(20) : mem(OVER_RSS_MB, OVER_PEAK_MB);
      case 'peak': return nth === 1 ? mem(20) : mem(20, OVER_PEAK_MB);
      case 'unmeasured': return null;
      case 'late': return nth === 1 ? mem(20) : null;
      default: return mem(20);
    }
  };
  gate.pids = () => [...counts.keys()];
  /** タスクを呼ぶ直前に呼ぶ。only が null なら全てのタスク、名前なら、そのタスクだけが mode になる。 */
  gate.scope = (name) => { gate.current = gate.only === null || gate.only === name ? gate.mode : 'ok'; };
  return gate;
}

/** 試験専用の入口でプールを作る。製品の既定と同じ「読めなければ実行しない（reject）」を明示する（試験の入口の既定は allow-dev）。 */
function makeGatedPool(extra = {}) {
  const gate = memoryGate();
  const events = [];
  const calls = [];
  const pool = createDevTaskPool({ readMemory: gate.read, rssPollMs: 10, maxRssMb: MAX_RSS_MB, rssUnmeasured: 'reject', timeoutMs: 60000, onEvent: (e) => events.push(e), ...extra });
  const tasks = {
    calls,
    run: (name, input) => { calls.push(name); gate.scope(name); return pool.run(name, input); },
    close: () => pool.close(),
  };
  return { pool, tasks, gate, events, calls, count: (name) => calls.filter((c) => c === name).length };
}

/** DB の全テーブルの全行（書き込みが 1 行も無いことの確認用）。 */
function dump(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  return Object.fromEntries(names.map((name) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map((row) => ({ ...row }))]));
}

const FORBIDDEN = /rss_poll|rss_peak|rss_unmeasured|rssMb|peakMb|task_memory|VmRSS|VmHWM|\/proc|heap|node_modules|\.js\b|\bat [\w.<]|stack|\/home\/|\/tmp\/|Error:/i;
const FORBIDDEN_NUMBERS = [OVER_RSS_MB * MB, OVER_PEAK_MB * MB, 20 * MB, MAX_RSS_MB * MB];

/** 失敗の応答が、固定の文と code だけであること。内部の理由・pid・RSS の数値・パス・スタックを、本文にもヘッダーにも出さない。 */
function assertSafeFailure(res, mode, pids, where) {
  const m = MODES[mode];
  assert.equal(res.status, m.status, `${where}: 状態コード（${JSON.stringify(res.data).slice(0, 200)}）`);
  assert.deepEqual(res.data, { error: { code: m.code, message: m.message } }, `${where}: 本文は code と固定の文だけ`);
  assertNoInternals(res, pids, where);
}

function assertNoInternals(res, pids, where) {
  const body = Buffer.isBuffer(res.data) ? res.data.toString('latin1') : JSON.stringify(res.data);
  assert.doesNotMatch(body, FORBIDDEN, `${where}: 本文に内部の情報`);
  for (const n of FORBIDDEN_NUMBERS) assert.ok(!body.includes(String(n)), `${where}: 本文に RSS の数値 ${n}`);
  for (const pid of pids) assert.doesNotMatch(body, new RegExp(`\\b${pid}\\b`), `${where}: 本文に pid`);
  const headers = [...res.headers.entries()];
  for (const [name, value] of headers) {
    assert.doesNotMatch(`${name}: ${value}`, FORBIDDEN, `${where}: ヘッダー ${name} に内部の情報`);
    for (const n of FORBIDDEN_NUMBERS) assert.ok(!`${name}: ${value}`.includes(String(n)), `${where}: ヘッダー ${name} に RSS の数値`);
  }
  for (const [name] of headers) assert.ok(!/^x-(rss|pid|task|memory|reason)/i.test(name), `${where}: 内部のヘッダー ${name}`);
}

/** 生成 → 大きさ → 確定版までの、正常なアプリ（実際の子）。 */
async function ready(n) {
  const rig = makeGatedPool();
  const app = await startTestApp({ tasks: rig.tasks });
  const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `rss-http-${String(n).padStart(4, '0')}` });
  assert.equal(created.status, 201, JSON.stringify(created.data).slice(0, 300));
  const id = created.data.job.assetId;
  const put = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
  assert.equal(put.status, 200, JSON.stringify(put.data).slice(0, 300));
  assert.equal(put.data.asset.version.state, 'confirmed');
  const close = async () => { await app.close(); await rig.tasks.close(); };
  return { ...rig, app, id, close, token: async () => (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token };
}

/** 失敗のあとの、子の後始末の確認。捨てた子が残らず、プールには子がいない（再利用しない）。 */
async function assertDiscarded(rig, where) {
  assert.equal(rig.pool.stats().workers, 0, `${where}: 失敗した子はプールから外れている（再利用しない）`);
  await waitUntil(() => rig.gate.pids().every((pid) => !alive(pid)));
  assert.deepEqual(rig.gate.pids().filter(alive), [], `${where}: 失敗した子のプロセスが残っていない`);
  assert.equal(rig.app.jobs.pending.size, 0, `${where}: 失敗は実行中の記録に残さない`);
  assert.deepEqual(rig.app.logs.filter((l) => l.level !== 'info'), [], `${where}: 想定外のエラーとしてログに出ない（info のアクセスログは除く）`);
}

// ---------------------------------------------------------------- 経路ごと（既存の資産への要求）

const url = (c, tail = '') => `/api/gen/assets/${c.id}${tail}`;
const ROUTES = [
  { name: 'GET /api/gen/assets/:id?recheck=1（開き直す）', req: (c) => c.app.call('GET', url(c, '?recheck=1')), ok: 200, task: 'asset.build' },
  { name: 'GET /api/gen/assets/:id（画面の自動の同期）', req: (c) => c.app.call('GET', url(c)), ok: 200, task: 'asset.build', auto: true },
  { name: 'GET /api/gen/assets/:id/preview', req: (c) => c.app.call('GET', url(c, '/preview')), ok: 200, task: 'asset.build', auto: true },
  {
    name: 'PUT /api/gen/assets/:id/operations（大きさの変更）', req: (c) => c.app.call('PUT', url(c, '/operations'), { operations: scale(80) }), ok: 200, task: 'asset.build',
    after: (c) => assert.ok(JSON.parse(c.app.db.prepare('SELECT doc_json FROM mesh_assets WHERE id = ?').get(c.id).doc_json).operations.some((o) => o.to === 80), '回復後は保存される'), writes: true,
  },
  { name: 'GET model.stl（組み立てで失敗）', req: (c) => c.app.call('GET', url(c, '/model.stl')), ok: 200, task: 'asset.build' },
  { name: 'GET model.glb（組み立てで失敗）', req: (c) => c.app.call('GET', url(c, '/model.glb')), ok: 200, task: 'asset.build' },
  { name: 'GET model.stl（書き出し asset.export だけで失敗）', req: (c) => c.app.call('GET', url(c, '/model.stl')), ok: 200, task: 'asset.export', warm: true },
  { name: 'GET model.glb（書き出し asset.export だけで失敗）', req: (c) => c.app.call('GET', url(c, '/model.glb')), ok: 200, task: 'asset.export', warm: true },
  {
    name: 'POST /api/gen/assets/:id/confirm（確定版の書き込み）', task: 'asset.build', writes: true,
    prepare: (c) => c.app.db.prepare('UPDATE mesh_assets SET confirmed_json = NULL WHERE id = ?').run(c.id), // 下書き（確定版なし）に戻しておく
    req: async (c) => c.app.call('POST', url(c, '/confirm'), { token: c.tokenValue }), ok: 200,
    after: (c) => assert.notEqual(c.app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(c.id).confirmed_json, null, '回復後は確定版が書かれる'),
  },
  {
    name: 'POST /api/gen/assets/:id/save（作品の版の追記）', task: 'asset.build', writes: true,
    req: (c) => c.app.call('POST', url(c, '/save'), { token: c.tokenValue, workId: null }), ok: 201,
    after: (c) => assert.deepEqual([c.app.db.prepare('SELECT COUNT(*) AS n FROM mesh_versions').get().n, c.app.db.prepare("SELECT COUNT(*) AS n FROM works WHERE content = 'mesh'").get().n], [1, 1], '回復後は版が 1 つできる'),
  },
  { name: 'POST /api/gen/jobs（同じキーの再送。表示で失敗）', req: (c) => c.app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: c.jobKey }), ok: 200, task: 'asset.build' },
];

for (const route of ROUTES) {
  test(`経路: ${route.name} — 4 通りの失敗（超過 2・計測不能 2）で、固定の応答・DB 不変・子を捨てる。回復すると新しい子で同じ要求が通る`, { timeout: 180_000 }, async () => {
    const c = await ready(100 + ROUTES.indexOf(route));
    c.jobKey = `rss-http-${String(100 + ROUTES.indexOf(route)).padStart(4, '0')}`;
    try {
      route.prepare?.(c);
      c.tokenValue = await c.token();
      c.gate.only = route.task;
      for (const mode of MODE_KEYS) {
        const where = `${route.name} / ${MODES[mode].label}`;
        // 冷えた状態（組み立て結果のキャッシュ・失敗の記憶が無い）で要求する。warm の経路は、組み立ては正常、書き出しだけを失敗させる。
        c.app.jobs.failedBuilds.clear();
        if (route.warm) { c.gate.mode = 'ok'; await route.req(c); } else c.app.jobs.builds.clear();
        const before = dump(c.app.db);
        c.events.length = 0;
        const callsBefore = c.count(route.task);
        c.gate.mode = mode;
        const res = await route.req(c);
        assertSafeFailure(res, mode, c.gate.pids(), where);
        assert.ok(c.count(route.task) > callsBefore, `${where}: プールのタスク ${route.task} を実際に通った`);
        assert.deepEqual(dump(c.app.db), before, `${where}: DB は 1 行も変わらない（確定版・作品の版・費用の記録を含む）`);
        // 内部の理由は、プールのイベントにだけ残る（応答には出ない）
        assert.ok(c.events.length >= 1 && c.events.every((e) => MODES[mode].reasons.includes(e.reason)), `${where}: 内部の理由がイベントに残る ${JSON.stringify(c.events.map((e) => e.reason))}`);
        await assertDiscarded(c, where);
        if (!route.warm) assert.equal(c.app.jobs.builds.size, 0, `${where}: 失敗した組み立てを結果として残さない`);
      }

      // 回復: 読み取りを正常に戻す。
      c.gate.mode = 'ok';
      const pidsBefore = new Set(c.gate.pids());
      c.app.jobs.builds.clear();
      if (route.auto) {
        // 画面が自動で送る読み取りは、失敗した組み立てをやり直さず、同じエラーを返す（2026-12-12 の決定）。子を呼ばない。
        c.gate.mode = 'peak';
        c.app.jobs.builds.clear();
        c.app.jobs.failedBuilds.clear();
        assert.equal((await route.req(c)).status, 500);
        c.gate.mode = 'ok';
        const builds = c.count('asset.build');
        const again = await route.req(c);
        assert.deepEqual([again.status, again.data.error.code], [500, 'task_out_of_memory'], '直っても、自動の読み取りは同じ失敗を返す');
        assert.equal(c.count('asset.build'), builds, '自動の読み取りは子を呼び直さない');
        assert.equal(c.app.jobs.builds.size, 0, '失敗は結果として残らない');
        // 利用者の明示的な操作（開き直す）でやり直すと通り、その後は自動の読み取りも通る
        assert.equal((await c.app.call('GET', url(c, '?recheck=1'))).status, 200);
      }
      const recovered = await route.req(c);
      assert.equal(recovered.status, route.ok, `回復後: ${JSON.stringify(recovered.data).slice(0, 200)}`);
      route.after?.(c);
      assert.equal(c.pool.stats().workers, 1, '新しい子が起動している');
      const living = c.gate.pids().filter(alive);
      assert.equal(living.length, 1, '生きている子は 1 体だけ');
      assert.ok(!pidsBefore.has(living[0]), '回復の後の子は、失敗した子の再利用ではなく、作り直したもの');
    } finally { await c.close(); }
    assert.deepEqual(childrenOf(), [], 'close のあと、子が残らない');
  });
}

// ---------------------------------------------------------------- 失敗した子は再利用されない（同じ pid が失敗の後に戻らない）

test('失敗の後に処理を続ける子は、失敗した子と別のプロセス（作り直し）。失敗した pid は死んでいる', { timeout: 120_000 }, async () => {
  const c = await ready(200);
  try {
    const healthy = c.gate.pids();
    assert.equal(healthy.length, 1, '正常な間は 1 体の子で全部こなす（再利用）');
    c.gate.mode = 'peak';
    c.app.jobs.builds.clear();
    assert.equal((await c.app.call('GET', url(c, '?recheck=1'))).status, 500);
    await waitUntil(() => !alive(healthy[0]));
    assert.equal(alive(healthy[0]), false, '超過した子（正常な間に使っていた子）は kill されている');
    c.gate.mode = 'ok';
    c.app.jobs.builds.clear();
    assert.equal((await c.app.call('GET', url(c, '?recheck=1'))).status, 200);
    const pids = c.gate.pids();
    // 待機中の子は送信直前の確認で捨てられ（1 体目）、置き換えた子が結果の段階で超過して捨てられ（2 体目）、回復後は 3 体目が動く
    assert.equal(pids.length, 3, '失敗のたびに作り直した（再利用していない）');
    assert.ok(alive(pids[2]) && !alive(pids[0]) && !alive(pids[1]));
  } finally { await c.close(); }
});

// ---------------------------------------------------------------- 待機中の子への送信の直前の確認

test('待機中の子が計測不能になっていたら、入力を子へ送らず 503 task_unlimited（固定の応答）。DB 不変・子を捨て、回復後は新しい子で通る', { timeout: 120_000 }, async () => {
  const c = await ready(300);
  try {
    const healthy = c.gate.pids();
    assert.equal(healthy.length, 1);
    // 子ごとの読み取りの回数に頼らず、直接「読めない」に切り替える（待機中に読めなくなった状態）。
    c.gate.only = 'asset.build';
    c.gate.mode = 'unmeasured';
    c.app.jobs.builds.clear();
    c.app.jobs.failedBuilds.clear();
    const before = dump(c.app.db);
    c.events.length = 0;
    const res = await c.app.call('GET', url(c, '?recheck=1'));
    assertSafeFailure(res, 'unmeasured', c.gate.pids(), '待機中の子が計測不能');
    assert.ok(c.events.some((e) => e.phase === 'dispatch' && e.reason === 'rss_unmeasured'), `送信の直前で止まった ${JSON.stringify(c.events)}`);
    assert.equal(c.gate.pids().length, 1, '新しい子を起動していない（作り直す前に拒否した）');
    assert.deepEqual(dump(c.app.db), before);
    await assertDiscarded(c, '待機中の子が計測不能');
    c.gate.mode = 'ok';
    c.app.jobs.builds.clear();
    assert.equal((await c.app.call('GET', url(c, '?recheck=1'))).status, 200);
    assert.ok(!c.gate.pids().filter(alive).includes(healthy[0]));
  } finally { await c.close(); }
});

// ---------------------------------------------------------------- 自己交差の検査（mesh.selfIntersections）だけが失敗する経路

test('自己交差の検査のタスクだけが超過・計測不能: 応答は 200 で、検査を行えなかった（invalid）ものとして書き出しを止める。内部の理由は出さない。確定版は書き換わらない。回復後は通る', { timeout: 180_000 }, async () => {
  for (const mode of MODE_KEYS) {
    const c = await ready(210 + MODE_KEYS.indexOf(mode));
    try {
      const where = MODES[mode].label;
      const confirmedBefore = c.app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(c.id).confirmed_json;
      assert.notEqual(confirmedBefore, null);
      c.gate.only = 'mesh.selfIntersections';
      c.gate.mode = mode;
      c.app.jobs.builds.clear();
      c.app.jobs.intersections.clear();
      const before = dump(c.app.db);
      const opened = await c.app.call('GET', url(c, '?recheck=1'));
      assert.equal(opened.status, 200, where);
      assert.equal(opened.data.asset.report.exportable, false, `${where}: 検査を行えなければ書き出せない`);
      assert.equal(opened.data.asset.report.selfIntersection.status, 'invalid');
      assert.equal(opened.data.asset.report.selfIntersection.reason.code, MODES[mode].code, '理由は公開済みの task_* のコードだけ');
      assertNoInternals(opened, c.gate.pids(), where);
      assert.deepEqual(dump(c.app.db), before, `${where}: GET は DB を書かない`);
      assert.ok(c.events.every((e) => MODES[mode].reasons.includes(e.reason)) && c.events.length >= 1, where);
      // 書き出しも止まる（422）。固定の文で、内部の理由は出さない
      c.app.jobs.builds.clear();
      const stl = await c.app.call('GET', url(c, '/model.stl'));
      assert.equal(stl.status, 422, where);
      assert.equal(stl.data.error.code, 'not_exportable');
      assertNoInternals(stl, c.gate.pids(), where);
      assert.deepEqual(dump(c.app.db), before, `${where}: 書き出しの失敗も DB を書かない`);
      // PUT は未確定の下書きとして保存する（既存の契約）が、確定版は上書きしない
      c.app.jobs.builds.clear();
      const put = await c.app.call('PUT', url(c, '/operations'), { operations: scale(80) });
      assert.equal(put.status, 200, where);
      assert.equal(put.data.asset.version.state, 'draft');
      assertNoInternals(put, c.gate.pids(), where);
      assert.equal(c.app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(c.id).confirmed_json, confirmedBefore, `${where}: 確定版は書き換わらない`);
      assert.equal(c.app.db.prepare('SELECT COUNT(*) AS n FROM mesh_versions').get().n, 0);
      // 回復: 開き直す（明示的な操作）で検査をやり直し、書き出せる
      c.gate.mode = 'ok';
      const reopened = await c.app.call('GET', url(c, '?recheck=1'));
      assert.deepEqual([reopened.status, reopened.data.asset.report.selfIntersection.status, reopened.data.asset.report.exportable], [200, 'clear', true], where);
      assert.equal((await c.app.call('GET', url(c, '/model.stl'))).status, 200);
    } finally { await c.close(); }
  }
});

// ---------------------------------------------------------------- 生成ジョブ（POST /api/gen/jobs。取り込み asset.ingest）

/** 有料の方式を模した偽物（費用の記録を、invalid_output の失敗と比べるため）。 */
function fakePaid(bytes) {
  const provider = {
    calls: 0,
    descriptor: defineProvider({ id: 'fake-paid', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: false }, paid: true, costUsd: 0.5, available: true, sendsDataOut: true }),
    async generate() { provider.calls += 1; return { bytes, model: 'fake-model-1', costUsd: 0.2 }; },
  };
  return provider;
}
const goodBytes = () => new Uint8Array(toGlb(blobMesh(3)));
// 有料の方式はサーバーが発行した見積もりへの承認が要る。見積もりは 1 回限りなので、同じ件（同じ冪等キー）のやり直しには同じ見積もりを使う。
const quotes = new WeakMap();
async function post(app, n, extra = {}) {
  const issued = quotes.get(app) ?? quotes.set(app, new Map()).get(app);
  if (!issued.has(n)) {
    const q = await app.call('POST', '/api/gen/quotes', { prompt: '猫の置物', providerId: 'fake-paid' });
    assert.equal(q.status, 201, '前提: 見積もりの発行');
    issued.set(n, q.data.quote.id);
  }
  return app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'fake-paid', idempotencyKey: `rss-job-${String(n).padStart(4, '0')}`, approval: { quoteId: issued.get(n), providerId: 'fake-paid', maxUsd: 0.5 }, ...extra });
}
const usage = (app) => app.db.prepare('SELECT provider, model, cost_usd, estimated, status FROM usage ORDER BY id').all().map((row) => ({ ...row }));
const counts = (app) => ['mesh_assets', 'mesh_originals', 'mesh_versions', 'works'].map((t) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
const jobRow = (app) => ({ ...app.db.prepare('SELECT provider, tier, status, estimated_usd, cost_usd, cost_estimated, asset_id, model FROM gen_jobs').get() });

test('生成ジョブ: 取り込みが超過・計測不能なら failed（task_*）で保存せず、費用は invalid_output の失敗と同じ扱い。再試行しない。回復後は新しい子で生成できる', { timeout: 180_000 }, async () => {
  // 基準: 取り込めない出力（invalid_output）で失敗したときの、費用・ジョブ・保存の記録
  const reference = makeGatedPool();
  const refPaid = fakePaid(new Uint8Array([1, 2, 3, 4]));
  const refApp = await startTestApp({ tasks: reference.tasks, genProviders: [refPaid] });
  let baseline;
  try {
    const r = await post(refApp, 1);
    assert.equal(r.status, 201);
    assert.deepEqual([r.data.job.status, r.data.job.error.code, r.data.job.assetId], ['failed', 'invalid_output', null]);
    baseline = { usage: usage(refApp), job: jobRow(refApp), counts: counts(refApp), jobView: { paid: r.data.job.paid, estimatedUsd: r.data.job.estimatedUsd, costUsd: r.data.job.costUsd, costEstimated: r.data.job.costEstimated }, budget: r.data.budget };
    assert.deepEqual(baseline.usage, [{ provider: 'fake-paid', model: 'fake-model-1', cost_usd: 0.2, estimated: 0, status: 'ok' }], '前提: 基準は費用 0.2 を記録');
    assert.deepEqual(baseline.counts, [0, 0, 0, 0]);
  } finally { await refApp.close(); await reference.tasks.close(); }

  for (const mode of MODE_KEYS) {
    const rig = makeGatedPool();
    const paid = fakePaid(goodBytes());
    const app = await startTestApp({ tasks: rig.tasks, genProviders: [paid] });
    const where = MODES[mode].label;
    try {
      rig.gate.mode = mode;
      const failed = await post(app, 2);
      assert.equal(failed.status, 201, where);
      assert.deepEqual([failed.data.job.status, failed.data.job.assetId, failed.data.asset], ['failed', null, null], where);
      assert.deepEqual(failed.data.job.error, { code: MODES[mode].code, message: MODES[mode].message }, `${where}: ジョブのエラーは code と固定の文だけ`);
      assertNoInternals(failed, rig.gate.pids(), where);
      // 保存しない・費用は invalid_output と同じ記録（プロバイダーは呼んだので費用は記録済み。二重にしない）
      assert.deepEqual(counts(app), baseline.counts, `${where}: 資産・原本・版・作品を保存しない`);
      assert.deepEqual(usage(app), baseline.usage, `${where}: 費用の記録は invalid_output の失敗と同じ`);
      assert.deepEqual(jobRow(app), { ...baseline.job, model: baseline.job.model }, `${where}: ジョブの費用・状態の記録も同じ`);
      assert.deepEqual({ paid: failed.data.job.paid, estimatedUsd: failed.data.job.estimatedUsd, costUsd: failed.data.job.costUsd, costEstimated: failed.data.job.costEstimated }, baseline.jobView, where);
      assert.deepEqual(failed.data.budget, baseline.budget, `${where}: 予算の残りも同じ`);
      assert.equal(rig.count('asset.ingest'), 1, `${where}: 取り込みを再試行しない`);
      assert.equal(paid.calls, 1);
      assert.ok(rig.events.length >= 1 && rig.events.every((e) => MODES[mode].reasons.includes(e.reason)), `${where}: 内部の理由はイベントだけ`);
      await assertDiscarded({ ...rig, app }, where);
      // GET /jobs/:id でも同じ（内部の理由を出さない）
      const again = await app.call('GET', `/api/gen/jobs/${failed.data.job.id}`);
      assert.deepEqual(again.data.job.error, { code: MODES[mode].code, message: MODES[mode].message }, where);
      assertNoInternals(again, rig.gate.pids(), where);
      // 同じキーの再送は、最初のジョブをそのまま返す（プロバイダーを呼び直さない・費用を増やさない）
      const replay = await post(app, 2);
      assert.deepEqual([replay.status, replay.data.replayed, replay.data.job.status, replay.data.job.id], [200, true, 'failed', failed.data.job.id], where);
      assert.equal(paid.calls, 1);
      assert.deepEqual(usage(app), baseline.usage);
      // 回復: 新しいキーで生成でき、新しい子で動く
      rig.gate.mode = 'ok';
      const ok = await post(app, 3);
      assert.equal(ok.status, 201, JSON.stringify(ok.data).slice(0, 300));
      assert.deepEqual([ok.data.job.status, ok.data.asset.report.exportable], ['succeeded', false], where); // 大きさ未指定なので書き出せない（失敗ではない）
      assert.deepEqual(counts(app).slice(0, 2), [1, 1]);
      assert.equal(usage(app).length, 2, '費用は成功の分だけ増える');
      assert.equal(rig.pool.stats().workers, 1);
    } finally { await app.close(); await rig.tasks.close(); }
  }
});

// ---------------------------------------------------------------- 製品の設定からは解除できない

test('製品の設定（loadConfig・環境変数）では計測不能を解除できない。FORM_TASK_RSS_UNMEASURED を設定しても 503 task_unlimited のまま。解除は試験専用の入口だけ', { timeout: 120_000 }, async () => {
  const unreadable = () => null;
  const envs = [{ FORM_TASK_RSS_UNMEASURED: 'allow-dev' }, { FORM_TASK_RSS_UNMEASURED: 'allow-dev', NODE_ENV: 'production' }, { FORM_TASK_RSS_UNMEASURED: '1', FORM_TASK_RSS_ALLOW_UNMEASURED: 'true' }];
  for (const env of envs) {
    const tasksConfig = loadConfig(env).tasks;
    assert.ok(!Object.keys(tasksConfig).some((k) => /unmeasured/i.test(k)), '設定に解除の項目が無い');
    // 製品の設定を、そのまま（展開して）プールへ渡す。もし設定が解除を運べるなら、'reject' を上書きして 201 になり、この試験が落ちる。
    const pool = createDevTaskPool({ readMemory: unreadable, rssUnmeasured: 'reject', onEvent: () => {}, ...tasksConfig });
    const app = await startTestApp({ tasks: pool });
    try {
      const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'rss-conf-0001' });
      assert.equal(r.status, 201);
      assert.deepEqual([r.data.job.status, r.data.job.error.code, r.data.job.assetId], ['failed', 'task_unlimited', null], JSON.stringify(env));
      assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM mesh_assets').get().n, 0);
    } finally { await app.close(); await pool.close(); }
  }
  // 製品の入口 createTaskPool は、解除の指定そのものを受け付けない（HTTP に出す前に構築で止まる）
  assert.throws(() => createTaskPool({ ...loadConfig({ FORM_TASK_RSS_UNMEASURED: 'allow-dev' }).tasks, rssUnmeasured: 'allow-dev' }), TypeError);
  // 対照: 試験専用の入口の解除（allow-dev）だけが、読めない子でも小さな合成の処理を通す。これが唯一の経路
  const dev = createDevTaskPool({ readMemory: unreadable, rssUnmeasured: 'allow-dev', onEvent: () => {} });
  const app = await startTestApp({ tasks: dev });
  try {
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'rss-conf-0002' });
    assert.deepEqual([r.status, r.data.job.status], [201, 'succeeded']);
  } finally { await app.close(); await dev.close(); }
  assert.deepEqual(childrenOf(), []);
});

test('解除があっても、読めて超過していれば拒否する（試験専用の解除は「読めないとき」だけ）。HTTP でも 500 task_out_of_memory', { timeout: 120_000 }, async () => {
  const rig = makeGatedPool({ rssUnmeasured: 'allow-dev' });
  const app = await startTestApp({ tasks: rig.tasks });
  try {
    rig.gate.mode = 'peak';
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'rss-conf-0003' });
    assert.deepEqual([r.status, r.data.job.status, r.data.job.error.code], [201, 'failed', 'task_out_of_memory']);
    assertNoInternals(r, rig.gate.pids(), 'allow-dev');
  } finally { await app.close(); await rig.tasks.close(); }
});

test('製品のプール（実際の /proc）: 解除の環境変数を設定しても、子のメモリを実際に読んで計測できる環境では通常どおり生成できる（読めない環境では 503 になる設計。macOS では未実行）', { skip: NO_PROC, timeout: 120_000 }, async () => {
  const config = loadConfig({ FORM_TASK_RSS_UNMEASURED: 'allow-dev' });
  const pool = createTaskPool({ ...config.tasks, onEvent: () => {} });
  const app = await startTestApp({ tasks: pool });
  try {
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'rss-real-0001' });
    assert.deepEqual([r.status, r.data.job.status], [201, 'succeeded'], JSON.stringify(r.data).slice(0, 300));
  } finally { await app.close(); await pool.close(); }
});
