// foreign のあとの「いまの確認結果と同じか確かめる」の純粋な部分（送る要求・200 の読み方・文言）。画面の通しは e2e/gen-mesh-restate.test.js の FS1〜FS9、
// サーバーの挙動（200 created:false / 409 version_mismatch / 作品が進んだとき）は test/gen-save-foreign-check.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { leaveNoticeKind, foreignCheckTarget, foreignCheckSend, foreignCheckResult, RESTATE_TEXT } from '../web/js/mesh-works.js';

const WORK = '11111111-1111-4111-8111-111111111111';
const V3 = '33333333-3333-4333-8333-333333333333';
const V4 = '44444444-4444-4444-8444-444444444444';
const ASSET = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'a'.repeat(64);
const F = { workId: WORK, seq: 3, versionId: V3, token: TOKEN };
const raw = (over = {}) => ({
  work: { id: WORK, name: '猫の置物', versionCount: 3 },
  version: { id: V3, seq: 3, assetId: ASSET, token: TOKEN },
  created: false, ...over,
});

test('foreignCheckTarget: foreign の印があり、作品の最新の token がいまの形と同じときだけ対象。token が違う・印が foreign でない・作品が読めないなら null', () => {
  const f = { ...F, foreign: true };
  assert.equal(foreignCheckTarget(f, { token: TOKEN }, TOKEN), f);
  assert.equal(foreignCheckTarget(f, { token: 'b'.repeat(64) }, TOKEN), null, '作品の最新の token ≠ いまの形の token');
  assert.equal(foreignCheckTarget({ ...F }, { token: TOKEN }, TOKEN), null, 'foreign の印でない');
  assert.equal(foreignCheckTarget(null, { token: TOKEN }, TOKEN), null);
  assert.equal(foreignCheckTarget(f, null, TOKEN), null);
  assert.equal(foreignCheckTarget(f, { token: TOKEN }, null), null);
});

test('leaveNoticeKind: 設計に戻る通知は、保存の不確かさ → 保存先を読めていない → 確かめている途中 → 通常、の順に先に言う', () => {
  assert.equal(leaveNoticeKind({ unsure: 'unsure', unread: true, checkingSame: true }), 'unsure');
  assert.equal(leaveNoticeKind({ unsure: 'closed', checkingSame: true }), 'unsure');
  assert.equal(leaveNoticeKind({ unread: true, checkingSame: true }), 'unread');
  assert.equal(leaveNoticeKind({ checkingSame: true }), 'same');
  assert.equal(leaveNoticeKind({}), 'plain');
  assert.equal(leaveNoticeKind(), 'plain');
});

test('foreignCheckSend: 再保存ではない通常の保存（restate なし）。token はいまの形、baseSeq は foreign の版の番号', () => {
  const send = foreignCheckSend(F, 'b'.repeat(64));
  assert.deepEqual(send, { token: 'b'.repeat(64), workId: WORK, baseSeq: 3 });
  assert.equal(Object.hasOwn(send, 'restate'), false);
});

test('foreignCheckResult: 200 created:false で、作品・版の id・番号・token・資産がすべて foreign の版と合うときだけ「同じ」', () => {
  const r = foreignCheckResult(F, raw(), ASSET);
  assert.deepEqual(r, { kind: 'same', text: 'v3 に記録された内容は、いまの確認結果と同じでした。新しい版は作っていません。' });
  assert.equal(foreignCheckResult(F, raw()).kind, 'same', '資産を渡さなくても、ほかの項目で照合する');
});

test('foreignCheckResult: 証拠にならない応答は unsure（別の版についての 200・201・別の作品・別の token・版の id が無い・形が違う）', () => {
  const cases = [
    ['作品が進んでいて、同じ token の v4 についての 200', raw({ version: { id: V4, seq: 4, assetId: ASSET, token: TOKEN }, work: { id: WORK, name: '猫の置物', versionCount: 4 } })],
    ['番号は同じだが id が違う', raw({ version: { id: V4, seq: 3, assetId: ASSET, token: TOKEN } })],
    ['id が無い', raw({ version: { seq: 3, assetId: ASSET, token: TOKEN } })],
    ['201（created:true）', raw({ created: true })],
    ['別の作品', raw({ work: { id: '99999999-9999-4999-8999-999999999999', name: 'x', versionCount: 3 } })],
    ['別の token', raw({ version: { id: V3, seq: 3, assetId: ASSET, token: 'c'.repeat(64) } })],
    ['別の資産', raw({ version: { id: V3, seq: 3, assetId: '55555555-5555-4555-8555-555555555555', token: TOKEN } })],
    ['形が違う', { created: false }],
    ['null', null],
  ];
  for (const [label, body] of cases) assert.deepEqual(foreignCheckResult(F, body, ASSET), { kind: 'unsure' }, label);
  assert.deepEqual(foreignCheckResult(null, raw(), ASSET), { kind: 'unsure' });
});

test('文言: 「この再保存の版だった」「保存しました」と言わない。押すと何が起きるかを言い、証拠のない断定をしない', () => {
  assert.equal(RESTATE_TEXT.sameCheck, 'いまの確認結果と同じか確かめる');
  assert.equal(RESTATE_TEXT.sameCheckHint(3), 'v3 の記録と、いまの確認結果を照らし合わせます。押しただけでは版は増えません。');
  const all = [RESTATE_TEXT.sameFound(3), RESTATE_TEXT.sameMoved(3), RESTATE_TEXT.sameUnsure, RESTATE_TEXT.sameLatest(3, true), RESTATE_TEXT.sameLatest(4, false), RESTATE_TEXT.sameUnread, RESTATE_TEXT.sameClosed, RESTATE_TEXT.sameLeft];
  for (const text of all) assert.doesNotMatch(text, /保存しました|保存されていません|別の保存が先|この再保存の版(でした|です)/, text);
  assert.doesNotMatch(RESTATE_TEXT.sameMoved(3), /同じでした|違います/);
  assert.doesNotMatch(RESTATE_TEXT.sameUnsure, /違い/);
  assert.equal(RESTATE_TEXT.sameLatest(3, true), '作品の最新は v3 のままです。');
  assert.equal(RESTATE_TEXT.sameLatest(4, false), '作品の最新は v4 です。');
  assert.equal(RESTATE_TEXT.sameLeft, '「いまの確認結果と同じか」の確認は途中でした。結果は分かりません。この形を開くと、作品の状態を確かめられます。');
  assert.match(RESTATE_TEXT.sameLeft, /この形を開くと、作品の状態を確かめられます。$/);
  assert.doesNotMatch(RESTATE_TEXT.sameLeft, /ボタン|押/, '出る操作は約束しない');
});
