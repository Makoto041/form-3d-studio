// 外部で作られたメッシュ（GLB / STL / OBJ）の読み取り。入力は信頼しない。
//
// ここを通るのは、生成モデルや外部サービスが返したファイルで、壊れている・巨大・悪意がある可能性がある。
// - 読むのは三角形の位置だけ。テクスチャ・アニメーション・拡張・外部ファイルへの参照（uri）は読まず、参照があれば拒否する
//   （ファイルやネットワークへ取りに行く経路を作らない）。
// - 大きさ・頂点数・面数・座標の範囲・入れ子の深さに上限を置き、超えたら全体を拒否する（一部だけ読んで続けない）。
// - 数値はすべて有限であること。オフセットと長さは、読む前に必ずバッファの範囲と照合する。
// - 出力はアプリ共通のメッシュ {v: [[x,y,z]], f: [[a,b,c]]}（同じ位置の頂点は 1 つにまとめる。Z が上）。
// 単位は分からない（生成モデルの出力は、たいてい 1 前後に正規化された無次元の大きさ）。mm への換算は asset.js の操作で行う。

export class MeshInputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MeshInputError';
    this.code = code;
  }
}

export const MESH_LIMITS = Object.freeze({
  maxBytes: 32 * 1024 * 1024,
  maxTriangles: 400_000,
  maxJsonBytes: 2 * 1024 * 1024,
  maxNodes: 4096,
  maxDepth: 32,
  maxAbs: 1e6, // 座標の絶対値の上限（単位は不明だが、これを超える値は壊れたデータとみなす）
});

export const MESH_FORMATS = Object.freeze(['glb', 'stl', 'obj']);

const bad = (code, message) => { throw new MeshInputError(code, message); };

/** 頂点を位置でまとめながらメッシュを組み立てる。有限でない値・範囲外の値・上限超過はここで止める。 */
function builder(limits) {
  const v = [];
  const f = [];
  const index = new Map();
  const point = (x, y, z) => {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) bad('not_finite', '座標に数値でない値（NaN・無限大）が含まれています。');
    if (Math.abs(x) > limits.maxAbs || Math.abs(y) > limits.maxAbs || Math.abs(z) > limits.maxAbs) bad('out_of_range', '座標が大きすぎます（壊れたデータの可能性があります）。');
    // -0 と 0 を同じ頂点として扱う
    const key = `${x + 0},${y + 0},${z + 0}`;
    let i = index.get(key);
    if (i === undefined) {
      i = v.length;
      v.push([x + 0, y + 0, z + 0]);
      index.set(key, i);
    }
    return i;
  };
  const triangle = (a, b, c) => {
    if (f.length >= limits.maxTriangles) bad('too_many_triangles', `三角形が多すぎます（上限 ${limits.maxTriangles.toLocaleString('en-US')}）。`);
    f.push([a, b, c]);
  };
  return { v, f, point, triangle };
}

// ---------------------------------------------------------------- STL

function parseBinaryStl(bytes, limits) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  if (count > limits.maxTriangles) bad('too_many_triangles', `三角形が多すぎます（上限 ${limits.maxTriangles.toLocaleString('en-US')}）。`);
  if (bytes.byteLength !== 84 + 50 * count) bad('malformed', 'STL の大きさが、記録された三角形の数と合いません。');
  const out = builder(limits);
  for (let i = 0; i < count; i++) {
    const o = 84 + i * 50 + 12; // 法線は使わない（頂点の並びから計算し直す）
    const ids = [0, 1, 2].map((k) => out.point(view.getFloat32(o + k * 12, true), view.getFloat32(o + k * 12 + 4, true), view.getFloat32(o + k * 12 + 8, true)));
    out.triangle(ids[0], ids[1], ids[2]);
  }
  return out;
}

const NUMBER = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?';

function parseAsciiStl(text, limits) {
  const out = builder(limits);
  const vertex = new RegExp(`vertex\\s+(${NUMBER})\\s+(${NUMBER})\\s+(${NUMBER})`, 'g');
  let ids = [];
  for (let m; (m = vertex.exec(text));) {
    ids.push(out.point(Number(m[1]), Number(m[2]), Number(m[3])));
    if (ids.length === 3) {
      out.triangle(ids[0], ids[1], ids[2]);
      ids = [];
    }
  }
  if (ids.length) bad('malformed', 'STL の頂点の数が 3 の倍数ではありません。');
  return out;
}

// ---------------------------------------------------------------- OBJ

function parseObj(text, limits) {
  const out = builder(limits);
  const ids = []; // OBJ の頂点番号（1 始まり）→ まとめた後の番号
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end).trim();
    start = end + 1;
    if (line.startsWith('v ')) {
      const parts = line.split(/\s+/);
      if (parts.length < 4) bad('malformed', 'OBJ の頂点の行が不正です。');
      ids.push(out.point(Number(parts[1]), Number(parts[2]), Number(parts[3])));
    } else if (line.startsWith('f ')) {
      const parts = line.split(/\s+/).slice(1);
      if (parts.length < 3 || parts.length > 64) bad('malformed', 'OBJ の面の頂点数が不正です（3〜64）。');
      const corner = parts.map((part) => {
        const raw = Number(part.split('/')[0]);
        if (!Number.isInteger(raw) || raw === 0) bad('malformed', 'OBJ の面の頂点番号が不正です。');
        const at = raw > 0 ? raw - 1 : ids.length + raw;
        if (at < 0 || at >= ids.length) bad('index_out_of_range', 'OBJ の面が、存在しない頂点を参照しています。');
        return ids[at];
      });
      for (let i = 1; i + 1 < corner.length; i++) out.triangle(corner[0], corner[i], corner[i + 1]);
    }
  }
  return out;
}

// ---------------------------------------------------------------- GLB（glTF 2.0 のバイナリ）

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const COMPONENTS = { 5121: [1, 'getUint8'], 5123: [2, 'getUint16'], 5125: [4, 'getUint32'], 5126: [4, 'getFloat32'] };

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** 0 以上の整数。fallback を渡さない場合は必須（省略されていたら不正なデータとして止める）。 */
const uint = (value, fallback) => {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) bad('malformed', 'glTF の数値が不正です。');
  return value;
};

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** 列優先の 4×4 行列の積 a·b */
function multiply(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}
const numbers = (value, length) => {
  if (!Array.isArray(value) || value.length !== length || value.some((n) => typeof n !== 'number' || !Number.isFinite(n))) bad('malformed', 'glTF のノードの変換が不正です。');
  return value;
};
function localMatrix(node) {
  if (node.matrix !== undefined) return numbers(node.matrix, 16);
  const [tx, ty, tz] = node.translation === undefined ? [0, 0, 0] : numbers(node.translation, 3);
  const [x, y, z, w] = node.rotation === undefined ? [0, 0, 0, 1] : numbers(node.rotation, 4);
  const [sx, sy, sz] = node.scale === undefined ? [1, 1, 1] : numbers(node.scale, 3);
  return [
    (1 - 2 * (y * y + z * z)) * sx, (2 * (x * y + z * w)) * sx, (2 * (x * z - y * w)) * sx, 0,
    (2 * (x * y - z * w)) * sy, (1 - 2 * (x * x + z * z)) * sy, (2 * (y * z + x * w)) * sy, 0,
    (2 * (x * z + y * w)) * sz, (2 * (y * z - x * w)) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}
const determinant3 = (m) => m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);

function parseGlb(bytes, limits) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC) bad('malformed', 'GLB の先頭が不正です。');
  if (view.getUint32(4, true) !== 2) bad('unsupported', 'glTF 2.0 以外の GLB には対応していません。');
  if (view.getUint32(8, true) !== bytes.byteLength) bad('malformed', 'GLB に記録された長さが、実際の大きさと合いません。');

  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== CHUNK_JSON) bad('malformed', 'GLB の最初のチャンクが JSON ではありません。');
  if (jsonLength > limits.maxJsonBytes || 20 + jsonLength > bytes.byteLength) bad('malformed', 'GLB の JSON チャンクの長さが不正です。');
  let gltf;
  try { gltf = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, 20 + jsonLength))); } catch { bad('malformed', 'GLB の JSON を読めません。'); }
  if (!isObject(gltf)) bad('malformed', 'GLB の JSON が不正です。');
  // 入れ物の版（上の 2）とは別に、中身の版も確かめる。版の書かれていないもの・2.x 以外は、読み方が保証できないので読まない。
  if (!isObject(gltf.asset) || typeof gltf.asset.version !== 'string' || !/^2\.\d+$/.test(gltf.asset.version)) bad('unsupported', 'glTF 2.x 以外のデータには対応していません。');

  let bin = null;
  const binHeader = 20 + jsonLength;
  if (binHeader + 8 <= bytes.byteLength) {
    const binLength = view.getUint32(binHeader, true);
    if (view.getUint32(binHeader + 4, true) !== CHUNK_BIN || binHeader + 8 + binLength > bytes.byteLength) bad('malformed', 'GLB のバイナリチャンクが不正です。');
    bin = new DataView(bytes.buffer, bytes.byteOffset + binHeader + 8, binLength);
  }

  // 圧縮や量子化など、読み方を変える拡張が必須になっているファイルは読まない（誤った形として読んでしまうため）。
  if (Array.isArray(gltf.extensionsRequired) && gltf.extensionsRequired.length) bad('unsupported', `対応していない拡張が必須になっています（${gltf.extensionsRequired.slice(0, 3).map(String).join(', ').slice(0, 80)}）。`);
  const list = (key) => (gltf[key] === undefined ? [] : Array.isArray(gltf[key]) ? gltf[key] : bad('malformed', `glTF の ${key} が不正です。`));
  const buffers = list('buffers');
  const views = list('bufferViews');
  const accessors = list('accessors');
  const meshes = list('meshes');
  const nodes = list('nodes');
  const scenes = list('scenes');
  if (nodes.length > limits.maxNodes) bad('too_complex', 'ノードが多すぎます。');
  // 外部ファイル・data URI への参照は読まない。GLB に埋め込まれたバイナリ 1 つだけを使う。
  for (const buffer of buffers) if (!isObject(buffer) || buffer.uri !== undefined) bad('external_reference', '外部のファイルを参照するデータは読み込めません。');
  if (buffers.length > 1) bad('unsupported', 'バッファが複数あるデータには対応していません。');

  const accessor = (index, type, allowed) => {
    const a = accessors[uint(index)];
    if (!isObject(a)) bad('malformed', 'glTF のアクセサが見つかりません。');
    if (a.sparse !== undefined) bad('unsupported', '疎なアクセサには対応していません。');
    if (a.type !== type || !allowed.includes(a.componentType)) bad('unsupported', '対応していない形式の頂点データです。');
    const [size, getter] = COMPONENTS[a.componentType];
    const width = type === 'VEC3' ? 3 : 1;
    const bufferView = views[uint(a.bufferView)];
    if (!isObject(bufferView) || !bin || uint(bufferView.buffer, 0) !== 0) bad('malformed', 'glTF のバッファビューが不正です。');
    const viewOffset = uint(bufferView.byteOffset, 0);
    const viewLength = uint(bufferView.byteLength);
    const stride = uint(bufferView.byteStride, size * width);
    const offset = uint(a.byteOffset, 0);
    const count = uint(a.count);
    if (stride < size * width || viewOffset + viewLength > bin.byteLength) bad('malformed', 'glTF のバッファビューが範囲外です。');
    if (count > 0 && offset + (count - 1) * stride + size * width > viewLength) bad('malformed', 'glTF のアクセサが範囲外です。');
    return { count, read: (i, k) => bin[getter](viewOffset + offset + i * stride + k * size, true) };
  };

  const out = builder(limits);
  let skipped = 0;
  const visited = new Set();
  const walk = (index, parent, depth) => {
    if (depth > limits.maxDepth) bad('too_complex', 'ノードの入れ子が深すぎます。');
    const node = nodes[uint(index)];
    if (!isObject(node)) bad('malformed', 'glTF のノードが見つかりません。');
    if (visited.has(index)) bad('malformed', 'glTF のノードが循環しているか、重複して参照されています。');
    visited.add(index);
    const world = multiply(parent, localMatrix(node));
    if (node.mesh !== undefined) {
      const mesh = meshes[uint(node.mesh)];
      if (!isObject(mesh) || !Array.isArray(mesh.primitives)) bad('malformed', 'glTF のメッシュが不正です。');
      const mirrored = determinant3(world) < 0; // 鏡映の変換では、面の向きを保つために頂点の並びを入れ替える
      for (const primitive of mesh.primitives) {
        if (!isObject(primitive) || !isObject(primitive.attributes)) bad('malformed', 'glTF のプリミティブが不正です。');
        if (uint(primitive.mode, 4) !== 4) { skipped += 1; continue; } // 点・線など、面でないものは読まない
        const position = accessor(primitive.attributes.POSITION, 'VEC3', [5126]);
        const ids = new Array(position.count);
        for (let i = 0; i < position.count; i++) {
          const x = position.read(i, 0);
          const y = position.read(i, 1);
          const z = position.read(i, 2);
          const wx = world[0] * x + world[4] * y + world[8] * z + world[12];
          const wy = world[1] * x + world[5] * y + world[9] * z + world[13];
          const wz = world[2] * x + world[6] * y + world[10] * z + world[14];
          // glTF は Y が上。アプリは Z が上（回転なので、面の向きは変わらない）。
          ids[i] = out.point(wx, -wz, wy);
        }
        const indices = primitive.indices === undefined ? null : accessor(primitive.indices, 'SCALAR', [5121, 5123, 5125]);
        const count = indices ? indices.count : position.count;
        if (count % 3 !== 0) bad('malformed', '三角形の頂点の数が 3 の倍数ではありません。');
        const at = (i) => {
          const id = indices ? indices.read(i, 0) : i;
          if (id >= position.count) bad('index_out_of_range', '面が、存在しない頂点を参照しています。');
          return ids[id];
        };
        for (let i = 0; i < count; i += 3) {
          if (mirrored) out.triangle(at(i), at(i + 2), at(i + 1));
          else out.triangle(at(i), at(i + 1), at(i + 2));
        }
      }
    }
    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) bad('malformed', 'glTF のノードの子が不正です。');
      for (const child of node.children) walk(child, world, depth + 1);
    }
  };

  let roots;
  if (scenes.length) {
    const scene = scenes[uint(gltf.scene, 0)];
    if (!isObject(scene) || (scene.nodes !== undefined && !Array.isArray(scene.nodes))) bad('malformed', 'glTF のシーンが不正です。');
    roots = scene.nodes ?? [];
  } else {
    // シーンが無いファイルは、どこからも参照されていないノードを根とみなす。
    const children = new Set(nodes.flatMap((node) => (isObject(node) && Array.isArray(node.children) ? node.children : [])));
    roots = nodes.map((_, i) => i).filter((i) => !children.has(i));
  }
  for (const root of roots) walk(root, IDENTITY, 0);
  return { ...out, skipped };
}

// ---------------------------------------------------------------- 入口

/** 先頭のバイト列から形式を判定する（拡張子や申告された種類は信用しない）。 */
export function detectMeshFormat(bytes) {
  if (bytes.byteLength >= 12 && new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) === GLB_MAGIC) return 'glb';
  if (bytes.byteLength >= 84) {
    const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true);
    if (bytes.byteLength === 84 + 50 * count) return 'stl';
  }
  const head = new TextDecoder('utf-8').decode(bytes.subarray(0, 512));
  if (/^\s*solid\b/.test(head)) return 'stl-ascii';
  if (/^(?:\s*#[^\n]*\n|\s*\n)*\s*(?:v|vn|vt|o|g|mtllib|usemtl|s)\s/.test(head)) return 'obj';
  return null;
}

/** 面が参照していない頂点を除き、面の添字を詰め直す（面の順序と向きは変えない）。 */
function dropUnusedVertices(v, f) {
  const index = new Int32Array(v.length).fill(-1);
  const kept = [];
  const faces = f.map((face) => face.map((i) => {
    if (index[i] < 0) {
      index[i] = kept.length;
      kept.push(v[i]);
    }
    return index[i];
  }));
  return { v: kept, f: faces, dropped: v.length - kept.length };
}

/**
 * @param {Uint8Array} bytes 外部から受け取ったファイルの中身
 * @param {{limits?: Partial<typeof MESH_LIMITS>}} [options]
 * @returns {{mesh: {v: number[][], f: number[][]}, format: 'glb'|'stl'|'obj', notes: string[]}}
 * @throws {MeshInputError} 読めない・上限を超える・不正なデータ
 */
export function parseMesh(bytes, { limits: overrides = {} } = {}) {
  const limits = { ...MESH_LIMITS, ...overrides };
  if (!(bytes instanceof Uint8Array)) bad('malformed', 'メッシュのデータはバイト列で渡します。');
  if (bytes.byteLength === 0) bad('empty', 'データが空です。');
  if (bytes.byteLength > limits.maxBytes) bad('too_large', `データが大きすぎます（上限 ${Math.round(limits.maxBytes / 1024 / 1024)}MB）。`);
  const detected = detectMeshFormat(bytes);
  if (!detected) bad('unknown_format', '対応していない形式です（GLB / STL / OBJ）。');
  let built;
  try {
    if (detected === 'glb') built = parseGlb(bytes, limits);
    else if (detected === 'stl') built = parseBinaryStl(bytes, limits);
    else {
      const text = new TextDecoder('utf-8').decode(bytes);
      built = detected === 'obj' ? parseObj(text, limits) : parseAsciiStl(text, limits);
    }
  } catch (error) {
    if (error instanceof MeshInputError) throw error;
    // 範囲外の読み取り（RangeError）など、検査をすり抜けた壊れ方も「不正なデータ」として返す。
    if (error instanceof RangeError || error instanceof TypeError) bad('malformed', 'データが壊れているため、読み込めません。');
    throw error;
  }
  if (!built.f.length) bad('empty', '三角形が 1 つも含まれていません。');
  const notes = [];
  if (built.skipped) notes.push(`面でない要素（点・線）${built.skipped} 個は読み込みませんでした。`);
  // どの面にも使われていない頂点は捨てる。残すと外寸に数えられ、大きさ・置き方・加工の位置が実際の形とずれる。
  const mesh = dropUnusedVertices(built.v, built.f);
  if (mesh.dropped) notes.push(`どの面にも使われていない頂点 ${mesh.dropped} 個は読み込みませんでした。`);
  return { mesh: { v: mesh.v, f: mesh.f }, format: detected === 'stl-ascii' ? 'stl' : detected, notes };
}
