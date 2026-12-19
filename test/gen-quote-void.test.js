// 見積もりの取り消し（void。FORM-PREAPI-APPROVAL-01 の A）。POST /api/gen/quotes/void は利用者の明示的な書き込みで、
// 冪等キー・見積もり ID・主体が一致するときだけ、BEGIN IMMEDIATE の中で取り消す。読むだけの照合（GET /api/gen/jobs）は状態を変えない。
// 費用はすべて模擬か通信しない偽物。実 API・鍵・外部通信は無い。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startTestApp, approve, inlineTasks } from './helpers.js';
import { loadConfig } from '../server/config.js';
import { openDb, SCHEMA_VERSION } from '../server/db.js';
import { Budget, LEDGER_TABLES } from '../server/budget.js';
import { GenJobs } from '../server/gen/jobs.js';
import { AppError } from '../server/errors.js';
import { defineProvider } from '../shared/gen/providers.js';
import { toGlb } from '../shared/geometry/export.js';
import { asSimulatedProvider, blobMesh } from '../server/gen/mock.js';
import { createGenProviders } from '../server/gen/registry.js';

const key = (n) => `void-key-${String(n).padStart(4, '0')}`;
const PROMPT = '猫の置物';
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const VOID = '/api/gen/quotes/void';
const voidBody = (quote, n = 1) => ({ idempotencyKey: key(n), quoteId: quote.id });
const ledgers = (app) => JSON.stringify({ usage: app.db.prepare('SELECT * FROM usage').all().map((r) => ({ ...r })), sim: app.db.prepare('SELECT * FROM sim_usage').all().map((r) => ({ ...r })), real: app.budget.status(), simStatus: app.simBudget.status() });

function fake({ id = 'fake-sim', generate } = {}) {
  const p = {
    calls: 0,
    descriptor: defineProvider({ id, tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, mock: true, sendsDataOut: false }),
    async generate(input) { p.calls += 1; return generate ? generate(input) : { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-1' }; },
  };
  return asSimulatedProvider(p);
}
const start = (jobs, quote, n, extra = {}) => jobs.start({ prompt: PROMPT, image: null, providerId: 'fake-sim', approval: { quoteId: quote.id, providerId: 'fake-sim', maxUsd: quote.maxUsd }, idempotencyKey: key(n), approver: 'owner', ...extra });
const errorOf = async (promise) => { try { await promise; } catch (e) { return e; } return assert.fail('拒否されるはずでした'); };

test('正常な取り消し: 200 voided。帳簿・ジョブは動かず、その見積もりでは開始できない（quote_voided。呼び出し 0）', async () => {
  const sim = fake();
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const before = ledgers(app);
    const r = await app.call('POST', VOID, voidBody(a.quote));
    assert.deepEqual([r.status, r.data], [200, { voided: true, replayed: false }]);
    assert.deepEqual([count(app.db, 'gen_jobs'), count(app.db, 'usage'), count(app.db, 'sim_usage')], [0, 0, 0]);
    assert.equal(ledgers(app), before, '帳簿は動かない（予約はジョブと同時にしか書かれない）');
    const row = app.db.prepare('SELECT voided_at, voided_key FROM gen_quotes WHERE id = ?').get(a.quote.id);
    assert.deepEqual([typeof row.voided_at, row.voided_key], ['string', key(1)]);
    // 取り消した見積もりでは開始できない（承認の API でも）。別の冪等キーでも同じ
    for (const n of [1, 2]) {
      const j = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(n), approval: a.approval });
      assert.deepEqual([j.status, j.data.error.code], [409, 'quote_voided']);
    }
    assert.deepEqual([sim.calls, count(app.db, 'gen_jobs'), count(app.db, 'sim_usage')], [0, 0, 0]);
    assert.equal(ledgers(app), before);
  } finally { await app.close(); }
});

test('取り消しの二重送信（冪等）: 同じ要求は何度でも 200（replayed: true）。別の冪等キーでの取り消しは 409 idempotency_conflict', async () => {
  const app = await startTestApp({ genProviders: [fake()] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const first = await app.call('POST', VOID, voidBody(a.quote));
    const stamp = app.db.prepare('SELECT voided_at FROM gen_quotes').get().voided_at;
    const again = await Promise.all([app.call('POST', VOID, voidBody(a.quote)), app.call('POST', VOID, voidBody(a.quote))]);
    assert.deepEqual([first.data.replayed, ...again.map((r) => [r.status, r.data.replayed])], [false, [200, true], [200, true]]);
    assert.equal(app.db.prepare('SELECT voided_at FROM gen_quotes').get().voided_at, stamp, '再送で取り消しの記録を書き換えない');
    const other = await app.call('POST', VOID, voidBody(a.quote, 2));
    assert.deepEqual([other.status, other.data.error.code], [409, 'idempotency_conflict']);
    assert.equal(app.db.prepare('SELECT voided_key FROM gen_quotes').get().voided_key, key(1));
  } finally { await app.close(); }
});

test('照合に使う 3 つの一致: 見積もり ID の不一致・形式違い・主体の不一致・冪等キーの不一致は、何も書かずに拒否する（エラーに内部の情報を足さない）', async () => {
  const sim = fake();
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const b = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const snap = () => JSON.stringify(app.db.prepare('SELECT id, voided_at, voided_key FROM gen_quotes ORDER BY id').all().map((r) => ({ ...r })));
    const before = snap();
    const expectErr = async (body, status, code) => {
      const r = await app.call('POST', VOID, body);
      assert.deepEqual([r.status, r.data.error.code], [status, code], JSON.stringify(body));
      assert.deepEqual(Object.keys(r.data.error).sort(), ['code', 'message']);
      assert.equal(snap(), before, '何も書かれない');
    };
    // 見積もり ID の不一致（存在しない ID）: 未実行とは断定しない 404 quote_invalid
    await expectErr({ idempotencyKey: key(1), quoteId: `qt_${'A'.repeat(43)}` }, 404, 'quote_invalid');
    // 形式違い・未知の項目・型違い・長さ違い
    for (const body of [{ idempotencyKey: key(1), quoteId: 'qt_short' }, { idempotencyKey: 'short', quoteId: a.quote.id }, { idempotencyKey: 5, quoteId: a.quote.id },
      { idempotencyKey: key(1) }, { quoteId: a.quote.id }, { idempotencyKey: 'x'.repeat(65), quoteId: a.quote.id }, { idempotencyKey: key(1), quoteId: a.quote.id, approver: 'other' },
      { idempotencyKey: key(1), quoteId: a.quote.id, extra: 1 }, { idempotencyKey: key(1), quoteId: null }]) await expectErr(body, 400, 'invalid_request');
    // 主体の不一致（見積もりを発行した主体が別）
    app.db.prepare("UPDATE gen_quotes SET approver = 'someone' WHERE id = ?").run(a.quote.id);
    const mismatch = await app.call('POST', VOID, voidBody(a.quote));
    assert.deepEqual([mismatch.status, mismatch.data.error.code], [403, 'quote_mismatch']);
    app.db.prepare("UPDATE gen_quotes SET approver = 'owner' WHERE id = ?").run(a.quote.id);
    // 試験の前提: a と b を同時に持つ（b の発行で a は置き換えられている。ここでは取り消しの照合だけを見るので、置き換えの印を外して a を実行できる状態にする）
    app.db.prepare('UPDATE gen_quotes SET superseded_at = NULL, superseded_by = NULL WHERE id = ?').run(a.quote.id);
    // 冪等キーの不一致: a は key(1) で実行済み。b を同じ key(1) で取り消そうとしても、別の見積もりで使われたキーなので拒否
    assert.equal((await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval })).status, 201);
    const jobsBefore = count(app.db, 'gen_jobs');
    await expectErr({ idempotencyKey: key(1), quoteId: b.quote.id }, 409, 'idempotency_conflict');
    // 実行済みの a を別のキーで取り消そうとしても、キーが合わないので取り消さず、ジョブの中身も返さない
    await expectErr({ idempotencyKey: key(9), quoteId: a.quote.id }, 409, 'idempotency_conflict');
    assert.equal(count(app.db, 'gen_jobs'), jobsBefore);
    // 主体の不一致は GenJobs 直接でも（主体は API では固定の owner）
    const e = await errorOf(Promise.resolve().then(() => app.jobs.voidQuote({ idempotencyKey: key(3), quoteId: b.quote.id, approver: 'other' })));
    assert.deepEqual([e.status, e.code], [403, 'quote_mismatch']);
    assert.throws(() => app.jobs.voidQuote({ idempotencyKey: key(3), quoteId: b.quote.id, approver: 'Bad Principal' }), (x) => x.code === 'invalid_request');
    assert.equal(app.db.prepare('SELECT voided_at FROM gen_quotes WHERE id = ?').get(b.quote.id).voided_at, null);
    assert.equal(sim.calls, 1);
  } finally { await app.close(); }
});

test('すでにジョブがある: 取り消さず 409 job_exists で、そのジョブをそのまま返す（取り消し成功を装わない）。見積もりは取り消されない', async () => {
  const sim = fake();
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const run = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.equal(run.status, 201);
    const before = ledgers(app);
    const r = await app.call('POST', VOID, voidBody(a.quote));
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, 'job_exists');
    assert.equal(r.data.voided, undefined);
    assert.deepEqual(r.data.job, run.data.job, '記録されているジョブ（費用を含む）をそのまま返す');
    assert.equal(r.data.job.costUsd, 0.5);
    assert.equal(app.db.prepare('SELECT voided_at FROM gen_quotes WHERE id = ?').get(a.quote.id).voided_at, null);
    assert.equal(ledgers(app), before);
    // 見積もりの行が期限切れで消えていても、ジョブがあれば同じ（ジョブは quote_id だけで引く）
    app.db.prepare('DELETE FROM gen_quotes').run();
    const gone = await app.call('POST', VOID, voidBody(a.quote));
    assert.deepEqual([gone.status, gone.data.error.code, gone.data.job.id], [409, 'job_exists', run.data.job.id]);
    assert.equal(sim.calls, 1);
  } finally { await app.close(); }
});

test('取り消しの対象の見積もりが無い（期限切れで消えた）: 404 quote_invalid。「未実行」とは断定しない（取り消しも書かない）', async () => {
  const at = { t: new Date('2026-12-12T10:00:00.000Z') };
  const app = await startTestApp({ genProviders: [fake()], now: () => at.t });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    at.t = new Date('2026-12-12T11:00:00.000Z');
    app.db.prepare('DELETE FROM gen_quotes WHERE expires_at <= ?').run(at.t.toISOString());
    const r = await app.call('POST', VOID, voidBody(a.quote));
    assert.deepEqual([r.status, r.data.error.code], [404, 'quote_invalid']);
    assert.match(r.data.error.message, /分かりません/);
    assert.equal(count(app.db, 'gen_quotes'), 0);
  } finally { await app.close(); }
});

test('期限切れの行（時計の上）でも、行が残っていれば取り消せる。時計が巻き戻って再び有効に見えても使えない', async () => {
  const at = { t: new Date('2026-12-12T10:00:00.000Z') };
  const app = await startTestApp({ genProviders: [fake()], now: () => at.t });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    at.t = new Date('2026-12-12T10:30:00.000Z'); // 期限（10 分）の後
    assert.equal((await app.call('POST', VOID, voidBody(a.quote))).status, 200);
    at.t = new Date('2026-12-12T10:01:00.000Z'); // 時計の巻き戻し
    const j = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.deepEqual([j.status, j.data.error.code], [409, 'quote_voided']);
    assert.equal(count(app.db, 'gen_jobs'), 0);
  } finally { await app.close(); }
});

test('GET の照合は状態を変えない: 取り消し前後・ジョブの有無にかかわらず DB は変わらない（取り消し後の照合は no_job のまま）', async () => {
  const app = await startTestApp({ genProviders: [fake()] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const dump = () => JSON.stringify({ q: app.db.prepare('SELECT * FROM gen_quotes').all().map((r) => ({ ...r })), j: app.db.prepare('SELECT * FROM gen_jobs').all().map((r) => ({ ...r })), l: ledgers(app) });
    const lookup = () => app.call('GET', `/api/gen/jobs?idempotencyKey=${key(1)}&quoteId=${a.quote.id}`);
    const s0 = dump();
    assert.deepEqual([(await lookup()).status, (await lookup()).data.error.code], [404, 'no_job']);
    assert.equal(dump(), s0, '照合で見積もりを取り消さない');
    await app.call('POST', VOID, voidBody(a.quote));
    const s1 = dump();
    assert.deepEqual([(await lookup()).status, (await lookup()).data.error.code], [404, 'no_job']);
    assert.equal(dump(), s1);
    assert.equal((await app.call('GET', VOID)).status, 404, 'GET では取り消せない');
    assert.equal((await app.call('POST', VOID, voidBody(a.quote), { 'Sec-Fetch-Site': 'cross-site' })).status, 403, '書き込み保護（同一オリジン）の内側');
    assert.equal(dump(), s1);
  } finally { await app.close(); }
});

test('取り消しと開始の競合: どちらか一方だけが成立する（取り消しが先 → 開始は quote_voided・呼び出し 0 / 開始が先 → 取り消しは job_exists）。別接続の GenJobs が 2 つ（同じ DB ファイル）でも', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-void-race-'));
  const file = path.join(dir, 'race.sqlite');
  const dbA = openDb(file);
  const dbB = openDb(file);
  let release;
  const slow = fake({ generate: () => new Promise((resolve) => { release = () => resolve({ bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'm' }); }) });
  let running = null;
  try {
    const config = loadConfig({});
    const simOf = (db) => new Budget(db, { monthlyBudgetUsd: config.gen.simMonthlyBudgetUsd, dailyRequestLimit: config.gen.simDailyLimit }, undefined, { table: LEDGER_TABLES.simulated });
    const simB = simOf(dbB);
    const make = (db, simBudget) => new GenJobs({ db, budget: new Budget(db, config.ai), simBudget, gen: config.gen, printer: config.printer, providers: createGenProviders(config.gen, [slow]), tasks: inlineTasks({}) });
    const jobsA = make(dbA, simOf(dbA)); // 接続 A と B は別の接続（別プロセス相当）。帳簿もそれぞれの接続で持つ
    const jobsB = make(dbB, simB);
    assert.notEqual(dbA, dbB);
    // 取り消しが先（B で取り消し、A で開始）
    const a = jobsA.quote({ prompt: PROMPT, providerId: 'fake-sim', approver: 'owner' });
    assert.deepEqual(jobsB.voidQuote({ idempotencyKey: key(1), quoteId: a.id, approver: 'owner' }), { voided: true, replayed: false });
    assert.equal((await errorOf(start(jobsA, a, 1))).code, 'quote_voided');
    assert.deepEqual([slow.calls, count(dbA, 'gen_jobs'), count(dbA, 'sim_usage')], [0, 0, 0]);
    // 開始が先（A で開始し処理の途中。ジョブの行と予約は書かれている。B で取り消し）
    const b = jobsA.quote({ prompt: PROMPT, providerId: 'fake-sim', approver: 'owner' });
    running = start(jobsA, b, 2);
    const e = await errorOf(Promise.resolve().then(() => jobsB.voidQuote({ idempotencyKey: key(2), quoteId: b.id, approver: 'owner' })));
    assert.deepEqual([e.code, e.extra.job.status], ['job_exists', 'running'], '処理中のジョブを隠さない');
    assert.equal(dbB.prepare('SELECT voided_at FROM gen_quotes WHERE id = ?').get(b.id).voided_at, null);
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    assert.equal((await running).job.status, 'succeeded');
    running = null;
    assert.deepEqual([slow.calls, count(dbB, 'gen_jobs'), count(dbB, 'sim_usage')], [1, 1, 1], '予約は 1 回だけ（二重・漏れなし）。別の接続からも同じに見える');
    assert.equal(simB.status().spentUsd, 0.5, '別の接続の帳簿にも同じ額が見える');
  } finally {
    if (running) { release?.(); await running.catch(() => {}); }
    dbA.close(); dbB.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('予約の直前に取り消しが入っても（外側の確認の後・BEGIN IMMEDIATE の前）、予約のトランザクション内の再確認が止める（呼び出し 0・予約 0）', async () => {
  const sim = fake();
  const app = await startTestApp({ genProviders: [sim] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const reserve = app.simBudget.reserve;
    let injected = false;
    app.simBudget.reserve = function inject(args) { // 試験だけ: 予約の直前に、別の書き手（別接続相当）の取り消しを割り込ませる
      if (!injected) { injected = true; app.jobs.voidQuote({ idempotencyKey: key(1), quoteId: a.quote.id, approver: 'owner' }); }
      return reserve.call(this, args);
    };
    assert.equal((await errorOf(start(app.jobs, a.quote, 1))).code, 'quote_voided');
    assert.ok(injected, '割り込みが実際に走った');
    assert.deepEqual([sim.calls, count(app.db, 'gen_jobs'), count(app.db, 'sim_usage')], [0, 0, 0]);
  } finally { await app.close(); }
});

test('複数接続: 別の接続が書き込みトランザクションを持っていれば 503 busy_db（何も書かない）。解けた後は同じ要求で取り消せる', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-void-'));
  const file = path.join(dir, 'void.sqlite');
  const db = openDb(file);
  const other = new DatabaseSync(file);
  try {
    const config = loadConfig({});
    const real = (() => { // 実の帳簿の方式を装う偽物（通信しない）。実の帳簿だけで見積もりを発行できる
      const p = { calls: 0, descriptor: defineProvider({ id: 'fake-real', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, mock: false, sendsDataOut: false }), async generate() { p.calls += 1; return { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'm' }; } };
      return p;
    })();
    const jobs = new GenJobs({ db, budget: new Budget(db, config.ai), gen: config.gen, printer: config.printer, providers: [...createGenProviders(config.gen), real], tasks: inlineTasks({}) });
    const quote = jobs.quote({ prompt: PROMPT, providerId: 'fake-real', approver: 'owner' });
    other.exec('BEGIN IMMEDIATE');
    try {
      assert.throws(() => jobs.voidQuote({ idempotencyKey: key(1), quoteId: quote.id, approver: 'owner' }), (e) => e instanceof AppError && [e.status, e.code].join() === '503,busy_db');
    } finally { other.exec('ROLLBACK'); }
    assert.equal(db.prepare('SELECT voided_at FROM gen_quotes WHERE id = ?').get(quote.id).voided_at, null, '何も書かれない');
    assert.deepEqual(jobs.voidQuote({ idempotencyKey: key(1), quoteId: quote.id, approver: 'owner' }), { voided: true, replayed: false });
    assert.equal((await errorOf(start(jobs, quote, 1, { providerId: 'fake-real', approval: { quoteId: quote.id, providerId: 'fake-real', maxUsd: quote.maxUsd } }))).code, 'quote_voided');
    assert.equal(real.calls, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 0);
  } finally { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('移行 9: 版 8 の DB（取り消しの列が無い）を開くと列が足され、既存の見積もり・ジョブの行は変わらない（voided は NULL）。2 回目も同じ', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-void-migrate-'));
  const file = path.join(dir, 'v8.sqlite');
  try {
    const db = openDb(file);
    db.exec('ALTER TABLE gen_jobs DROP COLUMN ledger; ALTER TABLE gen_quotes DROP COLUMN voided_at; ALTER TABLE gen_quotes DROP COLUMN voided_key; ALTER TABLE gen_quotes DROP COLUMN superseded_at; ALTER TABLE gen_quotes DROP COLUMN superseded_by; DROP TABLE ledger_halts; DROP TABLE ledger_overruns; ALTER TABLE usage DROP COLUMN holder; ALTER TABLE sim_usage DROP COLUMN holder; PRAGMA user_version = 8;');
    const quoteId = `qt_${'D'.repeat(43)}`;
    db.prepare("INSERT INTO gen_quotes (id, provider, approver, prompt_sha256, estimated_usd, max_usd, simulated, sends_data_out, created_at, expires_at) VALUES (?, 'mock-ultra', 'owner', ?, 0.4, 0.4, 1, 0, 't', '2999-01-01T00:00:00.000Z')").run(quoteId, 'a'.repeat(64));
    db.prepare("INSERT INTO gen_jobs (id, idempotency_key, provider, tier, model, status, prompt, has_image, estimated_usd, cost_usd, cost_estimated, note, created_at, finished_at, quote_id) VALUES ('job_v8', ?, 'mock-ultra', 'ultra', 'm', 'succeeded', ?, 0, 0.4, 0.4, 1, 'n', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z', ?)").run(key(8), PROMPT, quoteId);
    const rows = (d) => JSON.stringify({ job: { ...d.prepare('SELECT * FROM gen_jobs').get(), ledger: undefined }, quote: { ...d.prepare('SELECT id, provider, approver, prompt_sha256, estimated_usd, max_usd, simulated, sends_data_out, created_at, expires_at FROM gen_quotes').get() } });
    const before = rows(db);
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const re = openDb(file);
      assert.equal(re.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.deepEqual({ ...re.prepare('SELECT provider, approver, max_usd, voided_at, voided_key FROM gen_quotes').get() }, { provider: 'mock-ultra', approver: 'owner', max_usd: 0.4, voided_at: null, voided_key: null });
      assert.equal(rows(re), before, '見積もりとジョブの既存の列は移行の前後で一致する');
      assert.equal(count(re, 'gen_jobs'), 1);
      assert.equal(re.prepare('SELECT ledger FROM gen_jobs').get().ledger, null, '追加した ledger 列は既存の行で NULL');
      re.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
