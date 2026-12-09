import test from 'node:test';
import assert from 'node:assert/strict';
import { safeFileName } from '../web/js/deliver.js';

test('書き出しのファイル名: 長い作品名でも版の印（-v10・-draft）は切れない。名前のほうを短くする', () => {
  for (const length of [57, 58, 59, 60, 80]) {
    const name = 'a'.repeat(length);
    assert.ok(safeFileName(name, 'stl', '-v10').endsWith('-v10.stl'), `v10 / ${length}`);
    assert.ok(safeFileName(name, '3mf', '-draft').endsWith('-draft.3mf'), `draft / ${length}`);
    assert.equal([...safeFileName(name, 'stl', '-v10')].length, 60 + '.stl'.length);
  }
  assert.equal(safeFileName('鉢カバー', 'stl', '-v2'), '鉢カバー-v2.stl');
  assert.equal(safeFileName('鉢カバー', 'glb'), '鉢カバー.glb');
});

test('書き出しのファイル名: 使えない文字を除き、空なら既定の名前。絵文字の途中で切らない', () => {
  assert.equal(safeFileName('a/b:c*?"<>|\\d', 'stl', '-v1'), 'abcd-v1.stl');
  assert.equal(safeFileName('  ', 'stl', '-draft'), 'form-model-draft.stl');
  const emoji = safeFileName('🌱'.repeat(80), 'stl', '-draft');
  assert.ok(emoji.endsWith('-draft.stl'));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(emoji), '孤立したサロゲートが無い');
  assert.equal([...emoji].length, 60 + '.stl'.length);
});
