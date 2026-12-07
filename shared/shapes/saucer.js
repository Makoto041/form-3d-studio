// 受け皿（円形）。縁の外径が diameter で、壁は flare ぶん外へ開く。
import { loftCup } from '../geometry/loft.js';

export const type = 'saucer';
export const label = '受け皿';
export const description = '鉢の下に置く円形の受け皿。';

export const defaults = { diameter: 180, height: 18, wall: 2, base: 2, flare: 20 };

export const fields = [
  { key: 'diameter', label: '外径', min: 60, max: 240, step: 1, unit: 'mm' },
  { key: 'height', label: '高さ', min: 8, max: 60, step: 1, unit: 'mm' },
  { key: 'wall', label: '肉厚', min: 1.2, max: 5, step: 0.2, unit: 'mm' },
  { key: 'base', label: '底厚', min: 1.2, max: 6, step: 0.2, unit: 'mm' },
  { key: 'flare', label: '縁の開き', min: 0, max: 45, step: 1, unit: '°' },
];

export const presets = [
  { id: 'shallow', label: '浅型', params: { height: 14, flare: 30 } },
  { id: 'deep', label: '深型', params: { height: 30, flare: 12 } },
  { id: 'straight', label: 'ストレート', params: { height: 20, flare: 0 } },
];

const rad = (deg) => deg * Math.PI / 180;
const wallOffset = (p) => p.wall / Math.cos(rad(p.flare));
const radius = (p, z) => p.diameter / 2 - (p.height - z) * Math.tan(rad(p.flare));

export function constraint(p) {
  if (radius(p, 0) - wallOffset(p) < 10) return '底が狭すぎます。外径を大きくするか、高さ・縁の開き・肉厚を小さくしてください。';
  if (p.base >= p.height - 2) return '底厚が高さに対して厚すぎます。';
  return null;
}

const SEGMENTS = { preview: 96, export: 256 };

export function build(p, quality = 'export') {
  const N = SEGMENTS[quality] || SEGMENTS.export;
  const w = wallOffset(p);
  const ring = (z, offset) => {
    const r = radius(p, z) - offset;
    const pts = [];
    for (let i = 0; i < N; i++) {
      const a = 2 * Math.PI * i / N;
      pts.push([r * Math.cos(a), r * Math.sin(a), z]);
    }
    return pts;
  };
  return loftCup([ring(0, 0), ring(p.height, 0)], [ring(p.base, w), ring(p.height, w)]);
}

export function estimateMinWall(p) {
  return p.wall;
}

export function summary(p) {
  return `外径${p.diameter}mm × 高さ${p.height}mm、肉厚${p.wall}mm`;
}
