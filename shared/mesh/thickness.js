// 三角形メッシュの局所の肉厚の推定（サンプルした点での推定。肉厚の保証ではない）。決定論的で、Node の API を使わない
// （ブラウザとサーバーで共用）。設計メモは docs/phase7c-thickness.md。
// 配線: まだどこにもつないでいない（検査レポート・書き出しの関門・画面・サーバーのどれからも呼ばれない）。
//
// 定義（この関数が返す「肉厚」）: 面の重心から、その面の内向きの法線の向き（外向きの法線の逆）へ半直線を飛ばし、最初に当たった
// 別の面までの距離。閉じた・面の向きのそろった（外向き）形では、半直線は材料の中を進み、最初に当たる面で外へ出る。その距離を
// 「その点での、法線方向の材料の厚み」とする（ray 法。Shape Diameter Function の 1 本だけ版）。
//   - 面積ゼロの面（同じ頂点を 2 度使う面、外積の長さが DEGENERATE_CROSS 未満の面。checkMesh と同じ基準）は、サンプルにも
//     当たる相手にもせず degenerate に数える（向きが無いので内向きが定まらない）。
//   - 当たらない半直線（開いた形の穴から抜ける、数値の縁をすり抜ける）は misses に数え、肉厚に入れない。
//   - 最初に当たった面が半直線と同じ向きを向いていない（当たった面の外向きの法線と半直線の向きの内積 ≤ 0）ときは、
//     材料から外へ出る面ではなく外から入る面に当たっている（面の向きの不一致・内部の面・自己交差・重なった面）ので、
//     backfacing に数え、肉厚に入れない。
//   - 斜めの当たりの扱い: 当たった面の外向きの法線と半直線の向きのなす角が maxAngle（既定 60°）を超える当たりは oblique に数え、
//     肉厚に入れない（その先の面も探さない。当たった面で材料の外へ出ているので、その先は厚みではない）。
//     理由: 壁は、向かい合う 2 つの面（法線がほぼ逆向き）で挟まれた部分。内角 θ（材料の側で測った 2 つの面のなす角）で接する
//     2 つの面では、一方の面から内向きに飛ばした半直線と、もう一方の面の外向きの法線のなす角が θ になり、角の近くの点からの
//     距離は「角までの距離 × tan θ」で 0 に近づく（θ < 90° のときだけ当たる）。
//     θ が大きい（鈍い）角では、この短い距離は壁の薄さではなく角そのものなので数えない（偽陽性を減らす）。θ ≤ maxAngle の鋭い角
//     （刃のように細くなる部分）は、向かい合う面が細い板をなしているとみなして数える（細い刃先・尖った先端の近くは thin に出る）。
//     副作用（偽陰性）: 向かい合う面が maxAngle より大きく傾いた壁（傾きの大きい模様・リブで外面が内面に対して大きく傾く壁）は
//     oblique になり、厚みとして数えない。oblique が多い形では、測れた範囲が狭いことを呼び出し側が示す。
//     頂点を共有する面（隣の面）への当たりは除外しない: 除外は分割の細かさに依存し（粗い形では刃先の全体を見逃し、細かい形では
//     2 つ目以降の輪で同じ短い距離が出る）、角の扱いは上の角度の基準で決まるため。自分自身の面だけは当たる相手から外す。
//
// これは「サンプルした点での推定」であり、肉厚の保証ではない:
//   - サンプルは面の重心だけ。サンプルの間（大きな面の縁、角の近く、細かい面の間）の薄い箇所は見逃す。min は「見た点の最小」。
//   - 半直線は 1 本で、法線方向の厚み。曲面では過大・過小がある（曲がった壁の厚みは、法線が傾くぶん少し長く出ることがある）。
//     平らな面に垂直な方向より薄い向き（斜めの最短距離）は測らない。
//   - 内部に空洞・内部の面・自己交差・重なった面がある形では、「最初に当たる面」が意味を変える（backfacing に出ることが多いが、
//     いつもではない）。前提（閉じていて、向きがそろっていて、自己交差が無い）を確かめるのは呼び出し側（checkMesh・selfIntersections）。
//   - 統計（min・p05・median・max）はサンプルの数で数える（面積で重みをつけない）。細かく分けた所が多く数えられる。
//
// 単位: 座標を mm とみなして、そのまま距離を返す（threshold も mm）。大きさが決まった後（外部メッシュでは scale を決めた後）に呼ぶ前提。
// 単位の確定していない形（取り込んだだけの外部メッシュ）に対して呼んだ結果を mm として表示してはいけない。
//
// サンプルの選び方と順序: 面積ゼロでない面ごとに、その面の 3 頂点の座標（頂点を座標の辞書順に並べ直したもの）から 32 ビットの
// 値を作り、その値の小さい順に並べる（同じ値なら座標の辞書順、それも同じ（同じ座標の面が重なっている）なら面の番号順）。
// この順に maxSamples 個までを調べる。面の並びの順序・頂点の番号の付け替え・面の中の頂点の巡回によらず、同じ面が同じ順に選ばれる。
// 平行移動・回転では座標が変わるので、間引くとき（面の数 > maxSamples）は選ばれる面が変わる（統計は近い値になるが同じではない）。
// 間引かないときは全部の面を調べるので、統計は平行移動・回転によらない（数値の丸めの範囲で）。値の順序は空間的にばらばらなので、
// 上限で打ち切ったときも、調べた点は形全体に散らばる。
//
// 計算量: 時計ではなく数える量で上限を置く（結果は回数で決まり、決定論的）。木の節を 1 つ調べるのを 1、三角形と半直線の
// 交差を 1 回調べるのを THICKNESS_TEST_WEIGHT と数え、合計が workLimit を超えたら打ち切る（その半直線は数えない）。
// 打ち切ったら status は 'limited'（'measured' にしない。統計は「調べた範囲」のもの）。どこで打ち切るかは木の形に依存し、
// 木の形は面の並びの順序にわずかに依存しうる（同じ入力・同じ上限なら同じ結果）。
//
// 入力: 面の番号と座標は最初に 1 度だけ読んで内部の TypedArray へ写し、以降は写したものだけを使う（intersect.js と同じ流儀）。
// 大きさは読み取りの上限（MESH_LIMITS）にそろえた THICKNESS_MAX_TRIANGLES / THICKNESS_MAX_VERTICES まで（超えたら invalid の 'size'）。
// 座標の絶対値は MESH_LIMITS.maxAbs まで（超えたら invalid の 'coordinate'。外積が無限大になって判定が壊れるのを防ぐ）。
// 読む途中で getter・Proxy が例外を投げたら invalid の 'read'（例外は外へ出さない）。入力は書き換えない。

import { DEFAULT_PRINTER } from '../quality.js';
import { DEGENERATE_CROSS } from './check.js';
import { boxTree } from './contact.js';
import { MESH_LIMITS } from './formats.js';

/** 入力の大きさの上限（intersect.js と同じ考え方: 面は読み取りの上限、頂点はその 3 倍）。 */
export const THICKNESS_MAX_TRIANGLES = MESH_LIMITS.maxTriangles;
export const THICKNESS_MAX_VERTICES = 3 * MESH_LIMITS.maxTriangles;
/**
 * thin と数える厚さの既定値 (mm)。品質レポート（shared/quality.js の qualityReport）の設定肉厚の下限と同じ、ノズル 2 周分
 * （DEFAULT_PRINTER.nozzle × 2 = 0.8 mm）。プリンター・ノズルが変わるときは呼び出し側が threshold で渡す。
 */
export const THICKNESS_DEFAULT_THRESHOLD = 2 * DEFAULT_PRINTER.nozzle;
/** 当たった面の外向きの法線と半直線のなす角の上限の既定値（度）。これより斜めの当たりは oblique（上の説明）。 */
export const THICKNESS_MAX_ANGLE = 60;
/** 調べる面（半直線）の数の既定値。これより面が多い形は、上の順序で選んだ面だけを調べる。 */
export const THICKNESS_MAX_SAMPLES = 100_000;
/** 計算量の上限の既定値（数え方は上の説明）。実測は docs/phase7c-thickness.md。 */
export const THICKNESS_WORK_LIMIT = 24_000_000;
/** 三角形と半直線の交差 1 回の重み（木の節 1 つに対する時間の比のおおよそ）。 */
export const THICKNESS_TEST_WEIGHT = 2;
/** 結果に並べる thin の面の数の既定値（数は thinCount で全部数える）。 */
export const THICKNESS_MAX_THIN_FACES = 100;

/** この推定で確かめていないこと（結線するときにレポートの未検証へ載せる文言の案）。 */
export const THICKNESS_UNVERIFIED = Object.freeze([
  'サンプル（面の重心）の間の薄い箇所',
  '法線方向以外の向きの厚み（斜めの最短距離）',
  '曲面での過大・過小（半直線 1 本の近似）',
  '内部の空洞・内部の面・自己交差がある形での意味',
]);

// 交差の判定の許容（無次元）。重心が隣の三角形との辺の上に落ちる・半直線が辺や頂点を通るときに、どちらの面にも当たらずに
// すり抜けないよう、重心座標を少し広げて当たりとする（両方に当たったら近い方。同じ距離なら正面に近い方）。
const BARY_EPS = 1e-9;
// 半直線と面がほぼ平行（なす角の余弦の絶対値がこれ未満）なら当たらないとする（同じ平面の隣の面に距離 0 で当たらないため）。
const PARALLEL_COS = 1e-9;
// 出発点より後ろの当たりを、形の大きさのこの倍までは距離 0 として数える（表裏に重なった面＝厚み 0 の板を、丸めで逃さないため）。
const BEHIND = 1e-10;
// 木の箱を形の大きさのこの倍だけ広げる（幅 0 の箱の境目を、丸めで半直線がすり抜けないため）。
const PAD = 1e-9;

const invalid = (code, detail, base) => ({ ...base, status: 'invalid', reason: { code, ...detail } });
const isCount = (value) => typeof value === 'number' && (Number.isInteger(value) || value === Infinity) && value >= 0;

/** intersect.js の readMesh と同じ読み方（あちらは export されていないので、ここに持つ）に、座標の絶対値の上限を足したもの。 */
function readMesh(mesh) {
  if (mesh === null || typeof mesh !== 'object') return { code: 'shape' };
  const v = mesh.v;
  const f = mesh.f;
  if (!Array.isArray(v) || !Array.isArray(f)) return { code: 'shape' };
  const V = v.length;
  const N = f.length;
  // 長さを偽る Proxy（1.5・NaN など）で、確保した配列と読む回数が食い違わないようにする
  if (!Number.isSafeInteger(V) || !Number.isSafeInteger(N) || V < 0 || N < 0) return { code: 'shape' };
  if (N > THICKNESS_MAX_TRIANGLES || V > THICKNESS_MAX_VERTICES) return { code: 'size', N };
  const faces = new Int32Array(3 * N);
  const used = new Uint8Array(V);
  for (let i = 0; i < N; i++) {
    const t = f[i];
    if (!Array.isArray(t) || t.length !== 3) return { code: 'face', face: i, N };
    for (let j = 0; j < 3; j++) {
      const a = t[j];
      if (!Number.isInteger(a) || a < 0 || a >= V) return { code: 'index', face: i, N };
      faces[3 * i + j] = a;
      used[a] = 1;
    }
  }
  const P = new Float64Array(3 * V);
  for (let i = 0; i < V; i++) {
    if (!used[i]) continue;
    const p = v[i];
    if (!Array.isArray(p) || p.length !== 3) return { code: 'vertex', vertex: i, N };
    for (let k = 0; k < 3; k++) {
      const x = p[k];
      if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > MESH_LIMITS.maxAbs) return { code: 'coordinate', vertex: i, N };
      P[3 * i + k] = x + 0; // -0 を 0 にそろえる（サンプルの順序の値が -0 と 0 で変わらないように）
    }
  }
  return { V, N, faces, used, P };
}

/** 面の 3 頂点（P の位置 a, b, c）を座標の辞書順に並べた位置。 */
function canonical(P, a, b, c) {
  const less = (p, q) => P[p] !== P[q] ? P[p] < P[q] : P[p + 1] !== P[q + 1] ? P[p + 1] < P[q + 1] : P[p + 2] < P[q + 2];
  let x = a, y = b, z = c, s;
  if (less(y, x)) { s = x; x = y; y = s; }
  if (less(z, y)) { s = y; y = z; z = s; }
  if (less(y, x)) { s = x; x = y; y = s; }
  return [x, y, z];
}

/** 面の座標から作る 32 ビットの値（サンプルの順序に使う。乱数ではなく座標だけで決まる）。 */
function faceKey(P, a, b, c, view) {
  let h = 0x811c9dc5;
  for (const p of canonical(P, a, b, c)) {
    for (let k = 0; k < 3; k++) {
      view.setFloat64(0, P[p + k], true);
      for (const o of [0, 4]) {
        h = Math.imul(h ^ view.getUint32(o, true), 0x9e3779b1);
        h ^= h >>> 15;
      }
    }
  }
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** 2 つの面の座標の辞書順の比較（順序の値が同じだったときだけ使う）。 */
function compareFaces(P, F, m, n) {
  const A = canonical(P, 3 * F[3 * m], 3 * F[3 * m + 1], 3 * F[3 * m + 2]);
  const B = canonical(P, 3 * F[3 * n], 3 * F[3 * n + 1], 3 * F[3 * n + 2]);
  for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) if (P[A[j] + k] !== P[B[j] + k]) return P[A[j] + k] - P[B[j] + k];
  return 0;
}

/** 順位 q（0〜1）の値（並べた値の nearest-rank。補間しない）。 */
const rank = (sorted, q) => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];

/**
 * 局所の肉厚を、面の重心から内向きに飛ばした半直線で推定する（サンプルした点での推定。保証ではない。上の説明）。
 * @param {{v: number[][], f: number[][]}} mesh 頂点（座標 3 つ。mm とみなす）と面（頂点の番号 3 つ。外向き）
 * @param {{threshold?: number, maxAngle?: number, maxSamples?: number, workLimit?: number, maxThinFaces?: number}} [options]
 * @returns {{
 *   status: 'measured' | 'limited' | 'invalid', reason?: {code: string, face?: number, vertex?: number},
 *   estimate: true, method: 'centroid-ray',
 *   triangles: number, degenerate: number, tested: number,
 *   samples: number, measured: number, misses: number, oblique: number, backfacing: number,
 *   min: number | null, p05: number | null, median: number | null, max: number | null,
 *   threshold: number, thinCount: number, thinFaces: number[], thinTruncated: boolean,
 *   maxAngle: number, maxSamples: number, maxThinFaces: number, work: number, workLimit: number, limited: boolean, allMeasured: boolean,
 * }}
 *   **status が 'measured' で thinCount が 0 でも、「薄い所が無い」ではない。** status は計算量の上限で止まったかだけを表し、
 *   測れなかったサンプル（misses・oblique・backfacing）や間引き（samples < tested）を反映しない。面が裏返った形は measured 0・
 *   thinCount 0 で 'measured' になる。allMeasured = 上限で止まらず、間引かず、面積のある面すべてで厚みを数えられたとき true。
 *   結線するとき、allMeasured が false の結果を「薄い所なし」の根拠に使ってはいけない。true でも、見ているのは面の重心だけで、
 *   面が大きい形（CAD の書き出しなど）の薄い縁は見逃す（保証ではない）。前提（閉じている・向きがそろう）は checkMesh で先に確かめる。
 *   status: measured = 選んだ面をすべて調べた（間引いたかどうかは samples と tested で分かる）。limited = 計算量の上限で途中まで
 *   （統計は調べた範囲のもの。'measured' と同じに扱わない）。invalid = 入力が読めない（reason。例外は投げない）。reason.code は
 *   options / shape / size / face / index / vertex / coordinate / read / empty（面が無い）/ degenerate（面積のある面が無い）。
 *   tested は面積ゼロでない面の数、samples は飛ばし終えた半直線の数（= measured + misses + oblique + backfacing）。
 *   min・p05・median・max は measured のサンプルの距離（mm とみなす）の統計（サンプルの数で数える。p05・median は nearest-rank）。
 *   measured が 0 なら null。thinCount は距離が threshold 未満（等しいものは含めない）のサンプルの数、thinFaces はその面の
 *   mesh.f の番号（昇順、maxThinFaces 個まで。超えたら thinTruncated）。
 */
export function measureThickness(mesh, options = {}) {
  const base = {
    status: 'measured', estimate: true, method: 'centroid-ray',
    triangles: 0, degenerate: 0, tested: 0,
    samples: 0, measured: 0, misses: 0, oblique: 0, backfacing: 0,
    min: null, p05: null, median: null, max: null,
    threshold: THICKNESS_DEFAULT_THRESHOLD, thinCount: 0, thinFaces: [], thinTruncated: false,
    maxAngle: THICKNESS_MAX_ANGLE, maxSamples: THICKNESS_MAX_SAMPLES, maxThinFaces: THICKNESS_MAX_THIN_FACES,
    work: 0, workLimit: THICKNESS_WORK_LIMIT, limited: false, allMeasured: false,
  };
  // 入力（options と mesh）は、ここで 1 度だけ読む。getter・Proxy が例外を投げても外へ出さず invalid
  let read;
  try {
    if (options === null || typeof options !== 'object') return invalid('options', {}, base);
    const {
      threshold = THICKNESS_DEFAULT_THRESHOLD, maxAngle = THICKNESS_MAX_ANGLE, maxSamples = THICKNESS_MAX_SAMPLES,
      workLimit = THICKNESS_WORK_LIMIT, maxThinFaces = THICKNESS_MAX_THIN_FACES,
    } = options;
    const okThreshold = typeof threshold === 'number' && Number.isFinite(threshold) && threshold > 0;
    const okAngle = typeof maxAngle === 'number' && maxAngle > 0 && maxAngle <= 90;
    if (!okThreshold || !okAngle || !isCount(maxSamples) || maxSamples < 1 || !Number.isSafeInteger(workLimit) || workLimit < 0 || !isCount(maxThinFaces)) {
      return invalid('options', {}, base); // 不正な値は結果に写さない（base は既定値のまま）
    }
    // workLimit は有限の整数だけ（Infinity を許すと、壊れた入力で計算が終わらなくなる）
    Object.assign(base, { threshold, maxAngle, maxSamples, workLimit, maxThinFaces });
    read = readMesh(mesh);
  } catch {
    return invalid('read', {}, base);
  }
  if (read.N !== undefined) base.triangles = read.N;
  if (read.code) {
    const { code, N, ...detail } = read;
    return invalid(code, detail, base);
  }
  const { threshold, maxAngle, maxSamples, workLimit, maxThinFaces } = base;
  const { V, N, faces, used, P } = read;
  if (N === 0) return invalid('empty', {}, base);

  // 1. 面積ゼロの面を除いた面の一覧（mesh.f の番号の昇順）と、その単位法線（外向き）
  const ids = new Int32Array(N);
  const normal = new Float64Array(3 * N);
  let K = 0;
  for (let i = 0; i < N; i++) {
    const a = 3 * faces[3 * i], b = 3 * faces[3 * i + 1], c = 3 * faces[3 * i + 2];
    if (a === b || b === c || c === a) continue;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const wx = P[c] - P[a], wy = P[c + 1] - P[a + 1], wz = P[c + 2] - P[a + 2];
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const len = Math.hypot(nx, ny, nz);
    if (len < DEGENERATE_CROSS) continue;
    normal[3 * K] = nx / len;
    normal[3 * K + 1] = ny / len;
    normal[3 * K + 2] = nz / len;
    ids[K++] = i;
  }
  base.tested = K;
  base.degenerate = N - K;
  if (K === 0) return invalid('degenerate', {}, base);

  // 2. サンプルの順序（座標から作る値の小さい順。上の説明）。値と一覧の位置を 1 つの数にまとめて並べ、値が同じ組だけ座標で並べ直す
  const F = new Int32Array(3 * K);
  for (let m = 0; m < K; m++) for (let j = 0; j < 3; j++) F[3 * m + j] = faces[3 * ids[m] + j];
  const view = new DataView(new ArrayBuffer(8));
  const keyed = new Float64Array(K);
  const SHIFT = 2 ** 19; // 一覧の位置（< 40 万 < 2^19）を下の桁に入れる（32 + 19 ビット < 53 ビットで正確）
  for (let m = 0; m < K; m++) keyed[m] = faceKey(P, 3 * F[3 * m], 3 * F[3 * m + 1], 3 * F[3 * m + 2], view) * SHIFT + m;
  keyed.sort();
  const order = new Int32Array(K);
  for (let s = 0; s < K; s++) order[s] = keyed[s] % SHIFT;
  for (let s = 0; s < K;) {
    let e = s + 1;
    const key = Math.floor(keyed[s] / SHIFT);
    while (e < K && Math.floor(keyed[e] / SHIFT) === key) e++;
    if (e - s > 1) {
      const run = Array.from(order.subarray(s, e)).sort((m, n) => compareFaces(P, F, m, n) || m - n); // 一覧の位置の順 = 面の番号の順
      order.set(run, s);
    }
    s = e;
  }

  // 3. 座標は外接直方体の中心からの差（原点から離れた入力でも同じ丸め）
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < V; i++) {
    if (!used[i]) continue;
    for (let k = 0; k < 3; k++) {
      const x = P[3 * i + k];
      if (x < min[k]) min[k] = x;
      if (x > max[k]) max[k] = x;
    }
  }
  const mid = min.map((x, k) => (x + max[k]) / 2);
  const extent = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const X = P;
  for (let i = 0; i < V; i++) if (used[i]) for (let k = 0; k < 3; k++) X[3 * i + k] -= mid[k];
  const pad = PAD * extent;
  const behind = BEHIND * extent;

  // 4. 面の外接直方体の木
  const box = new Float64Array(6 * K);
  for (let m = 0; m < K; m++) {
    for (let k = 0; k < 3; k++) {
      const p = X[3 * F[3 * m] + k], q = X[3 * F[3 * m + 1] + k], s = X[3 * F[3 * m + 2] + k];
      box[6 * m + k] = Math.min(p, q, s) - pad;
      box[6 * m + 3 + k] = Math.max(p, q, s) + pad;
    }
  }
  const tree = boxTree(K, box);
  const TB = tree.box;

  // 5. サンプルごとに半直線を飛ばし、最初に当たる面を探す（近い子から。いまの最短より遠い箱は飛ばす）
  const cosMax = Math.cos((maxAngle * Math.PI) / 180);
  const values = [];
  const thin = [];
  const stack = new Int32Array(256);
  const entry = new Float64Array(256);
  let work = 0;
  let exhausted = false;
  let samples = 0, misses = 0, oblique = 0, backfacing = 0;
  const S = Math.min(K, maxSamples);
  for (let s = 0; s < S && !exhausted; s++) {
    const m = order[s];
    const a = 3 * F[3 * m], b = 3 * F[3 * m + 1], c = 3 * F[3 * m + 2];
    const ox = (X[a] + X[b] + X[c]) / 3, oy = (X[a + 1] + X[b + 1] + X[c + 1]) / 3, oz = (X[a + 2] + X[b + 2] + X[c + 2]) / 3;
    const dx = -normal[3 * m], dy = -normal[3 * m + 1], dz = -normal[3 * m + 2]; // 内向き
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
    let best = Infinity;
    let bestCos = -Infinity;
    let top = 0;
    stack[top] = 0;
    entry[top++] = 0;
    while (top > 0) {
      top -= 1;
      const id = stack[top];
      if (entry[top] > best) continue;
      if (++work > workLimit) { exhausted = true; break; }
      if (tree.left[id] >= 0) {
        // 子の箱に入る距離（当たらなければ Infinity）。近い方を後に積む（先に調べる）
        const l = tree.left[id], r = tree.right[id];
        const tl = enter(TB, 6 * l, ox, oy, oz, dx, dy, dz, ix, iy, iz, best);
        const tr = enter(TB, 6 * r, ox, oy, oz, dx, dy, dz, ix, iy, iz, best);
        if (tl <= tr) {
          if (tr !== Infinity) { stack[top] = r; entry[top++] = tr; }
          if (tl !== Infinity) { stack[top] = l; entry[top++] = tl; }
        } else {
          if (tl !== Infinity) { stack[top] = l; entry[top++] = tl; }
          stack[top] = r; entry[top++] = tr;
        }
        continue;
      }
      for (let q = tree.start[id]; q < tree.end[id]; q++) {
        const n = tree.order[q];
        if (n === m) continue; // 自分自身の面
        if ((work += THICKNESS_TEST_WEIGHT) > workLimit) { exhausted = true; break; }
        // 半直線と三角形の交差（Möller–Trumbore。重心座標を BARY_EPS だけ広げる）
        const A = 3 * F[3 * n], B = 3 * F[3 * n + 1], C = 3 * F[3 * n + 2];
        const cosHit = normal[3 * n] * dx + normal[3 * n + 1] * dy + normal[3 * n + 2] * dz;
        if (Math.abs(cosHit) < PARALLEL_COS) continue;
        const e1x = X[B] - X[A], e1y = X[B + 1] - X[A + 1], e1z = X[B + 2] - X[A + 2];
        const e2x = X[C] - X[A], e2y = X[C + 1] - X[A + 1], e2z = X[C + 2] - X[A + 2];
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (det === 0) continue;
        const inv = 1 / det;
        const sx = ox - X[A], sy = oy - X[A + 1], sz = oz - X[A + 2];
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < -BARY_EPS || u > 1 + BARY_EPS) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < -BARY_EPS || u + v > 1 + BARY_EPS) continue;
        let t = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (t < -behind) continue;
        if (!(t > 0)) t = 0; // -0 も 0 にそろえる
        if (t < best || (t === best && cosHit > bestCos)) {
          best = t;
          bestCos = cosHit;
        }
      }
      if (exhausted) break;
    }
    if (exhausted) break; // 途中の半直線は数えない
    samples += 1;
    if (best === Infinity) misses += 1;
    else if (bestCos <= 0) backfacing += 1;
    else if (bestCos < cosMax) oblique += 1;
    else {
      values.push(best);
      if (best < threshold) thin.push(ids[m]);
    }
  }
  values.sort((p, q) => p - q);
  thin.sort((p, q) => p - q);
  const measured = values.length;
  return {
    ...base,
    status: exhausted ? 'limited' : 'measured',
    samples, measured, misses, oblique, backfacing,
    min: measured ? values[0] : null,
    p05: measured ? rank(values, 0.05) : null,
    median: measured ? rank(values, 0.5) : null,
    max: measured ? values[measured - 1] : null,
    thinCount: thin.length,
    thinFaces: thin.slice(0, maxThinFaces),
    thinTruncated: thin.length > maxThinFaces,
    work: Math.min(work, workLimit),
    limited: exhausted,
    allMeasured: !exhausted && measured > 0 && measured === samples && samples === base.tested,
  };
}

/**
 * 半直線（出発点 o、向き d、逆数 i）が箱（B の位置 o6 から 6 個）に入る距離。当たらない・best より遠いなら Infinity。
 * 向きの成分が 0 の軸は、出発点がその軸の幅の中にあるかだけを見る（0 × Infinity の NaN を避ける）。
 */
function enter(B, o6, ox, oy, oz, dx, dy, dz, ix, iy, iz, best) {
  let t0 = 0;
  let t1 = best;
  if (dx === 0) {
    if (ox < B[o6] || ox > B[o6 + 3]) return Infinity;
  } else {
    let p = (B[o6] - ox) * ix, q = (B[o6 + 3] - ox) * ix;
    if (p > q) { const s = p; p = q; q = s; }
    if (p > t0) t0 = p;
    if (q < t1) t1 = q;
  }
  if (dy === 0) {
    if (oy < B[o6 + 1] || oy > B[o6 + 4]) return Infinity;
  } else {
    let p = (B[o6 + 1] - oy) * iy, q = (B[o6 + 4] - oy) * iy;
    if (p > q) { const s = p; p = q; q = s; }
    if (p > t0) t0 = p;
    if (q < t1) t1 = q;
  }
  if (dz === 0) {
    if (oz < B[o6 + 2] || oz > B[o6 + 5]) return Infinity;
  } else {
    let p = (B[o6 + 2] - oz) * iz, q = (B[o6 + 5] - oz) * iz;
    if (p > q) { const s = p; p = q; q = s; }
    if (p > t0) t0 = p;
    if (q < t1) t1 = q;
  }
  return t0 <= t1 ? t0 : Infinity;
}
