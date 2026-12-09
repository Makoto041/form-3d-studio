// 外部で作られたメッシュへの加工（底面の平坦化・貫通穴）。形状カーネル（Manifold）の集合演算を使う。
//
// 前提: 閉じた立体であること（穴・向きの食い違いがあれば、先に repair で直す）。
// カーネルは「面のつながりが立体として成立するか」を確かめるが、自己交差は確かめない。
// 自己交差のあるメッシュへの加工の結果は保証できない（検査の「未検証」に出す）。
// 寸法は mm なので、大きさを決める操作（scale）のあとでだけ使える（順序の検証は asset.js）。
// 中空化（壁を残して中を抜く）は未実装: 任意のメッシュの内側へのオフセットが要り、いまのカーネルの演算では安定して作れない。

import { fromManifold, kernelReady, scope, toManifold } from '../kernel.js';
import { vec } from '../geometry/inspect.js';
import { checkMesh } from './check.js';

const { sub, cross } = vec;
const AXES = ['x', 'y', 'z'];
const HOLE_SEGMENTS = 64;

const bounds = (v) => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of v) {
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  return { min, max, size: max.map((value, k) => value - min[k]) };
};

function requireSolid(mesh, what) {
  if (!kernelReady()) throw new Error('形状カーネルが初期化されていません（先に loadKernel() を待ってください）。');
  const check = checkMesh(mesh);
  if (!check.watertight) throw new Error(`${what}は、閉じた立体にしか使えません。先に修復してください（穴・面の向き・面積ゼロの面を確認）。`);
  return check;
}

/** 造形面に接する面積（最も低い高さにあり、下を向いた面の合計）。 */
export function contactArea(mesh) {
  const { min, size } = bounds(mesh.v);
  const tolerance = Math.max(1e-6, size[2] * 1e-5);
  let area = 0;
  for (const [a, b, c] of mesh.f) {
    const A = mesh.v[a];
    const B = mesh.v[b];
    const C = mesh.v[c];
    if (A[2] - min[2] > tolerance || B[2] - min[2] > tolerance || C[2] - min[2] > tolerance) continue;
    const n = cross(sub(B, A), sub(C, A));
    if (n[2] < 0) area += Math.hypot(n[0], n[1], n[2]) / 2;
  }
  return area;
}

/**
 * 底を depth (mm) だけ切り落として、平らな接地面を作る。
 * @returns {{mesh: object, detail: {contactBefore: number, contactAfter: number, removedVolume: number}}}
 */
export function flattenBase(mesh, depth) {
  const check = requireSolid(mesh, '底面の平坦化');
  const { min, size } = bounds(mesh.v);
  if (depth >= size[2] * 0.9) throw new Error(`切り落とす高さ（${depth}mm）が、形の高さ（${size[2].toFixed(1)}mm）に対して大きすぎます。`);
  return scope((track) => {
    const cut = track(track(toManifold(mesh)).trimByPlane([0, 0, 1], min[2] + depth));
    if (cut.isEmpty()) throw new Error('平坦化の結果、形が残りませんでした。');
    const result = fromManifold(cut);
    return { mesh: result, detail: { contactBefore: contactArea(mesh), contactAfter: contactArea(result), removedVolume: check.volume - cut.volume() } };
  });
}

/** axis に沿った円柱（正多角柱）。面は外向き。座標の入れ替えは巡回置換なので、向きは変わらない。 */
function cylinderAlong(axis, centre, radius, from, to) {
  const k = AXES.indexOf(axis);
  const place = (u, w, t) => {
    const p = [0, 0, 0];
    p[(k + 1) % 3] = centre[(k + 1) % 3] + u;
    p[(k + 2) % 3] = centre[(k + 2) % 3] + w;
    p[k] = t;
    return p;
  };
  const v = [];
  for (let i = 0; i < HOLE_SEGMENTS; i++) {
    const angle = (2 * Math.PI * i) / HOLE_SEGMENTS;
    v.push(place(radius * Math.cos(angle), radius * Math.sin(angle), from));
  }
  for (let i = 0; i < HOLE_SEGMENTS; i++) {
    const angle = (2 * Math.PI * i) / HOLE_SEGMENTS;
    v.push(place(radius * Math.cos(angle), radius * Math.sin(angle), to));
  }
  const low = v.length;
  v.push(place(0, 0, from));
  const high = v.length;
  v.push(place(0, 0, to));
  const f = [];
  for (let i = 0; i < HOLE_SEGMENTS; i++) {
    const j = (i + 1) % HOLE_SEGMENTS;
    f.push([i, j, HOLE_SEGMENTS + j], [i, HOLE_SEGMENTS + j, HOLE_SEGMENTS + i]); // 側面
    f.push([low, j, i]); // 下の蓋
    f.push([high, HOLE_SEGMENTS + i, HOLE_SEGMENTS + j]); // 上の蓋
  }
  return { v, f };
}

/**
 * axis の向きに貫通する丸穴をあける。位置 at は、外寸の中心からのずれ (mm)。
 * axis が z なら [x, y]、x なら [y, z]、y なら [z, x] の順。
 * @returns {{mesh: object, detail: {removedVolume: number, genusBefore: number, genusAfter: number}}}
 */
export function drillHole(mesh, { axis, at, diameter }) {
  const check = requireSolid(mesh, '穴あけ');
  const { min, max, size } = bounds(mesh.v);
  const k = AXES.indexOf(axis);
  const centre = min.map((value, i) => (value + max[i]) / 2);
  centre[(k + 1) % 3] += at[0];
  centre[(k + 2) % 3] += at[1];
  const margin = Math.max(1, size[k] * 0.01);
  return scope((track) => {
    const solid = track(toManifold(mesh));
    const tool = track(toManifold(cylinderAlong(axis, centre, diameter / 2, min[k] - margin, max[k] + margin)));
    const result = track(solid.subtract(tool));
    if (result.isEmpty()) throw new Error('穴あけの結果、形が残りませんでした。');
    const removedVolume = check.volume - result.volume();
    if (!(removedVolume > 1e-6)) throw new Error('穴の位置が形に当たっていません。位置か直径を見直してください。');
    return { mesh: fromManifold(result), detail: { removedVolume, genusBefore: solid.genus(), genusAfter: result.genus() } };
  });
}

/**
 * 形状カーネルが、このメッシュを立体として受け取れるか。
 * @returns {boolean | null} カーネルが未初期化なら null（確かめていない）
 */
export function acceptedAsSolid(mesh) {
  if (!kernelReady()) return null;
  try {
    return scope((track) => {
      const solid = track(toManifold(mesh));
      return !solid.isEmpty();
    });
  } catch {
    return false;
  }
}
