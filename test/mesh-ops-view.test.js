// 大きさ・加工のパネルの判定（web/js/mesh-ops.js の純粋な関数）。サーバーの実際の応答（鍵・外部通信なし）から確かめる。
import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { DRILL_DIAMETER as SHARED_DIAMETER, DRILL_OFFSET as SHARED_OFFSET, FLATTEN_RANGE as SHARED_FLATTEN, HEAVY_OPERATIONS, OPERATIONS_MAX as SHARED_MAX, SIZE_RANGE as SHARED_SIZE, validateOperations } from '../shared/mesh/asset.js';
import { HOLE_EDGES, REPAIR_STEPS } from '../shared/mesh/repair.js';
import { drillHole, flattenBase } from '../shared/mesh/solid.js';
import { loadKernel } from '../shared/kernel.js';
import { ApiError } from '../web/js/api-error.js';
import {
  ADD_KINDS, AXIS_LABEL, BLOCKED_SEE_TEXT, CONFIRMED_KEPT_TEXT, CONFLICT_TEXT, DRILL_DIAMETER, DRILL_OFFSET, FLATTEN_RANGE, HEAVY_MAX, HOLE_EDGES_DEFAULT, KEEP_TEXT, OPERATIONS_MAX, REJECTED_TEXT, SAVE_TEXT, SIZE_RANGE, STALE_TEXT, TASK_TEXT, UPS,
  EXPORT_ABORTED, EXPORT_AGAIN, EXPORT_BAD_ASSET, EXPORT_NOTE, EXPORT_STALE_NEXT, EXPORT_TYPES, addBlockedReason, blockedText, checkModelFile, cleared, dockParts, exportAfterScale, exportBlockedNext, exportBlockedText, exportFailure, exportFileName, exportOffered, stageLabel,
  failureState, issueRows, operationLabel, operationRows, readAssetView, readMmEntry, readSizeEntry, rejectionKind,
  DONE, FLATTEN_MOVED_TEXT, heldText, ORIENT_AFTER_FLATTEN, REJECTION_PHRASES, flattenConfirmText,
  savedNote, sizeText, sizingOf, verdictDiffers, withDrill, withFlatten, withOrient, withRepair, withScale, withoutLast,
} from '../web/js/mesh-ops.js';
import { UNSIZED_TEXT, blockingText, dockStatusParts, readJob, validatePreview } from '../web/js/gen.js';

// 実際の応答: 作って、操作を足して、読む
async function realAsset(operations = null) {
  const app = await startTestApp();
  try {
    const { data: plan } = await app.call('POST', '/api/gen/plan', { prompt: '猫の置物を作って' });
    const { data: made } = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物を作って', providerId: plan.route.decision.providerId, idempotencyKey: 'g-testkey-0001' });
    const id = made.job.assetId;
    const initial = (await app.call('GET', `/api/gen/assets/${id}`)).data;
    const put = async (ops) => (await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: ops }));
    return { app, made, id, initial, put, get: async () => (await app.call('GET', `/api/gen/assets/${id}`)).data };
  } catch (error) { await app.close(); throw error; }
}

test('語彙は shared/mesh/asset.js と同じ（食い違えば、先に気づく）', () => {
  assert.equal(OPERATIONS_MAX, SHARED_MAX);
  assert.deepEqual(SIZE_RANGE, { min: SHARED_SIZE.min, max: SHARED_SIZE.max });
  assert.equal(HEAVY_OPERATIONS.drill, 8);
  // 画面が足せる向き 6 つは、すべてサーバーが受け付ける
  for (const up of UPS) assert.equal(validateOperations([{ op: 'orient', up }]).ok, true, up);
  assert.deepEqual(Object.keys(AXIS_LABEL).sort(), ['longest', 'x', 'y', 'z']);
  assert.deepEqual(REPAIR_STEPS, ['clean', 'debris', 'orient', 'holes']);
  assert.equal(HOLE_EDGES_DEFAULT, HOLE_EDGES.default);
  assert.deepEqual(FLATTEN_RANGE, { min: SHARED_FLATTEN.min, max: SHARED_FLATTEN.max });
  assert.deepEqual(DRILL_DIAMETER, { min: SHARED_DIAMETER.min, max: SHARED_DIAMETER.max });
  assert.deepEqual(DRILL_OFFSET, { min: SHARED_OFFSET.min, max: SHARED_OFFSET.max });
  assert.deepEqual({ ...HEAVY_MAX }, { ...HEAVY_OPERATIONS });
});

test('応答の確認: 実際の GET / PUT の応答を、画面が使う項目だけにして読む。座標・check は拾わない', async () => {
  const t = await realAsset();
  try {
    const view = readAssetView(t.initial, t.id);
    assert.ok(view);
    assert.equal(view.sized, false);
    assert.equal(view.exportable, false);
    assert.deepEqual(view.blocking, ['unsized']);
    assert.deepEqual(view.operations, []);
    assert.deepEqual(view.steps, []);
    assert.equal(view.mock, true);
    assert.deepEqual(Object.keys(view).sort(), ['blocking', 'dimensions', 'exportable', 'id', 'issues', 'level', 'mock', 'name', 'operations', 'repair', 'sized', 'steps', 'unverified', 'updatedAt', 'version']);
    assert.deepEqual(view.version, { state: 'draft', confirmed: null, token: t.initial.asset.version.token }, '生成直後（大きさ未指定）は未確定の下書き。確定版は無い');
    assert.equal(sizeText(sizingOf(view)), '大きさ未指定（単位なし）', '単位が無いので数字を出さない');
    assert.equal(blockedText(sizingOf(view)), '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります', '未指定は、次の操作（入口は出さない）');
    assert.equal(exportOffered(sizingOf(view)), false);
    assert.ok(view.issues.some((issue) => issue.id === 'unsized' && issue.level === 'error'));
    // PUT の応答も同じ形
    const put = await t.put([{ op: 'orient', up: '+x' }, { op: 'scale', axis: 'longest', to: 100 }]);
    assert.equal(put.status, 200);
    const sized = readAssetView(put.data, t.id);
    assert.ok(sized);
    assert.equal(sized.sized, true);
    assert.equal(sized.exportable, true);
    assert.equal(sized.version.state, 'confirmed', '関門を通った一覧は確定版として保存される');
    assert.deepEqual(sized.version.confirmed.operations, sized.operations);
    assert.equal(Math.max(...sized.dimensions), 100, '長辺が 100 mm（サーバーの report.metrics.dimensions）');
    assert.match(sizeText(sizingOf(sized)), /^[\d.]+ × [\d.]+ × [\d.]+ mm$/);
    assert.ok(sizeText(sizingOf(sized)).includes('100'));
    // 一覧の各行: 最初の scale より前は単位なし、後は mm
    const rows = operationRows(sized);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].label, '向き: +x を上にする');
    assert.match(rows[0].before, /（単位なし）$/);
    assert.match(rows[0].after, /（単位なし）$/);
    assert.equal(rows[1].label, '大きさ: 長辺を 100 mm に');
    assert.match(rows[1].before, /（単位なし）$/);
    assert.match(rows[1].after, / mm$/);
    assert.ok(!/mm/.test(rows[0].before + rows[0].after + rows[1].before));
    // 造形範囲の外
    const big = readAssetView((await t.put([{ op: 'scale', axis: 'longest', to: 500 }])).data, t.id);
    assert.equal(big.sized, true);
    assert.equal(big.exportable, false);
    assert.deepEqual(big.blocking, ['build']);
    assert.equal(big.version.state, 'draft', '造形範囲の超過は未確定の下書き');
    assert.deepEqual(big.version.confirmed.operations, sized.operations, '前の確定版は上書きしない');
    assert.ok(big.issues.some((issue) => issue.id === 'build' && issue.level === 'error'));
    assert.deepEqual(issueRows(big).find((row) => /造形範囲/.test(row.text)), { level: 'error', text: big.issues.find((issue) => issue.id === 'build').text }, '造形範囲の超過は「問題」の行に出る');
    assert.deepEqual(dockParts(sizingOf(big)), ['この形は保存・書き出しできません'], '大きさ指定済みでも書き出せない形は、書き出せない旨');
    assert.deepEqual(dockParts(sizingOf(sized), { save: { kind: 'offer' } }), ['作品に保存・STL / GLB の書き出しができます'], '保存のボタンが出る形は、作品に保存できる旨');
    assert.equal(sizingOf(sized).confirmed, true);
    assert.deepEqual(dockParts(sizingOf(sized), { save: { kind: 'saved', seq: 3 } }), ['作品の v3 として保存済み・STL / GLB を書き出せます'], '作品の最新の版と同じ形は、保存済みと版を言う');
    assert.deepEqual(dockParts(sizingOf(sized), { save: { kind: 'other' } }), ['STL / GLB を書き出せます'], '過去の版と同じ形・確認中・確認失敗は、作品に保存できるとは言わない');
    assert.deepEqual(dockParts(sizingOf(sized)), ['STL / GLB を書き出せます'], '保存の欄の状態を渡さなければ（保存の機能が無い版）、書き出しだけ');
    assert.deepEqual(dockParts({ ...sizingOf(sized), confirmed: false }, { save: { kind: 'other' } }), ['STL / GLB を書き出せます'], '確かめていない形は、作品に保存できるとは言わない');
    assert.equal(exportOffered(sizingOf(big)), false);
    assert.equal(exportOffered(sizingOf(sized)), true, '大きさ指定済みで exportable のときだけ入口を出す');
    assert.equal(dockParts(sizingOf(view)), null, '未指定は gen.js の文に任せる');
    assert.deepEqual(dockParts(sizingOf(sized), { stale: true }), ['形の表示を更新できませんでした', 'この形は保存・書き出しできません'], '形を取り直せていないときは、mm も書き出しも出さない');
    assert.deepEqual(dockParts(sizingOf(view), { stale: true }), [STALE_TEXT, SAVE_TEXT]);
    // サーバーの問題の一覧に無い blocking は「問題」として補う
    assert.deepEqual(issueRows({ issues: [], blocking: ['build', 'self_intersection'] }), [{ level: 'error', text: '造形範囲に収まりません' }, { level: 'error', text: '面どうしが交差・接触しています' }]);
    assert.deepEqual(issueRows({ issues: [{ id: 'build', level: 'error', text: 'x' }], blocking: ['build'] }), [{ level: 'error', text: 'x' }], '重複させない');
    // 400 は保存しない
    const bad = await t.put([{ op: 'flatten', depth: 2 }]);
    assert.equal(bad.status, 400);
    assert.equal(readAssetView(bad.data, t.id), null, '誤りの応答は表示用の形ではない');
    assert.equal(failureState(new ApiError('invalid_request', bad.data.error.message, 400)).state, 'rejected');
    assert.equal(failureState(new ApiError('invalid_request', bad.data.error.message, 400)).text, REJECTED_TEXT, 'サーバーの文はそのまま出さない');
    // jobs の応答からは、別の画面での変更を見つける基準（updatedAt）だけを拾う
    const job = readJob(t.made);
    assert.equal(job.updatedAt, t.made.asset.updatedAt);
    assert.equal(readJob({ job: { ...t.made.job }, asset: { updatedAt: 5 } }).updatedAt, null);
  } finally { await t.app.close(); }
});

test('応答の確認: 異常系・境界はすべて null（型違い・欠け・未知の項目・巨大・__proto__・未知の op・矛盾）', async () => {
  const t = await realAsset();
  try {
    const sizedRaw = (await t.put([{ op: 'orient', up: '+z' }, { op: 'scale', axis: 'x', to: 80 }])).data;
    assert.ok(readAssetView(sizedRaw, t.id));
    const mutate = (fn, raw = sizedRaw) => { const copy = structuredClone(raw); fn(copy.asset); return readAssetView(copy, t.id); };
    for (const bad of [null, undefined, 5, 'x', [], {}, { asset: null }, { asset: [] }, { asset: 'x' }, { asset: {} }]) assert.equal(readAssetView(bad, t.id), null, JSON.stringify(bad));
    assert.equal(readAssetView(sizedRaw, '00000000-0000-0000-0000-000000000000'), null, 'id が食い違う');
    assert.equal(readAssetView({ ...sizedRaw, extra: 1 }, t.id), null, '外側の未知のキー');
    assert.equal(mutate((a) => { a.extra = 1; }), null, '未知のキー');
    for (const key of ['id', 'asset', 'steps', 'report', 'updatedAt', 'version']) assert.equal(mutate((a) => { delete a[key]; }), null, `${key} が無い`);
    assert.equal(mutate((a) => { a.updatedAt = 5; }), null);
    assert.equal(mutate((a) => { a.updatedAt = 'いつか'; }), null);
    assert.equal(mutate((a) => { a.updatedAt = 'x'.repeat(41); }), null);
    assert.equal(mutate((a) => { a.asset.source.mock = false; }), null, '模擬でない形は、この画面では開かない');
    assert.equal(mutate((a) => { a.asset.name = 5; }), null);
    assert.equal(mutate((a) => { a.asset.name = 'あ'.repeat(201); }), null);
    assert.equal(mutate((a) => { a.asset.operations = 'x'; }), null);
    assert.equal(mutate((a) => { a.asset.operations = Array.from({ length: 17 }, () => ({ op: 'orient', up: '+z' })); a.steps = []; }), null, '17 件');
    // 操作
    assert.equal(mutate((a) => { a.asset.operations[0] = { op: 'zoom', up: '+z' }; }), null, '未知の op');
    assert.equal(mutate((a) => { a.asset.operations[0] = { op: 'orient', up: '+w' }; }), null);
    assert.equal(mutate((a) => { a.asset.operations[0] = { op: 'orient' }; }), null, '欠け');
    assert.equal(mutate((a) => { a.asset.operations[0] = { op: 'orient', up: '+z', extra: 1 }; }), null);
    assert.equal(mutate((a) => { a.asset.operations[1].to = '80'; }), null, '型違い');
    assert.equal(mutate((a) => { a.asset.operations[1].to = 4.9; }), null);
    assert.equal(mutate((a) => { a.asset.operations[1].to = 1000.1; }), null);
    assert.equal(mutate((a) => { a.asset.operations[1].to = Infinity; }), null);
    assert.equal(mutate((a) => { a.asset.operations[1].to = NaN; }), null);
    assert.equal(mutate((a) => { a.asset.operations[1].axis = 'w'; }), null);
    assert.equal(mutate((a) => { a.asset.operations[0] = JSON.parse('{"op":"orient","up":"+z","__proto__":{"op":"x"}}'); }), null, '__proto__ を持つ操作');
    assert.equal(mutate((a) => { a.asset.operations[0] = null; }), null);
    assert.equal(mutate((a) => { a.asset.operations[0] = []; }), null);
    // steps
    assert.equal(mutate((a) => { a.steps.pop(); }), null, '件数が違う');
    assert.equal(mutate((a) => { a.steps[0].op = 'scale'; }), null, '操作と食い違う');
    assert.equal(mutate((a) => { a.steps[0].before = [1, 2]; }), null);
    assert.equal(mutate((a) => { a.steps[0].after = [1, 2, '3']; }), null);
    assert.equal(mutate((a) => { a.steps[0].after = [1, -2, 3]; }), null);
    assert.equal(mutate((a) => { a.steps[0].after = [1, 2, 1e12]; }), null);
    assert.equal(mutate((a) => { a.steps[0].extra = 1; }), null);
    assert.equal(mutate((a) => { a.steps[0].detail = 'x'; }), null);
    // report
    assert.equal(mutate((a) => { a.report.sized = 'yes'; }), null);
    assert.equal(mutate((a) => { a.report.sized = false; }), null, '大きさの操作があるのに sized でない');
    assert.equal(mutate((a) => { a.report.exportable = false; }), null, '問題が無いのに exportable でない');
    assert.equal(mutate((a) => { a.report.sized = false; a.asset.operations = []; a.steps = []; a.report.blocking = []; a.report.exportable = true; }), null, '大きさ未指定なのに書き出せる（矛盾）');
    assert.equal(mutate((a) => { a.report.sized = false; a.asset.operations = []; a.steps = []; a.report.blocking = ['unsized']; a.report.exportable = true; }), null, '未指定・問題あり・exportable');
    assert.equal(mutate((a) => { a.report.blocking = ['build']; }), null, '問題があるのに exportable');
    assert.equal(mutate((a) => { a.report.blocking = 'x'; }), null);
    assert.equal(mutate((a) => { a.report.level = 'fine'; }), null);
    assert.equal(mutate((a) => { a.report.issues = [{ id: 'x', level: 'info', text: 't' }]; }), null, '知らない level');
    assert.equal(mutate((a) => { a.report.issues = [{ id: 'x', level: 'warn' }]; }), null);
    assert.equal(mutate((a) => { a.report.issues = [{ id: 'x', level: 'warn', text: 'あ'.repeat(2001) }]; }), null, '巨大な文');
    assert.equal(mutate((a) => { a.report.issues = Array.from({ length: 51 }, () => ({ id: 'x', level: 'warn', text: 't' })); }), null, '件数が多すぎる');
    assert.equal(mutate((a) => { a.report.unverified = [5]; }), null);
    assert.equal(mutate((a) => { a.report.metrics.dimensions = [1, 2]; }), null);
    assert.equal(mutate((a) => { a.report.metrics = null; }), null);
    // version（確定版か下書きか）: 形が違う・矛盾は null
    assert.equal(sizedRaw.asset.version.state, 'confirmed', '前提: 関門を通った一覧');
    assert.deepEqual(readAssetView(sizedRaw, t.id).version, { state: 'confirmed', confirmed: { operations: [{ op: 'orient', up: '+z' }, { op: 'scale', axis: 'x', to: 80 }], savedAt: sizedRaw.asset.version.confirmed.savedAt }, token: sizedRaw.asset.version.token });
    assert.notEqual(sizedRaw.asset.version.token, t.initial.asset.version.token, '操作の一覧が違えば識別子も違う');
    // 識別子（POST confirm にそのまま返す版の識別子）: 小文字 16 進 64 文字だけ。欠落・型違い・形式違いは応答ごと拒否
    for (const bad of [undefined, null, 1, '', 'abc', 'A'.repeat(64), `${sizedRaw.asset.version.token}0`, sizedRaw.asset.version.token.slice(1), [sizedRaw.asset.version.token]]) {
      assert.equal(mutate((a) => { if (bad === undefined) delete a.version.token; else a.version.token = bad; }), null, `token: ${JSON.stringify(bad)}`);
    }
    assert.equal(mutate((a) => { a.version = null; }), null);
    assert.equal(mutate((a) => { a.version.state = 'final'; }), null, '知らない状態');
    assert.equal(mutate((a) => { a.version.extra = 1; }), null);
    assert.equal(mutate((a) => { a.version.confirmed = null; }), null, '確定版が無いのに確定版');
    assert.equal(mutate((a) => { a.version.confirmed.operations = []; }), null, '確定版の一覧がいまの一覧と違うのに確定版');
    assert.equal(mutate((a) => { a.version.confirmed.operations[0] = { op: 'exec' }; }), null, '確定版の一覧に未知の op');
    assert.equal(mutate((a) => { a.version.confirmed.savedAt = 'いつか'; }), null);
    assert.equal(mutate((a) => { a.version.confirmed.extra = 1; }), null);
    assert.equal(mutate((a) => { a.report.blocking = ['self_intersection']; a.report.exportable = false; }), null, '書き出せないのに確定版');
    const draft = mutate((a) => { a.report.blocking = ['self_intersection']; a.report.exportable = false; a.version.state = 'draft'; });
    assert.deepEqual([draft.version.state, draft.version.confirmed.operations.length], ['draft', 2], '書き出せない形は下書き（前の確定版は残る）');
    assert.ok(mutate((a) => { a.version = { state: 'draft', confirmed: null, token: a.version.token }; }), '確定版の無い下書き');
    // 保存の後の結果の文: 下書きなら、未確定であることと、前の確定版を上書きしていないことを明示する
    assert.deepEqual(savedNote(readAssetView(sizedRaw, t.id), '大きさを反映しました。'), { text: '大きさを反映しました。', kind: 'info' });
    assert.deepEqual(savedNote(draft, '向きを反映しました。'), { text: '向きを反映しました。書き出せない理由は「問題・注意」にあります。前に書き出せた形の記録は残っています。', kind: 'warn' });
    assert.deepEqual(savedNote(draft, '大きさを反映しました。書き出せません（造形範囲に収まりません）。', { explained: true }), { text: '大きさを反映しました。書き出せません（造形範囲に収まりません）。前に書き出せた形の記録は残っています。', kind: 'warn' }, '理由が文に入っているときは、案内を重ねない');
    const exportableDraft = { exportable: true, blocking: [], version: { state: 'draft', confirmed: draft.version.confirmed } };
    assert.deepEqual(savedNote(exportableDraft, '大きさを反映しました。'), { text: '大きさを反映しました。前に書き出せた形の記録は残っています。', kind: 'info' });
    assert.ok(!savedNote(exportableDraft, 'x').text.includes('書き出せない理由は'), '書き出せる未確定には「書き出せない理由は」の案内を出さない');
    assert.equal(savedNote({ exportable: true, blocking: [], version: { state: 'draft', confirmed: null } }, '大きさを反映しました。').text, '大きさを反映しました。', '前の形が無ければ記録の文も出さない');
    const unsizedDraft = { exportable: false, blocking: ['unsized'], version: { state: 'draft', confirmed: null } };
    assert.deepEqual(savedNote(unsizedDraft, '向きを反映しました。'), { text: `向きを反映しました。${BLOCKED_SEE_TEXT}`, kind: 'info' }, '大きさ未指定だけの下書きは注意にしない');
    for (const note of [savedNote(draft, 'x'), savedNote(unsizedDraft, 'x')]) assert.doesNotMatch(note.text, /保存|下書き|確定|。 /, '結果の文に「保存」「下書き」「確定」の語と、句点のあとの空白を使わない');
    // 知らないキーの detail は、拒否せず捨てる（表示しない）。知っているキーだけ拾う
    const withDetail = structuredClone(sizedRaw);
    withDetail.asset.steps[0].detail = { removedVolume: 12.5, throughHoles: 2, secret: '<img src=x onerror=alert(1)>', removedFaces: 'x', flippedFaces: -1 };
    const detailed = readAssetView(withDetail, t.id);
    assert.ok(detailed);
    assert.deepEqual(operationRows(detailed)[0].details, ['削った体積 12.5 mm³', '貫通した穴 2 個']);
    assert.equal(JSON.stringify(detailed).includes('secret'), false);
    const proto = structuredClone(sizedRaw);
    proto.asset.steps[0].detail = JSON.parse('{"__proto__":{"removedFaces":9},"removedFaces":3}');
    assert.deepEqual(operationRows(readAssetView(proto, t.id))[0].details, ['取り除いた面 3 個']);
    assert.equal(({}).removedFaces, undefined, 'Object.prototype を汚していない');
    // 加工が入っている一覧（この画面では足せないが、あれば表示する）
    const raw = structuredClone(sizedRaw);
    raw.asset.asset.operations = [{ op: 'repair', steps: ['clean', 'holes'], holeEdges: 100 }, { op: 'scale', axis: 'z', to: 50 }, { op: 'flatten', depth: 2 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }, { op: 'stretch', factors: [1, 1, 2] }];
    raw.asset.steps = raw.asset.asset.operations.map((op) => ({ op: op.op, before: [1, 1, 1], after: [2, 2, 2] }));
    raw.asset.version.state = 'draft'; // 確定版（前の一覧）と違う一覧なので、下書き
    const view = readAssetView(raw, t.id);
    assert.ok(view);
    assert.deepEqual(operationRows(view).map((row) => row.label), ['修復（2 手順）', '大きさ: 高さ（z）を 50 mm に', '底面を 2 mm 切り落とす', '穴あけ: z 向き・直径 5 mm', '伸縮: 1 × 1 × 2 倍']);
    assert.match(operationRows(view)[0].after, /（単位なし）$/);
    assert.match(operationRows(view)[2].before, / mm$/);
  } finally { await t.app.close(); }
});

test('次の一覧: 末尾に足す・最後を外す・空にする。元の一覧は書き換えない', () => {
  const base = [{ op: 'orient', up: '+x' }];
  const frozen = JSON.stringify(base);
  const scaled = withScale(base, { axis: 'longest', to: 100.04 });
  assert.deepEqual(scaled, { ok: true, operations: [{ op: 'orient', up: '+x' }, { op: 'scale', axis: 'longest', to: 100 }] });
  assert.deepEqual(withOrient(base, '-z'), { ok: true, operations: [{ op: 'orient', up: '+x' }, { op: 'orient', up: '-z' }] });
  assert.deepEqual(withoutLast(scaled.operations), { ok: true, operations: [{ op: 'orient', up: '+x' }] });
  assert.deepEqual(cleared(scaled.operations), { ok: true, operations: [] });
  assert.equal(JSON.stringify(base), frozen, '渡した一覧は変えない');
  scaled.operations[0].up = '-x';
  assert.equal(JSON.stringify(base), frozen, '結果は複製（元と共有しない）');
  assert.equal(withoutLast([]).ok, false);
  assert.equal(cleared([]).ok, false);
  // 拒否
  for (const to of [4.99, 1000.1, NaN, Infinity, -5, '100', null, undefined]) assert.equal(withScale([], { axis: 'x', to }).ok, false, String(to));
  assert.equal(withScale([], { axis: 'w', to: 50 }).ok, false);
  assert.equal(withScale([], { axis: '__proto__', to: 50 }).ok, false);
  assert.equal(withScale([], { axis: 'x', to: 5 }).ok, true);
  assert.equal(withScale([], { axis: 'x', to: 1000 }).ok, true);
  assert.equal(withOrient([], '+w').ok, false);
  assert.equal(withOrient([], undefined).ok, false);
  const full = Array.from({ length: OPERATIONS_MAX }, () => ({ op: 'orient', up: '+z' }));
  assert.equal(withOrient(full, '+x').ok, false, '16 件を超えない');
  assert.equal(withScale(full, { axis: 'x', to: 50 }).ok, false);
  assert.equal(withoutLast(full).ok, true);
  // 加工のあとには大きさを足せない
  const flat = [{ op: 'scale', axis: 'x', to: 50 }, { op: 'flatten', depth: 1 }];
  assert.equal(withScale(flat, { axis: 'x', to: 50 }).ok, false);
  assert.match(withScale(flat, { axis: 'x', to: 50 }).message, /平坦化・穴あけのあと/);
  // 平坦化のあとの向きは、画面だけが断る（サーバーは許す）。平らにした面が底でなくなるため
  assert.deepEqual(withOrient(flat, '+x'), { ok: false, message: ORIENT_AFTER_FLATTEN });
  assert.equal(validateOperations([...flat, { op: 'orient', up: '+x' }]).ok, true, 'サーバーは許す');
  assert.equal(withOrient([{ op: 'orient', up: '+x' }, { op: 'scale', axis: 'x', to: 50 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }], '-z').ok, true, '穴あけのあとは足せる');
});

test('性質: shared の validateOperations が通す一覧の先頭部分は、常に通る。足す操作の可否は、サーバーの規則と一致する', () => {
  const pool = [
    { op: 'orient', up: '+x' }, { op: 'orient', up: '-z' },
    { op: 'scale', axis: 'longest', to: 100 }, { op: 'scale', axis: 'x', to: 50 },
    { op: 'repair', steps: ['clean'], holeEdges: 100 },
    { op: 'flatten', depth: 2 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }, { op: 'stretch', factors: [1, 1, 2] },
  ];
  const lists = [[]];
  let frontier = [[]];
  for (let length = 1; length <= 4; length++) {
    const next = [];
    for (const list of frontier) for (const op of pool) next.push([...list, op]);
    lists.push(...next);
    frontier = next;
  }
  // 重い操作の上限（修復 1・平坦化 1）に当たる 2 件目も含めて、すべての組み合わせを調べる
  let valid = 0;
  let invalid = 0;
  for (const list of lists) {
    const result = validateOperations(list);
    if (!result.ok) { invalid++; continue; }
    valid++;
    for (let n = 0; n < list.length; n++) assert.equal(validateOperations(list.slice(0, n)).ok, true, `先頭 ${n} 件: ${JSON.stringify(list)}`);
    // 「最後を外す」は先頭部分そのもの。サーバーが必ず受け付ける
    if (list.length) {
      const back = withoutLast(list);
      assert.equal(back.ok, true);
      assert.deepEqual(back.operations, list.slice(0, -1));
      assert.equal(validateOperations(back.operations).ok, true);
    }
    assert.equal(validateOperations(cleared(list).operations ?? []).ok, true);
    // 足す操作: 画面が通すなら、サーバーも通す。画面が断るなら、サーバーも断る
    for (const [built, op] of [
      [withRepair(list, ['clean', 'holes']), { op: 'repair', steps: ['clean', 'holes'], holeEdges: HOLE_EDGES.default }],
      [withFlatten(list, 3), { op: 'flatten', depth: 3 }],
      [withDrill(list, { axis: 'x', at: [1.5, -2], diameter: 4 }), { op: 'drill', axis: 'x', at: [1.5, -2], diameter: 4 }],
      [withScale(list, { axis: 'longest', to: 120 }), { op: 'scale', axis: 'longest', to: 120 }],
      [withScale(list, { axis: 'z', to: 5 }), { op: 'scale', axis: 'z', to: 5 }],
    ]) {
      assert.equal(built.ok, validateOperations([...list, op]).ok, `${JSON.stringify(list)} + ${JSON.stringify(op)}`);
      if (built.ok) assert.deepEqual(built.operations.at(-1), op);
    }
    // 向き: 画面はサーバーより厳しい側にだけ倒れる（画面が通すものはサーバーも通す。画面だけが断るのは、平坦化のあと）
    for (const up of ['+y', '-x']) {
      const built = withOrient(list, up);
      const server = validateOperations([...list, { op: 'orient', up }]).ok;
      if (built.ok) { assert.equal(server, true, `画面が通すならサーバーも通す: ${JSON.stringify(list)} + ${up}`); assert.deepEqual(built.operations.at(-1), { op: 'orient', up }); }
      else if (server) assert.ok(list.some((o) => o.op === 'flatten'), `画面だけが断るのは平坦化のあと: ${JSON.stringify(list)}`);
    }
  }
  // 理由の表示（addBlockedReason）も、サーバーの判定と一致する（値は固定の代表値。件数・順序の規則だけを見る）
  for (const list of lists) {
    if (!validateOperations(list).ok) continue;
    for (const [kind, op] of [['scale', { op: 'scale', axis: 'longest', to: 100 }], ['orient', { op: 'orient', up: '+x' }], ['repair', { op: 'repair', steps: ['clean'], holeEdges: HOLE_EDGES.default }], ['flatten', { op: 'flatten', depth: 1 }], ['drill', { op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }]]) {
      const reason = addBlockedReason(list, kind);
      const server = validateOperations([...list, op]).ok;
      if (kind === 'orient') { // 画面だけ厳しい（平坦化のあと）。理由が無い（足せる）なら、サーバーも通す
        if (reason === null) assert.equal(server, true, `orient: ${JSON.stringify(list)}`);
        else if (server) assert.ok(list.some((o) => o.op === 'flatten') && reason.startsWith(ORIENT_AFTER_FLATTEN), `orient: ${JSON.stringify(list)}`);
      } else assert.equal(reason === null, server, `${kind}: ${JSON.stringify(list)}`);
    }
  }
  assert.deepEqual([...ADD_KINDS], ['scale', 'orient', 'repair', 'flatten', 'drill']);
  assert.equal(addBlockedReason([], 'stretch'), null, 'stretch は足さない（種類に無い）');
  assert.ok(valid > 500 && invalid > 500, `有効 ${valid} 件・無効 ${invalid} 件を調べた`);
  // 16 件・重い操作の件数の境界（3 種）
  const sized = [{ op: 'scale', axis: 'longest', to: 100 }];
  const fill = (head, n) => [...head, ...Array.from({ length: n - head.length }, (_, i) => ({ op: 'orient', up: UPS[i % 6] }))];
  for (const [label, build, op] of [
    ['repair', (l) => withRepair(l, ['clean']), { op: 'repair', steps: ['clean'], holeEdges: HOLE_EDGES.default }],
    ['flatten', (l) => withFlatten(l, 1), { op: 'flatten', depth: 1 }],
    ['drill', (l) => withDrill(l, { axis: 'z', at: [0, 0], diameter: 5 }), { op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }],
  ]) {
    const head = label === 'repair' ? [] : sized;
    for (const n of [14, 15, 16]) assert.equal(build(fill(head, n)).ok, validateOperations([...fill(head, n), op]).ok, `${label} ${n} 件の後`);
    assert.equal(build(fill(head, 15)).ok, true, `${label}: 15 件の後は足せる`);
    assert.equal(build(fill(head, 16)).ok, false, `${label}: 16 件の後は足せない`);
    assert.match(build(fill(head, 16)).message, /16 件まで/);
  }
  const eight = Array.from({ length: 8 }, () => ({ op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }));
  assert.equal(validateOperations([...sized, ...eight]).ok, true);
  assert.equal(withDrill([...sized, ...eight], { axis: 'z', at: [1, 1], diameter: 5 }).ok, false, '穴あけは 8 件まで');
  assert.equal(withDrill([...sized, ...eight.slice(0, 7)], { axis: 'z', at: [1, 1], diameter: 5 }).ok, true);
  // 16 件の境界
  // 理由に添える案内は、実際に取り消すと足せるときだけ
  assert.equal(addBlockedReason([{ op: 'scale', axis: 'x', to: 50 }, { op: 'flatten', depth: 2 }], 'orient'), `${ORIENT_AFTER_FLATTEN}最後の操作を取り消すと足せます。`);
  assert.equal(addBlockedReason([{ op: 'scale', axis: 'x', to: 50 }, { op: 'flatten', depth: 2 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }], 'orient'), `${ORIENT_AFTER_FLATTEN}後ろの操作から順に取り消すと足せます。`);
  assert.equal(addBlockedReason([], 'flatten'), '平坦化は mm で指定するため、先に「大きさを合わせる」で大きさを決めてください。', '取り消しても足せないときは、案内を添えない');
  assert.match(addBlockedReason(Array.from({ length: 16 }, () => ({ op: 'orient', up: '+x' })), 'orient'), /^操作は 16 件までです。最後の操作を取り消すと足せます。$/);
  assert.match(addBlockedReason([{ op: 'scale', axis: 'x', to: 50 }], 'repair'), /最後の操作を取り消すと足せます。$/);
  assert.match(addBlockedReason([...sized, ...Array.from({ length: 8 }, () => ({ op: 'drill', axis: 'z', at: [0, 0], diameter: 5 }))], 'drill'), /^穴あけは 8 件までです。最後の操作を取り消すと足せます。$/);
  const sixteen = Array.from({ length: 16 }, (_, i) => ({ op: 'orient', up: UPS[i % 6] }));
  assert.equal(validateOperations(sixteen).ok, true);
  assert.equal(withOrient(sixteen, '+z').ok, validateOperations([...sixteen, { op: 'orient', up: '+z' }]).ok);
  for (let n = 0; n <= 16; n++) assert.equal(validateOperations(sixteen.slice(0, n)).ok, true);
});

test('入力の検証: 数値でない・範囲外・刻み外は、要求を送らずに理由を返す', () => {
  assert.deepEqual(readSizeEntry('100'), { ok: true, value: 100 });
  assert.deepEqual(readSizeEntry(' 100 mm '), { ok: true, value: 100 });
  assert.deepEqual(readSizeEntry('１２０．５'), { ok: true, value: 120.5 }, '全角');
  assert.deepEqual(readSizeEntry('12.5'), { ok: true, value: 12.5 });
  for (const comma of ['5,000', '12,5', '１２，５', '5、5', '1,000']) {
    const result = readSizeEntry(comma);
    assert.equal(result.ok, false, `${comma} は拒否（5,000 を 5 mm と読まない）`);
    assert.match(result.message, /小数点は \. で入力してください/);
  }
  assert.deepEqual(readSizeEntry('5'), { ok: true, value: 5 });
  assert.deepEqual(readSizeEntry('1000'), { ok: true, value: 1000 });
  for (const bad of ['', '   ', 'abc', '1e2', '0x10', '-50', '+50', '4.9', '1000.1', '4', '1001', '0', '10 0', '100.25', '１００ｘ', '١٠٠', 'Infinity', 'NaN', '１', '.5', '5.', '1'.repeat(30), null, undefined, 100, {}]) {
    const result = readSizeEntry(bad);
    assert.equal(result.ok, bad === 100 ? true : false, JSON.stringify(bad));
    if (!result.ok) assert.match(result.message, /5〜1000 mm|0\.1 mm 刻み/);
  }
  assert.match(readSizeEntry('4.9').message, /範囲外/);
  assert.match(readSizeEntry('100.25').message, /0\.1 mm 刻み/);
  // 通った値は、そのまま withScale を通る
  assert.equal(withScale([], { axis: 'longest', to: readSizeEntry('250.5').value }).ok, true);
});

test('状態の文: 通信と要求の失敗を、パネルの状態に分ける', () => {
  assert.equal(failureState(new ApiError('invalid_request', 'operations[0].to は 5〜1000 mm です。', 400)).state, 'rejected');
  assert.equal(failureState(new ApiError('offline', 'x')).state, 'checking');
  assert.equal(failureState(new ApiError('timeout', 'x')).state, 'checking');
  assert.deepEqual(failureState(new ApiError('not_found', 'x', 404)), { state: 'unavailable', text: 'この形はサーバーに見つかりません。', retry: false });
  assert.equal(failureState(new ApiError('asset_broken', '保存されているアセットが不正です。', 500)).state, 'unavailable');
  assert.equal(failureState(new ApiError('invalid_response', 'x')).state, 'unavailable');
  assert.equal(failureState(new ApiError('preview_too_large', '形が大きいため、この画面では表示できません。', 422)).state, 'stale');
  assert.equal(failureState(new Error('boom')).state, 'unavailable');
  assert.equal(failureState(new ApiError('invalid_request', 'あ'.repeat(1000), 400)).text, REJECTED_TEXT, '長い文・サーバーの文は出さない');
  assert.equal(failureState(new ApiError('asset_broken', '<b>x</b>', 500)).text, '保存されている形のデータが不正なため、開けません。');
  assert.equal(failureState(new ApiError('internal', '<b>x</b>', 500)).text, 'この形を開けませんでした。');
  assert.equal(failureState(new ApiError('preview_too_large', 'サーバーの文', 422)).text, '形の表示を更新できませんでした。');
  assert.equal(CONFLICT_TEXT, '別の画面で変更されています。最新の内容を表示しました。');
  assert.deepEqual(failureState(new ApiError('conflict', 'サーバーの文 <b>x</b>', 409), 'orient'), { state: 'conflict', text: '別の画面で変更されていました。' }, '409 は「開けません」ではない・サーバーの文は出さない');
  assert.equal(KEEP_TEXT, '再読み込みすると、この形と加工の内容は開けなくなります。');
});

test('ドックの文: 書き出せない理由は、検査のコードから画面側の文にする。知らないコードは一般的な文', () => {
  assert.equal(blockingText(['build']), '造形範囲に収まりません');
  assert.equal(blockingText(['thin']), '平均の厚みの目安が薄すぎます');
  assert.equal(blockingText(['kernel_rejected']), '形状カーネルが立体として受け取れません');
  assert.equal(blockingText(['precision']), '書き出すファイルの精度で形が変わります');
  assert.equal(blockingText(['unsized']), '大きさ（mm）が決まっていません', '既存の文は変えない');
  assert.equal(blockingText(['zzz']), '書き出せない理由があります');
  assert.equal(blockingText(['self_intersection']), '面どうしが交差・接触しています');
  for (const sizing of [{ sized: true, exportable: false, blocking: ['build', 'thin'], dimensions: [1, 1, 1] }, { sized: true, exportable: true, blocking: [], dimensions: [1, 1, 1] }, { sized: false, exportable: false, blocking: ['unsized'], dimensions: [1, 1, 1] }]) {
    assert.equal(blockedText(sizing), sizing.sized && sizing.exportable ? 'STL / GLB を書き出せます' : sizing.sized ? 'この形は保存・書き出しできません' : UNSIZED_TEXT, '書き出せるのは、大きさ指定済みで exportable のときだけ');
    if (sizing.sized && sizing.exportable) {
      assert.equal(blockedText({ ...sizing, confirmed: true }), 'STL / GLB を書き出せます', '保存の欄の状態を渡さなければ、作品に保存できるとは言わない');
      assert.equal(blockedText({ ...sizing, confirmed: true }, { save: { kind: 'offer' } }), '作品に保存・STL / GLB の書き出しができます');
      assert.equal(blockedText({ ...sizing, confirmed: true }, { save: { kind: 'saved', seq: 2 } }), '作品の v2 として保存済み・STL / GLB を書き出せます');
    } else assert.equal(blockedText(sizing, { save: { kind: 'offer' } }), sizing.sized ? 'この形は保存・書き出しできません' : UNSIZED_TEXT, '書き出せない形は、保存の欄の状態にかかわらず保存できるとは言わない');
    assert.equal(blockedText(sizing, { stale: true }), 'この形は保存・書き出しできません', '表示が古いときは、書き出せるとも「決めると書き出せる」とも言わない');
  }
  // 大きさ未指定の文は変えない
  const preview = validatePreview({
    id: '11111111-2222-3333-4444-555555555555', displayOnly: true, exportable: false, sized: false, unit: null, name: 'x', color: '#aabbcc', mock: true,
    mesh: { v: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], f: [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]] },
    counts: { triangles: 4, vertices: 4 }, report: { level: 'error', blocking: ['unsized'], unverified: [] },
  }).preview;
  assert.deepEqual(dockStatusParts(preview), [UNSIZED_TEXT]);
  assert.equal(operationLabel({ op: 'scale', axis: 'longest', to: 100 }), '大きさ: 長辺を 100 mm に');
});

test('ドックの文: 自己交差の 2 つのコードは、それぞれの文になる。既定の文に落ちるのは未知のコード（継承された名前を含む）だけ', () => {
  const FALLBACK = '書き出せない理由があります';
  const crossing = blockingText(['self_intersection']);
  const unchecked = blockingText(['self_intersection_unchecked']);
  assert.equal(crossing, '面どうしが交差・接触しています');
  assert.equal(unchecked, '自己交差を検査できませんでした');
  for (const text of [crossing, unchecked]) assert.notEqual(text, FALLBACK, '既定の文ではない');
  assert.notEqual(crossing, unchecked, '見つかったことと、検査できなかったことは別の文');
  // 未知のコードだけが既定の文。接頭辞が同じでも別のコード（warn の id・綴り違い）、空・Object のプロパティ名は、文を取り違えない
  for (const code of ['zzz', 'self_intersection_unverified', 'self_intersection_', 'self_intersections', 'SELF_INTERSECTION', '', 'constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(blockingText([code]), FALLBACK, JSON.stringify(code));
  }
  // 並べる: 順序どおりに「・」でつなぎ、同じ文は 1 つにまとめる。未知のコードが混ざっても、知っているコードの文は消えない
  assert.equal(blockingText(['self_intersection', 'self_intersection_unchecked']), `${crossing}・${unchecked}`);
  assert.equal(blockingText(['unsized', 'self_intersection', 'zzz']), `大きさ（mm）が決まっていません・${crossing}・${FALLBACK}`);
  assert.equal(blockingText(['zzz', 'self_intersection_unchecked', 'yyy', 'zzz']), `${FALLBACK}・${unchecked}`, '未知のコードは何個あっても既定の文 1 つ');
  assert.equal(blockingText(['self_intersection', 'self_intersection']), crossing);
  assert.equal(blockingText([]), '');
});

test('足す操作（修復・平坦化・穴あけ）: 既定の値・丸め・範囲・順序の理由。元の一覧は書き換えない', () => {
  const base = [{ op: 'orient', up: '+x' }];
  const frozen = JSON.stringify(base);
  // 修復: 手順は閉じた集合から、決まった順に。holeEdges は既定
  assert.deepEqual(withRepair(base, ['holes', 'clean']), { ok: true, operations: [{ op: 'orient', up: '+x' }, { op: 'repair', steps: ['clean', 'holes'], holeEdges: 200 }] });
  assert.equal(JSON.stringify(base), frozen);
  for (const bad of [[], ['x'], ['clean', 'clean'], 'clean', null, undefined, ['__proto__']]) assert.equal(withRepair(base, bad).ok, false, JSON.stringify(bad));
  assert.match(withRepair([{ op: 'scale', axis: 'x', to: 50 }], ['clean']).message, /大きさを合わせる前にだけ/);
  assert.match(withRepair([{ op: 'repair', steps: ['clean'], holeEdges: 200 }], ['orient']).message, /修復は 1 件まで/);
  // 平坦化
  const sized = [{ op: 'scale', axis: 'longest', to: 100 }];
  assert.deepEqual(withFlatten(sized, 2.04), { ok: true, operations: [...sized, { op: 'flatten', depth: 2 }] });
  for (const depth of [0.19, 50.1, NaN, Infinity, '2', null, undefined]) assert.equal(withFlatten(sized, depth).ok, false, String(depth));
  assert.equal(withFlatten(sized, 0.2).ok, true);
  assert.equal(withFlatten(sized, 50).ok, true);
  assert.match(withFlatten(base, 2).message, /先に「大きさを合わせる」/, '大きさ指定前は使えない（理由つき）');
  assert.match(withFlatten([...sized, { op: 'flatten', depth: 1 }], 2).message, /1 件まで/);
  // 穴あけ
  const hole = { axis: 'z', at: [10.04, -0.04], diameter: 5.04 };
  assert.deepEqual(withDrill(sized, hole), { ok: true, operations: [...sized, { op: 'drill', axis: 'z', at: [10, 0], diameter: 5 }] }, '0.1 刻みへ丸め・-0 は 0');
  assert.equal(Object.is(withDrill(sized, hole).operations[1].at[1], 0), true);
  for (const bad of [{ ...hole, axis: 'w' }, { ...hole, at: [501, 0] }, { ...hole, at: [0] }, { ...hole, at: [0, NaN] }, { ...hole, diameter: 0.9 }, { ...hole, diameter: 100.1 }, { ...hole, diameter: '5' }]) assert.equal(withDrill(sized, bad).ok, false, JSON.stringify(bad));
  assert.equal(withDrill(sized, { axis: 'y', at: [-500, 500], diameter: 100 }).ok, true);
  assert.match(withDrill(base, hole).message, /先に「大きさを合わせる」/);
  // 加工のあとにも、向き・穴あけは足せる（大きさだけ足せない）
  const flat = [...sized, { op: 'flatten', depth: 2 }];
  assert.equal(withDrill(flat, hole).ok, true);
  assert.equal(withScale(flat, { axis: 'x', to: 50 }).ok, false);
  assert.match(addBlockedReason(flat, 'scale'), /平坦化・穴あけのあと/);
  assert.match(addBlockedReason([], 'flatten'), /先に「大きさを合わせる」/);
  assert.equal(addBlockedReason(sized, 'repair') !== null, true);
  assert.equal(addBlockedReason([], 'repair'), null);
});

test('平坦化のあとに向きがある一覧（別の画面での変更など）は、問題・注意に出す。確認の文・行の文', () => {
  const moved = { issues: [], blocking: [], operations: [{ op: 'scale', axis: 'x', to: 50 }, { op: 'flatten', depth: 2 }, { op: 'orient', up: '+x' }] };
  assert.deepEqual(issueRows(moved), [{ level: 'warn', text: FLATTEN_MOVED_TEXT }]);
  assert.equal(FLATTEN_MOVED_TEXT, '平らにした面が底にありません（平坦化のあとで向きが変わっています）。');
  assert.deepEqual(issueRows({ ...moved, operations: [{ op: 'orient', up: '+x' }, { op: 'scale', axis: 'x', to: 50 }, { op: 'flatten', depth: 2 }] }), [], '向きが平坦化より前なら問題なし');
  assert.deepEqual(issueRows({ ...moved, operations: moved.operations.slice(0, 2) }), []);
  assert.equal(flattenConfirmText(40, 25), '高さ 40 mm のうち 25 mm を切り落とします。');
  assert.equal(operationLabel({ op: 'flatten', depth: 2 }), '底面を 2 mm 切り落とす');
});

test('mm の入力: 深さ・直径・位置のずれ。カンマ・範囲外・刻み外・数値でないものは理由を返す', () => {
  const depth = { name: '深さ', ...FLATTEN_RANGE };
  const offset = { name: 'ずれ x', ...DRILL_OFFSET };
  assert.deepEqual(readMmEntry('2', depth), { ok: true, value: 2 });
  assert.deepEqual(readMmEntry(' ０．５ mm', depth), { ok: true, value: 0.5 });
  assert.deepEqual(readMmEntry('-12.5', offset), { ok: true, value: -12.5 });
  assert.deepEqual(readMmEntry('－３', offset), { ok: true, value: -3 }, '全角のマイナス');
  assert.equal(Object.is(readMmEntry('-0', offset).value, 0), true);
  assert.deepEqual(readMmEntry('0', offset), { ok: true, value: 0 });
  assert.match(readMmEntry('1,5', depth).message, /小数点は \./);
  for (const bad of ['', 'abc', '0.19', '50.1', '-1', '1e1', '2.25', '0x2', ' ', null, undefined]) {
    const result = readMmEntry(bad, depth);
    assert.equal(result.ok, false, JSON.stringify(bad));
    assert.match(result.message, /深さは/);
  }
  for (const bad of ['-501', '501', '+5', '--5']) assert.equal(readMmEntry(bad, offset).ok, false, bad);
  assert.match(readMmEntry('0.19', depth).message, /範囲外/);
  assert.match(readMmEntry('2.25', depth).message, /0\.1 mm 刻み/);
  assert.equal(readMmEntry('-5', { name: 'x', min: 0, max: 9 }).ok, false, '負の値を許さない範囲では、負を読まない');
});

test('実際の応答: 修復・平坦化・穴あけの一覧の行（前 → 後・detail・修復の結果）と、修復の提案', async () => {
  const t = await realAsset();
  try {
    const view = (raw) => readAssetView(raw, t.id);
    // 修復: 閉じた形の模擬では「直す所は見つかりませんでした」。0 個の項目は並べない
    const repaired = view((await t.put([{ op: 'repair', steps: ['clean', 'debris', 'orient', 'holes'] }, { op: 'scale', axis: 'longest', to: 100 }])).data);
    assert.ok(repaired);
    assert.deepEqual(repaired.operations[0], { op: 'repair', steps: ['clean', 'debris', 'orient', 'holes'], holeEdges: 200 }, 'サーバーが holeEdges の既定を補う');
    const rows = operationRows(repaired);
    assert.equal(rows[0].label, '修復（4 手順）', '内部の名前（clean など）は見出しに出さない');
    assert.deepEqual(rows[0].details, ['面積ゼロ・重複した面を除く・離れた破片を除く・面の向きをそろえる・小さな穴を塞ぐ', '直す所は見つかりませんでした', '修復後は閉じた形です']);
    for (const row of operationRows(repaired)) for (const line of [row.label, ...row.details]) assert.doesNotMatch(line.replace(/mm[²³]?/g, ''), /[a-z]{3,}/, `内部の名前を出さない: ${line}`);
    assert.match(rows[0].before, /（単位なし）$/);
    assert.deepEqual(repaired.repair, { needed: [], optional: [], notes: [] });
    // 平坦化: 接地する面積と削った体積。外寸の高さが減る
    const flat = view((await t.put([{ op: 'scale', axis: 'longest', to: 100 }, { op: 'flatten', depth: 2 }])).data);
    const flatRow = operationRows(flat)[1];
    assert.equal(flatRow.label, '底面を 2 mm 切り落とす');
    assert.ok(flatRow.details.some((line) => /^削った体積 [\d.]+ mm³$/.test(line)), flatRow.details.join('|'));
    assert.ok(flatRow.details.some((line) => /^平坦化した時点の接地面積 [\d.]+ mm²$/.test(line)), '後の穴あけで減りうるので「平坦化した時点」と書く');
    assert.ok(flatRow.details.every((line) => !/\.\d{2}/.test(line)), `体積・面積は丸めて出す: ${flatRow.details.join('|')}`);
    assert.equal(flatRow.same, false);
    assert.match(flatRow.before, / mm$/);
    assert.ok(flat.steps[1].after[2] < flat.steps[1].before[2], '高さが減る');
    // 穴あけ: 位置の行と、貫通した穴
    const drilled = view((await t.put([{ op: 'scale', axis: 'longest', to: 100 }, { op: 'drill', axis: 'z', at: [3, -2], diameter: 5 }])).data);
    const drillRow = operationRows(drilled)[1];
    assert.equal(drillRow.label, '穴あけ: z 向き・直径 5 mm');
    assert.deepEqual(drillRow.details.slice(0, 1), ['中心からのずれ x 3 mm・y -2 mm']);
    assert.ok(drillRow.details.includes('貫通した穴 1 個'));
    // 修復の結果（直せた・直せなかった）の作り: 知っている数だけ拾う
    const raw = structuredClone((await t.put([{ op: 'repair', steps: ['clean', 'holes'] }])).data);
    raw.asset.steps[0].detail = { removedFaces: 4, filledHoles: 2, addedFaces: 9, skippedLong: 1, skippedThin: 2, secret: '<b>x</b>', after: { watertight: false, boundaryEdges: 3 }, before: { watertight: false } };
    const crafted = view(raw);
    assert.deepEqual(operationRows(crafted)[0].details, ['面積ゼロ・重複した面を除く・小さな穴を塞ぐ', '取り除いた面 4 個', '塞いだ穴 2 個', '足した面 9 個', '塞げなかった穴 3 個', '修復後も閉じていません（直せなかった部分があります）']);
    assert.equal(JSON.stringify(crafted).includes('secret'), false);
    // 修復の提案は、形が違えば応答ごと表示しない
    for (const mutate of [(r) => { delete r.repair; }, (r) => { r.repair.needed = ['zzz']; }, (r) => { r.repair.needed = ['clean', 'clean']; }, (r) => { r.repair.notes = [5]; }, (r) => { r.repair.extra = 1; }, (r) => { r.repair = null; }]) {
      const copy = structuredClone((await t.put([])).data);
      mutate(copy.asset.report);
      assert.equal(view(copy), null);
    }
    const hinted = structuredClone((await t.put([])).data);
    hinted.asset.report.repair = { needed: ['orient'], optional: ['holes'], notes: ['縁があります'] };
    assert.deepEqual(view(hinted).repair, { needed: ['orient'], optional: ['holes'], notes: ['縁があります'] });
  } finally { await t.app.close(); }
});

test('400 の理由の区分: サーバーの実際の文から決まった文にする。サーバーの文はそのまま出さない', async () => {
  await loadKernel();
  const t = await realAsset();
  try {
    const sized = { op: 'scale', axis: 'longest', to: 100 };
    const reasons = {};
    const rejected = async (ops) => { const r = await t.put(ops); assert.equal(r.status, 400, JSON.stringify(ops)); return new ApiError('invalid_request', r.data.error.message, 400); };
    reasons.miss = await rejected([sized, { op: 'drill', axis: 'z', at: [400, 0], diameter: 5 }]);
    reasons.deep = await rejected([{ op: 'scale', axis: 'longest', to: 10 }, { op: 'flatten', depth: 8 }]);
    reasons.order = await rejected([{ op: 'flatten', depth: 2 }]);
    reasons.late = await rejected([sized, { op: 'repair', steps: ['clean'] }]);
    assert.equal(rejectionKind(reasons.miss.message), 'no_effect');
    assert.equal(rejectionKind(reasons.deep.message), 'too_deep');
    assert.equal(rejectionKind(reasons.order.message), null, '順序の規則は画面側で先に断る。サーバーから来たら一般の文');
    assert.equal(rejectionKind(reasons.late.message), null);
    // 閉じていない形・立体として成り立たない: shared が投げる実際の文
    const open = { v: [[0, 0, 0], [10, 0, 0], [0, 10, 0], [0, 0, 10]], f: [[0, 2, 1], [0, 1, 3], [1, 2, 3]] };
    for (const run of [() => drillHole(open, { axis: 'z', at: [0, 0], diameter: 2 }), () => flattenBase(open, 1)]) {
      let message = null;
      try { run(); } catch (error) { message = error.message; }
      assert.ok(message, '例外になる');
      assert.equal(rejectionKind(message), 'not_closed', message);
    }
    // 穴が形より大きく、形が丸ごと消える: 実際に呼んで出る文。「当たらない」とは別の区分（位置の問題ではない）
    const cube = { v: [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0], [0, 0, 10], [10, 0, 10], [10, 10, 10], [0, 10, 10]], f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]] };
    let vanished = null;
    try { drillHole(cube, { axis: 'z', at: [0, 0], diameter: 100 }); } catch (error) { vanished = error.message; }
    assert.equal(vanished, '穴あけの結果、形が残りませんでした。', '実際の文（変われば、ここで気づく）');
    assert.equal(rejectionKind(vanished), 'vanished');
    assert.notEqual(rejectionKind(vanished), rejectionKind(reasons.miss.message), '「当たらない」と同じ区分にしない');
    reasons.vanished = new ApiError('invalid_request', vanished, 400);
    assert.equal(failureState(reasons.vanished, 'drill').text, '穴が形より大きく、形が残りません。直径を小さくしてください。一覧は変わっていません。');
    assert.equal(failureState(reasons.vanished, 'drill').kind, 'vanished');
    // 区分とサーバーの文を結び付ける: shared/mesh/solid.js が出すすべての文（ソースの Error の文）から、区分を確かめる。文が変われば落ちる
    const source = readFileSync(new URL('../shared/mesh/solid.js', import.meta.url), 'utf8');
    const literals = [...source.matchAll(/new Error\((['`])((?:(?!\1)[\s\S])*)\1\)/g)].map((m) => m[2].replace(/\$\{[^}]*\}/g, '0'));
    assert.ok(literals.length >= 8, `solid.js の文を ${literals.length} 件読んだ`);
    const EXPECTED = [['閉じた立体にしか使えません', 'not_closed'], ['形が残りませんでした', 'vanished'], ['当たっていません', 'no_effect'], ['体積がほぼ 0', 'no_effect'], ['大きすぎます', 'too_deep'], ['立体として成立しない', 'not_solid'], ['の結果を確かめると', 'not_solid']];
    const seen = new Set();
    for (const literal of literals) {
      const hit = EXPECTED.find(([phrase]) => literal.includes(phrase));
      if (!hit) { assert.match(literal, /形状カーネルが初期化されていません/, `区分の無い文は、カーネル未初期化だけ: ${literal}`); assert.equal(rejectionKind(literal), null); continue; }
      assert.equal(rejectionKind(literal), hit[1], literal);
      seen.add(hit[0]);
    }
    assert.deepEqual([...seen].sort(), EXPECTED.map(([phrase]) => phrase).sort(), 'どの言い回しも、solid.js の実際の文に含まれる（文が変わったら、区分の言い回しも直す）');
    assert.deepEqual(Object.values(REJECTION_PHRASES).flat().sort(), EXPECTED.map(([phrase]) => phrase).sort(), '区分の一覧と、このテストの期待が一致');
    // asset.js（順序・件数の規則）の文は、区分なし（画面側で先に断る。サーバーから来たら一般の文）
    for (const list of [[{ op: 'flatten', depth: 2 }], [{ op: 'scale', axis: 'x', to: 50 }, { op: 'repair', steps: ['clean'] }], [{ op: 'scale', axis: 'x', to: 50 }, { op: 'flatten', depth: 1 }, { op: 'flatten', depth: 1 }], [{ op: 'scale', axis: 'x', to: 50 }, { op: 'flatten', depth: 1 }, { op: 'scale', axis: 'x', to: 60 }], Array.from({ length: 17 }, () => ({ op: 'orient', up: '+x' }))]) {
      const result = validateOperations(list);
      assert.equal(result.ok, false);
      assert.equal(rejectionKind(result.message), null, result.message);
    }
    for (const junk of [undefined, null, 5, {}, '', '何かの誤り']) assert.equal(rejectionKind(junk), null);
    // 画面の文: 決まった文。サーバーの文（数字・内部の言葉）を含めない。理由の区分は分かる
    const miss = failureState(reasons.miss, 'drill');
    assert.equal(miss.state, 'rejected');
    assert.equal(miss.kind, 'no_effect');
    assert.equal(miss.text, 'この位置には穴が当たりません（形から外れているか、かすめるだけです）。位置か直径を見直してください。一覧は変わっていません。');
    assert.doesNotMatch(miss.text, /mm³|体積|operations/);
    assert.match(failureState(reasons.deep, 'flatten').text, /^切り落とす深さが、形の高さに対して大きすぎます。/);
    assert.match(failureState(new ApiError('invalid_request', '閉じた立体にしか使えません', 400), 'drill').text, /操作を取り消してから、先に修復を足してください。一覧は変わっていません。$/);
    assert.equal(failureState(new ApiError('invalid_request', '平坦化の結果、形が残りませんでした。', 400), 'flatten').text, '形が残りません。深さを小さくしてください。一覧は変わっていません。');
    assert.equal(failureState(new ApiError('invalid_request', '平坦化の結果、形が残りませんでした。', 400)).text, 'この操作では形が残りません。値を見直してください。一覧は変わっていません。', '操作の指定が無くても決まった文');
    assert.match(failureState(new ApiError('invalid_request', '切り落とす部分の体積がほぼ 0 です（0.0000 mm³）。', 400), 'flatten').text, /^平坦化で削れる部分がありません。/);
    assert.match(failureState(new ApiError('invalid_request', '切り落とす部分の体積がほぼ 0 です（0.0000 mm³）。', 400), 'drill').text, /^この位置には穴が当たりません/, '区分は同じでも、操作に合わせた文');
    assert.equal(failureState(reasons.order, 'flatten').text, REJECTED_TEXT);
    assert.equal(failureState(reasons.miss).text, 'この操作では形が変わりません。値を見直してください。一覧は変わっていません。', '操作の指定が無くても決まった文');
  } finally { await t.app.close(); }
});

test('タスクのエラー区分（B2-3 の先取り）: 503 task_busy / 504 task_timeout / 500 task_out_of_memory / 503 task_unlimited は決まった文。サーバーの文は出さない', () => {
  const task = (code, status) => failureState(new ApiError(code, 'サーバーの文 <b>x</b> worker pool', status));
  assert.deepEqual(task('task_busy', 503), { state: 'checking', text: 'いま混み合っています。少し待ってからもう一度試してください。', task: true });
  assert.deepEqual(task('task_timeout', 504), { state: 'checking', text: '時間内に終わりませんでした。少し待ってからもう一度試すか、操作を減らしてください。', task: true });
  assert.deepEqual(task('task_out_of_memory', 500), { state: 'checking', text: 'この形は大きすぎて処理できませんでした。操作を減らすか、取り消してください。', task: true, noRetry: true });
  assert.deepEqual(task('task_unlimited', 503), { state: 'rejected', text: 'このサーバーでは加工を実行できません。', retry: false, task: true });
  for (const code of Object.keys(TASK_TEXT)) assert.doesNotMatch(task(code, 500).text, /worker|<b>|サーバーの文/);
  assert.deepEqual(Object.keys(TASK_TEXT).sort(), ['task_busy', 'task_out_of_memory', 'task_timeout', 'task_unlimited']);
  // 知らない task_* は、一般の「開けませんでした」（サーバーの文は出さない）
  assert.equal(failureState(new ApiError('task_failed', 'x', 500)).text, 'この形を開けませんでした。');
  // 既存の区分は変わらない
  assert.equal(failureState(new ApiError('offline', 'x')).state, 'checking');
  assert.equal(failureState(new ApiError('offline', 'x')).task, undefined);
});

test('書き出し（21-C）: 入口の条件・文言・ファイル名・ファイルの確認', () => {
  const ok = { sized: true, exportable: true, blocking: [], dimensions: [1, 1, 1] };
  assert.equal(exportOffered(ok), true);
  assert.equal(exportOffered({ ...ok, exportable: false, blocking: ['build'] }), false);
  assert.equal(exportOffered({ ...ok, sized: false }), false, '大きさ未指定では出さない（exportable が真でも）');
  assert.equal(exportOffered(null), false);
  assert.equal(EXPORT_NOTE, '作品に保存・STL / GLB の書き出しができます');
  assert.equal(stageLabel(ok), '3D プレビュー（模擬の形。STL / GLB を書き出せます）', '確かめていない形は、作品に保存できるとは言わない');
  assert.equal(stageLabel({ ...ok, confirmed: true }, { save: { kind: 'offer' } }), '3D プレビュー（模擬の形。作品に保存・STL / GLB の書き出しができます）');
  assert.equal(stageLabel({ ...ok, confirmed: true }, { save: { kind: 'saved', seq: 1 } }), '3D プレビュー（模擬の形。作品の v1 として保存済み・STL / GLB を書き出せます）');
  assert.equal(stageLabel({ ...ok, confirmed: true }), '3D プレビュー（模擬の形。STL / GLB を書き出せます）', '保存の欄の状態が無ければ、書き出しだけ');
  assert.equal(stageLabel(ok, { stale: true, save: { kind: 'offer' } }), '3D プレビュー（模擬の形。保存・書き出しはできません）', '表示が古ければ、保存の欄の状態にかかわらず言わない');
  assert.equal(stageLabel(ok, { stale: true }), '3D プレビュー（模擬の形。保存・書き出しはできません）', '表示が古いときは書き出せるとは言わない');
  assert.equal(stageLabel({ ...ok, exportable: false }), '3D プレビュー（模擬の形。保存・書き出しはできません）');
  assert.equal(exportBlockedText(['build', 'thin']), '書き出せません（造形範囲に収まりません・平均の厚みの目安が薄すぎます）。');
  assert.equal(exportFileName('猫の置物', 'stl'), '猫の置物-mock.stl', '模擬と分かる名前');
  assert.equal(exportFileName('a/b:c', 'glb'), 'abc-mock.glb', '使えない文字は除く');
  assert.deepEqual(EXPORT_TYPES, { stl: 'model/stl', glb: 'model/gltf-binary' });
  // ファイルの確認
  const stl = new ArrayBuffer(84 + 50 * 2);
  new DataView(stl).setUint32(80, 2, true);
  assert.equal(checkModelFile(stl, 'stl'), true);
  assert.equal(checkModelFile(stl.slice(0, 100), 'stl'), false, '長さが面の数と合わない');
  assert.equal(checkModelFile(new ArrayBuffer(84), 'stl'), false, '面が無い');
  const glb = new ArrayBuffer(24);
  const dv = new DataView(glb);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, 24, true);
  assert.equal(checkModelFile(glb, 'glb'), true);
  dv.setUint32(0, 0, true);
  assert.equal(checkModelFile(glb, 'glb'), false, 'magic が違う');
  assert.equal(checkModelFile('glTF', 'glb'), false);
  assert.equal(checkModelFile(glb, 'obj'), false);
});

test('書き出しの失敗: 422 は理由を GET し直して出す／それ以外はサーバーの文を出さず、いつも「ファイルは渡していません」', () => {
  assert.deepEqual(exportFailure(new ApiError('not_exportable', 'サーバーの文（blocking は含まれない）', 422)), { kind: 'blocked' });
  assert.equal(exportFailure(new ApiError('not_found', 'x', 404)).kind, 'gone');
  for (const [code, status] of [['offline', 0], ['timeout', 0], ['task_busy', 503], ['task_timeout', 504], ['task_out_of_memory', 500], ['task_unlimited', 503], ['asset_broken', 500], ['http_error', 500], ['invalid_file', 0], ['invalid_response', 0]]) {
    const failed = exportFailure(new ApiError(code, 'SERVER-SECRET-TEXT', status));
    assert.equal(failed.kind, 'failed', code);
    assert.ok(!failed.text.includes('SERVER-SECRET-TEXT'), `${code}: サーバーの文を出さない`);
    assert.match(failed.text, /ファイルは渡していません|渡していません/, code);
  }
  assert.match(exportFailure(new ApiError('offline', 'x')).text, /もう一度試せます/);
  assert.doesNotMatch(exportFailure(new ApiError('task_out_of_memory', 'x', 500)).text, /もう一度試せます/, '再試行は勧めない');
  assert.doesNotMatch(exportFailure(new ApiError('task_unlimited', 'x', 503)).text, /もう一度試せます/);
  assert.equal(exportFailure(new Error('x')).kind, 'failed');
});

test('書き出し（21-C 修正）: 次の操作つきの文・大きさを合わせた直後の文・応答の形が違うときの文', () => {
  assert.equal(exportBlockedNext(['build']), '大きさを小さく合わせ直すか、操作を取り消してください。');
  assert.equal(exportBlockedNext(['thin']), '操作を取り消すと、書き出せる形に戻ることがあります。');
  assert.ok(!/\d/.test(exportBlockedNext(['build'])), '造形範囲の数値は、画面が持たないので書かない');
  const ok = { sized: true, exportable: true, blocking: [], dimensions: [1, 1, 1] };
  assert.equal(exportAfterScale(ok), '下の「書き出し」から STL / GLB を書き出せます。');
  assert.equal(exportAfterScale(ok, { kind: 'other' }), '下の「書き出し」から STL / GLB を書き出せます。', '保存のボタンが出ていなければ、書き出しだけ');
  assert.equal(exportAfterScale(ok, { kind: 'offer' }), '下の「作品に保存」「書き出し」から、作品に保存・STL / GLB の書き出しができます。', '保存のボタンが出る形は、保存もできると言う');
  assert.equal(exportAfterScale({ ...ok, exportable: false, blocking: ['build'] }, { kind: 'offer' }), '書き出せません（造形範囲に収まりません）。');
  assert.equal(exportAfterScale({ ...ok, exportable: false, blocking: ['build'] }), '書き出せません（造形範囲に収まりません）。');
  assert.equal(exportAfterScale({ ...ok, sized: false, exportable: false, blocking: ['unsized'] }), '');
  assert.equal(EXPORT_STALE_NEXT, '「もう一度確かめる」で、表示を取り直せます。');
  assert.equal(EXPORT_AGAIN, 'もう一度押すと、最新の形を書き出せます。');
  assert.equal(EXPORT_ABORTED, '書き出しを中止しました（ファイルは渡していません）。');
  // asset の応答の形が違うときは、ファイルの形の文ではない
  const asset = exportFailure(new ApiError('invalid_asset', 'x'));
  assert.deepEqual(asset, { kind: 'failed', text: EXPORT_BAD_ASSET });
  assert.ok(!/ファイルの形/.test(asset.text));
  assert.match(exportFailure(new ApiError('invalid_file', 'x')).text, /受け取ったファイルの形が想定と違う/);
});

test('書き出しの可否・理由が preview と GET の結果で食い違えば、preview を取り直す（開き直しで自己交差の検査がやり直されたとき）', () => {
  const preview = (exportable, blocking) => ({ exportable, report: { level: blocking.length ? 'error' : 'ok', blocking, unverified: [] } });
  const view = (exportable, blocking) => ({ exportable, blocking });
  // 同じ判定なら取り直さない
  assert.equal(verdictDiffers(preview(false, ['self_intersection_unchecked']), view(false, ['self_intersection_unchecked'])), false);
  assert.equal(verdictDiffers(preview(true, []), view(true, [])), false);
  // 検査をやり直して判定が変わった（検査できなかった → 書き出せる / 交差あり）
  assert.equal(verdictDiffers(preview(false, ['self_intersection_unchecked']), view(true, [])), true);
  assert.equal(verdictDiffers(preview(false, ['self_intersection_unchecked']), view(false, ['self_intersection'])), true);
  assert.equal(verdictDiffers(preview(false, ['unsized', 'self_intersection_unchecked']), view(false, ['unsized'])), true);
  // preview の形が欠けていても、食い違いとして扱う（取り直す側）
  assert.equal(verdictDiffers(undefined, view(true, [])), true);
});

test('genSetOperations: baseToken があるときだけ本文に入れる（文字列以外は入れない）。読むのは api.js の PUT だけ', async () => {
  const { api } = await import('../web/js/api.js');
  const bodies = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { bodies.push({ url, method: init.method, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({}), headers: new Headers() }; };
  try {
    const token = 'a'.repeat(64);
    await api.genSetOperations('id1', [{ op: 'orient', up: '+x' }], undefined, { baseToken: token });
    await api.genSetOperations('id1', [], undefined, {});
    await api.genSetOperations('id1', []);
    await api.genSetOperations('id1', [], undefined, { baseToken: undefined });
  } finally { globalThis.fetch = real; }
  assert.deepEqual(bodies.map((b) => b.method), ['PUT', 'PUT', 'PUT', 'PUT']);
  assert.deepEqual(bodies[0].body, { operations: [{ op: 'orient', up: '+x' }], baseToken: 'a'.repeat(64) });
  for (const b of bodies.slice(1)) assert.deepEqual(b.body, { operations: [] }, 'baseToken なしは従来の本文');
});

test('別の画面で変更されていたときの「足していません」の文（7 種）は、ボタン・反映の文の言葉と対で、固定', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(DONE).map(([key, value]) => [key, value.declined])), {
    scale: '大きさは合わせていません。',
    orient: '向きは足していません。',
    undo: '取り消していません。',
    reset: '元の形には戻していません。',
    repair: '修復は足していません。',
    flatten: '底面は平らにしていません。',
    drill: '穴はあけていません。',
  });
});

test('確認の間に画面の内容が変わったときの文（確認つきの 2 加工）は固定。確認のない加工には無い', () => {
  assert.equal(heldText(DONE.flatten.held), '確認の間に画面の内容が変わったため、底を切り落としていません。最新の一覧を確かめてから、もう一度操作してください。');
  assert.equal(heldText(DONE.reset.held), '確認の間に画面の内容が変わったため、元の形に戻していません。最新の一覧を確かめてから、もう一度操作してください。');
  assert.deepEqual(Object.keys(DONE).filter((key) => DONE[key].held !== undefined), ['reset', 'flatten']);
});
