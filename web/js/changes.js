// 「何が変わったか」を、設計の前後を比べて作る（AI の返答文からは読み取らない）。
// 画面では「項目 変更前 → 変更後 単位」の形で並べる。
import { SHAPES } from '../../shared/shapes/index.js';
import { COLORS, MATERIALS } from '../../shared/spec.js';
import { isModel, kindLabel } from '../../shared/design.js';
import { diffModels } from '../../shared/model/edit.js';

const colorLabel = (hex) => COLORS.find((color) => color.hex === hex)?.label ?? hex;

/**
 * 設計の前後の違い。from が無い項目は「新しく決まった値」（形を作り直したときの主な寸法）。
 * @returns {{label: string, from?: string, to: string, unit?: string}[]}
 */
export function describeChanges(before, after, isAutoNamed = (spec) => spec.name === kindLabel(spec)) {
  const out = [];
  const push = (label, from, to, unit = '') => out.push({ label, from: from === undefined ? undefined : String(from), to: String(to), unit });
  const kindChanged = isModel(before) !== isModel(after) || (isModel(before) ? kindLabel(before) !== kindLabel(after) : before.type !== after.type);
  if (isModel(before) && isModel(after) && !kindChanged) {
    // 設計モデルどうし: 実際の差分（shared/model/edit.js）をそのまま使う。値には単位が付いている。名前・素材・色もここに含まれる。
    const unnamed = isAutoNamed(before) && isAutoNamed(after); // 自動の呼び名どうしの違いは、変更として数えない
    for (const change of diffModels(before, after)) {
      if (change.label === '名前' && unnamed) continue;
      if (change.from === null) push(change.label, undefined, '追加');
      else if (change.to === null) push(change.label, undefined, '削除');
      else push(change.label, change.from, change.to);
    }
    return out;
  }
  if (kindChanged) {
    if (kindLabel(before) !== kindLabel(after)) push('形', kindLabel(before), kindLabel(after));
    // 形の種類が変わると寸法の項目も入れ替わるので、前後の比較ではなく、できあがりの主な寸法を示す。
    if (isModel(after)) {
      const main = after.parts.find((part) => !part.fit) ?? after.parts[0];
      push('幅', undefined, main.form.width, 'mm');
      push('奥行き', undefined, main.form.depth, 'mm');
      push('高さ', undefined, main.form.height, 'mm');
    } else {
      for (const field of SHAPES[after.type].fields.slice(0, 4)) push(field.label, undefined, after.params[field.key], field.unit ?? '');
    }
  } else {
    for (const field of SHAPES[after.type].fields) {
      if (before.params[field.key] !== after.params[field.key]) push(field.label, before.params[field.key], after.params[field.key], field.unit ?? '');
    }
  }
  if (before.material !== after.material) push('素材', MATERIALS[before.material].label, MATERIALS[after.material].label);
  if (before.color !== after.color) push('色', colorLabel(before.color), colorLabel(after.color));
  // 名前を付けていない作品の名前は形の種類そのもの（鉢カバー → 受け皿）。上の「形」と同じことを 2 度言わず、
  // 見出しに出している呼び名（Planter / Saucer）と食い違う行も出さない。
  const unnamed = isAutoNamed(before) && isAutoNamed(after);
  if (before.name !== after.name && !unnamed) push('名前', before.name, after.name);
  return out;
}

/** 読み上げ・1 行表示用の文。「外径 180 → 152 mm」 */
export const changeText = (change) => `${change.label} ${change.from === undefined ? '' : `${change.from} → `}${change.to}${change.unit ? ` ${change.unit}` : ''}`;
