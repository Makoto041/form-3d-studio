// Phase 7C（画像→印刷用素体）の固定課題 3 つ（実用品・装飾品・非対称形状）の通しの回帰試験。実生成なし・合成メッシュだけの先行準備。
// 課題のメッシュは test/fixed-tasks-7c.fixture.js が式から決定論的に作る（生成モデルの出力を模した、単位の無い三角形メッシュのファイル）。
// 既存の公開関数だけを使い、製品のコードは変えない:
//   取り込み（ingestMesh）→ 検査（checkMesh・selfIntersections）→ 実装済みの加工（buildAsset: 向き・大きさ・伸縮・修復・平坦化・穴あけ）
//   → 再検査（assetReport + gatedReport）→ 関門（exportRefusal）→ 書き出し（STL / GLB は encodeAssetMesh、3MF は to3mf）。
// 期待値は、加工の出力を写さず、元のメッシュからこの試験の中で独立に計算する（向き・倍率の変換、平面で切った形の外寸と体積、
// 穴の体積、オイラー標数）。サーバーの経路（偽の生成方式 → PUT operations → 確定 → 作品の保存 → 書き出し）も同じ課題で通す。
// 7C で必要だが既存の機能に無いもの（中空化・3MF の書き出しの経路・肉厚の測定など）は、ここでは試験せず、報告に一覧で残す。
// 鍵・外部通信・実生成・モデルの取得なし。メッシュは 1 万面前後（全体で数秒）。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadKernel } from '../shared/kernel.js';
import { buildAsset, encodeAssetMesh, exportRefusal, gatedReport, ingestMesh } from '../shared/mesh/pipeline.js';
import { checkMesh } from '../shared/mesh/check.js';
import { selfIntersections } from '../shared/mesh/intersect.js';
import { parseMesh } from '../shared/mesh/formats.js';
import { validateOperations } from '../shared/mesh/asset.js';
import { to3mf } from '../shared/geometry/threemf.js';
import { defineProvider } from '../shared/gen/providers.js';
import { loadConfig } from '../server/config.js';
import { validatePreview, resultDetail } from '../web/js/gen.js';
import { readAssetView } from '../web/js/mesh-ops.js';
import { startTestApp } from './helpers.js';
import { read3mf } from './zip.js';
import { BROKEN, CUP, TASKS } from './fixed-tasks-7c.fixture.js';

before(() => loadKernel());

// 既定のプリンター（Bambu Lab X2D、造形範囲 256 × 256 × 260 mm）。サーバーの既定と同じ値を使う
const PRINTER = loadConfig({}).printer;
// 検査で測れない項目（check.js の unverified）。自己交差は、検査して交差が無かったときだけ外れる
const NOT_MEASURED = ['肉厚', '内部に隠れた面', '印刷できるかどうか'];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const meshDigest = (mesh) => sha(JSON.stringify(mesh));
const near = (actual, expected, tolerance, label = '') => assert.ok(Math.abs(actual - expected) <= tolerance, `${label} 実際 ${actual}、期待 ${expected}（±${tolerance}）`);
const taskOf = (id) => TASKS.find((task) => task.id === id);
const ops = (list) => {
  const result = validateOperations(list);
  assert.equal(result.ok, true, result.message);
  return result.operations;
};

// ---------------------------------------------------------------- 独立の計算（加工の出力を写さない）

function boundsOf(points) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[k]); max[k] = Math.max(max[k], p[k]); }
  return { min, max, size: max.map((x, k) => x - min[k]) };
}
const usedBounds = (mesh) => boundsOf([...new Set(mesh.f.flat())].map((i) => mesh.v[i]));

/** 符号つきの体積（原点を頂点にした四面体の和）。 */
function volumeOf(mesh, origin = [0, 0, 0]) {
  let sum = 0;
  for (const t of mesh.f) {
    const [a, b, c] = t.map((i) => mesh.v[i].map((x, k) => x - origin[k]));
    sum += a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  return sum / 6;
}

/** オイラー標数 V − E + F（面が使う頂点だけ）。閉じた 1 つの塊なら 2 − 2 × 種数。 */
function eulerOf(mesh) {
  const edges = new Set();
  for (const [a, b, c] of mesh.f) for (const [p, q] of [[a, b], [b, c], [c, a]]) edges.add(p < q ? `${p},${q}` : `${q},${p}`);
  return new Set(mesh.f.flat()).size - edges.size + mesh.f.length;
}

/**
 * 閉じたメッシュを平面 z = c で切った上側（z ≥ c）の、体積と外寸。切り口の蓋は平面上にあるので、平面上の点を頂点にした四面体の和では
 * 0 になり、側の面を平面で切った多角形だけで体積が求まる。外寸は、切った多角形の頂点（平面より上の頂点と、辺と平面の交点）から。
 */
function clipAbove(mesh, c) {
  const origin = [0, 0, c];
  let six = 0;
  const points = [];
  for (const t of mesh.f) {
    const poly = [];
    for (let i = 0; i < 3; i++) {
      const p = mesh.v[t[i]];
      const q = mesh.v[t[(i + 1) % 3]];
      if (p[2] >= c) poly.push(p);
      if ((p[2] >= c) !== (q[2] >= c)) {
        const s = (c - p[2]) / (q[2] - p[2]);
        poly.push([p[0] + s * (q[0] - p[0]), p[1] + s * (q[1] - p[1]), c]);
      }
    }
    if (poly.length < 3) continue;
    points.push(...poly);
    for (let i = 1; i + 1 < poly.length; i++) six += 6 * volumeOf({ v: [poly[0], poly[i], poly[i + 1]], f: [[0, 1, 2]] }, origin);
  }
  return { volume: six / 6, bounds: boundsOf(points) };
}

// 向き（どの向きを上にするか）: 試験で使う +y と +z だけを、定義（右手系の回転・行列式 +1）から書く
const ORIENT = { '+z': ([x, y, z]) => [x, y, z], '+y': ([x, y, z]) => [x, -z, y] };

/**
 * 操作の一覧のうち、向き・大きさ・伸縮を独立に当てた形（加工の前の形。mm）と、平坦化・穴あけの指定を返す。
 * 大きさは、その時点の外寸（面が使う頂点）の指定の向き（longest は最大の向き）を to に合わせる等倍の拡大。
 */
function expectedShape(original, operations) {
  let v = original.v.map((p) => [...p]);
  let flatten = null;
  let drill = null;
  for (const op of operations) {
    if (op.op === 'orient') v = v.map(ORIENT[op.up]);
    else if (op.op === 'scale') {
      const size = boundsOf(v).size;
      const k = op.axis === 'longest' ? size.indexOf(Math.max(...size)) : 'xyz'.indexOf(op.axis);
      const factor = op.to / size[k];
      v = v.map((p) => p.map((x) => x * factor));
    } else if (op.op === 'stretch') v = v.map((p) => p.map((x, k) => x * op.factors[k]));
    else if (op.op === 'flatten') flatten = op.depth;
    else if (op.op === 'drill') drill = op;
    else if (op.op !== 'repair') throw new Error(`試験が知らない操作: ${op.op}`);
  }
  return { mesh: { v, f: original.f }, flatten, drill };
}

/** 点の検索（格子に分けて近い点を探す）。 */
function pointIndex(points, cell = 1e-3) {
  const map = new Map();
  const key = (p) => p.map((x) => Math.floor(x / cell));
  for (const p of points) {
    const k = key(p).join(',');
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(p);
  }
  return (q, tolerance) => {
    const [i, j, l] = key(q);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
      for (const p of map.get(`${i + a},${j + b},${l + c}`) ?? []) if (Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) <= tolerance) return true;
    }
    return false;
  };
}

// 正 64 角形の穴（solid.js の HOLE_SEGMENTS と同じ分割。穴の体積の期待値に使う）
const HOLE_SEGMENTS = 64;
const holeSection = (radius) => 0.5 * HOLE_SEGMENTS * radius ** 2 * Math.sin((2 * Math.PI) / HOLE_SEGMENTS);
// 座標の比較の許容 (mm)。形状カーネルは座標を float32 で受け渡す（外寸 120mm で 1 刻み 8e-6mm）
const POS = 1e-4;

// ---------------------------------------------------------------- 通しの経路（純粋な関数だけ）

/** 課題 1 つを、ファイルのバイト列から書き出しまで通す。毎回ファイルを作り直す（決定論の確認のため）。 */
async function runTask(task, operations = task.operations) {
  const bytes = task.bytes();
  const ingested = ingestMesh(bytes);
  assert.equal(ingested.ok, true, ingested.message);
  const originalCopy = JSON.stringify(ingested.mesh);
  const operationsList = ops(operations);
  const asset = { name: task.id, color: '#4f7cac', operations: operationsList };
  const built = buildAsset(ingested.mesh, asset, PRINTER);
  assert.equal(built.rejected, undefined, built.rejected);
  const self = built.report.check.watertight ? selfIntersections(built.mesh) : null;
  const report = gatedReport(built.report, self);
  const refusal = exportRefusal(report);
  const files = refusal ? null : {
    stl: new Uint8Array(encodeAssetMesh(asset, built.mesh, 'stl')),
    glb: new Uint8Array(encodeAssetMesh(asset, built.mesh, 'glb')),
    // メッシュ資産の 3MF は製品の書き出し経路に無い（サーバーは STL / GLB だけ）。ここは符号化の関数を直接呼ぶ確認で、3MF 書き出しの対応を意味しない。
    '3mf': new Uint8Array(await to3mf([{ name: task.id, mesh: built.mesh }], { title: task.id })),
  };
  return { bytes, ingested, originalCopy, operations: operationsList, asset, built, self, report, refusal, files };
}

const runs = new Map();
const firstRun = (task) => {
  if (!runs.has(task.id)) runs.set(task.id, runTask(task));
  return runs.get(task.id);
};

for (const task of TASKS) {
  test(`7C 固定課題 ${task.label}: 不信入力として取り込み、検査する（元の形は閉じた 1 つの立体・自己交差なし・大きさ未指定）`, async () => {
    const { bytes, ingested, built, report } = await runTask(task, []);
    const shape = task.shape();
    assert.equal(ingested.format, task.format);
    assert.deepEqual(ingested.notes, [], '読み飛ばしなし');
    assert.deepEqual([ingested.triangles, ingested.vertices], [shape.f.length, shape.v.length], '面・頂点の数は作った形と同じ（同じ位置の頂点のまとめで減らない）');
    assert.ok(ingested.triangles >= 5000 && ingested.triangles <= 20000, `面の数 ${ingested.triangles}`);
    // 外寸: ファイルの座標系のまま（Y 上の STL は y と z が入れ替わる。GLB は読み取りが Z 上へ直す）
    const truth = boundsOf(shape.v).size;
    const expected = task.format === 'stl' ? [truth[0], truth[2], truth[1]] : truth;
    ingested.size.forEach((x, k) => near(x, expected[k], 1e-5 * Math.max(...expected), `外寸[${k}]`));
    const check = checkMesh(ingested.mesh);
    for (const [key, value] of Object.entries({ watertight: true, closed: true, shells: 1, components: 1, boundaryEdges: 0, nonManifoldEdges: 0, misorientedEdges: 0, degenerate: 0, inverted: false })) {
      assert.equal(check[key], value, key);
    }
    near(check.volume, volumeOf(shape), 1e-5 * Math.abs(volumeOf(shape)), '体積（向きの入れ替えは回転なので符号は変わらない）');
    assert.ok(check.volume > 0, '面は外向き');
    const self = selfIntersections(ingested.mesh);
    assert.deepEqual([self.status, self.count, self.limited], ['clear', 0, false], '自己交差なし（最後まで調べた）');
    // 操作なし: 生成結果の数値には単位が無いので、書き出せない（大きさ未指定）。操作なしの形は元の形そのもの（造形面へ置くだけ）
    assert.deepEqual(report.blocking, ['unsized']);
    assert.equal(report.exportable, false);
    assert.deepEqual(built.mesh.f, ingested.mesh.f, '面は元のまま');
    const shift = built.mesh.v[0].map((x, k) => x - ingested.mesh.v[0][k]);
    built.mesh.v.forEach((p, i) => p.forEach((x, k) => near(x, ingested.mesh.v[i][k] + shift[k], 1e-9, `頂点 ${i}`)));
    assert.equal(sha(task.bytes()), sha(bytes), '同じ式から同じファイル');
  });

  test(`7C 固定課題 ${task.label}: 加工 → 再検査 → 関門を通り、寸法・元の形の保持・体積が独立の計算と合う`, async () => {
    const { ingested, originalCopy, operations, built, self, report, refusal } = await firstRun(task);
    assert.equal(JSON.stringify(ingested.mesh), originalCopy, '元のメッシュは書き換えない');
    assert.deepEqual([self.status, self.count, self.limited], ['clear', 0, false], '加工後も自己交差なし');
    assert.deepEqual([report.level, report.exportable, report.blocking, refusal], ['ok', true, [], null]);
    assert.deepEqual([report.check.watertight, report.check.shells, report.check.components, report.check.degenerate, report.solid], [true, 1, 1, 0, true]);
    assert.ok(report.precision.stl.sound && report.precision.glb.sound, '書き出す精度（float32）でも同じ立体');
    assert.deepEqual(built.steps.map((step) => step.op), operations.map((op) => op.op));

    // 期待値: 向き・大きさ・伸縮を独立に当て、平坦化の平面で切った形
    const { mesh: shaped, flatten, drill } = expectedShape(ingested.mesh, operations);
    const plane = boundsOf(shaped.v).min[2] + flatten;
    const cut = clipAbove(shaped, plane);
    const centre = [(cut.bounds.min[0] + cut.bounds.max[0]) / 2, (cut.bounds.min[1] + cut.bounds.max[1]) / 2, plane];
    const got = usedBounds(built.mesh);
    // 造形面へ置く: 底が z = 0、XY の中心が原点
    near(got.min[2], 0, 1e-9, '底の高さ');
    near((got.min[0] + got.max[0]) / 2, 0, 1e-9, 'x の中心');
    near((got.min[1] + got.max[1]) / 2, 0, 1e-9, 'y の中心');
    // 外寸: XY は切った形の外寸、高さは（加工前の高さ − 平坦化の深さ）
    near(got.size[0], cut.bounds.size[0], POS, '外寸 x');
    near(got.size[1], cut.bounds.size[1], POS, '外寸 y');
    near(got.size[2], boundsOf(shaped.v).size[2] - flatten, POS, '外寸 z = 加工前の高さ − 平坦化の深さ');
    // 大きさの操作で指定した向きの寸法（平坦化の前）が指定どおり
    const scale = operations.find((op) => op.op === 'scale');
    const scaleStep = built.steps[operations.indexOf(scale)];
    const k = scale.axis === 'longest' ? scaleStep.after.indexOf(Math.max(...scaleStep.after)) : 'xyz'.indexOf(scale.axis);
    assert.equal(scaleStep.after[k], scale.to, `大きさの操作のあと、${'xyz'[k]} が ${scale.to}mm`);
    boundsOf(shaped.v).size.forEach((x, i) => near(built.steps.at(-1 - (drill ? 1 : 0)).before[i], Math.round(x * 100) / 100, 0.011, `平坦化の前の外寸[${i}]`));

    // 元の形の保持: 加工の届かない頂点（平面より上・穴の外）は、すべて同じ位置に残る。結果の頂点はどれも、元の頂点・切り口の平面・穴の壁のどれか
    const radius = drill ? drill.diameter / 2 : 0;
    const placed = (p) => [p[0] - centre[0], p[1] - centre[1], p[2] - centre[2]];
    const inHoleReach = (q) => drill && Math.hypot(q[0], q[1]) <= radius + 1e-3;
    const hasResult = pointIndex(built.mesh.v);
    let kept = 0;
    for (const p of shaped.v) {
      const q = placed(p);
      if (q[2] <= 1e-3 || inHoleReach(q)) continue;
      assert.ok(hasResult(q, POS), `元の頂点 ${p} が加工後に見つからない`);
      kept += 1;
    }
    const hasOriginal = pointIndex(shaped.v.map(placed));
    const apothem = radius * Math.cos(Math.PI / HOLE_SEGMENTS);
    const unexplained = built.mesh.v.filter((q) => !hasOriginal(q, POS) && Math.abs(q[2]) > POS && !(drill && Math.hypot(q[0], q[1]) >= apothem - 1e-3 && Math.hypot(q[0], q[1]) <= radius + 1e-3));
    assert.deepEqual(unexplained, [], '元の頂点・切り口・穴の壁のどれでもない頂点が無い（ほかの場所の形は変わっていない）');
    // 平坦化・穴で消えるのは底の数段の輪だけ（① は外の底 8 段 + 底の丸み 2 段 × 96 + 2 つの極（底の中心・穴の中の内の底の中心）、
    // ② は輪の底の 117 個、③ は底の輪 72 + 底の中心 1）。固定課題の形が変わっていないことの確かめも兼ねる
    assert.equal(shaped.v.length - kept, { utility: 10 * CUP.AROUND + 2, ornament: 117, asymmetric: 73 }[task.id], `残った元の頂点 ${kept} / ${shaped.v.length}`);

    // 体積: 切った形の体積（独立の計算）− 穴の体積（正 64 角形の断面 × 穴が通る厚み）
    const holeVolume = drill ? holeSection(radius) * expectedHoleDepth(task, shaped, plane) : 0;
    near(report.check.volume, cut.volume - holeVolume, 1e-5 * cut.volume, '体積');
    near(built.steps.find((step) => step.op === 'flatten').detail.removedVolume, volumeOf(shaped) - cut.volume, 0.01 + 1e-5 * cut.volume, '平坦化で切り落とした体積');
    if (drill) near(built.steps.at(-1).detail.removedVolume, holeVolume, 0.01, '穴で取り除いた体積');
    // 穴の数（種数）: オイラー標数 2 − 2g
    const genus = { utility: 1, ornament: 1, asymmetric: 0 }[task.id];
    assert.equal(eulerOf(built.mesh), 2 - 2 * genus, `種数 ${genus}`);
    if (drill) assert.equal(built.steps.at(-1).detail.throughHoles, 1, '穴あけで貫通が 1 つ増えた');
  });

  test(`7C 固定課題 ${task.label}: 測れない項目は「未検証」のまま（合格と表示しない）`, async () => {
    const { report } = await firstRun(task);
    assert.deepEqual(report.unverified, NOT_MEASURED, '自己交差だけが検査済みで外れ、肉厚・内部に隠れた面・印刷できるかどうかは残る');
    assert.equal(report.selfIntersection.status, 'clear');
    // 平均の厚みの目安は出すが、肉厚の合格としては扱わない（未検証の一覧に残る・合格を言う項目は無い）
    assert.equal(typeof report.metrics.meanThicknessMm, 'number');
    assert.ok(!report.issues.some((issue) => /肉厚/.test(issue.text)), '肉厚について合否を言う項目は無い');
  });

  test(`7C 固定課題 ${task.label}: 書き出し（STL / GLB / 3MF）は決定論的で、読み戻すと同じ立体`, async () => {
    const first = await firstRun(task);
    const second = await runTask(task);
    const digests = (run) => ({ input: sha(run.bytes), mesh: meshDigest(run.built.mesh), ...Object.fromEntries(Object.entries(run.files).map(([kind, data]) => [kind, sha(data)])) });
    assert.deepEqual(digests(second), digests(first), '同じ入力から同じダイジェスト（入力・加工後のメッシュ・STL・GLB・3MF）');
    const { built, files } = first;
    const size = usedBounds(built.mesh).size;
    for (const [kind, unit] of [['stl', 1], ['glb', 1000]]) {
      const parsed = parseMesh(files[kind]);
      const check = checkMesh(parsed.mesh);
      assert.deepEqual([check.watertight, check.triangles, check.shells], [true, built.mesh.f.length, 1], kind);
      check.dimensions.forEach((x, k) => near(x * unit, size[k], POS, `${kind} の外寸[${k}]`)); // GLB は m
      near(check.volume * unit ** 3, first.report.check.volume, 1e-5 * first.report.check.volume, `${kind} の体積`);
    }
    const threemf = read3mf(files['3mf']);
    assert.equal(threemf.objects.length, 1);
    assert.match(threemf.xml, /unit="millimeter"/);
    assert.deepEqual(threemf.objects[0].mesh.f, built.mesh.f, '3MF の面は加工後のメッシュと同じ');
    const back = checkMesh(threemf.objects[0].mesh);
    assert.equal(back.watertight, true);
    back.dimensions.forEach((x, k) => near(x, size[k], POS, `3MF の外寸[${k}]`));
  });
}

/** 穴が通る厚み（mm）。① の小物入れの底の中心: 内の底（B × 倍率）から、平坦化した底の平面まで。 */
function expectedHoleDepth(task, shaped, plane) {
  assert.equal(task.id, 'utility', '穴あけは ① だけ');
  const factor = boundsOf(shaped.v).size[0] / boundsOf(task.shape().v).size[0];
  return CUP.B * factor - plane;
}

test('7C 固定課題: 3 つの課題は互いに別の形・別のファイル（取り違えの検出）', async () => {
  const results = await Promise.all(TASKS.map(firstRun));
  for (const kind of ['stl', 'glb', '3mf']) assert.equal(new Set(results.map((run) => sha(run.files[kind]))).size, 3, kind);
  assert.equal(new Set(results.map((run) => sha(run.bytes))).size, 3);
});

// ---------------------------------------------------------------- 失敗系: 壊した変種は関門が拒む

for (const broken of BROKEN) {
  test(`7C 固定課題 失敗系 ${broken.id}: 読めるが、関門が書き出しを拒む（${broken.expect.join('・')}）`, async () => {
    const run = await runTask({ ...taskOf(broken.task), bytes: broken.bytes }, broken.operations);
    assert.deepEqual([run.report.exportable, run.report.level, run.report.blocking], [false, 'error', broken.expect]);
    assert.ok(run.refusal, '書き出さない理由がある');
    assert.deepEqual(run.refusal.blocking, broken.expect);
    for (const id of broken.expect) assert.ok(run.refusal.message.includes(run.report.issues.find((issue) => issue.id === id).text), id);
    assert.equal(run.files, null, '書き出さない');
    assert.ok(NOT_MEASURED.every((item) => run.report.unverified.includes(item)), '測れない項目は未検証のまま');
    if (broken.id === 'utility-open') {
      assert.equal(run.report.check.boundaryEdges, 8, '抜いた 3 つの四角（6 枚）の周り');
      assert.equal(run.ingested.triangles, taskOf('utility').shape().f.length - broken.dropped);
      assert.equal(run.self, null, '閉じていない形は自己交差を調べない');
      assert.equal(run.report.unverified[0], '自己交差', '調べていないので、自己交差も未検証');
    }
    if (broken.id === 'ornament-bead') {
      assert.deepEqual([run.self.status, run.report.check.watertight, run.report.check.shells], ['found', true, 2], '塊はそれぞれ閉じているが交わる');
      assert.ok(run.self.count > 0);
    }
    if (broken.id === 'asymmetric-oversize') {
      assert.ok(run.report.metrics.dimensions[2] > PRINTER.build[2], `高さ ${run.report.metrics.dimensions[2]} > ${PRINTER.build[2]}`);
      assert.equal(run.self.status, 'clear', '形そのものは正しい（大きさだけが範囲外）');
    }
  });
}

test('7C 固定課題 失敗系 utility-open: 閉じていない形への平坦化・穴あけは適用しない。修復（holes）を先に置けば、元の課題と同じ結果になる', async () => {
  const broken = BROKEN.find((entry) => entry.id === 'utility-open');
  const utility = taskOf('utility');
  const ingested = ingestMesh(broken.bytes());
  const refused = buildAsset(ingested.mesh, { operations: ops(utility.operations) }, PRINTER);
  assert.match(refused.rejected, /閉じた立体にしか使えません/);
  assert.equal(refused.mesh, undefined, '形を返さない');

  const repaired = await runTask({ ...utility, bytes: broken.bytes }, [{ op: 'repair', steps: ['holes'] }, ...utility.operations]);
  const detail = repaired.built.steps[0].detail;
  assert.deepEqual([detail.filledHoles, detail.addedFaces, detail.before.boundaryEdges, detail.after.watertight, detail.filledLarge], [1, broken.dropped, 8, true, false]);
  assert.deepEqual([repaired.report.exportable, repaired.self.status], [true, 'clear']);
  const intact = await firstRun(utility);
  // 塞いだ面は抜いた面と同じ頂点を使う（縁の帯の 3 つの四角）。四角の対角の選び方が違い得るので、体積・外寸は近いことだけを見る
  usedBounds(repaired.built.mesh).size.forEach((x, k) => near(x, usedBounds(intact.built.mesh).size[k], POS, `外寸[${k}]`));
  near(repaired.report.check.volume, intact.report.check.volume, 1e-3 * intact.report.check.volume, '体積');
  // 修復は既存の頂点を動かさない・増やさない: 頂点の集合が、抜く前の課題の結果と両向きに一致する。
  assert.equal(repaired.built.mesh.v.length, intact.built.mesh.v.length, '頂点の数');
  const inIntact = pointIndex(intact.built.mesh.v);
  const inRepaired = pointIndex(repaired.built.mesh.v);
  assert.deepEqual(repaired.built.mesh.v.filter((q) => !inIntact(q, POS)), [], '修復後にだけある頂点が無い');
  assert.deepEqual(intact.built.mesh.v.filter((q) => !inRepaired(q, POS)), [], '修復後に失われた頂点が無い');
});

// ---------------------------------------------------------------- サーバーの経路（偽の生成方式 → 加工 → 確定 → 保存 → 書き出し）

const PROVIDER_ID = 'fixed-7c';
const SOURCES = new Map([...TASKS.map((task) => [task.id, task.bytes]), ...BROKEN.map((broken) => [broken.id, broken.bytes])]);
/** 固定課題のファイルを返す偽の生成方式（費用なし・外部へ送らない・模擬）。指示文が課題の id。 */
function fixedProvider() {
  return {
    descriptor: defineProvider({ id: PROVIDER_ID, tier: 'creative', label: '固定課題（試験）', output: 'mesh', accepts: { text: true, image: true }, paid: false, costUsd: 0, available: true, mock: true, sendsDataOut: false }),
    async generate({ prompt }) {
      const make = SOURCES.get(prompt);
      if (!make) throw new Error('試験の課題に無い指示です。');
      return { bytes: make(), model: 'fixed-7c-synthetic', license: null, note: '試験用の合成メッシュ' };
    },
  };
}
let keys = 0;
async function generate(app, id) {
  const created = await app.call('POST', '/api/gen/jobs', { prompt: id, providerId: PROVIDER_ID, idempotencyKey: `fixed-7c-${String(++keys).padStart(4, '0')}` });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.job.status, 'succeeded');
  return { assetId: created.data.job.assetId, created };
}
const count = (app, table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const originalRow = (app, sha256) => app.db.prepare('SELECT data FROM mesh_originals WHERE sha256 = ?').get(sha256);

for (const task of TASKS) {
  test(`7C 固定課題 ${task.label}: サーバーの経路で取り込み → 加工 → 確定 → 作品の保存 → 書き出し（純粋な経路と同じバイト列）`, async () => {
    const app = await startTestApp({ genProviders: [fixedProvider()] });
    try {
      const pure = await firstRun(task);
      const { assetId, created } = await generate(app, task.id);
      const doc = created.data.asset;
      // 来歴と元のファイル: sha256 と、保存されたバイト列そのもの
      assert.equal(doc.asset.original.sha256, sha(pure.bytes));
      assert.deepEqual([doc.asset.original.format, doc.asset.original.triangles, doc.asset.source.provider, doc.asset.source.mock], [task.format, pure.ingested.triangles, PROVIDER_ID, true]);
      assert.equal(sha(originalRow(app, sha(pure.bytes)).data), sha(pure.bytes), '元のファイルをそのまま保持');
      assert.deepEqual([doc.report.blocking, doc.report.unverified], [['unsized'], NOT_MEASURED], '生成直後は大きさ未指定。自己交差は検査済み、ほかは未検証');

      const put = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations: task.operations });
      assert.equal(put.status, 200, JSON.stringify(put.data));
      const { report, version } = put.data.asset;
      assert.deepEqual([report.exportable, report.blocking, version.state], [true, [], 'confirmed'], '関門を通れば確定版');
      assert.deepEqual(report.metrics.dimensions, pure.report.metrics.dimensions);
      assert.deepEqual(report.unverified, NOT_MEASURED);
      // 画面が受け取る形: 加工の欄と結果の詳細に「未検証」が出る（印刷の保証はしない）
      const view = readAssetView(put.data, assetId);
      assert.ok(view, '画面が読める応答');
      assert.deepEqual(view.unverified, NOT_MEASURED);
      const preview = validatePreview((await app.call('GET', `/api/gen/assets/${assetId}/preview`)).data);
      assert.equal(preview.ok, true, preview.message);
      const lines = resultDetail({ method: '固定課題', note: null, preview: preview.preview, job: null });
      assert.ok(lines.includes(`未検証: ${NOT_MEASURED.join('・')}`), lines.join('\n'));
      assert.ok(lines.includes('検査は基本的なもので、印刷できることを保証しません。'));

      // 書き出し: 2 回とも同じバイト列で、純粋な経路と同じ（STL は名前・色を持たない。GLB はサーバーの資産の名前・色で作り直して比べる）
      for (const kind of ['stl', 'glb']) {
        const a = await app.call('GET', `/api/gen/assets/${assetId}/model.${kind}?token=${version.token}`);
        const b = await app.call('GET', `/api/gen/assets/${assetId}/model.${kind}`);
        assert.deepEqual([a.status, b.status], [200, 200], kind);
        assert.equal(sha(a.data), sha(b.data), `${kind} は決定論的`);
        const expected = kind === 'stl' ? pure.files.stl : new Uint8Array(encodeAssetMesh(put.data.asset.asset, pure.built.mesh, 'glb'));
        assert.equal(sha(a.data), sha(expected), `${kind} は純粋な経路と同じ`);
      }
      // 作品として保存（確定版だけ）。元のファイルは変わらない
      const saved = await app.call('POST', `/api/gen/assets/${assetId}/save`, { token: version.token, workId: null });
      assert.equal(saved.status, 201, JSON.stringify(saved.data));
      assert.deepEqual([saved.data.work.content, saved.data.version.seq, saved.data.version.operations], ['mesh', 1, ops(task.operations)]);
      assert.equal(count(app, 'works'), 1);
      assert.equal(sha(originalRow(app, sha(pure.bytes)).data), sha(pure.bytes), '保存の後も元のファイルは同じ');
      // 取り消し（操作を外す）: 元の形に戻る（大きさ未指定）。生成はやり直さない
      const undo = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations: [] });
      assert.deepEqual([undo.status, undo.data.asset.report.blocking, undo.data.asset.report.metrics.triangles], [200, ['unsized'], pure.ingested.triangles]);
      assert.equal(count(app, 'gen_jobs'), 1);
    } finally { await app.close(); }
  });
}

for (const broken of BROKEN) {
  test(`7C 固定課題 失敗系 ${broken.id}: サーバーの経路で、確定・保存・書き出しを拒み、何も書かない`, async () => {
    const app = await startTestApp({ genProviders: [fixedProvider()] });
    try {
      const { assetId } = await generate(app, broken.id);
      const put = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations: broken.operations });
      assert.equal(put.status, 200, JSON.stringify(put.data));
      const { report, version } = put.data.asset;
      assert.deepEqual([report.exportable, report.blocking, version.state, version.confirmed], [false, broken.expect, 'draft', null], '下書きとして残り、確定版は無い');
      assert.ok(NOT_MEASURED.every((item) => report.unverified.includes(item)));
      const before = app.db.prepare('SELECT doc_json, updated_at, confirmed_json FROM mesh_assets WHERE id = ?').get(assetId);
      const confirm = await app.call('POST', `/api/gen/assets/${assetId}/confirm`, { token: version.token });
      assert.deepEqual([confirm.status, confirm.data.error.code], [422, 'not_exportable']);
      const save = await app.call('POST', `/api/gen/assets/${assetId}/save`, { token: version.token, workId: null });
      assert.deepEqual([save.status, save.data.error.code], [422, 'not_confirmed']);
      for (const kind of ['stl', 'glb']) {
        const response = await app.call('GET', `/api/gen/assets/${assetId}/model.${kind}`);
        assert.deepEqual([response.status, response.data.error.code], [422, 'not_exportable'], kind);
      }
      assert.deepEqual(app.db.prepare('SELECT doc_json, updated_at, confirmed_json FROM mesh_assets WHERE id = ?').get(assetId), before, '資産の行は変わらない');
      assert.deepEqual([count(app, 'works'), count(app, 'mesh_versions')], [0, 0], '作品・版を作らない');
      if (broken.id === 'utility-open') {
        // 閉じていない形への平坦化・穴あけは 400（保存しない）
        const refused = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations: taskOf('utility').operations });
        assert.deepEqual([refused.status, refused.data.error.code], [400, 'invalid_request']);
        assert.match(refused.data.error.message, /閉じた立体にしか使えません/);
        assert.deepEqual(app.db.prepare('SELECT doc_json, updated_at, confirmed_json FROM mesh_assets WHERE id = ?').get(assetId), before);
      }
    } finally { await app.close(); }
  });
}
