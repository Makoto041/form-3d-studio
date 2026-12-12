// 外部メッシュの修復（面のつながり）と加工（底面の平坦化・貫通穴）。どれも決定論的な操作で、生成はやり直さない。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { loadKernel } from '../shared/kernel.js';
import { checkMesh } from '../shared/mesh/check.js';
import { HEAVY_OPERATIONS, MIN_MEAN_THICKNESS, applyOperations, assetReport, validateOperations } from '../shared/mesh/asset.js';
import { FILL_WARN_PERCENT, FILL_WORK_LIMIT, HOLE_EDGES, LID_CHECK_WORK_LIMIT, REPAIR_STEPS, repairMesh, suggestRepair } from '../shared/mesh/repair.js';
import { triangulatePolygon } from '../shared/mesh/polygon.js';
import { DRILL_MIN_DEPTH, KERNEL_TOLERANCE, acceptedAsSolid, confirmDrilled, contactArea, drillHole, flattenBase } from '../shared/mesh/solid.js';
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
  assert.deepEqual(suggestRepair(check), { needed: ['holes'], optional: [], notes: [] });
  const { mesh, detail } = repairMesh(open, { steps: ['holes'] });
  assert.deepEqual([detail.filledHoles, detail.addedFaces, detail.largestFilled, detail.skippedLong, detail.after.watertight], [2, 3, 4, 0, true]);
  near(checkMesh(mesh).volume, 8, 1e-9, '平らな穴を塞いでも体積は変わらない');
  assert.equal(mesh.v.length, 8, '頂点は足さない（四角い穴は 2 枚、三角の穴は 1 枚の三角形で塞ぐ）');
  assert.deepEqual([detail.skippedShape, detail.filledByCentre, detail.filledCurved], [0, 0, 0]);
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
  assert.deepEqual(suggestRepair(check), { needed: [], optional: ['debris'], notes: [] }, '破片の除去は形を変え得るので、提案は任意の側');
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
  assert.deepEqual([good.exportable, good.solid, good.editable, good.repair], [true, true, 'operations-only', { needed: [], optional: [], notes: [] }]);
  assert.deepEqual(good.unverified, ['自己交差', '肉厚', '内部に隠れた面', '印刷できるかどうか'], '加工しても、検査していない項目は変わらない');
  const open = { v: original.v, f: original.f.slice(0, -1) };
  const broken = report(open, [{ op: 'scale', axis: 'z', to: 100 }]);
  assert.deepEqual([broken.exportable, broken.solid, broken.repair], [false, null, { needed: ['holes'], optional: [], notes: [] }]);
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

// ---------------------------------------------------------------- 独立レビューの指摘（PR #8）の回帰テスト

/** 11 × 11 の格子の 1 枚の面 z = curve · (x² + y²)（x, y は -5〜5）。開いた形（シート）。 */
const sheetMesh = (curve) => {
  const N = 10;
  const v = [];
  const f = [];
  for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) v.push([i - N / 2, j - N / 2, curve * ((i - N / 2) ** 2 + (j - N / 2) ** 2)]);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const a = j * (N + 1) + i;
      f.push([a, a + N + 2, a + 1], [a, a + N + 1, a + N + 2]);
    }
  }
  return { v, f };
};
/** 低ポリの半球の器（口が開いている。面は外向き）。 */
const bowlMesh = (around = 24, rings = 8) => {
  const v = [[0, 0, -1]];
  for (let j = 1; j <= rings; j++) {
    for (let i = 0; i < around; i++) {
      const phi = (Math.PI / 2) * (j / rings);
      const theta = (2 * Math.PI * i) / around;
      v.push([Math.sin(phi) * Math.cos(theta), Math.sin(phi) * Math.sin(theta), -Math.cos(phi)]);
    }
  }
  const ring = (j, i) => 1 + (j - 1) * around + (i % around);
  const f = [];
  for (let i = 0; i < around; i++) {
    f.push([0, ring(1, i + 1), ring(1, i)]);
    for (let j = 1; j < rings; j++) f.push([ring(j, i), ring(j + 1, i + 1), ring(j, i + 1)], [ring(j, i), ring(j + 1, i), ring(j + 1, i + 1)]);
  }
  return { v, f };
};
const fullReport = (mesh, operations) => {
  const list = ops(operations);
  const applied = applyOperations(mesh, list);
  return assetReport(assetOf(list), applied.mesh, printer, applied.steps);
};

test('F1: 厚みの無い開いた面（シート）を holes で塞いだ形は、平均の厚みの目安で止まり、書き出せない', () => {
  // 指摘の再現: z = 1e-5·(x²+y²) の 1 枚の面を塞いで 100mm に → 100 × 100 × 0.01mm が書き出し可だった。
  // いまは、塞ぐと面とほぼ平行に向かい合う薄すぎる膜（輪郭の大きさの 1/1000 未満）になるので、そもそも塞がない
  const flat = fullReport(sheetMesh(1e-5), [{ op: 'repair', steps: ['holes'] }, { op: 'scale', axis: 'x', to: 100 }]);
  assert.deepEqual([flat.exportable, flat.check.watertight], [false, false]);
  assert.ok(flat.issues.some((issue) => issue.id === 'holes_thin'));
  // 厚みの目安は、塞いで閉じても厚みの足りない形で確かめる（z = 1e-3·(x²+y²)。深さは輪郭の 1/1000 を超えるので塞ぐ）
  const sheet = sheetMesh(1e-3);
  const report = fullReport(sheet, [{ op: 'repair', steps: ['holes'] }, { op: 'scale', axis: 'x', to: 100 }]);
  assert.deepEqual(report.metrics.dimensions, [100, 100, 0.5]);
  assert.equal(report.check.watertight, true, '面のつながりとしては閉じている（だから厚みの目安が要る）');
  assert.deepEqual([report.exportable, report.level], [false, 'error']);
  assert.ok(report.blocking.includes('thin'), JSON.stringify(report.blocking));
  assert.ok(report.metrics.meanThicknessMm < MIN_MEAN_THICKNESS);
  assert.match(report.issues.find((issue) => issue.id === 'thin').text, /平均の厚みの目安/);
  // 塞いだ面積が表面積とほぼ同じ → 「開いた形を塞いだ可能性」の注意
  const filled = report.issues.find((issue) => issue.id === 'filled_large');
  assert.equal(filled?.level, 'warn');
  assert.match(filled.text, /開いた形/);
  // 提案: holes は needed ではなく optional。理由を文面で示す
  const suggested = suggestRepair(checkMesh(sheet), sheet);
  assert.deepEqual([suggested.needed, suggested.optional], [[], ['holes']]);
  assert.match(suggested.notes[0], /開いた形/);
  // 曲がったシート（厚みのあるレンズになる）は厚みでは止まらないが、注意は出る
  const lens = fullReport(sheetMesh(0.02), [{ op: 'repair', steps: ['holes'] }, { op: 'scale', axis: 'x', to: 100 }]);
  assert.deepEqual([lens.exportable, lens.level], [true, 'warn']);
  assert.ok(lens.issues.some((issue) => issue.id === 'filled_large'));
  // 低ポリの器の口（縁 24 本で、縁の長さの上限には掛からない）も、塞ぐ面積の割合で optional に回る
  const bowl = bowlMesh();
  const bowlCheck = checkMesh(bowl);
  assert.equal(bowlCheck.boundaryEdges, 24);
  assert.deepEqual(suggestRepair(bowlCheck, bowl).optional, ['holes']);
  const capped = repairMesh(bowl, { steps: ['holes'] });
  assert.ok(capped.detail.filledPercent > 40 && capped.detail.filledLarge, `${capped.detail.filledPercent}`);
  // 本物の小さな穴（面 1 枚の欠け）は、これまでどおり needed で、注意も出ない
  const blob = blobMesh(7);
  const chipped = { v: blob.v, f: blob.f.slice(0, -1) };
  assert.deepEqual(suggestRepair(checkMesh(chipped), chipped), { needed: ['holes'], optional: [], notes: [] });
  const fixed = fullReport(chipped, [{ op: 'repair', steps: ['holes'] }, { op: 'scale', axis: 'z', to: 100 }]);
  assert.deepEqual([fixed.exportable, fixed.level], [true, 'ok']);
  const share = applyOperations(chipped, ops([{ op: 'repair', steps: ['holes'] }])).steps[0].detail.filledPercent;
  assert.ok(share < FILL_WARN_PERCENT, `${share}`);
});

test('F1: 平均の厚みの目安の上下限（板の厚み 0.5mm は通り、0.3mm は止まる。大きさが未定なら出さない）', () => {
  const plate = (thickness) => ({ v: cube(1).v.map(([x, y, z]) => [x, y, z * thickness / 100]), f: cube(1).f });
  const ok = fullReport(plate(0.5), [{ op: 'scale', axis: 'x', to: 100 }]);
  assert.deepEqual(ok.metrics.dimensions, [100, 100, 0.5]);
  assert.equal(ok.exportable, true);
  near(ok.metrics.meanThicknessMm, (2 * 100 * 100 * 0.5) / (2 * 100 * 100 + 4 * 100 * 0.5), 0.01, '2V/A');
  const thin = fullReport(plate(0.3), [{ op: 'scale', axis: 'x', to: 100 }]);
  assert.deepEqual([thin.exportable, thin.blocking], [false, ['thin']]);
  const unsized = fullReport(plate(0.3), []);
  assert.equal(unsized.metrics.meanThicknessMm, null, '単位の無い数値で厚みを判定しない');
  assert.ok(!unsized.blocking.includes('thin'));
  // 普通の形（mock の塊を 100mm）は十分に厚い
  const blob = fullReport(blobMesh(7), [{ op: 'scale', axis: 'z', to: 100 }]);
  assert.ok(blob.metrics.meanThicknessMm > 10 && blob.exportable);
});

test('F3: 穴あけの「当たっていない」判定は同じ精度（カーネル上の体積）どうしで比べる。float32 で表せない大きさでも、外れた穴を断る', () => {
  // 指摘の再現: 97.3mm に合わせた塊の、外寸の角の近く（形の外）への穴。float64 と float32 の体積の差 0.00026mm³ を
  // 「取り除いた体積」と取り違えて、貫通していない穴あけが成功していた
  const blob = blobMesh(1);
  assert.throws(() => applyOperations(blob, ops([{ op: 'scale', axis: 'longest', to: 97.3 }, { op: 'drill', axis: 'z', at: [43.8, 43.8], diameter: 1 }])), /形に当たっていません/);
  // かすめるだけの穴（取り除く体積が、断面積 × 0.1mm 未満）も断る。半分かかる穴はあけられる
  const box = cube(40, [-20, -20, 0]);
  const area = Math.PI * 5 ** 2;
  assert.throws(() => drillHole(box, { axis: 'z', at: [24.99, 0], diameter: 10 }), /形に当たっていません/);
  const half = drillHole(box, { axis: 'z', at: [20, 0], diameter: 10 });
  assert.ok(half.detail.removedVolume > area * DRILL_MIN_DEPTH);
  assert.equal(half.detail.throughHoles, 0, '縁にかかる溝は貫通ではない');
});

test('F4: 重い操作の件数に上限（修復 1・平坦化 1・穴あけ 8）。超えたら理由つきで断る', () => {
  const size = { op: 'scale', axis: 'z', to: 100 };
  const drill = (i) => ({ op: 'drill', axis: 'z', at: [i * 2 - 8, 0], diameter: 1 });
  assert.deepEqual(HEAVY_OPERATIONS, { repair: 1, flatten: 1, drill: 8 });
  assert.equal(validateOperations([size, ...Array.from({ length: 8 }, (_, i) => drill(i))]).ok, true);
  const tooMany = validateOperations([size, ...Array.from({ length: 9 }, (_, i) => drill(i))]);
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.message, /穴あけは 8 件まで/);
  assert.match(tooMany.message, /数秒/);
  assert.match(validateOperations([{ op: 'repair', steps: ['clean'] }, { op: 'repair', steps: ['holes'] }]).message, /修復は 1 件まで.*まとめて選べます/);
  assert.match(validateOperations([size, { op: 'flatten', depth: 1 }, { op: 'flatten', depth: 1 }]).message, /平坦化は 1 件まで/);
});

test('F4: 組み立て結果は（元のメッシュ, 操作一覧）ごとに直近 2 件だけ持ち、表示のたびに適用し直さない', async () => {
  const app = await startTestApp();
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '花瓶', providerId: 'mock-creative', idempotencyKey: 'mesh-ops-cache1' });
    const id = created.data.job.assetId;
    const first = await app.jobs.build(id);
    assert.equal((await app.jobs.build(id)).mesh, first.mesh, '同じ操作一覧なら、持っておいた結果をそのまま返す');
    const put = (operations) => app.call('PUT', `/api/gen/assets/${id}/operations`, { operations });
    const sized = await put([{ op: 'scale', axis: 'z', to: 80 }]);
    assert.equal(sized.status, 200);
    const built = await app.jobs.build(id);
    assert.equal(built.report.metrics.dimensions[2], 80);
    assert.equal((await app.jobs.build(id)).mesh, built.mesh, '保存のときに適用した結果を、続く表示でも使う');
    assert.deepEqual((await app.call('GET', `/api/gen/assets/${id}`)).data.asset.report, JSON.parse(JSON.stringify(sized.data.asset.report)));
    for (const to of [60, 70, 90]) assert.equal((await put([{ op: 'scale', axis: 'z', to }])).status, 200);
    assert.ok(app.jobs.builds.size <= 2, `持っている件数 ${app.jobs.builds.size}`);
    assert.equal((await app.jobs.build(id)).report.metrics.dimensions[2], 90, '操作を変えれば、別の結果');
  } finally { await app.close(); }
});

test('F5: 加工の結果も検査し直し、立体として成立しない結果は適用しない', () => {
  // 実測で見つけた例: 35,700 面の塊に 1mm の穴を 3 つ（3 つめの結果に、カーネルが面積ゼロの面を 2 枚出す）。
  // 以前は保存でき、書き出せない状態になって、次の加工も「閉じた立体にしか使えません」で行き止まりになった
  // （座標の丸めに依存するので、造形面に置いた形に drillHole を直接使って再現する）
  const placed = applyOperations(blobMesh(7, { around: 150, stacks: 120 }), ops([{ op: 'scale', axis: 'z', to: 100 }])).mesh;
  const first = drillHole(placed, { axis: 'z', at: [-8, 0], diameter: 1 });
  const second = drillHole(first.mesh, { axis: 'z', at: [4, 0], diameter: 1 }, { check: first.check });
  assert.equal(second.check.watertight, true, '2 つめまでは成立する');
  assert.throws(() => drillHole(second.mesh, { axis: 'x', at: [0, 4], diameter: 1 }), /この穴あけの結果は立体として成立しないため、適用しませんでした.*面積ゼロ/);
});

test('F6: 形状カーネルが立体として受け取れない形（solid === false）は書き出せない', () => {
  // 検査（float64）では閉じた立体だが、カーネル（float32）では、原点から離れた 2e-6 の立方体がつぶれて空になる
  const speck = cube(2e-6, [100, 0, 0]);
  assert.equal(checkMesh(speck).watertight, true);
  const report = assetReport(assetOf(ops([{ op: 'scale', axis: 'x', to: 100 }])), speck, printer);
  assert.equal(report.solid, false);
  assert.equal(report.exportable, false);
  assert.ok(report.blocking.includes('kernel_rejected'), JSON.stringify(report.blocking));
});

test('F7: 修復 orient は、入れ子の深さに合わない塊だけを反転する（離れた裏返った塊を直し、空洞は保つ）', () => {
  // 指摘の再現: 外向きの立方体 + 離れた位置の裏返った立方体。以前は合計の体積が正なので何もせず、書き出せないままだった
  const mixed = join(cube(10), inverted(cube(4, [20, 0, 0])));
  assert.equal(checkMesh(mixed).invertedShells, 1);
  assert.deepEqual(suggestRepair(checkMesh(mixed)).needed, ['orient']);
  const fixed = repairMesh(mixed, { steps: ['orient'] });
  const after = checkMesh(fixed.mesh);
  assert.deepEqual([after.watertight, after.invertedShells], [true, 0]);
  near(after.volume, 1000 + 64, 1e-9);
  assert.deepEqual([fixed.detail.orientedBy, fixed.detail.flippedShells, fixed.detail.flippedFaces, fixed.detail.inwardComponents, fixed.detail.undecidedShells], ['shells', 1, 12, 0, 0]);
  // 空洞（内側の逆向き）は保つ。内側が外向きのまま（二重の立体）なら、深さに合わせて空洞の向きにする
  const hollow = join(cube(10), inverted(cube(4, [3, 3, 3])));
  const kept = repairMesh(hollow, { steps: ['orient'] });
  assert.deepEqual([kept.detail.flippedFaces, kept.detail.inwardComponents], [0, 1]);
  near(checkMesh(kept.mesh).volume, 1000 - 64, 1e-9);
  const doubled = repairMesh(join(cube(10), cube(4, [3, 3, 3])), { steps: ['orient'] });
  assert.deepEqual([doubled.detail.after.watertight, doubled.detail.flippedShells, doubled.detail.inwardComponents], [true, 1, 1]);
  // 穴のある裏返った塊: 閉じる前は全体でしか向きを決められないので、holes で閉じたあとで塊ごとにやり直す
  const open = join(cube(10), inverted({ v: cube(4, [20, 0, 0]).v, f: cube(4, [20, 0, 0]).f.slice(0, -1) }));
  const both = repairMesh(open, { steps: ['orient', 'holes'] });
  assert.deepEqual([both.detail.after.watertight, both.detail.orientedBy, both.detail.after.boundaryEdges], [true, 'shells', 0]);
  near(checkMesh(both.mesh).volume, 1000 + 64, 1e-9);
  assert.equal(both.detail.flippedFaces, 11, '入力の面のうち向きが変わったのは、裏返った塊の 11 枚（塞いだ面は数えない）');
  // アセットとして: 修復を足せば書き出せる
  assert.equal(fullReport(mixed, [{ op: 'repair', steps: ['orient'] }, { op: 'scale', axis: 'longest', to: 50 }]).exportable, true);
});

test('F8: 穴あけの throughHoles は「増えた貫通の数」。塊が複数でも負にならず、切り離しただけなら 0', () => {
  // 2 つの立方体（塊 2 つ）の大きいほうに貫通穴 → カーネルの genus は -1 → 0 で、以前の genusAfter（0）は貫通の数ではなかった
  const pair = join(cube(40, [-20, -20, 0]), cube(10, [40, -5, 0]));
  const through = drillHole(pair, { axis: 'z', at: [-15, 0], diameter: 10 }); // 外寸の中心は x = 15
  assert.deepEqual([through.detail.genusBefore, through.detail.genusAfter, through.detail.throughHoles], [-1, 0, 1]);
  // 角を切り離すだけの穴: 塊が増えて genus は -1 になるが、貫通は増えていない
  const corner = drillHole(cube(40, [-20, -20, 0]), { axis: 'z', at: [-19.5, -19.5], diameter: 1 });
  assert.deepEqual([corner.detail.genusAfter, corner.detail.throughHoles, checkMesh(corner.mesh).components], [-1, 0, 2]);
  // 1 つの立方体に 2 つ → 1 つずつ増える
  const size = { op: 'scale', axis: 'z', to: 40 };
  const two = applyOperations(cube(2), ops([size, { op: 'drill', axis: 'z', at: [-10, 0], diameter: 6 }, { op: 'drill', axis: 'z', at: [10, 0], diameter: 6 }]));
  assert.deepEqual(two.steps.slice(1).map((step) => step.detail.throughHoles), [1, 1]);
});

test('F9: 修復は大きさ（scale）より前に限る（修復で外寸が変わり、指定した大きさが守られないため）', () => {
  const size = { op: 'scale', axis: 'longest', to: 100 };
  const repair = { op: 'repair', steps: ['debris'] };
  const late = validateOperations([size, repair]);
  assert.equal(late.ok, false);
  assert.match(late.message, /operations\[1\]: 修復は大きさ（scale）より前/);
  assert.equal(validateOperations([size, { op: 'stretch', factors: [1, 1, 2] }, repair]).ok, false);
  assert.equal(validateOperations([{ op: 'stretch', factors: [1, 1, 2] }, repair, size]).ok, true);
  // 前に置けば、指定した大きさが守られる（破片を取り除いてから大きさを合わせる）
  const withDebris = join(blobMesh(3), cube(0.05, [30, 0, 0]));
  const result = applyOperations(withDebris, ops([repair, size]));
  near(Math.max(...checkMesh(result.mesh).dimensions), 100, 1e-6);
});

test('F2 の残り: 平坦化で切り落とす体積がほぼ 0 なら断る（底の位置に形が無い）', () => {
  // 面に使われない頂点が下にあると、外寸の底がずれて、切る高さに形が無い（読み取り時には捨てるが、直接渡された場合）
  const box = cube(10);
  const loose = { v: [...box.v, [5, 5, -50]], f: box.f };
  assert.throws(() => flattenBase(loose, 2), /体積がほぼ 0/);
  assert.throws(() => applyOperations(loose, ops([{ op: 'scale', axis: 'z', to: 60 }, { op: 'flatten', depth: 2 }])), /体積がほぼ 0/);
  // 普通の平坦化はこれまでどおり
  const cut = flattenBase(box, 2);
  near(cut.detail.removedVolume, 200, 1e-3);
  assert.equal(cut.check.watertight, true);
});

// ---------------------------------------------------------------- Codex の指摘（PR #8、holes の塞ぎ方）の回帰テスト

/** 高さ h の柱。outline は断面（反時計回り）、cap は断面を分けた三角形（反時計回り）。open なら上端の面を付けない。 */
const prismMesh = (outline, cap, h, { open = false } = {}) => {
  const n = outline.length;
  const v = [...outline.map(([x, y]) => [x, y, 0]), ...outline.map(([x, y]) => [x, y, h])];
  const f = cap.map(([a, b, c]) => [a, c, b]);
  if (!open) f.push(...cap.map((t) => t.map((i) => i + n)));
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    f.push([i, j, j + n], [i, j + n, i + n]);
  }
  return { v, f };
};
// 30 × 30mm の U 字（幅 10 × 深さ 20mm の切欠き）。面積 900 - 200 = 700
const U_OUTLINE = [[0, 0], [30, 0], [30, 30], [20, 30], [20, 10], [10, 10], [10, 30], [0, 30]];
const U_CAP = [[0, 1, 4], [1, 2, 4], [2, 3, 4], [0, 4, 5], [0, 5, 7], [5, 6, 7]];
const insidePolygon = (outline, [x, y]) => {
  let inside = false;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const [xi, yi] = outline[i];
    const [xj, yj] = outline[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
/** 半径 r の UV 球（閉じていて、面は外向き）。 */
const sphereMesh = (around, rings, r) => {
  const v = [[0, 0, -r]];
  for (let j = 1; j < rings; j++) {
    for (let i = 0; i < around; i++) {
      const phi = (Math.PI * j) / rings;
      const theta = (2 * Math.PI * i) / around;
      v.push([r * Math.sin(phi) * Math.cos(theta), r * Math.sin(phi) * Math.sin(theta), -r * Math.cos(phi)]);
    }
  }
  v.push([0, 0, r]);
  const top = v.length - 1;
  const ring = (j, i) => 1 + (j - 1) * around + (i % around);
  const f = [];
  for (let i = 0; i < around; i++) {
    f.push([0, ring(1, i + 1), ring(1, i)]);
    for (let j = 1; j < rings - 1; j++) f.push([ring(j, i), ring(j, i + 1), ring(j + 1, i + 1)], [ring(j, i), ring(j + 1, i + 1), ring(j + 1, i)]);
    f.push([ring(rings - 1, i), ring(rings - 1, i + 1), top]);
  }
  return { v, f };
};
const faceNormal = (v, [a, b, c]) => vecCross(vecSub(v[b], v[a]), vecSub(v[c], v[a]));
const vecSub = (p, q) => [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
const vecCross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];

test('Codex P1: 凹んだ穴（U 字の柱の上端）を、裏返った面・はみ出した面を作らずに塞ぐ', () => {
  // 指摘の再現: 以前は頂点の重心への扇で塞ぎ、蓋の 8 枚のうち 3 枚が逆向き（面積の絶対値の合計 975 > 700）なのに level 'ok' だった
  const H = 200;
  const open = prismMesh(U_OUTLINE, U_CAP, H, { open: true });
  assert.equal(checkMesh(prismMesh(U_OUTLINE, U_CAP, H)).volume, 700 * H, '元の柱');
  const { mesh, detail } = repairMesh(open, { steps: ['orient', 'holes'] });
  assert.deepEqual([detail.filledHoles, detail.addedFaces, detail.skippedShape, detail.filledByCentre, detail.filledCurved], [1, 6, 0, 0, 0]);
  assert.equal(mesh.v.length, 16, '頂点は足さない');
  const lid = mesh.f.filter((t) => t.every((i) => mesh.v[i][2] === H));
  assert.equal(lid.length, 6);
  let signed = 0;
  for (const t of lid) {
    const nz = faceNormal(mesh.v, t)[2] / 2;
    assert.ok(nz > 0, `蓋の三角形 ${t} が外向き（+z）でない: ${nz}`);
    const centre = [0, 1].map((k) => (mesh.v[t[0]][k] + mesh.v[t[1]][k] + mesh.v[t[2]][k]) / 3);
    assert.ok(insidePolygon(U_OUTLINE, centre), `蓋の三角形 ${t} が U 字の外にある`);
    signed += nz;
  }
  near(signed, 700, 1e-9, '蓋の面積の合計（すべて正なので、重なりがあれば 700 を超える）');
  near(detail.filledArea, 700, 1e-9, '塞いだ面積');
  const check = checkMesh(mesh);
  assert.deepEqual([check.watertight, check.misorientedEdges, check.nonManifoldEdges], [true, 0, 0]);
  near(check.volume, 700 * H, 1e-6, '体積 = U 字の面積 × 高さ');
  // 大きさを指定して書き出せる
  const report = fullReport(open, [{ op: 'repair', steps: ['orient', 'holes'] }, { op: 'scale', axis: 'z', to: H }]);
  assert.deepEqual([report.level, report.solid, report.exportable], ['ok', true, true]);
  // 決定論的
  assert.deepEqual(repairMesh(open, { steps: ['orient', 'holes'] }).mesh, mesh);
});

test('Codex P1: 曲面にあいた平らでない穴（球の一部を欠いたもの）は、射影で重ならず外向きの三角形で塞ぐ', () => {
  const sphere = sphereMesh(48, 24, 20);
  const whole = checkMesh(sphere).volume;
  // 経度 ±30°・緯度 ±30° の範囲の面を外す。縁は 2 本の緯線と 2 本の経線で、平面から大きく外れる
  const cut = {
    v: sphere.v,
    f: sphere.f.filter(([a, b, c]) => {
      const m = [0, 1, 2].map((k) => (sphere.v[a][k] + sphere.v[b][k] + sphere.v[c][k]) / 3);
      const theta = (Math.atan2(m[1], m[0]) * 180) / Math.PI;
      const phi = (Math.acos(-m[2] / Math.hypot(...m)) * 180) / Math.PI;
      return !(Math.abs(theta) < 30 && phi > 60 && phi < 120);
    }),
  };
  assert.equal(sphere.f.length - cut.f.length, 128);
  const { mesh, detail } = repairMesh(cut, { steps: ['holes'] });
  assert.deepEqual([detail.filledHoles, detail.filledCurved, detail.skippedShape, detail.filledByCentre, detail.largestFilled], [1, 1, 0, 0, 32]);
  assert.equal(mesh.v.length, new Set(cut.f.flat()).size, '頂点は足さない（外した面の内側の頂点は、使われないので捨てる）');
  const added = mesh.f.slice(cut.f.length);
  assert.equal(added.length, detail.addedFaces);
  // 射影の向き（対称なので +x）で、どの三角形も正の向き（外向き）。面積の合計が輪郭の面積に一致する（重ならない）
  let sum = 0;
  for (const t of added) {
    const nx = faceNormal(mesh.v, t)[0] / 2;
    assert.ok(nx > 0, `塞いだ三角形 ${t} が外向きでない`);
    sum += nx;
  }
  // 塞いだ面の外周（向きつきの辺のうち、逆向きの辺が無いもの）= 穴の縁
  const edges = new Map();
  for (const t of added) {
    for (let k = 0; k < 3; k++) {
      const [a, b] = [t[k], t[(k + 1) % 3]];
      if (edges.has(`${b},${a}`)) edges.delete(`${b},${a}`);
      else edges.set(`${a},${b}`, [a, b]);
    }
  }
  assert.equal(edges.size, checkMesh(cut).boundaryEdges);
  assert.equal(edges.size, 32);
  // 輪郭の射影面積（+x 向き。外周の辺を、縁の頂点の重心と結んだ三角形の和）
  const rim = [...new Set(added.flat())];
  const centre = rim.reduce((acc, i) => acc.map((x, k) => x + mesh.v[i][k] / rim.length), [0, 0, 0]);
  let outline = 0;
  for (const [a, b] of edges.values()) outline += vecCross(vecSub(mesh.v[a], centre), vecSub(mesh.v[b], centre))[0] / 2;
  near(sum, outline, 1e-9 * outline, '射影した面積の合計 = 輪郭の面積');
  const check = checkMesh(mesh);
  assert.deepEqual([check.watertight, check.nonManifoldEdges], [true, 0]);
  assert.ok(check.volume < whole && check.volume > 0.95 * whole, `${check.volume} / ${whole}`);
  const report = fullReport(cut, [{ op: 'repair', steps: ['holes'] }, { op: 'scale', axis: 'longest', to: 40 }]);
  assert.deepEqual([report.solid, report.exportable], [true, true]);
  assert.deepEqual(repairMesh(cut, { steps: ['holes'] }).mesh, mesh, '決定論的');
});

test('Codex P1: 形を壊さずに塞げると確かめられない輪郭（射影すると 8 の字）は塞がずに残し、書き出せない', () => {
  // 8 の字の縁（交点では高さが違うので、立体としては交わらない）を持つ錐。以前は重心への扇で塞ぎ、40 枚のうち 13 枚が逆向きだった
  const N = 40;
  const v = [];
  for (let k = 0; k < N; k++) {
    const t = (2 * Math.PI * (k + 0.5)) / N;
    const s = t < Math.PI ? 20 : 10; // 2 つの輪の大きさを変える（射影の向きが 1 つに決まる）
    v.push([s * Math.sin(t), s * Math.sin(t) * Math.cos(t), 2 * Math.cos(t)]);
  }
  v.push([0, 0, 30]);
  const cone = { v, f: Array.from({ length: N }, (_, k) => [k, (k + 1) % N, N]) };
  assert.equal(checkMesh(cone).boundaryEdges, N);
  const { mesh, detail } = repairMesh(cone, { steps: ['holes'] });
  assert.deepEqual([detail.filledHoles, detail.addedFaces, detail.skippedShape, detail.skippedTangled, detail.after.boundaryEdges], [0, 0, 1, 0, N]);
  assert.equal(mesh.f.length, cone.f.length, '面は足さない');
  const report = fullReport(cone, [{ op: 'repair', steps: ['holes'] }, { op: 'scale', axis: 'longest', to: 40 }]);
  assert.deepEqual([report.exportable, report.blocking], [false, ['open']]);
});

test('Codex P1: 1 枚の面を閉じる場合（耳切り法の対角線が既存の辺と重なる）は、星形と確かめて重心から塞ぐ', () => {
  // 格子のシートの角は 1 枚の三角形だけ: 耳切り法で塞ぐと、その三角形と裏表に重なる面ができる（3 面が共有する辺）
  const sheet = sheetMesh(0.02);
  const { mesh, detail } = repairMesh(sheet, { steps: ['holes'] });
  assert.deepEqual([detail.filledHoles, detail.filledByCentre, detail.addedFaces, detail.skippedShape], [1, 1, 40, 0]);
  assert.equal(mesh.v.length, sheet.v.length + 1);
  const check = checkMesh(mesh);
  assert.deepEqual([check.watertight, check.nonManifoldEdges], [true, 0]);
  // 星形でない（U 字の）シートは、重心から塞ぐと面がはみ出すので塞がない
  const uSheet = { v: U_OUTLINE.map(([x, y]) => [x, y, 0]), f: U_CAP.map(([a, b, c]) => [a, b, c]) };
  const kept = repairMesh(uSheet, { steps: ['holes'] });
  assert.deepEqual([kept.detail.filledHoles, kept.detail.skippedShape, kept.detail.after.boundaryEdges], [0, 1, 8]);
});

test('Codex P1: 縁の長さの上限（HOLE_EDGES.max = 5,000 本）の輪郭も、耳切り法で塞げる（計算量の上限の内側）', () => {
  // 5,000 角形の柱の上端を外す（底は 5,000 角形の扇。全体で 20,000 面）
  const n = HOLE_EDGES.max;
  const outline = Array.from({ length: n }, (_, i) => [50 * Math.cos((2 * Math.PI * i) / n), 50 * Math.sin((2 * Math.PI * i) / n)]);
  const cap = Array.from({ length: n - 2 }, (_, i) => [0, i + 1, i + 2]);
  const open = prismMesh(outline, cap, 10, { open: true });
  const started = performance.now();
  const { mesh, detail } = repairMesh(open, { steps: ['holes'], holeEdges: HOLE_EDGES.max });
  const ms = performance.now() - started;
  assert.deepEqual([detail.filledHoles, detail.addedFaces, detail.largestFilled, detail.skippedShape], [1, n - 2, n, 0]);
  assert.equal(checkMesh(mesh).watertight, true);
  near(checkMesh(mesh).volume, checkMesh(prismMesh(outline, cap, 10)).volume, 1e-6);
  assert.ok(ms < 10_000, `${ms} ms`);
  // 計算量の上限を超える輪郭は分けない（理由を返す。回数で数えるので決定論的）
  assert.deepEqual(triangulatePolygon(outline.map(([x, y]) => [x, y, 0]), { budget: 1000 }).error, '計算量の上限を超えました');
  assert.ok(FILL_WORK_LIMIT >= 4 * n * n, '5,000 角形を数個は分けられる');
});

// ---------------------------------------------------------------- Codex の指摘（PR #8、入れ子の穴・原点から離れた入力）の回帰テスト

/**
 * 角筒（外寸 outer × outer、内寸 inner × inner、中心をそろえる、高さ h）。上端の環状の面を付けない。innerTop は内周の上端の高さ（既定は h）。
 * innerZ を渡すと、内周の上端の角の高さを (x, y) から決める（傾けた内周）。
 */
const openTube = (outer, inner, h, { innerTop = h, innerZ = null } = {}) => {
  const lo = (outer - inner) / 2;
  const O = [[0, 0], [outer, 0], [outer, outer], [0, outer]];
  const I = [[lo, lo], [lo + inner, lo], [lo + inner, lo + inner], [lo, lo + inner]];
  // 0-3: 下の外周、4-7: 下の内周、8-11: 上の外周、12-15: 上の内周
  const v = [...O.map(([x, y]) => [x, y, 0]), ...I.map(([x, y]) => [x, y, 0]), ...O.map(([x, y]) => [x, y, h]), ...I.map(([x, y]) => [x, y, innerZ ? innerZ(x, y) : innerTop])];
  const f = [];
  for (let k = 0; k < 4; k++) {
    const j = (k + 1) % 4;
    f.push([k, 4 + j, j], [k, 4 + k, 4 + j]); // 下の環（-z）
    f.push([k, j, 8 + j], [k, 8 + j, 8 + k]); // 外の壁
    f.push([4 + k, 12 + k, 12 + j], [4 + k, 12 + j, 4 + j]); // 内の壁（穴の側を向く）
  }
  return { v, f };
};
/** 上面を n × n のます目（1 辺 cell）にした箱（高さ h）。open に入れたます目 [i, j] の上面を付けない。 */
const gridBox = (n, cell, h, open = []) => {
  const id = (i, j, top) => (top ? (n + 1) ** 2 : 0) + j * (n + 1) + i;
  const v = [];
  for (const z of [0, h]) for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) v.push([i * cell, j * cell, z]);
  const f = [];
  const removed = new Set(open.map(([i, j]) => `${i},${j}`));
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      f.push([id(i, j, false), id(i + 1, j + 1, false), id(i + 1, j, false)], [id(i, j, false), id(i, j + 1, false), id(i + 1, j + 1, false)]);
      if (!removed.has(`${i},${j}`)) f.push([id(i, j, true), id(i + 1, j, true), id(i + 1, j + 1, true)], [id(i, j, true), id(i + 1, j + 1, true), id(i, j + 1, true)]);
    }
  }
  const rim = [];
  for (let i = 0; i < n; i++) rim.push([i, 0]);
  for (let j = 0; j < n; j++) rim.push([n, j]);
  for (let i = n; i > 0; i--) rim.push([i, n]);
  for (let j = n; j > 0; j--) rim.push([0, j]);
  for (let k = 0; k < rim.length; k++) {
    const [a, b] = [rim[k], rim[(k + 1) % rim.length]];
    f.push([id(...a, false), id(...b, false), id(...b, true)], [id(...a, false), id(...b, true), id(...a, true)]);
  }
  return { v, f };
};

test('Codex P1: 同じ平面で入れ子になった縁（角筒の上端の環状の欠け）は、別々の蓋で塞がずに残し、書き出せない', () => {
  // 指摘の再現: 外寸 30 × 30・内寸 10 × 10・高さ 200mm の角筒の上端の環を外す。以前は外周と内周を別々に塞ぎ、
  // 塞いだ面積 1,000 mm²（正しくは 800）、中央 100 mm² に表裏の面が重なるのに level 'ok'・書き出し可だった
  const H = 200;
  const tube = openTube(30, 10, H);
  assert.equal(checkMesh(tube).boundaryEdges, 8);
  const { mesh, detail } = repairMesh(tube, { steps: ['orient', 'holes'] });
  assert.deepEqual([detail.filledHoles, detail.addedFaces, detail.skippedNested, detail.filledArea], [0, 0, 2, 0]);
  assert.equal(mesh.f.length, tube.f.length, '面は足さない');
  assert.equal(detail.after.boundaryEdges, 8);
  const report = fullReport(tube, [{ op: 'repair', steps: ['orient', 'holes'] }, { op: 'scale', axis: 'z', to: H }]);
  assert.deepEqual([report.level, report.exportable, report.blocking], ['error', false, ['open']]);
  assert.equal(report.solid, null, '閉じていないので、カーネルでは確かめていない');
  // ほぼ同じ平面: 内周が 1e-6mm・1e-7mm 低い（形の大きさ 200mm の 1e-6 以内。書き出しの float32 では同じ平面に重なる）も塞がない
  for (const gap of [1e-6, 1e-7]) {
    const nearly = repairMesh(openTube(30, 10, H, { innerTop: H - gap }), { steps: ['orient', 'holes'] });
    assert.deepEqual([nearly.detail.filledHoles, nearly.detail.skippedNested], [0, 2], `${gap}`);
  }
  // 0.01mm 低い内周は、蓋どうしは交差しないが、塞ぐと 0.01mm の膜（輪郭の大きさの 1/1000 未満）になるので塞がない（skippedThin。
  // 1295169 では塞いで書き出し可だった。下限の詳しい確かめは「再々レビュー H1」）
  const film = repairMesh(openTube(30, 10, H, { innerTop: H - 0.01 }), { steps: ['orient', 'holes'] });
  assert.deepEqual([film.detail.filledHoles, film.detail.skippedNested, film.detail.skippedThin, film.detail.after.watertight], [0, 0, 2, false]);
  // 内周がはっきり低い（5mm）なら、蓋は重ならないので塞ぐ: 上は 30 × 30 の蓋、内周は下から掘った穴の天井
  const stepped = repairMesh(openTube(30, 10, H, { innerTop: H - 5 }), { steps: ['orient', 'holes'] });
  assert.deepEqual([stepped.detail.filledHoles, stepped.detail.skippedNested, stepped.detail.after.watertight], [2, 0, true]);
  near(stepped.detail.filledArea, 900 + 100, 1e-9);
  near(checkMesh(stepped.mesh).volume, 900 * H - 100 * (H - 5), 1e-6);
  // 決定論的
  assert.deepEqual(repairMesh(tube, { steps: ['orient', 'holes'] }).mesh, mesh);
});

test('Codex P1: 同じ平面の入れ子でない複数の穴（外接直方体が重なる L 字と正方形を含む）は、これまでどおり塞ぐ', () => {
  // 5 × 5 のます目の上面: L 字の穴（5 ます）、L の外接直方体の中にある正方形の穴（頂点は共有しない）、離れた正方形の穴
  const holesAt = [[0, 0], [1, 0], [2, 0], [0, 1], [0, 2], [2, 2], [4, 4]];
  const box = gridBox(5, 10, 15, holesAt);
  const whole = checkMesh(gridBox(5, 10, 15)).volume;
  near(whole, 50 * 50 * 15, 1e-6);
  assert.equal(checkMesh(box).boundaryEdges, 12 + 4 + 4);
  const { mesh, detail } = repairMesh(box, { steps: ['orient', 'holes'] });
  assert.deepEqual([detail.filledHoles, detail.skippedNested, detail.skippedShape, detail.skippedTangled, detail.after.watertight], [3, 0, 0, 0, true]);
  near(detail.filledArea, 700, 1e-9, '塞いだ面積 = 7 ます');
  near(checkMesh(mesh).volume, whole, 1e-6);
  assert.deepEqual(fullReport(box, [{ op: 'repair', steps: ['orient', 'holes'] }, { op: 'scale', axis: 'x', to: 50 }]).exportable, true);
});

const farCube = () => cube(2, [100000, 100000, 100000]);
const placedHeight = (mesh) => checkMesh(mesh).dimensions[2];

test('Codex P1: 原点から離れた入力でも、平坦化の寸法が丸めで消えない（高さ 100mm → 99.8mm）', () => {
  // 指摘の再現: 最小の角が (100000, 100000, 100000) の 1 辺 2 の立方体を 100mm にして 0.2mm 切り落とす。
  // 以前は座標 500 万 mm 付近で形状カーネル（float32、刻み 0.5mm）に渡し、高さが 100mm のまま成功・書き出し可だった
  const list = ops([{ op: 'scale', axis: 'z', to: 100 }, { op: 'flatten', depth: 0.2 }]);
  const far = applyOperations(farCube(), list);
  near(placedHeight(far.mesh), 99.8, 1e-4, '高さ');
  assert.deepEqual([far.steps[1].before[2], far.steps[1].after[2]], [100, 99.8]);
  near(far.steps[1].detail.removedVolume, 100 * 100 * 0.2, 0.01, '切り落とした体積');
  const near0 = applyOperations(cube(2), list);
  near(checkMesh(far.mesh).volume, checkMesh(near0.mesh).volume, 0.05, '原点付近の入力と同じ結果');
  const report = assetReport(assetOf(list), far.mesh, printer, far.steps);
  assert.deepEqual([report.level, report.exportable, report.metrics.dimensions[2]], ['ok', true, 99.8]);
  // 上下限: 最小の深さ 0.2mm と、最大の深さ 50mm
  near(placedHeight(applyOperations(farCube(), ops([{ op: 'scale', axis: 'z', to: 100 }, { op: 'flatten', depth: 50 }])).mesh), 50, 1e-4);
  // 直接呼んでも、返すメッシュは入力と同じ座標系（原点へ移したまま返さない）
  const direct = flattenBase(cube(100, [5e6, 5e6, 5e6]), 0.2);
  near(Math.min(...direct.mesh.v.map((p) => p[2])), 5e6 + 0.2, 1e-6);
  near(Math.max(...direct.mesh.v.map((p) => p[2])), 5e6 + 100, 1e-6);
  assert.deepEqual([direct.check.min[2], direct.check.max[2]].map((x) => Math.round(x * 1e3) / 1e3), [5e6 + 0.2, 5e6 + 100], '検査結果も元の座標系');
  // 原点へ移しても丸めで寸法が消える大きさ（外寸 1 万 km、float32 の刻み 0.5mm）では、返ってきたメッシュで確かめて断る
  assert.throws(() => flattenBase(cube(1e7), 0.2), /底が指定の高さから -0\.200mm.*丸め/);
});

test('Codex P1: 原点から離れた入力でも、修復の前後の検査（体積・閉じているか）が桁落ちで狂わない', () => {
  // 検査の体積は座標そのもので計算するので、1,000 万 mm 離れた形では桁落ちで「閉じていない」と出ていた（修復の after.watertight が false）
  const blob = blobMesh(7);
  const far = { v: blob.v.map((p) => p.map((x) => x + 1e7)), f: blob.f.map(([a, b, c]) => [a, c, b]) };
  const list = ops([{ op: 'repair', steps: ['orient'] }, { op: 'scale', axis: 'z', to: 100 }]);
  const applied = applyOperations(far, list);
  const detail = applied.steps[0].detail;
  assert.deepEqual([detail.before.inverted, detail.after.watertight, detail.after.inverted, detail.flippedFaces], [true, true, false, blob.f.length]);
  const report = assetReport(assetOf(list), applied.mesh, printer, applied.steps);
  assert.deepEqual([report.level, report.exportable], ['ok', true]);
  near(checkMesh(applied.mesh).volume, checkMesh(applyOperations(inverted(blob), list).mesh).volume, 1e-3, '原点付近の入力と同じ体積');
});

test('Codex P1: 原点から離れた入力でも、直径 1mm の穴が丸めで変形しない', () => {
  const polygonArea = (d) => 0.5 * 64 * (d / 2) ** 2 * Math.sin((2 * Math.PI) / 64);
  for (const axis of ['x', 'y', 'z']) {
    const list = ops([{ op: 'scale', axis: 'z', to: 100 }, { op: 'drill', axis, at: [0, 0], diameter: 1 }]);
    const far = applyOperations(farCube(), list);
    // 以前は取り除いた体積 41〜46 mm³（正しくは 78.4）で、穴の断面が崩れていた
    near(far.steps[1].detail.removedVolume, polygonArea(1) * 100, 0.01, `${axis}: 取り除いた体積`);
    near(checkMesh(far.mesh).volume, 100 ** 3 - polygonArea(1) * 100, 0.05, `${axis}: 体積`);
    // 穴の壁: 中心の軸からの距離が、64 角形の内接円〜外接円の間にある頂点が 128 個（上下の縁に 64 個ずつ）
    const k = ['x', 'y', 'z'].indexOf(axis);
    const c = [0, 0, 50]; // 造形面に置いた形の中心（穴の軸が通る）
    const radial = (p) => Math.hypot(p[(k + 1) % 3] - c[(k + 1) % 3], p[(k + 2) % 3] - c[(k + 2) % 3]);
    const wall = far.mesh.v.filter((p) => radial(p) < 0.5 + 1e-4);
    assert.equal(wall.length, 128, `${axis}: 穴の壁の頂点`);
    assert.ok(wall.every((p) => radial(p) > 0.5 * Math.cos(Math.PI / 64) - 1e-4), `${axis}: 穴の中に頂点が無い`);
    const report = assetReport(assetOf(list), far.mesh, printer, far.steps);
    assert.deepEqual([report.level, report.exportable], ['ok', true]);
  }
  // 直接呼んでも、返すメッシュは入力と同じ座標系
  const direct = drillHole(cube(100, [5e6, 5e6, 5e6]), { axis: 'z', at: [0, 0], diameter: 1 });
  assert.ok(direct.mesh.v.every((p) => p[0] >= 5e6 - 1e-6 && p[0] <= 5e6 + 100 + 1e-6));
  near(direct.detail.removedVolume, polygonArea(1) * 100, 0.01);
});

// ---------------------------------------------------------------- 独立レビュー（PR #8、fb75220 の穴埋め・穴あけの確かめ）の回帰テスト

test('レビュー P1: 内周が外周の蓋より外側（上）にある角筒は、別々の蓋で塞がず書き出せない（塞ぐと内側の壁が外周の蓋を貫く）', () => {
  // 指摘の再現: 内周の上端が 205mm（外周の蓋は 200mm）。以前は平面が離れているので両方塞ぎ、内側の壁が外周の蓋を貫いたまま
  // level 'ok'・書き出し可・カーネルも受け取った（体積 159,500 mm³）。0.1mm 上・傾けて全体が上・外周の平面をまたぐ傾きも同じ
  // いまの判定（蓋の候補と元の面・ほかの蓋の交差）: 外周の蓋は内側の壁が貫くので塞がない。内周の蓋（外周より上）はどこにも触れないので
  // 塞ぐ（[塞いだ 1, 塞がない 1]）。外周の縁が開いたままなので書き出せない。外周の平面をまたぐ傾きでは、内周の蓋も外周の蓋の候補と交わる
  const H = 200;
  const above = {
    '+5mm': [{ innerTop: H + 5 }, [1, 1, 4]],
    '+0.1mm': [{ innerTop: H + 0.1 }, [1, 1, 4]],
    '傾けて全体が上': [{ innerZ: (x) => H + 2 + (x - 15) * 0.1 }, [1, 1, 4]],
    '外周の平面をまたぐ傾き': [{ innerZ: (x) => H + (x - 15) * 0.2 }, [0, 2, 8]],
  };
  for (const [label, [option, expected]] of Object.entries(above)) {
    const tube = openTube(30, 10, H, option);
    const { mesh, detail } = repairMesh(tube, { steps: ['orient', 'holes'] });
    assert.deepEqual([detail.filledHoles, detail.skippedNested, detail.after.boundaryEdges], expected, label);
    assert.equal(naiveCrossings(mesh, mesh.f.length - detail.addedFaces), 0, label);
    const report = fullReport(tube, [{ op: 'repair', steps: ['orient', 'holes'] }, { op: 'scale', axis: 'z', to: H }]);
    assert.deepEqual([report.level, report.exportable, report.blocking, report.solid], ['error', false, ['open'], null], label);
    // 向きを直さずに塞ぐ（全体が裏返った入力）場合も同じ
    const flipped = repairMesh(inverted(tube), { steps: ['holes'] }).detail;
    assert.deepEqual([flipped.filledHoles, flipped.skippedNested, flipped.after.boundaryEdges], expected, `${label}（裏返し）`);
  }
  // 内周が下（0.1mm・傾けて全体が下）なら、外周の蓋と内周の蓋は向かい合い、間は材料（下から掘った止まり穴）なので塞ぐ
  const below = repairMesh(openTube(30, 10, H, { innerTop: H - 0.1 }), { steps: ['orient', 'holes'] });
  assert.deepEqual([below.detail.filledHoles, below.detail.skippedNested, below.detail.after.watertight], [2, 0, true]);
  near(checkMesh(below.mesh).volume, 900 * H - 100 * (H - 0.1), 1e-6);
  const tilted = repairMesh(openTube(30, 10, H, { innerZ: (x) => H - 2 + (x - 15) * 0.1 }), { steps: ['orient', 'holes'] });
  assert.deepEqual([tilted.detail.filledHoles, tilted.detail.skippedNested, tilted.detail.after.watertight], [2, 0, true]);
  near(checkMesh(tilted.mesh).volume, 900 * H - 100 * (H - 2), 1e-6, '内周の天井は平均 198mm');
  // 上下の面が欠けた箱（射影は完全に重なるが、蓋は向かい合う）は塞ぐ。裏返った入力を向きを直さずに塞いでも同じ（向きは裏返ったまま）
  const box = cube(20);
  const tubeLike = { v: box.v, f: box.f.slice(4) };
  for (const mesh of [tubeLike, inverted(tubeLike)]) {
    const { mesh: closed, detail } = repairMesh(mesh, { steps: ['holes'] });
    assert.deepEqual([detail.filledHoles, detail.skippedNested, detail.after.boundaryEdges, detail.after.nonManifoldEdges], [2, 0, 0, 0]);
    near(Math.abs(checkMesh(closed).volume), 8000, 1e-9);
  }
});

/** 継ぎ目の面を外した 2 つの箱（20 × 20 × 10 を 2 つ、上の箱を gap だけ持ち上げる）。下の箱は上面、上の箱は下面が無い。 */
const splitBox = (gap) => {
  const unit = cube(1);
  const lower = { v: unit.v.map(([x, y, z]) => [x * 20, y * 20, z * 10]), f: unit.f.filter((_, i) => i !== 2 && i !== 3) };
  const upper = { v: unit.v.map(([x, y, z]) => [x * 20, y * 20, 10 + gap + z * 10]), f: unit.f.filter((_, i) => i !== 0 && i !== 1) };
  return join(lower, upper);
};

test('レビュー P2: 背中合わせに離れた 2 つの縁（継ぎ目の面が欠けた 2 つの箱）は、隙間が輪郭の 1/1000 以上なら塞いで別々の立体 2 つにする', () => {
  // fb75220 では「ほぼ同じ平面で射影が重なる」として 2 つとも塞がなかった（親版は塞いでいた）。蓋は背中合わせ（互いに相手の蓋の外側）で、
  // どちらの壁も縁で材料側へ折れている（箱の側面）ので、塞ぐと触れ合う別々の立体になる
  for (const gap of [0.1, 5]) {
    const { mesh, detail } = repairMesh(splitBox(gap), { steps: ['orient', 'holes'] });
    assert.deepEqual([detail.filledHoles, detail.skippedNested, detail.after.watertight], [2, 0, true], `${gap}`);
    const check = checkMesh(mesh);
    assert.deepEqual([check.shells, check.inverted], [2, false], `${gap}`);
    near(check.volume, 8000, 1e-6, `${gap}`);
    const report = fullReport(splitBox(gap), [{ op: 'repair', steps: ['orient', 'holes'] }, { op: 'scale', axis: 'x', to: 20 }]);
    assert.deepEqual([report.exportable, report.solid], [true, true], `${gap}`);
  }
  // ちょうど接する（隙間 0）・わずかに重なる継ぎ目は、背中合わせと確かめられないので塞がない（安全側。既知の制約）
  for (const gap of [0, -1e-4]) {
    const { detail } = repairMesh(splitBox(gap), { steps: ['orient', 'holes'] });
    assert.deepEqual([detail.filledHoles, detail.skippedNested], [0, 2], `${gap}`);
  }
  // 隙間が輪郭（20 × 20、対角 28.3mm）の 1/1000 未満（1e-4mm・0.01mm）は、薄すぎる隙間として塞がない（skippedThin）。
  // 向きを使わない判定では「薄い膜」と「薄い隙間」を区別しないため（1295169 では 1e-4mm を塞いでいた。既知の制約）
  for (const gap of [1e-4, 0.01]) {
    const { detail } = repairMesh(splitBox(gap), { steps: ['orient', 'holes'] });
    assert.deepEqual([detail.filledHoles, detail.skippedNested, detail.skippedThin], [0, 0, 2], `${gap}`);
  }
});

/** m 角柱（半径 r、高さ h を rows 段に分ける）。skip に入れた [段, 列] の側面の四角を付けない。top / bottom が false なら上面 / 底面を付けない。 */
const ringPrism = (m, rows, h, { r = 10, skip = [], top = true, bottom = true } = {}) => {
  const v = [];
  for (let j = 0; j <= rows; j++) for (let k = 0; k < m; k++) v.push([r * Math.cos((2 * Math.PI * k) / m), r * Math.sin((2 * Math.PI * k) / m), (h * j) / rows]);
  const id = (j, k) => j * m + (k % m);
  const f = [];
  const removed = new Set(skip.map(([j, k]) => `${j},${k}`));
  for (let j = 0; j < rows; j++) {
    for (let k = 0; k < m; k++) if (!removed.has(`${j},${k}`)) f.push([id(j, k), id(j, k + 1), id(j + 1, k + 1)], [id(j, k), id(j + 1, k + 1), id(j + 1, k)]);
  }
  for (let k = 1; k + 1 < m; k++) {
    if (bottom) f.push([id(0, 0), id(0, k + 1), id(0, k)]);
    if (top) f.push([id(rows, 0), id(rows, k), id(rows, k + 1)]);
  }
  return { v, f };
};

test('穴埋め: 上端が開いた角柱・円柱の側面の穴（上端の輪郭の角が側面の穴の平面に乗る）は、組として止めずに塞ぐ', () => {
  // 側面の穴は上端の蓋の材料側にはっきり離れ、上端の輪郭は側面の穴の平面に触れる。射影は境界で接するだけだが、
  // 判定が境界を「重なり」と数えると塞がなくなる（この修正の途中で実測した誤り）
  const square = ringPrism(4, 4, 20, { top: false, skip: [[2, 1]] });
  // 円柱: 上下とも開き、側面の穴 3 つ。最下段・最上段の穴は上下の縁とつながって 1 つの輪郭になるので、輪郭は 3 つ
  const cylinder = ringPrism(64, 10, 50, { top: false, bottom: false, skip: [[0, 0], [5, 7], [9, 40]] });
  for (const [label, mesh, loops] of [['角柱', square, 2], ['円柱', cylinder, 3]]) {
    const { detail } = repairMesh(mesh, { steps: ['orient', 'holes'] });
    assert.deepEqual([detail.filledHoles, detail.skippedNested, detail.skippedShape, detail.after.watertight], [loops, 0, 0, true], label);
  }
});

test('レビュー P2: 互いに離れた小さな穴が多数あっても、組の比較は 2 乗にならず、耳切り法の上限も減らさずに全件塞ぐ（4 万個）', () => {
  // 指摘の再現: 同じ x の範囲に並んだ三角形の穴 n 個。以前は外接直方体の比較が 2 乗（2 万個で 6.1 秒、4 万個で 21.4 秒）で、
  // その回数を耳切り法と同じ上限から引いたため、4 万個では塞げる穴が 1 つも塞がれなかった（親版は全件塞げた）。
  // いまは穴が 1 面欠けた四面体 4 万個（穴の縁を持つ壁が 3 面ある）で確かめる
  const n = 40_000;
  const v = [];
  const f = [];
  for (let i = 0; i < n; i++) {
    const b = v.length;
    v.push([0, 2 * i, 0], [1, 2 * i, 0], [0, 2 * i + 1, 0], [0.3, 2 * i + 0.3, 1]);
    f.push([b, b + 1, b + 3], [b + 1, b + 2, b + 3], [b + 2, b, b + 3]);
  }
  const started = performance.now();
  const { mesh, detail } = repairMesh({ v, f }, { steps: ['holes'] });
  const ms = performance.now() - started;
  assert.deepEqual([detail.filledHoles, detail.skippedShape, detail.skippedNested, detail.after.boundaryEdges, detail.after.nonManifoldEdges], [n, 0, 0, 0, 0]);
  // （塊が 4 万個で、検査の塊ごとの判定の上限に掛かるため watertight は確かめない。穴埋めとは別の上限）
  assert.ok(ms < 15_000, `${ms} ms（開発機で約 1.7〜2.3 秒。da383f2 で約 2.3〜2.6 秒）`);
  near(checkMesh(mesh).volume, n / 6, 1e-6);
  // 1 枚だけの三角形（da383f2 までは塞いでいた）: 蓋が元の面と同じ三角形で、表裏が重なる（体積 0 の袋）ので、いまは塞がない
  const sheets = { v: [], f: [] };
  for (let i = 0; i < n; i++) {
    sheets.v.push([0, 2 * i, 0], [1, 2 * i, 0], [0, 2 * i + 1, 0]);
    sheets.f.push([3 * i, 3 * i + 1, 3 * i + 2]);
  }
  const single = repairMesh(sheets, { steps: ['holes'] });
  assert.deepEqual([single.detail.filledHoles, single.detail.skippedShape, single.detail.skippedNested], [0, 0, n]);
  // 曲面（球のメッシュ）にあいた多数の穴: 法線の柱が形を横切るが、全件を調べて塞ぐ
  const S = 60;
  const L = 90;
  const sphere = { v: [[0, 0, 50]], f: [] };
  for (let i = 1; i < S; i++) for (let j = 0; j < L; j++) sphere.v.push([50 * Math.sin((Math.PI * i) / S) * Math.cos((2 * Math.PI * j) / L), 50 * Math.sin((Math.PI * i) / S) * Math.sin((2 * Math.PI * j) / L), 50 * Math.cos((Math.PI * i) / S)]);
  sphere.v.push([0, 0, -50]);
  const at = (i, j) => 1 + (i - 1) * L + (j % L);
  let holes = 0;
  for (let j = 0; j < L; j++) sphere.f.push([0, at(1, j), at(1, j + 1)], [sphere.v.length - 1, at(S - 1, j + 1), at(S - 1, j)]);
  for (let i = 1; i < S - 1; i++) {
    for (let j = 0; j < L; j++) {
      if (i % 3 === 1 && j % 3 === 1 && i > 1 && i < S - 2) {
        holes += 1;
        continue;
      }
      sphere.f.push([at(i, j), at(i + 1, j), at(i + 1, j + 1)], [at(i, j), at(i + 1, j + 1), at(i, j + 1)]);
    }
  }
  const closed = repairMesh(sphere, { steps: ['orient', 'holes'] });
  assert.deepEqual([closed.detail.filledHoles, closed.detail.skippedNested, closed.detail.skippedShape, closed.detail.after.watertight], [holes, 0, 0, true]);
  assert.ok(holes > 500, `${holes}`);
});

test('レビュー P2: 蓋の交差判定の計算量の上限（LID_CHECK_WORK_LIMIT）を使い切ったら、調べ終えていない輪郭は塞がない（skippedShape）', () => {
  assert.equal(LID_CHECK_WORK_LIMIT, 20_000_000);
  // 同じ平面（z = 0）で、外接直方体が互いに重なる細い三角形の穴 n 個（x 方向に 1 ずつずらした平行な斜めの帯。どれも接しない）。
  // どれも四面体の欠けた 1 面で、頂点は 10 下（輪郭 1,414 の 1/1000 を超える深さ。薄い膜には当たらない）。
  // 組の判定が n の 2 乗に近く増えるので、2,000 個で上限を使い切る（1,000 個は収まる）
  const slivers = (n, L = 1000) => {
    const v = [];
    const f = [];
    for (let i = 0; i < n; i++) {
      const b = v.length;
      v.push([i, 0, 0], [i + 0.5, 0, 0], [i + L, L, 0], [(3 * i + 0.5 + L) / 3, L / 3, -10]);
      f.push([b, b + 3, b + 1], [b + 1, b + 3, b + 2], [b + 2, b + 3, b]);
    }
    return { v, f };
  };
  const started = performance.now();
  const over = repairMesh(slivers(2000), { steps: ['holes'] });
  const ms = performance.now() - started;
  assert.deepEqual([over.detail.filledHoles, over.detail.skippedNested, over.detail.skippedShape], [0, 0, 2000]);
  assert.equal(over.detail.after.boundaryEdges, 3 * 2000, '開いたまま（書き出せない）');
  assert.ok(ms < 15_000, `${ms} ms（開発機で約 1.6〜1.8 秒）`);
  // 少なければ上限の内側で調べ終えて塞ぐ
  const fits = repairMesh(slivers(300), { steps: ['holes'] });
  assert.deepEqual([fits.detail.filledHoles, fits.detail.skippedNested, fits.detail.skippedShape, fits.detail.after.watertight], [300, 0, 0, true]);
  // 同じ平面で隣り合う、射影が重ならない長い輪郭の組（L 字と、その切り欠きに入る正方形。縁 996 本）を 2 組（上端と下端）も塞ぐ
  const ribbons = (n) => {
    const v = [];
    const f = [];
    const wall = (corners) => {
      const per = Math.floor(n / corners.length);
      const outline = [];
      for (let k = 0; k < corners.length; k++) {
        const [p, q] = [corners[k], corners[(k + 1) % corners.length]];
        for (let s = 0; s < per; s++) outline.push([p[0] + ((q[0] - p[0]) * s) / per, p[1] + ((q[1] - p[1]) * s) / per]);
      }
      const b = v.length;
      const m = outline.length;
      for (const [x, y] of outline) v.push([x, y, 0]);
      for (const [x, y] of outline) v.push([x, y, -5]);
      for (let i = 0; i < m; i++) {
        const j = (i + 1) % m;
        f.push([b + i, b + m + j, b + m + i], [b + i, b + j, b + m + j]);
      }
    };
    wall([[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]]);
    wall([[12, 12], [28, 12], [28, 28], [12, 28]]);
    return { v, f };
  };
  // 縁 4,998 本でも上限の内側（薄すぎる膜の候補は、蓋を法線の向きにだけ伸ばした三角柱で拾う。すべての向きに広げると、縁に沿う
  // 壁の面を拾いすぎて上限を使い切り、塞がなくなっていた）
  for (const n of [996, 4998]) {
    const ribbon = repairMesh(ribbons(n), { steps: ['holes'], holeEdges: HOLE_EDGES.max });
    assert.deepEqual([ribbon.detail.filledHoles, ribbon.detail.skippedNested, ribbon.detail.skippedThin, ribbon.detail.skippedShape], [4, 0, 0, 0], `${n}`);
  }
});

test('レビュー: 穴あけの結果の確かめは、穴の表面積に比例した許容で、穴が無い・崩れた結果を断る', () => {
  // 外寸 250mm の立方体（中心が原点。原点へ移す前後で同じ座標）に直径 1mm の穴: 取り除く体積 196 mm³
  const local = cube(250, [-125, -125, -125]);
  const drilled = drillHole(local, { axis: 'z', at: [0, 0], diameter: 1 });
  const removed = drilled.detail.removedVolume;
  near(removed, 0.5 * 64 * 0.25 * Math.sin((2 * Math.PI) / 64) * 250, 1e-3);
  const expect = { axis: 'z', centre: [0, 0, 0], radius: 0.5, removedVolume: removed, size: 250, tolerance: KERNEL_TOLERANCE * 250 };
  confirmDrilled(local, drilled.mesh, expect); // 正しい結果は通す
  // 穴が丸ごと無い結果（加工前のまま）は断る。以前の許容（許容の長さ × 形全体の表面積 = 約 1,880 mm³）では通っていた
  assert.ok(KERNEL_TOLERANCE * 250 * 2 * checkMesh(local).area > removed, '以前の許容は取り除く体積より大きい');
  assert.throws(() => confirmDrilled(local, local, expect), /取り除いた体積が、カーネルの値 196\.\d+ mm³ に対して、返ってきたメッシュでは 0\.000 mm³.*適用しませんでした/);
  // 穴が細く崩れた結果（直径 0.6mm の穴）も断る
  const thin = drillHole(local, { axis: 'z', at: [0, 0], diameter: 0.6 });
  assert.throws(() => confirmDrilled(local, thin.mesh, expect), /この穴あけの結果を確かめると.*適用しませんでした/);
  // 穴の中に頂点が残る結果（体積は合っていても）も断る
  const offset = drillHole(local, { axis: 'z', at: [0.4, 0], diameter: 1 });
  assert.throws(() => confirmDrilled(local, offset.mesh, expect), /穴の中に形の頂点が残っています/);
});

// ---------------------------------------------------------------- 再レビュー（PR #8、da383f2 の穴埋め）の回帰テスト
// 穴埋めは、蓋の候補の三角形を元の面・ほかの蓋の候補と交差判定し、交差・接触・ほぼ同じ平面の重なりがある蓋を塞がない。
// ここでは、実装（contact.js）を使わない素朴な判定で「塞いだ面が、ほかの面と交差しないこと」を数える。

/**
 * テスト側の独立した交差の数え上げ（総当たりの分離軸）。from 番目以降の面（塞いだ面）と、ほかのすべての面の組を調べる。
 * 交差 = 同じ平面でない組は、2 つの法線・辺どうしの外積 9 のどの向きでも、一方の射影が他方の片側に収まらない（端の重なりが eps =
 * 形の大きさの 1e-9 を超える）。同じ平面の組は、平面内で各辺に直交する向き 6 のどれでも、重なりの深さが eps を超える（面積をもって重なる）。
 * どちらも、接するだけの組は数えない。
 * 頂点を共有する組は、両方の三角形を重心へ大きさの 1e-6 だけ縮めてから調べる（共有する頂点・辺で接するだけの組は離れ、
 * 貫通・折り返し・表裏の重なりは残る）。
 */
function naiveCrossings(mesh, from) {
  const P = mesh.f.map((t) => t.map((i) => mesh.v[i]));
  let lo = [Infinity, Infinity, Infinity];
  let hi = [-Infinity, -Infinity, -Infinity];
  for (const p of mesh.v) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  const centre = lo.map((x, k) => (x + hi[k]) / 2);
  const size = Math.max(...hi.map((x, k) => x - lo[k]));
  const eps = 1e-9 * size;
  const local = P.map((t) => t.map((p) => p.map((x, k) => x - centre[k])));
  const box = local.map((t) => [0, 1, 2].map((k) => [Math.min(t[0][k], t[1][k], t[2][k]), Math.max(t[0][k], t[1][k], t[2][k])]));
  let count = 0;
  for (let i = from; i < mesh.f.length; i++) {
    for (let j = 0; j < mesh.f.length; j++) {
      if (j === i || (j >= from && j < i)) continue;
      if (box[i].some(([a, b], k) => a > box[j][k][1] + eps || b < box[j][k][0] - eps)) continue;
      const shared = mesh.f[i].some((x) => mesh.f[j].includes(x));
      const shrink = (t) => {
        const c = [0, 1, 2].map((k) => (t[0][k] + t[1][k] + t[2][k]) / 3);
        return t.map((p) => p.map((x, k) => x + (c[k] - x) * 1e-6));
      };
      if (overlapping(shared ? shrink(local[i]) : local[i], shared ? shrink(local[j]) : local[j], eps)) count += 1;
    }
  }
  return count;
}
function overlapping(A, B, eps) {
  const sub = (p, q) => [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
  const cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
  const dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
  const eA = [sub(A[1], A[0]), sub(A[2], A[1]), sub(A[0], A[2])];
  const eB = [sub(B[1], B[0]), sub(B[2], B[1]), sub(B[0], B[2])];
  const nA = cross(eA[0], eA[1]);
  const nB = cross(eB[0], eB[1]);
  const lA = Math.hypot(...nA);
  const project = (axis) => {
    const len = Math.hypot(...axis);
    return len > 0 ? [A.map((p) => dot(p, axis) / len), B.map((p) => dot(p, axis) / len)] : null;
  };
  const coplanar = Math.hypot(...cross(nA, nB)) <= 1e-9 * lA * Math.hypot(...nB) && B.every((p) => Math.abs(dot(nA, sub(p, A[0]))) / lA <= eps);
  if (coplanar) {
    // 同じ平面: 平面内で各辺に直交する向きのどれかで、重なりの深さが eps 以下なら離れている（辺で接するだけを含む）
    for (const axis of [...eA, ...eB].map((e) => cross(nA, e))) {
      const pair = project(axis);
      if (pair && Math.min(Math.max(...pair[0]), Math.max(...pair[1])) - Math.max(Math.min(...pair[0]), Math.min(...pair[1])) <= eps) return false;
    }
    return true;
  }
  // 同じ平面でない: どれかの向きで、一方の射影が他方の片側にある（重なりが端の eps 以下）なら離れている（接するだけを含む）
  for (const axis of [nA, nB, ...eA.flatMap((a) => eB.map((b) => cross(a, b)))]) {
    const pair = project(axis);
    if (!pair) continue;
    const [a, b] = pair;
    if (Math.max(...a) <= Math.min(...b) + eps || Math.max(...b) <= Math.min(...a) + eps) return false;
  }
  return true;
}
const addedFrom = (result) => result.mesh.f.length - result.detail.addedFaces;

/** 角筒: 外周 outer の上端 H が縁（開いている）。内側の壁は rings = [[一辺, z], ...]（下から順。最後が縁）。下端は環状の底で閉じる。 */
function lipTube(outer, H, rings) {
  const sq = (s, z) => [[(outer - s) / 2, (outer - s) / 2, z], [(outer + s) / 2, (outer - s) / 2, z], [(outer + s) / 2, (outer + s) / 2, z], [(outer - s) / 2, (outer + s) / 2, z]];
  const v = [...sq(outer, 0), ...sq(outer, H)];
  const base = v.length;
  for (const [s, z] of rings) v.push(...sq(s, z));
  const f = [];
  for (let k = 0; k < 4; k++) {
    const j = (k + 1) % 4;
    f.push([k, base + j, j], [k, base + k, base + j]); // 底の環
    f.push([k, j, 4 + j], [k, 4 + j, 4 + k]); // 外の壁
  }
  for (let r = 0; r + 1 < rings.length; r++) {
    const L = base + 4 * r;
    const U = L + 4;
    for (let k = 0; k < 4; k++) {
      const j = (k + 1) % 4;
      f.push([L + k, U + k, U + j], [L + k, U + j, L + j]); // 内の壁
    }
  }
  return { v, f };
}
/** 上面の無い箱（トレー）。外向き。 */
function tray([x0, y0, z0], [w, d, h]) {
  const unit = cube(1);
  return { v: unit.v.map(([x, y, z]) => [x0 + x * w, y0 + y * d, z0 + z * h]), f: unit.f.filter((_, i) => i !== 2 && i !== 3) };
}
/** 修復して、塞いだ面と交差する組が 0 で、開いたまま（または閉じても）交差が残る結果が書き出せないことを確かめる。 */
function repairedWithoutCrossings(mesh, steps, scale, label) {
  const result = repairMesh(mesh, { steps });
  assert.equal(naiveCrossings(result.mesh, addedFrom(result)), 0, `${label}: 塞いだ面が交差している`);
  const report = fullReport(mesh, [{ op: 'repair', steps }, scale]);
  return { result, report };
}

test('再レビュー P1: 欠けた面が大きい開いた角筒（内周が外周の蓋より上）は、体積の符号が反転しても、外周の蓋を塞がない', () => {
  // 指摘の再現: da383f2 は外接直方体の中心を基準にした体積の符号で蓋の外向きを決めていたので、外寸 60・内寸 50・外周の高さ 2・
  // 内周の上端 +100 の角筒では符号が負になり、両方を塞いで交差する三角形の組 8 のまま warn・書き出し可だった
  for (const [W, w, H, up] of [[60, 50, 2, 100], [100, 90, 1, 60], [200, 150, 5, 50]]) {
    const tube = lipTube(W, H, [[w, 0], [w, H + up]]);
    for (const steps of [['orient', 'holes'], ['clean', 'debris', 'orient', 'holes'], ['holes']]) {
      const label = `${W}/${w}/${H}/+${up} ${steps.join('+')}`;
      const { result, report } = repairedWithoutCrossings(tube, steps, { op: 'scale', axis: 'z', to: H + up }, label);
      // 外周の蓋は内側の壁が貫くので塞がない。内周の蓋（上端）はどこにも触れないので塞ぐ
      assert.deepEqual([result.detail.filledHoles, result.detail.skippedNested, result.detail.after.boundaryEdges], [1, 1, 4], label);
      assert.deepEqual([report.exportable, report.blocking.includes('open')], [false, true], label);
    }
  }
  // 角筒（30/10/200/+5）に、離れた上面の無いトレーを足した形（体積の符号が全体で変わる）
  const tube = lipTube(30, 200, [[10, 0], [10, 205]]);
  for (const [at, size] of [[[45, 0, 204], [200, 200, 1]], [[45, 0, 98], [150, 150, 2]]]) {
    const mesh = join(tube, tray(at, size));
    for (const steps of [['orient', 'holes'], ['holes']]) {
      const label = `トレー ${size} ${steps.join('+')}`;
      const { result, report } = repairedWithoutCrossings(mesh, steps, { op: 'scale', axis: 'z', to: 205 }, label);
      assert.deepEqual([result.detail.filledHoles, result.detail.skippedNested], [2, 1], label);
      assert.deepEqual([report.exportable, report.blocking.includes('open')], [false, true], label);
    }
  }
});

test('再レビュー P2: 縁で折り返す壁・漏斗（内周の壁が外周の蓋を貫く）は、壁の向きによらず、貫かれる蓋を塞がない', () => {
  // 指摘の再現: da383f2 は縁の隣の面だけで壁の向きを見たので、内周の壁が外周の蓋より上へ伸びて折り返す形で、
  // 交差する三角形の組 8〜24 のまま ok・書き出し可だった
  const H = 200;
  const cases = {
    '内向きの返し 8mm @+5': [[[10, 0], [10, H + 10], [8, H + 5]], [1, 1]],
    '外向きの返し 12mm @+5（内周の壁が内周の蓋も貫く）': [[[10, 0], [10, H + 10], [12, H + 5]], [0, 2]],
    '小さな返し 9.8mm @+0.5': [[[10, 0], [10, H + 1], [9.8, H + 0.5]], [1, 1]],
    '漏斗 8mm @-5（縁は外周の蓋より下）': [[[10, 0], [10, H + 10], [8, H - 5]], [1, 1]],
    '外向きに下へ 12mm @-5': [[[10, 0], [10, H + 10], [12, H - 5]], [0, 2]],
  };
  for (const [name, [rings, expected]] of Object.entries(cases)) {
    for (const flip of [false, true]) {
      const mesh = flip ? inverted(lipTube(30, H, rings)) : lipTube(30, H, rings);
      for (const steps of [['orient', 'holes'], ['holes']]) {
        const label = `${name}${flip ? '（裏返し）' : ''} ${steps.join('+')}`;
        const { result, report } = repairedWithoutCrossings(mesh, steps, { op: 'scale', axis: 'z', to: 200 }, label);
        assert.deepEqual([result.detail.filledHoles, result.detail.skippedNested], expected, label);
        assert.equal(report.exportable, false, label);
      }
    }
  }
});

/** 同じ平面の外周 A と内周 B（B の角が A の右の縁の上にある）。A は高さ 20 の柱の上端、B は深さ 10 の穴の縁。shift だけ平行移動する。 */
function nestedOnEdge(shift = [0, 0, 0], B = [[15, -7], [20, 0], [15, 7]]) {
  const A = [[0, -10], [10, -10], [20, -4], [20, 4], [10, 10], [0, 10], [-10, 0]];
  const v = [];
  const f = [];
  const n = A.length;
  const m = B.length;
  for (const [x, y] of A) v.push([x, y, 0]);
  for (const [x, y] of A) v.push([x, y, 20]);
  for (let k = 0; k < n; k++) { const j = (k + 1) % n; f.push([k, j, n + j], [k, n + j, n + k]); }
  for (let k = 1; k + 1 < n; k++) f.push([0, k + 1, k]);
  const b = v.length;
  for (const [x, y] of B) v.push([x, y, 10]);
  for (const [x, y] of B) v.push([x, y, 20]);
  for (let k = 0; k < m; k++) { const j = (k + 1) % m; f.push([b + k, b + m + j, b + j], [b + k, b + m + k, b + m + j]); }
  for (let k = 1; k + 1 < m; k++) f.push([b, b + k, b + k + 1]);
  return { v: v.map((p) => p.map((x, k) => x + shift[k])), f };
}

test('再レビュー P2: 同じ平面で入れ子の輪郭（内周の角が外周の辺の上）は、平行移動しても、修復の呼び方によらず塞がない', () => {
  // 指摘の再現: da383f2 は射影の偶奇の判定（半開区間）で入れ子を見逃し、整数の平行移動 202 通り中 195 通りで両方塞いだ。
  // applyOperations 経由（原点へ移してから修復）と repairMesh 直接で結果が食い違っていた
  let seed = 12345;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const shifts = [[0, 0, 0], [-5, 0, -10], [1e6, -1e6, 1e6], [-999983, 7, 1e6 + 3]];
  for (let i = 0; i < 24; i++) shifts.push([0, 1, 2].map(() => Math.round(next() * 200 - 100)));
  const list = ops([{ op: 'repair', steps: ['orient', 'holes'] }]);
  for (const shift of shifts) {
    for (const B of [[[15, -7], [20, 0], [15, 7]], [[-5, 5], [-5, -5], [0, -10]]]) {
      const mesh = nestedOnEdge(shift, B);
      const direct = repairMesh(mesh, { steps: ['orient', 'holes'] }).detail;
      const applied = applyOperations(mesh, list).steps[0].detail;
      assert.deepEqual([direct.filledHoles, direct.skippedNested], [0, 2], `直接 ${shift}`);
      assert.deepEqual([applied.filledHoles, applied.skippedNested], [0, 2], `applyOperations ${shift}`);
    }
  }
  // 再レビュー P1 の角筒も、原点から離れた入力で直接呼んだ結果と、applyOperations 経由の結果が同じ
  const tube = lipTube(60, 2, [[50, 0], [50, 102]]);
  for (const offset of [0, 1e6, -3.5e6]) {
    const far = { v: tube.v.map((p) => p.map((x) => x + offset)), f: tube.f };
    const direct = repairMesh(far, { steps: ['orient', 'holes'] }).detail;
    const applied = applyOperations(far, list).steps[0].detail;
    assert.deepEqual([direct.filledHoles, direct.skippedNested, applied.filledHoles, applied.skippedNested], [1, 1, 1, 1], `${offset}`);
  }
});

test('穴埋め: 塞いだ面は元の面・ほかの蓋と交差しない（乱数で作った開いた形 300 件。固定の種）。結果は面の並びの順序によらない', () => {
  let seed = 20261209;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const int = (a, b) => a + Math.floor(rand() * (b - a + 1));
  const shapes = [
    // 箱（上下左右の面を 1〜3 組外す）
    () => {
      const size = [int(5, 40), int(5, 40), int(5, 40)];
      const unit = cube(1);
      const drop = new Set(Array.from({ length: int(1, 3) }, () => int(0, 5)));
      return { v: unit.v.map((p) => p.map((x, k) => x * size[k])), f: unit.f.filter((_, i) => !drop.has(i >> 1)) };
    },
    // 角筒（上端の環を外す。内周の上端は上・同じ・下・傾き）
    () => {
      const outer = int(10, 60);
      const inner = int(2, outer - 4);
      const h = int(1, 50);
      return openTube(outer, inner, h, pick([{ innerTop: h + pick([0, 0.1, 3, 40]) }, { innerTop: h }, { innerTop: h - pick([0.01, 1, h / 2]) }, { innerZ: (x) => h + pick([-3, 0, 2]) + (x - outer / 2) * pick([0.05, 0.3]) }]));
    },
    // 折り返しのある角筒
    () => {
      const H = int(2, 60);
      const w = int(4, 20);
      return lipTube(30, H, [[w, 0], [w, H + int(-1, 30)], [w + pick([-2, -0.5, 1, 3]), H + int(-5, 20)]]);
    },
    // 上面の無いトレー
    () => tray([0, 0, 0], [int(5, 80), int(5, 80), pick([0.5, 1, 5])]),
    // 側面に穴のある角柱・円柱（上端を開く場合あり）
    () => ringPrism(pick([4, 6, 16]), int(2, 5), int(5, 40), { top: rand() < 0.5, skip: [[int(0, 1), int(0, 3)]] }),
    // 再レビューの指摘の形を、寸法を変えて: 壁の薄い低い角筒で内周の上端が高い（開いたままの体積の符号が反転する）
    () => {
      const W = int(20, 200);
      const H = int(1, 5);
      return lipTube(W, H, [[W - int(4, Math.floor(W / 2)), 0], [W - int(4, Math.floor(W / 2)), H + int(10, 100)]].map(([s, z], k, all) => [all[0][0], z]));
    },
    // 縁で折り返す内周（返し・漏斗）
    () => {
      const H = int(20, 200);
      const up = int(2, 20);
      return lipTube(30, H, [[10, 0], [10, H + up], [pick([8, 9.8, 12]), H + int(-5, up - 1)]]);
    },
    // 同じ平面で入れ子（内周の角が外周の辺の上）
    () => nestedOnEdge([0, 0, 0], pick([[[15, -7], [20, 0], [15, 7]], [[-5, 5], [-5, -5], [0, -10]], [[14.99, -7], [19.99, 0], [14.99, 7]]])),
  ];
  const stepsList = [['holes'], ['orient', 'holes'], ['clean', 'debris', 'orient', 'holes']];
  let filled = 0;
  let blocked = 0;
  let exported = 0;
  for (let n = 0; n < 300; n++) {
    let mesh = { v: [], f: [] };
    const parts = int(1, 3);
    for (let p = 0; p < parts; p++) {
      let part = pick(shapes)();
      if (rand() < 0.3) part = inverted(part);
      const shift = [int(-40, 40), int(-40, 40), int(-40, 40)];
      mesh = join(mesh, { v: part.v.map((q) => q.map((x, k) => x + shift[k])), f: part.f });
    }
    if (rand() < 0.2) mesh = { v: mesh.v.map((q) => q.map((x) => x + 1e6)), f: mesh.f };
    const steps = pick(stepsList);
    const result = repairMesh(mesh, { steps });
    filled += result.detail.filledHoles;
    blocked += result.detail.skippedNested;
    assert.equal(naiveCrossings(result.mesh, addedFrom(result)), 0, `${n}: 塞いだ面が交差している`);
    // 面の並びを逆にしても、塞ぐ・塞がないの数は同じ
    const reversed = repairMesh({ v: mesh.v, f: mesh.f.slice().reverse() }, { steps }).detail;
    assert.deepEqual([reversed.filledHoles, reversed.skippedNested, reversed.skippedThin, reversed.skippedShape], [result.detail.filledHoles, result.detail.skippedNested, result.detail.skippedThin, result.detail.skippedShape], `${n}: 順序`);
    if (n % 10 === 0) {
      const report = fullReport(mesh, [{ op: 'repair', steps }, { op: 'scale', axis: 'longest', to: 100 }]);
      if (report.exportable) exported += 1;
    }
  }
  // 乱数の形が偏っていないこと（塞いだ・塞がなかった・書き出せたが、どれもある）
  assert.ok(filled > 100 && blocked > 20 && exported > 0, `${filled} / ${blocked} / ${exported}`);
});

// ---------------------------------------------------------------- 再々レビュー（1295169）の指摘の回帰テスト

test('再々レビュー H1: 塞ぐと薄すぎる膜（ほぼ平行に向かい合い、隔たりが輪郭の大きさの 1/1000 未満）になる穴は塞がない（skippedThin）', () => {
  // 指摘の再現: 外寸 30 × 30・内寸 10 × 10 の角筒の内周が 3e-4〜0.01mm 低い。1295169 は外周と内周を塞ぎ、0.01mm 以下の膜で覆った
  // 止まり穴が ok / 書き出し可だった（高さ 20mm では warn / 書き出し可）
  for (const H of [200, 20]) {
    for (const gap of [3e-4, 1e-3, 0.01, 0.04]) {
      const tube = openTube(30, 10, H, { innerTop: H - gap });
      const { detail } = repairMesh(tube, { steps: ['orient', 'holes'] });
      assert.deepEqual([detail.filledHoles, detail.skippedNested, detail.skippedThin, detail.after.watertight], [0, 0, 2, false], `${H}/${gap}`);
      const report = fullReport(tube, [{ op: 'repair', steps: ['orient', 'holes'] }, { op: 'scale', axis: 'z', to: H }]);
      assert.deepEqual([report.exportable, report.blocking], [false, ['open']], `${H}/${gap}`);
      assert.match(report.issues.find((issue) => issue.id === 'holes_thin')?.text ?? '', /2 個の穴を塞ぎませんでした.*薄すぎる膜/, `${H}/${gap}`);
    }
    // さらに近い（形の大きさの FLAT_OVERLAP_TOLERANCE 以内）と、ほぼ同じ平面の重なり（skippedNested）。どちらにしても塞がない
    const flat = repairMesh(openTube(30, 10, H, { innerTop: H - 1e-4 }), { steps: ['orient', 'holes'] }).detail;
    assert.deepEqual([flat.filledHoles, flat.skippedNested + flat.skippedThin], [0, 2], `${H}/1e-4`);
    // 下限の上: 隔たりの基準は 2 つの輪郭の大きいほう（外周 30 × 30 の対角 42.4mm の 1/1000 = 0.0424mm）。0.045mm・0.1mm・0.4mm は塞ぐ
    for (const gap of [0.045, 0.1, 0.4]) {
      const tube = openTube(30, 10, H, { innerTop: H - gap });
      const { mesh, detail } = repairMesh(tube, { steps: ['orient', 'holes'] });
      assert.deepEqual([detail.filledHoles, detail.skippedThin, detail.after.watertight], [2, 0, true], `${H}/${gap}`);
      near(checkMesh(mesh).volume, 900 * H - 100 * (H - gap), 1e-6, `${H}/${gap}`);
      assert.equal(naiveCrossings(mesh, addedFrom({ mesh, detail })), 0);
      const report = fullReport(tube, [{ op: 'repair', steps: ['orient', 'holes'] }, { op: 'scale', axis: 'z', to: H }]);
      assert.equal(report.exportable, true, `${H}/${gap}`);
      assert.ok(!report.issues.some((issue) => issue.id === 'holes_thin'));
    }
  }
  // 厚みが輪郭の 1/1000 未満の板（100 × 100 × 0.1mm。上面がまるごと欠けている。対角 141mm → 0.141mm）は塞がない。0.2mm は塞ぐ
  const plate = (t, drop) => ({ v: cube(1).v.map(([x, y, z]) => [x * 100, y * 100, z * t]), f: cube(1).f.filter((_, i) => !drop.includes(i)) });
  for (const [t, filled] of [[0.05, 0], [0.1, 0], [0.2, 1], [0.5, 1]]) {
    const { detail } = repairMesh(plate(t, [2, 3]), { steps: ['holes'] });
    assert.deepEqual([detail.filledHoles, detail.skippedThin], [filled, 1 - filled], `板 ${t}`);
  }
  // 塞げる形は変わらない: 上下が欠けた箱（筒。隔たりは高さ）、側面の欠けた薄い板（隔たりは輪郭の向かいの面で、平行に向かい合わない）
  const sleeve = repairMesh(plate(5, [0, 1, 2, 3]), { steps: ['holes'] }).detail;
  assert.deepEqual([sleeve.filledHoles, sleeve.skippedThin, sleeve.after.watertight], [2, 0, true]);
  const edge = repairMesh(plate(0.1, [4, 5]), { steps: ['holes'] }).detail;
  assert.deepEqual([edge.filledHoles, edge.skippedThin, edge.after.watertight], [1, 0, true]);
});

test('再々レビュー H2: 書き出しの float32 の丸めで交差する蓋（形の大きさの 2e-9〜3e-8 だけ離れた面）は塞がない', () => {
  // 指摘の再現: 傾けた上面の無い箱と、蓋の平面のすぐ外に頂点を下にした四面体。1295169（接触の許容 1e-9）は塞ぎ、float32 に丸めると
  // 蓋と四面体が交差する組（40 件中 2e-9: 31 件、1e-8: 24 件、3e-8: 13 件）が書き出し可だった
  const rotate = ([x, y, z]) => {
    const [a, b] = [0.4, 0.7];
    const x1 = Math.cos(a) * x - Math.sin(a) * y;
    const y1 = Math.sin(a) * x + Math.cos(a) * y;
    return [x1, Math.cos(b) * y1 - Math.sin(b) * z, Math.sin(b) * y1 + Math.cos(b) * z];
  };
  const list = ops([{ op: 'repair', steps: ['holes'] }, { op: 'scale', axis: 'longest', to: 100 }]);
  const tilted = (gap, t) => {
    const [px, py] = [2 + ((t * 0.137) % 6), 2 + ((t * 0.311) % 6)];
    const tet = { v: [[px, py, 10 + gap], [px - 1, py - 1, 13], [px + 1.3, py - 0.7, 13], [px, py + 1.2, 13]], f: [[0, 2, 1], [0, 3, 2], [0, 1, 3], [1, 2, 3]] };
    const mesh = join(tray([0, 0, 0], [10, 10, 10]), tet);
    return { v: mesh.v.map(rotate), f: mesh.f };
  };
  for (const rel of [2e-9, 1e-8, 3e-8]) {
    let crossed = 0;
    const filled = [];
    for (let t = 0; t < 40; t++) {
      const applied = applyOperations(tilted(rel * 14, t), list);
      const { addedFaces, filledHoles, skippedNested } = applied.steps[0].detail;
      // 書き出す座標（float32 に丸めたもの）で、テスト側の独立した数え上げで交差を数える（1295169 では 30・23・11 件で交差）
      const f32 = { v: applied.mesh.v.map((p) => p.map(Math.fround)), f: applied.mesh.f };
      if (naiveCrossings(f32, f32.f.length - addedFaces) > 0) crossed += 1;
      filled.push([filledHoles, skippedNested]);
    }
    assert.equal(crossed, 0, `${rel}: float32 に丸めると交差する結果`);
    assert.ok(filled.every(([n, nested]) => n === 0 && nested === 1), `${rel}: 接触として塞がない`);
  }
  // はっきり離れていれば（形の大きさの 1e-5）塞ぐ
  const apart = applyOperations(tilted(14e-5, 0), list);
  assert.deepEqual([apart.steps[0].detail.filledHoles, apart.steps[0].detail.after.watertight], [1, true]);
  assert.equal(naiveCrossings({ v: apart.mesh.v.map((p) => p.map(Math.fround)), f: apart.mesh.f }, apart.mesh.f.length - apart.steps[0].detail.addedFaces), 0);
});

test('再々レビュー H3: 塞げる穴が 1 つも無い形（三角形 1 枚・四角形 1 枚）には、穴埋めを提案しない（適用しても閉じない）', () => {
  // 指摘の再現: 1295169 は needed に holes を入れ、適用しても閉じず（三角形 1 枚は面積の確かめで、四角形 1 枚は 1 枚の面を袋に閉じる形で
  // 塞がない）、適用後も同じ提案を出し続けた
  const triangle = { v: [[0, 0, 0], [10, 0, 0], [0, 10, 0]], f: [[0, 1, 2]] };
  const quad = { v: [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]], f: [[0, 1, 2], [0, 2, 3]] };
  for (const [label, mesh] of [['三角形', triangle], ['四角形', quad]]) {
    const before = suggestRepair(checkMesh(mesh), mesh);
    assert.deepEqual([before.needed, before.optional], [[], []], label);
    assert.match(before.notes.join(''), /塞げる穴がありません/, label);
    const after = fullReport(mesh, [{ op: 'repair', steps: ['holes'] }, { op: 'scale', axis: 'longest', to: 100 }]);
    assert.deepEqual([after.exportable, after.repair.needed, after.repair.optional], [false, [], []], label);
  }
  // 塞げる穴があれば、これまでどおり needed（面 1 枚の欠け）
  const blob = blobMesh(7);
  const chipped = { v: blob.v, f: blob.f.slice(0, -1) };
  assert.deepEqual(suggestRepair(checkMesh(chipped), chipped).needed, ['holes']);
});
