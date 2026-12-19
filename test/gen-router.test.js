// 生成方式の判定（意図・プロバイダーの宣言・ルーター）。有料の方式が勝手に選ばれないことを、組み合わせの総当たりで確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { NEEDS, QUALITIES, classifyIntent, intentSchema, validateIntent } from '../shared/gen/intent.js';
import { TIER_IDS, defineProvider, describeProvider } from '../shared/gen/providers.js';
import { paidBlocker, routeGeneration } from '../shared/gen/router.js';

const base = { accepts: { text: true, image: true }, available: true };
const precision = defineProvider({ ...base, id: 'precision', tier: 'precision', label: '精密設計', output: 'design', paid: false, costUsd: 0 });
const mock = defineProvider({ ...base, id: 'mock-creative', tier: 'creative', label: '模擬', output: 'mesh', paid: false, costUsd: 0, mock: true });
const local = defineProvider({ ...base, id: 'local', tier: 'creative', label: 'ローカル', output: 'mesh', paid: false, costUsd: 0 });
const paid = (extra = {}) => defineProvider({ ...base, id: 'paid-a', tier: 'ultra', label: '有料 A', output: 'mesh', paid: true, costUsd: 0.5, sendsDataOut: true, ...extra });
const intent = (extra = {}) => ({ need: 'freeform', dimensionCritical: false, quality: 'standard', reasons: [], ...extra });
const budget = (remainingUsd = 20, providerRemainingUsd = {}) => ({ remainingUsd, providerRemainingUsd });

test('意図: 閉じた語彙だけを受け付け、未知の項目・不正な値は全体を拒否する', () => {
  const ok = validateIntent({ need: 'freeform', dimensionCritical: false, quality: 'high', reasons: [' 彫刻 '] });
  assert.deepEqual(ok, { ok: true, intent: { need: 'freeform', dimensionCritical: false, quality: 'high', reasons: ['彫刻'] } });
  for (const bad of [
    null, [], 'freeform',
    { need: 'paid', dimensionCritical: false, quality: 'high', reasons: [] },
    { need: 'freeform', dimensionCritical: 'no', quality: 'high', reasons: [] },
    { need: 'freeform', dimensionCritical: false, quality: 'ultra', reasons: [] },
    { need: 'freeform', dimensionCritical: false, quality: 'high', reasons: ['a', 'b', 'c', 'd', 'e'] },
    { need: 'freeform', dimensionCritical: false, quality: 'high', reasons: ['x'.repeat(81)] },
    { need: 'freeform', dimensionCritical: false, quality: 'high', reasons: ['改行\nあり'] },
    // AI が「有料の方式を使う」「この方式で」と書ける場所は無い
    { need: 'freeform', dimensionCritical: false, quality: 'high', reasons: [], provider: 'paid-a' },
    { need: 'freeform', dimensionCritical: false, quality: 'high', reasons: [], approval: { providerId: 'paid-a', maxUsd: 9 } },
  ]) assert.equal(validateIntent(bad).ok, false, JSON.stringify(bad));
  const schema = intentSchema();
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['dimensionCritical', 'need', 'quality', 'reasons']);
  assert.deepEqual(schema.properties.need.enum, [...NEEDS]);
});

test('意図（模擬）: 同じ指示から同じ結果。寸法があれば精密設計、分からなければ費用ゼロ側', () => {
  const cases = [
    ['猫の置物を作って', 'freeform', false],
    ['ドラゴンのフィギュア、細部まで', 'freeform', false],
    ['直径 120mm の鉢カバー', 'functional', true],
    ['猫の形で、内径 80mm の鉢が入るカバー', 'functional', true],
    ['ペン立て', 'functional', false],
    ['いい感じのもの', 'functional', false],
    ['解像度を上げて', 'functional', false],
  ];
  for (const [prompt, need, dimensionCritical] of cases) {
    const result = classifyIntent(prompt);
    assert.equal(result.need, need, prompt);
    assert.equal(result.dimensionCritical, dimensionCritical, prompt);
    assert.equal(validateIntent(result).ok, true, prompt);
    assert.deepEqual(classifyIntent(prompt), result);
  }
  assert.equal(classifyIntent('ドラゴンのフィギュア、細部まで').quality, 'high');
  assert.equal(classifyIntent('ざっくり猫の置物').quality, 'draft');
  assert.ok(classifyIntent('猫の置物', { hasImage: true }).reasons.includes('参考画像があります'));
});

test('プロバイダーの宣言: 層と費用の食い違いを起動時に止める', () => {
  assert.equal(Object.isFrozen(precision) && Object.isFrozen(precision.accepts), true);
  const bad = [
    { id: 'X', tier: 'creative' }, // id の形
    { tier: 'premium' },
    { tier: 'ultra', paid: false, costUsd: 0 }, // ultra は有料だけ
    { tier: 'creative', paid: true, costUsd: 0.1 }, // 無料の層に有料を入れない
    { tier: 'creative', paid: false, costUsd: 0.1 },
    { tier: 'precision', output: 'mesh', paid: false, costUsd: 0 },
    { tier: 'creative', output: 'design', paid: false, costUsd: 0 },
    { tier: 'ultra', paid: true, costUsd: 0 }, // 有料なのに費用 0 は宣言できない（未定なら null）
    { tier: 'ultra', paid: true, costUsd: -1 },
    { tier: 'ultra', paid: true, costUsd: Infinity },
    { tier: 'ultra', paid: true, costUsd: 0.5, available: 'yes' },
  ];
  for (const extra of bad) {
    assert.throws(() => defineProvider({ ...base, id: 'some-id', tier: 'creative', label: '名前', output: 'mesh', paid: false, costUsd: 0, ...extra }), /プロバイダーの宣言が不正/, JSON.stringify(extra));
  }
  const unknown = paid({ costUsd: null, available: false, unavailableReason: '未設定' });
  assert.equal(unknown.costUsd, null);
  assert.equal(describeProvider(unknown).unavailableReason, '未設定');
  assert.deepEqual(TIER_IDS, ['precision', 'creative', 'ultra']);
});

test('ルーター: 寸法・機能の依頼は精密設計。承認が付いていても有料の方式は使わない', () => {
  const providers = [precision, mock, paid()];
  for (const i of [intent({ need: 'functional' }), intent({ dimensionCritical: true }), intent({ need: 'functional', quality: 'high' })]) {
    const route = routeGeneration({ intent: i, providers, budget: budget(), approval: { providerId: 'paid-a', maxUsd: 5 } });
    assert.equal(route.decision.providerId, 'precision');
    assert.equal(route.decision.paid, false);
    assert.equal(route.approvalRejected.code, 'not_needed');
    assert.deepEqual(route.offers, []);
    assert.equal(route.degraded, false);
  }
});

test('ルーター: 自由造形は無料の方式へ。実際に生成できる方式を、模擬より優先する', () => {
  assert.equal(routeGeneration({ intent: intent(), providers: [precision, mock, local, paid()], budget: budget() }).decision.providerId, 'local');
  const route = routeGeneration({ intent: intent(), providers: [precision, mock, paid()], budget: budget() });
  assert.equal(route.decision.providerId, 'mock-creative');
  assert.equal(route.decision.mock, true);
  assert.ok(route.reasons.some((reason) => reason.includes('模擬')));
  // 承認すれば使える選択肢は、費用と「外部へ送る」ことと一緒に返す（選びはしない）
  assert.deepEqual(route.offers, [{ providerId: 'paid-a', tier: 'ultra', label: '有料 A', estimatedUsd: 0.5, sendsDataOut: true, requires: 'approval', blocked: null }]);
});

test('ルーター: 自由造形の方式が無いときは精密設計へ倒し、有料へは自動で切り替えない', () => {
  const route = routeGeneration({ intent: intent({ quality: 'high' }), providers: [precision, paid()], budget: budget() });
  assert.equal(route.decision.providerId, 'precision');
  assert.equal(route.wanted, 'ultra');
  assert.equal(route.degraded, true);
  assert.ok(route.reasons.some((reason) => reason.includes('自動で切り替えません')));
  assert.equal(route.offers.length, 1);
  // 方式の指定（preference）は、費用の承認にはならない
  const preferred = routeGeneration({ intent: intent({ need: 'functional' }), providers: [precision, mock, paid()], budget: budget(), preference: 'ultra' });
  assert.equal(preferred.decision.paid, false);
  assert.equal(preferred.decision.providerId, 'mock-creative');
});

test('ルーター: 承認があり、見積もりが上限・予算の内側のときだけ有料の方式を選ぶ', () => {
  const providers = [precision, mock, paid()];
  const ok = routeGeneration({ intent: intent(), providers, budget: budget(20, { 'paid-a': 5 }), approval: { providerId: 'paid-a', maxUsd: 0.5 } });
  assert.deepEqual([ok.decision.providerId, ok.decision.paid, ok.decision.estimatedUsd, ok.approvalRejected], ['paid-a', true, 0.5, null]);

  const rejected = (approval, b = budget(), list = providers) => {
    const route = routeGeneration({ intent: intent(), providers: list, budget: b, approval });
    assert.equal(route.decision.paid, false);
    return route.approvalRejected?.code;
  };
  assert.equal(rejected({ providerId: 'paid-a', maxUsd: 0.49 }), 'over_approved');
  assert.equal(rejected({ providerId: 'paid-a', maxUsd: 5 }, budget(0.4)), 'over_budget');
  assert.equal(rejected({ providerId: 'paid-a', maxUsd: 5 }, budget(20, { 'paid-a': 0.3 })), 'over_provider_cap');
  assert.equal(rejected({ providerId: 'paid-b', maxUsd: 5 }), 'unknown_provider');
  assert.equal(rejected({ providerId: 'mock-creative', maxUsd: 5 }), 'unknown_provider');
  assert.equal(rejected({ providerId: 'paid-a', maxUsd: 0 }), 'invalid_approval');
  assert.equal(rejected({ providerId: 'paid-a', maxUsd: NaN }), 'invalid_approval');
  assert.equal(rejected({ providerId: 'paid-a', maxUsd: '5' }), 'invalid_approval');
  assert.equal(rejected(true), 'invalid_approval');
  assert.equal(rejected({ providerId: 'paid-a', maxUsd: 5 }, budget(), [precision, mock, paid({ costUsd: null })]), 'cost_unknown');
  assert.equal(rejected({ providerId: 'paid-a', maxUsd: 5 }, budget(), [precision, mock, paid({ available: false, unavailableReason: '鍵が未設定' })]), 'unavailable');
  assert.equal(paidBlocker(paid({ accepts: { text: false, image: true } }), { hasImage: false, budget: budget() }).code, 'input_not_supported');
  assert.equal(paidBlocker(paid({ accepts: { text: false, image: true } }), { hasImage: true, budget: budget() }), null);
});

test('ルーター（総当たり）: 有効な承認が無ければ、有料の方式が決定になることは無い', () => {
  // 模擬の有料方式（mock・外部へ送らない）も総当たりに含める: 判定は模擬の帳簿の残り（simulatedRemainingUsd）だけで行い、実の残りでは通さない。
  const sim = (extra = {}) => paid({ mock: true, sendsDataOut: false, ...extra });
  // 費用 0 の有料は宣言の段階で拒否される（守りはそこ）。ここでは宣言を通さない形で作り、費用 0 でも承認なしでは決定にならないことを引き続き確かめる
  const zeroCost = Object.freeze({ ...paid(), costUsd: 0 });
  const paidVariants = [paid(), paid({ costUsd: null }), zeroCost, paid({ available: false }), paid({ costUsd: 50 }), sim(), sim({ costUsd: null }), sim({ available: false })];
  const creativeSets = [[], [mock], [local], [mock, local], [defineProvider({ ...base, id: 'down', tier: 'creative', label: '停止中', output: 'mesh', paid: false, costUsd: 0, available: false })]];
  const approvals = [null, undefined, {}, { providerId: 'paid-a' }, { providerId: 'paid-a', maxUsd: 0 }, { providerId: 'paid-a', maxUsd: -1 }, { providerId: 'paid-a', maxUsd: Infinity }, { providerId: 'other', maxUsd: 100 }, { providerId: 'paid-a', maxUsd: 0.5 }, { providerId: 'paid-a', maxUsd: 100 }];
  let checked = 0;
  let paidChosen = 0;
  for (const need of NEEDS) for (const dimensionCritical of [false, true]) for (const quality of QUALITIES) {
    for (const hasImage of [false, true]) for (const preference of [null, ...TIER_IDS]) {
      for (const variant of paidVariants) for (const creative of creativeSets) for (const remaining of [0, 0.5, 20]) for (const simRemaining of variant.mock ? [undefined, null, 0, 0.5, 20] : [0, 20]) for (const approval of approvals) {
        const providers = [precision, ...creative, variant];
        const route = routeGeneration({ intent: intent({ need, dimensionCritical, quality }), hasImage, providers, budget: { ...budget(remaining, { 'paid-a': variant.mock ? (simRemaining ?? 0) : remaining }), simulatedRemainingUsd: simRemaining }, approval, preference });
        checked += 1;
        const chosen = providers.find((p) => p.id === route.decision.providerId);
        assert.ok(chosen && chosen.available, '使えない方式は選ばない');
        if (!route.decision.paid) continue;
        paidChosen += 1;
        // 有料の方式が選ばれるのは、次の条件がすべて成り立つときだけ
        assert.equal(approval?.providerId, chosen.id);
        assert.ok(Number.isFinite(approval.maxUsd) && approval.maxUsd > 0);
        const left = chosen.mock === true ? simRemaining : remaining; // 模擬は模擬の帳簿の残り、実際の方式は実の残りだけで判定する
        assert.ok(chosen.costUsd !== null && chosen.costUsd <= approval.maxUsd && typeof left === 'number' && chosen.costUsd <= left);
        assert.ok(need === 'freeform' && !dimensionCritical || preference === 'creative' || preference === 'ultra');
        assert.notEqual(preference, 'precision');
      }
    }
  }
  assert.ok(checked > 50000, `${checked} 通り`);
  assert.ok(paidChosen > 0, '承認がそろえば選ばれる組み合わせも含んでいる');
});

test('ルーター: 精密設計の方式が無い構成は、設定の誤りとして止める', () => {
  assert.throws(() => routeGeneration({ intent: intent(), providers: [mock], budget: budget() }), /精密設計/);
});
