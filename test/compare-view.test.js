// 参考画像と形の見比べの判定（web/js/compare.js の純粋な関数）。DOM・通信・実画像なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { failureKind, cleanObservations, groupObservations, makeImageResult, designChanged, resolveView, OBSERVATION_LIMITS } from '../web/js/compare.js';

const obs = (feature, value, certainty) => ({ feature, value, certainty });
const spec = { name: 'a', n: 1 };

test('観察の検証: 型・長さ・確度が決まりどおりの項目だけ通し、おかしい項目は捨てる', () => {
  assert.deepEqual(cleanObservations(undefined), []);
  assert.deepEqual(cleanObservations('seen'), []);
  assert.deepEqual(cleanObservations({ length: 1 }), []);
  assert.deepEqual(cleanObservations([obs('形', '丸い', 'seen')]), [obs('形', '丸い', 'seen')]);
  const bad = [
    null, 1, 'x', [], {},
    obs(1, 'v', 'seen'), obs('f', 2, 'seen'), obs('f', 'v', 'sure'), obs('f', 'v', undefined),
    obs('', 'v', 'seen'), obs('f', '  ', 'seen'),
    obs('f'.repeat(OBSERVATION_LIMITS.feature + 1), 'v', 'seen'), obs('f', 'v'.repeat(OBSERVATION_LIMITS.value + 1), 'seen'),
  ];
  assert.deepEqual(cleanObservations(bad), []);
  // 境界: ちょうどの長さは通る。前後の空白は落とす
  const edge = obs('f'.repeat(OBSERVATION_LIMITS.feature), 'v'.repeat(OBSERVATION_LIMITS.value), 'unknown');
  assert.deepEqual(cleanObservations([edge]), [edge]);
  assert.deepEqual(cleanObservations([obs(' 色 ', ' 白 ', 'inferred')]), [obs('色', '白', 'inferred')]);
  // 良い項目だけが残り、順序を保つ
  assert.deepEqual(cleanObservations([null, obs('a', '1', 'seen'), obs('b', '2', 'bogus'), obs('c', '3', 'unknown')]).map((o) => o.feature), ['a', 'c']);
});

test('観察の件数: 上限を超えた分は捨てる。極端に長い配列でも上限まで', () => {
  const many = Array.from({ length: 1000 }, (_, i) => obs(`f${i}`, 'v', 'seen'));
  const cleaned = cleanObservations(many);
  assert.equal(cleaned.length, OBSERVATION_LIMITS.count);
  assert.equal(cleaned[0].feature, 'f0');
  // 先頭が全部不正でも、後ろの正しい項目を拾う（走査は有限）
  assert.equal(cleanObservations([...Array.from({ length: 10 }, () => null), obs('ok', 'v', 'seen')]).length, 1);
});

test('観察の振り分け: 確度ごとに分け、空の区分は空配列', () => {
  const g = groupObservations(cleanObservations([obs('a', '1', 'unknown'), obs('b', '2', 'seen'), obs('c', '3', 'inferred'), obs('d', '4', 'seen')]));
  assert.deepEqual(Object.keys(g), ['seen', 'inferred', 'unknown']);
  assert.deepEqual(g.seen.map((o) => o.feature), ['b', 'd']);
  assert.deepEqual(g.inferred.map((o) => o.feature), ['c']);
  assert.deepEqual(g.unknown.map((o) => o.feature), ['a']);
  assert.deepEqual(groupObservations([]), { seen: [], inferred: [], unknown: [] });
});

test('応答から結果を作る: 受け取りの記録が無ければ作らない。端末内の応答は解析なし', () => {
  assert.equal(makeImageResult(null), null);
  assert.equal(makeImageResult(undefined), null);
  assert.equal(makeImageResult('x'), null);
  assert.equal(makeImageResult({ received: false, analyzed: true, observations: [] }), null);
  assert.deepEqual(makeImageResult({ received: true, analyzed: false, observations: [] }, { spec }), { analyzed: false, observations: [], spec });
  assert.equal(makeImageResult({ received: true, analyzed: 'yes', observations: [] }).analyzed, false, 'analyzed は true のときだけ解析あり');
  assert.deepEqual(makeImageResult({ received: true, analyzed: true, observations: [obs('a', '1', 'seen'), { bad: 1 }] }).observations, [obs('a', '1', 'seen')]);
  assert.deepEqual(makeImageResult(null, { local: true, spec }), { local: true, analyzed: false, observations: [], spec });
});

test('設計が変わったかの判定: 参照が同じなら変わらず、中身が同じ別の参照も変わらず、中身が違えば変わった', () => {
  assert.equal(designChanged(spec, spec), false);
  assert.equal(designChanged({ ...spec }, spec), false);
  assert.equal(designChanged({ ...spec, n: 2 }, spec), true);
  assert.equal(designChanged(null, spec), false, '比べるものが無ければ注記しない');
  assert.equal(designChanged(spec, null), false);
});

const sent = (over = {}) => ({ role: 'user', text: 't', thumb: 'blob:a', imageResult: { analyzed: false, observations: [], spec, ...over } });

test('状態の決め方: none / unsent / unanalyzed / analyzed / failed / offline-local', () => {
  assert.equal(resolveView([], null).state, 'none');
  assert.equal(resolveView([{ role: 'user', text: 'x' }], null).state, 'none', '画像のない会話だけ');
  assert.equal(resolveView([], { url: 'blob:x' }).state, 'unsent');
  assert.equal(resolveView([sent()], null).state, 'unanalyzed');
  assert.equal(resolveView([sent({ analyzed: true, observations: [obs('a', '1', 'seen')] })], null).state, 'analyzed');
  assert.equal(resolveView([sent({ local: true })], null).state, 'offline-local');
  const failed = { role: 'user', text: 't', thumb: 'blob:f', imageResult: { failed: true } };
  assert.equal(resolveView([failed], { url: 'blob:f' }).state, 'failed');
  assert.equal(resolveView([failed], { url: 'blob:other' }).state, 'unsent', '別の画像を付け直した後は、前の失敗を引き継がない');
  assert.equal(resolveView([failed], null).state, 'none', '画像を外した後（URL は解放済み）は出さない');
});

test('状態の優先順: 添付中の画像が先。指定された送信済みの 1 件はそれより先。解析なしの応答は観察を持たない', () => {
  const old = sent();
  assert.equal(resolveView([old], { url: 'blob:new' }).state, 'unsent');
  assert.equal(resolveView([old], { url: 'blob:new' }, old).state, 'unanalyzed');
  assert.equal(resolveView([old], null, { ...old }).state, 'unanalyzed', '会話に無い指定は無視して最新の送信済みへ');
  const lying = sent({ analyzed: false, observations: [obs('a', '1', 'seen')] });
  assert.deepEqual(resolveView([lying], null).observations, [], '解析なしの応答の観察は出さない');
  const view = resolveView([sent({ analyzed: true, observations: [obs('a', '1', 'seen'), { feature: 1 }] })], null);
  assert.equal(view.url, 'blob:a');
  assert.equal(view.observations.length, 1);
  assert.equal(view.spec, spec);
  assert.equal(resolveView([sent(), sent({ local: true })], null).state, 'offline-local', '最新の送信済みを選ぶ');
});

test('失敗の種類: code から 4 区分。それぞれ別の状態になり、画像の外した後は引き継がない', () => {
  assert.equal(failureKind('budget_exceeded'), 'budget');
  assert.equal(failureKind('daily_limit'), 'daily');
  assert.equal(failureKind('invalid_image'), 'image');
  assert.equal(failureKind('image_too_large'), 'image');
  for (const code of ['internal', 'timeout', 'unknown', undefined, 'ai_error']) assert.equal(failureKind(code), 'other');
  const failed = (code) => ({ role: 'user', text: 't', thumb: 'blob:f', imageResult: { failed: true, code } });
  const att = { url: 'blob:f' };
  assert.equal(resolveView([failed('budget_exceeded')], att).state, 'failed-budget');
  assert.equal(resolveView([failed('daily_limit')], att).state, 'failed-daily');
  assert.equal(resolveView([failed('image_too_large')], att).state, 'failed-image');
  assert.equal(resolveView([failed('internal')], att).state, 'failed');
  assert.equal(resolveView([failed('budget_exceeded')], null).state, 'none');
});

test('送信中・中断: 送信中は「未送信」と言わない。中断した送信も未送信にしない。どちらも送信済みの結果としては扱わない', () => {
  const att = { url: 'blob:s' };
  assert.equal(resolveView([], att, null, true).state, 'sending');
  assert.equal(resolveView([], att, null, false).state, 'unsent');
  const cancelled = { role: 'user', text: 't', thumb: 'blob:s', imageResult: { cancelled: true } };
  assert.equal(resolveView([cancelled], att).state, 'cancelled');
  assert.equal(resolveView([cancelled], null).state, 'none');
  assert.equal(resolveView([cancelled], att, cancelled).state, 'cancelled', '送信済みの結果ではないので、指定されても使わない');
});
