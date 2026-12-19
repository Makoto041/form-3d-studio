// 環境変数から設定を組み立てる。API キーの値はここに保持しない（SDK が環境変数から直接読む）。
import path from 'node:path';

// 既知モデルの単価 (USD / 100 万トークン)。公式の料金表を 2026-11 時点で確認した値。
// 料金は変わり得るので、FORM_AI_PRICE_* で必ず上書きできるようにしている。
export const KNOWN_PRICES = Object.freeze({
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
});

// 1 回の生成での再試行回数の上限。設定の検査と、アダプタの構築時の検査（server/providers/anthropic.js）が同じ値を使う。
export const MAX_RETRIES_LIMIT = 3;

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function number(env, key, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${key} の値が不正です（${min}〜${max}${integer ? ' の整数' : ''}）。`);
  }
  return value;
}

export function loadConfig(env = process.env) {
  const model = env.FORM_AI_MODEL || 'claude-opus-5-5';
  const known = KNOWN_PRICES[model];
  const priceInput = number(env, 'FORM_AI_PRICE_INPUT_PER_MTOK', known?.input ?? null, { min: 0 });
  const priceOutput = number(env, 'FORM_AI_PRICE_OUTPUT_PER_MTOK', known?.output ?? null, { min: 0 });

  const provider = (env.FORM_AI_PROVIDER || 'mock').toLowerCase();
  if (!['mock', 'anthropic'].includes(provider)) throw new Error('FORM_AI_PROVIDER は mock か anthropic です。');
  const effort = env.FORM_AI_EFFORT || 'low';
  if (!EFFORTS.includes(effort)) throw new Error(`FORM_AI_EFFORT は ${EFFORTS.join(' / ')} のいずれかです。`);

  // 自由造形の生成方式。既定は模擬（決まった形を返す。通信なし・費用なし）。off にすると、自由造形の依頼も精密設計で受ける。
  // 実際のローカル生成・有料 API のアダプタはまだ同梱していないので、ここで選べるのは mock と off だけ。
  const creative = (env.FORM_GEN_CREATIVE || 'mock').toLowerCase();
  if (!['mock', 'off'].includes(creative)) throw new Error('FORM_GEN_CREATIVE は mock か off です。');

  // 模擬の有料方式（mock-ultra）。既定は無効（off）。デモ・e2e のときだけ mock にする。実際の有料 API のアダプタは無く、ここで選べるのも off と mock だけ。
  // 費用は仮想の値で、実際の支出ではない（AI の月間予算 FORM_AI_MONTHLY_BUDGET_USD とは別の帳簿で数える）。
  const ultra = (env.FORM_GEN_ULTRA || 'off').toLowerCase();
  if (!['off', 'mock'].includes(ultra)) throw new Error('FORM_GEN_ULTRA は off か mock です。');

  const build = (env.FORM_PRINTER_BUILD_MM || '256,256,260').split(',').map(Number);
  if (build.length !== 3 || build.some((n) => !Number.isFinite(n) || n <= 0)) throw new Error('FORM_PRINTER_BUILD_MM は "256,256,260" の形式です。');

  const heapMb = number(env, 'FORM_TASK_HEAP_MB', 256, { min: 64, max: 4096, integer: true });
  if (number(env, 'FORM_TASK_RSS_MB', 768, { min: 64, max: 65536, integer: true }) <= heapMb) throw new Error('FORM_TASK_RSS_MB は FORM_TASK_HEAP_MB より大きくしてください。');

  return {
    host: env.FORM_HOST || '127.0.0.1',
    port: number(env, 'FORM_PORT', number(env, 'PORT', 8787, { min: 0, max: 65535, integer: true }), { min: 0, max: 65535, integer: true }),
    dataDir: path.resolve(env.FORM_DATA_DIR || 'data'),
    // 追加で許可する Host ヘッダー（Tailscale Serve のホスト名など）。"*" で検査を無効化。
    allowedHosts: (env.FORM_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
    printer: {
      name: env.FORM_PRINTER_NAME || 'Bambu Lab X2D',
      build,
      nozzle: number(env, 'FORM_PRINTER_NOZZLE_MM', 0.4, { min: 0.1, max: 2 }),
    },
    ai: {
      provider,
      keyPresent: Boolean(env.ANTHROPIC_API_KEY),
      inCi: Boolean(env.CI),
      model,
      effort,
      price: priceInput === null || priceOutput === null ? null : { input: priceInput, output: priceOutput },
      maxOutputTokens: number(env, 'FORM_AI_MAX_OUTPUT_TOKENS', 4000, { min: 256, max: 16000, integer: true }),
      timeoutMs: number(env, 'FORM_AI_TIMEOUT_MS', 60000, { min: 1000, max: 300000, integer: true }),
      maxRetries: number(env, 'FORM_AI_MAX_RETRIES', 0, { min: 0, max: MAX_RETRIES_LIMIT, integer: true }),
      monthlyBudgetUsd: number(env, 'FORM_AI_MONTHLY_BUDGET_USD', 20, { min: 0, max: 1000 }),
      dailyRequestLimit: number(env, 'FORM_AI_DAILY_REQUEST_LIMIT', 100, { min: 0, max: 10000, integer: true }),
    },
    // 重い形状処理を隔離して実行するワーカー（server/tasks/）。createTaskPool にそのまま渡せる形。server/index.js が自由造形の経路（server/gen/）に配線している。
    tasks: {
      size: number(env, 'FORM_TASK_WORKERS', 1, { min: 1, max: 8, integer: true }),
      timeoutMs: number(env, 'FORM_TASK_TIMEOUT_MS', 30000, { min: 1000, max: 600000, integer: true }),
      maxOldGenerationSizeMb: number(env, 'FORM_TASK_HEAP_MB', 256, { min: 64, max: 4096, integer: true }),
      maxQueue: number(env, 'FORM_TASK_MAX_QUEUE', 16, { min: 0, max: 1000, integer: true }),
      // 子 1 体の常駐メモリ（RSS）の上限と、読む間隔。既定は実測と独立レビューのあとに決める暫定値（既存のヒープ上限は緩めない）。
      maxRssMb: number(env, 'FORM_TASK_RSS_MB', 768, { min: 64, max: 65536, integer: true }),
      rssPollMs: number(env, 'FORM_TASK_RSS_POLL_MS', 100, { min: 10, max: 10000, integer: true }),
      // 子のメモリを読めない環境（/proc の無い macOS など）では、常に実行しない（task_unlimited）。解除の設定は無い。
    },
    gen: {
      creative,
      // 有料の生成方式 1 つが、1 か月に使える上限（全体の月間予算 FORM_AI_MONTHLY_BUDGET_USD の内側で効く）。
      providerCapUsd: number(env, 'FORM_GEN_PROVIDER_MONTHLY_CAP_USD', 5, { min: 0, max: 1000 }),
      timeoutMs: number(env, 'FORM_GEN_TIMEOUT_MS', 180000, { min: 1000, max: 900000, integer: true }),
      ultra,
      // 模擬の有料方式の設定（すべて仮想値）: 1 回の費用 / 模擬の月間予算 / 模擬の日次回数。上限を超える値は起動時に拒否する。
      ultraMockCostUsd: number(env, 'FORM_GEN_ULTRA_MOCK_COST_USD', 0.4, { min: 0.01, max: 10 }),
      simMonthlyBudgetUsd: number(env, 'FORM_GEN_SIM_MONTHLY_BUDGET_USD', 2, { min: 0, max: 100 }),
      simDailyLimit: number(env, 'FORM_GEN_SIM_DAILY_LIMIT', 10, { min: 0, max: 1000, integer: true }),
      // 有料の生成の見積もり（承認の根拠）の有効秒数。短すぎると承認の前に切れ、長すぎると古い見積もりで実行できてしまう。
      quoteTtlSec: number(env, 'FORM_GEN_QUOTE_TTL_SEC', 600, { min: 30, max: 3600, integer: true }),
    },
  };
}
