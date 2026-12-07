// 環境変数から設定を組み立てる。API キーの値はここに保持しない（SDK が環境変数から直接読む）。
import path from 'node:path';

// 既知モデルの単価 (USD / 100 万トークン)。公式の料金表を 2026-11 時点で確認した値。
// 料金は変わり得るので、FORM_AI_PRICE_* で必ず上書きできるようにしている。
export const KNOWN_PRICES = Object.freeze({
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
});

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

  const build = (env.FORM_PRINTER_BUILD_MM || '256,256,256').split(',').map(Number);
  if (build.length !== 3 || build.some((n) => !Number.isFinite(n) || n <= 0)) throw new Error('FORM_PRINTER_BUILD_MM は "256,256,256" の形式です。');

  return {
    host: env.FORM_HOST || '127.0.0.1',
    port: number(env, 'FORM_PORT', number(env, 'PORT', 8787, { min: 0, max: 65535, integer: true }), { min: 0, max: 65535, integer: true }),
    dataDir: path.resolve(env.FORM_DATA_DIR || 'data'),
    // 追加で許可する Host ヘッダー（Tailscale Serve のホスト名など）。"*" で検査を無効化。
    allowedHosts: (env.FORM_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
    printer: {
      name: env.FORM_PRINTER_NAME || 'Bambu Lab X2D（造形範囲は暫定値）',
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
      maxRetries: number(env, 'FORM_AI_MAX_RETRIES', 1, { min: 0, max: 3, integer: true }),
      monthlyBudgetUsd: number(env, 'FORM_AI_MONTHLY_BUDGET_USD', 20, { min: 0, max: 1000 }),
      dailyRequestLimit: number(env, 'FORM_AI_DAILY_REQUEST_LIMIT', 100, { min: 0, max: 10000, integer: true }),
    },
  };
}
