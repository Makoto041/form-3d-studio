// 生成方式（プロバイダー）の「できること」の宣言。ルーターはこの宣言だけを見て判断する。
//
// 3 つの層:
//   precision = 精密設計。AI は構造化された変更操作だけを返し、形は同梱の形状エンジン（JS + Manifold）が作る。寸法は正確。
//   creative  = 自由造形（ローカル）。自宅の GPU などで動かす形状生成モデル。従量の費用は無い。
//   ultra     = 自由造形（有料 API）。1 回ごとに費用がかかる。利用者がその 1 回を承認したときだけ使う。
// 特定のサービス名・モデル名・単価はここに書かない（設定とアダプタが持つ。料金は変わるため）。

export const TIERS = Object.freeze({
  precision: { label: '精密設計', note: '寸法・肉厚・穴・嵌合を数値どおりに作ります。あとから数値で直せます。' },
  creative: { label: '自由造形（ローカル）', note: '自由な形を作ります。寸法は生成後に合わせます。従量の費用はかかりません。' },
  ultra: { label: '自由造形（有料）', note: '外部の有料サービスで作ります。1 回ごとに費用がかかるため、毎回の承認が必要です。' },
});

export const TIER_IDS = Object.freeze(Object.keys(TIERS));

const ID = /^[a-z][a-z0-9-]{1,39}$/;

/**
 * プロバイダーの宣言を検証して凍結する。形が違えば例外（起動時の設定ミスを早く見つける）。
 *
 * @param {object} input
 * @param {string} input.id            内部の識別子（英小文字・数字・ハイフン）
 * @param {'precision'|'creative'|'ultra'} input.tier
 * @param {string} input.label         利用者に見せる名前
 * @param {'design'|'mesh'} input.output  design = 編集できる設計データ / mesh = 外部で作られたメッシュ（設計データではない）
 * @param {{text: boolean, image: boolean}} input.accepts
 * @param {boolean} input.paid         1 回ごとの費用が発生するか
 * @param {number|null} input.costUsd  1 回の生成で発生し得る最大の費用（失敗・再試行ぶんを含む見積もり）。不明なら null
 * @param {boolean} input.available    いまこの環境で使えるか
 * @param {string} [input.unavailableReason]
 * @param {boolean} [input.mock]       固定の応答を返す模擬か（実際の生成ではない）
 * @param {boolean} [input.sendsDataOut] 指示文や画像を外部へ送るか
 */
export function defineProvider(input) {
  const fail = (message) => { throw new Error(`プロバイダーの宣言が不正です（${input?.id ?? '?'}）: ${message}`); };
  if (input === null || typeof input !== 'object') fail('オブジェクトで指定します。');
  if (typeof input.id !== 'string' || !ID.test(input.id)) fail('id は英小文字で始まる 2〜40 文字（英小文字・数字・ハイフン）です。');
  if (!TIER_IDS.includes(input.tier)) fail(`tier は ${TIER_IDS.join(' / ')} のいずれかです。`);
  if (typeof input.label !== 'string' || !input.label.trim() || input.label.length > 40) fail('label は 1〜40 文字です。');
  if (input.output !== 'design' && input.output !== 'mesh') fail('output は design か mesh です。');
  if (typeof input.accepts?.text !== 'boolean' || typeof input.accepts?.image !== 'boolean') fail('accepts.text / accepts.image は真偽値です。');
  if (typeof input.paid !== 'boolean') fail('paid は真偽値です。');
  if (input.costUsd !== null && !(typeof input.costUsd === 'number' && Number.isFinite(input.costUsd) && input.costUsd >= 0)) fail('costUsd は 0 以上の数か null です。');
  if (typeof input.available !== 'boolean') fail('available は真偽値です。');
  // 層と費用の整合。「無料の層に有料のものが紛れ込む」設定を、起動時に止める。
  if (input.tier === 'ultra' && !input.paid) fail('ultra は有料の方式だけです。');
  if (input.tier !== 'ultra' && input.paid) fail('precision / creative に、生成 1 回ごとに費用がかかる方式は登録できません（ultra に登録します）。');
  if (!input.paid && input.costUsd !== null && input.costUsd !== 0) fail('費用のかからない方式の costUsd は 0 か null です。');
  // 有料なのに 1 回の費用が 0 の宣言は、見積もり・月の上限・「有料」の表示がどれも効かなくなるので、宣言の段階で止める（未定なら null）。
  if (input.paid && input.costUsd !== null && !(input.costUsd > 0)) fail('有料の方式の costUsd は正の数か null です。');
  // 模擬（mock）は外部へ何も送らない。自己申告の mock が、実際の外部送信・実課金の方式を模擬の帳簿へ回す抜け道にならないように、組み合わせを拒否する。
  if (input.mock === true && input.sendsDataOut === true) fail('mock の方式は外部へ送信できません（mock と sendsDataOut は同時に true にできません）。');
  if (input.tier === 'precision' && input.output !== 'design') fail('precision の出力は design です。');
  if (input.tier !== 'precision' && input.output !== 'mesh') fail('creative / ultra の出力は mesh です。');
  return Object.freeze({
    id: input.id,
    tier: input.tier,
    label: input.label.trim(),
    output: input.output,
    accepts: Object.freeze({ text: input.accepts.text, image: input.accepts.image }),
    paid: input.paid,
    costUsd: input.paid ? input.costUsd : 0,
    available: input.available,
    unavailableReason: input.available ? null : String(input.unavailableReason || '設定されていません。'),
    mock: input.mock === true,
    sendsDataOut: input.sendsDataOut === true,
  });
}

/** 画面や API に出してよい形（内部の設定値を含めない）。 */
export function describeProvider(provider) {
  return {
    id: provider.id,
    tier: provider.tier,
    tierLabel: TIERS[provider.tier].label,
    label: provider.label,
    output: provider.output,
    accepts: { ...provider.accepts },
    paid: provider.paid,
    estimatedUsd: provider.costUsd,
    available: provider.available,
    unavailableReason: provider.unavailableReason,
    mock: provider.mock,
    sendsDataOut: provider.sendsDataOut,
  };
}
