// 外部で作られたメッシュへの加工（底面の平坦化・貫通穴）。形状カーネル（Manifold）の集合演算を使う。
//
// 前提: 閉じた立体であること（穴・向きの食い違いがあれば、先に repair で直す）。
// カーネルは「面のつながりが立体として成立するか」を確かめるが、自己交差は確かめない。
// 自己交差のあるメッシュへの加工の結果は保証できない（検査の「未検証」に出す）。
// 加工の結果も検査し直す: カーネルの出力にも面積ゼロの面などが出ることがある（40 万面の形に穴を 13 個あけたときに実測）。
// 立体として成立しない結果は返さず、例外にする（保存しない。書き出せない状態を作らない）。
// 体積の比較（当たったか・切り落としたか）は、同じ精度どうし = カーネルが受け取った加工前の形と、加工後の形の体積で行う
// （カーネルは座標を float32 で受け取るため、JS の float64 で測った体積と比べると、丸めの差を「取り除いた体積」と取り違える）。
// 寸法は mm なので、大きさを決める操作（scale）のあとでだけ使える（順序の検証は asset.js）。
// 中空化（壁を残して中を抜く）は未実装: 任意のメッシュの内側へのオフセットが要り、いまのカーネルの演算では安定して作れない。

import { fromManifold, kernelReady, scope, toManifold } from '../kernel.js';
import { vec } from '../geometry/inspect.js';
import { checkMesh, meshIssues } from './check.js';

const { sub, cross } = vec;
const AXES = ['x', 'y', 'z'];
const HOLE_SEGMENTS = 64;
/**
 * 穴が形に「当たった」とみなす深さ (mm)。取り除いた体積が、穴の断面積 × この深さ未満なら、当たっていない（かすめただけ）として断る。
 * 0.1mm は、float32 の丸めの差（100mm 前後の形で 1e-5 mm 程度）より十分大きく、ノズル径（0.4mm）より小さい。
 */
export const DRILL_MIN_DEPTH = 0.1;
/** 平坦化で、切り落とした体積がこれ以下 (mm³) なら「何も切り落としていない」として断る（0.1mm 角の立方体の体積）。 */
export const FLATTEN_MIN_REMOVED = 1e-3;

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

/** known は、同じメッシュの検査結果が手元にあるとき（直前の加工の結果）に渡す。もう一度は検査しない。 */
function requireSolid(mesh, what, known = null) {
  if (!kernelReady()) throw new Error('形状カーネルが初期化されていません（先に loadKernel() を待ってください）。');
  const check = known ?? checkMesh(mesh);
  if (!check.watertight) throw new Error(`${what}は、閉じた立体にしか使えません。先に修復してください（穴・面の向き・面積ゼロの面を確認）。`);
  return check;
}

/** 加工の結果を検査し直す。立体として成立しなければ例外（適用しない）。 */
function requireSolidResult(mesh, what) {
  const check = checkMesh(mesh);
  if (!check.watertight) {
    const reasons = meshIssues(check).filter((issue) => issue.level === 'error').map((issue) => issue.text).join(' ');
    throw new Error(`この${what}の結果は立体として成立しないため、適用しませんでした（${reasons}）。位置や大きさを少し変えると成立することがあります。`);
  }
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
 * @param {{check?: object}} [options] check: 同じメッシュの検査結果（あれば検査を省く）
 * @returns {{mesh: object, check: object, detail: {contactBefore: number, contactAfter: number, removedVolume: number}}}
 *   check は結果のメッシュの検査結果（閉じた立体であることを確かめ済み）
 */
export function flattenBase(mesh, depth, { check: known = null } = {}) {
  requireSolid(mesh, '底面の平坦化', known);
  const { min, size } = bounds(mesh.v);
  if (depth >= size[2] * 0.9) throw new Error(`切り落とす高さ（${depth}mm）が、形の高さ（${size[2].toFixed(1)}mm）に対して大きすぎます。`);
  const { result, removedVolume } = scope((track) => {
    const solid = track(toManifold(mesh));
    const cut = track(solid.trimByPlane([0, 0, 1], min[2] + depth));
    if (cut.isEmpty()) throw new Error('平坦化の結果、形が残りませんでした。');
    return { result: fromManifold(cut), removedVolume: solid.volume() - cut.volume() };
  });
  if (!(removedVolume > FLATTEN_MIN_REMOVED)) {
    throw new Error(`切り落とす部分の体積がほぼ 0 です（${removedVolume.toFixed(4)} mm³）。底の位置に形が無いか、底が針のように細い可能性があります。平坦化は適用しませんでした。`);
  }
  const check = requireSolidResult(result, '平坦化');
  return { mesh: result, check, detail: { contactBefore: contactArea(mesh), contactAfter: contactArea(result), removedVolume } };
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
 * @param {{check?: object}} [options] check: 同じメッシュの検査結果（あれば検査を省く）
 * @returns {{mesh: object, check: object, detail: {removedVolume: number, throughHoles: number, genusBefore: number, genusAfter: number}}}
 *   throughHoles は、この穴あけで増えた貫通の数（取っ手の数の差）。カーネルの genus は「1 − オイラー標数 / 2」で、
 *   閉じた面（シェル）が複数あると負になり得るので、シェルの数で補正して求める: 貫通の数 = genus + シェルの数 − 1。
 *   穴で形の一部が切り離された（シェルが増えた）だけなら 0。genusBefore / genusAfter はカーネルの値そのもの（貫通の数ではない）。
 */
export function drillHole(mesh, { axis, at, diameter }, { check: known = null } = {}) {
  const check = requireSolid(mesh, '穴あけ', known);
  const { min, max, size } = bounds(mesh.v);
  const k = AXES.indexOf(axis);
  const centre = min.map((value, i) => (value + max[i]) / 2);
  centre[(k + 1) % 3] += at[0];
  centre[(k + 2) % 3] += at[1];
  const margin = Math.max(1, size[k] * 0.01);
  const minimum = Math.PI * (diameter / 2) ** 2 * DRILL_MIN_DEPTH;
  const { result, removedVolume, genusBefore, genusAfter } = scope((track) => {
    const solid = track(toManifold(mesh));
    const tool = track(toManifold(cylinderAlong(axis, centre, diameter / 2, min[k] - margin, max[k] + margin)));
    const cut = track(solid.subtract(tool));
    if (cut.isEmpty()) throw new Error('穴あけの結果、形が残りませんでした。');
    const removed = solid.volume() - cut.volume();
    if (!(removed >= minimum)) {
      throw new Error(`穴の位置が形に当たっていません（取り除く体積 ${Math.max(0, removed).toFixed(3)} mm³ が、穴の断面積 × ${DRILL_MIN_DEPTH}mm = ${minimum.toFixed(3)} mm³ 未満で、外れているか、かすめているだけです）。位置か直径を見直してください。`);
    }
    return { result: fromManifold(cut), removedVolume: removed, genusBefore: solid.genus(), genusAfter: cut.genus() };
  });
  const after = requireSolidResult(result, '穴あけ');
  const throughHoles = (genusAfter + after.shells) - (genusBefore + check.shells);
  return { mesh: result, check: after, detail: { removedVolume, throughHoles, genusBefore, genusAfter } };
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
