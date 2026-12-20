// 外部のメッシュの読み取り（不信入力）で、読む量そのものに上限を置くこと。
// - GLB: 同じデータを多くのプリミティブ・ノードから参照しても、読む量（頂点のデータ・面の頂点の指定・モーフの差分）を数え、
//   上限を超えるものは、そのプリミティブを読み始める前に拒否する。プリミティブの延べの数・モーフの重みの数にも上限を置く。
//   1 つの頂点のデータを多数のノードが添字の範囲だけ分けて使う正当なものは、ノードの数によらず読む（形・拒否・通知は、共有をなくして
//   すべて変換したもの〔unshare〕と同じ。ただし面が参照する頂点だけを変換して、参照されない頂点が残るものは、「使われない頂点」の通知に
//   数を示さない〔延べになり、ファイルにある頂点の数を超えうるため〕）。頂点の変換は、すべて変換するものと参照された頂点だけを変換するものを合わせて 1 つの延べで数える。
//   三角形の上限を超えると分かるもの（読まずに数が分かる三角形。読む量の上限に当たったときはファイル全体のまだ読んでいない分も足す）は、
//   読む量の上限より先に、三角形の上限で断る。
// - OBJ: 行末の \ による継続行が多くても、読む手間は行の数に比例する（結果は継続しない書き方と同じ）。
// 時間は環境に依存するので判定に使わない。読み取りの呼び出し回数と、拒否の種類・文で確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { MESH_LIMITS, MeshInputError, UNUSED_VERTICES_UNCOUNTED, parseMesh } from '../shared/mesh/formats.js';

const encode = (text) => new TextEncoder().encode(text);
const failure = (fn) => {
  try { fn(); } catch (error) {
    assert.ok(error instanceof MeshInputError, `MeshInputError ではない: ${error?.stack}`);
    return { code: error.code, message: error.message };
  }
  return { code: 'no-error' };
};
const code = (fn) => failure(fn).code;

/** テスト用の GLB を、JSON と BIN から組み立てる（test/mesh.test.js と同じ形）。 */
function glb(json, bin) {
  const pad = (bytes, fill) => {
    const out = new Uint8Array(Math.ceil(bytes.length / 4) * 4).fill(fill);
    out.set(bytes);
    return out;
  };
  const j = pad(encode(JSON.stringify(json)), 0x20);
  const b = pad(bin, 0);
  const total = 12 + 8 + j.length + 8 + b.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, j.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(j, 20);
  view.setUint32(20 + j.length, b.length, true);
  view.setUint32(24 + j.length, 0x004e4942, true);
  out.set(b, 28 + j.length);
  return out;
}

/**
 * 位置のデータ 1 つ（vertices 個。先頭の 3 つは三角形、残りは 0。distinct なら残りも互いに違う位置）と、添字のデータ 1 つ（Uint16）を持つ GLB。
 * アクセサ: 0 = 位置（vertices 個）、1 = 添字（indices 全部）、2 = 添字（0 個）。
 * primitives は、すべてのプリミティブが同じアクセサを参照する並び。nodes を渡さなければ、ノード 1 つ・メッシュ 1 つ。
 */
function sharedGlb({ vertices = 3, indices = [0, 1, 2], primitives, nodes = null, meshes = null, distinct = false }) {
  const positions = new Float32Array(vertices * 3);
  if (distinct) for (let i = 3; i < vertices; i++) positions.set([i, 2, i % 7], i * 3);
  positions.set([0, 0, 0, 1, 0, 0, 0, 1, 0].slice(0, Math.min(9, vertices * 3)));
  const pos = new Uint8Array(positions.buffer);
  const idx = new Uint8Array(new Uint16Array(indices).buffer);
  const bin = new Uint8Array(pos.length + Math.ceil(idx.length / 4) * 4);
  bin.set(pos);
  bin.set(idx, pos.length);
  const json = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.length }, { buffer: 0, byteOffset: pos.length, byteLength: Math.max(idx.length, 2) }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: vertices, type: 'VEC3' },
      { bufferView: 1, componentType: 5123, count: indices.length, type: 'SCALAR' },
      { bufferView: 1, componentType: 5123, count: 0, type: 'SCALAR' },
    ],
    meshes: meshes ?? [{ primitives }],
    nodes: nodes ?? [{ mesh: 0 }],
  };
  return glb(json, bin);
}
const triangle = { attributes: { POSITION: 0 }, indices: 1 }; // 三角形 1 枚（位置は vertices 個ぶん読む）
const empty = { attributes: { POSITION: 0 }, indices: 2 }; // 面の無いプリミティブ（位置は vertices 個ぶん読む）

/** fn の間に DataView の読み取り（name）が呼ばれた回数。読み取りに入る前に拒否したかを、回数で確かめる。 */
function countReads(name, fn) {
  const original = DataView.prototype[name];
  let calls = 0;
  DataView.prototype[name] = function counted(...args) {
    calls += 1;
    return original.apply(this, args);
  };
  try {
    const result = fn();
    return { calls, result };
  } finally {
    DataView.prototype[name] = original;
  }
}

/**
 * 共有をなくした GLB（比べるための基準）: ノードごと・プリミティブごとに、位置のアクセサを別のアクセサ（同じバイト列を指す写し）にする。
 * どの位置のアクセサも 1 か所だけで使われるので、すべての頂点を変換する（共有を数えない以前の読み方・main と同じ読み方）。
 * 形・拒否・「使われない頂点」の数（変換した位置が重ならないとき）は、共有したままのものと同じになるはず。
 */
function unshare(bytes) {
  return rewrite(bytes, (json) => {
    const meshes = [];
    json.nodes = json.nodes.map((node) => {
      if (node.mesh === undefined) return node;
      const primitives = json.meshes[node.mesh].primitives.map((primitive) => {
        json.accessors.push({ ...json.accessors[primitive.attributes.POSITION] });
        return { ...primitive, attributes: { ...primitive.attributes, POSITION: json.accessors.length - 1 } };
      });
      meshes.push({ ...json.meshes[node.mesh], primitives });
      return { ...node, mesh: meshes.length - 1 };
    });
    json.meshes = meshes;
  });
}

const COUNTED_UNUSED = /^どの面にも使われていない頂点 \d+ 個は読み込みませんでした。$/;

/**
 * 共有したままのもの（actual）が、共有をなくしてすべて変換したもの（reference）と同じに読めること。
 * 形（mesh）と形式は常にそのまま比べる。通知も比べるが、uncounted のとき（actual で、面が参照する頂点だけを変換し、参照されない頂点が残るもの）は
 * 「使われない頂点」の通知だけが違う: actual は数を示さない文、reference は数つきの文（すべて変換して数えた数）。
 * そのときは、reference の数つきの文（ちょうど 1 つあること）を数を示さない文に置き換えてから比べる（外すのはその文の数だけ。他の通知と順はそのまま）。
 * uncounted でないときは、通知も含めて deepEqual（数つきの文は main と同じ数）。
 */
function assertSameAsUnshared(actual, reference, { uncounted, message } = {}) {
  assert.equal(typeof uncounted, 'boolean', 'uncounted を明示する');
  assert.deepEqual(actual.mesh, reference.mesh, message);
  assert.equal(actual.format, reference.format, message);
  if (!uncounted) {
    assert.deepEqual(actual, reference, message);
    assert.ok(!actual.notes.includes(UNUSED_VERTICES_UNCOUNTED), message);
    return;
  }
  assert.equal(reference.notes.filter((note) => COUNTED_UNUSED.test(note)).length, 1, `基準に数つきの文がある ${JSON.stringify(reference.notes)}`);
  assert.deepEqual(actual.notes, reference.notes.map((note) => (COUNTED_UNUSED.test(note) ? UNUSED_VERTICES_UNCOUNTED : note)), message);
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(reference).sort(), message);
}

/** fn の間に、読み取りが作った出力前の頂点（位置でまとめる表に新しく入れた頂点）の数。変換の延べの上界を確かめる。 */
function countVertices(fn) {
  const original = Map.prototype.set;
  let created = 0;
  // まとめる表の鍵は "x,y,z" の文字列（変換の使い回しの鍵は "|" を含む。他の表の鍵は数）
  Map.prototype.set = function counted(key, value) {
    if (typeof key === 'string' && !key.includes('|') && key.split(',').length === 3) created += 1;
    return original.call(this, key, value);
  };
  try {
    const result = fn();
    return { created, result };
  } finally {
    Map.prototype.set = original;
  }
}

/** 同じメッシュ（mesh 0）を置くノード n 個と、最後に三角形 1 枚のメッシュ（mesh 1）を置くノード 1 つ。 */
const placed = (n, last = true) => [...Array.from({ length: n }, () => ({ mesh: 0 })), ...(last ? [{ mesh: 1 }] : [])];

/** GLB の JSON を取り出して書き換え、同じ BIN で組み立て直す。 */
function rewrite(bytes, edit) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)));
  return glb(edit(json) ?? json, bytes.subarray(28 + jsonLength));
}
const withAccessor = (bytes, extra) => rewrite(bytes, (json) => { json.accessors.push(extra); });

test('上限（GLB）: 位置のデータは 1 回だけ数える。複数のノードが使う位置のデータは、最初から面が参照する頂点だけを変換する（形はすべて変換したときと同じ。使われない頂点の数は示さない）', () => {
  // 三角形の上限 4 → 延べの上限は 3 × 4 = 12。位置 6 個（互いに違う位置）のメッシュを、変換の違う 3 つのノードに置く。
  const limits = { maxTriangles: 4 };
  const nodes = [{ mesh: 0 }, { mesh: 0, translation: [10, 0, 0] }, { mesh: 0, translation: [20, 0, 0] }];
  const bytes = sharedGlb({ vertices: 6, primitives: [triangle], nodes, distinct: true });
  // 生の値を 1 回だけ走査し（6 頂点）、ノードごとに面が参照する 3 頂点だけを変換する（すべて変換すると延べ 18 で、上限 12 を超える）
  const lazy = countReads('getFloat32', () => parseMesh(bytes, { limits }));
  assert.equal(lazy.result.mesh.f.length, 3);
  assert.equal(lazy.calls, 6 * 3 + 3 * 3 * 3);
  // 共有をなくしたもの（すべて変換する。以前の読み方）と形は同じ。「使われない頂点」は、基準ではノードごとに 3 個の延べ 9 個。
  // 共有したままのものは参照されない頂点を作らないので、数を示さない文になる。
  const reference = parseMesh(unshare(bytes), { limits: { maxTriangles: 100 } });
  assertSameAsUnshared(lazy.result, reference, { uncounted: true });
  assert.deepEqual(reference.notes, ['どの面にも使われていない頂点 9 個は読み込みませんでした。']);
  assert.deepEqual(lazy.result.notes, [UNUSED_VERTICES_UNCOUNTED]);
  // 1 つのノードだけが使う位置のデータは、従来どおりすべて変換する（使われない頂点も変換して数える）
  const single = countReads('getFloat32', () => parseMesh(sharedGlb({ vertices: 6, primitives: [triangle], distinct: true }), { limits }));
  assert.equal(single.calls, 6 * 3);
  assert.deepEqual(single.result.notes, ['どの面にも使われていない頂点 3 個は読み込みませんでした。']);
  // 1 つのアクセサの頂点の数そのものが延べの上限を超えるもの（面に使われない頂点を大量に含む）は、何も読まずに拒否する
  const first = countReads('getFloat32', () => failure(() => parseMesh(sharedGlb({ vertices: 13, primitives: [triangle] }), { limits })));
  assert.deepEqual([first.result, first.calls], [{ code: 'too_complex', message: '頂点のデータが多すぎます（どの面にも使われない頂点を大量に含むものは読みません）。' }, 0]);
  assert.equal(parseMesh(sharedGlb({ vertices: 12, primitives: [triangle] }), { limits }).mesh.f.length, 1);
  // 同じ頂点のデータを、別のアクセサ（同じバイト列を指す）として並べても、アクセサごとに数える
  const aliased = sharedGlb({ vertices: 7, meshes: [{ primitives: [triangle] }, { primitives: [{ attributes: { POSITION: 3 }, indices: 1 }] }], nodes: [{ mesh: 0 }, { mesh: 1 }] });
  assert.equal(code(() => parseMesh(withAccessor(aliased, { bufferView: 0, componentType: 5126, count: 7, type: 'VEC3' }), { limits })), 'too_complex');
});

test('上限（GLB）: 同じ位置のデータを、1 つのノードの多数のプリミティブが参照するものは 1 回だけ変換する。多数のノードから参照しても、読む量はノードの数によらない', () => {
  const limits = { maxTriangles: 100 }; // 延べの上限 300
  // 1 つのノードの中: 1 万個の面の無いプリミティブが同じ位置を参照しても、変換するのは 1 回（数えるのも 1 回）
  const one = countReads('getFloat32', () => parseMesh(sharedGlb({ vertices: 100, primitives: [...Array(10_000).fill(empty), triangle] }), { limits }));
  assert.equal(one.result.mesh.f.length, 1);
  assert.equal(one.calls, 100 * 3);
  // 多数のノード: 生の値を 1 回だけ走査し、面が参照する頂点だけを変換する（変換の値が同じノードは、変換も使い回す）。
  // 上限がなければ 4,000 × 100 × 3 回より多く読む。結果は、共有をなくしたもの（すべて変換する）と形が同じ。
  // 基準は使われない頂点 97 個（4,000 ノードは恒等で重なってまとまる）。共有したままのものは数を示さない。
  const meshes = [{ primitives: [empty] }, { primitives: [triangle] }];
  const bytes = sharedGlb({ vertices: 100, meshes, nodes: placed(4000), distinct: true });
  const many = countReads('getFloat32', () => parseMesh(bytes, { limits }));
  assert.equal(many.calls, 100 * 3 + 3 * 3);
  const reference = parseMesh(unshare(bytes), { limits: { maxTriangles: 200_000 } });
  assertSameAsUnshared(many.result, reference, { uncounted: true });
  assert.deepEqual(reference.notes, ['どの面にも使われていない頂点 97 個は読み込みませんでした。']);
});

test('上限（GLB）: 既定の上限（三角形 40 万 → 延べ 120 万頂点）でも、多数のノードが使う位置のデータは、ノードの数によらない読む量で読む', () => {
  assert.equal(MESH_LIMITS.maxTriangles, 400_000);
  const meshes = [{ primitives: [empty] }, { primitives: [triangle] }];
  const bytes = sharedGlb({ vertices: 600_000, meshes, nodes: placed(4000) });
  const { calls, result } = countReads('getFloat32', () => parseMesh(bytes));
  assert.equal(result.mesh.f.length, 1);
  assert.equal(calls, 600_000 * 3 + 3 * 3); // 生の値の走査 1 回と、面が参照する 3 頂点
});

test('上限（GLB）: 出力前の頂点（変換の延べ）は、すべて変換するものと参照された頂点だけを変換するものを合わせて 3 × 三角形の上限まで', () => {
  // 位置 300 個（互いに違う位置）を、変換の違う 100 個のノードが 3 頂点ずつ分けて使う（三角形 100 枚。上限ちょうど・延べの上限 300）。
  // 以前は最初のノードがすべての頂点を変換し（300）、残りのノードも参照する頂点を変換して、出力前の頂点が約 2 倍（597）になった。
  const limits = { maxTriangles: 100 };
  const indices = Array.from({ length: 300 }, (_, i) => i);
  const parts = Array.from({ length: 100 }, (_, p) => ({ bufferView: 1, byteOffset: p * 6, componentType: 5123, count: 3, type: 'SCALAR' }));
  const bytes = rewrite(sharedGlb({ vertices: 300, indices, primitives: [triangle], distinct: true }), (json) => {
    json.accessors.push(...parts);
    json.meshes = parts.map((_, p) => ({ primitives: [{ attributes: { POSITION: 0 }, indices: 3 + p }] }));
    json.nodes = parts.map((_, p) => ({ mesh: p, translation: [0, 0, p * 100] }));
  });
  const { created, result } = countVertices(() => parseMesh(bytes, { limits }));
  assert.equal(result.mesh.f.length, 100);
  assert.equal(created, 300);
  assert.ok(created <= 3 * limits.maxTriangles);
  // 1 つのノードが全部を使うもの（単独。すべて変換する）も同じ数
  const whole = countVertices(() => parseMesh(sharedGlb({ vertices: 300, indices, primitives: [triangle], distinct: true }), { limits }));
  assert.deepEqual([whole.result.mesh.f.length, whole.created], [100, 300]);
});

test('上限（GLB）: 変換の延べは 1 つ。すべて変換すると収まらない単独の位置のデータは参照する頂点だけを変換し、参照する頂点も収まらなければ too_complex', () => {
  // 三角形の上限 4 → 延べ 12。A = 位置 9 個（互いに違う位置、面は 1 枚）で単独、B = 位置 3 個（面 1 枚）を 2 つのノードで共有。
  const build = (order) => packGlb({
    arrays: [new Float32Array(Array.from({ length: 27 }, (_, i) => (i < 9 ? [0, 0, 0, 1, 0, 0, 0, 1, 0][i] : i))), new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), new Uint16Array([0, 1, 2, 0])],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 9, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 2 }] }, { primitives: [{ attributes: { POSITION: 1 }, indices: 2 }] }],
    nodes: order.map((mesh, n) => ({ mesh, translation: [n * 100, 0, 0] })),
  });
  const limits = { maxTriangles: 4 };
  // A を先に読むと、すべて変換して 9。B の 2 つのノードで 3 ＋ 3 を足すと 15 で、延べを超える（使われない頂点を多く含むもの）。
  assert.deepEqual(failure(() => parseMesh(build([0, 1, 1]), { limits })), {
    code: 'too_complex', message: '読み取る頂点が多すぎます（同じデータを複数の箇所から参照するものは、参照ごとに数えます）。',
  });
  // B を先に読むと 6。A はすべて変換すると 15 で収まらないので、参照する 3 頂点だけを変換する（延べ 9）。形は、すべて変換したものと同じ。
  // 通知: すべて変換したものは使われない頂点 6 個。参照する頂点だけを変換したものは、数を示さない。
  const late = countVertices(() => parseMesh(build([1, 1, 0]), { limits }));
  assert.equal(late.created, 9);
  const reference = parseMesh(unshare(build([1, 1, 0])));
  assertSameAsUnshared(late.result, reference, { uncounted: true });
  assert.deepEqual(reference.notes, ['どの面にも使われていない頂点 6 個は読み込みませんでした。']);
});

/**
 * 格子状の面（g × g 頂点、三角形 2 (g-1)² 枚）。位置のアクセサ 1 つを、parts 個のプリミティブが共有し、添字の範囲だけを分ける
 * （材質ごとにプリミティブを分ける、ふつうの書き方）。ノードは nodes 個（x 方向にずらして置く）。use で面にする三角形を先頭だけに絞れる。
 */
function materialSplitGlb(g, parts, nodes = 1, use = Infinity) {
  const positions = new Float32Array(g * g * 3);
  for (let i = 0; i < g; i++) for (let k = 0; k < g; k++) positions.set([i, Math.sin(i * k), k], (i * g + k) * 3);
  const indices = [];
  for (let i = 0; i + 1 < g; i++) {
    for (let k = 0; k + 1 < g; k++) {
      const a = i * g + k;
      indices.push(a, a + g, a + 1, a + 1, a + g, a + g + 1);
    }
  }
  const triangles = Math.min(use, indices.length / 3); // use を渡すと、先頭の use 枚だけを面にする（残りの頂点は使わない）
  const per = Math.ceil(triangles / parts);
  const pos = new Uint8Array(positions.buffer);
  const bin = new Uint8Array(pos.length + indices.length * 4);
  bin.set(pos);
  bin.set(new Uint8Array(new Uint32Array(indices).buffer), pos.length);
  const accessors = [{ bufferView: 0, componentType: 5126, count: g * g, type: 'VEC3' }];
  const primitives = [];
  for (let p = 0; p < parts; p++) {
    const from = p * per;
    const to = Math.min(triangles, from + per);
    accessors.push({ bufferView: 1, byteOffset: from * 12, componentType: 5125, count: (to - from) * 3, type: 'SCALAR' });
    primitives.push({ attributes: { POSITION: 0 }, indices: p + 1, material: p });
  }
  return glb({
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.length }, { buffer: 0, byteOffset: pos.length, byteLength: indices.length * 4 }],
    accessors,
    meshes: [{ primitives }],
    nodes: Array.from({ length: nodes }, (_, n) => ({ mesh: 0, translation: [n * 1000, 0, 0] })),
  }, bin);
}

test('上限（GLB）: 位置を共有し添字だけを分ける正当なファイル（材質ごとのプリミティブ）は、分けないものと同じ結果で読む', () => {
  // 既定の上限で、頂点 100,489・三角形 199,712。プリミティブ 12 個で 1 個ずつ数えると延べ 120 万頂点を超えていた（以前は拒否）。
  const whole = parseMesh(materialSplitGlb(317, 1));
  assert.deepEqual([whole.mesh.v.length, whole.mesh.f.length], [100_489, 199_712]);
  for (const parts of [12, 64]) {
    const split = countReads('getFloat32', () => parseMesh(materialSplitGlb(317, parts)));
    assert.deepEqual(split.result, whole, `${parts} 個`);
    assert.equal(split.calls, 100_489 * 3, `${parts} 個: 位置は 1 回だけ読む`);
  }
  // 同じメッシュを別のノード（変換が違う）に置けば、共有される位置のデータとして、生の値を 1 回だけ走査し、
  // ノードごとに面が参照する頂点を変換する（ここでは全頂点が面に使われるので、ノードごとに全頂点）
  const twice = countReads('getFloat32', () => parseMesh(materialSplitGlb(317, 12, 2)));
  assert.deepEqual([twice.result.mesh.f.length, twice.calls], [2 * 199_712, 100_489 * 3 + 2 * 100_489 * 3]);
  // 頂点 12,100 のうち先頭の 100 枚だけを 4 つのプリミティブで面にしたメッシュ。三角形の上限 12,100 → 延べ 36,300 頂点。
  // 1 つのノードの中では 1 回だけ数える（4 回数えると 48,400 で超える）。
  const limits = { maxTriangles: 12_100 };
  const large = { maxTriangles: 100_000 }; // 共有をなくしたもの（unshare）を、すべての頂点を変換して読む
  assert.equal(parseMesh(materialSplitGlb(110, 4, 1, 100), { limits }).mesh.f.length, 100);
  // 4 つのノード: すべて変換すると延べ 48,400 で上限を超えるが、面が参照する頂点だけを変換するので読む。
  // 形は、共有をなくしてすべて変換したものと同じ。基準の「使われない頂点」の数は、ノードごとの（頂点の数 − そのノードの面が使う頂点の数）の延べ。
  // 共有したままのものは、参照されない頂点を作らないので数を示さない。
  const lazy = parseMesh(materialSplitGlb(110, 4, 4, 100), { limits });
  const full = parseMesh(unshare(materialSplitGlb(110, 4, 4, 100)), { limits: large });
  assertSameAsUnshared(lazy, full, { uncounted: true });
  assert.equal(lazy.mesh.f.length, 400);
  const used = lazy.mesh.v.length / 4; // ノードは 1,000 ずつ離して置くので、重ならない
  assert.deepEqual(full.notes, [`どの面にも使われていない頂点 ${4 * (12_100 - used)} 個は読み込みませんでした。`]);
  assert.deepEqual(lazy.notes, [UNUSED_VERTICES_UNCOUNTED]);
});

test('上限（GLB）: 面の頂点の指定（添字）も延べで数える。帯をつなぐ面積の無い三角形も含め、超えたら（三角形の数を確かめる 1 回を除き）添字を読まずに拒否する', () => {
  // 三角形の上限 2 → 延べの上限 6。三角形 1 枚（添字 3）＋帯（添字 3、すべて同じ頂点で面にならない）でちょうど 6。
  const limits = { maxTriangles: 2 };
  const strip = { attributes: { POSITION: 0 }, indices: 1, mode: 5 };
  const ok = parseMesh(sharedGlb({ vertices: 3, indices: [0, 0, 0], primitives: [{ attributes: { POSITION: 0 } }, strip] }), { limits });
  assert.equal(ok.mesh.f.length, 1);
  assert.ok(ok.notes.some((note) => note.includes('面積の無い三角形 1 個')), JSON.stringify(ok.notes));
  const over = countReads('getUint16', () => failure(() => parseMesh(sharedGlb({ vertices: 3, indices: [0, 0, 0, 0], primitives: [{ attributes: { POSITION: 0 } }, strip] }), { limits })));
  assert.deepEqual(over.result, { code: 'too_complex', message: '読み取る面の頂点の指定が多すぎます（同じデータを複数の箇所から参照するものは、参照ごとに数えます）。' });
  // 添字のある帯は、つなぎ目を数えないと三角形の数が分からない。三角形の上限も超えるかを確かめるため、断る帯の添字だけを 1 回読む。
  assert.equal(over.calls, 4);
  // 同じ添字のデータを多数の帯が参照するもの（どれも面にならない）
  const many = sharedGlb({ vertices: 3, indices: Array(30).fill(0), primitives: [...Array(1000).fill(strip), triangle] });
  const stitched = countReads('getUint16', () => code(() => parseMesh(many, { limits: { maxTriangles: 20 } })));
  assert.deepEqual([stitched.result, stitched.calls], ['too_complex', 2 * 30 + 30]); // 延べ 60 まで読み、3 つ目は三角形の数を数えるだけ
});

test('上限（GLB）: プリミティブは、ノードごとに延べで数える（上限ちょうどは読み、超えたら拒否する）', () => {
  assert.equal(MESH_LIMITS.maxPrimitives, 16_384);
  const max = MESH_LIMITS.maxPrimitives;
  assert.equal(parseMesh(sharedGlb({ primitives: Array(max).fill(triangle) })).mesh.f.length, max);
  const one = failure(() => parseMesh(sharedGlb({ primitives: Array(max + 1).fill(triangle) })));
  assert.deepEqual(one, { code: 'too_complex', message: 'プリミティブ（面の集まり）が多すぎます。' });
  // 同じメッシュを置くノードを並べても、置いた数だけ数える（4,096 ノード × 4 = 16,384 はちょうど、× 5 は超える）
  const nodes = Array.from({ length: MESH_LIMITS.maxNodes }, () => ({ mesh: 0 }));
  assert.equal(parseMesh(sharedGlb({ primitives: Array(4).fill(triangle), nodes })).mesh.f.length, max);
  // 点・線のプリミティブ（読まずに通知するもの）も数える
  assert.equal(code(() => parseMesh(sharedGlb({ primitives: [...Array(4).fill(triangle), { attributes: { POSITION: 0 }, mode: 0 }], nodes }))), 'too_complex');
  // 上限は差し替えられる（ちょうどは読み、+1 は拒否）
  assert.equal(parseMesh(sharedGlb({ primitives: Array(3).fill(triangle) }), { limits: { maxPrimitives: 3 } }).mesh.f.length, 3);
  assert.equal(code(() => parseMesh(sharedGlb({ primitives: Array(4).fill(triangle) }), { limits: { maxPrimitives: 3 } })), 'too_complex');
});

/**
 * 三角形 1 枚の位置と、同じ大きさの差分（モーフターゲット）を持つ GLB。targets 個のターゲットが同じ差分を参照する。
 * empty 個の、頂点の無いプリミティブ（位置・差分とも 0 個。同じ重みを使う）を後ろに足せる。repeat で三角形のプリミティブを繰り返せる。
 */
function morphGlb({ targets, weights, empty = 0, repeat = 1 }) {
  const bin = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0]).buffer);
  return glb({
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 36 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 0, type: 'VEC3' },
    ],
    meshes: [{
      primitives: [
        ...Array(repeat).fill({ attributes: { POSITION: 0 }, targets: Array(targets).fill({ POSITION: 1 }) }),
        ...Array(empty).fill({ attributes: { POSITION: 2 }, targets: Array(targets).fill({ POSITION: 2 }) }),
      ],
      weights,
    }],
    nodes: [{ mesh: 0 }],
  }, bin);
}

test('上限（GLB）: モーフの差分は延べで数え、超えたら差分を読む前に拒否する。重み（ターゲット）の数にも上限を置く', () => {
  // 三角形の上限 2 → 差分の延べの上限 6 頂点。3 頂点の差分を 2 つ（重み 0 でない）はちょうど、3 つは超える。
  const limits = { maxTriangles: 2 };
  const ok = countReads('getFloat32', () => parseMesh(morphGlb({ targets: 2, weights: [1, 1] }), { limits }));
  assert.deepEqual(ok.result.mesh.v, [[2, 0, 0], [3, 0, 0], [2, 0, 1]]);
  assert.equal(ok.calls, 3 * 3 * 3);
  const over = countReads('getFloat32', () => failure(() => parseMesh(morphGlb({ targets: 3, weights: [1, 1, 1] }), { limits })));
  assert.deepEqual(over.result, { code: 'too_complex', message: '読み取るモーフの差分が多すぎます（同じデータを複数の箇所から参照するものは、参照ごとに数えます）。' });
  assert.equal(over.calls, 0);
  // 重み 0 のターゲットは読まないので数えない
  assert.equal(parseMesh(morphGlb({ targets: 3, weights: [1, 0, 1] }), { limits }).mesh.f.length, 1);
  // 1 つのノードの中で、同じ位置と同じ差分の組を使うプリミティブは、1 回だけ読む（結果は 1 つのときと同じ頂点）。
  // 使い回すプリミティブも、ターゲットの照合の手間を 1 つにつき 1 と数える（延べ 6 + 2 + 2 = 10。上限 12 にするため三角形の上限 4）
  const shared = countReads('getFloat32', () => parseMesh(morphGlb({ targets: 2, weights: [1, 1], repeat: 3 }), { limits: { maxTriangles: 4 } }));
  assert.deepEqual([shared.result.mesh.v, shared.result.mesh.f.length, shared.calls], [ok.result.mesh.v, 3, 3 * 3 * 3]);
  // ターゲットの照合は、頂点の無い差分も 1 つに数える（並べても延べの上限で止まる）。
  // 延べ: 三角形のプリミティブ 4（照合 1 ＋ 差分のアクセサの頂点 3）＋ 頂点の無いプリミティブ 1 つにつき 1。上限 6 で 2 つまで。
  assert.equal(parseMesh(morphGlb({ targets: 1, weights: [1], empty: 2 }), { limits }).mesh.f.length, 1);
  assert.equal(code(() => parseMesh(morphGlb({ targets: 1, weights: [1], empty: 3 }), { limits })), 'too_complex');

  // 重みの数（= ターゲットの数）の上限。すべて 0 でも、上限を超える重みの並びは拒否する。
  assert.equal(MESH_LIMITS.maxMorphTargets, 1024);
  const max = MESH_LIMITS.maxMorphTargets;
  assert.equal(parseMesh(morphGlb({ targets: max, weights: Array(max).fill(0) })).mesh.f.length, 1);
  assert.deepEqual(failure(() => parseMesh(morphGlb({ targets: max + 1, weights: Array(max + 1).fill(0) }))), { code: 'too_complex', message: 'モーフターゲット（形の変形）が多すぎます。' });
  assert.equal(code(() => parseMesh(morphGlb({ targets: 3, weights: [0, 0, 0] }), { limits: { maxMorphTargets: 2 } })), 'too_complex');
});

/** 型つき配列の並び（1 つずつバッファビューにする）と、アクセサ・メッシュ・ノードから GLB を組み立てる。 */
function packGlb({ arrays, accessors, meshes, nodes }) {
  const views = [];
  let length = 0;
  for (const array of arrays) {
    views.push({ buffer: 0, byteOffset: length, byteLength: array.byteLength });
    length += Math.ceil(array.byteLength / 4) * 4;
  }
  const bin = new Uint8Array(length);
  arrays.forEach((array, i) => bin.set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), views[i].byteOffset));
  return glb({ asset: { version: '2.0' }, buffers: [{ byteLength: length }], bufferViews: views, accessors, meshes, nodes }, bin);
}

test('上限（GLB）: 三角形の上限を超えるものは、読む量の上限より先に「三角形が多すぎます」で断る（数が分かるものは配列を読む前に）', () => {
  const tooMany = { code: 'too_many_triangles', message: '三角形が多すぎます（上限 4）。' };
  const limits = { maxTriangles: 4 }; // 読む量の上限は 12
  const loose = (count) => packGlb({ // 添字の無い三角形の並び（頂点 count 個）
    arrays: [new Float32Array(count * 3).map((_, i) => i)],
    accessors: [{ bufferView: 0, componentType: 5126, count, type: 'VEC3' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
  });
  // 添字のある三角形の並び: 5 枚（添字 15 個。延べの上限 12 も超える）は添字を 1 つも読まずに、4 枚は読む
  const indexed = (n) => sharedGlb({ indices: Array(n).fill([0, 1, 2]).flat(), primitives: [triangle] });
  assert.equal(parseMesh(indexed(4), { limits }).mesh.f.length, 4);
  const five = countReads('getUint16', () => failure(() => parseMesh(indexed(5), { limits })));
  assert.deepEqual([five.result, five.calls], [tooMany, 0]);
  // 添字の無い三角形の並び: 5 枚（頂点 15 個。頂点のデータの上限 12 も超える）は頂点を 1 つも読まずに
  assert.equal(parseMesh(loose(12), { limits }).mesh.f.length, 4);
  const looseFive = countReads('getFloat32', () => failure(() => parseMesh(loose(15), { limits })));
  assert.deepEqual([looseFive.result, looseFive.calls], [tooMany, 0]);
  // プリミティブ 2 つ: 3 枚 ＋ 3 枚は、2 つ目を読む前に
  const two = countReads('getUint16', () => failure(() => parseMesh(sharedGlb({ indices: Array(3).fill([0, 1, 2]).flat(), primitives: [triangle, triangle] }), { limits })));
  assert.deepEqual([two.result, two.calls], [tooMany, 9]);
  // 添字の無い帯（頂点 7 個 → 5 枚。つなぎ目は無い）は、頂点を読む前に
  const strip = (count) => rewrite(loose(count), (json) => { json.meshes[0].primitives[0].mode = 5; });
  assert.equal(parseMesh(strip(6), { limits }).mesh.f.length, 4);
  assert.deepEqual(countReads('getFloat32', () => failure(() => parseMesh(strip(7), { limits }))).result, tooMany);
  assert.equal(countReads('getFloat32', () => failure(() => parseMesh(strip(7), { limits }))).calls, 0);
  // 添字のある帯は、つなぎ目を除いた数で決める。三角形 1 枚 ＋ 帯 [0, 1, 2, 0]（2 枚）で、延べの上限（6）も三角形の上限（2）も超える。
  const both = sharedGlb({ vertices: 3, indices: [0, 1, 2, 0], primitives: [{ attributes: { POSITION: 0 } }, { attributes: { POSITION: 0 }, indices: 1, mode: 5 }] });
  assert.deepEqual(failure(() => parseMesh(both, { limits: { maxTriangles: 2 } })), { code: 'too_many_triangles', message: '三角形が多すぎます（上限 2）。' });
  // プリミティブの数の上限でも、読まずに分かる三角形が上限を超えるなら、三角形の上限で断る
  const prims = (perPrimitive) => sharedGlb({ indices: Array(perPrimitive).fill([0, 1, 2]).flat(), primitives: Array(4).fill(triangle) });
  assert.deepEqual(failure(() => parseMesh(prims(2), { limits: { ...limits, maxPrimitives: 3 } })), tooMany);
  assert.equal(code(() => parseMesh(prims(1), { limits: { ...limits, maxPrimitives: 3 } })), 'too_complex');
});

test('上限（GLB）: 既定の上限で、三角形 400,001 枚（添字あり・なし、プリミティブ 1 つ・2 つ）は配列を読まずに三角形の上限で断る', () => {
  const tooMany = { code: 'too_many_triangles', message: '三角形が多すぎます（上限 400,000）。' };
  const n = MESH_LIMITS.maxTriangles + 1;
  const indexed = sharedGlb({ indices: new Uint16Array(3 * n).map((_, i) => i % 3), primitives: [triangle] });
  const one = countReads('getUint16', () => failure(() => parseMesh(indexed)));
  assert.deepEqual([one.result, one.calls], [tooMany, 0]);
  const loose = packGlb({
    arrays: [new Float32Array(9 * n).map((_, i) => i % 7)],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3 * n, type: 'VEC3' },
      { bufferView: 0, componentType: 5126, count: 3 * (n - 1) / 2, type: 'VEC3' },
      { bufferView: 0, byteOffset: 36 * (n - 1) / 2, componentType: 5126, count: 3 * (n + 1) / 2, type: 'VEC3' },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }, { primitives: [{ attributes: { POSITION: 1 } }, { attributes: { POSITION: 2 } }] }],
    nodes: [{ mesh: 0 }],
  });
  const whole = countReads('getFloat32', () => failure(() => parseMesh(loose)));
  assert.deepEqual([whole.result, whole.calls], [tooMany, 0]);
  // 2 つに分けたもの: 1 つ目（200,000 枚）は読み、2 つ目（200,001 枚）は読まない
  const split = countReads('getFloat32', () => failure(() => parseMesh(rewrite(loose, (json) => { json.nodes = [{ mesh: 1 }]; }))));
  assert.deepEqual([split.result, split.calls], [tooMany, 9 * (n - 1) / 2]);
});

/**
 * 位置のアクセサ 1 つ（vertices 個。頂点 3 つで三角形 1 枚）を、添字の範囲（三角形の番号 [from, to)）で分けて使う GLB。
 * layout = 'primitives' は 1 つのノードの 1 つのメッシュのプリミティブに、'nodes' はノードごとのメッシュに分ける。
 * first を渡すと、先頭に別の位置のアクセサ（first 枚の三角形。すべての頂点を面に使う）のプリミティブ・ノードを置く。
 * アクセサ: 0 = 位置、1 = 添字（全部）、2〜 = 範囲ごとの添字、最後 = first の位置。
 */
function rangesGlb(vertices, ranges, layout, first = 0) {
  const all = vertices + 3 * first;
  const accessors = [
    { bufferView: 0, componentType: 5126, count: vertices, type: 'VEC3' },
    { bufferView: 1, componentType: 5125, count: vertices, type: 'SCALAR' },
    ...ranges.map(([from, to]) => ({ bufferView: 1, byteOffset: from * 12, componentType: 5125, count: (to - from) * 3, type: 'SCALAR' })),
  ];
  const parts = ranges.map((_, p) => ({ attributes: { POSITION: 0 }, indices: p + 2 }));
  if (first) {
    accessors.push({ bufferView: 0, byteOffset: vertices * 12, componentType: 5126, count: 3 * first, type: 'VEC3' });
    parts.unshift({ attributes: { POSITION: accessors.length - 1 } });
  }
  const meshes = layout === 'nodes' ? parts.map((primitive) => ({ primitives: [primitive] })) : [{ primitives: parts }];
  return packGlb({
    arrays: [new Float32Array(3 * all).map((_, i) => i % 7), new Uint32Array(vertices).map((_, i) => i)],
    accessors,
    meshes,
    nodes: meshes.map((_, n) => ({ mesh: n })),
  });
}

test('上限（GLB）: 位置のアクセサ 1 つを複数のプリミティブ・ノードが添字の範囲で分けて使い、三角形の合計が上限を超えるものは、位置の上限に当たっても三角形の上限で断る', () => {
  const tooMany = { code: 'too_many_triangles', message: '三角形が多すぎます（上限 4）。' };
  const unused = { code: 'too_complex', message: '頂点のデータが多すぎます（どの面にも使われない頂点を大量に含むものは読みません）。' };
  const limits = { maxTriangles: 4 }; // 位置の上限は 12 頂点
  for (const layout of ['primitives', 'nodes']) {
    // 頂点 15・三角形 5（2 枚 ＋ 3 枚）。1 つ目のプリミティブで位置の上限に当たるが、三角形の大半は 2 つ目にある。何も読まずに断る。
    const over = countReads('getFloat32', () => failure(() => parseMesh(rangesGlb(15, [[0, 2], [2, 5]], layout), { limits })));
    assert.deepEqual([over.result, over.calls], [tooMany, 0], layout);
    assert.deepEqual(failure(() => parseMesh(rangesGlb(15, [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]], layout), { limits })), tooMany, layout);
    // ちょうど（頂点 12・三角形 4）は読む。三角形 4 枚のまま使われない頂点を足したもの（頂点 15）は、従来どおり使われない頂点で断る。
    assert.equal(parseMesh(rangesGlb(12, [[0, 2], [2, 4]], layout), { limits }).mesh.f.length, 4, layout);
    assert.deepEqual(failure(() => parseMesh(rangesGlb(15, [[0, 2], [2, 4]], layout), { limits })), unused, layout);
    // 読み終えたプリミティブ（別の位置のアクセサで 1 枚。位置 3 を数える）の三角形は、二重に数えない:
    // 1 ＋ 3 = 4 枚は、位置の延べ 3 ＋ 13 = 16 で使われない頂点として断り、1 ＋ 3 ＋ 1 = 5 枚は三角形の上限で断る。
    assert.deepEqual(failure(() => parseMesh(rangesGlb(13, [[0, 3]], layout, 1), { limits })), unused, layout);
    const after = countReads('getFloat32', () => failure(() => parseMesh(rangesGlb(13, [[0, 3], [3, 4]], layout, 1), { limits })));
    assert.deepEqual([after.result, after.calls], [tooMany, 3 * 3], layout); // 先頭の 1 枚（3 頂点）だけを読んだ
  }
  // 同じメッシュを複数のノードに置くものは、ノードごとに数える（2 枚のメッシュ × 3 ノード = 6 枚）
  const placedTwice = rewrite(rangesGlb(15, [[0, 2]], 'primitives'), (json) => { json.nodes = [{ mesh: 0 }, { mesh: 0 }, { mesh: 0 }]; });
  assert.deepEqual(failure(() => parseMesh(placedTwice, { limits })), tooMany);
});

test('上限（GLB）: 既定の上限で、頂点 1,200,003・三角形 400,001 枚を 2 つのプリミティブ・8 つのノードに分けたものは、位置を読まずに三角形の上限で断る', () => {
  const tooMany = { code: 'too_many_triangles', message: '三角形が多すぎます（上限 400,000）。' };
  const n = MESH_LIMITS.maxTriangles + 1;
  const half = Math.ceil(n / 2);
  const two = countReads('getFloat32', () => failure(() => parseMesh(rangesGlb(3 * n, [[0, half], [half, n]], 'primitives'))));
  assert.deepEqual([two.result, two.calls], [tooMany, 0]);
  const ranges = Array.from({ length: 8 }, (_, p) => [Math.floor((p * n) / 8), Math.floor(((p + 1) * n) / 8)]);
  const eight = countReads('getFloat32', () => failure(() => parseMesh(rangesGlb(3 * n, ranges, 'nodes'))));
  assert.deepEqual([eight.result, eight.calls], [tooMany, 0]);
});

/**
 * 1 つの位置のアクセサ（g × g の格子）を、parts 個のメッシュ（ノード 1 つに 1 つ）が添字の範囲だけ分けて使う GLB（正当な書き方）。
 * place を渡すと、ノード n にその変換を付ける。
 */
function splitNodesGlb(g, parts, place = () => ({})) {
  const positions = new Float32Array(g * g * 3);
  for (let i = 0; i < g; i++) for (let k = 0; k < g; k++) positions.set([i, Math.cos(i + k), k], (i * g + k) * 3);
  const indices = [];
  for (let i = 0; i + 1 < g; i++) {
    for (let k = 0; k + 1 < g; k++) {
      const a = i * g + k;
      indices.push(a, a + g, a + 1, a + 1, a + g, a + g + 1);
    }
  }
  const triangles = indices.length / 3;
  const per = Math.ceil(triangles / parts);
  const accessors = [{ bufferView: 0, componentType: 5126, count: g * g, type: 'VEC3' }];
  const meshes = [];
  for (let p = 0; p < parts; p++) {
    const from = p * per;
    const to = Math.min(triangles, from + per);
    accessors.push({ bufferView: 1, byteOffset: from * 12, componentType: 5125, count: (to - from) * 3, type: 'SCALAR' });
    meshes.push({ primitives: [{ attributes: { POSITION: 0 }, indices: p + 1 }] });
  }
  return packGlb({ arrays: [positions, new Uint32Array(indices)], accessors, meshes, nodes: meshes.map((_, n) => ({ mesh: n, ...place(n) })) });
}

test('上限（GLB）: 1 つの頂点のデータを多数のノードが添字の範囲だけ分けて使う正当なファイルは、ノードの数によらず読む（すべて変換したときと同じ形）', () => {
  // 既定の上限: 頂点 4 万・三角形 79,202 を 64 個のノードに分ける（ノードごとに全頂点を数えると延べ 256 万で、以前は拒否）
  const bytes = splitNodesGlb(200, 64);
  const read = countReads('getFloat32', () => parseMesh(bytes));
  assert.equal(read.result.mesh.f.length, 79_202);
  // 生の値の走査 1 回（4 万頂点）と、面が参照する頂点（変換が恒等で同じなので、ノードをまたいで使い回す。合わせて 4 万）
  assert.equal(read.calls, 2 * 40_000 * 3);
  // 共有をなくしてすべて変換したもの（上限を大きくして読む）と、通知まで含めて同じ（変換が恒等で同じなので組は 1 つで、すべての頂点が
  // 面に参照される。参照されない頂点が残らないので、数を示す文の条件のまま。ここでは使われない頂点が無く、通知も無い）
  const unshared = parseMesh(unshare(bytes), { limits: { maxTriangles: 1_000_000 } });
  assertSameAsUnshared(read.result, unshared, { uncounted: false });
  assert.deepEqual(read.result.notes, []);
  // ノードごとに違う変換（平行移動・鏡映）: 形は、共有をなくしてすべて変換したものと同じ。ノードごとに使わない頂点が残るので、数を示さない
  const placed = splitNodesGlb(30, 12, (n) => ({ translation: [n * 100, 0, 0], ...(n % 2 ? { scale: [1, 1, -1] } : {}) }));
  const limits = { maxTriangles: 2 * 29 * 29 }; // 延べ 5,046 頂点（すべて変換すると 12 × 900 = 10,800）
  const lazy = parseMesh(placed, { limits });
  const full = parseMesh(unshare(placed), { limits: { maxTriangles: 100_000 } });
  assert.equal(lazy.mesh.f.length, 2 * 29 * 29);
  assertSameAsUnshared(lazy, full, { uncounted: true });
  assert.deepEqual(lazy.notes, [UNUSED_VERTICES_UNCOUNTED]);
});

test('上限（GLB）: 面が参照する頂点だけを変換する（共有される）位置のデータでも、使われない頂点の NaN・無限大（位置・モーフの差分）は拒否する', () => {
  // mesh 0（位置 6 個、単独）は 1 つのノードに、mesh 1（位置 4 個）は変換の違う 2 つのノードに置く（共有 → 参照する頂点だけを変換）。
  // mesh 1 の位置（または差分）の、面が使わない 4 つ目の頂点が NaN・無限大。
  const build = (value, where) => {
    const other = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 3]);
    const delta = new Float32Array(12);
    if (where === 'position') other[9] = value;
    if (where === 'delta') delta[11] = value;
    const morph = where === 'delta' ? { targets: [{ POSITION: 2 }] } : {};
    return packGlb({
      arrays: [new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), other, delta, new Uint16Array([0, 1, 2, 0])],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 6, type: 'VEC3' },
        { bufferView: 1, componentType: 5126, count: 4, type: 'VEC3' },
        { bufferView: 2, componentType: 5126, count: 4, type: 'VEC3' },
        { bufferView: 3, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      meshes: [
        { primitives: [{ attributes: { POSITION: 0 }, indices: 3 }] },
        { primitives: [{ attributes: { POSITION: 1 }, indices: 3, ...morph }], ...(where === 'delta' ? { weights: [1] } : {}) },
      ],
      nodes: [{ mesh: 0 }, { mesh: 1, translation: [15, 0, 0] }, { mesh: 1, translation: [20, 0, 0] }],
    });
  };
  const limits = { maxTriangles: 6 };
  const notFinite = { code: 'not_finite', message: '座標に数値でない値（NaN・無限大）が含まれています。' };
  for (const where of ['position', 'delta']) {
    // 有限なら読める（使われない頂点は読み込まない）。面が参照する頂点だけを変換したことは、読んだ数で確かめる。
    const ok = countReads('getFloat32', () => parseMesh(build(0, where), { limits }));
    assert.equal(ok.result.mesh.f.length, 3, where);
    const scanned = where === 'delta' ? 2 * 4 * 3 : 4 * 3; // mesh 1 のアクセサ（位置・差分）の、生の値の走査（1 回）
    const converted = where === 'delta' ? 3 * 6 : 3 * 3; // ノードごとに、参照された 3 頂点の変換（差分があれば差分も読む）
    assert.equal(ok.calls, 6 * 3 + scanned + 2 * converted, where);
    assertSameAsUnshared(ok.result, parseMesh(unshare(build(0, where)), { limits: { maxTriangles: 100 } }), { uncounted: true, message: where });
    for (const value of [NaN, Infinity, -Infinity]) {
      assert.deepEqual(failure(() => parseMesh(build(value, where), { limits })), notFinite, `${where} ${value}`);
      // 共有をなくしてすべて変換したものも同じ文で拒否する
      assert.deepEqual(failure(() => parseMesh(unshare(build(value, where)), { limits: { maxTriangles: 100 } })), notFinite, `${where} ${value}`);
    }
  }
});

/**
 * 座標の範囲の検査（共有される位置のデータ）。位置は三角形 1 枚の 3 頂点と、面が使わない頂点 far（[x, y, z] の並び）。
 * nodes はノードの並び（どれも mesh 0 を置く）。delta を渡すと、モーフの差分（far の頂点だけに足す [x, y, z]）と重み 1 を付ける。
 */
function rangeGlb(far, nodes, delta = null) {
  const count = 3 + far.length;
  const arrays = [new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, ...far.flat()]), new Uint16Array([0, 1, 2, 0])];
  const accessors = [{ bufferView: 0, componentType: 5126, count, type: 'VEC3' }, { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }];
  const primitive = { attributes: { POSITION: 0 }, indices: 1 };
  const mesh = { primitives: [primitive] };
  if (delta) {
    arrays.push(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, ...far.flatMap(() => delta)]));
    accessors.push({ bufferView: 2, componentType: 5126, count, type: 'VEC3' });
    primitive.targets = [{ POSITION: 2 }];
    mesh.weights = [1];
  }
  return packGlb({ arrays, accessors, meshes: [mesh], nodes: nodes.map((node) => ({ mesh: 0, ...node })) });
}

test('上限（GLB）: 面が参照する頂点だけを変換する位置のデータでも、使われない頂点がノードの変換で座標の範囲を超えるものは、すべて変換したときと同じく拒否する', () => {
  const outOfRange = { code: 'out_of_range', message: '座標が大きすぎます（壊れたデータの可能性があります）。' };
  // 使われない頂点 x = 900,000 は、1 つ目のノードでは範囲内、2 つ目のノード（x へ 200,000 移す）では範囲外（1e6 を超える）
  const bytes = rangeGlb([[900_000, 0, 0]], [{}, { translation: [200_000, 0, 0] }]);
  assert.deepEqual(failure(() => parseMesh(bytes)), outOfRange);
  assert.deepEqual(failure(() => parseMesh(unshare(bytes))), outOfRange);
  // 2 つ目のノードを逆向きに移せば範囲内で読む（箱の隅が範囲内なので、すべての頂点を検査し直さない: 走査 4 頂点 ＋ 変換 3 頂点 × 2）
  const inside = rangeGlb([[900_000, 0, 0]], [{}, { translation: [-200_000, 0, 0] }]);
  const ok = countReads('getFloat32', () => parseMesh(inside));
  assert.equal(ok.result.mesh.f.length, 2);
  assert.equal(ok.calls, 4 * 3 + 2 * 3 * 3);
  assertSameAsUnshared(ok.result, parseMesh(unshare(inside)), { uncounted: true });
  // モーフの差分で、使われない頂点だけが範囲外になるもの（位置 900,000 ＋ 差分 200,000）。差分が負なら範囲内で読む。
  const morph = (dx) => rangeGlb([[900_000, 0, 0]], [{}, { translation: [0, 0, 5] }], [dx, 0, 0]);
  assert.deepEqual(failure(() => parseMesh(morph(200_000))), outOfRange);
  assert.deepEqual(failure(() => parseMesh(unshare(morph(200_000)))), outOfRange);
  assertSameAsUnshared(parseMesh(morph(-200_000)), parseMesh(unshare(morph(-200_000))), { uncounted: true });
});

test('上限（GLB）: 座標の範囲を箱の隅で言えないときだけ、すべての頂点を検査する（頂点は作らない）。その延べが上限を超えるものは too_complex', () => {
  // 位置 (900,000, 0, 0) と (0, 900,000, 0)（どちらも面が使わない）は、z 軸まわりに 45 度回すと範囲内（約 636,396）だが、
  // 箱の隅 (900,000, 900,000, 0) は範囲外（約 1,272,792）。そのノードでは、すべての頂点（5 個）を変換して検査する。
  const far = [[900_000, 0, 0], [0, 900_000, 0]];
  const turn = (k) => ({ rotation: [0, 0, Math.sin(Math.PI / 8 + k / 100), Math.cos(Math.PI / 8 + k / 100)] }); // 約 45 度（ノードごとに少しずつ違う）
  const bytes = rangeGlb(far, [{}, turn(0)]);
  // 1 つ目のノード（恒等）は箱の隅が範囲内 → 検査しない。2 つ目のノードは 5 頂点を検査する。
  const read = countReads('getFloat32', () => parseMesh(bytes));
  assert.equal(read.result.mesh.f.length, 2);
  assert.equal(read.calls, 5 * 3 + 5 * 3 + 2 * 3 * 3);
  assertSameAsUnshared(read.result, parseMesh(unshare(bytes)), { uncounted: true });
  // 検査は頂点を作らない変換として、変換の延べ（3 × 三角形の上限）に数える。恒等のノードの変換 3 ＋ 回したノードごとに検査 5 ＋ 変換 3。
  // 三角形の上限 10 → 30: 回したノード 3 つ（27）は読み、4 つ目は変換 3 なら収まる（30）が、検査 5 を足すと超えるので、検査の前に断る。
  const many = (n) => rangeGlb(far, [{}, ...Array.from({ length: n }, (_, k) => turn(k))]);
  assert.equal(parseMesh(many(3), { limits: { maxTriangles: 10 } }).mesh.f.length, 4);
  assert.deepEqual(failure(() => parseMesh(many(4), { limits: { maxTriangles: 10 } })), {
    code: 'too_complex', message: '座標の範囲を確かめる頂点が多すぎます（同じデータを複数の箇所から参照するものは、参照ごとに数えます）。',
  });
  // 上限を大きくすれば、共有をなくしてすべて変換したものと同じに読む
  assertSameAsUnshared(parseMesh(many(4)), parseMesh(unshare(many(4))), { uncounted: true });
});

test('上限（GLB）: 面が参照する頂点だけを変換するとき、同じ頂点は 1 回だけ変換し、変換の値が同じノードは変換を使い回す', () => {
  // 位置 12 個・三角形の上限 12（延べ 36）。4 つのノード（すべて恒等）の面は、同じ 3 頂点を 9 回参照する。
  // 生の値を 1 回だけ走査し、変換するのは 3 頂点だけ（ノードごと・参照ごとに変換すると 4 × 9 × 3 回読む）。
  const indices = [0, 1, 2, 1, 2, 0, 2, 0, 1];
  const repeated = sharedGlb({ vertices: 12, indices, primitives: [triangle], nodes: placed(4, false), distinct: true });
  const once = countReads('getFloat32', () => parseMesh(repeated, { limits: { maxTriangles: 12 } }));
  assert.equal(once.result.mesh.f.length, 12);
  assert.equal(once.calls, 12 * 3 + 3 * 3);
  assertSameAsUnshared(once.result, parseMesh(unshare(repeated), { limits: { maxTriangles: 100 } }), { uncounted: true });
  // モーフの差分も同じ: 位置 6 個・差分 6 個（重み 1）・三角形の上限 4（延べ 12）。3 つのノード（変換が違う）で共有するので、
  // 位置と差分の生の値を 1 回ずつ走査し、ノードごとに参照する 3 頂点だけを変換する（位置と差分を読む）。
  const morph = packGlb({
    arrays: [new Float32Array(18).map((_, i) => i % 5), new Float32Array(18).fill(0.5), new Uint16Array([0, 1, 2, 0])],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 6, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 6, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 2, targets: [{ POSITION: 1 }] }], weights: [1] }],
    nodes: [{ mesh: 0 }, { mesh: 0, translation: [10, 0, 0] }, { mesh: 0, translation: [20, 0, 0] }],
  });
  const lazy = countReads('getFloat32', () => parseMesh(morph, { limits: { maxTriangles: 4 } }));
  assert.equal(lazy.calls, 2 * 6 * 3 + 3 * 3 * 6);
  assert.deepEqual(lazy.result.mesh, parseMesh(unshare(morph), { limits: { maxTriangles: 100 } }).mesh);
  // 同じノードで重みが違えば（node.weights）、変換の値が同じでも使い回さない
  const weighted = rewrite(morph, (json) => { json.nodes = [{ mesh: 0 }, { mesh: 0, weights: [2] }]; });
  const corners = (r) => r.mesh.f.map((face) => face.map((i) => r.mesh.v[i]));
  const both = corners(parseMesh(weighted));
  assert.notDeepEqual(both[0], both[1]);
  assert.deepEqual(parseMesh(weighted).mesh, parseMesh(unshare(weighted)).mesh);
});

test('上限（GLB）: 1 つのノードの中で同じ位置のデータを使うプリミティブでも、モーフのターゲットが違えば、それぞれのモーフをかける', () => {
  // 位置（三角形 1 枚）と差分 2 つ（+x・+y）。プリミティブ a は差分 1、b は差分 2（どちらもターゲットの 0 番目）。
  // c と d は、同じ差分のアクセサをターゲットの 0 番目・1 番目に置く（重み 1 と 0.5 で、かかる量が違う）。
  const bytes = packGlb({
    arrays: [new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), new Float32Array([10, 0, 0, 10, 0, 0, 10, 0, 0]), new Float32Array([0, 10, 0, 0, 10, 0, 0, 10, 0])],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 3, type: 'VEC3' },
    ],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }] }, { attributes: { POSITION: 0 }, targets: [{ POSITION: 2 }] }], weights: [1] },
      { primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }, {}] }, { attributes: { POSITION: 0 }, targets: [{}, { POSITION: 1 }] }], weights: [1, 0.5] },
    ],
    nodes: [{ mesh: 0 }, { mesh: 1, translation: [0, 0, 100] }],
  });
  const { mesh } = parseMesh(bytes);
  const corners = mesh.f.map((face) => face.map((i) => mesh.v[i]));
  // glTF の (x, y, z) はアプリの (x, -z, y)
  assert.deepEqual(corners, [
    [[10, 0, 0], [11, 0, 0], [10, 0, 1]], // a: +x 10
    [[0, 0, 10], [1, 0, 10], [0, 0, 11]], // b: +y 10
    [[10, -100, 0], [11, -100, 0], [10, -100, 1]], // c: 0 番目、重み 1
    [[5, -100, 0], [6, -100, 0], [5, -100, 1]], // d: 1 番目、重み 0.5
  ]);
  // 1 つのノードだけに置いたもの（位置のデータは単独。c はすべて変換し、組の違う d は参照する頂点だけを変換する）も、
  // 共有をなくしてすべて変換したものと同じ
  const single = rewrite(bytes, (json) => { json.nodes = [{ mesh: 1 }]; });
  const read = countReads('getFloat32', () => parseMesh(single));
  // （d は参照する頂点だけを変換するが、すべての頂点を参照するので、通知まで同じ。数を示す文の条件のまま）
  assertSameAsUnshared(read.result, parseMesh(unshare(single)), { uncounted: false });
  assert.equal(read.calls, 3 * 6 + (3 * 3 + 3 * 3) + 3 * 6); // c の変換・位置と差分の走査（d の範囲の確認）・d の変換
});

/**
 * 頂点 vertices 個（互いに違う位置。3 つずつ面積のある三角形）・添字なしの三角形の並び・モーフのターゲット targets 個（重み 0.5。
 * 差分は k 番目が一様に (k + 1) / 8）のメッシュ 1 つを、nodes に置く GLB。アクセサ: 0 = 位置、1〜targets = 差分。
 */
function morphSharedGlb(vertices, targets, nodes) {
  const positions = new Float32Array(vertices * 3);
  for (let v = 0; v < vertices; v++) {
    const j = Math.floor(v / 3);
    positions.set([[j, 0, 0], [j + 0.5, 1, 0], [j, 0, 1]][v % 3], v * 3);
  }
  const deltas = Array.from({ length: targets }, (_, k) => new Float32Array(vertices * 3).fill((k + 1) / 8));
  return packGlb({
    arrays: [positions, ...deltas],
    accessors: [positions, ...deltas].map((_, a) => ({ bufferView: a, componentType: 5126, count: vertices, type: 'VEC3' })),
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, targets: deltas.map((_, k) => ({ POSITION: k + 1 })) }], weights: Array(targets).fill(0.5) }],
    nodes,
  });
}

test('上限（GLB）: 同じ組と変換の値で変換を使い回すノードは、変換済みの頂点を延べに予約し直さない（変換や重みが違えば、今までどおり数える）', () => {
  const DELTAS = { code: 'too_complex', message: '読み取るモーフの差分が多すぎます（同じデータを複数の箇所から参照するものは、参照ごとに数えます）。' };
  const VERTICES = { code: 'too_complex', message: '読み取る頂点が多すぎます（同じデータを複数の箇所から参照するものは、参照ごとに数えます）。' };
  // モーフ: 頂点 30・ターゲット 8・三角形 10 枚のメッシュを、変換の同じ 2 つのノードに置く。三角形の上限 100 → 延べ 300。
  // 最初のノードで全頂点を変換し、差分の延べは 30 × 8 = 240。2 つ目は全頂点が変換済み（使い回す）なので、変換も予約もしない
  // （以前は 2 つ目でも 240 を予約し、480 > 300 で too_complex にしていた。実際の差分の延べは 240 のまま）。
  const limits = { maxTriangles: 100 };
  const same = morphSharedGlb(30, 8, [{ mesh: 0 }, { mesh: 0 }]);
  const read = countReads('getFloat32', () => countVertices(() => parseMesh(same, { limits })));
  assert.equal(read.result.result.mesh.f.length, 20);
  // 位置と差分の生の値の走査（範囲の確認）30 × 3 × 9 と、1 つ目のノードの変換 30 × 3 × 9。2 つ目のノードは読まない。
  assert.equal(read.calls, 2 * 30 * 3 * 9);
  assert.equal(read.result.created, 30);
  // 共有をなくしたもの（すべて変換する）と同じ（すべての頂点を参照するので、通知まで同じ）
  assertSameAsUnshared(read.result.result, parseMesh(unshare(same), { limits: { maxTriangles: 1000 } }), { uncounted: false });
  // 変換の値が違う・重みが違うノードは、変換し直すので延べに数える（240 + 240 > 300）
  assert.deepEqual(failure(() => parseMesh(morphSharedGlb(30, 8, [{ mesh: 0 }, { mesh: 0, translation: [1, 0, 0] }]), { limits })), DELTAS);
  assert.deepEqual(failure(() => parseMesh(morphSharedGlb(30, 8, [{ mesh: 0 }, { mesh: 0, weights: Array(8).fill(0.25) }]), { limits })), DELTAS);

  // モーフなし（位置の変換の延べ）: 単独の B（頂点 150、面 1 枚。すべて変換する）を先に読み、共有の A（頂点 90、添字なしの三角形 30 枚）を
  // 変換の同じ 2 つのノードに置く。延べ 150 + 90 = 240。2 つ目のノードは使い回すので 90 を予約し直さない（以前は 330 > 300 で too_complex）。
  const plain = (second) => {
    const b = new Float32Array(150 * 3).map((_, i) => i);
    b.set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const a = new Float32Array(90 * 3);
    for (let v = 0; v < 90; v++) a.set([[1000 + v, 0, 0], [1000 + v, 1, 0], [1000 + v, 0, 1]][v % 3], v * 3);
    return packGlb({
      arrays: [b, a, new Uint16Array([0, 1, 2, 0])],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 150, type: 'VEC3' },
        { bufferView: 1, componentType: 5126, count: 90, type: 'VEC3' },
        { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 2 }] }, { primitives: [{ attributes: { POSITION: 1 } }] }],
      nodes: [{ mesh: 0 }, { mesh: 1 }, { mesh: 1, ...second }],
    });
  };
  const reused = countReads('getFloat32', () => countVertices(() => parseMesh(plain({}), { limits })));
  assert.equal(reused.result.result.mesh.f.length, 61);
  assert.equal(reused.calls, 150 * 3 + 90 * 3 + 90 * 3); // B の変換・A の走査・A の変換（1 回）
  assert.equal(reused.result.created, 240);
  assertSameAsUnshared(reused.result.result, parseMesh(unshare(plain({})), { limits: { maxTriangles: 1000 } }), { uncounted: false });
  assert.deepEqual(failure(() => parseMesh(plain({ translation: [0, 0, 1] }), { limits })), VERTICES);
  // 変換の値が違っても、延べに収まる上限なら読む（予約は実際の変換の数: 150 + 90 + 90 = 330）
  assert.equal(parseMesh(plain({ translation: [0, 0, 1] }), { limits: { maxTriangles: 110 } }).mesh.f.length, 61);

  // 使い回す組でも、まだ変換していない頂点を新しく参照するなら、その分は予約する（変換の延べの上界 3 × 三角形の上限は崩さない）。
  // B（頂点 6、面 1 枚。すべて変換）、共有の A（頂点 6）を恒等のノード n1 が [0, 1, 2]、ずらしたノード n2 が [0, 1, 2]、恒等のノード n3 が
  // [3, 4, 5] で使う。n3 は n1 の組を使い回すが、3 頂点は未変換。延べ 6 + 3 + 3 + 3 = 15。
  const partial = packGlb({
    arrays: [new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 5, 5, 5, 6, 6, 6, 7, 7, 7]), new Float32Array([100, 0, 0, 101, 0, 0, 100, 1, 0, 200, 0, 0, 201, 0, 0, 200, 0, 1]), new Uint16Array([0, 1, 2, 3, 4, 5])],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 6, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 6, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
      { bufferView: 2, byteOffset: 6, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 }, indices: 2 }] },
      { primitives: [{ attributes: { POSITION: 1 }, indices: 2 }] },
      { primitives: [{ attributes: { POSITION: 1 }, indices: 3 }] },
    ],
    nodes: [{ mesh: 0 }, { mesh: 1 }, { mesh: 1, translation: [0, 0, 50] }, { mesh: 2 }],
  });
  const fits = countVertices(() => parseMesh(partial, { limits: { maxTriangles: 5 } })); // 延べ 15
  assert.deepEqual([fits.result.mesh.f.length, fits.created], [4, 15]);
  assert.deepEqual(fits.result.mesh, parseMesh(unshare(partial)).mesh);
  // 三角形の上限 4 → 延べ 12。n3 の 3 頂点を変換すると 15 になるので、変換する前に断る
  const over = countVertices(() => failure(() => parseMesh(partial, { limits: { maxTriangles: 4 } })));
  assert.deepEqual(over.result, VERTICES);
  assert.ok(over.created <= 12, `作った頂点 ${over.created}`);
});

test('上限（GLB）: 既定の上限で、頂点 90,000・ターゲット 8・三角形 30,000 枚のメッシュを変換の同じ 2 つのノードに置いたものは読む', () => {
  assert.equal(MESH_LIMITS.maxTriangles, 400_000); // 延べ 1,200,000。差分の延べは 90,000 × 8 = 720,000（使い回すノードで予約し直すと 1,440,000）
  const same = morphSharedGlb(90_000, 8, [{ mesh: 0 }, { mesh: 0 }]);
  const { created, result } = countVertices(() => parseMesh(same));
  assert.equal(result.mesh.f.length, 60_000);
  assert.equal(created, 90_000);
  assert.deepEqual(result.mesh, parseMesh(unshare(same), { limits: { maxTriangles: 500_000 } }).mesh);
  // 変換の値が違うノードは変換し直すので、差分の延べ 1,440,000 で too_complex
  assert.equal(code(() => parseMesh(morphSharedGlb(90_000, 8, [{ mesh: 0 }, { mesh: 0, translation: [1, 0, 0] }]))), 'too_complex');
});

test('上限（GLB）: ノードの数・入れ子の深さは、上限ちょうどは読み、超えたら固定の文で拒否する。循環・重複の参照も拒否する', () => {
  const chain = (length) => Array.from({ length }, (_, i) => (i < length - 1 ? { children: [i + 1] } : { mesh: 0 }));
  // 深さ 0〜32 の 33 段はちょうど、34 段は超える
  assert.equal(MESH_LIMITS.maxDepth, 32);
  assert.equal(parseMesh(sharedGlb({ primitives: [triangle], nodes: chain(33) })).mesh.f.length, 1);
  assert.deepEqual(failure(() => parseMesh(sharedGlb({ primitives: [triangle], nodes: chain(34) }))), { code: 'too_complex', message: 'ノードの入れ子が深すぎます。' });
  // ノードの数
  const nodes = (n) => Array.from({ length: n }, () => ({ mesh: 0 }));
  assert.equal(parseMesh(sharedGlb({ primitives: [triangle], nodes: nodes(MESH_LIMITS.maxNodes) })).mesh.f.length, MESH_LIMITS.maxNodes);
  assert.deepEqual(failure(() => parseMesh(sharedGlb({ primitives: [triangle], nodes: nodes(MESH_LIMITS.maxNodes + 1) }))), { code: 'too_complex', message: 'ノードが多すぎます。' });
  // 循環（自分自身・2 つの間）と、同じノードを 2 回たどるもの
  const cycle = { code: 'malformed', message: 'glTF のノードが循環しているか、重複して参照されています。' };
  const withScene = (nodeList, roots) => {
    const bytes = sharedGlb({ primitives: [triangle], nodes: nodeList });
    // シーンを足した GLB を作り直す（sharedGlb はシーンを持たない）
    const view = new DataView(bytes.buffer);
    const jsonLength = view.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)));
    return glb({ ...json, scenes: [{ nodes: roots }] }, bytes.subarray(28 + jsonLength));
  };
  assert.deepEqual(failure(() => parseMesh(withScene([{ mesh: 0, children: [0] }], [0]))), cycle);
  assert.deepEqual(failure(() => parseMesh(withScene([{ children: [1] }, { mesh: 0, children: [0] }], [0]))), cycle);
  assert.deepEqual(failure(() => parseMesh(withScene([{ mesh: 0 }], [0, 0]))), cycle);
  assert.deepEqual(failure(() => parseMesh(withScene([{ children: [1, 1] }, { mesh: 0 }], [0]))), cycle);
});

// ---------------------------------------------------------------- OBJ の継続行

/** 四面体（外向き）。行末の \ で、値を任意の数の行に分けて書いたものと、分けずに書いたものを作る。 */
function tetraObj(split) {
  const rows = ['v 0 0 0', 'v 1 0 0', 'v 0 1 0', 'v 0 0 1', 'f 1 3 2', 'f 1 2 4', 'f 1 4 3', 'f 2 3 4'];
  return `${rows.map((row, i) => (split ? split(row, i) : row)).join('\n')}\n`;
}

test('上限（OBJ）: 継続行が多くても結果は継続しない書き方と同じ（小さな例・大きめの例）。続く行の無い終わりは同じ文で拒否する', () => {
  const reference = parseMesh(encode(tetraObj()));
  assert.equal(reference.mesh.f.length, 4);
  // 小さな例: 値ごとに行を分ける・空の継続行をはさむ
  const small = tetraObj((row) => row.split(' ').join(' \\\n'));
  assert.deepEqual(parseMesh(encode(small)), reference);
  const blanks = tetraObj((row) => row.replace(' ', ' \\\n\\\n  \\\n'));
  assert.deepEqual(parseMesh(encode(blanks)), reference);
  // 大きめの例: 1 つの行を 2 万行の継続でつなぐ（v の行と f の行）
  const many = 20_000;
  const long = tetraObj((row, i) => (i === 1 || i === 6 ? row.replace(' ', ` \\\n${'\\\n'.repeat(many)}`) : row));
  assert.deepEqual(parseMesh(encode(long)), reference);
  // 継続だけが長く、面の無いもの（読み終えて「三角形が無い」）
  assert.equal(code(() => parseMesh(encode(`v 0 0 0 \\\n${'\\\n'.repeat(many)}0\n`))), 'empty');
  // 続く行の無いまま終わるもの・数でない値を飲み込んだものは、行番号（始まりの行）を含む同じ文で拒否する
  assert.deepEqual(failure(() => parseMesh(encode(`${tetraObj()}v 1 \\\n${'\\\n'.repeat(many)}`))), {
    code: 'malformed', message: 'OBJ の 9 行目から続く行（行末の \\）が、続く行の無いままファイルの終わりになっています。',
  });
  assert.deepEqual(failure(() => parseMesh(encode(`${tetraObj()}v 1 \\\n${'\\\n'.repeat(many)}x 2\n`))), {
    code: 'malformed', message: 'OBJ の 9 行目から続く頂点の行（行末の \\）に、数でない値があります。',
  });
});

test('上限（OBJ）: 継続行をつなぐ手間は、ファイルの大きさに比例する（つなぎながら末尾を調べ直す書き方に戻らない）', () => {
  // 時間は測らず、文字列の切り出し（slice）の結果の長さと、末尾を調べる（endsWith）文字列の長さの合計を数える。
  // つなぎながら調べ直す書き方では、継続行の数の 2 乗に増える（2 万行で数億文字）。差し替えは必ず元に戻す。
  const examined = (text) => {
    const { slice, endsWith } = String.prototype;
    let chars = 0;
    String.prototype.slice = function countedSlice(...args) {
      const result = slice.apply(this, args);
      chars += result.length;
      return result;
    };
    String.prototype.endsWith = function countedEndsWith(...args) {
      chars += this.length;
      return endsWith.apply(this, args);
    };
    try {
      assert.equal(parseMesh(encode(text)).mesh.f.length, 1);
    } finally {
      String.prototype.slice = slice;
      String.prototype.endsWith = endsWith;
    }
    return chars;
  };
  for (const many of [1_000, 20_000]) {
    const text = `v 0 0 0\nv 1 0 0\nv 0 1 \\\n${'\\\n'.repeat(many)}0\nf 1 \\\n${' \\\n'.repeat(many)}2 3\n`;
    const chars = examined(text);
    assert.ok(chars <= 2 * text.length, `継続 ${many} 行: 調べた文字数 ${chars}（ファイル ${text.length} 文字）`);
  }
  assert.equal(String.prototype.slice.name, 'slice');
  assert.equal(String.prototype.endsWith.name, 'endsWith');
});

test('上限（GLB）: 「使われない頂点」の通知は、正確に数えられるときだけ数を示す（面が参照する頂点だけを変換して、参照されない頂点が残るときは数を示さない）', () => {
  // A = 位置 6 個（面は先頭 3 頂点の 1 枚。互いに違う位置）を 1 つのノードだけが使う（単独 → すべて変換）。
  // B = 位置 3 個（面 1 枚、すべての頂点を使う）を変換の違う 2 つのノードが使う（共有 → 面が参照する頂点だけを変換）。
  // C = 位置 4 個（面 1 枚、4 つ目は使わない）を変換の違う 2 つのノードが使う（共有）。
  const tri = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  const build = (meshes, nodes) => packGlb({
    arrays: [new Float32Array([...tri, 5, 5, 5, 6, 6, 6, 7, 7, 7]), new Float32Array(tri), new Float32Array([...tri, 3, 3, 3]), new Uint16Array([0, 1, 2, 0])],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 6, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 4, type: 'VEC3' },
      { bufferView: 3, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    meshes: meshes.map((position) => ({ primitives: [{ attributes: { POSITION: position }, indices: 3 }] })),
    nodes: nodes.map((mesh, n) => ({ mesh, translation: [n * 100, 0, 0] })),
  });
  // 1. すべて変換したもの（A）だけ: 数つき（main と同じ文・同じ数）
  const onlyA = build([0], [0]);
  assert.deepEqual(parseMesh(onlyA).notes, ['どの面にも使われていない頂点 3 個は読み込みませんでした。']);
  // 2. 参照する頂点だけを変換したもの（B）が、すべての頂点を参照した: 作った頂点はすべて変換したときと同じなので、数は正確（A の 3 個）。
  //    共有をなくしてすべて変換したものと、通知まで同じ。
  const withB = build([0, 1], [0, 1, 1]);
  const exact = parseMesh(withB);
  assert.deepEqual(exact.notes, ['どの面にも使われていない頂点 3 個は読み込みませんでした。']);
  assertSameAsUnshared(exact, parseMesh(unshare(withB)), { uncounted: false });
  // 使われない頂点が無ければ、通知も無い（B だけ）
  assert.deepEqual(parseMesh(build([1], [0, 0])).notes, []);
  // 3. 参照する頂点だけを変換したもの（C）に、参照されない頂点が残る: 数を示さない（A のすべて変換した 3 個があっても、数は示さない）。
  //    基準（共有をなくしてすべて変換）は 3 ＋ 1 × 2 ノード = 5 個。形は同じ。
  const withC = build([0, 2], [0, 1, 1]);
  const uncounted = parseMesh(withC);
  assert.deepEqual(uncounted.notes, [UNUSED_VERTICES_UNCOUNTED]);
  const reference = parseMesh(unshare(withC));
  assert.deepEqual(reference.notes, ['どの面にも使われていない頂点 5 個は読み込みませんでした。']);
  assertSameAsUnshared(uncounted, reference, { uncounted: true });
  // C だけ（すべて変換したものに使われない頂点が無くても）: 数を示さない
  assert.deepEqual(parseMesh(build([2], [0, 0])).notes, [UNUSED_VERTICES_UNCOUNTED]);
  // 既定の上限で、1 つの頂点のデータを多数のノードが分けて使うもの: 数を示すと、ファイルにある頂点の数（600,000）を超える延べになる
  // （4,000 ノード × 597 個 ≒ 239 万）。通知は数を示さない文 1 つだけ（数字を含まない）。
  const spread = sharedGlb({ vertices: 600_000, meshes: [{ primitives: [triangle] }], nodes: Array.from({ length: 4000 }, (_, n) => ({ mesh: 0, translation: [n, 0, 0] })) });
  const wide = parseMesh(spread);
  assert.equal(wide.mesh.f.length, 4000);
  assert.deepEqual(wide.notes, [UNUSED_VERTICES_UNCOUNTED]);
  assert.ok(!/\d/.test(UNUSED_VERTICES_UNCOUNTED));
});
