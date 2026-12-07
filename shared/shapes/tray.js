// 角丸トレー（小物入れ）。上面の外寸が 幅×奥行 で、壁は抜き勾配ぶん外へ開く。
import { loftCup } from '../geometry/loft.js';

export const type = 'tray';
export const label = 'トレー';
export const description = '角丸の四角いトレー。小物入れや鉢の下敷きに。';

export const defaults = { width: 180, depth: 120, height: 25, wall: 2, base: 2, corner: 16, draft: 4 };

export const fields = [
  { key: 'width', label: '幅', min: 40, max: 240, step: 1, unit: 'mm' },
  { key: 'depth', label: '奥行', min: 40, max: 240, step: 1, unit: 'mm' },
  { key: 'height', label: '高さ', min: 8, max: 120, step: 1, unit: 'mm' },
  { key: 'wall', label: '肉厚', min: 1.2, max: 5, step: 0.2, unit: 'mm' },
  { key: 'base', label: '底厚', min: 1.2, max: 8, step: 0.2, unit: 'mm' },
  { key: 'corner', label: '角の丸み', min: 1, max: 60, step: 1, unit: 'mm' },
  { key: 'draft', label: '壁の開き', min: 0, max: 15, step: 1, unit: '°' },
];

export const presets = [
  { id: 'desk', label: 'デスク', params: { width: 180, depth: 120, height: 25, corner: 16 } },
  { id: 'square', label: '正方形', params: { width: 120, depth: 120, height: 30, corner: 20 } },
  { id: 'pen', label: 'ペン皿', params: { width: 220, depth: 70, height: 20, corner: 12 } },
];

const tan = (deg) => Math.tan(deg * Math.PI / 180);
// 壁が傾いても法線方向の厚みが wall になるよう、水平方向のオフセットを補正する。
const wallOffset = (p) => p.wall / Math.cos(p.draft * Math.PI / 180);
const inset = (p, z) => (p.height - z) * tan(p.draft);

export function constraint(p) {
  const half = Math.min(p.width, p.depth) / 2 - inset(p, 0) - wallOffset(p);
  if (half < 6) return '内側が狭すぎます。幅・奥行を大きくするか、高さ・壁の開き・肉厚を小さくしてください。';
  if (p.base >= p.height - 2) return '底厚が高さに対して厚すぎます。';
  return null;
}

const ARC = { preview: 10, export: 24 };

/** 半幅 hw × 半奥行 hd、角半径 r の角丸長方形を反時計回りの点列にする。 */
function roundedRect(hw, hd, r, z, K) {
  // 角半径が辺の半分に達すると直線部が潰れて退化面になるため、わずかに残す。
  r = Math.max(0.4, Math.min(r, Math.min(hw, hd) - 0.5));
  const centers = [[hw - r, hd - r], [-(hw - r), hd - r], [-(hw - r), -(hd - r)], [hw - r, -(hd - r)]];
  const pts = [];
  centers.forEach(([cx, cy], q) => {
    for (let k = 0; k <= K; k++) {
      const a = Math.PI / 2 * (q + k / K);
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a), z]);
    }
  });
  return pts;
}

export function build(p, quality = 'export') {
  const K = ARC[quality] || ARC.export;
  const w = wallOffset(p);
  const ring = (z, offset) => {
    const d = inset(p, z) + offset;
    return roundedRect(p.width / 2 - d, p.depth / 2 - d, p.corner - d, z, K);
  };
  // 壁は直線なので、上下 2 リングで正確に表現できる。
  return loftCup([ring(0, 0), ring(p.height, 0)], [ring(p.base, w), ring(p.height, w)]);
}

export function estimateMinWall(p) {
  return p.wall; // 水平オフセットを勾配で補正しているため、設定値どおり。
}

export function summary(p) {
  return `幅${p.width}mm × 奥行${p.depth}mm × 高さ${p.height}mm、肉厚${p.wall}mm`;
}
