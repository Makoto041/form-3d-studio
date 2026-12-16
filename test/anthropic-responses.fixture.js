// 試験専用: 実 API アダプタ（server/providers/anthropic.js）へ差し込む偽クライアントと、偽の応答の一式。
// 外部通信・SDK・鍵は使わない。test/anthropic-contract.test.js だけが読む（`*.fixture.js` は `npm test` の対象外）。
// ここにある応答は「実際の API が返す」ことを主張しない。アダプタが、この形の応答をどう扱うかを確かめるための入力。

export class FakeApiError extends Error {}
export class FakeAuthError extends FakeApiError {}
export class FakeBadRequest extends FakeApiError {}
export class FakeRateLimit extends FakeApiError {}
export class FakeConnection extends FakeApiError {}
export const errors = { Authentication: FakeAuthError, BadRequest: FakeBadRequest, RateLimit: FakeRateLimit, Connection: FakeConnection, Api: FakeApiError };

/** 公式 SDK の client.messages.create と同じ形の偽クライアント。呼ばれた引数を calls に残す。 */
export function fakeClient(respond) {
  const calls = [];
  return { calls, messages: { create: async (params) => { calls.push(params); return respond(params, calls.length); } } };
}

/** 1x1 の PNG（server/image.js の検証を通る）。 */
export const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** AI が返す「プラン」。既定は新規にトレーを作る無害な内容。 */
export const aiPlan = (overrides = {}) => ({
  reply: 'トレーにしました。',
  start: 'tray',
  intent: { summary: 'ペンを置く浅いトレー', assumptions: ['幅は置き場所が分からないため最大にしました。'] },
  changes: [{ op: 'set', path: 'color', value: 'navy' }],
  observations: [],
  ...overrides,
});

export const USAGE = Object.freeze({ input_tokens: 777, output_tokens: 123, cache_creation_input_tokens: 10 });
/** 期待する記録: 入力 = input + cache_creation + cache_read、出力 = output。 */
export const USAGE_BOOKED = Object.freeze({ inputTokens: 787, outputTokens: 123 });

/** 正常な応答（text ブロック 1 つ）。 */
export const okResponse = (overrides = {}, extra = {}) => ({
  stop_reason: 'end_turn',
  usage: { ...USAGE },
  content: [{ type: 'text', text: JSON.stringify(aiPlan(overrides)) }],
  ...extra,
});

const valid = JSON.stringify(aiPlan());

/**
 * 本文が「JSON 1 個だけの text ブロック」でない応答。どれも ai_invalid_output になり、費用は usage どおりに記録される。
 * stop_reason は end_turn のまま（打ち切りや拒否の応答ではない）。
 */
export const INVALID_BODIES = [
  { name: 'コードブロックで囲んだ JSON', content: [{ type: 'text', text: `\`\`\`json\n${valid}\n\`\`\`` }] },
  { name: '前置きの文つきの JSON', content: [{ type: 'text', text: `はい、次のとおりです。\n${valid}` }] },
  { name: '後ろに文がつく JSON', content: [{ type: 'text', text: `${valid}\n以上です。` }] },
  { name: '途中で切れた JSON', content: [{ type: 'text', text: valid.slice(0, Math.floor(valid.length / 2)) }] },
  { name: 'text ブロックが 2 つ（それぞれが完全な JSON）', content: [{ type: 'text', text: valid }, { type: 'text', text: valid }] },
  { name: 'content が空の配列', content: [] },
  { name: 'content が無い', content: undefined },
  { name: 'text 以外のブロックだけ（thinking）', content: [{ type: 'thinking', thinking: valid }] },
  { name: 'text 以外のブロックだけ（tool_use）', content: [{ type: 'tool_use', id: 't1', name: 'run', input: JSON.parse(valid) }] },
  { name: '空の text', content: [{ type: 'text', text: '' }] },
  { name: 'JSON だがオブジェクトでない（null）', content: [{ type: 'text', text: 'null' }] },
  { name: 'JSON だがオブジェクトでない（配列）', content: [{ type: 'text', text: `[${valid}]` }] },
  { name: 'JSON だがオブジェクトでない（数値）', content: [{ type: 'text', text: '42' }] },
  { name: 'JSON だが reply が文字列でない', content: [{ type: 'text', text: JSON.stringify(aiPlan({ reply: 7 })) }] },
];

export const invalidBodyResponse = ({ content }) => ({ stop_reason: 'end_turn', usage: { ...USAGE }, content });
