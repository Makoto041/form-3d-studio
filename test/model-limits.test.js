// 設計モデル（version 2）の境界条件: 項目の範囲内でも壊れやすい組み合わせ（模様 × ひねり × 加工 × 嵌合）が、
// 正しい形になるか、理由つきで断られるかを、実際のメッシュを測って確かめる。外部通信なし。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { kernel, loadKernel, scope, toManifold } from '../shared/kernel.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { ModelError, buildModel } from '../shared/model/build.js';
import { modelReport } from '../shared/model/report.js';
import { getArchetype, getSample, SAMPLES } from '../shared/model/samples.js';
import { DEFAULT_FORM, DEFAULT_SURFACE, defaultPart } from '../shared/model/schema.js';
import { partGeometry } from '../shared/model/shape.js';
import { checkModel, validateModel } from '../shared/model/validate.js';
import { DEFAULT_PRINTER } from '../shared/quality.js';

before(() => loadKernel());

const sample = (id) => structuredClone(getSample(id).model);
const body = (form = {}, profile = [{ at: 0, scale: 0.88 }, { at: 1, scale: 1 }], surface = {}, features = {}) => ({
  id: 'body', role: 'body', form: { ...DEFAULT_FORM, ...form }, profile, surface: { ...DEFAULT_SURFACE, ...surface }, features,
});
/** 厳格な検証（保存の入口と同じ）を通した設計だけを使う。 */
const work = (...parts) => {
  const result = validateModel({ version: 2, name: 'テスト', material: 'PLA', color: '#b9b4a8', parts });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  return result.spec;
};
const valid = (model) => { const result = validateModel(model); assert.equal(result.ok, true, JSON.stringify(result.errors)); return result.spec; };
const triangles = (built) => built.parts.reduce((sum, part) => sum + part.mesh.f.length, 0);
/** 立体のうち、指定した箱（中心と大きさ）に入っている体積。 */
const volumeInBox = (mesh, size, centre) => scope((track) => {
  const { Manifold } = kernel();
  const probe = track(track(Manifold.cube(size, true)).translate(...centre));
  return track(track(toManifold(mesh)).intersect(probe)).volume();
});
const check = (report, id) => report.checks.find((item) => item.id === id);

test('模様の数・ひねりを上限まで上げても、書き出し用の形を組み立てられる（表示では成立し、出力で落ちる設計を作らない）', () => {
  const model = sample('modular');
  Object.assign(model.parts[0].surface, { kind: 'flutes', count: 80, depth: 1, twist: 360, fade: 'none' });
  model.parts[0].form.twist = 180;
  const spec = valid(model);
  assert.equal(checkModel(spec, { thorough: true }), null, '表示用・出力用の両方で、閉じた正しいメッシュになる');
  // 保存の入口（thorough）は、サンプルと出発点をすべて通す
  for (const item of SAMPLES) assert.equal(checkModel(item.model, { thorough: true }), null, item.id);
});

test('三角形の数には上限があり、超える設計は細部を粗くして書き出す（そのことをレポートに示す）', () => {
  const heavy = body({ width: 250, depth: 250, height: 250, twist: 180 }, undefined, { kind: 'diamond', count: 80, depth: 2, twist: 360, fade: 'none' });
  for (const spec of [work(heavy), work(heavy, { ...heavy, id: 'second' }, { ...heavy, id: 'third' })]) {
    const built = buildModel(spec, { quality: 'export', measure: true });
    assert.ok(triangles(built) <= 300000, `出力用 ${triangles(built)} 枚`);
    assert.ok(triangles(buildModel(spec, { quality: 'preview' })) <= 130000, '表示用も上限内');
    for (const part of built.parts) assert.equal(inspectMesh(part.mesh).valid, true);
    const report = modelReport(spec, { ...DEFAULT_PRINTER, build: [900, 900, 900] }, built);
    assert.equal(check(report, 'resolution').level, 'warn');
    assert.match(check(report, 'resolution').detail, /粗く/);
    assert.equal(report.exportable, true, '粗くなるだけなら書き出しは止めない');
  }
  // サンプルは上限に届かず、細部を落とさない
  for (const item of SAMPLES) {
    const built = buildModel(item.model, { quality: 'export', measure: true });
    assert.ok(built.parts.every((part) => !part.coarse), item.id);
    assert.equal(check(modelReport(item.model, DEFAULT_PRINTER, built), 'resolution'), undefined, item.id);
    assert.ok(buildModel(item.model, { quality: 'preview' }).parts.every((part) => !part.coarse), item.id);
  }
});

test('受け皿に模様を付けても、本体とのすき間は指定どおり残る（模様は外側へ付き、内側を削らない）', () => {
  for (const kind of ['ribs', 'flutes', 'fins', 'waves', 'facets', 'diamond']) {
    const duo = sample('duo');
    // 波は高さ方向の模様なので、背の低い受け皿では 2 段にする（段を増やすと、ひだ自体がノズルより薄くなる）
    Object.assign(duo.parts[1].surface, { kind, count: kind === 'waves' ? 2 : 12, depth: 4, twist: kind === 'diamond' ? 70 : 0, fade: 'none' });
    const spec = valid(duo);
    const built = buildModel(spec, { quality: 'export', measure: true });
    const [fit] = built.fits;
    assert.ok(Math.abs(fit.gap - fit.requested) < 0.15, `${kind}: すき間 ${fit.gap} / 指定 ${fit.requested}`);
    assert.ok(fit.interference < 0.5, `${kind}: 重なり ${fit.interference} mm³`);
    assert.equal(modelReport(spec, DEFAULT_PRINTER, built).exportable, true, kind);
  }
});

test('書き出しの可否: 「問題」の項目が 1 つでもあれば止める（すき間の不足・重なりも含む）', () => {
  const duo = sample('duo');
  const built = buildModel(duo, { quality: 'export', measure: true });
  assert.deepEqual(modelReport(duo, DEFAULT_PRINTER, built).blocking, []);
  // 実測のすき間が指定に足りない場合（形の組み立て側の不具合や、将来の形の追加で起こり得る）
  for (const fits of [[{ ...built.fits[0], gap: 0.02 }], [{ ...built.fits[0], interference: 1200 }]]) {
    const report = modelReport(duo, DEFAULT_PRINTER, { ...built, fits });
    assert.equal(check(report, 'fit-saucer').level, 'error');
    assert.equal(report.exportable, false);
    assert.deepEqual(report.blocking, [check(report, 'fit-saucer').label]);
    assert.match(report.disclaimer, /書き出しを止めています/);
  }
});

test('肉厚の判定: ノズル 1 本分に足りない実測値は「問題」で書き出しを止め、2 本分に足りない値は「注意」にとどめる', () => {
  const thin = work(body({ width: 120, depth: 120, height: 80, wall: 1.2 }));
  const built = buildModel(thin, { quality: 'export', measure: true });
  const measured = built.parts[0].metrics.wall.min;
  assert.ok(measured > 1.0 && measured < 1.4, `実測 ${measured}`);
  const thick = work(body({ width: 120, depth: 120, height: 80, wall: 2.4 }));
  assert.equal(check(modelReport(thick, { ...DEFAULT_PRINTER, nozzle: 0.4 }), 'wall').level, 'ok');
  const twoLines = modelReport(thin, { ...DEFAULT_PRINTER, nozzle: 0.8 }, built);
  assert.equal(check(twoLines, 'wall').level, 'warn');
  assert.equal(twoLines.exportable, true);
  assert.match(check(twoLines, 'wall').detail, /2 周分/);
  const oneLine = modelReport(thin, { ...DEFAULT_PRINTER, nozzle: 1.4 }, built);
  assert.equal(check(oneLine, 'wall').level, 'error');
  assert.equal(oneLine.exportable, false);
  assert.deepEqual(oneLine.blocking, [check(oneLine, 'wall').label]);
  assert.match(check(oneLine, 'wall').detail, /1 本分に足りず/);
});

test('排水穴と仕切り: 仕切りの真下に隠れる穴は断り、仕切りにまたがる穴は貫通したまま残る', () => {
  const hidden = structuredClone(getArchetype('pot').model);
  hidden.parts[0].features = { drain: { count: 1, diameter: 3, spread: 0.5 }, dividers: { columns: 2, rows: 1, thickness: 4, height: 0.5 } };
  assert.match(checkModel(valid(hidden)), /排水穴が仕切りの真下に隠れます/);

  const bridged = structuredClone(getArchetype('pot').model);
  bridged.parts[0].features = { drain: { count: 5, diameter: 8, spread: 0.5 }, dividers: { columns: 2, rows: 1, thickness: 2, height: 0.5 } };
  const part = buildModel(valid(bridged), { quality: 'export', measure: true }).parts[0];
  assert.equal(inspectMesh(part.mesh).valid, true);
  assert.equal(part.metrics.components, 1);
  assert.ok(part.metrics.genus >= 5, `貫通穴 ${part.metrics.genus}（5 個以上）`);
  // 穴の真下から見上げた位置に材料がない（中央の穴は仕切りの両側で開いている）
  const base = bridged.parts[0].form.base;
  assert.ok(volumeInBox(part.mesh, [1, 1, base + 0.4], [2.6, 0, base / 2]) < 1e-6, '穴の、仕切りから外れた部分は底まで抜けている');
});

/**
 * 持ち手の切り欠きの中心線（幅 2mm、深さいっぱい）に残っている体積。壁を切り残したり、あとから仕切りが足されたりすると残る。
 * @param {number[]} xs 調べる範囲（X の下限と上限）
 */
const leftInNotch = (mesh, part, xs) => {
  const { form, features: { grips } } = part;
  const tall = grips.depth - 0.5; // U 字の底は丸いので、底の 0.5mm は見ない
  return volumeInBox(mesh, [xs[1] - xs[0], 2, tall], [(xs[0] + xs[1]) / 2, form.leanY, form.height - tall / 2]);
};

test('持ち手と仕切り: 縁まで届く仕切りを付けても、切り欠きは埋まらない', () => {
  const model = sample('modular');
  model.parts[0].features.dividers.height = 1; // 仕切りが縁の高さまで届く。行 2 の仕切りは、切り欠きの真ん中で壁に当たる
  const spec = valid(model);
  assert.equal(spec.parts[0].features.dividers.rows, 2);
  const part = buildModel(spec, { quality: 'export', measure: true }).parts[0];
  const bounds = inspectMesh(part.mesh);
  const wall = spec.parts[0].form.wall;
  // 壁の位置（外面から肉厚 + 1mm）だけを見る。内側には仕切りが正しく残る
  for (const xs of [[bounds.max[0] - wall - 1, bounds.max[0] + 1], [bounds.min[0] - 1, bounds.min[0] + wall + 1]]) {
    const left = leftInNotch(part.mesh, spec.parts[0], xs);
    assert.ok(left < 0.5, `切り欠きに ${left.toFixed(1)} mm³ 残っている`);
  }
});

test('持ち手: 傾いた形・上がすぼまる形でも、切り欠きが壁を貫通する（切り残さない）', () => {
  const cases = [
    ['傾き 40mm', work(body({ width: 100, depth: 100, height: 60, leanX: 40 }, undefined, {}, { grips: { width: 28, depth: 30 } }))],
    ['上がすぼまる', work(body({ width: 160, depth: 160, height: 100 }, [{ at: 0, scale: 1 }, { at: 0.6, scale: 1 }, { at: 1, scale: 0.5 }], {}, { grips: { width: 20, depth: 30 } }))],
  ];
  for (const [label, spec] of cases) {
    const part = buildModel(spec, { quality: 'export', measure: true }).parts[0];
    assert.equal(inspectMesh(part.mesh).valid, true, label);
    const left = leftInNotch(part.mesh, spec.parts[0], [-300, 300]);
    assert.ok(left < 0.5, `${label}: 切り欠きに ${left.toFixed(1)} mm³ 残っている`);
    // 切り残しがあると、薄い膜として肉厚の実測に現れる
    assert.ok(part.metrics.wall.min >= spec.parts[0].form.wall * 0.8, `${label}: 最小肉厚 ${part.metrics.wall.min}`);
  }
  // 収納（仕切りつき）を傾けても、切り欠きまわりに薄い膜を残さない
  const leaning = sample('modular');
  leaning.parts[0].form.leanX = 20;
  const reference = buildModel(sample('modular'), { quality: 'export', measure: true }).parts[0].metrics.wall.min;
  const measured = buildModel(valid(leaning), { quality: 'export', measure: true }).parts[0].metrics.wall.min;
  assert.ok(measured >= reference - 0.1, `傾けた収納の最小肉厚 ${measured}（傾けないとき ${reference}）`);
});

test('排水穴: 面取りや細い足元があっても、穴は接地面の内側に収まる（側面や底の斜面へ突き抜けない）', () => {
  /** 底面（z = 0 にある三角形）の面積。 */
  const bottomArea = (mesh) => {
    let area = 0;
    for (const [a, b, c] of mesh.f) {
      const [A, B, C] = [mesh.v[a], mesh.v[b], mesh.v[c]];
      if (Math.max(A[2], B[2], C[2]) > 1e-6) continue;
      area += Math.abs((B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0])) / 2;
    }
    return area;
  };
  const cases = [
    // 足元が細く、床は広い: 床の広さで穴を並べると、穴が足元の外（底の斜面）へ出る
    ['細い足元', body({ width: 160, depth: 160, height: 100, base: 6, chamfer: 0 }, [{ at: 0, scale: 0.5 }, { at: 0.1, scale: 1 }, { at: 1, scale: 1 }], {}, { drain: { count: 6, diameter: 10, spread: 0.8 } }), true],
    // 大きな面取り: 穴が面取りの斜面にかかる。収まらないなら、理由つきで断ってもよい
    ['大きな面取り', body({ width: 80, depth: 80, height: 60, wall: 1.2, base: 8, chamfer: 7.5 }, [{ at: 0, scale: 1 }, { at: 1, scale: 1 }], {}, { drain: { count: 8, diameter: 12, spread: 0.8 } }), false],
  ];
  for (const [label, part, mustBuild] of cases) {
    const spec = work(part);
    const problem = checkModel(spec);
    if (problem !== null) { assert.equal(mustBuild, false, `${label}: ${problem}`); assert.match(problem, /排水穴/); continue; }
    const built = buildModel(spec, { quality: 'export', measure: true }).parts[0];
    const { count, diameter } = part.features.drain;
    assert.equal(built.metrics.genus, count, label);
    // 底面の面積 = 足元の円 − 穴。穴が足元の外へ出ると、底面から引かれる面積が減る
    const foot = Math.min(...partGeometry(spec.parts[0], 'export').outer[0].map(([x, y]) => Math.hypot(x, y)));
    const expected = Math.PI * foot ** 2 - count * Math.PI * (diameter / 2) ** 2;
    assert.ok(Math.abs(bottomArea(built.mesh) - expected) < 0.005 * Math.PI * foot ** 2, `${label}: 底面 ${bottomArea(built.mesh).toFixed(0)} mm² / 期待 ${expected.toFixed(0)} mm²`);
  }
});

test('足元の外形が細くなりすぎる組み合わせ（深い模様 × 細い足元）は、形を作る前に断る', () => {
  const spec = work(body({ width: 40, depth: 40, height: 10, base: 7, wall: 1.2, chamfer: 0 }, [{ at: 0, scale: 0.3 }, { at: 1, scale: 1.3 }], { kind: 'ribs', count: 8, depth: 8, fade: 'none' }));
  assert.throws(() => buildModel(spec, { quality: 'preview' }), (error) => error instanceof ModelError && /足元が細くなりすぎます/.test(error.message));
  assert.match(checkModel(spec), /足元が細くなりすぎます/);
  assert.match(checkModel(spec, { thorough: true }), /足元が細くなりすぎます/);
  // どの高さでも外形の半径は正（裏返った面を作らない）
  const ok = work(body({ width: 60, depth: 60, height: 40 }, [{ at: 0, scale: 0.5 }, { at: 1, scale: 1 }], { kind: 'ribs', count: 8, depth: 3, fade: 'none' }));
  const g = partGeometry(ok.parts[0], 'export');
  for (const ring of g.outer) for (const [x, y] of ring) assert.ok(Math.hypot(x - g.centre(ring[0][2])[0], y - g.centre(ring[0][2])[1]) >= 4 - 1e-6);
});

test('壁の内側: 細長く角ばった断面でも、空洞は外形から肉厚ぶん離れる（とがった角で薄くならない）', () => {
  const spec = work(body(
    { width: 40, depth: 225, height: 250, wall: 1.6, base: 5.2, squareness: 0.9, squarenessTop: 1, organic: 0.29, seed: 82, twist: -20, leanX: -10, leanY: -10, chamfer: 3.7, inner: 'smooth' },
    [{ at: 0, scale: 0.83 }, { at: 0.25, scale: 0.93 }, { at: 0.4, scale: 0.86 }, { at: 0.75, scale: 1.04 }, { at: 1, scale: 0.97 }],
  ));
  const g = partGeometry(spec.parts[0], 'export');
  const skip = g.outer.length - g.cavity.length;
  let min = Infinity;
  g.cavity.forEach((ring, j) => {
    const outer = g.outer[j + skip];
    for (const p of ring) {
      for (let i = 0; i < outer.length; i++) {
        const a = outer[i];
        const b = outer[(i + 1) % outer.length];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)));
        min = Math.min(min, Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy));
      }
    }
  });
  assert.ok(min >= 1.6 * 0.97, `同じ高さでの最小の壁 ${min.toFixed(3)}mm（指定 1.6mm）`);
});

test('安定の推定: 重心が接地面の外にある形は「倒れる」と示し、ふつうの形は内側にある', () => {
  const leaning = work(body({ width: 130, depth: 130, height: 120, leanX: 40, leanY: 40, chamfer: 0, base: 1.2 }, [{ at: 0, scale: 0.5 }, { at: 1, scale: 1.3 }]));
  const report = modelReport(leaning, DEFAULT_PRINTER);
  assert.equal(check(report, 'bed').level, 'warn');
  assert.equal(check(report, 'bed').basis, 'estimated');
  assert.match(check(report, 'bed').detail, /外にあります.*支えなしでは倒れます/);
  const steady = modelReport(sample('pebble'), DEFAULT_PRINTER);
  assert.equal(check(steady, 'bed').level, 'ok');
  assert.match(check(steady, 'bed').detail, /外周から \d+mm 内側/);
});

test('輪郭の制御点は、表示用でも出力用でも必ず面の分割位置になる（最も太い高さを取りこぼさない）', () => {
  // 鋭い山（高さの 53% だけが太い）: 等間隔の分割だけでは、山の頂上を通らない
  const spec = work(body({ width: 120, depth: 100, height: 90 }, [{ at: 0, scale: 0.5 }, { at: 0.47, scale: 0.55 }, { at: 0.53, scale: 1.3 }, { at: 0.59, scale: 0.55 }, { at: 1, scale: 0.5 }]));
  const sizes = ['preview', 'export'].map((quality) => inspectMesh(buildModel(spec, { quality }).parts[0].mesh).dimensions);
  for (const size of sizes) {
    assert.ok(Math.abs(size[0] - 120) < 0.3, `幅 ${size[0]}`);
    assert.ok(Math.abs(size[1] - 100) < 0.3, `奥行き ${size[1]}`);
  }
  assert.ok(Math.abs(sizes[0][0] - sizes[1][0]) < 0.2 && Math.abs(sizes[0][1] - sizes[1][1]) < 0.2);
});
