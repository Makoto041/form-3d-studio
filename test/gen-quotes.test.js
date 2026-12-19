// 有料の生成の見積もり（サーバーが発行する、期限つき・一回限りの承認の根拠）。D2: POST /api/gen/quotes と、POST /api/gen/jobs の照合。
// 見積もりは指示・参考画像・方式・上限額・承認した主体に結び付く。改変・期限切れ・再送・同時承認・予算不足・旧い形は、何も書かずに断る（fail closed）。
// 費用はすべて模擬（仮想）か、通信しない偽物。実 API・鍵・外部通信は無い。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startTestApp, approve, runPaid, imageSha256Of, inlineTasks } from './helpers.js';
import { loadConfig } from '../server/config.js';
import { openDb, SCHEMA_VERSION } from '../server/db.js';
import { Budget, LEDGER_TABLES } from '../server/budget.js';
import { GenJobs, MAX_OPEN_QUOTES, QUOTE_ID } from '../server/gen/jobs.js';
import { AppError } from '../server/errors.js';
import { defineProvider } from '../shared/gen/providers.js';
import { toGlb } from '../shared/geometry/export.js';
import { asSimulatedProvider, blobMesh } from '../server/gen/mock.js';
import { createGenProviders } from '../server/gen/registry.js';

const key = (n) => `quote-key-${String(n).padStart(4, '0')}`;
const SIM = { FORM_GEN_ULTRA: 'mock' };
const PROMPT = '猫の置物';
const PNG_A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const bytesB = Buffer.from(PNG_A, 'base64');
bytesB[19] = 2; // 幅 2px（別の画像）
const imgA = { mediaType: 'image/png', data: PNG_A };
const imgB = { mediaType: 'image/png', data: bytesB.toString('base64') };
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const count = (app, table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const rows = (app, table) => app.db.prepare(`SELECT provider, model, cost_usd, estimated, status FROM ${table} ORDER BY id`).all().map((r) => ({ ...r }));
const snapshotReal = (app) => JSON.stringify({ usage: app.db.prepare('SELECT * FROM usage ORDER BY id').all().map((r) => ({ ...r })), status: app.budget.status() });
const post = (app, body) => app.call('POST', '/api/gen/jobs', body);

/** 有料の方式の偽物（通信しない）。mock = true なら模擬の方式（模擬の帳簿）、false なら実の方式を装う（実の帳簿）。呼ばれた回数を数える。 */
function fake({ id = 'fake-sim', mock = true, costUsd = 0.5, generate, ...extra } = {}) {
  const p = {
    calls: 0,
    descriptor: defineProvider({ id, tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd, available: true, mock, sendsDataOut: !mock, ...extra }),
    async generate(input) { p.calls += 1; return generate ? generate(input) : { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-1' }; },
  };
  return mock ? asSimulatedProvider(p) : p; // 模擬の帳簿へ入れるには、旗ではなく登録口を通す
}

// 生成が一度も呼ばれない退行で無限に待たないよう、待ちに上限をつける。
async function waitRelease(get, ms = 2000) {
  const end = Date.now() + ms;
  while (!get()) {
    if (Date.now() > end) assert.fail(`生成が ${ms}ms 以内に呼ばれませんでした（release が設定されないまま）`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('通常の経路: 発行 → 承認 → 実行。見積もりは指示の識別（SHA-256）だけを持ち、応答に内部の情報を出さない。実の帳簿は動かない', async () => {
  const at = new Date('2026-12-12T10:00:00.000Z');
  const app = await startTestApp({ env: SIM, now: () => at });
  try {
    const before = snapshotReal(app);
    const q = await app.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'mock-ultra' });
    assert.equal(q.status, 201);
    const { quote } = q.data;
    assert.deepEqual(Object.keys(quote).sort(), ['estimatedUsd', 'expiresAt', 'id', 'label', 'ledger', 'maxUsd', 'providerId', 'sendsDataOut', 'simulated']);
    assert.match(quote.id, QUOTE_ID);
    assert.deepEqual([quote.providerId, quote.estimatedUsd, quote.maxUsd, quote.simulated, quote.sendsDataOut], ['mock-ultra', 0.4, 0.4, true, false]);
    assert.equal(quote.expiresAt, '2026-12-12T10:10:00.000Z', '既定の有効期間は 600 秒');
    assert.deepEqual(quote.ledger, { kind: 'simulated', monthRemainingUsd: 2, providerRemainingUsd: 5, requestsToday: 0, dailyLimit: 10 });
    const text = JSON.stringify(q.data);
    assert.ok(!text.includes(PROMPT) && !text.includes(sha(PROMPT)), '応答に指示も識別も出さない');
    // 発行しただけでは何も使わない（ジョブ・予約・実の帳簿）
    assert.deepEqual([count(app, 'gen_quotes'), count(app, 'gen_jobs'), count(app, 'sim_usage')], [1, 0, 0]);
    assert.equal(snapshotReal(app), before);
    const stored = app.db.prepare('SELECT * FROM gen_quotes WHERE id = ?').get(quote.id);
    assert.deepEqual([stored.prompt_sha256, stored.image_sha256, stored.approver, stored.provider, stored.simulated], [sha(PROMPT), null, 'owner', 'mock-ultra', 1]);
    assert.ok(!JSON.stringify({ ...stored }).includes(PROMPT), '指示そのものは見積もりに保存しない');

    const job = await post(app, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(1), approval: { quoteId: quote.id, providerId: 'mock-ultra', maxUsd: quote.maxUsd } });
    assert.equal(job.status, 201);
    assert.deepEqual([job.data.job.status, job.data.job.costUsd, job.data.job.mock], ['succeeded', 0.4, true]);
    assert.equal(app.db.prepare('SELECT quote_id FROM gen_jobs').get().quote_id, quote.id);
    assert.deepEqual(rows(app, 'sim_usage'), [{ provider: 'mock-ultra', model: 'mock-ultra-v1', cost_usd: 0.4, estimated: 1, status: 'ok' }]);
    assert.equal(snapshotReal(app), before, '実の帳簿（usage と集計）は変わらない');
    assert.equal(JSON.stringify(job.data).includes(quote.id), false, 'ジョブの応答に見積もり ID を出さない');
    const health = await app.call('GET', '/api/health');
    assert.deepEqual([health.data.budget.spentUsd, health.data.budget.requestsToday], [0, 0]);
  } finally { await app.close(); }
});

test('実の方式（偽物）の見積もりは kind: real で、実の帳簿を使う。模擬の帳簿は動かない', async () => {
  const real = fake({ id: 'fake-real', mock: false, costUsd: 0.5 });
  const app = await startTestApp({ genProviders: [real] });
  try {
    const sim0 = app.simBudget.status();
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-real' });
    assert.deepEqual([a.quote.simulated, a.quote.sendsDataOut, a.quote.ledger.kind, a.quote.ledger.monthRemainingUsd, a.quote.ledger.dailyLimit], [false, true, 'real', 20, 100]);
    const r = await post(app, { prompt: PROMPT, providerId: 'fake-real', idempotencyKey: key(1), approval: a.approval });
    assert.equal(r.status, 201);
    assert.deepEqual([rows(app, 'usage').length, rows(app, 'sim_usage').length], [1, 0]);
    assert.deepEqual(app.simBudget.status(), sim0);
  } finally { await app.close(); }
});

test('POST /api/gen/quotes の入力の検証: 未知の項目・型違い・未知の方式・無料の方式・実用品の依頼は、何も書かずに拒否する', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    const q = (body, headers) => app.call('POST', '/api/gen/quotes', body, headers);
    const expectErr = async (body, status, code) => {
      const r = await q(body);
      assert.deepEqual([r.status, r.data.error.code], [status, code], JSON.stringify(body));
      assert.deepEqual(Object.keys(r.data.error).sort(), ['code', 'message'], 'エラーに内部の情報を足さない');
    };
    await expectErr({ prompt: PROMPT, providerId: 'mock-ultra', extra: 1 }, 400, 'invalid_request');
    await expectErr({ prompt: PROMPT, providerId: 'mock-ultra', maxUsd: 100 }, 400, 'invalid_request'); // 上限は見積もり側が決める
    await expectErr({ prompt: PROMPT }, 400, 'invalid_request');
    await expectErr({ prompt: PROMPT, providerId: 5 }, 400, 'invalid_request');
    await expectErr({ prompt: '', providerId: 'mock-ultra' }, 400, 'invalid_request');
    await expectErr({ prompt: '   ', providerId: 'mock-ultra' }, 400, 'invalid_request');
    await expectErr({ prompt: 5, providerId: 'mock-ultra' }, 400, 'invalid_request');
    await expectErr({ prompt: 'あ'.repeat(5000), providerId: 'mock-ultra' }, 400, 'invalid_request');
    for (const bad of ['abc', 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(63), 5, true, {}]) await expectErr({ prompt: PROMPT, providerId: 'mock-ultra', imageSha256: bad }, 400, 'invalid_request');
    await expectErr({ prompt: PROMPT, providerId: 'nope' }, 404, 'unknown_provider');
    await expectErr({ prompt: PROMPT, providerId: 'mock-creative' }, 409, 'not_paid');
    await expectErr({ prompt: PROMPT, providerId: 'precision' }, 409, 'not_paid');
    // 寸法・機能で決まる依頼には、有料の方式の見積もりを出さない（規則を実行時に効かせる）
    for (const prompt of ['直径 120mm の猫の置物', '鉢カバー', 'ペン立て']) await expectErr({ prompt, providerId: 'mock-ultra' }, 403, 'not_needed');
    assert.equal((await q({ prompt: PROMPT, providerId: 'mock-ultra' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, '書き込み保護（同一オリジン）の内側');
    assert.equal((await app.call('GET', '/api/gen/quotes')).status, 404);
    assert.equal(count(app, 'gen_quotes'), 0);
    // 画像の識別つきは受け付ける（小文字 16 進 64 桁・null）
    assert.equal((await q({ prompt: PROMPT, providerId: 'mock-ultra', imageSha256: imageSha256Of(imgA) })).status, 201);
    assert.equal((await q({ prompt: PROMPT, providerId: 'mock-ultra', imageSha256: null })).status, 201);
    assert.equal(count(app, 'gen_quotes'), 2);
  } finally { await app.close(); }
  // 使えない方式・費用が不明な方式
  const down = fake({ id: 'fake-down', available: false, unavailableReason: '停止中' });
  const unknownCost = fake({ id: 'fake-nocost', costUsd: null });
  const app2 = await startTestApp({ genProviders: [down, unknownCost] });
  try {
    const a = await app2.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'fake-down' });
    assert.deepEqual([a.status, a.data.error.code], [409, 'provider_unavailable']);
    const b = await app2.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'fake-nocost' });
    assert.deepEqual([b.status, b.data.error.code], [402, 'cost_unknown']);
    assert.equal(count(app2, 'gen_quotes'), 0);
  } finally { await app2.close(); }
});

test('内容の改変: 指示・画像・方式・上限額・承認した主体・見積もり ID の食い違いは、すべて拒否。呼び出し 0・記録 0・見積もりは使われないまま', async () => {
  const other = fake({ id: 'fake-other' });
  const sim = fake({ id: 'fake-sim' });
  const app = await startTestApp({ env: SIM, genProviders: [sim, other] });
  try {
    // 主体ごとに生きている未使用の見積もりは 1 件だけ（B）。画像つきの見積もりを先に確かめて使い、そのあとで画像なしの見積もりを取る
    const withImage = await approve(app, { prompt: PROMPT, providerId: 'mock-ultra', image: imgA });
    const attempt = (n, body) => post(app, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(n), ...body });
    const expectErr = async (n, body, status, code) => {
      const r = await attempt(n, body);
      assert.deepEqual([r.status, r.data.error.code], [status, code], `${n}: ${JSON.stringify(body).slice(0, 120)}`);
      assert.deepEqual(Object.keys(r.data.error).sort(), ['code', 'message']);
      assert.ok(!JSON.stringify(r.data).includes(sha(PROMPT)), '応答に識別を出さない');
    };
    // 画像: 見積もりに無い画像・別の画像・画像の取り外し
    await expectErr(4, { image: imgB, approval: withImage.approval }, 403, 'quote_mismatch');
    await expectErr(5, { approval: withImage.approval }, 403, 'quote_mismatch');
    assert.equal(count(app, 'gen_jobs') + count(app, 'sim_usage') + sim.calls + other.calls, 0, '何も書かず・呼ばない');
    // どれも見積もりを使い切っていない: 正しい内容なら、そのまま通る（このあと画像なしの見積もりを取るので、先に使う）
    assert.equal((await attempt(21, { image: imgA, approval: withImage.approval })).status, 201);
    const noImage = await approve(app, { prompt: PROMPT, providerId: 'mock-ultra' });
    // 指示
    await expectErr(1, { prompt: '犬の置物', approval: noImage.approval }, 403, 'quote_mismatch');
    await expectErr(2, { prompt: `${PROMPT}。`, approval: noImage.approval }, 403, 'quote_mismatch');
    await expectErr(3, { image: imgA, approval: noImage.approval }, 403, 'quote_mismatch');
    // 方式: 別の有料の方式（承認の方式も合わせても、見積もりの方式が違う）
    await expectErr(6, { providerId: 'fake-other', approval: { ...noImage.approval, providerId: 'fake-other' } }, 403, 'quote_mismatch');
    await expectErr(7, { providerId: 'fake-other', approval: noImage.approval }, 403, 'approval_required'); // 承認の方式が、要求の方式と違う
    // 上限額
    for (const maxUsd of [0.41, 0.4000001, 0.39, 0.01, 100]) await expectErr(8, { approval: { ...noImage.approval, maxUsd } }, 403, 'quote_mismatch');
    // 見積もり ID: 形式違いは 400、形式は正しいが存在しないものは 403
    for (const quoteId of ['x', '', `qt_${'A'.repeat(42)}`, `qt_${'A'.repeat(44)}`, `xx_${noImage.approval.quoteId.slice(3)}`, `${noImage.approval.quoteId}!`]) {
      await expectErr(9, { approval: { ...noImage.approval, quoteId } }, 400, 'invalid_request');
    }
    await expectErr(10, { approval: { ...noImage.approval, quoteId: `qt_${'A'.repeat(43)}` } }, 403, 'quote_invalid');
    // 承認した主体: 別の主体では使えない・主体なしでは使えない（API を通さない直接の呼び出し）
    for (const approver of ['someone', null, undefined]) {
      await assert.rejects(app.jobs.start({ prompt: PROMPT, image: null, providerId: 'mock-ultra', approval: noImage.approval, idempotencyKey: key(11), approver }), (e) => e.code === 'quote_mismatch', String(approver));
    }
    assert.equal(count(app, 'gen_jobs') + count(app, 'sim_usage') + sim.calls + other.calls, 2, '画像つきの 1 件（ジョブ 1・予約 1）だけ。ほかは何も書かず・呼ばない');
    assert.deepEqual(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs WHERE quote_id IS NOT NULL').get().n, 1);
    assert.equal((await attempt(20, { approval: noImage.approval })).status, 201);
  } finally { await app.close(); }
});

test('使用済みと内容の食い違いが重なるときは、使用済みを先に返す。見積もりの行の改変（主体・模擬の印・期限）も拒否', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'mock-ultra' });
    assert.equal((await post(app, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(1), approval: a.approval })).status, 201);
    const tampered = await post(app, { prompt: '犬の置物', providerId: 'mock-ultra', idempotencyKey: key(2), approval: a.approval });
    assert.deepEqual([tampered.status, tampered.data.error.code], [409, 'quote_used']);
    // 行そのものを書き換えられても通らない（DB を直接書き換える想定）
    const b = await approve(app, { prompt: PROMPT, providerId: 'mock-ultra' });
    const tryB = async (n) => post(app, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(n), approval: b.approval });
    app.db.prepare('UPDATE gen_quotes SET approver = ? WHERE id = ?').run('someone', b.approval.quoteId);
    assert.equal((await tryB(3)).data.error.code, 'quote_mismatch');
    app.db.prepare("UPDATE gen_quotes SET approver = 'owner', simulated = 0 WHERE id = ?").run(b.approval.quoteId);
    assert.equal((await tryB(4)).data.error.code, 'quote_mismatch', '模擬の方式の見積もりが「実」になっていたら通さない');
    app.db.prepare("UPDATE gen_quotes SET simulated = 1, expires_at = 'いつか' WHERE id = ?").run(b.approval.quoteId);
    assert.equal((await tryB(5)).data.error.code, 'quote_expired', '読めない期限は切れたものとして扱う');
    app.db.prepare("UPDATE gen_quotes SET expires_at = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(b.approval.quoteId);
    assert.equal((await tryB(6)).status, 201, '元に戻せば通る（書き換えた間は何も書かれていない）');
    assert.equal(count(app, 'gen_jobs'), 2);
    // DB の制約: 上限が見積もりより小さい・0 以下の行は作れない
    assert.throws(() => app.db.prepare("INSERT INTO gen_quotes (id, provider, approver, prompt_sha256, estimated_usd, max_usd, simulated, sends_data_out, created_at, expires_at) VALUES (?, 'p', 'owner', ?, 0.5, 0.4, 1, 0, 't', 't')").run(`qt_${'B'.repeat(43)}`, 'a'.repeat(64)));
    assert.throws(() => app.db.prepare("INSERT INTO gen_quotes (id, provider, approver, prompt_sha256, estimated_usd, max_usd, simulated, sends_data_out, created_at, expires_at) VALUES (?, 'p', 'owner', ?, 0, 0, 1, 0, 't', 't')").run(`qt_${'B'.repeat(43)}`, 'a'.repeat(64)));
  } finally { await app.close(); }
});

test('期限: 期限の直前までは使え、期限ちょうど以降は quote_expired（呼び出し 0・記録 0）。有効期間は設定でき、範囲外は起動時に拒否する', async () => {
  let at = new Date('2026-12-12T10:00:00.000Z');
  const sim = fake({ id: 'fake-sim' });
  const app = await startTestApp({ env: { ...SIM, FORM_GEN_QUOTE_TTL_SEC: '60' }, genProviders: [sim], now: () => at });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.equal(a.quote.expiresAt, '2026-12-12T10:01:00.000Z');
    const b = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    at = new Date('2026-12-12T10:01:00.000Z'); // 期限ちょうど: 切れている
    const expired = await post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.deepEqual([expired.status, expired.data.error.code], [403, 'quote_expired']);
    at = new Date('2026-12-12T10:00:59.999Z'); // 期限の 1 ミリ秒前: まだ使える
    assert.equal((await post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(2), approval: b.approval })).status, 201);
    assert.equal(sim.calls, 1);
    at = new Date('2027-01-01T00:00:00.000Z');
    const c = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.equal(c.quote.expiresAt, '2027-01-01T00:01:00.000Z');
    assert.equal(count(app, 'gen_jobs'), 1);
  } finally { await app.close(); }

  assert.equal(loadConfig({}).gen.quoteTtlSec, 600);
  assert.equal(loadConfig({ FORM_GEN_QUOTE_TTL_SEC: '30' }).gen.quoteTtlSec, 30);
  assert.equal(loadConfig({ FORM_GEN_QUOTE_TTL_SEC: '3600' }).gen.quoteTtlSec, 3600);
  for (const v of ['29', '3601', '0', '-1', '60.5', 'x', 'NaN', 'Infinity']) assert.throws(() => loadConfig({ FORM_GEN_QUOTE_TTL_SEC: v }), /FORM_GEN_QUOTE_TTL_SEC/, v);
  // GenJobs の層でも（設定を経由しない構築でも）範囲外は作らない
  const probe = await startTestApp();
  try {
    for (const quoteTtlSec of [undefined, 29, 3601, 60.5, '600', NaN]) {
      assert.throws(() => new GenJobs({ db: probe.db, budget: probe.budget, gen: { ...probe.config.gen, quoteTtlSec }, printer: probe.config.printer, providers: probe.jobs.providers, tasks: probe.jobs.tasks }), TypeError, String(quoteTtlSec));
    }
  } finally { await probe.close(); }
});

test('再送と二重の承認: 同じ冪等キーの再送は同じ結果（呼ばない・増えない）。別のキーで同じ見積もりは quote_used。別の見積もりで同じキーは conflict', async () => {
  const sim = fake({ id: 'fake-sim' });
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const body = { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval };
    const first = await post(app, body);
    const again = await post(app, body);
    assert.deepEqual([first.status, again.status, again.data.replayed, again.data.job.id], [201, 200, true, first.data.job.id]);
    assert.equal((await post(app, { ...body, approval: undefined })).data.job.id, first.data.job.id, '承認なしの再送も、新しい実行にはならない');
    assert.deepEqual([sim.calls, count(app, 'sim_usage'), count(app, 'gen_jobs')], [1, 1, 1]);
    // 別のキーで同じ見積もり
    const dup = await post(app, { ...body, idempotencyKey: key(2) });
    assert.deepEqual([dup.status, dup.data.error.code], [409, 'quote_used']);
    // 別の見積もりで同じキー
    const b = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const conflict = await post(app, { ...body, approval: b.approval });
    assert.deepEqual([conflict.status, conflict.data.error.code], [409, 'idempotency_conflict']);
    assert.deepEqual([sim.calls, count(app, 'sim_usage'), count(app, 'gen_jobs')], [1, 1, 1]);
    // 使われなかった見積もり b は、まだ使える（拒否で消費されない）
    assert.equal((await post(app, { ...body, idempotencyKey: key(3), approval: b.approval })).status, 201);
    assert.deepEqual([sim.calls, count(app, 'sim_usage')], [2, 2]);
  } finally { await app.close(); }
});

test('同時承認: 同じ見積もりで並行に 2 つ要求しても、成功は 1 つだけ・予約 1 件・呼び出し 1 回（HTTP の層・GenJobs が 2 つ（別プロセス相当）の層）', async () => {
  let release;
  const slow = fake({ id: 'fake-sim', generate: () => new Promise((resolve) => { release = () => resolve({ bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'm' }); }) });
  const app = await startTestApp({ genProviders: [slow] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const p1 = post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    const p2 = post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(2), approval: a.approval });
    await waitRelease(() => release);
    release();
    const results = await Promise.all([p1, p2]); // どちらが先に着いてもよい（成功は 1 つだけ）
    const ok = results.filter((r) => r.status === 201);
    const refused = results.filter((r) => r.status !== 201);
    assert.equal(ok.length, 1);
    assert.ok(refused.length === 1 && [409, 429].includes(refused[0].status) && ['quote_used', 'busy'].includes(refused[0].data.error.code), JSON.stringify(refused[0]?.data));
    assert.deepEqual([slow.calls, count(app, 'sim_usage'), count(app, 'gen_jobs')], [1, 1, 1]);
    assert.equal(app.simBudget.status().spentUsd, 0.5);
  } finally { await app.close(); }

  // 別プロセス相当: 同じ DB に GenJobs を 2 つ（running の印を共有しない）。見積もりの使用済みの印は DB の中にあるので、片方だけが成功する
  let releaseBoth = [];
  const sim = fake({ id: 'fake-sim', generate: () => new Promise((resolve) => { releaseBoth.push(() => resolve({ bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'm' })); }) });
  const app2 = await startTestApp({ genProviders: [sim] });
  try {
    const other = new GenJobs({ db: app2.db, budget: app2.budget, simBudget: app2.simBudget, gen: app2.config.gen, printer: app2.config.printer, providers: app2.jobs.providers, tasks: app2.jobs.tasks });
    const a = await approve(app2, { prompt: PROMPT, providerId: 'fake-sim' });
    const input = (n) => ({ prompt: PROMPT, image: null, providerId: 'fake-sim', approval: a.approval, idempotencyKey: key(n), approver: 'owner' });
    const first = app2.jobs.start(input(1));
    const second = other.start(input(2));
    await assert.rejects(second, (e) => e.code === 'quote_used');
    assert.equal(count(app2, 'sim_usage'), 1);
    assert.equal(count(app2, 'gen_jobs'), 1);
    for (const r of releaseBoth) r();
    assert.equal((await first).job.status, 'succeeded');
    assert.deepEqual([sim.calls, count(app2, 'sim_usage'), count(app2, 'gen_jobs')], [1, 1, 1]);
  } finally { await app2.close(); }
});

test('予算不足・日次超過: 発行の時点でも、承認の時点でも止まる。止まった承認は見積もりを使い切らない（模擬の帳簿）', async () => {
  // 発行の時点（月の予算・日次の回数。どちらも書き込まない check で確かめる）
  const monthly = await startTestApp({ env: { ...SIM, FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.3' } });
  try {
    const r = await monthly.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'mock-ultra' });
    assert.deepEqual([r.status, r.data.error.code], [402, 'over_budget']);
    assert.equal(count(monthly, 'gen_quotes'), 0);
  } finally { await monthly.close(); }
  const at = { value: new Date('2026-12-12T23:58:00.000Z') };
  const daily = await startTestApp({ env: { ...SIM, FORM_GEN_ULTRA_MOCK_COST_USD: '0.01', FORM_GEN_SIM_DAILY_LIMIT: '1' }, now: () => at.value });
  try {
    const q2 = await approve(daily, { prompt: PROMPT, providerId: 'mock-ultra' }); // 実行の前に取った見積もり（主体ごとに生きているのは 1 件だけ）
    // 別の呼び出し（予約を直接）で日次の回数を使い切る
    daily.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.01 });
    // 日次の回数に達した後は、新しい見積もりを出さない（発行の時点で止まる。予約は書かない）
    const issue = await daily.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'mock-ultra' });
    assert.deepEqual([issue.status, issue.data.error.code], [429, 'daily_limit']);
    // 承認の時点でも止まる（予約が日次の回数を確かめる）。見積もり q2 は使い切られない
    const stopped = await post(daily, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(2), approval: q2.approval });
    assert.deepEqual([stopped.status, stopped.data.error.code], [429, 'daily_limit']);
    assert.match(stopped.data.error.message, /模擬/, '模擬の帳簿の文（実際の AI 予算の文にしない）');
    assert.deepEqual([count(daily, 'gen_jobs'), count(daily, 'sim_usage')], [0, 1]);
    assert.equal(daily.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs WHERE quote_id = ?').get(q2.approval.quoteId).n, 0);
    // 日が変われば、同じ見積もりが（期限内なら）使える
    at.value = new Date('2026-12-13T00:01:00.000Z');
    assert.equal((await post(daily, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(3), approval: q2.approval })).status, 201);
  } finally { await daily.close(); }
  // 承認の時点: 2 つ取って使うと、3 つ目は予算不足（月 $0.8・1 回 $0.4）
  const tight = await startTestApp({ env: { ...SIM, FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.8' } });
  try {
    // 主体ごとに生きている見積もりは 1 件だけ（B）。1 件目を取って使い、2 件目を取ったあとで、別の予約が残りを使い切る
    const qs = [];
    const q1 = await approve(tight, { prompt: PROMPT, providerId: 'mock-ultra' });
    assert.equal((await post(tight, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(1), approval: q1.approval })).status, 201);
    qs.push(q1, await approve(tight, { prompt: PROMPT, providerId: 'mock-ultra' }), null);
    tight.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.4 });
    const third = await post(tight, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(2), approval: qs[1].approval });
    assert.deepEqual([third.status, third.data.error.code], [402, 'over_budget']);
    assert.match(third.data.error.message, /模擬/);
    assert.deepEqual([count(tight, 'gen_jobs'), count(tight, 'sim_usage')], [1, 2], '1 件は実行、1 件は別の予約');
  } finally { await tight.close(); }
  // 実の帳簿の日次（実の方式の偽物）。発行の時点で止まる。模擬の方式は影響を受けない
  const realApp = await startTestApp({ env: { ...SIM, FORM_AI_DAILY_REQUEST_LIMIT: '1' }, genProviders: [fake({ id: 'fake-real', mock: false })] });
  try {
    realApp.budget.record({ provider: 'anthropic', model: 'm', status: 'ok' });
    const r = await realApp.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'fake-real' });
    assert.deepEqual([r.status, r.data.error.code], [429, 'daily_limit']);
    assert.equal((await realApp.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'mock-ultra' })).status, 201);
  } finally { await realApp.close(); }
});

test('停止の名前: 予約の側の budget_exceeded / provider_cap_exceeded も、画面が扱う over_budget / over_provider_cap にそろえる（状態コードは同じ）', async () => {
  // 確認の後に予算が変わった状況を、古い残りを返す budgetView で作る（予約の側が最後の砦として止める）
  const stale = () => ({ remainingUsd: 100, simulatedRemainingUsd: 100, providerRemainingUsd: {} });
  const cases = [
    [{ ...SIM, FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.5', FORM_GEN_ULTRA_MOCK_COST_USD: '0.4' }, 'over_budget', 402, 'mock-ultra', true],
    [{ ...SIM, FORM_GEN_PROVIDER_MONTHLY_CAP_USD: '0.5' }, 'over_provider_cap', 402, 'mock-ultra', true],
    [{ ...SIM, FORM_GEN_SIM_DAILY_LIMIT: '1' }, 'daily_limit', 429, 'mock-ultra', true],
  ];
  for (const [env, code, status, providerId] of cases) {
    const app = await startTestApp({ env });
    try {
      const first = await approve(app, { prompt: PROMPT, providerId }); // 主体ごとに生きている見積もりは 1 件だけ（B）。確認の後に別の予約が上限を使い切った状況を作る
      app.simBudget.reserve({ provider: providerId, model: 'x', worstCaseUsd: 0.4 });
      app.jobs.budgetView = stale;
      const r = await post(app, { prompt: PROMPT, providerId, idempotencyKey: key(2), approval: first.approval });
      assert.deepEqual([r.status, r.data.error.code], [status, code]);
      assert.equal(count(app, 'gen_jobs'), 0);
      assert.equal(count(app, 'sim_usage'), 1, '別の予約だけ（この要求は予約しない）');
    } finally { await app.close(); }
  }
  // 実の帳簿（実の方式の偽物）の名前も同じ語彙にそろう。文は実際の AI 予算の文のまま
  const app = await startTestApp({ env: { FORM_AI_MONTHLY_BUDGET_USD: '0.7' }, genProviders: [fake({ id: 'fake-real', mock: false })] });
  try {
    const first = await approve(app, { prompt: PROMPT, providerId: 'fake-real' });
    app.budget.reserve({ provider: 'fake-real', model: 'x', worstCaseUsd: 0.5 }); // 確認の後に、別の予約が残りを使い切った状況（主体ごとに生きている見積もりは 1 件だけ）
    app.jobs.budgetView = () => ({ remainingUsd: 100, providerRemainingUsd: {} });
    const r = await post(app, { prompt: PROMPT, providerId: 'fake-real', idempotencyKey: key(2), approval: first.approval });
    assert.deepEqual([r.status, r.data.error.code], [402, 'over_budget']);
    assert.match(r.data.error.message, /AI 予算/);
  } finally { await app.close(); }
});

test('価格の上昇: 見積もりの後に費用が上がっていたら over_approved（予約も呼び出しも無く、見積もりは使われない）。下がった場合は上限の内なので通る', async () => {
  const sim = fake({ id: 'fake-sim', costUsd: 0.5 });
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const entry = app.jobs.providers.find((e) => e.descriptor.id === 'fake-sim');
    const original = entry.descriptor;
    entry.descriptor = defineProvider({ id: 'fake-sim', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.6, available: true, mock: true, sendsDataOut: false });
    const r = await post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.deepEqual([r.status, r.data.error.code], [403, 'over_approved']);
    assert.deepEqual([sim.calls, count(app, 'gen_jobs'), count(app, 'sim_usage')], [0, 0, 0]);
    entry.descriptor = defineProvider({ id: 'fake-sim', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.3, available: true, mock: true, sendsDataOut: false });
    const cheaper = await post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(2), approval: a.approval });
    assert.equal(cheaper.status, 201);
    assert.equal(rows(app, 'sim_usage')[0].cost_usd, 0.3, '予約は現在の費用（見積もりの上限より小さい）');
    entry.descriptor = original;
  } finally { await app.close(); }
});

test('旧い形・無料の方式: 見積もり ID の無い承認では有料の方式は通らない。無料の方式は見積もり不要のまま動き、見積もりの表にも触れない', async () => {
  const sim = fake({ id: 'fake-sim' });
  const app = await startTestApp({ env: SIM, genProviders: [sim] });
  try {
    for (const approval of [{ providerId: 'mock-ultra', maxUsd: 0.4 }, { providerId: 'mock-ultra', maxUsd: 100 }, { quoteId: null, providerId: 'mock-ultra', maxUsd: 0.4 }, { quoteId: 5, providerId: 'mock-ultra', maxUsd: 0.4 }, 'yes', 5, true, []]) {
      const r = await post(app, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(1), approval });
      assert.deepEqual([r.status, r.data.error.code], [400, 'invalid_request'], JSON.stringify(approval));
    }
    // GenJobs を直接呼んでも通らない（見積もり ID が無い・形式違い）
    for (const approval of [{ providerId: 'mock-ultra', maxUsd: 0.4 }, { quoteId: 'abc', providerId: 'mock-ultra', maxUsd: 0.4 }]) {
      await assert.rejects(app.jobs.start({ prompt: PROMPT, image: null, providerId: 'mock-ultra', approval, idempotencyKey: key(2), approver: 'owner' }), (e) => e.code === 'quote_invalid');
    }
    assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage'), count(app, 'usage'), count(app, 'gen_quotes')], [0, 0, 0, 0]);
    // 無料の方式: 見積もり・承認なしで動く。見積もりは作られず、quote_id は NULL
    const free = await post(app, { prompt: PROMPT, providerId: 'mock-creative', idempotencyKey: key(3) });
    assert.equal(free.status, 201);
    assert.deepEqual([count(app, 'gen_quotes'), app.db.prepare('SELECT quote_id FROM gen_jobs').get().quote_id], [0, null]);
    // 無料の方式に有料の見積もりの承認を付けても、見積もりは使われない（無料の方式は承認を見ない）
    const a = await approve(app, { prompt: PROMPT, providerId: 'mock-ultra' });
    const withApproval = await post(app, { prompt: PROMPT, providerId: 'mock-creative', idempotencyKey: key(4), approval: a.approval });
    assert.equal(withApproval.status, 201);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs WHERE quote_id IS NOT NULL').get().n, 0);
    assert.equal((await post(app, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(5), approval: a.approval })).status, 201, '見積もりは無傷のまま、有料の方式にだけ使える');
  } finally { await app.close(); }
});

test('reserve の within は同期の関数だけ: async・Promise を返す・関数でないものは拒否し、書き込みも残さない（トランザクションの外へ書き込みが漏れない）', async () => {
  const app = await startTestApp();
  try {
    const sideEffects = [];
    const reserve = (within) => app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.1, within });
    const invalid = (e) => e instanceof AppError && e.code === 'ledger_invalid';
    // async 関数: 実行もしない（同期の部分が書き込む前に拒否する）
    assert.throws(() => reserve(async () => { sideEffects.push('async'); }), invalid);
    assert.throws(() => reserve(async function named() { sideEffects.push('async-fn'); }), invalid);
    assert.throws(() => reserve(function* gen() { sideEffects.push('generator'); }), invalid);
    // Promise・thenable を返す関数: 実行はされるが、戻り値で拒否して予約を戻す
    assert.throws(() => reserve(() => Promise.resolve()), invalid);
    assert.throws(() => reserve(() => ({ then() {} })), invalid);
    assert.throws(() => reserve(() => { const fnThenable = () => {}; fnThenable.then = () => {}; return fnThenable; }), invalid);
    // 関数でないもの
    for (const bad of [null, 'x', 5, {}, true]) assert.throws(() => reserve(bad), invalid, String(bad));
    assert.deepEqual(sideEffects, [], 'async の本体は実行されない');
    assert.equal(count(app, 'sim_usage'), 0, '予約は残らない');
    // 取り消された予約の後でも、帳簿は使える（トランザクションが開いたままではない）。undefined は within なし
    assert.doesNotThrow(() => reserve(undefined));
    assert.doesNotThrow(() => reserve(() => undefined));
    assert.doesNotThrow(() => reserve(() => 5));
    assert.equal(count(app, 'sim_usage'), 3);
  } finally { await app.close(); }
});

test('原子性: ジョブの行の書き込みが失敗したら予約も戻る（見積もりは使われない）。UNIQUE（quote_id）違反でも予約が戻る。索引は一回限りを DB が保証する', async () => {
  const sim = fake({ id: 'fake-sim' });
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    // gen_jobs への書き込みを失敗させる（トリガー）: 予約（sim_usage）も残らない。見積もりは使われていない
    app.db.exec("CREATE TRIGGER fail_job BEFORE INSERT ON gen_jobs BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const failed = await post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.equal(failed.status, 500);
    assert.deepEqual([count(app, 'sim_usage'), count(app, 'gen_jobs'), sim.calls], [0, 0, 0]);
    assert.equal(app.simBudget.status().spentUsd, 0);
    app.db.exec('DROP TRIGGER fail_job');
    const ok = await post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.equal(ok.status, 201, '戻した後は、同じ見積もり・同じキーでそのまま通る');
    assert.deepEqual([count(app, 'sim_usage'), count(app, 'gen_jobs')], [1, 1]);

    // UNIQUE 違反: 同じ quote_id の 2 行目を within で書くと、予約ごと戻る
    const insert = (id, quoteId) => () => app.db.prepare("INSERT INTO gen_jobs (id, idempotency_key, provider, tier, status, prompt, created_at, quote_id) VALUES (?, ?, 'fake-sim', 'ultra', 'running', 'p', 't', ?)").run(id, `dup-key-${id}`, quoteId);
    const used = a.approval.quoteId;
    assert.throws(() => app.simBudget.reserve({ provider: 'fake-sim', model: 'x', worstCaseUsd: 0.5, within: insert('j2', used) }), /UNIQUE constraint failed: gen_jobs\.quote_id/);
    assert.deepEqual([count(app, 'sim_usage'), count(app, 'gen_jobs')], [1, 1], '予約も行も増えない');
    assert.doesNotThrow(() => app.simBudget.reserve({ provider: 'fake-sim', model: 'x', worstCaseUsd: 0.5, within: insert('j3', null) }), 'NULL は何行あってもよい（無料のジョブ）');
    assert.doesNotThrow(() => app.simBudget.reserve({ provider: 'fake-sim', model: 'x', worstCaseUsd: 0.5, within: insert('j4', null) }));
    const index = app.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'gen_jobs_quote'").get();
    assert.match(index.sql, /UNIQUE INDEX gen_jobs_quote ON gen_jobs\(quote_id\) WHERE quote_id IS NOT NULL/);
  } finally { await app.close(); }
});

test('精算と冪等性: 失敗・取消（課金なしと明示）・時間切れ・中断の後も見積もりは使用済みのまま。費用の扱いは通常の経路と同じ（模擬の帳簿）', async () => {
  const cases = [
    ['課金なしと明示された失敗（取消）', () => { throw new AppError(502, 'upstream_error', '失敗', { billed: 'none' }); }, 0, 'upstream_error'],
    ['金額の分かる失敗', () => { throw new AppError(502, 'upstream_error', '失敗', { costUsd: 0.2 }); }, 0.2, 'upstream_error'],
    ['不明な失敗（最大額で記録）', () => { throw new AppError(502, 'upstream_error', '失敗'); }, 0.5, 'upstream_error'],
    ['想定外の例外（最大額）', () => { throw new Error('boom'); }, 0.5, 'gen_failed'],
  ];
  for (const [label, generate, cost, code] of cases) {
    const sim = fake({ id: 'fake-sim', generate });
    const app = await startTestApp({ genProviders: [sim] });
    try {
      const before = snapshotReal(app);
      const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
      const body = { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval };
      const r = await post(app, body);
      assert.deepEqual([r.data.job.status, r.data.job.error.code, r.data.job.costUsd], ['failed', code, cost], label);
      assert.deepEqual(rows(app, 'sim_usage').map((x) => [x.cost_usd, x.status]), [[cost, code]], label);
      assert.equal(app.simBudget.status().remainingUsd, 2 - cost, label);
      // 同じキーの再送: 同じ失敗を返すだけ。呼ばない・増えない
      const again = await post(app, body);
      assert.deepEqual([again.data.replayed, again.data.job.id, sim.calls], [true, r.data.job.id, 1], label);
      // 失敗しても見積もりは戻らない: 別のキーでの再実行は使用済み（自動の再試行もしない）
      const retry = await post(app, { ...body, idempotencyKey: key(2) });
      assert.deepEqual([retry.status, retry.data.error.code, sim.calls, count(app, 'sim_usage')], [409, 'quote_used', 1, 1], label);
      assert.equal(snapshotReal(app), before, '実の帳簿は動かない');
    } finally { await app.close(); }
  }
  // 時間切れ（相手側で続いているかもしれない → 最大額）
  const slow = fake({ id: 'fake-sim', generate: () => new Promise(() => {}) });
  const app = await startTestApp({ env: { FORM_GEN_TIMEOUT_MS: '1000' }, genProviders: [slow] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const r = await post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.deepEqual([r.data.job.error.code, r.data.job.costUsd, app.simBudget.status().remainingUsd], ['gen_timeout', 0.5, 1.5]);
    assert.equal((await post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(2), approval: a.approval })).data.error.code, 'quote_used');
  } finally { await app.close(); }
  // 中断（プロセスの停止）: 予約は最大額のまま残り、見積もりも使用済みのまま
  let release;
  const hang = fake({ id: 'fake-sim', generate: () => new Promise((resolve) => { release = () => resolve({ bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'm' }); }) });
  const app3 = await startTestApp({ genProviders: [hang] });
  try {
    const a = await approve(app3, { prompt: PROMPT, providerId: 'fake-sim' });
    const running = post(app3, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    await waitRelease(() => release);
    assert.deepEqual(rows(app3, 'sim_usage').map((x) => [x.cost_usd, x.status]), [[0.5, 'reserved']]);
    const restarted = new GenJobs({ db: app3.db, budget: app3.budget, simBudget: app3.simBudget, gen: app3.config.gen, printer: app3.config.printer, providers: app3.jobs.providers, tasks: app3.jobs.tasks });
    const stale = restarted.get(app3.db.prepare('SELECT id FROM gen_jobs').get().id);
    assert.deepEqual([stale.status, stale.error.code, stale.costUsd], ['failed', 'interrupted', 0.5]);
    await assert.rejects(restarted.start({ prompt: PROMPT, image: null, providerId: 'fake-sim', approval: a.approval, idempotencyKey: key(2), approver: 'owner' }), (e) => e.code === 'quote_used');
    assert.equal(app3.simBudget.status().remainingUsd, 1.5, '予約は最大額のまま');
    release();
    await running;
  } finally { await app3.close(); }
});

test('掃除と上限: 期限切れの見積もりは発行のたびに消える。未使用の見積もりは MAX_OPEN_QUOTES 件まで（使うと空く・期限が切れると空く）。起動時にも掃除する', async () => {
  let at = new Date('2026-12-12T10:00:00.000Z');
  const app = await startTestApp({ env: SIM, now: () => at });
  try {
    for (let i = 0; i < 3; i += 1) assert.equal((await app.call('POST', '/api/gen/quotes', { prompt: `${PROMPT}${i}`, providerId: 'mock-ultra' })).status, 201);
    assert.equal(count(app, 'gen_quotes'), 3);
    at = new Date('2026-12-12T10:10:01.000Z'); // 3 件とも期限切れ（既定 600 秒）
    const first = await app.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'mock-ultra' });
    assert.equal(first.status, 201);
    assert.deepEqual(app.db.prepare('SELECT id FROM gen_quotes').all().map((r) => r.id), [first.data.quote.id], '期限切れは消え、新しいものだけ残る');
    // 上限（置き換え済みの見積もりも期限まで未使用の枠に数える。生きているのは最後の 1 件だけ）
    let fresh = first;
    for (let i = 1; i < MAX_OPEN_QUOTES; i += 1) { fresh = await app.call('POST', '/api/gen/quotes', { prompt: i === MAX_OPEN_QUOTES - 1 ? PROMPT : `${PROMPT}${i}`, providerId: 'mock-ultra' }); assert.equal(fresh.status, 201); }
    assert.equal(count(app, 'gen_quotes'), MAX_OPEN_QUOTES);
    const over = await app.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'mock-ultra' });
    assert.deepEqual([over.status, over.data.error.code], [429, 'too_many_quotes']);
    assert.equal(count(app, 'gen_quotes'), MAX_OPEN_QUOTES, '拒否では増えない');
    assert.equal(app.db.prepare('SELECT superseded_at FROM gen_quotes WHERE id = ?').get(fresh.data.quote.id).superseded_at, null, '拒否された発行は、生きている見積もりを置き換えない');
    // 1 つ使うと空く（使った見積もりは「未使用」に数えない）
    assert.equal((await post(app, { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: key(1), approval: { quoteId: fresh.data.quote.id, providerId: 'mock-ultra', maxUsd: 0.4 } })).status, 201);
    assert.equal((await app.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'mock-ultra' })).status, 201);
    // 期限が切れても空く
    at = new Date('2026-12-12T11:00:00.000Z');
    assert.equal((await app.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'mock-ultra' })).status, 201);
    assert.equal(count(app, 'gen_quotes'), 1);
    // 起動時の掃除
    app.db.prepare("INSERT INTO gen_quotes (id, provider, approver, prompt_sha256, estimated_usd, max_usd, simulated, sends_data_out, created_at, expires_at) VALUES (?, 'mock-ultra', 'owner', ?, 0.4, 0.4, 1, 0, 't', '2000-01-01T00:00:00.000Z')").run(`qt_${'C'.repeat(43)}`, 'a'.repeat(64));
    assert.equal(count(app, 'gen_quotes'), 2);
    new GenJobs({ db: app.db, budget: app.budget, simBudget: app.simBudget, gen: app.config.gen, printer: app.config.printer, providers: app.jobs.providers, tasks: app.jobs.tasks, now: () => at });
    assert.equal(count(app, 'gen_quotes'), 1);
  } finally { await app.close(); }
});

test('移行 8: 版 7 の DB（見積もりの表も quote_id も無い）を開くと足され、既存のジョブの行は変わらない（quote_id は NULL）。2 回目も同じ', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-migrate-'));
  const file = path.join(dir, 'v7.sqlite');
  try {
    const db = openDb(file);
    db.exec('ALTER TABLE gen_jobs DROP COLUMN ledger; DROP INDEX gen_jobs_quote; ALTER TABLE gen_jobs DROP COLUMN quote_id; DROP TABLE gen_quotes; DROP TABLE ledger_halts; DROP TABLE ledger_overruns; ALTER TABLE usage DROP COLUMN holder; ALTER TABLE sim_usage DROP COLUMN holder; PRAGMA user_version = 7;');
    db.prepare("INSERT INTO gen_jobs (id, idempotency_key, provider, tier, status, prompt, created_at) VALUES ('old', 'old-key-0001', 'mock-creative', 'creative', 'succeeded', 'p', 't')").run();
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const re = openDb(file);
      assert.equal(re.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.deepEqual({ ...re.prepare("SELECT id, status, quote_id FROM gen_jobs WHERE id = 'old'").get() }, { id: 'old', status: 'succeeded', quote_id: null });
      assert.equal(re.prepare('SELECT COUNT(*) AS n FROM gen_quotes').get().n, 0);
      assert.ok(re.prepare("SELECT 1 FROM sqlite_master WHERE name = 'gen_jobs_quote'").get());
      re.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('模擬の帳簿が壊れていても、見積もりの発行は書かずに止まる（fail closed）。無料の方式は動く', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    app.db.prepare("INSERT INTO sim_usage (at, provider, model, input_tokens, output_tokens, cost_usd, status) VALUES ('not-a-date', 'mock-ultra', 'm', 0, 0, 0.1, 'ok')").run();
    const r = await app.call('POST', '/api/gen/quotes', { prompt: PROMPT, providerId: 'mock-ultra' });
    assert.deepEqual([r.status, r.data.error.code], [402, 'over_budget']);
    assert.equal(count(app, 'gen_quotes'), 0);
    assert.equal((await post(app, { prompt: PROMPT, providerId: 'mock-creative', idempotencyKey: key(1) })).status, 201);
  } finally { await app.close(); }
});

test('Budget は外から書き換えられない: 帳簿の表・種類・上限・DB・時計の差し替えで、模擬の帳簿が実の帳簿を指すことはない', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    for (const prop of ['table', 'simulated', 'ai']) assert.throws(() => { app.simBudget[prop] = prop === 'ai' ? { monthlyBudgetUsd: 1e9, dailyRequestLimit: 1e9 } : 'usage'; }, TypeError, prop);
    assert.deepEqual([app.simBudget.table, app.simBudget.simulated, app.budget.table, app.budget.simulated], ['sim_usage', true, 'usage', false]);
    assert.equal(LEDGER_TABLES.simulated, 'sim_usage');
    assert.throws(() => { LEDGER_TABLES.simulated = 'usage'; }, TypeError);
    new Budget(app.db, app.config.ai); // 実の帳簿は従来どおり作れる
  } finally { await app.close(); }
});

const quoteState = (app) => ({ quotes: count(app, 'gen_quotes'), jobs: count(app, 'gen_jobs'), usage: count(app, 'usage'), sim: count(app, 'sim_usage') });
const ROW = "INSERT INTO gen_jobs (id, idempotency_key, provider, tier, status, prompt, created_at, quote_id) VALUES ('other-process', 'other-key-0001', 'fake-sim', 'ultra', 'running', 'p', 't', ?)";

for (const withUnique of [true, false]) {
  test(`予約のトランザクションの中での見積もりの再確認${withUnique ? '' : '（UNIQUE 索引なし。再確認だけが止める）'}: 外側の確認と BEGIN の間に他が消費した見積もりは quote_used。呼ばない・予約 0`, async () => {
    const sim = fake({ id: 'fake-sim' });
    const app = await startTestApp({ genProviders: [sim] });
    try {
      if (!withUnique) app.db.exec('DROP INDEX gen_jobs_quote');
      const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
      const original = app.simBudget.reserve.bind(app.simBudget);
      let injected = 0;
      app.simBudget.reserve = (args) => { // 外側の確認を通った後、BEGIN の前に、他のプロセスが同じ見積もりを使い切った状況
        injected += 1;
        app.db.prepare(ROW).run(a.approval.quoteId);
        return original(args);
      };
      const r = await post(app, { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
      assert.deepEqual([injected, r.status, r.data.error.code], [1, 409, 'quote_used']);
      assert.equal(sim.calls, 0);
      assert.equal(count(app, 'sim_usage'), 0, '予約は残らない');
      assert.equal(count(app, 'gen_jobs'), 1, '残るのは他のプロセスが書いた行だけ');
    } finally { await app.close(); }
  });
}

test('見積もりは sendsDataOut に結び付く: 発行後に方式の宣言が変わったら quote_mismatch（何も書かない・呼ばない）。宣言が同じなら通る', async () => {
  const quiet = fake({ id: 'fake-real', mock: false, sendsDataOut: false });
  const loud = fake({ id: 'fake-real', mock: false, sendsDataOut: true });
  const app = await startTestApp({ genProviders: [quiet] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-real' });
    assert.equal(a.quote.sendsDataOut, false);
    assert.equal(app.db.prepare('SELECT sends_data_out FROM gen_quotes').get().sends_data_out, 0);
    const changed = new GenJobs({ db: app.db, budget: app.budget, simBudget: app.simBudget, gen: app.config.gen, printer: app.config.printer, providers: createGenProvidersFor(app, loud), tasks: app.jobs.tasks });
    const before = quoteState(app);
    await assert.rejects(changed.start({ prompt: PROMPT, image: null, providerId: 'fake-real', approval: a.approval, idempotencyKey: key(1), approver: 'owner' }), (e) => [e.status, e.code] .join() === '403,quote_mismatch');
    assert.deepEqual(quoteState(app), before);
    assert.equal(loud.calls, 0);
    const same = await post(app, { prompt: PROMPT, providerId: 'fake-real', idempotencyKey: key(2), approval: a.approval });
    assert.equal(same.status, 201, '同じ宣言の方式なら通る');
  } finally { await app.close(); }
});

function createGenProvidersFor(app, provider) {
  return app.jobs.providers.map((entry) => (entry.descriptor.id === provider.descriptor.id ? provider : entry));
}

test('複数プロセスの同時要求: BEGIN IMMEDIATE が database is locked で失敗したら 503 busy_db（再試行できる）。見積もりは未使用のまま、何も書かれず、後で同じ見積もりが通る。発行も同じ', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-locked-'));
  const file = path.join(dir, 'locked.sqlite');
  const db = openDb(file);
  const other = new DatabaseSync(file);
  try {
    const config = loadConfig({});
    const real = fake({ id: 'fake-real', mock: false, sendsDataOut: false });
    const jobs = new GenJobs({ db, budget: new Budget(db, config.ai), gen: config.gen, printer: config.printer, providers: [...jobsProviders(config), real], tasks: inlineTasks({}) });
    const quote = jobs.quote({ prompt: PROMPT, providerId: 'fake-real', approver: 'owner' });
    const approval = { quoteId: quote.id, providerId: 'fake-real', maxUsd: quote.maxUsd };
    const state = () => ({ quotes: db.prepare('SELECT COUNT(*) AS n FROM gen_quotes').get().n, jobs: db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, usage: db.prepare('SELECT COUNT(*) AS n FROM usage').get().n });
    const before = state();
    other.exec('BEGIN IMMEDIATE'); // 別の接続（別プロセスの代わり）が書き込みトランザクションを持ったまま
    try {
      await assert.rejects(jobs.start({ prompt: PROMPT, image: null, providerId: 'fake-real', approval, idempotencyKey: key(1), approver: 'owner' }),
        (e) => e instanceof AppError && [e.status, e.code].join() === '503,busy_db' && /もう一度/.test(e.message));
      assert.throws(() => jobs.quote({ prompt: PROMPT, providerId: 'fake-real', approver: 'owner' }), (e) => e instanceof AppError && e.code === 'busy_db' && e.status === 503);
      assert.deepEqual(state(), before, '何も書かれない');
      assert.equal(real.calls, 0);
      assert.equal(jobs.running, false, '混雑の印を残さない');
    } finally { other.exec('ROLLBACK'); }
    const done = await jobs.start({ prompt: PROMPT, image: null, providerId: 'fake-real', approval, idempotencyKey: key(2), approver: 'owner' });
    assert.equal(done.job.status, 'succeeded', '見積もりは使われておらず、同じ見積もりで再試行できる');
    assert.equal(real.calls, 1);
  } finally { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

function jobsProviders(config) {
  return createGenProviders(config.gen);
}
