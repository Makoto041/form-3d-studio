// 生成方式の提案シートの判定（web/js/gen.js の純粋な関数）。サーバーの実際の応答（鍵・外部通信なし）から確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { defineProvider } from '../shared/gen/providers.js';
import { ApiError } from '../web/js/api-error.js';
import { genLinkOffered, pickTarget, planView, readPlan, failureView, latestOnly, canRun, jobRequest, newKey, retryKind, keyAfterFailure, runFailureView, runLabel, readJob, validatePreview, PREVIEW_LIMITS, stageSubtitle, STAGE_SUBTITLE_SHORT, sizeLine, dockStatus, dockStatusParts, blockingText, resultDetail, UNSIZED_TEXT } from '../web/js/gen.js';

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

// ---------------------------------------------------------------- PR-B: 模擬の形の生成と結果

test('生成を送ってよいのは、費用がかからず形（mesh）を返す方式だけ（有料・精密設計・不正な値は送らない）', () => {
  const ok = { paid: false, mock: true, output: 'mesh', providerId: 'mock-creative' };
  assert.equal(canRun(ok), true);
  assert.equal(canRun({ ...ok, paid: true }), false);
  assert.equal(canRun({ ...ok, output: 'spec' }), false);
  assert.equal(canRun({ ...ok, output: undefined }), false);
  assert.equal(canRun({ ...ok, paid: undefined }), false, 'paid が真偽値でなければ送らない');
  assert.equal(canRun({ ...ok, paid: 0 }), false);
  assert.equal(canRun({ ...ok, paid: null }), false);
  assert.equal(canRun({ ...ok, mock: false }), false, '模擬でない方式（無料でも外部へ送りうる）は、この画面のボタンから起動しない');
  assert.equal(canRun({ ...ok, mock: undefined }), false);
  assert.equal(canRun({ ...ok, mock: 'true' }), false);
  assert.equal(canRun({ ...ok, providerId: '' }), false);
  assert.equal(canRun({ ...ok, providerId: 3 }), false);
  assert.equal(canRun(null), false);
  assert.equal(canRun(undefined), false);
  assert.equal(canRun('mesh'), false);
});

test('jobs に送る本体は 3 項目だけ（image・approval・preference は、入力に混ざっても載せない）', () => {
  const body = jobRequest({ prompt: '猫', providerId: 'mock-creative', idempotencyKey: 'g-abcdef0123456789', image: { data: 'x' }, approval: { providerId: 'p', maxUsd: 1 }, preference: 'ultra' });
  assert.deepEqual(Object.keys(body).sort(), ['idempotencyKey', 'prompt', 'providerId']);
  const key = newKey();
  assert.match(key, /^[A-Za-z0-9_-]{8,64}$/, 'サーバーの冪等キーの規則');
  assert.notEqual(newKey(), newKey());
});

test('readPlan は decision.mock を保持し、真偽値でなければ拒否する（canRun の判断に使う）', async () => {
  const app = await startTestApp();
  try {
    const { data } = await app.call('POST', '/api/gen/plan', { prompt: '猫の置物を作って' });
    assert.equal(readPlan(data).route.decision.mock, true);
    assert.equal(canRun(readPlan(data).route.decision), true);
    const bad = structuredClone(data);
    bad.route.decision.mock = 'yes';
    assert.equal(readPlan(bad), null);
  } finally { await app.close(); }
});

test('冪等キーの規則: 同じキー（offline・timeout・busy）/ 新しいキー（gen_timeout・gen_failed・interrupted）/ 再試行なし / 利用不可', () => {
  for (const code of ['offline', 'timeout', 'busy']) { assert.equal(retryKind(code), 'same', code); assert.equal(keyAfterFailure(code, 'g-key12345'), 'g-key12345', `${code}: 同じキーを引き継ぐ`); }
  for (const code of ['gen_timeout', 'gen_failed', 'interrupted']) { assert.equal(retryKind(code), 'new', code); assert.equal(keyAfterFailure(code, 'g-key12345'), null, `${code}: 引き継がない（新しいキー）`); }
  for (const code of ['invalid_output', 'invalid_request', 'unknown_provider', 'idempotency_conflict', 'invalid_preview']) { assert.equal(retryKind(code), 'none', code); assert.equal(keyAfterFailure(code, 'g-key12345'), null); }
  for (const code of ['provider_unavailable', 'approval_required', 'not_found', 'over_cap']) assert.equal(retryKind(code), 'unavailable', code);
  assert.equal(retryKind('over_budget'), 'stop', 'over_budget は D3 から「停止」（再試行なし。利用不可と同じく、再試行は出さない）');
  assert.equal(retryKind(undefined), 'same');
  assert.equal(retryKind(42), 'same');
  assert.equal(retryKind('なにか'), 'same', '知らない code は同じキー（二重には作られない）');
});

test('失敗の表示: 再試行できるのは same / new だけ。再試行なしは「方式の提案からやり直してください」。利用不可は札と理由', () => {
  const busy = runFailureView('busy', 'x');
  assert.deepEqual([busy.state, busy.retry, busy.badge, busy.solid], ['failed-retry', 'same', '失敗', true]);
  assert.equal(busy.text, '前の生成が終わっていません。少し待ってから、もう一度押してください。');
  const gen = runFailureView('gen_failed', '壊れた');
  assert.deepEqual([gen.state, gen.retry], ['failed-retry', 'new']);
  assert.match(gen.text, /壊れた/);
  const offline = runFailureView('offline');
  assert.deepEqual([offline.state, offline.retry], ['failed-retry', 'same']);
  const bad = runFailureView('invalid_output', '出力が不正');
  assert.deepEqual([bad.state, bad.retry, bad.badge], ['failed', null, '失敗']);
  assert.match(bad.text, /方式の提案からやり直してください。$/);
  for (const code of ['invalid_request', 'unknown_provider', 'idempotency_conflict']) assert.equal(runFailureView(code).retry, null, code);
  const gone = runFailureView('not_found');
  assert.deepEqual([gone.state, gone.badge, gone.retry, gone.text], ['unavailable', '利用不可', null, 'このサーバーでは模擬の形を作れません。']);
  for (const code of ['provider_unavailable', 'approval_required', 'over_budget']) { const v = runFailureView(code, '理由'); assert.deepEqual([v.state, v.retry], ['unavailable', null], code); assert.match(v.text, /理由/); }
});

test('#gen-run の文字: 3 秒を過ぎたら経過秒を足す。失敗は「もう一度」、表示済みは「もう一度表示」', () => {
  assert.equal(runLabel({}), '模擬の形を表示');
  assert.equal(runLabel({ running: true, seconds: 0 }), '模擬の形を作っています…');
  assert.equal(runLabel({ running: true, seconds: 2.9 }), '模擬の形を作っています…');
  assert.equal(runLabel({ running: true, seconds: 3 }), '模擬の形を作っています…（3 秒）');
  assert.equal(runLabel({ running: true, seconds: 12.7 }), '模擬の形を作っています…（12 秒）');
  assert.equal(runLabel({ failed: true }), 'もう一度');
  assert.equal(runLabel({ shown: true }), 'もう一度表示');
});

// サーバーの実際の応答（鍵・外部通信なし）
async function realPreview(prompt = '猫の置物を作って') {
  const app = await startTestApp();
  try {
    const { data: plan } = await app.call('POST', '/api/gen/plan', { prompt });
    const { data: made } = await app.call('POST', '/api/gen/jobs', { prompt, providerId: plan.route.decision.providerId, idempotencyKey: 'g-testkey-0001' });
    const { data: preview } = await app.call('GET', `/api/gen/assets/${made.job.assetId}/preview`);
    return { made, preview };
  } finally { await app.close(); }
}

test('jobs の応答: 成功は assetId を取り出し、形が違えば null。失敗の job は code と message を持つ', async () => {
  const { made } = await realPreview();
  const job = readJob(made);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.assetId, made.job.assetId);
  assert.equal('issues' in job, false, 'サーバーの文は拾わない（書き出しの理由は report.blocking のコードから作る）');
  assert.deepEqual(readJob({ job: { status: 'failed', error: { code: 'gen_failed', message: 'だめ' } } }), { status: 'failed', error: { code: 'gen_failed', message: 'だめ' } });
  for (const bad of [null, [], {}, { job: null }, { job: { status: 'succeeded' } }, { job: { status: 'succeeded', assetId: '../../etc' } }, { job: { status: 'succeeded', assetId: 5 } }, { job: { status: 'failed' } }, { job: { status: 'failed', error: { code: 3, message: 'x' } } }]) assert.equal(readJob(bad), null, JSON.stringify(bad));
});

test('jobs の応答: 同じキーの依頼がまだ処理中（running）は「待つ」扱いで、同じキーで再試行する。再試行なしの失敗には落ちない', () => {
  assert.deepEqual(readJob({ job: { status: 'running', id: 'x' } }), { status: 'running' });
  assert.equal(retryKind('running'), 'same');
  assert.equal(keyAfterFailure('running', 'g-key12345'), 'g-key12345', 'キーを保持する');
  const view = runFailureView('running');
  assert.deepEqual([view.state, view.retry, view.badge], ['failed-retry', 'same', '失敗']);
  assert.equal(view.text, 'まだ作っています。少し待ってから、もう一度押してください。');
});

test('知らない code は出どころで分ける: 失敗した job 由来は新しいキー、HTTP エラー由来は同じキー', () => {
  assert.equal(retryKind('なにか', { fromJob: true }), 'new');
  assert.equal(retryKind('なにか', { fromJob: false }), 'same');
  assert.equal(retryKind('なにか'), 'same');
  assert.equal(retryKind(undefined, { fromJob: true }), 'new');
  assert.equal(keyAfterFailure('なにか', 'g-key12345', { fromJob: true }), null);
  assert.equal(keyAfterFailure('なにか', 'g-key12345', { fromJob: false }), 'g-key12345');
  assert.equal(runFailureView('なにか', 'x', { fromJob: true }).retry, 'new');
  assert.equal(runFailureView('なにか', 'x', { fromJob: false }).retry, 'same');
  // 知っている code は出どころに関わらず同じ
  assert.equal(retryKind('busy', { fromJob: true }), 'same');
  assert.equal(retryKind('invalid_output', { fromJob: true }), 'none');
});

test('jobs・preview の 404 は「模擬の形を作れません」。plan の 404 の文は変えない', () => {
  assert.equal(runFailureView('not_found').text, 'このサーバーでは模擬の形を作れません。');
  assert.equal(failureView(new ApiError('not_found', 'x', 404)).text, 'このサーバーでは生成方式の提案を使えません。');
});

test('表示専用のメッシュの検証: サーバーの実際の応答は通り、描くのは displayOnly === true で形が正しいときだけ', async () => {
  const { preview } = await realPreview();
  const checked = validatePreview(preview);
  assert.equal(checked.ok, true, checked.reason);
  assert.equal(checked.preview.mock, true);
  assert.equal(checked.preview.sized, false);
  assert.equal(checked.preview.unit, null);
  assert.equal(checked.preview.exportable, false);
  assert.equal(checked.preview.mesh.f.length, preview.counts.triangles);
});

const tetra = () => ({
  id: '11111111-2222-3333-4444-555555555555', displayOnly: true, exportable: false, sized: false, unit: null, name: 'x', color: '#aabbcc', mock: true,
  mesh: { v: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], f: [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]] },
  counts: { triangles: 4, vertices: 4 }, report: { level: 'error', blocking: ['unsized'], unverified: ['自己交差'] },
});

test('表示専用のメッシュの検証: 異常系（形・型・範囲・件数・displayOnly）はすべて描かない', () => {
  assert.equal(validatePreview(tetra()).ok, true);
  const mutate = (fn) => { const p = tetra(); fn(p); return validatePreview(p); };
  const rejects = {
    'displayOnly が false': (p) => { p.displayOnly = false; },
    'displayOnly が無い': (p) => { delete p.displayOnly; },
    'displayOnly が文字列': (p) => { p.displayOnly = 'true'; },
    '未知のキー': (p) => { p.extra = 1; },
    'mesh が配列': (p) => { p.mesh = []; },
    'v が配列でない': (p) => { p.mesh.v = 'abc'; },
    'f が配列でない': (p) => { p.mesh.f = null; },
    'mesh に未知のキー': (p) => { p.mesh.n = []; },
    '頂点が 2 つの数': (p) => { p.mesh.v[0] = [0, 0]; },
    '頂点が 4 つの数': (p) => { p.mesh.v[0] = [0, 0, 0, 0]; },
    '頂点が文字列': (p) => { p.mesh.v[0] = ['0', 0, 0]; },
    '頂点が NaN': (p) => { p.mesh.v[0] = [NaN, 0, 0]; },
    '頂点が Infinity': (p) => { p.mesh.v[0] = [0, Infinity, 0]; },
    '頂点が null（JSON の NaN）': (p) => { p.mesh.v[0] = [0, 0, null]; },
    '頂点が範囲外の大きさ': (p) => { p.mesh.v[0] = [PREVIEW_LIMITS.coordinate * 2, 0, 0]; },
    '頂点が配列でない': (p) => { p.mesh.v[0] = { x: 0 }; },
    '面が 2 つの添字': (p) => { p.mesh.f[0] = [0, 1]; },
    '面が 4 つの添字': (p) => { p.mesh.f[0] = [0, 1, 2, 3]; },
    '面の添字が小数': (p) => { p.mesh.f[0] = [0, 1, 1.5]; },
    '面の添字が負': (p) => { p.mesh.f[0] = [0, 1, -1]; },
    '面の添字が範囲外（=頂点数）': (p) => { p.mesh.f[0] = [0, 1, 4]; },
    '面の添字が文字列': (p) => { p.mesh.f[0] = [0, 1, '2']; },
    '面が空': (p) => { p.mesh.f = []; p.counts.triangles = 0; },
    '頂点が空': (p) => { p.mesh.v = []; p.counts.vertices = 0; },
    'counts が実際と違う（面）': (p) => { p.counts.triangles = 5; },
    'counts が実際と違う（頂点）': (p) => { p.counts.vertices = 3; },
    'counts が無い': (p) => { delete p.counts; },
    'sized と unit が食い違う': (p) => { p.sized = true; },
    'unit が mm 以外': (p) => { p.unit = 'cm'; },
    '色が不正': (p) => { p.color = 'red'; },
    'id が不正': (p) => { p.id = '../x'; },
    'report が不正': (p) => { p.report.blocking = 'unsized'; },
  };
  for (const [name, fn] of Object.entries(rejects)) { const r = mutate(fn); assert.equal(r.ok, false, name); assert.ok(r.reason, name); }
  for (const bad of [null, undefined, [], 'x', 3]) assert.equal(validatePreview(bad).ok, false);
});

test('表示専用のメッシュの検証: 件数の上限の境界（面 15 万・頂点 45 万）', () => {
  const big = (faces, vertices) => {
    const p = tetra();
    p.mesh.v = Array.from({ length: vertices }, (_, i) => [i % 7, i % 11, i % 13]);
    p.mesh.f = Array.from({ length: faces }, (_, i) => [i % vertices, (i + 1) % vertices, (i + 2) % vertices]);
    p.counts = { triangles: faces, vertices };
    return p;
  };
  assert.equal(validatePreview(big(PREVIEW_LIMITS.triangles, 450_000)).ok, true, '上限ちょうどは通す');
  assert.equal(validatePreview(big(PREVIEW_LIMITS.triangles + 1, 450_000)).ok, false, '面が 1 つ多い');
  assert.equal(validatePreview(big(10, PREVIEW_LIMITS.vertices + 1)).ok, false, '頂点が 1 つ多い');
  const edge = tetra();
  edge.mesh.v[0] = [PREVIEW_LIMITS.coordinate, -PREVIEW_LIMITS.coordinate, 0];
  assert.equal(validatePreview(edge).ok, true, '座標の上限ちょうどは通す');
});

test('結果の表示: 大きさ未指定の形に mm を出さず、寸法を座標から計算しない。保存・書き出しできないことを文字で伝える', () => {
  const { preview } = validatePreview(tetra());
  assert.equal(sizeLine(preview), '大きさ未指定（単位なし）');
  assert.ok(!/mm/.test(sizeLine(preview)));
  assert.equal(dockStatus(preview), UNSIZED_TEXT, '大きさ未指定の文は、次の操作つき（大きさを決めても書き出せない形はあるので断定しない）');
  assert.equal(UNSIZED_TEXT, '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります');
  assert.equal(dockStatus({ ...preview, sized: true }), 'この形は保存・書き出しできません');
  assert.equal(dockStatus({ ...preview, sized: true, exportable: true }), '「大きさ・加工」で、作品への保存と書き出しを確かめられます', '書き出せる形を「保存・書き出しできません」とは言わない');
  const lines = resultDetail({ method: '自由造形（模擬）', note: 'メモの全文', preview, job: { components: 2 } });
  assert.ok(lines.includes('大きさ: 未指定（単位なし）'));
  assert.ok(lines.includes('書き出し: できません（大きさ（mm）が決まっていません）'), 'blocking のコードから、この画面の文にする');
  assert.ok(!lines.some((l) => /指定してください/.test(l)), 'この画面でできない操作の指示は出さない');
  // サーバーの文（job.issues）が来ても使わない。未知のコードは一般的な文
  assert.ok(resultDetail({ method: 'm', preview, job: { issues: ['目標の大きさを指定してください。'] } }).includes('書き出し: できません（大きさ（mm）が決まっていません）'));
  assert.ok(resultDetail({ method: 'm', preview: { ...preview, report: { ...preview.report, blocking: ['zzz'] } } }).includes('書き出し: できません（書き出せない理由があります）'));
  assert.equal(blockingText(['unsized', 'unsized', 'zzz']), '大きさ（mm）が決まっていません・書き出せない理由があります');
  assert.ok(lines.includes('未検証: 自己交差'));
  assert.ok(lines.includes('メモ: メモの全文'));
  assert.ok(lines.some((l) => l.startsWith('三角形 4 個') && l.includes('部品 2 個')));
  assert.equal(lines.at(-1), '検査は基本的なもので、印刷できることを保証しません。');
  assert.ok(!lines.some((l) => /\d\s*mm/.test(l)), '数値の mm を出さない');
  const sub = stageSubtitle('あ'.repeat(30));
  assert.equal(sub, `指示: ${'あ'.repeat(24)}…・内容は形に反映されていません`);
  assert.equal(stageSubtitle('猫'), '指示: 猫・内容は形に反映されていません');
  assert.equal(STAGE_SUBTITLE_SHORT, '指示は形に反映されていません');
  assert.deepEqual(dockStatusParts(preview), [UNSIZED_TEXT]);
});

test('詳細: 表示が古い（stale）ときは「書き出せます」と言わない。サーバーの最新の状態（sizing）を優先する', () => {
  const { preview } = validatePreview(tetra());
  const sized = { ...preview, sized: true, unit: 'mm', exportable: true, report: { ...preview.report, blocking: [] } };
  const sizing = { sized: true, exportable: true, confirmed: true, blocking: [], dimensions: [1, 1, 1] };
  assert.ok(resultDetail({ method: 'm', preview: sized, sizing }).includes('書き出し: 「大きさ・加工」から作品への保存と STL / GLB の書き出しができます'));
  assert.ok(resultDetail({ method: 'm', preview: sized, sizing: { ...sizing, confirmed: false } }).includes('書き出し: 「大きさ・加工」から STL / GLB を書き出せます'), '確かめていない形は、作品に保存できるとは言わない');
  assert.ok(!resultDetail({ method: 'm', preview: sized, sizing: { ...sizing, confirmed: false } }).join('').includes('作品への保存'));
  assert.ok(resultDetail({ method: 'm', preview: sized, sizing, stale: true }).includes('書き出し: できません（形の表示を更新できていません）'));
  // 古い preview は未指定のままでも、最新の sizing が書き出せるなら、そちらに従う（stale でなければ）
  assert.ok(resultDetail({ method: 'm', preview, sizing }).includes('書き出し: 「大きさ・加工」から作品への保存と STL / GLB の書き出しができます'));
  assert.ok(resultDetail({ method: 'm', preview: sized, sizing: { ...sizing, exportable: false, blocking: ['build'] } }).includes('書き出し: できません（造形範囲に収まりません）'));
});
