// 表示上限の判定と取込確認の要約（Phase 6.5 の取込契約）。純関数だけを確かめる（取込 API・画面への結線は別の作業）。
// 入力のメッシュは試験の中で組み立てる（試験用のファイルは置かない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { COMPLETENESS_NOTICE, DISPLAY_BLOCKS, DISPLAY_LIMITS, DISPLAY_ORIGINS, DISPLAY_STAGES, displayGate, intakeSummary } from '../shared/mesh/intake-gate.js';
import { UNKNOWN_UNIT, confirmFrame } from '../shared/mesh/intake-frame.js';
import { MESH_FORMATS, parseMesh } from '../shared/mesh/formats.js';
import { checkMesh, meshIssues } from '../shared/mesh/check.js';
import { toGlb, toStl } from '../shared/geometry/export.js';
import { PREVIEW_MAX_TRIANGLES, PREVIEW_MAX_VERTICES } from '../server/gen/api.js';
import { PREVIEW_LIMITS } from '../web/js/gen.js';

const T = DISPLAY_LIMITS.triangles;
const V = DISPLAY_LIMITS.vertices;
const FORBIDDEN = ['問題ありません', '正常', 'OK', '安全', '大丈夫'];
const MM_NUMBER = /\d\s*mm/;

const isDeepFrozen = (value) => {
  if (value === null || typeof value !== 'object') return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(isDeepFrozen);
};

// 外寸 size の直方体（閉じていて、面は外向き）。offset だけ X にずらす。
const box = (size, offset = 0) => ({
  v: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map((p) => p.map((n, k) => n * size[k] + (k === 0 ? offset : 0))),
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});
const join = (...meshes) => {
  const v = [];
  const f = [];
  for (const mesh of meshes) {
    const base = v.length;
    v.push(...mesh.v);
    f.push(...mesh.f.map((t) => t.map((i) => i + base)));
  }
  return { v, f };
};
// 離れた 2 つの立方体（20 mm と 10 mm、間は 10 mm）。外寸 40 × 20 × 20
const twoCubes = () => join(box([20, 20, 20]), box([10, 10, 10], 30));

const asciiStl = (mesh) => {
  const lines = ['solid two'];
  for (const t of mesh.f) {
    lines.push(' facet normal 0 0 0', '  outer loop');
    for (const i of t) lines.push(`   vertex ${mesh.v[i].join(' ')}`);
    lines.push('  endloop', ' endfacet');
  }
  lines.push('endsolid two', '');
  return new TextEncoder().encode(lines.join('\n'));
};
const obj = (mesh) => new TextEncoder().encode([
  ...mesh.v.map((p) => `v ${p.join(' ')}`),
  ...mesh.f.map((t) => `f ${t.map((i) => i + 1).join(' ')}`),
  '',
].join('\n'));

// 4 つのファイルの種類（GLB / バイナリ STL / ASCII STL / OBJ）。読み取りの format は 3 つ（ASCII STL も 'stl'）。
const FILES = Object.freeze({
  glb: () => new Uint8Array(toGlb(twoCubes(), { name: 'gate' })), // toGlb は mm → m（1/1000）
  'stl-binary': () => new Uint8Array(toStl(twoCubes())),
  'stl-ascii': () => asciiStl(twoCubes()),
  obj: () => obj(twoCubes()),
});

/** 既存の読み取りと検査から、要約に渡す値を作る（呼び出し側がするはずの手順）。 */
function intake(bytes) {
  const read = parseMesh(bytes);
  const check = checkMesh(read.mesh);
  return {
    read,
    check,
    base: {
      format: read.format,
      triangles: check.triangles,
      vertices: check.vertices,
      components: check.components,
      bounds: { min: check.min, max: check.max },
    },
  };
}

// ---------- displayGate ----------

test('表示上限: 値は server/gen/api.js の PREVIEW_MAX_* と web/js/gen.js の PREVIEW_LIMITS と同じ（離れたら落ちる）', async () => {
  assert.deepEqual(DISPLAY_LIMITS, { triangles: 150_000, vertices: 450_000 });
  assert.ok(Object.isFrozen(DISPLAY_LIMITS));
  assert.equal(DISPLAY_LIMITS.triangles, PREVIEW_MAX_TRIANGLES);
  assert.equal(DISPLAY_LIMITS.vertices, PREVIEW_MAX_VERTICES);
  assert.equal(DISPLAY_LIMITS.triangles, PREVIEW_LIMITS.triangles);
  assert.equal(DISPLAY_LIMITS.vertices, PREVIEW_LIMITS.vertices);
  // 画面側は import できても、書かれている数値でも照合する（取り違えた定数を import していないか）
  const source = await readFile(new URL('../web/js/gen.js', import.meta.url), 'utf8');
  const literal = source.match(/export const PREVIEW_LIMITS = \{ triangles: ([\d_]+), vertices: ([\d_]+)/);
  assert.ok(literal, 'web/js/gen.js の PREVIEW_LIMITS の書き方が変わった');
  assert.equal(Number(literal[1].replaceAll('_', '')), DISPLAY_LIMITS.triangles);
  assert.equal(Number(literal[2].replaceAll('_', '')), DISPLAY_LIMITS.vertices);
});

test('表示上限: ちょうど上限は通し、+1 で止める（面・頂点それぞれ、両方）', () => {
  const at = (triangles, vertices) => displayGate({ triangles, vertices, origin: 'user', stage: 'intake' });
  for (const [triangles, vertices, within] of [
    [T - 1, 0, true], [T, 0, true], [T + 1, 0, false],
    [0, V - 1, true], [0, V, true], [0, V + 1, false],
    [T, V, true], [T + 1, V + 1, false], [0, 0, true],
    [Number.MAX_SAFE_INTEGER, 0, false],
  ]) {
    const result = at(triangles, vertices);
    assert.equal(result.withinLimit, within, `${triangles} / ${vertices}`);
    assert.equal(result.code, within ? 'within_limit' : 'display_limit_user', `${triangles} / ${vertices}`);
  }
});

test('表示上限: 出どころ × 段階のすべての組み合わせで、上限内は proceed、超過は契約どおりに止める', () => {
  const expected = {
    'user/intake': { code: 'display_limit_user', action: 'reject', keepOriginal: false },
    'generated/intake': { code: 'display_limit_generated', action: 'hold', keepOriginal: true },
    'user/processed': { code: 'display_limit_processed', action: 'revert', keepOriginal: true },
    'generated/processed': { code: 'display_limit_processed', action: 'revert', keepOriginal: true },
  };
  assert.equal(DISPLAY_ORIGINS.length * DISPLAY_STAGES.length, Object.keys(expected).length);
  for (const origin of DISPLAY_ORIGINS) {
    for (const stage of DISPLAY_STAGES) {
      const within = displayGate({ triangles: T, vertices: V, origin, stage });
      assert.deepEqual({ ...within, text: undefined }, {
        ok: true, code: 'within_limit', withinLimit: true, action: 'proceed', blocks: [], keepOriginal: false, keepConfirmed: false, text: undefined,
      }, `${origin}/${stage}`);
      assert.ok(Object.isFrozen(within) && Object.isFrozen(within.blocks));
      assert.match(within.text, /形の検査は別/);

      for (const [triangles, vertices] of [[T + 1, 0], [0, V + 1], [T + 1, V + 1]]) {
        const result = displayGate({ triangles, vertices, origin, stage });
        const want = expected[`${origin}/${stage}`];
        assert.equal(result.ok, false);
        assert.equal(result.withinLimit, false);
        assert.equal(result.code, want.code, `${origin}/${stage}`);
        assert.equal(result.action, want.action, `${origin}/${stage}`);
        assert.equal(result.keepOriginal, want.keepOriginal, `${origin}/${stage}`);
        // 止めるときは常に、確定版を置き換えない・表示に依存する操作をすべて止める
        assert.equal(result.keepConfirmed, true);
        assert.deepEqual(result.blocks, ['edit', 'confirm_save', 'export']);
        assert.ok(Object.isFrozen(result) && Object.isFrozen(result.blocks));
        // どちらが何件で、上限が何件か
        if (triangles > T) assert.ok(result.text.includes(`面 ${(T + 1).toLocaleString('en-US')}（上限 ${T.toLocaleString('en-US')}）`), result.text);
        else assert.ok(!result.text.includes('面 '), result.text);
        if (vertices > V) assert.ok(result.text.includes(`頂点 ${(V + 1).toLocaleString('en-US')}（上限 ${V.toLocaleString('en-US')}）`), result.text);
        else assert.ok(!result.text.includes('頂点 '), result.text);
        // 簡略化して取り込む、とは書かない
        assert.ok(!/簡略/.test(result.text), result.text);
        if (want.action !== 'reject') assert.ok(result.text.includes('表示不可・未確認'), result.text);
        if (want.action === 'hold') assert.ok(result.text.includes('原本と費用の記録は残します'), result.text);
        if (want.action === 'revert') assert.ok(result.text.includes('直前の確定版'), result.text);
        for (const word of FORBIDDEN) assert.ok(!result.text.includes(word), `${word}: ${result.text}`);
      }
    }
  }
  // 止める操作の語彙そのものも凍結されている
  assert.ok(Object.isFrozen(DISPLAY_BLOCKS));
});

test('表示上限: 読めない入力は bad_input で止める（通す側に倒さない）', () => {
  const ok = { triangles: 10, vertices: 10, origin: 'user', stage: 'intake' };
  const revoked = Proxy.revocable({ ...ok }, {});
  revoked.revoke();
  const cases = [
    null, undefined, 0, 'x', true, [],
    ...[NaN, -1, -0.5, 1.5, '10', null, undefined, Infinity, 2 ** 53, 10n, {}].flatMap((bad) => [{ ...ok, triangles: bad }, { ...ok, vertices: bad }]),
    { ...ok, origin: 'other' }, { ...ok, origin: null }, { ...ok, origin: 'USER' }, { ...ok, origin: undefined },
    { ...ok, stage: 'export' }, { ...ok, stage: null }, { ...ok, stage: ['intake'] },
    { ...ok, get triangles() { throw new Error('boom'); } },
    new Proxy(ok, { get() { throw new Error('boom'); } }),
    revoked.proxy,
  ];
  for (const input of cases) {
    const result = displayGate(input);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'bad_input');
    // 判定できなかっただけで、破棄の指示ではない（reject にしない。原本・費用記録を残す側）
    assert.equal(result.action, 'invalid');
    assert.equal(result.keepOriginal, true);
    assert.equal(result.withinLimit, false);
    assert.deepEqual(result.blocks, ['edit', 'confirm_save', 'export']);
    assert.equal(result.keepConfirmed, true);
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.blocks));
  }
  // 出どころ・段階が読めても、件数が壊れていれば invalid（生成出力を reject = 捨てる、と読ませない）
  for (const origin of DISPLAY_ORIGINS) for (const stage of DISPLAY_STAGES) {
    const result = displayGate({ triangles: NaN, vertices: 1, origin, stage });
    assert.deepEqual([result.code, result.action, result.keepOriginal, result.keepConfirmed], ['bad_input', 'invalid', true, true], `${origin}/${stage}`);
  }
  // 継承された値は読まない（Object.prototype の汚染で通る経路を作らない）
  assert.equal(displayGate(Object.create(ok)).code, 'bad_input');
  assert.equal(displayGate(Object.assign(Object.create({ triangles: 10 }), { vertices: 10, origin: 'user', stage: 'intake' })).code, 'bad_input');
  // -0 は 0 と同じ（非負の安全な整数）
  assert.equal(displayGate({ ...ok, triangles: -0 }).code, 'within_limit');
});

test('表示上限: 入力は一度だけ読む（読むたびに値が変わる入力で、検査した値と判定に使う値が食い違わない）', () => {
  let reads = 0;
  const shifty = new Proxy({ triangles: 0, vertices: 0, origin: 'user', stage: 'intake' }, {
    get(target, key) {
      if (key === 'triangles') {
        reads += 1;
        return reads === 1 ? 10 : T + 1; // 1 回目は上限内、2 回目以降は超過
      }
      if (key === 'vertices') return 10;
      return target[key];
    },
  });
  const result = displayGate(shifty);
  assert.equal(reads, 1);
  assert.equal(result.code, 'within_limit');
  assert.ok(result.text.includes('面 10 /'), result.text);
});

// ---------- intakeSummary ----------

const cubeBase = (format = 'stl') => ({
  format, triangles: 24, vertices: 16, components: 2, bounds: { min: [0, 0, 0], max: [40, 20, 20] },
});

test('要約: 単位が確認済みなら mm の外寸を示し、単位の条件は満たす（検査の合否は別）', () => {
  const base = cubeBase();
  const frame = confirmFrame({ format: 'stl', size: [40, 20, 20], unit: 'mm', up: '+z', confirmed: true });
  const result = intakeSummary({ ...base, frame });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'unit_confirmed');
  assert.deepEqual(result.size, [40, 20, 20]);
  assert.deepEqual(result.unit, { state: 'confirmed', id: 'mm', formatUnit: null });
  assert.deepEqual(result.up, { state: 'confirmed', id: '+z', formatUp: null });
  assert.equal(result.unitAllowsExport, true);
  assert.equal('exportable' in result, false);
  assert.ok(result.lines.includes('外寸: 40.0 × 20.0 × 20.0 mm'), result.lines.join('\n'));
  assert.ok(result.notices.some((text) => text.includes('形の検査の結果で決まります')));

  // インチを選び、Y を上にすると、外寸は換算と向きの入れ替えを反映する（既存の orient・scale と同じ結果）
  const inch = intakeSummary({ ...base, bounds: { min: [0, 0, 0], max: [4, 2, 1] }, frame: confirmFrame({ format: 'stl', size: [4, 2, 1], unit: 'in', up: '+y', confirmed: true }) });
  assert.equal(inch.ok, true);
  assert.deepEqual(inch.size, [101.6, 25.4, 50.8]);
  assert.deepEqual(inch.unit, { state: 'confirmed', id: 'in', formatUnit: null });
  assert.equal(inch.up.id, '+y');
  assert.ok(inch.lines.includes('外寸: 101.6 × 25.4 × 50.8 mm'), inch.lines.join('\n'));

  // GLB は形式上メートル。確認したら確定（formatUnit は記録として残す）
  const glb = intakeSummary({ ...cubeBase('glb'), bounds: { min: [0, 0, 0], max: [0.04, 0.02, 0.02] }, frame: confirmFrame({ format: 'glb', size: [0.04, 0.02, 0.02], unit: 'm', up: '+z', confirmed: true }) });
  assert.equal(glb.ok, true);
  assert.deepEqual(glb.size, [40, 20, 20]);
  assert.deepEqual(glb.unit, { state: 'confirmed', id: 'm', formatUnit: 'm' });
});

test('要約: 「分からない」で大きさを直接指定したときは、単位は不明のまま、指定した大きさの mm 外寸を示す', () => {
  const frame = confirmFrame({ format: 'obj', size: [40, 20, 20], unit: UNKNOWN_UNIT, longestMm: 120, up: '+z', confirmed: true });
  const result = intakeSummary({ ...cubeBase('obj'), frame });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'size_specified');
  assert.deepEqual(result.unit, { state: 'size_specified', id: null, formatUnit: null });
  assert.deepEqual(result.size, [120, 60, 60]);
  assert.equal(result.unitAllowsExport, true);
});

test('要約: 単位が未確認・不明なら mm と仮定しない（外寸は null、文に mm の数値を出さない、単位の条件を満たさない）', () => {
  const size = [40, 20, 20];
  const frames = {
    unconfirmed: [
      undefined,
      null,
      confirmFrame({ format: 'stl', size, unit: 'mm', up: '+z', confirmed: false }), // not_confirmed
      confirmFrame({ format: 'stl', size, unit: 'm', up: '+z', confirmed: true }), // out_of_range（40 m）
    ],
    unknown: [
      confirmFrame({ format: 'stl', size, unit: UNKNOWN_UNIT, up: '+z', confirmed: true }), // unit_unknown
      confirmFrame({ format: 'stl', size, unit: null, up: '+z', confirmed: true }),
    ],
  };
  assert.equal(frames.unconfirmed[2].code, 'not_confirmed');
  assert.equal(frames.unconfirmed[3].code, 'out_of_range');
  assert.equal(frames.unknown[0].code, 'unit_unknown');
  for (const [state, list] of Object.entries(frames)) {
    for (const frame of list) {
      for (const format of MESH_FORMATS) {
        const result = intakeSummary({ ...cubeBase(format), ...(frame === undefined ? {} : { frame }) });
        assert.equal(result.ok, true, `${state} ${format}`);
        assert.equal(result.code, state === 'unknown' ? 'unit_unknown' : 'unit_unconfirmed');
        assert.equal(result.size, null);
        assert.equal(result.unit.state, state);
        assert.equal(result.unit.id, null);
        assert.equal(result.unit.formatUnit, format === 'glb' ? 'm' : null);
        assert.deepEqual(result.up, { state: 'unconfirmed', id: null, formatUp: format === 'glb' ? '+z' : null });
        assert.equal(result.unitAllowsExport, false);
        const text = [...result.lines, ...result.notices].join('\n');
        assert.ok(!MM_NUMBER.test(text), text);
        // 読み取った単位なしの外寸（40・20）も、mm と読める形で出さない
        assert.ok(!/40|20\.0/.test(result.lines.join('\n')), result.lines.join('\n'));
        assert.ok(result.notices.some((t) => t.includes('書き出せません')), text);
        if (state === 'unknown') assert.ok(result.notices.some((t) => t.includes('mm とは仮定しません')), text);
      }
    }
  }
});

test('要約: どの形式・どの単位の状態でも、完全性は not_guaranteed で、完全性の注意が先頭にある。確認は常に要る', () => {
  const size = [40, 20, 20];
  for (const format of MESH_FORMATS) {
    const bounds = format === 'glb' ? { min: [0, 0, 0], max: [0.04, 0.02, 0.02] } : { min: [0, 0, 0], max: size };
    const actualSize = format === 'glb' ? [0.04, 0.02, 0.02] : size;
    const unit = format === 'glb' ? 'm' : 'mm';
    for (const frame of [
      null,
      confirmFrame({ format, size: actualSize, unit: UNKNOWN_UNIT, up: '+z', confirmed: true }),
      confirmFrame({ format, size: actualSize, unit, up: '+z', confirmed: true }),
      confirmFrame({ format, size: actualSize, unit: UNKNOWN_UNIT, longestMm: 80, up: '-x', confirmed: true }),
    ]) {
      for (const components of [1, 2]) {
        const result = intakeSummary({ ...cubeBase(format), components, bounds, frame });
        assert.equal(result.ok, true, `${format} ${frame?.code ?? frame?.ok}`);
        assert.equal(result.completeness, 'not_guaranteed');
        assert.equal(result.notices[0], COMPLETENESS_NOTICE);
        assert.ok(result.notices[0].includes('元ファイルの完全性は形式上保証できません'));
        assert.equal(result.requiresConfirmation, true);
        assert.ok(isDeepFrozen(result), '返り値は凍結されている');
        const text = [...result.lines, ...result.notices].join('\n');
        for (const word of FORBIDDEN) assert.ok(!text.includes(word), `${word}: ${text}`);
      }
    }
  }
});

test('要約: 離れた部品が 2 つ以上なら注意を出す（拒否しない・印刷できることは保証しない）。1 つなら出さない', () => {
  const one = intakeSummary({ ...cubeBase(), components: 1 });
  assert.equal(one.ok, true);
  assert.ok(!one.notices.some((t) => t.includes('つながっていない部品')));
  for (const components of [2, 3, 24]) {
    const result = intakeSummary({ ...cubeBase(), components });
    assert.equal(result.ok, true);
    assert.equal(result.counts.components, components);
    const notice = result.notices.find((t) => t.includes('つながっていない部品'));
    assert.equal(notice, `つながっていない部品が ${components} 個あります（離れているか、重なっているだけでつながっていません）。意図した形か確認してください。印刷できることは保証しません。`);
  }
});

test('要約: 呼び出し側の注意（読み取りの notes など）は、固定の注意の後ろにそのまま並べる', () => {
  const result = intakeSummary({ ...cubeBase(), warnings: ['どの面にも使われていない頂点 3 個は読み込みませんでした。'] });
  assert.equal(result.ok, true);
  assert.equal(result.notices.at(-1), 'どの面にも使われていない頂点 3 個は読み込みませんでした。');
  assert.equal(result.notices[0], COMPLETENESS_NOTICE);
});

test('要約: 読めない入力・数の不正・実物と合わない単位の記録は bad_input で、数値や外寸を出さない', () => {
  const base = cubeBase();
  const good = confirmFrame({ format: 'stl', size: [40, 20, 20], unit: 'mm', up: '+z', confirmed: true });
  const revoked = Proxy.revocable({ ...base }, {});
  revoked.revoke();
  const cases = [
    null, undefined, 1, 'x', [],
    { ...base, format: 'stl-ascii' }, { ...base, format: '3mf' }, { ...base, format: null }, { ...base, format: 'STL' },
    ...['triangles', 'vertices', 'components'].flatMap((key) => [NaN, -1, 1.5, '24', null, undefined, Infinity, 2 ** 53].map((bad) => ({ ...base, [key]: bad }))),
    { ...base, triangles: 0 }, { ...base, vertices: 2 }, { ...base, components: 0 }, { ...base, components: 25 },
    { ...base, bounds: null }, { ...base, bounds: [40, 20, 20] }, { ...base, bounds: { min: [0, 0], max: [1, 1, 1] } },
    { ...base, bounds: { min: [0, 0, 0], max: [1, NaN, 1] } }, { ...base, bounds: { min: [1, 0, 0], max: [0, 1, 1] } },
    { ...base, bounds: { min: [0, 0, 0], max: [0, 0, 0] } }, { ...base, bounds: { min: [0, 0, 0], max: ['1', 1, 1] } },
    { ...base, bounds: { min: [-Number.MAX_VALUE, 0, 0], max: [Number.MAX_VALUE, 1, 1] } }, // 差が Infinity
    { ...base, warnings: 'note' }, { ...base, warnings: [1] }, { ...base, warnings: [''] }, { ...base, warnings: ['x'.repeat(501)] },
    { ...base, warnings: Array(33).fill('x') },
    // 単位の記録: 形が違う・実物（形式・外寸）と合わない・書き換えた
    { ...base, frame: 'mm' }, { ...base, frame: { ok: 'yes' } }, { ...base, frame: { ok: false } }, { ...base, frame: { ok: true } },
    { ...base, frame: { ok: true, frame: null } },
    { ...base, frame: good, bounds: { min: [0, 0, 0], max: [400, 200, 200] } },
    { ...base, format: 'obj', frame: good },
    { ...base, frame: { ok: true, frame: { ...good.frame, scale: { ...good.frame.scale, to: 400 } } } },
    { ...base, frame: { ok: true, frame: { ...good.frame, unit: 'in' } } },
    // 読むたびに例外を投げる入力
    { ...base, get components() { throw new Error('boom'); } },
    { ...base, bounds: { get min() { throw new Error('boom'); }, max: [1, 1, 1] } },
    { ...base, frame: { get ok() { throw new Error('boom'); } } },
    { ...base, frame: { ok: true, frame: new Proxy({ ...good.frame }, { get() { throw new Error('boom'); } }) } },
    new Proxy(base, { get() { throw new Error('boom'); } }),
    revoked.proxy,
  ];
  for (const [index, input] of cases.entries()) {
    const result = intakeSummary(input);
    assert.deepEqual(result, { ok: false, code: 'bad_input' }, `cases[${index}]`);
    assert.ok(Object.isFrozen(result));
  }
  // 単位の記録を JSON から読み戻したもの（保存された記録の形）は通る
  const restored = intakeSummary({ ...base, frame: { ok: true, frame: JSON.parse(JSON.stringify(good.frame)) } });
  assert.equal(restored.code, 'unit_confirmed');
});

test('要約: 入力は一度だけ読む（読むたびに値が変わる入力で、検査した値と示す値が食い違わない）', () => {
  let reads = 0;
  const base = cubeBase();
  const shifty = new Proxy(base, {
    get(target, key) {
      if (key === 'components') {
        reads += 1;
        return reads === 1 ? 1 : 0;
      }
      return target[key];
    },
  });
  const result = intakeSummary(shifty);
  assert.equal(reads, 1);
  assert.equal(result.ok, true);
  assert.equal(result.counts.components, 1);
});

// ---------- 統合: 既存の読み取り・検査から ----------

test('統合: 離れた立方体 2 個を 4 種類のファイル（GLB / バイナリ STL / ASCII STL / OBJ）にし、読み取り・検査の結果から要約を作る', () => {
  for (const [kind, make] of Object.entries(FILES)) {
    const { read, check, base } = intake(make());
    assert.equal(read.format, kind.startsWith('stl') ? 'stl' : kind);
    assert.equal(check.components, 2, kind);
    assert.equal(check.watertight, true, kind);
    // 既存の検査の components 警告はそのまま残る（この要約は置き換えない）
    assert.ok(meshIssues(check).some((issue) => issue.id === 'components' && issue.level === 'warn'), kind);

    // 未確認: mm の数値は出さない
    const pending = intakeSummary({ ...base, warnings: read.notes });
    assert.equal(pending.ok, true, kind);
    assert.equal(pending.size, null);
    assert.equal(pending.unitAllowsExport, false);
    assert.deepEqual(pending.counts, { triangles: 24, vertices: 16, components: 2 });
    assert.ok(!MM_NUMBER.test([...pending.lines, ...pending.notices].join('\n')));
    assert.ok(pending.notices.includes('つながっていない部品が 2 個あります（離れているか、重なっているだけでつながっていません）。意図した形か確認してください。印刷できることは保証しません。'), kind);
    assert.equal(pending.notices[0], COMPLETENESS_NOTICE);

    // 確認後: 換算した mm の外寸（元の 40 × 20 × 20 mm）
    const unit = read.format === 'glb' ? 'm' : 'mm';
    const frame = confirmFrame({ format: read.format, size: check.dimensions, unit, up: '+z', confirmed: true });
    assert.equal(frame.ok, true, kind);
    const confirmed = intakeSummary({ ...base, frame });
    assert.equal(confirmed.ok, true, kind);
    assert.equal(confirmed.code, 'unit_confirmed');
    assert.deepEqual(confirmed.size, [40, 20, 20], kind);
    assert.equal(confirmed.unitAllowsExport, true);
    assert.ok(confirmed.lines.includes('外寸: 40.0 × 20.0 × 20.0 mm'), confirmed.lines.join('\n'));
  }
});

test('統合: 表示上限の判定は、読み取った件数をそのまま渡せる（小さな形は上限内）', () => {
  const { check } = intake(FILES['stl-binary']());
  for (const origin of DISPLAY_ORIGINS) {
    const result = displayGate({ triangles: check.triangles, vertices: check.vertices, origin, stage: 'intake' });
    assert.equal(result.action, 'proceed');
  }
});

test('要約: 継承された欄は読まない（必須の欄も frame も、自身のプロパティだけ）', () => {
  const own = { format: 'stl', triangles: 12, vertices: 8, components: 1, bounds: { min: [0, 0, 0], max: [10, 20, 30] } };
  assert.equal(intakeSummary(own).code, 'unit_unconfirmed');
  assert.deepEqual(intakeSummary(Object.create(own)), { ok: false, code: 'bad_input' });
  // frame だけ継承させても、確認済みにならない
  const confirmed = confirmFrame({ format: 'stl', size: [10, 20, 30], unit: 'mm', up: '+z', confirmed: true });
  assert.equal(confirmed.ok, true);
  assert.equal(intakeSummary({ ...own, frame: confirmed }).unitAllowsExport, true);
  const inherited = Object.assign(Object.create({ frame: confirmed }), own);
  const result = intakeSummary(inherited);
  assert.deepEqual([result.code, result.unitAllowsExport, result.size], ['unit_unconfirmed', false, null]);
});
