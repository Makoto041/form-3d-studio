// 模擬の有料方式（mock-ultra）と、模擬専用の帳簿（sim_usage）。金額はすべて仮想で、実際の支出ではない。
// 実際の AI 予算（usage）と取り違えないこと・上限で止まること・予約と精算が原子的で冪等なことを確かめる。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startTestApp } from './helpers.js';
import { loadConfig } from '../server/config.js';
import { openDb } from '../server/db.js';
import { Budget, LEDGER_TABLES } from '../server/budget.js';
import { GenJobs } from '../server/gen/jobs.js';
import { createGenProviders } from '../server/gen/registry.js';
import { createMockPaidProvider } from '../server/gen/mock.js';
import { AppError } from '../server/errors.js';
import { defineProvider } from '../shared/gen/providers.js';
import { paidBlocker } from '../shared/gen/router.js';
import { toGlb } from '../shared/geometry/export.js';
import { blobMesh } from '../server/gen/mock.js';

const key = (n) => `sim-key-${String(n).padStart(4, '0')}`;
const SIM = { FORM_GEN_ULTRA: 'mock' };
const body = (n, extra = {}) => ({ prompt: '猫の置物', providerId: 'mock-ultra', idempotencyKey: key(n), approval: { providerId: 'mock-ultra', maxUsd: 0.4 }, ...extra });
const rows = (app, table) => app.db.prepare(`SELECT provider, model, cost_usd, estimated, status FROM ${table} ORDER BY id`).all().map((r) => ({ ...r }));
const snapshotReal = (app) => JSON.stringify({ usage: app.db.prepare('SELECT * FROM usage ORDER BY id').all().map((r) => ({ ...r })), status: app.budget.status() });

/** 模擬の有料方式を装う偽物（mock && paid → 模擬の帳簿）。呼ばれた回数を数える。 */
function fakeSim({ id = 'fake-sim', costUsd = 0.5, generate } = {}) {
  const p = {
    calls: 0,
    descriptor: defineProvider({ id, tier: 'ultra', label: '模擬の有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd, available: true, mock: true, sendsDataOut: false }),
    async generate(input) { p.calls += 1; return generate ? generate(input) : { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-sim-1' }; },
  };
  return p;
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
    const run = await app.call('POST', '/api/gen/jobs', body(1));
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
    const run = await app.call('POST', '/api/gen/jobs', body(1));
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

test('承認が無い・別の方式あて・額が足りない: 予約も呼び出しも無い', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    for (const [approval, status, code] of [[undefined, 403, 'approval_required'], [{ providerId: 'precision', maxUsd: 5 }, 403, 'approval_required'], [{ providerId: 'mock-ultra', maxUsd: 0.3 }, 403, 'over_approved']]) {
      const r = await app.call('POST', '/api/gen/jobs', body(1, { approval }));
      assert.deepEqual([r.status, r.data.error.code], [status, code]);
    }
    assert.equal(rows(app, 'sim_usage').length, 0);
  } finally { await app.close(); }
});

test('1 回の額: 模擬の 1 回の費用が模擬の月の残りを超えるなら、その 1 回で止まる', async () => {
  const app = await startTestApp({ env: { ...SIM, FORM_GEN_ULTRA_MOCK_COST_USD: '1', FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.5' } });
  try {
    const r = await app.call('POST', '/api/gen/jobs', body(1, { approval: { providerId: 'mock-ultra', maxUsd: 1 } }));
    assert.deepEqual([r.status, r.data.error.code], [402, 'over_budget']);
    assert.equal(rows(app, 'sim_usage').length, 0);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 0);
  } finally { await app.close(); }
});

test('月の上限: 模擬の月 $0.80・1 回 $0.40 なら 2 回で止まり、3 回目は 402 で何も増えない', async () => {
  const app = await startTestApp({ env: { ...SIM, FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.8' } });
  try {
    for (const n of [1, 2]) assert.equal((await app.call('POST', '/api/gen/jobs', body(n))).status, 201);
    const third = await app.call('POST', '/api/gen/jobs', body(3));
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
    for (const n of [1, 2]) assert.equal((await app.call('POST', '/api/gen/jobs', body(n, { approval: { providerId: 'mock-ultra', maxUsd: 0.01 } }))).status, 201);
    const third = await app.call('POST', '/api/gen/jobs', body(3, { approval: { providerId: 'mock-ultra', maxUsd: 0.01 } }));
    assert.deepEqual([third.status, third.data.error.code], [429, 'daily_limit']);
    assert.equal(rows(app, 'sim_usage').length, 2);
    at = new Date('2026-12-13T00:00:01Z');
    assert.equal((await app.call('POST', '/api/gen/jobs', body(4, { approval: { providerId: 'mock-ultra', maxUsd: 0.01 } }))).status, 201);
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
  const http = await startTestApp({ env: { ...SIM, FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.8' } });
  try {
    const rs = await Promise.all([1, 2, 3, 4, 5].map((n) => http.call('POST', '/api/gen/jobs', body(n))));
    assert.ok(rs.filter((r) => r.status === 201).length <= 2);
    assert.ok(rs.every((r) => [201, 429, 402].includes(r.status)));
    assert.ok(http.simBudget.status().spentUsd <= 0.8);
  } finally { await http.close(); }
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
      const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(1), approval: { providerId: 'fake-sim', maxUsd: 0.5 } });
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
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(1), approval: { providerId: 'fake-sim', maxUsd: 0.5 } });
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
    const b = { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(1), approval: { providerId: 'fake-sim', maxUsd: 0.5 } };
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
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'fake-real', idempotencyKey: key(1), approval: { providerId: 'fake-real', maxUsd: 0.5 } });
    assert.equal(r.status, 201);
    assert.deepEqual([rows(app, 'usage').map((x) => x.provider), rows(app, 'sim_usage').length], [['fake-real'], 0]);
    assert.equal(app.simBudget.status().spentUsd, 0, '実方式の使用量は模擬の帳簿に入らない');
    const realBefore = snapshotReal(app);
    const s = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(2), approval: { providerId: 'fake-sim', maxUsd: 0.5 } });
    assert.equal(s.status, 201);
    assert.equal(snapshotReal(app), realBefore, '模擬の使用量は実予算の集計に入らない');
    assert.deepEqual(rows(app, 'sim_usage').map((x) => x.provider), ['fake-sim']);
    assert.ok(!rows(app, 'usage').some((x) => x.provider === 'fake-sim'));
  } finally { await app.close(); }
  // 実予算が尽きても模擬は止まらず、模擬が尽きても実方式は止まらない
  const exhaustedReal = await startTestApp({ env: { ...SIM, FORM_AI_MONTHLY_BUDGET_USD: '0' } });
  try { assert.equal((await exhaustedReal.call('POST', '/api/gen/jobs', body(1))).status, 201); } finally { await exhaustedReal.close(); }
  const exhaustedSim = await startTestApp({ env: { FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0' }, genProviders: [fakeReal(), fakeSim()] });
  try {
    const s = await exhaustedSim.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(1), approval: { providerId: 'fake-sim', maxUsd: 0.5 } });
    assert.deepEqual([s.status, s.data.error.code], [402, 'over_budget']);
    const r = await exhaustedSim.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'fake-real', idempotencyKey: key(2), approval: { providerId: 'fake-real', maxUsd: 0.5 } });
    assert.equal(r.status, 201);
  } finally { await exhaustedSim.close(); }
});

test('模擬の帳簿が渡されていなければ、模擬の有料方式は実予算へ回さず止まる（予約も呼び出しも無い）', async () => {
  const app = await startTestApp();
  try {
    const sim = fakeSim();
    const jobs = new GenJobs({ db: app.db, budget: app.budget, gen: app.config.gen, printer: app.config.printer, providers: createGenProviders(app.config.gen, [sim]), tasks: app.jobs.tasks });
    await assert.rejects(jobs.start({ prompt: '猫', image: null, providerId: 'fake-sim', approval: { providerId: 'fake-sim', maxUsd: 0.5 }, idempotencyKey: key(1) }), (e) => e.code === 'ledger_invalid');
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
      const r = await app.call('POST', '/api/gen/jobs', body(1));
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
    db.exec('DROP TABLE sim_usage; PRAGMA user_version = 6;');
    db.prepare("INSERT INTO usage (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES ('2026-12-01T00:00:00.000Z', 'anthropic', 'm', 1, 2, 0.5, 0, 'ok')").run();
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const re = openDb(file);
      assert.equal(re.prepare('PRAGMA user_version').get().user_version, 7);
      assert.equal(re.prepare('SELECT COUNT(*) AS n FROM sim_usage').get().n, 0);
      assert.deepEqual(re.prepare('SELECT provider, cost_usd FROM usage').all().map((r) => ({ ...r })), [{ provider: 'anthropic', cost_usd: 0.5 }]);
      re.close();
    }
    const newer = openDb(file);
    newer.exec('PRAGMA user_version = 8');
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
    const paid = await app.call('POST', '/api/gen/jobs', body(2));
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
    const ledgerOf = (d) => app.jobs.ledger(d);
    assert.equal(ledgerOf({ mock: true, paid: true, sendsDataOut: false }), app.simBudget);
    // 検証をすり抜けた記述（直接作った・自己申告）は、模擬の帳簿へ回さない（実の帳簿＝実の上限・停止の判定に回る）
    assert.equal(ledgerOf({ mock: true, paid: true, sendsDataOut: true }), app.budget);
    assert.equal(ledgerOf({ mock: true, paid: true }), app.budget);
    assert.equal(ledgerOf({ mock: 'true', paid: true, sendsDataOut: false }), app.budget);
    assert.equal(ledgerOf({ mock: false, paid: true, sendsDataOut: false }), app.budget);
  } finally { await app.close(); }
  // 判定側も === true（truthy な自己申告で模擬の残りを使わない）
  const truthy = { ...defineProvider({ ...base, id: 'real-y', mock: false, sendsDataOut: true }), mock: 'yes' };
  assert.equal(paidBlocker(truthy, { budget: { remainingUsd: 0, simulatedRemainingUsd: 100 } }).code, 'over_budget');
});

test('方式ごとの上限（providerCapUsd）は模擬の帳簿にも効く: 上限を小さくすると 2 回目が止まる（月の予算には余裕がある）', async () => {
  const app = await startTestApp({ env: { ...SIM, FORM_GEN_PROVIDER_MONTHLY_CAP_USD: '0.5', FORM_GEN_SIM_MONTHLY_BUDGET_USD: '10' } });
  try {
    assert.equal((await app.call('POST', '/api/gen/jobs', body(1))).status, 201);
    const second = await app.call('POST', '/api/gen/jobs', body(2));
    assert.deepEqual([second.status, second.data.error.code], [402, 'over_provider_cap']);
    assert.equal(rows(app, 'sim_usage').length, 1);
    assert.equal(app.simBudget.status().remainingUsd, 9.6);
    // 帳簿の層でも同じ（予約は provider_cap_exceeded で拒まれ、行を残さない）
    assert.throws(() => app.simBudget.reserve({ provider: 'mock-ultra', model: 'x', worstCaseUsd: 0.4, providerCapUsd: 0.5 }), (e) => e.code === 'provider_cap_exceeded');
    assert.equal(rows(app, 'sim_usage').length, 1);
  } finally { await app.close(); }
});
