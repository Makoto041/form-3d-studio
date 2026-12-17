// 作品の版の履歴（C-2c）の、純粋な部分: 応答の読み取り・履歴の表示用の組み立て・版つきのファイル名。
import test from 'node:test';
import assert from 'node:assert/strict';
import { historyView, opsSummary, readMeshVersions } from '../web/js/mesh-works.js';
import { exportFileName, restoreChangedText, restoreConfirmText, restoreFailedText, restoreOutcomeText, restoreRefusedText, restoreUnreadText, restoreUnsureText, versionExportFileName } from '../web/js/mesh-ops.js';

const ID = '11111111-1111-4111-8111-111111111111';
const ASSET = '22222222-2222-4222-8222-222222222222';
const T1 = '1'.repeat(64);
const T2 = '2'.repeat(64);
const T3 = '3'.repeat(64);
const version = (seq, token, extra = {}) => ({
  id: ID, seq, savedAt: `2026-12-${String(seq).padStart(2, '0')}T10:30:00.000Z`, confirmedAt: '2026-12-01T00:00:00.000Z', assetId: ASSET, token, name: '猫の置物', color: '#c0c0c0', material: 'PLA',
  operations: [{ op: 'scale', axis: 'z', to: 100 }], source: { tier: 'creative', provider: 'mock-creative', mock: true }, check: { dimensions: [100, 80, 60], level: 'ok' }, printer: { name: 'X2D', build: [256, 256, 256] }, ...extra,
});
const work = (versions, extra = {}) => ({ work: { id: ID, name: '猫の置物', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z', versionCount: versions.length, versions, ...extra } });

test('版の読み取り: seq の降順にし、操作は画面が知っている形に正規化する', () => {
  const v = readMeshVersions(work([version(1, T1), version(3, T3), version(2, T2, { operations: [{ op: 'orient', up: '+x', extra: 1 }] })]), ID);
  assert.deepEqual(v.map((x) => x.seq), [3, 2, 1]);
  assert.equal(v[0].broken, false);
  assert.deepEqual(v[1].broken, true, '未知のキーを持つ操作の版は選べない（PUT に送らない）');
  assert.deepEqual(v[2].operations, [{ op: 'scale', axis: 'z', to: 100 }]);
  assert.deepEqual(v[2].dimensions, [100, 80, 60]);
});

test('版の読み取り: 壊れた版・模擬でない版・型違い・知らない操作・多すぎる操作は、その版だけ broken（ほかは生かす）。作品の応答が不正なら null', () => {
  const bad = [
    { id: ID, seq: 2, broken: true },
    version(3, T3, { source: { tier: 'creative', provider: 'x', mock: false } }),
    version(4, T3, { operations: [{ op: 'run', code: 'x' }] }),
    version(5, T3, { operations: Array.from({ length: 17 }, () => ({ op: 'orient', up: '+x' })) }),
    version(6, T3, { token: 'abc' }),
    version(7, T3, { name: 5 }),
    version(8, T3, { check: { dimensions: [1, 2] } }),
    version(9, T3, { savedAt: 'x' }),
    version(10, T3, { source: { mock: true, provider: 7 } }),
  ];
  const v = readMeshVersions(work([version(1, T1), ...bad, version(11, T3)]), ID);
  assert.deepEqual(v.map((x) => [x.seq, x.broken]), [[11, false], [10, true], [9, true], [8, true], [7, true], [6, true], [5, true], [4, true], [3, true], [2, true], [1, false]]);
  assert.deepEqual(Object.keys(v[1]).sort(), ['broken', 'seq'], '壊れた版は seq と印だけ（中身は持ち込まない）');
  assert.equal(readMeshVersions(work([version(1, T1), version(1, T2)]), ID), null, 'seq の重複は null');
  assert.equal(readMeshVersions(work([version(1, T1)]), '99999999-9999-4999-8999-999999999999'), null);
  assert.equal(readMeshVersions(work([{ id: ID, seq: 1, broken: true }]), ID), null, '最新の版が読めなければ null（開かない）');
  assert.equal(readMeshVersions(null, ID), null);
});

test('操作の要約: 無ければ元の形のまま / 先頭の操作と「ほか n 件」', () => {
  assert.equal(opsSummary([]), '操作なし（元の形のまま）');
  assert.equal(opsSummary([{ op: 'scale', axis: 'z', to: 100 }]), '大きさ: 高さ（z）を 100 mm に');
  assert.equal(opsSummary([{ op: 'scale', axis: 'z', to: 100 }, { op: 'orient', up: '+x' }, { op: 'orient', up: '+y' }]), '大きさ: 高さ（z）を 100 mm に ほか 2 件');
});

const w = (versions, seq) => ({ id: ID, name: '猫の置物', seq, token: versions[0].token, versionCount: versions.length, versions: readMeshVersions(work(versions), ID) });

test('履歴の表示: いまの token と同じ版は current（戻さない）、最新は head。壊れた行は選べない。XSS 文字列は文字のまま', () => {
  const lists = [version(1, T1), { id: ID, seq: 2, broken: true }, version(3, T2, { name: '<img src=x onerror=alert(1)>' })];
  const h = historyView(w(lists, 3), T2, '<img src=x onerror=alert(1)>');
  assert.equal(h.title, '版の履歴（3 件）');
  assert.equal(h.note, null);
  assert.deepEqual(h.rows.map((r) => [r.seq, r.broken, r.head, r.current ?? null]), [[3, false, true, true], [2, true, false, null], [1, false, false, false]]);
  assert.match(h.rows[2].meta, /100 × 80 × 60 mm/);
  assert.match(h.rows[2].meta, /・ 模擬$/, '模擬のときは内部の識別子（mock-creative）を出さない');
  assert.doesNotMatch(h.rows[2].meta, /mock-creative/);
  assert.match(historyView(w([version(1, T1, { source: { tier: 'creative', provider: 'other-x', mock: true } })], 1), T1, 'x').rows[0].meta, /模擬 ・ other-x$/, '模擬の識別子でない名前は添える');
  assert.deepEqual(h.rows[2].operations, [{ op: 'scale', axis: 'z', to: 100 }]);
  assert.equal(h.rows[1].seq, 2);
  assert.equal(historyView(null, T1, 'x'), null);
  assert.equal(historyView({ ...w([version(1, T1)], 1), versions: null }, T1, 'x'), null);
  assert.equal(historyView({ ...w([version(1, T1)], 1), versions: [] }, T1, 'x'), null);
});

test('履歴の表示: どの版とも一致しないときだけ「いまの形はどの版とも違います。」。一致する版があれば出さない。token が読めなければ出さない', () => {
  const base = w([version(1, T1), version(2, T2)], 2);
  assert.equal(historyView(base, T3, '猫の置物').note, 'いまの形はどの版とも違います。');
  assert.equal(historyView(base, T1, '猫の置物').note, null);
  assert.equal(historyView(base, null, '猫の置物').note, null);
  assert.equal(historyView({ ...base, versionCount: 9 }, T3, '猫の置物').note, '新しい 2 件を表示しています。いまの形はどの版とも違います。');
});

test('版の読み取り: 最新の版と資産（assetId）が違う版は broken（戻す先の資産が別）', () => {
  const OTHER = '99999999-9999-4999-8999-999999999999';
  const v = readMeshVersions(work([version(1, T1, { assetId: OTHER }), version(2, T2), version(3, T3)]), ID);
  assert.deepEqual(v.map((x) => [x.seq, x.broken]), [[3, false], [2, false], [1, true]]);
  assert.deepEqual(Object.keys(v[2]).sort(), ['broken', 'seq']);
  assert.deepEqual(readMeshVersions(work([version(1, T1), version(2, T2, { assetId: undefined }), version(3, T3)]), ID).map((x) => x.broken), [false, true, false].reverse());
});

test('履歴の表示: token が読めない（null）なら、どの版も current にしない。versionCount が多ければ注記', () => {
  const h = historyView({ ...w([version(1, T1)], 1), versionCount: 250 }, null, '猫の置物');
  assert.equal(h.rows[0].current, false);
  assert.equal(h.exportSeq, null);
  assert.equal(h.title, '版の履歴（250 件）');
  assert.equal(h.note, '新しい 1 件を表示しています。');
});

test('版つきの書き出し名: token と名前の両方が一致する版だけ。複数あれば最も新しい版。壊れた版・名前違い・token 違いは null', () => {
  const list = [version(1, T1), version(2, T2), version(3, T1)];
  const base = w(list, 3);
  assert.equal(historyView(base, T1, '猫の置物').exportSeq, 3);
  assert.equal(historyView(base, T2, '猫の置物').exportSeq, 2);
  assert.equal(historyView(base, T3, '猫の置物').exportSeq, null, 'どの版とも違う形には版の名前をつけない');
  assert.equal(historyView(base, T1, '別の名前').exportSeq, null);
  assert.equal(historyView(base, T1, undefined).exportSeq, null);
  assert.equal(historyView(w([{ id: ID, seq: 1, broken: true }, version(2, T2)], 2), T1, '猫の置物').exportSeq, null);
});

test('ファイル名: 版の番号は名前の後ろ・「-mock」の前。長い名前は名前のほうを切り、版の番号は残す', () => {
  assert.equal(versionExportFileName('猫の置物', 3, 'stl'), '猫の置物-v3-mock.stl');
  assert.equal(exportFileName('猫の置物', 'stl'), '猫の置物-mock.stl');
  const long = versionExportFileName('あ'.repeat(300), 12, 'glb');
  assert.ok(long.endsWith('-v12-mock.glb'), long);
  assert.ok(!versionExportFileName('a/b:c', 1, 'stl').match(/[/:]/));
});

test('戻す操作の文言: 確認は消える旨と版の番号を言う。「確定」「下書き」「token」は出さない', () => {
  assert.equal(restoreConfirmText(1), 'いまの加工は作品に保存されていません。v1 の形に戻すと、いまの加工の内容は消えます。');
  assert.equal(restoreFailedText(2), 'v2 の形に戻せませんでした。');
  assert.equal(restoreRefusedText(1), 'v1 の形に戻せませんでした（サーバーが受け付けませんでした）。いまの形と操作の一覧は変わっていません。');
  assert.equal(restoreChangedText, '状態が変わったため、戻していません。');
  assert.equal(restoreUnsureText(2), '「もう一度確かめる」を押すと、v2 の形に戻ったかを確かめます。');
  for (const text of [restoreConfirmText(1), restoreFailedText(1), restoreRefusedText(1), restoreChangedText, restoreUnreadText, restoreUnsureText(1)]) assert.doesNotMatch(text, /確定|下書き|token/i);
});

test('戻す途中の失敗のあと、読み直して分かった結果の文: 通信断・サーバーの失敗とも、戻っていた／戻せなかった（いまの形の版つき）を言い、確かめさせない', () => {
  assert.equal(restoreOutcomeText(1, { cause: 'offline', same: true, current: 1 }), '通信は途切れましたが、v1 の形に戻っていました。');
  assert.equal(restoreOutcomeText(1, { cause: 'offline', same: false, current: 2 }), '通信が途切れました。いまの時点では v1 の形に戻っていません（いまの形は v2 です）。遅れて反映されることがあります。');
  assert.equal(restoreOutcomeText(1, { cause: 'offline', same: false, current: null }), '通信が途切れました。いまの時点では v1 の形に戻っていません（いまの形はどの版とも違います）。遅れて反映されることがあります。');
  assert.equal(restoreOutcomeText(1, { cause: 'server', same: true, current: 1 }), 'サーバーで問題が起きましたが、v1 の形に戻っていました。');
  assert.equal(restoreOutcomeText(3, { cause: 'server', same: false, current: 2 }), 'サーバーで問題が起きたため、v3 の形には戻せませんでした。いまの形は v2 です。');
  assert.equal(restoreOutcomeText(3, { cause: 'server', same: false, current: null }), 'サーバーで問題が起きたため、v3 の形には戻せませんでした。いまの形はどの版とも違います。');
  for (const cause of ['offline', 'server']) for (const same of [true, false]) assert.doesNotMatch(restoreOutcomeText(1, { cause, same, current: 2 }), /確かめて|確定|下書き|token/i);
});

test('readMeshVersions: 版の確認結果とプリンターの要約（content）を読む。読めなければ null で、版そのものは壊れ扱いにしない', () => {
  const ok = version(1, T1);
  ok.check = { level: 'ok', warnings: [], unverified: ['肉厚'], dimensions: [100, 80, 60], selfIntersection: null };
  ok.printer = { name: 'Bambu Lab X2D', build: [256, 256, 260] };
  const noPrinter = version(2, T2);
  noPrinter.check = { ...ok.check };
  delete noPrinter.printer;
  const v = readMeshVersions(work([ok, noPrinter]), ID);
  assert.deepEqual(v.find((x) => x.seq === 1).content, { level: 'ok', dimensions: [100, 80, 60], warnings: [], unverified: ['肉厚'], selfIntersection: null, printer: { name: 'Bambu Lab X2D', build: [256, 256, 260] } });
  const second = v.find((x) => x.seq === 2);
  assert.equal(second.content, null);
  assert.equal(second.broken, false);
});

test('readMeshVersions: content の selfIntersection は check.selfIntersection.status（サーバーの 409 の案内と同じ項目）。null は null。無い・形が違う・知らない status は読めない（null）', () => {
  const base = { level: 'ok', warnings: [], unverified: [], dimensions: [100, 80, 60] };
  const content = (selfIntersection, withKey = true) => {
    const v = version(1, T1);
    v.check = withKey ? { ...base, selfIntersection } : { ...base };
    return readMeshVersions(work([v]), ID)[0].content;
  };
  assert.equal(content({ status: 'clear', tested: 10, degenerate: 0 }).selfIntersection, 'clear');
  assert.equal(content({ status: 'limited', tested: 10, degenerate: 0 }).selfIntersection, 'limited');
  assert.equal(content(null).selfIntersection, null);
  assert.equal(content(undefined, false), null, '項目が無い版は照合に使えない');
  assert.equal(content({ status: 'weird' }), null);
  assert.equal(content('clear'), null);
});
