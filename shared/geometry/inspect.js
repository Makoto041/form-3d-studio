// メッシュの基本検査。ここで分かるのは位相（閉じているか・向き）と寸法・体積だけで、
// 自己交差や厳密な最小肉厚は検査しない（quality.js の unverified に明示する）。

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export const vec = { sub, cross, dot };

/** 面の外積の長さ（面積の 2 倍、mm²）がこれ未満の三角形を退化面とみなす。書き出し側の検算も同じ値を使う。 */
export const DEGENERATE_LIMIT = 1e-9;

const OVERHANG_LIMIT_DEG = 45;

export function inspectMesh(mesh) {
  const edges = new Map();
  let volume = 0;
  let area = 0;
  let degenerate = 0;

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of mesh.v) {
    for (let i = 0; i < 3; i++) {
      if (p[i] < min[i]) min[i] = p[i];
      if (p[i] > max[i]) max[i] = p[i];
    }
  }
  const bedZ = min[2] + 1e-6;
  let overhangArea = 0;
  let maxOverhangDeg = 0;

  for (const [a, b, c] of mesh.f) {
    const A = mesh.v[a];
    const B = mesh.v[b];
    const C = mesh.v[c];
    volume += dot(A, cross(B, C)) / 6;
    const n = cross(sub(B, A), sub(C, A));
    const len = Math.hypot(n[0], n[1], n[2]);
    if (len < DEGENERATE_LIMIT) degenerate++;
    else {
      const faceArea = len / 2;
      area += faceArea;
      const onBed = A[2] <= bedZ && B[2] <= bedZ && C[2] <= bedZ;
      if (!onBed && n[2] < 0) {
        // 垂直壁を 0°、水平な天井を 90° とするオーバーハング角。
        const deg = Math.asin(Math.min(1, -n[2] / len)) * 180 / Math.PI;
        if (deg > maxOverhangDeg) maxOverhangDeg = deg;
        if (deg > OVERHANG_LIMIT_DEG) overhangArea += faceArea;
      }
    }
    for (const [x, y] of [[a, b], [b, c], [c, a]]) {
      const key = x < y ? x + ',' + y : y + ',' + x;
      const e = edges.get(key) || [0, 0];
      e[0]++;
      e[1] += x < y ? 1 : -1;
      edges.set(key, e);
    }
  }

  // 閉じた向き付き多様体なら、全エッジがちょうど2面に逆向きで共有される。
  let invalidEdges = 0;
  for (const [count, direction] of edges.values()) if (count !== 2 || direction !== 0) invalidEdges++;

  return {
    closed: invalidEdges === 0,
    invalidEdges,
    degenerate,
    volume,
    area,
    min,
    max,
    dimensions: max.map((x, i) => x - min[i]),
    triangles: mesh.f.length,
    vertices: mesh.v.length,
    maxOverhangDeg,
    overhangArea,
    valid: invalidEdges === 0 && degenerate === 0 && volume > 0,
  };
}
