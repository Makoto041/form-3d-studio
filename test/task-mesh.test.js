// 子プロセスのタスク（shared/tasks.js の asset.ingest / asset.build / mesh.selfIntersections / asset.export）を、
// 製品の子の入口（server/tasks/worker.js。createTaskPool）で実際に動かし、同じプロセスで同じ一覧を実行した結果（試験の代役 inlineTasks を
// 渡した server/gen/jobs.js・api.js。jobs.js に同じプロセスの経路は無い）と同じ結果になるかを確かめる。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createTaskPoolForTest } from '../server/tasks/pool.js';
import { createDevTaskPool as createTaskPool } from './task-dev-pool.js';
import { BROKEN_ORIGINAL, TaskInputError, findTask } from '../shared/tasks.js';
import { packMesh, unpackMesh } from '../shared/mesh/pack.js';
import { buildAsset, encodeAssetMesh, exportRefusal, ingestMesh } from '../shared/mesh/pipeline.js';
import { SELF_INTERSECTION_UNCHECKED_REASONS, mergeSelfIntersection, validateAsset } from '../shared/mesh/asset.js';
import { SELF_INTERSECT_MAX_TRIANGLES, selfIntersections } from '../shared/mesh/intersect.js';
import { toGlb } from '../shared/geometry/export.js';
import { blobMesh, createMockMeshProvider } from '../server/gen/mock.js';
import { loadConfig } from '../server/config.js';
import { startTestApp } from './helpers.js';
import { meshDigest } from '../server/gen/jobs.js';
import { packedMeshDigest, sha256Hex } from '../shared/mesh/digest.js';

const FAILED = 'タスクの実行に失敗しました。';
const rejection = async (promise) => {
  try { await promise; } catch (error) { return error; }
  return assert.fail('拒否されるはずが成功した');
};
const childrenOf = (pid) => spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
const key = (n) => `task-mesh-key-${n}`;
const SCALE = { op: 'scale', axis: 'z', to: 80 };
// 模擬の形に対する操作の一覧（向き・修復・大きさ・平坦化・穴あけ）。どれも同じプロセスの PUT で成立するもの。
const OPERATION_LISTS = [
  [],
  [{ op: 'orient', up: '+y' }, { op: 'scale', axis: 'longest', to: 100 }],
  [{ op: 'repair', steps: ['clean', 'debris', 'orient', 'holes'] }, SCALE],
  [SCALE, { op: 'flatten', depth: 3 }],
  [{ op: 'repair', steps: ['clean', 'holes'], holeEdges: 40 }, { op: 'orient', up: '-x' }, SCALE, { op: 'flatten', depth: 2.5 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 8 }, { op: 'drill', axis: 'x', at: [3, 10], diameter: 5 }],
  [{ op: 'scale', axis: 'z', to: 500 }], // 造形範囲を超える（書き出せない）
];

let app;
let pool;
let asset; // 保存されたアセットの文書（GET の asset）
let bytes; // 元のファイル（DB の mesh_originals）
before(async () => {
  app = await startTestApp(); // 形状カーネルも読み込む（同じプロセスの正）
  const created = await app.call('POST', '/api/gen/jobs', { prompt: '丸い花瓶', providerId: 'mock-creative', idempotencyKey: key(1) });
  assert.equal(created.status, 201);
  const id = created.data.job.assetId;
  asset = { id, doc: created.data.asset.asset };
  bytes = new Uint8Array(app.db.prepare('SELECT data FROM mesh_originals WHERE sha256 = ?').get(asset.doc.original.sha256).data);
  pool = createTaskPool({ size: 1, timeoutMs: 120000 }); // 製品の入口・ヒープ上限の確認あり・old 256MB（既定）
});
after(async () => {
  await pool?.close();
  await app?.close();
});

test('一覧: タスク名は固定の 5 つだけ', () => {
  for (const name of ['mesh.check', 'asset.ingest', 'asset.build', 'mesh.selfIntersections', 'asset.export']) assert.equal(typeof findTask(name), 'function', name);
  for (const bad of ['asset', 'asset.ingest ', 'Asset.build', 'mesh.selfintersections', 'asset.export/../x']) assert.equal(findTask(bad), null, bad);
});

test('asset.ingest: 同じプロセスの取り込み（ingestMesh、保存されたアセットの original）と同じ結果', async () => {
  const child = await pool.run('asset.ingest', { bytes });
  const local = ingestMesh(bytes);
  const { mesh, ...summary } = local;
  assert.deepEqual(child, summary);
  assert.equal(mesh.f.length, child.triangles);
  // ジョブが保存した original と一致する
  assert.equal(child.format, asset.doc.original.format);
  assert.equal(child.vertices, asset.doc.original.vertices);
  assert.equal(child.triangles, asset.doc.original.triangles);
  assert.deepEqual(child.size, asset.doc.original.size);
  // Buffer で渡しても同じ（DB から読んだデータは Buffer のことがある）
  assert.deepEqual(await pool.run('asset.ingest', { bytes: Buffer.from(bytes) }), summary);
});

test('asset.ingest: 読めないデータは、同じプロセスと同じ {ok: false, message}（ジョブの invalid_output と同じ文言）', async () => {
  const cases = [
    new Uint8Array(0),
    new TextEncoder().encode('solid x\nfacet normal 0 0 1\nendsolid x\n'),
    new TextEncoder().encode('v 0 0 0\nv 1 0 0\nv nan 0 0\nf 1 2 3\n'),
    Uint8Array.from({ length: 300 }, (_, i) => (i * 37) & 255),
    'not bytes',
    null,
    [1, 2, 3],
  ];
  for (const input of cases) {
    const child = await pool.run('asset.ingest', { bytes: input });
    assert.equal(child.ok, false);
    assert.deepEqual(child, ingestMesh(input));
  }
  // 生成ジョブの文言と一致する（模擬の生成が壊れた出力を返す場合）
  const output = new TextEncoder().encode('v 0 0 0\nv 1 0 0\nv nan 0 0\nf 1 2 3\n');
  const broken = { descriptor: { ...createMockMeshProvider().descriptor, id: 'broken-mock' }, generate: async () => ({ bytes: output, model: 'x' }) };
  const other = await startTestApp({ genProviders: [broken] });
  try {
    const failed = await other.call('POST', '/api/gen/jobs', { prompt: '壊れた出力', providerId: 'broken-mock', idempotencyKey: key(2) });
    assert.equal(failed.data.job.error.code, 'invalid_output');
    const child = await pool.run('asset.ingest', { bytes: output });
    assert.equal(child.ok, false);
    assert.equal(failed.data.job.error.message, `生成結果を読み込めませんでした（${child.message}）`);
  } finally { await other.close(); }
});

test('asset.build: 操作の一覧（向き・修復・大きさ・平坦化・穴あけ）ごとに、同じプロセスの組み立て（GenJobs.build）と同じ mesh・steps・report', async () => {
  const printer = app.config.printer;
  for (const operations of OPERATION_LISTS) {
    const put = await app.call('PUT', `/api/gen/assets/${asset.id}/operations`, { operations });
    assert.equal(put.status, 200, JSON.stringify(operations));
    const local = await app.jobs.build(asset.id); // 同じプロセスの結果（PUT で組み立てたもの）
    const child = await pool.run('asset.build', { bytes, asset: local.asset, printer });
    assert.deepEqual(Object.keys(child).sort(), ['mesh', 'report', 'steps']);
    // 子の組み立ては自己交差を含まないレポートを返す。閉じた形なら、子の自己交差の検査（mesh.selfIntersections）を合流させると同じプロセスの結果になる
    assert.equal(child.report.selfIntersection, undefined);
    const intersections = child.report.check.watertight ? await pool.run('mesh.selfIntersections', { mesh: child.mesh }) : null;
    const report = mergeSelfIntersection(child.report, intersections);
    assert.deepEqual(report, local.report, JSON.stringify(operations)); // 構造化複製のまま（-0・undefined も区別）
    assert.deepEqual(child.steps, local.steps);
    const packed = packMesh(local.mesh);
    assert.equal(Buffer.compare(Buffer.from(child.mesh.v.buffer, child.mesh.v.byteOffset, child.mesh.v.byteLength), Buffer.from(packed.v.buffer)), 0, '座標がビット単位で同じ');
    assert.equal(Buffer.compare(Buffer.from(child.mesh.f.buffer, child.mesh.f.byteOffset, child.mesh.f.byteLength), Buffer.from(packed.f.buffer)), 0);
    assert.deepEqual(unpackMesh(child.mesh), local.mesh);
    // HTTP の応答（JSON）とも一致する
    assert.deepEqual(JSON.parse(JSON.stringify({ steps: child.steps, report })), { steps: put.data.asset.steps, report: put.data.asset.report });
    // 子でも形状カーネルが読み込まれている（閉じた形は立体として確かめられ、null にならない）
    if (child.report.check.watertight) assert.equal(child.report.solid, true, JSON.stringify(operations));
  }
  await app.call('PUT', `/api/gen/assets/${asset.id}/operations`, { operations: [] });
});

test('asset.build: 適用できない一覧は {rejected}（同じプロセスの PUT の 400 と同じ文言）、読めない元のファイルは {broken}', async () => {
  const printer = app.config.printer;
  const operations = [SCALE, { op: 'drill', axis: 'z', at: [400, 400], diameter: 5 }];
  const put = await app.call('PUT', `/api/gen/assets/${asset.id}/operations`, { operations });
  assert.equal(put.status, 400);
  const doc = { ...asset.doc, operations };
  const child = await pool.run('asset.build', { bytes, asset: doc, printer });
  assert.deepEqual(child, { rejected: put.data.error.message });
  assert.deepEqual(child, buildAsset(ingestMesh(bytes).mesh, validateAsset(doc).asset, printer));
  assert.deepEqual(await pool.run('asset.build', { bytes: new TextEncoder().encode('garbage'), asset: asset.doc, printer }), { broken: BROKEN_ORIGINAL });
  assert.deepEqual(await pool.run('asset.export', { bytes, asset: doc, printer, format: 'stl', selfIntersection: null, shape: null }), { rejected: put.data.error.message });
});

test('asset.export: 書き出せる形は HTTP の model.stl|glb と同じバイト列。書き出せない形はバイト列を返さず、422 と同じ文言と blocking', async () => {
  const printer = app.config.printer;
  const seen = new Set();
  for (const operations of OPERATION_LISTS) {
    assert.equal((await app.call('PUT', `/api/gen/assets/${asset.id}/operations`, { operations })).status, 200);
    const { asset: doc, report: localReport } = await app.jobs.view(asset.id);
    // 書き出しのタスクには、同じ形の自己交差の検査の結果と、その形の指紋を渡す（閉じていない形は null）
    const selfIntersection = localReport.selfIntersection ?? null;
    const shape = localReport.check.watertight ? meshDigest(packMesh((await app.jobs.build(asset.id)).mesh)) : null;
    for (const format of ['stl', 'glb']) {
      const http = await app.call('GET', `/api/gen/assets/${asset.id}/model.${format}`);
      const child = await pool.run('asset.export', { bytes, asset: doc, printer, format, selfIntersection, shape });
      seen.add(http.status);
      if (http.status === 200) {
        assert.deepEqual(Object.keys(child), ['bytes']);
        assert.ok(child.bytes instanceof Uint8Array);
        assert.equal(Buffer.compare(Buffer.from(child.bytes), http.data), 0, `${format} ${JSON.stringify(operations)}`);
      } else {
        assert.equal(http.status, 422);
        // HTTP の本文には blocking が無い（AppError の extra は応答に載らない）ので、blocking は同じプロセスの検査結果と比べる
        // 退行（書き出せない形でバイト列を返す）のとき、下の deepEqual が Uint8Array を全展開してメモリを使い切らないよう、先に確かめる
        assert.equal('bytes' in child, false, 'バイト列を返してはいけない');
        assert.deepEqual(Object.keys(child), ['notExportable']);
        assert.deepEqual(child, { notExportable: { message: http.data.error.message, blocking: (await app.jobs.build(asset.id)).report.blocking } });
        assert.equal('bytes' in child, false);
      }
    }
  }
  // 書き出せる形と、書き出せない形（大きさ未指定・造形範囲の超過）の両方を比べた
  assert.deepEqual([...seen].sort(), [200, 422]);
  const local = await app.jobs.build(asset.id); // 最後の一覧（造形範囲の超過）
  assert.deepEqual(exportRefusal(local.report)?.blocking, ['build']);
  assert.throws(() => encodeAssetMesh(local.asset, local.mesh, 'obj'), TypeError);
  await app.call('PUT', `/api/gen/assets/${asset.id}/operations`, { operations: [] });
});

test('asset.export: 閉じた形は、自己交差の検査の結果が無ければ（null）書き出さない。found・invalid・知らない形も書き出さず、limited（検出なし）と clear は書き出す', async () => {
  const printer = app.config.printer;
  const doc = { ...asset.doc, operations: [SCALE] };
  const packed = (await pool.run('asset.build', { bytes, asset: doc, printer })).mesh;
  const mesh = unpackMesh(packed);
  const shape = meshDigest(packed);
  const clear = selfIntersections(mesh);
  assert.equal(clear.status, 'clear', '前提: 模擬の形は交差なし');
  assert.ok((await pool.run('asset.export', { bytes, asset: doc, printer, format: 'stl', selfIntersection: clear, shape })).bytes instanceof Uint8Array);
  const limited = selfIntersections(mesh, { workLimit: 1000 });
  assert.equal(limited.status, 'limited', '前提: 小さな上限で打ち切り');
  assert.ok((await pool.run('asset.export', { bytes, asset: doc, printer, format: 'stl', selfIntersection: limited, shape })).bytes instanceof Uint8Array);
  const cases = [
    [null, ['self_intersection_unchecked'], SELF_INTERSECTION_UNCHECKED_REASONS.missing],
    [{ ...clear, status: 'found', count: 1, pairs: [[0, 1]] }, ['self_intersection'], '面どうしが交差・接触しています（1 組）'],
    [{ ...clear, status: 'found', count: 1, pairs: [[0, 1]], limited: true }, ['self_intersection'], '検査は計算量の上限で途中まで'],
    [{ status: 'invalid', reason: { code: 'task_timeout' } }, ['self_intersection_unchecked'], SELF_INTERSECTION_UNCHECKED_REASONS.task_timeout],
    [{ status: 'nonsense' }, ['self_intersection_unchecked'], '自己交差を検査できなかったため'],
    [{}, ['self_intersection_unchecked'], '自己交差を検査できなかったため'],
  ];
  for (const [selfIntersection, blocking, text] of cases) {
    const out = await pool.run('asset.export', { bytes, asset: doc, printer, format: 'glb', selfIntersection, shape });
    // 退行（書き出してしまう）のとき、deepEqual が Uint8Array を全展開しないよう、先に確かめる
    assert.equal('bytes' in out, false, JSON.stringify(selfIntersection));
    assert.deepEqual(out.notExportable.blocking, blocking, JSON.stringify(selfIntersection));
    assert.ok(out.notExportable.message.includes(text), `${JSON.stringify(selfIntersection)}: ${out.notExportable.message}`);
  }
});

test('asset.export: 検査した形の指紋が、組み立て直した形と違えば（別の形の結果・null）、clear の結果でも書き出さない（missing）', async () => {
  const printer = app.config.printer;
  const doc = { ...asset.doc, operations: [SCALE] };
  const packed = (await pool.run('asset.build', { bytes, asset: doc, printer })).mesh;
  const clear = selfIntersections(unpackMesh(packed));
  assert.equal(clear.status, 'clear', '前提: 模擬の形は交差なし');
  const shape = meshDigest(packed);
  assert.ok((await pool.run('asset.export', { bytes, asset: doc, printer, format: 'stl', selfIntersection: clear, shape })).bytes instanceof Uint8Array, '前提: 同じ形の指紋なら書き出せる');
  // 別の形（大きさだけ違う）の指紋・1 文字違い・null
  const other = meshDigest((await pool.run('asset.build', { bytes, asset: { ...asset.doc, operations: [{ ...SCALE, to: 81 }] }, printer })).mesh);
  const flipped = `${shape.slice(0, -1)}${shape.endsWith('0') ? '1' : '0'}`;
  for (const wrong of [other, flipped, null]) {
    assert.notEqual(wrong, shape);
    for (const format of ['stl', 'glb']) {
      const out = await pool.run('asset.export', { bytes, asset: doc, printer, format, selfIntersection: clear, shape: wrong });
      assert.equal('bytes' in out, false, `${format} ${wrong}`);
      assert.deepEqual(out.notExportable.blocking, ['self_intersection_unchecked'], `${format} ${wrong}`);
      assert.ok(out.notExportable.message.includes(SELF_INTERSECTION_UNCHECKED_REASONS.missing), out.notExportable.message);
    }
  }
});

test('形の指紋: 子の純粋な JS の SHA-256（packedMeshDigest）は、親の node:crypto の meshDigest と同じ値', () => {
  assert.equal(sha256Hex(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'); // FIPS 180-2 の例
  assert.equal(sha256Hex(), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  const meshes = [
    { v: new Float64Array(0), f: new Uint32Array(0) },
    packMesh(cubeAt([0, 0, 0])),
    { v: Float64Array.of(-0, 1e-300, 5e300, 1, 2, 3, 4, 5, 6), f: Uint32Array.of(0, 1, 2) },
    packMesh(blobMesh(3)),
  ];
  // 塊の境目（64 バイト）をまたぐ長さと、部分配列（byteOffset が 0 でない）
  const big = packMesh(blobMesh(9));
  meshes.push({ v: big.v.subarray(3, 3 + 3 * 7), f: big.f.subarray(6, 6 + 3 * 5) });
  for (const [n, mesh] of meshes.entries()) assert.equal(packedMeshDigest(mesh), meshDigest(mesh), String(n));
  assert.notEqual(packedMeshDigest({ v: Float64Array.of(0, 0, 0), f: new Uint32Array(0) }), packedMeshDigest({ v: Float64Array.of(-0, 0, 0), f: new Uint32Array(0) }), '-0 と 0 は別');
});

const cubeAt = ([x, y, z], s = 2) => ({
  v: [[0, 0, 0], [s, 0, 0], [s, s, 0], [0, s, 0], [0, 0, s], [s, 0, s], [s, s, s], [0, s, s]].map((p) => [p[0] + x, p[1] + y, p[2] + z]),
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});
const merge = (a, b) => ({ v: [...a.v, ...b.v], f: [...a.f, ...b.f.map((t) => t.map((i) => i + a.v.length))] });

test('mesh.selfIntersections: 検査器（同じプロセス）と同じ結果（clear・found・limited・上限を超える大きさの invalid）に、検査した形の指紋（shape）を添える', async () => {
  const blob = blobMesh(5);
  const crossing = merge(cubeAt([0, 0, 0]), cubeAt([1, 1, 1]));
  const cases = [
    [blob, {}],
    [crossing, {}],
    [crossing, { maxPairs: 1 }],
    [blob, { workLimit: 1000 }],
    [blob, { workLimit: 0, maxPairs: 0 }],
  ];
  const statuses = [];
  for (const [mesh, options] of cases) {
    const packed = packMesh(mesh);
    const child = await pool.run('mesh.selfIntersections', { mesh: packed, ...options });
    const { shape, ...result } = child;
    assert.equal(shape, meshDigest(packed), '検査した形の指紋（親の node:crypto と同じ値）');
    assert.deepEqual(result, selfIntersections(mesh, options));
    statuses.push(child.status);
  }
  assert.deepEqual(statuses, ['clear', 'found', 'found', 'limited', 'limited']);
  // 上限を超える大きさ（面 40 万 + 1）: 詰め替えずに、検査器と同じ invalid（size）
  const N = SELF_INTERSECT_MAX_TRIANGLES + 1;
  const huge = { v: new Float64Array(9), f: new Uint32Array(3 * N) };
  const { shape: hugeShape, ...child } = await pool.run('mesh.selfIntersections', { mesh: huge });
  assert.equal(hugeShape, meshDigest(huge));
  assert.equal(child.status, 'invalid');
  assert.deepEqual(child, selfIntersections({ v: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], f: Array.from({ length: N }, () => [0, 1, 2]) }));
});

test('不正な入力: 固定の文言の task_failed（入力の中身を含めない）で、子は同じプロセスのまま使い続けられる', async () => {
  const printer = app.config.printer;
  assert.equal((await pool.run('asset.ingest', { bytes })).ok, true); // 子を起動しておく
  const before = childrenOf(process.pid);
  assert.equal(before.length, 1);
  const secret = 'hunter2-secret';
  const good = packMesh(cubeAt([0, 0, 0]));
  const cases = [
    ['asset.ingest', null], ['asset.ingest', []], ['asset.ingest', {}], ['asset.ingest', { bytes, extra: secret }],
    ['asset.build', { bytes, asset: asset.doc }], ['asset.build', { bytes: secret, asset: asset.doc, printer }],
    ['asset.build', { bytes, asset: { ...asset.doc, name: secret, operations: [{ op: 'eval', code: secret }] }, printer }],
    ['asset.build', { bytes, asset: { ...asset.doc, format: 'x' }, printer }],
    ['asset.build', { bytes, asset: asset.doc, printer: { ...printer, build: [256, 256] } }],
    ['asset.build', { bytes, asset: asset.doc, printer: { ...printer, build: [256, NaN, 260] } }],
    ['asset.build', { bytes, asset: asset.doc, printer: { ...printer, path: '/etc/passwd' } }],
    ['asset.build', { bytes, asset: asset.doc, printer, script: secret }],
    ['mesh.selfIntersections', { mesh: { v: Float32Array.from(good.v), f: good.f } }],
    ['mesh.selfIntersections', { mesh: { v: good.v.subarray(0, 8), f: good.f } }],
    ['mesh.selfIntersections', { mesh: { v: Float64Array.of(...good.v.subarray(0, 23), NaN), f: good.f } }],
    ['mesh.selfIntersections', { mesh: { v: good.v, f: Uint32Array.of(0, 1, 99) } }],
    ['mesh.selfIntersections', { mesh: { v: [[0, 0, 0]], f: [[0, 0, 0]] } }],
    ['mesh.selfIntersections', { mesh: good, workLimit: Infinity }],
    ['mesh.selfIntersections', { mesh: good, workLimit: -1 }],
    ['mesh.selfIntersections', { mesh: good, workLimit: 64_000_001 }],
    ['mesh.selfIntersections', { mesh: good, maxPairs: 1.5 }],
    ['mesh.selfIntersections', { mesh: good, maxPairs: 101 }],
    ['mesh.selfIntersections', { mesh: good, code: secret }],
    ['asset.export', { bytes, asset: asset.doc, printer, format: 'obj', selfIntersection: null, shape: null }],
    ['asset.export', { bytes, asset: asset.doc, printer, format: '../../etc/passwd', selfIntersection: null, shape: null }],
    ['asset.export', { bytes, asset: asset.doc, printer, selfIntersection: null, shape: null }],
    // 自己交差の検査の結果は必須の項目（null か オブジェクト）。省略・オブジェクトでない値は拒否する
    ['asset.export', { bytes, asset: asset.doc, printer, format: 'stl', shape: null }],
    ['asset.export', { bytes, asset: asset.doc, printer, format: 'stl', selfIntersection: secret, shape: null }],
    ['asset.export', { bytes, asset: asset.doc, printer, format: 'stl', selfIntersection: [], shape: null }],
    ['asset.export', { bytes, asset: asset.doc, printer, format: 'stl', selfIntersection: 1, shape: null }],
    // 形の指紋も必須の項目（null か 64 桁の小文字の 16 進）
    ['asset.export', { bytes, asset: asset.doc, printer, format: 'stl', selfIntersection: null }],
    ['asset.export', { bytes, asset: asset.doc, printer, format: 'stl', selfIntersection: null, shape: secret }],
    ['asset.export', { bytes, asset: asset.doc, printer, format: 'stl', selfIntersection: null, shape: 'A'.repeat(64) }],
    ['asset.export', { bytes, asset: asset.doc, printer, format: 'stl', selfIntersection: null, shape: '0'.repeat(63) }],
    ['asset.export', { bytes, asset: asset.doc, printer, format: 'stl', selfIntersection: null, shape: 1 }],
  ];
  for (const [task, input] of cases) {
    const error = await rejection(pool.run(task, input));
    assert.equal(error.code, 'task_failed', `${task} ${JSON.stringify(input)?.slice(0, 120)}`);
    assert.equal(error.message, FAILED);
  }
  assert.deepEqual(childrenOf(process.pid), before); // 同じ子が生き残っている
  assert.equal(pool.stats().workers, 1);
  assert.equal((await pool.run('asset.ingest', { bytes })).ok, true);
  // 同じプロセスで呼んでも、例外は固定の文言（入力を含めない）
  assert.throws(() => findTask('asset.build')({ bytes, asset: { ...asset.doc, name: secret }, printer: null }), (error) => error instanceof TaskInputError && !error.message.includes(secret));
});

test('カーネル未初期化: 準備（読み込み）なしの子は組み立て・書き出しを実行しない（task_failed）。取り込みと検査は動く', async () => {
  const bare = createTaskPoolForTest({ size: 1, workerFile: new URL('./task-nokernel.fixture.js', import.meta.url) });
  try {
    const printer = app.config.printer;
    const doc = { ...asset.doc, operations: [SCALE] };
    assert.equal((await rejection(bare.run('asset.build', { bytes, asset: doc, printer }))).code, 'task_failed');
    assert.equal((await rejection(bare.run('asset.export', { bytes, asset: doc, printer, format: 'stl', selfIntersection: null }))).code, 'task_failed');
    assert.equal((await bare.run('asset.ingest', { bytes })).ok, true);
    assert.equal((await bare.run('mesh.selfIntersections', { mesh: packMesh(cubeAt([0, 0, 0])) })).status, 'clear');
  } finally { await bare.close(); }
});

test('カーネルの読み込みに失敗した子は ready を送らずに終了し、件は task_crashed。終わらない読み込みは起動タイムアウトで task_unlimited。どちらも件を実行しない', async () => {
  const failing = createTaskPoolForTest({ size: 1, workerFile: new URL('./task-kernelfail.fixture.js', import.meta.url) });
  try {
    const started = Date.now();
    assert.equal((await rejection(failing.run('asset.ingest', { bytes }))).code, 'task_crashed');
    assert.ok(Date.now() - started < 8000, '起動タイムアウトを待たずに分かる');
    assert.equal(failing.stats().workers, 0);
    assert.equal((await rejection(failing.run('asset.ingest', { bytes }))).code, 'task_crashed'); // 次の件も新しい子で読み込みを試し、失敗する
  } finally { await failing.close(); }
  const hanging = createTaskPoolForTest({ size: 1, startTimeoutMs: 1500, workerFile: new URL('./task-kernelhang.fixture.js', import.meta.url) });
  try {
    assert.equal((await rejection(hanging.run('asset.ingest', { bytes }))).code, 'task_unlimited');
    assert.equal(hanging.stats().workers, 0);
  } finally { await hanging.close(); }
});

test('実測（合否には使わない）: 面 10 万の詰め替え・往復と、自己交差の検査・組み立ての時間', async (t) => {
  const unit = blobMesh(11, { around: 250, stacks: 201 }); // 面 100,000
  assert.equal(unit.f.length, 100_000);
  let start = performance.now();
  const packed = packMesh(unit);
  const packMs = performance.now() - start;
  start = performance.now();
  unpackMesh(packed);
  const unpackMs = performance.now() - start;
  start = performance.now();
  const { shape, ...child } = await pool.run('mesh.selfIntersections', { mesh: packed });
  const childMs = performance.now() - start;
  start = performance.now();
  const local = selfIntersections(unit);
  const localMs = performance.now() - start;
  assert.deepEqual(child, local);
  start = performance.now();
  assert.equal(shape, packedMeshDigest(packed));
  const digestMs = performance.now() - start;
  const big = new Uint8Array(toGlb({ v: unit.v.map((p) => p.map((x) => x * 1000)), f: unit.f }, { name: 'mock' }));
  const doc = { ...asset.doc, original: { ...asset.doc.original, bytes: big.byteLength }, operations: [{ op: 'scale', axis: 'longest', to: 100 }] };
  start = performance.now();
  const built = await pool.run('asset.build', { bytes: big, asset: doc, printer: app.config.printer });
  const buildChildMs = performance.now() - start;
  start = performance.now();
  const builtLocal = buildAsset(ingestMesh(big).mesh, validateAsset(doc).asset, app.config.printer);
  const buildLocalMs = performance.now() - start;
  assert.deepEqual(built.report, builtLocal.report);
  t.diagnostic(`面 10 万: pack ${packMs.toFixed(0)}ms / unpack ${unpackMs.toFixed(0)}ms / 自己交差 子 ${childMs.toFixed(0)}ms（同じプロセス ${localMs.toFixed(0)}ms、${local.status}。うち形の指紋 約 ${digestMs.toFixed(0)}ms）/ 組み立て（scale）子 ${buildChildMs.toFixed(0)}ms（同じプロセス ${buildLocalMs.toFixed(0)}ms）`);
});

test('実測（上限は変えない）: ヒープ old 256MB の子で、面 39.9 万の組み立て（大きさ + 平坦化）が通るか。通らなければ task_out_of_memory で、プールは続行できる', async (t) => {
  const unit = blobMesh(7, { around: 500, stacks: 400 }); // 面 399,000（読み取りの上限 40 万の手前）
  const big = new Uint8Array(toGlb({ v: unit.v.map((p) => p.map((x) => x * 1000)), f: unit.f }, { name: 'mock' }));
  const doc = { ...asset.doc, original: { ...asset.doc.original, bytes: big.byteLength }, operations: [SCALE, { op: 'flatten', depth: 3 }] };
  const start = performance.now();
  let outcome;
  try {
    const built = await pool.run('asset.build', { bytes: big, asset: doc, printer: loadConfig({}).printer });
    outcome = `通った（面 ${built.mesh.f.length / 3}、exportable ${built.report.exportable}）`;
  } catch (error) {
    assert.equal(error.code, 'task_out_of_memory'); // 通らないときは、ヒープ超過として決まったコードで止まる
    outcome = 'task_out_of_memory';
  }
  t.diagnostic(`面 399,000・old 256MB・[scale, flatten]: ${outcome}（${(performance.now() - start).toFixed(0)}ms）`);
  assert.equal((await pool.run('asset.ingest', { bytes })).ok, true); // 子を捨てて補充し、続行できる
});
