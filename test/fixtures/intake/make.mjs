// 外部から入ってくるメッシュ（STL / OBJ / GLB）の固定コーパスを、手で組み立てて作る。
// 実行: node test/fixtures/intake/make.mjs   （同じ場所へ書き出す。何度実行してもバイト単位で同じ）
// 乱数・時刻・外部のファイル・ネットワークは使わない。第三者の著作物は含まない（形はすべてこの式から作る）。
// test/intake-corpus.test.js は build() を呼び、置いてあるファイルと一致することも確かめる。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- 形（Z 上、面は外向き・反時計回り）

/** 軸に沿った箱。頂点は 8、面は 12。 */
function box(x0, y0, z0, x1, y1, z1) {
  return {
    v: [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
    f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
  };
}

/**
 * 多角形の板。rings は反時計回りの輪郭の組（先頭が外側、あとは穴）、top は上面の三角形（全輪郭の頂点を通し番号で指す）。
 * 頂点は下面 0..n-1、上面 n..2n-1。穴の側面は向きを逆にする。
 */
function prism(rings, top, z0, z1) {
  const n = rings.reduce((sum, ring) => sum + ring.length, 0);
  const v = [...rings.flat().map(([x, y]) => [x, y, z0]), ...rings.flat().map(([x, y]) => [x, y, z1])];
  const f = [...top.map((t) => t.map((i) => i + n)), ...top.map((t) => [t[0], t[2], t[1]])];
  let base = 0;
  rings.forEach((ring, r) => {
    for (let i = 0; i < ring.length; i++) {
      const a = base + i;
      const b = base + ((i + 1) % ring.length);
      const wall = [[a, b, b + n], [a, b + n, a + n]];
      for (const t of wall) f.push(r === 0 ? t : t.slice().reverse());
    }
    base += ring.length;
  });
  return { v, f };
}

// L 字（外形 30 × 25、腕の幅 10）。上面は点 0 からの扇形（L 字は点 0 から全体が見える）。
const L_RING = [[0, 0], [30, 0], [30, 10], [10, 10], [10, 25], [0, 25]];
const lPlate = (z0 = 0, z1 = 4) => prism([L_RING], [[0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 5]], z0, z1);

// 穴の開いた板（40 × 40、中央に 10 × 10 の四角い穴、厚さ 3）
const HOLE_OUTER = [[0, 0], [40, 0], [40, 40], [0, 40]];
const HOLE_INNER = [[15, 15], [25, 15], [25, 25], [15, 25]];
function holedPlate() {
  const top = [];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    top.push([i, j, 4 + j], [i, 4 + j, 4 + i]);
  }
  return prism([HOLE_OUTER, HOLE_INNER], top, 0, 3);
}

/** 複数のメッシュを 1 つにまとめる（頂点は共有しない）。 */
function merge(...meshes) {
  const out = { v: [], f: [] };
  for (const m of meshes) {
    const base = out.v.length;
    out.v.push(...m.v.map((p) => p.slice()));
    out.f.push(...m.f.map((t) => t.map((i) => i + base)));
  }
  return out;
}

// ---------------------------------------------------------------- 書き方

const enc = (text) => new TextEncoder().encode(text);
const concat = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normal = (mesh, t) => {
  const n = cross(sub(mesh.v[t[1]], mesh.v[t[0]]), sub(mesh.v[t[2]], mesh.v[t[0]]));
  const l = Math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]) || 1;
  return n.map((x) => x / l);
};

/** 指数表記（Windows 系のツールのように、指数部を 3 桁にする）: 20 → 2.000000e+001 */
const exp3 = (x) => x.toExponential(6).replace(/e([+-])(\d+)$/, (_, sign, digits) => `e${sign}${digits.padStart(3, '0')}`);

/** ASCII の STL。 */
function asciiStl(mesh, { name, eol = '\n', number = (x) => String(x), indent = '  ', normals = true, bom = false }) {
  const lines = [`solid ${name}`];
  for (const t of mesh.f) {
    const n = normals ? normal(mesh, t) : [0, 0, 0];
    lines.push(`${indent}facet normal ${n.map(number).join(' ')}`, `${indent}${indent}outer loop`);
    for (const i of t) lines.push(`${indent}${indent}${indent}vertex ${mesh.v[i].map(number).join(' ')}`);
    lines.push(`${indent}${indent}endloop`, `${indent}endfacet`);
  }
  lines.push(`endsolid ${name}`);
  const body = enc(lines.join(eol) + eol);
  if (!bom) return body;
  const out = new Uint8Array(3 + body.length);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(body, 3);
  return out;
}

/** バイナリの STL（面ごとに法線と 3 頂点の座標を書く。頂点は共有しない）。 */
function binaryStl(mesh, { header, normals = 'real', attr = () => 0 }) {
  const out = new Uint8Array(84 + 50 * mesh.f.length);
  const view = new DataView(out.buffer);
  out.set(enc(header).subarray(0, 80));
  view.setUint32(80, mesh.f.length, true);
  mesh.f.forEach((t, k) => {
    let o = 84 + k * 50;
    const n = normals === 'zero' ? [0, 0, 0] : normal(mesh, t);
    for (const x of n) { view.setFloat32(o, x, true); o += 4; }
    for (const i of t) for (const x of mesh.v[i]) { view.setFloat32(o, x, true); o += 4; }
    view.setUint16(o, attr(k), true);
  });
  return out;
}

/** GLB の組み立て（JSON チャンクは空白、BIN チャンクは 0 で 4 バイト境界にそろえる）。 */
function glb(json, bin) {
  const pad = (bytes, fill) => {
    const out = new Uint8Array(Math.ceil(bytes.length / 4) * 4).fill(fill);
    out.set(bytes);
    return out;
  };
  const j = pad(enc(JSON.stringify(json)), 0x20);
  const b = pad(bin, 0);
  const out = new Uint8Array(12 + 8 + j.length + 8 + b.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, out.length, true);
  view.setUint32(12, j.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(j, 20);
  view.setUint32(20 + j.length, b.length, true);
  view.setUint32(24 + j.length, 0x004e4942, true);
  out.set(b, 28 + j.length);
  return out;
}

/**
 * GLB 用のバイナリ。views は {bytes, target} の並び。バッファビューごとに 4 バイト境界へ置く。
 * 返すのは BIN の中身と、各ビューの {buffer, byteOffset, byteLength, target}。
 */
function packViews(views) {
  const parts = [];
  const bufferViews = [];
  let at = 0;
  for (const { bytes, target } of views) {
    bufferViews.push({ buffer: 0, byteOffset: at, byteLength: bytes.length, target });
    const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
    padded.set(bytes);
    parts.push(padded);
    at += padded.length;
  }
  const bin = new Uint8Array(at);
  let o = 0;
  for (const p of parts) { bin.set(p, o); o += p.length; }
  return { bin, bufferViews };
}
const f32 = (numbers) => new Uint8Array(new Float32Array(numbers).buffer);
const u16 = (numbers) => new Uint8Array(new Uint16Array(numbers).buffer);
const u32 = (numbers) => new Uint8Array(new Uint32Array(numbers).buffer);
const bounds = (points) => [0, 1, 2].map((k) => [Math.min(...points.map((p) => p[k])), Math.max(...points.map((p) => p[k]))]);
const positionAccessor = (view, points) => {
  const [x, y, z] = bounds(points);
  return { bufferView: view, componentType: 5126, count: points.length, type: 'VEC3', min: [x[0], y[0], z[0]], max: [x[1], y[1], z[1]] };
};

/** 添字つきの 1 メッシュ（POSITION + indices）を載せた glTF。nodes / extra は呼び出し側で決める。 */
function gltfOf(meshes, nodes, { indexType = 5123, extra = {}, sceneNodes } = {}) {
  const views = [];
  const accessors = [];
  const meshJson = meshes.map((mesh, k) => {
    const type = Array.isArray(indexType) ? indexType[k] : indexType;
    const points = mesh.v;
    views.push({ bytes: f32(points.flat()), target: 34962 });
    accessors.push(positionAccessor(views.length - 1, points));
    const position = accessors.length - 1;
    views.push({ bytes: type === 5125 ? u32(mesh.f.flat()) : u16(mesh.f.flat()), target: 34963 });
    accessors.push({ bufferView: views.length - 1, componentType: type, count: mesh.f.length * 3, type: 'SCALAR' });
    return { name: `mesh${k}`, primitives: [{ attributes: { POSITION: position }, indices: accessors.length - 1, mode: 4 }] };
  });
  const { bin, bufferViews } = packViews(views);
  return {
    json: {
      asset: { version: '2.0', generator: 'intake-corpus' },
      scene: 0,
      scenes: [{ nodes: sceneNodes ?? nodes.map((_, i) => i) }],
      nodes,
      meshes: meshJson,
      accessors,
      bufferViews,
      buffers: [{ byteLength: bin.length }],
      ...extra,
    },
    bin,
  };
}

// ---------------------------------------------------------------- コーパス本体

const OBJ_BOX = (() => {
  // Y 上の箱 20 (x) × 5 (y) × 10 (z)。四角形の面、v/vt/vn 形式、コメント・未知の行、複数の o / g。
  const m = box(0, 0, 0, 20, 5, 10);
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
  const lines = ['# Y-up box 20 x 5 x 10', '# written by a made-up tool', 'mtllib box.mtl', 'o Box'];
  for (const p of m.v) lines.push(`v ${p[0].toFixed(6)} ${p[1].toFixed(6)} ${p[2].toFixed(6)}`);
  lines.push('vt 0.0 0.0', 'vt 1.0 0.0', 'vt 1.0 1.0', 'vt 0.0 1.0');
  lines.push('vn 0 -1 0', 'vn 0 1 0', 'vn 0 0 -1', 'vn 1 0 0', 'vn 0 0 1', 'vn -1 0 0'); // 読み取りは使わない
  lines.push('usemtl plain', 's off', 'g caps');
  const face = (q, k) => `f ${q.map((i, c) => `${i + 1}/${c + 1}/${k + 1}`).join(' ')}`;
  quads.slice(0, 2).forEach((q, k) => lines.push(face(q, k)));
  lines.push('o Box.sides', 'g sides', 'l 1 2');
  quads.slice(2).forEach((q, k) => lines.push(face(q, k + 2)));
  lines.push('# end');
  return lines.join('\n') + '\n';
})();

const OBJ_LPRISM = (() => {
  // L 字の板（30 × 25 × 4）。上面・下面は凹んだ六角形 1 枚、側面は四角形。負の添字、頂点色つきの v（v x y z r g b）。
  const m = lPlate();
  const lines = ['# L-shaped plate, concave hexagon caps, negative indices, vertex colours'];
  m.v.forEach((p, k) => lines.push(`v ${p[0]} ${p[1]} ${p[2]} 0.${(k % 9) + 1} 0.5 0.25`));
  const rel = (i) => i - m.v.length; // 全頂点を書いた後なので、-12 .. -1
  const hexTop = [6, 7, 8, 9, 10, 11].map(rel).join(' ');
  const hexBottom = [5, 4, 3, 2, 1, 0].map(rel).join(' ');
  lines.push('o lplate', 'g caps', `f ${hexBottom}`, `f ${hexTop}`, 'g walls');
  for (let i = 0; i < 6; i++) {
    const j = (i + 1) % 6;
    lines.push(`f ${[i, j, j + 6, i + 6].map(rel).join(' ')}`);
  }
  return lines.join('\n') + '\n';
})();

const OBJ_TWO = (() => {
  // 2 つの `o`（箱 10 と箱 5、離れている）。1 つめは三角形、2 つめは四角形。どちらも、その時点までの頂点に対する負の添字。
  const a = box(0, 0, 0, 10, 10, 10);
  const b = box(30, 0, 0, 35, 5, 5);
  const lines = ['# two objects'];
  lines.push('o first', 'g a');
  for (const p of a.v) lines.push(`v ${p.join(' ')}`);
  for (const t of a.f) lines.push(`f ${t.map((i) => i - 8).join(' ')}`);
  lines.push('o second', 'g b');
  for (const p of b.v) lines.push(`v ${p.join(' ')}`);
  for (const q of [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]) lines.push(`f ${q.map((i) => i - 8).join(' ')}`);
  return lines.join('\n'); // 最後の行に改行なし
})();

const glbNodesBox = (() => {
  // 局所の箱 2 (x) × 1 (y) × 3 (z)。子 = 拡大 [5,10,10]、親 = 回転（Y 軸まわりに 90 度）＋平行移動 [100,5,0]。
  const s = Math.SQRT1_2;
  const { json, bin } = gltfOf([box(0, 0, 0, 2, 1, 3)], [
    { name: 'root', translation: [100, 5, 0], rotation: [0, s, 0, s], children: [1] },
    { name: 'body', scale: [5, 10, 10], mesh: 0 },
  ], { sceneNodes: [0] });
  return glb(json, bin);
})();

/** 添字なしの箱（面ごとに 3 頂点、36 頂点）。メートル。x 0.02 × y（上）0.005 × z 0.01。法線も入れる（読み取りは使わない）。 */
const glbNonIndexed = (() => {
  const m = box(0, 0, 0, 0.02, 0.005, 0.01);
  const positions = m.f.flatMap((t) => t.flatMap((i) => m.v[i]));
  const normals = m.f.flatMap((t) => { const n = normal(m, t); return [...n, ...n, ...n]; });
  const points = m.f.flatMap((t) => t.map((i) => m.v[i]));
  const { bin, bufferViews } = packViews([{ bytes: f32(positions), target: 34962 }, { bytes: f32(normals), target: 34962 }]);
  return glb({
    asset: { version: '2.0', generator: 'intake-corpus' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'box', mesh: 0 }],
    meshes: [{ name: 'box', primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, mode: 4 }] }],
    accessors: [positionAccessor(0, points), { bufferView: 1, componentType: 5126, count: 36, type: 'VEC3' }],
    bufferViews,
    buffers: [{ byteLength: bin.length }],
  }, bin);
})();

const glbTwoMeshes = (() => {
  // 箱 10（16 ビット添字）と L 字の板（32 ビット添字、x へ +50）。局所の座標がそのまま glTF の座標（Y 上）。
  const { json, bin } = gltfOf([box(0, 0, 0, 10, 10, 10), lPlate()], [
    { name: 'cube', mesh: 0 },
    { name: 'plate', mesh: 1, translation: [50, 0, 0] },
  ], { indexType: [5123, 5125] });
  return glb(json, bin);
})();

const glbDraco = (() => {
  const { json, bin } = gltfOf([box(0, 0, 0, 1, 1, 1)], [{ mesh: 0 }]);
  json.extensionsUsed = ['KHR_draco_mesh_compression'];
  json.extensionsRequired = ['KHR_draco_mesh_compression'];
  json.meshes[0].primitives[0].extensions = { KHR_draco_mesh_compression: { bufferView: 1, attributes: { POSITION: 0 } } };
  return glb(json, bin);
})();

const glbIndexRange = (() => {
  const m = box(0, 0, 0, 1, 1, 1);
  m.f[5] = [0, 5, 8]; // 頂点は 0..7 しかない
  const { json, bin } = gltfOf([m], [{ mesh: 0 }]);
  return glb(json, bin);
})();

const glbNan = (() => {
  const m = box(0, 0, 0, 1, 1, 1);
  m.v[6] = [1, NaN, 1];
  const { json, bin } = gltfOf([m], [{ mesh: 0 }]);
  return glb(json, bin);
})();

const stlBoxBinary = binaryStl(box(-10, -5, 0, 10, 5, 5), {
  header: `solid exported by a made-up tool${' '.repeat(60)}`,
  attr: (k) => 0x8000 | (k * 257 + 1), // 色などに使われる属性バイト（読み取りは無視する）
});

const brokenBinary = (bytes, keep) => bytes.slice(0, keep);
const degenerateStl = (() => {
  // 閉じた箱 20 × 10 × 5 に、縮退した面を足す: 一直線上の 3 点の面が表裏 1 組（辺は対で閉じる）と、3 点とも同じ位置の面が 1 枚
  const m = box(0, 0, 0, 20, 10, 5);
  const b = m.v.length;
  m.v.push([30, 0, 0], [31, 0, 0], [32, 0, 0], [40, 0, 0], [40, 0, 0], [40, 0, 0]);
  m.f.push([b, b + 1, b + 2], [b, b + 2, b + 1], [b + 3, b + 4, b + 5]);
  return binaryStl(m, { header: 'degenerate facets', normals: 'zero' });
})();

/** ファイル名 → バイト列（Uint8Array）。 */
export function build() {
  const files = new Map();
  const put = (name, bytes) => files.set(name, bytes);
  const two = merge(box(0, 0, 0, 10, 10, 10), box(30, 0, 0, 35, 5, 5));
  const openBox = box(0, 0, 0, 10, 10, 10);
  openBox.f = openBox.f.filter((_, k) => k !== 2 && k !== 3); // 上面（面 2・3）を除く

  // --- 読めるもの
  put('ascii-box-crlf.stl', asciiStl(box(0, 0, 0, 20, 10, 5), { name: 'my box part v2', eol: '\r\n', number: exp3, indent: '\t' }));
  put('ascii-two-shells-bom.stl', asciiStl(two, { name: 'two', number: (x) => x.toFixed(6), normals: false, bom: true }));
  put('bin-box-solid-header.stl', stlBoxBinary);
  put('bin-lplate.stl', binaryStl(lPlate(), { header: '', normals: 'zero' }));
  put('bin-plate-hole.stl', binaryStl(holedPlate(), { header: 'Binary STL writer', attr: () => 1 }));
  put('bin-open-box.stl', binaryStl(openBox, { header: 'open top' }));
  put('bin-degenerate.stl', degenerateStl);
  put('box-yup-quads-vtvn.obj', enc(OBJ_BOX));
  put('lplate-hexagon-negative.obj', enc(OBJ_LPRISM));
  put('two-objects-negative.obj', enc(OBJ_TWO));
  put('nodes-box.glb', glbNodesBox);
  put('nonindexed-box.glb', glbNonIndexed);
  put('two-meshes-16-32bit.glb', glbTwoMeshes);

  // --- 拒否されるもの
  put('reject-ascii-nan.stl', enc('solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex nan 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n'));
  put('reject-ascii-truncated.stl', asciiStl(box(0, 0, 0, 1, 1, 1), { name: 'cut' }).slice(0, 700));
  put('reject-ascii-empty.stl', enc('solid empty\nendsolid empty\n'));
  const nanStl = binaryStl(box(0, 0, 0, 1, 1, 1), { header: 'nan' });
  new DataView(nanStl.buffer).setFloat32(84 + 12 + 4, NaN, true);
  put('reject-bin-nan.stl', nanStl);
  const infStl = binaryStl(box(0, 0, 0, 1, 1, 1), { header: 'inf' });
  new DataView(infStl.buffer).setFloat32(84 + 12, Infinity, true);
  put('reject-bin-infinity.stl', infStl);
  put('reject-bin-truncated.stl', brokenBinary(binaryStl(box(0, 0, 0, 1, 1, 1), { header: 'cut' }), 84 + 50 * 5 + 20));
  put('reject-bin-truncated-solid-header.stl', brokenBinary(stlBoxBinary, 84 + 50 * 5 + 20));
  put('reject-bin-zero-triangles.stl', binaryStl({ v: [], f: [] }, { header: 'nothing' }));
  put('reject-bin-trailing-bytes.stl', (() => {
    const base = binaryStl(box(0, 0, 0, 1, 1, 1), { header: 'padded' });
    const out = new Uint8Array(base.length + 2);
    out.set(base);
    return out;
  })());
  put('reject-obj-index-range.obj', enc('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 4\n'));
  put('reject-obj-negative-range.obj', enc('v 0 0 0\nv 1 0 0\nv 0 1 0\nf -4 -2 -1\n'));
  put('reject-obj-infinity.obj', enc('v 0 0 0\nv 1 Infinity 0\nv 0 1 0\nf 1 2 3\n'));
  put('reject-obj-truncated.obj', enc('v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 3 2\nf 1 2 4\nf 1 4'));
  put('reject-obj-no-faces.obj', enc('# vertices only\nv 0 0 0\nv 1 0 0\nv 0 1 0\n'));
  put('reject-glb-draco.glb', glbDraco);
  put('reject-glb-truncated.glb', brokenBinary(glbNodesBox, Math.floor(glbNodesBox.length * 0.7)));
  put('reject-glb-index-range.glb', glbIndexRange);
  put('reject-glb-nan.glb', glbNan);
  // --- 現状は拒否されるが、仕様は未決定のもの（読み取りが対応しているはずの書式のゆれと食い違うもの）
  put('undecided-obj-cr-comment.obj', enc('# CR-only line ends, written by an old tool\rv 0 0 0\rv 1 0 0\rv 0 1 0\rf 1 2 3\r'));
  put('undecided-ascii-trailing-nul.stl', concat(asciiStl(box(0, 0, 0, 1, 1, 1), { name: 'nul' }), new Uint8Array([0])));
  put('reject-unknown.ply', enc('ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n'));
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = dirname(fileURLToPath(import.meta.url));
  mkdirSync(dir, { recursive: true });
  const files = build();
  for (const [name, bytes] of files) writeFileSync(join(dir, name), bytes);
  console.log(`${files.size} files written to ${dir}`);
}
