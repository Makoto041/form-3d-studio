// 外部メッシュの修復（面のつながり）と加工（底面の平坦化・貫通穴）。どれも決定論的な操作で、生成はやり直さない。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { loadKernel } from '../shared/kernel.js';
import { checkMesh } from '../shared/mesh/check.js';
import { HEAVY_OPERATIONS, MIN_MEAN_THICKNESS, applyOperations, assetReport, validateOperations } from '../shared/mesh/asset.js';
import { FILL_WARN_PERCENT, HOLE_EDGES, REPAIR_STEPS, repairMesh, suggestRepair } from '../shared/mesh/repair.js';
import { DRILL_MIN_DEPTH, acceptedAsSolid, contactArea, drillHole, flattenBase } from '../shared/mesh/solid.js';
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
  // 指摘の再現: z = 1e-5·(x²+y²) の 1 枚の面を塞いで 100mm に → 100 × 100 × 0.01mm が書き出し可だった
  const sheet = sheetMesh(1e-5);
  const report = fullReport(sheet, [{ op: 'repair', steps: ['holes'] }, { op: 'scale', axis: 'x', to: 100 }]);
  assert.deepEqual(report.metrics.dimensions, [100, 100, 0.01]);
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
    const first = app.jobs.build(id);
    assert.equal(app.jobs.build(id).mesh, first.mesh, '同じ操作一覧なら、持っておいた結果をそのまま返す');
    const put = (operations) => app.call('PUT', `/api/gen/assets/${id}/operations`, { operations });
    const sized = await put([{ op: 'scale', axis: 'z', to: 80 }]);
    assert.equal(sized.status, 200);
    const built = app.jobs.build(id);
    assert.equal(built.report.metrics.dimensions[2], 80);
    assert.equal(app.jobs.build(id).mesh, built.mesh, '保存のときに適用した結果を、続く表示でも使う');
    assert.deepEqual((await app.call('GET', `/api/gen/assets/${id}`)).data.asset.report, JSON.parse(JSON.stringify(sized.data.asset.report)));
    for (const to of [60, 70, 90]) assert.equal((await put([{ op: 'scale', axis: 'z', to }])).status, 200);
    assert.ok(app.jobs.builds.size <= 2, `持っている件数 ${app.jobs.builds.size}`);
    assert.equal(app.jobs.build(id).report.metrics.dimensions[2], 90, '操作を変えれば、別の結果');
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
