// 自由造形の資産の自己交差の検査（server/gen/jobs.js の組み立て → レポート → 書き出しの関門）。
// 偽の生成（有料の方式を模した偽物。実際の通信はしない）で貫通する 2 つの立方体を返し、書き出しが 422 になることを確かめる。
// 検査できなかった形（invalid: 面数超え・検査器の例外）も 422、計算量の上限での打ち切り（limited）は書き出せる（2026-12-10 の決定）。
// 小さな上限・例外は、startTestApp の selfIntersect（試験の代役 inlineTasks のタスク mesh.selfIntersections を差し替える。
// jobs.js は子プロセスの経路のコードを通る）に注入する（製品の既定値は変えず、製品のコードに注入口は無い）。鍵・外部通信なし。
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
import { blockingText } from '../web/js/gen.js';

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

// 実物の 40 万面超えは、読み取りの上限（同じ 40 万面）のため加工で面が増えたときだけ起きる。ここでは検査器へ渡す面の数だけを
// 上限＋1 にして（配列は疎。大きさの判定は配列を読む前）、本物の検査器の invalid（size）を経路に通す（製品の上限は変えない）
const oversize = (mesh) => selfIntersections({ v: mesh.v, f: Object.assign([], { length: SELF_INTERSECT_MAX_TRIANGLES + 1 }) });
const throwing = () => { throw new RangeError('boom /home/secret'); };
const OPEN_CUBE = new TextEncoder().encode(new TextDecoder().decode(cubesObj([[0, 0, 0], 2])).split('\n').filter((line) => line !== 'f 5 6 7' && line !== 'f 5 7 8').join('\n'));
const selfIds = (report) => report.issues.filter((issue) => issue.id.startsWith('self_intersection')).map((issue) => [issue.id, issue.level]);

/**
 * 1 つのアセットについて、生成直後の応答・PUT（大きさを決める）・GET・preview・model.stl・model.glb の結果を並べる（実測）。
 * PUT の後の GET・preview・書き出しは、保存のときの組み立て結果のキャッシュを使う。
 */
async function observe(app, id, created) {
  const pick = (report) => ({ blocking: report.blocking, exportable: report.exportable, level: report.level, unverified: report.unverified, self: selfIds(report), status: report.selfIntersection?.status ?? null });
  const row = { created: pick(created.data.asset.report) };
  const put = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
  row.put = { http: put.status, ...pick(put.data.asset.report) };
  const got = await app.call('GET', `/api/gen/assets/${id}`);
  row.get = { http: got.status, ...pick(got.data.asset.report) };
  const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
  row.preview = { http: preview.status, exportable: preview.data.exportable, keys: Object.keys(preview.data.report).sort(), blocking: preview.data.report.blocking, level: preview.data.report.level, unverified: preview.data.report.unverified, faces: preview.data.mesh.f.length > 0 };
  for (const kind of ['stl', 'glb']) {
    const response = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
    row[kind] = { http: response.status, code: response.data?.error?.code ?? null };
    if (response.status === 422) {
      const error = await thrown(app, `/api/gen/assets/${id}/model.${kind}`);
      row[kind].blocking = error.extra.blocking;
      row[kind].message = response.data.error.message;
    } else {
      row[kind].watertight = checkMesh(parseMesh(new Uint8Array(response.data)).mesh).watertight;
    }
  }
  return row;
}

test('状態ごとの経路（生成直後・PUT・GET・preview・STL・GLB）: found / invalid は書き出さない、limited / clear は書き出せる、閉じていない形は既存の問題で止まる', async () => {
  const UNCHECKED = [['self_intersection_unchecked', 'error']];
  const cases = [
    { name: 'found', bytes: cubesObj([[0, 0, 0], 2], [[1, 1, 1], 2]), options: {}, blocking: ['self_intersection'], unverified: ALL_UNVERIFIED.slice(1), self: [['self_intersection', 'error']], level: 'error' },
    { name: 'clear', bytes: cubesObj([[0, 0, 0], 2]), options: {}, blocking: [], unverified: ALL_UNVERIFIED.slice(1), self: [], level: 'ok' },
    { name: 'limited', bytes: cubesObj([[0, 0, 0], 2]), options: { selfIntersect: (mesh) => selfIntersections(mesh, { workLimit: 0 }) }, blocking: [], unverified: ALL_UNVERIFIED, self: [['self_intersection_unverified', 'warn']], level: 'warn' },
    { name: 'invalid', reason: 'size', bytes: cubesObj([[0, 0, 0], 2]), options: { selfIntersect: oversize }, blocking: ['self_intersection_unchecked'], unverified: ALL_UNVERIFIED, self: UNCHECKED, level: 'error' },
    { name: 'invalid', reason: 'task_failed', bytes: cubesObj([[0, 0, 0], 2]), options: { selfIntersect: throwing }, blocking: ['self_intersection_unchecked'], unverified: ALL_UNVERIFIED, self: UNCHECKED, level: 'error' },
  ];
  for (const c of cases) {
    const label = `${c.name}${c.reason ? `(${c.reason})` : ''}`;
    const { app, id, created } = await appWith(c.bytes, c.options);
    try {
      const row = await observe(app, id, created);
      const exportable = c.blocking.length === 0;
      // 生成直後（大きさ未指定）: 大きさ未指定に、その状態の問題が加わる
      assert.deepEqual(row.created, { blocking: ['unsized', ...c.blocking], exportable: false, level: 'error', unverified: c.unverified, self: c.self, status: c.name }, label);
      for (const path of ['put', 'get']) {
        assert.deepEqual(row[path], { http: 200, blocking: c.blocking, exportable, level: c.level, unverified: c.unverified, self: c.self, status: c.name }, `${label} ${path}`);
      }
      // preview は表示だけ: 書き出せない形でも 200 で形を返す。report は従来の 3 項目
      assert.deepEqual(row.preview, { http: 200, exportable, keys: ['blocking', 'level', 'unverified'], blocking: c.blocking, level: c.level, unverified: c.unverified, faces: true }, `${label} preview`);
      for (const kind of ['stl', 'glb']) {
        if (exportable) {
          assert.deepEqual(row[kind], { http: 200, code: null, watertight: true }, `${label} ${kind}`);
        } else {
          assert.deepEqual([row[kind].http, row[kind].code, row[kind].blocking], [422, 'not_exportable', c.blocking], `${label} ${kind}`);
        }
      }
      if (c.name === 'invalid') {
        const text = (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.report.issues.find((issue) => issue.id === 'self_intersection_unchecked').text;
        assert.match(text, /^自己交差を検査できなかったため、書き出しません（/, label);
        assert.match(text, c.reason === 'size' ? /検査の上限（面 400,000 枚・頂点 1,200,000 個）を超えています/ : /検査を最後まで行えませんでした/, label);
        assert.ok(row.stl.message.includes(text), `${label}: 422 の文に issue の文が入る`);
        for (const body of [JSON.stringify(row), text]) assert.ok(!/boom|RangeError|\/home\/secret/.test(body), `${label}: 例外の文を出さない`);
        assert.equal(blockingText(row.preview.blocking), '自己交差を検査できませんでした', '画面の言い方');
      }
    } finally { await app.close(); }
  }

  // 閉じていない形: 検査しない（selfIntersection なし、「自己交差」は未検証に残る）。既存の問題（open）で止まる
  let calls = 0;
  const { app, id, created } = await appWith(OPEN_CUBE, { selfIntersect: (mesh) => { calls += 1; return selfIntersections(mesh); } });
  try {
    const row = await observe(app, id, created);
    assert.equal(calls, 0, '閉じていない形は検査器を呼ばない');
    for (const path of ['created', 'put', 'get']) {
      assert.deepEqual([row[path].exportable, row[path].level, row[path].blocking.includes('open'), row[path].self, row[path].status, row[path].unverified], [false, 'error', true, [], null, ALL_UNVERIFIED], path);
      assert.ok(!row[path].blocking.some((code) => code.startsWith('self_intersection')), path);
    }
    assert.deepEqual([row.preview.http, row.preview.exportable, row.preview.blocking], [200, false, row.get.blocking]);
    for (const kind of ['stl', 'glb']) assert.deepEqual([row[kind].http, row[kind].code, row[kind].blocking], [422, 'not_exportable', row.get.blocking], kind);
  } finally { await app.close(); }
});

// 面積ゼロの面（checkMesh の degenerate）を持つ形は、閉じた形（watertight）にならない。検査器は呼ばれず、既存の問題 degenerate で止まる。
test('面積ゼロの面がある形: 検査器を呼ばず（閉じた形ではない）、degenerate で書き出しが止まる。「自己交差」は未検証に残る', async () => {
  let calls = 0;
  const text = `${new TextDecoder().decode(cubesObj([[0, 0, 0], 2]))}\nf 1 1 2`; // 同じ頂点を 2 度使う面を足す
  const { app, id, created } = await appWith(new TextEncoder().encode(text), { selfIntersect: (mesh) => { calls += 1; return selfIntersections(mesh); } });
  try {
    assert.equal(created.data.asset.report.check.degenerate, 1, '前提: 面積ゼロの面が 1 つある');
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
    const report = sized.data.asset.report;
    assert.deepEqual([report.check.watertight, report.exportable, report.blocking.includes('degenerate'), 'selfIntersection' in report, report.unverified], [false, false, true, false, ALL_UNVERIFIED]);
    assert.equal(calls, 0);
    for (const kind of ['stl', 'glb']) {
      const response = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
      assert.deepEqual([response.status, response.data.error.code], [422, 'not_exportable'], kind);
      assert.ok((await thrown(app, `/api/gen/assets/${id}/model.${kind}`)).extra.blocking.includes('degenerate'), kind);
    }
  } finally { await app.close(); }
});

// 検査器が「調べていない面がある clear」を返す場合の契約（閉じた形は面積ゼロの面を持たないので、実際の経路では起きない。上の試験のとおり）。
// 検査器の戻り値だけを差し替えて、サーバーの経路（保存 → レポート → 書き出し）が「検証済み」と言わず、止めもしないことを確かめる。
test('調べていない面がある clear: 「自己交差」は未検証に残り、書き出しは止めない（STL / GLB は 200）。issue は足さない', async () => {
  const skipped = (mesh) => { const r = selfIntersections(mesh); return { ...r, degenerate: 1, tested: r.tested - 1, scanned: r.scanned - 1 }; };
  const { app, id } = await appWith(cubesObj([[0, 0, 0], 2]), { selfIntersect: skipped });
  try {
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
    const report = sized.data.asset.report;
    assert.deepEqual([report.selfIntersection.status, report.selfIntersection.degenerate, report.exportable, report.blocking, report.level], ['clear', 1, true, [], 'ok']);
    assert.deepEqual(report.unverified, ALL_UNVERIFIED, '調べていない面があるので、未検証から外さない');
    assert.deepEqual(selfIds(report), []);
    const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([preview.status, preview.data.exportable, preview.data.report.unverified], [200, true, ALL_UNVERIFIED]);
    for (const kind of ['stl', 'glb']) assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.${kind}`)).status, 200, kind);
  } finally { await app.close(); }
});

test('交差が見つかり、かつ計算量の上限で途中までの検査（found ＋ limited）: 書き出しは 422（limited の許容は、交差が見つかっていないときだけ）', async () => {
  // 貫通する 2 つの立方体（先に交差が見つかる）＋ 離れた立方体。全体の半分の計算量で打ち切る
  const half = (mesh) => selfIntersections(mesh, { workLimit: Math.floor(selfIntersections(mesh).work / 2) });
  const { app, id, created } = await appWith(cubesObj([[0, 0, 0], 2], [[1, 1, 1], 2], [[20, 0, 0], 2], [[30, 0, 0], 2], [[40, 0, 0], 2]), { selfIntersect: half });
  try {
    assert.deepEqual([created.data.asset.report.selfIntersection.status, created.data.asset.report.selfIntersection.limited], ['found', true], '前提: 見つかったあとで打ち切った');
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
    const report = sized.data.asset.report;
    assert.deepEqual([report.selfIntersection.status, report.selfIntersection.limited, report.exportable, report.blocking, report.level], ['found', true, false, ['self_intersection'], 'error']);
    assert.ok(report.selfIntersection.scanned < report.selfIntersection.tested, '全部は調べていない');
    assert.deepEqual(selfIds(report), [['self_intersection', 'error']], 'limited の warn は足さない（found の error だけ）');
    const issue = report.issues.find((entry) => entry.id === 'self_intersection');
    assert.match(issue.text, /検査は計算量の上限で途中までで、ほかにもある可能性があります/);
    assert.deepEqual(report.unverified, ALL_UNVERIFIED.slice(1), '交差は分かっているので、自己交差は未検証ではない');
    const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([preview.status, preview.data.exportable, preview.data.report.blocking], [200, false, ['self_intersection']]);
    for (const kind of ['stl', 'glb']) {
      const response = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
      assert.deepEqual([response.status, response.data.error.code], [422, 'not_exportable'], kind);
      assert.ok(response.data.error.message.includes(issue.text), kind);
      assert.deepEqual((await thrown(app, `/api/gen/assets/${id}/model.${kind}`)).extra.blocking, ['self_intersection'], kind);
    }
  } finally { await app.close(); }
});

test('失敗経路: 検査器の例外は持っておかない。直ったら次の GET で調べ直して書き出せる（操作の適用はやり直さない）', async () => {
  let broken = true;
  let calls = 0;
  const flaky = (mesh) => { calls += 1; if (broken) throw new RangeError('boom /home/secret'); return selfIntersections(mesh); };
  const { app, id } = await appWith(cubesObj([[0, 0, 0], 2]), { selfIntersect: flaky });
  try {
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
    assert.equal(sized.status, 200);
    // 検査は子プロセスのタスク（ここでは同じプロセスの代役 inlineTasks）で行う。例外はタスクの失敗 task_failed になる
    assert.deepEqual([sized.data.asset.report.exportable, sized.data.asset.report.blocking, sized.data.asset.report.selfIntersection.reason], [false, ['self_intersection_unchecked'], { code: 'task_failed' }]);
    assert.ok(!JSON.stringify(sized.data).includes('boom'), '例外の文を返さない');
    assert.equal(app.jobs.intersections.size, 0, '例外の結果は検査の結果として持っておかない');
    // preview（表示専用。画面が PUT の直後に自動で送る）では調べ直さず、同じ理由の invalid を返す
    let before = calls;
    const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([preview.status, preview.data.exportable, preview.data.report.blocking], [200, false, ['self_intersection_unchecked']]);
    assert.equal(calls, before, 'preview では調べ直さない');
    // 壊れている間は、書き出しのたびに調べ直し、毎回止める
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 422);
    assert.equal(calls, before + 1, '書き出しの前に調べ直す');
    before = calls;
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.glb`)).status, 422);
    assert.equal(calls, before + 1);
    // 直った: 画面が自動で送る GET（いまの状態を読むだけ）では調べ直さず、同じ理由の invalid のまま
    broken = false;
    before = calls;
    const auto = await app.call('GET', `/api/gen/assets/${id}`);
    assert.deepEqual([auto.status, auto.data.asset.report.blocking, auto.data.asset.version.state, calls], [200, ['self_intersection_unchecked'], 'draft', before], '自動の読み取りは調べ直さない');
    // 開き直す（GET ?recheck=1。利用者の明示的な操作）で調べ直して clear。書き出せる。以後は持っておいた結果を使う
    const got = await app.call('GET', `/api/gen/assets/${id}?recheck=1`);
    assert.equal(calls, before + 1, '開き直す GET で調べ直す');
    assert.equal(got.data.asset.version.state, 'draft', '関門を通っても、GET は確定版を書かない');
    assert.equal((await app.call('POST', `/api/gen/assets/${id}/confirm`, { token: got.data.asset.version.token })).data.asset.version.state, 'confirmed', '関門を通った形は、POST confirm で確定版になる');
    assert.deepEqual([got.data.asset.report.exportable, got.data.asset.report.blocking, got.data.asset.report.selfIntersection.status, got.data.asset.report.unverified], [true, [], 'clear', ALL_UNVERIFIED.slice(1)]);
    assert.equal(app.jobs.intersections.size, 1);
    for (const kind of ['stl', 'glb']) assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.${kind}`)).status, 200, kind);
    assert.equal(calls, before + 1, '直った後は調べ直さない');
  } finally { await app.close(); }
});

test('失敗経路: PUT で invalid になる操作の一覧も保存される（found と同じ契約。応答 200）が、書き出せない。面数超えの invalid は持っておいてよい', async () => {
  let calls = 0;
  const counting = (mesh) => { calls += 1; return oversize(mesh); };
  const { app, id } = await appWith(cubesObj([[0, 0, 0], 2]), { selfIntersect: counting });
  try {
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: SIZE });
    assert.deepEqual([sized.status, sized.data.asset.report.exportable, sized.data.asset.report.blocking], [200, false, ['self_intersection_unchecked']]);
    const saved = JSON.parse(app.db.prepare('SELECT doc_json FROM mesh_assets WHERE id = ?').get(id).doc_json);
    assert.deepEqual(saved.operations, SIZE, '操作の一覧は保存される');
    assert.ok(!/self_intersection|selfIntersection/.test(JSON.stringify(saved)), 'レポートは保存しない');
    // 面数超えの invalid は形で決まる（決定論的）ので持っておく。組み立て結果から落ちても調べ直さず、同じ判定
    const cached = [...app.jobs.intersections.values()];
    assert.deepEqual(cached.map((summary) => [summary.status, summary.reason]), [['invalid', { code: 'size' }], ['invalid', { code: 'size' }]], '生成直後（操作なし）と大きさを決めた形の 2 件');
    const before = calls;
    app.jobs.builds.clear();
    const got = await app.call('GET', `/api/gen/assets/${id}`);
    assert.deepEqual([got.data.asset.report.exportable, got.data.asset.report.blocking, calls], [false, ['self_intersection_unchecked'], before]);
    for (const kind of ['stl', 'glb']) assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.${kind}`)).status, 422, kind);
    // 操作を空に戻しても保存はでき、大きさ未指定と検査できなかったことの両方で止まる
    const reset = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [] });
    assert.deepEqual([reset.status, reset.data.asset.report.blocking], [200, ['unsized', 'self_intersection_unchecked']]);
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
