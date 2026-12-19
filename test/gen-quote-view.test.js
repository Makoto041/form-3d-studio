// 有料（模擬）の方式の承認の画面（D3）: web/js/gen.js の純粋な関数。サーバーの実際の応答（FORM_GEN_ULTRA=mock・鍵・外部通信なし）と、壊した応答から確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { readPlan, planView, quoteOffers, readQuote, expiryText, quoteExpired, quoteView, paidJobRequest, readJobCost, paidFailureView, unreceivedView, paidOutcome, reconcileOutcome, unknownView, notRunView, pendingLine, releaseView, RELEASE_TEXT, resultCostLine, usdUp, usdDown, retryKind, keyAfterFailure, runFailureView, resultDetail, QUOTE_NOTE, QUOTE_SIM_LINE, QUOTE_FREE_HINT, STOP_TEXT, HALT_TEXT } from '../web/js/gen.js';

const PROMPT = '猫の置物を作って';
const AT = new Date('2026-12-12T10:00:00.000Z');

async function real() {
  const app = await startTestApp({ env: { FORM_GEN_ULTRA: 'mock' }, now: () => AT });
  try {
    const plan = (await app.call('POST', '/api/gen/plan', { prompt: PROMPT })).data;
    const quote = (await app.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'mock-ultra' })).data;
    const job = (await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: 'g-testkey-0001', approval: { quoteId: quote.quote.id, providerId: 'mock-ultra', maxUsd: quote.quote.maxUsd } })).data;
    return { plan, quote, job };
  } finally { await app.close(); }
}

test('入口: 模擬の有料方式の行だけに「費用を確かめる」。模擬でない有料・使えない・外部へ送る行・形が違う行には出さない', async () => {
  const { plan } = await real();
  const view = planView(readPlan(plan));
  assert.deepEqual(view.asks, [{ index: 0, providerId: 'mock-ultra', label: plan.route.offers[0].label }]);
  assert.equal(view.offers.length, 1);
  assert.deepEqual(Object.keys(view.offers[0]).sort(), ['estimate', 'label', 'note', 'sendsDataOut'], '行の項目は変えない');
  const offer = (extra) => ({ providerId: 'p', tier: 'ultra', label: '有料', estimatedUsd: 0.4, sendsDataOut: false, requires: 'approval', blocked: null, ...extra });
  const prov = (extra) => ({ id: 'p', label: '有料', available: true, paid: true, mock: true, sendsDataOut: false, ...extra });
  const asks = (o, p) => quoteOffers({ route: { offers: [offer(o)] }, providers: [prov(p)] }).length;
  assert.equal(asks({}, {}), 1);
  assert.equal(asks({}, { mock: false }), 0, '模擬でない有料の行は押せないまま');
  assert.equal(asks({ sendsDataOut: true }, {}), 0);
  assert.equal(asks({ blocked: { code: 'over_budget', message: 'x' } }, {}), 0);
  assert.equal(asks({ estimatedUsd: null }, {}), 0);
  assert.equal(asks({ estimatedUsd: 0 }, {}), 0);
  assert.equal(asks({}, { available: false }), 0);
  assert.equal(asks({}, { paid: false }), 0);
  assert.equal(asks({ providerId: 'other' }, {}), 0, '一覧に無い方式');
  assert.equal(asks({ providerId: undefined }, {}), 0);
  assert.equal(asks({}, { sendsDataOut: 'true' }), 0, '型違いの外部送信は閉じる');
  assert.equal(asks({}, { sendsDataOut: 'false' }), 0, '文字の false も通さない');
  assert.equal(asks({}, { sendsDataOut: undefined }), 0, '外部送信の申告が無い方式は閉じる');
  assert.equal(asks({}, { sendsDataOut: true }), 0);
  // 方式の一覧の文: 入口のある行は「費用を確かめてから使えます」。模擬でない有料の行は従来どおり
  const mixed = planView(readPlan({ ...plan, providers: [...plan.providers, { ...plan.providers.find((p) => p.id === 'mock-ultra'), id: 'real-paid', label: '実の有料', mock: false }] }));
  assert.equal(mixed.methods.find((m) => m.label === plan.route.offers[0].label).status, '有料（模擬）・費用を確かめてから使えます');
  assert.equal(mixed.methods.find((m) => m.label === '実の有料').status, '有料・この画面からは使えません');
  assert.deepEqual(quoteOffers(null), []);
  assert.deepEqual(quoteOffers({ route: {}, providers: [] }), []);
});

test('見積もりの検証: サーバーの実際の応答は通り、形が違う・未知の項目・範囲外・別の方式・模擬でないものは null（カードを出さない）', async () => {
  const { quote: raw } = await real();
  const q = readQuote(raw, 'mock-ultra');
  assert.deepEqual([q.providerId, q.estimatedUsd, q.maxUsd, q.simulated, q.sendsDataOut, q.ledger.kind], ['mock-ultra', 0.4, 0.4, true, false, 'simulated']);
  assert.notEqual(q, raw.quote, '写しを返す（応答の参照を使わない）');
  const bad = (mutate, label) => { const copy = structuredClone(raw); mutate(copy.quote); assert.equal(readQuote(copy, 'mock-ultra'), null, label); };
  bad((x) => { x.extra = 1; }, '未知の項目');
  bad((x) => { delete x.expiresAt; }, '足りない項目');
  bad((x) => { x.id = 'qt_short'; }, 'ID の形');
  bad((x) => { x.id = 5; }, 'ID の型');
  bad((x) => { x.providerId = 'other'; }, '別の方式');
  bad((x) => { x.label = ''; }, '名前が空');
  bad((x) => { x.estimatedUsd = '0.4'; }, '文字の金額');
  bad((x) => { x.estimatedUsd = 0; x.maxUsd = 0; }, '0 円');
  bad((x) => { x.estimatedUsd = -1; x.maxUsd = -1; }, '負の金額');
  bad((x) => { x.estimatedUsd = null; }, 'null');
  bad((x) => { x.maxUsd = 0.5; }, '上限が見積もりと違う');
  bad((x) => { x.estimatedUsd = Infinity; x.maxUsd = Infinity; }, '有限でない');
  bad((x) => { x.simulated = false; }, '模擬でない');
  bad((x) => { x.sendsDataOut = true; }, '外部へ送る');
  bad((x) => { x.expiresAt = 'あした'; }, '期限の形');
  bad((x) => { x.expiresAt = 5; }, '期限の型');
  bad((x) => { x.ledger = null; }, '帳簿なし');
  bad((x) => { x.ledger.kind = 'real'; }, '実の帳簿');
  bad((x) => { x.ledger.extra = 1; }, '帳簿の未知の項目');
  bad((x) => { x.ledger.monthRemainingUsd = -1; }, '負の残り');
  bad((x) => { x.ledger.requestsToday = 1.5; }, '小数の回数');
  bad((x) => { x.ledger.dailyLimit = '10'; }, '文字の回数');
  for (const value of [null, undefined, [], 'x', 5, {}, { quote: null }, { quote: [] }, { quote: raw.quote, extra: 1 }]) assert.equal(readQuote(value, 'mock-ultra'), null, JSON.stringify(value));
  assert.equal(readQuote(raw, 'mock-creative'), null, '要求した方式と違う');
  assert.ok(readQuote(raw), '方式を指定しなければ形だけ確かめる');
});

test('金額と期限の表示: 値から作る。期限は目安（端末の時計）で、過ぎていれば見積もり直しを促す', async () => {
  const { quote: raw } = await real();
  const q = readQuote(raw, 'mock-ultra');
  const view = quoteView(q, AT.getTime());
  assert.equal(view.title, '費用の承認');
  assert.equal(view.badge, '模擬');
  assert.equal(view.sim, QUOTE_SIM_LINE);
  assert.deepEqual(view.rows, [
    { label: '上限', value: '$0.40（見積もりどおり・固定）' },
    { label: '模擬の予算の残り（今月）', value: '$2.00' },
    { label: 'この方式の残り（今月・模擬）', value: '$5.00' },
    { label: '本日の残り回数', value: 'あと 10 回' },
    { label: '期限', value: 'あと約 10 分' },
  ]);
  assert.equal(view.run, '$0.40 までで模擬実行');
  assert.equal(view.note, QUOTE_NOTE);
  for (const word of ['模擬の実行です', '実際の課金・外部送信はありません', '月間予算とは別', '最大額を記録', 'この 1 回だけ有効']) assert.ok(QUOTE_NOTE.includes(word), word);
  const t = AT.getTime();
  assert.equal(expiryText('2026-12-12T10:10:00.000Z', t + 9 * 60_000), 'あと約 1 分');
  assert.equal(expiryText('2026-12-12T10:10:00.000Z', t + 9 * 60_000 + 30_000), 'あと 1 分未満');
  assert.equal(expiryText('2026-12-12T10:10:00.000Z', t + 600_000), '期限切れ');
  assert.equal(expiryText('2026-12-12T10:10:00.000Z', t + 700_000), '期限切れ');
  assert.equal(expiryText('壊れた', t), '期限切れ');
  // 期限を過ぎたら、主ボタンは承認ではなく「見積もり直す」。時刻は引数で渡す
  assert.deepEqual([view.expired, view.run], [false, '$0.40 までで模擬実行']);
  assert.equal(quoteExpired(q.expiresAt, t + 599_999), false);
  assert.equal(quoteExpired(q.expiresAt, t + 600_000), true, '期限ちょうどは切れ（サーバーの判定と同じ）');
  const late = quoteView(q, t + 600_001);
  assert.deepEqual([late.expired, late.run, late.rows.at(-1)], [true, '見積もり直す', { label: '期限', value: '期限切れ' }]);
  // 承認したあと: 残額・回数・期限の行は出さない（古い値を今の値のように見せない）。期限が過ぎても「見積もり直す」にはならない
  for (const at of [t, t + 700_000]) {
    const done = quoteView(q, at, { approved: true });
    assert.deepEqual(done.rows, [{ label: '上限', value: '$0.40（見積もりどおり・固定）' }, { label: '状態', value: '承認済み' }]);
    assert.deepEqual([done.expired, done.run, done.note], [false, '$0.40 までで模擬実行', null]);
  }
  const low = readQuote({ quote: { ...raw.quote, ledger: { ...raw.quote.ledger, requestsToday: 10 } } });
  assert.equal(quoteView(low, t).rows[3].value, 'あと 0 回');
  const spent = readQuote({ quote: { ...raw.quote, ledger: { ...raw.quote.ledger, requestsToday: 12 } } });
  assert.equal(quoteView(spent, t).rows[3].value, 'あと 0 回', '負にしない');
});

test('承認の本体: 4 項目だけ。承認は quoteId・providerId・maxUsd の 3 項目で、上限額は見積もりの値のまま（画像・方式の指定は載せない）', async () => {
  const { quote: raw } = await real();
  const q = readQuote(raw, 'mock-ultra');
  const body = paidJobRequest({ prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: 'g-abc12345', quote: q });
  assert.deepEqual(Object.keys(body).sort(), ['approval', 'idempotencyKey', 'prompt', 'providerId']);
  assert.deepEqual(body.approval, { quoteId: q.id, providerId: 'mock-ultra', maxUsd: 0.4 });
});

test('サーバーの文は 1 行にして 200 字で切る（改行・制御文字は空白、切ったら「…」）', () => {
  const long = 'あ'.repeat(500);
  const v = paidFailureView('quote_invalid', long);
  assert.equal(v.text, `承認が使えなくなりました。${'あ'.repeat(200)}…\n費用は記録されていません。`); // 文言を変えた: 記録されていない旨を足した
  const multi = paidFailureView('quote_invalid', '一行目\n二行目\r\n\t三行目\u0007四');
  assert.equal(multi.text, '承認が使えなくなりました。一行目 二行目 三行目 四\n費用は記録されていません。');
  assert.doesNotMatch(multi.text.split('\n')[0], /[\u0000-\u001f]/); // サーバーの文の行（2 行目は画面側の固定の一文）
  const stop = paidFailureView('over_budget', `${'x'.repeat(300)}\n次`);
  assert.equal(stop.text.split('\n')[0], `${'x'.repeat(200)}…`);
  assert.equal(stop.stopLine, `${STOP_TEXT}${'x'.repeat(200)}…`);
  assert.equal(paidFailureView('quote_invalid', 'あ'.repeat(200)).text, `承認が使えなくなりました。${'あ'.repeat(200)}\n費用は記録されていません。`, '200 字ちょうどは切らない');
});

test('サーバーの文: 双方向の制御文字・ゼロ幅の文字も空白にして 1 行にする', () => {
  const view = paidFailureView('quote_invalid', 'a\u200bb\u200Fc\u202Ad\u202Ee\u2066f\u2069g\u2028h');
  assert.equal(view.text, '承認が使えなくなりました。a b c d e f g h\n費用は記録されていません。');
});

test('サーバーの文: U+2060〜2064・U+FEFF・U+061C・U+180E も空白にする', () => {
  const view = paidFailureView('quote_invalid', 'a\u2060b\u2064c\ufeffd\u061ce\u180ef');
  assert.equal(view.text, '承認が使えなくなりました。a b c d e f\n費用は記録されていません。');
});

test('失敗の分け方: 承認が使えない → 見積もり直す / 上限・回数 → 停止 / 通信断・混雑 → 同じ承認で / 未知の code は同じキーにしない', () => {
  for (const code of ['quote_invalid', 'quote_expired', 'quote_used', 'quote_superseded', 'quote_mismatch', 'over_approved']) {
    assert.equal(retryKind(code), 'requote', code);
    assert.equal(keyAfterFailure(code, 'g-key12345'), null, `${code}: キーを引き継がない`);
    const view = paidFailureView(code, 'サーバーの文');
    // 費用は記録されていない旨は、この要求では何も記録されない code だけ。quote_used は、その見積もりを使った別の実行が記録済みなので足さない
    assert.match(view.text, code === 'quote_used' ? /^承認が使えなくなりました。サーバーの文$/ : /^承認が使えなくなりました。サーバーの文\n費用は記録されていません。$/, code);
    assert.deepEqual(view.run, { kind: 'quote', label: '見積もり直す' }, code);
  }
  for (const code of ['over_budget', 'over_provider_cap', 'cost_unknown', 'daily_limit', 'budget_exceeded', 'provider_cap_exceeded']) {
    assert.equal(retryKind(code), 'stop', code);
    assert.equal(keyAfterFailure(code, 'g-key12345'), null);
    const view = paidFailureView(code, '予算を超えます。');
    assert.equal(view.run, null, `${code}: 再試行を出さない`);
    assert.equal(view.stop, true);
    assert.equal(view.text, `予算を超えます。\n${QUOTE_FREE_HINT}`, `${code}: 具体的な理由が先、一般論は無料の案内だけ`);
    assert.equal(view.stopLine, `${STOP_TEXT}予算を超えます。`);
    assert.equal(paidFailureView(code, '').text, `${STOP_TEXT}\n${QUOTE_FREE_HINT}`, 'サーバーの文が無いときだけ一般の文');
    assert.equal(/明日|あした|翌/.test(view.stopLine + STOP_TEXT), false, 'サーバーが言っていない時期は書かない');
    assert.match(view.state, /^unavailable/, '読み上げは alert');
    // 無料の経路（既存）でも、停止は再試行を出さない
    assert.equal(runFailureView(code, 'x').retry, null, `${code}: 無料の画面でも再試行なし`);
    assert.equal(runFailureView(code, 'x').state, 'unavailable');
  }
  assert.equal(retryKind('too_many_quotes'), 'wait');
  assert.deepEqual([paidFailureView('too_many_quotes').run, /時間を置いて/.test(paidFailureView('too_many_quotes').text)], [null, true]);
  assert.equal(retryKind('not_needed'), 'precision');
  assert.deepEqual([paidFailureView('not_needed').run, /精密設計/.test(paidFailureView('not_needed').text)], [null, true]);
  // 同じ冪等キー・同じ承認で「もう一度」
  for (const code of ['offline', 'timeout', 'busy', 'busy_db', 'running']) {
    assert.equal(retryKind(code), 'same', code);
    assert.equal(keyAfterFailure(code, 'g-key12345'), 'g-key12345', `${code}: 同じキー`);
    const job = paidFailureView(code);
    if (code === 'busy' || code === 'busy_db') {
      // サーバーが「実行していない」と確定させている（busy: ジョブを書く前の 429 / busy_db: 予約ごと巻き戻る 503）。「未受信」にはしない。同じ承認・同じキーのまま。
      assert.deepEqual(job.run, { kind: 'approve', label: 'もう一度実行する' }, code);
      assert.deepEqual([job.badge, job.solid], ['未実行', false], `${code}: 届いたか分からないのではなく、実行されていない`);
      assert.equal(job.text, '実行されていません。同じ承認でもう一度実行できます。', code);
      assert.doesNotMatch(job.text, /未受信|受け取り直|失敗/);
    } else {
      assert.deepEqual(job.run, { kind: 'reconcile', label: '結果を受け取り直す' }, `${code}: 新しい承認ではなく、照合（読むだけ）で受け取り直す`);
      assert.deepEqual([job.badge, job.solid], ['未受信', false], `${code}: 結果が分からないだけ。開き直したときと同じ札（失敗とは言わない）`);
    }
    assert.deepEqual([paidFailureView(code, '', { step: 'quote' }).badge, paidFailureView(code, '', { step: 'quote' }).solid], ['失敗', true], `${code}: 見積もりの取得の段は今のまま`);
    assert.deepEqual(paidFailureView(code, '', { step: 'quote' }).run, { kind: 'quote', label: '見積もり直す' }, `${code}: 見積もりの取得は、取り直すだけ`);
    assert.doesNotMatch(paidFailureView(code, '', { step: 'quote' }).text, /費用を確かめられませんでした。.*確かめられませんでした。/s, `${code}: 同じ意味を二重に言わない`);
  }
  // ジョブの失敗: 記録された費用と、新しく見積もる（同じ承認での再試行は出さない）
  for (const code of ['gen_failed', 'gen_timeout', 'interrupted', 'なにか新しい code']) {
    const view = paidFailureView(code, '作れませんでした。', { fromJob: true, cost: { usd: 0.4, estimated: true } });
    assert.deepEqual(view.run, { kind: 'quote', label: '見積もり直す' }, code);
    assert.ok(view.text.includes('記録された費用（模擬）: $0.40。') && view.text.includes('同じ承認では再試行できません。'), code);
    assert.equal(view.text.startsWith('作れませんでした。\n'), true, 'サーバーの文が主（「生成に失敗しました。」を重ねない）');
  }
  assert.ok(paidFailureView('gen_failed', '', { fromJob: true }).text.startsWith('生成に失敗しました。'), 'サーバーの文が無いときだけ一般の文');
  // 承認つきで job 由来の失敗は、SAME_KEY の code でも見積もり直す（同じ承認では受け取れない）。HTTP 由来は従来どおり同じ承認で受け取り直す
  for (const code of ['timeout', 'busy', 'busy_db', 'running', 'offline']) {
    assert.equal(retryKind(code, { paid: true, fromJob: true }), 'new', `${code}: job 由来`);
    assert.equal(keyAfterFailure(code, 'g-key12345', { paid: true, fromJob: true }), null, `${code}: キーを引き継がない`);
    const view = paidFailureView(code, 'サーバーの文', { fromJob: true, cost: { usd: 0.4, estimated: true } });
    assert.deepEqual(view.run, { kind: 'quote', label: '見積もり直す' }, code);
    assert.ok(view.text.includes('記録された費用（模擬）: $0.40。'), code);
    assert.equal(retryKind(code, { paid: true }), 'same', `${code}: HTTP 由来は同じ承認で受け取り直す`);
    assert.equal(retryKind(code, { fromJob: true }), 'same', `${code}: 無料の経路は変えない`);
    assert.equal(retryKind(code), 'same');
  }
  assert.equal(retryKind('over_budget', { paid: true, fromJob: true }), 'stop', '停止・承認の失敗は job 由来でも種類を保つ');
  assert.equal(retryKind('quote_expired', { paid: true, fromJob: true }), 'requote');
  // 結果を受け取れていない（閉じた・開き直した）: 失敗とは言わない
  const un = unreceivedView();
  assert.deepEqual([un.badge, un.state, un.run], ['未受信', 'unreceived', { kind: 'reconcile', label: '結果を受け取り直す' }]);
  assert.match(un.text, /^承認した実行の結果をまだ受け取っていません。実行されたか（模擬の費用が記録されたか）は、まだ分かりません。\n同じ承認で受け取り直せます（二重には実行・記録されません）。$/);
  assert.doesNotMatch(un.text + un.badge + un.state, /失敗|もう一度/);
  assert.ok(!paidFailureView('gen_failed', '', { fromJob: true }).text.includes('記録された費用'), '費用が分からなければ書かない');
  // 未知の code は、同じキーでの再試行に倒さない
  for (const code of ['なにか', 'http_error', 'internal', undefined, 42]) {
    assert.equal(retryKind(code, { paid: true }), 'none', String(code));
    assert.equal(paidFailureView(code, 'x').run, null, `${String(code)}: 再試行なし`);
    assert.equal(paidFailureView(code, 'x', { step: 'quote' }).run, null);
  }
  assert.equal(retryKind('なにか'), 'same', '無料の既存の経路は変えない');
  assert.equal(retryKind('invalid_response', { paid: true }), 'none');
  assert.equal(retryKind('busy_db', { paid: true }), 'same');
  assert.deepEqual([paidFailureView('gen_failed', 'x', { fromJob: true }).badge, paidFailureView('gen_failed', 'x', { fromJob: true }).solid], ['失敗', true], 'サーバーが失敗と答えたときは「失敗」のまま');
  assert.deepEqual([paidFailureView('provider_unavailable', 'x').state, paidFailureView('provider_unavailable', 'x').run], ['unavailable', null]);
  assert.equal(paidFailureView('not_paid', 'x').run, null);
});

test('結果の詳細: 模擬の費用の行（記録の仕方つき）。無料の形には出さない。費用の読み取りは形を確かめる', async () => {
  const { job } = await real();
  assert.deepEqual(readJobCost(job), { usd: 0.4, estimated: true });
  const failed = { job: { status: 'failed', mock: true, costUsd: 0.4, costEstimated: true, error: { code: 'gen_failed', message: 'x' } } };
  assert.deepEqual(readJobCost(failed), { usd: 0.4, estimated: true }, '失敗した job の記録された費用');
  for (const bad of [null, {}, { job: null }, { job: { mock: false, costUsd: 0.4 } }, { job: { mock: true, costUsd: '0.4' } }, { job: { mock: true, costUsd: -1 } }, { job: { mock: true, costUsd: NaN } }, { job: { mock: true } }]) assert.equal(readJobCost(bad), null, JSON.stringify(bad));
  assert.deepEqual(readJobCost({ job: { mock: true, costUsd: 0.25, costEstimated: false } }), { usd: 0.25, estimated: false });
  const preview = { sized: false, exportable: false, report: { blocking: [], unverified: [] }, counts: { triangles: 12 } };
  const base = { method: '自由造形（有料・模擬）', note: null, preview };
  assert.ok(resultDetail({ ...base, job: { components: 1, cost: { usd: 0.4, estimated: true } } }).includes('費用（模擬）: $0.40（見積もり額で記録）'));
  assert.ok(resultDetail({ ...base, job: { components: 1, cost: { usd: 0.25, estimated: false } } }).includes('費用（模擬）: $0.25（報告された額で記録）'));
  assert.equal(resultCostLine({ cost: { usd: 0.4, estimated: true } }), '模擬の費用 $0.40 を記録しました。指示は形に反映されません。');
  assert.equal(resultCostLine({ components: 1 }), null, '承認つきでない形には出さない');
  assert.equal(resultCostLine(null), null);
  assert.ok(!resultDetail({ ...base, job: { components: 1 } }).some((line) => line.includes('費用')), '無料の形に費用の行は出さない');
  assert.ok(!resultDetail({ ...base, job: null }).some((line) => line.includes('費用')));
});

test('金額の丸め: 負担する側（上限・見積もり・費用）は 1 セント単位で切り上げ、残りは切り捨て。浮動小数の誤差で 1 セント増えない', () => {
  const up = [[0.4, '$0.40'], [0.29, '$0.29'], [0.57, '$0.57'], [0.1 + 0.2, '$0.30'], [1.1, '$1.10'], [0.404, '$0.41'], [0.401, '$0.41'], [1.005, '$1.01'], [0.001, '$0.01'], [0, '$0.00'], [2, '$2.00']];
  for (const [value, text] of up) assert.equal(usdUp(value), text, `切り上げ ${value}`);
  const down = [[0.4, '$0.40'], [0.29, '$0.29'], [0.57, '$0.57'], [0.399, '$0.39'], [0.409, '$0.40'], [1.005, '$1.00'], [0.1 + 0.2, '$0.30'], [1.6, '$1.60'], [0.009, '$0.00'], [0, '$0.00']];
  for (const [value, text] of down) assert.equal(usdDown(value), text, `切り捨て ${value}`);
});

test('失敗したジョブが承認の code を返したときは、「費用は記録されていません」と言わない（ジョブは記録されている）', () => {
  const v = paidFailureView('quote_expired', 'm', { fromJob: true, cost: { usd: 0.4 } });
  assert.doesNotMatch(v.text, /費用は記録されていません/);
  assert.match(paidFailureView('quote_expired', 'm').text, /費用は記録されていません。/); // HTTP の拒否（予約・記録より前）では言う
});

test('未確定の分け方（paidOutcome）: ジョブの決着・承認の 4xx は resolved / POST への 429 busy・503 busy_db だけ not_run / 成立後の 5xx・通信断・プレビューの失敗は unknown', () => {
  // サーバーが決着を返した（失敗したジョブ・ジョブを書く前の判定での拒否）
  assert.equal(paidOutcome({ code: 'gen_failed', status: 0, fromJob: true }), 'resolved');
  assert.equal(paidOutcome({ code: 'timeout', status: 0, fromJob: true }), 'resolved', 'ジョブ由来は code にかかわらず決着');
  for (const [code, status] of [['quote_expired', 403], ['quote_used', 409], ['quote_superseded', 409], ['quote_mismatch', 403], ['over_approved', 403], ['over_budget', 402], ['daily_limit', 429], ['invalid_request', 400], ['idempotency_conflict', 409]]) {
    assert.equal(paidOutcome({ code, status }), 'resolved', code);
  }
  // ジョブの行を書く前にサーバーが返す 4xx の code だけが決着（server/app.js・image.js・gen/api.js・jobs.js の start を読んで確かめた一覧）
  for (const [code, status] of [['invalid_json', 400], ['invalid_image', 400], ['unsupported_media_type', 415], ['payload_too_large', 413], ['image_too_large', 413], ['host_not_allowed', 421], ['cross_site', 403], ['unknown_provider', 404], ['approval_required', 403], ['quote_invalid', 403], ['over_provider_cap', 402], ['cost_unknown', 402], ['provider_unavailable', 409], ['unavailable', 402], ['input_not_supported', 402]]) {
    assert.equal(paidOutcome({ code, status }), 'resolved', code);
  }
  // 本文なし・未知の code の 4xx（中継の 408・413 など。api.js は本文なしを offline / http_error にする）は、届いたか分からない
  for (const [code, status] of [['offline', 408], ['offline', 413], ['http_error', 404], ['http_error', 400], ['proxy_timeout', 408], ['なにか', 499], [undefined, 400], ['offline', 429], ['not_found', 404], ['task_bad_input', 400], ['unknown_task', 400]]) { // task_bad_input・unknown_task は成立後（再検査）に返りうる 400。ジョブは記録済みかもしれない
    assert.equal(paidOutcome({ code, status }), 'unknown', `${code} ${status}`);
  }
  // 4xx でない状態コードは、既知の code でも決着にしない
  assert.equal(paidOutcome({ code: 'quote_expired', status: 500 }), 'unknown');
  assert.equal(paidOutcome({ code: 'quote_expired', status: 0 }), 'unknown');
  // 実行していないと確定（ジョブを書く前の混雑）。状態コードも合っているときだけ
  assert.equal(paidOutcome({ code: 'busy', status: 429 }), 'not_run');
  assert.equal(paidOutcome({ code: 'busy_db', status: 503 }), 'not_run');
  assert.equal(paidOutcome({ code: 'busy_db', status: 0 }), 'unknown', '状態コードの無い busy_db は確定させない');
  // 分からない: 成立後の応答の組み立ての失敗（500・task_busy・task_timeout）を「未実行」にしない
  for (const [code, status] of [['internal', 500], ['task_busy', 503], ['task_timeout', 504], ['surprise', 500], ['offline', 0], ['timeout', 0], ['running', 0], ['invalid_response', 0], ['offline', 503]]) {
    assert.equal(paidOutcome({ code, status }), 'unknown', `${code} ${status}`);
  }
  // プレビュー（ジョブの成功のあと）の失敗は、code・状態コードにかかわらず分からないまま（busy・4xx でも未確定を解かない）
  for (const [code, status] of [['busy', 429], ['busy_db', 503], ['not_found', 404], ['task_busy', 503], ['invalid_preview', 0]]) {
    assert.equal(paidOutcome({ code, status, stage: 'preview' }), 'unknown', `preview ${code}`);
  }
  assert.equal(paidOutcome(), 'unknown');
});

test('未確定の表示: 照合の操作だけ（新しい承認ではない）。どの指示・いくら・いつを 1 行。手放す前の確認は「手放さない」が主。未実行は同じ承認で送り直す', () => {
  for (const [code, head] of [['offline', '応答を受け取れませんでした。実行されたか（$0.40 までの模擬の費用が記録されたか）は、まだ分かりません。'], ['timeout', '応答を受け取れませんでした。実行されたか（$0.40 までの模擬の費用が記録されたか）は、まだ分かりません。'], ['running', 'まだ処理中です。'], ['task_timeout', '結果を確かめられませんでした。時間切れ']]) {
    const v = unknownView(code, '時間切れ', 0.4);
    assert.deepEqual([v.state, v.badge, v.solid, v.run], ['failed-retry', '未受信', false, { kind: 'reconcile', label: '結果を受け取り直す' }], code);
    assert.equal(v.text, `${head}\n同じ承認で受け取り直せます（二重には実行・記録されません）。`, code);
    assert.doesNotMatch(v.text, /失敗|実行されていません/, `${code}: 成否を断定しない`);
  }
  assert.match(unknownView('internal', '一行目\n\u202e二行目').text, /^結果を確かめられませんでした。一行目 二行目\n/, 'サーバーの文は 1 行に');
  const record = { prompt: '猫の置物を作って。しっぽは長めで、耳は少し大きめにしてください', providerId: 'mock-ultra', key: 'g-0123456789abcdef', quote: { id: `qt_${'A'.repeat(43)}`, providerId: 'mock-ultra', maxUsd: 0.4, label: '自由造形（有料・模擬）' }, savedAt: 0 };
  assert.equal(pendingLine(record, () => '9:05'), '指示「猫の置物を作って。しっぽは長めで、耳は少し大きめ…」・上限 $0.40・承認 9:05');
  assert.equal(pendingLine({ ...record, prompt: '短い\n指示' }, () => '9:05'), '指示「短い 指示」・上限 $0.40・承認 9:05');
  assert.match(pendingLine(record), /・承認 \d{1,2}:\d{2}$/, '既定の時刻は端末の時計の時:分');
  assert.equal(pendingLine(record, () => '9:05', { brief: true }), '承認 9:05', '短い形は時刻だけ');
  const un = unreceivedView(record, () => '9:05');
  // 指示と上限は承認のカードが出すので、状態の文には承認の時刻だけ（同じ内容を 2 度出さない）
  assert.equal(un.text, '承認した実行の結果をまだ受け取っていません。実行されたか（$0.40 までの模擬の費用が記録されたか）は、まだ分かりません。\n承認 9:05。同じ承認で受け取り直せます（二重には実行・記録されません）。');
  assert.deepEqual(un.run, { kind: 'reconcile', label: '結果を受け取り直す' });
  const rel = releaseView();
  assert.deepEqual([rel.state, rel.badge, rel.solid, rel.run], ['release-confirm', '確認', false, { kind: 'keep', label: '手放さない' }], '既定（主操作）は手放さない');
  assert.equal(rel.text, RELEASE_TEXT);
  assert.match(rel.text, /実行されていた場合、模擬の費用は記録済み/);
  assert.match(rel.text, /新しく承認すると、別の実行として記録されます/);
  assert.doesNotMatch(rel.text, /実行されました|実行されていません|前に|後に/, '成否・前後を断定しない');
  assert.deepEqual(notRunView(0.4), { state: 'failed-retry', badge: '未実行', solid: false, text: '実行されていません。同じ承認でもう一度実行できます。\n押すと、$0.40 までの費用が模擬で記録されます。', run: { kind: 'approve', label: 'もう一度実行する' }, stop: false, stopLine: null });
  assert.equal(notRunView(null).text, '実行されていません。同じ承認でもう一度実行できます。');
});

test('照合の分け方（reconcileOutcome）: 404 no_job だけが未実行。500・503・通信断・時間切れ・404 not_found・形の違う応答・プレビューの失敗は、すべて分からないまま', () => {
  assert.equal(reconcileOutcome({ code: 'no_job', status: 404 }), 'not_run');
  for (const [code, status] of [['internal', 500], ['task_busy', 503], ['busy_db', 503], ['offline', 0], ['timeout', 0], ['not_found', 404], ['invalid_response', 0], ['running', 0], ['invalid_request', 400], ['no_job', 0], ['no_job', 500], ['no_job', 200], ['http_error', 404], ['offline', 404]]) {
    assert.equal(reconcileOutcome({ code, status }), 'unknown', `${code} ${status}`);
  }
  assert.equal(reconcileOutcome({ code: 'no_job', status: 404, stage: 'preview' }), 'unknown', 'プレビューの失敗は、no_job でも未実行にしない');
  assert.equal(reconcileOutcome({ code: 'gen_failed', status: 0, fromJob: true }), 'resolved', '失敗したジョブを受け取った');
  assert.equal(reconcileOutcome(), 'unknown');
});

test('停止の分類: budget_halted・budget_unsettled は stop（再試行なし）で、ジョブを書く前に断られた 402 として決着する。文は「上限に達した」と言わない', () => {
  for (const code of ['budget_halted', 'budget_unsettled']) {
    assert.equal(retryKind(code), 'stop', code);
    assert.equal(retryKind(code, { paid: true }), 'stop', code);
    assert.equal(keyAfterFailure(code, 'g-key12345'), null, code);
    assert.equal(paidOutcome({ code, status: 402 }), 'resolved', `${code}: REFUSED_BEFORE_JOB に入っている`);
    const view = paidFailureView(code, 'サーバーの文');
    assert.deepEqual([view.stop, view.run, view.state], [true, null, 'unavailable-stop'], code);
    assert.equal(view.stopLine, `${HALT_TEXT}サーバーの文`, code);
    assert.equal(paidFailureView(code, '').text, `${HALT_TEXT}\n${QUOTE_FREE_HINT}`, code);
    assert.doesNotMatch(view.stopLine + paidFailureView(code, '').text + HALT_TEXT, /上限に達/, `${code}: 上限に達したとは言わない`);
  }
});
