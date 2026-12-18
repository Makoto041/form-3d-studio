// AI 向けの語彙説明と、構造化出力のスキーマ。どちらも schema.js の定義から作るので、検証・画面とずれない。
// AI が返すのは「プラン（設計意図 + 出発点 + 変更操作）」だけで、設計全体やコードは返させない。
import { COLORS, MATERIAL_IDS } from '../spec.js';
import { SURFACE_PRESETS } from './edit.js';
import { ARCHETYPES } from './samples.js';
import { FEATURES, FEATURE_KINDS, FIT_FIELDS, FORM_FIELDS, PROFILE_FIELDS, PROFILE_MAX_POINTS, PROFILE_MIN_POINTS, SURFACE_FIELDS, SURFACE_KINDS, isChoice } from './schema.js';

const line = (prefix, field) => (isChoice(field)
  ? `  - ${prefix}.${field.key}: ${field.label}（${field.options.map((option) => `${option.id}=${option.label}`).join(' / ')}）`
  : `  - ${prefix}.${field.key}: ${field.label} ${field.min}〜${field.max}${field.unit}`);

/** システムプロンプトに入れる語彙の説明。 */
export function planVocabulary() {
  return [
    '設計は部品の配列です。部品 id は本体が body、受け皿が saucer。寸法は mm。',
    '変更できる項目（path）:',
    ...FORM_FIELDS.map((field) => line('<部品>.form', field)),
    `  - <部品>.profile.<番号>.scale: 高さ方向の輪郭の太さ（制御点ごとの相対値 ${PROFILE_FIELDS[1].min}〜${PROFILE_FIELDS[1].max}）`,
    '幅・奥行きは、最も太い断面の実寸です（模様は内側へ彫るだけで、この寸法を超えません。ひねり・傾きを加えると、占める範囲はそのぶん広がります）。輪郭は相対値で、最も太い制御点の位置が幅・奥行きになります。',
    '内寸（中に入れる直方体の寸法）を指定されたら外寸に直して set してください: 断面は |x/a|^n + |y/b|^n ≤ 1（n = 2 / (1 − 0.8 × 角ばり)、角ばり 1 で n = 10）の角の丸い形なので、幅・奥行き = (内寸 + (肉厚 + 模様の深さ) × 2) × 2^(1/n)、高さ = 内側の深さ + 底厚 を 1mm 単位に切り上げます。円の内径なら 内径 + (肉厚 + 模様の深さ) × 2 です。肉厚・模様の深さは上下限で丸めた後の値を使い、外寸が上限（250mm）を超えて内寸が狭くなるときは assumptions にそう書いてください。',
    '輪郭の一部だけを太く・細くして最も太い位置が変わるときは、指示されていない高さの太さが変わらないよう、幅・奥行きも同じ比率で set してください。',
    ...SURFACE_FIELDS.map((field) => line('<部品>.surface', field)),
    ...FEATURE_KINDS.flatMap((kind) => FEATURES[kind].fields.map((field) => line(`<部品>.features.${kind}`, field))),
    ...FIT_FIELDS.map((field) => line('saucer.fit', field)),
    `  - material: ${MATERIAL_IDS.join(' / ')}`,
    `  - color: ${COLORS.map((color) => `${color.id}=${color.label}`).join(' / ')}`,
    '  - name: 作品名',
    '模様の種類: ' + SURFACE_KINDS.map((kind) => `${kind.id}（${kind.description}）`).join(' '),
    `模様を none から切り替えると、その模様の初期値（${Object.entries(SURFACE_PRESETS).map(([id, p]) => `${id}: 数 ${p.count}・深さ ${p.depth}`).join('、')}）が入ります。`,
    '加工（feature）: ' + FEATURE_KINDS.map((kind) => `${kind}=${FEATURES[kind].label}（${FEATURES[kind].description}）`).join(' '),
    '変更操作（changes の要素）:',
    '  - set: path の値を value にする',
    '  - scale: 全体（または part）の大きさを factor 倍にする。肉厚・底厚・すき間は変わらない',
    `  - profile: part の輪郭を points（${PROFILE_MIN_POINTS}〜${PROFILE_MAX_POINTS} 点、at は 0 から 1 へ昇順、最初は 0・最後は 1）で置き換える`,
    '  - feature: part に kind の加工を追加（enabled: true）または削除（false）する。追加後に set で数値を変えられる',
    '  - part: role=saucer の受け皿を追加（enabled: true）または削除（false）する。受け皿の輪郭は本体の足元から自動で決まる',
    '新しく作るときの出発点（start）: ' + ARCHETYPES.map((archetype) => `${archetype.id}=${archetype.label}（${archetype.description}）`).join(' '),
  ].join('\n');
}

const text = (description) => ({ type: 'string', description });
const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

/** 構造化出力のスキーマ。数値の範囲は表現できないので説明文に書き、受信後に適用時の検証で丸める。 */
export function planSchema() {
  const op = (name, properties) => object({ op: { type: 'string', const: name }, ...properties });
  const part = text('部品 id（body / saucer）');
  return object({
    reply: text('利用者への短い日本語の返答（1〜3 文）。変更点の一覧はアプリが別に表示するので、数値の列挙は不要。'),
    start: { type: 'string', enum: ['current', ...ARCHETYPES.map((archetype) => archetype.id)], description: 'current = いまの設計を変える。それ以外 = その原型から新しく作る。' },
    intent: object({
      summary: text('指示から読み取った設計意図（1 文）。'),
      assumptions: { type: 'array', items: text('曖昧な点について置いた前提（利用者が後から直せるように書く）。'), description: '最大 6 件。' },
    }),
    changes: {
      type: 'array',
      description: '変える項目だけを書く。ここに書かなかった値はすべて元のまま残る。',
      items: { anyOf: [
        op('set', { path: text('変更する項目'), value: { anyOf: [{ type: 'number' }, { type: 'string' }] } }),
        op('scale', { factor: { type: 'number', description: '倍率（0.8 = 20% 小さく）' } }),
        op('profile', { part, points: { type: 'array', items: object({ at: { type: 'number' }, scale: { type: 'number' } }) } }),
        op('feature', { part, kind: { type: 'string', enum: [...FEATURE_KINDS] }, enabled: { type: 'boolean' } }),
        op('part', { role: { type: 'string', enum: ['saucer'] }, enabled: { type: 'boolean' } }),
      ] },
    },
    observations: {
      type: 'array',
      description: '参考画像があるときだけ: 画像から読み取った特徴。画像がなければ空の配列。',
      items: object({
        feature: text('特徴の名前（輪郭・模様・比率など）'),
        value: text('読み取った内容'),
        certainty: { type: 'string', enum: ['seen', 'inferred', 'unknown'], description: 'seen = 画像からはっきり分かる / inferred = 推測 / unknown = 画像からは分からない（寸法・肉厚・裏側など）' },
      }),
    },
  });
}
