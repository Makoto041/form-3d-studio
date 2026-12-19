// 自由造形の HTTP 経路をタスクのプール（実際の子プロセス）に通す（B2-2）。プールなしの経路と同じ応答になること、
// 時間切れ・ヒープ超過・待ち行列あふれ・壊れた元ファイルが決まった応答になりサーバーが続けて応答すること、子が残らないことを確かめる。
// 鍵・外部通信なし。メモリを使うので、このファイルのテストは順に走らせる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { startTestApp } from './helpers.js';
import { loadConfig } from '../server/config.js';
import { assetToken } from '../server/gen/token.js';
import { createDevTaskPool as createTaskPool } from './task-dev-pool.js';
import { AppError } from '../server/errors.js';
import { defineProvider } from '../shared/gen/providers.js';
import { toGlb } from '../shared/geometry/export.js';
import { blobMesh } from '../server/gen/mock.js';

const key = (n) => `gen-tasks-key-${String(n).padStart(4, '0')}`;
const SECRET_PROMPT = '秘密の指示文ZZZ';
const childrenOf = () => spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);

/** 自由造形の方式を模した偽物（無料。bytes をそのまま返す）。 */
function fakeFree(bytes) {
  return {
    descriptor: defineProvider({ id: 'fake-free', tier: 'creative', label: '無料（偽物）', output: 'mesh', accepts: { text: true, image: false }, paid: false, costUsd: 0, available: true, sendsDataOut: false }),
    async generate() { return { bytes, model: 'fake-model-1' }; },
  };
}
const glb = (seed = 3, shape) => new Uint8Array(toGlb(blobMesh(seed, shape)));

/** 格子に区切った直方体（a × b × c 区画）の STL。skipTop で上面を抜く（開いた形）。 */
function boxStl(a, b, c, { skipTop = false } = {}) {
  const tris = [];
  const dims = { x: a, y: b, z: c };
  const faces = [['z', 0, 'y', 'x'], ['z', c, 'x', 'y'], ['x', 0, 'z', 'y'], ['x', a, 'y', 'z'], ['y', 0, 'x', 'z'], ['y', b, 'z', 'x']];
  faces.forEach(([fixed, at, du, dv], index) => {
    if (skipTop && index === 1) return;
    const p = (i, j) => ({ [fixed]: at * 0.1, [du]: i * 0.1, [dv]: j * 0.1 });
    for (let i = 0; i < dims[du]; i++) {
      for (let j = 0; j < dims[dv]; j++) {
        const q = [p(i, j), p(i + 1, j), p(i + 1, j + 1), p(i, j + 1)].map((o) => [o.x, o.y, o.z]);
        tris.push([q[0], q[1], q[2]], [q[0], q[2], q[3]]);
      }
    }
  });
  const buf = new Uint8Array(84 + 50 * tris.length);
  const view = new DataView(buf.buffer);
  view.setUint32(80, tris.length, true);
  tris.forEach((t, i) => t.forEach((pt, k) => pt.forEach((cc, j) => view.setFloat32(84 + i * 50 + 12 + k * 12 + j * 4, cc, true))));
  return buf;
}

/** プールの呼び出しを記録し、必要なら件ごとに timeoutMs を差し替える（試験の注入。製品の設定は変えない）。 */
function spyPool(pool, { timeoutFor } = {}) {
  const calls = [];
  return {
    calls,
    run: (task, input) => {
      calls.push(task);
      const timeoutMs = timeoutFor?.(calls.length);
      return pool.run(task, input, timeoutMs === undefined ? {} : { timeoutMs });
    },
    close: () => pool.close(),
  };
}

async function create(app, { provider = 'mock-creative', n = 1, prompt = '猫の置物', approval } = {}) {
  const r = await app.call('POST', '/api/gen/jobs', { prompt, providerId: provider, idempotencyKey: key(n), ...(approval ? { approval } : {}) });
  return r;
}
const withoutId = (data) => { const { id, ...rest } = data; return rest; };

test('プールあり（実際の子）となし: 生成 → GET → PUT → preview → STL / GLB が、状態コード・本文・バイト列まで同じ', { timeout: 180_000 }, async () => {
  const pool = createTaskPool(); // 製品と同じ既定（256MB・30 秒・16）
  const local = await startTestApp();
  const piped = await startTestApp({ tasks: pool });
  try {
    const a = await create(local);
    const b = await create(piped);
    assert.deepEqual([a.status, b.status], [201, 201]);
    assert.deepEqual([a.data.asset.steps, a.data.asset.report, a.data.asset.asset.operations], [b.data.asset.steps, b.data.asset.report, b.data.asset.asset.operations]);
    assert.equal(a.data.asset.asset.original.sha256, b.data.asset.asset.original.sha256);
    assert.deepEqual(a.data.asset.asset.original, b.data.asset.asset.original);
    assert.equal(a.data.job.note, b.data.job.note);
    const ids = [a.data.job.assetId, b.data.job.assetId];
    const both = async (method, path, body) => {
      const [x, y] = await Promise.all([local.call(method, path(ids[0]), body), piped.call(method, path(ids[1]), body)].map((p) => p));
      return [x, y];
    };

    // 大きさ未指定は書き出せない（422）
    for (const ext of ['stl', 'glb']) {
      const [x, y] = await both('GET', (id) => `/api/gen/assets/${id}/model.${ext}`);
      assert.deepEqual([x.status, y.status], [422, 422]);
      assert.deepEqual(x.data, y.data);
      assert.equal(y.data.error.code, 'not_exportable');
    }
    // 不正な操作は 400（検証）、成立しない操作も 400（閉じた形に穴あけは成立するので、形に当たらない穴）
    for (const operations of [[{ op: 'exec' }], [{ op: 'drill', axis: 'z', at: [500, 500], diameter: 3 }]]) {
      const [x, y] = await both('PUT', (id) => `/api/gen/assets/${id}/operations`, { operations });
      assert.equal(x.status, 400);
      assert.deepEqual([y.status, y.data], [x.status, x.data]);
    }
    // 大きさ → 書き出せる
    const ops = { operations: [{ op: 'orient', up: '+y' }, { op: 'scale', axis: 'z', to: 90 }, { op: 'flatten', depth: 2 }] };
    const [px, py] = await both('PUT', (id) => `/api/gen/assets/${id}/operations`, ops);
    assert.deepEqual([px.status, py.status], [200, 200]);
    assert.deepEqual([px.data.asset.steps, px.data.asset.report], [py.data.asset.steps, py.data.asset.report]);
    assert.equal(py.data.asset.report.exportable, true);
    const [gx, gy] = await both('GET', (id) => `/api/gen/assets/${id}`);
    assert.deepEqual([gx.status, gy.status], [200, 200]);
    assert.deepEqual([gx.data.asset.steps, gx.data.asset.report], [gy.data.asset.steps, gy.data.asset.report]);
    // キャッシュを捨てて、子から組み立て直させる（PUT の結果の持ち越しではない経路）
    piped.jobs.builds.clear();
    const [vx, vy] = await both('GET', (id) => `/api/gen/assets/${id}/preview`);
    assert.deepEqual([vx.status, vy.status], [200, 200]);
    assert.deepEqual(withoutId(vx.data), withoutId(vy.data));
    for (const ext of ['stl', 'glb']) {
      piped.jobs.builds.clear();
      const [x, y] = await both('GET', (id) => `/api/gen/assets/${id}/model.${ext}`);
      assert.deepEqual([x.status, y.status], [200, 200]);
      assert.deepEqual(x.headers.get('content-type'), y.headers.get('content-type'));
      assert.deepEqual(x.headers.get('content-disposition'), y.headers.get('content-disposition'));
      assert.ok(Buffer.isBuffer(y.data) && y.data.length > 100);
      assert.ok(Buffer.compare(x.data, y.data) === 0, `${ext} のバイト列が同じ`);
    }
    // 存在しない資産は、プールの有無に関わらず 404
    const missing = '00000000-0000-4000-8000-000000000000';
    assert.deepEqual([(await piped.call('GET', `/api/gen/assets/${missing}/model.stl`)).status, (await piped.call('GET', `/api/gen/assets/${missing}/preview`)).status], [404, 404]);
  } finally {
    await local.close();
    await piped.close();
    await pool.close();
  }
  assert.deepEqual(childrenOf(), [], 'close の後に子が残らない');
});

test('閉じていない形（上面の無い立方体）: 大きさを合わせても書き出しは 422（プールありでも）。preview は 200 で exportable: false', { timeout: 120_000 }, async () => {
  const pool = createTaskPool();
  const app = await startTestApp({ tasks: pool, genProviders: [fakeFree(boxStl(5, 5, 5, { skipTop: true }))] });
  try {
    const created = await create(app, { provider: 'fake-free' });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const id = created.data.job.assetId;
    assert.equal((await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'longest', to: 50 }] })).status, 200);
    const view = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([view.status, view.data.exportable, view.data.report.blocking.includes('open')], [200, false, true]);
    const stl = await app.call('GET', `/api/gen/assets/${id}/model.stl`);
    assert.deepEqual([stl.status, stl.data.error.code], [422, 'not_exportable']);
    // 閉じていない形への穴あけは、適用できないので 400（保存しない）
    const drill = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'longest', to: 50 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 1 }] });
    assert.equal(drill.status, 400);
  } finally { await app.close(); await pool.close(); }
});

test('時間切れ: 504 task_timeout。そのあともサーバーは応答し続け、次の件は通る。入力の中身は応答に出ない', { timeout: 120_000 }, async () => {
  const pool = createTaskPool();
  // 印を立てた 1 件だけ 1ms（子の起動にも足りない = 時間内に終わらない処理の代わり）。製品の既定の制限時間は変えない。
  let slowNext = false;
  const spy = spyPool(pool, { timeoutFor: () => { const slow = slowNext; slowNext = false; return slow ? 1 : undefined; } });
  const app = await startTestApp({ tasks: spy });
  try {
    const created = await create(app, { prompt: SECRET_PROMPT });
    assert.equal(created.status, 201);
    const id = created.data.job.assetId;
    app.jobs.builds.clear();
    slowNext = true;
    const slow = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([slow.status, slow.data.error.code], [504, 'task_timeout']);
    const text = JSON.stringify(slow.data);
    assert.ok(!text.includes(SECRET_PROMPT) && !/\/(home|tmp|usr)\//.test(text) && !/Error|at /.test(text), text);
    assert.equal((await app.call('GET', '/api/health')).status, 200);
    assert.equal(app.jobs.pending.size, 0, '失敗はキャッシュしない');
    // 画面が自動で送る preview・同期の GET は、いまの状態（同じ失敗）を返すだけで、失敗した組み立てをやり直さない（子を呼ばない）
    const calls = spy.calls.length;
    for (const path of ['/preview', '']) {
      const again = await app.call('GET', `/api/gen/assets/${id}${path}`);
      assert.deepEqual([again.status, again.data.error.code], [504, 'task_timeout'], `自動の読み取り ${path}`);
    }
    assert.equal(spy.calls.length, calls, '自動の読み取りでは子を呼ばない');
    // 利用者が開き直す（?recheck=1）と、組み立てをやり直す。次の件は新しい子で通る
    const reopened = await app.call('GET', `/api/gen/assets/${id}?recheck=1`);
    assert.equal(reopened.status, 200);
    assert.ok(spy.calls.length > calls);
    const next = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.equal(next.status, 200);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 422); // 大きさ未指定
  } finally { await app.close(); await pool.close(); }
});

test('ヒープ超過: 取り込みなら生成ジョブが failed（task_out_of_memory）、組み立て・書き出しなら 500 task_out_of_memory。続けて応答する（小さな上限は試験で注入。製品の既定は 256MB のまま）', { timeout: 120_000 }, async () => {
  assert.equal(loadConfig({}).tasks.maxOldGenerationSizeMb, 256);
  const big = glb(5, { around: 200, stacks: 150 });
  const small = createTaskPool({ maxOldGenerationSizeMb: 24, timeoutMs: 60000 });
  const normal = createTaskPool();
  const app = await startTestApp({ tasks: small, genProviders: [fakeFree(big)] });
  try {
    // 取り込み（asset.ingest）: 24MB では読み切れない形。ジョブは失敗で終わり、保存しない。
    const failed = await create(app, { provider: 'fake-free', prompt: SECRET_PROMPT });
    assert.deepEqual([failed.status, failed.data.job.status, failed.data.job.error.code, failed.data.job.assetId], [201, 'failed', 'task_out_of_memory', null]);
    assert.match(failed.data.job.error.message, /大きすぎる.*面の数を減らす/);
    assert.ok(!JSON.stringify(failed.data).includes(SECRET_PROMPT.repeat(2)));
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM mesh_assets').get().n, 0);

    // 通常のプールで作り、小さな上限のプールで組み立て・書き出し（asset.build / asset.export）
    app.jobs.tasks = normal;
    const ok = await create(app, { n: 2, provider: 'fake-free' });
    assert.equal(ok.status, 201, JSON.stringify(ok.data).slice(0, 300));
    const id = ok.data.job.assetId;
    assert.equal((await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] })).status, 200);
    app.jobs.tasks = small;
    app.jobs.builds.clear();
    for (const path of ['', '/preview', '/model.stl']) {
      const r = await app.call('GET', `/api/gen/assets/${id}${path}`);
      assert.deepEqual([r.status, r.data.error?.code], [500, 'task_out_of_memory'], path);
      assert.match(r.data.error.message, /大きすぎる.*面の数を減らす/);
    }
    app.jobs.builds.clear();
    const put = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 80 }] });
    assert.deepEqual([put.status, put.data.error.code], [500, 'task_out_of_memory']);
    assert.equal(app.db.prepare('SELECT doc_json FROM mesh_assets WHERE id = ?').get(id).doc_json.includes('"to":80'), false, '失敗した置き換えは保存しない');
    assert.equal((await app.call('GET', '/api/health')).status, 200);
    app.jobs.tasks = normal; // 続けて通る
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200);
  } finally { await app.close(); await small.close(); await normal.close(); }
});

test('待ち行列あふれ: 503 task_busy（size 1・maxQueue 0 で、実行中に来た件は待たせない）', { timeout: 120_000 }, async () => {
  const pool = createTaskPool({ size: 1, maxQueue: 0 });
  const spy = spyPool(pool);
  const app = await startTestApp({ tasks: spy });
  try {
    const created = await create(app);
    const id = created.data.job.assetId;
    assert.equal((await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] })).status, 200);
    // 別々の件（キャッシュなし・書き出し）を同時に 2 件: 1 件は子で実行、もう 1 件は即 503
    app.jobs.builds.clear();
    const rs = await Promise.all([app.call('GET', `/api/gen/assets/${id}/model.stl`), app.call('GET', `/api/gen/assets/${id}/model.glb`)]);
    const codes = rs.map((r) => r.status).sort();
    assert.deepEqual(codes, [200, 503]);
    const busy = rs.find((r) => r.status === 503);
    assert.equal(busy.data.error.code, 'task_busy');
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200); // そのあとは通る
  } finally { await app.close(); await pool.close(); }
});

test('元ファイルの sha256 が合わない: 子を呼ばずにエラー（GET・書き出しは 500 asset_broken、PUT は 400）', { timeout: 120_000 }, async () => {
  const pool = createTaskPool();
  const spy = spyPool(pool);
  const app = await startTestApp({ tasks: spy });
  try {
    const created = await create(app);
    const { assetId } = created.data.job;
    const sha = created.data.asset.asset.original.sha256;
    assert.deepEqual(spy.calls, ['asset.ingest', 'asset.build', 'mesh.selfIntersections']); // 取り込みと、最初の表示（組み立てと自己交差の検査）
    const other = glb(9);
    assert.notEqual(createHash('sha256').update(other).digest('hex'), sha);
    app.db.prepare('UPDATE mesh_originals SET data = ? WHERE sha256 = ?').run(other, sha);
    app.jobs.builds.clear();
    const before = spy.calls.length;
    const get = await app.call('GET', `/api/gen/assets/${assetId}`);
    assert.deepEqual([get.status, get.data.error.code], [500, 'asset_broken']);
    const stl = await app.call('GET', `/api/gen/assets/${assetId}/model.stl`);
    assert.deepEqual([stl.status, stl.data.error.code], [500, 'asset_broken']);
    const put = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] });
    assert.equal(put.status, 400);
    assert.equal(spy.calls.length, before, '子は呼ばれていない');
    // 元ファイルが保存されていない・大きすぎる場合も子へは送らない
    app.db.exec('PRAGMA foreign_keys = OFF');
    app.db.prepare('DELETE FROM mesh_originals WHERE sha256 = ?').run(sha);
    assert.equal((await app.call('GET', `/api/gen/assets/${assetId}`)).data.error.code, 'asset_broken');
    assert.equal(spy.calls.length, before);
  } finally { await app.close(); await pool.close(); }
});

test('同じキーの同時要求: 子の実行は 1 回で、全員が同じ結果を受け取る。失敗はキャッシュしない', { timeout: 120_000 }, async () => {
  const pool = createTaskPool();
  let slowNext = false;
  const spy = spyPool(pool, { timeoutFor: () => { const slow = slowNext; slowNext = false; return slow ? 1 : undefined; } });
  const app = await startTestApp({ tasks: spy });
  const count = (task) => spy.calls.filter((t) => t === task).length;
  try {
    const created = await create(app);
    const id = created.data.job.assetId;
    app.jobs.builds.clear();
    slowNext = true;
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/preview`)).status, 504);
    const before = count('asset.build');
    // 失敗のあとのやり直しは、利用者の明示的な操作（開き直す ?recheck=1）。同時の 4 件でも子の実行は 1 回
    const rs = await Promise.all([1, 2, 3, 4].map(() => app.call('GET', `/api/gen/assets/${id}?recheck=1`)));
    assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join());
    assert.equal(count('asset.build') - before, 1, '失敗のあとの組み立ても、同時の 4 件で子の実行は 1 回');
    assert.ok(rs.every((r) => JSON.stringify(r.data) === JSON.stringify(rs[0].data)));
    assert.equal(app.jobs.pending.size, 0);
    const previews = await Promise.all([1, 2].map(() => app.call('GET', `/api/gen/assets/${id}/preview`)));
    assert.ok(previews.every((r) => r.status === 200 && JSON.stringify(withoutId(r.data)) === JSON.stringify(withoutId(previews[0].data))));
    assert.equal(count('asset.build') - before, 1, '続く preview は持っておいた結果を使う');
    // 書き出しも同じ
    assert.equal((await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] })).status, 200);
    const exportsBefore = count('asset.export');
    const es = await Promise.all([1, 2, 3].map(() => app.call('GET', `/api/gen/assets/${id}/model.stl`)));
    assert.ok(es.every((r) => r.status === 200 && Buffer.compare(r.data, es[0].data) === 0));
    assert.equal(count('asset.export') - exportsBefore, 1);
  } finally { await app.close(); await pool.close(); }
});

test('同じ資産への操作の置き換えは直列: 先の件が重くても、最後に保存されるのは後の件（直列化を外すと落ちる）', { timeout: 120_000 }, async () => {
  const pool = createTaskPool({ size: 2 }); // 2 件が同時に走れる
  // 先の件（to: 60）の組み立てだけ遅らせる包み。直列でなければ、軽い後の件が先に保存を終え、重い先の件が最後に上書きする。
  const slowFirst = {
    run: async (task, input) => {
      if (task === 'asset.build' && input.asset.operations.some((o) => o.to === 60)) await new Promise((resolve) => setTimeout(resolve, 1500));
      return pool.run(task, input);
    },
    close: () => pool.close(),
  };
  const app = await startTestApp({ tasks: slowFirst });
  try {
    const created = await create(app);
    const id = created.data.job.assetId;
    const put = (to, baseToken) => app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to }], baseToken });
    const original = JSON.parse(app.db.prepare('SELECT doc_json FROM mesh_assets WHERE id = ?').get(id).doc_json);
    const base0 = assetToken(original);
    // 後の件は「先の件が保存された版」から続ける（baseToken は必須。直列なら、番が来たときその版になっている）
    const base1 = assetToken({ ...original, operations: [{ op: 'scale', axis: 'z', to: 60 }] });
    const first = put(60, base0);
    await new Promise((resolve) => setTimeout(resolve, 50)); // 先の件が先に始まっている
    const [a, b] = await Promise.all([first, put(70, base1)]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.ok(Date.parse(a.data.asset.updatedAt) <= Date.parse(b.data.asset.updatedAt));
    const saved = await app.call('GET', `/api/gen/assets/${id}`);
    assert.deepEqual(saved.data.asset.asset.operations, b.data.asset.asset.operations, '後の件が最後に保存される');
    assert.equal(saved.data.asset.asset.operations[0].to, 70);
    assert.equal(saved.data.asset.report.metrics.dimensions[2], 70);
  } finally { await app.close(); await pool.close(); }
});

test('書き出しの重複まとめ: 元ファイルと操作が同じで名前の違う 2 つの資産を同時に GLB 書き出ししても、それぞれ自分の名前が入る（プールなしとバイト列が一致）', { timeout: 120_000 }, async () => {
  const bytes = glb(3);
  const pool = createTaskPool();
  const local = await startTestApp({ genProviders: [fakeFree(bytes)] });
  const piped = await startTestApp({ tasks: pool, genProviders: [fakeFree(bytes)] });
  const nodeName = (buf) => JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString('utf8')).nodes[0].name;
  try {
    const names = ['りんごの置物', 'みかんの置物'];
    const out = {};
    for (const [label, app] of [['local', local], ['piped', piped]]) {
      const ids = [];
      for (const [i, prompt] of names.entries()) {
        const made = await create(app, { provider: 'fake-free', n: i + 1, prompt });
        assert.equal(made.status, 201);
        ids.push(made.data.job.assetId);
        assert.equal((await app.call('PUT', `/api/gen/assets/${ids[i]}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] })).status, 200);
      }
      app.jobs.builds.clear();
      const rs = await Promise.all(ids.map((id) => app.call('GET', `/api/gen/assets/${id}/model.glb`)));
      assert.deepEqual(rs.map((r) => r.status), [200, 200], label);
      assert.deepEqual(rs.map((r) => nodeName(r.data)), names, `${label}: 中身の名前がそれぞれ自分のもの`);
      out[label] = rs.map((r) => r.data);
    }
    assert.ok(out.local.every((buf, i) => Buffer.compare(buf, out.piped[i]) === 0), 'プールなしとバイト列が一致');
  } finally { await local.close(); await piped.close(); await pool.close(); }
});

/** 取り込み（asset.ingest）だけ、先頭の count 回を code で失敗させる偽のプール（残りは本物へ渡す）。呼び出しを数える。 */
function flakyIngest(pool, { code, count }) {
  const state = { ingests: 0 };
  return {
    state,
    run: async (task, input) => {
      if (task === 'asset.ingest' && ++state.ingests <= count) throw new AppError(503, code, '内部の文言');
      return pool.run(task, input);
    },
    close: () => pool.close(),
  };
}
function countingFree(bytes) {
  const provider = fakeFree(bytes);
  const state = { calls: 0 };
  return { state, provider: { descriptor: provider.descriptor, async generate(...args) { state.calls++; return provider.generate(...args); } } };
}

test('取り込みの再試行: 処理の開始前に断られたと分かる task_busy だけ 1 回だけ再試行し、プロバイダーは 1 回・費用の記録は 1 回のまま succeeded', { timeout: 120_000 }, async () => {
  const pool = createTaskPool();
  try {
    for (const code of ['task_busy']) {
      const flaky = flakyIngest(pool, { code, count: 1 });
      const counted = countingFree(glb(3));
      const app = await startTestApp({ tasks: flaky, genProviders: [counted.provider] });
      try {
        const r = await create(app, { provider: 'fake-free' });
        assert.deepEqual([r.status, r.data.job.status, r.data.job.error], [201, 'succeeded', null], code);
        assert.deepEqual([flaky.state.ingests, counted.state.calls, app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n], [2, 1, 1], code);
      } finally { await app.close(); }
    }
  } finally { await pool.close(); }
});

test('取り込みの再試行: 2 回とも失敗なら failed（task_*）で ingest は 2 回まで。開始後に起きうる失敗（task_crashed・task_timeout・task_out_of_memory・task_failed・原因不明）と task_unlimited・task_closed は再試行しない', { timeout: 120_000 }, async () => {
  const pool = createTaskPool();
  try {
    for (const [code, ingests] of [['task_busy', 2], ['task_crashed', 1], ['task_timeout', 1], ['task_out_of_memory', 1], ['task_failed', 1], ['task_unlimited', 1], ['task_closed', 1]]) {
      const flaky = flakyIngest(pool, { code, count: 99 });
      const counted = countingFree(glb(3));
      const app = await startTestApp({ tasks: flaky, genProviders: [counted.provider] });
      try {
        const r = await create(app, { provider: 'fake-free', prompt: SECRET_PROMPT });
        assert.deepEqual([r.status, r.data.job.status, r.data.job.error.code, r.data.job.assetId], [201, 'failed', code === 'task_failed' ? 'task_failed' : code, null], code);
        assert.deepEqual([flaky.state.ingests, counted.state.calls, app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n], [ingests, 1, 1], code);
        assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM mesh_assets').get().n, 0);
      } finally { await app.close(); }
    }
  } finally { await pool.close(); }
});

test('子の取り込み結果が不正でも、ジョブは running のまま残らない: 500 のあと、同じキーの再送は failed（internal）を返す。費用は二重に記録しない', { timeout: 60_000 }, async () => {
  const bad = { run: async (task) => { if (task === 'asset.ingest') return { ok: 'yes' }; throw new Error('unexpected'); } };
  const app = await startTestApp({ tasks: bad });
  try {
    const first = await create(app);
    assert.equal(first.status, 500);
    const again = await create(app);
    assert.deepEqual([again.status, again.data.replayed, again.data.job.status, again.data.job.error.code], [200, true, 'failed', 'internal']);
    assert.equal(again.data.job.assetId, null);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 1);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM mesh_assets').get().n, 0);
    // 次の依頼（別のキー）も受け付ける（実行中の印が残らない）
    assert.notEqual((await create(app, { n: 2 })).status, 429);
  } finally { await app.close(); }
});

test('プールが使えないとき（task_unlimited）は、同じプロセスへ黙って切り替えず 503 を返す。生成ジョブは task_* で failed になる', { timeout: 60_000 }, async () => {
  const dead = { run: async () => { throw new AppError(503, 'task_unlimited', '内部の文言 /secret/path'); } };
  const app = await startTestApp({ tasks: dead });
  try {
    const created = await create(app, { prompt: SECRET_PROMPT });
    assert.equal(created.status, 201);
    assert.deepEqual([created.data.job.status, created.data.job.error.code, created.data.job.assetId], ['failed', 'task_unlimited', null]);
    assert.ok(!JSON.stringify(created.data).includes('/secret/path'));
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM mesh_assets').get().n, 0, '保存していない');
    // 予算・記録の契約は変えない: 無料の方式の記録は 1 件
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM usage").get().n, 1);
  } finally { await app.close(); }
});

test('プールのエラーの対応: 状態コードと固定の文（入力・例外の文・パスを出さない）', async () => {
  const cases = [['task_busy', 503], ['task_timeout', 504], ['task_out_of_memory', 500], ['task_unlimited', 503], ['task_crashed', 500], ['task_failed', 500], ['unknown_task', 500], ['task_bad_input', 500]];
  const { taskHttpError } = await import('../server/gen/tasks.js');
  for (const [code, status] of cases) {
    const mapped = taskHttpError(new AppError(400, code, '/etc/passwd 秘密'));
    assert.equal(mapped.status, status, code);
    assert.equal(mapped.code, code === 'unknown_task' || code === 'task_bad_input' ? 'task_failed' : code);
    assert.ok(!mapped.message.includes('/etc') && !mapped.message.includes('秘密'));
  }
  assert.match(taskHttpError(new AppError(500, 'task_out_of_memory', 'x')).message, /大きすぎる.*面の数を減らす/);
  const other = new Error('x');
  assert.equal(taskHttpError(other), other, 'プールのエラーでないものはそのまま');
});

// ---------------------------------------------------------------- 取り込み上限の境界（異常入力。HTTP → 実際の子）
// 上限は shared/mesh/formats.js の MESH_LIMITS（受信量 32 MiB・面 40 万）。プロバイダーの出力が上限ちょうどなら次の検査へ進み（成功）、
// 1 つ超えたら固定の invalid_output で拒否する。拒否では資産・元ファイル・作品の版が 1 件も増えず、書き出せるものも無い。

const MIB32 = 32 * 1024 * 1024;
const MAX_TRIANGLES = 400_000;
const countsOf = (app) => Object.fromEntries(['mesh_originals', 'mesh_assets', 'mesh_versions', 'versions', 'works'].map((t) => [t, app.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));

/** 面がちょうど 40 万の閉じた直方体 STL（4 × (100×100 + 100×450 + 100×450) = 400,000）。extra で面を足すと、ヘッダーの数もファイルの大きさも合ったまま上限を超える。 */
function stlWithTriangles(extra = 0) {
  const base = boxStl(100, 100, 450);
  const n = (base.byteLength - 84) / 50 + extra;
  const out = new Uint8Array(84 + 50 * n);
  out.set(base);
  const view = new DataView(out.buffer);
  view.setUint32(80, n, true);
  for (let i = 0; i < extra; i++) [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((c, j) => view.setFloat32(84 + (n - extra + i) * 50 + 12 + j * 4, c + i * 2, true)); // 退化しない小さな三角形
  return out;
}
/** ちょうど size バイトの OBJ（閉じた立方体 + 末尾の空白で埋める）。 */
function objOfSize(size) {
  const cube = 'v 0 0 0\nv 10 0 0\nv 10 10 0\nv 0 10 0\nv 0 0 10\nv 10 0 10\nv 10 10 10\nv 0 10 10\n'
    + 'f 1 3 2\nf 1 4 3\nf 5 6 7\nf 5 7 8\nf 1 2 6\nf 1 6 5\nf 2 3 7\nf 2 7 6\nf 3 4 8\nf 3 8 7\nf 4 1 5\nf 4 5 8\n';
  const out = new Uint8Array(size).fill(0x20);
  out.set(new TextEncoder().encode(cube));
  out[size - 1] = 0x0a;
  return out;
}

for (const [label, bytes, accepted] of [
  ['受信量 32 MiB ちょうど（空白で埋めた軽いデータ。子へ送って取り込む）', () => objOfSize(MIB32), true],
  ['受信量 32 MiB + 1 バイト（親が子へ送る前に断る。子は使わない）', () => objOfSize(MIB32 + 1), false],
  ['面 40 万ちょうど', () => stlWithTriangles(0), true],
  ['面 40 万 + 1', () => stlWithTriangles(1), false],
]) {
  const viaChild = !label.includes('子へ送る前に断る'); // 32 MiB + 1 は親（server/gen/jobs.js の #ingest）で断るので、子を通らない
  test(`取り込み上限の境界（HTTP${viaChild ? '・実際の子' : '・親で断る'}）: ${label}は${accepted ? '受理（succeeded・資産が 1 件）' : '固定の invalid_output で拒否（資産・元ファイル・版は増えない・出力なし）'}`, { timeout: 120_000 }, async () => {
    const input = bytes();
    if (label.includes('受信量')) assert.equal(input.byteLength, accepted ? MIB32 : MIB32 + 1);
    else assert.equal((input.byteLength - 84) / 50, accepted ? MAX_TRIANGLES : MAX_TRIANGLES + 1);
    const pool = createTaskPool();
    const app = await startTestApp({ tasks: pool, genProviders: [fakeFree(input)] });
    try {
      const before = countsOf(app);
      // 所要時間は判定しない（40 万面の取り込みは手元で約 10 秒。遅い環境での上限は製品のタスクの時間切れが決め、そのときは下の判定で落ちる）
      const r = await create(app, { provider: 'fake-free' });
      assert.equal(r.status, 201);
      const after = countsOf(app);
      if (accepted) {
        assert.deepEqual([r.data.job.status, r.data.job.error, typeof r.data.job.assetId], ['succeeded', null, 'string']);
        assert.equal(after.mesh_assets, before.mesh_assets + 1);
      } else {
        assert.equal(r.data.job.status, 'failed');
        assert.equal(r.data.job.error.code, 'invalid_output');
        assert.ok(!r.data.job.assetId);
        assert.match(r.data.job.error.message, label.includes('受信量') ? /^生成結果を読み込めませんでした（データが大きすぎます（上限 32MB）/ : /^生成結果を読み込めませんでした（三角形が多すぎます（上限 400,000）/);
        assert.deepEqual(after, before, 'DB の資産・元ファイル・作品・版は不変');
        assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs WHERE status = ?').get('succeeded').n, 0);
        const list = await app.call('GET', '/api/gen/assets');
        assert.equal(list.status, 200);
        assert.deepEqual(list.data.assets, [], '一覧にも出ない');
      }
    } finally { await app.close(); await pool.close(); }
  });
}
