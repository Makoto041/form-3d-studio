// 開き直したときの来歴の表示文（provenanceView）。内部の識別子を出さない・不明は不明と言う・費用を 0 や無料と断定しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { provenanceView, resultDetail } from '../web/js/gen.js';

const free = { tier: 'creative', provider: 'mock-creative', mock: true, costUsd: 0 };
const paid = { tier: 'ultra', provider: 'mock-ultra', mock: true, costUsd: 0.4 };

test('無料の模擬: 方式の表示名だけ。費用の行は出さない（生成直後と同じ。無料や $0 とは書かない）', () => {
  assert.deepEqual(provenanceView(free), { method: '自由造形（模擬）', costLine: null });
});

test('有料の模擬: 表示名と、記録された額（見積もりか報告かは言わない）', () => {
  assert.deepEqual(provenanceView(paid), { method: '自由造形（有料・模擬）', costLine: '費用（模擬）: $0.40（請求なし）' });
});

test('費用が欠損・NaN・Infinity・負・文字列・巨大: 「不明」（0 や無料と言わない）', () => {
  for (const costUsd of [undefined, null, NaN, Infinity, -0.4, '0.4', 1e9, {}]) {
    assert.equal(provenanceView({ ...paid, costUsd }).costLine, '費用（模擬）: 不明（請求なし）', String(costUsd));
    assert.equal(provenanceView({ ...free, costUsd }).costLine, '費用（模擬）: 不明（請求なし）', String(costUsd));
  }
  assert.equal(provenanceView({ ...paid, costUsd: 0 }).costLine, '費用（模擬）: 不明（請求なし）', '有料なのに 0 は断定しない');
});

test('provider が未知・層と合わない・模擬でない: 内部の識別子を出さずに「不明」', () => {
  for (const source of [{ ...free, provider: 'secret-x' }, { ...free, provider: '__proto__' }, { tier: 'creative', provider: 'constructor', mock: true, costUsd: 0 }, { tier: 'creative', provider: 'toString', mock: true, costUsd: 0 }, { tier: 'ultra', provider: '__proto__', mock: true, costUsd: 0.4 }, { ...free, provider: 7 }, { ...free, tier: 'ultra' }, { ...paid, tier: 'creative' }, { ...free, mock: false }]) {
    const view = provenanceView(source);
    assert.equal(view.method, '不明');
    assert.doesNotMatch(JSON.stringify(view), /secret-x|mock-|__proto__|constructor|toString/);
  }
});

test('source が無い・オブジェクトでない: 方式も費用も「不明」', () => {
  for (const source of [undefined, null, 'x', 3, [], [free]]) assert.deepEqual(provenanceView(source), { method: '不明', costLine: '費用（模擬）: 不明（請求なし）' });
});

test('詳細: 方式の行と費用の行に入る。メモ・モデル名・ライセンスは出さない', () => {
  const preview = { sized: false, exportable: true, report: { blocking: [], unverified: [] }, counts: { triangles: 12 } };
  const lines = resultDetail({ ...provenanceView({ ...paid, model: 'mock-ultra-v1', license: 'X', prompt: 'p' }), note: null, preview, job: null });
  assert.equal(lines[0], '方式: 自由造形（有料・模擬）');
  assert.ok(lines.includes('費用（模擬）: $0.40（請求なし）'));
  assert.doesNotMatch(lines.join('\n'), /メモ|ライセンス|mock-ultra/);
  assert.ok(!resultDetail({ ...provenanceView(free), note: null, preview, job: null }).some((l) => l.startsWith('費用')));
});

test('mock が true でない source（false / 文字列 / 欠落）は、額が正でも模擬の費用として出さず「不明」', () => {
  for (const mock of [false, 'true', undefined, 1]) {
    const source = { tier: 'ultra', provider: 'mock-ultra', costUsd: 0.4, ...(mock === undefined ? {} : { mock }) };
    assert.deepEqual(provenanceView(source), { method: '不明', costLine: '費用（模擬）: 不明（請求なし）' }, String(mock));
  }
});
