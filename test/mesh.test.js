// 外部で作られたメッシュの読み取り（不信入力）・検査・アセット型。
import test from 'node:test';
import assert from 'node:assert/strict';
import { MESH_LIMITS, MeshInputError, detectMeshFormat, parseMesh } from '../shared/mesh/formats.js';
import { checkMesh, meshIssues, meshShells } from '../shared/mesh/check.js';
import { ASSET_FORMAT, applyOperations, assetReport, hasSizing, isMeshAsset, validateAsset, validateOperations } from '../shared/mesh/asset.js';
import { toGlb, toStl } from '../shared/geometry/export.js';
import { blobMesh } from '../server/gen/mock.js';
import { buildMesh, defaultSpec } from '../shared/spec.js';

// 1 辺 2 の立方体（閉じていて、面は外向き）
const cube = () => ({
  v: [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0], [0, 0, 2], [2, 0, 2], [2, 2, 2], [0, 2, 2]],
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});
const bytesOf = (data) => new Uint8Array(data);
const code = (fn) => {
  try { fn(); } catch (error) {
    assert.ok(error instanceof MeshInputError, `MeshInputError ではない: ${error?.stack}`);
    return error.code;
  }
  return 'no-error';
};

/** テスト用の GLB を、JSON と BIN から組み立てる。 */
function glb(json, bin = new Uint8Array(0), { jsonType = 0x4e4f534a, declaredLength = null } = {}) {
  const pad = (bytes, fill) => {
    const out = new Uint8Array(Math.ceil(bytes.length / 4) * 4).fill(fill);
    out.set(bytes);
    return out;
  };
  const j = pad(new TextEncoder().encode(typeof json === 'string' ? json : JSON.stringify(json)), 0x20);
  const b = pad(bin, 0);
  const total = 12 + 8 + j.length + (b.length ? 8 + b.length : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, declaredLength ?? total, true);
  view.setUint32(12, j.length, true);
  view.setUint32(16, jsonType, true);
  out.set(j, 20);
  if (b.length) {
    view.setUint32(20 + j.length, b.length, true);
    view.setUint32(24 + j.length, 0x004e4942, true);
    out.set(b, 28 + j.length);
  }
  return out;
}
/** 三角形 1 枚ぶんの位置（float32 × 9）と、それを指す最小の glTF。 */
function triangleGltf(extra = {}, positions = [0, 0, 0, 1, 0, 0, 0, 1, 0]) {
  const bin = new Uint8Array(new Float32Array(positions).buffer);
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: positions.length / 3, type: 'VEC3' }],
    ...extra,
  };
  return { json, bin };
}

test('読み取り: アプリが書き出した STL / GLB を読み戻すと、同じ形（閉じた立体・同じ体積）になる', () => {
  const mesh = buildMesh(defaultSpec('planter'), 'preview');
  const original = checkMesh(mesh);
  assert.equal(original.watertight, true);
  const stl = parseMesh(bytesOf(toStl(mesh)));
  assert.equal(stl.format, 'stl');
  const fromStl = checkMesh(stl.mesh);
  assert.equal(fromStl.watertight, true);
  assert.equal(fromStl.triangles, original.triangles);
  assert.ok(Math.abs(fromStl.volume - original.volume) / original.volume < 1e-4);
  // GLB はメートル・Y 上向きで書き出される。読み取りは Z 上向きへ戻す（単位は戻さない: 外部のメッシュの単位は分からないため）
  const glbFile = parseMesh(bytesOf(toGlb(mesh)));
  assert.equal(glbFile.format, 'glb');
  const fromGlb = checkMesh(glbFile.mesh);
  assert.equal(fromGlb.watertight, true);
  assert.ok(Math.abs(fromGlb.volume * 1e9 - original.volume) / original.volume < 1e-3);
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(fromGlb.dimensions[k] * 1000 - original.dimensions[k]) < 0.01, `軸 ${k}`);
});

test('読み取り: ASCII の STL と OBJ（四角形の面・負の番号・法線つき）', () => {
  const ascii = 'solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n';
  const stl = parseMesh(new TextEncoder().encode(ascii));
  assert.deepEqual([stl.format, stl.mesh.v.length, stl.mesh.f.length], ['stl', 3, 1]);
  const obj = parseMesh(new TextEncoder().encode('# c\nv 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nvn 0 0 1\nf 1//1 2//1 3//1 4//1\nf -4 -3 -2\n'));
  assert.deepEqual([obj.format, obj.mesh.v.length, obj.mesh.f.length], ['obj', 4, 3]);
  assert.equal(detectMeshFormat(new TextEncoder().encode('hello world')), null);
});

test('読み取り: どの面にも使われていない頂点は外寸に数えない', () => {
  // 四面体に、遠く離れた未使用の頂点を 1 つ足した OBJ。残すと Z の外寸が 1 → 4 になり、大きさの指定が実際の形とずれる。
  const text = 'v 0 0 0\nv 0.5 0.5 -3\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 4 3\nf 1 3 5\nf 1 5 4\nf 3 4 5\n';
  const parsed = parseMesh(new TextEncoder().encode(text));
  assert.equal(parsed.mesh.v.length, 4);
  assert.ok(parsed.notes.some((note) => note.includes('使われていない頂点 1 個')));
  const check = checkMesh(parsed.mesh);
  assert.deepEqual(check.dimensions, [1, 1, 1]);
  assert.equal(check.watertight, true);
  assert.equal(check.unusedVertices, 0);
});

test('読み取り: 壊れた・大きすぎる・数値でない入力は、全体を拒否する', () => {
  const enc = (text) => new TextEncoder().encode(text);
  assert.equal(code(() => parseMesh('not bytes')), 'malformed');
  assert.equal(code(() => parseMesh(new Uint8Array(0))), 'empty');
  assert.equal(code(() => parseMesh(enc('<html>'))), 'unknown_format');
  assert.equal(code(() => parseMesh(new Uint8Array(100), { limits: { ...MESH_LIMITS, maxBytes: 99 } })), 'too_large');
  // バイナリ STL: 記録された三角形の数と大きさが合わない / 数が上限を超える（確保する前に止める）
  const stl = bytesOf(toStl(cube()));
  // （バイナリ STL は「大きさ = 84 + 50 × 三角形の数」で見分けるので、合わないものは STL として読み始めない）
  assert.equal(code(() => parseMesh(stl.slice(0, stl.length - 10))), 'unknown_format');
  const huge = stl.slice();
  new DataView(huge.buffer).setUint32(80, 0xffffffff, true);
  assert.equal(code(() => parseMesh(huge)), 'unknown_format');
  assert.equal(code(() => parseMesh(stl, { limits: { ...MESH_LIMITS, maxTriangles: 11 } })), 'too_many_triangles');
  const nan = stl.slice();
  new DataView(nan.buffer).setFloat32(84 + 12, NaN, true);
  assert.equal(code(() => parseMesh(nan)), 'not_finite');
  const far = stl.slice();
  new DataView(far.buffer).setFloat32(84 + 12, 1e30, true);
  assert.equal(code(() => parseMesh(far)), 'out_of_range');
  // OBJ
  assert.equal(code(() => parseMesh(enc('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 9\n'))), 'index_out_of_range');
  assert.equal(code(() => parseMesh(enc('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 0\n'))), 'malformed');
  assert.equal(code(() => parseMesh(enc('v 0 0 abc\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'))), 'not_finite');
  assert.equal(code(() => parseMesh(enc('v 0 0 0\nv 1 0 0\nv 0 1 0\n'))), 'empty');
  assert.equal(code(() => parseMesh(enc('v 0 0 1e999\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'))), 'not_finite');
});

test('読み取り（GLB）: 外部参照・未対応の拡張・範囲外の参照・循環は拒否する', () => {
  const ok = triangleGltf();
  assert.equal(parseMesh(glb(ok.json, ok.bin)).mesh.f.length, 1);
  const reject = (extra, expected, positions) => {
    const { json, bin } = triangleGltf(extra, positions);
    assert.equal(code(() => parseMesh(glb(json, bin))), expected, JSON.stringify(extra));
  };
  // 外部のファイル・URL・data URI を読みに行く経路は無い
  reject({ buffers: [{ byteLength: 36, uri: 'file:///etc/passwd' }] }, 'external_reference');
  reject({ buffers: [{ byteLength: 36, uri: '../../secret.bin' }] }, 'external_reference');
  reject({ buffers: [{ byteLength: 36, uri: 'https://example.com/a.bin' }] }, 'external_reference');
  reject({ buffers: [{ byteLength: 36, uri: 'data:application/octet-stream;base64,AAAA' }] }, 'external_reference');
  reject({ buffers: [{ byteLength: 36 }, { byteLength: 4 }] }, 'unsupported');
  reject({ extensionsRequired: ['KHR_draco_mesh_compression'] }, 'unsupported');
  reject({ accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', sparse: { count: 1 } }] }, 'unsupported');
  reject({ accessors: [{ bufferView: 0, componentType: 5123, count: 3, type: 'VEC3' }] }, 'unsupported');
  // バッファの外を指すアクセサ・ビュー
  reject({ accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' }] }, 'malformed');
  reject({ accessors: [{ bufferView: 0, byteOffset: 4, componentType: 5126, count: 3, type: 'VEC3' }] }, 'malformed');
  reject({ bufferViews: [{ buffer: 0, byteOffset: 8, byteLength: 36 }] }, 'malformed');
  reject({ bufferViews: [{ buffer: 0, byteOffset: -4, byteLength: 36 }] }, 'malformed');
  reject({ bufferViews: [{ buffer: 0, byteOffset: 0 }] }, 'malformed');
  reject({ bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36, byteStride: 2 }] }, 'malformed');
  reject({ accessors: [{ bufferView: 7, componentType: 5126, count: 3, type: 'VEC3' }] }, 'malformed');
  reject({ meshes: [{ primitives: [{ attributes: { POSITION: 5 } }] }] }, 'malformed');
  // ノードの循環・存在しないノード・深すぎる入れ子・壊れた変換
  reject({ nodes: [{ mesh: 0, children: [0] }] }, 'malformed');
  reject({ nodes: [{ children: [1] }, { children: [0], mesh: 0 }] }, 'malformed');
  reject({ scenes: [{ nodes: [3] }] }, 'malformed');
  reject({ nodes: [{ mesh: 0, scale: [1, 1] }] }, 'malformed');
  reject({ nodes: [{ mesh: 0, matrix: Array(16).fill('x') }] }, 'malformed');
  reject({ nodes: [{ mesh: 0, translation: [1e300, 0, 0] }] }, 'out_of_range');
  const chain = Array.from({ length: 40 }, (_, i) => (i < 39 ? { children: [i + 1] } : { mesh: 0 }));
  reject({ nodes: chain }, 'too_complex');
  // 数値でない位置・範囲外の添字
  reject({}, 'not_finite', [0, 0, 0, 1, 0, 0, 0, NaN, 0]);
  reject({}, 'not_finite', [0, 0, 0, 1, 0, 0, 0, Infinity, 0]);
  {
    const { json, bin } = triangleGltf();
    const indices = new Uint8Array(new Uint16Array([0, 1, 7, 0]).buffer);
    const all = new Uint8Array(bin.length + indices.length);
    all.set(bin); all.set(indices, bin.length);
    json.buffers = [{ byteLength: all.length }];
    json.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: 6 });
    json.accessors.push({ bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' });
    json.meshes[0].primitives[0].indices = 1;
    assert.equal(code(() => parseMesh(glb(json, all))), 'index_out_of_range');
  }
  // 入れ物そのものが壊れている
  assert.equal(code(() => parseMesh(glb(ok.json, ok.bin, { declaredLength: 9999 }))), 'malformed');
  assert.equal(code(() => parseMesh(glb(ok.json, ok.bin, { jsonType: 0x12345678 }))), 'malformed');
  assert.equal(code(() => parseMesh(glb('{"asset":', ok.bin))), 'malformed');
  assert.equal(code(() => parseMesh(glb('[1,2,3]', ok.bin))), 'malformed');
  assert.equal(code(() => parseMesh(glb(ok.json))), 'malformed'); // BIN チャンクが無い
  assert.equal(code(() => parseMesh(glb({ ...ok.json, asset: { version: '1.0' } }, ok.bin))), 'unsupported');
  assert.equal(code(() => parseMesh(glb({ ...ok.json, asset: undefined }, ok.bin))), 'unsupported');
  assert.equal(code(() => parseMesh(glb(ok.json, ok.bin, {}), { limits: { ...MESH_LIMITS, maxJsonBytes: 10 } })), 'malformed');
});

test('読み取り（GLB）: ノードの変換を適用する。鏡映では面の向きを保つ。三角形以外の要素は読まない', () => {
  const stl = cube();
  const base = bytesOf(toGlb({ v: stl.v.map((p) => p.map((n) => n * 1000)), f: stl.f }));
  const view = new DataView(base.buffer);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(base.subarray(20, 20 + jsonLength)));
  const bin = base.subarray(28 + jsonLength);
  const rebuilt = (nodes, extra = {}) => checkMesh(parseMesh(glb({ ...json, nodes, ...extra }, bin)).mesh);
  const plain = rebuilt([{ mesh: 0 }]);
  assert.equal(plain.watertight, true);
  assert.ok(Math.abs(plain.volume - 8) < 1e-4);
  // 拡大（2 倍 → 体積 8 倍）、入れ子の変換、鏡映（体積の符号が保たれる = 面が裏返らない）
  assert.ok(Math.abs(rebuilt([{ mesh: 0, scale: [2, 2, 2] }]).volume - 64) < 1e-3);
  assert.ok(Math.abs(rebuilt([{ children: [1], scale: [2, 1, 1] }, { mesh: 0, translation: [5, 0, 0], scale: [1, 3, 1] }]).volume - 48) < 1e-3);
  const mirrored = rebuilt([{ mesh: 0, scale: [-1, 1, 1] }]);
  assert.equal(mirrored.watertight, true);
  assert.ok(mirrored.volume > 0 && Math.abs(mirrored.volume - 8) < 1e-4);
  // 同じメッシュを 2 つのノードで置く → 2 つの塊
  assert.equal(rebuilt([{ mesh: 0 }, { mesh: 0, translation: [10, 0, 0] }], { scenes: [{ nodes: [0, 1] }] }).components, 2);
  // 線や点の要素（mode 1 など）は読み飛ばし、その旨を返す
  const lines = structuredClone(json);
  lines.meshes[0].primitives.push({ attributes: { POSITION: 0 }, mode: 1 });
  const parsed = parseMesh(glb(lines, bin));
  assert.equal(parsed.mesh.f.length, 12);
  assert.ok(parsed.notes.some((note) => note.includes('面でない要素')));
});

test('検査: 閉じた立体・穴・裏返り・重なった面・破片を数える', () => {
  const good = checkMesh(cube());
  assert.deepEqual([good.watertight, good.components, good.boundaryEdges, good.nonManifoldEdges, good.misorientedEdges, good.degenerate], [true, 1, 0, 0, 0, 0]);
  assert.ok(Math.abs(good.volume - 8) < 1e-9);
  assert.deepEqual(good.dimensions, [2, 2, 2]);
  assert.deepEqual(meshIssues(good), []);
  assert.ok(good.unverified.includes('自己交差') && good.unverified.includes('肉厚'));

  const open = cube();
  open.f.pop();
  const holed = checkMesh(open);
  assert.deepEqual([holed.watertight, holed.boundaryEdges, holed.volume], [false, 3, null]);
  assert.deepEqual(meshIssues(holed).map((issue) => issue.id), ['open']);

  const flipped = cube();
  flipped.f[0] = [flipped.f[0][0], flipped.f[0][2], flipped.f[0][1]];
  const one = checkMesh(flipped);
  assert.equal(one.oriented, false);
  assert.ok(one.misorientedEdges > 0);
  assert.equal(one.volume, null);

  const inside = cube();
  inside.f = inside.f.map(([a, b, c]) => [a, c, b]);
  const inverted = checkMesh(inside);
  assert.deepEqual([inverted.closed, inverted.oriented, inverted.inverted], [true, true, true]);
  assert.ok(Math.abs(inverted.volume + 8) < 1e-9);
  assert.ok(meshIssues(inverted).some((issue) => issue.id === 'inverted' && issue.level === 'error'));

  const doubled = cube();
  doubled.f.push([...doubled.f[0]]);
  assert.ok(checkMesh(doubled).nonManifoldEdges > 0);

  const sliver = cube();
  sliver.f.push([0, 1, 1]);
  assert.equal(checkMesh(sliver).degenerate, 1);

  const two = cube();
  const offset = two.v.length;
  two.v.push(...cube().v.map(([x, y, z]) => [x + 10, y, z]));
  two.f.push(...cube().f.map((t) => t.map((i) => i + offset)));
  const pair = checkMesh(two);
  assert.deepEqual([pair.watertight, pair.components], [true, 2]);
  assert.ok(Math.abs(pair.volume - 16) < 1e-9);
  assert.deepEqual(meshIssues(pair).map((issue) => [issue.id, issue.level]), [['components', 'warn']]);
});

const assetDoc = (extra = {}) => ({
  format: ASSET_FORMAT, version: 1, name: '猫の置物', material: 'PLA', color: '#f2efe8',
  source: { tier: 'creative', provider: 'mock-creative', model: 'mock-blob-v1', mock: true, prompt: '猫の置物', image: false, jobId: '0b0e6e0e-9d5c-4d4f-8c55-0c3f6a2f5b11', createdAt: '2026-12-08T00:00:00.000Z', costUsd: 0, license: null },
  original: { sha256: 'a'.repeat(64), format: 'glb', bytes: 1234, vertices: 8, triangles: 12, size: [2, 2, 2] },
  operations: [],
  ...extra,
});
const printer = { name: 'テスト', build: [256, 256, 260] };

test('アセット: 設計データとは別の型。形の違う文書・未知の項目・未知の操作は拒否する', () => {
  const ok = validateAsset(assetDoc());
  assert.equal(ok.ok, true, ok.message);
  assert.equal(isMeshAsset(ok.asset), true);
  assert.equal(isMeshAsset(defaultSpec('planter')), false);
  const bad = [
    assetDoc({ version: 2 }), assetDoc({ format: 'form-model' }), assetDoc({ extra: 1 }), assetDoc({ name: '' }), assetDoc({ color: 'red' }), assetDoc({ material: 'UNOBTAINIUM' }),
    assetDoc({ original: { ...assetDoc().original, sha256: 'xyz' } }), assetDoc({ original: { ...assetDoc().original, path: '/etc/passwd' } }),
    assetDoc({ source: { ...assetDoc().source, tier: 'premium' } }), assetDoc({ source: { ...assetDoc().source, costUsd: -1 } }),
    assetDoc({ operations: [{ op: 'exec', code: 'rm -rf' }] }), assetDoc({ operations: [{ op: 'scale', axis: 'z', to: 1e9 }] }),
    assetDoc({ operations: Array(17).fill({ op: 'orient', up: '+z' }) }),
  ];
  for (const doc of bad) assert.equal(validateAsset(doc).ok, false, JSON.stringify(doc).slice(0, 160));
  for (const operations of [[{ op: 'orient', up: 'up' }], [{ op: 'scale', axis: 'w', to: 100 }], [{ op: 'scale', axis: 'z', to: 4 }], [{ op: 'scale', axis: 'z', to: NaN }],
    [{ op: 'stretch', factors: [1, 1] }], [{ op: 'stretch', factors: [1, 1, 9] }], [{ op: 'stretch', factors: [1, 1, 0] }], [{ op: 'orient', up: '+z', extra: true }], 'scale', [null]]) {
    assert.equal(validateOperations(operations).ok, false, JSON.stringify(operations));
  }
});

test('アセット: 大きさ・向きは決定論的な操作で変える。元のメッシュは変えず、操作を外せば元に戻る', () => {
  const original = blobMesh(7);
  const snapshot = JSON.stringify(original);
  const before = checkMesh(original);
  const operations = validateOperations([{ op: 'orient', up: '+y' }, { op: 'scale', axis: 'z', to: 120 }, { op: 'stretch', factors: [1, 1, 0.5] }]).operations;
  const { mesh, steps } = applyOperations(original, operations);
  assert.equal(JSON.stringify(original), snapshot, '元のメッシュは変更しない');
  const after = checkMesh(mesh);
  assert.equal(after.watertight, true, '向きを変えても面は裏返らない');
  assert.ok(after.volume > 0);
  assert.ok(Math.abs(after.dimensions[2] - 60) < 1e-6, `高さ ${after.dimensions[2]}`);
  assert.ok(Math.abs(after.min[2]) < 1e-9, '底は造形面（z = 0）');
  assert.ok(Math.abs(after.min[0] + after.max[0]) < 1e-9 && Math.abs(after.min[1] + after.max[1]) < 1e-9, 'XY の中心は原点');
  assert.deepEqual(steps.map((step) => step.op), ['orient', 'scale', 'stretch']);
  assert.equal(steps[1].after[2], 120);
  // 同じ入力からは同じ結果
  assert.deepEqual(applyOperations(original, operations).mesh, mesh);
  // 6 つの向きすべてで、体積（符号つき）が保たれる = 鏡映になっていない
  for (const up of ['+x', '-x', '+y', '-y', '+z', '-z']) {
    const turned = checkMesh(applyOperations(original, [{ op: 'orient', up }]).mesh);
    assert.ok(Math.abs(turned.volume - before.volume) < 1e-9, up);
  }
  // 操作を空にすれば、元の形（置き直しだけ）
  const reset = checkMesh(applyOperations(original, []).mesh);
  assert.deepEqual(reset.dimensions.map((n) => n.toFixed(9)), before.dimensions.map((n) => n.toFixed(9)));
  // 「いちばん長い向き」を基準にした拡大
  const longest = checkMesh(applyOperations(original, [{ op: 'scale', axis: 'longest', to: 80 }]).mesh);
  assert.ok(Math.abs(Math.max(...longest.dimensions) - 80) < 1e-6);
});

test('アセットの検査: 大きさが未指定・造形範囲の外・壊れたメッシュは書き出し不可。検査していない項目を明示する', () => {
  const original = blobMesh(7);
  const report = (operations, mesh = original) => {
    const asset = validateAsset(assetDoc({ operations })).asset;
    return assetReport(asset, applyOperations(mesh, asset.operations).mesh, printer);
  };
  const unsized = report([]);
  assert.deepEqual([unsized.exportable, unsized.blocking, unsized.sized, unsized.metrics.volumeMm3], [false, ['unsized'], false, null]);
  assert.equal(hasSizing([{ op: 'stretch', factors: [2, 2, 2] }]), false, '引き伸ばしだけでは mm が決まらない');
  const sized = report([{ op: 'scale', axis: 'z', to: 100 }]);
  assert.deepEqual([sized.exportable, sized.level, sized.kind, sized.editable], [true, 'ok', 'mesh-asset', 'operations-only']);
  assert.equal(sized.metrics.dimensions[2], 100);
  assert.ok(sized.metrics.volumeMm3 > 0);
  assert.deepEqual(sized.unverified, ['自己交差', '肉厚', '内部に隠れた面', '印刷できるかどうか']);
  const big = report([{ op: 'scale', axis: 'z', to: 400 }]);
  assert.deepEqual([big.exportable, big.blocking], [false, ['build']]);
  const open = { v: original.v, f: original.f.slice(0, -5) };
  const broken = report([{ op: 'scale', axis: 'z', to: 100 }], open);
  assert.equal(broken.exportable, false);
  assert.ok(broken.blocking.includes('open'));
  assert.equal(broken.metrics.volumeMm3, null, '閉じていないメッシュの体積は出さない');
});

test('検査: 閉じていても体積が無い形（全頂点が同一平面の四面体など）は「問題」になり、書き出せない', () => {
  // 面のつながりは四面体のまま、4 頂点を 1 つの平面に置く。境界の辺・3 面以上の辺・向きの食い違い・面積ゼロの面は無い
  const flat = { v: [[0, 0, 0], [4, 0, 0], [0, 4, 0], [1, 1, 0]], f: [[0, 2, 1], [0, 1, 3], [1, 2, 3], [2, 0, 3]] };
  const check = checkMesh(flat);
  assert.deepEqual([check.boundaryEdges, check.nonManifoldEdges, check.misorientedEdges, check.degenerate], [0, 0, 0, 0]);
  assert.deepEqual([check.closed, check.oriented, check.flat, check.inverted, check.watertight], [true, true, true, false, false]);
  assert.deepEqual(meshIssues(check).map((issue) => [issue.id, issue.level]), [['no_volume', 'error']]);
  // ほぼ平ら（厚みが外寸の 1 億分の 1）でも同じ。向きを変えても、裏返っていても同じ
  for (const mesh of [
    { v: [[0, 0, 0], [4, 0, 0], [0, 4, 0], [1, 1, 1e-8]], f: flat.f },
    { v: flat.v.map(([x, y, z]) => [z, x, y]), f: flat.f },
    { v: flat.v.map(([x, y]) => [x, y * 0.6, y * 0.8]), f: flat.f }, // 斜めの平面（外寸の箱は薄くない）
    { v: flat.v, f: flat.f.map(([a, b, c]) => [a, c, b]) },
  ]) {
    const issues = meshIssues(checkMesh(mesh));
    assert.ok(issues.some((issue) => issue.id === 'no_volume' && issue.level === 'error'), JSON.stringify(mesh.v));
  }
  // 大きさを決めても書き出せない（軸に沿って平らな形は、引き伸ばしで外寸を作ってから確かめる）
  const asset = validateAsset(assetDoc({ operations: [{ op: 'scale', axis: 'x', to: 100 }] })).asset;
  const report = assetReport(asset, applyOperations(flat, asset.operations).mesh, printer);
  assert.deepEqual([report.exportable, report.level, report.metrics.volumeMm3], [false, 'error', null]);
  assert.ok(report.blocking.includes('no_volume'));
  // 薄いが体積のある形は、これまでどおり立体
  const thin = checkMesh({ v: [[0, 0, 0], [4, 0, 0], [0, 4, 0], [1, 1, 0.01]], f: flat.f });
  assert.deepEqual([thin.flat, thin.watertight], [false, true]);
  // 立体として成立していないのに個別の項目に当たらない場合も、必ず「問題」が 1 つ出る
  assert.deepEqual(meshIssues({ ...checkMesh(flat), flat: false, flatShells: 0 }).map((issue) => issue.id), ['not_solid']);
});

// ---------------------------------------------------------------- シェル（辺でつながった塊）ごとの向き・体積
/** 外寸の箱 [at, at + size] の直方体。inward なら面を内向き（空洞の向き）にする。 */
const boxMesh = (at, size, inward = false) => {
  const base = cube();
  return {
    v: base.v.map((p) => p.map((n, k) => at[k] + (n / 2) * size[k])),
    f: inward ? base.f.map(([a, b, c]) => [a, c, b]) : base.f,
  };
};
const cubeMesh = (at, size, inward = false) => boxMesh(at, [size, size, size], inward);
const mergeMeshes = (...meshes) => {
  const out = { v: [], f: [] };
  for (const mesh of meshes) {
    const offset = out.v.length;
    for (const p of mesh.v) out.v.push([...p]);
    for (const t of mesh.f) out.f.push(t.map((i) => i + offset));
  }
  return out;
};
const flipAll = (mesh) => ({ v: mesh.v, f: mesh.f.map(([a, b, c]) => [a, c, b]) });
/** 緯度経度の球（閉じていて、面は外向き）。 */
const sphereMesh = (slices, stacks, radius, center = [0, 0, 0]) => {
  const v = [[center[0], center[1], center[2] + radius]];
  for (let i = 1; i < stacks; i++) {
    for (let j = 0; j < slices; j++) {
      const t = (Math.PI * i) / stacks;
      const p = (2 * Math.PI * j) / slices;
      v.push([center[0] + radius * Math.sin(t) * Math.cos(p), center[1] + radius * Math.sin(t) * Math.sin(p), center[2] + radius * Math.cos(t)]);
    }
  }
  v.push([center[0], center[1], center[2] - radius]);
  const ring = (i, j) => 1 + (i - 1) * slices + (j % slices);
  const f = [];
  for (let j = 0; j < slices; j++) f.push([0, ring(1, j), ring(1, j + 1)]);
  for (let i = 1; i < stacks - 1; i++) {
    for (let j = 0; j < slices; j++) f.push([ring(i, j), ring(i + 1, j), ring(i + 1, j + 1)], [ring(i, j), ring(i + 1, j + 1), ring(i, j + 1)]);
  }
  for (let j = 0; j < slices; j++) f.push([v.length - 1, ring(stacks - 1, j + 1), ring(stacks - 1, j)]);
  return { v, f };
};
const shellIds = (check) => meshIssues(check).map((issue) => [issue.id, issue.level]);

test('検査（シェル）: 外向きの立体と、離れた所にある裏返った塊を合わせたメッシュは、体積の合計が正でも書き出せない', () => {
  // 指摘の再現: 体積 8 の外向きの立方体 + 離れた体積 1 の内向きの立方体。合計は +7 で、以前は watertight だった
  const mesh = mergeMeshes(cubeMesh([0, 0, 0], 2), cubeMesh([10, 0, 0], 1, true));
  const check = checkMesh(mesh);
  assert.ok(Math.abs(check.volume - 7) < 1e-9);
  assert.deepEqual([check.closed, check.oriented, check.watertight, check.inverted], [true, true, false, false]);
  assert.deepEqual([check.shells, check.invertedShells, check.flatShells, check.unresolvedShells], [2, 1, 0, 0]);
  assert.deepEqual(shellIds(check), [['inverted_shells', 'error'], ['components', 'warn']]);
  assert.match(meshIssues(check)[0].text, /1 個/);
  // 大きさを決めても書き出せない
  const asset = validateAsset(assetDoc({ operations: [{ op: 'scale', axis: 'x', to: 100 }] })).asset;
  const report = assetReport(asset, applyOperations(mesh, asset.operations).mesh, printer);
  assert.deepEqual([report.exportable, report.level], [false, 'error']);
  assert.ok(report.blocking.includes('inverted_shells'));
  // 離れた 2 つの外向きの立体は、これまでどおり書き出せる（塊の数の注意だけ）
  const pair = checkMesh(mergeMeshes(cubeMesh([0, 0, 0], 2), cubeMesh([10, 0, 0], 1)));
  assert.deepEqual([pair.watertight, pair.shells, pair.invertedShells], [true, 2, 0]);
  assert.deepEqual(shellIds(pair), [['components', 'warn']]);
  assert.equal(assetReport(asset, applyOperations(mergeMeshes(cubeMesh([0, 0, 0], 2), cubeMesh([10, 0, 0], 1)), asset.operations).mesh, printer).exportable, true);
});

test('検査（シェル）: 入れ子の深さで向きを決める（空洞・二重の立体・3 重の入れ子・全体の裏返り）', () => {
  // 正しい空洞: 外向きの立方体の内側に、内向きの小さな立方体。体積は差
  const hollow = mergeMeshes(cubeMesh([0, 0, 0], 4), cubeMesh([1, 1, 1], 2, true));
  const ok = checkMesh(hollow);
  assert.deepEqual([ok.watertight, ok.inverted, ok.shells, ok.invertedShells, ok.unresolvedShells], [true, false, 2, 0, 0]);
  assert.ok(Math.abs(ok.volume - 56) < 1e-9);
  assert.deepEqual(shellIds(ok), [['components', 'warn']]);
  // 内側のシェルが外向きのまま（空洞のつもりが二重の立体）
  const doubled = checkMesh(mergeMeshes(cubeMesh([0, 0, 0], 4), cubeMesh([1, 1, 1], 2)));
  assert.deepEqual([doubled.watertight, doubled.inverted, doubled.invertedShells], [false, false, 1]);
  assert.ok(shellIds(doubled).some(([id, level]) => id === 'inverted_shells' && level === 'error'));
  // 3 重の入れ子（外・空洞・その中の島）
  const nested = (islandInward) => mergeMeshes(cubeMesh([0, 0, 0], 6), cubeMesh([1, 1, 1], 4, true), cubeMesh([2, 2, 2], 2, islandInward));
  const three = checkMesh(nested(false));
  assert.deepEqual([three.watertight, three.shells, three.invertedShells], [true, 3, 0]);
  assert.ok(Math.abs(three.volume - (216 - 64 + 8)) < 1e-9);
  const island = checkMesh(nested(true));
  assert.deepEqual([island.watertight, island.inverted, island.invertedShells], [false, false, 1]);
  // 全体の裏返り（単体・空洞つき）は、これまでどおり inverted（一括で反転すれば直る）。シェル単位の問題は重ねて出さない
  for (const mesh of [cube(), hollow, nested(false)]) {
    const check = checkMesh(flipAll(mesh));
    assert.deepEqual([check.inverted, check.watertight, check.invertedShells], [true, false, check.shells]);
    const ids = meshIssues(check).map((issue) => issue.id);
    assert.ok(ids.includes('inverted') && !ids.includes('inverted_shells'), ids.join());
  }
  // 閉じていない・向きがそろっていないメッシュでは、シェルの検査は行わない（意味を持たないので null）
  const open = cube();
  open.f.pop();
  assert.deepEqual([checkMesh(open).shells, checkMesh(open).invertedShells], [null, null]);
});

test('検査（シェル）: 正しい立体に、平らにつぶれた閉じたシェルが混ざっていれば書き出せない', () => {
  // 全頂点が同一平面の四面体（閉じているが体積なし）。合計の体積では見逃す
  const flat = { v: [[0, 0, 0], [4, 0, 0], [0, 4, 0], [1, 1, 0]], f: [[0, 2, 1], [0, 1, 3], [1, 2, 3], [2, 0, 3]] };
  for (const at of [[10, 0, 0], [0.5, 0.5, 1]]) { // 離れた所・立体の内側
    const mesh = mergeMeshes(cubeMesh([0, 0, 0], 2), { v: flat.v.map((p) => p.map((n, k) => at[k] + n / 4)), f: flat.f });
    const check = checkMesh(mesh);
    assert.deepEqual([check.watertight, check.flat, check.flatShells, check.invertedShells], [false, false, 1, 0], JSON.stringify(at));
    assert.ok(shellIds(check).some(([id, level]) => id === 'flat_shells' && level === 'error'));
  }
  // 全体が平らな場合は、従来の「体積なし」だけを出す（同じことを重ねない）
  assert.deepEqual(shellIds(checkMesh(flat)), [['no_volume', 'error']]);
});

test('検査（シェル）: 斜めの回転・非一様な拡大をかけても、判定は変わらない', () => {
  const rotation = (axis, angle) => {
    const [x, y, z] = axis.map((n) => n / Math.hypot(...axis));
    const c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
    return [[t * x * x + c, t * x * y - s * z, t * x * z + s * y], [t * x * y + s * z, t * y * y + c, t * y * z - s * x], [t * x * z - s * y, t * y * z + s * x, t * z * z + c]];
  };
  const apply = (m, p) => m.map((row) => row[0] * p[0] + row[1] * p[1] + row[2] * p[2]);
  const r1 = rotation([1, 2, 3], 0.7);
  const r2 = rotation([-2, 1, 0.5], 1.9);
  const scale = [1.7, 0.35, 2.6]; // 行列式は正（鏡映ではない）
  const warp = (mesh) => ({ v: mesh.v.map((p) => apply(r2, apply(r1, p).map((n, k) => n * scale[k] + 1000))), f: mesh.f });
  const cases = [
    mergeMeshes(cubeMesh([0, 0, 0], 2), cubeMesh([10, 0, 0], 1, true)),
    mergeMeshes(cubeMesh([0, 0, 0], 4), cubeMesh([1, 1, 1], 2, true)),
    mergeMeshes(cubeMesh([0, 0, 0], 4), cubeMesh([1, 1, 1], 2)),
    mergeMeshes(cubeMesh([0, 0, 0], 6), cubeMesh([1, 1, 1], 4, true), cubeMesh([2, 2, 2], 2)),
    mergeMeshes(cubeMesh([0, 0, 0], 6), cubeMesh([1, 1, 1], 4, true), cubeMesh([2, 2, 2], 2, true)),
  ];
  const pick = (check) => [check.watertight, check.inverted, check.shells, check.invertedShells, check.flatShells, check.unresolvedShells];
  for (const mesh of cases) {
    const before = checkMesh(mesh);
    const after = checkMesh(warp(mesh));
    assert.deepEqual(pick(after), pick(before));
    assert.ok(Math.abs(after.volume - before.volume * scale[0] * scale[1] * scale[2]) < 1e-6 * Math.abs(before.volume));
  }
});

test('検査（シェル）: 面の多いシェル（木を使う計算）でも、内外を全部の面で計算したときと同じに決める', () => {
  // 1,024 面の球の中に空洞 20 個、外寸の箱の隅（球の外）に立体 5 個。問い合わせが多いので木を使う経路になる
  const inside = [];
  for (let i = 0; i < 20; i++) inside.push([-5 + (i % 4) * 2.5, -5 + (Math.floor(i / 4) % 5) * 2, -4 + (i % 3) * 3]);
  const corners = [[8, 8, 8], [-9, 8, 8], [8, -9, -9], [-9, -9, 8], [8, 8, -9]];
  const build = (flipInside = [], flipCorner = []) => mergeMeshes(
    sphereMesh(32, 17, 10),
    ...inside.map((at, i) => cubeMesh(at, 1, !flipInside.includes(i))),
    ...corners.map((at, i) => cubeMesh(at, 1, flipCorner.includes(i))),
  );
  const good = checkMesh(build());
  assert.deepEqual([good.watertight, good.shells, good.invertedShells, good.unresolvedShells], [true, 26, 0, 0]);
  const bad = checkMesh(build([0, 7, 19], [2]));
  assert.deepEqual([bad.watertight, bad.inverted, bad.invertedShells, bad.unresolvedShells], [false, false, 4, 0]);
  // 書き出し後の修復が使うシェルごとの情報: 面の添字・体積・深さ・裏返り
  const { shells, limited } = meshShells(build([0, 7, 19], [2]));
  assert.equal(limited, false);
  assert.equal(shells.length, 26);
  assert.equal(shells.reduce((sum, shell) => sum + shell.faces.length, 0), 1024 + 25 * 12);
  const byDepth = shells.map((shell) => shell.depth);
  assert.deepEqual([byDepth.filter((d) => d === 0).length, byDepth.filter((d) => d === 1).length], [6, 20]);
  // 裏返りは、空洞のつもりが外向きの 3 個（深さ 1・体積が正）と、球の外で内向きの 1 個（深さ 0・体積が負）
  assert.deepEqual(shells.filter((shell) => shell.inverted).map((shell) => [shell.depth, shell.volume > 0]), [[1, true], [1, true], [1, true], [0, false]]);
  assert.ok(shells.every((shell) => !shell.flat && !shell.unresolved));
});

test('検査（シェル）: 内外を判定できない・計算の上限を超えたときは、合格にしない', () => {
  // 空洞が外側の面に接している（同じ平面に面がある）: 判定に使う点が外側のシェルの面の上に乗る
  const touching = checkMesh(mergeMeshes(cubeMesh([0, 0, 0], 4), cubeMesh([0, 0, 0], 2, true)));
  assert.deepEqual([touching.watertight, touching.unresolvedShells, touching.shellCheckLimited], [false, 1, false]);
  assert.ok(shellIds(touching).some(([id, level]) => id === 'shells_unresolved' && level === 'error'));
  // 上限で打ち切ったら、体積のあるシェルはすべて判定できなかった扱い
  const hollow = mergeMeshes(cubeMesh([0, 0, 0], 4), cubeMesh([1, 1, 1], 2, true));
  for (const shellLimits of [{ pairs: 1, work: 1e9 }, { pairs: 1e9, work: 1 }]) {
    const limited = checkMesh(hollow, { shellLimits });
    assert.deepEqual([limited.watertight, limited.unresolvedShells, limited.shellCheckLimited], [false, 2, true], JSON.stringify(shellLimits));
    assert.match(meshIssues(limited).find((issue) => issue.id === 'shells_unresolved').text, /確かめきれ/);
  }
  assert.equal(meshShells(hollow, { pairs: 1, work: 1e9 }).shells.every((shell) => shell.unresolved && shell.depth === null), true);
});

// ---------------------------------------------------------------- OBJ の多角形の面（凹んだ面の分割）

const encode = (text) => new TextEncoder().encode(text);
/** 頂点の一覧と面（1 始まりの番号）から OBJ の文字列を作る。 */
const objText = (vertices, faces) => `${vertices.map((p) => `v ${p.join(' ')}`).join('\n')}\n${faces.map((f) => `f ${f.join(' ')}`).join('\n')}\n`;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** 三角形の面積ベクトル（向きつき） */
const areaVector = (mesh, [a, b, c]) => cross(sub(mesh.v[b], mesh.v[a]), sub(mesh.v[c], mesh.v[a])).map((x) => x / 2);
/** 多角形の面積ベクトル（Newell 法。凹んでいても正しい） */
const polygonArea = (points) => {
  const sum = [0, 0, 0];
  for (let i = 0; i < points.length; i++) {
    const c = cross(points[i], points[(i + 1) % points.length]);
    for (let k = 0; k < 3; k++) sum[k] += c[k] / 2;
  }
  return sum;
};
/**
 * 1 つの多角形の面だけの OBJ を読み、分けた三角形が面からはみ出していない（すべて元の面と同じ向きで、面積の絶対値の合計が
 * 元の面積と一致する＝重なりも隙間も無い）ことを確かめる。
 */
function assertPolygonSplit(points, message) {
  const { mesh } = parseMesh(encode(objText(points, [points.map((_, i) => i + 1)])));
  const want = polygonArea(points);
  const wantArea = Math.hypot(...want);
  assert.equal(mesh.f.length, points.length - 2, `${message}: 三角形の数`);
  let total = 0;
  for (const t of mesh.f) {
    const area = areaVector(mesh, t);
    const size = Math.hypot(...area);
    assert.ok(dot3(area, want) > 0, `${message}: 裏返った三角形 ${t}`);
    total += size;
  }
  assert.ok(Math.abs(total - wantArea) < 1e-9 * Math.max(1, wantArea), `${message}: 面積 ${total} ≠ ${wantArea}`);
  return mesh;
}

/** U 字形の柱（外形 30 × 30、切り欠き x 10〜20・y 10〜30、高さ 10）。上下の面は 8 頂点の 1 つの面、側面は四角形。 */
const U_OUTLINE = [[0, 0], [30, 0], [30, 30], [20, 30], [20, 10], [10, 10], [10, 30], [0, 30]];
function uPrismObj(bottomStart = 0) {
  const n = U_OUTLINE.length;
  const vertices = [...U_OUTLINE.map(([x, y]) => [x, y, 0]), ...U_OUTLINE.map(([x, y]) => [x, y, 10])];
  const bottom = U_OUTLINE.map((_, i) => ((bottomStart - i + n) % n) + 1); // 下向き（上から見て時計回り）
  const top = U_OUTLINE.map((_, i) => n + i + 1);
  const sides = U_OUTLINE.map((_, i) => [i + 1, ((i + 1) % n) + 1, n + ((i + 1) % n) + 1, n + i + 1]);
  return objText(vertices, [bottom, top, ...sides]);
}

test('読み取り（OBJ）: 凹んだ多角形の面（U 字形の柱）を、面からはみ出さずに三角形へ分ける', () => {
  // 以前の扇形分割では、上の面に面の外へはみ出す三角形と裏返った三角形ができ、面積の絶対値の合計が 700 → 1100 になっていた
  // （符号つきでは打ち消し合うので、体積と辺のつながりは正しく見え、検査を通って書き出せてしまっていた）。
  const inside = (x, y) => x > 0 && x < 30 && y > 0 && y < 30 && !(x > 10 && x < 20 && y > 10);
  for (let start = 0; start < U_OUTLINE.length; start++) {
    const { mesh } = parseMesh(encode(uPrismObj(start)));
    assert.equal(mesh.f.length, 6 + 6 + 16, `底の先頭 ${start}: 三角形の数`);
    let capAbs = 0;
    for (const t of mesh.f) {
      const z = t.map((i) => mesh.v[i][2]);
      if (z[0] !== z[1] || z[1] !== z[2]) continue; // 側面
      const area = areaVector(mesh, t);
      assert.equal(Math.sign(area[2]), z[0] === 0 ? -1 : 1, `底の先頭 ${start}: 上下の面の三角形が外向き`);
      capAbs += Math.abs(area[2]);
      const cx = t.reduce((s, i) => s + mesh.v[i][0], 0) / 3;
      const cy = t.reduce((s, i) => s + mesh.v[i][1], 0) / 3;
      assert.ok(inside(cx, cy), `底の先頭 ${start}: 三角形 ${t} の重心 (${cx}, ${cy}) が U 字の外`);
    }
    assert.ok(Math.abs(capAbs - 2 * 700) < 1e-9, `底の先頭 ${start}: 上下の面の面積 ${capAbs}`);
    const check = checkMesh(mesh);
    assert.deepEqual([check.watertight, check.degenerate, check.dimensions], [true, 0, [30, 30, 10]], `底の先頭 ${start}`);
    assert.ok(Math.abs(check.volume - 7000) < 1e-6, `底の先頭 ${start}: 体積 ${check.volume}`);
  }
  // X を 100mm に合わせても、正しい形として書き出せる（体積は 7000 × (100/30)³）
  const { mesh } = parseMesh(encode(uPrismObj()));
  const asset = validateAsset(assetDoc({ operations: [{ op: 'scale', axis: 'x', to: 100 }] })).asset;
  const report = assetReport(asset, applyOperations(mesh, asset.operations).mesh, printer);
  assert.deepEqual([report.level, report.exportable, report.metrics.dimensions], ['ok', true, [100, 100, 33.33]]);
  assert.equal(report.metrics.volumeMm3, Math.round(7000 * (100 / 30) ** 3));
});

test('読み取り（OBJ）: 凸な多角形は従来どおり先頭の頂点からの扇形。凹んだ面は時計回り・反時計回り・斜めの平面でも正しく分ける', () => {
  // 凸な六角形と四角形: 扇形（先頭の頂点からの分割）と同じ三角形の並び
  const hexagon = Array.from({ length: 6 }, (_, i) => [Math.cos(i * Math.PI / 3), Math.sin(i * Math.PI / 3), 0]);
  assert.deepEqual(parseMesh(encode(objText(hexagon, [[1, 2, 3, 4, 5, 6]]))).mesh.f, [[0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 5]]);
  assert.deepEqual(parseMesh(encode(objText([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]], [[1, 2, 3, 4]]))).mesh.f, [[0, 1, 2], [0, 2, 3]]);
  // 少しねじれた四角形（1 つの角が面の大きさの約 0.7% 浮く）は、許容の内側なので読める
  assert.equal(parseMesh(encode(objText([[0, 0, 0], [1, 0, 0], [1, 1, 0.01], [0, 1, 0]], [[1, 2, 3, 4]]))).mesh.f.length, 2);

  // 凹んだ四角形（矢じり形）。先頭の頂点が凹んだ角でないと、扇形の対角線は面の外を通る
  const dart = [[0, 0, 0], [2, 1, 0], [0, 2, 0], [0.5, 1, 0]];
  const L = [[0, 0, 0], [2, 0, 0], [2, 1, 0], [1, 1, 0], [1, 2, 0], [0, 2, 0]];
  const rotate = (list, k) => list.map((_, i) => list[(i + k) % list.length]);
  // 斜めの平面へ回す（軸 (1, 2, 3)、0.7 ラジアン）と、ずらす
  const axis = [1, 2, 3].map((x) => x / Math.hypot(1, 2, 3));
  const [s, c] = [Math.sin(0.7), Math.cos(0.7)];
  const tilt = (p) => {
    const d = dot3(axis, p);
    const k = cross(axis, p);
    return [0, 1, 2].map((i) => p[i] * c + k[i] * s + axis[i] * d * (1 - c) + [5, -3, 7][i]);
  };
  for (const [name, shape] of [['矢じり', dart], ['L 字', L], ['U 字', U_OUTLINE.map(([x, y]) => [x, y, 0])]]) {
    for (let k = 0; k < shape.length; k++) {
      const ccw = rotate(shape, k);
      assertPolygonSplit(ccw, `${name}（反時計回り、先頭 ${k}）`);
      assertPolygonSplit(ccw.slice().reverse(), `${name}（時計回り、先頭 ${k}）`);
      assertPolygonSplit(ccw.map(tilt), `${name}（斜めの平面、先頭 ${k}）`);
    }
  }
  // 星形の多角形（中心から見える形なので単純）を、乱数の種を固定して 60 個: 向き・先頭・頂点数を変えても、はみ出さない
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let trial = 0; trial < 60; trial++) {
    const n = 4 + Math.floor(random() * 61); // 4〜64
    let star = Array.from({ length: n }, (_, i) => {
      const r = 0.2 + random();
      const a = (2 * Math.PI * i) / n;
      return [r * Math.cos(a), r * Math.sin(a), 0];
    });
    if (trial % 2) star = star.reverse();
    if (trial % 3 === 0) star = star.map(tilt);
    assertPolygonSplit(star, `星形 ${trial}（${n} 頂点）`);
  }
});

test('読み取り（OBJ）: 三角形にできない面（自己交差・面積ゼロ・平面から大きく外れる・同じ頂点の重複）があれば、ファイル全体を拒否する', () => {
  const square = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]];
  const cases = [
    // 左右対称の蝶ネクタイ形は、2 つの輪の面積が打ち消し合って面積ゼロになる
    ['自己交差（蝶ネクタイ形）', [[0, 0, 0], [1, 1, 0], [1, 0, 0], [0, 1, 0]], [1, 2, 3, 4], '面積がありません'],
    ['自己交差（非対称の蝶ネクタイ形）', [[0, 0, 0], [2, 2, 0], [2, 0, 0], [0, 1, 0]], [1, 2, 3, 4], '自己交差'],
    ['自己交差（5 頂点の星形）', Array.from({ length: 5 }, (_, i) => [Math.cos(i * 4 * Math.PI / 5), Math.sin(i * 4 * Math.PI / 5), 0]), [1, 2, 3, 4, 5], '自己交差'],
    ['頂点が別の辺に触れる', [[0, 0, 0], [2, 0, 0], [2, 2, 0], [1, 0, 0], [0, 2, 0]], [1, 2, 3, 4, 5], '自己交差'],
    ['折り返す辺', [[0, 0, 0], [2, 0, 0], [1, 0, 0], [0, 1, 0]], [1, 2, 3, 4], '折り返し'],
    ['面積ゼロ（一直線）', [[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0]], [1, 2, 3, 4], '面積がありません'],
    ['平面から大きく外れる（折れた四角形）', [[0, 0, 0], [1, 0, 0], [1, 1, 0.5], [0, 1, 0]], [1, 2, 3, 4], '平面から大きく外れ'],
    ['平面から大きく外れる（凹んだ面のねじれ）', [[0, 0, 0], [2, 0, 0], [2, 1, 0.4], [1, 1, 0], [1, 2, -0.4], [0, 2, 0]], [1, 2, 3, 4, 5, 6], '平面から大きく外れ'],
    ['同じ頂点が 2 回', square, [1, 2, 3, 1, 4], '同じ位置の頂点'],
    ['同じ位置の別の頂点', [...square, [1, 1, 0]], [1, 2, 3, 4, 5], '同じ位置の頂点'],
  ];
  for (const [name, vertices, face, reason] of cases) {
    // 正しい立方体に、問題の面を 1 つ足しただけでも、一部だけ読んで続けずに全体を拒否する
    const box = cube();
    const text = objText([...box.v, ...vertices], [...box.f.map((t) => t.map((i) => i + 1)), face.map((i) => i + box.v.length)]);
    let error = null;
    try { parseMesh(encode(text)); } catch (caught) { error = caught; }
    assert.ok(error instanceof MeshInputError, `${name}: 拒否されない`);
    assert.equal(error.code, 'bad_face', `${name}: ${error.message}`);
    assert.match(error.message, new RegExp(`OBJ の ${box.f.length + box.v.length + vertices.length + 1} 行目の面を三角形に分けられません（.*${reason}`), name);
  }
});

test('読み取り（OBJ）: 1 つの面の頂点数には上限がある（分割の計算量を抑える）', () => {
  const star = (n) => Array.from({ length: n }, (_, i) => {
    const r = i % 2 ? 0.3 : 1;
    const a = (2 * Math.PI * i) / n;
    return [r * Math.cos(a), r * Math.sin(a), 0];
  });
  const ids = (n) => Array.from({ length: n }, (_, i) => i + 1);
  assert.equal(MESH_LIMITS.maxFaceVertices, 64);
  assert.equal(parseMesh(encode(objText(star(64), [ids(64)]))).mesh.f.length, 62);
  assert.equal(code(() => parseMesh(encode(objText(star(65), [ids(65)])))), 'malformed');
  assert.equal(code(() => parseMesh(encode(objText(star(8), [ids(8)])), { limits: { maxFaceVertices: 7 } })), 'malformed');
  // 上限いっぱいの凹んだ面を、三角形の上限まで並べても止まらない（時間は環境に依存するので測らず、終わって数が合うことだけ見る）
  const faces = Math.floor(20_000 / 62);
  const parsed = parseMesh(encode(objText(star(64), Array(faces).fill(ids(64)))), { limits: { maxTriangles: 20_000 } });
  assert.equal(parsed.mesh.f.length, faces * 62);
  assert.equal(code(() => parseMesh(encode(objText(star(64), Array(faces + 1).fill(ids(64)))), { limits: { maxTriangles: 20_000 } })), 'too_many_triangles');
});

// ---------------------------------------------------------------- 読み取りが黙って形を変えないこと（帯・扇・空白・facet）

/** 位置（と添字）から、1 つのプリミティブだけの GLB を作る。 */
function primitiveGlb(positions, { mode, indices = null, indexType = 5123, node = {} } = {}) {
  const pos = new Uint8Array(new Float32Array(positions.flat()).buffer);
  const Index = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array }[indexType];
  const idx = indices ? new Uint8Array(new Index(indices).buffer) : new Uint8Array(0);
  const padded = Math.ceil(pos.length / 4) * 4;
  const bin = new Uint8Array(padded + idx.length);
  bin.set(pos);
  bin.set(idx, padded);
  const primitive = { attributes: { POSITION: 0 }, ...(mode === undefined ? {} : { mode }) };
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, ...node }],
    meshes: [{ primitives: [primitive] }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: positions.length, type: 'VEC3' }],
  };
  if (indices) {
    json.bufferViews.push({ buffer: 0, byteOffset: padded, byteLength: idx.length });
    json.accessors.push({ bufferView: 1, componentType: indexType, count: indices.length, type: 'SCALAR' });
    primitive.indices = 1;
  }
  return glb(json, bin);
}

test('読み取り（GLB）: 三角形の帯（TRIANGLE_STRIP）と扇（TRIANGLE_FAN）を、向きを保って三角形に展開する', () => {
  // 四面体（glTF の座標。Y が上）。帯 0,1,2,3,0,1 の 4 枚で閉じる（帯の奇数番目の三角形は並びを入れ替えると向きがそろう）。
  const p = [[0, 0, 0], [1, 0, 0], [0, 0, 1], [0, 1, 0]];
  const strips = {
    添字なし: primitiveGlb([p[0], p[1], p[2], p[3], p[0], p[1]], { mode: 5 }),
    添字あり: primitiveGlb(p, { mode: 5, indices: [0, 1, 2, 3, 0, 1] }),
    添字あり8bit: primitiveGlb(p, { mode: 5, indices: [0, 1, 2, 3, 0, 1], indexType: 5121 }),
    添字あり32bit: primitiveGlb(p, { mode: 5, indices: [0, 1, 2, 3, 0, 1], indexType: 5125 }),
    鏡映: primitiveGlb(p, { mode: 5, indices: [0, 1, 2, 3, 0, 1], node: { scale: [-1, 1, 1] } }),
  };
  for (const [name, bytes] of Object.entries(strips)) {
    const parsed = parseMesh(bytes);
    assert.equal(parsed.mesh.f.length, 4, name);
    assert.deepEqual(parsed.notes, [], name);
    const check = checkMesh(parsed.mesh);
    assert.equal(check.watertight, true, name);
    assert.ok(Math.abs(check.volume - 1 / 6) < 1e-9, `${name}: 体積 ${check.volume}`);
  }

  // 帯をつなぐための添字の重複（面積の無い三角形）は面として読まず、その数を知らせる。2 枚の四角形がどちらも同じ向きになる。
  const quads = [[0, 0, 0], [0, 1, 0], [1, 0, 0], [1, 1, 0], [3, 0, 0], [3, 1, 0], [4, 0, 0], [4, 1, 0]];
  const stitched = parseMesh(primitiveGlb(quads, { mode: 5, indices: [0, 1, 2, 3, 3, 4, 4, 5, 6, 7] }));
  assert.equal(stitched.mesh.f.length, 4);
  assert.ok(stitched.notes.some((note) => note.includes('面積の無い三角形 4 個')), JSON.stringify(stitched.notes));
  const normals = stitched.mesh.f.map((face) => areaVector(stitched.mesh, face));
  for (const n of normals) assert.ok(dot3(n, normals[0]) > 0 && Math.abs(Math.hypot(...n) - 0.5) < 1e-9, JSON.stringify(normals));

  // 扇: 上下 2 つの扇で閉じた双角錐（六角形の縁）。上は縁を反時計回り、下は時計回りに並べる（どちらも外向き）。
  const rim = Array.from({ length: 6 }, (_, i) => [Math.cos((Math.PI * i) / 3), 0, -Math.sin((Math.PI * i) / 3)]);
  const fanGlb = (apex, ring, options) => primitiveGlb([apex, ...ring, ring[0]], { mode: 6, ...options });
  const top = parseMesh(fanGlb([0, 1, 0], rim)).mesh;
  const bottom = parseMesh(fanGlb([0, -1, 0], [...rim].reverse(), { indices: [0, 1, 2, 3, 4, 5, 6, 7], indexType: 5121 })).mesh;
  assert.deepEqual([top.f.length, bottom.f.length], [6, 6]);
  // 別々に読んだ 2 つの扇を、同じ位置の頂点でつないで 1 つの立体として検査する（体積 = 六角形の面積 × 高さ 2 ÷ 3）
  const both = mergeMeshes(top, bottom);
  const key = new Map();
  const weld = both.v.map((q) => { const k = q.join(); if (!key.has(k)) key.set(k, key.size); return key.get(k); });
  const bipyramid = checkMesh({ v: [...key.keys()].map((k) => k.split(',').map(Number)), f: both.f.map((t) => t.map((i) => weld[i])) });
  assert.equal(bipyramid.watertight, true);
  assert.ok(Math.abs(bipyramid.volume - (3 * Math.sqrt(3)) / 2 * (2 / 3)) < 1e-6, `体積 ${bipyramid.volume}`);

  // 点・線（mode 0〜3）は今までどおり読まずに知らせる。glTF に無い種類（7 以上）・頂点の足りない帯は不正として拒否する。
  for (const mode of [0, 1, 2, 3]) {
    const mixed = triangleGltf();
    mixed.json.meshes[0].primitives.push({ attributes: { POSITION: 0 }, mode });
    const parsed = parseMesh(glb(mixed.json, mixed.bin));
    assert.equal(parsed.mesh.f.length, 1);
    assert.ok(parsed.notes.some((note) => note.includes('面でない要素（点・線）1 個')), `mode ${mode}`);
  }
  assert.equal(code(() => parseMesh(primitiveGlb(p, { mode: 7 }))), 'malformed');
  assert.equal(code(() => parseMesh(primitiveGlb(p.slice(0, 2), { mode: 5 }))), 'malformed');
  assert.equal(code(() => parseMesh(primitiveGlb(p.slice(0, 2), { mode: 6 }))), 'malformed');
  assert.equal(code(() => parseMesh(primitiveGlb(p, { mode: 5, indices: [0, 1, 2, 9] }))), 'index_out_of_range');
  assert.equal(code(() => parseMesh(primitiveGlb(p, { mode: 6, indices: [0, 1, 9] }))), 'index_out_of_range');
  // 三角形の数の上限は、展開した後の三角形で数える
  const long = Array.from({ length: 12 }, (_, i) => [i >> 1, i & 1, 0]);
  assert.equal(parseMesh(primitiveGlb(long, { mode: 5 }), { limits: { maxTriangles: 10 } }).mesh.f.length, 10);
  assert.equal(code(() => parseMesh(primitiveGlb([...long, [6, 0, 0]], { mode: 5 }), { limits: { maxTriangles: 10 } })), 'too_many_triangles');
  assert.equal(code(() => parseMesh(primitiveGlb([[0, 0, 0], ...rim, rim[0], rim[1]], { mode: 6 }), { limits: { maxTriangles: 6 } })), 'too_many_triangles');
});

test('読み取り（OBJ）: キーワードの後の区切りはタブなど任意の空白。CRLF・CR・行末の \\ による継続行も同じ形に読む', () => {
  // 四面体（外向き）。区切りが空白 1 つのものを基準にする。
  const plain = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 3 2\nf 1 2 4\nf 1 4 3\nf 2 3 4\n';
  const reference = parseMesh(encode(plain));
  assert.equal(checkMesh(reference.mesh).watertight, true);
  const variants = {
    タブ: 'v\t0 0 0\nv 1 0 0\nv 0 1 0\nv\t0 0 1\nf 1 3 2\nf\t1 2 4\nf 1 4 3\nf\t2\t3\t4\n',
    空白の混在: 'v \t 0\t0  0\nv  1 0 0\n  v\t0 1 0 \nv\f0 0 1\nf\t 1 3 2\nf 1 2 4\t\nf 1\t4 3\nf 2 3 4\n',
    CRLF: plain.replace(/\n/g, '\r\n'),
    CRだけ: plain.replace(/\n/g, '\r'),
    // （最後の行の行末の \ は、続く行が無いと切れたファイルの跡として拒否する〔下〕。最後の行は続く行のある継続行にした）
    継続行: 'v 0 0 0\nv 1 0 \\\n0\nv 0 1 0\nv 0 0 1\nf 1 3 \\\n 2\nf 1 \\\r\n2 \\\n4\nf 1 4 3\nf 2 3\\\n4\n',
    // vn / vt / vp（法線・テクスチャ・曲線のパラメータ）を頂点と取り違えない。番号もずれない。
    似たキーワード: 'v 0 0 0\nvn\t0 0 1\nvt\t0 0\nvp\t0.5\nv 1 0 0\nvn 9 9 9\nv 0 1 0\nv 0 0 1\nf 1 3 2\nf 1 2 4\nf 1 4 3\nf 2 3 4\n',
  };
  for (const [name, text] of Object.entries(variants)) {
    const parsed = parseMesh(encode(text));
    assert.deepEqual(parsed.mesh, reference.mesh, name);
    assert.deepEqual(parsed.notes, [], name);
  }
  // 継続行は v / f の行だけ。行末が \ のコメント（Windows のパスなど）は次の行を飲み込まない。
  assert.deepEqual(parseMesh(encode(`# C:\\models\\\n${plain}`)).mesh, reference.mesh);
  assert.deepEqual(parseMesh(encode(`o part\\\n${plain}`)).mesh, reference.mesh);
  // 継続した行が次の行を飲み込んだもの（行末の \ の後が別の v・f 行）は、頂点や面を黙って落とさずに拒否する
  assert.equal(code(() => parseMesh(encode(plain.replace('v 1 0 0\n', 'v 1 0 0 \\\n')))), 'malformed');
  assert.equal(code(() => parseMesh(encode(plain.replace('f 1 3 2\n', 'f 1 3 2 \\\n')))), 'malformed');
  assert.equal(code(() => parseMesh(encode(`v\n${plain}`))), 'malformed');
  // 行末の \ の後に続く行が無いままファイルが終わるもの（以前は読めた分だけを読んでいた）も拒否する
  assert.equal(code(() => parseMesh(encode(plain.replace(/\n$/, '\\\n')))), 'malformed');
  // 修正前の不具合の形: タブの行を読み飛ばすと、後ろの頂点の番号がずれて別の形になっていた
  const shifted = parseMesh(encode('v 0 0 0\nv 1 0 0\nv 0 1 0\nv\t0 0 1\nv 9 9 9\nf 1 3 2\nf 1 2 4\nf\t1 4 3\nf 2 3 4\n'));
  assert.equal(shifted.mesh.f.length, 4);
  assert.deepEqual(checkMesh(shifted.mesh).dimensions, [1, 1, 1]);
  assert.ok(shifted.notes.some((note) => note.includes('使われていない頂点 1 個')));
});

test('読み取り（ASCII STL）: facet ごとに読み、頂点が 3 つでない facet があればファイル全体を拒否する', () => {
  const facet = (...points) => `facet normal 0 0 0\n outer loop\n${points.map((p) => `  vertex ${p.join(' ')}`).join('\n')}\n endloop\nendfacet\n`;
  const tri = (z) => facet([0, 0, z], [1, 0, z], [0, 1, z]);
  const quad = facet([0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]);
  const pair = facet([0, 0, 5], [1, 0, 5]);
  const stl = (body, name = 't') => encode(`solid ${name}\n${body}endsolid ${name}\n`);
  assert.equal(parseMesh(stl(tri(0) + tri(1))).mesh.f.length, 2);
  // 頂点の合計が 3 の倍数でも、facet ごとの数が違えば拒否する（修正前は組がずれた三角形を黙って作っていた）
  for (const [name, body, at, count] of [
    ['4 頂点のあと 2 頂点', quad + pair, 1, 4],
    ['4 頂点 × 3', quad + quad + quad, 1, 4],
    ['途中の 4 頂点', tri(0) + quad + tri(1) + tri(2), 2, 4],
    ['2 頂点', tri(0) + pair + tri(1), 2, 2],
  ]) {
    let error = null;
    try { parseMesh(stl(body)); } catch (caught) { error = caught; }
    assert.ok(error instanceof MeshInputError, `${name}: 拒否されない`);
    assert.equal(error.code, 'malformed', name);
    assert.match(error.message, new RegExp(`${at} 番目の facet の頂点が ${count} 個`), `${name}: ${error.message}`);
  }
  // facet の外の頂点・閉じていない facet・数値でない座標・知らない語も、読み飛ばさずに拒否する
  const rejected = {
    'facet の外の頂点': stl(`${tri(0)}vertex 5 5 5\n`),
    '閉じていない facet': stl(`${tri(0)}facet normal 0 0 1\n outer loop\n  vertex 0 0 0\n  vertex 1 0 0\n  vertex 0 1 0\n endloop\n`),
    'endloop が無い': stl(`facet normal 0 0 1\n outer loop\n  vertex 0 0 0\n  vertex 1 0 0\n  vertex 0 1 0\nendfacet\n`),
    数値でない座標: stl(tri(0) + facet([0, 0, 0], ['0x10', 0, 0], [0, 1, 0])),
    知らない語: stl(`${tri(0)}color 1 0 0\n${tri(1)}`),
  };
  for (const [name, bytes] of Object.entries(rejected)) assert.equal(code(() => parseMesh(bytes)), 'malformed', name);
  // 名前の中の語は読まない。法線は書式だけ見て使わない。solid が複数並んだファイル、CRLF、法線の省略も読める。
  assert.equal(parseMesh(stl(tri(0), 'vertex 9 9 9 facet')).mesh.f.length, 1);
  assert.equal(parseMesh(encode(`solid a\n${tri(0)}endsolid a\nsolid b\n${tri(1)}endsolid b\n`)).mesh.f.length, 2);
  assert.equal(parseMesh(encode(`solid a\r\n${tri(0)}${tri(1)}endsolid a\r\n`.replace(/\n/g, '\r\n'))).mesh.f.length, 2);
  assert.equal(parseMesh(stl('facet outer loop vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet\n')).mesh.f.length, 1);
  assert.equal(parseMesh(stl('facet normal nan nan nan\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\n')).mesh.f.length, 1);
});

test('読み取り: 長い数字の列を含む ASCII STL でも、すぐに拒否できる（後戻りで時間が伸びない）', () => {
  // 数値の正規表現が後戻りすると、桁数の 2 乗で時間が伸びる（8 万桁で約 2.4 秒だった）。
  const digits = '1'.repeat(400000);
  const text = `solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex ${digits}x 1 0\nendloop\nendfacet\nendsolid a\n`;
  const started = performance.now();
  assert.throws(() => parseMesh(new TextEncoder().encode(text)), (error) => error instanceof MeshInputError && error.code === 'malformed');
  assert.ok(performance.now() - started < 1000, '1 秒以内に拒否する');
});

// ---------------------------------------------------------------- 書き出す精度（float32）で形が変わらないこと

/**
 * 立方体（原点の角 o、1 辺 side）の辺 o → o + (side, 0, 0) の上に、端点から gap 離れた頂点を足し、その辺を持つ 2 面を分けたもの。
 * float64 では正しい閉じた立体（面 14 枚）。
 */
function nearVertexCube({ side = 2, o = [0, 0, 0], gap = 2e-8 } = {}) {
  const mesh = cube();
  mesh.v = mesh.v.map((p) => p.map((n, k) => o[k] + (n / 2) * side));
  mesh.v.push([o[0] + gap, o[1], o[2]]); // 8
  const swap = (face, ...parts) => mesh.f.splice(mesh.f.findIndex((t) => t.join() === face), 1, ...parts);
  swap('0,2,1', [0, 2, 8], [8, 2, 1]);
  swap('0,1,5', [0, 8, 5], [8, 1, 5]);
  return mesh;
}
const sizedAsset = (operations) => validateAsset(assetDoc({ operations })).asset;

test('アセットの検査: 書き出す精度（float32）に丸めると頂点が重なり面が潰れるメッシュは、書き出し不可にして理由を出す', () => {
  const near = nearVertexCube();
  assert.equal(checkMesh(near).watertight, true, 'float64 では正しい立体');
  const asset = sizedAsset([{ op: 'scale', axis: 'x', to: 100 }]);
  const { mesh } = applyOperations(near, asset.operations);
  // 実際の書き出しを読み直すと、面積ゼロの面 2 個・3 面が共有する辺 2 本（指摘の再現）
  for (const data of [toStl(mesh), toGlb(mesh)]) {
    const reread = checkMesh(parseMesh(bytesOf(data)).mesh);
    assert.deepEqual([reread.watertight, reread.degenerate, reread.nonManifoldEdges, reread.vertices], [false, 2, 2, 8]);
  }
  const report = assetReport(asset, mesh, printer);
  assert.deepEqual([report.level, report.exportable, report.blocking], ['error', false, ['precision']]);
  assert.equal(report.check.watertight, true, 'float64 の検査そのものは合格のまま（判定を足しただけ）');
  assert.deepEqual(report.precision, {
    stl: { merged: 1, collapsed: 2, sound: false },
    glb: { merged: 1, collapsed: 2, sound: false },
  });
  const issue = report.issues.find((item) => item.id === 'precision');
  assert.equal(issue.level, 'error');
  assert.match(issue.text, /float32/);
  assert.match(issue.text, /STL（mm）/);
  assert.match(issue.text, /GLB（m）/);
  assert.match(issue.text, /頂点 1 個/);
  assert.match(issue.text, /面 2 枚/);
});

test('アセットの検査: GLB（m）の丸めだけで頂点が重なる場合も書き出し不可（STL の mm とは別に確かめる）', () => {
  // x = 63 と 63 + 2^-18 は mm の float32 では別の値だが、m（÷1000）の float32 では同じ値になる
  const gap = 2 ** -18;
  assert.notEqual(Math.fround(63), Math.fround(63 + gap));
  assert.equal(Math.fround(63 / 1000), Math.fround((63 + gap) / 1000));
  const mesh = nearVertexCube({ side: 10, o: [63, 0, 0], gap });
  const report = assetReport(sizedAsset([{ op: 'scale', axis: 'x', to: 10 }]), mesh, printer);
  assert.deepEqual(report.precision, {
    stl: { merged: 0, collapsed: 0, sound: true },
    glb: { merged: 1, collapsed: 2, sound: false },
  });
  assert.deepEqual([report.exportable, report.blocking], [false, ['precision']]);
  const text = report.issues.find((item) => item.id === 'precision').text;
  assert.match(text, /GLB（m）/);
  assert.doesNotMatch(text, /STL/);
  // 判定は実物と合う: STL は読み直しても立体、GLB は潰れる
  assert.equal(checkMesh(parseMesh(bytesOf(toStl(mesh))).mesh).watertight, true);
  const glbCheck = checkMesh(parseMesh(bytesOf(toGlb(mesh))).mesh);
  assert.deepEqual([glbCheck.watertight, glbCheck.degenerate, glbCheck.nonManifoldEdges], [false, 2, 2]);
});

test('アセットの検査: float32 で表せる普通のメッシュは、大きさの上下限でも従来どおり書き出せ、読み直しても同じ立体', () => {
  const cases = [
    [nearVertexCube({ gap: 1e-3 }), [{ op: 'scale', axis: 'x', to: 100 }]], // 離れていれば問題にしない
    [blobMesh(3), [{ op: 'scale', axis: 'z', to: 90 }]],
    [blobMesh(5), [{ op: 'scale', axis: 'longest', to: 5 }]], // 大きさの下限
    [blobMesh(5), [{ op: 'scale', axis: 'longest', to: 250 }]], // 造形範囲に収まる上限付近
    [cube(), [{ op: 'scale', axis: 'x', to: 1000 }]], // 大きさの上限（造形範囲外だが、精度の判定は合格）
  ];
  for (const [original, operations] of cases) {
    const asset = sizedAsset(operations);
    const { mesh } = applyOperations(original, asset.operations);
    const report = assetReport(asset, mesh, printer);
    assert.equal(report.issues.some((item) => item.id === 'precision'), false, JSON.stringify(operations));
    assert.deepEqual(Object.values(report.precision).map((item) => item.sound), [true, true]);
    for (const data of [toStl(mesh), toGlb(mesh)]) {
      const reread = checkMesh(parseMesh(bytesOf(data)).mesh);
      assert.deepEqual([reread.watertight, reread.triangles, reread.vertices], [true, mesh.f.length, mesh.v.length]);
    }
  }
  // 大きさが未指定・元が壊れているものは、そもそも書き出せないので精度は確かめない（null）
  assert.equal(assetReport(sizedAsset([]), cube(), printer).precision, null);
});

// ---------------------------------------------------------------- GLB の「既定の形」（モーフ・スキン・インスタンス化の拡張）

/**
 * 1 辺 2 の立方体（アプリが書き出した GLB を元にする）に、POSITION のモーフターゲット 1 つ（差分 = glTF の X 座標）を足した GLB。
 * 既定の重み w では、X 方向の外寸が 2(1 + w) になる。
 */
function morphGlb({ mesh = {}, node = {}, target = {}, targets = null, extra = {} } = {}) {
  const base = bytesOf(toGlb({ v: cube().v.map((p) => p.map((n) => n * 1000)), f: cube().f }));
  const view = new DataView(base.buffer);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(base.subarray(20, 20 + jsonLength)));
  const bin = base.subarray(28 + jsonLength);
  const count = json.accessors[0].count;
  const positions = new Float32Array(bin.buffer.slice(bin.byteOffset, bin.byteOffset + count * 12));
  const delta = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) delta[3 * i] = positions[3 * i];
  const all = new Uint8Array(bin.length + delta.byteLength);
  all.set(bin);
  all.set(new Uint8Array(delta.buffer), bin.length);
  json.buffers = [{ byteLength: all.length }];
  json.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: delta.byteLength });
  json.accessors.push({ bufferView: 2, componentType: 5126, count, type: 'VEC3', ...target });
  json.meshes[0].primitives[0].targets = targets ?? [{ POSITION: 2 }];
  Object.assign(json.meshes[0], mesh);
  Object.assign(json.nodes[0], node);
  return glb({ ...json, ...extra }, all);
}

test('読み取り（GLB）: 既定のモーフの重みを反映する（node.weights が mesh.weights より優先。重み 0 なら元の形）', () => {
  const read = (options) => {
    const parsed = parseMesh(morphGlb(options));
    const check = checkMesh(parsed.mesh);
    return { size: check.dimensions.map((n) => Math.round(n * 1e6) / 1e6), watertight: check.watertight, notes: parsed.notes };
  };
  // 指摘の再現: 既定の重み 1 → 本来は 4 : 2 : 2（以前は基底の形 2 : 2 : 2 を黙って読んでいた）
  const one = read({ mesh: { weights: [1] } });
  assert.deepEqual([one.size, one.watertight], [[4, 2, 2], true]);
  assert.ok(one.notes.some((note) => note.includes('モーフ')), '反映したことを知らせる');
  assert.deepEqual(read({ mesh: { weights: [0.5] } }).size, [3, 2, 2]);
  // 重みがすべて 0・重みの指定が無い → 基底の形のまま（知らせることもない）
  for (const options of [{ mesh: { weights: [0] } }, {}]) {
    const plain = read(options);
    assert.deepEqual(plain.size, [2, 2, 2]);
    assert.equal(plain.notes.some((note) => note.includes('モーフ')), false);
  }
  // node.weights が mesh.weights を上書きする（glTF 2.0 の定義）
  assert.deepEqual(read({ mesh: { weights: [1] }, node: { weights: [0.5] } }).size, [3, 2, 2]);
  assert.deepEqual(read({ mesh: { weights: [1] }, node: { weights: [0] } }).size, [2, 2, 2]);
  assert.deepEqual(read({ mesh: { weights: [0] }, node: { weights: [1] } }).size, [4, 2, 2]);
  // 重みが 0 なら、読めないターゲット（疎なアクセサ）があっても基底の形を読む
  assert.deepEqual(read({ mesh: { weights: [0] }, target: { sparse: { count: 1 } } }).size, [2, 2, 2]);
});

test('読み取り（GLB）: 既定の形を正しく求められないもの（疎・量子化のモーフ、スキン、GPU インスタンス化、必須の圧縮・量子化拡張）は拒否する', () => {
  const reject = (options, expected) => assert.equal(code(() => parseMesh(morphGlb(options))), expected, JSON.stringify(options));
  // モーフ: 重みが 0 でないのに、差分を読めない・数が合わない
  reject({ mesh: { weights: [1] }, target: { sparse: { count: 1 } } }, 'unsupported');
  reject({ mesh: { weights: [1] }, target: { componentType: 5123, normalized: true } }, 'unsupported');
  reject({ mesh: { weights: [1, 0] } }, 'malformed');
  reject({ mesh: { weights: [1] }, targets: [{ POSITION: 2 }, { POSITION: 2 }] }, 'malformed');
  reject({ mesh: { weights: [1] }, target: { count: 3 } }, 'malformed');
  reject({ mesh: { weights: ['1'] } }, 'malformed');
  reject({ node: { weights: [Infinity] } }, 'malformed');
  reject({ mesh: { weights: [1] }, targets: {} }, 'malformed');
  // スキン（骨格の姿勢で形が変わる）・GPU インスタンス化（同じメッシュを多数置く。読まないと 1 つだけの別の形になる）
  reject({ node: { skin: 0 }, extra: { skins: [{ joints: [0] }] } }, 'unsupported');
  reject({ node: { extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 2 } } } }, extra: { extensionsUsed: ['EXT_mesh_gpu_instancing'] } }, 'unsupported');
  // 圧縮・量子化（必須の拡張）
  for (const name of ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_mesh_quantization', 'EXT_mesh_gpu_instancing']) {
    reject({ extra: { extensionsUsed: [name], extensionsRequired: [name] } }, 'unsupported');
  }
  // 形に関係しない拡張（材質）は、必須でなければそのまま読む
  assert.equal(parseMesh(morphGlb({ extra: { extensionsUsed: ['KHR_materials_emissive_strength'] } })).mesh.f.length, 12);
});
