// 肉厚の推定の警告（shared/mesh/thickness-warning.js）。結線していない純関数だけを試す。
// 実際の measureThickness・checkMesh・selfIntersections の結果を通した試験と、手で作った結果（境界・不正な入力）の試験。
// カーネル（同梱の Manifold WASM）は試験の形を作るためだけに使う。外部通信なし。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import {
  THICKNESS_NOT_MEASURED_REASONS, THICKNESS_WARNING_CODES, THICKNESS_WARNING_ID, ceilTo, floorTo, thicknessWarning,
} from '../shared/mesh/thickness-warning.js';
import { THICKNESS_MAX_THIN_FACES, THICKNESS_UNVERIFIED, measureThickness } from '../shared/mesh/thickness.js';
import { checkMesh } from '../shared/mesh/check.js';
import { selfIntersections } from '../shared/mesh/intersect.js';
import { summarizeSelfIntersection } from '../shared/mesh/asset.js';
import { fromManifold, kernel, loadKernel, scope } from '../shared/kernel.js';

before(() => loadKernel());

// ---------------------------------------------------------------- 試験の形（test/mesh-thickness.test.js と同じ形）

const box = (o, s) => ({
  v: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map((p) => p.map((x, k) => o[k] + s[k] * x)),
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});
const hollow = (outer, lo, hi) => scope((track) => {
  const { Manifold } = kernel();
  const a = track(Manifold.cube(outer));
  const b = track(track(Manifold.cube(hi.map((x, k) => x - lo[k]))).translate(lo));
  return fromManifold(track(a.subtract(b)));
});
/** 粗い楔: x = 0 で高さ 5、x = 8 で高さ 0.1 に細くなる（8 頂点 12 面）。重心は細い縁から離れているので、薄い所を見逃す。 */
function wedge() {
  const m = box([0, 0, 0], [8, 20, 5]);
  m.v[5][2] = 0.1;
  m.v[6][2] = 0.1;
  return m;
}
const flip = (m) => ({ v: m.v, f: m.f.map(([a, b, c]) => [a, c, b]) });

/** 結線するときと同じ材料で作る文脈（checkMesh の値と、自己交差の要約）。 */
function contextOf(mesh, sized = true) {
  const c = checkMesh(mesh);
  return {
    sized, watertight: c.watertight, closed: c.closed, oriented: c.oriented, inverted: c.inverted, invertedShells: c.invertedShells,
    selfIntersection: c.closed && c.oriented ? summarizeSelfIntersection(selfIntersections(mesh)) : undefined,
  };
}
const OK = Object.freeze({ sized: true, watertight: true, closed: true, oriented: true, inverted: false, invertedShells: 0, selfIntersection: 'clear' });

/** 手で作る measureThickness の結果（既定は 12 面の閉じた箱をすべて測れて、thin なし）。 */
function fake(over = {}) {
  return {
    status: 'measured', estimate: true, method: 'centroid-ray', triangles: 12, degenerate: 0, tested: 12,
    samples: 12, measured: 12, misses: 0, oblique: 0, backfacing: 0, min: 1, p05: 1, median: 10, max: 10,
    threshold: 0.8, thinCount: 0, thinFaces: [], thinTruncated: false, maxAngle: 60, maxSamples: 100_000, maxThinFaces: 100,
    work: 100, workLimit: 24_000_000, limited: false, allMeasured: true, ...over,
  };
}

// ---------------------------------------------------------------- 共通の検査

const MM_NUMBER = /\d\s*mm/;
const GATE_KEYS = ['blocking', 'blocksExport', 'exportable', 'blocks', 'gate', 'block'];
const ASSURANCE = ['安全', '問題ありません', '問題はありません', '印刷できます', '印刷可能', '保証します', '保証されます', '十分', '合格', '大丈夫', '薄い所はありません', '薄い所が無い形'];

/** どの状態の出力にも成り立つこと。 */
function assertCommon(w, label) {
  assert.ok(THICKNESS_WARNING_CODES.includes(w.code), `${label}: code ${w.code}`);
  assert.ok(w.level === 'info' || w.level === 'warning', `${label}: level ${w.level}`);
  assert.equal(w.id, THICKNESS_WARNING_ID);
  assert.equal(w.estimate, true);
  assert.equal(typeof w.text, 'string');
  const keys = JSON.stringify(w).match(/"([A-Za-z_]+)":/g).map((key) => key.slice(1, -2));
  for (const key of GATE_KEYS) assert.equal(keys.includes(key), false, `${label}: 関門のキー ${key} を持たない`);
  for (const word of ASSURANCE) assert.equal(w.text.includes(word), false, `${label}: 保証に読める語「${word}」`);
  assert.deepEqual(w.unverified, [...THICKNESS_UNVERIFIED], `${label}: 未検証の欄の文言`);
  if (w.code === 'not_measured') {
    assert.equal(MM_NUMBER.test(JSON.stringify(w)), false, `${label}: (a) に mm の数値を出さない: ${w.text}`);
    assert.equal(w.values, null);
    assert.equal(w.thin, null);
    assert.equal(w.complete, false);
    assert.ok(w.reasons.length > 0);
    assert.ok(w.text.includes('測っていません'));
    assert.ok(w.text.includes('薄い所が無いことは確かめていません'));
  } else {
    assert.ok(w.text.includes('推定'), `${label}: 推定`);
    assert.ok(w.text.includes('見逃'), `${label}: 見逃し`);
    assert.ok(w.text.includes('印刷の保証ではありません'), `${label}: 印刷の保証ではない`);
    assert.deepEqual(w.reasons, []);
  }
  if (w.code === 'thin_found') {
    assert.equal(w.level, 'warning');
    assert.ok(w.text.includes('鋭い角'), `${label}: 鋭い角の偽陽性の注意`);
    assert.ok(w.values.minMm < w.values.thresholdMm, `${label}: 表示の最小値 < 表示のしきい値`);
  }
  if (w.code === 'partial' || w.code === 'none_found_in_sample') {
    assert.equal(w.thin, null);
    assert.ok(w.values.minMm >= w.values.thresholdMm, `${label}: 表示の最小値 ≥ 表示のしきい値`);
    assert.equal(w.text.includes('薄い所は見つかりませんでした'), false);
  }
  if (w.code === 'partial') {
    assert.equal(w.complete, false);
    assert.ok(w.breakdown.length > 0, `${label}: 内訳`);
    assert.equal(w.breakdown.reduce((sum, item) => sum + item.count, 0), w.coverage.unmeasured, `${label}: 内訳の和 = 調べられなかった数`);
    assert.ok(w.text.includes(`調べられなかった面 ${w.coverage.unmeasured.toLocaleString('en-US')} 枚`));
  }
  if (w.code === 'none_found_in_sample') {
    assert.equal(w.complete, true);
    assert.deepEqual(w.breakdown, []);
    assert.ok(w.text.includes('薄い所が無いことは確かめていません'));
  }
}
const warn = (result, context, label) => {
  let w;
  assert.doesNotThrow(() => { w = thicknessWarning(result, context); }, label);
  assertCommon(w, label);
  return w;
};

// ---------------------------------------------------------------- 実際の measureThickness の結果を通す

test('板（厚さ 0.3）: thin_found。個数・最小値・しきい値・面の番号と、鋭い角の注意', () => {
  const plate = box([0, 0, 0], [50, 30, 0.3]);
  const w = warn(measureThickness(plate), contextOf(plate), '板');
  assert.equal(w.code, 'thin_found');
  assert.equal(w.complete, true);
  assert.deepEqual(w.thin, { count: 4, faces: [0, 1, 2, 3], truncated: false });
  assert.deepEqual([w.values.minMm, w.values.thresholdMm, w.values.decimals], [0.3, 0.8, 2]);
  assert.ok(w.text.includes('しきい値 0.80 mm 未満の点（面の重心）が 4 個'));
  assert.ok(w.text.includes('約 0.30 mm'));
  assert.ok(w.text.includes('面の番号 0, 1, 2, 3'));
  // 厚い板（2.5）は thin が無く、すべての面を測れているので none_found_in_sample
  const thick = box([0, 0, 0], [50, 30, 2.5]);
  const v = warn(measureThickness(thick), contextOf(thick), '厚い板');
  assert.equal(v.code, 'none_found_in_sample');
  assert.equal(v.values.minMm, 2.5);
});

test('中空の箱（壁 2）: none_found_in_sample でも「見逃しがありえます」「保証ではない」を外さない', () => {
  const m = hollow([40, 40, 40], [2, 2, 2], [38, 38, 38]);
  const w = warn(measureThickness(m), contextOf(m), '中空の箱');
  assert.equal(w.code, 'none_found_in_sample');
  assert.equal(w.level, 'info');
  assert.ok(w.text.includes('見逃しがありえます'));
  assert.ok(w.text.includes(`面 ${m.f.length} 枚すべての重心で調べました`));
  assert.equal(w.values.minMm, 2);
});

test('壁の 1 か所だけ 0.4mm の箱: thin_found で、その壁の面の番号を出す', () => {
  const m = hollow([40, 40, 40], [2, 2, 2], [39.6, 38, 38]);
  const r = measureThickness(m);
  const w = warn(r, contextOf(m), '1 か所だけ薄い箱');
  assert.equal(w.code, 'thin_found');
  assert.deepEqual(w.thin.faces, r.thinFaces);
  assert.equal(w.thin.count, r.thinCount);
  // 39.6 は float32 で丸まり、最小は 0.4 よりわずかに小さいか大きい。表示は切り捨てなので 0.39 か 0.40（0.41 にはならない）
  assert.ok([0.39, 0.4].includes(w.values.minMm), `minMm ${w.values.minMm}`);
  assert.ok(w.values.minMm <= r.min);
});

test('粗い楔（5mm → 0.1mm、12 面）: 細い縁を見逃して none_found_in_sample になるが、「見逃しがありえます」が必ず入る', () => {
  const m = wedge();
  const r = measureThickness(m);
  assert.deepEqual([r.thinCount, r.allMeasured], [0, true]); // 見逃す例（thickness.js の既知の偽陰性）
  assert.ok(Math.abs(r.min - 1.7333333333) < 1e-6);
  const w = warn(r, contextOf(m), '粗い楔');
  assert.equal(w.code, 'none_found_in_sample');
  assert.ok(w.text.includes('見逃しがありえます'));
  assert.ok(w.text.includes('大きな三角形の細い縁'));
  assert.equal(w.values.minMm, 1.73);
  // 長い楔（長さ 40）では、厚い端の面が斜めに当たって数えられず partial（内訳に oblique）
  const long = box([0, 0, 0], [40, 20, 5]);
  long.v[5][2] = 0.1;
  long.v[6][2] = 0.1;
  const p = warn(measureThickness(long), contextOf(long), '長い楔');
  assert.equal(p.code, 'partial');
  assert.deepEqual(p.breakdown.map((item) => [item.code, item.count]), [['oblique', 2]]);
});

test('裏返した板: not_measured（checkMesh が閉じた立体と認めない）。文脈が誤って watertight でも、1 つも数えられず not_measured', () => {
  const plate = box([0, 0, 0], [20, 20, 0.3]);
  const flipped = flip(plate);
  const r = measureThickness(flipped);
  for (const [label, context] of [['実際の文脈', contextOf(flipped)], ['誤った文脈', OK]]) {
    const w = warn(r, context, `裏返した板・${label}`);
    assert.equal(w.code, 'not_measured', label);
    assert.equal(w.text.includes('見つかりませんでした'), false, label);
  }
  const real = thicknessWarning(r, contextOf(flipped));
  assert.ok(real.reasons.some((reason) => reason.code === 'not_watertight'));
  assert.ok(real.reasons.some((reason) => reason.code === 'inverted'));
  const lied = thicknessWarning(r, OK);
  assert.deepEqual(lied.reasons.map((reason) => reason.code), ['none_measured']);
  assert.deepEqual(lied.breakdown.map((item) => [item.code, item.count]), [['misses', 12]]);
  assert.equal(lied.coverage.measured, 0);
});

test('開いた箱: not_measured（閉じていない）。文脈が誤って watertight なら partial で、当たらなかった面の数を出す', () => {
  const closed = box([0, 0, 0], [10, 10, 10]);
  const open = { v: closed.v, f: closed.f.filter((_, i) => i !== 2 && i !== 3) };
  const r = measureThickness(open);
  const w = warn(r, contextOf(open), '開いた箱');
  assert.equal(w.code, 'not_measured');
  assert.deepEqual(w.reasons.map((reason) => reason.code), ['not_watertight', 'not_closed', 'self_intersection_unverified']);
  const p = warn(r, OK, '開いた箱・誤った文脈');
  assert.equal(p.code, 'partial');
  assert.deepEqual(p.breakdown.map((item) => [item.code, item.count]), [['misses', 2]]);
  assert.ok(p.text.includes('面 10 枚のうち 8 枚'));
});

test('間引き（samples < tested）と計算量の上限（limited）は partial。内訳を分けて出す', () => {
  const closed = box([0, 0, 0], [10, 10, 10]);
  const sampled = warn(measureThickness(closed, { maxSamples: 6 }), OK, '間引き');
  assert.equal(sampled.code, 'partial');
  assert.deepEqual(sampled.breakdown.map((item) => [item.code, item.count]), [['sampled_out', 6]]);
  const r = measureThickness(closed, { workLimit: 300 });
  assert.equal(r.status, 'limited');
  const limited = warn(r, OK, '上限');
  assert.equal(limited.code, 'partial');
  assert.equal(limited.coverage.limited, true);
  assert.deepEqual(limited.breakdown.map((item) => item.code), ['work_limit']);
  // 上限が 0 なら 1 つも測れず not_measured
  const none = warn(measureThickness(closed, { workLimit: 0 }), OK, '上限 0');
  assert.equal(none.code, 'not_measured');
  assert.deepEqual(none.breakdown.map((item) => item.code), ['work_limit']);
  // 間引きと打ち切りが重なる: 300 面の球殻相当の代わりに、手で作った結果で分け方を確かめる
  const both = warn(fake({ status: 'limited', limited: true, allMeasured: false, triangles: 1000, tested: 1000, maxSamples: 600, samples: 400, measured: 400 }), OK, '間引き + 打ち切り');
  assert.deepEqual(both.breakdown.map((item) => [item.code, item.count]), [['work_limit', 200], ['sampled_out', 400]]);
});

test('薄い所が見つかり、しかも一部しか測れていない: thin_found のまま complete: false と内訳を添える（thin を隠さない）', () => {
  const plate = box([0, 0, 0], [50, 30, 0.3]);
  const r = measureThickness(plate, { maxSamples: 8 });
  if (r.thinCount === 0) assert.fail('試験の前提: 間引いた 8 面に薄い面が入る');
  const w = warn(r, OK, '一部 + thin');
  assert.equal(w.code, 'thin_found');
  assert.equal(w.complete, false);
  assert.deepEqual(w.breakdown.map((item) => [item.code, item.count]), [['sampled_out', 4]]);
  assert.ok(w.text.includes('調べられなかった面 4 枚'));
});

test('自己交差: clear 以外（found・limited・invalid・unknown・無い）は not_measured。実際の交差する形でも', () => {
  const plate = box([0, 0, 0], [50, 30, 2]);
  const r = measureThickness(plate);
  for (const si of ['found', 'limited', 'invalid', 'unknown', undefined, null, 42, { status: 'limited' }, { status: 'clear', count: 1 },
    { status: 'clear', degenerate: 2 }, { status: 'clear', pairs: [[0, 1]] }, { status: 'found', count: 3 }]) {
    const w = warn(r, { ...OK, selfIntersection: si }, `自己交差 ${JSON.stringify(si)}`);
    assert.equal(w.code, 'not_measured', JSON.stringify(si));
    assert.ok(w.reasons[0].code.startsWith('self_intersection_'));
  }
  assert.equal(thicknessWarning(r, { ...OK, selfIntersection: 'found' }).reasons[0].code, 'self_intersection_found');
  assert.equal(warn(r, { ...OK, selfIntersection: { status: 'clear', count: 0, degenerate: 0 } }, '要約 clear').code, 'none_found_in_sample');
  // 2 つの箱が重なる形: checkMesh の時点で立体として成立しない（塊の内外を判定できない）か、自己交差の要約が found
  const a = box([0, 0, 0], [10, 10, 10]);
  const b = box([5, 5, 5], [10, 10, 10]);
  const overlap = { v: [...a.v, ...b.v], f: [...a.f, ...b.f.map((t) => t.map((j) => j + 8))] };
  const w = warn(measureThickness(overlap), contextOf(overlap), '重なった箱');
  assert.equal(w.code, 'not_measured');
});

test('前提: 大きさ未確定・閉じていない・向きの不揃い・裏返りは not_measured で、mm の数値を一切出さない', () => {
  const plate = box([0, 0, 0], [50, 30, 0.3]);
  const r = measureThickness(plate); // 結果そのものには thin がある（mm の数値を持つ）
  const cases = [
    [{ ...OK, sized: false }, 'unsized'], [{ ...OK, sized: 'yes' }, 'unsized'], [{ ...OK, watertight: false }, 'not_watertight'],
    [{ ...OK, closed: false }, 'not_closed'], [{ ...OK, oriented: false }, 'not_oriented'], [{ ...OK, inverted: true }, 'inverted'],
    [{ ...OK, invertedShells: 1 }, 'inverted'],
  ];
  for (const [context, code] of cases) {
    const w = warn(r, context, code);
    assert.equal(w.code, 'not_measured', code);
    assert.ok(w.reasons.some((reason) => reason.code === code), code);
    assert.equal(w.coverage, null);
    assert.deepEqual(w.breakdown, []);
  }
  // 取り込んだだけの外部メッシュ（大きさ未確定）: 実際の文脈で
  const w = warn(r, contextOf(plate, false), '未確定');
  assert.deepEqual(w.reasons.map((reason) => reason.code), ['unsized']);
  assert.ok(w.text.includes(THICKNESS_NOT_MEASURED_REASONS.unsized));
});

// ---------------------------------------------------------------- 境界（手で作った結果）

test('invalid の各 reason: not_measured で理由の補足を出す（数値を出さない）', () => {
  for (const code of ['options', 'shape', 'size', 'face', 'index', 'vertex', 'coordinate', 'read', 'empty', 'degenerate']) {
    const w = warn(fake({ status: 'invalid', reason: { code } }), OK, `invalid ${code}`);
    assert.deepEqual(w.reasons.map((reason) => reason.code), ['invalid']);
    assert.equal(w.invalidCode, code);
  }
  for (const reason of [undefined, null, 'size', { code: 'zzz' }, { code: 3 }]) {
    const w = warn(fake({ status: 'invalid', reason }), OK, `invalid ${JSON.stringify(reason)}`);
    assert.equal(w.invalidCode, null);
  }
  // 実際の invalid の結果
  const real = warn(measureThickness({ v: [], f: [] }), OK, '面が無い');
  assert.equal(real.invalidCode, 'empty');
  assert.equal(warn(measureThickness(box([0, 0, 0], [1, 1, 1]), { threshold: -1 }), OK, '設定').invalidCode, 'options');
});

test('measured 0（status measured）は not_measured で、内訳（oblique・backfacing）を出す', () => {
  const w = warn(fake({ measured: 0, oblique: 7, backfacing: 5, min: null, p05: null, median: null, max: null, allMeasured: false }), OK, 'measured 0');
  assert.deepEqual(w.reasons.map((reason) => reason.code), ['none_measured']);
  assert.deepEqual(w.breakdown.map((item) => [item.code, item.count]), [['oblique', 7], ['backfacing', 5]]);
  assert.ok(w.text.includes('60° より斜め'));
});

test('allMeasured: 数と食い違う結果は使わない（not_measured）。上限・間引き・面積ゼロの面は partial', () => {
  // allMeasured は数から決まる値。数がそろっているのに false・文字列、打ち切りなのに全部を調べ終えている、は食い違い
  for (const over of [{ allMeasured: false }, { allMeasured: 'true' }, { allMeasured: undefined }, { status: 'limited', allMeasured: false },
    { limited: true, allMeasured: false }, { samples: 10, measured: 10, allMeasured: true }]) {
    assert.deepEqual(warn(fake(over), OK, JSON.stringify(over)).reasons.map((reason) => reason.code), ['inconsistent'], JSON.stringify(over));
  }
  const limited = warn(fake({ status: 'limited', limited: true, samples: 10, measured: 10, allMeasured: false }), OK, 'limited');
  assert.equal(limited.code, 'partial');
  assert.deepEqual(limited.breakdown.map((item) => [item.code, item.count]), [['work_limit', 2]]);
  // 面積ゼロの面がある（allMeasured は面積ゼロを数えないが、警告では調べられなかった面に数える）
  const d = warn(fake({ triangles: 14, degenerate: 2 }), OK, '面積ゼロ');
  assert.equal(d.code, 'partial');
  assert.deepEqual(d.breakdown.map((item) => [item.code, item.count]), [['degenerate', 2]]);
  assert.equal(warn(fake(), OK, '全部').code, 'none_found_in_sample');
  // 間引きの上限と数の食い違い: 上限で止まっていないのに、上限（maxSamples）より少ない面しか調べていない
  assert.deepEqual(warn(fake({ samples: 6, measured: 6, allMeasured: false }), OK, '間引きの食い違い').reasons.map((reason) => reason.code), ['inconsistent']);
  // maxSamples が読めないときは、上限で止まっていなければ間引きとして扱う
  const unknownCap = warn(fake({ samples: 6, measured: 6, allMeasured: false, maxSamples: 'x' }), OK, 'maxSamples 不明');
  assert.deepEqual(unknownCap.breakdown.map((item) => [item.code, item.count]), [['sampled_out', 6]]);
  // 間引かない設定（Infinity）の実際の結果
  assert.equal(warn(measureThickness(box([0, 0, 0], [10, 10, 10]), { maxSamples: Infinity }), OK, '間引かない').code, 'none_found_in_sample');
});

test('しきい値ちょうど（min = threshold）は thin にしない（measureThickness と同じ「未満」）。表示も 0.80 と 0.80', () => {
  const w = warn(fake({ min: 0.8, p05: 0.8 }), OK, 'ちょうど');
  assert.equal(w.code, 'none_found_in_sample');
  assert.deepEqual([w.values.minMm, w.values.thresholdMm], [0.8, 0.8]);
  assert.ok(w.text.includes('しきい値 0.80 mm 未満の点は見つかりませんでした（調べた点の最小 約 0.80 mm）'));
  // 実際の板: 厚さ 1、しきい値 1
  const plate = box([0, 0, 0], [50, 30, 1]);
  assert.equal(warn(measureThickness(plate, { threshold: 1 }), contextOf(plate), '板ちょうど').code, 'none_found_in_sample');
});

test('丸めの境界: 厚みは切り捨て（0.796 → 0.79、0.7999999 → 0.79）。表示の最小値がしきい値以上に見えない', () => {
  for (const [min, shown] of [[0.796, 0.79], [0.7999999999999999, 0.79], [0.795, 0.79], [0.29, 0.29], [0.3, 0.3], [0.001, 0], [0, 0], [0.0099, 0]]) {
    const w = warn(fake({ min, p05: min, thinCount: 1, thinFaces: [0] }), OK, `min ${min}`);
    assert.equal(w.code, 'thin_found');
    assert.equal(w.values.minMm, shown, `min ${min}`);
    assert.ok(w.text.includes(`約 ${shown.toFixed(2)} mm`), w.text);
    assert.ok(!w.text.includes('約 0.80 mm'), `min ${min}`);
  }
  // しきい値が 0.01 で割り切れない（0.805）: 桁を 3 にして、どちらの向きの比較も表示で保つ
  const t = warn(fake({ threshold: 0.805, min: 0.8049, p05: 0.8049, thinCount: 1, thinFaces: [0] }), OK, '0.805 thin');
  assert.deepEqual([t.values.decimals, t.values.thresholdMm, t.values.minMm, t.values.thresholdRounded], [3, 0.805, 0.804, false]);
  assert.ok(t.text.includes('しきい値 0.805 mm'));
  const n = warn(fake({ threshold: 0.805, min: 0.8051, p05: 0.8051 }), OK, '0.805 none');
  assert.deepEqual([n.values.minMm, n.values.thresholdMm], [0.805, 0.805]);
  // 4 桁でも表せないしきい値: 切り上げて表示し、thresholdRounded
  const odd = warn(fake({ threshold: Math.PI / 4, min: 0.78539, p05: 0.78539, thinCount: 1, thinFaces: [0] }), OK, 'π/4');
  assert.deepEqual([odd.values.thresholdMm, odd.values.minMm, odd.values.thresholdRounded], [0.7854, 0.7853, true]);
  const oddNone = warn(fake({ threshold: Math.PI / 4, min: 0.78540001, p05: 0.78540001 }), OK, 'π/4 none');
  assert.ok(oddNone.values.minMm >= oddNone.values.thresholdMm);
});

test('floorTo / ceilTo: 浮動小数点の誤差で 1 つずれない', () => {
  assert.equal(floorTo(0.29, 2), 0.29); // 0.29 * 100 = 28.999999999999996
  assert.equal(floorTo(0.7999999999999999, 2), 0.79);
  assert.equal(floorTo(1.005, 2), 1);
  assert.equal(floorTo(2, 2), 2);
  assert.equal(ceilTo(0.29, 2), 0.29);
  assert.equal(ceilTo(0.8000000000000002, 2), 0.81);
  assert.equal(ceilTo(0.8, 2), 0.8);
  let s = 7;
  for (let i = 0; i < 2000; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const x = (s / 2 ** 32) * 50;
    for (const d of [2, 3, 4]) {
      const lo = floorTo(x, d), hi = ceilTo(x, d);
      assert.ok(lo <= x && x < lo + 10 ** -d + 1e-12, `floor ${x} ${d}`);
      assert.ok(hi >= x && x > hi - 10 ** -d - 1e-12, `ceil ${x} ${d}`);
      assert.equal(Number(lo.toFixed(d)), lo);
    }
  }
});

test('thinTruncated・巨大な thinFaces: 先頭だけを読み、文言は 5 個まで + 「ほか N 個」', () => {
  const huge = [];
  huge.length = 10_000_000; // 読むのは先頭だけ（全部を走査すると遅い）
  for (let i = 0; i < 200; i++) huge[i] = i;
  const w = warn(fake({ triangles: 400_000, tested: 400_000, samples: 400_000, measured: 400_000, maxSamples: 400_000, min: 0.1, p05: 0.1, thinCount: 300_000, thinFaces: huge, thinTruncated: true }), OK, '巨大');
  assert.equal(w.thin.faces.length, THICKNESS_MAX_THIN_FACES);
  assert.equal(w.thin.truncated, true);
  assert.ok(w.text.includes('面の番号 0, 1, 2, 3, 4 ほか 299,995 個'));
  // thinTruncated が false でも、数より番号が少なければ truncated
  assert.equal(thicknessWarning(fake({ min: 0.1, p05: 0.1, thinCount: 3, thinFaces: [1] }), OK).thin.truncated, true);
  // 不正な番号（負・小数・範囲外・昇順でない）は捨てる
  assert.deepEqual(thicknessWarning(fake({ min: 0.1, p05: 0.1, thinCount: 6, thinFaces: [-1, 2, 1.5, 99, 1, 3] }), OK).thin.faces, [2, 3]);
  // thinFaces が配列でない
  assert.deepEqual(thicknessWarning(fake({ min: 0.1, p05: 0.1, thinCount: 2, thinFaces: 'x' }), OK).thin.faces, []);
});

// ---------------------------------------------------------------- 不正な入力

test('不正な入力（null・欠け・型違い・食い違い・例外を投げる getter・Proxy）でも例外を出さず not_measured', () => {
  const throwing = fake();
  Object.defineProperty(throwing, 'measured', { get() { throw new Error('読めない'); } });
  const throwingContext = {};
  Object.defineProperty(throwingContext, 'sized', { get() { throw new Error('読めない'); } });
  const proxyFaces = new Proxy([0, 1], { get(target, key) { if (key === '0') throw new Error('読めない'); return Reflect.get(target, key); } });
  const results = [
    [null, 'no_result'], [undefined, 'no_result'], [42, 'no_result'], ['measured', 'no_result'],
    [{}, 'unknown_status'], [fake({ status: 'ok' }), 'unknown_status'],
    [fake({ measured: '12' }), 'inconsistent'], [fake({ measured: -1 }), 'inconsistent'], [fake({ measured: 1.5 }), 'inconsistent'],
    [fake({ samples: 13 }), 'inconsistent'], [fake({ tested: 11, samples: 12 }), 'inconsistent'], [fake({ triangles: 13 }), 'inconsistent'],
    [fake({ thinCount: 13 }), 'inconsistent'], [fake({ min: NaN }), 'inconsistent'], [fake({ min: -1 }), 'inconsistent'],
    [fake({ min: '1' }), 'inconsistent'], [fake({ min: null }), 'inconsistent'], [fake({ min: 2, p05: 1 }), 'inconsistent'],
    [fake({ threshold: 0 }), 'inconsistent'], [fake({ threshold: Infinity }), 'inconsistent'], [fake({ threshold: '0.8' }), 'inconsistent'],
    [fake({ min: 0.1, p05: 0.1, thinCount: 0 }), 'inconsistent'], [fake({ thinCount: 2 }), 'inconsistent'],
    [fake({ measured: 0, samples: 0, min: 0.1 }), 'inconsistent'], [fake({ triangles: 1e12, tested: 1e12 }), 'inconsistent'],
    [fake({ misses: Infinity }), 'inconsistent'],
    [throwing, 'unreadable'],
  ];
  for (const [result, code] of results) {
    const label = `${code} #${results.findIndex((item) => item[0] === result)}`;
    const w = warn(result, OK, label);
    assert.equal(w.code, 'not_measured');
    assert.deepEqual(w.reasons.map((reason) => reason.code), [code], label);
  }
  for (const context of [null, undefined, 42, 'x', [], {}]) {
    const w = warn(fake(), context, `文脈 ${JSON.stringify(context)}`);
    assert.equal(w.code, 'not_measured');
    assert.ok(w.reasons.some((reason) => reason.code === 'unsized'));
  }
  assert.deepEqual(warn(fake(), throwingContext, '文脈の getter').reasons.map((reason) => reason.code), ['unreadable']);
  assert.equal(warn(fake({ min: 0.1, p05: 0.1, thinCount: 2, thinFaces: proxyFaces }), OK, 'Proxy').code, 'not_measured');
  const proxyResult = new Proxy(fake(), { get() { throw new Error('読めない'); } });
  assert.equal(warn(proxyResult, OK, 'Proxy の結果').code, 'not_measured');
});

test('入力を書き換えない（凍結した入力で動き、前後で同じ）。同じ入力は同じ出力', () => {
  const m = hollow([40, 40, 40], [2, 2, 2], [39.6, 38, 38]);
  const r = measureThickness(m);
  const context = contextOf(m);
  const before = JSON.stringify([r, context]);
  const deep = (o) => { if (o && typeof o === 'object') { for (const value of Object.values(o)) deep(value); Object.freeze(o); } return o; };
  const w = thicknessWarning(deep(r), deep(context));
  assert.equal(w.code, 'thin_found');
  assert.equal(JSON.stringify([r, context]), before);
  assert.deepEqual(thicknessWarning(r, context), w);
  // 出力の配列は入力と別のもの（出力を書き換えても入力が変わらない）
  assert.notEqual(w.thin.faces, r.thinFaces);
  assert.notEqual(w.unverified, THICKNESS_UNVERIFIED);
});

test('関門にしない: level は info / warning だけ。issues に { id, level, text } を写しても blocking（level === error）に載らない', () => {
  const plate = box([0, 0, 0], [50, 30, 0.3]);
  const outputs = [
    thicknessWarning(measureThickness(plate), OK), thicknessWarning(null, null), thicknessWarning(fake(), OK),
    thicknessWarning(fake({ samples: 12, measured: 10, misses: 2, allMeasured: false }), OK),
  ];
  assert.deepEqual(outputs.map((w) => w.code), ['thin_found', 'not_measured', 'none_found_in_sample', 'partial']);
  for (const w of outputs) {
    const issues = [{ id: w.id, level: w.level, text: w.text }];
    assert.deepEqual(issues.filter((issue) => issue.level === 'error').map((issue) => issue.id), []);
    assert.ok(!('blocking' in w) && !('exportable' in w));
  }
});
