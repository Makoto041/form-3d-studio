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
async function inspectDesign(spec, label, { outer, inner = null, compartments = null }) {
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
  if (inner) {
    [cavity] = cavities(design.parts[0].mesh, outer[2]);
    near(cavity.dims, inner, `${label}: 内寸（空洞の実測）`);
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
    target: { outer: [84, 64, 42], inner: [80, 60, 40] },
    edit: { prompt: '内寸の幅を100mmに', target: { outer: [104, 64, 42], inner: [100, 60, 40] }, changed: ['body.form.width'] },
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

test('固定課題 C3（ケース）: 内寸の指定は肉厚・底厚・模様の溝を足して外寸に直し、上下限では理由を返す', async () => {
  // 肉厚を同じ指示で変えたときは、変えた後の肉厚で外寸を決める（指示の順序によらない）
  const thick = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。肉厚3mm、底厚4mm', null).spec;
  assert.deepEqual(['width', 'depth', 'height', 'wall', 'base'].map((key) => thick.parts[0].form[key]), [86, 66, 44, 3, 4]);
  await inspectDesign(thick, 'C3 肉厚 3mm', { outer: [86, 66, 44], inner: [80, 60, 40] });
  // 刻み（1mm）へは切り上げ、内寸が指定より狭くならない（肉厚 2.2mm: 80 + 4.4 = 84.4 → 85mm。実測の内寸 80.6mm）
  const odd = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。肉厚2.2mm', null).spec;
  assert.deepEqual(['width', 'depth', 'height'].map((key) => odd.parts[0].form[key]), [85, 65, 42]);
  await inspectDesign(odd, 'C3 肉厚 2.2mm', { outer: [85, 65, 42], inner: [80.6, 60.6, 40] });
  // 模様があるときは溝の深さも両側に足す（中に入れる物が通る寸法）。フルートの初期値は深さ 2.4mm: 80 + 2 × (2 + 2.4) = 88.8 → 89mm
  const fluted = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。フルート模様', null);
  assert.deepEqual(['width', 'depth', 'height'].map((key) => fluted.spec.parts[0].form[key]), [89, 69, 42]);
  assert.match(fluted.reply, /内寸 \+ \(肉厚 2mm \+ 模様の深さ 2.4mm\) × 2/);
  // 範囲外の肉厚（上限 6mm）は、丸めた後の値で足す
  const clamped = respond('内寸が幅80mm、奥行60mm、高さ40mmのケースを作って。肉厚10mm', null).spec;
  assert.deepEqual(['width', 'depth', 'wall'].map((key) => clamped.parts[0].form[key]), [92, 72, 6]);
  // 外寸と書かれた指示は読み替えない
  const outer = respond('外寸が幅80mm、奥行60mm、高さ40mmのケースを作って', null).spec;
  assert.deepEqual(['width', 'depth', 'height'].map((key) => outer.parts[0].form[key]), [80, 60, 40]);
  // 差分の指示（10mm 大きく）は内外で同じ量
  const wider = respond('内寸の幅を10mm大きく', respond(TASKS[2].prompt, null).spec).spec;
  assert.equal(wider.parts[0].form.width, 94);
  // 下限: 内寸 30mm → 外寸 34mm は幅の下限 40mm に丸め、理由を返す。実測の内寸は 36mm（指定より広い）
  const small = respond('内寸が幅30mm、奥行30mm、高さ5mmのケースを作って', null);
  assert.equal(small.changed, true);
  assert.deepEqual(['width', 'depth', 'height'].map((key) => small.spec.parts[0].form[key]), [40, 40, 10]);
  assert.match(small.reply, /幅は 40〜250mm の範囲のため、40mm にしました/);
  assert.match(small.reply, /高さは 10〜250mm の範囲のため、10mm にしました/);
  await inspectDesign(small.spec, 'C3 下限', { outer: [40, 40, 10], inner: [36, 36, 8] });
  // 上限: 内寸 250mm → 外寸 254mm は上限 250mm に丸める。造形範囲（256 × 256 × 260mm）に収まる
  const large = respond('内寸が幅250mm、奥行200mm、高さ245mmのケースを作って', null);
  assert.deepEqual(['width', 'depth', 'height'].map((key) => large.spec.parts[0].form[key]), [250, 204, 247]);
  assert.match(large.reply, /幅は 40〜250mm の範囲のため、250mm にしました/);
  await inspectDesign(large.spec, 'C3 上限', { outer: [250, 204, 247], inner: [246, 200, 245] });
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
  assert.match(vocabulary, /内寸（内側の寸法・内径）を指定されたら外寸に直して set/);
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
