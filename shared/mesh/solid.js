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
// 原点から離れた入力: カーネルは座標を float32（有効数字約 7 桁）で受け渡すので、座標 500 万 mm 付近では刻みが 0.5mm になり、
// 0.2mm の平坦化や直径 1mm の穴が丸めで消える・崩れる（Codex の指摘）。そこで、外接直方体の中心を原点へ移してから
// 検査・カーネルへの受け渡し・結果の確かめを行い、結果を元の位置へ戻して返す（返すメッシュは入力と同じ座標系）。
// さらに、カーネルが返したメッシュ自体で加工の結果を確かめる（平坦化: 底が指定の高さにあり、上端が変わらないこと。
// 穴あけ: 穴の中に頂点が無く、取り除いた体積が穴の大きさと合うこと）。合わなければ例外にする（適用しない）。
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
/**
 * カーネルが返したメッシュで加工の結果を確かめるときに許す、長さのずれ（形の外寸の最大値に対する比。1mm 未満の形は 1mm とみなす）。
 * 推定値: 原点付近へ移したあとの座標の大きさは外寸程度なので、float32 の丸め（相対 6e-8）に対して 100 倍以上の余裕がある。
 * 加工の寸法の刻み（0.1mm）よりは、外寸 1,000mm でも十分小さい（0.01mm）。ただし、加工の寸法（平坦化の深さ・穴の半径）の
 * 1/10 を超えては許さない（推定値。形が大きすぎて、加工の寸法そのものが丸めで消える場合を見逃さないため）。
 * 平坦化の体積のずれは、この長さ × 表面積まで許す。穴あけの体積のずれは、この長さ × 穴の表面積（と VOLUME_NOISE）まで許す。
 */
export const KERNEL_TOLERANCE = 1e-5;
const toleranceFor = (size, feature) => Math.min(KERNEL_TOLERANCE * Math.max(1, ...size), feature / 10);
/**
 * 穴あけの確かめで、体積の計算そのものの誤差として許す割合（加工前後の体積の絶対値の和に対する比）。推定値: カーネルが受け取った
 * float32 の座標で測った体積どうしの差は、実測で体積の 3e-10 倍以下（blobMesh 4 種 × 大きさ 5〜1,000mm と立方体 10〜5,000mm、56 件）。
 */
export const VOLUME_NOISE = 1e-8;

/** 符号つきの体積（原点を基準。原点付近へ移したメッシュに使う）。 */
function volumeOf(mesh) {
  let sum = 0;
  for (const [a, b, c] of mesh.f) {
    const [ax, ay, az] = mesh.v[a];
    const [bx, by, bz] = mesh.v[b];
    const [cx, cy, cz] = mesh.v[c];
    sum += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  return sum / 6;
}
/** カーネルが受け取る座標（float32 に丸めたもの）。 */
const asKernelSees = (mesh) => ({ v: mesh.v.map((p) => p.map(Math.fround)), f: mesh.f });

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
/** 面が使う頂点だけの外接直方体（使われない頂点は、カーネルの結果には残らないので比べない）。 */
const faceBounds = (mesh) => {
  const used = new Set();
  for (const t of mesh.f) for (const i of t) used.add(i);
  return bounds([...used].map((i) => mesh.v[i]));
};
const moved = (mesh, by) => ({ v: mesh.v.map((p) => [p[0] + by[0], p[1] + by[1], p[2] + by[2]]), f: mesh.f });
/** 外接直方体の中心を原点へ移したメッシュと、元へ戻すための移動量。 */
function centred(mesh) {
  const { min, max } = bounds(mesh.v);
  const centre = min.map((value, k) => (value + max[k]) / 2);
  return { local: moved(mesh, centre.map((x) => -x)), back: centre };
}
/** 原点付近で求めた検査結果を、元の座標系の値（外接直方体の最小・最大）に直す。ほかの項目は平行移動で変わらない。 */
const checkMovedBack = (check, back) => ({ ...check, min: check.min.map((x, k) => x + back[k]), max: check.max.map((x, k) => x + back[k]) });
const refuse = (what, reason) => new Error(`この${what}の結果を確かめると、${reason}。形状カーネルとの座標の受け渡し（float32）の丸めで形が変わった可能性があるため、適用しませんでした。`);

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
  const { local, back } = centred(mesh);
  const before = requireSolid(local, '底面の平坦化', known);
  const { min, size } = bounds(local.v);
  if (depth >= size[2] * 0.9) throw new Error(`切り落とす高さ（${depth}mm）が、形の高さ（${size[2].toFixed(1)}mm）に対して大きすぎます。`);
  const plane = min[2] + depth;
  const { result, removedVolume } = scope((track) => {
    const solid = track(toManifold(local));
    const cut = track(solid.trimByPlane([0, 0, 1], plane));
    if (cut.isEmpty()) throw new Error('平坦化の結果、形が残りませんでした。');
    return { result: fromManifold(cut), removedVolume: solid.volume() - cut.volume() };
  });
  if (!(removedVolume > FLATTEN_MIN_REMOVED)) {
    throw new Error(`切り落とす部分の体積がほぼ 0 です（${removedVolume.toFixed(4)} mm³）。底の位置に形が無いか、底が針のように細い可能性があります。平坦化は適用しませんでした。`);
  }
  const check = requireSolidResult(result, '平坦化');
  // 返ってきたメッシュ自体で確かめる: 底が切った高さにあり、上端は変わらず、取り除いた体積がカーネルの値と合う
  const tolerance = toleranceFor(size, depth);
  const was = faceBounds(local);
  const got = faceBounds(result);
  const shift = [got.min[2] - plane, got.max[2] - was.max[2]];
  if (Math.abs(shift[0]) > tolerance || Math.abs(shift[1]) > tolerance) {
    throw refuse('平坦化', `底が指定の高さから ${shift[0].toPrecision(3)}mm、上端が ${shift[1].toPrecision(3)}mm ずれています（許容 ${tolerance.toPrecision(2)}mm）`);
  }
  const measured = before.volume - check.volume;
  if (Math.abs(measured - removedVolume) > tolerance * (before.area + check.area)) {
    throw refuse('平坦化', `切り落とした体積が、カーネルの値 ${removedVolume.toFixed(3)} mm³ に対して、返ってきたメッシュでは ${measured.toFixed(3)} mm³ です`);
  }
  return {
    mesh: moved(result, back),
    check: checkMovedBack(check, back),
    detail: { contactBefore: contactArea(local), contactAfter: contactArea(result), removedVolume },
  };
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
  const { local, back } = centred(mesh);
  const check = requireSolid(local, '穴あけ', known);
  const { min, max, size } = bounds(local.v);
  const k = AXES.indexOf(axis);
  const centre = min.map((value, i) => (value + max[i]) / 2);
  centre[(k + 1) % 3] += at[0];
  centre[(k + 2) % 3] += at[1];
  const margin = Math.max(1, size[k] * 0.01);
  const radius = diameter / 2;
  const minimum = Math.PI * radius ** 2 * DRILL_MIN_DEPTH;
  const section = 0.5 * HOLE_SEGMENTS * radius ** 2 * Math.sin((2 * Math.PI) / HOLE_SEGMENTS); // 正多角形の断面積
  const length = size[k] + 2 * margin;
  const tolerance = toleranceFor(size, radius);
  const { result, removedVolume, toolVolume, genusBefore, genusAfter } = scope((track) => {
    const solid = track(toManifold(local));
    const tool = track(toManifold(cylinderAlong(axis, centre, radius, min[k] - margin, max[k] + margin)));
    const cut = track(solid.subtract(tool));
    if (cut.isEmpty()) throw new Error('穴あけの結果、形が残りませんでした。');
    const removed = solid.volume() - cut.volume();
    if (!(removed >= minimum)) {
      throw new Error(`穴の位置が形に当たっていません（取り除く体積 ${Math.max(0, removed).toFixed(3)} mm³ が、穴の断面積 × ${DRILL_MIN_DEPTH}mm = ${minimum.toFixed(3)} mm³ 未満で、外れているか、かすめているだけです）。位置か直径を見直してください。`);
    }
    return { result: fromManifold(cut), removedVolume: removed, toolVolume: tool.volume(), genusBefore: solid.genus(), genusAfter: cut.genus() };
  });
  // カーネルが受け取った穴の形（円柱）が、指定どおりの大きさか
  const toolArea = HOLE_SEGMENTS * 2 * radius * Math.sin(Math.PI / HOLE_SEGMENTS) * length + 2 * section;
  if (Math.abs(toolVolume - section * length) > tolerance * toolArea) {
    throw refuse('穴あけ', `穴の形の体積が ${toolVolume.toFixed(3)} mm³ で、指定の大きさ ${(section * length).toFixed(3)} mm³ と合いません`);
  }
  const after = requireSolidResult(result, '穴あけ');
  confirmDrilled(local, result, { axis, centre, radius, removedVolume, size: size[k], tolerance });
  const throughHoles = (genusAfter + after.shells) - (genusBefore + check.shells);
  return { mesh: moved(result, back), check: checkMovedBack(after, back), detail: { removedVolume, throughHoles, genusBefore, genusAfter } };
}

/**
 * 穴あけの結果を、カーネルが返したメッシュ自体で確かめる（合わなければ例外。適用しない）。
 * 1. 取り除いた体積（カーネルが受け取った float32 の座標で測った加工前の体積 − 返ってきたメッシュの体積）が、カーネルの値と合う。
 *    許す差は「tolerance × 穴の表面積（側面 + 両端）」と「VOLUME_NOISE × 体積」の和。形全体の表面積には比例させない
 *    （外寸 250mm の形に直径 1mm の穴なら、取り除く 196 mm³ に対して許す差は約 2 mm³。穴が丸ごと無い・大きく崩れた結果を見逃さない）。
 * 2. 取り除いた体積が、穴の大きさ（断面積 × 形の長さ）を超えない。
 * 3. 穴の中（正多角形の内接円より内側）に頂点が無い。
 * local は原点付近へ移した加工前のメッシュ、result はカーネルが返したメッシュ（同じ座標系）。size は穴の向きの形の長さ (mm)。
 * 前提: カーネル自身が穴を崩した場合（カーネルの値と返ってきたメッシュが同じように崩れている）は 1 では分からない（2・3 と、
 * 穴の形の体積の確かめで拾える範囲だけ）。
 */
export function confirmDrilled(local, result, { axis, centre, radius, removedVolume, size, tolerance }) {
  const k = AXES.indexOf(axis);
  const section = 0.5 * HOLE_SEGMENTS * radius ** 2 * Math.sin((2 * Math.PI) / HOLE_SEGMENTS);
  const holeArea = HOLE_SEGMENTS * 2 * radius * Math.sin(Math.PI / HOLE_SEGMENTS) * size + 2 * section;
  const before = volumeOf(asKernelSees(local));
  const now = volumeOf(result);
  const measured = before - now;
  const slack = tolerance * holeArea + VOLUME_NOISE * (Math.abs(before) + Math.abs(now));
  if (Math.abs(measured - removedVolume) > slack || measured > section * size + slack) {
    throw refuse('穴あけ', `取り除いた体積が、カーネルの値 ${removedVolume.toFixed(3)} mm³ に対して、返ってきたメッシュでは ${measured.toFixed(3)} mm³（許容 ${slack.toPrecision(2)} mm³、穴の大きさの上限 ${(section * size).toFixed(3)} mm³）です`);
  }
  const apothem = radius * Math.cos(Math.PI / HOLE_SEGMENTS);
  const [i1, i2] = [(k + 1) % 3, (k + 2) % 3];
  for (const p of result.v) {
    if (Math.hypot(p[i1] - centre[i1], p[i2] - centre[i2]) < apothem - tolerance) throw refuse('穴あけ', '穴の中に形の頂点が残っています');
  }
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
