// 保存 API（POST /api/gen/assets/:id/save）を、タスクのプール（実際の子プロセス）に通す回帰試験。
// test/gen-save.test.js は同じプロセスの模擬タスク（inlineTasks）で保存の規則を確かめる。ここでは、組み立て・自己交差の検査が実際の子で走るときに
//   - 新規保存・追記・同じ token の再送が、模擬タスクと同じ結果になること
//   - 子の失敗（時間切れ・異常終了）で、works・mesh_versions・mesh_assets・usage・gen_jobs の行が 1 つも変わらないこと（失敗のあとにやり直せること）
//   - 同じ資産への保存の同時要求・保存と PUT /operations の競合が、行の整合を保つこと（プールの size 2 で実際に並行する）
//   - 保存が呼ぶタスクの種類と回数、課金・生成のテーブルに触れないこと
// を確かめる。子へ必ず通すため、組み立ての持ち越し（builds）と検査の持ち越し（intersections）を捨ててから保存する。
// 失敗は試験用の子の入口（task-selfint-faults.fixture.js）と、件ごとの制限時間 1ms の注入で起こす。製品の上限・設定は変えない。
// 鍵・外部通信なし（mock-creative）。子を使うので、このファイルのテストは順に走らせる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { startTestApp } from './helpers.js';
import { createTaskPool, createTaskPoolForTest } from '../server/tasks/pool.js';

const FAULT_CHILD = new URL('./task-selfint-faults.fixture.js', import.meta.url);
const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const made = async (app, n) => (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `savepool-${String(n).padStart(4, '0')}` })).data.job.assetId;
const put = (app, id, operations) => app.call('PUT', `/api/gen/assets/${id}/operations`, { operations });
const tokenOf = async (app, id) => (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
const save = (app, id, body) => app.call('POST', `/api/gen/assets/${id}/save`, body);
const TABLES = ['works', 'mesh_versions', 'mesh_assets', 'versions', 'usage', 'gen_jobs'];
const dump = (app) => JSON.stringify(TABLES.map((t) => app.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const count = (app, t) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
const err = (r, status, code) => assert.deepEqual([r.status, r.data.error?.code], [status, code], JSON.stringify(r.data).slice(0, 300));
const childrenOf = () => spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
/** 保存が子へ必ず通るよう、組み立てと検査の持ち越しを捨てる（持ち越しが残っていると子を呼ばない）。 */
const forceChild = (app) => { app.jobs.builds.clear(); app.jobs.intersections.clear(); app.jobs.uncheckedShapes.clear(); app.jobs.failedBuilds.clear(); };

/**
 * プールの包み（試験の注入）。呼ばれたタスクの名前を calls に残す。
 *   buildTimeout: 組み立て（asset.build）の件の制限時間を 1ms に（時間内に終わらない処理の代わり）。
 *   fault: 自己交差の検査（mesh.selfIntersections）の件に、timeout（1ms）または selfkill（子が自分を SIGKILL）を起こす。
 *   hold(task, input): 真を返した件は、gate が開くまで子へ送らない（件の順序を決めて並行させる。固定の待ち時間は使わない）。
 */
function wrapPool(pool) {
  const wrapper = {
    calls: [],
    buildTimeout: false,
    fault: null,
    hold: null,
    run: async (task, input, opts) => {
      wrapper.calls.push(task);
      const gate = wrapper.hold?.(task, input);
      if (gate) await gate;
      if (task === 'asset.build' && wrapper.buildTimeout) return pool.run(task, input, { timeoutMs: 1 });
      if (task === 'mesh.selfIntersections' && wrapper.fault === 'timeout') return pool.run(task, input, { timeoutMs: 1 });
      if (task === 'mesh.selfIntersections' && wrapper.fault === 'selfkill') return pool.run(task, { ...input, fault: 'selfkill' }, opts);
      return pool.run(task, input, opts);
    },
    close: () => pool.close(),
  };
  return wrapper;
}
const countOf = (pool, task) => pool.calls.filter((name) => name === task).length;
/** 開閉を外から決める門。 */
const latch = () => { let open; const promise = new Promise((resolve) => { open = resolve; }); return { promise, open }; };

async function withApp(options, fn) {
  const real = options.fault ? createTaskPoolForTest({ workerFile: FAULT_CHILD, size: 2, maxOldGenerationSizeMb: 128, timeoutMs: 60000 }) : createTaskPool({ size: 2 });
  const pool = wrapPool(real);
  const app = await startTestApp({ tasks: pool });
  try { await fn(app, pool); } finally { await app.close(); await pool.close(); }
  assert.deepEqual(childrenOf(), [], 'close の後に子が残らない');
}

test('1 プール経由の保存: 新規 201・seq 1、追記 seq 2、同じ token の再送は 200・created:false で版は増えない', { timeout: 120_000 }, async () => {
  await withApp({}, async (app, pool) => {
    const id = await made(app, 1);
    assert.equal((await put(app, id, scale(90))).status, 200);
    const token = await tokenOf(app, id);
    forceChild(app);
    pool.calls.length = 0;
    const first = await save(app, id, { token, workId: null });
    assert.equal(first.status, 201, JSON.stringify(first.data).slice(0, 300));
    assert.deepEqual([first.data.created, first.data.work.content, first.data.work.versionCount, first.data.version.seq, first.data.version.token], [true, 'mesh', 1, 1, token]);
    assert.deepEqual(first.data.version.operations, scale(90));
    assert.deepEqual(pool.calls, ['asset.build', 'mesh.selfIntersections'], '子で組み立てと検査をした');
    const snap = JSON.parse(app.db.prepare('SELECT snapshot_json FROM mesh_versions').get().snapshot_json);
    assert.deepEqual([snap.asset.operations, snap.shape.length], [scale(90), 64]);

    // 同じ token の再送（子を通す）: 200・created:false・同じ版。行は変わらない
    forceChild(app);
    const before = dump(app);
    const again = await save(app, id, { token, workId: null });
    assert.deepEqual([again.status, again.data.created, again.data.version.id, again.data.work.versionCount], [200, false, first.data.version.id, 1]);
    forceChild(app);
    const viaWork = await save(app, id, { token, workId: first.data.work.id, baseSeq: 1 });
    assert.deepEqual([viaWork.status, viaWork.data.created, viaWork.data.version.id], [200, false, first.data.version.id]);
    assert.equal(dump(app), before);

    // 追記: 形を変えた確定版を seq 2 として積む。seq 1 の行は変わらない
    assert.equal((await put(app, id, scale(70))).status, 200);
    const seq1 = JSON.stringify(app.db.prepare('SELECT * FROM mesh_versions WHERE seq = 1').all());
    forceChild(app);
    const second = await save(app, id, { token: await tokenOf(app, id), workId: first.data.work.id, baseSeq: 1 });
    assert.equal(second.status, 201, JSON.stringify(second.data).slice(0, 300));
    assert.deepEqual([second.data.created, second.data.version.seq, second.data.work.versionCount, second.data.work.name], [true, 2, 2, first.data.work.name]);
    assert.deepEqual(second.data.version.operations, scale(70));
    assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM mesh_versions WHERE seq = 1').all()), seq1);
    assert.deepEqual([count(app, 'works'), count(app, 'mesh_versions')], [1, 2]);
    // 古い baseSeq での追記は 409。行は変わらない
    assert.equal((await put(app, id, scale(60))).status, 200);
    forceChild(app);
    const stale = dump(app);
    err(await save(app, id, { token: await tokenOf(app, id), workId: first.data.work.id, baseSeq: 1 }), 409, 'conflict');
    assert.equal(dump(app), stale);
  });
});

test('2a 組み立てが時間切れ: 504 task_timeout。5 つのテーブルの行は 1 つも変わらず、条件が解けたあとの保存は通る（新規・追記の両方）', { timeout: 120_000 }, async () => {
  await withApp({ fault: true }, async (app, pool) => {
    const id = await made(app, 2);
    assert.equal((await put(app, id, scale(90))).status, 200);
    const token = await tokenOf(app, id);

    // 新規
    forceChild(app);
    pool.buildTimeout = true;
    pool.calls.length = 0;
    let before = dump(app);
    err(await save(app, id, { token, workId: null }), 504, 'task_timeout');
    assert.deepEqual(pool.calls, ['asset.build'], '組み立てで止まり、検査へ進まない');
    assert.equal(dump(app), before);
    assert.deepEqual([count(app, 'works'), count(app, 'mesh_versions')], [0, 0]);
    pool.buildTimeout = false;
    forceChild(app);
    const ok = await save(app, id, { token, workId: null });
    assert.deepEqual([ok.status, ok.data.version.seq], [201, 1], '失敗は記憶せず、やり直せる');

    // 追記: 失敗しても seq 2 を積まない
    assert.equal((await put(app, id, scale(70))).status, 200);
    const token2 = await tokenOf(app, id);
    forceChild(app);
    pool.buildTimeout = true;
    before = dump(app);
    err(await save(app, id, { token: token2, workId: ok.data.work.id, baseSeq: 1 }), 504, 'task_timeout');
    assert.equal(dump(app), before);
    assert.equal(count(app, 'mesh_versions'), 1);
    pool.buildTimeout = false;
    forceChild(app);
    const appended = await save(app, id, { token: token2, workId: ok.data.work.id, baseSeq: 1 });
    assert.deepEqual([appended.status, appended.data.version.seq], [201, 2]);
  });
});

for (const [label, fault, reason] of [['2b 検査が時間切れ', 'timeout', 'task_timeout'], ['2c 検査の途中で子が落ちる（SIGKILL）', 'selfkill', 'task_crashed']]) {
  test(`${label}: 422 not_exportable（検査を行えなかった形は保存しない）。行は変わらず、再送も「保存済み」と答えず、条件が解ければ通る`, { timeout: 120_000 }, async () => {
    await withApp({ fault: true }, async (app, pool) => {
      const id = await made(app, fault === 'timeout' ? 3 : 4);
      assert.equal((await put(app, id, scale(90))).status, 200);
      const token = await tokenOf(app, id);
      forceChild(app);
      pool.fault = fault;
      pool.calls.length = 0;
      let before = dump(app);
      const r = await save(app, id, { token, workId: null });
      err(r, 422, 'not_exportable');
      assert.ok(!/secret|boom|\/home\/|\/tmp\/|Error| at /.test(JSON.stringify(r.data)), '例外の文・パスを出さない');
      assert.deepEqual(pool.calls, ['asset.build', 'mesh.selfIntersections']);
      assert.equal(dump(app), before);
      assert.deepEqual([count(app, 'works'), count(app, 'mesh_versions')], [0, 0]);
      // 失敗したことが資産に残らない: 確定版・作業中の一覧は変わらず、記憶は ?recheck なしの読み取りで同じ理由を返すだけ
      const view = await app.call('GET', `/api/gen/assets/${id}`);
      assert.equal(view.data.asset.report.selfIntersection.reason.code, reason);
      assert.equal(dump(app), before);

      // 条件が解ければ（子は新しく起動する）、同じ token で保存できる
      pool.fault = null;
      const ok = await save(app, id, { token, workId: null });
      assert.deepEqual([ok.status, ok.data.version.seq, ok.data.created], [201, 1, true]);
      // 保存済みの版の再送でも、検査を行えなければ失敗し、行は変わらない
      forceChild(app);
      pool.fault = fault;
      before = dump(app);
      err(await save(app, id, { token, workId: null }), 422, 'not_exportable');
      err(await save(app, id, { token, workId: ok.data.work.id, baseSeq: 1 }), 422, 'not_exportable');
      assert.equal(dump(app), before);
      assert.equal(count(app, 'mesh_versions'), 1);
      pool.fault = null;
      assert.equal((await app.call('GET', '/api/health')).status, 200);
    });
  });
}

test('3a 同じ token の新規保存を同時に 2 本（実際の子で並行）: 201 と 200 が 1 つずつ。作品は 1 件・版は seq 1 の 1 件・同じ版を返す。組み立ては 1 回に合流する', { timeout: 120_000 }, async () => {
  await withApp({}, async (app, pool) => {
    const id = await made(app, 5);
    assert.equal((await put(app, id, scale(90))).status, 200);
    const token = await tokenOf(app, id);
    forceChild(app);
    pool.calls.length = 0;
    const rs = await Promise.all([save(app, id, { token, workId: null }), save(app, id, { token, workId: null })]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 201], rs.map((r) => JSON.stringify(r.data).slice(0, 200)).join());
    assert.deepEqual(rs.map((r) => r.data.created).sort(), [false, true]);
    assert.equal(rs[0].data.work.id, rs[1].data.work.id);
    assert.equal(rs[0].data.version.id, rs[1].data.version.id);
    assert.deepEqual([count(app, 'works'), count(app, 'mesh_versions')], [1, 1]);
    assert.deepEqual(app.db.prepare('SELECT seq FROM mesh_versions').all().map((row) => row.seq), [1]);
    assert.equal(countOf(pool, 'asset.build'), 1, '同じ形の組み立ては 1 回に合流する');
    assert.equal(countOf(pool, 'mesh.selfIntersections'), 1);
    // 追記の同時 2 本（同じ token・同じ baseSeq）: seq 2 が 1 つだけできる
    assert.equal((await put(app, id, scale(70))).status, 200);
    const token2 = await tokenOf(app, id);
    forceChild(app);
    const workId = rs[0].data.work.id;
    const both = await Promise.all([save(app, id, { token: token2, workId, baseSeq: 1 }), save(app, id, { token: token2, workId, baseSeq: 1 })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 201]);
    assert.equal(both[0].data.version.id, both[1].data.version.id);
    assert.deepEqual(app.db.prepare('SELECT seq FROM mesh_versions ORDER BY seq').all().map((row) => row.seq), [1, 2]);
    assert.equal(count(app, 'works'), 1);
  });
});

test('3b 保存の最中に PUT /operations（実際の子で並行）: PUT が先に書けば保存は 409 で何も書かない。保存が先に書けば保存は 201 で、あとから PUT が通り、版は保存した時点の形のまま', { timeout: 120_000 }, async () => {
  await withApp({}, async (app, pool) => {
    // (i) 保存の組み立てを保留し、その間に PUT が完了する
    let id = await made(app, 6);
    assert.equal((await put(app, id, scale(90))).status, 200);
    let token = await tokenOf(app, id);
    forceChild(app);
    const saveBuild = latch();
    const reached = latch();
    pool.hold = (task, input) => {
      if (task !== 'asset.build' || !input.asset.operations.some((o) => o.to === 90)) return null;
      reached.open();
      return saveBuild.promise;
    };
    const pending = save(app, id, { token, workId: null });
    await reached.promise; // 保存の組み立てが子へ送られる直前まで進んだ
    const changed = await put(app, id, scale(70)); // 別の画面の変更（子で実際に組み立てる）
    assert.equal(changed.status, 200);
    const afterPut = dump(app);
    saveBuild.open();
    err(await pending, 409, 'conflict');
    assert.equal(dump(app), afterPut, '負けた保存は何も書かない');
    assert.deepEqual([count(app, 'works'), count(app, 'mesh_versions')], [0, 0]);
    pool.hold = null;
    // 新しい形（70）は、新しい token で保存できる
    forceChild(app);
    const retry = await save(app, id, { token: await tokenOf(app, id), workId: null });
    assert.deepEqual([retry.status, retry.data.version.seq, retry.data.version.operations], [201, 1, scale(70)]);

    // (ii) PUT の組み立てを保留し、その間に保存が完了する
    id = await made(app, 7);
    assert.equal((await put(app, id, scale(90))).status, 200);
    token = await tokenOf(app, id);
    forceChild(app);
    const putBuild = latch();
    const putReached = latch();
    pool.hold = (task, input) => {
      if (task !== 'asset.build' || !input.asset.operations.some((o) => o.to === 60)) return null;
      putReached.open();
      return putBuild.promise;
    };
    const slowPut = put(app, id, scale(60));
    await putReached.promise; // PUT の組み立てが子へ送られる直前で止まっている（PUT は、まだ何も書いていない）
    const saved = await save(app, id, { token, workId: null });
    assert.deepEqual([saved.status, saved.data.created, saved.data.version.seq], [201, true, 1], JSON.stringify(saved.data).slice(0, 300));
    putBuild.open();
    assert.equal((await slowPut).status, 200);
    pool.hold = null;
    assert.equal(count(app, 'mesh_versions'), 2, 'retry の版（作品 1）と、この保存の版（作品 2）');
    const snap = JSON.parse(app.db.prepare('SELECT snapshot_json FROM mesh_versions WHERE work_id = ?').get(saved.data.work.id).snapshot_json);
    assert.deepEqual(snap.asset.operations, scale(90), '版は保存した時点の形のまま');
    assert.deepEqual(JSON.parse(app.db.prepare('SELECT doc_json FROM mesh_assets WHERE id = ?').get(id).doc_json).operations, scale(60), '資産はあとから PUT で変わった');
    // 古い token の再送は 409（行は変わらない）
    const before = dump(app);
    err(await save(app, id, { token, workId: null }), 409, 'conflict');
    assert.equal(dump(app), before);
    assert.equal(count(app, 'works'), 2, '作品は資産ごとに 1 件');
    const seqs = app.db.prepare('SELECT work_id, seq FROM mesh_versions').all();
    assert.equal(new Set(seqs.map((s) => `${s.work_id}:${s.seq}`)).size, seqs.length, '版の (作品, seq) は重複しない');
  });
});

test('4 保存が呼ぶタスクと課金・生成: 子を通すとき asset.build・mesh.selfIntersections を 1 回ずつだけ（asset.export・asset.ingest は呼ばない）。持ち越しがあれば 0 回。usage・gen_jobs は変わらない。断る保存（token 不一致・下書き）は子を呼ばない', { timeout: 120_000 }, async () => {
  await withApp({ fault: true }, async (app, pool) => {
    const id = await made(app, 8);
    assert.equal((await put(app, id, scale(90))).status, 200);
    const token = await tokenOf(app, id);
    const usage = JSON.stringify(app.db.prepare('SELECT * FROM usage').all());
    const jobs = JSON.stringify(app.db.prepare('SELECT * FROM gen_jobs').all());
    const jobCount = count(app, 'gen_jobs');
    const original = JSON.stringify(app.db.prepare('SELECT * FROM mesh_originals').all().map((row) => ({ ...row, data: row.data.length })));
    const assets = JSON.stringify(app.db.prepare('SELECT * FROM mesh_assets').all());

    // 断る保存（子を呼ばない）: token 不一致・存在しない作品
    forceChild(app);
    pool.calls.length = 0;
    err(await save(app, id, { token: '0'.repeat(64), workId: null }), 409, 'conflict');
    err(await save(app, id, { token, workId: '00000000-0000-4000-8000-000000000000', baseSeq: 1 }), 404, 'not_found');
    assert.deepEqual(pool.calls, []);

    // 子を通す保存
    const first = await save(app, id, { token, workId: null });
    assert.equal(first.status, 201);
    assert.deepEqual(pool.calls, ['asset.build', 'mesh.selfIntersections']);
    // 持ち越しがある（組み立て・検査が残っている）ときは子を呼ばない
    pool.calls.length = 0;
    const again = await save(app, id, { token, workId: null });
    assert.deepEqual([again.status, again.data.created], [200, false]);
    assert.deepEqual(pool.calls, []);
    // 保存は課金・生成・元のメッシュ・資産の行に触れず、保存が呼んだタスクは build と検査だけ（上で確認済み）
    assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM usage').all()), usage);
    assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM gen_jobs').all()), jobs);
    assert.equal(count(app, 'gen_jobs'), jobCount);
    assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM mesh_originals').all().map((row) => ({ ...row, data: row.data.length }))), original, '元のメッシュは増減しない');
    assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM mesh_assets').all()), assets, '保存は資産の行を書かない');
    // 確定版でない（下書き。検査を行えなかった形を PUT で保存した）は、子を呼ぶ前に 422 not_confirmed
    pool.fault = 'timeout';
    assert.equal((await put(app, id, scale(95))).data.asset.version.state, 'draft');
    pool.fault = null;
    const draftToken = await tokenOf(app, id);
    forceChild(app);
    pool.calls.length = 0;
    const before = dump(app);
    err(await save(app, id, { token: draftToken, workId: first.data.work.id, baseSeq: 1 }), 422, 'not_confirmed');
    assert.deepEqual(pool.calls, []);
    assert.equal(dump(app), before);
  });
});

// ---- 明示の再保存（restate）を、実際の子プロセスに通す（仕様と状態の網羅は gen-save-restate.test.js）----
const PRINTER_B = { name: '別のプリンター B', build: [200, 200, 200] };
/** 確定版を 1 つ保存し（子を通す）、プリンターを替えて 409 の再保存の手がかりを受け取る。 */
async function stagedRestate(app, n) {
  const id = await made(app, n);
  assert.equal((await put(app, id, scale(90))).status, 200);
  const token = await tokenOf(app, id);
  forceChild(app);
  const first = await save(app, id, { token, workId: null });
  assert.equal(first.status, 201, JSON.stringify(first.data).slice(0, 300));
  const body = { token, workId: first.data.work.id, baseSeq: 1 };
  app.jobs.printer = PRINTER_B;
  forceChild(app);
  const offered = await save(app, id, body);
  err(offered, 409, 'version_mismatch');
  return { id, body, first, key: offered.data.error.details.restate.key };
}

test('5 restate（子を通す）: 201・seq 2、同じ要求の再送は 200・created:false で版は増えない。asset.build・検査を 1 回ずつ', { timeout: 120_000 }, async () => {
  // 守るもの: 子プロセスの経路でも、再保存と再送の証明が模擬タスクと同じ結果になる
  await withApp({}, async (app, pool) => {
    const { id, body, first, key } = await stagedRestate(app, 9);
    forceChild(app);
    pool.calls.length = 0;
    const r = await save(app, id, { ...body, restate: key });
    assert.equal(r.status, 201, JSON.stringify(r.data).slice(0, 300));
    assert.deepEqual([r.data.created, r.data.version.seq, r.data.work.versionCount], [true, 2, 2]);
    assert.deepEqual(pool.calls, ['asset.build', 'mesh.selfIntersections']);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM mesh_versions WHERE id = ?').get(first.data.version.id).n, 1);
    forceChild(app);
    const before = dump(app);
    const again = await save(app, id, { ...body, restate: key });
    assert.deepEqual([again.status, again.data.created, again.data.version.id], [200, false, r.data.version.id]);
    assert.equal(dump(app), before);
  });
});

test('6 restate: 組み立ての時間切れ・検査の時間切れ・子の SIGKILL で、全テーブルが変わらない。条件が解ければ同じキーで 201', { timeout: 180_000 }, async () => {
  // 守るもの: 子の失敗で何も書かず、失敗を記憶せず、同じキーでやり直せる
  for (const [label, arm, disarm, status, code] of [
    ['組み立ての時間切れ', (pool) => { pool.buildTimeout = true; }, (pool) => { pool.buildTimeout = false; }, 504, 'task_timeout'],
    ['検査の時間切れ', (pool) => { pool.fault = 'timeout'; }, (pool) => { pool.fault = null; }, 422, 'not_exportable'],
    ['子の SIGKILL', (pool) => { pool.fault = 'selfkill'; }, (pool) => { pool.fault = null; }, 422, 'not_exportable'],
  ]) {
    await withApp({ fault: true }, async (app, pool) => {
      const { id, body, key } = await stagedRestate(app, 10);
      forceChild(app);
      arm(pool);
      const before = dump(app);
      const r = await save(app, id, { ...body, restate: key });
      assert.deepEqual([label, r.status, r.data.error?.code], [label, status, code], JSON.stringify(r.data).slice(0, 300));
      assert.equal(dump(app), before, label);
      assert.equal(count(app, 'mesh_versions'), 1, label);
      disarm(pool);
      forceChild(app);
      const ok = await save(app, id, { ...body, restate: key });
      assert.deepEqual([label, ok.status, ok.data.version?.seq], [label, 201, 2], JSON.stringify(ok.data).slice(0, 300));
    });
  }
});

test('7 同じキーの restate を 2 本、size 2 の子で並行: 201 と 200 が 1 つずつ・版は N+1 の 1 件・組み立ては 1 回に合流', { timeout: 120_000 }, async () => {
  // 守るもの: 並行する再保存でも版を二重に積まない
  await withApp({}, async (app, pool) => {
    const { id, body, key } = await stagedRestate(app, 11);
    forceChild(app);
    pool.calls.length = 0;
    const rs = await Promise.all([save(app, id, { ...body, restate: key }), save(app, id, { ...body, restate: key })]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 201], rs.map((r) => JSON.stringify(r.data).slice(0, 200)).join());
    assert.equal(rs[0].data.version.id, rs[1].data.version.id);
    assert.deepEqual(app.db.prepare('SELECT seq FROM mesh_versions ORDER BY seq').all().map((r) => r.seq), [1, 2]);
    assert.equal(countOf(pool, 'asset.build'), 1);
  });
});
