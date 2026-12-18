// 部品 1 つの曲面を、決定論的な数式だけで作る（カーネル不要・乱数は種から再現）。
//
// すべての水平断面を「その高さの中心から見た極座標 r(θ)」で表す。こうすると
//   - どの断面も中心から見て星形なので、輪を積んだ立体は自己交差しない（構成上の性質）
//   - 外側と内側（空洞）の輪の頂点数がそろい、既存の loftCup でそのまま閉じられる
// 表現できないのは、同じ方向に面が 2 回現れる形（取っ手の輪、逆テーパーの袋口など）。
import { SURFACE_KINDS } from './schema.js';

const TAU = Math.PI * 2;
const rad = (deg) => deg * Math.PI / 180;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

export const CHAMFER_RUN = 0.6;

// cells は、モデル全体で使ってよい格子の数（周方向 × 高さ方向の合計）。三角形はおよそその 4 倍になる。
// 値の組み合わせ（細かい模様 × 大きなひねり × 複数部品）で三角形が際限なく増えないようにする上限で、
// 超える分は build.js が部品ごとの割り当てに直し、ここで分割を粗くする（形は拒否しない）。
export const RESOLUTION = {
  preview: { around: 96, up: 40, perPeriod: 6, maxAround: 384, maxUp: 120, cells: 30000 },
  export: { around: 192, up: 96, perPeriod: 10, maxAround: 720, maxUp: 320, cells: 72000 },
};
const MIN_PER_PERIOD = 4;
/** 外形の半径の下限 (mm)。これを下回る高さがあると、輪が裏返る・針のように細くなる。 */
export const MIN_OUTER_RADIUS = 4;

/** 種から決まる擬似乱数（mulberry32）。Math.random は使わない。 */
function prng(seed) {
  let a = (seed * 0x9e3779b1) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 高さ方向の輪郭曲線。制御点を単調 3 次補間（PCHIP）でつなぐ。
 * スプラインと違って制御点の間で行き過ぎない（＝指定していないふくらみが出ない）。
 */
export function profileCurve(points) {
  const n = points.length;
  const x = points.map((p) => p.at);
  const y = points.map((p) => p.scale);
  const h = [];
  const d = [];
  for (let i = 0; i < n - 1; i++) { h.push(x[i + 1] - x[i]); d.push((y[i + 1] - y[i]) / h[i]); }
  const m = new Array(n).fill(0);
  if (n === 2) m[0] = m[1] = d[0];
  else {
    for (let i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) m[i] = 0;
      else {
        const w1 = 2 * h[i] + h[i - 1];
        const w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
      }
    }
    const end = (h0, h1, d0, d1) => {
      let v = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
      if (Math.sign(v) !== Math.sign(d0)) v = 0;
      else if (Math.sign(d0) !== Math.sign(d1) && Math.abs(v) > 3 * Math.abs(d0)) v = 3 * d0;
      return v;
    };
    m[0] = end(h[0], h[1], d[0], d[1]);
    m[n - 1] = end(h[n - 2], h[n - 3], d[n - 2], d[n - 3]);
  }
  return (t) => {
    const u = clamp(t, 0, 1);
    let i = 0;
    while (i < n - 2 && u > x[i + 1]) i++;
    const s = (u - x[i]) / h[i];
    const s2 = s * s;
    const s3 = s2 * s;
    return (2 * s3 - 3 * s2 + 1) * y[i] + (s3 - 2 * s2 + s) * h[i] * m[i] + (-2 * s3 + 3 * s2) * y[i + 1] + (s3 - s2) * h[i] * m[i + 1];
  };
}

/** 断面の超楕円 |x/a|^n + |y/b|^n = 1 の指数 n。角ばり 0 で 2（楕円）、1 で 10（角の丸い四角。角は直角にならない）。 */
export const sectionExponent = (squareness) => 2 / (1 - 0.8 * clamp(squareness, 0, 1));

/** 断面の基本形。角ばり 0 で楕円、1 に近づくほど角丸の四角（超楕円）。 */
function superellipse(a, b, squareness, phi) {
  const n = sectionExponent(squareness);
  const c = Math.abs(Math.cos(phi)) / a;
  const s = Math.abs(Math.sin(phi)) / b;
  return (c ** n + s ** n) ** (-1 / n);
}

/** ゆらぎ（低い周波数の重ね合わせ）。最大でも基準の断面を超えないよう、実際の最大値で正規化する。 */
function organicField(form) {
  if (!(form.organic > 0)) return () => 1;
  const random = prng(form.seed);
  const weights = [0.5, 0.3, 0.14, 0.06];
  const terms = weights.map((weight, i) => ({ k: i + 2, weight, phase: random() * TAU, drift: (random() - 0.5) * 2.4 }));
  const raw = (phi, t) => {
    let h = 0;
    for (const term of terms) h += term.weight * Math.cos(term.k * phi + term.phase + term.drift * t);
    return 1 + form.organic * h;
  };
  let peak = 0;
  for (let j = 0; j <= 8; j++) for (let i = 0; i < 90; i++) peak = Math.max(peak, raw(TAU * i / 90, j / 8));
  return (phi, t) => Math.min(1, raw(phi, t) / peak);
}

/** 角度ごとの半径の表（等間隔）を、任意の角度で引けるようにする。 */
export function polarLookup(radii) {
  const n = radii.length;
  return (phi) => {
    const x = (((phi / TAU) % 1) + 1) % 1 * n;
    const i = Math.floor(x) % n;
    const f = x - Math.floor(x);
    return radii[i] * (1 - f) + radii[(i + 1) % n] * f;
  };
}

function fadeEnvelope(fade, t) {
  if (fade === 'ends') return Math.sin(Math.PI * t) ** 2;
  if (fade === 'top') return 1 - smoothstep(0.65, 1, t);
  if (fade === 'bottom') return smoothstep(0, 0.35, t);
  return 1;
}

/** 表面の模様。戻り値は半径方向の変位（常に 0 以下＝彫り込み。外形が基準寸法を超えない）。 */
function displacement(surface, theta, t, radius) {
  const { kind, count, depth } = surface;
  if (kind === 'none' || depth <= 0) return 0;
  const env = fadeEnvelope(surface.fade, t);
  if (env <= 0) return 0;
  const a = count * theta;
  switch (kind) {
    case 'ribs': return -depth * env * (1 - Math.cos(a)) / 2;
    case 'flutes': return -depth * env * Math.abs(Math.sin(a / 2));
    case 'fins': {
      const x = (((a / TAU) % 1) + 1) % 1;
      const distance = Math.abs(x - 0.5) * 2; // 0 = 溝の中央, 1 = リブの中央
      return -depth * env * (1 - smoothstep(0.42, 0.7, distance));
    }
    case 'waves': return -depth * env * (1 - Math.cos(TAU * count * t)) / 2;
    case 'facets': {
      const sector = TAU / count;
      const local = ((theta % sector) + sector) % sector - sector / 2;
      const flat = radius * (1 - Math.cos(sector / 2) / Math.cos(local)); // 多角形の頂点で 0、辺の中央で最大
      return -Math.min(depth, flat) * env;
    }
    default: return 0;
  }
}

function diamondDisplacement(surface, theta, t) {
  const env = fadeEnvelope(surface.fade, t);
  const spin = rad(surface.twist) * t;
  const a = Math.abs(Math.sin(surface.count * (theta - spin) / 2));
  const b = Math.abs(Math.sin(surface.count * (theta + spin) / 2));
  return -surface.depth * env * (1 - Math.sqrt(a * b));
}

/** 合わせる部品（受け皿）の壁の厚み。模様は外側へ足した厚みに彫るので、彫りの深さぶん厚く取る。 */
export function fitWall(part) {
  const patterned = part.surface.kind !== 'none' && part.surface.depth > 0;
  return part.form.wall + (patterned ? part.surface.depth : 0);
}

/**
 * 周方向・高さ方向の分割数。模様の周期が頂点に乗るよう、周方向は count の倍数にそろえる。
 * cells（この部品が使ってよい格子の数）を超えるときは、高さ方向 → 周方向の順に粗くし、capped を立てる。
 */
export function resolutionFor(part, quality, cells = (RESOLUTION[quality] ?? RESOLUTION.export).cells) {
  const res = RESOLUTION[quality] ?? RESOLUTION.export;
  const { surface, form } = part;
  let around = res.around;
  // 高さ方向は約 1.5mm（プレビューは 4mm）ごと。低い皿を必要以上に細かく割らない。
  let up = Math.min(res.up, Math.max(8, Math.ceil(form.height / (quality === 'preview' ? 4 : 1.5))));
  const patterned = surface.kind !== 'none' && surface.depth > 0;
  if (patterned && surface.kind !== 'waves') {
    const per = Math.max(surface.kind === 'ribs' ? res.perPeriod - 2 : res.perPeriod, Math.ceil(around / surface.count));
    around = Math.min(res.maxAround, surface.count * per);
    if (around % surface.count) around = surface.count * Math.max(4, Math.floor(res.maxAround / surface.count));
  }
  if (patterned && surface.kind === 'waves') up = Math.max(up, surface.count * res.perPeriod);
  const plain = up; // ひねり・波の細かさを足す前の、高さだけで決まる分割
  const turn = Math.abs(form.twist) + (patterned ? Math.abs(surface.twist) : 0);
  up = Math.min(res.maxUp, Math.max(up, Math.ceil(turn / (quality === 'preview' ? 6 : 2.5))));
  if (around * up <= cells) return { around, up, capped: false };
  const periodic = patterned && surface.kind !== 'waves';
  up = Math.max(Math.min(up, plain), Math.floor(cells / around));
  if (around * up > cells) {
    around = periodic
      ? surface.count * Math.max(MIN_PER_PERIOD, Math.floor(cells / up / surface.count))
      : Math.max(48, Math.floor(cells / up));
  }
  if (around * up > cells) up = Math.max(8, Math.floor(cells / around));
  return { around, up, capped: true };
}

/**
 * 極座標のオフセット。輪郭を折れ線とみなし、そこから距離 w だけ内側（sign = -1）または外側（+1）にある
 * 境界を、各方向について求める。辺をずらした直線と、頂点を中心とする円の両方を調べるので、
 * 「法線方向へ w ずらす」だけの方法と違って、角の曲率半径より w が大きくても輪が裏返らない。
 */
function offsetPolar(radii, widths, sign) {
  const n = radii.length;
  const px = new Array(n);
  const py = new Array(n);
  const ex = new Array(n);
  const ey = new Array(n);
  for (let i = 0; i < n; i++) {
    ex[i] = Math.cos(TAU * i / n);
    ey[i] = Math.sin(TAU * i / n);
    px[i] = radii[i] * ex[i];
    py[i] = radii[i] * ey[i];
  }
  // 頂点の円の半径は、その頂点自身の幅と、両隣の辺の幅（両端の平均）のうち最大のもの。
  // 辺ごとの帯（ずらした直線 + 両端の円）の和集合になるので、幅が頂点ごとに違っても、
  // 直線と円のすき間から元の輪郭へ突き抜ける方向が残らない。
  const round = new Array(n);
  for (let k = 0; k < n; k++) {
    const before = widths[(k - 1 + n) % n];
    const after = widths[(k + 1) % n];
    round[k] = Math.max(widths[k], (before + widths[k]) / 2, (widths[k] + after) / 2);
  }
  const out = new Array(n);
  const reach = Math.floor(n / 4);
  for (let i = 0; i < n; i++) {
    let best = radii[i] + sign * widths[i];
    for (let step = -reach; step <= reach; step++) {
      const k = (i + step + n) % n;
      const m = (k + 1) % n;
      // 頂点 k を中心とする円
      const b = px[k] * ex[i] + py[k] * ey[i];
      const disc = b * b - (radii[k] * radii[k] - round[k] * round[k]);
      if (disc >= 0) {
        const r = b + sign * Math.sqrt(disc);
        if (sign < 0 ? (b > 0 && r < best) : r > best) best = r;
      }
      // 辺 k→m を法線方向へずらした直線
      const dx = px[m] - px[k];
      const dy = py[m] - py[k];
      const length = Math.hypot(dx, dy);
      if (length < 1e-9) continue;
      const nx = dy / length; // 外向き法線（輪は反時計回り）
      const ny = -dx / length;
      const facing = ex[i] * nx + ey[i] * ny;
      if (facing <= 1e-9) continue;
      const w = (widths[k] + widths[m]) / 2;
      const r = (px[k] * nx + py[k] * ny + sign * w) / facing;
      const along = ((r * ex[i] - px[k]) * dx + (r * ey[i] - py[k]) * dy) / (length * length);
      if (along < 0 || along > 1) continue;
      if (sign < 0 ? r < best : r > best) best = r;
    }
    out[i] = best;
  }
  return out;
}

export const insetPolar = (radii, widths) => offsetPolar(radii, widths, -1);
/** 外側へのオフセット。受け皿の輪郭を本体の足元から作るときに使う。 */
export const outsetPolar = (radii, widths) => offsetPolar(radii, widths, 1);

const FIT_AROUND = 180;
const FIT_UP = 32;

/**
 * ゆらぎのある断面は、半軸どおりの大きさにならない（向きによって基準の楕円より内側に入る）。
 * 最も太い断面の幅・奥行きが form.width・form.depth になるよう、半軸 axes を書き換える。
 * 測るのは断面そのもの（ひねり・傾きを掛ける前の向き）。解像度は表示・書き出しの品質によらず一定にして、
 * プレビューと書き出しで同じ形になるようにする。寸法は半軸に比例するので、数回で収束する。
 */
function fitSection(form, axes, section, stops) {
  const target = [form.width, form.depth];
  for (let round = 0; round < 8; round++) {
    const lo = [Infinity, Infinity];
    const hi = [-Infinity, -Infinity];
    for (const t of stops) {
      for (let i = 0; i < FIT_AROUND; i++) {
        const phi = TAU * i / FIT_AROUND;
        const r = section(phi, t);
        const p = [r * Math.cos(phi), r * Math.sin(phi)];
        for (const k of [0, 1]) { if (p[k] < lo[k]) lo[k] = p[k]; if (p[k] > hi[k]) hi[k] = p[k]; }
      }
    }
    const size = [hi[0] - lo[0], hi[1] - lo[1]];
    if (Math.abs(size[0] - target[0]) < 0.004 && Math.abs(size[1] - target[1]) < 0.004) return;
    for (const k of [0, 1]) axes[k] *= target[k] / size[k];
  }
}

/**
 * 部品の曲面を評価する関数群と、輪の列を返す。
 * @param {object} part 設計モデルの部品
 * @param {'preview'|'export'} quality
 * @param {{radii: number[]}|null} outline 他の部品に合わせる場合の「空洞の床の輪郭」（極座標の表）
 */
export function partGeometry(part, quality = 'export', outline = null, cells = undefined) {
  const { form, surface } = part;
  const H = form.height;
  const { around: N, up: M, capped } = resolutionFor(part, quality, cells);
  const scale = profileCurve(part.profile);
  const fitted = outline !== null;
  const axes = [form.width / 2, form.depth / 2]; // 断面の半軸（ゆらぎがあるときは、下で断面の実寸に合わせ込む）
  const tFloor = form.base / H;
  const organic = fitted ? () => 1 : organicField(form);
  const twist = fitted ? 0 : rad(form.twist);
  const lean = fitted ? [0, 0] : [form.leanX, form.leanY];
  const patterned = surface.kind !== 'none' && surface.depth > 0;
  const surfaceTwist = twist + (patterned && surface.kind !== 'diamond' ? rad(surface.twist) : 0);

  // 合わせる部品は、床の高さで空洞の輪郭が outline に一致するよう、外形を逆算する。
  // 模様があるときは、彫りの深さぶん壁を外へ厚く取り、空洞には彫り込まない（相手とのすき間を模様で減らさない）。
  const thick = fitted ? fitWall(part) : form.wall;
  let section;
  if (fitted) {
    const slope = (scale(Math.min(1, tFloor + 0.01)) - scale(Math.max(0, tFloor - 0.01))) / (0.02 * H) / scale(tFloor);
    const widths = outline.radii.map((r) => thick * Math.sqrt(1 + ((r + thick) * slope) ** 2));
    const lookup = polarLookup(outsetPolar(outline.radii, widths));
    const reference = scale(tFloor);
    section = (phi, t) => lookup(phi) * scale(t) / reference;
  } else {
    // 輪郭は相対値。最も太い位置が幅・奥行きになる（PCHIP は制御点の間で行き過ぎないので、最大は制御点にある）。
    const peak = Math.max(...part.profile.map((point) => point.scale));
    section = (phi, t) => {
      const sq = form.squareness + (form.squarenessTop - form.squareness) * t;
      return superellipse(axes[0], axes[1], sq, phi) * organic(phi, t) * scale(t) / peak;
    };
  }

  const centre = (z) => { const t = z / H; return [lean[0] * t * t, lean[1] * t * t]; };
  /** 模様なしの外形（基準面）。 */
  const nominal = (theta, z) => { const t = z / H; return section(theta - twist * t, t); };
  if (!fitted && form.organic > 0) {
    const stops = new Set(part.profile.map((point) => point.at));
    for (let j = 0; j <= FIT_UP; j++) stops.add(j / FIT_UP);
    fitSection(form, axes, section, [...stops]);
  }
  const carve = (theta, z, radius) => {
    if (!patterned) return 0;
    const t = z / H;
    if (surface.kind === 'diamond') return diamondDisplacement(surface, theta - twist * t, t);
    return displacement(surface, theta - surfaceTwist * t, t, radius);
  };
  // 面取りは垂直から約 31°（水平 0.6 : 垂直 1）。壁の開きと合わさっても 45° を超えにくくするため。
  const chamfer = (z) => (z < form.chamfer ? CHAMFER_RUN * (form.chamfer - z) : 0);

  // 高さの分割。底・面取りの上端・床の高さは必ず輪に含める。
  // 輪郭の制御点（最も太い・細い位置）も含める。含めないと、鋭い山の頂点が輪の間に落ちて、
  // 表示用と書き出し用で外寸が食い違う。
  const marks = new Set([0, H, form.base]);
  if (form.chamfer > 0) marks.add(form.chamfer);
  for (const point of part.profile) {
    const z = H * point.at;
    if ([...marks].every((mark) => Math.abs(mark - z) > 0.05)) marks.add(z);
  }
  for (let j = 1; j < M; j++) {
    const z = H * j / M;
    if ([...marks].every((mark) => Math.abs(mark - z) > 0.05)) marks.add(z);
  }
  const levels = [...marks].sort((p, q) => p - q);

  const cos = new Array(N);
  const sin = new Array(N);
  for (let i = 0; i < N; i++) { cos[i] = Math.cos(TAU * i / N); sin[i] = Math.sin(TAU * i / N); }

  const outer = [];
  const cavity = [];
  const problems = [];
  let minCavity = Infinity;
  let minOuter = Infinity;
  let floor = null;
  for (const z of levels) {
    const [cx, cy] = centre(z);
    const base = new Array(N);
    const carved = new Array(N);
    const ring = new Array(N);
    for (let i = 0; i < N; i++) {
      const theta = TAU * i / N;
      base[i] = nominal(theta, z);
      carved[i] = carve(theta, z, base[i]);
      const r = base[i] + carved[i] - chamfer(z);
      if (r < minOuter) minOuter = r;
      ring[i] = [cx + r * cos[i], cy + r * sin[i], z];
    }
    outer.push(ring);
    if (z < form.base - 1e-9) continue;

    // 空洞の輪: 基準面を「壁の傾きぶん補正した肉厚」だけ内側へ寄せ、模様は内側の指定に従う。
    const dz = 0.25;
    const z0 = Math.max(0, z - dz);
    const z1 = Math.min(H, z + dz);
    const [ax, ay] = centre(z0);
    const [bx, by] = centre(z1);
    const widths = new Array(N);
    let round = true;
    for (let i = 0; i < N; i++) {
      const theta = TAU * i / N;
      const slope = (nominal(theta, z1) - nominal(theta, z0) + (bx - ax) * cos[i] + (by - ay) * sin[i]) / (z1 - z0);
      widths[i] = thick * Math.min(2, Math.sqrt(1 + slope * slope));
      if (Math.abs(base[i] - base[0]) > 1e-9 || Math.abs(widths[i] - widths[0]) > 1e-9) round = false;
    }
    const inset = round ? base.map((r, i) => r - widths[i]) : insetPolar(base, widths);
    const deepest = form.inner === 'smooth' ? Math.max(0, ...carved.map((c) => -c)) : 0;
    const inner = new Array(N);
    const radii = new Array(N);
    for (let i = 0; i < N; i++) {
      const r = fitted ? inset[i] : form.inner === 'smooth' ? inset[i] - deepest : inset[i] + carved[i];
      radii[i] = r;
      if (r < minCavity) minCavity = r;
      inner[i] = [cx + r * cos[i], cy + r * sin[i], z];
    }
    cavity.push(inner);
    if (floor === null) floor = { z, centre: [cx, cy], radii };
  }
  // 底の厚みの中（空洞より下）でも、外形の半径が正で、ある程度の太さを保つこと。
  // 足元が細い輪郭に深い模様や大きな面取りを重ねると、半径が 0 以下になって輪が裏返る（自己交差する）。
  if (!(minOuter >= MIN_OUTER_RADIUS)) problems.unshift(`足元が細くなりすぎます（模様や面取りを引くと、外形の半径が ${MIN_OUTER_RADIUS}mm を下回る高さがあります）。幅・奥行きか輪郭の太さを大きくするか、模様の深さ・面取りを小さくしてください。`);
  if (!(minCavity >= 4)) problems.push('内側の空間がほとんど残りません。幅・奥行きを大きくするか、肉厚や模様の深さを小さくしてください。');

  return { N, H, levels, outer, cavity, floor, capped, top: { centre: centre(H), outer: outer.at(-1), cavity: cavity.at(-1) }, nominal, centre, problems };
}

/**
 * 足元の外周を、高さごとに「原点から見た極座標の表」で返す（z = 0〜reach を等分）。
 * 模様は彫り込みだけなので、模様なしの基準面が外側の包絡になる。
 */
export function footprintLevels(geometry, reach, bins = 180, samples = 6) {
  const levels = [];
  for (let s = 0; s <= samples; s++) {
    const z = Math.min(geometry.H, reach) * s / samples;
    const [cx, cy] = geometry.centre(z);
    const radii = new Array(bins);
    for (let i = 0; i < bins; i++) {
      const alpha = TAU * i / bins;
      // 中心がずれていても、原点から alpha の方向に見える輪郭点を数回の反復で求める。
      let theta = alpha;
      let r = 0;
      for (let k = 0; k < 4; k++) {
        const radius = geometry.nominal(theta, z);
        const x = cx + radius * Math.cos(theta);
        const y = cy + radius * Math.sin(theta);
        r = Math.hypot(x, y);
        let delta = Math.atan2(y, x) - alpha;
        delta = Math.atan2(Math.sin(delta), Math.cos(delta));
        theta -= delta;
      }
      radii[i] = r;
    }
    levels.push({ z, radii });
  }
  return levels;
}

export const SURFACE_KIND_IDS = SURFACE_KINDS.map((kind) => kind.id);
