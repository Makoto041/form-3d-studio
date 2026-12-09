// 三角形どうしの接触の判定と、三角形の外接直方体の木。穴埋め（repair.js）で、塞ぐ蓋の候補が元の面やほかの蓋と
// 交差・接触・重なりをもつかを調べるのに使う。決定論的で、許容 tol（長さ）を明示して渡す。
//
// 判定の考え方（分離軸）: 2 つの凸な形は、ある向きへの射影が tol より大きく離れていれば、距離が tol より大きい（どの単位ベクトルへの
// 射影の隙間も、本当の距離以下なので、この結論は数値の丸めがあっても安全側）。調べる向きは、三角形どうしなら両方の法線・辺どうしの外積 9・
// 平面内で辺に直交する向き 6（同じ平面にある三角形を分けるのに要る）。どの向きでも離れていなければ「接触」とみなす。
// 本当の距離が tol をわずかに超える組も「接触」になることがある（安全側: 塞がない側に倒れる）。

import { select } from './check.js';

let ax0 = 0;
let ax1 = 0;
let ax2 = 0;

/** 向き (x, y, z) への射影で、点の並び P（np 個）と Q（nq 個）が tol より大きく離れているか。向きの長さが 0 なら false（判定しない）。 */
function apart(x, y, z, P, np, Q, nq, tol) {
  const len = Math.sqrt(x * x + y * y + z * z);
  if (!(len > 0)) return false;
  let pmin = Infinity;
  let pmax = -Infinity;
  for (let i = 0; i < 3 * np; i += 3) {
    const d = P[i] * x + P[i + 1] * y + P[i + 2] * z;
    if (d < pmin) pmin = d;
    if (d > pmax) pmax = d;
  }
  let qmin = Infinity;
  let qmax = -Infinity;
  for (let i = 0; i < 3 * nq; i += 3) {
    const d = Q[i] * x + Q[i + 1] * y + Q[i + 2] * z;
    if (d < qmin) qmin = d;
    if (d > qmax) qmax = d;
  }
  const t = tol * len;
  return qmin - pmax > t || pmin - qmax > t;
}

const eP = new Float64Array(9);
const eQ = new Float64Array(9);
/** 点の並び P（n 個、閉じた輪）の辺のベクトルを E に書く。 */
function edgesOf(P, n, E) {
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    for (let k = 0; k < 3; k++) E[3 * i + k] = P[3 * j + k] - P[3 * i + k];
  }
}
/** a × b（a, b は配列と位置）を ax0..ax2 に書く。 */
function crossInto(A, i, B, j) {
  ax0 = A[i + 1] * B[j + 2] - A[i + 2] * B[j + 1];
  ax1 = A[i + 2] * B[j] - A[i] * B[j + 2];
  ax2 = A[i] * B[j + 1] - A[i + 1] * B[j];
}

const nP = new Float64Array(3);
const nQ = new Float64Array(3);

/** 三角形 P と Q（どちらも 9 個の座標）が tol より大きく離れているか（分離軸。上の説明）。 */
export function trianglesApart(P, Q, tol) {
  edgesOf(P, 3, eP);
  edgesOf(Q, 3, eQ);
  crossInto(eP, 0, eP, 3);
  nP[0] = ax0; nP[1] = ax1; nP[2] = ax2;
  if (apart(ax0, ax1, ax2, P, 3, Q, 3, tol)) return true;
  crossInto(eQ, 0, eQ, 3);
  nQ[0] = ax0; nQ[1] = ax1; nQ[2] = ax2;
  if (apart(ax0, ax1, ax2, P, 3, Q, 3, tol)) return true;
  for (let i = 0; i < 9; i += 3) {
    crossInto(nP, 0, eP, i);
    if (apart(ax0, ax1, ax2, P, 3, Q, 3, tol)) return true;
    crossInto(nQ, 0, eQ, i);
    if (apart(ax0, ax1, ax2, P, 3, Q, 3, tol)) return true;
  }
  for (let i = 0; i < 9; i += 3) {
    for (let j = 0; j < 9; j += 3) {
      crossInto(eP, i, eQ, j);
      if (apart(ax0, ax1, ax2, P, 3, Q, 3, tol)) return true;
    }
  }
  return false;
}

const dS = new Float64Array(3);
/** 線分 S（6 個の座標）と三角形 T（9 個）が tol より大きく離れているか。向き: T の法線、S と T の辺の外積、平面内で T の辺と S に直交する向き。 */
export function segmentTriangleApart(S, T, tol) {
  edgesOf(T, 3, eQ);
  for (let k = 0; k < 3; k++) dS[k] = S[3 + k] - S[k];
  crossInto(eQ, 0, eQ, 3);
  nQ[0] = ax0; nQ[1] = ax1; nQ[2] = ax2;
  if (apart(ax0, ax1, ax2, S, 2, T, 3, tol)) return true;
  crossInto(nQ, 0, dS, 0);
  if (apart(ax0, ax1, ax2, S, 2, T, 3, tol)) return true;
  for (let j = 0; j < 9; j += 3) {
    crossInto(dS, 0, eQ, j);
    if (apart(ax0, ax1, ax2, S, 2, T, 3, tol)) return true;
    crossInto(nQ, 0, eQ, j);
    if (apart(ax0, ax1, ax2, S, 2, T, 3, tol)) return true;
  }
  return false;
}

/**
 * 辺 e と箱の 3 軸の外積の向きで、三角形（箱の中心からの座標）と箱（半分の大きさ h）が離れているか。
 * (ux, uy, uz) は三角形を法線の向きに前後へ伸ばす量（厚みのある三角柱として調べる。射影の幅が |軸 · u| だけ広がる）。
 */
function edgeAxesApart(ex, ey, ez, x0, y0, z0, x1, y1, z1, x2, y2, z2, hx, hy, hz, ux, uy, uz) {
  // e × x軸 = (0, ez, -ey)
  let p0 = y0 * ez - z0 * ey, p1 = y1 * ez - z1 * ey, p2 = y2 * ez - z2 * ey;
  let r = hy * Math.abs(ez) + hz * Math.abs(ey) + Math.abs(uy * ez - uz * ey);
  if (Math.min(p0, p1, p2) > r || Math.max(p0, p1, p2) < -r) return true;
  // e × y軸 = (-ez, 0, ex)
  p0 = -x0 * ez + z0 * ex; p1 = -x1 * ez + z1 * ex; p2 = -x2 * ez + z2 * ex;
  r = hx * Math.abs(ez) + hz * Math.abs(ex) + Math.abs(-ux * ez + uz * ex);
  if (Math.min(p0, p1, p2) > r || Math.max(p0, p1, p2) < -r) return true;
  // e × z軸 = (ey, -ex, 0)
  p0 = x0 * ey - y0 * ex; p1 = x1 * ey - y1 * ex; p2 = x2 * ey - y2 * ex;
  r = hx * Math.abs(ey) + hy * Math.abs(ex) + Math.abs(ux * ey - uy * ex);
  return Math.min(p0, p1, p2) > r || Math.max(p0, p1, p2) < -r;
}

/**
 * 三角形 T（9 個の座標）が、外接直方体 B[o..o+5]（最小 x, y, z, 最大 x, y, z）を各向きに tol 広げた箱と交わるか
 * （Akenine-Möller の分離軸: 箱の 3 軸・三角形の法線・辺と箱の軸の外積 9）。箱を広げるので、距離 tol 以内の接触も「交わる」に入る。
 * thick > 0 なら、三角形を法線の向きに ±thick 伸ばした三角柱と箱が交わるかを、同じ軸で調べる（三角柱の側面の法線と箱の軸の外積は
 * 調べないので、交わらない箱を「交わる」とすることはあるが、逆はない）。三角形の平面から thick 以内で、射影が三角形に重なる点を持つ面を、
 * 法線に直交する向きには広げずに拾う（薄すぎる膜の候補。面積の無い三角形は、すべての向きに thick 広げる）。
 */
export function triangleMeetsBox(T, B, o, tol, thick = 0) {
  const cx = (B[o] + B[o + 3]) / 2;
  const cy = (B[o + 1] + B[o + 4]) / 2;
  const cz = (B[o + 2] + B[o + 5]) / 2;
  let hx = (B[o + 3] - B[o]) / 2 + tol;
  let hy = (B[o + 4] - B[o + 1]) / 2 + tol;
  let hz = (B[o + 5] - B[o + 2]) / 2 + tol;
  const x0 = T[0] - cx, y0 = T[1] - cy, z0 = T[2] - cz;
  const x1 = T[3] - cx, y1 = T[4] - cy, z1 = T[5] - cz;
  const x2 = T[6] - cx, y2 = T[7] - cy, z2 = T[8] - cz;
  const ax = x1 - x0, ay = y1 - y0, az = z1 - z0;
  const bx = x2 - x1, by = y2 - y1, bz = z2 - z1;
  const nx = ay * bz - az * by;
  const ny = az * bx - ax * bz;
  const nz = ax * by - ay * bx;
  let ux = 0, uy = 0, uz = 0;
  let un = 0;
  if (thick > 0) {
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len > 0) {
      ux = (thick * nx) / len; uy = (thick * ny) / len; uz = (thick * nz) / len;
      un = thick * len;
    } else {
      hx += thick; hy += thick; hz += thick;
    }
  }
  const wx = Math.abs(ux), wy = Math.abs(uy), wz = Math.abs(uz);
  if (Math.min(x0, x1, x2) - wx > hx || Math.max(x0, x1, x2) + wx < -hx) return false;
  if (Math.min(y0, y1, y2) - wy > hy || Math.max(y0, y1, y2) + wy < -hy) return false;
  if (Math.min(z0, z1, z2) - wz > hz || Math.max(z0, z1, z2) + wz < -hz) return false;
  if (edgeAxesApart(ax, ay, az, x0, y0, z0, x1, y1, z1, x2, y2, z2, hx, hy, hz, ux, uy, uz)) return false;
  if (edgeAxesApart(bx, by, bz, x0, y0, z0, x1, y1, z1, x2, y2, z2, hx, hy, hz, ux, uy, uz)) return false;
  if (edgeAxesApart(x0 - x2, y0 - y2, z0 - z2, x0, y0, z0, x1, y1, z1, x2, y2, z2, hx, hy, hz, ux, uy, uz)) return false;
  const d = nx * x0 + ny * y0 + nz * z0;
  return !(Math.abs(d) > hx * Math.abs(nx) + hy * Math.abs(ny) + hz * Math.abs(nz) + un);
}

const P9 = new Float64Array(9);
const Q9 = new Float64Array(9);
const S6 = new Float64Array(6);
const load = (X, out, at, i) => {
  out[at] = X[3 * i];
  out[at + 1] = X[3 * i + 1];
  out[at + 2] = X[3 * i + 2];
};

const uP = new Float64Array(3);
const uQ = new Float64Array(3);
/**
 * 三角形 P と Q が「ほぼ同じ平面で、面積をもって重なる」か: どちらの頂点も相手の平面から slab 以内にあり、P の平面へ射影すると、
 * 平面内で 6 つの辺に直交するどの向きでも、重なりの深さが tol より大きい。共有する頂点・辺で接するだけの組は、その頂点・辺を通る
 * 向きで深さが 0 になるので入らない。どちらかが面積 0 なら false。
 */
export function overlapFlat(P, Q, slab, tol) {
  edgesOf(P, 3, eP);
  edgesOf(Q, 3, eQ);
  crossInto(eP, 0, eP, 3);
  let len = Math.sqrt(ax0 * ax0 + ax1 * ax1 + ax2 * ax2);
  if (!(len > 0)) return false;
  uP[0] = ax0 / len; uP[1] = ax1 / len; uP[2] = ax2 / len;
  crossInto(eQ, 0, eQ, 3);
  len = Math.sqrt(ax0 * ax0 + ax1 * ax1 + ax2 * ax2);
  if (!(len > 0)) return false;
  uQ[0] = ax0 / len; uQ[1] = ax1 / len; uQ[2] = ax2 / len;
  const off = (u, R, at, S) => u[0] * (S[at] - R[0]) + u[1] * (S[at + 1] - R[1]) + u[2] * (S[at + 2] - R[2]);
  for (let i = 0; i < 9; i += 3) {
    if (Math.abs(off(uP, P, i, Q)) > slab || Math.abs(off(uQ, Q, i, P)) > slab) return false;
  }
  for (let pass = 0; pass < 2; pass++) {
    const E = pass === 0 ? eP : eQ;
    for (let i = 0; i < 9; i += 3) {
      crossInto(uP, 0, E, i);
      const l = Math.sqrt(ax0 * ax0 + ax1 * ax1 + ax2 * ax2);
      if (!(l > 0)) continue;
      let pmin = Infinity, pmax = -Infinity, qmin = Infinity, qmax = -Infinity;
      for (let k = 0; k < 9; k += 3) {
        const p = P[k] * ax0 + P[k + 1] * ax1 + P[k + 2] * ax2;
        const q = Q[k] * ax0 + Q[k + 1] * ax1 + Q[k + 2] * ax2;
        if (p < pmin) pmin = p;
        if (p > pmax) pmax = p;
        if (q < qmin) qmin = q;
        if (q > qmax) qmax = q;
      }
      if (Math.min(pmax, qmax) - Math.max(pmin, qmin) <= tol * l) return false;
    }
  }
  return true;
}

/**
 * 頂点の番号 (a0, a1, a2) と (b0, b1, b2) の三角形が、共有する頂点・辺で接する以外に、交差・接触・重なりをもつか。X は座標（3 個ずつ）。
 * 許容は 2 つ: tol（丸めの許容。接触・交差の判定）と slab（書き出しの float32 の丸めの許容。ほぼ同じ平面の重なりの判定）。
 *   共有 0: 距離 tol 以内なら true（分離軸）。
 *   共有 1（頂点 s）: どちらかの「s の向かいの辺」が、もう一方の三角形に距離 tol 以内で触れれば true（同じ点から出る 2 つの三角形は、
 *     s 以外で交われば、一方の向かいの辺が他方に触れる）。
 *   共有 2（辺 ab）: 同じ平面でなければ、交わりは辺 ab だけ。
 *   共有 0〜2 のどれでも、ほぼ同じ平面（slab 以内）で面積をもって重なれば true（overlapFlat。書き出すと表裏が重なる・折り返す組。
 *     共有 2 では、辺 ab の同じ側に折り返した面）。
 *   共有 3: 同じ三角形（向きによらず表裏が重なる）なので true。
 * slab は tol 以上を渡す（木の箱は slab だけ広げてたどる）。
 */
export function trianglesConflict(X, a0, a1, a2, b0, b1, b2, tol, slab = tol) {
  const inB = (i) => i === b0 || i === b1 || i === b2;
  const s0 = inB(a0), s1 = inB(a1), s2 = inB(a2);
  const shared = s0 + s1 + s2;
  if (shared === 3) return true;
  load(X, P9, 0, a0); load(X, P9, 3, a1); load(X, P9, 6, a2);
  load(X, Q9, 0, b0); load(X, Q9, 3, b1); load(X, Q9, 6, b2);
  if (overlapFlat(P9, Q9, slab, tol)) return true;
  if (shared === 0) return !trianglesApart(P9, Q9, tol);
  if (shared === 2) return false;
  // 共有 1: 共有しない 2 頂点（向かいの辺）どうしで調べる
  const b0inA = b0 === a0 || b0 === a1 || b0 === a2;
  const b1inA = b1 === a0 || b1 === a1 || b1 === a2;
  {
    const p1 = s0 ? a1 : a0;
    const p2 = s2 ? a1 : a2;
    const q1 = b0inA ? b1 : b0;
    const q2 = b0inA || b1inA ? b2 : b1;
    load(X, S6, 0, p1); load(X, S6, 3, p2);
    if (!segmentTriangleApart(S6, Q9, tol)) return true;
    load(X, S6, 0, q1); load(X, S6, 3, q2);
    return !segmentTriangleApart(S6, P9, tol);
  }
}

/**
 * 蓋の候補の三角形 (a0, a1, a2) と、元の面・ほかの蓋の三角形 (b0, b1, b2) の関係。
 *   2: trianglesConflict が true（交差・接触・ほぼ同じ平面の重なり）
 *   1: それ以外で、互いの平面から thin 以内にあり、射影が面積をもって重なる（overlapFlat。塞ぐと厚み thin 未満の膜・隙間になる）
 *   0: どちらでもない
 */
export function lidContact(X, a0, a1, a2, b0, b1, b2, tol, slab, thin) {
  if (trianglesConflict(X, a0, a1, a2, b0, b1, b2, tol, slab)) return 2;
  // trianglesConflict が P9・Q9 に 2 つの三角形を読み込んである（共有 3 のときは上で 2 を返している）
  return thin > slab && overlapFlat(P9, Q9, thin, tol) ? 1 : 0;
}

/**
 * 外接直方体の木。box は項目ごとの箱（6 個ずつ: 最小 x, y, z, 最大 x, y, z）。葉は 4 個以下。箱の中心の広がりが最大の軸で、
 * 中央値で分ける（quickselect。決定論的）。tag を渡すと、節ごとに「すべての項目の tag が同じならその値、違えば -1」を持つ。
 * @returns {{order: Int32Array, start: Int32Array, end: Int32Array, left: Int32Array, right: Int32Array, box: Float64Array, tag: Int32Array | null, count: number}}
 */
export function boxTree(count, box, tag = null) {
  const order = new Int32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  const cent = [new Float64Array(count), new Float64Array(count), new Float64Array(count)];
  for (let i = 0; i < count; i++) for (let k = 0; k < 3; k++) cent[k][i] = (box[6 * i + k] + box[6 * i + 3 + k]) / 2;
  const size = 2 * count + 1;
  const tree = {
    order,
    count: 0,
    start: new Int32Array(size),
    end: new Int32Array(size),
    left: new Int32Array(size),
    right: new Int32Array(size),
    box: new Float64Array(6 * size),
    tag: tag ? new Int32Array(size) : null,
  };
  const { start: S, end: E, left: Lf, right: R, box: B, tag: G } = tree;
  const build = (start, end) => {
    const id = tree.count++;
    S[id] = start;
    E[id] = end;
    Lf[id] = -1;
    R[id] = -1;
    if (end - start <= 4) {
      for (let k = 0; k < 3; k++) {
        B[6 * id + k] = Infinity;
        B[6 * id + 3 + k] = -Infinity;
      }
      let same = G ? tag[order[start]] : 0;
      for (let i = start; i < end; i++) {
        const o = 6 * order[i];
        for (let k = 0; k < 3; k++) {
          if (box[o + k] < B[6 * id + k]) B[6 * id + k] = box[o + k];
          if (box[o + 3 + k] > B[6 * id + 3 + k]) B[6 * id + 3 + k] = box[o + 3 + k];
        }
        if (G && tag[order[i]] !== same) same = -1;
      }
      if (G) G[id] = end > start ? same : -1;
      return id;
    }
    const [cx, cy, cz] = cent;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = start; i < end; i++) {
      const j = order[i];
      const x = cx[j], y = cy[j], z = cz[j];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (z < z0) z0 = z;
      if (z > z1) z1 = z;
    }
    const axis = x1 - x0 >= y1 - y0 ? (x1 - x0 >= z1 - z0 ? 0 : 2) : (y1 - y0 >= z1 - z0 ? 1 : 2);
    const mid = (start + end) >> 1;
    select(order, cent[axis], start, end - 1, mid);
    const left = build(start, mid);
    const right = build(mid, end);
    Lf[id] = left;
    R[id] = right;
    for (let k = 0; k < 3; k++) {
      B[6 * id + k] = Math.min(B[6 * left + k], B[6 * right + k]);
      B[6 * id + 3 + k] = Math.max(B[6 * left + 3 + k], B[6 * right + 3 + k]);
    }
    if (G) G[id] = G[left] === G[right] ? G[left] : -1;
    return id;
  };
  build(0, count);
  return tree;
}
