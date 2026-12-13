// 生成したメッシュの一覧の応答の検証（web/js/asset-list.js の readAssetList）。行ごとの不正はその行だけ broken、全体の不正は null。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readAssetList } from '../web/js/asset-list.js';

const ID = '11111111-1111-4111-8111-111111111111';
const row = (extra = {}) => ({ id: ID, name: '猫', mock: true, updatedAt: '2026-12-01T00:00:00.000Z', triangles: 12, ...extra });

test('一覧の検証: 正しい行は項目をそのまま取り出す。mock:false の行は mock:false のまま（画面が押せなくする）', () => {
  const list = readAssetList({ assets: [row(), row({ mock: false })], more: true });
  assert.equal(list.more, true);
  assert.deepEqual(list.rows[0], { id: ID, broken: false, name: '猫', mock: true, updatedAt: '2026-12-01T00:00:00.000Z', triangles: 12 });
  assert.equal(list.rows[1].mock, false);
});

test('一覧の検証: id が UUID でない行・形の違う行は、その行だけ broken（id は null）。ほかの行は残る', () => {
  const list = readAssetList({ assets: [row({ id: 'not-a-uuid' }), row({ id: '../x' }), null, 'x', row({ triangles: -1 }), row({ name: '' }), row({ updatedAt: 'x' }), row()], more: false });
  assert.deepEqual(list.rows.slice(0, 4).map((r) => [r.broken, r.id]), [[true, null], [true, null], [true, null], [true, null]]);
  assert.deepEqual(list.rows.slice(4, 7).map((r) => [r.broken, r.id]), [[true, ID], [true, ID], [true, ID]]);
  assert.equal(list.rows[7].broken, false);
});

test('一覧の検証: broken:true の行は id だけ。応答全体の形が違えば null', () => {
  assert.deepEqual(readAssetList({ assets: [{ id: ID, broken: true }], more: false }).rows, [{ id: ID, broken: true }]);
  for (const bad of [null, [], {}, { assets: {}, more: false }, { assets: [], more: 'no' }, { assets: Array.from({ length: 101 }, () => row()), more: false }]) assert.equal(readAssetList(bad), null);
});
