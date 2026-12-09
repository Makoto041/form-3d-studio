import test from 'node:test';
import assert from 'node:assert/strict';
import { aiStopBlocks, makeAiStop } from '../web/js/ai-stop.js';
import { exportVersion } from '../web/js/deliver.js';

test('AI 停止: 画像つきの要求が予算で拒否されたときは、画像を外した要求を止めない（判定はサーバー）', () => {
  const stop = makeAiStop('budget_exceeded', { month: '2026-12' }, { data: 'x' });
  assert.equal(stop.image, true);
  assert.equal(aiStopBlocks(stop, true), true, '画像つきのままなら止める');
  assert.equal(aiStopBlocks(stop, false), false, '画像を外したら送れる');
});

test('AI 停止: 画像なしで予算に拒否されたら、画像の有無にかかわらず止める。回数上限も従来どおり', () => {
  const textOnly = makeAiStop('budget_exceeded', null, null);
  assert.equal(aiStopBlocks(textOnly, false), true);
  assert.equal(aiStopBlocks(textOnly, true), true);
  const daily = makeAiStop('daily_limit', null, { data: 'x' });
  assert.equal(aiStopBlocks(daily, false), true, '日次の回数上限は要求の中身で変わらない');
  assert.equal(aiStopBlocks(null, true), false);
});

test('書き出しの版: 保存済みで変更なしなら -vN、下書き・変更あり・版なしは -draft', () => {
  assert.deepEqual(exportVersion({ id: 'a', dirty: false, seq: 5 }), { saved: true, seq: 5, suffix: '-v5' });
  assert.equal(exportVersion({ id: 'a', dirty: true, seq: 5 }).suffix, '-draft');
  assert.equal(exportVersion({ id: null, dirty: false, seq: 5 }).suffix, '-draft');
  assert.equal(exportVersion({ id: 'a', dirty: false, seq: null }).saved, false);
});
