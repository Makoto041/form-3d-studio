// 生成方式の一覧を、設定から組み立てる。
// - precision（精密設計）は常に使える。実体は既存の /api/generate（AI は変更操作だけを返し、形は形状エンジンが作る）。
// - creative（ローカルの自由造形）は、いまは模擬だけ。実際の生成モデルのアダプタは、自宅サーバーで実測してから足す。
// - ultra（有料 API）のアダプタは、この段階では 1 つも同梱していない（契約・実 API の検証・本人の承認の前に、呼べるコードを置かない）。
//   テストは、同じ契約を満たす偽のプロバイダーを注入して、承認・予算・冪等性・失敗時の課金の扱いを確かめる。
import { defineProvider } from '../../shared/gen/providers.js';
import { createMockMeshProvider, createMockPaidProvider, isSimulatedProvider } from './mock.js';

export const PRECISION = defineProvider({
  id: 'precision',
  tier: 'precision',
  label: '精密設計',
  output: 'design',
  accepts: { text: true, image: true },
  paid: false,
  costUsd: 0,
  available: true,
});

/**
 * @param {{creative: 'mock'|'off'}} gen config.gen
 * @param {Array<{descriptor: object, generate: Function}>} [extra] 追加のプロバイダー（テスト用の差し替え）
 * @returns {Array<{descriptor: object, generate?: Function}>}
 */
export function createGenProviders(gen, extra = []) {
  const list = [{ descriptor: PRECISION }];
  if (gen.creative === 'mock') list.push(createMockMeshProvider());
  // 模擬の有料方式は、明示的に FORM_GEN_ULTRA=mock にしたときだけ（既定は登録しない）。実際の有料方式ではない。
  if (gen.ultra === 'mock') list.push(createMockPaidProvider({ costUsd: gen.ultraMockCostUsd }));
  for (const provider of extra) {
    // 名前の予約: id mock は外から使わせない（実の集計の除外 provider != 'mock' に漏れる id）。mock- で始まる id は、asSimulatedProvider を通した方式だけ。
    const id = provider.descriptor.id;
    if (id === 'mock') throw new Error('生成方式の id「mock」は予約されています（組み込み専用です）。');
    if (id.startsWith('mock-') && !isSimulatedProvider(provider)) throw new Error(`生成方式の id「${id}」は予約されています（mock- で始まる id は、模擬の方式として登録した方式だけ）。`);
    // 旗と出自を本番の配線で一致させる: 旗で判定するルーターと、出自で選ぶ帳簿が食い違わないよう、旗だけの有料の模擬方式は起動時に拒否する（無料の mock は対象外）。
    if (provider.descriptor.paid === true && provider.descriptor.mock === true && !isSimulatedProvider(provider)) throw new Error(`生成方式「${id}」は、有料で mock の旗を立てていますが、asSimulatedProvider を通していません（旗だけの自己申告は受け付けません）。`);
    if (list.some((entry) => entry.descriptor.id === provider.descriptor.id)) throw new Error(`生成方式の id が重複しています: ${provider.descriptor.id}`);
    list.push(provider);
  }
  return list;
}
