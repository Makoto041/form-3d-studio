// 生成ルーター: 意図（intent.js）と、使える方式の宣言（providers.js）、予算、利用者の承認から、
// 「この依頼をどの方式で作るか」を決める。副作用の無い純粋な関数で、外部とは通信しない。
//
// 守る規則（テストで総当たりして確かめる）:
//   1. 有料の方式は、その依頼に対する利用者の承認（方式の名前と上限額）がある場合にだけ選ぶ。
//      無料の方式が使えない・失敗した・品質が足りない、といった理由で有料へ自動的に切り替えることはしない。
//   2. 費用が分からない有料の方式は選ばない（承認があっても）。見積もりが承認額・予算の残りを超える場合も選ばない。
//   3. 選べる方式が無いときは、必ず使える精密設計に倒し、その理由と、承認すれば使える選択肢を返す。
//   4. 寸法や嵌合が要る依頼は精密設計にする（自由造形のメッシュは寸法を保証できないため）。

import { TIERS } from './providers.js';

const usd = (value) => `$${value.toFixed(2)}`;

/** 入力の種類が合い、いま使える方式か。文章だけの依頼を、画像しか受け付けない方式へは送らない。 */
export const providerFits = (provider, hasImage) => provider.available && (provider.accepts.text || (hasImage && provider.accepts.image));

/**
 * 有料の方式を使えない理由（使えるなら null）。ルーターと、ジョブを始める直前の確認の両方がこの 1 つを使う。
 * @param {number} [limitUsd] 利用者が承認した上限額（承認が無い段階の見積もり表示では省略）
 */
export function paidBlocker(provider, { hasImage = false, budget, limitUsd = Infinity }) {
  if (!provider.available) return { code: 'unavailable', message: provider.unavailableReason };
  if (!providerFits(provider, hasImage)) return { code: 'input_not_supported', message: 'この方式は、参考画像のある依頼だけを受け付けます。' };
  if (provider.costUsd === null) return { code: 'cost_unknown', message: '1 回あたりの費用が設定されていないため、使えません。' };
  // 模擬の方式は模擬の帳簿の残りで判定する（実際の予算は使わない）。残りが分からない（無い・数でない）ときは止める。
  const remaining = provider.mock === true ? budget.simulatedRemainingUsd : budget.remainingUsd;
  if (!(typeof remaining === 'number' && provider.costUsd <= remaining)) {
    const shown = typeof remaining === 'number' && Number.isFinite(remaining) ? remaining : 0;
    return { code: 'over_budget', message: provider.mock === true ? `模擬の予算の残り（${usd(shown)}）を超えます。` : `今月の予算の残り（${usd(shown)}）を超えます。` };
  }
  const cap = budget.providerRemainingUsd?.[provider.id];
  if (cap !== undefined && provider.costUsd > cap) return { code: 'over_provider_cap', message: `この方式の今月の上限の残り（${usd(cap)}）を超えます。` };
  if (provider.costUsd > limitUsd) return { code: 'over_approved', message: `見積もり（${usd(provider.costUsd)}）が、承認された上限（${usd(limitUsd)}）を超えます。` };
  return null;
}

/** 承認の形（方式の名前と、正の上限額）。 */
export const validApproval = (approval) => approval !== null && typeof approval === 'object' && typeof approval.providerId === 'string'
  && typeof approval.maxUsd === 'number' && Number.isFinite(approval.maxUsd) && approval.maxUsd > 0;

/**
 * @param {object} input
 * @param {{need: string, dimensionCritical: boolean, quality: string, reasons: string[]}} input.intent 検証済みの意図
 * @param {boolean} [input.hasImage] 参考画像が付いているか
 * @param {ReadonlyArray<object>} input.providers defineProvider() で作った宣言
 * @param {{remainingUsd: number, providerRemainingUsd?: Record<string, number>}} input.budget 予算の残り（全体と方式ごと）
 * @param {{providerId: string, maxUsd: number}|null} [input.approval] この依頼 1 回に対する、有料の方式の承認
 * @param {'precision'|'creative'|'ultra'|null} [input.preference] 利用者が方式を指定した場合（費用の承認にはならない）
 */
export function routeGeneration({ intent, hasImage = false, providers, budget, approval = null, preference = null }) {
  const precision = providers.find((p) => p.tier === 'precision' && p.available);
  if (!precision) throw new Error('精密設計の方式が登録されていません（常に使える方式として必須です）。');
  const reasons = [...intent.reasons];

  const functional = intent.need === 'functional' || intent.dimensionCritical;
  const wanted = preference ?? (functional ? 'precision' : intent.quality === 'high' ? 'ultra' : 'creative');
  if (preference) reasons.push(`方式の指定: ${TIERS[preference].label}`);

  const fits = (p) => providerFits(p, hasImage);
  // 有料の方式ごとに、承認すれば使えるか・使えないならなぜかを求める（画面で費用と一緒に示すため）。
  const blockedBy = (p, limitUsd = Infinity) => paidBlocker(p, { hasImage, budget, limitUsd });
  const offers = providers.filter((p) => p.paid).map((p) => {
    const blocked = blockedBy(p);
    return { providerId: p.id, tier: p.tier, label: p.label, estimatedUsd: p.costUsd, sendsDataOut: p.sendsDataOut, requires: 'approval', blocked };
  });

  const result = (provider, extra = {}) => ({
    decision: { providerId: provider.id, tier: provider.tier, label: provider.label, output: provider.output, paid: provider.paid, estimatedUsd: provider.costUsd, mock: provider.mock },
    wanted,
    degraded: provider.tier !== wanted,
    reasons,
    offers: wanted === 'precision' ? [] : offers,
    approvalRejected: null,
    ...extra,
  });

  if (wanted === 'precision') {
    // 承認が付いていても、精密設計で足りる依頼には有料の方式を使わない。
    const approvalRejected = approval ? { code: 'not_needed', message: '寸法や機能で決まる依頼のため、費用のかからない精密設計で作ります（有料の方式は使いません）。' } : null;
    return result(precision, { approvalRejected });
  }

  // ---- 自由造形を望む依頼
  let approvalRejected = null;
  if (approval) {
    const target = validApproval(approval) ? providers.find((p) => p.id === approval.providerId && p.paid) : null;
    if (!validApproval(approval)) approvalRejected = { code: 'invalid_approval', message: '承認の内容（方式と上限額）が不正です。' };
    else if (!target) approvalRejected = { code: 'unknown_provider', message: '承認された方式が見つかりません。' };
    else {
      const blocked = blockedBy(target, approval.maxUsd);
      if (!blocked) {
        reasons.push(`${target.label} の利用が承認されています（見積もり ${usd(target.costUsd)}、上限 ${usd(approval.maxUsd)}）`);
        return result(target);
      }
      approvalRejected = blocked;
    }
  }

  // 無料の自由造形。実際の生成ができるものを、模擬より優先する。
  const local = providers.filter((p) => p.tier === 'creative' && fits(p)).sort((a, b) => Number(a.mock) - Number(b.mock))[0];
  if (local) {
    if (wanted === 'ultra') reasons.push('高い品質の自由造形は有料の方式になるため、承認があるまでは費用のかからない方式で作ります');
    if (local.mock) reasons.push('この環境の自由造形は模擬です（決まった形を返します。実際の生成ではありません）');
    return result(local, { approvalRejected });
  }

  reasons.push('この環境では自由造形の方式を使えないため、精密設計で近い形を作ります（有料の方式へは自動で切り替えません）');
  return result(precision, { approvalRejected });
}
