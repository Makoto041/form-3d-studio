// 3 次元の多角形（輪郭）を、新しい頂点を足さずに三角形に分ける。読み取り（OBJ の多角形の面）と修復（穴埋め）で共用する。
//
// 1. 輪郭の法線を Newell 法で求め（凹んでいても、ねじれていても安定。長さは射影した面積が最大になる向きの面積の 2 倍）、
//    輪郭をその平面へ射影する。
// 2. 射影した輪郭が自己交差・接触・折り返していないこと（単純な多角形であること）を確かめる（頂点数 n に対して O(n²)）。
// 3. 耳切り法で分ける。耳 = 厳密に凸な角で、その三角形の中（縁を含む）にほかの角が無いもの。
//    凸な多角形では先頭の頂点からの扇形と同じ結果になる。
// 単純な多角形を耳切り法で分けた三角形は、射影の上で互いに重ならず、すべて輪郭の並びと同じ向き（射影した面積が正）になる。
// 三角形にできない輪郭は、理由（error）を返す。例外は投げない（呼び出し側が、拒否するか残すかを決める）。

/**
 * @param {number[][]} points 角の位置（輪郭の並び。最後の角は最初の角へつながる）
 * @param {{flatness?: number, budget?: number}} options
 *   flatness: 平面からのずれ（輪郭の大きさ＝外接直方体の対角線に対する比）の上限。超えたら拒否する（既定は無制限）。
 *   budget: 輪郭の検査と耳切り法で向きを判定する回数の上限。超えたら拒否する（既定は無制限）。回数で数えるので結果は決定論的。
 * @returns {{triangles: number[][], normal: number[], size: number, deviation: number, work: number} | {error: string, work: number}}
 *   triangles は角の番号（0 始まり）の組で、向きは元の並びと同じ。normal は射影に使った単位法線、size は輪郭の大きさ、
 *   deviation は平面からの最大のずれ（大きさに対する比）。work は向きの判定の回数（目安。拒否した場合も返す）。
 */
export function triangulatePolygon(points, { flatness = Infinity, budget = Infinity } = {}) {
  const n = points.length;
  let work = 0; // 向きの判定の回数（budget と比べる。結果にも返す）
  const fail = (error) => ({ error, work });

  // 角の重心と大きさ（外接直方体の対角線）。座標は重心からの差で扱い、桁落ちを抑える。
  const c = [0, 0, 0];
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let k = 0; k < 3; k++) {
      c[k] += p[k] / n;
      if (p[k] < lo[k]) lo[k] = p[k];
      if (p[k] > hi[k]) hi[k] = p[k];
    }
  }
  const size = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const rel = points.map((p) => [p[0] - c[0], p[1] - c[1], p[2] - c[2]]);

  // Newell 法の法線（長さは面積の 2 倍。向きは頂点の並びの向き）
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let i = 0; i < n; i++) {
    const p = rel[i];
    const q = rel[(i + 1) % n];
    nx += (p[1] - q[1]) * (p[2] + q[2]);
    ny += (p[2] - q[2]) * (p[0] + q[0]);
    nz += (p[0] - q[0]) * (p[1] + q[1]);
  }
  const length = Math.hypot(nx, ny, nz);
  // 面積が大きさの 2 乗に比べて無視できる（一直線に並んだ角・つぶれた面）。size が 0 のときもここで止まる。
  if (!(length > 1e-10 * size * size)) return fail('面積がありません');
  const u = [nx / length, ny / length, nz / length];
  let farthest = 0;
  for (const p of rel) {
    const off = Math.abs(p[0] * u[0] + p[1] * u[1] + p[2] * u[2]);
    if (off > flatness * size) return fail('平面から大きく外れています');
    if (off > farthest) farthest = off;
  }

  // 平面の座標軸 e1, e2（e1 × e2 = u）。頂点の並びは、この座標で反時計回り（符号つき面積が正）になる。
  const a = Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const dot = a[0] * u[0] + a[1] * u[1] + a[2] * u[2];
  const e1raw = [a[0] - dot * u[0], a[1] - dot * u[1], a[2] - dot * u[2]];
  const e1len = Math.hypot(...e1raw);
  const e1 = e1raw.map((x) => x / e1len);
  const e2 = [u[1] * e1[2] - u[2] * e1[1], u[2] * e1[0] - u[0] * e1[2], u[0] * e1[1] - u[1] * e1[0]];
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = rel[i];
    x[i] = p[0] * e1[0] + p[1] * e1[1] + p[2] * e1[2];
    y[i] = p[0] * e2[0] + p[1] * e2[1] + p[2] * e2[2];
  }
  // 向きの判定の許容（大きさの 2 乗に対する比。倍精度の丸めより十分大きく、意味のある角度より十分小さい）
  const eps = 1e-12 * size * size;
  const orient = (i, j, k) => (x[j] - x[i]) * (y[k] - y[i]) - (y[j] - y[i]) * (x[k] - x[i]);
  const sign = (value) => (value > eps ? 1 : value < -eps ? -1 : 0);

  // 輪郭の検査: 隣り合う辺が折り返していないこと、隣り合わない辺が交わらず触れてもいないこと。
  const between = (i, j, k) => Math.min(x[i], x[j]) - x[k] <= 1e-9 * size && x[k] - Math.max(x[i], x[j]) <= 1e-9 * size
    && Math.min(y[i], y[j]) - y[k] <= 1e-9 * size && y[k] - Math.max(y[i], y[j]) <= 1e-9 * size;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const k = (i + 2) % n;
    if (sign(orient(i, j, k)) === 0 && (x[j] - x[i]) * (x[k] - x[j]) + (y[j] - y[i]) * (y[k] - y[j]) < 0) return fail('輪郭が折り返しています');
  }
  // 辺の組は n(n-3)/2 通り。予算に収まらないなら、調べる前に断る
  if (n * (n - 3) / 2 > budget) return fail('計算量の上限を超えました');
  work += Math.max(0, n * (n - 3) / 2);
  for (let i = 0; i < n; i++) {
    const i2 = (i + 1) % n;
    for (let j = i + 2; j < n; j++) {
      const j2 = (j + 1) % n;
      if (j2 === i) continue; // 隣り合う辺（最後の辺と最初の辺）
      const o1 = sign(orient(i, i2, j));
      const o2 = sign(orient(i, i2, j2));
      const o3 = sign(orient(j, j2, i));
      const o4 = sign(orient(j, j2, i2));
      const touch = (o1 * o2 < 0 && o3 * o4 < 0)
        || (o1 === 0 && between(i, i2, j)) || (o2 === 0 && between(i, i2, j2))
        || (o3 === 0 && between(j, j2, i)) || (o4 === 0 && between(j, j2, i2));
      if (touch) return fail('輪郭が自己交差しています');
    }
  }

  // 耳切り法
  const next = new Int32Array(n);
  const prev = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    next[i] = (i + 1) % n;
    prev[i] = (i + n - 1) % n;
  }
  const isEar = (p, i, q) => {
    work += 1;
    if (orient(p, i, q) <= eps) return false;
    for (let r = next[q]; r !== p; r = next[r]) {
      work += 1;
      if (orient(p, i, r) >= -eps && orient(i, q, r) >= -eps && orient(q, p, r) >= -eps) return false;
    }
    return true;
  };
  const triangles = [];
  let remaining = n;
  let i = 1; // 1 から始めると、凸な多角形は先頭の頂点からの扇形と同じ分け方になる
  let misses = 0;
  while (remaining > 3) {
    const p = prev[i];
    const q = next[i];
    if (isEar(p, i, q)) {
      triangles.push([p, i, q]);
      next[p] = q;
      prev[q] = p;
      remaining -= 1;
      misses = 0;
    } else if (++misses > remaining) {
      return fail('耳が見つかりません'); // 単純な多角形では起きない（上の検査をすり抜けた数値的に際どい輪郭）
    }
    if (work > budget) return fail('計算量の上限を超えました');
    i = q;
  }
  if (orient(prev[i], i, next[i]) <= eps) return fail('面積の無い三角形が残りました');
  triangles.push([prev[i], i, next[i]]);
  return { triangles, normal: u, size, deviation: farthest / size, work };
}

