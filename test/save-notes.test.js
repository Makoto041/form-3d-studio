// 保存の結果を言う文の、版の一覧だけから決まる部分（web/js/save-notes.js）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { foreignAfter, newerNote, newerSentence } from '../web/js/save-notes.js';

const v = (seq, id = `id${seq}`) => ({ seq, id });
const work = (...seqs) => ({ versions: seqs.map((n) => v(n)).reverse() }); // 一覧は新しい順

test('newerSentence: 1 件・2〜3 件・4 件以上（連続・連続しない）', () => {
  assert.equal(newerSentence([v(3)]), 'そのあとに v3 が保存されています（別の画面での保存）。');
  assert.equal(newerSentence([v(4), v(3)]), 'そのあとに v3・v4 が保存されています（別の画面での保存）。');
  assert.equal(newerSentence([v(3), v(4), v(5)]), 'そのあとに v3・v4・v5 が保存されています（別の画面での保存）。');
  assert.equal(newerSentence([v(6), v(5), v(4), v(3)]), 'そのあとに v3〜v6 の 4 件が保存されています（別の画面での保存）。');
  assert.equal(newerSentence([v(3), v(4), v(6), v(7)]), 'そのあとに v3 ほか 3 件が保存されています（別の画面での保存）。');
});

test('foreignAfter: 自分の版より後で、この画面の試行ではない版だけ。自分の版が無ければ空', () => {
  const w = work(1, 2, 3, 4, 5);
  assert.deepEqual(foreignAfter(w, 'id2', [{ versionId: 'id2' }, { versionId: 'id4' }]).map((x) => x.seq).sort(), [3, 5]);
  assert.deepEqual(foreignAfter(w, 'id5', []), []);
  assert.deepEqual(foreignAfter(w, 'nope', []), []);
});

test('newerNote: 別の画面の版が確かめられたときだけ「別の画面での保存」。試行の版だけなら、どの画面かを言わない', () => {
  const w = work(1, 2, 3);
  assert.equal(newerNote(w, 'id2', [{ versionId: 'id2' }], v(3)), 'そのあとに v3 が保存されています（別の画面での保存）。');
  const own = newerNote(w, 'id2', [{ versionId: 'id2' }, { versionId: 'id3' }], v(3));
  assert.equal(own, 'そのあとに v3 が保存されています（どの画面での保存かは確かめていません）。');
  assert.doesNotMatch(own, /別の画面/);
});
