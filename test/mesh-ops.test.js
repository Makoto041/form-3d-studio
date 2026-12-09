// 外部メッシュの修復（面のつながり）と加工（底面の平坦化・貫通穴）。どれも決定論的な操作で、生成はやり直さない。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { loadKernel } from '../shared/kernel.js';
import { checkMesh } from '../shared/mesh/check.js';
import { applyOperations, assetReport, validateOperations } from '../shared/mesh/asset.js';
import { HOLE_EDGES, REPAIR_STEPS, repairMesh, suggestRepair } from '../shared/mesh/repair.js';
import { acceptedAsSolid, contactArea } from '../shared/mesh/solid.js';
import { blobMesh } from '../server/gen/mock.js';
import { startTestApp } from './helpers.js';

before(() => loadKernel());

// 1 辺 size の立方体（閉じていて、面は外向き）。at は最小の角の位置
const cube = (size = 2, at = [0, 0, 0]) => ({
  v: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map((p) => p.map((n, k) => n * size + at[k])),
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});
const join = (a, b) => ({ v: [...a.v, ...b.v], f: [...a.f, ...b.f.map((t) => t.map((i) => i + a.v.length))] });
const inverted = (mesh) => ({ v: mesh.v, f: mesh.f.map(([a, b, c]) => [a, c, b]) });
const ops = (list) => {
  const result = validateOperations(list);
  assert.equal(result.ok, true, result.message);
  return result.operations;
};
const near = (actual, expected, tolerance, label) => assert.ok(Math.abs(actual - expected) <= tolerance, `${label ?? ''} ${actual} ≠ ${expected} (±${tolerance})`);
const printer = { name: 'test', build: [256, 256, 260] };
const assetOf = (operations) => ({ operations });

test('修復 clean: 同じ頂点を 2 度使う面・重複した面・厚みゼロの膜を取り除く', () => {
  const base = cube();
  const dirty = { v: base.v, f: [...base.f, [0, 0, 1], [4, 5, 6], [0, 6, 2], [0, 2, 6]] };
  assert.equal(checkMesh(dirty).watertight, false);
  const { mesh, detail } = repairMesh(dirty, { steps: ['clean'] });
  assert.equal(detail.removedFaces, 4, '面 [0,0,1]、重複 1 枚、逆向きの対 2 枚');
  assert.deepEqual([detail.before.watertight, detail.after.watertight], [false, true]);
  near(checkMesh(mesh).volume, 8, 1e-9);
  assert.deepEqual(base, cube(), '元のメッシュは変えない');
});

test('修復 orient: 隣り合う面の向きをそろえ、全体が裏返っていれば反転する。空洞の向きの関係は保つ', () => {
  const base = cube();
  const mixed = { v: base.v, f: base.f.map((t, i) => (i % 3 === 0 ? [t[0], t[2], t[1]] : t)) };
  assert.ok(checkMesh(mixed).misorientedEdges > 0);
  const fixed = repairMesh(mixed, { steps: ['orient'] });
  assert.deepEqual([fixed.detail.after.watertight, fixed.detail.flippedFaces, fixed.detail.orientationConflicts], [true, 4, 0]);
  near(checkMesh(fixed.mesh).volume, 8, 1e-9);

  const inside = repairMesh(inverted(base), { steps: ['orient'] });
  assert.deepEqual([inside.detail.before.inverted, inside.detail.after.inverted, inside.detail.flippedFaces, inside.detail.after.watertight], [true, false, 12, true]);
  near(checkMesh(inside.mesh).volume, 8, 1e-9);

  // 中空の箱: 外側（外向き）+ 空洞（内向き）。空洞を外向きに直してはいけない
  const hollow = join(cube(10), inverted(cube(4, [3, 3, 3])));
  near(checkMesh(hollow).volume, 1000 - 64, 1e-9);
  const kept = repairMesh(hollow, { steps: ['orient'] });
  assert.deepEqual([kept.detail.flippedFaces, kept.detail.inwardComponents], [0, 1]);
  near(checkMesh(kept.mesh).volume, 1000 - 64, 1e-9);
  // 全体が裏返った中空の箱は、関係を保ったまま反転する
  const flipped = repairMesh(inverted(hollow), { steps: ['orient'] });
  near(checkMesh(flipped.mesh).volume, 1000 - 64, 1e-9);
  assert.deepEqual([flipped.detail.flippedFaces, flipped.detail.inwardComponents], [24, 1]);
});

test('修復 holes: 単純な輪の穴を塞ぐ。長い縁（開いた形）と枝分かれした縁は塞がない', () => {
  const base = cube();
  // 上面（2 枚）と側面の 1 枚を外す: 四角い穴（縁 4 本）と三角の穴（縁 3 本）…は辺を共有しないよう別の面を選ぶ
  const open = { v: base.v, f: base.f.filter((_, i) => i !== 2 && i !== 3 && i !== 0) };
  const check = checkMesh(open);
  assert.ok(check.boundaryEdges > 0 && !check.watertight);
  assert.deepEqual(suggestRepair(check), { needed: ['holes'], optional: [] });
  const { mesh, detail } = repairMesh(open, { steps: ['holes'] });
  assert.deepEqual([detail.filledHoles, detail.addedFaces, detail.largestFilled, detail.skippedLong, detail.after.watertight], [2, 5, 4, 0, true]);
  near(checkMesh(mesh).volume, 8, 1e-9, '平らな穴を塞いでも体積は変わらない');
  assert.equal(mesh.v.length, 9, '四角い穴の中心に頂点を 1 つ足す');
  // 縁の長さの上限より長い穴は塞がない（器の口を塞いで別の形にしない）
  const limited = repairMesh(open, { steps: ['holes'], holeEdges: 3 });
  assert.deepEqual([limited.detail.filledHoles, limited.detail.skippedLong, limited.detail.after.watertight], [1, 1, false]);
  assert.equal(limited.detail.after.boundaryEdges, 4);
  // 1 点でつながった 2 つの穴（縁が枝分かれする）は塞がない
  const pinched = { v: base.v, f: base.f.filter((_, i) => i !== 2 && i !== 9) }; // 面 [4,5,6] と [2,7,6]: 頂点 6 だけを共有
  const tangled = repairMesh(pinched, { steps: ['holes'] });
  assert.equal(tangled.detail.filledHoles, 0);
  assert.ok(tangled.detail.skippedTangled > 0);
  assert.equal(tangled.detail.after.boundaryEdges, 6);
});

test('修復 debris: 表面積が最大の塊だけを残す。適用の順序は固定で、結果は決定論的', () => {
  const blob = blobMesh(3);
  const withDebris = join(blob, cube(0.05, [3, 3, 3]));
  const check = checkMesh(withDebris);
  assert.equal(check.components, 2);
  assert.deepEqual(suggestRepair(check), { needed: [], optional: ['debris'] }, '破片の除去は形を変え得るので、提案は任意の側');
  const { mesh, detail } = repairMesh(withDebris, { steps: ['debris'] });
  assert.deepEqual([detail.removedComponents, detail.removedDebrisFaces, detail.after.components, detail.after.watertight], [1, 12, 1, true]);
  assert.equal(mesh.v.length, blob.v.length, '使われなくなった頂点も捨てる');
  near(checkMesh(mesh).volume, checkMesh(blob).volume, 1e-9);
  // まとめて: 裏返った本体 + 破片 + 穴 → 閉じた立体。手順の並べ方に関係なく同じ結果
  const broken = join(inverted({ v: blob.v, f: blob.f.slice(0, -1) }), cube(0.05, [3, 3, 3]));
  const all = repairMesh(broken, { steps: [...REPAIR_STEPS].reverse() });
  assert.deepEqual(all.detail.steps, REPAIR_STEPS);
  assert.equal(all.detail.after.watertight, true);
  near(checkMesh(all.mesh).volume, checkMesh(blob).volume, 1e-9);
  assert.deepEqual(repairMesh(broken, { steps: REPAIR_STEPS }).mesh, all.mesh);
  assert.throws(() => repairMesh({ v: [[0, 0, 0]], f: [[0, 0, 0]] }, { steps: ['clean'] }), /面が残りません/);
});

test('操作の検証: 修復・平坦化・穴あけの語彙は閉じている。mm の加工は大きさを決めたあとで、そのあと大きさは変えられない', () => {
  const size = { op: 'scale', axis: 'z', to: 100 };
  assert.deepEqual(ops([{ op: 'repair', steps: ['holes', 'clean'] }, size, { op: 'flatten', depth: 2.04 }, { op: 'drill', axis: 'z', at: [0, -0.04], diameter: 6 }, { op: 'orient', up: '+z' }]), [
    { op: 'repair', steps: ['clean', 'holes'], holeEdges: HOLE_EDGES.default }, size, { op: 'flatten', depth: 2 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 6 }, { op: 'orient', up: '+z' },
  ]);
  const bad = [
    [{ op: 'repair' }], [{ op: 'repair', steps: [] }], [{ op: 'repair', steps: ['magic'] }], [{ op: 'repair', steps: ['clean', 'clean'] }], [{ op: 'repair', steps: ['holes'], holeEdges: 2 }],
    [{ op: 'repair', steps: ['holes'], holeEdges: 1e9 }], [{ op: 'repair', steps: ['holes'], code: 'x' }],
    [size, { op: 'flatten' }], [size, { op: 'flatten', depth: 0 }], [size, { op: 'flatten', depth: 500 }], [size, { op: 'flatten', depth: 2, plane: [0, 0, 1] }],
    [size, { op: 'drill', axis: 'w', at: [0, 0], diameter: 5 }], [size, { op: 'drill', axis: 'z', at: [0], diameter: 5 }], [size, { op: 'drill', axis: 'z', at: [0, NaN], diameter: 5 }],
    [size, { op: 'drill', axis: 'z', at: [0, 0], diameter: 0.1 }], [size, { op: 'drill', axis: 'z', at: [0, 0], diameter: 5, depth: 3 }],
    [{ op: 'hollow', wall: 2 }], [{ op: 'script', code: '1' }],
  ];
  for (const list of bad) assert.equal(validateOperations(list).ok, false, JSON.stringify(list));
  assert.match(validateOperations([{ op: 'flatten', depth: 2 }]).message, /先に大きさ/);
  assert.match(validateOperations([{ op: 'stretch', factors: [2, 2, 2] }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }]).message, /先に大きさ/, '引き伸ばしだけでは mm が決まらない');
  assert.match(validateOperations([size, { op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }, { op: 'scale', axis: 'z', to: 50 }]).message, /あとで大きさを変えることはできません/);
  assert.match(validateOperations([size, { op: 'flatten', depth: 2 }, { op: 'stretch', factors: [1, 1, 2] }]).message, /あとで大きさを変えることはできません/);
});

test('底面の平坦化: 底を切り落として接地面を作る。適用前後の接地面積と体積が分かり、操作を外せば元に戻る', () => {
  const original = blobMesh(7);
  const snapshot = JSON.stringify(original);
  const sized = applyOperations(original, ops([{ op: 'scale', axis: 'z', to: 100 }]));
  const flat = applyOperations(original, ops([{ op: 'scale', axis: 'z', to: 100 }, { op: 'flatten', depth: 5 }]));
  assert.equal(JSON.stringify(original), snapshot, '元のメッシュは変えない');
  const check = checkMesh(flat.mesh);
  assert.equal(check.watertight, true);
  near(check.dimensions[2], 95, 1e-3, '高さ');
  near(check.min[2], 0, 1e-9, '底は造形面');
  const step = flat.steps[1];
  assert.equal(step.op, 'flatten');
  assert.deepEqual([step.before[2], step.after[2]], [100, 95]);
  assert.ok(step.detail.contactBefore < 5, `平坦化の前は、ほぼ点で接している（${step.detail.contactBefore} mm²）`);
  assert.ok(step.detail.contactAfter > 200, `接地面 ${step.detail.contactAfter} mm²`);
  near(step.detail.contactAfter, contactArea(flat.mesh), 0.01);
  near(checkMesh(sized.mesh).volume - check.volume, step.detail.removedVolume, 0.5, '切り落とした体積');
  assert.ok(step.detail.removedVolume > 0);
  // 取り消し = 操作を外す。元の結果に戻る
  assert.deepEqual(applyOperations(original, ops([{ op: 'scale', axis: 'z', to: 100 }])).mesh, sized.mesh);
  // 決定論的
  assert.deepEqual(applyOperations(original, ops([{ op: 'scale', axis: 'z', to: 100 }, { op: 'flatten', depth: 5 }])).mesh, flat.mesh);
  // 形のほとんどを切り落とす指定は断る
  assert.throws(() => applyOperations(original, ops([{ op: 'scale', axis: 'z', to: 20 }, { op: 'flatten', depth: 19 }])), /大きすぎます/);
});

test('穴あけ: 指定した向き・位置・直径で貫通する。当たらない穴・閉じていない形は断る', () => {
  const box = cube(2);
  const size = { op: 'scale', axis: 'z', to: 40 };
  const polygonArea = (d) => 0.5 * 64 * (d / 2) ** 2 * Math.sin((2 * Math.PI) / 64); // 64 角形の穴
  for (const axis of ['x', 'y', 'z']) {
    const { mesh, steps } = applyOperations(box, ops([size, { op: 'drill', axis, at: [0, 0], diameter: 10 }]));
    const check = checkMesh(mesh);
    assert.equal(check.watertight, true, axis);
    near(check.volume, 40 ** 3 - polygonArea(10) * 40, 1, `${axis}: 体積`);
    assert.deepEqual([steps[1].detail.genusBefore, steps[1].detail.genusAfter], [0, 1], `${axis}: 貫通している`);
    near(steps[1].detail.removedVolume, polygonArea(10) * 40, 1, `${axis}: 取り除いた体積`);
    assert.deepEqual(steps[1].before, steps[1].after, '外寸は変わらない');
  }
  // 位置: z 向きの穴を x に +10mm ずらす → 穴の壁は中心 (10, 0) から 5mm の位置にある
  const shifted = applyOperations(box, ops([size, { op: 'drill', axis: 'z', at: [10, 0], diameter: 10 }])).mesh;
  const wall = shifted.v.filter((p) => Math.abs(Math.hypot(p[0] - 10, p[1]) - 5) < 1e-3);
  assert.ok(wall.length >= 128, `穴の壁の頂点 ${wall.length}`);
  assert.ok(shifted.v.every((p) => Math.hypot(p[0] - 10, p[1]) > 5 - 1e-3), '穴の中に頂点は無い');
  // x 向きの穴: at は [y, z]。z に +10mm → 高さ 30mm（中心 20 + 10）を通る
  const side = applyOperations(box, ops([size, { op: 'drill', axis: 'x', at: [0, 10], diameter: 10 }])).mesh;
  assert.ok(side.v.filter((p) => Math.abs(Math.hypot(p[1], p[2] - 30) - 5) < 1e-3).length >= 128);
  // 2 つあければ 2 つ貫通する
  const two = applyOperations(box, ops([size, { op: 'drill', axis: 'z', at: [-10, 0], diameter: 6 }, { op: 'drill', axis: 'z', at: [10, 0], diameter: 6 }]));
  assert.equal(two.steps[2].detail.genusAfter, 2);
  // 形に当たらない穴
  assert.throws(() => applyOperations(box, ops([size, { op: 'drill', axis: 'z', at: [200, 0], diameter: 10 }])), /形に当たっていません/);
  // 閉じていない形には使えない（先に修復する）
  const open = { v: box.v, f: box.f.slice(0, -2) };
  assert.throws(() => applyOperations(open, ops([size, { op: 'drill', axis: 'z', at: [0, 0], diameter: 10 }])), /閉じた立体にしか使えません/);
  assert.throws(() => applyOperations(open, ops([size, { op: 'flatten', depth: 2 }])), /閉じた立体にしか使えません/);
  const repaired = applyOperations(open, ops([{ op: 'repair', steps: ['holes'] }, size, { op: 'drill', axis: 'z', at: [0, 0], diameter: 10 }]));
  assert.equal(checkMesh(repaired.mesh).watertight, true);
  assert.deepEqual(repaired.steps.map((step) => step.op), ['repair', 'scale', 'drill']);
  assert.equal(repaired.steps[0].detail.filledHoles, 1);
});

test('アセットの検査: 形状カーネルが立体として受け取れたかと、効きそうな修復を返す', () => {
  const original = blobMesh(7);
  const report = (mesh, operations) => {
    const list = ops(operations);
    return assetReport(assetOf(list), applyOperations(mesh, list).mesh, printer);
  };
  const good = report(original, [{ op: 'scale', axis: 'z', to: 100 }, { op: 'flatten', depth: 3 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 8 }]);
  assert.deepEqual([good.exportable, good.solid, good.editable, good.repair], [true, true, 'operations-only', { needed: [], optional: [] }]);
  assert.deepEqual(good.unverified, ['自己交差', '肉厚', '内部に隠れた面', '印刷できるかどうか'], '加工しても、検査していない項目は変わらない');
  const open = { v: original.v, f: original.f.slice(0, -1) };
  const broken = report(open, [{ op: 'scale', axis: 'z', to: 100 }]);
  assert.deepEqual([broken.exportable, broken.solid, broken.repair], [false, null, { needed: ['holes'], optional: [] }]);
  const fixed = report(open, [{ op: 'repair', steps: ['holes'] }, { op: 'scale', axis: 'z', to: 100 }]);
  assert.deepEqual([fixed.exportable, fixed.solid], [true, true]);
  assert.equal(acceptedAsSolid(open), false);
});

test('API: 修復・平坦化・穴あけは操作の一覧を置き換えるだけ。生成はやり直さず、成立しない加工は保存しない', async () => {
  const app = await startTestApp();
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'mesh-ops-0001' });
    assert.equal(created.status, 201);
    const id = created.data.job.assetId;
    const put = (operations) => app.call('PUT', `/api/gen/assets/${id}/operations`, { operations });
    const size = { op: 'scale', axis: 'z', to: 80 };
    const worked = await put([size, { op: 'flatten', depth: 4 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 6 }]);
    assert.equal(worked.status, 200);
    const { asset, steps, report } = worked.data.asset;
    assert.deepEqual(asset.operations.map((operation) => operation.op), ['scale', 'flatten', 'drill']);
    assert.deepEqual([report.exportable, report.solid, report.metrics.dimensions[2]], [true, true, 76]);
    assert.ok(steps[1].detail.contactAfter > steps[1].detail.contactBefore);
    assert.equal(steps[2].detail.genusAfter, 1);
    assert.equal(asset.original.sha256, created.data.asset.asset.original.sha256, '元のメッシュは同じ（生成はやり直していない）');
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200);
    // 成立しない加工は 400 で、保存されている操作は変わらない
    const miss = await put([size, { op: 'drill', axis: 'z', at: [400, 0], diameter: 6 }]);
    assert.deepEqual([miss.status, miss.data.error.code], [400, 'invalid_request']);
    assert.match(miss.data.error.message, /形に当たっていません/);
    const order = await put([{ op: 'flatten', depth: 4 }, size]);
    assert.equal(order.status, 400);
    assert.match(order.data.error.message, /先に大きさ/);
    assert.deepEqual((await app.call('GET', `/api/gen/assets/${id}`)).data.asset.asset.operations.map((operation) => operation.op), ['scale', 'flatten', 'drill']);
    // 取り消し: 操作を外す
    const undone = await put([size]);
    assert.deepEqual([undone.data.asset.report.metrics.dimensions[2], undone.data.asset.steps.length], [80, 1]);
    assert.equal(app.jobs.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 1, '生成は 1 回だけ');
  } finally { await app.close(); }
});
