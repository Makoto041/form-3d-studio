// 利用者が取り込むファイルの単位・上の向きの確認（Phase 6.5 の取込契約）。純関数だけを確かめる（保存・API・画面への結線は別の作業）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { FORMAT_FRAMES, FRAME_VERSION, READER_UP, UNIT_IDS, UNKNOWN_UNIT, UPS, confirmFrame, frameOperations, unitCandidates, validateFrame } from '../shared/mesh/intake-frame.js';
import { SIZE_RANGE, applyOperations, assetReport, hasSizing, validateOperations } from '../shared/mesh/asset.js';
import { MESH_FORMATS, parseMesh } from '../shared/mesh/formats.js';
import { toGlb } from '../shared/geometry/export.js';

// 外寸 size の直方体（閉じていて、面は外向き）
const box = (size) => ({
  v: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map((p) => p.map((n, k) => n * size[k])),
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});
const sizeOf = (mesh) => [0, 1, 2].map((k) => Math.max(...mesh.v.map((p) => p[k])) - Math.min(...mesh.v.map((p) => p[k])));
const near = (actual, expected, tolerance = 1e-9) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} ≠ ${expected} (±${tolerance})`);
const printer = { name: 'test', build: [256, 256, 260], nozzle: 0.4 };

test('語彙: 形式ごとの単位と上の向きは、読み取れる形式すべてに定義があり、STL・OBJ は不明（null）のまま', () => {
  assert.deepEqual(Object.keys(FORMAT_FRAMES).sort(), [...MESH_FORMATS].sort());
  // up は読み取り後の座標系（orient に渡せる値）、nativeUp はファイルの中の座標系（記録と表示だけ）
  assert.deepEqual(FORMAT_FRAMES.glb, { unit: 'm', up: '+z', nativeUp: '+y' });
  assert.deepEqual(FORMAT_FRAMES.stl, { unit: null, up: null, nativeUp: null });
  assert.deepEqual(FORMAT_FRAMES.obj, { unit: null, up: null, nativeUp: null });
  assert.ok(Object.isFrozen(FORMAT_FRAMES) && Object.isFrozen(FORMAT_FRAMES.glb));
  assert.deepEqual(UNIT_IDS, ['mm', 'cm', 'm', 'in']);
});

test('候補: 単位ごとの換算後の mm 寸法を並べ、どれも選択済みにしない（形式が単位を決めていても）', () => {
  for (const format of MESH_FORMATS) {
    const result = unitCandidates({ format, size: [0.1, 0.05, 0.02], build: printer.build });
    assert.equal(result.ok, true);
    assert.equal(result.selected, null, `${format}: 既定の選択を作らない`);
    assert.deepEqual(result.candidates.map((c) => c.unit), UNIT_IDS);
    const by = Object.fromEntries(result.candidates.map((c) => [c.unit, c]));
    near(by.mm.longestMm, 0.1);
    near(by.cm.longestMm, 1);
    near(by.m.longestMm, 100);
    near(by.in.longestMm, 2.54);
    assert.deepEqual(by.m.sizeMm.map((n) => Math.round(n * 1e6) / 1e6), [100, 50, 20]);
    // 範囲（5〜1000 mm）に入るのはメートルだけ。それでも選択済みにはしない
    assert.deepEqual(result.candidates.filter((c) => c.inSizeRange).map((c) => c.unit), ['m']);
    assert.equal(by.m.declaredByFormat, format === 'glb');
    assert.equal(result.candidates.filter((c) => c.declaredByFormat).length, format === 'glb' ? 1 : 0);
    assert.equal(result.formatUnit, format === 'glb' ? 'm' : null);
    assert.equal(result.formatUp, format === 'glb' ? READER_UP : null);
    assert.equal(result.formatUpNative, format === 'glb' ? '+y' : null);
    // 「分からない」の選択肢を必ず示す（単位の候補とは別。大きさの直接指定が要る）
    assert.deepEqual(result.unknown, { unit: UNKNOWN_UNIT, label: '分からない（大きさを直接指定する）', requiresLongestMm: true, range: { min: SIZE_RANGE.min, max: SIZE_RANGE.max } });
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.candidates) && Object.isFrozen(result.candidates[0].sizeMm));
  }
});

test('候補: 「置き直せば造形範囲に収まるか」を 90° 単位の置き直しまで見て示す（いまの向きのまま、ではない）。造形範囲を渡さなければ null', () => {
  // 259 × 10 × 10 mm は、長い辺を高さ（260）に立てれば収まる
  const tall = unitCandidates({ format: 'stl', size: [259, 10, 10], build: printer.build }).candidates.find((c) => c.unit === 'mm');
  assert.equal(tall.fitsBuildReoriented, true);
  const tooLong = unitCandidates({ format: 'stl', size: [261, 10, 10], build: printer.build }).candidates.find((c) => c.unit === 'mm');
  assert.equal(tooLong.fitsBuildReoriented, false);
  // 2 辺が 258 だと、256 × 256 × 260 には収まらない
  const wide = unitCandidates({ format: 'stl', size: [258, 258, 10], build: printer.build }).candidates.find((c) => c.unit === 'mm');
  assert.equal(wide.fitsBuildReoriented, false);
  assert.equal(unitCandidates({ format: 'stl', size: [10, 10, 10] }).candidates[0].fitsBuildReoriented, null);
});

test('候補: 不正な入力は理由のコードで断る（例外にしない・入力の値を返さない）', () => {
  assert.deepEqual(unitCandidates(null), { ok: false, code: 'bad_input' });
  assert.deepEqual(unitCandidates({ format: '3mf', size: [1, 1, 1] }), { ok: false, code: 'bad_format' });
  assert.deepEqual(unitCandidates({ format: 'constructor', size: [1, 1, 1] }), { ok: false, code: 'bad_format' });
  for (const size of [[1, 1], [1, 1, NaN], [1, 1, Infinity], [1, -1, 1], ['1', 1, 1], null, 'abc']) {
    assert.deepEqual(unitCandidates({ format: 'stl', size }), { ok: false, code: 'bad_size' });
  }
  assert.deepEqual(unitCandidates({ format: 'stl', size: [0, 0, 0] }), { ok: false, code: 'degenerate' });
  assert.deepEqual(unitCandidates({ format: 'stl', size: [1, 1, 1], build: [256, 0, 260] }), { ok: false, code: 'bad_build' });
});

test('確認: 確認していない・単位が分からない、は拒否し、操作を返さない（mm と仮定しない）', () => {
  const base = { format: 'stl', size: [100, 50, 20], unit: 'mm', up: '+z' };
  for (const confirmed of [false, undefined, 'true', 1, null]) {
    const result = confirmFrame({ ...base, confirmed });
    assert.deepEqual(result, { ok: false, code: 'not_confirmed' });
    assert.equal('operations' in result, false);
  }
  for (const unit of [null, undefined, UNKNOWN_UNIT]) {
    assert.deepEqual(confirmFrame({ ...base, unit, confirmed: true }), { ok: false, code: 'unit_unknown' });
  }
  // GLB でも同じ: 形式上はメートルだが、確認なし・単位の指定なしでは採用しない
  assert.deepEqual(confirmFrame({ format: 'glb', size: [0.1, 0.05, 0.02], unit: 'm', up: '+z', confirmed: false }), { ok: false, code: 'not_confirmed' });
  assert.deepEqual(confirmFrame({ format: 'glb', size: [0.1, 0.05, 0.02], up: '+z', confirmed: true }), { ok: false, code: 'unit_unknown' });
  for (const unit of ['MM', 'ft', '', 'toString', 5, {}]) assert.deepEqual(confirmFrame({ ...base, unit, confirmed: true }), { ok: false, code: 'bad_unit' });
  for (const up of ['z', '+Z', 'up', null, undefined, 3]) assert.deepEqual(confirmFrame({ ...base, up, confirmed: true }), { ok: false, code: 'bad_up' });
});

test('確認: 換算後の最長辺が既存の大きさの範囲（5〜1000 mm）の外なら拒否する（範囲は広げない）', () => {
  const at = (longest, unit) => confirmFrame({ format: 'stl', size: [longest, 1, 1], unit, up: '+z', confirmed: true });
  assert.equal(at(SIZE_RANGE.min, 'mm').ok, true);
  assert.equal(at(SIZE_RANGE.max, 'mm').ok, true);
  assert.deepEqual(at(SIZE_RANGE.min - 0.01, 'mm'), { ok: false, code: 'out_of_range' });
  assert.deepEqual(at(SIZE_RANGE.max + 0.01, 'mm'), { ok: false, code: 'out_of_range' });
  assert.deepEqual(at(2, 'm'), { ok: false, code: 'out_of_range' }); // 2 m
  assert.deepEqual(at(0.1, 'mm'), { ok: false, code: 'out_of_range' }); // 0.1 mm
  assert.equal(at(0.1, 'm').ok, true);
});

test('確認: 操作は既存の語彙（orient・scale）だけで、既存の検証を通り、適用すると換算どおりの mm 寸法になる', () => {
  const mesh = box([0.1, 0.05, 0.02]); // メートルで 100 × 50 × 20 mm
  for (const [unit, expected] of [['m', [100, 50, 20]], ['cm', [1, 0.5, 0.2]], ['in', [2.54, 1.27, 0.508]]]) {
    const result = confirmFrame({ format: 'glb', size: sizeOf(mesh), unit, up: '+z', confirmed: true });
    if (unit !== 'm') { assert.deepEqual(result, { ok: false, code: 'out_of_range' }); continue; }
    assert.equal(result.ok, true);
    assert.deepEqual(result.operations, [{ op: 'scale', axis: 'longest', to: 100 }]);
    const validated = validateOperations(result.operations.map((operation) => ({ ...operation })));
    assert.equal(validated.ok, true, validated.message);
    assert.equal(hasSizing(validated.operations), true);
    const { mesh: out } = applyOperations(mesh, validated.operations);
    sizeOf(out).forEach((value, k) => near(value, expected[k], 1e-9));
  }
});

test('確認: 上の向きを変えると orient が先に入り、適用後はその向きが Z になる（大きさは変わらない）', () => {
  const mesh = box([30, 60, 90]);
  const expected = { '+z': [30, 60, 90], '-z': [30, 60, 90], '+y': [30, 90, 60], '-y': [30, 90, 60], '+x': [90, 60, 30], '-x': [90, 60, 30] };
  for (const up of UPS) {
    const result = confirmFrame({ format: 'obj', size: sizeOf(mesh), unit: 'mm', up, confirmed: true });
    assert.equal(result.ok, true);
    assert.deepEqual(result.operations, up === READER_UP ? [{ op: 'scale', axis: 'longest', to: 90 }] : [{ op: 'orient', up }, { op: 'scale', axis: 'longest', to: 90 }]);
    const validated = validateOperations(result.operations.map((operation) => ({ ...operation })));
    assert.equal(validated.ok, true, validated.message);
    const { mesh: out } = applyOperations(mesh, validated.operations);
    sizeOf(out).forEach((value, k) => near(value, expected[up][k], 1e-9));
    assert.equal(result.frame.upSource, 'user', 'OBJ は形式が上の向きを決めていないので、変えなくても利用者が決めた扱い');
  }
});

test('記録: 形式上の値と利用者が確認した値を別の欄に持ち、誰が決めたかが残る', () => {
  const glb = confirmFrame({ format: 'glb', size: [0.1, 0.05, 0.02], unit: 'm', up: '+z', confirmed: true }).frame;
  assert.deepEqual(glb, {
    version: FRAME_VERSION, format: 'glb', formatUnit: 'm', formatUp: '+z', formatUpNative: '+y', unit: 'm', unitSource: 'format', mmPerUnit: 1000,
    up: '+z', upSource: 'format', sourceSize: [0.1, 0.05, 0.02], scale: { axis: 'longest', exactMm: 100, to: 100, roundingMm: 0, ratio: 1 },
  });
  // GLB でも、利用者が形式と違う単位・向きを選んだら user と記録する（形式上の値は残す）
  const overridden = confirmFrame({ format: 'glb', size: [100, 50, 20], unit: 'mm', up: '+x', confirmed: true }).frame;
  assert.equal(overridden.formatUnit, 'm');
  assert.equal(overridden.unitSource, 'user');
  assert.equal(overridden.upSource, 'user');
  const stl = confirmFrame({ format: 'stl', size: [100, 50, 20], unit: 'mm', up: '+z', confirmed: true }).frame;
  assert.equal(stl.formatUnit, null);
  assert.equal(stl.formatUp, null);
  assert.equal(stl.unitSource, 'user');
  assert.equal(stl.upSource, 'user');
  assert.ok(Object.isFrozen(glb) && Object.isFrozen(glb.scale) && Object.isFrozen(glb.sourceSize));
});

test('記録: 入力の配列をあとで書き換えても、記録は変わらない', () => {
  const size = [100, 50, 20];
  const { frame } = confirmFrame({ format: 'stl', size, unit: 'mm', up: '+z', confirmed: true });
  size[0] = 999;
  assert.deepEqual(frame.sourceSize, [100, 50, 20]);
});

test('既知の制約: scale の丸め（0.1 mm）で生じる差を記録し、適用後の実寸はその比だけずれる', () => {
  const mesh = box([1.0016, 0.5, 0.2]); // インチで最長辺 25.44064 mm
  const result = confirmFrame({ format: 'stl', size: sizeOf(mesh), unit: 'in', up: '+z', confirmed: true });
  assert.equal(result.ok, true);
  near(result.frame.scale.exactMm, 25.44064, 1e-9);
  assert.equal(result.frame.scale.to, 25.4);
  near(result.frame.scale.roundingMm, 25.4 - 25.44064, 1e-9);
  near(result.frame.scale.ratio, 25.4 / 25.44064, 1e-12);
  const { mesh: out } = applyOperations(mesh, validateOperations(result.operations.map((operation) => ({ ...operation }))).operations);
  const [x, y] = sizeOf(out);
  near(x, 25.4, 1e-9);
  near(y, 0.5 * 25.4 * result.frame.scale.ratio, 1e-9); // 12.7 mm ではなく、比だけ小さい
  assert.ok(Math.abs(y - 12.7) > 0.01, '丸めのずれが実寸に出ることを固定する（直すときはこの試験を変える）');
});

test('検査: 確認していない取込は操作が無く、既存の検査で「大きさが未定」となり書き出せない。確認後は未定でなくなる', () => {
  const mesh = box([0.1, 0.05, 0.02]);
  const before = assetReport({ operations: [], material: 'PLA' }, applyOperations(mesh, []).mesh, printer);
  assert.equal(before.exportable, false);
  assert.ok(before.issues.some((issue) => issue.id === 'unsized' && issue.level === 'error'));
  const { operations } = confirmFrame({ format: 'glb', size: sizeOf(mesh), unit: 'm', up: '+z', confirmed: true });
  const validated = validateOperations(operations.map((operation) => ({ ...operation }))).operations;
  const after = assetReport({ operations: validated, material: 'PLA' }, applyOperations(mesh, validated).mesh, printer);
  assert.equal(after.issues.some((issue) => issue.id === 'unsized'), false);
  sizeOf(applyOperations(mesh, validated).mesh).forEach((value, k) => near(value, [100, 50, 20][k], 1e-9));
});

test('通し: アプリの GLB（メートル）を読み取り、メートルと確認すると元の mm 寸法に戻る', () => {
  const original = box([120, 80, 40]);
  const bytes = new Uint8Array(toGlb(original, { name: 'frame' })); // toGlb は mm → m（1/1000）
  const read = parseMesh(bytes);
  const mesh = read.mesh ?? read;
  const size = sizeOf(mesh);
  near(Math.max(...size), 0.12, 1e-6);
  const candidates = unitCandidates({ format: 'glb', size });
  assert.equal(candidates.candidates.find((c) => c.declaredByFormat).unit, 'm');
  const { operations } = confirmFrame({ format: 'glb', size, unit: 'm', up: '+z', confirmed: true });
  const { mesh: out } = applyOperations(mesh, validateOperations(operations.map((operation) => ({ ...operation }))).operations);
  sizeOf(out).forEach((value, k) => near(value, [120, 80, 40][k], 1e-3));
});

test('確認: 「分からない」は、最長辺を直接指定したときだけ成立し、単位は不明（null）のまま記録する', () => {
  const mesh = box([3, 2, 1]);
  const base = { format: 'stl', size: sizeOf(mesh), up: '+y', confirmed: true };
  assert.deepEqual(confirmFrame({ ...base, unit: UNKNOWN_UNIT }), { ok: false, code: 'unit_unknown' });
  for (const longestMm of [NaN, Infinity, '120', null]) assert.deepEqual(confirmFrame({ ...base, unit: UNKNOWN_UNIT, longestMm }), { ok: false, code: 'bad_longest' });
  assert.deepEqual(confirmFrame({ ...base, unit: UNKNOWN_UNIT, longestMm: 4 }), { ok: false, code: 'out_of_range' });
  assert.deepEqual(confirmFrame({ ...base, unit: UNKNOWN_UNIT, longestMm: 1001 }), { ok: false, code: 'out_of_range' });
  // 単位を選んだのに大きさの直接指定もある、は受け付けない（どちらで決めたかが曖昧になる）
  assert.deepEqual(confirmFrame({ ...base, unit: 'mm', longestMm: 120 }), { ok: false, code: 'conflicting_size' });
  const result = confirmFrame({ ...base, unit: UNKNOWN_UNIT, longestMm: 120 });
  assert.equal(result.ok, true);
  assert.equal(result.frame.unit, null);
  assert.equal(result.frame.mmPerUnit, null);
  assert.equal(result.frame.unitSource, 'user');
  assert.equal(result.frame.up, '+y');
  assert.equal(result.frame.upSource, 'user');
  assert.deepEqual(result.frame.scale, { axis: 'longest', exactMm: 120, to: 120, roundingMm: 0, ratio: 1 });
  assert.deepEqual(result.operations, [{ op: 'orient', up: '+y' }, { op: 'scale', axis: 'longest', to: 120 }]);
  const { mesh: out } = applyOperations(mesh, validateOperations(result.operations.map((operation) => ({ ...operation }))).operations);
  sizeOf(out).forEach((value, k) => near(value, [120, 40, 80][k], 1e-9));
  // 記録の検査と、操作の作り直しも通る
  const actual = { format: 'stl', size: sizeOf(mesh) };
  assert.deepEqual(validateFrame(JSON.parse(JSON.stringify(result.frame)), actual), { ok: true, frame: result.frame });
  assert.deepEqual(frameOperations(JSON.parse(JSON.stringify(result.frame)), actual), { ok: true, operations: result.operations });
});

test('確認: GLB の形式上の上（ファイルの中では +Y）は、読み取り後の +z として示す。formatUp をそのまま渡しても形は倒れない', () => {
  const original = box([120, 80, 40]); // 高さ 40
  const read = parseMesh(new Uint8Array(toGlb(original, { name: 'frame' })));
  const mesh = read.mesh ?? read;
  const size = sizeOf(mesh);
  const candidates = unitCandidates({ format: 'glb', size });
  const result = confirmFrame({ format: 'glb', size, unit: 'm', up: candidates.formatUp, confirmed: true });
  assert.equal(result.ok, true);
  assert.equal(result.operations.some((operation) => operation.op === 'orient'), false);
  assert.equal(result.frame.upSource, 'format');
  const { mesh: out } = applyOperations(mesh, validateOperations(result.operations.map((operation) => ({ ...operation }))).operations);
  near(sizeOf(out)[2], 40, 1e-3); // 高さは 40 のまま
  // ファイルの中の値（'+y'）を orient に渡すと倒れる。だから formatUp とは別の欄（formatUpNative）に分けてある
  const wrong = confirmFrame({ format: 'glb', size, unit: 'm', up: candidates.formatUpNative, confirmed: true });
  assert.equal(wrong.frame.upSource, 'user');
  const { mesh: tipped } = applyOperations(mesh, validateOperations(wrong.operations.map((operation) => ({ ...operation }))).operations);
  near(sizeOf(tipped)[2], 80, 1e-3);
});

test('丸め: 計算の誤差しか無いときは差を 0 と記録する（3 インチ = 76.2 mm）', () => {
  const { frame } = confirmFrame({ format: 'stl', size: [3, 1, 1], unit: 'in', up: '+z', confirmed: true });
  assert.equal(frame.scale.to, 76.2);
  assert.equal(frame.scale.roundingMm, 0);
  assert.equal(frame.scale.ratio, 1);
});

test('入力の読み取りは 1 回: 読むたびに値が変わる配列でも、記録の外寸と目標が食い違わない', () => {
  let reads = 0;
  const shifting = new Proxy([10, 10, 10], { get: (target, key, receiver) => (key === '0' ? (reads++ === 0 ? 10 : 500) : Reflect.get(target, key, receiver)) });
  const result = confirmFrame({ format: 'stl', size: shifting, unit: 'mm', up: '+z', confirmed: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.frame.sourceSize, [10, 10, 10]);
  assert.equal(result.frame.scale.to, 10);
  // 欠けのある配列・余計な長さは拒否
  // eslint-disable-next-line no-sparse-arrays
  assert.deepEqual(confirmFrame({ format: 'stl', size: [10, , 10], unit: 'mm', up: '+z', confirmed: true }), { ok: false, code: 'bad_size' });
  assert.deepEqual(confirmFrame({ format: 'stl', size: [10, 10, 10, 10], unit: 'mm', up: '+z', confirmed: true }), { ok: false, code: 'bad_size' });
  // -0 は 0 にそろえる（JSON の往復で符号が変わっても、記録の検査が食い違わない）
  assert.ok(Object.is(confirmFrame({ format: 'stl', size: [10, -0, 10], unit: 'mm', up: '+z', confirmed: true }).frame.sourceSize[1], 0));
});

test('記録の検査: null（記録なし = 不明）は受け付けて推測しない。正しい記録は実物と照合して通り、操作を作り直せる', () => {
  assert.deepEqual(validateFrame(null), { ok: true, frame: null });
  assert.deepEqual(frameOperations(null), { ok: true, operations: [] });
  const actual = { format: 'obj', size: [30, 60, 90] };
  const { frame, operations } = confirmFrame({ ...actual, unit: 'cm', up: '-y', confirmed: true });
  const stored = JSON.parse(JSON.stringify(frame));
  assert.deepEqual(validateFrame(stored, actual), { ok: true, frame });
  assert.deepEqual(frameOperations(stored, actual), { ok: true, operations });
});

test('記録の検査: 実物（形式・読み取り後の外寸）が無ければ通さず、実物と違う記録は拒否する（外寸と目標をそろえた書き換え・形式の書き換え）', () => {
  const actual = { format: 'stl', size: [20, 10, 10] };
  const good = JSON.parse(JSON.stringify(confirmFrame({ ...actual, unit: 'mm', up: '+z', confirmed: true }).frame));
  for (const missing of [undefined, null, {}, { format: 'stl' }, { size: [20, 10, 10] }, { format: '3mf', size: [20, 10, 10] }, { format: 'stl', size: [20, 10] }]) {
    assert.deepEqual(validateFrame(good, missing), { ok: false, code: 'actual_required' });
    assert.deepEqual(frameOperations(good, missing), { ok: false, code: 'actual_required' });
  }
  // 実際は 20 mm の形を、200 mm と記録する（外寸・目標・比をそろえてあり、記録の中だけなら矛盾が無い）
  const inflated = JSON.parse(JSON.stringify(confirmFrame({ format: 'stl', size: [200, 10, 10], unit: 'mm', up: '+z', confirmed: true }).frame));
  assert.deepEqual(validateFrame(inflated, { format: 'stl', size: [200, 10, 10] }).ok, true, '記録の中だけなら矛盾は無い');
  assert.deepEqual(validateFrame(inflated, actual), { ok: false, code: 'mismatch' });
  assert.deepEqual(frameOperations(inflated, actual), { ok: false, code: 'mismatch' });
  // 形式の書き換え（STL と OBJ はどちらも形式上の値が null なので、記録の中だけでは見分けられない）
  const reformatted = { ...good, format: 'obj' };
  assert.deepEqual(validateFrame(reformatted, { format: 'obj', size: [20, 10, 10] }).ok, true);
  assert.deepEqual(validateFrame(reformatted, actual), { ok: false, code: 'mismatch' });
});

test('記録の検査: 未知の版・未知のキー・欠け・型違い・値の食い違い（係数や丸めだけの書き換え）を拒否する', () => {
  const actual = { format: 'glb', size: [0.1, 0.05, 0.02] };
  const good = () => JSON.parse(JSON.stringify(confirmFrame({ ...actual, unit: 'm', up: '+z', confirmed: true }).frame));
  assert.equal(validateFrame(good(), actual).ok, true);
  const bad = (change, code) => {
    const frame = good();
    change(frame);
    assert.deepEqual(validateFrame(frame, actual), { ok: false, code });
    assert.deepEqual(frameOperations(frame, actual), { ok: false, code });
  };
  bad((f) => { f.version = 2; }, 'unsupported_version');
  bad((f) => { f.version = '1'; }, 'unsupported_version');
  bad((f) => { f.extra = 1; }, 'bad_shape');
  bad((f) => { delete f.up; }, 'bad_shape');
  bad((f) => { delete f.formatUpNative; }, 'bad_shape');
  bad((f) => { f.scale.extra = 1; }, 'bad_shape');
  bad((f) => { f.scale = null; }, 'bad_shape');
  bad((f) => { f.mmPerUnit = 1; }, 'inconsistent'); // 単位はメートルのまま、係数だけ mm に
  bad((f) => { f.scale.to = 250; }, 'inconsistent'); // 目標だけ書き換え
  bad((f) => { f.scale.ratio = 2; }, 'inconsistent');
  bad((f) => { f.scale.roundingMm = 0.05; }, 'inconsistent');
  bad((f) => { f.unitSource = 'user'; }, 'inconsistent'); // 形式上の単位をそのまま使ったのに user
  bad((f) => { f.unitSource = 'provider'; }, 'inconsistent');
  bad((f) => { f.upSource = 'user'; }, 'inconsistent');
  bad((f) => { f.formatUnit = null; }, 'inconsistent');
  bad((f) => { f.formatUp = '+y'; }, 'inconsistent');
  bad((f) => { f.formatUpNative = null; }, 'inconsistent');
  bad((f) => { f.unit = 'unknown'; }, 'inconsistent');
  bad((f) => { f.unit = 'mm'; }, 'inconsistent'); // 0.1 mm は範囲外
  bad((f) => { f.up = 'top'; }, 'inconsistent');
  bad((f) => { f.unit = null; }, 'inconsistent'); // 直接指定の記録に見せかける（係数・出どころが合わない）
  bad((f) => { f.sourceSize = [0.1, 0.05]; }, 'mismatch');
  bad((f) => { f.sourceSize = [2000, 1, 1]; }, 'mismatch');
  bad((f) => { f.format = 'stl'; }, 'mismatch');
  for (const value of [undefined, 1, 'frame', [], new Map(), Object.create({ version: 1 })]) assert.deepEqual(validateFrame(value, actual), { ok: false, code: 'bad_shape' });
  // アクセサ（読むたびに値が変わりうる）を持つ記録は読まない
  const accessor = good();
  Object.defineProperty(accessor, 'unit', { get: () => 'm', enumerable: true });
  assert.deepEqual(validateFrame(accessor, actual), { ok: false, code: 'bad_shape' });
});
