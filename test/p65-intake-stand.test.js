// Phase 6.5（外部メッシュの取込）の固定回帰: スマホスタンド相当（底板 + 傾いた背板 + 受けの縁）の合成メッシュを、
// バイナリ STL・ASCII STL・OBJ・GLB（Y 上）の 4 形式で取り込み、検査 → 大きさの確定 → 加工 → 関門 → 書き出し（STL / GLB / 3MF）まで通す。
// 単位の無いファイルなので、大きさ（scale）が決まるまで書き出せない（mm と仮定しない）ことを確かめる。
//
// 期待値は、形の式（test/p65-intake-stand.fixture.js の PROFILE）から、この試験の中で独立に計算する
// （輪郭の面積・周の長さ・平面で切った面積・オイラー標数）。製品の出力を写さない。
// 取込契約（ROADMAP.md Phase 6.5）と現状が食い違う箇所は、`// 現状の固定` と書いて現状を固定する（契約の達成を主張しない）。
// 鍵・外部通信・実生成・モデルの取得なし。利用者の実ファイルは使わない（合成メッシュだけ）。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadKernel } from '../shared/kernel.js';
import { buildAsset, encodeAssetMesh, exportRefusal, gatedReport, ingestMesh } from '../shared/mesh/pipeline.js';
import { checkMesh } from '../shared/mesh/check.js';
import { selfIntersections } from '../shared/mesh/intersect.js';
import { MESH_LIMITS, MeshInputError, detectMeshFormat, parseMesh } from '../shared/mesh/formats.js';
import { validateOperations } from '../shared/mesh/asset.js';
import { contactArea } from '../shared/mesh/solid.js';
import { to3mf } from '../shared/geometry/threemf.js';
import { defineProvider } from '../shared/gen/providers.js';
import { loadConfig } from '../server/config.js';
import { PREVIEW_MAX_TRIANGLES, PREVIEW_MAX_VERTICES } from '../server/gen/api.js';
import { validatePreview, sizeLine } from '../web/js/gen.js';
import { readAssetView, sizeText, unitlessDimensions } from '../web/js/mesh-ops.js';
import { startTestApp } from './helpers.js';
import { read3mf } from './zip.js';
import { BROKEN, FORMATS, PROFILE, STAND, binaryStl, finerStand, glbBytes, joinMeshes, objText, prism, standMesh, toYUp } from './p65-intake-stand.fixture.js';

before(() => loadKernel());

const PRINTER = loadConfig({}).printer; // Bambu Lab X2D 256 × 256 × 260 mm（サーバーの既定と同じ）
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const near = (actual, expected, tolerance, label = '') => assert.ok(Math.abs(actual - expected) <= tolerance, `${label} 実際 ${actual}、期待 ${expected}（±${tolerance}）`);
const nearAll = (actual, expected, tolerance, label) => { assert.equal(actual.length, expected.length, label); expected.forEach((x, k) => near(actual[k], x, tolerance, `${label}[${k}]`)); };
const ops = (list) => {
  const result = validateOperations(list);
  assert.equal(result.ok, true, result.message);
  return result.operations;
};
const SCALE_120 = { op: 'scale', axis: 'longest', to: 120 };

// ---------------------------------------------------------------- 形の式から、独立に期待値を計算する

const N = PROFILE.length;
const W = STAND.width;
/** 多角形の面積（靴ひも公式。反時計回りで正）。 */
const areaOf = (poly) => poly.reduce((sum, [y, z], i) => { const [y2, z2] = poly[(i + 1) % poly.length]; return sum + (y * z2 - y2 * z); }, 0) / 2;
const perimeterOf = (poly) => poly.reduce((sum, [y, z], i) => { const [y2, z2] = poly[(i + 1) % poly.length]; return sum + Math.hypot(y2 - y, z2 - z); }, 0);
/** 多角形を z ≥ c の側で切った多角形（Sutherland-Hodgman。凹んでいても面積は正しい）。 */
function clipAbove(poly, c) {
  const out = [];
  poly.forEach((p, i) => {
    const q = poly[(i + 1) % poly.length];
    if (p[1] >= c) out.push(p);
    if ((p[1] >= c) !== (q[1] >= c)) { const s = (c - p[1]) / (q[1] - p[1]); out.push([p[0] + s * (q[0] - p[0]), c]); }
  });
  return out;
}
const range = (poly, k) => { const xs = poly.map((p) => p[k]); return Math.max(...xs) - Math.min(...xs); };

const AREA = areaOf(PROFILE);
const EXPECT = Object.freeze({
  triangles: 4 * N - 4, // 蓋 2 × (n − 2) + 側面 2 × n
  vertices: 2 * N,
  euler: 2,
  dims: [W, range(PROFILE, 0), range(PROFILE, 1)], // x（押し出しの幅）・y（奥行き）・z（高さ）
  volume: AREA * W,
  surface: perimeterOf(PROFILE) * W + 2 * AREA,
});
const SECTION = (radius) => 0.5 * 64 * radius ** 2 * Math.sin((2 * Math.PI) / 64); // 穴は正 64 角形（solid.js の HOLE_SEGMENTS）
const POS = 1e-4; // 座標の比較の許容 (mm)

test('式の手計算（独立の確認）: 輪郭の面積 72.5・外寸 8 × 18 × 24・体積 580・面 28・頂点 16', () => {
  // 底板 12 × 2 に背板の傾き分 0.5、受けの縁 2 × 2、背板（水平の厚み 2 × 高さ 22）= 24.5 + 4 + 44
  assert.equal(AREA, 72.5);
  assert.deepEqual(EXPECT.dims, [8, 18, 24]);
  assert.equal(EXPECT.volume, 580);
  assert.deepEqual([EXPECT.triangles, EXPECT.vertices], [28, 16]);
  // 三角形の和で作ったメッシュも、式と同じ面・頂点の数（fixture の取り違えの検出。体積の照合は下の形式ごとの試験）
  const mesh = standMesh();
  assert.deepEqual([mesh.f.length, mesh.v.length], [28, 16]);
});

// ---------------------------------------------------------------- 通しの経路（純粋な関数だけ）

/** ファイルのバイト列 → 取込 → 加工 → 自己交差 → 関門 → （通れば）書き出し。 */
async function run(bytes, operations = [SCALE_120], { files = true } = {}) {
  const ingested = ingestMesh(bytes);
  assert.equal(ingested.ok, true, ingested.message);
  const originalCopy = JSON.stringify(ingested.mesh);
  const list = ops(operations);
  const asset = { name: 'stand', color: '#4f7cac', operations: list };
  const built = buildAsset(ingested.mesh, asset, PRINTER);
  if (built.rejected !== undefined) return { ingested, originalCopy, operations: list, asset, built, rejected: built.rejected };
  const self = built.report.check.watertight ? selfIntersections(built.mesh) : null;
  const report = gatedReport(built.report, self);
  const refusal = exportRefusal(report);
  const out = refusal || !files ? null : {
    stl: new Uint8Array(encodeAssetMesh(asset, built.mesh, 'stl')),
    glb: new Uint8Array(encodeAssetMesh(asset, built.mesh, 'glb')),
    // 3MF はメッシュ資産の製品の書き出し経路に無い（サーバーは STL / GLB だけ。下のサーバーの試験で 404 を確かめる）。ここは符号化の関数を直接呼ぶだけ。
    '3mf': new Uint8Array(await to3mf([{ name: 'stand', mesh: built.mesh }], { title: 'stand' })),
  };
  return { ingested, originalCopy, operations: list, asset, built, self, report, refusal, files: out };
}

/** 三角形を、頂点の位置の文字列の組（向きを保ち、最小の頂点から始める）にして並べる。頂点・面の番号の付け方によらず比べられる。 */
function canonical(mesh) {
  return mesh.f.map((t) => {
    const keys = t.map((i) => mesh.v[i].map((x) => x + 0).join(','));
    const start = keys.indexOf([...keys].sort()[0]);
    return [keys[start], keys[(start + 1) % 3], keys[(start + 2) % 3]].join(' ');
  }).sort();
}

const usedBounds = (mesh) => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const i of new Set(mesh.f.flat())) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], mesh.v[i][k]); max[k] = Math.max(max[k], mesh.v[i][k]); }
  return { min, max, size: max.map((x, k) => x - min[k]) };
};
function eulerOf(mesh) {
  const edges = new Set();
  for (const [a, b, c] of mesh.f) for (const [p, q] of [[a, b], [b, c], [c, a]]) edges.add(p < q ? `${p},${q}` : `${q},${p}`);
  return new Set(mesh.f.flat()).size - edges.size + mesh.f.length;
}
const gltfOf = (bytes) => JSON.parse(Buffer.from(bytes.subarray(20, 20 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true))).toString('utf8'));

// ---------------------------------------------------------------- 1. 4 形式の取込

test('取込 1: バイナリ STL・ASCII STL・OBJ・GLB（Y 上）の同じ形は、面数・頂点・外寸・体積・表面積・閉じていること・向きが 4 形式で一致し、式と合う', () => {
  const results = FORMATS.map((entry) => {
    const bytes = entry.bytes();
    const detected = detectMeshFormat(bytes);
    assert.equal(detected, entry.id === 'stl-ascii' ? 'stl-ascii' : entry.format, `${entry.label} の判定`);
    const ingested = ingestMesh(bytes);
    assert.equal(ingested.ok, true, `${entry.label}: ${ingested.message}`);
    assert.equal(ingested.format, entry.format, entry.label);
    assert.deepEqual(ingested.notes, [], `${entry.label}: 読み飛ばしなし`);
    assert.deepEqual([ingested.triangles, ingested.vertices], [EXPECT.triangles, EXPECT.vertices], `${entry.label}: 面・頂点`);
    nearAll(ingested.size, EXPECT.dims, 1e-9, `${entry.label}: 外寸（Z 上）`);
    const check = checkMesh(ingested.mesh);
    for (const [key, value] of Object.entries({ watertight: true, closed: true, oriented: true, shells: 1, components: 1, boundaryEdges: 0, nonManifoldEdges: 0, misorientedEdges: 0, degenerate: 0, inverted: false, unusedVertices: 0 })) {
      assert.equal(check[key], value, `${entry.label}: ${key}`);
    }
    near(check.volume, EXPECT.volume, 1e-9, `${entry.label}: 体積（正 = 面は外向き）`);
    near(check.area, EXPECT.surface, 1e-9, `${entry.label}: 表面積`);
    assert.equal(eulerOf(ingested.mesh), EXPECT.euler, `${entry.label}: オイラー標数`);
    assert.deepEqual(check.min.map((x) => x + 0), [-STAND.half, 0, 0], `${entry.label}: 最小の角`);
    // 接地する面（z = 0 の下向きの面）の面積 = 底の長方形 12 × 8（面の向きが外向きなら下向き）
    near(contactArea(ingested.mesh), 12 * W, 1e-9, `${entry.label}: 接地面積`);
    const self = selfIntersections(ingested.mesh);
    assert.deepEqual([self.status, self.count, self.limited], ['clear', 0, false], `${entry.label}: 自己交差なし`);
    return { entry, ingested };
  });
  // 4 形式の三角形が、位置と向きまで同じ
  const [first, ...others] = results.map((r) => canonical(r.ingested.mesh));
  assert.equal(first.length, EXPECT.triangles);
  assert.equal(new Set(first).size, EXPECT.triangles, '同じ三角形が重複していない');
  for (const [k, other] of others.entries()) assert.deepEqual(other, first, `${FORMATS[k + 1].label} の三角形が、バイナリ STL と違う`);
  // 4 つのファイルは別のバイト列（形式の取り違えの検出）
  assert.equal(new Set(FORMATS.map((entry) => sha(entry.bytes()))).size, 4);
});

test('取込 1: GLB は Y 上で書かれており（上は +y）、読み取りで Z 上へ直る。STL・OBJ は軸を入れ替えない', () => {
  const gltf = gltfOf(FORMATS.find((entry) => entry.id === 'glb').bytes());
  // ファイルの座標は (x, z, -y): 高さ 24 は y 軸、奥行き 18 は -z 軸
  assert.deepEqual(gltf.accessors[0].min.map((x) => x + 0), [-STAND.half, 0, -EXPECT.dims[1]]);
  assert.deepEqual(gltf.accessors[0].max.map((x) => x + 0), [STAND.half, EXPECT.dims[2], 0]);
  const glb = ingestMesh(FORMATS.find((entry) => entry.id === 'glb').bytes());
  assert.equal(glb.size[2], 24, '読み取った高さ（z）');
  // 同じ形を Y 上の座標で書いた STL / OBJ は、軸を入れ替えず読む（高さが y になる）。向きは orient で直す
  for (const entry of FORMATS.filter((e) => e.id !== 'glb')) {
    const ingested = ingestMesh(entry.bytes(toYUp(standMesh())));
    nearAll(ingested.size, [8, 24, 18], 1e-9, `${entry.label}（Y 上で書いた）`);
  }
});

// ---------------------------------------------------------------- 2. 大きさ未指定（mm と仮定しない）

for (const entry of FORMATS) {
  test(`大きさ未指定 ${entry.label}: 操作が空のままでは unsized で書き出しを拒否する（数値を mm とみなさない）`, async () => {
    const result = await run(entry.bytes(), []);
    const { report, refusal, built, ingested } = result;
    assert.deepEqual([report.sized, report.exportable, report.level, report.blocking], [false, false, 'error', ['unsized']]);
    assert.ok(refusal, '書き出さない理由がある');
    assert.deepEqual(refusal.blocking, ['unsized']);
    assert.ok(refusal.message.includes(report.issues.find((issue) => issue.id === 'unsized').text));
    assert.equal(result.files, null, '試験の補助 run() は、関門が拒んだら符号化の関数を呼ばない（製品の出力経路の確認ではない）');
    // 形そのものは正しい（ほかの問題は無い）。閉じた形・自己交差なしと、単位の無い数のまま
    assert.deepEqual([report.check.watertight, report.check.shells, result.self.status], [true, 1, 'clear']);
    // 数値は単位の無いまま: mm を名乗る量（体積 mm³・平均の厚み mm）は null。外寸は読み取った数そのまま（GLB の m の換算もしない）
    assert.equal(report.metrics.volumeMm3, null);
    assert.equal(report.metrics.meanThicknessMm, null);
    nearAll(report.metrics.dimensions, EXPECT.dims, 1e-9, '外寸（単位なしの数）');
    assert.equal(report.precision, null, '書き出す精度の検算は、大きさが決まってから');
    // 操作なしの形は元の形そのもの（造形面へ置くだけ）
    assert.deepEqual(built.mesh.f, ingested.mesh.f);
    // 関門は report だけで決まる純関数（同じ report なら同じ結果）
    assert.ok(exportRefusal(report));
  });
}

test('大きさ未指定: 画面に渡す文は mm の数字を出さない（単位なし）。GLB の数も換算しない（生成出力として契約どおり）', () => {
  const unsized = { sized: false, dimensions: [8, 18, 24] };
  assert.equal(sizeText(unsized), '大きさ未指定（単位なし）', '寸法の数字を出さない');
  assert.equal(unitlessDimensions(unsized.dimensions), '8 × 18 × 24（単位なし）');
  assert.ok(!/mm/.test(sizeText(unsized)));
  assert.equal(sizeLine({ sized: false }), '大きさ未指定（単位なし）');
  // 契約どおり（生成出力の経路）: ingestMesh は生成プロバイダーの出力の読み取りで、契約は「形式によらず物理寸法未指定」。GLB の数を m として換算しないのが正しい。ここを ×1000 に「直す」と契約に反する。
  // 未検証（未実装）: 利用者ファイルの GLB を m と照合して換算後の mm と単位不明の選択肢を示すのは、取込 API（Phase 6.5、まだ無い）の範囲で、この試験では確かめられない。
  // 契約との差（未実装）: 元の単位・軸・変換の記録欄が、読み取りの結果に無い（GLB の Y 上 → Z 上の変換も記録されない）。
  const glb = ingestMesh(FORMATS.find((entry) => entry.id === 'glb').bytes());
  assert.deepEqual(glb.size, [8, 18, 24], '生成出力として契約どおり: GLB の数を m として mm へ（×1000）換算しない');
  for (const key of ['unit', 'sourceUnit', 'units', 'axis', 'up', 'sourceUp', 'frame', 'transform', 'scale']) assert.ok(!(key in glb), `契約との差（未実装）: 読み取りの結果に、元の単位・軸・変換の項目（${key}）は無い。足したらこの試験を記録の確認へ書き換える`);
});

// ---------------------------------------------------------------- 3. scale で大きさを確定 → 書き出し

for (const entry of FORMATS) {
  test(`大きさの確定 ${entry.label}: scale（最も長い向き 120mm）で書き出せ、STL / GLB / 3MF の読み戻しの外寸が指定どおり・体積が倍率の 3 乗で合う`, async () => {
    const result = await run(entry.bytes());
    const { report, refusal, files, built } = result;
    assert.deepEqual([report.exportable, report.level, report.blocking, refusal], [true, 'ok', [], null]);
    assert.equal(report.sized, true);
    const k = 120 / EXPECT.dims[2]; // 最も長い向きは高さ（z 24）→ 倍率 5
    assert.equal(k, 5);
    const dims = EXPECT.dims.map((x) => x * k);
    assert.deepEqual(report.metrics.dimensions, [40, 90, 120]);
    nearAll(built.steps[0].after, dims, 0.011, 'steps の外寸');
    assert.equal(report.metrics.volumeMm3, Math.round(EXPECT.volume * k ** 3), '体積 mm³ = 580 × 5³');
    near(report.check.volume, EXPECT.volume * k ** 3, 1e-6, '体積');
    assert.deepEqual([report.check.watertight, report.check.shells, report.check.components, report.solid], [true, 1, 1, true]);
    assert.ok(report.precision.stl.sound && report.precision.glb.sound, 'float32 でも同じ立体');
    // 平均の厚みの目安（2 × 体積 ÷ 表面積）は、式から
    near(report.metrics.meanThicknessMm, (2 * EXPECT.volume * k ** 3) / (EXPECT.surface * k ** 2), 0.006, '平均の厚みの目安');
    assert.deepEqual(report.unverified, ['肉厚', '内部に隠れた面', '印刷できるかどうか'], '自己交差だけが検査済み。ほかは未検証のまま');

    // 底は z = 0、XY の中心が原点
    const bounds = usedBounds(built.mesh);
    near(bounds.min[2], 0, 1e-9, '底の高さ');
    near((bounds.min[0] + bounds.max[0]) / 2, 0, 1e-9, 'x の中心');
    near((bounds.min[1] + bounds.max[1]) / 2, 0, 1e-9, 'y の中心');

    // 読み戻し（STL は mm、GLB は m、3MF は mm）
    for (const [kind, unit] of [['stl', 1], ['glb', 1000]]) {
      const parsed = parseMesh(files[kind]);
      const check = checkMesh(parsed.mesh);
      assert.deepEqual([check.watertight, check.triangles, check.shells], [true, EXPECT.triangles, 1], kind);
      nearAll(check.dimensions.map((x) => x * unit), dims, POS, `${kind} の外寸`);
      near(check.volume * unit ** 3, EXPECT.volume * k ** 3, 1e-5 * EXPECT.volume * k ** 3, `${kind} の体積`);
    }
    const threemf = read3mf(files['3mf']);
    assert.match(threemf.xml, /unit="millimeter"/);
    const back = checkMesh(threemf.objects[0].mesh);
    assert.deepEqual([back.watertight, back.triangles], [true, EXPECT.triangles]);
    nearAll(back.dimensions, dims, POS, '3MF の外寸');
    near(back.volume, EXPECT.volume * k ** 3, 1e-5 * EXPECT.volume * k ** 3, '3MF の体積');
  });
}

test('大きさの確定: 向きの指定（x・y・z・longest）は同じ倍率なら同じ結果。指定の寸法は 0.1mm に丸める（境界を含む）', async () => {
  // 40 / 8 = 90 / 18 = 120 / 24 = 5: どの向きで指定しても同じ形
  const digests = new Set();
  for (const operations of [[{ op: 'scale', axis: 'x', to: 40 }], [{ op: 'scale', axis: 'y', to: 90 }], [{ op: 'scale', axis: 'z', to: 120 }], [SCALE_120]]) {
    const result = await run(FORMATS[0].bytes(), operations, { files: false });
    digests.add(sha(JSON.stringify(result.built.mesh)));
    assert.deepEqual(result.report.metrics.dimensions, [40, 90, 120]);
  }
  assert.equal(digests.size, 1);

  // 0.1mm 丸め: 100.04 → 100.0、100.06 → 100.1（指定した向き z の外寸が丸めた値になる。倍率は丸めた値から決まる）
  for (const [given, rounded] of [[100.04, 100], [100.06, 100.1], [99.96, 100], [6.5, 6.5]]) {
    const list = ops([{ op: 'scale', axis: 'z', to: given }]);
    assert.equal(list[0].to, rounded, `${given} の丸め`);
    const result = await run(FORMATS[0].bytes(), [{ op: 'scale', axis: 'z', to: given }]);
    assert.equal(result.report.exportable, true, `${given}: ${result.report.blocking}`);
    const k = rounded / 24;
    const stl = checkMesh(parseMesh(result.files.stl).mesh);
    near(stl.dimensions[2], rounded, POS, `${given} の高さ（STL の読み戻し）`);
    nearAll(stl.dimensions, EXPECT.dims.map((x) => x * k), POS, `${given} の外寸`);
    near(stl.volume, EXPECT.volume * k ** 3, 1e-5 * EXPECT.volume * k ** 3, `${given} の体積`);
    const glb = checkMesh(parseMesh(result.files.glb).mesh);
    near(glb.dimensions[2] * 1000, rounded, POS, `${given} の高さ（GLB の読み戻し）`);
  }

  // 範囲の境界（5〜1000mm）と型: 範囲外・数でない値は検証で拒否（丸めの前の値で判定）
  for (const to of [4.99, 1000.01, 0, -1, Number.NaN, Infinity, '120', null, undefined]) {
    assert.equal(validateOperations([{ op: 'scale', axis: 'z', to }]).ok, false, `to = ${String(to)}`);
  }
  assert.equal(validateOperations([{ op: 'scale', axis: 'z', to: 5 }]).ok, true);
  assert.equal(validateOperations([{ op: 'scale', axis: 'z', to: 1000 }]).ok, true);
  assert.equal(validateOperations([{ op: 'scale', axis: 'w', to: 100 }]).ok, false);
  assert.equal(validateOperations([{ op: 'scale', axis: 'z', to: 100, extra: 1 }]).ok, false, '未知の項目');
});

test('大きさの確定: 造形範囲（256 × 256 × 260mm）と平均の厚みの目安（0.4mm）の境界で、書き出しを止める', async () => {
  // 高さ 1000mm → 奥行き 750mm: 造形範囲を超える（形そのものは正しい）
  const big = await run(FORMATS[0].bytes(), [{ op: 'scale', axis: 'z', to: 1000 }]);
  assert.deepEqual([big.report.exportable, big.report.blocking, big.refusal.blocking], [false, ['build'], ['build']]);
  assert.equal(big.self.status, 'clear');
  assert.equal(big.files, null);
  // 奥行き 18 が 256 ちょうどになる倍率: 高さ 24 × 256 / 18 = 341.33…（260 の上限は高さで超える）。高さ 260 で奥行き 195 → 通る
  const fits = await run(FORMATS[0].bytes(), [{ op: 'scale', axis: 'z', to: 260 }], { files: false });
  assert.deepEqual([fits.report.exportable, fits.report.metrics.dimensions[2]], [true, 260], '高さ 260（造形範囲ちょうど）は通る');
  const over = await run(FORMATS[0].bytes(), [{ op: 'scale', axis: 'z', to: 260.1 }], { files: false });
  assert.deepEqual([over.report.exportable, over.report.blocking], [false, ['build']], '高さ 260.1 は範囲外');

  // 平均の厚みの目安 2V/A = (2 × 580 / 表面積) × 倍率 が 0.4 を下回ると止まる（式で境界を計算してから、両側を実測する）
  const perFileUnit = (2 * EXPECT.volume) / EXPECT.surface;
  const boundary = (0.4 / perFileUnit) * 24; // この高さ（mm）で目安がちょうど 0.4
  assert.ok(boundary > 6.3 && boundary < 6.5, `境界の高さ ${boundary}`);
  const thin = await run(FORMATS[0].bytes(), [{ op: 'scale', axis: 'z', to: 6.3 }], { files: false });
  assert.deepEqual([thin.report.exportable, thin.report.blocking], [false, ['thin']]);
  near(thin.report.metrics.meanThicknessMm, perFileUnit * (6.3 / 24), 0.006, '6.3mm の平均の厚みの目安（式）');
  assert.ok(perFileUnit * (6.3 / 24) < 0.4 && perFileUnit * (6.5 / 24) >= 0.4, '式の上でも 6.3mm は 0.4 未満・6.5mm は 0.4 以上（表示は小数 2 桁に丸めるので、表示の値では比べない）');
  const thick = await run(FORMATS[0].bytes(), [{ op: 'scale', axis: 'z', to: 6.5 }], { files: false });
  assert.deepEqual([thick.report.exportable, thick.report.blocking], [true, []]);
});

// ---------------------------------------------------------------- 4. 向き・平坦化・穴あけ

test('加工 向き（orient）: Y 上で書かれた STL を +y で直すと、Z 上のファイルと同じ形（同じバイト列の書き出し）。6 方向それぞれで、外寸・体積・接地面積が式と合う', async () => {
  // Y 上の STL（toYUp で (x, z, -y)）→ orient +y（(x, -z, y)）→ もとの Z 上の形に戻る
  const yUp = binaryStl(toYUp(standMesh()));
  const fixed = await run(yUp, [{ op: 'orient', up: '+y' }, SCALE_120]);
  const direct = await run(FORMATS[0].bytes());
  assert.equal(sha(JSON.stringify(fixed.built.mesh)), sha(JSON.stringify(direct.built.mesh)), '向きを直した形は、Z 上のファイルから作った形と同じ');
  assert.equal(sha(fixed.files.stl), sha(direct.files.stl));
  // 直さずに最も長い向きを 120mm にすると、別の形（高さが 18 の向きになり、y が 120）: 向きの操作が効いている
  const unfixed = await run(yUp, [SCALE_120]);
  assert.deepEqual(unfixed.report.metrics.dimensions, [40, 120, 90]);

  // 6 方向: 「上」にする向きによって、外寸の入れ替わり・接地面（いちばん低い下向きの面）が変わる。大きさは決めない（単位なしのまま）
  const [dx, dy, dz] = EXPECT.dims;
  const table = {
    '+z': { dims: [dx, dy, dz], contact: 12 * W }, // 底の長方形 12 × 8
    '-z': { dims: [dx, dy, dz], contact: 2 * W }, // 背板の上端 C-D（水平の厚み 2）× 8
    '+y': { dims: [dx, dz, dy], contact: 4 * W }, // 手前の面 H-A（高さ 4）× 8
    '-y': { dims: [dx, dz, dy], contact: 0 }, // 背板の上の角 C が最も低い: 線で接するだけ（面積 0）
    '+x': { dims: [dz, dy, dx], contact: AREA }, // 側面（輪郭の多角形そのもの）
    '-x': { dims: [dz, dy, dx], contact: AREA },
  };
  for (const [up, expected] of Object.entries(table)) {
    const result = await run(FORMATS[0].bytes(), [{ op: 'orient', up }], { files: false });
    nearAll(result.report.metrics.dimensions, expected.dims, 1e-9, `${up} の外寸`);
    near(result.report.check.volume, EXPECT.volume, 1e-9, `${up} の体積（回転なので変わらない・正のまま）`);
    assert.equal(result.report.check.watertight, true, up);
    near(contactArea(result.built.mesh), expected.contact, 1e-9, `${up} の接地面積`);
    assert.equal(usedBounds(result.built.mesh).min[2], 0, `${up}: 底が造形面`);
    assert.equal(eulerOf(result.built.mesh), 2, up);
  }
  // 向きを変えた後に大きさを決めると、外寸が指定どおり（-z: 逆さまのスタンドも 120mm の高さ）
  const upside = await run(FORMATS[0].bytes(), [{ op: 'orient', up: '-z' }, SCALE_120]);
  assert.deepEqual([upside.report.exportable, upside.report.metrics.dimensions], [true, [40, 90, 120]]);
  near(contactArea(upside.built.mesh), 2 * W * 25, 1e-6, '逆さまの接地面積 = 2 × 8 × 5² mm²');
  // 不正な向き
  for (const up of ['+w', 'z', '', null, undefined]) assert.equal(validateOperations([{ op: 'orient', up }]).ok, false, String(up));
});

test('加工 平坦化（flatten）: 底を 1mm 切り落とした体積・外寸・接地面積が、輪郭を z ≥ 0.2 で切った式と合う。大きすぎる深さ・範囲外は拒否し、元の形は変わらない', async () => {
  const result = await run(FORMATS[2].bytes(), [SCALE_120, { op: 'flatten', depth: 1 }]);
  const k = 5;
  const cut = clipAbove(PROFILE, 1 / k); // 切る面は z = 1mm = 0.2
  const expectedVolume = areaOf(cut) * W * k ** 3;
  const { report, built, ingested } = result;
  assert.deepEqual([report.exportable, report.blocking, result.self.status], [true, [], 'clear']);
  near(report.check.volume, expectedVolume, 1e-6 * expectedVolume, '体積');
  nearAll(report.metrics.dimensions, [40, 90, 119], POS, '外寸: 高さが 1mm 減る');
  assert.equal(eulerOf(built.mesh), 2);
  const detail = built.steps[1].detail;
  near(detail.removedVolume, (EXPECT.volume * k ** 3) - expectedVolume, 0.01, '切り落とした体積');
  // 接地面積: 平坦化の前 = 底の長方形 12 × 8 × 5²。後 = 切った面（奥行き 12 + 0.2/4 = 12.05）
  near(detail.contactBefore, 12 * W * k ** 2, 0.01, '平坦化の前の接地面積');
  near(detail.contactAfter, (12 + 0.2 / 4) * W * k ** 2, 0.01, '平坦化の後の接地面積');
  assert.ok(detail.contactAfter > detail.contactBefore, '接地面積は増える（底の外側へ向かって広がる面を切るため）');
  near(contactArea(built.mesh), detail.contactAfter, 0.01, '結果のメッシュで測った接地面積');
  // 元のメッシュは変わらない
  assert.equal(JSON.stringify(ingested.mesh), result.originalCopy);

  // 境界と不正: 深さの範囲（0.2〜50mm）。形の高さの 9 割以上は適用しない（拒否。何も変えない）
  for (const depth of [0.19, 50.1, 0, -1, Number.NaN, '1']) assert.equal(validateOperations([{ op: 'flatten', depth }]).ok, false, `depth = ${String(depth)}`);
  for (const depth of [0.2, 50]) assert.equal(validateOperations([SCALE_120, { op: 'flatten', depth }]).ok, true, `depth = ${depth}`);
  assert.equal(validateOperations([{ op: 'flatten', depth: 1 }]).ok, false, '大きさ（scale）より前の平坦化は拒否');
  const tooDeep = await run(FORMATS[2].bytes(), [{ op: 'scale', axis: 'z', to: 20 }, { op: 'flatten', depth: 18 }], { files: false });
  assert.match(tooDeep.rejected, /大きすぎます/, '高さ 20 の 9 割（18）以上は適用しない');
  assert.equal(tooDeep.built.mesh, undefined, '形を返さない');
});

test('加工 穴あけ（drill）: 底板を貫く穴（z 軸）と背板を貫く穴（x 軸）の体積・貫通・外寸が式と合う。外れた穴・範囲外は拒否', async () => {
  const k = 5;
  // z 軸: 平坦化（1mm）のあと、底板（z 1〜10mm の 9mm）の中央に直径 6mm。bbox の中心 (x 0, y 45mm) は底板だけの柱の位置（背板の内側は y ≥ 52.5mm）
  const drilled = await run(FORMATS[3].bytes(), [SCALE_120, { op: 'flatten', depth: 1 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 6 }]);
  const flat = areaOf(clipAbove(PROFILE, 1 / k)) * W * k ** 3;
  const removed = SECTION(3) * (2 * k - 1); // 底板の上面は z = 2（= 10mm）、切った面は 1mm → 9mm
  assert.deepEqual([drilled.report.exportable, drilled.report.blocking, drilled.self.status], [true, [], 'clear']);
  near(drilled.report.check.volume, flat - removed, 1e-6 * flat, '体積（平坦化した形 − 穴）');
  near(drilled.built.steps[2].detail.removedVolume, removed, 0.01, '穴で取り除いた体積');
  assert.equal(drilled.built.steps[2].detail.throughHoles, 1, '貫通が 1 つ増える');
  assert.equal(eulerOf(drilled.built.mesh), 0, '穴が 1 つ（種数 1）のオイラー標数');
  nearAll(drilled.report.metrics.dimensions, [40, 90, 119], POS, '外寸は変わらない');
  // 穴の壁: 切った面（z = 0）の上に、外寸の中心（造形面へ置いたあとの XY の原点）から半径 3mm の正 64 角形の頂点が 64 個
  const apothem = 3 * Math.cos(Math.PI / 64);
  const ring = drilled.built.mesh.v.filter((p) => Math.abs(p[2]) < POS && Math.hypot(p[0], p[1]) <= 3 + 1e-3 && Math.hypot(p[0], p[1]) >= apothem - 1e-3);
  assert.equal(ring.length, 64);
  // 書き出して読み戻しても、穴は残る（体積）
  const stl = checkMesh(parseMesh(drilled.files.stl).mesh);
  near(stl.volume, flat - removed, 1e-5 * flat, 'STL の体積');
  assert.equal(stl.watertight, true);

  // x 軸: 背板（y = 11 + z/4 が中心線。z = 60mm = 12 で y = 14 = 70mm）を、幅 40mm（x の全幅）にわたって貫く直径 6mm。
  // bbox の中心は y 45mm・z 60mm なので、ずれは [y 25, z 0]。穴は背板の断面（斜めの帯。垂直な厚みは約 9.7mm）に収まる
  const across = await run(FORMATS[1].bytes(), [SCALE_120, { op: 'drill', axis: 'x', at: [25, 0], diameter: 6 }]);
  const cross = SECTION(3) * (W * k);
  assert.deepEqual([across.report.exportable, across.report.blocking, across.self.status], [true, [], 'clear']);
  near(across.report.check.volume, EXPECT.volume * k ** 3 - cross, 1e-6 * EXPECT.volume * k ** 3, '体積（背板の穴）');
  near(across.built.steps[1].detail.removedVolume, cross, 0.01, '穴で取り除いた体積');
  assert.equal(across.built.steps[1].detail.throughHoles, 1);
  assert.equal(eulerOf(across.built.mesh), 0);

  // 境界と不正: 直径 1〜100mm・ずれ ±500mm。大きさの前の穴あけ・形に当たらない穴は拒否し、元の形を変えない
  for (const diameter of [0.9, 100.1, 0, Number.NaN, '6']) assert.equal(validateOperations([SCALE_120, { op: 'drill', axis: 'z', at: [0, 0], diameter }]).ok, false, `diameter = ${String(diameter)}`);
  for (const at of [[501, 0], [0, -501], [0], [0, 0, 0], 'ab']) assert.equal(validateOperations([SCALE_120, { op: 'drill', axis: 'z', at, diameter: 6 }]).ok, false, `at = ${JSON.stringify(at)}`);
  assert.equal(validateOperations([SCALE_120, { op: 'drill', axis: 'z', at: [0, 0], diameter: 1 }]).ok, true);
  assert.equal(validateOperations([SCALE_120, { op: 'drill', axis: 'z', at: [500, -500], diameter: 100 }]).ok, true);
  assert.equal(validateOperations([{ op: 'drill', axis: 'z', at: [0, 0], diameter: 6 }]).ok, false, '大きさ（scale）より前の穴あけは拒否');
  assert.equal(validateOperations([SCALE_120, { op: 'drill', axis: 'q', at: [0, 0], diameter: 6 }]).ok, false);
  const missed = await run(FORMATS[0].bytes(), [SCALE_120, { op: 'drill', axis: 'z', at: [0, 200], diameter: 6 }], { files: false });
  assert.match(missed.rejected, /形に当たっていません/);
  assert.equal(JSON.stringify(missed.ingested.mesh), missed.originalCopy, '拒否のあとも元の形は変わらない');
  // 現状の固定: 形を 2 つに切り離す穴（y 軸・直径 100mm。高さ 10〜110mm の帯が抜け、底板と背板の先端が離れる）は、貫通を増やさず（切り離しは穴と数えない）、
  // 殻が 2 つになるだけで、つながっていない塊の注意（warn）が付くが、書き出せる。
  const split = await run(FORMATS[0].bytes(), [SCALE_120, { op: 'drill', axis: 'y', at: [0, 0], diameter: 100 }], { files: false });
  assert.equal(split.rejected, undefined);
  assert.deepEqual([split.built.steps[1].detail.throughHoles, split.report.check.shells, split.report.check.components], [0, 2, 2]);
  assert.deepEqual([split.report.exportable, split.report.level, split.report.issues.map((issue) => issue.id)], [true, 'warn', ['components']]);
});

// ---------------------------------------------------------------- 5. 決定論・元の形の保持

test('決定論: 同じ入力から、加工後のメッシュ・STL・GLB・3MF が同じバイト列。元のメッシュ（取込の結果）は加工で変わらない', async () => {
  const operations = [{ op: 'orient', up: '+z' }, SCALE_120, { op: 'flatten', depth: 1 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 6 }];
  for (const entry of FORMATS) {
    const a = await run(entry.bytes(), operations);
    const b = await run(entry.bytes(), operations);
    for (const kind of ['stl', 'glb', '3mf']) assert.equal(sha(a.files[kind]), sha(b.files[kind]), `${entry.label} ${kind}`);
    assert.equal(sha(JSON.stringify(a.built.mesh)), sha(JSON.stringify(b.built.mesh)));
    assert.equal(JSON.stringify(a.ingested.mesh), a.originalCopy, `${entry.label}: 元のメッシュは書き換えない`);
    assert.equal(sha(entry.bytes()), sha(entry.bytes()), '同じ式から同じファイル');
  }
  // 4 形式は同じ形なので、加工後のメッシュ・STL・3MF も同じ（頂点の並びの違いを除く）。形式によらず同じ書き出し（STL / 3MF の面の並びまで）
  const runs = await Promise.all(FORMATS.map((entry) => run(entry.bytes(), operations)));
  const key = (r) => JSON.stringify(canonical(r.built.mesh));
  assert.equal(new Set(runs.map(key)).size, 1, '4 形式から作った加工後の形は、位置・向きまで同じ');
});

// ---------------------------------------------------------------- 壊した変種: 検査のどの関門で止まるか

const BROKEN_OPS = [SCALE_120];
test('壊した変種: 板が 1 面欠けている（開いた形）は open で止まる。境界の辺 3 本・自己交差は未検査（未検証のまま）', async () => {
  const entry = BROKEN.find((b) => b.id === 'open');
  const result = await run(entry.bytes(), BROKEN_OPS);
  assert.deepEqual([result.ingested.triangles, result.report.check.boundaryEdges, result.report.check.watertight], [EXPECT.triangles - 1, 3, false], '抜いた三角形の 3 辺が開く');
  assert.deepEqual([result.report.exportable, result.report.level, result.report.blocking, result.refusal.blocking], [false, 'error', ['open'], ['open']]);
  assert.equal(result.self, null, '閉じていない形は自己交差を調べない');
  assert.equal(result.report.unverified[0], '自己交差', '調べていないので、自己交差も未検証');
  assert.equal(result.report.check.volume, null, '開いた形の体積は数を出さない');
  assert.equal(result.files, null);
  // 閉じていない形への平坦化・穴あけは適用しない
  const refused = await run(entry.bytes(), [SCALE_120, { op: 'flatten', depth: 1 }], { files: false });
  assert.match(refused.rejected, /閉じた立体にしか使えません/);
  // 修復（holes）で閉じれば、書き出せる（関門は検査の結果で決まる）
  const repaired = await run(entry.bytes(), [{ op: 'repair', steps: ['holes'] }, SCALE_120]);
  assert.deepEqual([repaired.report.exportable, repaired.self.status, repaired.report.check.watertight], [true, 'clear', true]);
  near(repaired.report.check.volume, EXPECT.volume * 125, 1e-6 * EXPECT.volume * 125, '修復後の体積は元のスタンドと同じ');
});

test('壊した変種: 支えが板に食い込む（自己交差）は、殻は閉じているが self_intersection で止まる', async () => {
  const entry = BROKEN.find((b) => b.id === 'embedded');
  const result = await run(entry.bytes(), BROKEN_OPS);
  assert.deepEqual([result.report.check.watertight, result.report.check.shells, result.report.check.components], [true, 2, 2], '殻はそれぞれ閉じている');
  assert.deepEqual([result.self.status, result.self.count > 0], ['found', true]);
  assert.deepEqual([result.report.exportable, result.report.level, result.report.blocking, result.refusal.blocking], [false, 'error', ['self_intersection'], ['self_intersection']]);
  assert.ok(result.refusal.message.includes('面どうしが交差・接触しています'));
  assert.deepEqual(result.report.issues.map((issue) => issue.id), ['components', 'self_intersection']);
  assert.equal(result.files, null);
  // 自己交差の検査結果を渡さない（検査していない）閉じた形は、書き出さない（関門は検査の結果が無いことも止める）
  const unchecked = exportRefusal(gatedReport(result.built.report, null));
  assert.deepEqual(unchecked.blocking, ['self_intersection_unchecked']);
  const missing = exportRefusal(gatedReport((await run(FORMATS[0].bytes())).built.report, undefined));
  assert.deepEqual(missing.blocking, ['self_intersection_unchecked'], '正しい形でも、自己交差の検査結果が無ければ書き出さない');
});

test('壊した変種: 支えが板から離れている（殻 2 つ）は、どの関門も止めない — 現状の固定（警告 components だけ。浮いた殻は書き出せる）', async () => {
  const entry = BROKEN.find((b) => b.id === 'detached');
  const result = await run(entry.bytes(), BROKEN_OPS);
  // 採用された設計（PM 決定 FORM-P65-INTAKE-EDGE-01 の 4）: 離れた殻は一律に拒否しない。つながっていない塊の注意（warn の components）を保ち、ほかの安全ゲート（自己交差・開放・非多様体）が不合格なら拒否する。
  // この注意は印刷できることの保証ではない。未実装: 取込確認で「意図した形か」を利用者に確かめる段（取込 API・画面がまだ無い）。
  assert.deepEqual([result.report.check.watertight, result.report.check.shells, result.report.check.components, result.self.status], [true, 2, 2, 'clear']);
  assert.deepEqual([result.report.exportable, result.report.level, result.report.blocking, result.refusal], [true, 'warn', [], null]);
  assert.deepEqual(result.report.issues.map((issue) => [issue.id, issue.level]), [['components', 'warn']]);
  assert.match(result.report.issues[0].text, /つながっていない塊が 2 個/);
  assert.ok(result.files, '書き出せてしまう');
  near(result.report.check.volume, (areaOf([[0, 0], [12, 0], [12, 2], [2, 2], [2, 4], [0, 4]]) * W + 2 * 24 * 6) * 125, 1e-6 * 64000, '体積は 2 つの殻の和 = 64000mm³（板 28 × 8 + 支え 2 × 24 × 6 を 5³ 倍）');
});

// ---------------------------------------------------------------- 6. 表示上限と取込上限の間

test('取込上限: MESH_LIMITS（32MiB・40 万面）の値と境界。面の数が 40 万 + 1・大きさが 32MiB + 1 は、読み取りの前に拒否する', () => {
  assert.equal(MESH_LIMITS.maxBytes, 32 * 1024 * 1024);
  assert.equal(MESH_LIMITS.maxTriangles, 400_000);
  assert.equal(PREVIEW_MAX_TRIANGLES, 150_000);
  assert.equal(PREVIEW_MAX_VERTICES, 450_000);
  assert.ok(PREVIEW_MAX_TRIANGLES < MESH_LIMITS.maxTriangles, '表示上限は取込上限より小さい（間がある）');
  // 面の数の欄だけが大きい / 長さがその数に合うゼロ埋めのバイナリ STL（三角形の中身は読む前に拒否される）
  const stl = (count) => { const bytes = new Uint8Array(84 + 50 * count); new DataView(bytes.buffer).setUint32(80, count, true); return bytes; };
  const over = ingestMesh(stl(MESH_LIMITS.maxTriangles + 1));
  assert.equal(over.ok, false);
  assert.match(over.message, /三角形が多すぎます（上限 400,000）/);
  assert.throws(() => parseMesh(stl(MESH_LIMITS.maxTriangles + 1)), (error) => error instanceof MeshInputError && error.code === 'too_many_triangles');
  // ちょうど 40 万面は数の上限は通る（中身は面積ゼロの面なので、読み取り自体は成功し、検査が問題にする）
  const exact = parseMesh(stl(MESH_LIMITS.maxTriangles));
  assert.equal(exact.mesh.f.length, MESH_LIMITS.maxTriangles);
  // 32MiB + 1 バイト
  assert.throws(() => parseMesh(new Uint8Array(MESH_LIMITS.maxBytes + 1)), (error) => error instanceof MeshInputError && error.code === 'too_large');
  assert.throws(() => parseMesh(new Uint8Array(0)), (error) => error instanceof MeshInputError && error.code === 'empty');
  // 上限を引き下げた読み取り（options.limits）でも境界どおり: スタンド（28 面）は 28 まで通り、27 で拒否
  const bytes = FORMATS[0].bytes();
  assert.equal(parseMesh(bytes, { limits: { maxTriangles: 28 } }).mesh.f.length, 28);
  assert.throws(() => parseMesh(bytes, { limits: { maxTriangles: 27 } }), (error) => error.code === 'too_many_triangles');
});

// 表示上限（15 万面・45 万頂点）と取込上限（40 万面）の間の大きさ: 28 × 4^6 = 114,688 面に、2 万面を重心で 3 分割して 154,688 面（頂点 77,346）にした同じ形
const BETWEEN = { levels: 6, centroid: 20_000 };
test('取込上限と表示上限の間（15 万 < 面 ≤ 40 万）: 取り込めて、大きさの確定・加工・検査・書き出しまで通る — 現状の固定（取込契約との差）', { timeout: 120_000 }, async () => {
  const mesh = finerStand(BETWEEN);
  assert.equal(mesh.f.length, 154_688);
  assert.ok(mesh.f.length > PREVIEW_MAX_TRIANGLES && mesh.f.length < MESH_LIMITS.maxTriangles);
  const bytes = binaryStl(mesh);
  assert.ok(bytes.byteLength < MESH_LIMITS.maxBytes);
  // 生成出力の経路（ingestMesh）: 取込上限（40 万面）までを受け入れて原本を保つのは契約どおり（「受入済みで表示上限を超えた出力は原本と費用記録を保持」）。ここで 15 万面超を拒否するよう「直す」と契約に反する。
  // 契約との差（未実装、Phase 6.5）: 表示上限を超えた出力を「表示不可・未確認」と明示し、編集・確定保存・出力を止める門が無い（下で、書き出せてしまうことを固定）。
  // 未検証（未実装）: 「利用者ファイルは表示上限超過で拒否」は取込 API（まだ無い）の範囲で、この試験では確かめられない。
  const ingested = ingestMesh(bytes);
  assert.equal(ingested.ok, true, '生成出力として契約どおり: 表示上限を超えても取込上限内なら受け入れる');
  assert.deepEqual([ingested.format, ingested.triangles, ingested.vertices], ['stl', 154_688, 77_346]);
  assert.deepEqual(ingested.notes, [], '契約との差（未実装）: 表示不可・未確認の明示が無い');
  nearAll(ingested.size, EXPECT.dims, 1e-5, '外寸は同じ形のまま');
  const check = checkMesh(ingested.mesh);
  assert.deepEqual([check.watertight, check.shells, check.degenerate], [true, 1, 0]);
  near(check.volume, EXPECT.volume, 1e-5 * EXPECT.volume, '体積は同じ形のまま');
  assert.equal(eulerOf(ingested.mesh), 2);
  assert.ok(check.vertices < PREVIEW_MAX_VERTICES, '頂点は表示上限の内（閉じた形では 頂点 ≈ 面 / 2 なので、面の上限が先に効く）');

  // 現状の固定: 大きさの確定・書き出しの関門は、表示上限を見ない
  const scaled = await run(bytes, [SCALE_120], { files: false });
  assert.deepEqual([scaled.report.exportable, scaled.report.blocking, scaled.self.status], [true, [], 'clear'], '現状の固定: 表示できない大きさでも、確定・書き出せる（契約は止める）');
  assert.equal(scaled.built.mesh.f.length, 154_688);
  assert.ok(exportRefusal(scaled.report) === null);
  const stl = checkMesh(parseMesh(new Uint8Array(encodeAssetMesh(scaled.asset, scaled.built.mesh, 'stl'))).mesh);
  assert.deepEqual([stl.watertight, stl.triangles], [true, 154_688]);
  nearAll(stl.dimensions, [40, 90, 120], 1e-3, 'STL の外寸');

  // 平坦化は面を減らす（カーネルが底の細かい面をまとめる）ので、加工後は表示上限の内に戻る。上限は加工の後の面の数で見る
  const flat = await run(bytes, [SCALE_120, { op: 'flatten', depth: 1 }], { files: false });
  assert.equal(flat.report.exportable, true);
  assert.ok(flat.built.mesh.f.length < PREVIEW_MAX_TRIANGLES, `平坦化の後の面 ${flat.built.mesh.f.length}`);
  const afterVolume = areaOf(clipAbove(PROFILE, 0.2)) * W * 125;
  near(flat.report.check.volume, afterVolume, 1e-4 * afterVolume, '平坦化の体積（式）');
});

// ---------------------------------------------------------------- サーバーの経路（偽の生成方式 → 確定 → 保存 → 書き出し）

const PROVIDER_ID = 'p65-stand';
const SOURCES = new Map([
  ...FORMATS.map((entry) => [`stand-${entry.id}`, () => entry.bytes()]),
  ...BROKEN.map((entry) => [`broken-${entry.id}`, entry.bytes]),
  ['between', () => binaryStl(finerStand(BETWEEN))],
]);
/** 合成のスタンドを返す偽の生成方式（費用なし・外部へ送らない・模擬）。指示文が課題の id。 */
function standProvider() {
  return {
    descriptor: defineProvider({ id: PROVIDER_ID, tier: 'creative', label: 'スタンド（試験）', output: 'mesh', accepts: { text: true, image: true }, paid: false, costUsd: 0, available: true, mock: true, sendsDataOut: false }),
    async generate({ prompt }) {
      const make = SOURCES.get(prompt);
      if (!make) throw new Error('試験の課題に無い指示です。');
      return { bytes: make(), model: 'p65-synthetic', license: null, note: '試験用の合成メッシュ' };
    },
  };
}
let keys = 0;
async function generate(app, id) {
  const created = await app.call('POST', '/api/gen/jobs', { prompt: id, providerId: PROVIDER_ID, idempotencyKey: `p65-stand-${String(++keys).padStart(4, '0')}` });
  assert.equal(created.status, 201, JSON.stringify(created.data).slice(0, 400));
  assert.equal(created.data.job.status, 'succeeded');
  return { assetId: created.data.job.assetId, created };
}
const count = (app, table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const originalRow = (app, sha256) => app.db.prepare('SELECT format, data FROM mesh_originals WHERE sha256 = ?').get(sha256);

test('サーバーの経路（OBJ）: 取込 → 大きさ未指定 → 操作 → 確定 → 作品の保存 → 書き出し。元のバイト列と来歴は変わらない', { timeout: 120_000 }, async () => {
  const app = await startTestApp({ genProviders: [standProvider()] });
  try {
    const bytes = FORMATS.find((entry) => entry.id === 'obj').bytes();
    const { assetId, created } = await generate(app, 'stand-obj');
    const doc = created.data.asset;
    // 来歴: 元のバイト列の sha256・形式・大きさ・面・頂点・外寸が資産に記録され、元のファイルがそのまま保存される
    assert.deepEqual(doc.asset.original, { sha256: sha(bytes), format: 'obj', bytes: bytes.byteLength, vertices: 16, triangles: 28, size: [8, 18, 24] });
    assert.deepEqual([doc.asset.source.provider, doc.asset.source.mock, doc.asset.source.costUsd], [PROVIDER_ID, true, 0]);
    const row = originalRow(app, sha(bytes));
    assert.deepEqual([row.format, sha(row.data)], ['obj', sha(bytes)], '元のファイルをそのまま保持（形式つき）');
    assert.deepEqual(doc.asset.operations, []);

    // 生成直後は大きさ未指定: 書き出しの関門は unsized。STL・GLB は 422 not_exportable、3MF の経路は無い（404）
    assert.deepEqual([doc.report.sized, doc.report.exportable, doc.report.blocking], [false, false, ['unsized']]);
    assert.deepEqual(doc.report.unverified, ['肉厚', '内部に隠れた面', '印刷できるかどうか'], '自己交差は検査済み。ほかは未検証');
    for (const kind of ['stl', 'glb']) {
      const refused = await app.call('GET', `/api/gen/assets/${assetId}/model.${kind}`);
      assert.deepEqual([refused.status, refused.data.error.code], [422, 'not_exportable'], kind);
      assert.ok(refused.data.error.message.includes(doc.report.issues.find((issue) => issue.id === 'unsized').text), `${kind}: 理由は大きさ未指定`);
    }
    const threemf = await app.call('GET', `/api/gen/assets/${assetId}/model.3mf`);
    assert.deepEqual([threemf.status, threemf.data.error.code], [404, 'not_found'], '3MF のメッシュ資産の書き出し経路は無い（現状。3MF 取込・メッシュ資産の 3MF 出力は後続）');
    const confirmEarly = await app.call('POST', `/api/gen/assets/${assetId}/confirm`, { token: doc.version.token });
    assert.deepEqual([confirmEarly.status, confirmEarly.data.error.code], [422, 'not_exportable'], '大きさ未指定では確定版にならない');
    const saveEarly = await app.call('POST', `/api/gen/assets/${assetId}/save`, { token: doc.version.token, workId: null });
    assert.deepEqual([saveEarly.status, saveEarly.data.error.code], [422, 'not_confirmed']);
    // プレビューは形を見せるが、mm を名乗らない（unit は null・sized は false）
    const earlyPreview = await app.call('GET', `/api/gen/assets/${assetId}/preview`);
    assert.equal(earlyPreview.status, 200);
    assert.deepEqual([earlyPreview.data.sized, earlyPreview.data.unit, earlyPreview.data.exportable, earlyPreview.data.report.blocking], [false, null, false, ['unsized']]);
    const shown = validatePreview(earlyPreview.data);
    assert.equal(shown.ok, true, shown.reason);
    assert.equal(sizeLine(shown.preview), '大きさ未指定（単位なし）');
    const earlyView = readAssetView({ asset: doc }, assetId);
    assert.ok(earlyView, '画面が読める応答');
    assert.equal(sizeText({ sized: earlyView.sized, dimensions: earlyView.dimensions }), '大きさ未指定（単位なし）', '寸法の行に mm の数字を出さない');
    // 契約どおり: レポートの外寸（metrics.dimensions）は単位なしの数として返る（画面は unitlessDimensions で「単位なし」と添える）
    assert.deepEqual(doc.report.metrics.dimensions, [8, 18, 24]);
    assert.equal(doc.report.metrics.volumeMm3, null);

    // 操作: 大きさ 120mm・底を 1mm 平らに・底板に直径 6mm の穴 → 関門を通り、確定版になる
    const operations = [SCALE_120, { op: 'flatten', depth: 1 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 6 }];
    const put = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations });
    assert.equal(put.status, 200, JSON.stringify(put.data).slice(0, 400));
    const { report, version } = put.data.asset;
    assert.deepEqual([report.exportable, report.blocking, version.state, report.sized], [true, [], 'confirmed', true]);
    assert.deepEqual(report.metrics.dimensions, [40, 90, 119]);
    assert.deepEqual(report.unverified, ['肉厚', '内部に隠れた面', '印刷できるかどうか']);
    const flat = areaOf(clipAbove(PROFILE, 0.2)) * W * 125;
    near(report.check.volume, flat - SECTION(3) * 9, 1e-6 * flat, '体積（式）');
    assert.equal(readAssetView(put.data, assetId).sized, true);
    const preview = validatePreview((await app.call('GET', `/api/gen/assets/${assetId}/preview`)).data);
    assert.deepEqual([preview.ok, preview.preview.unit, preview.preview.sized, preview.preview.exportable], [true, 'mm', true, true]);

    // 書き出しは純粋な経路と同じバイト列（2 回とも同じ）
    const pure = await run(bytes, operations);
    for (const kind of ['stl', 'glb']) {
      const a = await app.call('GET', `/api/gen/assets/${assetId}/model.${kind}?token=${version.token}`);
      const b = await app.call('GET', `/api/gen/assets/${assetId}/model.${kind}`);
      assert.deepEqual([a.status, b.status], [200, 200], kind);
      assert.equal(sha(a.data), sha(b.data), `${kind} は決定論的`);
      const expected = kind === 'stl' ? pure.files.stl : new Uint8Array(encodeAssetMesh(put.data.asset.asset, pure.built.mesh, 'glb'));
      assert.equal(sha(a.data), sha(expected), `${kind} は純粋な経路と同じ`);
    }
    // 作品として保存。元のファイルは変わらない
    const saved = await app.call('POST', `/api/gen/assets/${assetId}/save`, { token: version.token, workId: null });
    assert.equal(saved.status, 201, JSON.stringify(saved.data).slice(0, 400));
    assert.deepEqual([saved.data.work.content, saved.data.version.seq, saved.data.version.operations], ['mesh', 1, ops(operations)]);
    assert.equal(count(app, 'works'), 1);
    assert.equal(sha(originalRow(app, sha(bytes)).data), sha(bytes), '保存の後も元のファイルは同じ');
    // 取り消し（操作を外す）: 大きさ未指定の元の形に戻る。生成はやり直さない・元のバイト列も同じ
    const undo = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations: [] });
    assert.deepEqual([undo.status, undo.data.asset.report.blocking, undo.data.asset.report.metrics.triangles], [200, ['unsized'], 28]);
    assert.deepEqual(undo.data.asset.asset.original, doc.asset.original);
    assert.equal(count(app, 'gen_jobs'), 1);
    assert.equal(sha(originalRow(app, sha(bytes)).data), sha(bytes));
  } finally { await app.close(); }
});

test('サーバーの経路: 4 形式のどれでも、元のバイト列の sha256 と形式が資産に記録され、操作の前後で元は変わらない。同じ入力は同じ書き出し', { timeout: 120_000 }, async () => {
  const exported = [];
  for (let round = 0; round < 2; round++) {
    const app = await startTestApp({ genProviders: [standProvider()] });
    try {
      for (const entry of FORMATS) {
        const bytes = entry.bytes();
        const { assetId, created } = await generate(app, `stand-${entry.id}`);
        const original = created.data.asset.asset.original;
        assert.deepEqual([original.sha256, original.format, original.bytes, original.triangles, original.vertices], [sha(bytes), entry.format, bytes.byteLength, 28, 16], entry.label);
        nearAll(original.size, [8, 18, 24], 1e-9, `${entry.label} の記録された外寸`);
        const put = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations: [SCALE_120] });
        assert.deepEqual([put.status, put.data.asset.report.exportable, put.data.asset.version.state], [200, true, 'confirmed'], entry.label);
        assert.deepEqual(put.data.asset.asset.original, original, `${entry.label}: 操作の後も同じ記録`);
        assert.equal(sha(originalRow(app, sha(bytes)).data), sha(bytes), `${entry.label}: 元のバイト列は同じ`);
        const stl = await app.call('GET', `/api/gen/assets/${assetId}/model.stl?token=${put.data.asset.version.token}`);
        assert.equal(stl.status, 200, entry.label);
        if (round === 0) exported.push(sha(stl.data));
        else assert.equal(sha(stl.data), exported[FORMATS.indexOf(entry)], `${entry.label}: 別の app でも同じ書き出し`);
      }
      // 4 形式は同じ形なので、書き出される STL も同じ（形式の違いが加工の結果に出ない）
      if (round === 0) assert.equal(new Set(exported).size, 1, '4 形式から同じ STL');
    } finally { await app.close(); }
  }
});

test('サーバーの経路: 壊した変種は、検査の関門ごとに止まる（開いた形 = open・自己交差 = self_intersection）。離れた殻は止まらない（現状の固定）', { timeout: 120_000 }, async () => {
  const app = await startTestApp({ genProviders: [standProvider()] });
  try {
    for (const [id, blocking, state] of [['open', ['open'], 'draft'], ['embedded', ['self_intersection'], 'draft'], ['detached', [], 'confirmed']]) {
      const { assetId } = await generate(app, `broken-${id}`);
      const put = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations: BROKEN_OPS });
      assert.equal(put.status, 200, id);
      const { report, version } = put.data.asset;
      assert.deepEqual([report.blocking, version.state], [blocking, state], id);
      if (blocking.length) {
        const before = app.db.prepare('SELECT doc_json, confirmed_json FROM mesh_assets WHERE id = ?').get(assetId);
        assert.equal(before.confirmed_json, null, `${id}: 確定版は無い`);
        const confirm = await app.call('POST', `/api/gen/assets/${assetId}/confirm`, { token: version.token });
        assert.deepEqual([confirm.status, confirm.data.error.code], [422, 'not_exportable'], id);
        const save = await app.call('POST', `/api/gen/assets/${assetId}/save`, { token: version.token, workId: null });
        assert.deepEqual([save.status, save.data.error.code], [422, 'not_confirmed'], id);
        for (const kind of ['stl', 'glb']) {
          const refused = await app.call('GET', `/api/gen/assets/${assetId}/model.${kind}`);
          assert.deepEqual([refused.status, refused.data.error.code], [422, 'not_exportable'], `${id} ${kind}`);
        }
        assert.deepEqual(app.db.prepare('SELECT doc_json, confirmed_json FROM mesh_assets WHERE id = ?').get(assetId), before, `${id}: 資産の行は変わらない`);
      } else {
        // 現状の固定: 離れた 2 つの殻は確定・書き出しできる（注意 components だけ）
        assert.deepEqual(report.issues.map((issue) => issue.id), ['components']);
        const stl = await app.call('GET', `/api/gen/assets/${assetId}/model.stl`);
        assert.equal(stl.status, 200, '現状の固定: 離れた殻でも書き出せる');
      }
    }
    assert.equal(count(app, 'works'), 0, '作品は作られない');
  } finally { await app.close(); }
});

test('サーバーの経路: 取込上限と表示上限の間（154,688 面）は、取込・確定・書き出し・作品の保存ができ、preview だけが 422 — 契約との差（未実装）: 編集・確定・出力・保存が止まらない', { timeout: 180_000 }, async () => {
  const app = await startTestApp({ genProviders: [standProvider()] });
  try {
    const { assetId, created } = await generate(app, 'between');
    // 生成出力の経路（偽のプロバイダー → 生成ジョブ）: 受け入れて原本を保存するのは契約どおり（原本と費用記録を保持）。
    // 契約との差（未実装、Phase 6.5）: 「表示不可・未確認と明示し、表示に依存する編集・確定保存・出力を止める」門が UI と API のどちらにも無い。下の確定・書き出し・保存の成功がその固定。
    assert.deepEqual([created.data.asset.asset.original.triangles, created.data.asset.asset.original.vertices], [154_688, 77_346]);
    assert.ok(originalRow(app, created.data.asset.asset.original.sha256), '原本を保存している');
    assert.deepEqual(created.data.asset.report.blocking, ['unsized']);
    const tooBig = async () => {
      const r = await app.call('GET', `/api/gen/assets/${assetId}/preview`);
      assert.deepEqual([r.status, r.data.error.code], [422, 'preview_too_large']);
      assert.match(r.data.error.message, /154,688/);
      assert.match(r.data.error.message, /150,000/);
      assert.deepEqual(Object.keys(r.data), ['error'], '形を返さない');
    };
    await tooBig(); // 取込の直後: 表示できない（理由つき）
    // 現状の固定: 契約は「表示に依存する編集・確定保存・出力を止める」。現状は表示できなくても操作・確定・書き出し・保存ができる
    const put = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations: [SCALE_120] });
    assert.deepEqual([put.status, put.data.asset.report.exportable, put.data.asset.version.state], [200, true, 'confirmed'], '現状の固定: 編集と確定ができる（契約は止める）');
    await tooBig(); // 確定後も表示できない
    const stl = await app.call('GET', `/api/gen/assets/${assetId}/model.stl?token=${put.data.asset.version.token}`);
    assert.equal(stl.status, 200, '現状の固定: 書き出せる（契約は止める）');
    const back = checkMesh(parseMesh(new Uint8Array(stl.data)).mesh);
    assert.deepEqual([back.watertight, back.triangles], [true, 154_688]);
    nearAll(back.dimensions, [40, 90, 120], 1e-3, 'STL の外寸');
    const saved = await app.call('POST', `/api/gen/assets/${assetId}/save`, { token: put.data.asset.version.token, workId: null });
    assert.equal(saved.status, 201, '現状の固定: 作品として保存できる（契約は止める）');
    assert.equal(count(app, 'works'), 1);
    // 加工の後に面が減って表示上限の内に戻ると、表示できる（上限は加工後の面の数で見る）
    const flat = await app.call('PUT', `/api/gen/assets/${assetId}/operations`, { operations: [SCALE_120, { op: 'flatten', depth: 1 }] });
    assert.equal(flat.status, 200);
    assert.ok(flat.data.asset.report.metrics.triangles < PREVIEW_MAX_TRIANGLES, `平坦化の後の面 ${flat.data.asset.report.metrics.triangles}`);
    const shown = await app.call('GET', `/api/gen/assets/${assetId}/preview`);
    assert.equal(shown.status, 200);
    assert.equal(shown.data.counts.triangles, flat.data.asset.report.metrics.triangles);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------- 8. 意図しない浮遊部品（PM 決定 FORM-P65-INTAKE-EDGE-01 の 4）
// 採用された設計: 離れた殻は一律に拒否しない（正当な複数部品がある）。つながっていない塊の注意（warn の components）を保つ。
// 明確な形の安全ゲート（開いた形・自己交差）は維持する。元の形は勝手に直さない（小さい殻を消さない・つながない）。
// この注意は印刷できることの保証ではない。未実装: 取込確認で「意図した形か」を利用者が確かめる段（取込 API・画面がまだ無い）。

/** スタンドの上の空中に浮く、小さな直方体（1 辺 1。スタンドの外接直方体の外に置く）。 */
const floater = (y0 = 20, z0 = 30) => prism([[y0, z0], [y0 + 1, z0], [y0 + 1, z0 + 1], [y0, z0 + 1]], 0, 1);
const withFloater = () => joinMeshes(standMesh(), floater());
const FLOATING_FORMATS = [
  ['バイナリ STL', (mesh) => binaryStl(mesh)],
  ['OBJ', (mesh) => objText(mesh)],
  ['GLB（Y 上）', (mesh) => glbBytes(mesh)],
];

for (const [label, encode] of FLOATING_FORMATS) {
  test(`浮遊部品 ${label}: 本体から離れた小さな殻は、拒否せず components の注意を付ける。形は直さない（小さい殻を消さない・つながない）`, async () => {
    const source = withFloater();
    const result = await run(encode(source), [SCALE_120]);
    const { report, ingested } = result;
    // 読み取りは殻を落とさない: 面 28 + 12、頂点 16 + 8
    assert.deepEqual([ingested.triangles, ingested.vertices], [40, 24]);
    assert.deepEqual([report.check.watertight, report.check.shells, report.check.components, result.self.status], [true, 2, 2, 'clear']);
    // 拒否しない（warn）。注意は components だけで、書き出しを止める理由は無い
    assert.deepEqual([report.exportable, report.level, report.blocking, result.refusal], [true, 'warn', [], null]);
    assert.deepEqual(report.issues.map((issue) => [issue.id, issue.level]), [['components', 'warn']]);
    assert.match(report.issues[0].text, /つながっていない塊が 2 個/);
    // 注意の文は、印刷できることを言わない
    for (const word of ['印刷できます', '問題ありません', '正常']) assert.ok(!report.issues[0].text.includes(word), report.issues[0].text);
    // 元の形は直さない: 面の数はそのまま、体積は本体 + 浮いた殻（消していない）。倍率は最長辺 31 → 120
    assert.equal(result.built.mesh.f.length, 40);
    const k = 120 / 31;
    near(report.check.volume, (580 + 1) * k ** 3, 1e-6 * 581 * k ** 3, '体積 = (本体 580 + 浮いた殻 1) × 倍率³');
    assert.equal(result.originalCopy, JSON.stringify(ingested.mesh), '読み取った形を書き換えていない');
    assert.ok(result.files, '書き出しは止めない（確認の段は未実装）');
  });
}

test('浮遊部品: 浮いた殻が開いている・本体に食い込んでいるときは、既存の安全ゲート（open・inverted_shells）が止める（注意だけで通さない）', async () => {
  // 開いた浮遊部品: 浮いた殻の面を 1 つ落とす
  const loose = floater();
  const opened = joinMeshes(standMesh(), { v: loose.v, f: loose.f.slice(1) });
  const open = await run(binaryStl(opened), [SCALE_120]);
  assert.deepEqual([open.report.exportable, open.report.blocking], [false, ['open']]);
  assert.ok(open.refusal && open.files === null);
  // 本体に食い込む部品: 底板の上面（z = 2）をまたぐ位置へ置く
  const sunk = joinMeshes(standMesh(), floater(5, 1.5));
  const cut = await run(binaryStl(sunk), [SCALE_120]);
  // 実測: 一部が本体の中に入る殻は、自己交差の検査より前に「入れ子と面の向きが合わない」（inverted_shells）で止まる。どちらの名前でも、書き出しは通らない
  assert.deepEqual([cut.report.exportable, cut.report.blocking, cut.report.check.invertedShells], [false, ['inverted_shells'], 1]);
  assert.ok(cut.refusal && cut.files === null);
});
