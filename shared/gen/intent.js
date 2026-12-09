// 依頼の「意図」: どの生成方式が向いているかを決めるための、小さな構造化データ。
//
// 役割の分け方:
//   - 意図を読むのは AI（実 API ではこのスキーマで構造化出力させる。開発時は下の決定論的なモック）。
//   - 費用・利用可否・承認の規則を当てはめるのはコード（router.js）。AI は「有料の方式を使う」とは決められない。
// AI が返すのはこの閉じた語彙だけで、プロバイダーの名前や費用を返す場所は無い。

import { PROMPT_MAX } from '../spec.js';

/** functional = 寸法や機能で決まる実用品 / freeform = 自由な造形（彫刻・生き物・有機的な形） */
export const NEEDS = Object.freeze(['functional', 'freeform']);
/** draft = 試作でよい / standard = ふつう / high = 細部の質を優先 */
export const QUALITIES = Object.freeze(['draft', 'standard', 'high']);
export const REASONS_MAX = 4;
export const REASON_MAX = 80;

/** 実 API の構造化出力に渡す JSON スキーマ（閉じた集合。未知のキーは受け付けない）。 */
export function intentSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['need', 'dimensionCritical', 'quality', 'reasons'],
    properties: {
      need: { type: 'string', enum: [...NEEDS] },
      dimensionCritical: { type: 'boolean' },
      quality: { type: 'string', enum: [...QUALITIES] },
      reasons: { type: 'array', items: { type: 'string' } },
    },
  };
}

/**
 * AI（またはモック）が返した意図を検証する。信頼しない入力として扱い、形が違えば全体を拒否する。
 * @returns {{ok: true, intent: object} | {ok: false, message: string}}
 */
export function validateIntent(input) {
  const fail = (message) => ({ ok: false, message });
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return fail('意図はオブジェクトで指定します。');
  const allowed = ['need', 'dimensionCritical', 'quality', 'reasons'];
  for (const key of Object.keys(input)) if (!allowed.includes(key)) return fail(`意図に未知の項目があります: ${key}`);
  if (!NEEDS.includes(input.need)) return fail('need は functional か freeform です。');
  if (typeof input.dimensionCritical !== 'boolean') return fail('dimensionCritical は真偽値です。');
  if (!QUALITIES.includes(input.quality)) return fail(`quality は ${QUALITIES.join(' / ')} のいずれかです。`);
  if (!Array.isArray(input.reasons) || input.reasons.length > REASONS_MAX) return fail(`reasons は ${REASONS_MAX} 件までの配列です。`);
  const reasons = [];
  for (const reason of input.reasons) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > REASON_MAX || /[\u0000-\u001f\u007f]/.test(reason)) return fail(`reasons は 1〜${REASON_MAX} 文字の文字列です。`);
    reasons.push(reason.trim());
  }
  return { ok: true, intent: { need: input.need, dimensionCritical: input.dimensionCritical, quality: input.quality, reasons } };
}

// ---- 決定論的なモック（鍵・通信なし）。言い回しの揺れには弱いので、分からないときは精密設計（費用ゼロ）側に倒す。

const FREEFORM = /彫刻|彫像|フィギュア|キャラクター|マスコット|オブジェ|置物|胸像|像(?!度)|顔|生き物|動物|猫|ねこ|ネコ|犬|いぬ|イヌ|鳥|うさぎ|ウサギ|熊|くま|クマ|魚|恐竜|ドラゴン|竜|龍|人形|人物|手の形|花の形|葉の形|葉っぱ|きのこ|キノコ|貝殻|有機的|オーガニック|自由な形|自由造形|リアルな|写実/;
const FUNCTIONAL = /鉢|プランター|受け皿|ソーサー|トレー|トレイ|収納|ケース|箱|ボックス|ペン立て|スタンド|ホルダー|花瓶|一輪挿し|カバー|仕切り|排水|穴|嵌合|はめ|フック|小物入れ|皿|コースター/;
const DIMENSION = /\d+(?:\.\d+)?\s*(?:mm|cm|ミリ|センチ)|直径|内径|外径|肉厚|厚み|すき間|隙間|ぴったり|に入る|が入る|に合う|に合わせ|嵌合|はめ込/i;
const HIGH = /高品質|高精細|精細|細部まで|ディテール|最高|きれいに|綺麗に|本番|仕上げ/;
const DRAFT = /ざっくり|ラフ|試し|試作|とりあえず|下書き|簡単に/;

/**
 * 指示文から意図を決める（モック）。同じ入力からは必ず同じ結果になる。
 * @param {string} prompt
 * @param {{hasImage?: boolean}} context
 */
export function classifyIntent(prompt, { hasImage = false } = {}) {
  const text = String(prompt ?? '').slice(0, PROMPT_MAX);
  const freeform = FREEFORM.test(text);
  const functional = FUNCTIONAL.test(text);
  const dimensionCritical = DIMENSION.test(text);
  const reasons = [];
  let need = 'functional';
  if (freeform && !dimensionCritical) {
    need = 'freeform';
    reasons.push(functional ? '自由な造形の要素があり、寸法の指定はありません' : '自由な造形（定義済みの形の組み合わせでは表せない形）の依頼です');
  } else if (freeform && dimensionCritical) {
    reasons.push('自由な造形の要素がありますが、寸法や嵌合の指定があるため精密設計を優先します');
  } else if (dimensionCritical) {
    reasons.push('寸法や嵌合の指定があります');
  } else if (functional) {
    reasons.push('定義済みの形（鉢・トレー・収納など）で作れる実用品です');
  } else {
    reasons.push('自由な造形の依頼とは読み取れないため、費用のかからない精密設計で進めます');
  }
  if (hasImage) reasons.push('参考画像があります');
  const quality = HIGH.test(text) ? 'high' : DRAFT.test(text) ? 'draft' : 'standard';
  return { need, dimensionCritical, quality, reasons };
}
