// 外部のメッシュの読み取り（不信入力）で、読む量そのものに上限を置くこと。
// - GLB: 同じデータを多くのプリミティブ・ノードから参照しても、読む頂点・面の頂点の指定・モーフの差分は延べで数え、
//   上限を超えるものは、そのプリミティブを読み始める前に拒否する。プリミティブの延べの数・モーフの重みの数にも上限を置く。
// - OBJ: 行末の \ による継続行が多くても、読む手間は行の数に比例する（結果は継続しない書き方と同じ）。
// 時間は環境に依存するので判定に使わない。読み取りの呼び出し回数と、拒否の種類・文で確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { MESH_LIMITS, MeshInputError, parseMesh } from '../shared/mesh/formats.js';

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
 * 位置のデータ 1 つ（vertices 個。先頭の 3 つは三角形、残りは 0）と、添字のデータ 1 つ（Uint16）を持つ GLB。
 * アクセサ: 0 = 位置（vertices 個）、1 = 添字（indices 全部）、2 = 添字（0 個）。
 * primitives は、すべてのプリミティブが同じアクセサを参照する並び。nodes を渡さなければ、ノード 1 つ・メッシュ 1 つ。
 */
function sharedGlb({ vertices = 3, indices = [0, 1, 2], primitives, nodes = null, meshes = null }) {
  const positions = new Float32Array(vertices * 3);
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

/** 同じメッシュ（mesh 0）を置くノード n 個と、最後に三角形 1 枚のメッシュ（mesh 1）を置くノード 1 つ。 */
const placed = (n, last = true) => [...Array.from({ length: n }, () => ({ mesh: 0 })), ...(last ? [{ mesh: 1 }] : [])];

test('上限（GLB）: 読む頂点は延べで数える。上限ちょうどは読み、超えるものは読み始める前に拒否する', () => {
  // 三角形の上限 4 → 延べの上限は 3 × 4 = 12 頂点。位置 6 個のメッシュを 2 つのノードに置くと 12（三角形は 2 枚で、三角形の上限には届かない）。
  const limits = { maxTriangles: 4 };
  const ok = countReads('getFloat32', () => parseMesh(sharedGlb({ vertices: 6, primitives: [triangle], nodes: placed(2, false) }), { limits }));
  assert.equal(ok.result.mesh.f.length, 2);
  assert.equal(ok.calls, 2 * 6 * 3);
  // 3 つ目のノード（延べ 18）は、位置を 1 つも読まずに拒否する
  const over = countReads('getFloat32', () => failure(() => parseMesh(sharedGlb({ vertices: 6, primitives: [triangle], nodes: placed(3, false) }), { limits })));
  assert.deepEqual(over.result, { code: 'too_complex', message: '読み取る頂点が多すぎます（同じデータを複数の箇所から参照するものは、参照ごとに数えます）。' });
  assert.equal(over.calls, 2 * 6 * 3);
  // 1 つ目で超えるなら、何も読まない
  const first = countReads('getFloat32', () => code(() => parseMesh(sharedGlb({ vertices: 13, primitives: [triangle] }), { limits })));
  assert.deepEqual([first.result, first.calls], ['too_complex', 0]);
  assert.equal(parseMesh(sharedGlb({ vertices: 12, primitives: [triangle] }), { limits }).mesh.f.length, 1);
});

test('上限（GLB）: 同じ位置のデータを、1 つのノードの多数のプリミティブが参照するものは 1 回だけ読む。多数のノードから参照するものは延べの上限で早く拒否する', () => {
  const limits = { maxTriangles: 100 }; // 延べの上限 300 頂点
  // 1 つのノードの中: 1 万個の面の無いプリミティブが同じ位置を参照しても、読むのは 1 回（数えるのも 1 回）
  const one = countReads('getFloat32', () => parseMesh(sharedGlb({ vertices: 100, primitives: [...Array(10_000).fill(empty), triangle] }), { limits }));
  assert.equal(one.result.mesh.f.length, 1);
  assert.equal(one.calls, 100 * 3);
  // 多数のノード: ノードごとに変換が違うので読み直し、延べに数える。3 つ目のノードまでだけ読み、4 つ目で拒否する
  const meshes = [{ primitives: [empty] }, { primitives: [triangle] }];
  const many = countReads('getFloat32', () => code(() => parseMesh(sharedGlb({ vertices: 100, meshes, nodes: placed(4000) }), { limits })));
  assert.equal(many.result, 'too_complex');
  assert.equal(many.calls, 3 * 100 * 3); // 上限がなければ 4,000 × 100 × 3 回より多い
});

test('上限（GLB）: 既定の上限（三角形 40 万 → 延べ 120 万頂点）でも、超えるノードは読む前に拒否する', () => {
  assert.equal(MESH_LIMITS.maxTriangles, 400_000);
  const meshes = [{ primitives: [empty] }, { primitives: [triangle] }];
  const bytes = sharedGlb({ vertices: 600_000, meshes, nodes: placed(3) });
  const { calls, result } = countReads('getFloat32', () => code(() => parseMesh(bytes)));
  assert.equal(result, 'too_complex');
  assert.equal(calls, 2 * 600_000 * 3); // 延べ 120 万ちょうどまでは読み、3 つ目は読まない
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
  // 同じメッシュを別のノードに置けば、ノードごとに読み直し、延べに数える（変換が違うので使い回さない）
  const twice = countReads('getFloat32', () => parseMesh(materialSplitGlb(317, 12, 2)));
  assert.deepEqual([twice.result.mesh.f.length, twice.calls], [2 * 199_712, 2 * 100_489 * 3]);
  // 延べでの拒否: 頂点 12,100 のうち先頭の 100 枚だけを 4 つのプリミティブで面にしたメッシュ。三角形の上限 12,100 → 延べ 36,300 頂点。
  // 1 つのノードの中では 1 回だけ数える（4 回数えると 48,400 で超える）。3 ノードはちょうど、4 ノードは超える。
  const limits = { maxTriangles: 12_100 };
  assert.equal(parseMesh(materialSplitGlb(110, 4, 1, 100), { limits }).mesh.f.length, 100);
  assert.equal(parseMesh(materialSplitGlb(110, 4, 3, 100), { limits }).mesh.f.length, 300);
  assert.equal(code(() => parseMesh(materialSplitGlb(110, 4, 4, 100), { limits })), 'too_complex');
});

test('上限（GLB）: 面の頂点の指定（添字）も延べで数える。帯をつなぐ面積の無い三角形も含め、超えたら添字を読む前に拒否する', () => {
  // 三角形の上限 2 → 延べの上限 6。三角形 1 枚（添字 3）＋帯（添字 3、すべて同じ頂点で面にならない）でちょうど 6。
  const limits = { maxTriangles: 2 };
  const strip = { attributes: { POSITION: 0 }, indices: 1, mode: 5 };
  const ok = parseMesh(sharedGlb({ vertices: 3, indices: [0, 0, 0], primitives: [{ attributes: { POSITION: 0 } }, strip] }), { limits });
  assert.equal(ok.mesh.f.length, 1);
  assert.ok(ok.notes.some((note) => note.includes('面積の無い三角形 1 個')), JSON.stringify(ok.notes));
  const over = countReads('getUint16', () => failure(() => parseMesh(sharedGlb({ vertices: 3, indices: [0, 0, 0, 0], primitives: [{ attributes: { POSITION: 0 } }, strip] }), { limits })));
  assert.deepEqual(over.result, { code: 'too_complex', message: '読み取る面の頂点の指定が多すぎます（同じデータを複数の箇所から参照するものは、参照ごとに数えます）。' });
  assert.equal(over.calls, 0);
  // 同じ添字のデータを多数の帯が参照するもの（どれも面にならない）
  const many = sharedGlb({ vertices: 3, indices: Array(30).fill(0), primitives: [...Array(1000).fill(strip), triangle] });
  const stitched = countReads('getUint16', () => code(() => parseMesh(many, { limits: { maxTriangles: 20 } })));
  assert.deepEqual([stitched.result, stitched.calls], ['too_complex', 2 * 30]); // 延べ 60 まで読み、3 つ目は読まない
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
  // 頂点の無い差分も、照合の手間として 1 つに数える（並べても延べの上限で止まる）
  assert.equal(parseMesh(morphGlb({ targets: 1, weights: [1], empty: 3 }), { limits }).mesh.f.length, 1);
  assert.equal(code(() => parseMesh(morphGlb({ targets: 1, weights: [1], empty: 4 }), { limits })), 'too_complex');

  // 重みの数（= ターゲットの数）の上限。すべて 0 でも、上限を超える重みの並びは拒否する。
  assert.equal(MESH_LIMITS.maxMorphTargets, 1024);
  const max = MESH_LIMITS.maxMorphTargets;
  assert.equal(parseMesh(morphGlb({ targets: max, weights: Array(max).fill(0) })).mesh.f.length, 1);
  assert.deepEqual(failure(() => parseMesh(morphGlb({ targets: max + 1, weights: Array(max + 1).fill(0) }))), { code: 'too_complex', message: 'モーフターゲット（形の変形）が多すぎます。' });
  assert.equal(code(() => parseMesh(morphGlb({ targets: 3, weights: [0, 0, 0] }), { limits: { maxMorphTargets: 2 } })), 'too_complex');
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
});
