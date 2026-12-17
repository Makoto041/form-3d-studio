// 作品に保存（C-3a）の純粋関数: saveView の表・saveFailure・readSaved・workContext、そして api.genSave の送る本文。画面の配線は C-3b。
import test from 'node:test';
import assert from 'node:assert/strict';
import { saveView, saveStanding, saveFailure, readSaved, savedText, verifiedText, workContext, headState, mismatchNote, workFromRaw, BROKEN_HEAD_TEXT, readRestateOffer, restateView, restateSavedText, restateReread, restateMarkOutcome, restateVerifiable, restatePending, restateVerifyResult, restateVerifySend, saveOutcome, RESTATE_TEXT, staleNotice, historyView, workNote, SAVE_TEXT_SET as T } from '../web/js/mesh-works.js';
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
  assert.doesNotMatch(verifiedText(4), /保存されていました|保存しました|同じ形/, '形のデータが違う 409 の応答を失った場合もあるので、「同じ形」と言わない');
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

// ---- 409 version_mismatch のあとの読み直し（保存の画面の文）。サーバーの文は出さず、固定の文だけ
const VID = '33333333-3333-4333-8333-333333333333';
const rawWork = (versions, extra = {}) => ({ work: { id: WORK, name: '猫の置物', versionCount: versions.length, versions, ...extra } });
const okVersion = (seq, token = HEAD, id = VID) => ({ id, seq, assetId: ASSET, token, source: { mock: true } });

test('mismatchNote: 最新の版の token がいまの token と同じなら、「保存済み・新しい版にはしていない・残っている」の固定の文', () => {
  const r = mismatchNote({ work: workOf({ seq: 2, token: NOW }), token: NOW, differs: ['printer'] });
  assert.equal(r.kind, 'same');
  assert.equal(r.text, 'この形は v2 として保存済みです。ただし、保存したときの確認結果といまの確認結果が違うため、新しい版にはしていません。v2 はそのまま残っています。');
  assert.doesNotMatch(r.text, /サーバーの文|token|確定|下書き/);
});

test('mismatchNote: 形の計算結果（shape）の違いを含む・違いが分からない（案内が無い）ときは、「保存済み」「同じ形」と言わず理由も断定しない文', () => {
  const OPS = 'v2 は同じ加工の版ですが、中身が違うため新しい版にはしていません。v2 は残っています。';
  const w = workOf({ seq: 2, token: NOW });
  for (const differs of [null, undefined, [], ['shape'], ['printer', 'shape'], ['check', 'printer', 'shape']]) {
    const r = mismatchNote({ work: w, token: NOW, differs });
    assert.deepEqual(r, { kind: 'ops', text: OPS }, JSON.stringify(differs));
    assert.doesNotMatch(r.text, /保存済み|同じ形|確認結果/);
  }
  for (const differs of [['printer'], ['check'], ['check', 'printer']]) assert.equal(mismatchNote({ work: w, token: NOW, differs }).kind, 'same');
  assert.deepEqual(mismatchNote({ work: w, token: PAST, differs: ['shape'] }), { kind: 'other', text: null }, 'token が違えば shape でも従来の文');
});

test('mismatchNote: token が違う・読めていない・形が違う作品は従来の文（text: null）。壊れていれば版を足せない旨（保存の可否は言わない）', () => {
  for (const over of [{ token: PAST }, { token: null }, { token: 5 }, { work: null }, { work: workOf({ token: 'zz' }), token: 'zz' }, { work: workOf({ seq: 0, token: NOW }) }]) {
    assert.deepEqual(mismatchNote({ work: workOf({ token: NOW }), token: NOW, ...over }), { kind: 'other', text: null }, JSON.stringify(over));
  }
  const broken = mismatchNote({ work: null, token: NOW, broken: true });
  assert.deepEqual(broken, { kind: 'broken', text: 'この作品の最新の版を読めないため、版を足せません。修復には手作業が要ります。' });
  assert.equal(broken.text, BROKEN_HEAD_TEXT);
  assert.doesNotMatch(broken.text, /保存しました|保存されていました|保存されていません/, '保存できたかどうかは断定しない');
});

test('headState: 最新の版（seq が最大）が壊れていれば broken。古い版だけ壊れていれば ok。形が違う・別の作品は invalid', () => {
  assert.equal(headState(rawWork([okVersion(2), okVersion(1)]), WORK), 'ok');
  assert.equal(headState(rawWork([{ id: VID, seq: 2, broken: true }, okVersion(1)]), WORK), 'broken');
  assert.equal(headState(rawWork([okVersion(1), { id: VID, seq: 2, broken: true }]), WORK), 'broken', '並び順は信用しない');
  assert.equal(headState(rawWork([okVersion(2), { id: VID, seq: 1, broken: true }]), WORK), 'ok');
  for (const raw of [null, {}, { work: null }, rawWork([]), rawWork([null]), rawWork([{ id: VID, seq: 0 }]), rawWork([okVersion(1)], { id: ASSET }), rawWork([okVersion(1)], { id: 'x' })]) assert.equal(headState(raw, WORK), 'invalid');
});

test('workFromRaw: 最新の版の id（headId）を持つ。UUID でなければ null。読めない・資産が違えば例外', () => {
  const raw = rawWork([okVersion(2, NOW), { ...okVersion(1, PAST), operations: [], savedAt: '2026-01-01T00:00:00Z', name: 'a', check: { dimensions: [1, 2, 3] }, source: { mock: true, provider: 'mock-creative' } }]);
  const w = workFromRaw(raw, WORK, ASSET);
  assert.deepEqual([w.id, w.seq, w.token, w.headId], [WORK, 2, NOW, VID]);
  assert.equal(workFromRaw(rawWork([{ ...okVersion(1), id: 'x' }]), WORK, ASSET).headId, null);
  assert.throws(() => workFromRaw(raw, WORK, '99999999-9999-4999-8999-999999999999'), { code: 'invalid_response' });
  assert.throws(() => workFromRaw(rawWork([{ id: VID, seq: 1, broken: true }]), WORK, ASSET), { code: 'invalid_response' });
});

// ---- 明示の再保存の案内（readRestateOffer・restateView・結果の文）
const KEY = 'e'.repeat(64);
const summary = (extra = {}) => ({ level: 'ok', dimensions: [100, 80, 60], warnings: [], unverified: ['自己交差'], selfIntersection: null, printer: { name: 'Bambu Lab X2D', build: [256, 256, 260] }, ...extra });
const details = (extra = {}, over = {}) => ({ restate: { workId: WORK, versionId: VID, seq: 2, savedAt: '2026-12-12T10:00:00.000Z', differs: ['printer'], checkFields: [], saved: summary({ printer: { name: '古い設定', build: [200, 200, 200] } }), current: summary(), key: KEY, ...extra }, ...over });

test('readRestateOffer: 項目と型が完全に一致するときだけ読む（正規化して返す）', () => {
  const offer = readRestateOffer(details());
  assert.deepEqual([offer.workId, offer.versionId, offer.seq, offer.differs, offer.checkFields, offer.key], [WORK, VID, 2, ['printer'], [], KEY]);
  assert.equal(offer.saved.printer.name, '古い設定');
  const all = readRestateOffer(details({ differs: ['shape', 'printer', 'check'], checkFields: ['triangles', 'level'] }));
  assert.deepEqual(all.differs, ['check', 'printer', 'shape'], '決まった順に並べる');
  assert.deepEqual(all.checkFields, ['level', 'triangles']);
  assert.deepEqual(readRestateOffer(details({ differs: ['shape'] })).differs, ['shape']);
  // 入力は書き換えない・参照を共有しない
  const raw = details();
  const read = readRestateOffer(raw);
  read.saved.dimensions[0] = 1;
  assert.equal(raw.restate.saved.dimensions[0], 100);
});

test('readRestateOffer: 型違い・余分な項目・欠落・空の differs・未知の種類・形の合わない違いは null（案内を出さない）', () => {
  const bad = (extra, over) => assert.equal(readRestateOffer(details(extra, over)), null, JSON.stringify(extra).slice(0, 80));
  for (const v of [null, undefined, 'x', 5, [], {}, { restate: null }, { restate: [] }, { restate: 'x' }]) assert.equal(readRestateOffer(v), null);
  bad({}, { extra: 1 }); // details の余分な項目
  bad({ extra: 1 }); // restate の余分な項目
  for (const key of ['workId', 'versionId', 'seq', 'savedAt', 'differs', 'checkFields', 'saved', 'current', 'key']) {
    const d = details();
    delete d.restate[key];
    assert.equal(readRestateOffer(d), null, `${key} の欠落`);
  }
  bad({ workId: 'x' }); bad({ workId: null }); bad({ versionId: 'x' }); bad({ versionId: 5 });
  bad({ seq: 0 }); bad({ seq: 1.5 }); bad({ seq: '2' }); bad({ seq: -1 }); bad({ seq: Number.MAX_SAFE_INTEGER + 1 });
  bad({ savedAt: 5 }); bad({ savedAt: 'いつか' }); bad({ savedAt: '' });
  bad({ key: 'a'.repeat(63) }); bad({ key: 'A'.repeat(64) }); bad({ key: 'z'.repeat(64) }); bad({ key: 5 }); bad({ key: `${KEY} ` });
  bad({ differs: [] }); bad({ differs: 'printer' }); bad({ differs: ['other'] }); bad({ differs: ['printer', 'printer'] }); bad({ differs: ['printer', 'x'] }); bad({ differs: [5] }); bad({ differs: null });
  bad({ checkFields: ['level'] }, {}); // check が無いのに項目がある
  bad({ differs: ['check'], checkFields: [] }); // check があるのに項目が無い
  bad({ differs: ['check'], checkFields: ['unknown'] }); bad({ differs: ['check'], checkFields: ['level', 'level'] }); bad({ differs: ['check'], checkFields: 'level' });
  bad({ saved: null }); bad({ current: [] }); bad({ saved: summary({ extra: 1 }) });
  bad({ saved: summary({ level: 'bad' }) }); bad({ saved: summary({ dimensions: [1, 2] }) }); bad({ saved: summary({ dimensions: [1, 2, -3] }) }); bad({ saved: summary({ dimensions: [1, 2, '3'] }) }); bad({ saved: summary({ dimensions: [1, 2, Infinity] }) });
  bad({ current: summary({ warnings: 'x' }) }); bad({ current: summary({ warnings: [5] }) }); bad({ current: summary({ unverified: [''] }) }); bad({ current: summary({ unverified: Array.from({ length: 17 }, () => 'a') }) }); bad({ current: summary({ unverified: ['あ'.repeat(201)] }) });
  bad({ current: summary({ selfIntersection: 5 }) }); bad({ current: summary({ selfIntersection: '' }) });
  bad({ current: summary({ printer: null }) }); bad({ current: summary({ printer: { name: 'a', build: [1, 2, 3], extra: 1 } }) }); bad({ current: summary({ printer: { name: '', build: [1, 2, 3] } }) }); bad({ current: summary({ printer: { name: 'あ'.repeat(81), build: [1, 2, 3] } }) }); bad({ current: summary({ printer: { name: 'a', build: [1, 2] } }) });
  const missing = summary(); delete missing.printer; bad({ saved: missing });
});

const WORK_NOW = { id: WORK, name: '猫の置物', seq: 2, token: NOW, headId: VID, versionCount: 2, versions: [] };
const NOW_OK = { level: 'ok', dimensions: [100, 80, 60], unverified: ['自己交差'] };
const rview = (over = {}) => restateView({ offer: readRestateOffer(details()), work: WORK_NOW, token: NOW, now: NOW_OK, confirmed: true, ...over });

test('restateView: 照合が通ったときだけ出す。文は相違の種類・版の番号・「残ります」を言い、違う行だけを示し、ボタンは「いまの確認結果で v{N+1} として保存」とやめる', () => {
  const v = rview();
  assert.equal(v.show, true);
  assert.equal(v.text, 'v2 と同じ形ですが、保存したときのプリンターの設定がいまと違います。v2 は残ります。');
  assert.deepEqual([v.button, v.cancel, v.needsRecheck, v.hint, v.shape, v.others, v.notice], [{ label: 'いまの確認結果で v3 として保存', disabled: false }, { label: 'やめる', disabled: false }, false, null, false, null, null]);
  assert.deepEqual(v.rows, [{ label: 'プリンター', saved: '古い設定（200 × 200 × 200 mm）', now: 'Bambu Lab X2D（256 × 256 × 260 mm）' }], '違う行だけ');
  assert.equal(v.sameText, 'ほかは同じ: 判定・寸法・未検証');
  assert.equal(v.explain, null);
  assert.deepEqual(v.titles, { saved: '保存したとき', now: 'いま' });
  const warn = rview({ offer: readRestateOffer(details({ differs: ['check'], checkFields: ['level', 'unverified'], saved: summary({ level: 'warn', unverified: ['自己交差', 'a'] }) })) });
  assert.deepEqual(warn.rows.map((r) => [r.label, r.saved, r.now]), [['判定', '注意あり', '問題なし'], ['未検証', '自己交差・a', '自己交差']]);
  assert.doesNotMatch(JSON.stringify(v), /確定|下書き|token|key/);
});

test('restateView: 種類の言い方と、要約に出さない違いの項目名。形の計算結果を含むときは「同じ形」と言わない', () => {
  const kinds = (differs, checkFields = []) => rview({ offer: readRestateOffer(details({ differs, checkFields })), verified: true }).text;
  assert.equal(kinds(['check'], ['level']), 'v2 と同じ形ですが、保存したときの検査の結果がいまと違います。v2 は残ります。');
  assert.equal(kinds(['printer']), 'v2 と同じ形ですが、保存したときのプリンターの設定がいまと違います。v2 は残ります。');
  assert.equal(kinds(['shape']), 'v2 は同じ加工の版ですが、保存したときの形のデータがいまと違います。v2 は残ります。');
  assert.equal(kinds(['shape', 'check', 'printer'], ['level']), 'v2 は同じ加工の版ですが、保存したときの検査の結果・プリンターの設定・形のデータがいまと違います。v2 は残ります。');
  assert.doesNotMatch(kinds(['shape']), /同じ形/);
  const others = (checkFields) => rview({ offer: readRestateOffer(details({ differs: ['check'], checkFields })) }).others;
  assert.equal(others(['level', 'dimensions', 'unverified']), null, '要約に出す項目は、項目名を足さない');
  assert.equal(others(['triangles', 'vertices', 'volumeMm3', 'meanThicknessMm']), 'ほかにも違う項目: 面の数・頂点の数・体積・平均の肉厚');
  assert.equal(others(['level', 'warnings', 'selfIntersection']), 'ほかにも違う項目: 注意の項目・自己交差の検査');
  // 形の計算結果だけ違い、要約が全部同じ: 矛盾して読めないよう説明を出す（違う行は無い）
  const shapeOnly = rview({ offer: readRestateOffer(details({ differs: ['shape'], saved: summary() })) });
  assert.deepEqual([shapeOnly.rows, shapeOnly.sameText, shapeOnly.explain], [[], null, null]);
  assert.equal(shapeOnly.text, 'v2 は同じ加工の版です。数値は同じですが、形のデータが保存したときと一致しません。v2 は残ります。', '案内の文と説明を 1 文にまとめる');
  assert.match(rview({ offer: readRestateOffer(details({ differs: ['check'], checkFields: ['triangles'], saved: summary() })) }).text, /^v2 と同じ形ですが/, '項目名で言える違いなら、説明は足さない');
});

test('restateView: 形の違いを含む・restate_stale で置き換わった案内は、確かめ直す（verified）までボタンを無効にして理由を言い、案内の中の「もう一度確かめる」を求める', () => {
  const offer = readRestateOffer(details({ differs: ['shape'] }));
  const locked = rview({ offer });
  assert.deepEqual([locked.show, locked.shape, locked.button.disabled, locked.needsRecheck, locked.hint, locked.recheck], [true, true, true, true, RESTATE_TEXT.shapeFirst, { label: 'もう一度確かめる', show: true }]);
  assert.equal(RESTATE_TEXT.shapeFirst, '先に「もう一度確かめる」で、いまの形を表示し直してください。');
  const open = rview({ offer, verified: true });
  assert.deepEqual([open.button.disabled, open.needsRecheck, open.hint, open.recheck.show], [false, false, 'いまの形を表示し直しました。v3 として保存できます。', false], '確かめ直した後は、案内の中にも確認の文を出す');
  // 形の違いが無くても、restate_stale で置き換わった案内は同じ（違いの種類に関係なく、確かめ直しが済むまで無効）
  const stale = rview({ requireRecheck: true, notice: '確認結果が変わりました。' });
  assert.deepEqual([stale.button.disabled, stale.needsRecheck, stale.hint, stale.recheck.show, stale.notice], [true, true, '確認結果が変わったため保存していません。「もう一度確かめる」を押してから保存できます。', true, '確認結果が変わりました。']);
  assert.equal(rview({ offer, requireRecheck: true }).hint, '確認結果が変わったため保存していません。先に「もう一度確かめる」で、いまの形を表示し直してください。', '形の違いがあるときは、形を表示し直す旨も言う');
  assert.equal(rview({ requireRecheck: true, verified: true }).button.disabled, false);
  assert.equal(rview({ requireRecheck: true, verified: true }).hint, 'いまの確認結果を読み直しました。v3 として保存できます。', '形の違いが無い（プリンターなどだけ）ときは「形を表示し直した」と言わない');
  assert.equal(RESTATE_TEXT.verified(3), 'いまの形を表示し直しました。v3 として保存できます。');
  // 形の違いも restate_stale も無ければ、最初から有効
  assert.deepEqual([rview().button.disabled, rview().needsRecheck], [false, false]);
});

test('restateView: 送信中はボタンもやめるも無効（二重に押せない）。「保存しています…」を言い、確かめ直しは求めない', () => {
  const sending = rview({ sending: true });
  assert.deepEqual([sending.show, sending.button.disabled, sending.cancel.disabled, sending.needsRecheck, sending.hint, sending.recheck.show], [true, true, true, false, '保存しています…', false]);
  const shape = rview({ offer: readRestateOffer(details({ differs: ['shape'] })), sending: true, verified: true });
  assert.deepEqual([shape.button.disabled, shape.hint], [true, '保存しています…']);
});

test('restateView: 照合が 1 つでも外れたら出さない（作品・seq・版の id・token・確定・表示・書き出せるか・読めていない案内・画面の確認結果との食い違い）', () => {
  const OTHER = '99999999-9999-4999-8999-999999999999';
  const cases = [
    ['作品が違う', { work: { ...WORK_NOW, id: OTHER } }],
    ['seq が違う（版が進んだ）', { work: { ...WORK_NOW, seq: 3 } }],
    ['seq が違う（古い）', { work: { ...WORK_NOW, seq: 1 } }],
    ['版の id が違う', { work: { ...WORK_NOW, headId: OTHER } }],
    ['版の id が分からない', { work: { ...WORK_NOW, headId: null } }],
    ['版の id が無い', { work: { id: WORK, seq: 2, token: NOW } }],
    ['いまの token が最新の版と違う', { token: PAST }],
    ['最新の版の token が違う', { work: { ...WORK_NOW, token: PAST } }],
    ['token が読めない', { token: null }],
    ['token が 16 進でない', { token: 'zz', work: { ...WORK_NOW, token: 'zz' } }],
    ['確定していない', { confirmed: false }],
    ['確定の指定が真偽値でない', { confirmed: 'yes' }],
    ['表示が古い', { stale: true }],
    ['書き出せない', { exportable: false }],
    ['作品が無い', { work: null }],
    ['作品が未解決', { work: undefined }],
    ['案内が読めていない', { offer: null }],
    ['案内が読めていない（生の details）', { offer: details() }],
    ['画面の確認結果が無い', { now: null }],
    ['画面の判定が違う', { now: { ...NOW_OK, level: 'warn' } }],
    ['画面の寸法が違う', { now: { ...NOW_OK, dimensions: [100, 80, 61] } }],
    ['画面の寸法が読めない', { now: { ...NOW_OK, dimensions: null } }],
    ['画面の未検証が違う（増えた）', { now: { ...NOW_OK, unverified: ['自己交差', 'b'] } }],
    ['画面の未検証が違う（減った）', { now: { ...NOW_OK, unverified: [] } }],
    ['画面の未検証の順が違う', { offer: readRestateOffer(details({ current: summary({ unverified: ['a', 'b'] }) })), now: { ...NOW_OK, unverified: ['b', 'a'] } }],
  ];
  for (const [label, over] of cases) assert.deepEqual(rview(over), { show: false }, label);
  assert.equal(rview().show, true);
});

test('staleNotice: restate_stale で案内が置き換わったとき、何が変わったかを言う（変わった項目・次の操作）', () => {
  const prev = readRestateOffer(details());
  const next = readRestateOffer(details({ saved: summary({ printer: { name: '別の設定', build: [150, 150, 150] } }), current: summary({ printer: { name: '新しい設定', build: [256, 256, 260] } }) }));
  assert.equal(staleNotice(prev, next), '確認結果が変わりました（変わった項目: プリンター）。');
  assert.equal(staleNotice(prev, next, true), '確認結果が変わりました（変わった項目: プリンター）。内容を確かめてから保存してください。', '確かめ直した後は、ボタンの無い指示を残さない');
  const lvl = readRestateOffer(details({ current: summary({ level: 'warn', unverified: [] }) }));
  // 保存した版の側（saved）が変わった場合も、その行を言う
  const savedChanged = readRestateOffer(details({ saved: summary({ printer: { name: '別の設定', build: [150, 150, 150] } }) }));
  assert.match(staleNotice(prev, savedChanged), /変わった項目: プリンター）/);
  assert.match(staleNotice(prev, lvl), /変わった項目: 判定・未検証）/);
  assert.equal(staleNotice(null, next), '確認結果が変わりました。', '前の案内が無ければ項目は言わない');
});

test('restateSavedText: 201 は「v{N+1} として保存しました（v{N} は残っています）」、200 は「すでに v{n} として保存されています」。作品・seq が合わなければ null（保存したとは言わない）', () => {
  const offer = readRestateOffer(details());
  const saved = (over = {}) => ({ workId: WORK, name: '猫の置物', seq: 3, token: NOW, assetId: ASSET, versionCount: 3, created: true, ...over });
  assert.equal(restateSavedText(offer, saved()), 'v3 として保存しました（v2 は残っています）。');
  assert.equal(restateSavedText(offer, saved({ created: false })), 'すでに v3 として保存されています。');
  for (const over of [{ seq: 2 }, { seq: 4 }, { seq: 1 }, { workId: '99999999-9999-4999-8999-999999999999' }]) { assert.equal(restateSavedText(offer, saved(over)), null, JSON.stringify(over)); assert.equal(restateSavedText(offer, saved({ ...over, created: false })), null); }
  assert.equal(restateSavedText(null, saved()), null);
  assert.equal(restateSavedText(offer, null), null);
});

test('restateReread: 通信断のあとは、token ではなく最新の版の seq と id だけで事実を言う（N と N+1 は同じ token）', () => {
  const offer = readRestateOffer(details());
  const NEW = '44444444-4444-4444-8444-444444444444';
  const v3 = { seq: 3, broken: false, token: NOW, content: summary() }; // この再保存が積むはずの中身（offer.current）と同じ
  const w0 = (over = {}) => ({ id: WORK, seq: 2, token: NOW, headId: VID, ...over });
  const w = (over = {}) => (over.seq === 3 && !('versions' in over) ? w0({ versions: [v3], ...over }) : w0(over));
  assert.deepEqual(restateReread({ offer, work: w() }), { kind: 'unchanged', text: 'v2 のままです。もう一度押せます。' });
  assert.deepEqual(restateReread({ offer, work: w(), cut: true }), { kind: 'unchanged', text: 'いまのところ v2 のままです（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。' });
  // 同じ token で、要約（v3 の中身）が offer.current と完全に一致していても、読み直しだけでは「成立」「added」にしない（形の指紋など、要約に出ない項目は比べられない）
  const same = restateReread({ offer, work: w({ seq: 3, headId: NEW }), token: NOW });
  assert.equal(same.kind, 'unverified');
  assert.equal(same.text, '作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。v2 は残っています。');
  assert.doesNotMatch(same.text, /保存されていました|保存しました|作品には v3 があります/);
  // token が違う v3 は、別の保存が入った（自分の版ではない）。token を渡さないときも「成立した」とは言わない
  const foreign = restateReread({ offer, work: w({ seq: 3, headId: NEW, token: 'f'.repeat(64) }), token: NOW });
  assert.equal(foreign.kind, 'foreign');
  assert.doesNotMatch(foreign.text, /保存されていました|保存しました|作品には v3 があります/);
  assert.equal(restateReread({ offer, work: w({ seq: 3, headId: NEW }) }).kind, 'other', 'token を渡さなければ unverified にしない（other）');
  // 同じ token なら、中身が違う・照合できない v3（別の端末が積んだ版かもしれない）も、同じく確かめられていないと言う
  const other = summary({ printer: { name: '別の端末の設定', build: [150, 150, 150] } });
  for (const versions of [[{ ...v3, content: other }], [{ ...v3, content: null }], [{ seq: 3, broken: true }], [], null]) {
    const r = restateReread({ offer, work: w({ seq: 3, headId: NEW, versions }), token: NOW });
    assert.equal(r.kind, 'unverified', JSON.stringify(versions));
    assert.equal(r.text, '作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。v2 は残っています。');
    assert.doesNotMatch(r.text, /保存されていました|保存しました|作品には v3 があります/);
  }
  // 違いが形のデータ（shape）だけで、要約が保存したときと同じなら、要約では他の保存と区別できない
  const shapeOnly = readRestateOffer(details({ differs: ['shape'], saved: summary() }));
  assert.equal(restateReread({ offer: shapeOnly, work: w({ seq: 3, headId: NEW }), token: NOW }).kind, 'unverified');
  assert.equal(restateReread({ offer, work: w({ seq: 3, headId: VID }), token: NOW }).kind, 'other', 'seq が進んだのに id が同じは、断定しない');
  assert.equal(restateReread({ offer, work: w({ seq: 2, headId: NEW }) }).kind, 'other', 'seq が同じで id が違うは、断定しない');
  assert.equal(restateReread({ offer, work: w({ seq: 5, headId: NEW }) }).text, '作品の最新は v5 です。');
  assert.equal(restateReread({ offer, work: w({ seq: 2, headId: null }) }).kind, 'other');
  assert.equal(restateReread({ offer, work: w({ id: '99999999-9999-4999-8999-999999999999' }) }).kind, 'unknown');
  assert.equal(restateReread({ offer, work: null }).kind, 'unknown');
  assert.deepEqual(restateReread({ offer, work: null, broken: true }), { kind: 'broken', text: BROKEN_HEAD_TEXT });
});

test('api: ApiError は details（既定 null）を持ち、request() は error.details を渡す。genSave は restate を検証して送る', async () => {
  const { api } = await import('../web/js/api.js');
  assert.equal(new ApiError('x', 'y').details, null);
  assert.equal(new ApiError('x', 'y', 409, { a: 1 }).details.a, 1);
  const original = globalThis.fetch;
  const calls = [];
  const reply = (status, body) => async (path, init) => { calls.push([path, JSON.parse(init.body ?? 'null')]); return { ok: status < 400, status, json: async () => body, headers: new Map() }; };
  try {
    globalThis.fetch = reply(409, { error: { code: 'version_mismatch', message: 'm', details: { restate: { x: 1 } } } });
    await assert.rejects(api.genSave(ASSET, { token: NOW, workId: WORK, baseSeq: 1 }), (e) => e.code === 'version_mismatch' && e.status === 409 && e.details.restate.x === 1);
    globalThis.fetch = reply(409, { error: { code: 'conflict', message: 'm' } });
    await assert.rejects(api.genSave(ASSET, { token: NOW, workId: WORK, baseSeq: 1 }), (e) => e.details === null);
    globalThis.fetch = reply(500, { error: { code: 'internal', message: 'm', details: undefined } });
    await assert.rejects(api.genSave(ASSET, { token: NOW, workId: WORK, baseSeq: 1 }), (e) => e.details === null);
    calls.length = 0;
    globalThis.fetch = reply(201, { ok: 1 });
    await api.genSave(ASSET, { token: NOW, workId: WORK, baseSeq: 2, restate: KEY });
    await api.genSave(ASSET, { token: NOW, workId: WORK, baseSeq: 2 });
    assert.deepEqual(calls.map((c) => c[1]), [{ token: NOW, workId: WORK, baseSeq: 2, restate: KEY }, { token: NOW, workId: WORK, baseSeq: 2 }]);
    for (const restate of ['x', 'A'.repeat(64), 5, null, true]) await assert.rejects(api.genSave(ASSET, { token: NOW, workId: WORK, baseSeq: 2, restate }), { code: 'invalid_request' });
    await assert.rejects(api.genSave(ASSET, { token: NOW, workId: null, restate: KEY }), { code: 'invalid_request' }, '新しい作品への再保存は送らない');
    assert.equal(calls.length, 2, '拒否したものは送っていない');
  } finally { globalThis.fetch = original; }
});

test('saveFailure: restate_stale（409）は固定の文。別の status は一般の失敗', () => {
  assert.deepEqual(saveFailure(err('restate_stale', 409)), { kind: 'restate_stale', text: '確かめたあとに状態が変わりました。作品には保存していません。' });
  assert.equal(saveFailure(err('restate_stale', 400)).kind, 'failed');
});

test('壊れた最新の版: 保存先の欄は壊れた版の文だけ（保存のボタンも「もう一度確かめる」も出さない）。作品の名前の行は残す', () => {
  const broken = { broken: true, id: WORK, name: '猫の置物' };
  assert.deepEqual(workContext(broken), { status: 'broken' });
  const r = sv({ work: workContext(broken) });
  assert.deepEqual([r.text, r.button, r.send], [BROKEN_HEAD_TEXT, null, null]);
  assert.deepEqual(saveStanding({ sizing: { ...sizing(), confirmed: true }, work: broken, token: NOW }), { kind: 'other' });
  const note = workNote(broken, NOW);
  assert.deepEqual([note.kind, note.title, note.warning, note.subtitle], ['unknown', '猫の置物', null, '作品: 猫の置物'], '版の番号は言わない');
  assert.equal(workNote({ broken: true, id: WORK, name: null }, NOW), null);
});

test('historyView: 直前の版と token が同じ版に「確認結果を記録し直した版」の札（保存した値からの表示）。違う token・間の欠けた版・壊れた版には付けない', () => {
  const v = (seq, token) => ({ seq, token, broken: false, savedAt: '2026-12-12T10:00:00.000Z', name: 'a', operations: [], provider: 'mock-creative', dimensions: [1, 2, 3] });
  const rows = (versions, seq) => historyView({ seq, versionCount: versions.length, versions }, NOW, 'a').rows.map((r) => [r.seq, r.rewritten]);
  assert.deepEqual(rows([v(3, NOW), v(2, NOW), v(1, PAST)], 3), [[3, true], [2, false], [1, false]], 'v3 は v2 と同じ token');
  assert.deepEqual(rows([v(3, NOW), v(2, PAST), v(1, PAST)], 3), [[3, false], [2, true], [1, false]]);
  assert.deepEqual(rows([v(3, NOW), v(1, NOW)], 3), [[3, false], [1, false]], '直前（seq - 1）が無ければ付けない');
  assert.deepEqual(rows([v(3, NOW), { seq: 2, broken: true }, v(1, NOW)], 3).map(([q, r]) => [q, Boolean(r)]), [[3, false], [2, false], [1, false]]);
});

test('restateView: 長い未検証の事項は先頭と件数だけにする（違いの判定は省く前の値で行う）', () => {
  const long = ['とても長い名前の未検証の事項その一', 'とても長い名前の未検証の事項その二', 'とても長い名前の未検証の事項その三'];
  const v = rview({ offer: readRestateOffer(details({ saved: summary({ unverified: long }), current: summary({ unverified: ['自己交差'] }) })) });
  assert.deepEqual(v.rows.map((r) => [r.label, r.saved, r.now]), [['未検証', 'とても長い名前の未検証の事項その一 ほか 2 件', '自己交差']]);
  // 先頭と件数が同じでも、中身が違えば違う行（省いた表示で同じに見せない）
  const a = ['とても長い名前の未検証の事項その一', 'とても長い名前の未検証の事項その二'];
  const b = ['とても長い名前の未検証の事項その一', 'とても長い名前の未検証の事項その三'];
  const same = rview({ offer: readRestateOffer(details({ saved: summary({ unverified: a }), current: summary({ unverified: b }) })), now: { ...NOW_OK, unverified: b } });
  assert.ok(same.rows.some((r) => r.label === '未検証'));
});

test('saveView / saveStanding: 409 で中身が違うと分かっている間は「同じ形」「保存済み」と言わない。通常の文は変えない', () => {
  const w = workContext(workOf({ token: NOW }));
  assert.equal(sv({ work: w }).text, '作品「猫の置物」の v3 と同じ形です。');
  assert.equal(sv({ work: w, differs: true }).text, '作品「猫の置物」の v3 と同じ加工です（中身は保存したときと違います）。');
  assert.equal(sv({ work: w, differs: true }).button, null);
  assert.equal(sv({ work: w, differs: ['printer'] }).text, '作品「猫の置物」の v3 と同じ形です（保存したときのプリンターの設定はいまと違います）。');
  assert.equal(sv({ work: w, differs: ['shape', 'check'] }).text, '作品「猫の置物」の v3 と同じ加工です（保存したときの検査の結果・形のデータはいまと違います）。');
  assert.equal(sv({ work: w, differs: ['check'] }).text, '作品「猫の置物」の v3 と同じ形です（保存したときの検査の結果はいまと違います）。');
  const base = { sizing: { ...sizing(), confirmed: true }, work: workOf({ token: NOW }), token: NOW };
  assert.deepEqual(saveStanding(base), { kind: 'saved', seq: 3 });
  assert.deepEqual(saveStanding({ ...base, differs: true }), { kind: 'other' });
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

test('restateMarkOutcome: 再保存の印は、基にした版の id が同じで v(N+1) の token が違う（別の保存が先）ときだけ外す。同じ token は要約が一致しても成立にしない（established は返さない）', () => {
  const NEW = '44444444-4444-4444-8444-444444444444';
  const mark = { workId: WORK, seq: 2, versionId: VID, token: NOW, content: summary(), prev: summary({ printer: { name: '古い設定', build: [200, 200, 200] } }) };
  const OTHER = 'f'.repeat(64);
  const ver = (seq, token, extra = {}) => ({ seq, token, broken: false, content: seq === 2 ? mark.prev : mark.content, ...extra });
  const w = (over = {}) => ({ id: WORK, seq: 3, token: NOW, headId: NEW, ids: { 2: VID, 3: NEW }, versions: [ver(3, NOW), ver(2, NOW)], ...over });
  assert.equal(restateMarkOutcome(mark, w()), 'unknown', '同じ token・要約も一致しても、読み直しだけでは成立にしない');
  assert.equal(restateMarkOutcome(mark, w({ token: OTHER, versions: [ver(3, OTHER), ver(2, NOW)] })), 'foreign');
  assert.equal(restateMarkOutcome(mark, w({ seq: 2, headId: VID, ids: { 2: VID }, versions: [ver(2, NOW)] })), 'unknown', 'v2 のまま（同じ token）では外さない');
  // 同じ token でも、別の端末が積んだ内容の違う v3 や、要約では区別できない再保存では外さない（成立と言えない）
  const elsewhere = summary({ printer: { name: '別の端末の設定', build: [150, 150, 150] } });
  assert.equal(restateMarkOutcome(mark, w({ versions: [ver(3, NOW, { content: elsewhere }), ver(2, NOW)] })), 'unknown', '同じ token・中身が違う v3 は成立と言わない');
  assert.equal(restateMarkOutcome(mark, w({ versions: [ver(3, NOW, { content: null }), ver(2, NOW)] })), 'unknown', '中身が読めない v3 は成立と言わない');
  assert.equal(restateMarkOutcome({ ...mark, prev: mark.content }, w()), 'unknown', '要約が変わらない再保存（形のデータだけの違い）は区別できない');
  assert.equal(restateMarkOutcome(mark, w({ ids: { 2: NEW, 3: NEW } })), 'unknown', '基にした版の id が違えば外さない');
  assert.equal(restateMarkOutcome(mark, w({ ids: undefined })), 'unknown');
  // 自分の再保存が v3 を書いたあと、別の版 v4 が足された: 最新ではなく v3 の版の token で照合する
  const NEWER = '55555555-5555-4555-8555-555555555555';
  const later = (v3) => w({ seq: 4, token: OTHER, headId: NEWER, ids: { 2: VID, 3: NEW, 4: NEWER }, versions: [ver(4, OTHER), v3, ver(2, NOW)] });
  assert.equal(restateMarkOutcome(mark, later(ver(3, NOW))), 'lost', 'v4 が足された: 成立にはせず、確かめる手段がなくなった（lost）');
  assert.equal(restateMarkOutcome(mark, later(ver(3, OTHER))), 'foreign', 'v3 が別の token なら成立しない');
  assert.equal(restateMarkOutcome(mark, later({ seq: 3, broken: true })), 'lost', 'v3 が読めなくても、最新が v4 なら確かめる手段はない（成立とは言わない）');
  assert.equal(restateMarkOutcome(mark, w({ seq: 4, token: OTHER, headId: NEWER, ids: { 2: VID, 3: NEW, 4: NEWER }, versions: [ver(4, OTHER), ver(2, NOW)] })), 'lost', '履歴に v3 が無い（100 版を超えて切れた等）: 成立とは言わず、確かめる手段もない');
  assert.equal(restateMarkOutcome(mark, w({ versions: null })), 'unknown', '履歴を読めていなければ決めない');
  assert.equal(restateMarkOutcome(mark, w({ id: '99999999-9999-4999-8999-999999999999' })), 'unknown');
  assert.equal(restateMarkOutcome(null, w()), 'unknown');
});

test('restateMarkOutcome: v(N+1) が読めない・履歴から切れているとき、後の最新の版が同じ token でも外さない（saveOutcome は最新の版の token で saved と言うが、再保存の印はそれで外さない）', () => {
  const NEW = '44444444-4444-4444-8444-444444444444';
  const NEWER = '55555555-5555-4555-8555-555555555555';
  const mark = { workId: WORK, seq: 2, versionId: VID, token: NOW, content: summary(), prev: summary({ printer: { name: '古い設定', build: [200, 200, 200] } }) };
  const ver = (seq, token, extra = {}) => ({ seq, token, broken: false, content: mark.content, ...extra });
  // v4 が最新で、同じ token（別の画面が同じ形に戻して足した）。v3 は壊れている / 履歴に無い
  const base = { id: WORK, seq: 4, token: NOW, headId: NEWER, ids: { 2: VID, 3: NEW, 4: NEWER } };
  const brokenMid = { ...base, versions: [ver(4, NOW), { seq: 3, broken: true }, ver(2, NOW)] };
  const cutMid = { ...base, versions: [ver(4, NOW), ver(2, NOW)] };
  assert.equal(restateMarkOutcome(mark, brokenMid), 'lost', 'v3 が壊れていても、成立にはしない（最新が v4 なので確かめる手段がない）');
  assert.equal(restateMarkOutcome(mark, cutMid), 'lost', '履歴に v3 が無くても、成立にはしない（lost）');
  // 対比: 通常の保存の照合（saveOutcome）は同じ作品を「成立」と言う。2 つが食い違うのはこの場合だけ
  const send = { token: NOW, workId: WORK, baseSeq: 2 };
  assert.equal(saveOutcome(send, brokenMid).kind, 'saved');
  assert.equal(saveOutcome(send, cutMid).kind, 'saved');
  // v3 が読めて同じ token でも成立にしない（成立は保存の応答か明示の確かめる・再送の 200 だけ）。established は返らない
  assert.equal(restateMarkOutcome(mark, { ...base, versions: [ver(4, NOW), ver(3, NOW), ver(2, NOW)] }), 'lost');
});

// ---- 再保存の版かどうか確かめられないとき: 「確かめる」操作（同じ要求の冪等の応答で決める）----

const VNEW = '44444444-4444-4444-8444-444444444444';
const markOf = (over = {}) => ({ workId: WORK, seq: 2, versionId: VID, token: NOW, content: summary(), prev: summary({ printer: { name: '古い設定', build: [200, 200, 200] } }), key: KEY, ...over });
const verWork = (mark, over = {}) => ({ id: WORK, seq: 3, token: NOW, headId: VNEW, ids: { 2: VID, 3: VNEW }, versions: [{ seq: 3, token: NOW, broken: false, content: summary({ printer: { name: '別の端末の設定', build: [150, 150, 150] } }) }, { seq: 2, token: NOW, broken: false, content: mark.prev }], ...over });

test('要約の一致は成立の証拠にしない: 要約の 1 項目だけ違う版も、全項目が同じ版も、restateMarkOutcome は unknown（restateReread は unverified）', () => {
  const mark = markOf();
  const offer = readRestateOffer(details());
  const one = [
    ['level', { level: 'warn' }],
    ['dimensions', { dimensions: [100, 80, 61] }],
    ['warnings', { warnings: ['thin_wall'] }],
    ['unverified', { unverified: ['自己交差', '肉厚'] }],
    ['printer.name', { printer: { name: '別の名前', build: [256, 256, 260] } }],
    ['printer.build', { printer: { name: 'Bambu Lab X2D', build: [256, 256, 261] } }],
    ['selfIntersection', { selfIntersection: 'clear' }],
  ];
  const w = (content) => verWork(mark, { versions: [{ seq: 3, token: NOW, broken: false, content }, { seq: 2, token: NOW, broken: false, content: mark.prev }] });
  for (const [name, content] of [['全項目が同じ', mark.content], ...one.map(([n, d]) => [n, summary(d)])]) {
    assert.equal(restateMarkOutcome(mark, w(content)), 'unknown', `${name}: 成立にしない`);
    assert.equal(restateReread({ offer, work: { ...w(content), headId: VNEW }, token: NOW }).kind, 'unverified', `${name}: unverified`);
  }
  // 印の prev・content が無い・壊れていても、同じ（unknown）
  for (const over of [{ prev: undefined }, { prev: null }, { content: undefined }, { content: [] }]) assert.equal(restateMarkOutcome({ ...mark, ...over }, w(mark.content)), 'unknown', JSON.stringify(over));
  assert.equal(restateMarkOutcome({ workId: WORK, seq: 2, versionId: VID, token: NOW }, w(mark.content)), 'unknown');
  // 別の token だけが決定的な証拠（foreign）
  assert.equal(restateMarkOutcome(mark, verWork(mark, { versions: [{ seq: 3, token: 'f'.repeat(64), broken: false, content: mark.content }, { seq: 2, token: NOW, broken: false, content: mark.prev }] })), 'foreign');
});

test('restateVerifiable: 最新が v(N+1)・同じ token・基にした版が同じなら、要約が一致していても「確かめる」の対象（読み直しでは成立にしない）。foreign・v(N+2) 以降・キーが無い印は対象にしない', () => {
  const mark = markOf();
  assert.equal(restateVerifiable(mark, verWork(mark)), true, '要約が違う v3（別の端末の版かもしれない）');
  const same = verWork(mark, { versions: [{ seq: 3, token: NOW, broken: false, content: mark.content }, { seq: 2, token: NOW, broken: false, content: mark.prev }] });
  assert.equal(restateVerifiable(mark, same), true, '要約が全項目一致でも、成立の証拠にならないので確かめる対象のまま');
  assert.equal(restateVerifiable({ ...mark, prev: mark.content }, same), true, '要約で区別できない（形のデータだけの違い）');
  const OTHER = 'f'.repeat(64);
  assert.equal(restateVerifiable(mark, verWork(mark, { token: OTHER, versions: [{ seq: 3, token: OTHER, broken: false, content: mark.content }, { seq: 2, token: NOW, broken: false, content: mark.prev }] })), false, '別の token（foreign）');
  assert.equal(restateVerifiable(mark, verWork(mark, { seq: 4, headId: '55555555-5555-4555-8555-555555555555', ids: { 2: VID, 3: VNEW, 4: '55555555-5555-4555-8555-555555555555' } })), false, '最新が v(N+2) 以降は、冪等の応答で確かめられない');
  assert.equal(restateVerifiable(mark, verWork(mark, { seq: 2, headId: VID, ids: { 2: VID }, versions: [{ seq: 2, token: NOW, broken: false, content: mark.prev }] })), false, 'v2 のまま');
  for (const key of [undefined, null, 'x', 'A'.repeat(64)]) assert.equal(restateVerifiable({ ...mark, key }, verWork(mark)), false, `key: ${key}`);
  assert.equal(restateVerifiable(null, verWork(mark)), false);
  assert.equal(restateVerifiable(mark, null), false);
});

test('restateVerifySend: 失われた要求と同じ要求（同じ restate キー・baseSeq・workId・token）', () => {
  assert.deepEqual(restateVerifySend(markOf()), { token: NOW, workId: WORK, baseSeq: 2, restate: KEY });
});

test('restateVerifyResult: 200 created:false で作品・資産・token・seq が合えば成立。409 は別の版。通信断・時間切れ・5xx・不正な応答・合わない 2xx は印を残す', () => {
  const mark = markOf();
  const raw = (over = {}, created = false) => ({ work: { id: WORK, name: '猫の置物', versionCount: 3 }, version: { seq: 3, token: NOW, assetId: ASSET, ...over }, created });
  const r = restateVerifyResult(mark, { raw: raw(), assetId: ASSET });
  assert.deepEqual(r, { kind: 'established', text: 'すでに v3 として保存されています。' });
  // 201（サーバーの性質上は起きない）: 新しい版が書かれた事実を言う。「すでに」とは言わない
  assert.deepEqual(restateVerifyResult(mark, { raw: raw({}, true), assetId: ASSET }), { kind: 'created', text: 'v3 として保存しました（v2 は残っています）。' });
  // 409 conflict は原因を区別できない: 読み直し（reread）が無ければ、呼び出し側に読み直しを求める
  const conflict = new ApiError('conflict', 'x', 409);
  assert.deepEqual(restateVerifyResult(mark, { error: conflict }), { kind: 'conflict' });
  // 確かめる操作では、restate_stale / version_mismatch は届かないはず（前提が崩れた印）: 「この再保存の版ではない」とは言わず unsure
  for (const code of ['restate_stale', 'version_mismatch']) assert.deepEqual(restateVerifyResult(mark, { error: new ApiError(code, 'x', 409) }), { kind: 'unsure', text: 'この再保存の版か確かめられませんでした。もう一度押せます。' }, code);
  assert.doesNotMatch(RESTATE_TEXT.foreignNote(3), /保存しました|保存されていません|別の保存が先/);
  // 印を残す
  const unsure = { kind: 'unsure', text: 'この再保存の版か確かめられませんでした。もう一度押せます。' };
  const errors = [new ApiError('offline', 'x'), new ApiError('timeout', 'x'), new ApiError('internal', 'x', 500), new ApiError('bad_gateway', 'x', 502), new ApiError('invalid_response', 'x'), new ApiError('not_found', 'x', 404), new ApiError('asset_broken', 'x', 500), new ApiError('not_confirmed', 'x', 422), new ApiError('conflict', 'x', 500), new Error('boom')];
  for (const error of errors) assert.deepEqual(restateVerifyResult(mark, { error }), unsure, `${error.code}/${error.status}`);
  // 2xx でも、作品・seq・token・資産が合わない・形が違う応答は成立としない
  const bad = [raw({ seq: 2 }), raw({ seq: 4 }), raw({ token: 'f'.repeat(64) }), raw({ assetId: '99999999-9999-4999-8999-999999999999' }), { ...raw(), work: { id: '99999999-9999-4999-8999-999999999999', name: 'x', versionCount: 3 } }, { ...raw(), extra: 1 }, null, {}, 'ok'];
  for (const b of bad) { assert.deepEqual(restateVerifyResult(mark, { raw: b, assetId: ASSET }), unsure, JSON.stringify(b)); assert.deepEqual(restateVerifyResult(mark, { raw: b && typeof b === 'object' ? { ...b, created: true } : b, assetId: ASSET }).kind === 'unsure', true); }
});

test('saveStanding: 再保存の版かどうか確かめていない間は、最新の版と同じ形でも「保存済み」と言わない（unverified。版つき）', () => {
  const base = { sizing: { ...sizing(), confirmed: true }, work: workOf({ token: NOW }), token: NOW };
  assert.deepEqual(saveStanding(base), { kind: 'saved', seq: 3 });
  assert.deepEqual(saveStanding({ ...base, unverified: true }), { kind: 'unverified', seq: 3 });
  assert.deepEqual(saveStanding({ ...base, work: workOf(), unverified: true }), { kind: 'offer' }, '最新の版と違う形では、印があっても保存のボタンが出ている');
});

test('文言: 確かめていない間の文は、保存したとも保存されていないとも言い切らない。設計に戻る通知は「開き直すと読み直します」と約束しない', () => {
  assert.equal(RESTATE_TEXT.verify, 'この再保存の版か確かめる');
  assert.equal(RESTATE_TEXT.unverifiedNote(3), '作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。v2 は残っています。');
  assert.equal(T.leftUnsureRestate, '再保存は、保存できたか分かりません。この形を開くと、確かめる操作ができます。');
  for (const text of [RESTATE_TEXT.unverifiedNote(3), RESTATE_TEXT.foreignNote(3), RESTATE_TEXT.verifyUnsure, RESTATE_TEXT.verifyClosed, T.leftUnsureRestate]) {
    assert.doesNotMatch(text, /保存しました|保存されていません|保存されていました|保存済み|読み直します/, text);
  }
});

test('restateVerifyResult: 409 conflict は、読み直した 3 つ（作品の最新が v(N+1) のまま・その版の id が同じ・資産の token が印のまま）がすべて成り立つときだけ foreign。それ以外は moved。読み直しに失敗したら unsure', () => {
  const mark = markOf();
  const conflict = new ApiError('conflict', 'x', 409);
  const w = (over = {}) => verWork(mark, over);
  const run = (reread) => restateVerifyResult(mark, { error: conflict, assetId: ASSET, reread });
  const foreign = { kind: 'foreign', text: '作品の最新は v3 ですが、この再保存の版かは確かめられませんでした。v3 と同じ加工で、このまま書き出せます。v2 は残っています。', versionId: VNEW };
  assert.deepEqual(run({ work: w(), token: NOW, headId: VNEW }), foreign);
  const moved = { kind: 'moved', text: '作品または形が、別の画面で変わりました。v3 がこの再保存の版かは確かめられません。v2 は残っています。' };
  const V4 = '55555555-5555-4555-8555-555555555555';
  assert.deepEqual(run({ work: w({ seq: 4, headId: V4, ids: { 2: VID, 3: VNEW, 4: V4 } }), token: NOW, headId: VNEW }), moved, '(c) v4 が入っている');
  assert.deepEqual(run({ work: w({ headId: V4 }), token: NOW, headId: VNEW }), moved, '最新は v3 でも、版の id が違う（別の版に替わった）');
  assert.deepEqual(run({ work: w({ seq: 4 }), token: NOW, headId: VNEW }), moved, '版の id が同じでも、番号が v(N+1) でなければ foreign と言わない（二重の守り）');
  assert.deepEqual(run({ work: w(), token: 'f'.repeat(64), headId: VNEW }), moved, '(a)(b) 資産の token が変わった（別の端末が加工を変えた）');
  assert.deepEqual(run({ work: w({ seq: 2, headId: VID, ids: { 2: VID } }), token: NOW, headId: VNEW }), moved, '作品の最新が v2 に戻った');
  assert.deepEqual(run({ work: w({ id: '99999999-9999-4999-8999-999999999999' }), token: NOW, headId: VNEW }), moved, '別の作品');
  assert.deepEqual(run({ work: w(), token: NOW, headId: null }), moved, 'ボタンを出したときの版 id が分からない: 同じ版と言えない');
  assert.deepEqual(run({ work: w(), token: NOW, headId: undefined }), moved);
  // 読み直しに失敗（reread が null・作品が無い）: 印とボタンを残す（unsure）
  for (const reread of [null, {}, { work: null, token: NOW, headId: VNEW }]) assert.equal(run(reread).kind, 'unsure', JSON.stringify(reread));
  // 文言: 事実だけ。保存したとも保存されていないとも言わない
  for (const t of [foreign.text, moved.text]) assert.doesNotMatch(t, /保存しました|保存されていません|保存されていました|保存済み/, t);
  // 2 回目以降の unsure の文
  const again = restateVerifyResult(mark, { error: new ApiError('offline', 'x'), again: true });
  assert.deepEqual(again, { kind: 'unsure', text: 'この再保存の版か確かめられませんでした。通信が戻ってから押してください。閉じても、この形を開けばもう一度確かめられます。' });
});

test('restatePending: 作品の最新がまだ v(N)（同じ版 id・同じ token）で、キーのある印だけが「いまの確認結果で保存」の対象', () => {
  const mark = markOf();
  const w = (over = {}) => ({ id: WORK, seq: 2, token: NOW, headId: VID, ids: { 2: VID }, versions: [], ...over });
  assert.equal(restatePending(mark, w()), true);
  assert.equal(restatePending(mark, verWork(mark)), false, 'v3 がある');
  assert.equal(restatePending(mark, w({ headId: VNEW })), false, '同じ v2 でも版の id が違う');
  assert.equal(restatePending(mark, w({ token: 'f'.repeat(64) })), false, 'token が違う');
  assert.equal(restatePending(mark, w({ id: '99999999-9999-4999-8999-999999999999' })), false);
  for (const key of [undefined, null, 'x', 'A'.repeat(64)]) assert.equal(restatePending({ ...mark, key }, w()), false, `key: ${key}`);
  assert.equal(restatePending(null, w()), false);
  assert.equal(restatePending(mark, null), false);
});

test('restateVerifyResult（再送。作品が v(N) のまま）: 201 は正常（保存した）・200 は「すでに」。409 restate_stale / version_mismatch は stale。409 conflict は moved（foreign にならない）。通信断・5xx は unsure', () => {
  const mark = markOf();
  const raw = (created) => ({ work: { id: WORK, name: '猫の置物', versionCount: 3 }, version: { seq: 3, token: NOW, assetId: ASSET }, created });
  assert.deepEqual(restateVerifyResult(mark, { raw: raw(true), assetId: ASSET, resend: true }), { kind: 'created', text: 'v3 として保存しました（v2 は残っています）。' });
  assert.deepEqual(restateVerifyResult(mark, { raw: raw(false), assetId: ASSET, resend: true }), { kind: 'established', text: 'すでに v3 として保存されています。' });
  for (const code of ['restate_stale', 'version_mismatch']) assert.deepEqual(restateVerifyResult(mark, { error: new ApiError(code, 'x', 409), resend: true }), { kind: 'stale', text: '確認結果が変わったため、同じ内容では保存できません。' }, code);
  const conflict = new ApiError('conflict', 'x', 409);
  assert.deepEqual(restateVerifyResult(mark, { error: conflict, resend: true }), { kind: 'conflict' });
  const w = verWork(mark);
  const moved = restateVerifyResult(mark, { error: conflict, resend: true, reread: { work: w, token: NOW, headId: VNEW } });
  assert.equal(moved.kind, 'moved', '再送では foreign と言えない（ボタンを出したときの v(N+1) の id が無い）');
  assert.doesNotMatch(moved.text, /保存しました|保存されていません|保存済み/);
  const unsure = { kind: 'unsure', text: 'v3 として保存できたか分かりません。通信が戻ってから、もう一度押せます。' };
  for (const error of [new ApiError('offline', 'x'), new ApiError('timeout', 'x'), new ApiError('internal', 'x', 500), new ApiError('bad_gateway', 'x', 502)]) assert.deepEqual(restateVerifyResult(mark, { error, resend: true }), unsure, error.code);
  assert.equal(restateVerifyResult(mark, { raw: raw(true), assetId: '99999999-9999-4999-8999-999999999999', resend: true }).kind, 'unsure');
  assert.equal(restateVerifyResult(mark, { raw: { ...raw(true), work: { id: WORK, name: 'x', versionCount: 3 } }, assetId: ASSET, resend: true }).kind, 'created');
});

test('文言（再保存の「確かめる」「再送」）: 事実だけを言い、操作を約束しすぎない', () => {
  assert.equal(RESTATE_TEXT.pendingParts(3).join(''), '前回の再保存（v3 として保存）は、いまのところ作品に入っていません。v2 は残っています。');
  assert.equal(RESTATE_TEXT.leftNotIn(2), '再保存は、いまのところ作品に入っていません（v2 のまま）。この形を開くと、もう一度再保存できます。');
  assert.equal(RESTATE_TEXT.leftUnread, '再保存は、保存できたか分かりません。この形を開くと、確かめ直せます。');
  assert.equal(RESTATE_TEXT.keepNow('v4 として保存'), 'いまの確認結果で残すには、「v4 として保存」を押してください。');
  assert.equal(RESTATE_TEXT.resendStaleSave('v4 として保存'), '「v4 として保存」からやり直せます。');
  assert.equal(RESTATE_TEXT.leftNone, '再保存は、保存できたか分かりません。');
  assert.equal(RESTATE_TEXT.lost(3), '前回の再保存（v3）が作品に入ったかは、確かめられませんでした。');
  assert.doesNotMatch(RESTATE_TEXT.lost(3), /保存済み|保存されていました|履歴|確かめてください|最新/, '古い最新の版番号を持ち回らない');
  assert.equal(RESTATE_TEXT.verifyHint, '下の「この再保存の版か確かめる」で確かめられます。');
  assert.equal(RESTATE_TEXT.resendStale, '確認結果が変わったため、同じ内容では保存できません。');
  for (const text of [RESTATE_TEXT.leftUnread, RESTATE_TEXT.leftNone, RESTATE_TEXT.leftNotIn(2), RESTATE_TEXT.verifyUnsureAgain, RESTATE_TEXT.movedNote(3), RESTATE_TEXT.movedResend(2), RESTATE_TEXT.resendUnsure(3)]) {
    assert.doesNotMatch(text, /保存しました|保存されていません|保存されていました|保存済み/, text);
  }
  assert.equal(RESTATE_TEXT.resendClosed, '保存している途中で閉じました。保存できたかは分かりません。この形を開くと、確かめ直せます。');
  assert.equal(RESTATE_TEXT.otherSaveAt(3), '作品の v3 は、この再保存の版ではありません（別の保存が入っています）。v2 は残っています。');
  assert.doesNotMatch(RESTATE_TEXT.leftNone, /開くと|できます|せます|られます/, '開いても操作を出せない状態では、操作も確かめられない手段（履歴）も案内しない');
  assert.match(RESTATE_TEXT.movedResendAdvanced(2, 4), /^作品または形が、別の画面で変わりました。/); // 409 の経路は、変わったことだけ言う（処理中の競合も同じ 409 なので、時期は言わない）
  assert.equal(RESTATE_TEXT.resendAdvanced(2, 4), '作品の最新は v4 です。この再保存の版かは確かめられません。v2 は残っています。'); // 通信断の経路は、いつ変わったかを言わない
  // 「確かめる」で foreign と分かった版の欄の文（作品名は出さない）
  const ctx = { status: 'work', id: WORK, name: '猫の置物', seq: 3, token: NOW, versions: [] };
  const sv = saveView({ view: { version: { state: 'confirmed', token: NOW } }, sizing: sizing(), work: ctx, differs: 'foreign' });
  assert.equal(sv.text, '作品の v3 と同じ加工です（v3 に記録された確認結果・プリンターが、いまと同じかは確かめられていません）。');
  assert.equal(sv.button, null);
});

// ---- 再送の 409 と foreign の文（レビュー指摘の回帰）----

test('R4. 再送の 409 conflict: 読み直した作品が v(N) のまま（同じ版 id）のときだけ「行われませんでした」。進んでいれば断定せず、最新の番号と「確かめられません」だけを言う。読み直しに失敗したら unsure', () => {
  const mark = markOf();
  const conflict = new ApiError('conflict', 'x', 409);
  const run = (work) => restateVerifyResult(mark, { error: conflict, assetId: ASSET, resend: true, reread: work === undefined ? undefined : work === null ? null : { work, token: NOW, headId: null } });
  const still = { id: WORK, seq: 2, token: NOW, headId: VID, ids: { 2: VID }, versions: [] };
  assert.deepEqual(run(still), { kind: 'moved', text: '作品または形が、別の画面で変わったため、この再保存は行われませんでした。v2 は残っています。' }, 'v(N) のまま');
  // レビューの再現: 再送が届いて v3 が書かれ、応答が失われた。そのあと別の端末が加工を変えて、もう一度押した（作品は v3 に進んでいる）
  const advanced = run(verWork(mark));
  assert.deepEqual(advanced, { kind: 'moved', text: '作品または形が、別の画面で変わりました。作品の最新は v3 です。この再保存の版かは確かめられません。v2 は残っています。', keepMark: true });
  assert.doesNotMatch(advanced.text, /行われませんでした|入っていません|保存されていません/);
  const V4 = '55555555-5555-4555-8555-555555555555';
  assert.equal(run(verWork(mark, { seq: 4, headId: V4, ids: { 2: VID, 3: VNEW, 4: V4 } })).text, '作品または形が、別の画面で変わりました。作品の最新は v4 です。この再保存の版かは確かめられません。v2 は残っています。');
  assert.match(run({ ...still, headId: VNEW }).text, /確かめられません/, '番号は v2 でも版の id が違う: 「行われませんでした」と言わない');
  assert.doesNotMatch(run({ ...still, headId: VNEW }).text, /行われませんでした/);
  assert.match(run({ ...still, id: '99999999-9999-4999-8999-999999999999' }).text, /確かめられません/, '別の作品');
  assert.equal(run({ ...still, id: '99999999-9999-4999-8999-999999999999' }).keepMark, true);
  for (const bad of [null, {}]) assert.equal(restateVerifyResult(mark, { error: conflict, assetId: ASSET, resend: true, reread: bad }).kind, 'unsure', JSON.stringify(bad));
});

test('R5. foreign の文: 「違います」「同じ内容の版ではありません」「行われませんでした」を、証拠なく言わない。レビューの再現（プリンターが後から変わった v(N+1)）でも事実と逆を言わない', () => {
  const mark = markOf();
  const conflict = new ApiError('conflict', 'x', 409);
  const r = restateVerifyResult(mark, { error: conflict, assetId: ASSET, reread: { work: verWork(mark), token: NOW, headId: VNEW } });
  assert.equal(r.kind, 'foreign');
  const ctx = { status: 'work', id: WORK, name: '猫の置物', seq: 3, token: NOW, versions: [] };
  const sv = saveView({ view: { version: { state: 'confirmed', token: NOW } }, sizing: sizing(), work: ctx, differs: 'foreign' });
  for (const text of [r.text, sv.text]) {
    assert.doesNotMatch(text, /違います|同じ内容の版ではありません|行われませんでした|保存済み|保存しました/, text);
    assert.match(text, /確かめ/, text);
  }
  assert.match(r.text, /この再保存の版かは確かめられませんでした/);
  assert.match(r.text, /v3 と同じ加工で、このまま書き出せます/);
  assert.doesNotMatch(r.text, /同じ形/, '証拠は加工（token）の一致まで。形が同じとは言わない');
  assert.match(sv.text, /同じ加工です（v3 に記録された確認結果・プリンターが、いまと同じかは確かめられていません）/, '理由の説明は欄の文だけ');
  assert.match(r.text, /v2 は残っています/);
  // 先頭行・ドックの系統: 「保存済み」と言わず、同じ形・書き出せる、と言う
  const base = { sizing: { ...sizing(), confirmed: true }, work: ctx, token: NOW };
  assert.deepEqual(saveStanding({ ...base, differs: true, foreign: true }), { kind: 'foreign', seq: 3 });
  assert.deepEqual(saveStanding({ ...base, differs: true }), { kind: 'other' }, '409 で中身が違うと分かった（foreign ではない）ときは従来どおり');
  assert.deepEqual(saveStanding({ ...base }), { kind: 'saved', seq: 3 });
});

test('R6. 再送の通信断のあとの文: 読み直せなかったときは「入っていません」「v(N) のまま」と言わない。通信断の直後の 1 回だけ「通信が途切れました。」を足す', () => {
  const unread = RESTATE_TEXT.resendUnread(3);
  assert.equal(unread, '前回の再保存（v3）が作品に入ったかは、まだ分かりません。v2 は残っています。');
  assert.doesNotMatch(unread, /入っていません|のまま|保存されていません|行われませんでした/);
  assert.equal(RESTATE_TEXT.pendingParts(3).join(''), '前回の再保存（v3 として保存）は、いまのところ作品に入っていません。v2 は残っています。');
  assert.equal(RESTATE_TEXT.pendingParts(3, true).join(''), '通信が途切れました。前回の再保存（v3 として保存）は、いまのところ作品に入っていません。v2 は残っています。');
  assert.equal(RESTATE_TEXT.unverifiedParts(3, true)[0], '通信が途切れました。');
  assert.equal(RESTATE_TEXT.unverifiedParts(3).join(''), RESTATE_TEXT.unverifiedNote(3));
  assert.equal(RESTATE_TEXT.verifyLabel, '再保存の版の確認');
  assert.equal(RESTATE_TEXT.resendLabel, '前回の再保存の送り直し');
});

test('restateVerifyResult: 「確かめる」の 200 でも、応答の版の id がボタンを出したときの v(N+1) の id と違えば成立にしない（二重の守り）。再送・id が無い応答は従来どおり', () => {
  const mark = markOf();
  const SEEN = '44444444-4444-4444-8444-444444444444';
  const OTHER = '55555555-5555-4555-8555-555555555555';
  const raw = (id) => ({ work: { id: WORK, name: '猫の置物', versionCount: 3 }, version: { seq: 3, token: NOW, assetId: ASSET, ...(id ? { id } : {}) }, created: false });
  assert.equal(restateVerifyResult(mark, { raw: raw(SEEN), assetId: ASSET, seenId: SEEN }).kind, 'established');
  assert.equal(restateVerifyResult(mark, { raw: raw(OTHER), assetId: ASSET, seenId: SEEN }).kind, 'unsure', '別の id の版は成立にしない');
  assert.equal(restateVerifyResult(mark, { raw: raw(null), assetId: ASSET, seenId: SEEN }).kind, 'established', '応答に id が無ければ比べない（従来どおり）');
  assert.equal(restateVerifyResult(mark, { raw: raw(OTHER), assetId: ASSET, seenId: null }).kind, 'established', '手元の id が無ければ比べない');
});

test('restateMarkOutcome: 作品の最新が v(N+2) 以降なら lost（印を外して事実を 1 回言う）。v(N+1) が最新のうちは unknown（確かめる）、別の token は foreign のまま。作品や seq が合わなければ unknown', () => {
  const NEW = '44444444-4444-4444-8444-444444444444';
  const NEWER = '55555555-5555-4555-8555-555555555555';
  const mark = markOf();
  const ver = (seq, token) => ({ seq, token, broken: false, content: summary() });
  const w3 = { id: WORK, seq: 3, token: NOW, headId: NEW, ids: { 2: VID, 3: NEW }, versions: [ver(3, NOW), ver(2, NOW)] };
  assert.equal(restateMarkOutcome(mark, w3), 'unknown');
  const w4 = { id: WORK, seq: 4, token: NOW, headId: NEWER, ids: { 2: VID, 3: NEW, 4: NEWER }, versions: [ver(4, NOW), ver(3, NOW), ver(2, NOW)] };
  assert.equal(restateMarkOutcome(mark, w4), 'lost');
  assert.equal(restateMarkOutcome(mark, { ...w4, versions: [ver(4, NOW), ver(3, 'f'.repeat(64)), ver(2, NOW)] }), 'foreign', 'v3 の token が違えば、lost より foreign');
  assert.equal(restateMarkOutcome(mark, { ...w4, id: '99999999-9999-4999-8999-999999999999' }), 'unknown');
  assert.equal(restateMarkOutcome(mark, null), 'unknown');
  assert.equal(restateMarkOutcome(mark, { ...w3, seq: 2 }), 'unknown');
});
