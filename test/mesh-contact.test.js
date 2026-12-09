// 三角形どうし・三角形と箱の接触の判定（shared/mesh/contact.js）を、テスト側の独立した総当たりと突き合わせる。
// 座標は小さな整数の格子に置く（接触・同じ平面・共有する頂点が多く出る）。整数どうしの外積・内積は倍精度で丸めずに計算できるので、
// 総当たりの側は符号だけを使う厳密な判定にする（分離軸は使わない）。許容は 1e-9 で、格子の上では「接する」と「離れる」の間がそれより十分大きい。
import test from 'node:test';
import assert from 'node:assert/strict';
import { triangleMeetsBox, trianglesConflict } from '../shared/mesh/contact.js';

const TOL = 1e-9;
const sub = (p, q) => [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
const cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
const dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
const orient = (a, b, c, d) => Math.sign(dot(cross(sub(b, a), sub(c, a)), sub(d, a)));
const normal = ([a, b, c]) => cross(sub(b, a), sub(c, a));
const degenerate = (t) => normal(t).every((x) => x === 0);

/** 平面上の点を、法線の成分が最大の軸を落として 2 次元へ（整数のまま）。 */
const flatten = (n) => {
  const k = [0, 1, 2].reduce((m, i) => (Math.abs(n[i]) > Math.abs(n[m]) ? i : m), 0);
  return (p) => p.filter((_, i) => i !== k);
};
const side2 = (a, b, p) => Math.sign((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]));
const onSegment2 = (a, b, p) => side2(a, b, p) === 0 && Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0]) && Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1]);
const segmentsMeet2 = (a, b, c, d) => {
  const [s1, s2, s3, s4] = [side2(a, b, c), side2(a, b, d), side2(c, d, a), side2(c, d, b)];
  if (s1 * s2 < 0 && s3 * s4 < 0) return true;
  return onSegment2(a, b, c) || onSegment2(a, b, d) || onSegment2(c, d, a) || onSegment2(c, d, b);
};
const insideTriangle2 = ([a, b, c], p) => {
  const s = [side2(a, b, p), side2(b, c, p), side2(c, a, p)];
  return s.every((x) => x >= 0) || s.every((x) => x <= 0);
};
/** 線分 pq（閉）と三角形 T（閉）が交わるか（厳密）。 */
function segmentMeetsTriangle(p, q, T) {
  const [a, b, c] = T;
  const o1 = orient(a, b, c, p);
  const o2 = orient(a, b, c, q);
  if (o1 * o2 > 0) return false;
  if (o1 === 0 && o2 === 0) {
    const to2 = flatten(normal(T));
    const [P, Q, A, B, C] = [p, q, a, b, c].map(to2);
    return insideTriangle2([A, B, C], P) || insideTriangle2([A, B, C], Q) || segmentsMeet2(P, Q, A, B) || segmentsMeet2(P, Q, B, C) || segmentsMeet2(P, Q, C, A);
  }
  // 線分が平面を横切る（端が平面上の場合を含む）: 交点が三角形の中にあるかを、線分の周りの向きの符号で調べる
  const s = [orient(p, q, a, b), orient(p, q, b, c), orient(p, q, c, a)];
  return s.every((x) => x >= 0) || s.every((x) => x <= 0);
}
/** 閉じた三角形どうしが交わるか（厳密）。交わりは凸なので、交わるなら一方の辺が他方に触れる。 */
const trianglesMeet = (A, B) => [0, 1, 2].some((i) => segmentMeetsTriangle(A[i], A[(i + 1) % 3], B) || segmentMeetsTriangle(B[i], B[(i + 1) % 3], A));
/** 頂点 s から u1・u2 へ張る角（180 度未満）に、向き t が入るか（t は角の平面上）。 */
const inWedge = (t, u1, u2) => {
  const n = cross(u1, u2);
  return dot(cross(u1, t), n) >= 0 && dot(cross(t, u2), n) >= 0;
};
/**
 * 総当たりの正解: A と B（頂点の番号の組 ia・ib）が、共有する頂点・辺で接する以外に交わるか。
 *   共有 0: 閉じた三角形どうしが交わる。
 *   共有 1（頂点 s）: 交わりは凸で s を含むので、ほかの点を含むなら s の近くにも含む。s から張る 2 つの角が s 以外で重なるかで決める
 *     （同じ平面でなければ、2 つの平面の交線の向きが両方の角に入るか。同じ平面なら、一方の角が他方の辺の向きを含むか）。
 *   共有 2（辺 ab）: 同じ平面で、残りの頂点が辺 ab の同じ側にある（折り返して面積をもって重なる）。
 *   共有 3: 同じ三角形。
 */
function bruteConflict(X, ia, ib) {
  const sharedIds = ia.filter((i) => ib.includes(i));
  const A = ia.map((i) => X[i]);
  const B = ib.map((i) => X[i]);
  if (sharedIds.length === 3) return true;
  if (sharedIds.length === 0) return trianglesMeet(A, B);
  if (sharedIds.length === 2) {
    const [a, b] = sharedIds.map((i) => X[i]);
    const p = X[ia.find((i) => !sharedIds.includes(i))];
    const q = X[ib.find((i) => !sharedIds.includes(i))];
    if (orient(a, b, p, q) !== 0) return false;
    // 同じ平面: p と q が辺 ab の同じ側か（平面の法線で向きを測る）
    const n = cross(sub(b, a), sub(p, a));
    return dot(cross(sub(b, a), sub(q, a)), n) > 0;
  }
  const s = X[sharedIds[0]];
  const [u1, u2] = ia.filter((i) => i !== sharedIds[0]).map((i) => sub(X[i], s));
  const [w1, w2] = ib.filter((i) => i !== sharedIds[0]).map((i) => sub(X[i], s));
  const nA = cross(u1, u2);
  const nB = cross(w1, w2);
  const d = cross(nA, nB);
  if (d.some((x) => x !== 0)) {
    const minus = d.map((x) => -x);
    return (inWedge(d, u1, u2) && inWedge(d, w1, w2)) || (inWedge(minus, u1, u2) && inWedge(minus, w1, w2));
  }
  // 同じ平面（s を共有するので平行なら同じ平面）: 180 度未満の 2 つの角が s 以外で重なるのは、一方の角が他方の辺の向きを含むとき
  return inWedge(w1, u1, u2) || inWedge(w2, u1, u2) || inWedge(u1, w1, w2) || inWedge(u2, w1, w2);
}

const rng = (seed) => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

test('contact: trianglesConflict は、共有する頂点が 0・1・2・3 のどれでも、独立した総当たり（厳密な符号の判定）と一致する', () => {
  const rand = rng(20261209);
  const int = (n) => Math.floor(rand() * (n + 1));
  const shuffle = (list) => {
    for (let i = list.length - 1; i > 0; i--) {
      const j = int(i);
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  };
  const counts = { 0: [0, 0], 1: [0, 0], 2: [0, 0], 3: [0, 0] };
  for (let n = 0; n < 12000; n++) {
    // 半分は z を 0・1 に絞る（同じ平面の組・折り返しを多く出す）
    const X = Array.from({ length: 6 }, () => [int(4), int(4), int(n % 8 < 4 ? 3 : 1)]);
    const shared = n % 4;
    const ia = [0, 1, 2];
    // B は A の頂点を shared 個使い（位置と並びは乱数）、残りは 3・4・5
    const ib = shuffle([...shuffle([0, 1, 2]).slice(0, shared), 3, 4, 5].slice(0, 3));
    const A = ia.map((i) => X[i]);
    const B = ib.map((i) => X[i]);
    if (degenerate(A) || degenerate(B) || new Set(X.map(String)).size < 6) continue;
    const flat = new Float64Array(X.flat());
    const expected = bruteConflict(X, ia, ib);
    assert.equal(trianglesConflict(flat, ...ia, ...ib, TOL), expected, `${shared}: ${JSON.stringify(A)} / ${JSON.stringify(B)}`);
    assert.equal(trianglesConflict(flat, ...ib, ...ia, TOL), expected, `${shared}（入れ替え）`);
    counts[shared][expected ? 1 : 0] += 1;
  }
  // どの場合も、交わる組・交わらない組が十分にある（共有 3 は常に交わる）
  for (const shared of [0, 1, 2]) assert.ok(counts[shared][0] > 100 && counts[shared][1] > 100, `${shared}: ${counts[shared]}`);
  assert.ok(counts[3][1] > 100);
  // 典型例: 共有 1 で貫く（頂点を共有し、もう一方の向かいの辺が面を貫く）・共有 2 で同じ側へ折り返す・共有 2 で反対側（平らに続く）
  const X = new Float64Array([0, 0, 0, 4, 0, 0, 0, 4, 0, 1, 1, -1, 1, 1, 2, 2, 3, 0]);
  assert.equal(trianglesConflict(X, 0, 1, 2, 0, 3, 4, TOL), true, '共有 1 で貫く');
  assert.equal(trianglesConflict(X, 0, 1, 2, 1, 0, 5, TOL), true, '共有 2 で同じ側へ折り返す');
  const Y = new Float64Array([0, 0, 0, 4, 0, 0, 0, 4, 0, 2, -3, 0]);
  assert.equal(trianglesConflict(Y, 0, 1, 2, 1, 0, 3, TOL), false, '共有 2 で反対側');
});

test('contact: triangleMeetsBox は、箱を許容だけ広げて三角形を切り取る独立した総当たりと一致する（法線の向きに伸ばした三角柱は取りこぼさない）', () => {
  const rand = rng(7);
  const int = (n) => Math.floor(rand() * (n + 1));
  /** 三角形を箱の 6 つの半空間で切り取り（Sutherland–Hodgman）、何か残れば交わる。 */
  const clipMeets = (T, lo, hi) => {
    let poly = T;
    for (let k = 0; k < 3; k++) {
      for (const [limit, sign] of [[lo[k] - TOL, -1], [hi[k] + TOL, 1]]) {
        const inside = (p) => sign * (p[k] - limit) <= 0;
        const next = [];
        for (let i = 0; i < poly.length; i++) {
          const [p, q] = [poly[i], poly[(i + 1) % poly.length]];
          if (inside(p)) next.push(p);
          if (inside(p) !== inside(q)) {
            const t = (limit - p[k]) / (q[k] - p[k]);
            next.push(p.map((x, j) => (j === k ? limit : x + (q[j] - x) * t)));
          }
        }
        poly = next;
        if (!poly.length) return false;
      }
    }
    return true;
  };
  let met = 0;
  let missed = 0;
  for (let n = 0; n < 6000; n++) {
    const T = [[int(6), int(6), int(6)], [int(6), int(6), int(6)], [int(6), int(6), int(6)]];
    if (degenerate(T)) continue;
    const a = [int(5), int(5), int(5)];
    const lo = a.map((x) => x + (n % 3 === 0 ? 0 : 0.5 * int(1)));
    const hi = lo.map((x) => x + int(2));
    const expected = clipMeets(T, lo, hi);
    assert.equal(triangleMeetsBox(new Float64Array(T.flat()), new Float64Array([...lo, ...hi]), 0, TOL), expected, `${JSON.stringify(T)} / ${lo} ${hi}`);
    if (expected) met += 1;
    else missed += 1;
  }
  assert.ok(met > 500 && missed > 500, `${met} / ${missed}`);
  // thick: 三角形を法線の向きに ±thick 伸ばした三角柱と箱。平行移動した三角形（-thick〜thick の 9 か所）のどれかが箱と交われば必ず true。
  // 法線に直交する向きには広げないので、すべての向きに thick 広げた箱よりは絞れる
  const thick = 0.7;
  let pruned = 0;
  for (let n = 0; n < 3000; n++) {
    const T = [[int(6), int(6), int(6)], [int(6), int(6), int(6)], [int(6), int(6), int(6)]];
    if (degenerate(T)) continue;
    const lo = [int(5), int(5), int(5)].map((x) => x + 0.5 * int(1));
    const hi = lo.map((x) => x + int(2));
    const nrm = normal(T);
    const len = Math.hypot(...nrm);
    const shifted = Array.from({ length: 9 }, (_, i) => ((i - 4) / 4) * thick).some((s) => clipMeets(T.map((p) => p.map((x, k) => x + (s * nrm[k]) / len)), lo, hi));
    const B = new Float64Array([...lo, ...hi]);
    const got = triangleMeetsBox(new Float64Array(T.flat()), B, 0, TOL, thick);
    if (shifted) assert.equal(got, true, `${JSON.stringify(T)} / ${lo} ${hi}`);
    if (!got && triangleMeetsBox(new Float64Array(T.flat()), B, 0, TOL + thick)) pruned += 1;
  }
  assert.ok(pruned > 100, `${pruned}`);
});
