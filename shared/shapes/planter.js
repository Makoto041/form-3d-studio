// 鉢カバー（底穴なし）。試作 01 のパラメトリックエンジンをそのまま引き継いでいる。
import { loftCup } from '../geometry/loft.js';

export const type = 'planter';
export const label = '鉢カバー';
export const description = '底穴なしの鉢カバー。リブ模様・ねじれ・底の絞りを調整できる。';

export const defaults = { diameter: 208, height: 190, wall: 2.4, base: 3.2, ribs: 30, depth: 3, twist: 24, taper: 12 };

export const fields = [
  { key: 'diameter', label: '外径', min: 60, max: 240, step: 1, unit: 'mm' },
  { key: 'height', label: '高さ', min: 50, max: 240, step: 1, unit: 'mm' },
  { key: 'wall', label: '肉厚', min: 1.6, max: 5, step: 0.2, unit: 'mm' },
  { key: 'base', label: '底厚', min: 2, max: 8, step: 0.2, unit: 'mm' },
  { key: 'ribs', label: 'リブ数', min: 0, max: 48, step: 1, unit: '', integer: true },
  { key: 'depth', label: '模様の深さ', min: 0, max: 8, step: 0.5, unit: 'mm' },
  { key: 'twist', label: 'ねじれ', min: -60, max: 60, step: 1, unit: '°' },
  { key: 'taper', label: '底の絞り', min: 0, max: 25, step: 1, unit: '%' },
];

export const presets = [
  { id: 'spiral', label: 'スパイラル', params: { ribs: 30, depth: 3, twist: 24 } },
  { id: 'flute', label: 'フルート', params: { ribs: 30, depth: 4, twist: 0 } },
  { id: 'plain', label: 'プレーン', params: { ribs: 0, depth: 0, twist: 0 } },
];

/** 範囲チェック後に呼ばれる、パラメータ間の整合性チェック。問題があれば日本語メッセージを返す。 */
export function constraint(p) {
  if (p.diameter / 2 * (1 - p.taper / 100) - p.depth - p.wall < 10) {
    return '内側が狭すぎます。外径を大きくするか、絞り・模様の深さ・肉厚を小さくしてください。';
  }
  return null;
}

/** 外周半径 r(角度 a, 高さ z)。 */
export function outerRadius(p, a, z) {
  // 浮動小数の誤差で t が 1 をわずかに超えると (1 - t) ** 1.7 が NaN になるため、範囲内に収める。
  const t = Math.min(1, Math.max(0, z / p.height));
  const envelope = Math.sin(Math.PI * t) ** 2;
  const phase = p.ribs * (a - p.twist * Math.PI / 180 * t);
  return p.diameter / 2 * (1 - p.taper / 100 * (1 - t) ** 1.7)
    - (p.ribs ? p.depth * envelope * (1 - Math.cos(phase)) / 2 : 0);
}

const RESOLUTION = { preview: [96, 36], export: [192, 100] };

export function build(p, quality = 'export') {
  let [N, H] = RESOLUTION[quality] || RESOLUTION.export;
  N = Math.max(N, p.ribs * 6);
  const ring = (z, inset) => {
    const pts = [];
    for (let i = 0; i < N; i++) {
      const a = 2 * Math.PI * i / N;
      const r = outerRadius(p, a, z) - inset;
      pts.push([r * Math.cos(a), r * Math.sin(a), z]);
    }
    return pts;
  };
  const outer = [];
  const inner = [];
  for (let j = 0; j <= H; j++) outer.push(ring(p.height * j / H, 0));
  // 縁は外周と同じ高さにぴったり合わせる（誤差で段差を作らない）。
  for (let j = 0; j <= H; j++) inner.push(ring(j === H ? p.height : p.base + (p.height - p.base) * j / H, p.wall));
  return loftCup(outer, inner);
}

/**
 * 実効肉厚の推定。肉厚は半径方向のオフセットなので、面が半径方向から傾くほど
 * 法線方向の厚みは薄くなる: 厚み ≒ wall / sqrt(1 + (∂r/∂a / r)² + (∂r/∂z)²)。
 * 一次近似であり、厳密な最小肉厚ではない。
 */
export function estimateMinWall(p) {
  let min = p.wall;
  const A = Math.max(180, p.ribs * 12);
  const Z = 60;
  const da = 1e-4;
  const dz = 1e-3;
  for (let j = 0; j <= Z; j++) {
    const z = Math.min(p.height - dz, Math.max(dz, p.height * j / Z));
    for (let i = 0; i < A; i++) {
      const a = 2 * Math.PI * i / A;
      const r = outerRadius(p, a, z);
      const ra = (outerRadius(p, a + da, z) - outerRadius(p, a - da, z)) / (2 * da);
      const rz = (outerRadius(p, a, z + dz) - outerRadius(p, a, z - dz)) / (2 * dz);
      const t = p.wall / Math.sqrt(1 + (ra / r) ** 2 + rz ** 2);
      if (t < min) min = t;
    }
  }
  return min;
}

export function summary(p) {
  return `外径${p.diameter}mm × 高さ${p.height}mm、肉厚${p.wall}mm` + (p.ribs ? `、リブ${p.ribs}本` : '、模様なし');
}
