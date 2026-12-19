// Claude API アダプタ（サーバー側限定）。公式 SDK を使い、構造化出力で「プラン」だけを受け取る。
// - このモジュールはブラウザへ配信されない（静的配信は web/ と shared/ のみ）。
// - API キーは SDK が環境変数 ANTHROPIC_API_KEY から読む。コードやログでは扱わない。
// - AI が返すのは設計意図と変更操作（shared/model/ai.js のスキーマ）。設計への適用・丸め・差分の算出は
//   呼び出し側（server/app.js → applyPlan）が行う。AI の出力をコードとして実行する経路はない。
// 実 API での動作は未検証（鍵を設定していないため）。テストは注入した偽クライアントで行う。
import { AppError } from '../errors.js';
import { MATERIALS, PROMPT_MAX } from '../../shared/spec.js';
import { planSchema, planVocabulary } from '../../shared/model/ai.js';
import { validatePlan } from '../../shared/model/plan.js';
import { upgradeSpec } from '../../shared/model/upgrade.js';
import { MAX_RETRIES_LIMIT } from '../config.js';
import { costUsd } from '../budget.js';
import { IMAGE_TOKEN_CAP } from '../image.js';

export function buildSystemPrompt() {
  const materials = Object.entries(MATERIALS).map(([id, m]) => `- ${id}: ${m.note}`).join('\n');
  return `あなたは個人用 3D プリント設計ツール「FORM / 3D Studio」の設計アシスタントです。
利用者の指示 (instruction) と現在の設計 (current_design、新規なら null) を受け取り、「どこから始めて、何を変えるか」を返します。
設計の全体は返しません。返した変更操作は、決定論的な形状エンジンが現在の設計に適用してメッシュを生成します。

${planVocabulary()}

素材:
${materials}

方針:
- 指示で触れられていない値には触れません（changes に書かなければ、元の値がそのまま残ります）。
- 既存の形を直す指示では start は current にします。別の種類のものを求められたときだけ、原型から作り直します。
- 曖昧な指示は合理的な値で進め、置いた前提を intent.assumptions に書きます。
- 上の語彙で表せない要求（文字の刻印、蓋、ねじ山、輪になった取っ手、側面の透かし、自由な彫刻など）は、
  changes に入れず、reply で対応できないことと近い代案を伝えます。できないことをできたかのように書きません。
- 参考画像がある場合は、読み取った特徴を observations に書き、はっきり分かること (seen)・推測 (inferred)・
  画像からは分からないこと (unknown。実寸、肉厚、写っていない側など) を区別します。画像がなければ observations は空にします。
- reply は日本語で 1〜3 文。印刷できることの保証はしません。`;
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
/**
 * 応答の usage を厳格に読む。入力・出力は 0 以上の安全な整数のときだけ採用する。入力の合計が 0 の応答は異常として不明に倒す
 * （送った要求には必ず入力がある）。出力 0 は本文の無い拒否であり得るので、本文があるのに出力 0 かどうかは呼び出し側が確かめる。
 * キャッシュ分は無い・null なら 0（SDK の型は number | null）、数値なら入力と同じ条件。
 * 1 つでも満たさなければ null（利用量は不明。一部だけ採用しない）。合計が安全な整数を超えるときも不明。
 * 異常に大きい値は上限で切らない: 記録される費用が予約の最大額を超えても過小計上ではなく、実際の請求額に近い方へ倒れるため。
 * 各項目は 1 回だけ読む（読むたびに値が変わる応答で小さい方を採用しないため）。実際の usage の項目は実 API での確認が要る。
 */
export function readUsage(u) {
  if (u === null || typeof u !== 'object') return null;
  const ok = (v) => Number.isSafeInteger(v) && v >= 0;
  const cache = (v) => (v === undefined || v === null ? 0 : v);
  const outputTokens = u.output_tokens;
  const parts = [u.input_tokens, cache(u.cache_creation_input_tokens), cache(u.cache_read_input_tokens)];
  if (!ok(outputTokens) || !parts.every(ok)) return null;
  const inputTokens = parts[0] + parts[1] + parts[2];
  if (!Number.isSafeInteger(inputTokens) || inputTokens === 0) return null;
  return { inputTokens, outputTokens };
}

export async function createAnthropicProvider(ai, deps = {}) {
  // 再試行回数は予約額（最悪額）と再試行の打ち切りの両方に使う。設定の読み込み（loadConfig）を通らない構築でも、0〜上限の整数以外は拒む
  // （fail-closed。丸めない・既定値に落とさない。undefined も拒む: 呼び出し元は必ず設定の値を渡す）。
  const retries = ai?.maxRetries;
  if (typeof retries !== 'number' || !Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES_LIMIT) {
    throw new Error(`ai.maxRetries は 0〜${MAX_RETRIES_LIMIT} の整数（number）でなければなりません。`);
  }
  let { client, errors } = deps;
  if (!client) {
    const Anthropic = deps.Anthropic ?? (await import('@anthropic-ai/sdk')).default; // deps.Anthropic は試験が作るときの引数を確かめるための差し替え
    // タイムアウトは SDK に任せる（1 試行ごと）。再試行は SDK に任せず、下の generate が数える（帳簿が過小にならないよう、各試行の課金を数える必要があるため）。
    client = new Anthropic({ timeout: ai.timeoutMs, maxRetries: 0 });
    errors = defaultErrors(Anthropic);
  }
  errors ??= {};
  // 再試行の間隔は短い固定（試験では deps.sleep を差し替える）。1 回の生成の待ちは「1 試行の時間切れ ×（再試行 + 1）+ 間隔 × 再試行」で止まる（server/index.js の requestTimeout は要求を受け取りきるまでの上限で、AI を待つ時間は縛らない）。
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const RETRY_DELAY_MS = 500;
  const is = (error, name) => Boolean(errors[name]) && error instanceof errors[name];
  const system = buildSystemPrompt();
  const schema = planSchema();
  const schemaChars = JSON.stringify(schema).length;
  // AI には常に設計モデル（version 2）の語彙で現在の設計を見せる。
  const shown = (spec) => (spec ? upgradeSpec(spec) : null);

  // 送信前に上限を見積もる。日本語は 1 文字 1 トークンを超え得るので、文字数の 2 倍で見積もる。
  // 画像は 1 枚あたりの視覚トークンの上限をそのまま足す。
  const worstCaseUsage = (spec, image) => ({
    inputTokens: Math.ceil((system.length + schemaChars + PROMPT_MAX + JSON.stringify(shown(spec)).length) * 2) + (image ? IMAGE_TOKEN_CAP : 0),
    outputTokens: ai.maxOutputTokens,
  });

  return {
    name: 'anthropic',
    model: ai.model,
    billable: true,
    vision: true,
    /** 1 回の generate で発生し得る最大コスト。失敗した試行にも課金される前提で再試行ぶんを掛ける。 */
    worstCaseUsd: (spec, image = null) => {
      const one = costUsd(worstCaseUsage(spec, image), ai.price);
      // null（見積もれない）を掛け算で 0 にしない: 予約額 0 は上限の検査をすり抜ける。
      if (one === null) throw new Error('worst-case cost is not computable');
      return one * (ai.maxRetries + 1);
    },

    async generate({ prompt, spec, image = null }) {
      const payload = JSON.stringify({ instruction: prompt, current_design: shown(spec), reference_image: image ? 'attached' : 'none' });
      const content = image
        ? [{ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }, { type: 'text', text: payload }]
        : payload;
      const request = {
        model: ai.model,
        max_tokens: ai.maxOutputTokens,
        system,
        output_config: { effort: ai.effort, format: { type: 'json_schema', schema } },
        messages: [{ role: 'user', content }],
      };
      // 再試行した場合、失敗した試行のうち「課金されたか分からない」もの（時間切れ・接続断・5xx など）は 1 回の最大額で数える（推定）。
      // その合計 priorUsd を、結果・エラーの両方に載せる（app.js が最終の試行の費用に足して精算する。予約額で切らない）。
      const one = costUsd(worstCaseUsage(spec, image), ai.price);
      if (one === null) throw new Error('worst-case cost is not computable');
      let priorUsd = 0;
      const withPrior = (extra) => (priorUsd > 0 ? { ...extra, priorUsd } : extra);
      // 429 は処理前に断られたので課金なし（予約額全体を記録する過大側の扱いが残るのは、最終の失敗が使用量不明のときだけ）。
      let response;
      let failed = false;
      let failure;
      for (let attempt = 0; ; attempt++) {
        try {
          response = await client.messages.create(request);
          break;
        } catch (error) {
          // 再試行するのは、接続エラー・時間切れ・429・408・409・5xx だけ（SDK の既定より広げない）。400 系・認証の失敗は再試行しない。
          const status = error?.status;
          // サーバーが x-should-retry: false と返した失敗は再試行しない（SDK も従う。true で 4xx を再試行する側は取り入れない）。
          const hint = error?.headers;
          const noRetry = (typeof hint?.get === 'function' ? hint.get('x-should-retry') : hint?.['x-should-retry']) === 'false';
          const retryable = !noRetry && (is(error, 'Connection') || is(error, 'RateLimit') || status === 408 || status === 409 || status === 429 || (Number.isInteger(status) && status >= 500));
          if (!retryable || attempt >= ai.maxRetries) { failed = true; failure = error; break; }
          if (!is(error, 'RateLimit') && status !== 429) priorUsd += one; // 429 は処理前に断られたので課金なし。それ以外は課金されたものとして数える
          await sleep(RETRY_DELAY_MS);
        }
      }
      if (failed) {
        const error = failure;
        // 利用量が分からない失敗（タイムアウト・接続断・5xx）は、最大コストを使ったものとして記録させる。
        if (is(error, 'Authentication') || is(error, 'PermissionDenied')) {
          throw new AppError(502, 'ai_auth', 'AI の認証に失敗しました。サーバーの API キー設定を確認してください。', withPrior({ billed: 'none' }));
        }
        if (is(error, 'BadRequest')) {
          throw new AppError(502, 'ai_bad_request', 'AI へのリクエストが受け付けられませんでした。モデル名などの設定を確認してください。', withPrior({ billed: 'none' }));
        }
        if (is(error, 'RateLimit')) {
          throw new AppError(503, 'ai_rate_limited', 'AI が混み合っています。少し待ってからもう一度試してください。', withPrior({ billed: 'none' }));
        }
        if (is(error, 'Connection')) {
          throw new AppError(504, 'ai_timeout', 'AI の応答がタイムアウトしました。もう一度試すか、寸法スライダーで編集してください。', withPrior({ billed: 'unknown' }));
        }
        throw new AppError(502, 'ai_error', 'AI の呼び出しに失敗しました。もう一度試してください。', withPrior({ billed: 'unknown' }));
      }

      // 利用量は信用しない。読めなければ null（不明）にして、精算側が最大額を estimated で記録する（過小計上しない）。
      const rawUsage = response?.usage; // 1 回だけ読む
      let usage = readUsage(rawUsage);
      // 出力 0 を実費として認めるのは、本文が空の配列のときだけ。本文がある・配列でないのに出力 0 は矛盾なので不明として扱う。
      if (usage && usage.outputTokens === 0 && !(Array.isArray(response.content) && response.content.length === 0)) usage = null;
      // 「報告なし」（usage が無い・null）と「報告はあるが読めない」を分けて伝える。後者は usageInvalid（値そのものは渡さない・ログに出さない）。
      // 前者は最大額・estimated で記録するだけ、後者は同じ記録に加えて帳簿を止める（app.js → Budget.settle の invalid_cost）。
      const usageInvalid = usage === null && rawUsage !== undefined && rawUsage !== null;
      const unknownUsage = withPrior(usage === null ? { billed: 'unknown', ...(usageInvalid ? { usageInvalid: true } : {}) } : { usage });
      // stop_reason を確認してから content を読む（拒否や打ち切りではスキーマどおりとは限らない）。
      if (response.stop_reason === 'refusal') {
        throw new AppError(422, 'ai_refused', 'AI がこの指示への対応を見送りました。表現を変えて試してください。', unknownUsage);
      }
      if (response.stop_reason === 'max_tokens') {
        throw new AppError(502, 'ai_truncated', 'AI の応答が途中で打ち切られました。指示を短くして試してください。', unknownUsage);
      }
      const text = (response.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      let output;
      try {
        output = JSON.parse(text);
      } catch {
        throw new AppError(502, 'ai_invalid_output', 'AI の出力を解釈できませんでした。現在の形は変更していません。', unknownUsage);
      }
      const invalid = () => new AppError(502, 'ai_invalid_output', 'AI の出力が仕様に合いませんでした。現在の形は変更していません。', unknownUsage);
      if (output === null || typeof output !== 'object' || typeof output.reply !== 'string') throw invalid();
      const observations = Array.isArray(output.observations) ? output.observations : [];
      const okObservation = (o) => o && typeof o.feature === 'string' && typeof o.value === 'string' && ['seen', 'inferred', 'unknown'].includes(o.certainty);
      if (!observations.every(okObservation)) throw invalid();
      // 構造だけをここで確かめる（値の範囲・項目の存在・形の成立は、適用する側が確かめる）。
      const plan = { start: output.start, changes: output.changes, intent: output.intent };
      if (validatePlan(plan)) throw invalid();
      return {
        reply: output.reply.slice(0, 1000),
        plan,
        // 画像を送っていないのに「読み取った特徴」が返っても採用しない。
        image: image ? { received: true, analyzed: true, observations: observations.slice(0, 8).map((o) => ({ feature: o.feature.slice(0, 60), value: o.value.slice(0, 200), certainty: o.certainty })) } : null,
        usage, // 不明のときは null（アプリが最大額で精算する）
        ...(priorUsd > 0 ? { priorUsd } : {}), // 失敗した前の試行の推定費用（アプリが足して精算する）
        ...(usageInvalid ? { usageInvalid: true } : {}), // 報告はあるが読めなかった（アプリが帳簿を止める）
      };
    },
  };
}
