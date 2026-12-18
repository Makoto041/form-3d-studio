// 承認済みで未受信の実行を覚える保存内容の検証（web/js/gen-approval-store.js）。保存された内容は不信入力として扱う。
import test from 'node:test';
import assert from 'node:assert/strict';
import { NO_STORE_TEXT, PENDING_KEY, clearPending, loadPending, parsePending, pendingStorage, savePending, serializePending } from '../web/js/gen-approval-store.js';
import { paidFailureView } from '../web/js/gen.js';

const QID = `qt_${'A'.repeat(43)}`;
const flow = () => ({ prompt: '猫の置物を作って', providerId: 'mock-ultra', key: 'g-0123456789abcdef', quote: { id: QID, providerId: 'mock-ultra', maxUsd: 0.4, label: '自由造形（有料・模擬）', estimatedUsd: 0.4, expiresAt: 'x', ledger: { secret: 1 } }, approved: true });
const memory = () => { const map = new Map(); return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); } }; };

test('保存: 照合に要る項目だけを書く（見積もりの残額・期限などは入れない）。読み戻すと同じ', () => {
  const text = serializePending(flow(), 1_700_000_000_000);
  const raw = JSON.parse(text);
  assert.deepEqual(Object.keys(raw).sort(), ['key', 'prompt', 'providerId', 'quote', 'savedAt', 'v']);
  assert.deepEqual(Object.keys(raw.quote).sort(), ['id', 'label', 'maxUsd', 'providerId']);
  assert.deepEqual(parsePending(text), { prompt: '猫の置物を作って', providerId: 'mock-ultra', key: 'g-0123456789abcdef', quote: { id: QID, providerId: 'mock-ultra', maxUsd: 0.4, label: '自由造形（有料・模擬）' }, savedAt: 1_700_000_000_000 });
});

test('検証: 形・型・範囲が違えば捨てる（未知のキー・別の方式の見積もり・上限額・冪等キーの形・壊れた JSON）', () => {
  const good = JSON.parse(serializePending(flow(), 1));
  const bad = (mutate) => { const copy = structuredClone(good); mutate(copy); return JSON.stringify(copy); };
  const cases = {
    '未知のキー': bad((r) => { r.extra = 1; }),
    '未知のキー_見積もり': bad((r) => { r.quote.extra = 1; }),
    '版違い': bad((r) => { r.v = 2; }),
    '指示が空': bad((r) => { r.prompt = ' '; }),
    '指示が長すぎる': bad((r) => { r.prompt = 'あ'.repeat(5000); }),
    '指示が文字列でない': bad((r) => { r.prompt = 1; }),
    '方式が空': bad((r) => { r.providerId = ''; r.quote.providerId = ''; }),
    '見積もりの方式違い': bad((r) => { r.quote.providerId = 'other'; }),
    '冪等キーが短い': bad((r) => { r.key = 'abc'; }),
    '冪等キーに記号': bad((r) => { r.key = 'g-0123456789abc/../'; }),
    '見積もりのid': bad((r) => { r.quote.id = 'qt_short'; }),
    '上限額が負': bad((r) => { r.quote.maxUsd = -1; }),
    '上限額が 0': bad((r) => { r.quote.maxUsd = 0; }),
    '上限額が文字列': bad((r) => { r.quote.maxUsd = '0.4'; }),
    '上限額が無限': bad((r) => { r.quote.maxUsd = 1e9; }),
    '名前が空': bad((r) => { r.quote.label = ''; }),
    '時刻が小数': bad((r) => { r.savedAt = 1.5; }),
    '見積もりが配列': bad((r) => { r.quote = []; }),
    '配列': '[]',
    'null': 'null',
    '壊れた': '{"v":1,',
  };
  for (const [name, text] of Object.entries(cases)) assert.equal(parsePending(text), null, name);
  assert.equal(parsePending(undefined), null);
  assert.equal(parsePending('x'.repeat(30_000)), null);
  assert.equal(parsePending(JSON.stringify(good)) !== null, true);
});

test('保存・読み出し・消去: 1 件だけ。壊れた内容は読んだときに消す。使えない環境でも例外にならず、保存できなかったと分かる', () => {
  const storage = memory();
  assert.equal(loadPending(storage), null);
  assert.equal(savePending(storage, flow(), 5), true);
  assert.equal(loadPending(storage).key, 'g-0123456789abcdef');
  assert.equal(savePending(storage, { ...flow(), key: 'g-ffffffffffffffff' }, 6), true);
  assert.equal(storage.map.size, 1, '1 件だけ（上書き）');
  assert.equal(loadPending(storage).key, 'g-ffffffffffffffff');
  clearPending(storage);
  assert.equal(loadPending(storage), null);
  storage.setItem(PENDING_KEY, '{"v":1}');
  assert.equal(loadPending(storage), null);
  assert.equal(storage.map.has(PENDING_KEY), false, '壊れた内容は消す');
  assert.equal(savePending(storage, { ...flow(), quote: null }), false, '承認の形でなければ書かない');
  // 取得そのものが例外になる環境（Safari の設定）
  const denied = pendingStorage({ get sessionStorage() { throw new Error('denied'); } });
  assert.equal(savePending(denied, flow()), false);
  assert.equal(loadPending(denied), null);
  assert.doesNotThrow(() => clearPending(denied));
  // 容量超過
  assert.equal(savePending({ setItem() { throw new Error('quota'); } }, flow()), false);
  assert.match(NO_STORE_TEXT, /^この画面を閉じたり再読み込みしたりすると、結果を受け取れないことがあります。$/);
});

test('実行されていない（busy）: 上限額が分かれば、押すと模擬の費用が記録されることを言う。分からなければ今のまま', () => {
  const view = paidFailureView('busy', '', { limitUsd: 0.4 });
  assert.equal(view.text, '実行されていません。同じ承認でもう一度実行できます。\n押すと、$0.40 までの費用が模擬で記録されます。');
  assert.equal(paidFailureView('busy').text, '実行されていません。同じ承認でもう一度実行できます。');
});
