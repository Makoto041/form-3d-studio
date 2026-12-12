// 作品一覧の「メッシュ」の節の、応答の厳格な読み取り（C-2b）。サーバーから来た値は信用せず、行ごとに検証する。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readMeshWorkList, readMeshWork, rowMeta, LIST_MAX, VERSIONS_MAX, NAME_LIMIT } from '../web/js/mesh-works.js';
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

test('一覧: XSS の文字列は、そのまま文字列として返る（HTML として解釈するのは描画側。textContent だけを使う）', () => {
  const name = '<img src=x onerror=alert(1)>';
  assert.equal(readMeshWorkList(list([row({ name })])).rows[0].name, name);
});

test('一覧: 模擬でない行は読める（押せないのは描画側）', () => {
  assert.equal(readMeshWorkList(list([row({}, { mock: false })])).rows[0].head.mock, false);
});

const work = (extra = {}) => ({
  work: {
    id: ID, name: '猫の置物', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', versionCount: 3,
    versions: [3, 2, 1].map((seq) => ({ id: ID, seq, assetId: ASSET, source: { tier: 'creative', provider: 'mock-creative', mock: true }, token: 'b'.repeat(64) })), ...extra,
  },
});

test('作品 1 件: 最新の版（seq が最大）の assetId と模擬かだけを取り出す。並びは信用しない', () => {
  const other = '33333333-3333-4333-8333-333333333333';
  const raw = work();
  raw.work.versions = [{ id: ID, seq: 1, assetId: ASSET, source: { mock: true } }, { id: ID, seq: 5, assetId: other, source: { mock: true } }, { id: ID, seq: 2, assetId: ASSET, source: { mock: true } }];
  assert.deepEqual(readMeshWork(raw, ID), { id: ID, name: '猫の置物', versionCount: 3, head: { seq: 5, assetId: other, mock: true } });
});

test('作品 1 件: 別の id・名前が文字列でない・版が 0 件や多すぎ・最新の版が broken・型違いは null', () => {
  assert.equal(readMeshWork(work(), '99999999-9999-4999-8999-999999999999'), null);
  for (const raw of [null, {}, { work: null }, { work: [] }]) assert.equal(readMeshWork(raw, ID), null);
  for (const name of [undefined, 5, '', 'あ'.repeat(NAME_LIMIT + 1)]) assert.equal(readMeshWork(work({ name }), ID), null);
  assert.equal(readMeshWork(work({ versions: [] }), ID), null);
  assert.equal(readMeshWork(work({ versions: {} }), ID), null);
  assert.equal(readMeshWork(work({ versions: Array.from({ length: VERSIONS_MAX + 1 }, (_, i) => ({ id: ID, seq: i + 1, assetId: ASSET, source: { mock: true } })) }), ID), null);
  assert.equal(readMeshWork(work({ versions: [{ id: ID, seq: 3, broken: true }, { id: ID, seq: 2, assetId: ASSET, source: { mock: true } }] }), ID), null, '最新の版が読めなければ、古い版では開かない');
  assert.equal(readMeshWork(work({ versions: [{ id: ID, seq: 3, assetId: '../x', source: { mock: true } }] }), ID), null);
  assert.equal(readMeshWork(work({ versions: [{ id: ID, seq: 3, assetId: ASSET, source: { mock: 'yes' } }] }), ID), null);
  assert.equal(readMeshWork(work({ versions: [{ id: ID, seq: 3, assetId: ASSET }] }), ID), null);
  assert.equal(readMeshWork(work({ versions: [null] }), ID), null);
  assert.equal(readMeshWork(work({ versionCount: 0 }), ID), null);
});

test('副題: 作品から開いた形は作品名と版を添える（長い名前は省略）。作品が無ければ従来のまま。「確定」「下書き」「token」は使わない', () => {
  assert.equal(stageSubtitle('', '猫の置物', { id: ID, name: '猫の置物', seq: 3 }), '作品: 猫の置物 ・ v3');
  assert.match(stageSubtitle('', 'x', { id: ID, name: 'あ'.repeat(30), seq: 2 }), /^作品: あ{20}… ・ v2$/);
  assert.equal(stageSubtitle('', '猫の置物'), '生成したメッシュ: 猫の置物');
  assert.equal(stageSubtitle('猫', '猫', null), '指示: 猫・内容は形に反映されていません');
  assert.doesNotMatch(stageSubtitle('', 'x', { name: 'n', seq: 1 }), /確定|下書き|token/);
});
