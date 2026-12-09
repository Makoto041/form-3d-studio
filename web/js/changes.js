// 「何が変わったか」を、設計の前後を比べて作る（AI の返答文からは読み取らない）。
// 画面では「項目 変更前 → 変更後 単位」の形で並べる。
import { SHAPES } from '../../shared/shapes/index.js';
import { COLORS, MATERIALS } from '../../shared/spec.js';

const colorLabel = (hex) => COLORS.find((color) => color.hex === hex)?.label ?? hex;

/**
 * 設計の前後の違い。from が無い項目は「新しく決まった値」（形を作り直したときの主な寸法）。
 * @returns {{label: string, from?: string, to: string, unit?: string}[]}
 */
export function describeChanges(before, after) {
  const out = [];
  const push = (label, from, to, unit = '') => out.push({ label, from: from === undefined ? undefined : String(from), to: String(to), unit });
  if (before.type !== after.type) {
    push('形', SHAPES[before.type].label, SHAPES[after.type].label);
    // 形の種類が変わると寸法の項目も入れ替わるので、前後の比較ではなく、できあがりの主な寸法を示す。
    for (const field of SHAPES[after.type].fields.slice(0, 4)) push(field.label, undefined, after.params[field.key], field.unit ?? '');
  } else {
    for (const field of SHAPES[after.type].fields) {
      if (before.params[field.key] !== after.params[field.key]) push(field.label, before.params[field.key], after.params[field.key], field.unit ?? '');
    }
  }
  if (before.material !== after.material) push('素材', MATERIALS[before.material].label, MATERIALS[after.material].label);
  if (before.color !== after.color) push('色', colorLabel(before.color), colorLabel(after.color));
  // 名前を付けていない作品の名前は形の種類そのもの（鉢カバー → 受け皿）。上の「形」と同じことを 2 度言わず、
  // 見出しに出している呼び名（Planter / Saucer）と食い違う行も出さない。
  const unnamed = before.name === SHAPES[before.type].label && after.name === SHAPES[after.type].label;
  if (before.name !== after.name && !unnamed) push('名前', before.name, after.name);
  return out;
}

/** 読み上げ・1 行表示用の文。「外径 180 → 152 mm」 */
export const changeText = (change) => `${change.label} ${change.from === undefined ? '' : `${change.from} → `}${change.to}${change.unit ? ` ${change.unit}` : ''}`;
