// Claude API アダプタ（サーバー側限定）。公式 SDK を使い、構造化出力で JSON だけを受け取る。
// - このモジュールはブラウザへ配信されない（静的配信は web/ と shared/ のみ）。
// - API キーは SDK が環境変数 ANTHROPIC_API_KEY から読む。コードやログでは扱わない。
// - 受け取った JSON は呼び出し側で normalizeSpec により検証される。コードとして実行する経路はない。
// 実 API での動作は未検証（鍵を設定していないため）。テストは注入した偽クライアントで行う。
import { AppError } from '../errors.js';
import { SHAPES, SHAPE_TYPES } from '../../shared/shapes/index.js';
import { COLORS, MATERIALS, PROMPT_MAX, aiOutputSchema, specFromAiOutput } from '../../shared/spec.js';
import { costUsd } from '../budget.js';

export function buildSystemPrompt() {
  const shapes = SHAPE_TYPES.map((type) => {
    const s = SHAPES[type];
    const fields = s.fields.map((f) => `  - ${f.key}: ${f.label} ${f.min}〜${f.max}${f.unit}（刻み ${f.step}）`).join('\n');
    return `- ${type}（${s.label}）: ${s.description}\n${fields}`;
  }).join('\n');
  const materials = Object.entries(MATERIALS).map(([id, m]) => `- ${id}: ${m.note}`).join('\n');
  const colors = COLORS.map((c) => `${c.label} ${c.hex}`).join('、');
  return `あなたは個人用 3D プリント設計ツール「FORM / 3D Studio」の設計アシスタントです。
利用者の指示 (instruction) と現在の設計 (current_design、新規なら null) を受け取り、更新後の設計全体を返します。
返した値はパラメトリックな形状エンジンにそのまま渡され、メッシュが生成されます。

作れる形状は次の ${SHAPE_TYPES.length} 種類だけです。寸法の単位は mm です。
${shapes}

素材:
${materials}

色は #rrggbb 形式です。迷ったら次から選んでください: ${colors}

方針:
- 指示で触れられていない値は、現在の設計の値をそのまま保ちます。
- 範囲外の値を求められたら最も近い範囲内の値にし、そのことを reply で伝えます。
- 上の形状で表現できない要求（自由形状、取っ手、仕切りなど）には、設計を変えずに reply で対応できない旨と近い代案を伝えます。
- reply は日本語で 1〜3 文。何をどう変えたかを具体的な数値で書きます。印刷できることの保証はしません。`;
}

function defaultErrors(Anthropic) {
  return {
    Authentication: Anthropic.AuthenticationError,
    PermissionDenied: Anthropic.PermissionDeniedError,
    BadRequest: Anthropic.BadRequestError,
    RateLimit: Anthropic.RateLimitError,
    Connection: Anthropic.APIConnectionError,
    Api: Anthropic.APIError,
  };
}

/**
 * @param {object} ai config.ai
 * @param {{client?: object, errors?: object}} deps テスト用の差し替え。省略時は公式 SDK を遅延読み込みする。
 */
export async function createAnthropicProvider(ai, deps = {}) {
  let { client, errors } = deps;
  if (!client) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    // 再試行とタイムアウトは SDK に任せ、回数と時間だけを設定で絞る。
    client = new Anthropic({ timeout: ai.timeoutMs, maxRetries: ai.maxRetries });
    errors = defaultErrors(Anthropic);
  }
  errors ??= {};
  const is = (error, name) => Boolean(errors[name]) && error instanceof errors[name];
  const system = buildSystemPrompt();
  const schema = aiOutputSchema();
  const schemaChars = JSON.stringify(schema).length;

  // 送信前に上限を見積もる。日本語は 1 文字 1 トークンを超え得るので、文字数の 2 倍で見積もる。
  const worstCaseUsage = (spec) => ({
    inputTokens: Math.ceil((system.length + schemaChars + PROMPT_MAX + JSON.stringify(spec ?? null).length) * 2),
    outputTokens: ai.maxOutputTokens,
  });

  return {
    name: 'anthropic',
    model: ai.model,
    billable: true,
    /** 1 回の generate で発生し得る最大コスト。失敗した試行にも課金される前提で再試行ぶんを掛ける。 */
    worstCaseUsd: (spec) => costUsd(worstCaseUsage(spec), ai.price) * (ai.maxRetries + 1),

    async generate({ prompt, spec }) {
      let response;
      try {
        response = await client.messages.create({
          model: ai.model,
          max_tokens: ai.maxOutputTokens,
          system,
          output_config: { effort: ai.effort, format: { type: 'json_schema', schema } },
          messages: [{ role: 'user', content: JSON.stringify({ instruction: prompt, current_design: spec ?? null }) }],
        });
      } catch (error) {
        // 利用量が分からない失敗（タイムアウト・接続断・5xx）は、最大コストを使ったものとして記録させる。
        if (is(error, 'Authentication') || is(error, 'PermissionDenied')) {
          throw new AppError(502, 'ai_auth', 'AI の認証に失敗しました。サーバーの API キー設定を確認してください。', { billed: 'none' });
        }
        if (is(error, 'BadRequest')) {
          throw new AppError(502, 'ai_bad_request', 'AI へのリクエストが受け付けられませんでした。モデル名などの設定を確認してください。', { billed: 'none' });
        }
        if (is(error, 'RateLimit')) {
          throw new AppError(503, 'ai_rate_limited', 'AI が混み合っています。少し待ってからもう一度試してください。', { billed: 'none' });
        }
        if (is(error, 'Connection')) {
          throw new AppError(504, 'ai_timeout', 'AI の応答がタイムアウトしました。もう一度試すか、寸法スライダーで編集してください。', { billed: 'unknown' });
        }
        throw new AppError(502, 'ai_error', 'AI の呼び出しに失敗しました。もう一度試してください。', { billed: 'unknown' });
      }

      const u = response.usage ?? {};
      const usage = {
        inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
        outputTokens: u.output_tokens ?? 0,
      };
      // stop_reason を確認してから content を読む（拒否や打ち切りではスキーマどおりとは限らない）。
      if (response.stop_reason === 'refusal') {
        throw new AppError(422, 'ai_refused', 'AI がこの指示への対応を見送りました。表現を変えて試してください。', { usage });
      }
      if (response.stop_reason === 'max_tokens') {
        throw new AppError(502, 'ai_truncated', 'AI の応答が途中で打ち切られました。指示を短くして試してください。', { usage });
      }
      const text = (response.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      let output;
      try {
        output = JSON.parse(text);
      } catch {
        throw new AppError(502, 'ai_invalid_output', 'AI の出力を解釈できませんでした。現在の形は変更していません。', { usage });
      }
      const candidate = specFromAiOutput(output);
      if (!candidate || typeof output.reply !== 'string') {
        throw new AppError(502, 'ai_invalid_output', 'AI の出力が仕様に合いませんでした。現在の形は変更していません。', { usage });
      }
      return { reply: output.reply.slice(0, 1000), spec: candidate, usage };
    },
  };
}
