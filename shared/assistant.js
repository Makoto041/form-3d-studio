// モックの窓口。指示文と現在の設計から、返答と新しい設計を決める（決定論的・通信なし）。
//   - 旧形式（version 1）の作品への単純な寸法指示は、従来の解釈器（interpret.js）がそのまま扱う
//   - 新しい設計モデル（version 2）の作品と、旧形式では表せない指示は、プラン方式で扱う
// 返す形は実 API アダプタと共通（server/app.js が同じ検証を通す）。
import { interpret } from './interpret.js';
import { checkDesign, isModel } from './design.js';
import { describeModel } from './model/describe.js';
import { needsModel, planFromPrompt } from './model/interpret.js';
import { applyPlan } from './model/plan.js';
import { ARCHETYPES } from './model/samples.js';

// 旧形式では表せない指示の目印。ケースの作成・内寸の指定・作れない物の作成を断るかは、文脈で決まるので needsModel が判定する
// （「ケースに入るように」「スタンドに置くので」のような修飾だけの文は、これまでどおり旧形式の解釈器が扱う）。
const NEEDS_MODEL = /花瓶|一輪挿し|収納|オーガナイザー|ペン立て|仕切|区切|排水|水抜き|底穴|持ち手|取っ手|ハンドル|非対称|アシンメトリ|有機|オーガニック|ゆらぎ|別部品|鉢セット|受け皿(?:付き|つき|を(?:付け|つけ|追加))|\d\s*号|陶器|セラミック|高級感|上部|下部|口元|胴を|首を|くびれ|絞って|絞る|すぼめ|膨ら|ふくら|フィン|建築的|波模様|波形|ウェーブ|ファセット|多角形|ダイヤ|キルト|曲線|カーブ|なめらか|滑らか|[%％]|パーセント|\d\s*割|\d\s*倍|半分|デザインは(?:維持|そのまま)|ペンスタンド/;

/** 参考画像を受け取ったときに必ず添える文言。モックは画像を解析しない（解析したかのように振る舞わない）。サーバーのモックとプレビュー版で共用。 */
export const MOCK_IMAGE_NOTE = '参考画像は受け取りましたが、モック応答では画像を解析していません（文章の指示だけを反映しました）。画像の読み取りは実際の AI を接続したときの機能で、実 API での動作は未検証です。';

const ARCHETYPE_MODELS = Object.fromEntries(ARCHETYPES.map((archetype) => [archetype.id, archetype.model]));
const HINT = '「上部を少し絞って」「仕切りを追加」「受け皿と本体を別部品に」「サイズを 20% 小さく」「高さを 150mm に」のように指示してください。';

export const usesModel = (prompt, current) => (current ? isModel(current) : false) || NEEDS_MODEL.test(String(prompt).normalize('NFKC')) || needsModel(prompt, current);

/** プランの適用結果から返答文を組み立てる（モック・実 API で共通）。 */
export function composeReply({ applied, plan, unsupported = [], lead = null }) {
  const lines = [];
  if (lead) {
    lines.push(lead);
    // AI 自身の説明とは別に、実際に変わった値（適用前後の差分）を必ず添える。
    if (!applied.created && applied.changes.length) lines.push(`変更点: ${applied.changes.map((change) => change.text).join('、')}。ほかの値は変えていません。`);
  } else if (applied.created) lines.push(`${describeModel(applied.spec)}を作成しました。`);
  else if (applied.changes.length) lines.push(`変更しました: ${applied.changes.map((change) => change.text).join('、')}。ほかの値は変えていません。`);
  if (applied.converted && applied.changes.length) lines.push('この指示は旧形式では表せないため、新しい造形エンジンの設計に変換しました（形は近似です。変換前の版は履歴に残ります）。');
  for (const assumption of plan.intent.assumptions ?? []) lines.push(`前提: ${assumption}`);
  for (const note of applied.notes) lines.push(note);
  if (unsupported.length) lines.push(`未対応のため反映していません: ${unsupported.join('、')}。`);
  return lines.join('\n');
}

/**
 * @param {string} prompt
 * @param {object|null} current
 * @returns {{reply: string, spec: object|null, notes: string[], changed: boolean, plan?: object, changes?: object[]}}
 */
export function respond(prompt, current = null) {
  if (!usesModel(prompt, current)) return interpret(prompt, current);

  const { plan, unsupported, refused } = planFromPrompt(prompt, current, ARCHETYPE_MODELS);
  const fallback = current;
  const failure = (reply) => ({ reply, spec: fallback, notes: [], changed: false, plan });
  // 作れない物（スタンドなど）を、近い原型で代用して作らない。何も変えずに理由を返す。
  if (refused) return failure(`${refused}は、精密設計の形の語彙（器の断面・輪郭・模様・加工）では作れないため、作成していません。${current ? '形は変えていません。' : ''}外部で作ったファイルの取り込みは準備中です。`);
  const applied = applyPlan(current, plan);
  if (!applied.ok) return failure(`その指示は適用できませんでした。${applied.message}`);
  if (!applied.created && !applied.changes.length) {
    // 適用しなかった理由が分かっているとき（「持ち手の厚みは指定できません」など）は、決まり文句ではなくその理由を返す。
    const reasons = [...plan.intent.assumptions, ...applied.notes];
    return failure(unsupported.length
      ? `未対応のため反映していません: ${unsupported.join('、')}。形は変えていません。`
      : reasons.length ? `形は変えていません。${reasons.join(' ')}`
        : `指示を形の変更に結び付けられませんでした（すでにその状態の可能性もあります）。${HINT}`);
  }
  const problem = checkDesign(applied.spec);
  if (problem) return failure(`その組み合わせでは形が成立しません。${problem}`);
  return { reply: composeReply({ applied, plan, unsupported }), spec: applied.spec, notes: applied.notes, changed: true, plan, changes: applied.changes };
}
