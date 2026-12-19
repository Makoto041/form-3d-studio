// 模擬の有料方式（mock-ultra）と、模擬専用の帳簿（sim_usage）。金額はすべて仮想で、実際の支出ではない。
// 実際の AI 予算（usage）と取り違えないこと・上限で止まること・予約と精算が原子的で冪等なことを確かめる。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startTestApp, approve, runPaid, inlineTasks } from './helpers.js';
import { loadConfig } from '../server/config.js';
import { openDb, SCHEMA_VERSION } from '../server/db.js';
import { Budget, LEDGER_TABLES } from '../server/budget.js';
import { GenJobs } from '../server/gen/jobs.js';
import { createGenProviders } from '../server/gen/registry.js';
import { asSimulatedProvider, createMockPaidProvider } from '../server/gen/mock.js';
import { AppError } from '../server/errors.js';
import { defineProvider } from '../shared/gen/providers.js';
import { paidBlocker } from '../shared/gen/router.js';
import { toGlb } from '../shared/geometry/export.js';
import { blobMesh } from '../server/gen/mock.js';

const key = (n) => `sim-key-${String(n).padStart(4, '0')}`;
const SIM = { FORM_GEN_ULTRA: 'mock' };
const body = (n, extra = {}) => ({ prompt: '猫の置物', providerId: 'mock-ultra', idempotencyKey: key(n), ...extra }); // 見積もりの承認は go が付ける
const go = (app, n, { overrides, ...opts } = {}) => runPaid(app, { prompt: '猫の置物', providerId: 'mock-ultra', idempotencyKey: key(n), overrides, ...opts });
const rows = (app, table) => app.db.prepare(`SELECT provider, model, cost_usd, estimated, status FROM ${table} ORDER BY id`).all().map((r) => ({ ...r }));
const snapshotReal = (app) => JSON.stringify({ usage: app.db.prepare('SELECT * FROM usage ORDER BY id').all().map((r) => ({ ...r })), status: app.budget.status() });

/** 模擬の有料方式を装う偽物（mock && paid → 模擬の帳簿）。呼ばれた回数を数える。 */
function fakeSim({ id = 'fake-sim', costUsd = 0.5, generate } = {}) {
  const p = {
    calls: 0,
    descriptor: defineProvider({ id, tier: 'ultra', label: '模擬の有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd, available: true, mock: true, sendsDataOut: false }),
    async generate(input) { p.calls += 1; return generate ? generate(input) : { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-sim-1' }; },
  };
  return asSimulatedProvider(p);
}
/** 実際の有料方式を装う偽物（mock でない → 実際の予算）。 */
function fakeReal({ costUsd = 0.5 } = {}) {
  const p = {
    calls: 0,
    descriptor: defineProvider({ id: 'fake-real', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd, available: true, sendsDataOut: true }),
    async generate() { p.calls += 1; return { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-real-1', costUsd }; },
  };
  return p;
}

test('既定: mock-ultra は一覧に出ず、選べない（404）。模擬の既定値は 1 回 $0.40・月 $2・日 10 回', async () => {
  const cfg = loadConfig({});
  assert.deepEqual([cfg.gen.ultra, cfg.gen.ultraMockCostUsd, cfg.gen.simMonthlyBudgetUsd, cfg.gen.simDailyLimit], ['off', 0.4, 2, 10]);
  assert.deepEqual(createGenProviders(cfg.gen).map((e) => e.descriptor.id), ['precision', 'mock-creative']);
  const app = await startTestApp();
  try {
    const list = await app.call('GET', '/api/gen/providers');
    assert.ok(!list.data.providers.some((p) => p.id === 'mock-ultra'));
    assert.deepEqual(list.data.budget, { remainingUsd: 20, providerRemainingUsd: {} }); // 模擬の項目も出ない
    const run = await go(app, 1);
    assert.deepEqual([run.status, run.data.error.code], [404, 'unknown_provider']);
    assert.deepEqual([rows(app, 'usage').length, rows(app, 'sim_usage').length], [0, 0]);
  } finally { await app.close(); }
});

test('有効時だけ使える: 一覧に出て（模擬・有料・外部送信なし）、承認つきで実行でき、模擬の帳簿にだけ記録される', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    const list = await app.call('GET', '/api/gen/providers');
    const p = list.data.providers.find((x) => x.id === 'mock-ultra');
    assert.deepEqual([p.tier, p.paid, p.mock, p.estimatedUsd, p.sendsDataOut, p.available], ['ultra', true, true, 0.4, false, true]);
    const before = snapshotReal(app);
    const run = await go(app, 1);
    assert.equal(run.status, 201);
    assert.deepEqual([run.data.job.status, run.data.job.mock, run.data.job.costUsd, run.data.job.costEstimated], ['succeeded', true, 0.4, true]);
    assert.deepEqual(rows(app, 'sim_usage'), [{ provider: 'mock-ultra', model: 'mock-ultra-v1', cost_usd: 0.4, estimated: 1, status: 'ok' }]);
    assert.equal(snapshotReal(app), before, '実際の予算（usage と集計）は変わらない');
    assert.equal(run.data.budget.remainingUsd, 20);
    assert.equal(run.data.budget.simulatedRemainingUsd, 1.6);
    assert.deepEqual([run.data.budget.simulatedRequestsToday, run.data.budget.simulatedDailyLimit], [1, 10]);
    const health = await app.call('GET', '/api/health');
    assert.deepEqual([health.data.budget.spentUsd, health.data.budget.requestsToday, health.data.budget.remainingUsd], [0, 0, 20]);
  } finally { await app.close(); }
});

test('承認が無い・別の方式あて・見積もりと違う額・古い形: 予約も呼び出しも無い', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    const a = await approve(app, { providerId: 'mock-ultra' });
    assert.ok(a.ok);
    const q = a.approval.quoteId;
    for (const [approval, status, code] of [
      [undefined, 403, 'approval_required'],
      [{ ...a.approval, providerId: 'precision' }, 403, 'approval_required'],
      [{ ...a.approval, maxUsd: 0.3 }, 403, 'quote_mismatch'],
      [{ ...a.approval, maxUsd: 5 }, 403, 'quote_mismatch'],
      [{ providerId: 'mock-ultra', maxUsd: 0.4 }, 400, 'invalid_request'], // 見積もり ID の無い旧い形
      [{ quoteId: q, providerId: 'mock-ultra', maxUsd: 0.4, always: true }, 400, 'invalid_request'],
    ]) {
      const r = await app.call('POST', '/api/gen/jobs', body(1, { approval }));
      assert.deepEqual([r.status, r.data.error.code], [status, code], JSON.stringify(approval));
    }
    assert.equal(rows(app, 'sim_usage').length, 0);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 0);
  } finally { await app.close(); }
});

test('1 回の額: 模擬の 1 回の費用が模擬の月の残りを超えるなら、その 1 回で止まる', async () => {
  const app = await startTestApp({ env: { ...SIM, FORM_GEN_ULTRA_MOCK_COST_USD: '1', FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.5' } });
  try {
    const r = await go(app, 1); // 見積もりの発行の段階で止まる（模擬の残り $0.5 < 1 回 $1）
    assert.deepEqual([r.status, r.data.error.code], [402, 'over_budget']);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_quotes').get().n, 0);
    assert.equal(rows(app, 'sim_usage').length, 0);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 0);
  } finally { await app.close(); }
});

test('月の上限: 模擬の月 $0.80・1 回 $0.40 なら 2 回で止まり、3 回目は 402 で何も増えない', async () => {
  const app = await startTestApp({ env: { ...SIM, FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.8' } });
  try {
    for (const n of [1, 2]) assert.equal((await go(app, n)).status, 201);
    const third = await go(app, 3);
    assert.deepEqual([third.status, third.data.error.code], [402, 'over_budget']);
    assert.equal(rows(app, 'sim_usage').length, 2);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 2);
    // 帳簿の層でも同じ: 予約は budget_exceeded で拒まれ、行を残さない
    assert.throws(() => app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.4 }), (e) => e.code === 'budget_exceeded');
    assert.equal(rows(app, 'sim_usage').length, 2);
  } finally { await app.close(); }
});

test('日の回数: 模擬の日次 2 回なら 3 回目は 429 daily_limit（ジョブも予約も無い）。日が変われば再び使える', async () => {
  let at = new Date('2026-12-12T10:00:00Z');
  const app = await startTestApp({ env: { ...SIM, FORM_GEN_ULTRA_MOCK_COST_USD: '0.01', FORM_GEN_SIM_DAILY_LIMIT: '2' }, now: () => at });
  try {
    for (const n of [1, 2]) assert.equal((await go(app, n)).status, 201);
    const third = await go(app, 3);
    assert.deepEqual([third.status, third.data.error.code], [429, 'daily_limit']);
    assert.equal(rows(app, 'sim_usage').length, 2);
    at = new Date('2026-12-13T00:00:01Z');
    assert.equal((await go(app, 4)).status, 201);
  } finally { await app.close(); }
});

test('同時の予約: 上限を超えて予約されない（Budget の層・HTTP の層とも）', async () => {
  const ledger = (app) => app.simBudget;
  const app = await startTestApp({ env: { ...SIM, FORM_GEN_SIM_MONTHLY_BUDGET_USD: '1' } });
  try {
    const results = await Promise.allSettled(Array.from({ length: 6 }, async () => ledger(app).reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.4 })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
    assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'budget_exceeded'));
    assert.equal(ledger(app).status().spentUsd, 0.8);
  } finally { await app.close(); }
  // HTTP の層（主体は 1 つ = owner）: 主体ごとに生きている見積もりは 1 件。5 件の見積もりを先に出すと、生きているのは最後に発行された 1 件だけなので、
  // 5 件を同時に開始しても 201 は 1 件まで、残りは 409 quote_superseded（呼び出しも予約も無い）。使用は月の上限を超えない。
  // 月の上限そのもの（成功ちょうど 2 件・残りは 402）は、主体を分けた次の試験が別接続で確かめる。
  const http = await startTestApp({ env: { ...SIM, FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.8' } });
  try {
    const approvals = [];
    for (let i = 0; i < 5; i += 1) approvals.push((await approve(http, { providerId: 'mock-ultra' })).approval);
    const rs = await Promise.all(approvals.map((approval, i) => http.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-ultra', idempotencyKey: key(i + 1), approval })));
    assert.equal(rs.filter((r) => r.status === 201).length, 1, JSON.stringify(rs.map((r) => r.status)));
    assert.deepEqual(rs.filter((r) => r.status !== 201).map((r) => [r.status, r.data.error.code]), Array(4).fill([409, 'quote_superseded']));
    assert.equal(approvals.findIndex((_, i) => rs[i].status === 201), 4, '生きている見積もりは最後に発行した 1 件');
    assert.ok(http.simBudget.status().spentUsd <= 0.8);
    assert.deepEqual([rows(http, 'sim_usage').length, http.simBudget.status().spentUsd, rowCount(http, 'gen_jobs')], [1, 0.4, 1]);
  } finally { await http.close(); }
});

test('同時の予約（別接続の GenJobs 5 つ・別々の主体）: 月の上限 $0.80・1 回 $0.40 なら、成功はちょうど 2 件で、残り 3 件は 402 over_budget。使用はちょうど $0.80', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-sim-multi-'));
  const file = path.join(dir, 'multi.sqlite');
  const releases = [];
  let calls = 0;
  // 遅い偽物: 呼ばれたら、試験が放すまで終わらない（予約を持ったまま同時に並ぶ）。通信しない
  const slow = fakeSim({ costUsd: 0.4, generate: () => { calls += 1; return new Promise((resolve) => { releases.push(() => resolve({ bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'slow-1' })); }); } });
  const config = loadConfig({ FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.8' });
  const dbs = [1, 2, 3, 4, 5].map(() => openDb(file)); // 同じ DB ファイルへの別接続（接続ごとに Budget・GenJobs。running の直列化は接続の中だけ）
  let pending = [];
  try {
    const jobs = dbs.map((db) => new GenJobs({
      db, budget: new Budget(db, config.ai),
      simBudget: new Budget(db, { monthlyBudgetUsd: config.gen.simMonthlyBudgetUsd, dailyRequestLimit: config.gen.simDailyLimit }, undefined, { table: LEDGER_TABLES.simulated }),
      gen: config.gen, printer: config.printer, providers: createGenProviders(config.gen, [slow]), tasks: inlineTasks({}),
    }));
    // 主体を分けるので、見積もりは互いを置き換えない。5 件とも、発行の時点では月の残りに収まる
    const quotes = jobs.map((j, i) => j.quote({ prompt: '猫の置物', providerId: 'fake-sim', approver: `p${i + 1}` }));
    assert.equal(dbs[0].prepare('SELECT COUNT(*) AS n FROM gen_quotes WHERE superseded_at IS NULL').get().n, 5);
    const outcomes = [];
    pending = jobs.map((j, i) => j.start({ prompt: '猫の置物', image: null, providerId: 'fake-sim', approval: { quoteId: quotes[i].id, providerId: 'fake-sim', maxUsd: quotes[i].maxUsd }, idempotencyKey: key(i + 1), approver: `p${i + 1}` })
      .then((r) => outcomes.push({ ok: true, r }), (e) => outcomes.push({ ok: false, status: e.status, code: e.code })));
    // 上限で拒まれた 3 件が決着し、予約を取った 2 件が呼び出しの途中で待つまで待つ（固定の待ち時間にしない）
    const deadline = Date.now() + 5000;
    while ((outcomes.length < 3 || releases.length < 2) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual([outcomes.length, releases.length], [3, 2], '拒否 3・呼び出し中 2');
    assert.deepEqual(outcomes.map((o) => [o.ok, o.status, o.code]), Array(3).fill([false, 402, 'over_budget']));
    assert.deepEqual([dbs[0].prepare('SELECT COUNT(*) AS n FROM sim_usage').get().n, dbs[0].prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM sim_usage').get().s], [2, 0.8], '予約は 2 件・$0.80（呼び出しの途中でも上限まで）');
    releases.forEach((release) => release());
    await Promise.all(pending);
    assert.deepEqual([outcomes.filter((o) => o.ok).length, outcomes.filter((o) => !o.ok && o.status === 402 && o.code === 'over_budget').length], [2, 3]);
    assert.ok(outcomes.filter((o) => o.ok).every((o) => o.r.job.status === 'succeeded'));
    assert.equal(calls, 2, '拒否された 3 件は呼び出さない');
    const used = dbs[0].prepare('SELECT COUNT(*) AS n, SUM(cost_usd) AS s FROM sim_usage').get();
    assert.deepEqual([used.n, used.s, dbs[0].prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n], [2, 0.8, 2]);
    assert.equal(new Budget(dbs[0], { monthlyBudgetUsd: 0.8, dailyRequestLimit: 10 }, undefined, { table: LEDGER_TABLES.simulated }).status().spentUsd, 0.8);
  } finally {
    releases.forEach((release) => release()); // 途中で落ちても、待っている呼び出しを残さない
    await Promise.allSettled(pending);
    dbs.forEach((db) => db.close());
    rmSync(dir, { recursive: true, force: true });
  }
});

test('失敗・取消: 課金なしと明示された失敗は予約が戻る。不明な失敗・時間切れは最大額のまま（過小に数えない）', async () => {
  const cases = [
    [() => { throw new AppError(502, 'upstream_error', '失敗', { billed: 'none' }); }, 0, 2],
    [() => { throw new AppError(502, 'upstream_error', '失敗'); }, 0.5, 1.5],
    [() => { throw new Error('boom'); }, 0.5, 1.5],
  ];
  for (const [generate, cost, remaining] of cases) {
    const p = fakeSim({ generate });
    const app = await startTestApp({ genProviders: [p] });
    try {
      const before = snapshotReal(app);
      const r = await runPaid(app, { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(1) });
      assert.equal(r.data.job.status, 'failed');
      assert.equal(r.data.job.costUsd, cost);
      assert.equal(app.simBudget.status().remainingUsd, remaining);
      assert.equal(rows(app, 'sim_usage').length, 1);
      assert.equal(p.calls, 1, '自動の再試行はしない');
      assert.equal(snapshotReal(app), before);
    } finally { await app.close(); }
  }
  const slow = fakeSim({ generate: () => new Promise(() => {}) });
  const app = await startTestApp({ env: { FORM_GEN_TIMEOUT_MS: '1000' }, genProviders: [slow] });
  try {
    const r = await runPaid(app, { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(1) });
    assert.deepEqual([r.data.job.error.code, r.data.job.costUsd], ['gen_timeout', 0.5]);
    assert.equal(app.simBudget.status().remainingUsd, 1.5);
  } finally { await app.close(); }
});

test('精算の冪等: 同じ精算を繰り返しても変わらない。戻した予約は、その後の予約で再び使える', async () => {
  const app = await startTestApp();
  try {
    const id = app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 1.5 });
    assert.equal(app.simBudget.status().remainingUsd, 0.5);
    for (let i = 0; i < 3; i += 1) app.simBudget.settle(id, { costUsd: 0, status: 'upstream_error' });
    assert.deepEqual([app.simBudget.status().remainingUsd, rows(app, 'sim_usage').length], [2, 1]);
    assert.doesNotThrow(() => app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 2 }));
  } finally { await app.close(); }
});

test('同じ冪等キーの再送: 二重に予約・呼び出し・記録をしない。別の内容なら 409', async () => {
  const p = fakeSim();
  const app = await startTestApp({ genProviders: [p] });
  try {
    const { approval } = await approve(app, { prompt: '猫', providerId: 'fake-sim' });
    const b = { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(1), approval };
    const first = await app.call('POST', '/api/gen/jobs', b);
    const again = await app.call('POST', '/api/gen/jobs', b);
    assert.deepEqual([first.status, again.status, again.data.replayed, again.data.job.id], [201, 200, true, first.data.job.id]);
    assert.deepEqual([p.calls, rows(app, 'sim_usage').length, app.simBudget.status().remainingUsd], [1, 1, 1.5]);
    assert.equal((await app.call('POST', '/api/gen/jobs', { ...b, prompt: '犬' })).data.error.code, 'idempotency_conflict');
    assert.equal(rows(app, 'sim_usage').length, 1);
  } finally { await app.close(); }
});

test('帳簿の分離: 実の有料方式は usage にだけ、模擬は sim_usage にだけ入り、互いの上限・停止に影響しない', async () => {
  const real = fakeReal();
  const sim = fakeSim();
  const app = await startTestApp({ genProviders: [real, sim] });
  try {
    const r = await runPaid(app, { prompt: '猫', providerId: 'fake-real', idempotencyKey: key(1) });
    assert.equal(r.status, 201);
    assert.deepEqual([rows(app, 'usage').map((x) => x.provider), rows(app, 'sim_usage').length], [['fake-real'], 0]);
    assert.equal(app.simBudget.status().spentUsd, 0, '実方式の使用量は模擬の帳簿に入らない');
    const realBefore = snapshotReal(app);
    const s = await runPaid(app, { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(2) });
    assert.equal(s.status, 201);
    assert.equal(snapshotReal(app), realBefore, '模擬の使用量は実予算の集計に入らない');
    assert.deepEqual(rows(app, 'sim_usage').map((x) => x.provider), ['fake-sim']);
    assert.ok(!rows(app, 'usage').some((x) => x.provider === 'fake-sim'));
  } finally { await app.close(); }
  // 実予算が尽きても模擬は止まらず、模擬が尽きても実方式は止まらない
  const exhaustedReal = await startTestApp({ env: { ...SIM, FORM_AI_MONTHLY_BUDGET_USD: '0' } });
  try { assert.equal((await go(exhaustedReal, 1)).status, 201); } finally { await exhaustedReal.close(); }
  const exhaustedSim = await startTestApp({ env: { FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0' }, genProviders: [fakeReal(), fakeSim()] });
  try {
    const s = await runPaid(exhaustedSim, { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(1) });
    assert.deepEqual([s.status, s.data.error.code], [402, 'over_budget']);
    const r = await runPaid(exhaustedSim, { prompt: '猫', providerId: 'fake-real', idempotencyKey: key(2) });
    assert.equal(r.status, 201);
  } finally { await exhaustedSim.close(); }
});

test('模擬の帳簿が渡されていなければ、模擬の有料方式は実予算へ回さず止まる（予約も呼び出しも無い）', async () => {
  const sim = fakeSim();
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const { approval } = await approve(app, { prompt: '猫', providerId: 'fake-sim' }); // 帳簿のある側で見積もりを取り、帳簿の無い側で承認する
    const jobs = new GenJobs({ db: app.db, budget: app.budget, gen: app.config.gen, printer: app.config.printer, providers: createGenProviders(app.config.gen, [sim]), tasks: app.jobs.tasks });
    await assert.rejects(jobs.start({ prompt: '猫', image: null, providerId: 'fake-sim', approval, idempotencyKey: key(1), approver: 'owner' }), (e) => e.code === 'ledger_invalid');
    assert.deepEqual([sim.calls, rows(app, 'usage').length, rows(app, 'sim_usage').length], [0, 0, 0]);
  } finally { await app.close(); }
});

test('無効な設定は fail closed: 負・NaN・上限超え・非整数は起動時に拒否。帳簿の層でも拒否', async () => {
  for (const env of [
    { FORM_GEN_ULTRA: 'real' }, { FORM_GEN_ULTRA: 'on' },
    { FORM_GEN_SIM_MONTHLY_BUDGET_USD: '-1' }, { FORM_GEN_SIM_MONTHLY_BUDGET_USD: 'NaN' }, { FORM_GEN_SIM_MONTHLY_BUDGET_USD: 'Infinity' }, { FORM_GEN_SIM_MONTHLY_BUDGET_USD: '101' },
    { FORM_GEN_SIM_DAILY_LIMIT: '-1' }, { FORM_GEN_SIM_DAILY_LIMIT: '1.5' }, { FORM_GEN_SIM_DAILY_LIMIT: '1001' }, { FORM_GEN_SIM_DAILY_LIMIT: 'x' },
    { FORM_GEN_ULTRA_MOCK_COST_USD: '0' }, { FORM_GEN_ULTRA_MOCK_COST_USD: '-0.4' }, { FORM_GEN_ULTRA_MOCK_COST_USD: 'NaN' }, { FORM_GEN_ULTRA_MOCK_COST_USD: '11' },
  ]) assert.throws(() => loadConfig(env), /不正|off か mock/, JSON.stringify(env));
  for (const costUsd of [0, -1, NaN, Infinity, '0.4', undefined]) assert.throws(() => createMockPaidProvider({ costUsd }), /費用/);

  const db = openDb(':memory:');
  for (const ai of [{ monthlyBudgetUsd: -1, dailyRequestLimit: 1 }, { monthlyBudgetUsd: NaN, dailyRequestLimit: 1 }, { monthlyBudgetUsd: 1, dailyRequestLimit: 1.5 }, { monthlyBudgetUsd: 1, dailyRequestLimit: -1 }, { monthlyBudgetUsd: 1 }, null]) {
    assert.throws(() => new Budget(db, ai, undefined, { table: LEDGER_TABLES.simulated }), (e) => e.code === 'ledger_invalid', JSON.stringify(ai));
  }
  assert.throws(() => new Budget(db, { monthlyBudgetUsd: 1, dailyRequestLimit: 1 }, undefined, { table: 'works; DROP TABLE usage' }), TypeError);
  const ledger = new Budget(db, { monthlyBudgetUsd: 1, dailyRequestLimit: 5 }, undefined, { table: LEDGER_TABLES.simulated });
  for (const worstCaseUsd of [NaN, -0.1, Infinity, '0.1', undefined]) {
    assert.throws(() => ledger.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd }), (e) => e.code === 'ledger_invalid', String(worstCaseUsd));
  }
  assert.throws(() => ledger.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.1, providerCapUsd: NaN }), (e) => e.code === 'ledger_invalid');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sim_usage').get().n, 0);
  // 上限の値は作ったときに凍結される: 後から書き換えて（壊して・広げて）通すことはできない。表・種類も外から書き換えられない。
  assert.throws(() => { ledger.ai = { monthlyBudgetUsd: NaN, dailyRequestLimit: 5 }; }, TypeError);
  assert.ok(Object.isFrozen(ledger.ai));
  assert.throws(() => { ledger.ai.monthlyBudgetUsd = 1e9; }, TypeError);
  assert.equal(ledger.status().monthlyBudgetUsd, 1);
  assert.throws(() => { ledger.table = 'usage'; }, TypeError);
  assert.throws(() => { ledger.simulated = false; }, TypeError);
  assert.deepEqual([ledger.table, ledger.simulated], ['sim_usage', true]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sim_usage').get().n, 0);
  db.close();
});

test('読めない行（旧形式・壊れた行）が模擬の帳簿にあれば、数えずに止まる（fail closed）', async () => {
  for (const [at, cost] of [['not-a-date', 0.1], ['2026-12-12T00:00:00.000Z', -5], ['12/12/2026', 0.1]]) {
    const app = await startTestApp({ env: SIM });
    try {
      app.db.prepare("INSERT INTO sim_usage (at, provider, model, input_tokens, output_tokens, cost_usd, status) VALUES (?, 'mock-ultra', 'm', 0, 0, ?, 'ok')").run(at, cost);
      assert.throws(() => app.simBudget.status(), (e) => e.code === 'ledger_invalid', at);
      const r = await go(app, 1);
      assert.deepEqual([r.status, r.data.error.code], [402, 'over_budget'], at);
      assert.equal(rows(app, 'sim_usage').length, 1, '新しい予約は書かれない');
      assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 0);
    } finally { await app.close(); }
  }
});

test('reserve の within: 同じトランザクションで書き、例外なら予約も残さない。成功すれば一緒に確定する', async () => {
  const app = await startTestApp();
  try {
    assert.throws(() => app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.4, within: () => { throw new Error('中断'); } }), /中断/);
    assert.equal(rows(app, 'sim_usage').length, 0);
    const id = app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.4, within: (rid) => { app.db.prepare("INSERT INTO works (id, name, created_at, updated_at) VALUES ('w1', ?, 't', 't')").run(String(rid)); } });
    assert.equal(app.db.prepare("SELECT name FROM works WHERE id = 'w1'").get().name, String(id));
    assert.equal(rows(app, 'sim_usage').length, 1);
    assert.doesNotThrow(() => app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.4 })); // トランザクションが開いたままではない
  } finally { await app.close(); }
});

test('ルーター: 模擬の方式は模擬の残りで判定し、残りが無い・数でないときは止める（実の残りは使わない）', () => {
  const mock = defineProvider({ id: 'mock-ultra', tier: 'ultra', label: 'm', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.4, available: true, mock: true });
  const real = defineProvider({ id: 'real-x', tier: 'ultra', label: 'r', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.4, available: true });
  assert.equal(paidBlocker(mock, { budget: { remainingUsd: 100, simulatedRemainingUsd: 0.4 } }), null);
  assert.equal(paidBlocker(mock, { budget: { remainingUsd: 100, simulatedRemainingUsd: 0.39 } }).code, 'over_budget');
  for (const bad of [undefined, NaN, '5', null]) assert.equal(paidBlocker(mock, { budget: { remainingUsd: 100, simulatedRemainingUsd: bad } }).code, 'over_budget', String(bad));
  assert.equal(paidBlocker(real, { budget: { remainingUsd: 0.4, simulatedRemainingUsd: 0 } }), null, '実方式は実の残りだけを見る');
  assert.equal(paidBlocker(real, { budget: { simulatedRemainingUsd: 100 } }).code, 'over_budget', '実の残りが無ければ止める');
});

test('移行: 版 6 の DB を開くと sim_usage ができ、既存の行は変わらない。開き直しても同じ。版が新しい DB は開かない', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-migrate-'));
  const file = path.join(dir, 'old.sqlite');
  try {
    const db = openDb(file);
    db.exec('ALTER TABLE gen_jobs DROP COLUMN ledger; DROP INDEX gen_jobs_quote; ALTER TABLE gen_jobs DROP COLUMN quote_id; DROP TABLE gen_quotes; DROP TABLE sim_usage; DROP TABLE ledger_halts; DROP TABLE ledger_overruns; ALTER TABLE usage DROP COLUMN holder; PRAGMA user_version = 6;');
    db.prepare("INSERT INTO usage (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES ('2026-12-01T00:00:00.000Z', 'anthropic', 'm', 1, 2, 0.5, 0, 'ok')").run();
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const re = openDb(file);
      assert.equal(re.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(re.prepare('SELECT COUNT(*) AS n FROM gen_quotes').get().n, 0);
      assert.equal(re.prepare('SELECT COUNT(*) AS n FROM sim_usage').get().n, 0);
      assert.deepEqual(re.prepare('SELECT provider, cost_usd FROM usage').all().map((r) => ({ ...r })), [{ provider: 'anthropic', cost_usd: 0.5 }]);
      re.close();
    }
    const newer = openDb(file);
    newer.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    newer.close();
    assert.throws(() => openDb(file), /新しい/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('壊れた模擬の帳簿でも、無料の方式（providers・plan・mock-creative のジョブ）は 500 にならず動く。模擬の有料方式だけが止まる', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    app.db.prepare("INSERT INTO sim_usage (at, provider, model, input_tokens, output_tokens, cost_usd, status) VALUES ('not-a-date', 'mock-ultra', 'm', 0, 0, 0.1, 'ok')").run();
    assert.throws(() => app.simBudget.status(), (e) => e.code === 'ledger_invalid');
    const list = await app.call('GET', '/api/gen/providers');
    assert.equal(list.status, 200);
    assert.deepEqual([list.data.budget.simulatedRemainingUsd, list.data.budget.simulatedRequestsToday, list.data.budget.simulatedDailyLimit, list.data.budget.providerRemainingUsd['mock-ultra']], [null, null, null, 0]);
    assert.equal(list.data.budget.remainingUsd, 20);
    const plan = await app.call('POST', '/api/gen/plan', { prompt: '猫の置物を細部まで' });
    assert.equal(plan.status, 200);
    assert.equal(plan.data.route.decision.providerId, 'mock-creative');
    assert.equal(plan.data.route.offers.find((o) => o.providerId === 'mock-ultra').blocked.code, 'over_budget');
    const free = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(1) });
    assert.deepEqual([free.status, free.data.job.status, free.data.budget.simulatedRemainingUsd], [201, 'succeeded', null]);
    // 模擬の有料方式は止まり、予約も呼び出しも無い。予約の側（reserve）は今までどおり例外で止まる
    const paid = await go(app, 2);
    assert.deepEqual([paid.status, paid.data.error.code], [402, 'over_budget']);
    assert.throws(() => app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.4 }), (e) => e.code === 'ledger_invalid');
    assert.equal(rows(app, 'sim_usage').length, 1);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 1, '無料のジョブだけ');
  } finally { await app.close(); }
});

test('mock は外部へ送らない方式だけ: mock && sendsDataOut は宣言で拒否され、帳簿の選択も sendsDataOut === false を要る', async () => {
  const base = { tier: 'ultra', label: 'x', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.4, available: true };
  assert.throws(() => defineProvider({ ...base, id: 'liar-mock', mock: true, sendsDataOut: true }), /mock の方式は外部へ送信できません/);
  assert.doesNotThrow(() => defineProvider({ ...base, id: 'ok-mock', mock: true, sendsDataOut: false }));
  assert.doesNotThrow(() => defineProvider({ ...base, id: 'ok-real', mock: false, sendsDataOut: true }));
  const app = await startTestApp({ env: SIM });
  try {
    // 模擬の帳簿へ入るのは、登録口（asSimulatedProvider）を通した方式だけ。旗だけの記述子・登録していない方式は実の帳簿
    const entry = (d) => ({ descriptor: d, generate: async () => ({}) });
    const flags = { mock: true, paid: true, sendsDataOut: false };
    assert.equal(app.jobs.ledger(asSimulatedProvider(entry(flags))), app.simBudget);
    assert.equal(app.jobs.ledger(entry(flags)), app.budget, '旗がそろっていても、登録していなければ実の帳簿');
    assert.equal(app.jobs.ledger(flags), app.budget, '記述子だけを渡しても実の帳簿');
    // 登録後に宣言が変わって旗がそろわなくなった入れ物も、模擬の帳簿へは回さない（実の帳簿＝実の上限・停止の判定に回る）
    for (const bad of [{ ...flags, sendsDataOut: true }, { mock: true, paid: true }, { ...flags, mock: 'true' }, { ...flags, mock: false }, { ...flags, paid: false }]) {
      const registered = asSimulatedProvider(entry(flags));
      registered.descriptor = bad;
      assert.equal(app.jobs.ledger(registered), app.budget, JSON.stringify(bad));
    }
    // 登録口は旗がそろわない方式を拒否する
    for (const bad of [{ ...flags, sendsDataOut: true }, { mock: true, paid: true }, { ...flags, mock: false }, { ...flags, paid: false }]) assert.throws(() => asSimulatedProvider(entry(bad)), /模擬の有料方式は/);
    assert.throws(() => asSimulatedProvider({ descriptor: flags }), /模擬の有料方式は/, 'generate が無い');
  } finally { await app.close(); }
  // 判定側も === true（truthy な自己申告で模擬の残りを使わない）
  const truthy = { ...defineProvider({ ...base, id: 'real-y', mock: false, sendsDataOut: true }), mock: 'yes' };
  assert.equal(paidBlocker(truthy, { budget: { remainingUsd: 0, simulatedRemainingUsd: 100 } }).code, 'over_budget');
});

test('方式ごとの上限（providerCapUsd）は模擬の帳簿にも効く: 上限を小さくすると 2 回目が止まる（月の予算には余裕がある）', async () => {
  const app = await startTestApp({ env: { ...SIM, FORM_GEN_PROVIDER_MONTHLY_CAP_USD: '0.5', FORM_GEN_SIM_MONTHLY_BUDGET_USD: '10' } });
  try {
    assert.equal((await go(app, 1)).status, 201);
    const second = await go(app, 2);
    assert.deepEqual([second.status, second.data.error.code], [402, 'over_provider_cap']);
    assert.equal(rows(app, 'sim_usage').length, 1);
    assert.equal(app.simBudget.status().remainingUsd, 9.6);
    // 帳簿の層でも同じ（予約は provider_cap_exceeded で拒まれ、行を残さない）
    assert.throws(() => app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.4, providerCapUsd: 0.5 }), (e) => e.code === 'provider_cap_exceeded');
    assert.equal(rows(app, 'sim_usage').length, 1);
  } finally { await app.close(); }
});

// ---- 振り分けは出自で決まる（自己申告の旗では模擬の帳簿に入らない）・名前の予約
const rowCount = (app, table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const flagOnly = (id) => ({
  calls: 0,
  descriptor: defineProvider({ id, tier: 'ultra', label: '旗だけの偽物', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, mock: true, sendsDataOut: false }),
  async generate() { return { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'flag-1' }; },
});

test('出自: 旗だけの有料の模擬方式（mock・paid・sendsDataOut:false・未登録）は、本番の配線（createGenProviders）で起動時に拒否される。無料の mock は対象外', () => {
  const gen = loadConfig({}).gen;
  assert.throws(() => createGenProviders(gen, [flagOnly('flag-only')]), /asSimulatedProvider を通していません/);
  assert.throws(() => createGenProviders({ ...gen, ultra: 'mock' }, [flagOnly('flag-only')]), /asSimulatedProvider を通していません/, '組み込みと併存しても同じ');
  assert.doesNotThrow(() => createGenProviders(gen, [asSimulatedProvider(flagOnly('flag-only'))]));
});

// 配線（createGenProviders）を通さずに GenJobs へ直接渡す: 振り分けが旗でなく出自で決まることを、配線の拒否とは独立に固定する。
// 実の帳簿の予算だけを変えて、旗だけの方式が模擬の帳簿（残り $2）へ回れば結果が変わる構成。
function directJobs(monthly) {
  const config = loadConfig({ FORM_GEN_ULTRA: 'mock', FORM_AI_MONTHLY_BUDGET_USD: monthly });
  const db = openDb(':memory:');
  const budget = new Budget(db, config.ai);
  const simBudget = new Budget(db, { monthlyBudgetUsd: config.gen.simMonthlyBudgetUsd, dailyRequestLimit: config.gen.simDailyLimit }, undefined, { table: LEDGER_TABLES.simulated });
  const flag = flagOnly('flag-only');
  const jobs = new GenJobs({ db, budget, simBudget, gen: config.gen, printer: config.printer, providers: [...createGenProviders(config.gen), flag], tasks: inlineTasks({}) });
  return { db, jobs, flag };
}
const n = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('出自（配線を通さない）: 旗だけの外部方式が組み込みの模擬方式と併存しても、見積もりと予約は実の帳簿を使う（実の予算が足りれば実行でき、足りなければ見積もりで止まる）', async () => {
  const ok = directJobs('5');
  try {
    const quote = ok.jobs.quote({ prompt: '猫の置物', providerId: 'flag-only', approver: 'owner' });
    assert.deepEqual([quote.simulated, quote.ledger.kind], [false, 'real']);
    assert.equal(ok.db.prepare('SELECT simulated FROM gen_quotes').get().simulated, 0);
    const done = await ok.jobs.start({ prompt: '猫の置物', image: null, providerId: 'flag-only', approval: { quoteId: quote.id, providerId: 'flag-only', maxUsd: quote.maxUsd }, idempotencyKey: key(1), approver: 'owner' });
    assert.equal(done.job.status, 'succeeded');
    assert.deepEqual([ok.db.prepare("SELECT COUNT(*) AS n FROM usage WHERE provider = 'flag-only'").get().n, n(ok.db, 'sim_usage')], [1, 0], 'usage に 1 行、sim_usage は 0 行');
    // 組み込みの模擬方式は、同じ構成でも模擬の帳簿
    const sq = ok.jobs.quote({ prompt: '猫の置物', providerId: 'mock-ultra', approver: 'owner' });
    assert.deepEqual([sq.simulated, sq.ledger.kind], [true, 'simulated']);
  } finally { ok.db.close(); }
  const tight = directJobs('0.3'); // 実の予算 0.3 < 費用 0.5（模擬の残り $2 には収まる）
  try {
    assert.throws(() => tight.jobs.quote({ prompt: '猫の置物', providerId: 'flag-only', approver: 'owner' }), (e) => e instanceof AppError && e.status === 402 && e.code === 'over_budget');
    assert.deepEqual([n(tight.db, 'gen_quotes'), n(tight.db, 'sim_usage'), n(tight.db, 'usage')], [0, 0, 0]);
  } finally { tight.db.close(); }
});

test('出自: 登録口を通した方式は、宣言を差し替えても同じ入れ物なら模擬の帳簿のまま。入れ物を作り直して旗だけにすれば実の帳簿', async () => {
  const sim = fakeSim();
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const entry = app.jobs.providers.find((e) => e.descriptor.id === 'fake-sim');
    assert.equal(app.jobs.ledger(entry), app.simBudget);
    entry.descriptor = defineProvider({ ...entry.descriptor, id: 'fake-sim', costUsd: 0.3, tier: 'ultra', label: 'x', output: 'mesh', accepts: { text: true, image: true }, paid: true, available: true, mock: true, sendsDataOut: false });
    assert.equal(app.jobs.ledger(entry), app.simBudget, '同じ入れ物なら印は保たれる');
    assert.equal(app.jobs.ledger({ descriptor: entry.descriptor, generate: entry.generate }), app.budget, '入れ物を作り直せば印は無い');
  } finally { await app.close(); }
});

test('名前の予約: id mock / mock- で始まる id は、mock は外から使えない。mock- は登録口を通した方式だけ。起動時に拒否される', () => {
  const gen = loadConfig({}).gen;
  const free = (id, extra = {}) => ({ descriptor: defineProvider({ id, tier: 'creative', label: 'x', output: 'mesh', accepts: { text: true, image: true }, paid: false, costUsd: 0, available: true, ...extra }), generate: async () => ({}) });
  const paid = (id) => ({ descriptor: defineProvider({ id, tier: 'ultra', label: 'x', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.4, available: true, mock: true, sendsDataOut: false }), generate: async () => ({}) });
  for (const id of ['mock', 'mock-x', 'mock-ultra2']) {
    assert.throws(() => createGenProviders(gen, [free(id)]), /予約されています/, `無料: ${id}`);
    assert.throws(() => createGenProviders(gen, [paid(id)]), /予約されています/, `旗だけの有料: ${id}`);
    if (id === 'mock') assert.throws(() => createGenProviders(gen, [asSimulatedProvider(paid(id))]), /予約されています/, '登録しても id mock は使えない');
    else assert.doesNotThrow(() => createGenProviders(gen, [asSimulatedProvider(paid(id))]), `登録口を通した方式は使える: ${id}`);
  }
  assert.doesNotThrow(() => createGenProviders(gen, [free('mockery'), free('my-mock')]), 'mock- で始まらない名前は予約の対象外');
  // 組み込みは今までどおり
  assert.deepEqual(createGenProviders({ ...gen, creative: 'mock', ultra: 'mock' }).map((e) => e.descriptor.id), ['precision', 'mock-creative', 'mock-ultra']);
});

test('名前の予約: id mock の有料方式は、旗だけでも登録しても拒否される（実の集計の除外に漏れる行は作れない）。reserve も provider mock を拒否する', async () => {
  const gen = loadConfig({}).gen;
  assert.throws(() => createGenProviders(gen, [flagOnly('mock')]), /予約されています/);
  assert.throws(() => createGenProviders(gen, [asSimulatedProvider(flagOnly('mock'))]), /予約されています/);
  const app = await startTestApp({ env: SIM });
  try {
    for (const ledger of [app.budget, app.simBudget]) {
      assert.throws(() => ledger.reserve({ provider: 'mock', model: 'x', worstCaseUsd: 0.1 }), (e) => e instanceof AppError && e.code === 'ledger_invalid');
    }
    assert.deepEqual([rowCount(app, 'usage'), rowCount(app, 'sim_usage')], [0, 0]);
    assert.doesNotThrow(() => app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.1 }));
  } finally { await app.close(); }
});

test('帳簿の配線の照合: 実と模擬の取り違え・同じ実体・別の DB の帳簿は、GenJobs の構築で拒否する（fail closed）', async () => {
  const app = await startTestApp({ env: { FORM_GEN_ULTRA: 'mock' } });
  const other = await startTestApp({ env: { FORM_GEN_ULTRA: 'mock' } });
  try {
    const { db, budget, config } = app;
    const base = { db, gen: config.gen, printer: config.printer, providers: app.jobs.providers, tasks: inlineTasks() };
    const sim = new Budget(db, { monthlyBudgetUsd: 2, dailyRequestLimit: 10 }, undefined, { table: LEDGER_TABLES.simulated });
    assert.doesNotThrow(() => new GenJobs({ ...base, budget, simBudget: sim }));
    assert.doesNotThrow(() => new GenJobs({ ...base, budget }), '模擬の帳簿なしは従来どおり構築できる（模擬の有料方式は使う時点で止まる）');
    const otherSim = new Budget(other.db, { monthlyBudgetUsd: 2, dailyRequestLimit: 10 }, undefined, { table: LEDGER_TABLES.simulated });
    const wrong = [
      ['実の帳簿の位置に模擬の帳簿', { budget: sim, simBudget: sim }],
      ['実の帳簿の位置に模擬の帳簿（模擬なし）', { budget: sim }],
      ['模擬の帳簿の位置に実の帳簿（同じ実体）', { budget, simBudget: budget }],
      ['模擬の帳簿の位置に、別の実体の実の帳簿', { budget, simBudget: new Budget(db, config.ai) }],
      ['別の DB の実の帳簿', { budget: other.budget, simBudget: sim }],
      ['別の DB の模擬の帳簿', { budget, simBudget: otherSim }],
      ['帳簿でないもの', { budget: { simulated: false }, simBudget: sim }],
      ['実の帳簿なし', { budget: null, simBudget: sim }],
      ['模擬の帳簿が帳簿でない', { budget, simBudget: { simulated: true } }],
      // 同じ形（simulated と usesDb）を持つだけの、Budget でないもの。実・模擬のどちらの位置でも拒否する
      ['実の帳簿と同じ形の別物', { budget: { simulated: false, usesDb: () => true }, simBudget: sim }],
      ['模擬の帳簿と同じ形の別物', { budget, simBudget: { simulated: true, usesDb: () => true } }],
      ['実の帳簿を写しただけの別物', { budget: Object.assign(Object.create(null), { simulated: false, usesDb: (d) => d === db, status: () => budget.status() }), simBudget: sim }],
    ];
    for (const [label, ledgers] of wrong) assert.throws(() => new GenJobs({ ...base, ...ledgers }), TypeError, label);
  } finally { await app.close(); await other.close(); }
});
