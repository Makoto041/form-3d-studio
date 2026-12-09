// 設計モデル（version 2）の検証・形状生成・品質レポート。外部通信なし（カーネルは同梱の WASM）。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadKernel } from '../shared/kernel.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { ModelError, buildModel, needsKernel } from '../shared/model/build.js';
import { modelReport, MODEL_UNVERIFIED } from '../shared/model/report.js';
import { ARCHETYPES, SAMPLES, getSample } from '../shared/model/samples.js';
import { FEATURES, FEATURE_KINDS, FORM_FIELDS, SURFACE_FIELDS, SURFACE_KINDS, fieldAt, getAt, isChoice, setAt } from '../shared/model/schema.js';
import { profileCurve } from '../shared/model/shape.js';
import { checkModel, normalizeModel, validateModel } from '../shared/model/validate.js';
import { buildDesign, checkDesign, kindLabel, reportDesign, validateDesign } from '../shared/design.js';
import { DEFAULT_PRINTER } from '../shared/quality.js';
import { defaultSpec } from '../shared/spec.js';

before(() => loadKernel());

const sample = (id) => structuredClone(getSample(id).model);
const digest = (mesh) => createHash('sha256').update(JSON.stringify(mesh)).digest('hex');
const sound = (mesh, label) => {
  const m = inspectMesh(mesh);
  assert.equal(m.valid, true, `${label}: 閉じた正しいメッシュ`);
  assert.equal(m.invalidEdges, 0, label);
  assert.equal(m.degenerate, 0, label);
  assert.ok(m.volume > 0, label);
  return m;
};

test('サンプル 6 作品: 検証を通り、表示用・出力用とも閉じたメッシュになり、結果は決定論的', () => {
  assert.deepEqual(SAMPLES.map((s) => s.id), ['spiral', 'organic', 'ridge', 'pebble', 'modular', 'duo']);
  for (const { id, model } of SAMPLES) {
    assert.deepEqual(validateModel(model), { ok: true, spec: model }, id);
    assert.equal(checkModel(model), null, id);
    const preview = buildModel(model, { quality: 'preview' });
    const again = buildModel(structuredClone(model), { quality: 'preview' });
    for (const [i, part] of preview.parts.entries()) {
      sound(part.mesh, `${id}/${part.id} preview`);
      assert.equal(digest(part.mesh), digest(again.parts[i].mesh), `${id}: 同じ設計から同じメッシュ`);
    }
    const full = buildModel(model, { quality: 'export', measure: true });
    for (const part of full.parts) {
      const m = sound(part.mesh, `${id}/${part.id} export`);
      const design = model.parts.find((p) => p.id === part.id);
      // 外寸は設計値を超えない（模様は削る方向にしか働かない）。受け皿は相手から決まるので除く。
      if (!design.fit) {
        const lean = [Math.abs(design.form.leanX), Math.abs(design.form.leanY)];
        assert.ok(m.dimensions[0] <= design.form.width * 1.3 + lean[0] + 0.01 && m.dimensions[1] <= design.form.depth * 1.3 + lean[1] + 0.01, `${id}: 外寸`);
      }
      assert.ok(Math.abs(m.dimensions[2] - design.form.height) < 0.01, `${id}: 高さ ${m.dimensions[2]}`);
      assert.ok(Math.abs(part.bounds.min[2]) < 1e-6, `${id}: 底が z = 0`);
      assert.equal(part.metrics.components, 1, `${id}: ひとつながり`);
      // 実測の最小肉厚が、設計上もっとも薄い要素の 9 割を下回らない
      const nominal = Math.min(design.form.wall, design.form.base, design.features.dividers?.thickness ?? Infinity);
      assert.ok(part.metrics.wall.min >= nominal * 0.9, `${id}/${part.id}: 最小肉厚 ${part.metrics.wall.min} / 設計 ${nominal}`);
      assert.ok(part.metrics.wall.samples > 500, id);
    }
  }
});

test('サンプル 6 作品: 色や寸法の違いではなく、断面・輪郭・模様・加工・部品構成が互いに異なる', () => {
  const signature = ({ model }) => {
    const body = model.parts[0];
    return JSON.stringify({
      section: [body.form.squareness > 0.5 ? 'box' : body.form.squareness > 0 ? 'soft' : 'round', body.form.organic > 0, body.form.leanX !== 0 || body.form.leanY !== 0],
      profile: body.profile.length,
      surface: body.surface.kind,
      features: Object.keys(body.features).sort(),
      parts: model.parts.map((part) => part.role),
    });
  };
  const signatures = SAMPLES.map(signature);
  assert.equal(new Set(signatures).size, SAMPLES.length, signatures.join('\n'));
  assert.deepEqual(SAMPLES.map(({ model }) => kindLabel(model)), ['鉢カバー', '花瓶', '植木鉢', 'トレー', 'デスク収納', '鉢と受け皿']);
  // 出発点の原型もすべて成立する
  for (const archetype of ARCHETYPES) assert.equal(checkModel(archetype.model), null, archetype.id);
});

test('加工: 排水穴は貫通し、仕切りは 1 つの立体に溶け込み、持ち手は縁を切り欠く', () => {
  const ridge = buildModel(sample('ridge'), { measure: true }).parts[0];
  assert.equal(ridge.metrics.genus, 5, '5 個の貫通穴');
  const closed = sample('ridge');
  delete closed.parts[0].features.drain;
  const plain = buildModel(closed, { measure: true }).parts[0];
  assert.equal(plain.metrics.genus, 0);
  assert.ok(plain.metrics.volume > ridge.metrics.volume, '穴のぶん体積が減る');

  const modular = sample('modular');
  const withAll = buildModel(modular, { measure: true }).parts[0];
  assert.equal(withAll.metrics.components, 1);
  const noDividers = structuredClone(modular);
  delete noDividers.parts[0].features.dividers;
  const noGrips = structuredClone(modular);
  delete noGrips.parts[0].features.grips;
  assert.ok(buildModel(noDividers, { measure: true }).parts[0].metrics.volume < withAll.metrics.volume, '仕切りのぶん体積が増える');
  assert.ok(buildModel(noGrips, { measure: true }).parts[0].metrics.volume > withAll.metrics.volume, '切り欠きのぶん体積が減る');

  assert.equal(needsKernel(sample('spiral')), false, '加工のない形はカーネルなしで表示できる');
  assert.equal(needsKernel(modular), true);
});

test('嵌合: 受け皿は本体の足元から決まり、実測のすき間が指定値に合う。重なりはない', () => {
  for (const clearance of [0.6, 2, 4]) {
    const duo = sample('duo');
    duo.parts[1].fit.clearance = clearance;
    const built = buildModel(duo, { measure: true });
    const [fit] = built.fits;
    assert.equal(fit.requested, clearance);
    assert.ok(Math.abs(fit.gap - clearance) < 0.15, `すき間 ${fit.gap} / 指定 ${clearance}`);
    assert.ok(fit.interference < 0.5, `重なり ${fit.interference} mm³`);
  }
  // 本体を変えると受け皿も追従する（受け皿の幅は自分では持たない）
  const small = sample('duo');
  small.parts[0].form.width = small.parts[0].form.depth = 110;
  const a = buildModel(sample('duo')).parts[1].bounds;
  const b = buildModel(small).parts[1].bounds;
  assert.ok(b.max[0] - b.min[0] < a.max[0] - a.min[0] - 20);
  // 組み立て姿勢では本体が受け皿の床に載り、造形姿勢では両方の底が z = 0 で、重ならずに並ぶ
  const built = buildModel(sample('duo'));
  assert.deepEqual(built.parts.map((part) => part.assembled[2]), [sample('duo').parts[1].form.base, 0]);
  // 造形姿勢: 部品を包む円どうしが離れている（重ならない）。丸い 2 部品は斜めに並べて 256mm 角に収める
  const circles = built.parts.map((part) => {
    const c = [(part.bounds.min[0] + part.bounds.max[0]) / 2, (part.bounds.min[1] + part.bounds.max[1]) / 2];
    return { x: c[0] + part.plate[0], y: c[1] + part.plate[1], r: Math.max(...part.mesh.v.map(([x, y]) => Math.hypot(x - c[0], y - c[1]))) };
  });
  assert.ok(Math.hypot(circles[0].x - circles[1].x, circles[0].y - circles[1].y) >= circles[0].r + circles[1].r + 5, 'プレート上で重ならない');
  const plate = inspectMesh(buildDesign(sample('duo'), 'preview').plate).dimensions;
  assert.ok(plate[0] <= 256 && plate[1] <= 256, `プレート ${plate}`);
  const preview = buildModel(sample('duo'), { quality: 'preview' });
  assert.ok(Math.abs(inspectMesh(buildDesign(sample('duo'), 'preview').plate).volume - preview.parts.reduce((sum, part) => sum + inspectMesh(part.mesh).volume, 0)) < 1);
  const design = buildDesign(sample('duo'), 'preview');
  assert.equal(design.parts.length, 2);
  assert.equal(inspectMesh(design.plate).triangles, design.parts.reduce((sum, part) => sum + inspectMesh(part.mesh).triangles, 0));
});

test('項目の上下限: どの値を端まで動かしても、正しいメッシュか、理由つきの拒否のどちらかになる', () => {
  let rejected = 0;
  let probes = 0;
  const reasons = new Set();
  const probe = (model, label) => {
    assert.equal(validateModel(model).ok, true, label);
    // checkModel は表示用の解像度で実際に組み立て、メッシュを検査する。ModelError 以外の例外はここで投げられ、テストが落ちる。
    const problem = checkModel(model);
    if (problem !== null) { assert.match(problem, /./, label); rejected += 1; reasons.add(problem); return; }
    // 出力用の解像度は時間がかかるので、数件に 1 件だけ確かめる。
    if (probes++ % 9 === 0) for (const part of buildModel(model, { quality: 'export' }).parts) sound(part.mesh, label);
  };
  for (const id of ['organic', 'modular', 'duo']) {
    const base = sample(id);
    for (const field of FORM_FIELDS) {
      if (isChoice(field)) { for (const option of field.options) probe(setAt(base, `body.form.${field.key}`, option.id), `${id} ${field.key}=${option.id}`); continue; }
      for (const value of [field.min, field.max]) probe(setAt(base, `body.form.${field.key}`, value), `${id} ${field.key}=${value}`);
    }
    for (const kind of FEATURE_KINDS) {
      const withFeature = structuredClone(base);
      withFeature.parts[0].features[kind] ??= { ...FEATURES[kind].defaults };
      for (const field of FEATURES[kind].fields) for (const value of [field.min, field.max]) probe(setAt(withFeature, `body.features.${kind}.${field.key}`, value), `${id} ${kind}.${field.key}=${value}`);
    }
  }
  const base = sample('spiral');
  for (const kind of SURFACE_KINDS) {
    for (const field of SURFACE_FIELDS.filter((f) => !isChoice(f))) {
      for (const value of [field.min, field.max]) {
        const model = setAt(setAt(base, 'body.surface.kind', kind.id), `body.surface.${field.key}`, value);
        probe(model, `${kind.id} ${field.key}=${value}`);
      }
    }
  }
  // 輪郭の端（最も細い・最も太い）と急な変化
  for (const profile of [[{ at: 0, scale: 0.3 }, { at: 1, scale: 1.3 }], [{ at: 0, scale: 1.3 }, { at: 0.5, scale: 0.3 }, { at: 1, scale: 1.3 }], [{ at: 0, scale: 1 }, { at: 0.05, scale: 0.3 }, { at: 0.1, scale: 1.3 }, { at: 0.15, scale: 0.3 }, { at: 0.2, scale: 1.3 }, { at: 1, scale: 0.3 }]]) {
    const model = sample('organic');
    model.parts[0].profile = profile;
    probe(model, `profile ${JSON.stringify(profile)}`);
  }
  assert.ok(rejected > 0, '成立しない組み合わせは、黙って壊れた形を返さずに拒否している');
  if (process.env.FORM_TEST_VERBOSE) console.log({ probes, rejected, reasons: [...reasons] });
});

test('寸法: 幅・奥行き・高さは、最も太い断面の実寸になる（輪郭の倍率やゆらぎがあっても）', () => {
  const size = (model, quality) => {
    const { min, max } = buildModel(model, { quality }).parts[0].bounds;
    return max.map((value, k) => value - min[k]);
  };
  const vase = () => structuredClone(ARCHETYPES.find((archetype) => archetype.id === 'vase').model);
  // 模様・ひねり・傾きのない形: 外形は指定どおり（曲面を多角形で近似するぶんの誤差だけ）
  const plain = [
    ['輪郭が 1 を超える倍率を含む', (form, part) => { part.profile = [{ at: 0, scale: 0.7 }, { at: 0.4, scale: 1.3 }, { at: 1, scale: 0.9 }]; }],
    ['輪郭がどこも 1 に届かない', (form, part) => { part.profile = [{ at: 0, scale: 0.4 }, { at: 1, scale: 0.6 }]; }],
    ['ゆらぎ', (form) => Object.assign(form, { organic: 0.3, seed: 5 })],
    ['楕円のゆらぎ', (form) => Object.assign(form, { width: 180, depth: 90, organic: 0.22, seed: 41 })],
    ['角ばった断面', (form) => Object.assign(form, { width: 150, depth: 110, squareness: 0.9, squarenessTop: 0.3 })],
    ['円のひねり', (form) => Object.assign(form, { twist: 120 })],
    ['すべて', (form, part) => { Object.assign(form, { width: 140, depth: 96, organic: 0.2, seed: 7, squareness: 0.4 }); part.profile = [{ at: 0, scale: 0.6 }, { at: 0.3, scale: 1.2 }, { at: 0.7, scale: 0.5 }, { at: 1, scale: 0.8 }]; }],
  ];
  for (const [label, change] of plain) {
    const model = vase();
    change(model.parts[0].form, model.parts[0]);
    assert.equal(validateModel(model).ok, true, label);
    const { width, depth, height } = model.parts[0].form;
    for (const quality of ['preview', 'export']) {
      const [x, y, z] = size(model, quality);
      const tolerance = quality === 'preview' ? 0.15 : 0.08;
      assert.ok(Math.abs(x - width) < tolerance && Math.abs(y - depth) < tolerance, `${label}（${quality}）: 指定 ${width} × ${depth}、実寸 ${x.toFixed(3)} × ${y.toFixed(3)}`);
      assert.ok(Math.abs(z - height) < 1e-9, label);
    }
  }
  // 傾きは口の中心を動かす量。外形が占める範囲は、そのぶんだけ広がる（それ以上には広がらない）
  const leaning = vase();
  Object.assign(leaning.parts[0].form, { leanX: 30, leanY: -18 });
  const [lx, ly] = size(leaning, 'export');
  assert.ok(lx >= 120 - 0.08 && lx <= 150 + 0.08 && ly >= 120 - 0.08 && ly <= 138 + 0.08, `傾き: ${lx.toFixed(3)} × ${ly.toFixed(3)}`);
  // 楕円をひねると、占める範囲は長いほうの寸法まで広がりうる（断面そのものは指定どおり）
  const twisted = vase();
  Object.assign(twisted.parts[0].form, { width: 180, depth: 90, twist: 75 });
  twisted.parts[0].profile = [{ at: 0, scale: 1 }, { at: 1, scale: 1 }];
  const [tx, ty] = size(twisted, 'export');
  assert.ok(Math.abs(tx - 180) < 0.08 && ty > 90 && ty < 180, `ひねり: ${tx.toFixed(3)} × ${ty.toFixed(3)}`);
  // 模様は内側へ彫るだけ: 指定した寸法を超えず、足りないのは彫りの深さまで
  for (const { id, model } of SAMPLES.filter((entry) => entry.id !== 'organic')) {
    const { width, depth, height } = model.parts[0].form;
    const carved = model.parts[0].surface.kind === 'none' ? 0 : model.parts[0].surface.depth;
    const [x, y, z] = size(model, 'export');
    assert.ok(x <= width + 0.08 && y <= depth + 0.08, `${id}: 指定を超えない（${x.toFixed(3)} × ${y.toFixed(3)}）`);
    assert.ok(x >= width - 2 * carved - 0.08 && y >= depth - 2 * carved - 0.08, `${id}: 指定 ${width} × ${depth}、実寸 ${x.toFixed(3)} × ${y.toFixed(3)}`);
    assert.ok(Math.abs(z - height) < 1e-9, id);
  }
  // 大きさを変える操作（幅・奥行き・高さ・傾きを同じ比率で変える）は、実寸をその比率で変える
  const organic = sample('organic');
  const before = size(organic, 'export');
  for (const key of ['width', 'depth', 'height', 'leanX', 'leanY']) organic.parts[0].form[key] *= 0.5;
  const after = size(organic, 'export');
  for (const k of [0, 1, 2]) assert.ok(Math.abs(after[k] / before[k] - 0.5) < 0.002, `軸 ${k}: ${after[k] / before[k]}`);
});

test('成立しない設計は ModelError で理由を返す（壊れたメッシュを返さない）', () => {
  const cases = [
    [setAt(setAt(sample('spiral'), 'body.form.chamfer', 6), 'body.form.base', 2), /面取り/],
    [setAt(setAt(sample('pebble'), 'body.form.height', 10), 'body.form.base', 8), /底厚/],
    [setAt(setAt(sample('organic'), 'body.form.width', 40), 'body.form.wall', 6), /./],
  ];
  for (const [model, pattern] of cases) {
    assert.equal(validateModel(model).ok, true);
    assert.throws(() => buildModel(model, { quality: 'preview' }), (error) => error instanceof ModelError && pattern.test(error.message));
    assert.match(checkModel(model), pattern);
    assert.match(checkDesign(model), pattern);
  }
});

test('validateModel: 構造・型・範囲を厳格に確かめ、値を補正しない', () => {
  const ok = sample('duo');
  const bad = (mutate, path) => {
    const model = structuredClone(ok);
    mutate(model);
    const result = validateModel(model);
    assert.equal(result.ok, false, path);
    assert.ok(result.errors.some((error) => error.path.startsWith(path)), `${path}: ${JSON.stringify(result.errors)}`);
  };
  bad((m) => { m.version = 1; }, 'version');
  bad((m) => { m.extra = 1; }, 'extra');
  bad((m) => { m.name = ''; }, 'name');
  bad((m) => { m.color = '#FFF'; }, 'color');
  bad((m) => { m.material = 'GOLD'; }, 'material');
  bad((m) => { m.parts = []; }, 'parts');
  bad((m) => { m.parts.push(structuredClone(m.parts[1]), structuredClone(m.parts[1])); }, 'parts');
  bad((m) => { m.parts[0].form.width = 251; }, 'parts.0.form.width');
  bad((m) => { m.parts[0].form.width = '150'; }, 'parts.0.form.width');
  bad((m) => { m.parts[0].form.seed = 1.5; }, 'parts.0.form.seed');
  bad((m) => { m.parts[0].form.code = 'x'; }, 'parts.0.form.code');
  bad((m) => { delete m.parts[0].form.height; }, 'parts.0.form.height');
  bad((m) => { m.parts[0].surface.kind = 'engraving'; }, 'parts.0.surface.kind');
  bad((m) => { m.parts[0].features.lid = {}; }, 'parts.0.features.lid');
  bad((m) => { m.parts[0].features.drain.count = 10; }, 'parts.0.features.drain.count');
  bad((m) => { m.parts[0].profile = [{ at: 0, scale: 1 }]; }, 'parts.0.profile');
  bad((m) => { m.parts[0].profile[0].at = 0.1; }, 'parts.0.profile');
  bad((m) => { m.parts[0].profile = [{ at: 0, scale: 1 }, { at: 0.5, scale: 1 }, { at: 0.52, scale: 1 }, { at: 1, scale: 1 }]; }, 'parts.0.profile.2.at');
  bad((m) => { m.parts[1].id = 'body'; }, 'parts');
  bad((m) => { m.parts[1].fit.to = 'lid'; }, 'parts.1.fit.to');
  bad((m) => { m.parts[1].fit.to = 'saucer'; }, 'parts.1.fit.to');
  bad((m) => { m.parts[1].fit.clearance = 0; }, 'parts.1.fit.clearance');
  bad((m) => { m.parts[0].fit = { to: 'saucer', clearance: 2 }; }, 'parts');
  bad((m) => { m.parts[0].role = 'lid'; }, 'parts.0.role');
  bad((m) => { m.parts[0].id = '__proto__'; }, 'parts.0.id');
  assert.equal(validateModel(null).ok, false);
  assert.equal(validateModel(JSON.parse('{"__proto__": {"version": 2}}')).ok, false);
  // 旧形式と新形式は version で振り分ける（どちらも同じ入口で検証できる）
  assert.equal(validateDesign(defaultSpec('tray')).ok, true);
  assert.equal(validateDesign(ok).ok, true);
  assert.equal(validateDesign({ ...ok, version: 3 }).ok, false);
});

test('normalizeModel: 数値は範囲と刻みに丸めて理由を残し、構造の誤りは拒否する', () => {
  const model = sample('spiral');
  model.parts[0].form.width = 999;
  model.parts[0].form.wall = 2.47;
  model.parts[0].profile = [{ at: 0.2, scale: 2 }, { at: 0.21, scale: 0.9 }, { at: 0.9, scale: 1 }];
  const result = normalizeModel(model);
  assert.equal(result.ok, true);
  assert.equal(result.spec.parts[0].form.width, 250);
  assert.equal(result.spec.parts[0].form.wall, 2.4);
  assert.deepEqual(result.spec.parts[0].profile.map((p) => p.at), [0, 0.21, 1]);
  assert.equal(result.spec.parts[0].profile[0].scale, 1.3);
  assert.ok(result.notes.some((note) => /幅を 999mm から 250mm に調整/.test(note)));
  assert.equal(validateModel(result.spec).ok, true);
  assert.equal(normalizeModel({ ...sample('spiral'), parts: 'none' }).ok, false);
  const typed = sample('spiral');
  typed.parts[0].surface.kind = 'engraving';
  assert.equal(normalizeModel(typed).ok, false);
});

test('項目の住所: fieldAt / getAt / setAt は定義済みの項目だけを指す', () => {
  const model = sample('duo');
  assert.equal(fieldAt(model, 'body.form.height').label, '高さ');
  assert.equal(fieldAt(model, 'body.profile.1.scale').label, '太さ');
  assert.equal(fieldAt(model, 'body.features.drain.count').label, '穴の数');
  assert.equal(fieldAt(model, 'saucer.fit.clearance').label, 'すき間');
  for (const path of ['body.form.volume', 'body.form.height.x', 'lid.form.height', 'body.profile.9.scale', 'body.features.dividers.columns', 'body.features.__proto__.x', 'body.features.constructor.name', 'body.fit.clearance', 'body', '']) {
    assert.equal(fieldAt(model, path), null, path);
  }
  assert.equal(getAt(model, 'body.form.height'), 138);
  const next = setAt(model, 'body.form.height', 120);
  assert.equal(next.parts[0].form.height, 120);
  assert.equal(model.parts[0].form.height, 138, '元のモデルは変更しない');
});

test('輪郭曲線: 制御点を通り、行き過ぎない（単調補間）', () => {
  const curve = profileCurve([{ at: 0, scale: 0.6 }, { at: 0.3, scale: 1 }, { at: 0.7, scale: 0.6 }, { at: 1, scale: 0.75 }]);
  for (const [at, scale] of [[0, 0.6], [0.3, 1], [0.7, 0.6], [1, 0.75]]) assert.ok(Math.abs(curve(at) - scale) < 1e-9);
  for (let t = 0; t <= 1; t += 0.01) assert.ok(curve(t) >= 0.6 - 1e-9 && curve(t) <= 1 + 1e-9, `t=${t}: ${curve(t)}`);
  assert.equal(curve(-1), 0.6);
  assert.equal(curve(2), 0.75);
});

test('品質レポート: 実測・推定・未検証を区別し、造形範囲と肉厚を実際のメッシュで判定する', () => {
  const duo = sample('duo');
  const report = modelReport(duo, DEFAULT_PRINTER);
  assert.equal(report.exportable, true);
  assert.ok(report.checks.every((check) => ['measured', 'estimated'].includes(check.basis) && ['ok', 'warn', 'error'].includes(check.level)));
  assert.deepEqual(report.checks.map((check) => check.id), ['closed', 'degenerate', 'volume', 'solid', 'build', 'wall', 'overhang', 'bed', 'fit-saucer']);
  assert.equal(report.checks.find((check) => check.id === 'bed').basis, 'estimated');
  assert.match(report.checks.find((check) => check.id === 'fit-saucer').detail, /最短距離は \d(\.\d+)?mm（指定 2mm）/);
  assert.match(report.checks.find((check) => check.id === 'wall').detail, /標本調査のため/);
  assert.equal(report.metrics.parts.length, 2);
  assert.ok(report.metrics.minWall >= 1.9 && report.metrics.minWall <= 2.4, `最小肉厚 ${report.metrics.minWall}`);
  assert.equal(report.level, 'ok');
  assert.ok(report.estimates.some((line) => /上限/.test(line)));
  for (const item of MODEL_UNVERIFIED) assert.ok(report.unverified.includes(item));
  assert.ok(report.unverified.some((item) => /水密性/.test(item)));
  assert.ok(report.unverified.some((item) => /嵌合の実寸/.test(item)), '部品を合わせる設計では、実寸の嵌合が未検証であることを示す');
  assert.match(report.disclaimer, /保証/);

  // 造形範囲を超える設計は出力不可（小さなプリンターを設定した場合）
  const small = modelReport(duo, { name: 'small', build: [120, 120, 120], nozzle: 0.4 });
  assert.equal(small.exportable, false);
  assert.equal(small.checks.find((check) => check.id === 'build').level, 'error');
  // 部品ごとには収まるが 1 枚に並べると収まらない場合は、警告にとどめる
  const tight = modelReport(duo, { name: 'tight', build: [200, 200, 150], nozzle: 0.4 });
  assert.equal(tight.exportable, true);
  assert.equal(tight.checks.find((check) => check.id === 'build').level, 'warn');
  // 薄い壁はノズル径から判定する: 2 周分に足りなければ注意、1 本分に足りなければ問題（書き出しを止める）
  const thin = modelReport(setAt(sample('pebble'), 'body.form.wall', 1.2), { ...DEFAULT_PRINTER, nozzle: 0.8 });
  assert.equal(thin.checks.find((check) => check.id === 'wall').level, 'warn');
  assert.equal(thin.exportable, true);
  const tooThin = modelReport(setAt(sample('pebble'), 'body.form.wall', 1.2), { ...DEFAULT_PRINTER, nozzle: 1.4 });
  assert.equal(tooThin.checks.find((check) => check.id === 'wall').level, 'error');
  assert.equal(tooThin.exportable, false);
  assert.deepEqual(tooThin.blocking, ['最小肉厚（標本）']);
  // 張り出しのある形は警告になる（実測）
  const organic = modelReport(sample('organic'), DEFAULT_PRINTER);
  assert.equal(organic.checks.find((check) => check.id === 'overhang').level, 'warn');
  assert.equal(organic.checks.find((check) => check.id === 'overhang').basis, 'measured');

  // 共通窓口: 旧形式は従来のレポート、新形式は実測つきのレポート
  assert.equal(reportDesign(defaultSpec('planter'), DEFAULT_PRINTER).exportable, true);
  assert.equal(reportDesign(duo, DEFAULT_PRINTER, buildDesign(duo, 'export', { measure: true })).metrics.minWall, report.metrics.minWall);
});
