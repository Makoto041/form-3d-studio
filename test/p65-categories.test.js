// Phase 6.5 の固定課題（精密設計の 5 カテゴリ）。docs/benchmark.md の 8 章（C1〜C5）と同じ入力文・目標の数値。
// 課題ごとに 入力文 → モック解釈 → 設計データ → メッシュ → 寸法の実測 → 品質レポート → STL / GLB / 3MF の書き出しと読み戻し
// → 変更操作（プラン）での寸法編集 → 再検査 を通す。外部通信・鍵なし（形状カーネルは同梱の WASM）。
// 判定はすべて出力するメッシュの実測値で行う（設計データの数値を読み返すだけの判定はしない）。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadKernel, kernel, scope, toManifold } from '../shared/kernel.js';
import { respond } from '../shared/assistant.js';
import { buildDesign, isModel, kindLabel, reportDesign } from '../shared/design.js';
import { toGlb, toStl } from '../shared/geometry/export.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { to3mf } from '../shared/geometry/threemf.js';
import { checkMesh } from '../shared/mesh/check.js';
import { parseMesh } from '../shared/mesh/formats.js';
import { buildModel } from '../shared/model/build.js';
import { kindOf } from '../shared/model/describe.js';
import { planFromPrompt } from '../shared/model/interpret.js';
import { planSchema, planVocabulary } from '../shared/model/ai.js';
import { applyPlan, validatePlan } from '../shared/model/plan.js';
import { ARCHETYPES, SAMPLES, getArchetype } from '../shared/model/samples.js';
import { FORM_FIELDS, isChoice, setAt } from '../shared/model/schema.js';
import { upgradeSpec } from '../shared/model/upgrade.js';
import { checkModel, validateModel } from '../shared/model/validate.js';
import { DEFAULT_PRINTER } from '../shared/quality.js';
import { SHAPES } from '../shared/shapes/index.js';
import { defaultSpec } from '../shared/spec.js';
import { read3mf } from './zip.js';

before(() => loadKernel());

const ARCHETYPE_MODELS = Object.fromEntries(ARCHETYPES.map((archetype) => [archetype.id, archetype.model]));
const DIMENSION_TOLERANCE = 0.1; // docs/benchmark.md 4.3 の「寸法（精密設計）」の線
/** 目標の値は数（± tolerance）か、範囲 [下限, 上限]。 */
const near = (actual, expected, label, tolerance = DIMENSION_TOLERANCE) => {
  assert.equal(actual.length, expected.length, label);
  const text = `${label}: ${actual.map((x) => x.toFixed(3)).join(' × ')} / 目標 ${expected.map((x) => (Array.isArray(x) ? `${x[0]}〜${x[1]}` : x)).join(' × ')}`;
  actual.forEach((value, i) => {
    const [lo, hi] = Array.isArray(expected[i]) ? expected[i] : [expected[i] - tolerance, expected[i] + tolerance];
    assert.ok(value >= lo - 1e-9 && value <= hi + 1e-9, text);
  });
};
const digest = (mesh) => createHash('sha256').update(JSON.stringify(mesh)).digest('hex');

/**
 * 空洞（内側）を実測する。外接直方体（高さは top まで）から立体を引き、床より上に浮いた塊（= 壁と床に囲まれた空間）を取り出す。
 * 壁の外側の残り（角や面取りのすき間）は z = 0 に接するので除かれる。仕切りより低い top を渡すと、区画ごとの塊になる。
 * @returns {{dims: number[], min: number[], max: number[]}[]} 塊ごとの外接直方体（体積の大きい順）
 */
function cavities(mesh, top) {
  const { Manifold } = kernel();
  return scope((track) => {
    const solid = track(toManifold(mesh));
    const box = solid.boundingBox();
    const size = [box.max[0] - box.min[0] + 2, box.max[1] - box.min[1] + 2, top];
    const block = track(track(Manifold.cube(size)).translate([box.min[0] - 1, box.min[1] - 1, 0]));
    const rest = track(block.subtract(solid));
    const out = [];
    for (const piece of rest.decompose()) {
      const b = piece.boundingBox();
      const volume = piece.volume();
      piece.delete();
      if (b.min[2] > 0.1) out.push({ volume, min: b.min, max: b.max, dims: [0, 1, 2].map((i) => b.max[i] - b.min[i]) });
    }
    return out.sort((a, b) => b.volume - a.volume);
  });
}

/**
 * 中心をそろえた直方体（幅 × 奥行き × 高さ、下端 z0）と立体の重なりの体積（mm³）を形状カーネルで測る。
 * 内寸の判定に使う: 指定の内寸よりわずかに小さい直方体の重なりが 0 なら、その直方体は空洞に入る。
 */
function boxOverlap(mesh, [w, d, h], z0) {
  const { Manifold } = kernel();
  return scope((track) => {
    const solid = track(toManifold(mesh));
    const b = solid.boundingBox();
    const [cx, cy] = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2];
    const box = track(track(Manifold.cube([w, d, h])).translate([cx - w / 2, cy - d / 2, z0]));
    return track(box.intersect(solid)).volume();
  });
}
const EPS = 0.01; // 直方体を各面でこれだけ小さくして、接しているだけの面を重なりと数えない
/** 内寸 [幅, 奥行き, 深さ] の直方体（床の上に置く）が入るか。tight を渡すと、幅・奥行きを tight 倍した直方体は壁に重なることも確かめる。 */
function assertFits(mesh, base, inner, label, tight = null) {
  const overlap = boxOverlap(mesh, inner.map((x) => x - 2 * EPS), base + EPS);
  assert.ok(overlap < 1e-6, `${label}: 内寸 ${inner.join(' × ')}mm の直方体と立体の重なり ${overlap.toFixed(4)}mm³（0 であること）`);
  if (tight) {
    const larger = boxOverlap(mesh, [inner[0] * tight, inner[1] * tight, inner[2] - 2 * EPS], base + EPS);
    assert.ok(larger > 0.1, `${label}: 幅・奥行きを ${tight} 倍した直方体は壁に重なる（判定が甘くない）: ${larger.toFixed(3)}mm³`);
  }
}

/** 書き出して読み戻す（STL・GLB は不信入力の読み取り口 parseMesh、3MF は試験用の読み戻し）。外寸・閉鎖性・三角形の数を返す。 */
async function roundTrip(spec, design) {
  const stl = parseMesh(new Uint8Array(toStl(design.plate))).mesh;
  const glbRaw = parseMesh(new Uint8Array(toGlb(design.display, { color: spec.color, name: spec.name }))).mesh;
  const glb = { v: glbRaw.v.map((p) => p.map((x) => x * 1000)), f: glbRaw.f }; // GLB は m で書く
  const { objects } = read3mf(await to3mf(design.parts.map((part) => ({ name: part.label, mesh: part.mesh })), { title: spec.name }));
  return {
    stl: { check: checkMesh(stl), mesh: inspectMesh(stl) },
    glb: { check: checkMesh(glb), mesh: inspectMesh(glb) },
    threemf: objects.map((object) => ({ name: object.name, check: checkMesh(object.mesh), mesh: inspectMesh(object.mesh) })),
  };
}

/** 設計を組み立てて実測し、品質レポートと書き出しの読み戻しまで確かめる。 */
async function inspectDesign(spec, label, { outer, fits = null, tight = null, cavity: cavityBox = null, compartments = null }) {
  assert.equal(validateModel(spec).ok, true, `${label}: 保存の入口の厳格な検証を通る`);
  assert.equal(checkModel(spec, { thorough: true }), null, `${label}: 表示用・書き出し用の両方で形が成立する`);
  const design = buildDesign(spec, 'export', { measure: true });
  const report = reportDesign(spec, DEFAULT_PRINTER, design);
  const measured = inspectMesh(design.plate);
  assert.equal(measured.valid, true, `${label}: 閉じた正しいメッシュ`);
  assert.equal(measured.degenerate, 0, label);
  near(measured.dimensions, outer, `${label}: 外寸（実測）`);
  assert.deepEqual(report.metrics.dimensions, measured.dimensions.map((d) => Number(d.toFixed(1))), `${label}: レポートの外寸は実測値`);
  assert.equal(report.exportable, true, `${label}: 書き出し可（問題: ${report.blocking.join('・')}）`);
  for (const id of ['closed', 'degenerate', 'volume', 'solid', 'build']) assert.equal(report.checks.find((c) => c.id === id).level, 'ok', `${label}: ${id}`);
  const wall = report.checks.find((c) => c.id === 'wall');
  assert.equal(wall.basis, 'measured');
  assert.ok(report.metrics.minWall >= DEFAULT_PRINTER.nozzle * 2, `${label}: 最小肉厚（標本） ${report.metrics.minWall}mm`);
  assert.ok(report.unverified.some((item) => /自己交差/.test(item)), `${label}: 自己交差は未検証と明示する`);
  assert.equal(design.built.parts[0].metrics.components, 1, `${label}: ひとつながり`);

  let cavity = null;
  if (fits) assertFits(design.parts[0].mesh, spec.parts[0].form.base, fits, label, tight);
  if (cavityBox) {
    // 空洞の外接直方体（軸の上での壁と壁の間）。内寸の判定ではない（角が丸いので、この大きさの直方体は入らない）。
    [cavity] = cavities(design.parts[0].mesh, outer[2]);
    near(cavity.dims, cavityBox, `${label}: 空洞の外接直方体（実測）`);
  }
  let cells = null;
  if (compartments) {
    const part = spec.parts[0];
    const below = part.form.base + 0.5 * part.features.dividers.height * (part.form.height - part.form.base); // 仕切りの上端より下で切る
    cells = cavities(design.parts[0].mesh, below);
    assert.equal(cells.length, compartments, `${label}: 仕切りで分かれた区画の数（実測）`);
  }

  const files = await roundTrip(spec, design);
  for (const [format, file] of [['STL', files.stl], ['GLB', files.glb], ...files.threemf.map((f) => [`3MF ${f.name}`, f])]) {
    assert.equal(file.check.watertight, true, `${label} ${format}: 読み戻しても閉じている`);
    assert.equal(file.check.components, 1, `${label} ${format}: 破片なし`);
  }
  near(files.stl.mesh.dimensions, measured.dimensions, `${label} STL: 外寸`, 1e-3);
  near(files.glb.mesh.dimensions, measured.dimensions, `${label} GLB: 外寸（m → mm）`, 1e-3);
  near(files.threemf[0].mesh.dimensions, measured.dimensions, `${label} 3MF: 外寸`, 1e-3);
  assert.equal(files.stl.mesh.triangles, measured.triangles, `${label} STL: 三角形の数`);
  assert.equal(files.threemf[0].mesh.triangles, measured.triangles, `${label} 3MF: 三角形の数`);
  return { design, report, measured, cavity, cells, files };
}

// 固定課題。入力文・目標の数値は docs/benchmark.md の 8 章と同じ（変えるときは両方を直す）。
const TASKS = [
  {
    id: 'C1', category: '収納', kind: 'デスク収納',
    prompt: '幅240mm、奥行120mm、高さ70mmのデスク収納を作って。4×2に仕切って',
    target: { outer: [240, 120, 70], compartments: 8 },
    edit: { prompt: '高さを80mmに、仕切りの厚さを2mmに', target: { outer: [240, 120, 80], compartments: 8 }, changed: ['body.form.height', 'body.features.dividers.thickness'] },
  },
  {
    id: 'C2', category: 'トレー', kind: 'トレー',
    prompt: '幅180mm、奥行120mm、高さ24mmの、ゆらぎのある有機的なトレーを作って',
    target: { outer: [180, 120, 24] },
    edit: { prompt: '奥行を140mmに', target: { outer: [180, 140, 24] }, changed: ['body.form.depth'] },
  },
  {
    id: 'C3', category: 'ケース', kind: 'ケース',
    prompt: '内寸が幅80mm、奥行60mm、高さ40mmのケースを作って',
    // 角ばり 1 の断面は角の丸い超楕円（指数 10）なので、80 × 60 の直方体の角が入るよう外寸は (80 + 2 × 2) × 2^(1/10) = 90.03 → 91mm（奥行き 69mm）。
    // 内寸は「指定の直方体と立体の重なりが 0」を形状カーネルで実測して判定し、3% 大きい直方体は重なることも確かめる。
    target: { outer: [91, 69, 42], fits: [80, 60, 40], tight: 1.03, cavity: [87, 65, 40] },
    edit: { prompt: '内寸の幅を100mmに', target: { outer: [112, 69, 42], fits: [100, 60, 40], tight: 1.03, cavity: [108, 65, 40] }, changed: ['body.form.width'] },
  },
  {
    id: 'C5', category: '装飾品', kind: '花瓶',
    prompt: 'ダイヤ模様の花瓶を作って。高さ180mm',
    // 幅・奥行きは「最も太い断面」の設計値で、模様は内側へ彫るだけ。ダイヤ模様は凸の頂点が断面ごとにずれるので、
    // 実測の外寸は設計値以下・設計値 − 模様の深さ（2.2mm）以上になる（0.1mm では一致しない。8 章の注記）。
    target: { outer: [[117.8, 120], [117.8, 120], 180] },
    edit: { prompt: '高さを150mmに、直径を100mmに', target: { outer: [[97.8, 100], [97.8, 100], 150] }, changed: ['body.form.width', 'body.form.depth', 'body.form.height'] },
  },
];

/** 変更操作（プラン）の set が触れた項目。 */
const setPaths = (plan) => plan.changes.filter((change) => change.op === 'set').map((change) => change.path).sort();

for (const task of TASKS) {
  test(`固定課題 ${task.id}（${task.category}）: 入力文 → 設計 → メッシュ → 実測 → 検査 → 書き出し → 寸法編集 → 再検査`, async () => {
    // 1. モック解釈。設計モデル（version 2）を新しく作る。同じ入力から同じ設計・同じメッシュ（決定論的）。
    const first = respond(task.prompt, null);
    assert.equal(first.changed, true, `${task.id}: ${first.reply}`);
    assert.equal(isModel(first.spec), true, `${task.id}: 設計モデルになる`);
    assert.equal(first.plan.start === 'current', false, `${task.id}: 原型から新しく作る`);
    assert.equal(kindLabel(first.spec), task.kind);
    assert.deepEqual(respond(task.prompt, null).spec, first.spec, `${task.id}: 同じ入力から同じ設計`);
    assert.equal(digest(buildModel(first.spec, { quality: 'preview' }).parts[0].mesh), digest(buildModel(structuredClone(first.spec), { quality: 'preview' }).parts[0].mesh), `${task.id}: 同じ設計から同じメッシュ`);

    // 2. 実測・品質レポート・書き出し
    const created = await inspectDesign(first.spec, `${task.id} 作成`, task.target);

    // 3. 変更操作での寸法編集。モックが返すのは設計全体ではなく変更操作で、触れた項目は指示した寸法だけ。
    const edited = respond(task.edit.prompt, first.spec);
    assert.equal(edited.changed, true, `${task.id} 編集: ${edited.reply}`);
    assert.equal(edited.plan.start, 'current', `${task.id} 編集: いまの設計を変える（作り直さない）`);
    assert.deepEqual(setPaths(edited.plan), [...task.edit.changed].sort(), `${task.id} 編集: 変更操作の対象`);
    assert.equal(kindLabel(edited.spec), task.kind, `${task.id} 編集: 種類は変わらない`);
    // 指示していない値は変わらない（模様・輪郭・色・素材・加工の有無）
    const [a, b] = [first.spec.parts[0], edited.spec.parts[0]];
    assert.deepEqual([b.profile, b.surface, Object.keys(b.features), edited.spec.color, edited.spec.material], [a.profile, a.surface, Object.keys(a.features), first.spec.color, first.spec.material]);
    // 同じ変更操作を実 API と同じ入口（applyPlan）で適用しても、同じ設計になる
    const replayed = applyPlan(first.spec, edited.plan);
    assert.equal(replayed.ok, true);
    assert.deepEqual(replayed.spec, edited.spec);

    // 4. 再検査（編集後の形を同じ基準で測り直す）
    const after = await inspectDesign(edited.spec, `${task.id} 編集後`, task.edit.target);
    assert.notEqual(digest(after.design.plate), digest(created.design.plate), `${task.id}: 編集でメッシュが変わる`);
  });
}

test('固定課題 C1: 仕切りの区画は実測で 4 × 2・左右対称。中の列の幅は床の内寸の 1/4 − 仕切りの厚さ', () => {
  const spec = respond(TASKS[0].prompt, null).spec;
  const part = spec.parts[0];
  assert.deepEqual([part.features.dividers.columns, part.features.dividers.rows], [4, 2]);
  const mesh = buildModel(spec).parts[0].mesh;
  const cells = cavities(mesh, part.form.base + 0.4 * part.features.dividers.height * (part.form.height - part.form.base));
  assert.equal(cells.length, 8);
  // 床の高さでの空洞の幅（仕切りの位置は床の空洞を等分して決まる）
  const floor = cavities(mesh, part.form.base + 0.05);
  const floorWidth = Math.max(...floor.map((cell) => cell.max[0])) - Math.min(...floor.map((cell) => cell.min[0]));
  const widths = cells.map((cell) => cell.dims[0]).sort((x, y) => x - y);
  const [middle, end] = [widths.slice(0, 4), widths.slice(4)];
  for (const group of [middle, end]) assert.ok(group.at(-1) - group[0] < 0.01, `同じ列の区画は同じ幅: ${widths.map((w) => w.toFixed(2)).join(' / ')}`);
  near([middle[0]], [floorWidth / 4 - part.features.dividers.thickness], '中の列の幅', 0.05);
  // 端の列は、仕切りの半分の厚さと、壁の傾き（輪郭 0.97 → 1）のぶん広い。等分ではないことを数で残す
  assert.ok(end[0] > middle[0] && end[0] - middle[0] < part.features.dividers.thickness + 2, `端の列 ${end[0].toFixed(2)} / 中の列 ${middle[0].toFixed(2)}`);
});

test('固定課題 C3（ケース）: 以前の式（外寸 = 内寸 + 肉厚 × 2）では、角の丸みのため内寸の直方体が入らない（判定が実際に落とすこと）', () => {
  // 修正前の外寸 84 × 64 × 42mm。80 × 60 × 40mm の直方体は角で壁に約 1,959mm³ 重なる
  const old = respond('幅84mm、奥行64mm、高さ42mmのケースを作って', null).spec;
  const mesh = buildModel(old, { quality: 'export' }).parts[0].mesh;
  const overlap = boxOverlap(mesh, [80 - 2 * EPS, 60 - 2 * EPS, 40 - 2 * EPS], old.parts[0].form.base + EPS);
  assert.ok(overlap > 1000, `重なり ${overlap.toFixed(1)}mm³`);
  assert.throws(() => assertFits(mesh, old.parts[0].form.base, [80, 60, 40], '修正前の外寸'), /重なり/);
});

test('固定課題 C3（ケース）: 内寸は肉厚・底厚・模様の溝・角の丸みを含めて外寸に直し、書き出すメッシュで直方体が入る。上下限では理由と実際の内寸を返す', async () => {
  const dims = (spec, keys = ['width', 'depth', 'height']) => keys.map((key) => spec.parts[0].form[key]);
  // 肉厚・底厚を同じ指示で変えたときは、変えた後の値で外寸を決める（指示の順序によらない）
  const thick = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。肉厚3mm、底厚4mm', null).spec;
  assert.deepEqual(dims(thick, ['width', 'depth', 'height', 'wall', 'base']), [93, 71, 44, 3, 4]);
  await inspectDesign(thick, 'C3 肉厚 3mm', { outer: [93, 71, 44], fits: [80, 60, 40], tight: 1.04 });
  // 肉厚 2.2mm: (80 + 4.4) × 1.072 = 90.46 → 切り上げて 91mm（最も近い値への丸めでは狭くなる）
  const odd = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。肉厚2.2mm', null).spec;
  assert.deepEqual(dims(odd), [91, 70, 42]);
  await inspectDesign(odd, 'C3 肉厚 2.2mm', { outer: [91, 70, 42], fits: [80, 60, 40] });
  // 模様があるときは溝の深さも両側に足す。フルートの初期値は深さ 2.4mm: (80 + 2 × 4.4) × 1.072 = 95.2 → 96mm
  const fluted = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。フルート模様', null);
  assert.deepEqual(dims(fluted.spec), [96, 74, 42]);
  assert.match(fluted.reply, /外寸の幅・奥行き = \(内寸 \+ \(肉厚 2mm \+ 模様の深さ 2.4mm\) × 2\) × 1.072 以上/);
  assert.match(fluted.reply, /外寸は 96 × 74 × 42mm で、入る直方体は 80 × 60 × 40mm です（書き出すメッシュで確認/);
  await inspectDesign(fluted.spec, 'C3 フルート', { outer: [96, 74, 42], fits: [80, 60, 40] });
  // ダイヤ模様（凸の頂点が断面ごとにずれる模様）でも入る
  const diamond = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。ダイヤ模様', null).spec;
  assert.deepEqual(dims(diamond), [95, 74, 42]);
  assertFits(buildModel(diamond, { quality: 'export' }).parts[0].mesh, 2, [80, 60, 40], 'C3 ダイヤ', 1.06);
  // 範囲外の肉厚（上限 6mm）・模様の深さ（上限 8mm）は、丸めた後の値で足す
  const clamped = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。肉厚10mm', null).spec;
  assert.deepEqual(dims(clamped, ['width', 'depth', 'wall']), [99, 78, 6]);
  assertFits(buildModel(clamped, { quality: 'export' }).parts[0].mesh, 2, [80, 60, 40], 'C3 肉厚 上限');
  const deep = respond('内寸が幅80mmのケースを作って。フルート模様、模様の深さ30mm', null);
  assert.equal(deep.spec.parts[0].form.width, 108, '(80 + 2 × (2 + 8)) × 1.072 = 107.2 → 108mm（30mm のままなら 151mm）');
  assert.match(deep.reply, /模様の深さ 8mm/);
  const thin = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。肉厚0.1mm', null).spec;
  assert.deepEqual(dims(thin, ['width', 'depth', 'wall']), [89, 67, 1.2]);
  assertFits(buildModel(thin, { quality: 'export' }).parts[0].mesh, 2, [80, 60, 40], 'C3 肉厚 下限', 1.03);
  // 細長い内寸: 式の値（219 × 43mm）では角の折れ線が直方体に触れるため、書き出すメッシュで確かめて 1mm 広げる
  const long = respond('内寸が幅200mm、奥行36mm、高さ20mmのケースを作って', null);
  assert.deepEqual(dims(long.spec), [220, 44, 22]);
  assert.match(long.reply, /書き出すメッシュで確認/);
  await inspectDesign(long.spec, 'C3 細長い', { outer: [220, 44, 22], fits: [200, 36, 20] });
  // 外寸と書かれた指示は読み替えない。同じ文で内寸と外寸が混ざるときは、節ごとに読む
  assert.deepEqual(dims(respond('外寸が幅80mm、奥行60mm、高さ40mmのケースを作って', null).spec), [80, 60, 40]);
  const mixed = respond('内寸 幅80mm、外寸 奥行70mmのケースを作って', null);
  assert.deepEqual(dims(mixed.spec, ['width', 'depth']), [91, 70]);
  assert.match(mixed.reply, /入る直方体は 80 × 61.3 × 50mm/);
  // 差分・倍率は、いまの内寸（逆算）に対して計算し、前提に書く
  const c3 = respond(TASKS[2].prompt, null).spec;
  const wider = respond('内寸の幅を10mm大きく', c3);
  assert.equal(wider.spec.parts[0].form.width, 102);
  assert.match(wider.reply, /いまの内寸（幅 約 80.9mm）に対して計算しました/);
  const times = respond('内寸の幅を1.2倍に', c3);
  assert.equal(times.spec.parts[0].form.width, 109);
  assert.match(times.reply, /入る直方体は 97 × 60.3 × 40mm/);
  assertFits(buildModel(times.spec, { quality: 'export' }).parts[0].mesh, 2, [97, 60, 40], 'C3 内寸 1.2 倍');
  // 下限: 外寸の下限（幅 40mm・高さ 10mm）に丸め、理由を返す。内寸は指定より広い
  const small = respond('内寸が幅30mm、奥行30mm、高さ5mmのケースを作って', null);
  assert.equal(small.changed, true);
  assert.deepEqual(dims(small.spec), [40, 40, 10]);
  assert.match(small.reply, /幅は 40〜250mm の範囲のため、40mm にしました/);
  assert.match(small.reply, /高さは 10〜250mm の範囲のため、10mm にしました/);
  await inspectDesign(small.spec, 'C3 下限', { outer: [40, 40, 10], fits: [30, 30, 5], cavity: [36, 36, 8] });
  // 上限: 内寸の幅 250mm は外寸の上限 250mm に丸められ、内寸が指定より狭くなることを、実際の内寸とともに返す
  const large = respond('内寸が幅250mm、奥行200mm、高さ245mmのケースを作って', null);
  assert.deepEqual(dims(large.spec), [250, 219, 247]);
  assert.match(large.reply, /幅は 40〜250mm の範囲のため、250mm にしました/);
  assert.match(large.reply, /幅は上限 250mm のため、内寸の幅は約 229.2mm（指定より 20.8mm 狭い）です/);
  await inspectDesign(large.spec, 'C3 上限', { outer: [250, 219, 247], fits: [229.2, 200, 245] });
  // 高さの上限: 内側の深さ 260mm は、高さ 250mm（深さ 248mm）に丸めたと返す
  assert.match(respond('内寸が幅80mm、奥行60mm、高さ260mmのケースを作って', null).reply, /高さは上限 250mm のため、内寸の深さは約 248mm（指定より 12mm 狭い）です/);
});

test('内寸の範囲は節ごと: 「内径」はその直径だけ（旧形式と同じ）、内寸の見出しは同じ文の続く節まで、「外寸」から外寸に戻る', () => {
  const planter = SAMPLES.find((sample) => sample.id === 'spiral').model; // 肉厚 2.4mm、リブの深さ 3mm
  const v2 = respond('内径150mm、高さ120mmにして', planter).spec.parts[0].form;
  assert.deepEqual([v2.width, v2.depth, v2.height], [161, 161, 120], '内径は 150 + 2 × (2.4 + 3) = 160.8 → 161mm。高さは外寸のまま');
  const v1 = respond('内径150mm、高さ120mmにして', defaultSpec('planter')).spec.params;
  assert.deepEqual([v1.diameter, v1.height], [161, 120], '旧形式の解釈器も同じ読み方');
  // 見出しは「。」で終わる
  const sentence = respond('内寸が幅80mm。高さ40mmのケースを作って', null).spec.parts[0].form;
  assert.deepEqual([sentence.width, sentence.height], [91, 40]);
  // 内寸として読んだ項目は前提に書く
  assert.match(respond('内寸の深さ30mm', respond(TASKS[2].prompt, null).spec).reply, /内側の深さは、高さ = 深さ \+ 底厚 2mm として読みました/);
});

test('内寸の前提は、前提の上限（6 件）で切られない', () => {
  const crowded = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。上部を少し絞って、仕切りを追加、持ち手を追加、受け皿を追加、脚の高さを5mmに', null);
  assert.equal(crowded.changed, true, crowded.reply);
  assert.equal(crowded.plan.intent.assumptions.length, 6);
  assert.match(crowded.plan.intent.assumptions[0], /^内寸は中に入る直方体の寸法として読みました/);
  assert.match(crowded.plan.intent.assumptions[2], /全高で入るとは限りません/);
});

test('種類名「ケース」は指示の解釈を変えない: 角ばった鉢カバーへの号数・名指しの指示は main と同じ。ケースから変形しても作り直さない', () => {
  const boxy = structuredClone(SAMPLES.find((sample) => sample.id === 'spiral').model);
  Object.assign(boxy.parts[0].form, { squareness: 1, squarenessTop: 1, organic: 0, leanX: 0, leanY: 0, twist: 0 });
  boxy.parts[0].profile = [{ at: 0, scale: 1 }, { at: 1, scale: 1 }];
  assert.equal(kindOf(boxy), 'case');
  const fitted = respond('6号鉢が入るように', boxy);
  assert.deepEqual(['width', 'depth', 'height'].map((key) => fitted.spec.parts[0].form[key]), [199, 199, 171], '鉢カバーの式（main と同じ）');
  const named = respond('鉢カバーの高さを100mmに', boxy);
  assert.equal(named.plan.start, 'current', '作品を捨てて初期値の鉢カバーを作らない');
  assert.equal(named.spec.parts[0].form.width, 212);
  // 6 号鉢が入るケース: 鉢カバーの式で口の外径を決め、直径 180mm の円柱が空洞に入る
  const pot = respond('6号鉢が入るケースを作って', null);
  assert.equal(kindLabel(pot.spec), 'ケース');
  assert.deepEqual(['width', 'depth', 'height'].map((key) => pot.spec.parts[0].form[key]), [192, 192, 171]);
  const mesh = buildModel(pot.spec, { quality: 'export' }).parts[0].mesh;
  const cylinder = scope((track) => {
    const { Manifold } = kernel();
    const solid = track(toManifold(mesh));
    const b = solid.boundingBox();
    const centre = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, pot.spec.parts[0].form.base + EPS];
    return track(track(track(Manifold.cylinder(160, 90, 90, 256)).translate(centre)).intersect(solid)).volume();
  });
  assert.ok(cylinder < 1e-6, `直径 180mm の鉢（円柱）との重なり ${cylinder.toFixed(4)}mm³`);
  // C3 のケースを絞る・丸める・仕切ると種類名は変わるが、「ケースの〜を」で初期値のケースに作り直さない（内寸から決めた寸法を失わない）
  const c3 = respond(TASKS[2].prompt, null).spec;
  for (const change of ['上部を絞って', '丸く', '2つに仕切って']) {
    const changed = respond(change, c3).spec;
    for (const edit of ['ケースの高さを50mmに', 'ケースの幅を100mmに']) {
      const r = respond(edit, changed);
      assert.equal(r.plan.start, 'current', `${change} → ${edit}`);
      assert.equal(r.spec.parts[0].form.depth, 69, `${change} → ${edit}: 奥行きを保つ`);
    }
  }
  // 作成の語があれば、いまの作品があってもケースを作る
  assert.equal(respond('ケースを作って', boxy).plan.start, 'case');
});

test('ケースの原型: どの項目を上下限まで動かしても、正しいメッシュか理由つきの拒否になる', () => {
  const base = structuredClone(getArchetype('case').model);
  let rejected = 0;
  for (const field of FORM_FIELDS) {
    const values = isChoice(field) ? field.options.map((option) => option.id) : [field.min, field.max];
    for (const value of values) {
      const model = setAt(base, `body.form.${field.key}`, value);
      assert.equal(validateModel(model).ok, true, `${field.key}=${value}`);
      const problem = checkModel(model);
      if (problem !== null) { assert.match(problem, /./); rejected += 1; continue; }
      for (const part of buildModel(model, { quality: 'export' }).parts) {
        const m = inspectMesh(part.mesh);
        assert.equal(m.valid, true, `${field.key}=${value}: 閉じた正しいメッシュ`);
        assert.equal(m.degenerate, 0, `${field.key}=${value}`);
      }
    }
  }
  assert.ok(rejected > 0, '成立しない組み合わせ（底厚 8mm・高さ 10mm など）は黙って通さず拒否する');
});

test('固定課題 C4（スタンド）: 器の語彙では作れないので、近い形で代用せず、何も作らずに理由を返す', () => {
  for (const prompt of ['スマホスタンドを作って', 'タブレットを立てかけるスタンドを作って。幅120mm', 'スマホケースを作って']) {
    const result = respond(prompt, null);
    assert.equal(result.changed, false, prompt);
    assert.equal(result.spec, null, `${prompt}: 鉢カバーなどの別の物を作らない`);
    assert.match(result.reply, /作れないため、作成していません/, prompt);
  }
  // いまの設計がある状態で「作って」と言われても、作り直さず、形を変えない
  const tray = respond(TASKS[1].prompt, null).spec;
  const kept = respond('スマホスタンドを作って', tray);
  assert.equal(kept.changed, false);
  assert.equal(kept.spec, tray);
  assert.match(kept.reply, /形は変えていません/);
  // いまの設計への指示に混ざったときは、未対応として返し、ほかの変更だけを適用する
  const mixed = respond('高さを30mmに。スタンドを付けて', tray);
  assert.equal(mixed.changed, true);
  assert.equal(mixed.spec.parts[0].form.height, 30);
  assert.match(mixed.reply, /未対応のため反映していません: スタンド/);
  // 作れる物の名前があるときは、それを作り、スタンドは未対応として返す（修飾だけの「スタンド」で断らない。main と同じ形）
  for (const [prompt, kind] of [['立てかけられるトレーを作って', 'トレー'], ['スタンドライトの下に置くトレー', 'トレー'], ['鉢カバーを作って。ブックスタンド風', '鉢カバー'], ['デスク収納。スタンド付き', 'デスク収納']]) {
    const r = respond(prompt, null);
    assert.equal(r.changed, true, `${prompt}: ${r.reply}`);
    assert.equal(kindLabel(r.spec), kind, prompt);
  }
  assert.match(respond('デスク収納。スタンド付き', null).reply, /未対応のため反映していません: スタンド/);
  // 名前が無く、スタンドを物として名指ししたときは断る。置き場所としての「スタンドに」は断らない
  assert.equal(respond('スマホスタンド', null).changed, false);
  assert.equal(respond('iPhoneケース', null).changed, false);
  assert.equal(respond('スタンドに置くので高さを100mmに', null).spec.params.height, 100);
  // スタンドが主語なら、作れる物の名前があっても断る
  assert.equal(respond('トレー付きのスタンドを作って', null).changed, false);
  // 「ペンスタンド」「ペン立て」は器で表せる収納として扱う（スタンドとして断らない）
  for (const prompt of ['ペンスタンドを作って', 'ペン立てを作って']) assert.equal(kindLabel(respond(prompt, null).spec), 'デスク収納', prompt);
  // 断るときのプランは「何も変えない」形で、適用しても設計は変わらない
  const { plan, refused } = planFromPrompt('スマホスタンドを作って', tray, ARCHETYPE_MODELS);
  assert.match(refused, /スタンド/);
  assert.deepEqual([plan.start, plan.changes], ['current', []]);
});

test('ケースの原型: AI 向けのスキーマ・語彙の説明・プランの検証が同じ定義（ARCHETYPES）から導かれる', () => {
  assert.ok(planSchema().properties.start.enum.includes('case'));
  const vocabulary = planVocabulary();
  assert.match(vocabulary, /case=ケース（蓋なしの箱形ケース。/);
  assert.match(vocabulary, /内寸（中に入れる直方体の寸法）を指定されたら外寸に直して set/);
  assert.match(vocabulary, /2\^\(1\/n\)/);
  const plan = { start: 'case', changes: [{ op: 'set', path: 'body.form.width', value: 120 }], intent: { summary: 'ケース', assumptions: [] } };
  assert.equal(validatePlan(plan), null);
  const applied = applyPlan(null, plan);
  assert.equal(applied.ok, true);
  assert.equal(applied.created, true);
  assert.deepEqual(applied.spec, { ...getArchetype('case').model, parts: [{ ...getArchetype('case').model.parts[0], form: { ...getArchetype('case').model.parts[0].form, width: 120 } }] });
  assert.equal(kindOf(applied.spec), 'case');
});

// 既存の保存データ（version 2）の互換: 語彙を足した後も、サンプル作品はそのまま読めて同じ形になる。
// 値は main c3ae8ae で実測した書き出し用メッシュ（部品ごと）の三角形の数・体積（mm³、整数に丸め）・外寸（0.01mm）。
const SAMPLE_SHAPES = {
  spiral: [[89152, 350920, [211.93, 211.93, 186]]],
  organic: [[76416, 154369, [121.28, 106.74, 214]]],
  ridge: [[22300, 358492, [172, 170.25, 158]]],
  pebble: [[13056, 75904, [192.02, 132.01, 24]]],
  modular: [[2114, 163011, [223.99, 112, 58]]],
  duo: [[75456, 169880, [152, 152, 138]], [9600, 33962, [127.66, 127.66, 16]]],
};

test('既存の version 2 の保存データ: サンプル 6 作品は厳格な検証を通り、語彙の追加前と同じ形・同じ種類名になる', () => {
  const measured = Object.fromEntries(SAMPLES.map(({ id, model }) => [id, buildModel(model, { quality: 'export' }).parts.map((part) => {
    const m = inspectMesh(part.mesh);
    return [m.triangles, Math.round(m.volume), m.dimensions.map((d) => Number(d.toFixed(2)))];
  })]));
  if (process.env.FORM_TEST_VERBOSE) console.log(JSON.stringify(measured));
  for (const { id, model } of SAMPLES) assert.deepEqual(validateModel(model), { ok: true, spec: model }, id);
  assert.deepEqual(measured, SAMPLE_SHAPES);
  // 種類名（kindOf）は既存のサンプル・原型・旧形式からの変換で変わらない（ケースの判定は新しい原型だけに当たる）
  assert.deepEqual(SAMPLES.map(({ model }) => kindOf(model)), ['planter', 'vase', 'pot', 'tray', 'organizer', 'pot-set']);
  assert.deepEqual(ARCHETYPES.map(({ id, model }) => [id, kindOf(model)]), [
    ['planter', 'planter'], ['pot', 'pot'], ['vase', 'vase'], ['tray', 'tray'], ['organizer', 'organizer'], ['pot-set', 'pot-set'], ['case', 'case'],
  ]);
  for (const type of Object.keys(SHAPES)) {
    for (const spec of [defaultSpec(type), ...SHAPES[type].presets.map((preset) => ({ ...defaultSpec(type), params: { ...defaultSpec(type).params, ...preset.params } }))]) {
      assert.notEqual(kindOf(upgradeSpec(spec)), 'case', `旧形式 ${type} の変換はケースにならない`);
    }
  }
});
