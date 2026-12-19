// 見積もりの置き換え（supersede。FORM-PREAPI-APPROVAL-01 の B）。主体ごとに、生きている未使用の見積もりは 1 件だけ。
// 新しい見積もりの発行と古い見積もりの置き換えは同じトランザクション。置き換え済みの見積もりでの開始は 409 quote_superseded（呼ばない・予約しない）。
// 費用はすべて模擬か通信しない偽物。実 API・鍵・外部通信は無い。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startTestApp, approve, inlineTasks } from './helpers.js';
import { loadConfig } from '../server/config.js';
import { openDb, SCHEMA_VERSION } from '../server/db.js';
import { Budget, LEDGER_TABLES } from '../server/budget.js';
import { GenJobs } from '../server/gen/jobs.js';
import { defineProvider } from '../shared/gen/providers.js';
import { toGlb } from '../shared/geometry/export.js';
import { asSimulatedProvider, blobMesh } from '../server/gen/mock.js';
import { createGenProviders } from '../server/gen/registry.js';

const key = (n) => `sup-key-${String(n).padStart(4, '0')}`;
const PROMPT = '猫の置物';
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const stateOf = (db, id) => ({ ...db.prepare('SELECT voided_at, superseded_at, superseded_by FROM gen_quotes WHERE id = ?').get(id) });
const ledgers = (app) => JSON.stringify({ usage: app.db.prepare('SELECT * FROM usage').all().map((r) => ({ ...r })), sim: app.db.prepare('SELECT * FROM sim_usage').all().map((r) => ({ ...r })) });

function fake({ generate } = {}) {
  const p = {
    calls: 0,
    descriptor: defineProvider({ id: 'fake-sim', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, mock: true, sendsDataOut: false }),
    async generate(input) { p.calls += 1; return generate ? generate(input) : { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-1' }; },
  };
  return asSimulatedProvider(p);
}
const start = (jobs, quote, n, extra = {}) => jobs.start({ prompt: PROMPT, image: null, providerId: 'fake-sim', approval: { quoteId: quote.id, providerId: 'fake-sim', maxUsd: quote.maxUsd }, idempotencyKey: key(n), approver: 'owner', ...extra });
const errorOf = async (promise) => { try { await promise; } catch (e) { return e; } return assert.fail('拒否されるはずでした'); };

test('2 件目の発行で 1 件目が置き換えられ、置き換え済みでの開始は 409 quote_superseded（呼び出し・予約・帳簿の変化なし）。新しい見積もりでは開始できる', async () => {
  const sim = fake();
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.deepEqual(stateOf(app.db, a.quote.id), { voided_at: null, superseded_at: null, superseded_by: null });
    const b = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const old = stateOf(app.db, a.quote.id);
    assert.deepEqual([typeof old.superseded_at, old.superseded_by, old.voided_at], ['string', b.quote.id, null], '取り消しとは別の印');
    assert.deepEqual(stateOf(app.db, b.quote.id), { voided_at: null, superseded_at: null, superseded_by: null });
    const before = ledgers(app);
    const r = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.deepEqual([r.status, r.data.error.code], [409, 'quote_superseded']);
    assert.match(r.data.error.message, /置き換えられ/);
    assert.deepEqual([sim.calls, count(app.db, 'gen_jobs'), count(app.db, 'sim_usage')], [0, 0, 0]);
    assert.equal(ledgers(app), before);
    const ok = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(2), approval: b.approval });
    assert.deepEqual([ok.status, ok.data.job.status, sim.calls], [201, 'succeeded', 1]);
  } finally { await app.close(); }
});

test('置き換えの対象: 使用済み（ジョブあり）・取り消し済みは置き換えない（印は付かず、使用済みは quote_used のまま）。置き換え済みを再び置き換えない', async () => {
  const sim = fake();
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const used = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.equal((await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: used.approval })).status, 201);
    const voided = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.equal((await app.call('POST', '/api/gen/quotes/void', { idempotencyKey: key(2), quoteId: voided.quote.id })).status, 200);
    const live = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.equal(stateOf(app.db, used.quote.id).superseded_at, null, '使用済みは置き換えの対象にしない');
    assert.equal(stateOf(app.db, voided.quote.id).superseded_at, null, '取り消し済みは取り消しのまま');
    const dup = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(3), approval: used.approval });
    assert.equal(dup.data.error.code, 'quote_used');
    const vr = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(4), approval: voided.approval });
    assert.equal(vr.data.error.code, 'quote_voided');
    const live2 = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const first = stateOf(app.db, live.quote.id);
    assert.equal(first.superseded_by, live2.quote.id);
    await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.deepEqual(stateOf(app.db, live.quote.id), first, '置き換え済みの印は書き換えない');
    assert.equal(count(app.db, 'sim_usage'), 1);
  } finally { await app.close(); }
});

test('置き換え済みの見積もりを取り消しても、取り消しと置き換えは別々に記録される。置き換え済みの見積もりの使用済み・ジョブの照合は変わらない', async () => {
  const app = await startTestApp({ genProviders: [fake()] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const v = await app.call('POST', '/api/gen/quotes/void', { idempotencyKey: key(1), quoteId: a.quote.id });
    assert.deepEqual([v.status, v.data.voided], [200, true]);
    const s = stateOf(app.db, a.quote.id);
    assert.deepEqual([typeof s.voided_at, typeof s.superseded_at], ['string', 'string']);
    // 取り消し済みかつ置き換え済み: 利用者が明示した取り消しを先に伝える
    const r = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(2), approval: a.approval });
    assert.equal(r.data.error.code, 'quote_voided');
    assert.equal((await app.call('GET', `/api/gen/jobs?idempotencyKey=${key(2)}&quoteId=${a.quote.id}`)).data.job ?? null, null);
  } finally { await app.close(); }
});

test('別の主体の見積もりは置き換えない（同じ主体だけ）', async () => {
  const app = await startTestApp({ genProviders: [fake()] });
  try {
    const other = app.jobs.quote({ prompt: PROMPT, providerId: 'fake-sim', approver: 'someone' });
    const mine = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.equal(stateOf(app.db, other.id).superseded_at, null);
    assert.equal(stateOf(app.db, mine.quote.id).superseded_at, null);
    const newer = app.jobs.quote({ prompt: PROMPT, providerId: 'fake-sim', approver: 'someone' });
    assert.equal(stateOf(app.db, other.id).superseded_by, newer.id);
    assert.equal(stateOf(app.db, mine.quote.id).superseded_at, null);
  } finally { await app.close(); }
});

test('発行と置き換えは原子的: 発行が失敗すれば（上限・書き込みの失敗）、古い見積もりは生きたまま', async () => {
  const app = await startTestApp({ genProviders: [fake()] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    // 置き換えの後の INSERT を失敗させる（試験だけ: 新しい見積もりの行の挿入を拒む触発器）
    app.db.exec("CREATE TRIGGER sup_fail BEFORE INSERT ON gen_quotes BEGIN SELECT RAISE(ABORT, 'insert refused'); END");
    assert.throws(() => app.jobs.quote({ prompt: PROMPT, providerId: 'fake-sim', approver: 'owner' }), /insert refused/);
    app.db.exec('DROP TRIGGER sup_fail');
    assert.deepEqual(stateOf(app.db, a.quote.id), { voided_at: null, superseded_at: null, superseded_by: null }, '巻き戻って置き換えられていない');
    assert.equal(count(app.db, 'gen_quotes'), 1);
    const ok = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.equal(ok.status, 201, '古い見積もりはまだ使える');
  } finally { await app.close(); }
});

test('発行と置き換えは同じトランザクション: 置き換えの UPDATE が失敗すれば、新しい見積もりの行も残らず（件数は増えない）、古い見積もりは置き換えられない', async () => {
  const app = await startTestApp({ genProviders: [fake()] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.equal(count(app.db, 'gen_quotes'), 1);
    // 置き換えの書き込み（superseded_at の更新）だけを拒む触発器（試験だけ）。INSERT より前に失敗するだけでなく、INSERT が確定しないことも確かめる
    app.db.exec("CREATE TRIGGER sup_upd_fail BEFORE UPDATE OF superseded_at ON gen_quotes BEGIN SELECT RAISE(ABORT, 'update refused'); END");
    try {
      assert.throws(() => app.jobs.quote({ prompt: PROMPT, providerId: 'fake-sim', approver: 'owner' }), /update refused/);
    } finally { app.db.exec('DROP TRIGGER sup_upd_fail'); }
    assert.equal(count(app.db, 'gen_quotes'), 1, '新しい見積もりの行が残らない');
    assert.deepEqual(stateOf(app.db, a.quote.id), { voided_at: null, superseded_at: null, superseded_by: null }, '古い見積もりは置き換えられていない');
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_quotes WHERE superseded_by IS NOT NULL').get().n, 0);
    assert.equal(app.db.isTransaction, false, 'トランザクションが開いたままではない');
    const ok = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.equal(ok.status, 201, '古い見積もりはまだ使える');
    // 復旧: 触発器が無ければ、次の発行は通る
    const b = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.ok(b.ok);
    assert.equal(count(app.db, 'gen_quotes'), 2);
  } finally { await app.close(); }
});

test('予約の直前に別の見積もりが発行されても（外側の確認の後）、予約のトランザクション内の再確認が止める（呼び出し 0・予約 0）', async () => {
  const sim = fake();
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const reserve = app.simBudget.reserve;
    let injected = false;
    app.simBudget.reserve = function inject(args) {
      if (!injected) { injected = true; app.jobs.quote({ prompt: PROMPT, providerId: 'fake-sim', approver: 'owner' }); }
      return reserve.call(this, args);
    };
    assert.equal((await errorOf(start(app.jobs, a.quote, 1))).code, 'quote_superseded');
    assert.ok(injected);
    assert.deepEqual([sim.calls, count(app.db, 'gen_jobs'), count(app.db, 'sim_usage')], [0, 0, 0]);
  } finally { await app.close(); }
});

test('発行と開始の競合（別接続の GenJobs 2 つ）: 開始が先なら見積もりはジョブつきで置き換えられず、発行が先なら開始は quote_superseded', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-sup-race-'));
  const file = path.join(dir, 'race.sqlite');
  const dbA = openDb(file);
  const dbB = openDb(file);
  let release;
  const slow = fake({ generate: () => new Promise((resolve) => { release = () => resolve({ bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'm' }); }) });
  let running = null;
  try {
    const config = loadConfig({});
    const simOf = (db) => new Budget(db, { monthlyBudgetUsd: config.gen.simMonthlyBudgetUsd, dailyRequestLimit: config.gen.simDailyLimit }, undefined, { table: LEDGER_TABLES.simulated });
    const make = (db) => new GenJobs({ db, budget: new Budget(db, config.ai), simBudget: simOf(db), gen: config.gen, printer: config.printer, providers: createGenProviders(config.gen, [slow]), tasks: inlineTasks({}) });
    const jobsA = make(dbA);
    const jobsB = make(dbB);
    // 発行が先（B が発行して A の見積もりを置き換え → A の開始は拒否）
    const a = jobsA.quote({ prompt: PROMPT, providerId: 'fake-sim', approver: 'owner' });
    const b = jobsB.quote({ prompt: PROMPT, providerId: 'fake-sim', approver: 'owner' });
    assert.equal((await errorOf(start(jobsA, a, 1))).code, 'quote_superseded');
    assert.deepEqual([slow.calls, count(dbA, 'gen_jobs'), count(dbA, 'sim_usage')], [0, 0, 0]);
    // 開始が先（A で b を開始し処理の途中。B が新しく発行しても、ジョブのある b は置き換わらない）
    running = start(jobsA, b, 2);
    const c = await Promise.resolve().then(() => jobsB.quote({ prompt: PROMPT, providerId: 'fake-sim', approver: 'owner' }));
    assert.equal(dbB.prepare('SELECT superseded_at FROM gen_quotes WHERE id = ?').get(b.id).superseded_at, null, '使用済みを隠さない');
    assert.ok(c.id);
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    assert.equal((await running).job.status, 'succeeded');
    running = null;
    assert.deepEqual([slow.calls, count(dbB, 'gen_jobs'), count(dbB, 'sim_usage')], [1, 1, 1], '予約は 1 回だけ');
  } finally {
    if (running) { release?.(); await running.catch(() => {}); }
    dbA.close(); dbB.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('移行 10: 版 9 の DB（置き換えの列が無い）を開くと列が足され、既存の見積もり・ジョブの行は変わらない（superseded は NULL）。2 回目も同じ', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-sup-migrate-'));
  const file = path.join(dir, 'v9.sqlite');
  try {
    const db = openDb(file);
    db.exec('ALTER TABLE gen_jobs DROP COLUMN ledger; ALTER TABLE gen_quotes DROP COLUMN superseded_at; ALTER TABLE gen_quotes DROP COLUMN superseded_by; DROP TABLE ledger_halts; DROP TABLE ledger_overruns; ALTER TABLE usage DROP COLUMN holder; ALTER TABLE sim_usage DROP COLUMN holder; PRAGMA user_version = 9;');
    const quoteId = `qt_${'E'.repeat(43)}`;
    db.prepare("INSERT INTO gen_quotes (id, provider, approver, prompt_sha256, estimated_usd, max_usd, simulated, sends_data_out, created_at, expires_at, voided_at, voided_key) VALUES (?, 'mock-ultra', 'owner', ?, 0.4, 0.4, 1, 0, 't', '2999-01-01T00:00:00.000Z', 'v', 'k')").run(quoteId, 'a'.repeat(64));
    const before = JSON.stringify({ ...db.prepare('SELECT * FROM gen_quotes').get() });
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const re = openDb(file);
      assert.equal(re.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.deepEqual({ ...re.prepare('SELECT voided_at, voided_key, superseded_at, superseded_by FROM gen_quotes').get() }, { voided_at: 'v', voided_key: 'k', superseded_at: null, superseded_by: null });
      assert.equal(JSON.stringify({ ...re.prepare('SELECT id, provider, approver, prompt_sha256, estimated_usd, max_usd, simulated, sends_data_out, created_at, expires_at, voided_at, voided_key FROM gen_quotes').get() }), JSON.stringify(JSON.parse(before), ['id', 'provider', 'approver', 'prompt_sha256', 'estimated_usd', 'max_usd', 'simulated', 'sends_data_out', 'created_at', 'expires_at', 'voided_at', 'voided_key']));
      re.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
