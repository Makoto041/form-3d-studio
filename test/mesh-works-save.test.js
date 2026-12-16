// 作品に保存（C-3a）の純粋関数: saveView の表・saveFailure・readSaved・workContext、そして api.genSave の送る本文。画面の配線は C-3b。
import test from 'node:test';
import assert from 'node:assert/strict';
import { saveView, saveStanding, saveFailure, readSaved, savedText, verifiedText, workContext, saveOutcome, SAVE_TEXT_SET as T } from '../web/js/mesh-works.js';
import { ApiError } from '../web/js/api-error.js';
import { CONFLICT_TEXT, TASK_TEXT } from '../web/js/mesh-ops.js';

const WORK = '11111111-1111-4111-8111-111111111111';
const ASSET = '22222222-2222-4222-8222-222222222222';
const HEAD = 'a'.repeat(64);
const NOW = 'b'.repeat(64);
const PAST = 'c'.repeat(64);
const view = (extra = {}, state = 'confirmed', token = NOW) => ({ version: { state, token, confirmed: null }, ...extra });
const sizing = (extra = {}) => ({ sized: true, exportable: true, blocking: [], dimensions: [100, 80, 60], ...extra });
const workOf = (extra = {}) => ({ id: WORK, name: '猫の置物', seq: 3, token: HEAD, versionCount: 3, versions: [{ seq: 3, token: HEAD }, { seq: 2, token: PAST }, { seq: 1, token: 'd'.repeat(64) }], ...extra });
const sv = (over = {}) => saveView({ view: view(), sizing: sizing(), work: { id: null }, ...over });

test('saveView: 大きさ未指定なら欄ごと隠す（状態の行が理由を言う）', () => {
  assert.deepEqual(sv({ sizing: sizing({ sized: false, exportable: false }) }), { hidden: true });
  assert.deepEqual(sv({ view: null }), { hidden: true });
  assert.deepEqual(sv({ sizing: null }), { hidden: true });
});

test('saveView: 書き出せない・表示が古い・確定版でない間は、保存のボタンを出さない（再確認のボタンだけ）', () => {
  const blocked = sv({ sizing: sizing({ exportable: false, blocking: ['build'] }), work: workOf() });
  assert.deepEqual([blocked.text, blocked.button, blocked.send], [T.notExportable, null, null]);
  const stale = sv({ stale: true });
  assert.deepEqual([stale.text, stale.button.action, stale.send], [T.stale, 'recheck', null]);
  const draft = sv({ view: view({}, 'draft') });
  assert.deepEqual([draft.text, draft.button.action, draft.button.label, draft.send], [T.needConfirm, 'recheck', 'もう一度確かめる', null]);
  for (const r of [blocked, stale, draft]) assert.notEqual(r.button?.action, 'save');
});

test('saveView: 保存先の確認中・失敗・未解決は、保存のボタンを出さない（workId: null に倒さない）', () => {
  const resolving = sv({ work: workContext(undefined, 'resolving') });
  assert.deepEqual([resolving.text, resolving.button, resolving.send], [T.checking, null, null]);
  const failed = sv({ work: workContext(undefined, 'failed') });
  assert.deepEqual([failed.text, failed.button.action, failed.send], [T.checkFailed, 'recheck', null]);
  // 未解決（undefined）を渡されても保存先は作らない
  assert.equal(sv({ work: undefined }).send, null);
  assert.equal(sv({ work: null }).button.action, 'recheck');
  assert.equal(sv({ work: workContext({ id: WORK, name: '', seq: 1, token: HEAD }) }).send, null, '作品の形が読めなければ fail closed');
  assert.equal(sv({ work: workContext({ id: 'x', name: 'a', seq: 1, token: HEAD }) }).send, null);
  assert.equal(sv({ work: workContext({ id: WORK, name: 'a', seq: 1, token: 'zz' }) }).send, null);
  assert.equal(sv({ work: workContext({ id: WORK, name: 'a', seq: 0, token: HEAD }) }).send, null);
  assert.equal(sv({ work: workContext('x') }).send, null);
});

test('saveView: 新しい作品 → { token, workId: null }（baseSeq を持たない）', () => {
  const r = sv();
  assert.deepEqual([r.text, r.button, r.send], [T.fresh, { action: 'save', label: '新しい作品として保存', disabled: false }, { token: NOW, workId: null }]);
  assert.equal(Object.hasOwn(r.send, 'baseSeq'), false);
});

test('saveView: 追記 → { token, workId, baseSeq: 最新の版 }。ボタンは「v4 として保存」', () => {
  const r = sv({ work: workContext(workOf()) });
  assert.deepEqual([r.text, r.button.label, r.send], ['「猫の置物」に v4 として残します（いまは v3）。', 'v4 として保存', { token: NOW, workId: WORK, baseSeq: 3 }]);
  const same = sv({ work: workContext(workOf({ seq: 7, versionCount: 7 })) });
  assert.equal(same.send.baseSeq, 7);
  assert.equal(same.button.label, 'v8 として保存');
});

test('saveView: 過去の版と同じ形 → 「vN と同じ形です。保存すると v4 として残ります。」。最新の版と同じ形ならボタン無し', () => {
  const past = sv({ view: view({}, 'confirmed', PAST), work: workContext(workOf()) });
  assert.deepEqual([past.text, past.button.label, past.send], ['v2 と同じ形です。保存すると v4 として残ります。', 'v4 として保存', { token: PAST, workId: WORK, baseSeq: 3 }]);
  const head = sv({ view: view({}, 'confirmed', HEAD), work: workContext(workOf()) });
  assert.deepEqual([head.text, head.button, head.send], ['作品「猫の置物」の v3 と同じ形です。', null, null]);
  // 壊れた版・最新の版自身は「過去の版」に数えない
  const broken = sv({ view: view({}, 'confirmed', PAST), work: workContext(workOf({ versions: [{ seq: 2, token: PAST, broken: true }, { seq: 3, token: HEAD }] })) });
  assert.equal(broken.text, '「猫の置物」に v4 として残します（いまは v3）。');
});

test('saveView: 保存中は「保存しています…」でボタンは disabled。送る内容は変わらない。確定版でなければ（保存中でも）送らない', () => {
  const r = sv({ saving: true, work: workContext(workOf()) });
  assert.deepEqual([r.text, r.button.disabled, r.button.action, r.button.label], [T.saving, true, 'save', 'v4 として保存']);
  assert.equal(sv({ saving: true }).button.label, '新しい作品として保存');
  // 最新の版と同じ形（保存済み）なら、保存中でもボタンは出さない
  assert.equal(sv({ saving: true, view: view({}, 'confirmed', HEAD), work: workContext(workOf()) }).button, null);
});

test('saveView: 表示に「確定」「下書き」「token」を出さない。名前は長ければ省略', () => {
  const forms = [sv(), sv({ view: view({}, 'draft') }), sv({ stale: true }), sv({ work: workContext(workOf()) }), sv({ view: view({}, 'confirmed', HEAD), work: workContext(workOf()) }), sv({ saving: true }), sv({ work: workContext(undefined, 'failed') }),
    sv({ sizing: sizing({ exportable: false }) }), sv({ work: workContext(undefined, 'resolving') })];
  for (const r of forms) assert.doesNotMatch(JSON.stringify({ text: r.text, button: r.button }), /確定|下書き|token/i); // 送る本文（send）は画面に出さない
  assert.match(sv({ work: workContext(workOf({ name: 'あ'.repeat(40) })) }).text, /^「あ{20}…」に v4/);
});

test('workContext: 作品あり・なし・未解決', () => {
  assert.deepEqual(workContext({ id: null }), { status: 'none' });
  assert.equal(workContext(undefined).status, 'failed', '解決中と言われていない未解決は保存先にしない');
  assert.equal(workContext(undefined, 'resolving').status, 'resolving');
  assert.equal(workContext({ id: null }, 'failed').status, 'failed');
  const w = workContext(workOf());
  assert.deepEqual([w.status, w.id, w.seq, w.token, w.name], ['work', WORK, 3, HEAD, '猫の置物']);
});

const saved = (over = {}) => ({
  work: { id: WORK, name: '猫の置物', content: 'mesh', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', versionCount: 4 },
  version: { id: ASSET, seq: 4, assetId: ASSET, token: NOW, name: '猫の置物', asset: { big: 'x' }, ...over.version },
  created: true, ...over.top,
});

test('readSaved: 正しい応答は必要な項目だけ取り出す（asset を含んでも受ける）', () => {
  assert.deepEqual(readSaved(saved()), { workId: WORK, name: '猫の置物', seq: 4, token: NOW, assetId: ASSET, versionCount: 4, created: true });
  assert.equal(readSaved(saved({ top: { created: false } })).created, false);
  assert.equal(savedText(readSaved(saved())), '「猫の置物」を v4 として作品に保存しました。');
  assert.equal(savedText(readSaved(saved({ top: { created: false } }))), 'すでに v4 として保存されています。');
  assert.equal(verifiedText(4), '同じ加工の版が作品の v4 として保存済みです。v4 の形のデータ・確認結果・プリンターの設定がいまと同じかは確かめていません。');
  assert.equal(savedText({ created: true, name: 'あ'.repeat(30), seq: 2 }), `「${'あ'.repeat(20)}…」を v2 として作品に保存しました。`);
});

test('readSaved: 形が違えば null（保存したとは言わない）', () => {
  const bad = [null, undefined, 5, 'x', [], {}, { work: {}, version: {}, created: true }, { ...saved(), extra: 1 }, { work: saved().work, version: saved().version }];
  for (const raw of bad) assert.equal(readSaved(raw), null, JSON.stringify(raw)?.slice(0, 50));
  const v = (version) => saved({ version });
  const w = (work) => ({ ...saved(), work: { ...saved().work, ...work } });
  for (const raw of [v({ seq: 0 }), v({ seq: 1.5 }), v({ seq: '4' }), v({ seq: 5 }), v({ token: 'abc' }), v({ token: 5 }), v({ token: undefined }), v({ assetId: '../x' }), v({ assetId: undefined }),
    w({ id: 'x' }), w({ id: undefined }), w({ name: '' }), w({ name: 5 }), w({ name: 'あ'.repeat(201) }), w({ versionCount: 0 }), w({ versionCount: '4' }), saved({ top: { created: 'yes' } }), saved({ top: { created: undefined } })]) {
    assert.equal(readSaved(raw), null, JSON.stringify(raw).slice(0, 80));
  }
});

const err = (code, status, message = 'サーバーの文 <b>') => new ApiError(code, message, status);

test('saveFailure: 区分と固定の文（サーバーの文は出さない）', () => {
  assert.equal(saveFailure(err('conflict', 409)).kind, 'conflict');
  assert.equal(saveFailure(err('conflict', 409)).text, `${CONFLICT_TEXT}作品には保存していません。`);
  assert.deepEqual(saveFailure(err('work_exists', 409)), { kind: 'work_exists', text: 'この形の作品がすでにあります。作品には保存していません。' });
  assert.deepEqual(saveFailure(err('asset_mismatch', 409)), { kind: 'asset_mismatch', text: '保存先を確かめ直しました。作品には保存していません。' });
  assert.deepEqual(saveFailure(err('not_confirmed', 422)), { kind: 'not_confirmed', text: '書き出せることを確かめ直してから保存してください。作品には保存していません。' });
  assert.deepEqual(saveFailure(err('not_exportable', 422)), { kind: 'not_exportable', text: '作品には保存していません。' });
  assert.equal(saveFailure(err('not_found', 404)).kind, 'not_found');
  for (const code of Object.keys(TASK_TEXT)) assert.deepEqual(saveFailure(err(code, 503)), { kind: 'task', text: `${TASK_TEXT[code]}作品には保存していません。` }, code);
  // 5xx は、書いた後に失敗し得る: 作品を読み直して事実を言う区分（server）
  assert.deepEqual(saveFailure(err('http_error', 500)), { kind: 'server', text: 'サーバーがエラーを返しました。' });
  assert.deepEqual(saveFailure(err('internal', 500)), { kind: 'server', text: 'サーバーがエラーを返しました。' });
  assert.equal(saveFailure(err('internal', 500)).kind, 'server');
  assert.equal(saveFailure(err('internal', 501)).kind, 'server');
  assert.deepEqual(saveFailure(err('invalid_request', 400)), { kind: 'failed', text: '作品に保存できませんでした。' });
  assert.equal(saveFailure(err('cancelled', undefined)).kind, 'cancelled');
});

test('saveFailure: version_mismatch / asset_broken / version_broken は固定の文と次の操作（保存済みとは言わず、サーバーの文を出さない）', () => {
  const mismatch = saveFailure(err('version_mismatch', 409));
  assert.deepEqual(mismatch, { kind: 'version_mismatch', text: '保存済みの版と、いまの形の確認結果が一致しません。作品には保存していません。作品を開き直して確かめてください。' });
  const broken = saveFailure(err('asset_broken', 500));
  assert.deepEqual(broken, { kind: 'asset_broken', text: 'この形の元のデータが不正なため、保存できません。作品には保存していません。設計に戻って作り直してください。' });
  // version_broken は書いた後に読み直して失敗し得る: server 区分（作品を読み直して事実を言う）
  assert.deepEqual(saveFailure(err('version_broken', 500)), { kind: 'server', text: '作品の保存済みの版を読めませんでした。' });
  for (const f of [mismatch, broken, saveFailure(err('version_broken', 500)), saveFailure(err('work_exists', 409))]) assert.doesNotMatch(f.text, /サーバーの文|<b>|保存しました/);
  // status が違えば、この区分にしない
  assert.equal(saveFailure(err('version_mismatch', 500)).kind, 'server');
  assert.equal(saveFailure(err('asset_broken', 409)).kind, 'failed');
});

test('saveFailure: 通信断・時間切れ・応答の形の違いは「保存できたか分からない」（成功とも失敗とも言わない）', () => {
  // cut: 要求がサーバーに届いて処理が続いている場合がある（読み直しで「ない」と言い切らない）。応答の形の違いは、サーバーが答えているので cut ではない
  assert.deepEqual(saveFailure(err('offline', undefined)), { kind: 'unknown', text: '通信が途切れたため、保存できたか分かりません。', cut: true });
  assert.deepEqual(saveFailure(err('invalid_response', 200)), { kind: 'unknown', text: '通信が途切れたため、保存できたか分かりません。' });
  const timeout = saveFailure(err('timeout', undefined));
  assert.equal(timeout.kind, 'unknown');
  assert.equal(timeout.cut, true);
  assert.match(timeout.text, /保存できたか分かりません/);
});

test('saveFailure: 区分は status とも一致したときだけ（同じ code でも別の status は一般の失敗）。どの文にもサーバーの文・内部の語は入らない', () => {
  assert.equal(saveFailure(err('not_confirmed', 409)).kind, 'failed');
  assert.equal(saveFailure(new Error('boom')).kind, 'failed');
  assert.equal(saveFailure(null).kind, 'failed');
  assert.equal(saveFailure('x').kind, 'failed');
  assert.equal(saveFailure(err('conflict', 500)).kind, 'server', '5xx は code にかかわらず、読み直して確かめる区分');
  const all = [err('conflict', 409), err('work_exists', 409), err('asset_mismatch', 409), err('not_confirmed', 422), err('not_exportable', 422), err('not_found', 404), err('task_busy', 503), err('offline'), err('timeout'), err('http_error', 500)];
  for (const e of all) { const r = saveFailure(e); assert.doesNotMatch(r.text, /サーバーの文|<b>|確定|下書き|token/); }
});

test('api.genSave: 本文は { token, workId: null } か { token, workId, baseSeq } だけ。UUID でない id は送らない', async () => {
  const { api } = await import('../web/js/api.js');
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (path, init) => { calls.push([path, init.method, JSON.parse(init.body)]); return { ok: true, status: 200, json: async () => ({ ok: 1 }), headers: new Map() }; };
  try {
    await api.genSave(ASSET, { token: NOW, workId: null, baseSeq: 9 });
    await api.genSave(ASSET, { token: NOW, workId: WORK, baseSeq: 3 });
    assert.deepEqual(calls, [[`/api/gen/assets/${ASSET}/save`, 'POST', { token: NOW, workId: null }], [`/api/gen/assets/${ASSET}/save`, 'POST', { token: NOW, workId: WORK, baseSeq: 3 }]]);
    await assert.rejects(api.genSave('../x', { token: NOW, workId: null }), { code: 'invalid_request' });
    await assert.rejects(api.genSave(ASSET, { token: NOW, workId: '../x', baseSeq: 1 }), { code: 'invalid_request' });
    assert.equal(calls.length, 2);
  } finally { globalThis.fetch = original; }
});

test('saveStanding: 保存の欄の状態を、書き出しの文のための 3 つ（offer / saved / other）に分ける', () => {
  const base = { sizing: { ...sizing(), confirmed: true }, work: { id: null }, token: NOW };
  assert.deepEqual(saveStanding(base), { kind: 'offer' }, '新しい作品として保存できる');
  assert.deepEqual(saveStanding({ ...base, work: workOf() }), { kind: 'offer' }, '最新の版と違う形は、保存できる');
  assert.deepEqual(saveStanding({ ...base, work: workOf({ token: NOW }) }), { kind: 'saved', seq: 3 }, '最新の版と同じ形は保存済み（版つき）');
  assert.deepEqual(saveStanding({ ...base, work: workOf({ versions: [{ seq: 3, token: HEAD }, { seq: 2, token: NOW }] }) }), { kind: 'offer' }, '過去の版と同じ形でも、新しい版として保存できる（保存のボタンが出る）');
  for (const over of [{ work: undefined, resolve: 'resolving' }, { work: undefined, resolve: 'failed' }, { work: workOf(), resolve: 'failed' }, { work: undefined }, { stale: true }, { token: null }, { sizing: { ...sizing(), confirmed: false } }, { sizing: sizing({ exportable: false }) }, { sizing: sizing({ sized: false }) }]) {
    assert.deepEqual(saveStanding({ ...base, ...over }), { kind: 'other' }, JSON.stringify(over));
  }
});

test('saveFailure: JSON の本文つきの中継の 502 / 503 / 504 は、結果不明（cut）。確定の失敗（server）にしない。既知の「書かない」エラーは従来どおり', () => {
  for (const status of [502, 503, 504]) {
    assert.deepEqual(saveFailure(err('bad_gateway', status)), { kind: 'unknown', text: T.unknownOutcome, cut: true }, String(status));
    assert.deepEqual(saveFailure(err('http_error', status)), { kind: 'unknown', text: T.unknownOutcome, cut: true }, String(status));
  }
  assert.equal(saveFailure(err('conflict', 409)).kind, 'conflict');
  assert.equal(saveFailure(err('not_confirmed', 422)).kind, 'not_confirmed');
  assert.equal(saveFailure(err('not_found', 404)).kind, 'not_found');
  assert.equal(saveFailure(err('version_broken', 500)).kind, 'server');
});

test('saveOutcome: 版の履歴の seq（baseSeq + 1。新規は 1）と token で、要求の成立を照合する（最新の版だけでは判断しない）', () => {
  const X = 'e'.repeat(64);
  const Y = 'f'.repeat(64);
  const send = { token: X, workId: WORK, baseSeq: 1 };
  const work = (versions, seq = Math.max(...versions.map((v) => v.seq))) => ({ id: WORK, name: 'n', seq, token: versions.find((v) => v.seq === seq).token, versionCount: seq, versions });
  const v = (seq, token) => ({ seq, token });
  // 別の画面が v3 を足しても、v2 が自分の token なら成立
  assert.deepEqual(saveOutcome(send, work([v(3, Y), v(2, X), v(1, PAST)])), { kind: 'saved', seq: 2 });
  // 最新の版が自分の token でも、seq が違う（過去の版と同じ token）なら成立とは言わない
  assert.deepEqual(saveOutcome(send, work([v(2, Y), v(1, X)])), { kind: 'other' });
  assert.deepEqual(saveOutcome(send, work([v(1, PAST)])), { kind: 'absent' });
  // 履歴の範囲が足りない・読めない版: 識別できない
  assert.deepEqual(saveOutcome(send, work([v(5, Y), v(4, PAST)])), { kind: 'unknown' });
  assert.deepEqual(saveOutcome(send, work([v(3, Y), { seq: 2, broken: true }, v(1, PAST)])), { kind: 'unknown' });
  assert.deepEqual(saveOutcome(send, { ...work([v(2, X), v(1, PAST)]), id: ASSET }), { kind: 'unknown' });
  // 新規の保存: v1
  const fresh = { token: X, workId: null };
  assert.deepEqual(saveOutcome(fresh, { id: null }), { kind: 'absent' });
  assert.deepEqual(saveOutcome(fresh, work([v(2, Y), v(1, X)])), { kind: 'saved', seq: 1 });
  assert.deepEqual(saveOutcome(fresh, work([v(1, Y)])), { kind: 'other' });
  assert.deepEqual(saveOutcome(send, { id: null }), { kind: 'unknown' });
  // 冪等の 200: 番号の版が別の token でも、最新の版の token が送った token と同じなら成立している（サーバーの判定と同じ条件）
  assert.deepEqual(saveOutcome(send, work([v(3, X), v(2, Y), v(1, PAST)])), { kind: 'saved', seq: 3 });
  assert.deepEqual(saveOutcome(fresh, work([v(2, X), v(1, Y)])), { kind: 'saved', seq: 2 });
  assert.deepEqual(saveOutcome(send, work([v(3, X), { seq: 2, broken: true }, v(1, PAST)])), { kind: 'saved', seq: 3 }, '番号の版が読めなくても、最新の版の token で成立が分かる');
  assert.deepEqual(saveOutcome(send, work([v(1, X)])), { kind: 'absent' }, '最新の版が番号に届いていなければ、同じ token でも成立とは言わない');
  assert.deepEqual(saveOutcome(null, work([v(1, X)])), { kind: 'unknown' });
});
