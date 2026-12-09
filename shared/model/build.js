// 設計モデル → 部品ごとのメッシュ。
//   1. 曲面（外側と空洞の輪）は shape.js が数式で作り、loftCup で閉じる（カーネル不要）
//   2. 穴・切り欠き・仕切りがある部品だけ、カーネルのブーリアン演算を通す
//   3. measure を指定したときは、カーネルで体積・部品数・肉厚（レイによる標本）・部品間のすき間を実測する
// 乱数・時刻・外部入力を使わないので、同じモデルからは同じメッシュが得られる。
import { loftCup, loftSolid } from '../geometry/loft.js';
import { fromManifold, kernel, kernelReady, scope, toManifold } from '../kernel.js';
import { FEATURE_KINDS, ROLES } from './schema.js';
import { CHAMFER_RUN, RESOLUTION, fitWall, footprintLevels, outsetPolar, partGeometry, profileCurve, resolutionFor } from './shape.js';

const TAU = Math.PI * 2;
const PLATE_GAP = 8; // プレート上で部品を並べる間隔 (mm)
const WALL_SAMPLES = 1500;
const WALL_REACH = 40; // 肉厚の標本でレイを飛ばす距離 (mm)
const WALL_FACING = 0.9; // 肉厚として数える、向かい合う面の法線の内積の下限
const WELD = 0.001; // これより近い頂点は同じ点として整理する (mm)。造形の分解能より 2 桁小さい

/** 形として成立しない組み合わせ（利用者に伝える文言を持つ）。 */
export class ModelError extends Error {
  constructor(message, partId = null) {
    super(message);
    this.name = 'ModelError';
    this.partId = partId;
  }
}

export const hasFeatures = (model) => model.parts.some((part) => FEATURE_KINDS.some((kind) => part.features[kind]));
/** このモデルを作るのにカーネルが要るか（穴・仕切り・切り欠きがあるとき）。 */
export const needsKernel = hasFeatures;

const extent = (ring, axis) => {
  let lo = Infinity;
  let hi = -Infinity;
  for (const point of ring) { if (point[axis] < lo) lo = point[axis]; if (point[axis] > hi) hi = point[axis]; }
  return [lo, hi];
};

/** 輪（[x, y, z] の列）の、点 c から最も近い頂点までの水平距離。 */
function nearest(ring, [cx, cy]) {
  let best = Infinity;
  for (const p of ring) { const d = Math.hypot(p[0] - cx, p[1] - cy); if (d < best) best = d; }
  return best;
}

/** 仕切り板の中心線の位置（X に並ぶ列の境目と、Y に並ぶ行の境目）。 */
function dividerLines(part, g) {
  const { columns, rows } = part.features.dividers;
  const [xlo, xhi] = extent(g.cavity[0], 0);
  const [ylo, yhi] = extent(g.cavity[0], 1);
  const xs = [];
  const ys = [];
  for (let k = 1; k < columns; k++) xs.push(xlo + (xhi - xlo) * k / columns);
  for (let k = 1; k < rows; k++) ys.push(ylo + (yhi - ylo) * k / rows);
  return { xs, ys, span: [xhi - xlo, yhi - ylo] };
}

function drainHoles(part, g, track) {
  const { Manifold } = kernel();
  const { count, diameter, spread } = part.features.drain;
  // 穴を開けてよいのは、内側の床と外側の平らな底（面取り・絞りの内側）の両方に収まる範囲。
  // 内側の床だけで決めると、底がすぼまった形や大きな面取りで、穴が斜めの面を破って壁を薄くする。
  const reach = Math.min(Math.min(...g.floor.radii), nearest(g.outer[0], g.floor.centre));
  const ring = spread * reach;
  const onRing = count === 1 ? 0 : count % 2 ? count - 1 : count;
  if (onRing) {
    if (ring + diameter / 2 > reach - 1.5) throw new ModelError('排水穴が底からはみ出します。穴の広がりか直径を小さくしてください。', part.id);
    if (2 * ring * Math.sin(Math.PI / onRing) < diameter + 2) throw new ModelError('排水穴どうしが近すぎます。穴の数か直径を減らすか、広がりを大きくしてください。', part.id);
    if (count % 2 && ring < diameter + 2) throw new ModelError('中央の排水穴と周囲の穴が近すぎます。広がりを大きくするか、直径を小さくしてください。', part.id);
  } else if (diameter / 2 > reach - 1.5) throw new ModelError('排水穴が底より大きくなります。直径を小さくしてください。', part.id);
  const [cx, cy] = g.floor.centre;
  const centres = count === 1 || count % 2 ? [[cx, cy]] : [];
  for (let k = 0; k < onRing; k++) centres.push([cx + ring * Math.cos(TAU * k / onRing), cy + ring * Math.sin(TAU * k / onRing)]);
  if (part.features.dividers) {
    // 仕切り板の真下に隠れる穴は、水の通り道にならない。板の両側のどちらかに 1.5mm 以上開いていること。
    const { xs, ys } = dividerLines(part, g);
    const half = part.features.dividers.thickness / 2;
    const open = (centre, line) => Math.max(line - half - (centre - diameter / 2), centre + diameter / 2 - (line + half));
    for (const [x, y] of centres) {
      if (xs.some((line) => open(x, line) < 1.5) || ys.some((line) => open(y, line) < 1.5)) {
        throw new ModelError('排水穴が仕切りの真下に隠れます。穴の数・広がり・直径か、仕切りの列・行・厚さを変えてください。', part.id);
      }
    }
  }
  const segments = Math.max(24, Math.round(diameter * 4));
  const holes = centres.map(([x, y]) => track(track(Manifold.cylinder(part.form.base + 2, diameter / 2, diameter / 2, segments)).translate(x, y, -1)));
  return track(Manifold.union(holes));
}

/** 断面が (y, z) 平面の多角形で、X 方向へ押し出した柱。 */
function prismAlongX(polygon, x0, x1) {
  const rings = [polygon.map(([y, z]) => [x0, y, z]), polygon.map(([y, z]) => [x1, y, z])];
  const mesh = loftSolid(rings);
  // 向きを体積の符号で確かめ、内向きなら面を反転する。
  let volume = 0;
  for (const [a, b, c] of mesh.f) {
    const A = mesh.v[a]; const B = mesh.v[b]; const C = mesh.v[c];
    volume += A[0] * (B[1] * C[2] - B[2] * C[1]) - A[1] * (B[0] * C[2] - B[2] * C[0]) + A[2] * (B[0] * C[1] - B[1] * C[0]);
  }
  if (volume < 0) for (const face of mesh.f) face.reverse();
  return mesh;
}

function gripNotches(part, g, track) {
  const { Manifold } = kernel();
  const { width, depth } = part.features.grips;
  const H = part.form.height;
  const [, cy] = g.top.centre;
  if (depth > H - part.form.base - 2) throw new ModelError('持ち手の切り欠きが深すぎます。深さを小さくしてください。', part.id);
  // 切り欠きが通る高さ（縁から深さぶん下まで）の輪をすべて調べる。縁の輪郭だけで決めると、
  // 傾いた形や口のすぼまった形で、下のほうの壁を切り残す。
  const from = H - depth - 1e-6;
  const span = { narrow: Infinity, left: [Infinity, -Infinity], right: [Infinity, -Infinity] };
  const band = width / 2 + 0.5;
  g.levels.forEach((z, j) => {
    if (z < from && (g.levels[j + 1] ?? H) < from) return; // 切り欠きの底より下（底をまたぐ 1 段は含める）
    const outer = g.outer[j];
    const cavity = g.cavity[j - (g.outer.length - g.cavity.length)];
    if (!cavity) return;
    const [ylo, yhi] = extent(cavity, 1);
    span.narrow = Math.min(span.narrow, yhi - ylo);
    const [mx] = g.centre(z);
    for (const [ring, inner] of [[outer, false], [cavity, true]]) {
      for (const [x, y] of ring) {
        if (Math.abs(y - cy) > band) continue;
        const side = x >= mx ? span.right : span.left;
        // 右の壁: 内側の面の最小 x 〜 外側の面の最大 x（左は逆）
        if (x >= mx) { if (inner) side[0] = Math.min(side[0], x); else side[1] = Math.max(side[1], x); }
        else if (inner) side[1] = Math.max(side[1], x); else side[0] = Math.min(side[0], x);
      }
    }
  });
  if (width > 0.7 * span.narrow) throw new ModelError('持ち手の切り欠きが縁に対して広すぎます。幅を小さくしてください。', part.id);
  if (![...span.left, ...span.right].every(Number.isFinite) || cy - band < extent(g.top.cavity, 1)[0] || cy + band > extent(g.top.cavity, 1)[1]) {
    throw new ModelError('持ち手の切り欠きを入れる壁が見つかりません。傾きやひねりを小さくするか、切り欠きを浅くしてください。', part.id);
  }
  // U 字: 底を楕円弧で丸め、縁の上まで抜く（上向きに開いているのでオーバーハングにならない）。
  const rise = Math.min(depth, width / 2);
  const zc = H - depth + rise;
  const polygon = [];
  const steps = 24;
  for (let i = 0; i <= steps; i++) {
    const a = Math.PI + Math.PI * i / steps; // 左端 → 底 → 右端
    polygon.push([cy + (width / 2) * Math.cos(a), zc + rise * Math.sin(a)]);
  }
  polygon.push([cy + width / 2, H + 1], [cy - width / 2, H + 1]);
  // 壁の内側の面より 1mm 内から、外側の面の 5mm 外まで（仕切りの端もここで一緒に切れる）。
  const right = track(toManifold(prismAlongX(polygon, span.right[0] - 1, span.right[1] + 5)));
  const left = track(toManifold(prismAlongX(polygon, span.left[0] - 5, span.left[1] + 1)));
  return track(Manifold.union([right, left]));
}

function dividerWalls(part, g, track) {
  const { Manifold } = kernel();
  const { columns, rows, thickness, height } = part.features.dividers;
  const { base } = part.form;
  const { xs, ys, span } = dividerLines(part, g);
  const cell = (length, n) => (length - (n - 1) * thickness) / n;
  if (cell(span[0], columns) < 8 || cell(span[1], rows) < 8) throw new ModelError('仕切りの区画が狭すぎます（1 区画 8mm 未満）。列・行を減らすか、仕切りを薄くしてください。', part.id);
  if (columns === 1 && rows === 1) return null;
  const sink = Math.min(0.6, base / 2); // 底へ少し沈めて、床と確実に一体化させる
  const tall = sink + height * (part.form.height - base);
  // 頂点を引数に展開しない（Math.max(...数十万点) は処理系の引数の上限を超えて例外になる）。
  let far = 0;
  for (const ring of g.outer) for (const p of ring) { const d = Math.hypot(p[0], p[1]); if (d > far) far = d; }
  const reach = 2 * far + 10;
  const slabs = [];
  for (const x of xs) slabs.push(track(track(Manifold.cube([thickness, reach, tall], true)).translate(x, 0, base - sink + tall / 2)));
  for (const y of ys) slabs.push(track(track(Manifold.cube([reach, thickness, tall], true)).translate(0, y, base - sink + tall / 2)));
  // 外形の内側だけを残す。壁に食い込む形で重なるので、和を取ると壁と一体になる。
  const envelope = track(toManifold(loftSolid(g.outer)));
  return track(track(Manifold.union(slabs)).intersect(envelope));
}

function hasDegenerate(mesh) {
  for (const [a, b, c] of mesh.f) {
    const A = mesh.v[a]; const B = mesh.v[b]; const C = mesh.v[c];
    const x = (B[1] - A[1]) * (C[2] - A[2]) - (B[2] - A[2]) * (C[1] - A[1]);
    const y = (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]);
    const z = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]);
    if (Math.hypot(x, y, z) < 1e-9) return true;
  }
  return false;
}

/** レイで肉厚を標本調査する。面の重心から内向きに飛ばし、向かい側の面までの距離を測る。 */
function sampleWall(solid, mesh) {
  const stride = Math.max(1, Math.floor(mesh.f.length / WALL_SAMPLES));
  let min = Infinity;
  let at = null;
  let samples = 0;
  for (let i = 0; i < mesh.f.length; i += stride) {
    const [a, b, c] = mesh.f[i];
    const A = mesh.v[a]; const B = mesh.v[b]; const C = mesh.v[c];
    const n = [
      (B[1] - A[1]) * (C[2] - A[2]) - (B[2] - A[2]) * (C[1] - A[1]),
      (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]),
      (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]),
    ];
    const length = Math.hypot(n[0], n[1], n[2]);
    if (length < 1e-6) continue;
    for (let k = 0; k < 3; k++) n[k] /= length;
    const centre = [(A[0] + B[0] + C[0]) / 3, (A[1] + B[1] + C[1]) / 3, (A[2] + B[2] + C[2]) / 3];
    const start = 0.01;
    const origin = centre.map((x, k) => x - n[k] * start);
    const end = centre.map((x, k) => x - n[k] * WALL_REACH);
    samples++;
    for (const hit of solid.rayCast(origin, end)) {
      // ほぼ平行に向かい合う面（法線のなす角が約 26° 以内）だけを肉厚として数える。
      // 縁や切り欠きの角のように 2 面が斜めに交わる稜線（くさび形の刃先）は、壁の薄さではないので除く。
      const facing = -(hit.normal[0] * n[0] + hit.normal[1] * n[1] + hit.normal[2] * n[2]);
      if (facing < WALL_FACING) continue;
      const thickness = Math.hypot(hit.position[0] - centre[0], hit.position[1] - centre[1], hit.position[2] - centre[2]);
      if (thickness < min) { min = thickness; at = centre; }
      break;
    }
  }
  return { min: Number.isFinite(min) ? min : null, at, samples, reach: WALL_REACH };
}

function buildPart(part, quality, outline, measure, cells) {
  const g = partGeometry(part, quality, outline, cells);
  if (g.problems.length) throw new ModelError(g.problems[0], part.id);
  const { wall, base, chamfer } = part.form;
  // 面取りの斜面と空洞の角との距離が、肉厚・底厚の薄いほうを下回らないこと。
  const corner = (wall + CHAMFER_RUN * (base - chamfer)) / Math.hypot(1, CHAMFER_RUN);
  if (chamfer >= base || corner < Math.min(wall, base) - 1e-6) throw new ModelError('底の面取りが大きく、底の角が薄くなります。面取りを小さくするか、底を厚くしてください。', part.id);
  if (part.form.base > part.form.height - 3) throw new ModelError('底厚が高さに対して厚すぎます。', part.id);
  const shell = loftCup(g.outer, g.cavity);
  const featured = FEATURE_KINDS.some((kind) => part.features[kind]);
  if (!featured && !measure) return { geometry: g, mesh: shell, metrics: null, coarse: g.capped };
  if (!kernelReady()) throw new Error('形状カーネルが初期化されていません（先に loadKernel() を待ってください）。');

  return scope((track) => {
    let solid = track(toManifold(shell));
    // 足す加工（仕切り）を先に、削る加工（排水穴・切り欠き）を後にする。
    // 逆の順だと、仕切りが開けた穴をふさぎ、切り欠きの中に仕切りの端が残る。
    if (part.features.dividers) {
      const walls = dividerWalls(part, g, track);
      if (walls) solid = track(solid.add(walls));
    }
    if (part.features.drain) solid = track(solid.subtract(drainHoles(part, g, track)));
    if (part.features.grips) solid = track(solid.subtract(gripNotches(part, g, track)));
    // ブーリアン演算の交線には、単精度へ落とすと 1 点に潰れるほど近い頂点が残ることがある。
    // カーネルの simplify（許容差は立体の精度と同じ）で面積ゼロの面を取り除く。
    if (featured) solid = track(solid.simplify(WELD));
    if (solid.isEmpty()) throw new ModelError('加工の結果、形が残りませんでした。', part.id);
    let mesh = featured ? fromManifold(solid) : shell;
    if (featured && hasDegenerate(mesh)) {
      // 倍精度では別の点でも、出力の単精度で重なることがある。出力した座標で作り直してもう一度整理する。
      solid = track(track(toManifold(mesh)).simplify(WELD));
      mesh = fromManifold(solid);
    }
    let metrics = null;
    if (measure) {
      const pieces = solid.decompose();
      const components = pieces.length;
      for (const piece of pieces) piece.delete();
      metrics = { volume: solid.volume(), area: solid.surfaceArea(), genus: solid.genus(), components, wall: sampleWall(solid, mesh) };
    }
    return { geometry: g, mesh, metrics, coarse: g.capped };
  });
}

const bounds = (mesh) => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of mesh.v) for (let i = 0; i < 3; i++) { if (p[i] < min[i]) min[i] = p[i]; if (p[i] > max[i]) max[i] = p[i]; }
  return { min, max };
};

const moved = (mesh, [dx, dy, dz]) => ({ v: mesh.v.map(([x, y, z]) => [x + dx, y + dy, z + dz]), f: mesh.f });

export function mergeMeshes(meshes) {
  const v = [];
  const f = [];
  for (const mesh of meshes) {
    const offset = v.length;
    for (const point of mesh.v) v.push(point);
    for (const [a, b, c] of mesh.f) f.push([a + offset, b + offset, c + offset]);
  }
  return { v, f };
}

/**
 * 合わせる部品（受け皿）の「空洞の床の輪郭」を、相手の足元から決める。
 * 受け皿の壁は上へ開く（または閉じる）ので、受け皿の内側に入るすべての高さで
 * 相手とのすき間が clearance 以上になり、どこかの高さでちょうど clearance になる輪郭を選ぶ。
 */
function fitOutline(part, target) {
  const { form } = part;
  const scale = profileCurve(part.profile);
  const reference = scale(form.base / form.height);
  const levels = footprintLevels(target, form.height - form.base);
  let outline = null;
  levels.forEach(({ z, radii }, j) => {
    const k = scale((form.base + z) / form.height) / reference; // 床に対する、その高さでの広がり
    // すき間は面に垂直な距離で確保する。相手の壁が傾いているぶん、水平方向には少し広げる。
    const below = levels[Math.max(0, j - 1)];
    const above = levels[Math.min(levels.length - 1, j + 1)];
    const rise = above.z - below.z;
    const clearances = radii.map((_, i) => {
      const slope = rise > 0 ? Math.min(1, Math.abs(above.radii[i] - below.radii[i]) / rise) : 0;
      return part.fit.clearance * Math.sqrt(1 + slope * slope);
    });
    const needed = outsetPolar(radii, clearances).map((r) => (r - (k - 1) * fitWall(part)) / k);
    outline = outline ? outline.map((r, i) => Math.max(r, needed[i])) : needed;
  });
  return outline;
}

/** 合わせる部品と相手の、横方向のすき間と重なりを実測する。 */
function measureFit(fitted, target) {
  const lift = fitted.part.form.base;
  const rim = fitted.part.form.height;
  return scope((track) => {
    const dish = track(toManifold(fitted.mesh));
    // 相手は受け皿の縁より少し上までで十分（全体を使うと最短距離の探索が数秒かかる）。
    const body = track(track(track(toManifold(target.mesh)).translate(0, 0, lift)).trimByPlane([0, 0, -1], -(rim + 2)));
    const overlap = track(dish.intersect(body));
    // 床に載っているので全体の最短距離は 0。壁とのすき間を見るため、床より少し上だけを残して測る。
    const wall = track(dish.trimByPlane([0, 0, 1], lift + 0.5));
    const side = track(body.trimByPlane([0, 0, 1], lift + 0.5));
    // 探索距離を広げるほど遅くなる（5mm で約 1 秒）。要求値の少し先までを調べ、それ以上は「以上」と報告する。
    const search = fitted.part.fit.clearance * 1.5 + 1;
    const gap = wall.isEmpty() || side.isEmpty() ? null : side.minGap(wall, search);
    return { part: fitted.part.id, to: target.part.id, requested: fitted.part.fit.clearance, gap, gapSearch: search, interference: Math.max(0, overlap.volume()) };
  });
}

/**
 * 造形用の並べ方を決める（各部品の plate に移動量を入れる）。
 * 横一列と斜め一列の 2 通りを比べ、全体の外接正方形が小さいほうを選ぶ。
 * 丸い部品どうしは斜めに置くと詰められる（直径 152mm と 128mm が 256mm 角のプレートに収まる）。
 */
function layoutPlate(parts) {
  const centre = (p) => [(p.bounds.min[0] + p.bounds.max[0]) / 2, (p.bounds.min[1] + p.bounds.max[1]) / 2];
  const size = (p, axis) => p.bounds.max[axis] - p.bounds.min[axis];
  const row = () => {
    const total = parts.reduce((sum, p) => sum + size(p, 0), 0) + PLATE_GAP * (parts.length - 1);
    let cursor = -total / 2;
    const offsets = parts.map((p) => {
      const offset = [cursor - p.bounds.min[0], -centre(p)[1], 0];
      cursor += size(p, 0) + PLATE_GAP;
      return offset;
    });
    return { offsets, extent: Math.max(total, ...parts.map((p) => size(p, 1))) };
  };
  const diagonal = () => {
    // 部品を包む円（外接矩形の中心から最も遠い頂点まで）どうしが、すき間をあけて接するように斜めへ並べる。
    const radii = parts.map((p) => {
      const [cx, cy] = centre(p);
      let r = 0;
      for (const [x, y] of p.mesh.v) r = Math.max(r, Math.hypot(x - cx, y - cy));
      return r;
    });
    const along = [0];
    for (let i = 1; i < parts.length; i++) along.push(along[i - 1] + (radii[i - 1] + radii[i] + PLATE_GAP) / Math.SQRT2);
    const lo = Math.min(...along.map((a, i) => a - radii[i]));
    const hi = Math.max(...along.map((a, i) => a + radii[i]));
    const mid = (lo + hi) / 2;
    return { offsets: parts.map((p, i) => [along[i] - mid - centre(p)[0], along[i] - mid - centre(p)[1], 0]), extent: hi - lo };
  };
  const best = parts.length > 1 ? [row(), diagonal()].reduce((a, b) => (b.extent < a.extent - 1e-9 ? b : a)) : row();
  parts.forEach((p, i) => { p.plate = best.offsets[i]; });
}

/**
 * @param {object} model 検証済みの設計モデル（version 2）
 * @param {{quality?: 'preview'|'export', measure?: boolean}} options
 * @returns {{parts: object[], fits: object[]}} parts[i].mesh は部品単体（底が z = 0）
 */
export function buildModel(model, { quality = 'export', measure = false } = {}) {
  const built = new Map();
  const order = [...model.parts].sort((a, b) => Number(Boolean(a.fit)) - Number(Boolean(b.fit)));
  // 三角形の予算: 部品が望む分割の合計が上限を超えるときだけ、望む量に比例して割り当て直す。
  const budget = (RESOLUTION[quality] ?? RESOLUTION.export).cells;
  const wanted = new Map(model.parts.map((part) => { const r = resolutionFor(part, quality, Infinity); return [part.id, r.around * r.up]; }));
  const total = [...wanted.values()].reduce((sum, n) => sum + n, 0);
  const cellsFor = (part) => (total > budget ? Math.floor(budget * wanted.get(part.id) / total) : budget);
  for (const part of order) {
    let outline = null;
    if (part.fit) {
      const target = built.get(part.fit.to);
      if (!target) throw new ModelError(`合わせる相手の部品（${part.fit.to}）がありません。`, part.id);
      outline = { radii: fitOutline(part, target.geometry) };
    }
    built.set(part.id, { part, ...buildPart(part, quality, outline, measure, cellsFor(part)) });
  }

  // 組み立て姿勢: 合わせる部品（受け皿）の床に相手を載せる。プレート姿勢: 部品を横一列に並べる。
  const lifts = new Map(model.parts.map((part) => [part.id, 0]));
  for (const part of model.parts) if (part.fit) lifts.set(part.fit.to, part.form.base);
  const parts = model.parts.map((part) => {
    const { mesh, metrics, coarse } = built.get(part.id);
    return { id: part.id, role: part.role, label: ROLES.find((role) => role.id === part.role)?.label ?? part.id, mesh, bounds: bounds(mesh), metrics, coarse, assembled: [0, 0, lifts.get(part.id)], plate: [0, 0, 0] };
  });
  layoutPlate(parts);
  const fits = measure
    ? model.parts.filter((part) => part.fit).map((part) => measureFit(built.get(part.id), built.get(part.fit.to)))
    : [];
  return { parts, fits };
}

/** 表示・GLB 用（使うときの組み立て姿勢）。 */
export const assembledMesh = (result) => mergeMeshes(result.parts.map((part) => moved(part.mesh, part.assembled)));
/** 造形用（各部品の底を z = 0 に置いて並べた姿勢）。 */
export const plateMesh = (result) => mergeMeshes(result.parts.map((part) => moved(part.mesh, part.plate)));
export const placedMesh = (part, pose = 'plate') => moved(part.mesh, part[pose]);
