// 生成方式の提案シートの判定（web/js/gen.js の純粋な関数）。サーバーの実際の応答（鍵・外部通信なし）から確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { defineProvider } from '../shared/gen/providers.js';
import { ApiError } from '../web/js/api-error.js';
import { genLinkOffered, pickTarget, planView, readPlan, failureView, latestOnly } from '../web/js/gen.js';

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
  assert.equal(cat.desc, '決まった形を返す模擬の方式です。指示の内容は形に反映されません。');
  assert.equal(cat.next, 'いまは精密設計で作れます。寸法や形を言葉で指定してください（例: 直径120mmの鉢）。');
  assert.equal(cat.cost, '費用はかかりません。外部へは送りません。');
  assert.ok(cat.reasons.some((r) => r.includes('模擬')));
  assert.deepEqual(cat.action, { kind: 'focus', label: '入力欄へ' }, '入力欄へフォーカスするだけ。生成の操作は PR-B');
  assert.equal(cat.foot, '方式の判定は、決まった規則による模擬です（AI は使っていません）。');

  const pot = planView(readPlan(await planOf('直径120mmの鉢')));
  assert.equal(pot.state, 'precision');
  assert.equal(pot.mock, false);
  assert.equal(pot.desc, '寸法を数値どおりに作る、いつもの作り方です。');
  assert.deepEqual(pot.action, { kind: 'input', label: '入力欄へ戻る' });
  assert.deepEqual(pot.offers, []);
  assert.equal(pot.cost, null, '精密設計の実体は、実 API を有効にすると費用がかかり外部へ送るため、費用なしとは書かない');
  assert.equal(pot.next, null);

  const dragon = planView(readPlan(await planOf('高品質なドラゴンの彫刻')));
  assert.equal(dragon.state, 'degraded');
  assert.equal(dragon.degraded, '自由造形（有料）の代わりに、この方式を提案します。');
});

test('creative off: 精密設計に倒れたことと理由を出し、操作は入力欄へ戻るだけ（有料の方式は一覧に出るが使えない）', async () => {
  const plan = readPlan(await planOf('猫の置物を作って', { FORM_GEN_CREATIVE: 'off' }, [fake]));
  const view = planView(plan);
  assert.equal(view.state, 'degraded');
  assert.equal(view.method, '精密設計');
  assert.ok(view.reasons.some((r) => r.includes('この環境では自由造形の方式を使えない')));
  assert.equal(view.action.kind, 'input');
  assert.equal(view.cost, null, '降格して精密設計に倒れたときも、費用なしとは書かない');
  assert.match(view.next, /^いまは精密設計で作れます。/);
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
  assert.equal(view.cost, null, 'output が design（精密設計）なら出さない');
  const mesh = structuredClone(base);
  mesh.route.decision.output = 'mesh';
  assert.equal(planView(readPlan(mesh)).cost, '費用はかかりません。外部へは送りません。');
  // 外部へ送る方式を選んでいるときは、「外部へは送りません」と書かない
  const out = structuredClone(base);
  out.route.decision.output = 'mesh';
  out.providers[0].sendsDataOut = true;
  assert.equal(planView(readPlan(out)).cost, null);
  // 有料の方式が選ばれているとき・提供元が一覧に無いときも出さない
  const chosenPaid = structuredClone(base);
  chosenPaid.route.decision.output = 'mesh';
  chosenPaid.route.decision.paid = true;
  assert.equal(planView(readPlan(chosenPaid)).cost, null);
  const unknown = structuredClone(base);
  unknown.route.decision.output = 'mesh';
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
    { ...good, route: { ...good.route, offers: [{ label: 1 }] } },
    { ...good, route: { ...good.route, wanted: 'constructor' } }, { ...good, route: { ...good.route, wanted: '__proto__' } },
    { ...good, route: { ...good.route, decision: { ...good.route.decision, tier: 'constructor' } } },
    { ...good, route: { ...good.route, decision: { ...good.route.decision, tier: '__proto__' } } },
    { ...good, route: { ...good.route, decision: { ...good.route.decision, output: undefined } } },
    { ...good, route: { ...good.route, decision: { ...good.route.decision, output: 1 } } },
    { ...good, providers: [{ ...good.providers[0], unavailableReason: 1 }] },
    { ...good, providers: [{ ...good.providers[0], unavailableReason: {} }] }]) {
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
  // 一時的と見なせる失敗は「もう一度試す」つきの failed-retry
  for (const code of ['http_error', 'busy', 'internal', 'ai_timeout', 'unknown']) {
    const view = failureView(new ApiError(code, '壊れた', 500));
    assert.equal(view.state, 'failed-retry');
    assert.equal(view.badge, '失敗');
    assert.equal(view.solid, true);
    assert.equal(view.text, '方式を確かめられませんでした。壊れた');
    assert.deepEqual(view.action, { kind: 'retry', label: 'もう一度試す' });
  }
  assert.equal(failureView(new Error('x')).state, 'failed-retry');
  // 応答の形が違う・要求が不正は、同じ指示では直らないので再試行を出さない
  for (const code of ['invalid_response', 'invalid_request']) {
    const view = failureView(new ApiError(code, 'ひどい応答'));
    assert.equal(view.state, 'failed');
    assert.equal(view.action, null);
    assert.equal(view.text, '方式を確かめられませんでした。ひどい応答\n入力欄の指示を変えて、もう一度開いてください。');
  }
});

test('古い応答の破棄: 中断しない遅い応答が 2 つあっても、最新の要求の結果だけを通す', async () => {
  const requests = latestOnly();
  const shown = [];
  const slow = () => { let release; const promise = new Promise((resolve) => { release = resolve; }); return { promise, release }; };
  const run = async (promise) => { const id = requests.begin(); const value = await promise; if (requests.isLatest(id)) shown.push(value); };
  const first = slow();
  const second = slow();
  const a = run(first.promise);
  const b = run(second.promise);
  second.release('後');
  await b;
  first.release('先'); // 先の応答があとから届く（中断されていなくても捨てる）
  await a;
  assert.deepEqual(shown, ['後']);
  // 閉じた後（invalidate）に届いた応答も捨てる
  const third = slow();
  const c = run(third.promise);
  requests.invalidate();
  third.release('閉じた後');
  await c;
  assert.deepEqual(shown, ['後']);
});
