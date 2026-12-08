// 「器」形状（外周リング列＋内周リング列）を閉じたメッシュへ変換する共通ロフト。
// 単位は mm。メッシュは { v: [[x,y,z]], f: [[a,b,c]] } で、面は外向き（反時計回り）。
//
// 前提:
// - すべてのリングは同じ頂点数 N を持ち、Z 軸まわりに反時計回りで並ぶ。
// - 各リングは中心（リング重心）から見て星形であること（底面をファンで塞ぐため）。
// - outer[0] が底面 (z=0)、outer[last] と inner[last] が同じ高さの縁。
// - inner[0] が内側の床 (z=底厚)。

/**
 * @param {number[][][]} outer 外周リング列（下から上）
 * @param {number[][][]} inner 内周リング列（床から縁）
 */
export function loftCup(outer, inner) {
  const N = outer[0].length;
  for (const ring of [...outer, ...inner]) {
    if (ring.length !== N) throw new Error('ring vertex count mismatch');
  }
  if (N < 3 || outer.length < 2 || inner.length < 2) throw new Error('not enough rings');

  const v = [];
  const f = [];
  const starts = (rings) => rings.map((ring) => {
    const start = v.length;
    for (const p of ring) v.push(p);
    return start;
  });
  const o = starts(outer);
  const n = starts(inner);

  const bridge = (a, b, reverse = false) => {
    for (let i = 0; i < N; i++) {
      const k = (i + 1) % N;
      const tris = [[a + i, a + k, b + k], [a + i, b + k, b + i]];
      for (const t of tris) f.push(reverse ? t.reverse() : t);
    }
  };
  // 外壁・内壁は同じ段をそろえて張り、段数が違う場合は残りを続けて張る。
  const steps = Math.max(o.length, n.length) - 1;
  for (let j = 0; j < steps; j++) {
    if (j < o.length - 1) bridge(o[j], o[j + 1]);
    if (j < n.length - 1) bridge(n[j], n[j + 1], true);
  }
  bridge(o[o.length - 1], n[n.length - 1]); // 縁

  const centroid = (ring) => {
    const c = [0, 0, 0];
    for (const p of ring) for (let i = 0; i < 3; i++) c[i] += p[i] / N;
    return c;
  };
  const cb = centroid(outer[0]);
  const cf = centroid(inner[0]);
  const bottom = v.push([cb[0], cb[1], outer[0][0][2]]) - 1;
  const floor = v.push([cf[0], cf[1], inner[0][0][2]]) - 1;
  for (let i = 0; i < N; i++) {
    const k = (i + 1) % N;
    f.push([bottom, o[0] + k, o[0] + i], [floor, n[0] + i, n[0] + k]);
  }
  return { v, f };
}

/**
 * 輪の列を、底と上面をふさいだ中実の立体にする（ブーリアン演算の材料用）。
 * 各輪は自分の重心から見て星形であること。
 * @param {number[][][]} rings 下から上へ。各輪は上から見て反時計回り
 */
export function loftSolid(rings) {
  const N = rings[0].length;
  const M = rings.length - 1;
  const v = [];
  const f = [];
  for (const ring of rings) for (const point of ring) v.push(point);
  for (let j = 0; j < M; j++) {
    for (let i = 0; i < N; i++) {
      const a = j * N + i;
      const b = j * N + (i + 1) % N;
      const c = (j + 1) * N + i;
      const d = (j + 1) * N + (i + 1) % N;
      f.push([a, b, d], [a, d, c]);
    }
  }
  const centroid = (ring) => {
    const sum = [0, 0, 0];
    for (const point of ring) { sum[0] += point[0]; sum[1] += point[1]; sum[2] += point[2]; }
    return sum.map((x) => x / ring.length);
  };
  const bottom = v.push(centroid(rings[0])) - 1;
  const top = v.push(centroid(rings[M])) - 1;
  for (let i = 0; i < N; i++) {
    f.push([bottom, (i + 1) % N, i]);
    f.push([top, M * N + i, M * N + (i + 1) % N]);
  }
  return { v, f };
}
