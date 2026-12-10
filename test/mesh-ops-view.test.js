// 大きさ・加工のパネルの判定（web/js/mesh-ops.js の純粋な関数）。サーバーの実際の応答（鍵・外部通信なし）から確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { HEAVY_OPERATIONS, OPERATIONS_MAX as SHARED_MAX, SIZE_RANGE as SHARED_SIZE, validateOperations } from '../shared/mesh/asset.js';
import { REPAIR_STEPS } from '../shared/mesh/repair.js';
import { ApiError } from '../web/js/api-error.js';
import {
  AXIS_LABEL, CONFLICT_TEXT, KEEP_TEXT, OPERATIONS_MAX, REJECTED_TEXT, SAVE_TEXT, SIZE_RANGE, STALE_TEXT, UPS, blockedText, cleared, dockParts, failureState, issueRows, operationLabel, operationRows, readAssetView, readSizeEntry,
  sizeText, sizingOf, withOrient, withScale, withoutLast,
} from '../web/js/mesh-ops.js';
import { blockingText, dockStatusParts, readJob, validatePreview } from '../web/js/gen.js';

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
    assert.deepEqual(Object.keys(view).sort(), ['blocking', 'dimensions', 'exportable', 'id', 'issues', 'mock', 'name', 'operations', 'sized', 'steps', 'unverified', 'updatedAt']);
    assert.equal(sizeText(sizingOf(view)), '大きさ未指定（単位なし）', '単位が無いので数字を出さない');
    assert.equal(blockedText(sizingOf(view)), 'この形は保存・書き出しできません', '未指定でも常に同じ文（21-A には書き出しが無い）');
    assert.ok(view.issues.some((issue) => issue.id === 'unsized' && issue.level === 'error'));
    // PUT の応答も同じ形
    const put = await t.put([{ op: 'orient', up: '+x' }, { op: 'scale', axis: 'longest', to: 100 }]);
    assert.equal(put.status, 200);
    const sized = readAssetView(put.data, t.id);
    assert.ok(sized);
    assert.equal(sized.sized, true);
    assert.equal(sized.exportable, true);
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
    assert.ok(big.issues.some((issue) => issue.id === 'build' && issue.level === 'error'));
    assert.deepEqual(issueRows(big).find((row) => /造形範囲/.test(row.text)), { level: 'error', text: big.issues.find((issue) => issue.id === 'build').text }, '造形範囲の超過は「問題」の行に出る');
    assert.deepEqual(dockParts(sizingOf(big)), ['この形は保存・書き出しできません'], 'sized / exportable によらず同じ文');
    assert.deepEqual(dockParts(sizingOf(sized)), ['この形は保存・書き出しできません']);
    assert.equal(dockParts(sizingOf(view)), null, '未指定は gen.js の文に任せる');
    assert.deepEqual(dockParts(sizingOf(sized), { stale: true }), ['形の表示を更新できませんでした', 'この形は保存・書き出しできません'], '形を取り直せていないときは、mm を出さない');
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
    for (const key of ['id', 'asset', 'steps', 'report', 'updatedAt']) assert.equal(mutate((a) => { delete a[key]; }), null, `${key} が無い`);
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
    const view = readAssetView(raw, t.id);
    assert.ok(view);
    assert.deepEqual(operationRows(view).map((row) => row.label), ['修復（clean・holes）', '大きさ: 高さ（z）を 50 mm に', '底面を 2 mm 平らにする', '穴あけ: z 向き・直径 5 mm', '伸縮: 1 × 1 × 2 倍']);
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
  assert.equal(withOrient(flat, '+x').ok, true);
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
      [withScale(list, { axis: 'longest', to: 120 }), { op: 'scale', axis: 'longest', to: 120 }],
      [withScale(list, { axis: 'z', to: 5 }), { op: 'scale', axis: 'z', to: 5 }],
      [withOrient(list, '+y'), { op: 'orient', up: '+y' }],
      [withOrient(list, '-x'), { op: 'orient', up: '-x' }],
    ]) {
      assert.equal(built.ok, validateOperations([...list, op]).ok, `${JSON.stringify(list)} + ${JSON.stringify(op)}`);
      if (built.ok) assert.deepEqual(built.operations.at(-1), op);
    }
  }
  assert.ok(valid > 500 && invalid > 500, `有効 ${valid} 件・無効 ${invalid} 件を調べた`);
  // 16 件の境界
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
  assert.equal(KEEP_TEXT, '作品には保存されません。再読み込みすると、この形と加工の内容は開けなくなります。');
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
    assert.equal(blockedText(sizing), 'この形は保存・書き出しできません', '書き出しの文は 1 か所・常に同じ');
  }
  // 大きさ未指定の文は変えない
  const preview = validatePreview({
    id: '11111111-2222-3333-4444-555555555555', displayOnly: true, exportable: false, sized: false, unit: null, name: 'x', color: '#aabbcc', mock: true,
    mesh: { v: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], f: [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]] },
    counts: { triangles: 4, vertices: 4 }, report: { level: 'error', blocking: ['unsized'], unverified: [] },
  }).preview;
  assert.deepEqual(dockStatusParts(preview), ['この形は保存・書き出しできません', '大きさ未指定']);
  assert.equal(operationLabel({ op: 'scale', axis: 'longest', to: 100 }), '大きさ: 長辺を 100 mm に');
});
