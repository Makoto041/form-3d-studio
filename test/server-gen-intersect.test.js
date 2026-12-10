// 自由造形の資産の自己交差の検査（server/gen/jobs.js の組み立て → レポート → 書き出しの関門）。
// 偽の生成（有料の方式を模した偽物。実際の通信はしない）で貫通する 2 つの立方体を返し、書き出しが 422 になることを確かめる。
// 小さな上限は GenJobs の selfIntersect に注入する（製品の既定値は変えない）。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { startTestApp } from './helpers.js';
import { AppError } from '../server/errors.js';
import { defineProvider } from '../shared/gen/providers.js';
import { parseMesh } from '../shared/mesh/formats.js';
import { checkMesh } from '../shared/mesh/check.js';
import { SELF_INTERSECT_MAX_TRIANGLES, selfIntersections } from '../shared/mesh/intersect.js';
import { createGenApi } from '../server/gen/api.js';
import { SELF_INTERSECT_CACHE_ENTRIES } from '../server/gen/jobs.js';

const key = (n) => `test-key-${String(n).padStart(4, '0')}`;
const ALL_UNVERIFIED = ['自己交差', '肉厚', '内部に隠れた面', '印刷できるかどうか'];

/** 立方体（最小の角 o、1 辺 s）を並べた OBJ。頂点は立方体ごとに別（番号を共有しない）。 */
function cubesObj(...cubes) {
  const lines = [];
  cubes.forEach(([o, s], n) => {
    for (const p of [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]]) lines.push(`v ${p.map((x, k) => o[k] + s * x).join(' ')}`);
    for (const t of [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]]) lines.push(`f ${t.map((i) => 8 * n + i + 1).join(' ')}`);
  });
  return new TextEncoder().encode(lines.join('\n'));
}
/** 有料の方式を模した偽物（test/server-gen.test.js と同じ作り方）。決まったバイト列を返す。 */
function fakePaid(bytes) {
  return {
    descriptor: defineProvider({ id: 'fake-paid', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, sendsDataOut: true }),
    async generate() { return { bytes, model: 'fake-model-1', costUsd: 0.1, license: 'test licence' }; },
  };
}
async function appWith(bytes, options = {}) {
  const app = await startTestApp({ genProviders: [fakePaid(bytes)], ...options });
  const created = await app.call('POST', '/api/gen/jobs', { prompt: '偽の形', providerId: 'fake-paid', idempotencyKey: key(1), approval: { providerId: 'fake-paid', maxUsd: 0.5 } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.job.status, 'succeeded');
  return { app, id: created.data.job.assetId, created };
}
/** 経路を HTTP を通さずに呼び、投げられた AppError を返す（HTTP の応答は code と message だけで、extra.blocking は載らないため）。 */
async function thrown(app, pathname) {
  const api = createGenApi({ jobs: app.jobs });
  try {
    await api({ method: 'GET', pathname, readJson: async () => ({}) });
  } catch (error) {
    assert.ok(error instanceof AppError, String(error));
    return error;
  }
  assert.fail(`${pathname} は例外を投げなかった`);
}
const SIZE = [{ op: 'scale', axis: 'longest', to: 60 }];

test('貫通する 2 つの立方体: 大きさを決めても STL / GLB は 422（blocking に self_intersection）。preview は 200 で exportable:false', async () => {
  const { app, id, created } = await appWith(cubesObj([[0, 0, 0], 2], [[1, 1, 1], 2]));
  try {
    // 生成直後（大きさ未指定）: 大きさ未指定と交差の両方
    const first = created.data.asset.report;
    assert.deepEqual([first.check.watertight, first.blocking], [true, ['unsized', 'self_intersection']]);
    assert.equal(first.selfIntersection.status, 'found');

    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
    assert.equal(sized.status, 200);
    const report = sized.data.asset.report;
    assert.deepEqual([report.level, report.exportable, report.blocking, report.check.watertight, report.solid], ['error', false, ['self_intersection'], true, true]);
    const issue = report.issues.find((entry) => entry.id === 'self_intersection');
    assert.deepEqual(Object.keys(issue), ['id', 'level', 'text']);
    assert.match(issue.text, /^面どうしが交差・接触しています（\d+ 組）/);
    assert.deepEqual(report.unverified, ALL_UNVERIFIED.slice(1));
    assert.ok(report.selfIntersection.count >= 4 && report.selfIntersection.pairs.length <= 100);
    // 保存したのは操作の一覧だけ（レポート・検査結果は DB に書かない）
    const row = app.db.prepare('SELECT doc_json FROM mesh_assets WHERE id = ?').get(id);
    assert.deepEqual(Object.keys(JSON.parse(row.doc_json)).sort(), ['color', 'format', 'material', 'name', 'operations', 'original', 'source', 'version']);
    assert.ok(!/selfIntersection|self_intersection/.test(row.doc_json));

    // GET（組み立てのキャッシュ）でも同じ判定
    assert.deepEqual((await app.call('GET', `/api/gen/assets/${id}`)).data.asset.report.blocking, ['self_intersection']);
    // preview: 形は見られる。report は従来の 3 項目のまま
    const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.equal(preview.status, 200);
    assert.deepEqual([preview.data.exportable, preview.data.sized, preview.data.report.level, preview.data.report.blocking], [false, true, 'error', ['self_intersection']]);
    assert.deepEqual(Object.keys(preview.data.report).sort(), ['blocking', 'level', 'unverified']);
    assert.deepEqual(preview.data.report.unverified, ALL_UNVERIFIED.slice(1));

    for (const kind of ['stl', 'glb']) {
      const response = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
      assert.deepEqual([response.status, response.data.error.code], [422, 'not_exportable'], kind);
      assert.ok(response.data.error.message.includes(issue.text), kind);
      const error = await thrown(app, `/api/gen/assets/${id}/model.${kind}`);
      assert.deepEqual([error.status, error.code, error.extra.blocking], [422, 'not_exportable', ['self_intersection']], kind);
    }
  } finally { await app.close(); }
});

test('交差の無い形（離れた 2 つの立方体・1 つの立方体）は従来どおり書き出せる。自己交差は未検証から外れる', async () => {
  for (const bytes of [cubesObj([[0, 0, 0], 2], [[5, 0, 0], 1]), cubesObj([[0, 0, 0], 2])]) {
    const { app, id } = await appWith(bytes);
    try {
      const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
      const report = sized.data.asset.report;
      assert.deepEqual([report.exportable, report.blocking, report.selfIntersection.status], [true, [], 'clear']);
      assert.deepEqual(report.unverified, ALL_UNVERIFIED.slice(1));
      assert.ok(!report.issues.some((issue) => issue.id.startsWith('self_intersection')));
      for (const kind of ['stl', 'glb']) {
        const response = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
        assert.equal(response.status, 200, kind);
        assert.equal(checkMesh(parseMesh(new Uint8Array(response.data)).mesh).watertight, true, kind);
      }
    } finally { await app.close(); }
  }
});

test('模擬の自由造形: 検査は clear。生成直後の未検証から「自己交差」が外れ、大きさを決めれば書き出せる（従来どおり）', async () => {
  const app = await startTestApp();
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(1) });
    const { report } = created.data.asset;
    assert.deepEqual([report.blocking, report.selfIntersection.status, report.unverified], [['unsized'], 'clear', ALL_UNVERIFIED.slice(1)]);
    const id = created.data.job.assetId;
    const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual(preview.data.report.unverified, ALL_UNVERIFIED.slice(1));
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] });
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200);
  } finally { await app.close(); }
});

test('小さな上限（workLimit を注入）: 打ち切りは書き出しを止めない。warn と未検証を出し、STL は 200', async () => {
  const app = await startTestApp({ selfIntersect: (mesh) => selfIntersections(mesh, { workLimit: 1000 }) });
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(1) });
    const id = created.data.job.assetId;
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] });
    const report = sized.data.asset.report;
    assert.deepEqual([report.level, report.exportable, report.blocking, report.selfIntersection.status], ['warn', true, [], 'limited']);
    const issue = report.issues.find((entry) => entry.id === 'self_intersection_unverified');
    assert.deepEqual([Object.keys(issue), issue.level], [['id', 'level', 'text'], 'warn']);
    assert.match(issue.text, /打ち切りました/);
    assert.deepEqual(report.unverified, ALL_UNVERIFIED);
    const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([preview.data.exportable, preview.data.report.level, preview.data.report.unverified], [true, 'warn', ALL_UNVERIFIED]);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.glb`)).status, 200);
  } finally { await app.close(); }

  // 交差する形でも、見つける前に打ち切れば limited（書き出しは止めない。未検証と明示する。本人の決定 2）
  const tight = await appWith(cubesObj([[0, 0, 0], 2], [[1, 1, 1], 2]), { selfIntersect: (mesh) => selfIntersections(mesh, { workLimit: 0 }) });
  try {
    const sized = await tight.app.call('PUT', `/api/gen/assets/${tight.id}/operations`, { operations: SIZE });
    assert.deepEqual([sized.data.asset.report.exportable, sized.data.asset.report.selfIntersection.status, sized.data.asset.report.unverified], [true, 'limited', ALL_UNVERIFIED]);
  } finally { await tight.app.close(); }
});

test('40 万面を超える形（上限を超える大きさを注入）: invalid は未検証で通す（warn。書き出しは止めない）', async () => {
  // 実物の 40 万面超えは、読み取りの上限（同じ 40 万面）のため加工で面が増えたときだけ起きる。ここでは検査器へ渡す面の数だけを
  // 上限＋1 にして（配列は疎。大きさの判定は配列を読む前）、本物の検査器の invalid（size）を経路に通す
  const oversize = (mesh) => selfIntersections({ v: mesh.v, f: Object.assign([], { length: SELF_INTERSECT_MAX_TRIANGLES + 1 }) });
  const { app, id } = await appWith(cubesObj([[0, 0, 0], 2]), { selfIntersect: oversize });
  try {
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
    const report = sized.data.asset.report;
    assert.deepEqual([report.level, report.exportable, report.blocking, report.selfIntersection.status, report.selfIntersection.reason], ['warn', true, [], 'invalid', { code: 'size' }]);
    assert.match(report.issues.find((entry) => entry.id === 'self_intersection_unverified').text, /400,000/);
    assert.deepEqual(report.unverified, ALL_UNVERIFIED);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200);
  } finally { await app.close(); }
});

test('検査器が想定外の例外を投げても、要求は失敗させず invalid（未検証）で通す。例外の結果は持っておかない', async () => {
  let calls = 0;
  const { app, id } = await appWith(cubesObj([[0, 0, 0], 2]), { selfIntersect: () => { calls += 1; throw new RangeError('boom /home/secret'); } });
  try {
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
    assert.equal(sized.status, 200);
    const report = sized.data.asset.report;
    assert.deepEqual([report.exportable, report.selfIntersection.status, report.selfIntersection.reason], [true, 'invalid', { code: 'error' }]);
    assert.ok(!JSON.stringify(sized.data).includes('boom'), '例外の文を返さない');
    assert.equal(app.jobs.intersections.size, 0);
    const before = calls;
    app.jobs.builds.clear();
    await app.call('GET', `/api/gen/assets/${id}`);
    assert.equal(calls, before + 1, '組み立て直せば調べ直す');
  } finally { await app.close(); }
});

test('検査の結果は同じ形（元の sha256 ＋ 操作）ごとに 1 回。表示・書き出し・操作の行き来でやり直さない。件数に上限がある', async () => {
  let calls = 0;
  const counting = (mesh) => { calls += 1; return selfIntersections(mesh); };
  const app = await startTestApp({ selfIntersect: counting });
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(1) });
    const id = created.data.job.assetId;
    assert.equal(calls, 1, '生成の応答（操作なし）で 1 回');
    const a = [{ op: 'scale', axis: 'z', to: 90 }];
    const b = [{ op: 'scale', axis: 'z', to: 80 }];
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: a });
    assert.equal(calls, 2);
    for (const path of ['', '/preview', '/model.stl', '/model.glb']) await app.call('GET', `/api/gen/assets/${id}${path}`);
    assert.equal(calls, 2, '保存のときの結果を、表示と書き出しが使う');
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: b });
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [] });
    assert.equal(calls, 3, '操作なしの形は検査済み');
    // 組み立て結果（2 件まで）から落ちても、検査の結果は残っている
    app.jobs.builds.clear();
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: a });
    await app.call('GET', `/api/gen/assets/${id}/model.stl`);
    assert.equal(calls, 3);
    // 件数の上限
    for (let n = 0; n < SELF_INTERSECT_CACHE_ENTRIES + 3; n++) {
      await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 20 + n }] });
    }
    assert.equal(app.jobs.intersections.size, SELF_INTERSECT_CACHE_ENTRIES);
    assert.equal(SELF_INTERSECT_CACHE_ENTRIES, 32);
  } finally { await app.close(); }
});

test('閉じていない形は検査しない（既存の問題で止まる）。「自己交差」は未検証に残り、selfIntersection は無い', async () => {
  let calls = 0;
  // 立方体の上面の 2 枚を除いた OBJ
  const text = new TextDecoder().decode(cubesObj([[0, 0, 0], 2])).split('\n').filter((line) => line !== 'f 5 6 7' && line !== 'f 5 7 8').join('\n');
  const { app, id } = await appWith(new TextEncoder().encode(text), { selfIntersect: (mesh) => { calls += 1; return selfIntersections(mesh); } });
  try {
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
    const report = sized.data.asset.report;
    assert.deepEqual([report.check.watertight, report.exportable, report.blocking.includes('open'), 'selfIntersection' in report], [false, false, true, false]);
    assert.deepEqual(report.unverified, ALL_UNVERIFIED);
    assert.equal(calls, 0);
  } finally { await app.close(); }
});

// 既知の制約（安全側の誤検出）: 形状カーネルの穴あけの結果に、ごく近い別番号の頂点と細い面ができることがあり、接触として数えられる。
// 不正な形を通すのではなく、書き出せる形を止める側の誤り。いまの挙動を固定する（カーネルの出力をまとめる変更をしたら、この期待を見直す）。
test('既知の制約: 模擬の形への穴あけの結果が、まれに接触と判定されて書き出せない（位置を変えると書き出せる）', async () => {
  const app = await startTestApp();
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '花瓶', providerId: 'mock-creative', idempotencyKey: key(90) });
    const id = created.data.job.assetId;
    const scale = { op: 'scale', axis: 'z', to: 90 };
    const hit = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [scale, { op: 'drill', axis: 'z', at: [-10, -5], diameter: 12 }] });
    const report = hit.data.asset.report;
    assert.deepEqual([report.blocking, report.solid, report.check.watertight, report.selfIntersection.status], [['self_intersection'], true, true, 'found']);
    assert.match(report.issues.find((issue) => issue.id === 'self_intersection').text, /位置や大きさを少し変えると解消することがあります。$/);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 422);
    const moved = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [scale, { op: 'drill', axis: 'z', at: [0, 0], diameter: 12 }] });
    assert.deepEqual([moved.data.asset.report.blocking, moved.data.asset.report.selfIntersection.status], [[], 'clear']);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200);
  } finally { await app.close(); }
});

test('時間（参考の実測。合否には使わない）: 模擬の形の生成〜保存での検査の追加の時間', async () => {
  let spent = 0;
  const timed = (mesh) => { const t = performance.now(); const r = selfIntersections(mesh); spent += performance.now() - t; return r; };
  const app = await startTestApp({ selfIntersect: timed });
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(1) });
    const triangles = created.data.asset.report.metrics.triangles;
    const first = spent;
    await app.call('PUT', `/api/gen/assets/${created.data.job.assetId}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] });
    console.log(`# 模擬の形（${triangles} 面）の自己交差の検査: 生成の応答 ${first.toFixed(1)}ms、大きさの変更 ${(spent - first).toFixed(1)}ms`);
  } finally { await app.close(); }
});
