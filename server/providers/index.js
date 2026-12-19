// プロバイダーの選択。条件を 1 つでも満たさなければ必ずモックへ倒す（フェイルクローズ）。
import { createMockProvider } from './mock.js';

/** @returns {{use: 'mock'|'anthropic', reason: string}} */
export function resolveProvider(ai) {
  if (ai.provider !== 'anthropic') return { use: 'mock', reason: 'FORM_AI_PROVIDER が mock（既定）です。' };
  if (ai.inCi) return { use: 'mock', reason: 'CI 環境では実 API を呼びません。' };
  if (!ai.keyPresent) return { use: 'mock', reason: 'ANTHROPIC_API_KEY が未設定です。' };
  const positive = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;
  // 単価は入力・出力のどちらも正の数のときだけ有効。0 や負だと最大額・実費が 0 になり、月の予算の上限が効かなくなる。
  if (!ai.price || !positive(ai.price.input) || !positive(ai.price.output)) return { use: 'mock', reason: `モデル ${ai.model} の単価が不明です。FORM_AI_PRICE_INPUT_PER_MTOK / FORM_AI_PRICE_OUTPUT_PER_MTOK を設定してください。` };
  if (ai.monthlyBudgetUsd <= 0) return { use: 'mock', reason: '月間予算が 0 です。' };
  return { use: 'anthropic', reason: '実 API が有効です。' };
}

export async function createProvider(ai, deps = {}) {
  const resolved = resolveProvider(ai);
  if (resolved.use === 'anthropic') {
    const { createAnthropicProvider } = await import('./anthropic.js');
    return { provider: await createAnthropicProvider(ai, deps), ...resolved };
  }
  return { provider: createMockProvider(), ...resolved };
}
