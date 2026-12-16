// Phase 7C（画像→印刷用素体）の固定課題 3 つ（実用品・装飾品・非対称形状）と、それぞれを壊した変種。試験用のデータだけ。
// 自由造形の生成モデルの出力を模した「三角形メッシュのファイル（バイト列）」を、この式から決定論的に作る（バイナリは同梱しない）。
// 精密設計の形状エンジンの出力ではない: 単位の無い 1 前後の座標・Y 上の座標系・原点から離れた位置・表面の細かな凹凸（固定の種の乱数）
// など、生成モデルの出力に見られる癖を持たせ、不信入力の取り込み経路（読み取り → 検査 → 正規化）を通す。
// 乱数は固定の種（mulberry32）。時刻・外部のファイル・ネットワークは使わない。第三者の著作物は含まない。
// 製品のコード（shared/ server/ web/）は読まない: 書き出し（STL / OBJ / GLB）もここで独立に組み立てる（書き出しの誤りで入力が変わらないように）。

/** 固定の種の乱数（mulberry32）。0 以上 1 未満。 */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TAU = Math.PI * 2;

// ---------------------------------------------------------------- 形（Z 上・単位なし・面は外向き）

/**
 * ① 実用品: 角の丸い四角の小物入れ（上が開いた器。壁・底・縁に厚みのある閉じた立体）。
 * 断面（r, z）の輪郭を z 軸まわりに回し、半径を超楕円（n = 4）で角の丸い四角へ写す。輪郭は底の中心 → 外の底 → 底の角の丸み →
 * 外の壁 → 縁の半円 → 内の壁 → 内の底 → 内の底の中心。両端は軸上の 1 点（極）。表面に固定の種の細かな凹凸（壁の厚みの 1/40）を足す。
 * 寸法（単位なし）: 外の半径 R = 1、高さ H = 1.1、壁 T = 0.08、底 B = 0.1。外寸は 2 × 2 × 1.1（凹凸で ±0.002）。
 */
export const CUP = Object.freeze({ R: 1, H: 1.1, T: 0.08, B: 0.1, F: 0.15, AROUND: 96, NOISE: 0.002, SEED: 0x7c01 });
export function cupMesh() {
  const { R, H, T, B, F, AROUND, NOISE, SEED } = CUP;
  const profile = []; // [r, z]（軸上の 2 点を除く）
  const steps = (n, fn) => { for (let i = 1; i <= n; i++) profile.push(fn(i / n)); };
  steps(8, (s) => [(R - F) * s, 0]); // 外の底
  steps(8, (s) => [R - F + F * Math.sin((s * Math.PI) / 2), F - F * Math.cos((s * Math.PI) / 2)]); // 底の角の丸み
  steps(12, (s) => [R, F + (H - T / 2 - F) * s]); // 外の壁
  steps(8, (s) => [R - T / 2 + (T / 2) * Math.cos(s * Math.PI), H - T / 2 + (T / 2) * Math.sin(s * Math.PI)]); // 縁の半円
  steps(12, (s) => [R - T, H - T / 2 - (H - T / 2 - B) * s]); // 内の壁
  steps(7, (s) => [(R - T) * (1 - s), B]); // 内の底（最後の 1 点は軸の手前で止める）
  profile.pop(); // 最後は r = 0（軸上）になるので外して、極として足す
  const random = prng(SEED);
  const v = [[0, 0, -NOISE * random()]]; // 下の極（底の中心）
  const square = (theta) => {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    return [Math.sign(c) * Math.abs(c) ** 0.5, Math.sign(s) * Math.abs(s) ** 0.5];
  };
  for (const [r, z] of profile) {
    for (let i = 0; i < AROUND; i++) {
      const [ux, uy] = square((TAU * i) / AROUND);
      const jitter = 1 + (NOISE / R) * (random() - 0.5) * 2;
      // 外の底（z = 0）だけは、高さにも凹凸を足す（底が平らでない生成結果を模す。平坦化の対象）
      const dz = z === 0 ? -NOISE * random() : 0;
      v.push([r * ux * jitter, r * uy * jitter, z + dz]);
    }
  }
  v.push([0, 0, B]); // 上の極（内の底の中心）
  const top = v.length - 1;
  const ring = (j, i) => 1 + j * AROUND + (i % AROUND);
  const rings = profile.length;
  const f = [];
  for (let i = 0; i < AROUND; i++) {
    f.push([0, ring(0, i + 1), ring(0, i)]); // 下の極（下向き）
    for (let j = 0; j < rings - 1; j++) {
      f.push([ring(j, i), ring(j, i + 1), ring(j + 1, i + 1)], [ring(j, i), ring(j + 1, i + 1), ring(j + 1, i)]);
    }
    f.push([ring(rings - 1, i), ring(rings - 1, i + 1), top]); // 内の底の中心（上向き）
  }
  return { v, f };
}

/**
 * ② 装飾品: 波打つ輪の飾り（ねじれた波のあるトーラス。曲面だけでできた、穴が 1 つの閉じた立体）。
 * 中心の円の半径 1、管の半径 0.28 × (1 + 0.15 sin(9u + 2w))。管の半径の最大 0.322 < 1 なので、管どうしは交わらない（構成上）。
 * 外寸（単位なし）は約 2.64 × 2.64 × 0.64。
 */
export const WREATH = Object.freeze({ R: 1, TUBE: 0.28, WAVE: 0.15, U: 144, W: 40 });
const wreathTube = (u, w) => WREATH.TUBE * (1 + WREATH.WAVE * Math.sin(9 * u + 2 * w));
export function wreathMesh() {
  const { R, U, W } = WREATH;
  const v = [];
  for (let i = 0; i < U; i++) {
    const u = (TAU * i) / U;
    for (let j = 0; j < W; j++) {
      const w = (TAU * j) / W;
      const r = wreathTube(u, w);
      const d = R + r * Math.cos(w);
      v.push([d * Math.cos(u), d * Math.sin(u), r * Math.sin(w)]);
    }
  }
  const at = (i, j) => (i % U) * W + (j % W);
  const f = [];
  for (let i = 0; i < U; i++) {
    for (let j = 0; j < W; j++) {
      f.push([at(i, j), at(i + 1, j), at(i + 1, j + 1)], [at(i, j), at(i + 1, j + 1), at(i, j + 1)]);
    }
  }
  return { v, f };
}

/** UV 球（閉じていて外向き）。center・radius は単位なし。 */
export function sphereMesh(center, radius, around = 24, stacks = 12) {
  const v = [[center[0], center[1], center[2] - radius]];
  for (let j = 1; j < stacks; j++) {
    const phi = Math.PI * (1 - j / stacks);
    for (let i = 0; i < around; i++) {
      const theta = (TAU * i) / around;
      v.push([center[0] + radius * Math.sin(phi) * Math.cos(theta), center[1] + radius * Math.sin(phi) * Math.sin(theta), center[2] + radius * Math.cos(phi)]);
    }
  }
  v.push([center[0], center[1], center[2] + radius]);
  const top = v.length - 1;
  const ring = (j, i) => 1 + (j - 1) * around + (i % around);
  const f = [];
  for (let i = 0; i < around; i++) {
    f.push([0, ring(1, i + 1), ring(1, i)]);
    for (let j = 1; j < stacks - 1; j++) f.push([ring(j, i), ring(j, i + 1), ring(j + 1, i + 1)], [ring(j, i), ring(j + 1, i + 1), ring(j + 1, i)]);
    f.push([ring(stacks - 1, i), ring(stacks - 1, i + 1), top]);
  }
  return { v, f };
}

/**
 * ③ 非対称形状: 傾いてねじれた、断面のいびつな柱（どの面についても鏡映・回転で重ならない形）。
 * 高さ方向に LAYERS 枚の断面を重ね、断面は層ごとの中心から見た星形（どの向きにも 1 回だけ輪郭と交わる）。中心は x に 2 次で傾き、
 * y にふくらみ、断面は全体で 0.9 rad ねじれる。上下は中心からの扇形の蓋。座標は原点から離れた位置（OFFSET）に置く（生成結果の癖）。
 * 断面の凹凸は角度ごとに固定の種の乱数で決め、全層で共有する（層の間で輪郭がばらばらに動かない）。
 */
export const LEAN = Object.freeze({ LAYERS: 48, AROUND: 72, HEIGHT: 2, OFFSET: [12.5, -7.25, 3.3], SEED: 0x7c03 });
export function leanMesh() {
  const { LAYERS, AROUND, HEIGHT, OFFSET, SEED } = LEAN;
  const random = prng(SEED);
  const bumps = Array.from({ length: AROUND }, () => 1 + 0.04 * (random() - 0.5));
  const v = [];
  const centre = (t) => [0.6 * t * t, 0.25 * Math.sin(Math.PI * t), HEIGHT * t];
  const base = (t) => 0.5 - 0.25 * t + 0.08 * Math.sin(Math.PI * 1.5 * t);
  for (let k = 0; k < LAYERS; k++) {
    const t = k / (LAYERS - 1);
    const c = centre(t);
    for (let i = 0; i < AROUND; i++) {
      const theta = (TAU * i) / AROUND;
      const r = base(t) * bumps[i] * (1 + 0.25 * Math.sin(2 * theta + 0.7) + 0.12 * Math.cos(3 * theta - 1.1));
      const a = theta + 0.9 * t;
      v.push([OFFSET[0] + c[0] + r * Math.cos(a), OFFSET[1] + c[1] + r * Math.sin(a), OFFSET[2] + c[2]]);
    }
  }
  const low = v.length;
  v.push(centre(0).map((x, k) => x + OFFSET[k]));
  const high = v.length;
  v.push(centre(1).map((x, k) => x + OFFSET[k]));
  const at = (k, i) => k * AROUND + (i % AROUND);
  const f = [];
  for (let i = 0; i < AROUND; i++) {
    f.push([low, at(0, i + 1), at(0, i)]);
    for (let k = 0; k < LAYERS - 1; k++) f.push([at(k, i), at(k, i + 1), at(k + 1, i + 1)], [at(k, i), at(k + 1, i + 1), at(k + 1, i)]);
    f.push([high, at(LAYERS - 1, i), at(LAYERS - 1, i + 1)]);
  }
  return { v, f };
}

export const joinMeshes = (a, b) => ({ v: [...a.v, ...b.v], f: [...a.f, ...b.f.map((t) => t.map((i) => i + a.v.length))] });

// ---------------------------------------------------------------- ファイル（製品の書き出しとは独立に組み立てる）

/** バイナリ STL（法線は 0、属性バイトは 0）。座標は float32。 */
export function binaryStl(mesh) {
  const out = new DataView(new ArrayBuffer(84 + 50 * mesh.f.length));
  const header = 'fixed-task-7c synthetic';
  for (let i = 0; i < header.length; i++) out.setUint8(i, header.charCodeAt(i));
  out.setUint32(80, mesh.f.length, true);
  let at = 84;
  for (const t of mesh.f) {
    at += 12; // 法線（0）
    for (const i of t) for (const x of mesh.v[i]) { out.setFloat32(at, x, true); at += 4; }
    at += 2;
  }
  return new Uint8Array(out.buffer);
}

/** OBJ（三角形だけ。座標は 9 桁の固定小数）。 */
export function objText(mesh) {
  const lines = ['# fixed-task-7c synthetic', 'o lean'];
  for (const p of mesh.v) lines.push(`v ${p.map((x) => x.toFixed(9)).join(' ')}`);
  for (const t of mesh.f) lines.push(`f ${t.map((i) => i + 1).join(' ')}`);
  return new TextEncoder().encode(`${lines.join('\n')}\n`);
}

/**
 * GLB（glTF 2.0、Y 上。単位は書かれた数値のまま）。アプリの Z 上の点 (x, y, z) を、glTF の (x, z, -y) として書く
 * （読み取りは glTF の (x, y, z) をアプリの (x, -z, y) へ直す）。添字は 32 ビット、座標は float32。
 */
export function glbBytes(mesh) {
  const n = mesh.v.length;
  const positions = new Float32Array(3 * n);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  mesh.v.forEach(([x, y, z], i) => {
    const p = [Math.fround(x), Math.fround(z), Math.fround(-y)];
    positions.set(p, 3 * i);
    for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[k]); max[k] = Math.max(max[k], p[k]); }
  });
  const indices = new Uint32Array(mesh.f.flat());
  const json = {
    asset: { version: '2.0', generator: 'fixed-task-7c synthetic' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: n, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5125, count: indices.length, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
    ],
    buffers: [{ byteLength: positions.byteLength + indices.byteLength }],
  };
  let text = JSON.stringify(json);
  while (text.length % 4) text += ' ';
  const jsonBytes = new TextEncoder().encode(text);
  const binLength = positions.byteLength + indices.byteLength;
  const total = 12 + 8 + jsonBytes.length + 8 + binLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonBytes.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  let at = 20 + jsonBytes.length;
  view.setUint32(at, binLength, true);
  view.setUint32(at + 4, 0x004e4942, true);
  at += 8;
  out.set(new Uint8Array(positions.buffer), at);
  out.set(new Uint8Array(indices.buffer), at + positions.byteLength);
  return out;
}

/** Y 上で書き出す道具の座標（アプリの (x, y, z) → ファイルの (x, z, -y)）。STL / OBJ 用（GLB は glbBytes が行う）。 */
export const toYUp = (mesh) => ({ v: mesh.v.map(([x, y, z]) => [x, z, -y]), f: mesh.f });

// ---------------------------------------------------------------- 固定課題

/**
 * 3 つの固定課題。bytes() は生成結果を模したファイル、operations は実装済みの決定論的な加工（validateOperations に通す前の形）。
 * shape() は Z 上・単位なしの真の形（試験が独立に期待値を計算するため）。
 */
export const TASKS = Object.freeze([
  {
    id: 'utility',
    label: '① 実用品: 角の丸い四角の小物入れ（バイナリ STL・Y 上）',
    format: 'stl',
    shape: cupMesh,
    bytes: () => binaryStl(toYUp(cupMesh())),
    // Y 上を Z 上へ → 最も長い向きを 80mm → 底を 0.6mm 平らに → 底の中心に直径 5mm の水抜き穴
    operations: [{ op: 'orient', up: '+y' }, { op: 'scale', axis: 'longest', to: 80 }, { op: 'flatten', depth: 0.6 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }],
  },
  {
    id: 'ornament',
    label: '② 装飾品: 波打つ輪の飾り（GLB・Y 上・曲面のみ）',
    format: 'glb',
    shape: wreathMesh,
    bytes: () => glbBytes(wreathMesh()),
    // x を 120mm → 高さだけ 1.5 倍 → 底を 1mm 平らに
    operations: [{ op: 'scale', axis: 'x', to: 120 }, { op: 'stretch', factors: [1, 1, 1.5] }, { op: 'flatten', depth: 1 }],
  },
  {
    id: 'asymmetric',
    label: '③ 非対称形状: 傾いてねじれた、断面のいびつな柱（OBJ・原点から離れた位置）',
    format: 'obj',
    shape: leanMesh,
    bytes: () => objText(leanMesh()),
    // 高さを 100mm → 底を 0.4mm 平らに
    operations: [{ op: 'scale', axis: 'z', to: 100 }, { op: 'flatten', depth: 0.4 }],
  },
]);

/**
 * 課題ごとに 1 つずつ壊した変種（既存の検査で見つけられるもの）。
 *   utility: 縁の一部の面が欠けた（開いた面）。
 *   ornament: 飾りの玉が輪の管に半分めり込んだ（別々の閉じた塊が交わる = 自己交差）。
 *   asymmetric: 形は正しいが、大きさを造形範囲（X2D 256 × 256 × 260 mm）より大きく指定した（造形範囲の超過）。
 * expect は、関門が拒む理由（blocking の id）。
 */
export const BROKEN = Object.freeze([
  {
    id: 'utility-open',
    task: 'utility',
    // 縁の半円の帯（外の壁の上端 → 縁）から、隣り合う 6 枚の面を抜く（ファイルの面の並びのうち、決まった位置）
    bytes: () => {
      const mesh = cupMesh();
      const { AROUND } = CUP;
      const perColumn = 2 * (8 + 8 + 12 + 8 + 12 + 6 - 1) + 2; // 1 列（角度 1 つ）あたりの面: 帯 (輪の数 - 1) × 2 + 極の 2 枚
      const rimBand = 2 * (8 + 8 + 12 + 2); // 列の中で、縁の半円の帯が始まる位置（極の 1 枚 + 帯の面）
      const drop = new Set();
      for (let c = 0; c < 3; c++) for (let k = 0; k < 2; k++) drop.add(c * perColumn + 1 + rimBand + k);
      if (drop.size !== 6 || Math.max(...drop) >= AROUND * perColumn) throw new Error('抜く面の位置が不正です');
      return binaryStl(toYUp({ v: mesh.v, f: mesh.f.filter((_, i) => !drop.has(i)) }));
    },
    dropped: 6,
    operations: [{ op: 'orient', up: '+y' }, { op: 'scale', axis: 'longest', to: 80 }],
    expect: ['open'],
  },
  {
    id: 'ornament-bead',
    task: 'ornament',
    // 管の上端（u = 0、w = π/2 の点）を中心にした半径 0.12 の玉。半分が管の中に入る
    bytes: () => {
      const top = [WREATH.R, 0, wreathTube(0, Math.PI / 2)];
      return glbBytes(joinMeshes(wreathMesh(), sphereMesh(top, 0.12)));
    },
    operations: [{ op: 'scale', axis: 'x', to: 120 }, { op: 'stretch', factors: [1, 1, 1.5] }],
    expect: ['self_intersection'],
  },
  {
    id: 'asymmetric-oversize',
    task: 'asymmetric',
    bytes: () => objText(leanMesh()),
    operations: [{ op: 'scale', axis: 'z', to: 300 }],
    expect: ['build'],
  },
]);
