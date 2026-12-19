// Phase 6.5（外部メッシュの取込）の固定回帰用の合成メッシュ: スマホスタンド相当の形（底板 + 傾いた背板 + 受けの縁）と、壊した変種。試験用のデータだけ。
// 形は側面の輪郭（多角形）を X 方向に押し出した角柱で、頂点はすべて 2 進で割り切れる値（整数・0.25 の倍数）にしてある。
// float32（バイナリ STL・GLB）・9 桁の固定小数（OBJ）・10 進の文字（ASCII STL）のどれで書いても、同じ値に戻る（形式ごとの丸めの差を持ち込まない）。
// 単位は書かない。座標は単位なしの数（試験が、読み取った外寸・体積と比べる）。
// 書き出しの部品（binaryStl・objText・glbBytes・toYUp・joinMeshes）は fixed-tasks-7c.fixture.js のものをそのまま使う。
// 製品のコード（shared/ server/ web/）は読まない（試験の独立性のため。多角形の分割もここで独立に書く）。

import { binaryStl, glbBytes, joinMeshes, objText, toYUp } from './fixed-tasks-7c.fixture.js';

export { binaryStl, glbBytes, joinMeshes, objText, toYUp };

// ---------------------------------------------------------------- 形の式

/**
 * 側面の輪郭（y, z）。反時計回り（y が右、z が上）。
 *   A(0,0) → B(12,0): 底板の下の面（接地面）。奥行き 12
 *   B → C(18,24): 背板の外側（後ろへ傾く。y = 12 + z/4）
 *   C → D(16,24): 背板の上端（水平の厚み 2）
 *   D → E(10.5,2): 背板の内側（スマホをもたせる面。y = 10 + z/4）
 *   E → F(2,2): 底板の上の面（スマホを置く面）
 *   F → G(2,4) → H(0,4) → A: 手前の受けの縁（高さ 4、奥行き 2）
 * 押し出しの幅（x）は STAND.width（x は -4〜4）。外寸は x 8 × y 18 × z 24。
 */
export const PROFILE = Object.freeze([[0, 0], [12, 0], [18, 24], [16, 24], [10.5, 2], [2, 2], [2, 4], [0, 4]]);
export const STAND = Object.freeze({ half: 4, width: 8 });

/** 輪郭の多角形（反時計回り）を、耳切り法で三角形に分ける（輪郭の番号の組。向きは輪郭と同じ）。この試験の中だけの独立した実装。 */
export function earClip(poly) {
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const inside = (p, a, b, c) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
  const rest = poly.map((_, i) => i);
  const out = [];
  while (rest.length > 3) {
    let clipped = false;
    for (let k = 0; k < rest.length; k++) {
      const [i, j, l] = [rest[(k + rest.length - 1) % rest.length], rest[k], rest[(k + 1) % rest.length]];
      if (!(cross(poly[i], poly[j], poly[l]) > 0)) continue; // 凹の角は耳にならない
      if (rest.some((m) => m !== i && m !== j && m !== l && inside(poly[m], poly[i], poly[j], poly[l]))) continue;
      out.push([i, j, l]);
      rest.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) throw new Error('輪郭を三角形に分けられません（輪郭が自己交差している可能性があります）');
  }
  out.push([rest[0], rest[1], rest[2]]);
  return out;
}

/**
 * 輪郭（y, z）を x の [x0, x1] へ押し出した閉じた殻（面は外向き）。頂点は 前の面 n 個 → 後ろの面 n 個。
 * 面の数は 4n − 4（蓋 2 × (n − 2) + 側面 2 × n）、頂点は 2n、オイラー標数は 2。
 */
export function prism(profile, x0 = -STAND.half, x1 = STAND.half) {
  const n = profile.length;
  const v = [...profile.map(([y, z]) => [x0, y, z]), ...profile.map(([y, z]) => [x1, y, z])];
  const f = [];
  for (const [a, b, c] of earClip(profile)) {
    f.push([n + a, n + b, n + c]); // x1 の蓋（外向きは +x。輪郭の反時計回りのまま）
    f.push([c, b, a]); // x0 の蓋（外向きは -x）
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    f.push([i, j, n + j], [i, n + j, n + i]); // 側面（輪郭の進行方向の右が外）
  }
  return { v, f };
}

/** スタンド本体: 閉じた 1 つの殻。 */
export const standMesh = () => prism(PROFILE);

// ---------------------------------------------------------------- ファイル（Z 上の座標のまま。GLB だけ Y 上で書く）

/** ASCII STL。座標は 10 進の文字（2 進で割り切れる値なので、そのまま同じ値に戻る）。法線は面の向きから計算する。 */
export function asciiStlText(mesh, { name = 'stand', eol = '\n' } = {}) {
  const lines = [`solid ${name}`];
  for (const t of mesh.f) {
    const [a, b, c] = t.map((i) => mesh.v[i]);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const length = Math.hypot(...n) || 1;
    lines.push(`  facet normal ${n.map((x) => (x / length).toPrecision(9)).join(' ')}`, '    outer loop');
    for (const p of [a, b, c]) lines.push(`      vertex ${p.map((x) => String(x + 0)).join(' ')}`);
    lines.push('    endloop', '  endfacet');
  }
  lines.push(`endsolid ${name}`);
  return new TextEncoder().encode(`${lines.join(eol)}${eol}`);
}

/** 4 つの形式のファイル（同じ形・単位なし）。 */
export const FORMATS = Object.freeze([
  { id: 'stl-binary', label: 'バイナリ STL', format: 'stl', bytes: (mesh = standMesh()) => binaryStl(mesh) },
  { id: 'stl-ascii', label: 'ASCII STL', format: 'stl', bytes: (mesh = standMesh()) => asciiStlText(mesh) },
  { id: 'obj', label: 'OBJ', format: 'obj', bytes: (mesh = standMesh()) => objText(mesh) },
  { id: 'glb', label: 'GLB（Y 上）', format: 'glb', bytes: (mesh = standMesh()) => glbBytes(mesh) }, // glbBytes が Z 上 → Y 上へ書く
]);

// ---------------------------------------------------------------- 壊した変種（Z 上の座標。バイナリ STL で書く）

/** 底板（手前の受けの縁つき）だけの輪郭。 */
const PLATE = [[0, 0], [12, 0], [12, 2], [2, 2], [2, 4], [0, 4]];
/** 傾いた支え（平行四辺形。y = 下の y + z/4）。下の高さ z0 から上の高さ 24 まで。幅は x の ±3（底板より狭く、面が底板の面と同じ平面に載らない）。 */
const support = (y0, z0) => [[y0, z0], [y0 + 2, z0], [y0 + 2 + (24 - z0) / 4, 24], [y0 + (24 - z0) / 4, 24]];

/** 支えが板から離れている: 底板（殻 1）と、y 方向に隙間 1 を空けた支え（殻 2）。どちらも閉じていて、交わらない。 */
export const detachedMesh = () => joinMeshes(prism(PLATE), prism(support(13, 0), -3, 3));
/** 支えが板に食い込む: 支えの下端（z = 1）が底板（z 0〜2）の中にあり、支えの側面が底板の上面（z = 2）を突き抜ける。殻 2 つが交わる。 */
export const embeddedMesh = () => joinMeshes(prism(PLATE), prism(support(9, 1), -3, 3));
/** 板が 1 面欠けている: スタンドの底の面（z = 0 の四角）の三角形 1 枚を抜く。抜いた三角形の 3 辺が開く。 */
export function openMesh() {
  const mesh = standMesh();
  const at = mesh.f.findIndex((t) => t.every((i) => mesh.v[i][2] === 0));
  if (at < 0) throw new Error('底の面が見つかりません');
  return { v: mesh.v, f: mesh.f.filter((_, i) => i !== at) };
}

export const BROKEN = Object.freeze([
  { id: 'detached', label: '支えが板から離れている（殻 2 つ）', bytes: () => binaryStl(detachedMesh()) },
  { id: 'open', label: '板が 1 面欠けている（開いた形）', bytes: () => binaryStl(openMesh()) },
  { id: 'embedded', label: '支えが板に食い込む（自己交差）', bytes: () => binaryStl(embeddedMesh()) },
]);

// ---------------------------------------------------------------- 細分化（表示上限と取込上限の間の大きさにするため）

/** 全三角形を 4 つに分ける（辺の中点。同じ辺は 1 つの中点を共有するので、閉じたまま・向きもそのまま）。 */
export function subdivide4(mesh) {
  const v = mesh.v.map((p) => [...p]);
  const mids = new Map();
  const mid = (a, b) => {
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    let i = mids.get(key);
    if (i === undefined) {
      const [lo, hi] = a < b ? [a, b] : [b, a];
      i = v.length;
      v.push(v[lo].map((x, k) => (x + v[hi][k]) / 2));
      mids.set(key, i);
    }
    return i;
  };
  const f = [];
  for (const [a, b, c] of mesh.f) {
    const [ab, bc, ca] = [mid(a, b), mid(b, c), mid(c, a)];
    f.push([a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]);
  }
  return { v, f };
}

/** 先頭から count 枚（既定は全部）の三角形を、重心を足して 3 つに分ける（面の内側に点を足すだけで T 字の継ぎ目ができないので、閉じたまま）。 */
export function splitCentroid(mesh, count = Infinity) {
  const v = mesh.v.map((p) => [...p]);
  const f = [];
  for (const [at, [a, b, c]] of mesh.f.entries()) {
    if (at >= count) { f.push([a, b, c]); continue; }
    const g = v.length;
    v.push([0, 1, 2].map((k) => (mesh.v[a][k] + mesh.v[b][k] + mesh.v[c][k]) / 3));
    f.push([a, b, g], [b, c, g], [c, a, g]);
  }
  return { v, f };
}

/** 面の数 28 × 4^levels（centroid 枚の三角形はさらに 3 つに分けるので +2 枚ずつ）。 */
export function finerStand({ levels, centroid = 0 }) {
  let mesh = standMesh();
  for (let i = 0; i < levels; i++) mesh = subdivide4(mesh);
  return centroid ? splitCentroid(mesh, centroid) : mesh;
}
