// 自由造形の API（/api/gen）。模擬のプロバイダーと、有料の方式を模した偽物だけを使う（鍵・外部通信なし）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { AppError } from '../server/errors.js';
import { defineProvider } from '../shared/gen/providers.js';
import { parseMesh } from '../shared/mesh/formats.js';
import { checkMesh } from '../shared/mesh/check.js';
import { toGlb } from '../shared/geometry/export.js';
import { blobMesh } from '../server/gen/mock.js';
import { PREVIEW_MAX_TRIANGLES, PREVIEW_MAX_VERTICES } from '../server/gen/api.js';

const key = (n) => `test-key-${String(n).padStart(4, '0')}`;
const goodBytes = () => new Uint8Array(toGlb(blobMesh(3)));

/** 有料の方式を模した偽物。呼ばれた回数を数える（実際の通信はしない）。 */
function fakePaid({ id = 'fake-paid', costUsd = 0.5, generate, ...extra } = {}) {
  const provider = {
    calls: 0,
    descriptor: defineProvider({ id, tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd, available: true, sendsDataOut: true, ...extra }),
    async generate(input) {
      provider.calls += 1;
      return generate ? generate(input) : { bytes: goodBytes(), model: 'fake-model-1', costUsd: 0.2, license: 'test licence' };
    },
  };
  return provider;
}
const usage = (app) => app.db.prepare('SELECT provider, model, cost_usd, estimated, status FROM usage ORDER BY id').all().map((row) => ({ ...row }));

test('方式の一覧と提案: 費用は発生せず、有料の方式は「承認が要る選択肢」として返るだけ', async () => {
  const app = await startTestApp({ genProviders: [fakePaid()] });
  try {
    const list = await app.call('GET', '/api/gen/providers');
    assert.equal(list.status, 200);
    assert.deepEqual(list.data.tiers.map((tier) => tier.id), ['precision', 'creative', 'ultra']);
    assert.deepEqual(list.data.providers.map((p) => [p.id, p.tier, p.paid, p.mock, p.estimatedUsd]), [['precision', 'precision', false, false, 0], ['mock-creative', 'creative', false, true, 0], ['fake-paid', 'ultra', true, false, 0.5]]);
    assert.deepEqual(list.data.budget, { remainingUsd: 20, providerRemainingUsd: { 'fake-paid': 5 } });

    const functional = await app.call('POST', '/api/gen/plan', { prompt: '直径 120mm の鉢カバー' });
    assert.equal(functional.data.route.decision.providerId, 'precision');
    assert.equal(functional.data.intentBy, 'mock-rules');
    const freeform = await app.call('POST', '/api/gen/plan', { prompt: '猫の置物を細部まで' });
    assert.equal(freeform.data.intent.need, 'freeform');
    assert.equal(freeform.data.route.wanted, 'ultra');
    assert.equal(freeform.data.route.decision.providerId, 'mock-creative');
    assert.deepEqual(freeform.data.route.offers.map((offer) => [offer.providerId, offer.estimatedUsd, offer.requires, offer.blocked]), [['fake-paid', 0.5, 'approval', null]]);
    assert.deepEqual(usage(app), [], '提案だけでは何も記録されない（何も呼んでいない）');
    assert.equal((await app.call('POST', '/api/gen/plan', { prompt: '猫', preference: 'best' })).status, 400);
    assert.equal((await app.call('POST', '/api/gen/plan', { prompt: '猫', approval: { providerId: 'fake-paid' } })).status, 400);
    assert.equal((await app.call('POST', '/api/gen/plan', { prompt: '猫', extra: 1 })).status, 400);
    assert.equal((await app.call('POST', '/api/gen/plan', { prompt: '' })).status, 400);
  } finally { await app.close(); }
});

test('模擬の自由造形: 生成 → 検査（大きさ未指定は書き出し不可）→ 大きさを合わせる → 書き出し。生成はやり直さない', async () => {
  const app = await startTestApp();
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(1) });
    assert.equal(created.status, 201);
    const { job, asset } = created.data;
    assert.deepEqual([job.status, job.provider, job.tier, job.mock, job.paid, job.costUsd, job.model], ['succeeded', 'mock-creative', 'creative', true, false, 0, 'mock-blob-v1']);
    assert.match(job.note, /模擬/);
    assert.equal(asset.asset.format, 'form-mesh-asset');
    assert.deepEqual([asset.asset.source.provider, asset.asset.source.mock, asset.asset.source.prompt, asset.asset.source.costUsd], ['mock-creative', true, '猫の置物', 0]);
    assert.match(asset.asset.original.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual([asset.report.kind, asset.report.editable, asset.report.exportable, asset.report.blocking], ['mesh-asset', 'operations-only', false, ['unsized']]);
    assert.ok(asset.report.unverified.includes('肉厚'));
    // 生成されたままの数値は 1 前後（単位なし）。mm としては扱わない
    assert.ok(Math.max(...asset.asset.original.size) < 5);

    const blocked = await app.call('GET', `/api/gen/assets/${job.assetId}/model.stl`);
    assert.deepEqual([blocked.status, blocked.data.error.code], [422, 'not_exportable']);

    // 旧画面（baseToken を送らない本文）は 400 で何も書かない。画面を読み込み直す案内の固定の文
    const before = app.db.prepare('SELECT doc_json, updated_at, confirmed_json FROM mesh_assets WHERE id = ?').get(job.assetId);
    const legacy = await app.call('PUT', `/api/gen/assets/${job.assetId}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }], baseToken: undefined });
    assert.deepEqual([legacy.status, legacy.data.error.code], [400, 'invalid_request']);
    assert.match(legacy.data.error.message, /読み込み直してください/);
    assert.deepEqual(app.db.prepare('SELECT doc_json, updated_at, confirmed_json FROM mesh_assets WHERE id = ?').get(job.assetId), before);

    const sized = await app.call('PUT', `/api/gen/assets/${job.assetId}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] });
    assert.equal(sized.status, 200);
    assert.deepEqual([sized.data.asset.report.exportable, sized.data.asset.report.metrics.dimensions[2]], [true, 90]);
    assert.equal(sized.data.asset.asset.original.sha256, asset.asset.original.sha256, '元のメッシュは同じ');

    const stl = await app.call('GET', `/api/gen/assets/${job.assetId}/model.stl`);
    assert.equal(stl.status, 200);
    assert.equal(stl.headers.get('content-type'), 'model/stl');
    assert.match(stl.headers.get('content-disposition'), /filename\*=UTF-8''%E7%8C%AB/);
    const check = checkMesh(parseMesh(new Uint8Array(stl.data)).mesh);
    assert.equal(check.watertight, true);
    assert.ok(Math.abs(check.dimensions[2] - 90) < 1e-3);
    const glbFile = await app.call('GET', `/api/gen/assets/${job.assetId}/model.glb`);
    assert.equal(glbFile.status, 200);
    assert.ok(Math.abs(checkMesh(parseMesh(new Uint8Array(glbFile.data)).mesh).dimensions[2] - 0.09) < 1e-5);

    // 造形範囲を超える大きさ・不正な操作
    const tooBig = await app.call('PUT', `/api/gen/assets/${job.assetId}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 500 }] });
    assert.deepEqual(tooBig.data.asset.report.blocking, ['build']);
    assert.equal((await app.call('GET', `/api/gen/assets/${job.assetId}/model.stl`)).status, 422);
    assert.equal((await app.call('PUT', `/api/gen/assets/${job.assetId}/operations`, { operations: [{ op: 'eval', code: '1' }] })).status, 400);
    // 操作を空にすれば、生成直後の状態に戻る
    const reset = await app.call('PUT', `/api/gen/assets/${job.assetId}/operations`, { operations: [] });
    assert.deepEqual(reset.data.asset.report.metrics.dimensions, asset.report.metrics.dimensions);

    // ここまでで、生成（プロバイダーの呼び出し）は最初の 1 回だけ
    assert.deepEqual(usage(app), [{ provider: 'mock', model: 'mock-blob-v1', cost_usd: 0, estimated: 0, status: 'ok' }]);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 1);
    assert.equal((await app.call('GET', `/api/gen/jobs/${job.id}`)).data.job.status, 'succeeded');
    assert.equal((await app.call('GET', '/api/gen/jobs/00000000-0000-0000-0000-000000000000')).status, 404);
    assert.equal((await app.call('GET', '/api/gen/assets/00000000-0000-0000-0000-000000000000')).status, 404);
  } finally { await app.close(); }
});

test('入力の検証: 精密設計はこの API では作らない。未知の方式・不正な冪等キー・未知の項目は拒否する', async () => {
  const app = await startTestApp();
  try {
    const post = (body) => app.call('POST', '/api/gen/jobs', body);
    assert.deepEqual([(await post({ prompt: '鉢', providerId: 'precision', idempotencyKey: key(1) })).status], [400]);
    assert.equal((await post({ prompt: '猫', providerId: 'nope', idempotencyKey: key(2) })).data.error.code, 'unknown_provider');
    assert.equal((await post({ prompt: '猫', providerId: 'mock-creative', idempotencyKey: 'short' })).status, 400);
    assert.equal((await post({ prompt: '猫', providerId: 'mock-creative' })).status, 400);
    assert.equal((await post({ prompt: '', providerId: 'mock-creative', idempotencyKey: key(3) })).status, 400);
    assert.equal((await post({ prompt: '猫', providerId: 'mock-creative', idempotencyKey: key(4), spec: {} })).status, 400);
    assert.equal((await post({ prompt: '猫', providerId: 'mock-creative', idempotencyKey: key(5), approval: 'yes' })).status, 400);
    assert.equal((await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'mock-creative', idempotencyKey: key(6) }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 0);
  } finally { await app.close(); }
});

test('FORM_GEN_CREATIVE=off: 自由造形の方式は無く、依頼は精密設計へ倒れる（有料へは切り替わらない）', async () => {
  const paid = fakePaid();
  const app = await startTestApp({ env: { FORM_GEN_CREATIVE: 'off' }, genProviders: [paid] });
  try {
    const plan = await app.call('POST', '/api/gen/plan', { prompt: 'ドラゴンのフィギュアを高品質で' });
    assert.deepEqual([plan.data.route.decision.providerId, plan.data.route.degraded, plan.data.route.offers.length], ['precision', true, 1]);
    assert.equal((await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'mock-creative', idempotencyKey: key(1) })).status, 404);
    assert.equal(paid.calls, 0);
  } finally { await app.close(); }
});

test('有料の方式: 承認が無い・形が違う・額が足りないときは、呼ばずに拒否する', async () => {
  const paid = fakePaid();
  const app = await startTestApp({ genProviders: [paid] });
  try {
    const post = (approval, n) => app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'fake-paid', idempotencyKey: key(n), ...(approval === undefined ? {} : { approval }) });
    assert.deepEqual([(await post(undefined, 1)).status, (await post(undefined, 1)).data.error.code], [403, 'approval_required']);
    assert.equal((await post(null, 2)).data.error.code, 'approval_required');
    assert.equal((await post({ providerId: 'mock-creative', maxUsd: 5 }, 3)).data.error.code, 'approval_required', '別の方式への承認は使えない');
    assert.deepEqual([(await post({ providerId: 'fake-paid', maxUsd: 0.49 }, 4)).status, (await post({ providerId: 'fake-paid', maxUsd: 0.49 }, 4)).data.error.code], [403, 'over_approved']);
    assert.equal((await post({ providerId: 'fake-paid', maxUsd: 0 }, 5)).status, 400);
    assert.equal((await post({ providerId: 'fake-paid', maxUsd: '1' }, 6)).status, 400);
    assert.equal((await post({ providerId: 'fake-paid', maxUsd: 1, always: true }, 7)).status, 400, '「今後も許可」のような項目は無い');
    assert.equal(paid.calls, 0);
    assert.deepEqual(usage(app), []);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 0);
  } finally { await app.close(); }
});

test('有料の方式: 承認つきで 1 回だけ実行し、実費を記録する。同じ冪等キーの再送では呼び直さない', async () => {
  const paid = fakePaid();
  const app = await startTestApp({ genProviders: [paid] });
  try {
    const body = { prompt: '猫の置物', providerId: 'fake-paid', idempotencyKey: key(1), approval: { providerId: 'fake-paid', maxUsd: 0.5 } };
    const first = await app.call('POST', '/api/gen/jobs', body);
    assert.equal(first.status, 201);
    assert.deepEqual([first.data.job.status, first.data.job.paid, first.data.job.estimatedUsd, first.data.job.costUsd, first.data.job.costEstimated, first.data.replayed], ['succeeded', true, 0.5, 0.2, false, false]);
    assert.deepEqual([first.data.asset.asset.source.tier, first.data.asset.asset.source.costUsd, first.data.asset.asset.source.license], ['ultra', 0.2, 'test licence']);
    assert.deepEqual(first.data.budget, { remainingUsd: 19.8, providerRemainingUsd: { 'fake-paid': 4.8 } });
    // 再送（通信の再試行・二重タップ）: 同じジョブが返り、プロバイダーは呼ばれず、費用も増えない
    const again = await app.call('POST', '/api/gen/jobs', body);
    assert.deepEqual([again.status, again.data.replayed, again.data.job.id, again.data.asset.id], [200, true, first.data.job.id, first.data.asset.id]);
    // 承認を付けずに同じキーを送っても、新しい実行にはならない
    const bare = await app.call('POST', '/api/gen/jobs', { ...body, approval: undefined });
    assert.equal(bare.data.job.id, first.data.job.id);
    assert.equal(paid.calls, 1);
    assert.deepEqual(usage(app), [{ provider: 'fake-paid', model: 'fake-model-1', cost_usd: 0.2, estimated: 0, status: 'ok' }]);
    // 同じキーを別の内容で使うのは誤り
    const conflict = await app.call('POST', '/api/gen/jobs', { ...body, prompt: '犬の置物' });
    assert.deepEqual([conflict.status, conflict.data.error.code], [409, 'idempotency_conflict']);
    assert.equal(paid.calls, 1);
  } finally { await app.close(); }
});

test('冪等キー: 参考画像も依頼の一部。画像の追加・差し替え・削除は idempotency_conflict、同じ画像の再送は replayed', async () => {
  const PNG_A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const bytesB = Buffer.from(PNG_A, 'base64');
  bytesB[19] = 2; // 幅 2px（別の画像）
  const imgA = { mediaType: 'image/png', data: PNG_A };
  const imgB = { mediaType: 'image/png', data: bytesB.toString('base64') };
  const app = await startTestApp();
  try {
    const send = (n, image) => app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(n), ...(image ? { image } : {}) });
    const code = (r) => [r.status, r.data.error?.code];
    // (a) 画像なし → 画像あり
    assert.equal((await send(1)).status, 201);
    assert.deepEqual(code(await send(1, imgA)), [409, 'idempotency_conflict']);
    // (b) 画像 A → 画像 B
    const first = await send(2, imgA);
    assert.equal(first.status, 201);
    assert.deepEqual(code(await send(2, imgB)), [409, 'idempotency_conflict']);
    // (c) 画像あり → 画像なし
    assert.deepEqual(code(await send(2)), [409, 'idempotency_conflict']);
    // (d) 同じ画像の再送、画像なしの再送
    const again = await send(2, imgA);
    assert.deepEqual([again.status, again.data.replayed, again.data.job.id], [200, true, first.data.job.id]);
    assert.deepEqual([(await send(1)).status, (await send(1)).data.replayed], [200, true]);
    // 保存するのはハッシュだけ（画像の実体は DB に無い）
    const row = app.db.prepare('SELECT image_sha256 FROM gen_jobs WHERE idempotency_key = ?').get(key(2));
    assert.match(row.image_sha256, /^[0-9a-f]{64}$/);
    // 旧い行（ハッシュ列が NULL）は、画像の有無だけで照合する
    app.db.prepare('UPDATE gen_jobs SET image_sha256 = NULL WHERE idempotency_key = ?').run(key(2));
    assert.equal((await send(2, imgB)).status, 200);
    assert.deepEqual(code(await send(2)), [409, 'idempotency_conflict']);
  } finally { await app.close(); }
});

test('有料の方式: 月間予算・方式ごとの上限を超える実行は、呼ぶ前に止める', async () => {
  const paid = fakePaid({ generate: async () => ({ bytes: goodBytes(), model: 'fake-model-1' }) }); // 実費の報告なし → 見積もり額で記録
  const app = await startTestApp({ env: { FORM_GEN_PROVIDER_MONTHLY_CAP_USD: '1.2' }, genProviders: [paid] });
  try {
    const post = (n) => app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'fake-paid', idempotencyKey: key(n), approval: { providerId: 'fake-paid', maxUsd: 1 } });
    const one = await post(1);
    assert.deepEqual([one.status, one.data.job.costUsd, one.data.job.costEstimated], [201, 0.5, true]);
    assert.equal((await post(2)).status, 201);
    const third = await post(3);
    assert.deepEqual([third.status, third.data.error.code], [402, 'over_provider_cap']);
    assert.equal(paid.calls, 2);
    const plan = await app.call('POST', '/api/gen/plan', { prompt: '猫の置物', approval: { providerId: 'fake-paid', maxUsd: 1 } });
    assert.equal(plan.data.route.decision.paid, false);
    assert.equal(plan.data.route.approvalRejected.code, 'over_provider_cap');
    assert.equal(plan.data.route.offers[0].blocked.code, 'over_provider_cap');
  } finally { await app.close(); }

  const expensive = fakePaid({ costUsd: 3 });
  const tight = await startTestApp({ env: { FORM_AI_MONTHLY_BUDGET_USD: '2' }, genProviders: [expensive] });
  try {
    const over = await tight.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'fake-paid', idempotencyKey: key(1), approval: { providerId: 'fake-paid', maxUsd: 10 } });
    assert.deepEqual([over.status, over.data.error.code], [402, 'over_budget']);
    assert.equal(expensive.calls, 0);
  } finally { await tight.close(); }

  const unknownCost = fakePaid({ costUsd: null });
  const noPrice = await startTestApp({ genProviders: [unknownCost] });
  try {
    const refused = await noPrice.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'fake-paid', idempotencyKey: key(1), approval: { providerId: 'fake-paid', maxUsd: 10 } });
    assert.deepEqual([refused.status, refused.data.error.code], [402, 'cost_unknown']);
    assert.equal(unknownCost.calls, 0);
  } finally { await noPrice.close(); }
});

test('有料の方式の失敗: 課金なしと明示されたときだけ 0。不明なら最大の費用。自動の再試行・別方式への切り替えはしない', async () => {
  const outcomes = [
    [() => { throw new AppError(502, 'upstream_error', '相手側のエラー', { billed: 'none' }); }, 'upstream_error', 0, 0],
    [() => { throw new AppError(502, 'upstream_error', '相手側のエラー', { costUsd: 0.1 }); }, 'upstream_error', 0.1, 0],
    [() => { throw new AppError(502, 'upstream_error', '相手側のエラー'); }, 'upstream_error', 0.5, 1],
    [() => { throw new Error('socket hang up: secret-token-123'); }, 'gen_failed', 0.5, 1],
    [async () => ({ bytes: new TextEncoder().encode('<html>error</html>'), model: 'm', costUsd: 0.3 }), 'invalid_output', 0.3, 0],
    [async () => ({ model: 'm' }), 'invalid_output', 0.5, 1],
    [async () => ({ bytes: new Uint8Array(toGlb(blobMesh(3))).fill(0xff, 40, 80), model: 'm' }), 'invalid_output', 0.5, 1],
  ];
  for (const [generate, code, cost, estimated] of outcomes) {
    const paid = fakePaid({ generate });
    const app = await startTestApp({ genProviders: [paid] });
    try {
      const body = { prompt: '猫の置物', providerId: 'fake-paid', idempotencyKey: key(1), approval: { providerId: 'fake-paid', maxUsd: 0.5 } };
      const failed = await app.call('POST', '/api/gen/jobs', body);
      assert.equal(failed.status, 201, code);
      assert.deepEqual([failed.data.job.status, failed.data.job.error.code, failed.data.job.costUsd, failed.data.job.costEstimated, failed.data.asset], ['failed', code, cost, estimated === 1, null], code);
      assert.equal(JSON.stringify(failed.data).includes('secret-token'), false, '内部のエラー文を利用者へ返さない');
      assert.equal(paid.calls, 1, '再試行しない');
      const rows = usage(app);
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].provider, rows[0].cost_usd, rows[0].estimated], ['fake-paid', cost, estimated]);
      assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM mesh_assets').get().n, 0, '壊れた出力は保存しない');
      // 同じキーでの再送は、失敗したジョブを返すだけ（もう一度課金される呼び出しはしない）
      const again = await app.call('POST', '/api/gen/jobs', body);
      assert.deepEqual([again.data.replayed, again.data.job.status], [true, 'failed']);
      assert.equal(paid.calls, 1);
    } finally { await app.close(); }
  }
});

test('時間切れ: 相手側で処理が続いているかもしれないので、最大の費用で記録して閉じる', async () => {
  let aborted = false;
  const paid = fakePaid({ generate: ({ signal }) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }) });
  const app = await startTestApp({ env: { FORM_GEN_TIMEOUT_MS: '1000' }, genProviders: [paid] });
  try {
    const out = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'fake-paid', idempotencyKey: key(1), approval: { providerId: 'fake-paid', maxUsd: 0.5 } });
    assert.deepEqual([out.data.job.status, out.data.job.error.code, out.data.job.costUsd, out.data.job.costEstimated], ['failed', 'gen_timeout', 0.5, true]);
    assert.equal(aborted, true, 'プロバイダーへ中止を伝える');
    // 終わったあとは、次の生成を受け付ける
    assert.equal((await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(2) })).status, 201);
  } finally { await app.close(); }
});

test('同時実行と中断: 生成は 1 つずつ。止まったジョブは、起動時に「中断」として閉じ、予約した費用は残す', async () => {
  let release;
  const paid = fakePaid({ generate: () => new Promise((resolve) => { release = () => resolve({ bytes: goodBytes(), model: 'm', costUsd: 0.2 }); }) });
  const app = await startTestApp({ genProviders: [paid] });
  try {
    const approval = { providerId: 'fake-paid', maxUsd: 0.5 };
    const running = app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'fake-paid', idempotencyKey: key(1), approval });
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    // 実行中: 予約（最大の費用）が書き込まれている
    assert.deepEqual(usage(app), [{ provider: 'fake-paid', model: 'pending', cost_usd: 0.5, estimated: 1, status: 'reserved' }]);
    const busy = await app.call('POST', '/api/gen/jobs', { prompt: '犬の置物', providerId: 'mock-creative', idempotencyKey: key(2) });
    assert.deepEqual([busy.status, busy.data.error.code], [429, 'busy']);
    // 同じキーの再送は、実行中のジョブを返す（二重に始めない）
    const dup = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'fake-paid', idempotencyKey: key(1), approval });
    assert.deepEqual([dup.status, dup.data.replayed, dup.data.job.status], [200, true, 'running']);
    release();
    assert.equal((await running).data.job.status, 'succeeded');
    assert.equal(paid.calls, 1);

    // プロセスが途中で止まった状況を作る: running のままの行と、予約のままの利用記録
    app.db.prepare("INSERT INTO gen_jobs (id, idempotency_key, provider, tier, status, prompt, estimated_usd, cost_usd, cost_estimated, created_at) VALUES ('11111111-1111-1111-1111-111111111111', 'stale-key-0001', 'fake-paid', 'ultra', 'running', '猫', 0.5, 0.5, 1, '2026-12-08T00:00:00.000Z')").run();
    const { GenJobs } = await import('../server/gen/jobs.js');
    const restarted = new GenJobs({ db: app.db, budget: app.budget, gen: app.config.gen, printer: app.config.printer, providers: app.jobs.providers, tasks: app.jobs.tasks });
    const stale = restarted.get('11111111-1111-1111-1111-111111111111');
    assert.deepEqual([stale.status, stale.error.code, stale.costUsd, stale.costEstimated], ['failed', 'interrupted', 0.5, true]);
  } finally { await app.close(); }
});

test('保存したアセットは読み直すたびに検証する。元のメッシュが壊れていれば、書き出さない', async () => {
  const app = await startTestApp();
  try {
    const { data } = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(1) });
    await app.call('PUT', `/api/gen/assets/${data.job.assetId}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] });
    app.jobs.builds.clear(); // 持っておいた組み立て結果を捨て、保存されている文書を読み直させる
    app.db.prepare('UPDATE mesh_assets SET doc_json = ? WHERE id = ?').run(JSON.stringify({ ...data.asset.asset, operations: [{ op: 'exec' }] }), data.job.assetId);
    const broken = await app.call('GET', `/api/gen/assets/${data.job.assetId}/model.stl`);
    assert.deepEqual([broken.status, broken.data.error.code], [500, 'asset_broken']);
  } finally { await app.close(); }
});

test('既存の API は変わらない: 精密設計の生成（/api/generate）と health は、そのまま動く', async () => {
  const app = await startTestApp({ genProviders: [fakePaid()] });
  try {
    const health = await app.call('GET', '/api/health');
    assert.equal(health.data.provider.name, 'mock');
    const generated = await app.call('POST', '/api/generate', { prompt: '直径 150mm の鉢カバー' });
    assert.equal(generated.status, 200);
    assert.ok(generated.data.spec);
  } finally { await app.close(); }
});

test('書き出し: float32 に丸めると頂点が重なり面が潰れるメッシュは、検査が ok でも STL / GLB とも 422（理由つき）。普通のメッシュは 200', async () => {
  // 1 辺 2 の立方体の辺の上、端点から 2e-8 の所に頂点を足し、隣り合う 2 面を分けた正しい OBJ（float64 では閉じた立体）
  const obj = [
    'v 0 0 0', 'v 2 0 0', 'v 2 2 0', 'v 0 2 0', 'v 0 0 2', 'v 2 0 2', 'v 2 2 2', 'v 0 2 2', 'v 2e-8 0 0',
    'f 1 3 9', 'f 9 3 2', 'f 1 4 3', 'f 5 6 7', 'f 5 7 8', 'f 1 9 6', 'f 9 2 6', 'f 1 6 5', 'f 2 3 7', 'f 2 7 6', 'f 3 4 8', 'f 3 8 7', 'f 4 1 5', 'f 4 5 8',
  ].join('\n');
  const paid = fakePaid({ generate: () => ({ bytes: new TextEncoder().encode(obj), model: 'fake-model-1', costUsd: 0.2, license: null }) });
  const app = await startTestApp({ genProviders: [paid] });
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '箱', providerId: 'fake-paid', idempotencyKey: key(1), approval: { providerId: 'fake-paid', maxUsd: 1 } });
    assert.equal(created.status, 201);
    const id = created.data.job.assetId;
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'x', to: 100 }] });
    const report = sized.data.asset.report;
    // 自己交差の検査も同じ所（端点から 2e-8 の、番号の違う頂点）を「接触」として見つける。検査の許容（形の大きさの 1.5e-7 倍）は、
    // float32 の丸めで重なる組を通さないために選んであるので、両方が出るのが正しい
    assert.deepEqual([report.level, report.exportable, report.blocking, report.check.watertight], ['error', false, ['precision', 'self_intersection'], true]);
    assert.equal(report.selfIntersection.status, 'found');
    for (const kind of ['stl', 'glb']) {
      const response = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
      assert.deepEqual([response.status, response.data.error.code], [422, 'not_exportable'], kind);
      // 理由（画面のレポートと同じ文）が、エラーのメッセージに入る
      assert.match(response.data.error.message, /float32/);
      assert.ok(response.data.error.message.includes(report.issues.find((issue) => issue.id === 'precision').text));
    }
    // 大きさを変えても重なるなら、やはり書き出さない（判定は大きさを変えるたびにやり直す）
    const resized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'x', to: 50 }] });
    assert.deepEqual(resized.data.asset.report.blocking, ['precision', 'self_intersection']);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 422);
  } finally { await app.close(); }
  // 普通のメッシュは、従来どおり書き出せ、読み直しても閉じた立体
  const normal = await startTestApp({ genProviders: [fakePaid()] });
  try {
    const created = await normal.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'fake-paid', idempotencyKey: key(2), approval: { providerId: 'fake-paid', maxUsd: 1 } });
    const id = created.data.job.assetId;
    const sized = await normal.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 80 }] });
    assert.deepEqual([sized.data.asset.report.exportable, sized.data.asset.report.precision.stl.sound, sized.data.asset.report.precision.glb.sound], [true, true, true]);
    for (const kind of ['stl', 'glb']) {
      const response = await normal.call('GET', `/api/gen/assets/${id}/model.${kind}`);
      assert.equal(response.status, 200, kind);
      assert.equal(checkMesh(parseMesh(new Uint8Array(response.data)).mesh).watertight, true, kind);
    }
  } finally { await normal.close(); }
});

test('表示専用の取得（preview）: 大きさ未指定でも形を返し、書き出しの関門は変えない。何も書かない', async () => {
  const app = await startTestApp();
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(1) });
    const id = created.data.job.assetId;
    const snapshot = async () => ({
      asset: JSON.stringify((await app.call('GET', `/api/gen/assets/${id}`)).data),
      budget: JSON.stringify(app.jobs.budgetView()),
      usage: usage(app),
      counts: ['gen_jobs', 'mesh_assets', 'mesh_originals', 'usage'].map((table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n),
    });
    const before = await snapshot();

    const first = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.equal(first.status, 200);
    const p = first.data;
    assert.deepEqual([p.displayOnly, p.exportable, p.sized, p.unit], [true, false, false, null]);
    assert.deepEqual([p.report.level, p.report.blocking], ['error', ['unsized']]);
    assert.ok(p.report.unverified.includes('肉厚'));
    assert.ok(p.mesh.v.length > 3 && p.mesh.f.length > 3);
    assert.ok(p.mesh.v.every((q) => q.length === 3 && q.every(Number.isFinite)) && p.mesh.f.every((t) => t.length === 3 && t.every((i) => Number.isInteger(i) && i >= 0 && i < p.mesh.v.length)));
    assert.deepEqual(p.counts, { triangles: p.mesh.f.length, vertices: p.mesh.v.length });
    assert.equal(p.color, created.data.asset.asset.color);
    // 大きさ未指定のとき、mm の寸法や内部の値は返さない
    assert.deepEqual(Object.keys(p).sort(), ['color', 'counts', 'displayOnly', 'exportable', 'id', 'mesh', 'mock', 'name', 'report', 'sized', 'token', 'unit']);
    assert.deepEqual(Object.keys(p.report).sort(), ['blocking', 'level', 'unverified']);
    // 応答の項目名に prompt は無い（name は指示の先頭から作られ、指示の一部を含みうるが、GET /api/gen/assets/:id がすでに返している値で、新しく出る情報ではない）
    const text = JSON.stringify({ ...p, mesh: null });
    assert.ok(!/sha256|doc_json|bytes|dimensions|volumeMm3|prompt|\/home|\.sqlite|api[_-]?key/i.test(text), text);
    // 書き出しの関門は変わらない
    const blocked = await app.call('GET', `/api/gen/assets/${id}/model.stl`);
    assert.deepEqual([blocked.status, blocked.data.error.code], [422, 'not_exportable']);

    // 連続で呼んでも同じ応答。状態は何も変わらない
    const second = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual(second.data, p);
    assert.deepEqual(await snapshot(), before);

    // クエリは無視され、末尾の余分なパスは別の経路（見つからない）
    assert.deepEqual((await app.call('GET', `/api/gen/assets/${id}/preview?x=1`)).data, p);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/preview/extra`)).status, 404);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/preview/`)).status, 404);

    // 大きさを指定すると mm になり、メッシュは操作を反映する。exportable は検査結果と一致
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] });
    const afterSize = await snapshot();
    const s = (await app.call('GET', `/api/gen/assets/${id}/preview`)).data;
    assert.deepEqual([s.displayOnly, s.sized, s.unit, s.exportable], [true, true, 'mm', sized.data.asset.report.exportable]);
    assert.equal(s.exportable, true);
    const zs = s.mesh.v.map((q) => q[2]);
    assert.ok(Math.abs(Math.max(...zs) - Math.min(...zs) - 90) < 1e-6);
    assert.ok(Math.abs(Math.min(...zs)) < 1e-6, '造形面（z = 0）に置かれている');
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200);
    assert.deepEqual(await snapshot(), afterSize);

    // 造形範囲を超える大きさ: 見られるが、書き出せない（exportable は検査結果のまま）
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 500 }] });
    const big = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([big.status, big.data.exportable, big.data.sized, big.data.unit, big.data.report.blocking], [200, false, true, 'mm', ['build']]);
  } finally { await app.close(); }
});

test('表示専用の取得（preview）: 存在しない・形式の違う ID、別のメソッド、Host の検査は、既存の資産の経路と同じ扱い', async () => {
  const app = await startTestApp();
  try {
    const id = (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(1) })).data.job.assetId;
    const same = async (path) => {
      const [a, b] = [await app.call('GET', path.replace('PREVIEW', 'preview')), await app.call('GET', path.replace('PREVIEW', 'model.stl'))];
      assert.deepEqual([a.status, a.data.error.code], [b.status, b.data.error.code], path);
    };
    await same('/api/gen/assets/00000000-0000-0000-0000-000000000000/PREVIEW');
    await same('/api/gen/assets/not-an-id/PREVIEW');
    await same('/api/gen/assets/%00/PREVIEW');
    assert.equal((await app.call('GET', '/api/gen/assets/00000000-0000-0000-0000-000000000000/preview')).status, 404);
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const a = await app.call(method, `/api/gen/assets/${id}/preview`, method === 'DELETE' ? undefined : {});
      const b = await app.call(method, `/api/gen/assets/${id}/model.stl`, method === 'DELETE' ? undefined : {});
      assert.deepEqual([a.status, a.data.error.code], [b.status, b.data.error.code], method);
      assert.equal(a.status, 404);
    }
    // 同一オリジンの確認（書き込み系）は既存どおり。Host の検査も同じ
    assert.equal((await app.call('POST', `/api/gen/assets/${id}/preview`, {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    const hostA = await app.raw(`/api/gen/assets/${id}/preview`, { Host: 'evil.example' });
    const hostB = await app.raw(`/api/gen/assets/${id}/model.stl`, { Host: 'evil.example' });
    assert.equal(hostA.status, 421);
    assert.equal(hostB.status, 421);
    // 認証の仕組みはこのアプリに無い（アクセス制御は Host・同一オリジンの確認）。経路ごとの差が無いことだけを確かめた
    // 壊れた保存データ（形式の違う doc_json）は、資産の取得と同じく 500。（検査で「問題」のある形を返すことは別のテストで確かめる）
    app.db.prepare('UPDATE mesh_assets SET doc_json = ? WHERE id = ?').run('{"format":"x"}', id);
    const broken = await app.call('GET', `/api/gen/assets/${id}/preview`);
    const brokenView = await app.call('GET', `/api/gen/assets/${id}`);
    assert.deepEqual([broken.status, broken.data.error.code], [brokenView.status, brokenView.data.error.code]);
    assert.equal(broken.status, 500);
  } finally { await app.close(); }
});

test('表示専用の取得（preview）: FORM_GEN_CREATIVE=off では、資産が無いので既存の資産の経路と同じく 404', async () => {
  const off = await startTestApp({ env: { FORM_GEN_CREATIVE: 'off' } });
  try {
    const id = '00000000-0000-0000-0000-000000000000';
    const a = await off.call('GET', `/api/gen/assets/${id}/preview`);
    const b = await off.call('GET', `/api/gen/assets/${id}`);
    assert.deepEqual([a.status, a.data.error.code], [b.status, b.data.error.code]);
  } finally { await off.close(); }
});

// ---- preview の上限（表示専用。書き出しの関門とは別）と、開いた形 ----
/** 三角形を 1 つずつ別の頂点で持つ STL（面の数だけ合わせた単純なメッシュ。頂点は面の 3 倍）。 */
function soupStl(n) {
  const buf = new Uint8Array(84 + 50 * n);
  const dv = new DataView(buf.buffer);
  dv.setUint32(80, n, true);
  for (let i = 0; i < n; i++) {
    const o = 84 + i * 50 + 12;
    [[i * 0.01, 0, 0], [i * 0.01 + 0.005, 0, 0], [i * 0.01, 0.005, 0.003]].forEach((p, k) => p.forEach((c, j) => dv.setFloat32(o + k * 12 + j * 4, c + 0.123456, true)));
  }
  return buf;
}
/** 格子に区切った直方体（a × b × c 区画）。閉じていて、面の数は 4(ab + bc + ca)。faces で面を間引ける（開いた形）。 */
function boxStl(a, b, c, { skipTop = false } = {}) {
  const tris = [];
  const dims = { x: a, y: b, z: c };
  // [固定する軸, その位置, du の軸, dv の軸]。du × dv が外向き
  const faces = [['z', 0, 'y', 'x'], ['z', c, 'x', 'y'], ['x', 0, 'z', 'y'], ['x', a, 'y', 'z'], ['y', 0, 'x', 'z'], ['y', b, 'z', 'x']];
  faces.forEach(([fixed, at, du, dv], index) => {
    if (skipTop && index === 1) return;
    const p = (i, j) => ({ [fixed]: at * 0.1, [du]: i * 0.1, [dv]: j * 0.1 });
    for (let i = 0; i < dims[du]; i++) {
      for (let j = 0; j < dims[dv]; j++) {
        const q = [p(i, j), p(i + 1, j), p(i + 1, j + 1), p(i, j + 1)].map((o) => [o.x, o.y, o.z]);
        tris.push([q[0], q[1], q[2]], [q[0], q[2], q[3]]);
      }
    }
  });
  const buf = new Uint8Array(84 + 50 * tris.length);
  const dv = new DataView(buf.buffer);
  dv.setUint32(80, tris.length, true);
  tris.forEach((t, i) => t.forEach((pt, k) => pt.forEach((cc, j) => dv.setFloat32(84 + i * 50 + 12 + k * 12 + j * 4, cc, true))));
  return buf;
}
async function appWithMesh(bytes) {
  const paid = fakePaid({ costUsd: 0.5, generate: async () => ({ bytes, model: 'fake-model-1', costUsd: 0.1, license: 'test licence' }) });
  const app = await startTestApp({ genProviders: [paid] });
  const created = await app.call('POST', '/api/gen/jobs', { prompt: '偽の形', providerId: 'fake-paid', idempotencyKey: key(7), approval: { providerId: 'fake-paid', maxUsd: 0.5 } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return { app, id: created.data.job.assetId };
}

test('preview の上限: 面 15 万・頂点 45 万ちょうどは 200、面が 1 つ超えたら 422 preview_too_large（実データ）', { timeout: 120_000 }, async () => {
  assert.equal(PREVIEW_MAX_TRIANGLES, 150_000);
  assert.equal(PREVIEW_MAX_VERTICES, 450_000);
  const exact = await appWithMesh(soupStl(150_000));
  try {
    const r = await fetch(`${exact.app.base}/api/gen/assets/${exact.id}/preview`);
    const text = await r.text();
    assert.equal(r.status, 200);
    const p = JSON.parse(text);
    assert.deepEqual(p.counts, { triangles: PREVIEW_MAX_TRIANGLES, vertices: PREVIEW_MAX_VERTICES });
    assert.equal(p.mesh.f.length, PREVIEW_MAX_TRIANGLES);
    assert.equal(p.mesh.v.length, PREVIEW_MAX_VERTICES);
    assert.equal(r.headers.get('content-encoding'), null, '圧縮は無い');
  } finally { await exact.app.close(); }

  const over = await appWithMesh(soupStl(150_001));
  try {
    const r = await over.app.call('GET', `/api/gen/assets/${over.id}/preview`);
    assert.deepEqual([r.status, r.data.error.code], [422, 'preview_too_large']);
    assert.match(r.data.error.message, /150,001/);
    assert.match(r.data.error.message, /150,000/);
    assert.deepEqual(Object.keys(r.data), ['error']);
  } finally { await over.app.close(); }
});

test('preview の上限: 頂点の数だけが超えた場合も 422（頂点の上限）', async () => {
  const { app, id } = await appWithMesh(soupStl(10));
  try {
    const real = app.jobs.build.bind(app.jobs);
    // 面の数は上限内のまま、頂点の数だけを超えさせる（読み取りでは面より頂点が多い形は作りにくいため、組み立て結果だけ差し替える）
    app.jobs.build = async (assetId) => { const out = await real(assetId); return { ...out, mesh: { v: { length: PREVIEW_MAX_VERTICES + 1 }, f: out.mesh.f } }; };
    const r = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([r.status, r.data.error.code], [422, 'preview_too_large']);
  } finally { await app.close(); }
});

test('preview の上限は表示だけの関門: 上限を超える閉じた形でも、書き出し（model.stl）は検査結果で別に判定される', { timeout: 120_000 }, async () => {
  const { app, id } = await appWithMesh(boxStl(150, 150, 51)); // 151,200 面
  try {
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'longest', to: 100 }] });
    assert.deepEqual([sized.status, sized.data.asset.report.exportable], [200, true]);
    const view = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([view.status, view.data.error.code], [422, 'preview_too_large']);
    const stl = await app.call('GET', `/api/gen/assets/${id}/model.stl`);
    assert.equal(stl.status, 200);
    assert.equal(checkMesh(parseMesh(new Uint8Array(stl.data)).mesh).watertight, true);
  } finally { await app.close(); }
});

test('preview: 開いた形（上面の無い立方体）は見られる（200）が、exportable:false・blocking に open・model.stl は 422', async () => {
  const { app, id } = await appWithMesh(boxStl(5, 5, 5, { skipTop: true }));
  try {
    // 大きさを合わせて、「大きさ未指定」以外の理由（開いている）で止まることを確かめる
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'longest', to: 50 }] });
    const r = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.equal(r.status, 200);
    assert.deepEqual([r.data.displayOnly, r.data.exportable, r.data.sized, r.data.unit], [true, false, true, 'mm']);
    assert.ok(r.data.report.blocking.includes('open'), JSON.stringify(r.data.report.blocking));
    assert.ok(r.data.mesh.f.length > 0);
    const stl = await app.call('GET', `/api/gen/assets/${id}/model.stl`);
    assert.deepEqual([stl.status, stl.data.error.code], [422, 'not_exportable']);
  } finally { await app.close(); }
});
