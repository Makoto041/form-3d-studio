// 外部で作られたメッシュの読み取り（不信入力）・検査・アセット型。
import test from 'node:test';
import assert from 'node:assert/strict';
import { MESH_LIMITS, MeshInputError, detectMeshFormat, parseMesh } from '../shared/mesh/formats.js';
import { checkMesh, meshIssues } from '../shared/mesh/check.js';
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
  assert.deepEqual([sized.exportable, sized.level, sized.kind, sized.editable], [true, 'ok', 'mesh-asset', 'transform-only']);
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
  assert.deepEqual(meshIssues({ ...checkMesh(flat), flat: false }).map((issue) => issue.id), ['not_solid']);
});
