// STL / GLB 出力。どちらも ArrayBuffer を返し、ブラウザと Node の両方で動く。
import { vec } from './inspect.js';

/**
 * 書き出すファイルに実際に保存される座標の値（mm の座標 x から）と、その値を mm へ戻す倍率（float32 の値に掛けても丸めは起きない）。
 * toStl / toGlb の座標の書き方と一致させること: STL は mm の float32、GLB は m（÷1000）の float32。
 * GLB の軸の入れ替えと符号の反転は、丸め（どの頂点が同じ値になるか）に影響しない。
 * 外部のメッシュの書き出し可否（shared/mesh/asset.js の assetReport）は、この値で形が成り立つかを確かめる。
 */
export const STORED_COORDINATES = Object.freeze({
  stl: Object.freeze({ label: 'STL（mm）', store: (x) => Math.fround(x), toMm: 1 }),
  glb: Object.freeze({ label: 'GLB（m）', store: (x) => Math.fround(x / 1000), toMm: 1000 }),
});

/** バイナリ STL（単位 mm、Z 上向き）。 */
export function toStl(mesh) {
  const buf = new ArrayBuffer(84 + 50 * mesh.f.length);
  const d = new DataView(buf);
  const header = 'FORM 3D Studio binary STL (mm)';
  for (let i = 0; i < header.length; i++) d.setUint8(i, header.charCodeAt(i));
  d.setUint32(80, mesh.f.length, true);
  let o = 84;
  for (const t of mesh.f) {
    const a = mesh.v[t[0]];
    const b = mesh.v[t[1]];
    const c = mesh.v[t[2]];
    const n = vec.cross(vec.sub(b, a), vec.sub(c, a));
    const l = Math.hypot(n[0], n[1], n[2]) || 1;
    for (const x of [n[0] / l, n[1] / l, n[2] / l, ...a, ...b, ...c]) {
      d.setFloat32(o, x, true);
      o += 4;
    }
    d.setUint16(o, 0, true);
    o += 2;
  }
  return buf;
}

function hexToLinearRgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
  const n = m ? parseInt(m[1], 16) : 0xcccccc;
  return [n >> 16 & 255, n >> 8 & 255, n & 255].map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
}

/**
 * glTF 2.0 バイナリ。glTF の規約に合わせてメートル・Y 上向きへ変換する。
 * 面ごとの頂点（フラット法線）で出力するので、ビューアを選ばず角が正しく見える。
 */
export function toGlb(mesh, { color = '#cccccc', name = 'FORM model' } = {}) {
  const count = mesh.f.length * 3;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const conv = (p) => [p[0] / 1000, p[2] / 1000, -p[1] / 1000];
  let o = 0;
  for (const t of mesh.f) {
    const pts = [conv(mesh.v[t[0]]), conv(mesh.v[t[1]]), conv(mesh.v[t[2]])];
    const n = vec.cross(vec.sub(pts[1], pts[0]), vec.sub(pts[2], pts[0]));
    const l = Math.hypot(n[0], n[1], n[2]) || 1;
    for (const p of pts) {
      for (let i = 0; i < 3; i++) {
        positions[o + i] = p[i];
        normals[o + i] = n[i] / l;
        const stored = positions[o + i]; // float32 に丸めた値で min/max を取る（glTF 検証要件）
        if (stored < min[i]) min[i] = stored;
        if (stored > max[i]) max[i] = stored;
      }
      o += 3;
    }
  }
  const [r, g, b] = hexToLinearRgb(color);
  const bytes = positions.byteLength;
  const json = {
    asset: { version: '2.0', generator: 'FORM 3D Studio' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name }],
    meshes: [{ name, primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0, mode: 4 }] }],
    materials: [{ name: 'material', pbrMetallicRoughness: { baseColorFactor: [r, g, b, 1], metallicFactor: 0, roughnessFactor: 0.75 } }],
    buffers: [{ byteLength: bytes * 2 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: bytes, target: 34962 },
      { buffer: 0, byteOffset: bytes, byteLength: bytes, target: 34962 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5126, count, type: 'VEC3' },
    ],
  };
  let jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const pad = (4 - jsonBytes.length % 4) % 4;
  if (pad) {
    const padded = new Uint8Array(jsonBytes.length + pad).fill(0x20);
    padded.set(jsonBytes);
    jsonBytes = padded;
  }
  const total = 12 + 8 + jsonBytes.length + 8 + bytes * 2;
  const out = new ArrayBuffer(total);
  const d = new DataView(out);
  const u8 = new Uint8Array(out);
  d.setUint32(0, 0x46546c67, true); // 'glTF'
  d.setUint32(4, 2, true);
  d.setUint32(8, total, true);
  d.setUint32(12, jsonBytes.length, true);
  d.setUint32(16, 0x4e4f534a, true); // 'JSON'
  u8.set(jsonBytes, 20);
  const binStart = 20 + jsonBytes.length;
  d.setUint32(binStart, bytes * 2, true);
  d.setUint32(binStart + 4, 0x004e4942, true); // 'BIN\0'
  u8.set(new Uint8Array(positions.buffer), binStart + 8);
  u8.set(new Uint8Array(normals.buffer), binStart + 8 + bytes);
  return out;
}
