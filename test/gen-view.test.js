// 生成方式の提案シートの判定（web/js/gen.js の純粋な関数）。サーバーの実際の応答（鍵・外部通信なし）から確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { defineProvider } from '../shared/gen/providers.js';
import { ApiError } from '../web/js/api-error.js';
import { genLinkOffered, pickTarget, planView, readPlan, failureView } from '../web/js/gen.js';

const paid = defineProvider({ id: 'fake-paid', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, sendsDataOut: true });
const fake = { descriptor: paid, async generate() { throw new Error('呼ばれてはいけない'); } };

async function planOf(prompt, env = {}, genProviders = []) {
  const app = await startTestApp({ env, genProviders });
  try {
    const { data } = await app.call('POST', '/api/gen/plan', { prompt });
    return data;
  } finally { await app.close(); }
}

test('提案の状態: 自由造形は mock、精密設計は precision、希望が降格したら degraded（費用の行は値から作る）', async () => {
  const cat = planView(readPlan(await planOf('猫の置物を作って')));
  assert.equal(cat.state, 'mock');
  assert.equal(cat.method, '自由造形（模擬）');
  assert.equal(cat.mock, true);
  assert.match(cat.desc, /指示の内容は形に反映されません/);
  assert.equal(cat.cost, '費用はかかりません。外部へは送りません。');
  assert.ok(cat.reasons.some((r) => r.includes('模擬')));
  assert.equal(cat.action, null, '生成の操作は PR-B。この画面は読むだけ');
  assert.equal(cat.foot, '方式の判定は、決まった規則による模擬です（AI は使っていません）。');

  const pot = planView(readPlan(await planOf('直径120mmの鉢')));
  assert.equal(pot.state, 'precision');
  assert.equal(pot.mock, false);
  assert.equal(pot.desc, '寸法を数値どおりに作る、いつもの作り方です。');
  assert.deepEqual(pot.action, { kind: 'input', label: '入力欄へ戻る' });
  assert.deepEqual(pot.offers, []);

  const dragon = planView(readPlan(await planOf('高品質なドラゴンの彫刻')));
  assert.equal(dragon.state, 'degraded');
  assert.equal(dragon.degraded, '自由造形（有料） の代わりに、この方式を提案します。');
});

test('creative off: 精密設計に倒れたことと理由を出し、操作は入力欄へ戻るだけ（有料の方式は一覧に出るが使えない）', async () => {
  const plan = readPlan(await planOf('猫の置物を作って', { FORM_GEN_CREATIVE: 'off' }, [fake]));
  const view = planView(plan);
  assert.equal(view.state, 'degraded');
  assert.equal(view.method, '精密設計');
  assert.ok(view.reasons.some((r) => r.includes('この環境では自由造形の方式を使えない')));
  assert.equal(view.action.kind, 'input');
  assert.equal(view.offers.length, 1);
  assert.deepEqual(view.offers[0], { label: '有料（偽物）', sendsDataOut: true, estimate: '見積もり $0.50', note: '毎回の承認が必要なため、この画面からは使えません。' });
  assert.ok(view.methods.some((m) => m.status === '有料・この画面からは使えません'));
  assert.ok(view.methods.some((m) => m.status === '使える・模擬' || m.status === '使える'));
});

test('有料の方式の行: 使えない理由・見積もり不明・費用の行は値から決める', () => {
  const base = {
    intentBy: 'mock-rules',
    route: { decision: { providerId: 'precision', tier: 'precision', label: '精密設計', output: 'design', paid: false, estimatedUsd: 0, mock: false }, wanted: 'creative', degraded: true, reasons: ['理由'], approvalRejected: null,
      offers: [{ providerId: 'x', tier: 'ultra', label: 'A', estimatedUsd: null, sendsDataOut: false, requires: 'approval', blocked: { code: 'over_budget', message: '予算を超えます。' } }] },
    providers: [{ id: 'precision', label: '精密設計', available: true, paid: false, mock: false, sendsDataOut: false }, { id: 'x', label: 'A', available: false, unavailableReason: '未設定', paid: true, mock: false }],
  };
  const view = planView(readPlan(base));
  assert.deepEqual(view.offers, [{ label: 'A', sendsDataOut: false, estimate: '見積もり不明', note: '利用不可: 予算を超えます。' }]);
  assert.equal(view.cost, '費用はかかりません。外部へは送りません。');
  // 外部へ送る方式を選んでいるときは、「外部へは送りません」と書かない
  const out = structuredClone(base);
  out.providers[0].sendsDataOut = true;
  assert.equal(planView(readPlan(out)).cost, null);
  // 有料の方式が選ばれているとき・提供元が一覧に無いときも出さない
  const chosenPaid = structuredClone(base);
  chosenPaid.route.decision.paid = true;
  assert.equal(planView(readPlan(chosenPaid)).cost, null);
  const unknown = structuredClone(base);
  unknown.providers = [];
  assert.equal(planView(readPlan(unknown)).cost, null);
  assert.equal(planView(readPlan(base)).methods[1].status, '有料・この画面からは使えません'); // 利用不可より「この画面からは使えない」を先に
});

test('応答の検証: 形が違う・型が違う応答は信用しない', async () => {
  const good = await planOf('猫の置物を作って');
  assert.ok(readPlan(good));
  for (const bad of [null, [], {}, { ...good, route: null }, { ...good, providers: 'x' },
    { ...good, route: { ...good.route, reasons: [1] } }, { ...good, route: { ...good.route, wanted: 'god' } },
    { ...good, route: { ...good.route, decision: { ...good.route.decision, paid: 'no' } } },
    { ...good, route: { ...good.route, offers: [{ label: 1 }] } }]) {
    assert.equal(readPlan(bad), null);
  }
});

test('評価する指示: 文脈リンクは直前の指示、メニューは入力欄 → 直前の利用者の指示 → 空', () => {
  assert.deepEqual(pickTarget({ from: 'note', prompt: ' 猫の置物 ', input: '別の文' }), { prompt: '猫の置物', source: '直前の指示', hasImage: false });
  assert.equal(pickTarget({ from: 'note', prompt: '  ' }), null);
  assert.deepEqual(pickTarget({ from: 'menu', input: '直径120mmの鉢', hasAttachment: true, lastUser: '前の文' }), { prompt: '直径120mmの鉢', source: '入力欄の指示', hasImage: true });
  assert.deepEqual(pickTarget({ from: 'menu', input: '  ', hasAttachment: true, lastUser: '前の文' }), { prompt: '前の文', source: '直前の指示', hasImage: false }, '添付は入力欄の指示のときだけ');
  assert.equal(pickTarget({ from: 'menu', input: '', lastUser: '' }), null);
});

test('文脈リンク: 「変更なし」で自由造形の指示のときだけ。オフライン・サーバーなしの版では出さない', () => {
  const cat = { kind: 'unchanged', prompt: '猫の置物を作って' };
  assert.equal(genLinkOffered({ message: cat, online: true, device: false }), true);
  assert.equal(genLinkOffered({ message: cat, online: false, device: false }), false);
  assert.equal(genLinkOffered({ message: cat, online: true, device: true }), false);
  assert.equal(genLinkOffered({ message: { kind: 'unchanged', prompt: '高さを150mmに' }, online: true, device: false }), false);
  assert.equal(genLinkOffered({ message: { kind: 'unchanged', prompt: 'なにか' }, online: true, device: false }), false);
  assert.equal(genLinkOffered({ message: { rev: 1, prompt: '猫の置物を作って' }, online: true, device: false }), false, '適用された返答には出さない');
  assert.equal(genLinkOffered({ message: { kind: 'unchanged' }, online: true, device: false }), false);
  assert.equal(genLinkOffered({ message: undefined, online: true, device: false }), false);
});

test('通信の失敗: 404 は利用不可、通信失敗・時間切れは接続なし（もう一度試す）', () => {
  assert.deepEqual(failureView(new ApiError('not_found', 'x', 404)), { state: 'unavailable', badge: '利用不可', text: 'このサーバーでは生成方式の提案を使えません。', action: null });
  for (const code of ['offline', 'timeout']) {
    const view = failureView(new ApiError(code, 'x'));
    assert.equal(view.state, 'offline');
    assert.deepEqual(view.action, { kind: 'retry', label: 'もう一度試す' });
  }
  assert.equal(failureView(new ApiError('http_error', '壊れた', 500)).state, 'unavailable');
  assert.equal(failureView(new Error('x')).state, 'unavailable');
});
