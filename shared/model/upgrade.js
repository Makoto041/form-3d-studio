// 旧形式（version 1: 鉢カバー・トレー・受け皿の固定パラメータ）→ 設計モデル（version 2）への変換。
// 旧形式の作品はそのまま読み込み・表示・出力できる（旧エンジンを残している）。この変換は、
// 旧形式では表せない指示（仕切り・非対称・別部品など）を受けたときにだけ使い、変換前の版は履歴に残る。
// 形は近似で、完全には一致しない（輪郭曲線の表現と、傾いた壁の肉厚の取り方が違うため）。
import { MODEL_VERSION, DEFAULT_FORM, DEFAULT_SURFACE } from './schema.js';

const round = (x, digits = 2) => Number(x.toFixed(digits));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const rad = (deg) => deg * Math.PI / 180;

export function upgradeSpec(spec) {
  if (spec.version === MODEL_VERSION) return structuredClone(spec);
  const p = spec.params;
  const part = { id: 'body', role: 'body', form: { ...DEFAULT_FORM, chamfer: 0 }, profile: [], surface: { ...DEFAULT_SURFACE }, features: {} };
  if (spec.type === 'planter') {
    Object.assign(part.form, { width: p.diameter, depth: p.diameter, height: p.height, wall: p.wall, base: p.base });
    // 旧: 半径 = R × (1 - taper × (1 - t)^1.7)。同じ曲線を 5 点でなぞる。
    part.profile = [0, 0.15, 0.35, 0.65, 1].map((t) => ({ at: t, scale: round(clamp(1 - p.taper / 100 * (1 - t) ** 1.7, 0.3, 1.3)) }));
    if (p.ribs > 0 && p.depth > 0) part.surface = { kind: 'ribs', count: clamp(p.ribs, 2, 80), depth: p.depth, twist: p.twist, fade: 'ends' };
  } else if (spec.type === 'tray') {
    Object.assign(part.form, { width: p.width, depth: p.depth, height: p.height, wall: p.wall, base: p.base });
    const squareness = round(clamp(1 - p.corner / (Math.min(p.width, p.depth) / 2), 0, 0.95) * 0.9, 2);
    part.form.squareness = part.form.squarenessTop = Math.round(squareness * 20) / 20;
    part.profile = [{ at: 0, scale: round(clamp(1 - 2 * p.height * Math.tan(rad(p.draft)) / Math.min(p.width, p.depth), 0.3, 1)) }, { at: 1, scale: 1 }];
  } else {
    Object.assign(part.form, { width: p.diameter, depth: p.diameter, height: p.height, wall: p.wall, base: p.base });
    part.profile = [{ at: 0, scale: round(clamp(1 - 2 * p.height * Math.tan(rad(p.flare)) / p.diameter, 0.3, 1)) }, { at: 1, scale: 1 }];
  }
  return { version: MODEL_VERSION, name: spec.name, material: spec.material, color: spec.color, parts: [part] };
}
