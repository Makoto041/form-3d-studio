import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { loadConfig } from '../server/config.js';
import { resolveProvider, createProvider } from '../server/providers/index.js';
import { buildSystemPrompt, createAnthropicProvider } from '../server/providers/anthropic.js';
import { AppError } from '../server/errors.js';
import { Budget, costUsd } from '../server/budget.js';
import { defaultSpec } from '../shared/spec.js';
import { validateDesign } from '../shared/design.js';
import { planSchema } from '../shared/model/ai.js';
import { CHANGE_OPS } from '../shared/model/edit.js';
import { getSample } from '../shared/model/samples.js';
import { upgradeSpec } from '../shared/model/upgrade.js';
import { IMAGE_TOKEN_CAP } from '../server/image.js';

const REAL = { FORM_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-dummy-for-tests' };

class FakeApiError extends Error {}
class FakeAuthError extends FakeApiError {}
class FakeBadRequest extends FakeApiError {}
class FakeRateLimit extends FakeApiError {}
class FakeConnection extends FakeApiError {}
const errors = { Authentication: FakeAuthError, BadRequest: FakeBadRequest, RateLimit: FakeRateLimit, Connection: FakeConnection, Api: FakeApiError };

/** 公式 SDK の client.messages.create と同じ形の偽クライアント。外部通信はしない。 */
function fakeClient(respond) {
  const calls = [];
  return { calls, messages: { create: async (params) => { calls.push(params); return respond(params); } } };
}

/** AI が返すのは「プラン」（出発点 + 変更操作 + 意図）。設計の全体は返さない。 */
const aiPlan = (overrides = {}) => ({
  reply: 'トレーにしました。',
  start: 'tray',
  intent: { summary: 'ペンを置く浅いトレー', assumptions: ['幅は置き場所が分からないため最大にしました。'] },
  changes: [{ op: 'set', path: 'body.form.width', value: 999 }, { op: 'set', path: 'color', value: 'navy' }, { op: 'set', path: 'name', value: 'ペン皿' }],
  observations: [],
  ...overrides,
});
const aiReply = (overrides = {}) => ({
  stop_reason: 'end_turn',
  usage: { input_tokens: 1200, output_tokens: 300 },
  content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(aiPlan(overrides)) }],
});

test('プロバイダー選択: 条件が 1 つでも欠ければモックに倒れる', () => {
  const pick = (env) => resolveProvider(loadConfig(env).ai);
  assert.equal(pick({}).use, 'mock');
  assert.equal(pick({ ANTHROPIC_API_KEY: 'sk-ant-x' }).use, 'mock'); // 鍵があっても明示しなければ使わない
  assert.equal(pick({ FORM_AI_PROVIDER: 'anthropic' }).use, 'mock'); // 鍵なし
  assert.equal(pick({ ...REAL, CI: 'true' }).use, 'mock'); // CI では実 API を呼ばない
  assert.equal(pick({ ...REAL, FORM_AI_MODEL: 'some-future-model' }).use, 'mock'); // 単価不明
  assert.equal(pick({ ...REAL, FORM_AI_MONTHLY_BUDGET_USD: '0' }).use, 'mock');
  assert.equal(pick(REAL).use, 'anthropic');
  // 単価が 0・片方だけ 0・負・非数なら、上限が効かなくなるのでモックへ倒れる（正の単価は従来どおり有効）
  const P = (i, o) => ({ ...REAL, FORM_AI_PRICE_INPUT_PER_MTOK: i, FORM_AI_PRICE_OUTPUT_PER_MTOK: o });
  assert.equal(pick(P('0', '0')).use, 'mock');
  assert.equal(pick(P('0', '5')).use, 'mock');
  assert.equal(pick(P('1', '0')).use, 'mock');
  assert.match(pick(P('0', '0')).reason, /単価/);
  assert.equal(pick(P('1', '5')).use, 'anthropic');
  assert.equal(resolveProvider({ provider: 'anthropic', inCi: false, keyPresent: true, model: 'm', monthlyBudgetUsd: 20, price: { input: -1, output: 5 } }).use, 'mock');
  assert.equal(resolveProvider({ provider: 'anthropic', inCi: false, keyPresent: true, model: 'm', monthlyBudgetUsd: 20, price: { input: NaN, output: 5 } }).use, 'mock');
  assert.equal(resolveProvider({ provider: 'anthropic', inCi: false, keyPresent: true, model: 'm', monthlyBudgetUsd: 20, price: { input: 1, output: Infinity } }).use, 'mock');
  assert.equal(resolveProvider({ provider: 'anthropic', inCi: false, keyPresent: true, model: 'm', monthlyBudgetUsd: 20, price: { input: '1', output: 5 } }).use, 'mock');
  // 既定の単価表にあるモデルは、単価を明示しなくても有効になる
  for (const m of ['claude-sonnet-5-5', 'claude-haiku-5-5']) assert.equal(pick({ ...REAL, FORM_AI_MODEL: m }).use, 'anthropic');
  assert.equal(pick({ ...REAL, FORM_AI_MODEL: 'some-future-model', FORM_AI_PRICE_INPUT_PER_MTOK: '1', FORM_AI_PRICE_OUTPUT_PER_MTOK: '5' }).use, 'anthropic');
  for (const env of [{}, { ...REAL, CI: 'true' }]) assert.match(pick(env).reason, /./);
});

test('プロバイダー選択: 既定ではモックを生成し、SDK を読み込まない', async () => {
  const { provider, use } = await createProvider(loadConfig({}).ai);
  assert.equal(use, 'mock');
  assert.equal(provider.billable, false);
  const result = await provider.generate({ prompt: '受け皿を作って', spec: null });
  assert.equal(result.spec.type, 'saucer');
  assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0 });
});

test('設定: 既定値・上書き・不正値', () => {
  const ai = loadConfig({}).ai;
  assert.equal(ai.provider, 'mock');
  assert.equal(ai.monthlyBudgetUsd, 20);
  assert.equal(ai.model, 'claude-opus-5-5');
  assert.deepEqual(ai.price, { input: 4, output: 20 });
  assert.equal(loadConfig({}).host, '127.0.0.1');
  assert.deepEqual(loadConfig({ FORM_AI_PRICE_INPUT_PER_MTOK: '3', FORM_AI_PRICE_OUTPUT_PER_MTOK: '15' }).ai.price, { input: 3, output: 15 });
  assert.equal(loadConfig({ FORM_AI_MODEL: 'unknown' }).ai.price, null);
  assert.throws(() => loadConfig({ FORM_AI_PROVIDER: 'openai' }));
  assert.throws(() => loadConfig({ FORM_AI_MONTHLY_BUDGET_USD: 'lots' }));
  assert.throws(() => loadConfig({ FORM_AI_MAX_RETRIES: '10' }));
  assert.throws(() => loadConfig({ FORM_AI_EFFORT: 'turbo' }));
  assert.throws(() => loadConfig({ FORM_PRINTER_BUILD_MM: '256,256' }));
  assert.ok(!JSON.stringify(loadConfig(REAL)).includes('sk-ant'), '設定オブジェクトに鍵の値を持たない');
});

test('Claude アダプタ: 構造化出力でリクエストし、応答をプラン（出発点 + 変更操作）として返す', async () => {
  const ai = loadConfig(REAL).ai;
  const client = fakeClient(() => aiReply());
  const provider = await createAnthropicProvider(ai, { client, errors });
  const current = defaultSpec('planter');
  const result = await provider.generate({ prompt: 'ペン皿にして', spec: current });

  const [params] = client.calls;
  assert.equal(params.model, 'claude-opus-5-5');
  assert.equal(params.max_tokens, 4000);
  assert.equal(params.output_config.effort, 'low');
  assert.equal(params.output_config.format.type, 'json_schema');
  assert.deepEqual(params.output_config.format.schema, planSchema());
  assert.equal(params.output_config.format.schema.additionalProperties, false);
  assert.equal(params.system, buildSystemPrompt());
  // AI には常に新しい設計モデルの語彙で現在の設計を見せる（旧形式の作品は変換して渡す）
  assert.deepEqual(JSON.parse(params.messages[0].content), { instruction: 'ペン皿にして', current_design: upgradeSpec(current), reference_image: 'none' });
  // 現行モデルが拒否するパラメータを送らない
  for (const key of ['temperature', 'top_p', 'top_k', 'thinking', 'tools', 'tool_choice']) assert.ok(!(key in params), key);
  assert.ok(!JSON.stringify(params).includes('sk-ant'));

  assert.equal(result.reply, 'トレーにしました。');
  assert.equal(result.spec, undefined); // 設計そのものは返さない。適用・丸めは呼び出し側（applyPlan）の責務
  assert.equal(result.plan.start, 'tray');
  assert.deepEqual(result.plan.changes[0], { op: 'set', path: 'body.form.width', value: 999 });
  assert.equal(result.image, null);
  assert.deepEqual(result.usage, { inputTokens: 1200, outputTokens: 300 });
  assert.ok(provider.worstCaseUsd(current) > 0.08 && provider.worstCaseUsd(current) < 1);
});

test('Claude アダプタ: 構造化出力のスキーマは、出力できる形を閉じた集合に限る', () => {
  const schema = planSchema();
  const names = new Set();
  const closed = (node, path = 'schema') => {
    if (node === null || typeof node !== 'object') return;
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false, path);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), path);
      for (const name of Object.keys(node.properties)) names.add(name);
    }
    for (const [key, value] of Object.entries(node)) closed(value, `${path}.${key}`);
  };
  closed(schema);
  // 構造化出力が扱えないキーワード（数値・文字列の範囲）を使わない。範囲は説明文に書き、受信後に検証する
  for (const keyword of ['minimum', 'maximum', 'multipleOf', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems']) assert.ok(!JSON.stringify(schema).includes(`"${keyword}"`), keyword);
  assert.deepEqual(schema.properties.changes.items.anyOf.map((item) => item.properties.op.const), CHANGE_OPS);
  // コードや式を受け取る口がない（値は数値か、選択肢・名前の文字列だけ）
  assert.deepEqual([...names].sort(), ['assumptions', 'at', 'certainty', 'changes', 'enabled', 'factor', 'feature', 'intent', 'kind', 'observations', 'op', 'part', 'path', 'points', 'reply', 'role', 'scale', 'start', 'summary', 'value']);
  assert.ok(buildSystemPrompt().length < 6000, 'システムプロンプトが肥大していない');
});

test('Claude アダプタ: 参考画像は画像ブロックとして送り、読み取った特徴を確度つきで返す。画像なしの「観察」は採用しない', async () => {
  const ai = loadConfig(REAL).ai;
  const observations = [
    { feature: '輪郭', value: '口が広がった円筒', certainty: 'seen' },
    { feature: '肉厚', value: '画像からは分かりません', certainty: 'unknown' },
  ];
  const client = fakeClient(() => aiReply({ observations }));
  const provider = await createAnthropicProvider(ai, { client, errors });
  const image = { mediaType: 'image/png', data: 'AAAA', bytes: 3, width: 1, height: 1 };

  const seen = await provider.generate({ prompt: 'この写真のような鉢', spec: null, image });
  const [block, textBlock] = client.calls[0].messages[0].content;
  assert.deepEqual(block, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
  assert.equal(JSON.parse(textBlock.text).reference_image, 'attached');
  assert.deepEqual(seen.image, { received: true, analyzed: true, observations });

  const blind = await provider.generate({ prompt: 'この写真のような鉢', spec: null });
  assert.equal(blind.image, null);

  // 画像ぶんの視覚トークンを最大コストの見積もりに足す
  const extra = provider.worstCaseUsd(null, image) - provider.worstCaseUsd(null);
  assert.ok(Math.abs(extra - (IMAGE_TOKEN_CAP * ai.price.input / 1e6) * (ai.maxRetries + 1)) < 1e-9);
});

test('Claude アダプタ: 拒否・打ち切り・不正な JSON・API エラーを区別して扱う', async () => {
  const ai = loadConfig(REAL).ai;
  const expectCode = async (respond, code, check = () => {}) => {
    const provider = await createAnthropicProvider(ai, { client: fakeClient(respond), errors });
    await assert.rejects(provider.generate({ prompt: 'x', spec: null }), (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, code);
      check(error);
      return true;
    });
  };
  await expectCode(() => ({ stop_reason: 'refusal', content: [], usage: { input_tokens: 900, output_tokens: 0 } }), 'ai_refused', (e) => assert.equal(e.extra.usage.inputTokens, 900));
  await expectCode(() => ({ ...aiReply(), stop_reason: 'max_tokens' }), 'ai_truncated', (e) => assert.equal(e.extra.usage.outputTokens, 300));
  await expectCode(() => ({ stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'not json' }] }), 'ai_invalid_output');
  await expectCode(() => ({ stop_reason: 'end_turn', usage: {}, content: [{ type: 'text', text: '{"reply":"x"}' }] }), 'ai_invalid_output');
  await expectCode(() => aiReply({ start: 'teapot' }), 'ai_invalid_output', (e) => assert.equal(e.extra.usage.inputTokens, 1200));
  await expectCode(() => aiReply({ changes: [{ op: 'run', code: 'process.exit()' }] }), 'ai_invalid_output');
  await expectCode(() => aiReply({ changes: 'all' }), 'ai_invalid_output');
  await expectCode(() => aiReply({ intent: null }), 'ai_invalid_output');
  await expectCode(() => aiReply({ observations: [{ feature: 'x', value: 'y', certainty: 'certain' }] }), 'ai_invalid_output');
  await expectCode(() => { throw new FakeAuthError('401'); }, 'ai_auth', (e) => assert.equal(e.extra.billed, 'none'));
  await expectCode(() => { throw new FakeBadRequest('400'); }, 'ai_bad_request', (e) => assert.equal(e.extra.billed, 'none'));
  await expectCode(() => { throw new FakeRateLimit('429'); }, 'ai_rate_limited', (e) => assert.equal(e.extra.billed, 'none'));
  await expectCode(() => { throw new FakeConnection('timeout'); }, 'ai_timeout', (e) => assert.equal(e.extra.billed, 'unknown'));
  await expectCode(() => { throw new FakeApiError('500'); }, 'ai_error', (e) => assert.equal(e.extra.billed, 'unknown'));
  await expectCode(() => { throw new Error('boom sk-ant-secret'); }, 'ai_error', (e) => assert.ok(!e.message.includes('sk-ant')));
});

test('課金プロバイダー経由の生成: プランを適用して丸め、検証し、実費を記録する', async () => {
  const ai = loadConfig(REAL).ai;
  const client = fakeClient(() => aiReply());
  const app = await startTestApp({ env: REAL, provider: await createAnthropicProvider(ai, { client, errors }) });
  try {
    const current = { ...defaultSpec('planter'), material: 'PETG' };
    const { status, data } = await app.call('POST', '/api/generate', { prompt: 'ペン皿にして', spec: current });
    assert.equal(status, 200);
    assert.equal(data.provider, 'anthropic');
    assert.equal(data.created, true);
    assert.equal(data.spec.version, 2);
    assert.equal(data.spec.name, 'ペン皿');
    assert.equal(data.spec.parts[0].form.width, 250); // 999 → 範囲内へ
    assert.equal(data.spec.parts[0].form.height, 24); // 触れていない値は原型のまま
    assert.equal(data.spec.color, '#34435e');
    assert.equal(data.spec.material, 'PETG'); // 作り直しても素材は引き継ぐ
    assert.match(data.reply, /^トレーにしました。\n前提: 幅は置き場所が分からないため最大にしました。\n幅は 40〜250mm の範囲のため、250mm にしました。/);
    assert.equal(validateDesign(data.spec).ok, true);
    const expected = costUsd({ inputTokens: 1200, outputTokens: 300 }, ai.price);
    assert.equal(data.usage.costUsd, expected);
    assert.equal(expected, (1200 * 4 + 300 * 20) / 1e6);
    assert.equal(data.budget.spentUsd, Number(expected.toFixed(6)));
    assert.equal(data.budget.requestsToday, 1);
    const health = await app.call('GET', '/api/health');
    assert.equal(health.data.provider.billable, true);
    assert.equal(health.data.provider.vision, true);
  } finally { await app.close(); }
});

test('課金プロバイダー経由の修正: 変更操作に書かれた値だけが変わり、変更点は実際の差分から求める', async () => {
  const ai = loadConfig(REAL).ai;
  const plan = { reply: '上を少し絞りました。', start: 'current', intent: { summary: '口元を絞る', assumptions: [] }, changes: [{ op: 'set', path: 'body.profile.4.scale', value: 0.86 }] };
  const app = await startTestApp({ env: REAL, provider: await createAnthropicProvider(ai, { client: fakeClient(() => aiReply(plan)), errors }) });
  try {
    const current = getSample('spiral').model;
    const index = current.parts[0].profile.length - 1;
    plan.changes[0].path = `body.profile.${index}.scale`;
    const { status, data } = await app.call('POST', '/api/generate', { prompt: '上部を少し絞って', spec: current });
    assert.equal(status, 200);
    assert.equal(data.created, false);
    assert.equal(data.changed, true);
    const expected = structuredClone(current);
    expected.parts[0].profile[index].scale = 0.86;
    assert.deepEqual(data.spec, expected);
    assert.equal(data.changes.length, 1);
    assert.match(data.changes[0], /輪郭/);
    // 返答には、AI 自身の説明とは別に、実際の差分を添える
    assert.match(data.reply, /^上を少し絞りました。\n変更点: 輪郭（高さ:太さ）.*ほかの値は変えていません。/);
  } finally { await app.close(); }

  // 何も変えないプランでは、旧形式の作品を勝手に新形式へ変換しない
  const idle = fakeClient(() => aiReply({ ...plan, reply: 'そのままにしました。', changes: [] }));
  const app2 = await startTestApp({ env: REAL, provider: await createAnthropicProvider(ai, { client: idle, errors }) });
  try {
    const v1 = defaultSpec('planter');
    const kept = await app2.call('POST', '/api/generate', { prompt: 'どう思う？', spec: v1 });
    assert.equal(kept.status, 200);
    assert.equal(kept.data.changed, false);
    assert.deepEqual(kept.data.spec, v1);
  } finally { await app2.close(); }
});

test('AI の不正な出力は適用されず、費用だけが記録される', async () => {
  const ai = loadConfig(REAL).ai;
  const set = (path, value) => ({ changes: [{ op: 'set', path, value }] });
  const bad = [
    set('body.form.volume', 1), // 存在しない項目
    set('body.form.height.extra', 1),
    set('body.features.__proto__.polluted', 1),
    set('__proto__.polluted', 1),
    set('lid.form.height', 30), // 存在しない部品
    set('material', 'GOLD'),
    set('color', 'javascript:alert(1)'),
    set('body.form.height', '120'), // 型違い
    set('body.surface.kind', 'engraving'), // 未対応の模様
    { changes: [{ op: 'feature', part: 'body', kind: 'lid', enabled: true }] },
    { changes: [{ op: 'part', role: 'body', enabled: true }] },
    { changes: [{ op: 'scale', factor: 1e9 }] },
    { changes: [{ op: 'profile', part: 'body', points: [{ at: 0, scale: 1 }] }] }, // 点が足りない
    { changes: Array.from({ length: 41 }, () => ({ op: 'scale', factor: 1 })) },
    { start: 'current' }, // 新規なのに「いまの設計を変える」
  ];
  for (const output of bad) {
    const app = await startTestApp({ env: REAL, provider: await createAnthropicProvider(ai, { client: fakeClient(() => aiReply(output)), errors }) });
    try {
      const { status, data } = await app.call('POST', '/api/generate', { prompt: 'x' });
      assert.equal(status, 502, JSON.stringify(output).slice(0, 120));
      assert.equal(data.error.code, 'ai_invalid_output');
      assert.ok(app.budget.status().spentUsd > 0);
    } finally { await app.close(); }
  }
  assert.equal({}.polluted, undefined);
});

test('予算: 上限に達する呼び出しは開始前に止まり、プロバイダーは呼ばれない', async () => {
  const env = { ...REAL, FORM_AI_MONTHLY_BUDGET_USD: '0.5' };
  const ai = loadConfig(env).ai;
  const client = fakeClient(() => aiReply());
  const provider = await createAnthropicProvider(ai, { client, errors });
  const app = await startTestApp({ env, provider });
  try {
    app.budget.record({ provider: 'anthropic', model: ai.model, costUsd: 0.45, status: 'ok' });
    const { status, data } = await app.call('POST', '/api/generate', { prompt: 'x' });
    assert.equal(status, 402);
    assert.equal(data.error.code, 'budget_exceeded');
    assert.equal(client.calls.length, 0);
    // モックの利用は予算に数えない
    app.budget.record({ provider: 'mock', model: 'mock', costUsd: 99, status: 'ok' });
    assert.equal(app.budget.status().spentUsd, 0.45);
  } finally { await app.close(); }
});

test('予算: 月が替わると集計が戻り、1 日の回数上限も効く', async () => {
  const env = { ...REAL, FORM_AI_DAILY_REQUEST_LIMIT: '2' };
  const ai = loadConfig(env).ai;
  let now = new Date('2026-12-31T23:00:00Z');
  const client = fakeClient(() => aiReply());
  const app = await startTestApp({ env, provider: await createAnthropicProvider(ai, { client, errors }), now: () => now });
  try {
    assert.equal((await app.call('POST', '/api/generate', { prompt: 'a' })).status, 200);
    assert.equal((await app.call('POST', '/api/generate', { prompt: 'b' })).status, 200);
    const third = await app.call('POST', '/api/generate', { prompt: 'c' });
    assert.equal(third.status, 429);
    assert.equal(third.data.error.code, 'daily_limit');
    assert.equal(client.calls.length, 2);
    assert.ok(app.budget.status().spentUsd > 0);
    now = new Date('2027-01-01T00:10:00Z');
    assert.deepEqual({ month: app.budget.status().month, spent: app.budget.status().spentUsd, today: app.budget.status().requestsToday }, { month: '2027-01', spent: 0, today: 0 });
    assert.equal((await app.call('POST', '/api/generate', { prompt: 'd' })).status, 200);
  } finally { await app.close(); }
});

test('予算: 利用量が不明な失敗は最大コストで、課金されない失敗は 0 で記録する', async () => {
  const ai = loadConfig(REAL).ai;
  const timeout = await createAnthropicProvider(ai, { client: fakeClient(() => { throw new FakeConnection('timeout'); }), errors });
  let app = await startTestApp({ env: REAL, provider: timeout });
  try {
    const { status, data } = await app.call('POST', '/api/generate', { prompt: 'x' });
    assert.equal(status, 504);
    assert.equal(data.error.code, 'ai_timeout');
    const row = app.db.prepare('SELECT * FROM usage').get();
    assert.equal(row.estimated, 1);
    assert.equal(row.cost_usd, timeout.worstCaseUsd(null));
    assert.equal(row.status, 'ai_timeout');
  } finally { await app.close(); }

  const auth = await createAnthropicProvider(ai, { client: fakeClient(() => { throw new FakeAuthError('401'); }), errors });
  app = await startTestApp({ env: REAL, provider: auth });
  try {
    assert.equal((await app.call('POST', '/api/generate', { prompt: 'x' })).status, 502);
    assert.equal(app.budget.status().spentUsd, 0);
    assert.equal(app.budget.status().requestsToday, 1); // 失敗の連打も回数上限に数える
  } finally { await app.close(); }
});

test('予算: 実 API を呼ぶ前に最大コストを予約し、応答後に実費へ精算する。応答前に止まっても予約は残る', async () => {
  const env = { ...REAL, FORM_AI_MONTHLY_BUDGET_USD: '0.5' };
  const ai = loadConfig(env).ai;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const client = fakeClient(async () => { await gate; return aiReply(); });
  const provider = await createAnthropicProvider(ai, { client, errors });
  const app = await startTestApp({ env, provider });
  try {
    const worst = provider.worstCaseUsd(null);
    const pending = app.call('POST', '/api/generate', { prompt: 'x' });
    while (client.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    // 送信した時点で、最大コストの予約が DB にある（プロセスがここで止まっても計上は残る）
    let rows = app.db.prepare('SELECT * FROM usage').all();
    assert.deepEqual(rows.map((row) => [row.status, row.cost_usd, row.estimated]), [['reserved', worst, 1]]);
    // 再起動後を模して、同じ DB を別の Budget で読む: 未精算の予約も支出と回数に数える
    const restarted = new Budget(app.db, ai);
    assert.equal(restarted.status().spentUsd, Number(worst.toFixed(6)));
    assert.equal(restarted.status().requestsToday, 1);
    assert.throws(() => restarted.reserve({ provider: 'anthropic', model: ai.model, worstCaseUsd: 0.5 }), (error) => error.code === 'budget_exceeded');
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 1); // 断った予約は行を残さない
    release();
    assert.equal((await pending).status, 200);
    // 応答後は同じ行が実費に置き換わる（二重に計上しない）
    rows = app.db.prepare('SELECT * FROM usage').all();
    const actual = costUsd({ inputTokens: 1200, outputTokens: 300 }, ai.price);
    assert.deepEqual(rows.map((row) => [row.status, row.cost_usd, row.estimated, row.input_tokens]), [['ok', actual, 0, 1200]]);
    assert.ok(actual < worst);
  } finally { await app.close(); }
});

test('同時実行: 生成中の 2 本目は待たせずに断る', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = { name: 'mock', model: 'slow', billable: false, worstCaseUsd: () => 0, generate: async () => { await gate; return { reply: 'ok', spec: defaultSpec('tray'), usage: { inputTokens: 0, outputTokens: 0 } }; } };
  const app = await startTestApp({ provider: slow });
  try {
    const first = app.call('POST', '/api/generate', { prompt: 'a' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await app.call('POST', '/api/generate', { prompt: 'b' });
    assert.equal(second.status, 429);
    assert.equal(second.data.error.code, 'busy');
    release();
    assert.equal((await first).status, 200);
    assert.equal((await app.call('POST', '/api/generate', { prompt: 'c' })).status, 200);
  } finally { await app.close(); }
});
