// 作品一覧の「メッシュ」の節の、応答の厳格な読み取り（C-2b）。サーバーから来た値は信用せず、行ごとに検証する。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readMeshWorkList, readMeshWork, rowMeta, workNote, openFailureText, assetFailureText, badDataText, leaveText, LIST_MAX, VERSIONS_MAX, NAME_LIMIT } from '../web/js/mesh-works.js';
import { sizedDimensions } from '../web/js/mesh-ops.js';
import { ApiError } from '../web/js/api-error.js';
import { stageSubtitle } from '../web/js/gen.js';

const ID = '11111111-1111-4111-8111-111111111111';
const ASSET = '22222222-2222-4222-8222-222222222222';
const row = (extra = {}, head = {}) => ({
  id: ID, name: '猫の置物', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', versionCount: 3,
  head: { id: ID, seq: 3, savedAt: '2026-12-02T00:00:00.000Z', assetId: ASSET, token: 'a'.repeat(64), color: '#c0c0c0', material: 'PLA', mock: true, tier: 'creative', provider: 'mock-creative', dimensions: [100, 80, 60], level: 'ok', ...head },
  ...extra,
});
const list = (works, more = false) => ({ works, more });

test('一覧: 正しい行は読める。未知のキーは無視し、結果に持ち込まない', () => {
  const out = readMeshWorkList(list([row({ extra: '<b>x</b>' }, { token: 'zzz', unknown: 1 })]));
  assert.deepEqual(out, { rows: [{ id: ID, broken: false, name: '猫の置物', updatedAt: '2026-12-02T00:00:00.000Z', versionCount: 3, head: { seq: 3, assetId: ASSET, mock: true, dimensions: [100, 80, 60] } }], more: false });
  assert.equal(rowMeta(out.rows[0]).startsWith('最新 v3 ・ 100 × 80 × 60 mm ・ '), true);
});

test('一覧: 応答全体の形が違えば null', () => {
  for (const raw of [null, undefined, 1, 'x', [], {}, { works: {}, more: false }, { works: [], more: 'no' }, { works: [] }, list(Array.from({ length: LIST_MAX + 1 }, () => ({ id: ID, broken: true })))]) assert.equal(readMeshWorkList(raw), null, JSON.stringify(raw)?.slice(0, 40));
  assert.deepEqual(readMeshWorkList(list([])), { rows: [], more: false });
  assert.equal(readMeshWorkList(list(Array.from({ length: LIST_MAX }, () => ({ id: ID, broken: true })))).rows.length, LIST_MAX);
});

test('一覧: 壊れた行はその行だけ broken（ほかの行は読める）。id が UUID でなければ id は null', () => {
  const out = readMeshWorkList(list([{ id: ID, broken: true }, row(), null, 5, { id: '../x', name: 'a' }, { id: 'ABCDEFAB-1111-4111-8111-111111111111', broken: true }]));
  assert.deepEqual(out.rows.map((r) => [r.id, r.broken]), [[ID, true], [ID, false], [null, true], [null, true], [null, true], [null, true]]);
  assert.deepEqual(out.rows[0], { id: ID, broken: true });
});

test('一覧: name が文字列でない・空・長すぎる行は broken', () => {
  for (const name of [undefined, null, 5, {}, ['a'], '', 'あ'.repeat(NAME_LIMIT + 1)]) assert.equal(readMeshWorkList(list([row({ name })])).rows[0].broken, true, String(name));
  assert.equal(readMeshWorkList(list([row({ name: 'あ'.repeat(NAME_LIMIT) })])).rows[0].broken, false);
});

test('一覧: 型・範囲が違う行は broken（head・日付・版の数・寸法・assetId・mock）', () => {
  const bad = [
    row({ head: null }), row({ head: 'x' }), row({ head: [] }), row({ createdAt: 5 }), row({ updatedAt: 'いつか' }), row({ updatedAt: 'x'.repeat(41) }),
    row({ versionCount: 0 }), row({ versionCount: 1.5 }), row({ versionCount: '3' }),
    row({}, { seq: 0 }), row({}, { seq: '3' }), row({}, { assetId: '../../x' }), row({}, { assetId: 5 }), row({}, { mock: 'true' }), row({}, { mock: undefined }),
    row({}, { dimensions: [1, 2] }), row({}, { dimensions: [1, 2, 3, 4] }), row({}, { dimensions: [1, 2, '3'] }), row({}, { dimensions: [1, 2, NaN] }), row({}, { dimensions: [1, 2, -1] }), row({}, { dimensions: [1, 2, Infinity] }), row({}, { dimensions: 'x' }),
  ];
  for (const r of bad) assert.equal(readMeshWorkList(list([r])).rows[0].broken, true, JSON.stringify(r).slice(0, 80));
});

test('一覧: 中身がそろっていても broken: true の行は broken（サーバーの印を信用する）', () => {
  assert.equal(readMeshWorkList(list([row()])).rows[0].broken, false, '印が無ければ読める');
  assert.deepEqual(readMeshWorkList(list([row({ broken: true })])).rows[0], { id: ID, broken: true });
});

test('一覧: 日付として正しくても、41 字以上の文字列は断る（長さの上限）', () => {
  const padded = 'Wed, 02 Dec 2026 00:00:00 GMT (Coordinated Universal Time) '; // 空白だけを足した ISO 形式は Date.parse が断るため、読める長い形を使う
  assert.equal(Number.isNaN(Date.parse(padded)), false, '前提: 日付としては読める');
  assert.equal(padded.length > 40, true);
  assert.equal(readMeshWorkList(list([row({ updatedAt: padded })])).rows[0].broken, true);
  assert.equal(readMeshWorkList(list([row({ createdAt: padded })])).rows[0].broken, true);
});

test('一覧: XSS の文字列は、そのまま文字列として返る（HTML として解釈するのは描画側。textContent だけを使う）', () => {
  const name = '<img src=x onerror=alert(1)>';
  assert.equal(readMeshWorkList(list([row({ name })])).rows[0].name, name);
});

test('一覧: 模擬でない行は読める（押せないのは描画側）', () => {
  assert.equal(readMeshWorkList(list([row({}, { mock: false })])).rows[0].head.mock, false);
});

const T = 'b'.repeat(64);
const work = (extra = {}) => ({
  work: {
    id: ID, name: '猫の置物', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', versionCount: 3,
    versions: [3, 2, 1].map((seq) => ({ id: ID, seq, assetId: ASSET, source: { tier: 'creative', provider: 'mock-creative', mock: true }, token: 'b'.repeat(64) })), ...extra,
  },
});

test('作品 1 件: 最新の版（seq が最大）の assetId と模擬かだけを取り出す。並びは信用しない', () => {
  const other = '33333333-3333-4333-8333-333333333333';
  const raw = work();
  raw.work.versions = [{ id: ID, seq: 1, assetId: ASSET, token: T, source: { mock: true } }, { id: ID, seq: 5, assetId: other, token: T, source: { mock: true } }, { id: ID, seq: 2, assetId: ASSET, token: T, source: { mock: true } }];
  assert.deepEqual(readMeshWork(raw, ID), { id: ID, name: '猫の置物', versionCount: 3, head: { seq: 5, assetId: other, token: T, mock: true } });
});

test('作品 1 件: 別の id・名前が文字列でない・版が 0 件や多すぎ・最新の版が broken・型違いは null', () => {
  assert.equal(readMeshWork(work(), '99999999-9999-4999-8999-999999999999'), null);
  for (const raw of [null, {}, { work: null }, { work: [] }]) assert.equal(readMeshWork(raw, ID), null);
  for (const name of [undefined, 5, '', 'あ'.repeat(NAME_LIMIT + 1)]) assert.equal(readMeshWork(work({ name }), ID), null);
  assert.equal(readMeshWork(work({ versions: [] }), ID), null);
  assert.equal(readMeshWork(work({ versions: {} }), ID), null);
  assert.equal(readMeshWork(work({ versions: Array.from({ length: VERSIONS_MAX + 1 }, (_, i) => ({ id: ID, seq: i + 1, assetId: ASSET, token: T, source: { mock: true } })) }), ID), null);
  assert.equal(readMeshWork(work({ versions: [{ id: ID, seq: 3, broken: true }, { id: ID, seq: 2, assetId: ASSET, token: T, source: { mock: true } }] }), ID), null, '最新の版が読めなければ、古い版では開かない');
  assert.equal(readMeshWork(work({ versions: [{ id: ID, seq: 3, assetId: '../x', token: T, source: { mock: true } }] }), ID), null);
  assert.equal(readMeshWork(work({ versions: [{ id: ID, seq: 3, assetId: ASSET, token: T, source: { mock: 'yes' } }] }), ID), null);
  assert.equal(readMeshWork(work({ versions: [{ id: ID, seq: 3, assetId: ASSET }] }), ID), null);
  assert.equal(readMeshWork(work({ versions: [null] }), ID), null);
  assert.equal(readMeshWork(work({ versionCount: 0 }), ID), null);
});

test('作品 1 件: 中身がそろっていても broken: true の版は開かない', () => {
  const version = { id: ID, seq: 3, assetId: ASSET, token: T, source: { mock: true } };
  assert.notEqual(readMeshWork(work({ versions: [version] }), ID), null, '印が無ければ読める');
  assert.equal(readMeshWork(work({ versions: [{ ...version, broken: true }] }), ID), null);
});

test('作品 1 件: 最新の版の token が無い・64 桁の 16 進でなければ null（資産の状態と比べられない版では開かない）', () => {
  for (const token of [undefined, 5, '', 'abc', 'Z'.repeat(64)]) assert.equal(readMeshWork(work({ versions: [{ id: ID, seq: 1, assetId: ASSET, token, source: { mock: true } }] }), ID), null, String(token));
});

test('作品と資産の関係: token が同じときだけ版の番号を出す。違えば番号を出さず変更を言う。読めない間は名前だけ（fail closed）', () => {
  const w = { name: '猫の置物', seq: 2, token: T };
  assert.deepEqual(workNote(w, T), { kind: 'same', title: '猫の置物 ・ v2', warning: null, subtitle: '作品: 猫の置物 ・ v2' });
  const changed = workNote(w, 'c'.repeat(64));
  assert.equal(changed.kind, 'changed');
  assert.equal(changed.title, '猫の置物');
  assert.equal(changed.warning, 'v2 のあとに、作品に入っていない変更があります。');
  assert.equal(changed.subtitle, '作品: 猫の置物 ・ v2 のあとに、作品に入っていない変更があります。');
  for (const token of [null, undefined, 5]) { const n = workNote(w, token); assert.deepEqual([n.kind, n.title, n.subtitle], ['unknown', '猫の置物', '作品: 猫の置物']); assert.doesNotMatch(n.subtitle + n.title, /v2/); }
  // 過去の保存済みの版と同じ形（戻したあと）: 注意は付けず、「vN と同じ形（最新は vM）」。複数一致なら最も新しい版。壊れた版は使わない
  const P = 'd'.repeat(64);
  const wv = { ...w, versions: [{ seq: 2, token: T }, { seq: 1, token: P }, { seq: 0, token: P }, { seq: 3, broken: true }] };
  const past = workNote(wv, P);
  assert.deepEqual(past, { kind: 'past', title: '猫の置物 ・ v1 と同じ形（最新は v2）', warning: null, subtitle: '作品: 猫の置物 ・ v1 と同じ形（最新は v2）' });
  assert.equal(workNote({ ...wv, versions: [{ seq: 4, token: P }, { seq: 1, token: P }] }, P).title, '猫の置物 ・ v4 と同じ形（最新は v2）');
  assert.equal(workNote({ ...wv, versions: [{ seq: 1, broken: true, token: P }] }, P).kind, 'changed');
  assert.equal(workNote(wv, 'e'.repeat(64)).kind, 'changed', 'どの版とも違えば従来どおり注意');
  assert.equal(workNote(wv, T).kind, 'same', '最新と一致なら従来どおり');
  assert.equal(workNote(wv, null).kind, 'unknown');
  assert.doesNotMatch(JSON.stringify(past), /確定|下書き|token/);
  assert.equal(workNote(null, T), null);
  assert.equal(workNote({ name: 'a', seq: 1 }, T).kind, 'unknown', '作品の版の token が無ければ同じとは言わない');
  assert.match(workNote({ ...w, name: 'あ'.repeat(30) }, T).title, /^あ{20}… ・ v2$/);
  for (const n of [workNote(w, T), changed, workNote(w, null)]) assert.doesNotMatch(JSON.stringify(n), /確定|下書き|token/);
});

test('一覧の寸法は、開いたあとの画面と同じ丸め（sizedDimensions）', () => {
  const parsed = readMeshWorkList(list([row({}, { dimensions: [96.35, 80.04, 60] })])).rows[0];
  assert.match(rowMeta(parsed), new RegExp(`^最新 v3 ・ ${sizedDimensions([96.35, 80.04, 60])} ・ `));
});

test('開けなかった文: 作品名を前置きし、サーバーの文は出さず固定の文にする', () => {
  assert.equal(openFailureText(new ApiError('not_found', 'サーバーの文 <b>', 404), '猫'), '「猫」を開けませんでした。作品が見つかりません。');
  assert.equal(openFailureText(new ApiError('http_error', 'サーバーの文', 500), '猫'), '「猫」を開けませんでした。作品を読み込めませんでした。');
  assert.equal(openFailureText(new ApiError('offline', 'サーバーに接続できません。'), '猫'), '「猫」を開けませんでした。サーバーに接続できません。');
  assert.equal(openFailureText(new ApiError('timeout', 'サーバーの応答がタイムアウトしました。'), '猫'), '「猫」を開けませんでした。サーバーの応答がタイムアウトしました。');
  // 502 のとき offline の code でも、文は固定（サーバー・中継の文を出さない）
  assert.equal(openFailureText(new ApiError('offline', '<b>中継の文</b>', 502), '猫'), '「猫」を開けませんでした。サーバーに接続できません。');
  assert.equal(openFailureText(new ApiError('timeout', '<b>x</b>', 504), '猫'), '「猫」を開けませんでした。サーバーの応答がタイムアウトしました。');
  assert.equal(openFailureText(new Error('x'), 'あ'.repeat(30)), `「${'あ'.repeat(20)}…」を開けませんでした。作品を読み込めませんでした。`);
});

test('副題: 作品の文があれば、指示の無い形ではそれを使う。無ければ従来のまま', () => {
  assert.equal(stageSubtitle('', '猫の置物', '作品: 猫の置物 ・ v3'), '作品: 猫の置物 ・ v3');
  assert.equal(stageSubtitle('', '猫の置物'), '生成したメッシュ: 猫の置物');
  assert.equal(stageSubtitle('猫', '猫', null), '指示: 猫・内容は形に反映されていません');
  // 指示から作った形でも、作品に保存したあと（preferWork）は作品と版を出す。保存していなければ（作品の文が無ければ）指示の副題のまま
  assert.equal(stageSubtitle('猫', '猫', '作品: 猫 ・ v1', true), '作品: 猫 ・ v1');
  assert.equal(stageSubtitle('猫', '猫', '作品: 猫 ・ v1'), '指示: 猫・内容は形に反映されていません', '保存済みと分からなければ、指示の副題のまま');
  assert.equal(stageSubtitle('猫', '猫', null, true), '指示: 猫・内容は形に反映されていません');
});

test('資産を開き直す失敗の文: 端末の側の文だけを使い、サーバーの文は固定の文に置き換える。作品名は短くする', () => {
  assert.equal(assetFailureText({ ok: false, message: 'いま AI を使っています。' }, '猫'), '「猫」を開けませんでした。いま AI を使っています。');
  assert.equal(assetFailureText({ ok: false, message: '<b>サーバーの文</b>', fromServer: true }, '猫'), '「猫」を開けませんでした。作品を読み込めませんでした。');
  assert.equal(assetFailureText({ ok: false, message: 'x', fromServer: true }, 'あ'.repeat(30)), `「${'あ'.repeat(20)}…」を開けませんでした。作品を読み込めませんでした。`);
  for (const result of [{ ok: false, message: '' }, { ok: false }, null, { ok: false, message: 5 }]) assert.equal(assetFailureText(result, '猫'), null, JSON.stringify(result));
  assert.equal(badDataText('あ'.repeat(30)), `「${'あ'.repeat(20)}…」を開けませんでした。作品のデータが想定と違います。`);
});

test('設計に戻るときの文: 作品から開いていなければ従来のまま。同じ版なら戻っただけ。違えば最新の版のあとの変更だけを伝える', () => {
  const w = { name: '猫の置物', seq: 2, token: T };
  assert.equal(leaveText(undefined, T), '設計に戻りました。作品に保存されているかは確かめていません。', '保存先を読めていないときは、保存していないと言い切らない');
  assert.equal(leaveText(null, null), '設計に戻りました。模擬の形は作品に保存していません。');
  assert.equal(leaveText(w, T), '設計に戻りました。');
  assert.equal(leaveText(w, 'c'.repeat(64)), '設計に戻りました。v2 のあとの変更は作品に入っていません。');
  assert.equal(leaveText(w, null), '設計に戻りました。', '確かめていないときは、保存していないとは言わない');
  for (const text of [leaveText(w, T), leaveText(w, 'c'.repeat(64)), leaveText(w, null)]) assert.doesNotMatch(text, /保存していません|確定|下書き|token/);
});
