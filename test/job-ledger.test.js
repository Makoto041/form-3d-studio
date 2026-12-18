// ジョブの記録に「どの帳簿に載せたか」（gen_jobs.ledger）を永続する。実 API・外部通信なし。
// 書き込み（予約に使った Budget の表の名前から）・処理時の照合（fail closed）・読み取り（記録の列から。NULL は不明）・CHECK・移行を確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startTestApp, runPaid } from './helpers.js';
import { openDb, SCHEMA_VERSION } from '../server/db.js';
import { defineProvider } from '../shared/gen/providers.js';
import { asSimulatedProvider, blobMesh } from '../server/gen/mock.js';
import { AppError } from '../server/errors.js';
import { toGlb } from '../shared/geometry/export.js';

const key = (n) => `jl-key-${String(n).padStart(4, '0')}`;
const rowOf = (app, id) => ({ ...app.db.prepare('SELECT * FROM gen_jobs WHERE id = ?').get(id) });
const table = (app, name) => app.db.prepare(`SELECT id, cost_usd, estimated, status, model FROM ${name} ORDER BY id`).all().map((r) => ({ ...r }));

function fakeSim({ generate } = {}) {
  const p = {
    descriptor: defineProvider({ id: 'fake-sim', tier: 'ultra', label: '模擬の有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, mock: true, sendsDataOut: false }),
    async generate(input) { return generate ? generate(input) : { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-sim-1' }; },
  };
  return asSimulatedProvider(p);
}
function fakeReal({ generate } = {}) {
  return {
    descriptor: defineProvider({ id: 'fake-real', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, sendsDataOut: true }),
    async generate(input) { return generate ? generate(input) : { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-real-1', costUsd: 0.5 }; },
  };
}
const run = (app, providerId, n) => runPaid(app, { prompt: '猫', providerId, idempotencyKey: key(n) });

test('書き込み: 模擬の有料のジョブは sim_usage、（偽物の）実の有料のジョブは usage、無料のジョブは NULL。応答の ledger も同じ', async () => {
  const app = await startTestApp({ genProviders: [fakeReal(), fakeSim()] });
  try {
    const s = await run(app, 'fake-sim', 1);
    const r = await run(app, 'fake-real', 2);
    assert.deepEqual([s.status, r.status], [201, 201]);
    assert.equal(rowOf(app, s.data.job.id).ledger, 'sim_usage');
    assert.equal(rowOf(app, r.data.job.id).ledger, 'usage');
    assert.deepEqual([s.data.job.ledger, r.data.job.ledger], ['simulated', 'real'], '応答は見積もりの ledger.kind と同じ語彙');
    const g = await app.call('GET', `/api/gen/jobs/${s.data.job.id}`);
    assert.equal(g.data.job.ledger, 'simulated');
    const free = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'mock-creative', idempotencyKey: key(3) });
    assert.equal(free.status, 201);
    assert.equal(rowOf(app, free.data.job.id).ledger, null, '無料のジョブ（予約なし）は NULL');
    assert.equal(free.data.job.ledger, null);
  } finally { await app.close(); }
});

test('書き込みは Budget の実体から: 旗が実でも、予約に使った帳簿が模擬なら記録は sim_usage（旗から書かない）', async () => {
  const app = await startTestApp({ genProviders: [fakeReal(), fakeSim()] });
  try {
    app.jobs.ledger = () => app.simBudget; // 配線の事故を装う（旗と実際の帳簿が食い違う）
    const r = await run(app, 'fake-real', 1);
    assert.equal(r.status, 201);
    assert.equal(rowOf(app, r.data.job.id).ledger, 'sim_usage');
    assert.deepEqual([table(app, 'usage').length, table(app, 'sim_usage').length], [0, 1]);
  } finally { await app.close(); }
});

const flipAll = (app, to) => app.db.prepare('UPDATE gen_jobs SET ledger = ?').run(to);
const okOut = (costUsd) => ({ bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'm', costUsd });
const jobRows = (app) => app.db.prepare('SELECT * FROM gen_jobs').all().map((r) => ({ ...r }));

// 不一致の後が fail closed であること（帳簿は予約額のまま・未精算の印・ジョブは failed・次の見積もりと開始は 402・同じキーの再送でプロバイダーを呼ばない）。
async function assertClosed(app, { id, own, other, calls, reportedUsd = null, label }) {
  const first = await run(app, id, 1);
  assert.deepEqual([first.status, first.data.error.code], [503, 'settle_failed'], `${label}: 応答は精算の失敗と同じ系統（内部の文は出さない）`);
  assert.doesNotMatch(first.data.error.message, /UPDATE|SELECT|gen_jobs|sqlite/i, label);
  const [job] = jobRows(app);
  assert.deepEqual([job.status, job.error_code], ['failed', 'ledger_invalid'], label);
  assert.equal(job.finished_at !== null, true, label);
  assert.deepEqual(table(app, own).map((x) => [x.cost_usd, x.estimated, x.model, x.status]), [[0.5, 1, 'pending', 'reserved']], `${label}: 帳簿は予約額のまま`);
  assert.equal(table(app, other).length, 0, label);
  if (reportedUsd !== null && reportedUsd > 0.5) {
    assert.equal(job.cost_usd, reportedUsd, `${label}: 報告額が予約額を超えたらジョブの費用は報告額`);
    assert.match(job.note, /予約額を超え/, label);
  } else assert.deepEqual([job.cost_usd, job.note], [0.5, null], label);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM mesh_assets').get().n, 0, label);
  assert.equal(app.simBudget.unsettled && app.budget.unsettled, true, `${label}: 実・模擬の両方に未精算の印（安全側）`);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM ledger_overruns').get().n, 0, label);
  // 次の見積もりと開始は 402 budget_unsettled
  const q = await app.call('POST', '/api/gen/quotes', { providerId: id, prompt: '犬' });
  assert.deepEqual([q.status, q.data.error?.code], [402, 'budget_unsettled'], `${label}: 見積もり`);
  const next = await runPaid(app, { prompt: '犬', providerId: id, idempotencyKey: key(2) });
  assert.deepEqual([next.status, next.data.error?.code], [402, 'budget_unsettled'], `${label}: 次の開始`);
  // 同じキーの再送: 保存済みのジョブを返し、プロバイダーを再び呼ばない
  const before = calls();
  const replay = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: id, idempotencyKey: key(1) });
  assert.equal(replay.data.job?.status, 'failed', label);
  assert.equal(replay.data.job?.error?.code, 'ledger_invalid', label);
  assert.equal(calls(), before, `${label}: 再送でプロバイダーは呼ばれない`);
}

for (const [id, flipTo, own, other] of [['fake-sim', 'usage', 'sim_usage', 'usage'], ['fake-real', 'sim_usage', 'usage', 'sim_usage']]) {
  for (const reportedUsd of [0.5, 0.9]) {
    test(`照合の不一致（${id}・報告 ${reportedUsd}）: 帳簿に書かず、ジョブは failed/ledger_invalid・未精算の印・次の有料は 402・再送で呼ばない`, async () => {
      let app; let n = 0;
      const gen = () => { n += 1; flipAll(app, flipTo); return okOut(reportedUsd); };
      app = await startTestApp({ genProviders: [fakeReal({ generate: gen }), fakeSim({ generate: gen })] });
      try { await assertClosed(app, { id, own, other, calls: () => n, reportedUsd, label: `${id}/${reportedUsd}` }); } finally { await app.close(); }
    });
  }
}

test('照合の読み取りの失敗（busy を模す）: 不一致と同じく、帳簿に書かず・未精算の印・ジョブは failed/settle_failed', async () => {
  let app; let n = 0;
  const gen = () => {
    n += 1;
    const orig = app.db.prepare.bind(app.db);
    app.db.prepare = (sql) => { if (String(sql).startsWith('SELECT ledger FROM gen_jobs')) throw new Error('database is locked'); return orig(sql); };
    return okOut(0.9);
  };
  app = await startTestApp({ genProviders: [fakeSim({ generate: gen })] });
  try {
    const r = await run(app, 'fake-sim', 1);
    assert.deepEqual([r.status, r.data.error.code], [503, 'settle_failed']);
    assert.doesNotMatch(r.data.error.message, /locked|SELECT/);
    delete app.db.prepare; // 試験の細工を外す
    const [job] = jobRows(app);
    assert.deepEqual([job.status, job.error_code, job.cost_usd], ['failed', 'settle_failed', 0.9]);
    assert.match(job.note, /予約額を超え/);
    assert.deepEqual(table(app, 'sim_usage').map((x) => [x.cost_usd, x.model, x.status]), [[0.5, 'pending', 'reserved']]);
    assert.equal(app.simBudget.unsettled, true);
    const next = await runPaid(app, { prompt: '犬', providerId: 'fake-sim', idempotencyKey: key(2) });
    assert.deepEqual([next.status, next.data.error?.code], [402, 'budget_unsettled']);
    const q = await app.call('POST', '/api/gen/quotes', { providerId: 'fake-sim', prompt: '犬' });
    assert.deepEqual([q.status, q.data.error?.code], [402, 'budget_unsettled']);
    const before = n;
    const replay = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(1) });
    assert.equal(replay.data.job?.status, 'failed');
    assert.equal(n, before);
  } finally { await app.close(); }
});

test('失敗・時間切れの経路でも、行の ledger が書き換えられていれば帳簿に書かれず止まる', async () => {
  const cases = [
    ['プロバイダーが例外', {}, (app) => () => { flipAll(app, 'usage'); throw new AppError(502, 'gen_failed', 'x', { costUsd: 0.3 }); }],
    ['時間切れ（gen_timeout）', { env: { FORM_GEN_TIMEOUT_MS: '1000' } }, (app) => () => { flipAll(app, 'usage'); return new Promise(() => {}); }],
  ];
  for (const [label, opts, mk] of cases) {
    let app;
    app = await startTestApp({ ...opts, genProviders: [fakeSim({ generate: (...a) => mk(app)(...a) })] });
    try {
      const r = await run(app, 'fake-sim', 1);
      assert.deepEqual([r.status, r.data.error.code], [503, 'settle_failed'], label);
      assert.deepEqual(table(app, 'sim_usage').map((x) => [x.cost_usd, x.estimated, x.model, x.status]), [[0.5, 1, 'pending', 'reserved']], `${label}: 帳簿は予約のまま`);
      assert.equal(table(app, 'usage').length, 0, label);
      const [job] = jobRows(app);
      assert.deepEqual([job.status, job.error_code], ['failed', 'ledger_invalid'], label);
      assert.equal(app.simBudget.unsettled, true, label);
    } finally { await app.close(); }
  }
});

test('照合: 無料のジョブの行に帳簿が書かれていれば、usage に書かずに止まり、ジョブは failed/ledger_invalid（実・模擬の両方に未精算の印）', async () => {
  const app = await startTestApp();
  try {
    const free = app.jobs.providers.find((p) => p.descriptor.id === 'mock-creative');
    const original = free.generate;
    free.generate = async (input) => { flipAll(app, 'usage'); return original(input); };
    const before = app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n;
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'mock-creative', idempotencyKey: key(1) });
    assert.deepEqual([r.status, r.data.error.code], [503, 'settle_failed']);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, before);
    const [job] = jobRows(app);
    assert.deepEqual([job.status, job.error_code, job.cost_usd], ['failed', 'ledger_invalid', 0]);
    assert.deepEqual([app.budget.unsettled, app.simBudget.unsettled], [true, true]);
  } finally { await app.close(); }
});

test('古い行（ledger が NULL の有料の行）: 読んでも例外にならず、帳簿は null（不明）。実の請求とは表示しない。照合（GET）も同じ', async () => {
  const app = await startTestApp({ genProviders: [fakeReal()] });
  try {
    app.db.prepare("INSERT INTO gen_jobs (id, idempotency_key, provider, tier, status, prompt, estimated_usd, cost_usd, cost_estimated, created_at, quote_id) VALUES ('3f2b8c1e-0000-4000-8000-000000000001', 'old-key-0001-xxxx', 'fake-real', 'ultra', 'succeeded', 'p', 0.5, 0.5, 1, '2026-01-01T00:00:00.000Z', NULL)").run();
    const g = await app.call('GET', '/api/gen/jobs/3f2b8c1e-0000-4000-8000-000000000001');
    assert.equal(g.status, 200);
    assert.deepEqual([g.data.job.paid, g.data.job.costUsd, g.data.job.ledger], [true, 0.5, null]);
  } finally { await app.close(); }
});

test('CHECK: 未知の帳簿の値は書けない（NULL・usage・sim_usage だけ）', async () => {
  const db = openDb(':memory:');
  try {
    const ins = (id, ledger) => db.prepare("INSERT INTO gen_jobs (id, idempotency_key, provider, tier, status, prompt, created_at, ledger) VALUES (?, ?, 'p', 't', 'running', 'x', '2026-01-01T00:00:00.000Z', ?)").run(id, `k-${id}`, ledger);
    for (const [i, v] of [null, 'usage', 'sim_usage'].entries()) assert.doesNotThrow(() => ins(`ok${i}`, v));
    for (const [i, v] of ['real', 'USAGE', '', 'simulated', 'usage '].entries()) assert.throws(() => ins(`bad${i}`, v), /CHECK/, String(v));
    assert.throws(() => db.prepare("UPDATE gen_jobs SET ledger = 'x' WHERE id = 'ok0'").run(), /CHECK/);
  } finally { db.close(); }
});

test('移行: 列が無かった旧版の DB を開くと列が足され、既存の行は NULL のまま読める。開き直しても同じ', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-jl-migrate-'));
  const file = path.join(dir, 'old.sqlite');
  try {
    const db = openDb(file);
    db.exec(`ALTER TABLE gen_jobs DROP COLUMN ledger; PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
    db.prepare("INSERT INTO gen_jobs (id, idempotency_key, provider, tier, status, prompt, estimated_usd, cost_usd, created_at) VALUES ('old', 'old-key', 'p', 't', 'succeeded', 'x', 0.4, 0.4, '2026-01-01T00:00:00.000Z')").run();
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const re = openDb(file);
      assert.equal(re.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(re.prepare("SELECT ledger FROM gen_jobs WHERE id = 'old'").get().ledger, null);
      re.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- 失敗の分岐の固定（挙動は安全側。ここでは「いまの挙動」を試験で固定する） ----
// 試験の細工: db.prepare を差し替えて、SQL の先頭が合うものだけ失敗させる（外すときは delete app.db.prepare）。
const failSql = (app, ...prefixes) => {
  const orig = app.db.prepare.bind(app.db);
  app.db.prepare = (sql) => { if (prefixes.some((p) => String(sql).startsWith(p))) throw new Error('database is locked'); return orig(sql); };
};
const READ_LEDGER = 'SELECT ledger FROM gen_jobs';
const CLOSE_JOB = 'UPDATE gen_jobs SET status';
// 取引が開いたままか（開いていれば BEGIN IMMEDIATE が「within a transaction」で失敗する）
const txOpen = (db) => { try { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); return false; } catch (e) { return String(e.message); } };
const noInternals = /UPDATE|SELECT|INSERT|gen_jobs|usage|sqlite|locked|SQLITE/i;

test('照合の読み取りの失敗（無料のジョブ）: 503 settle_failed・ジョブは failed/ledger_invalid・費用 0・usage に行が増えない・実・模擬の両方に未精算の印', async () => {
  const app = await startTestApp();
  try {
    const free = app.jobs.providers.find((p) => p.descriptor.id === 'mock-creative');
    const original = free.generate;
    free.generate = async (input) => { failSql(app, READ_LEDGER); return original(input); };
    const usageBefore = table(app, 'usage').length;
    const simBefore = table(app, 'sim_usage').length;
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'mock-creative', idempotencyKey: key(1) });
    delete app.db.prepare; // 試験の細工を外す
    assert.deepEqual([r.status, r.data.error.code], [503, 'settle_failed']);
    assert.doesNotMatch(r.data.error.message, noInternals);
    const [job] = jobRows(app);
    assert.deepEqual([job.status, job.error_code, job.cost_usd, job.ledger], ['failed', 'ledger_invalid', 0, null]);
    assert.equal(job.finished_at !== null, true);
    assert.equal(table(app, 'usage').length, usageBefore, 'usage に行が増えない');
    assert.equal(table(app, 'sim_usage').length, simBefore);
    assert.deepEqual([app.budget.unsettled, app.simBudget.unsettled], [true, true], '実・模擬の両方に未精算の印');
    assert.equal(txOpen(app.db), false);
  } finally { await app.close(); }
});

test('ジョブを閉じる書き込みまで失敗（有料・不一致）: 元の例外（500 ledger_invalid）・内部の文は出ない・ジョブは running のまま・印は立つ・帳簿に書かない・取引は開いたまま残らない', async () => {
  let app;
  const gen = () => { flipAll(app, 'usage'); failSql(app, CLOSE_JOB); return okOut(0.9); };
  app = await startTestApp({ genProviders: [fakeSim({ generate: gen })] });
  try {
    const usageBefore = table(app, 'usage').length;
    const r = await run(app, 'fake-sim', 1);
    delete app.db.prepare;
    assert.deepEqual([r.status, r.data.error.code], [500, 'ledger_invalid']);
    assert.doesNotMatch(r.data.error.message, noInternals);
    const [job] = jobRows(app);
    assert.deepEqual([job.status, job.error_code, job.finished_at], ['running', null, null], '閉じられず running のまま（起動時に「中断」として閉じられる）');
    assert.deepEqual([app.budget.unsettled, app.simBudget.unsettled], [true, true]);
    assert.deepEqual(table(app, 'sim_usage').map((x) => [x.cost_usd, x.estimated, x.model, x.status]), [[0.5, 1, 'pending', 'reserved']], '帳簿は予約のまま');
    assert.equal(table(app, 'usage').length, usageBefore);
    assert.equal(txOpen(app.db), false, '取引が開いたまま残らない');
  } finally { await app.close(); }
});

test('ジョブを閉じる書き込みまで失敗（無料・照合の読み取りの失敗）: 元の例外（500・汎用の文）・内部の文は出ない・ジョブは running のまま・印は立つ・usage に書かない・取引は開いたまま残らない', async () => {
  const app = await startTestApp();
  try {
    const free = app.jobs.providers.find((p) => p.descriptor.id === 'mock-creative');
    const original = free.generate;
    free.generate = async (input) => { failSql(app, READ_LEDGER, CLOSE_JOB); return original(input); };
    const usageBefore = table(app, 'usage').length;
    const simBefore = table(app, 'sim_usage').length;
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'mock-creative', idempotencyKey: key(1) });
    delete app.db.prepare;
    assert.equal(r.status, 500);
    assert.deepEqual(r.data.error, { code: 'internal', message: 'サーバー内部でエラーが発生しました。' }, '汎用の文だけ（元の例外が握りつぶされず、内部の文は出ない）');
    const [job] = jobRows(app);
    assert.deepEqual([job.status, job.error_code, job.finished_at], ['running', null, null], '閉じられず running のまま');
    assert.deepEqual([app.budget.unsettled, app.simBudget.unsettled], [true, true]);
    assert.equal(table(app, 'usage').length, usageBefore, 'usage に書かない');
    assert.equal(table(app, 'sim_usage').length, simBefore);
    assert.equal(txOpen(app.db), false, '取引が開いたまま残らない');
  } finally { await app.close(); }
});

test('照合の読み取りの失敗（実の有料）: 未精算の印は実の帳簿だけ（模擬には立たない）・ジョブは failed/settle_failed・帳簿は予約のまま', async () => {
  let app;
  const gen = () => { failSql(app, READ_LEDGER); return okOut(0.5); };
  app = await startTestApp({ genProviders: [fakeReal({ generate: gen }), fakeSim()] });
  try {
    const r = await run(app, 'fake-real', 1);
    delete app.db.prepare;
    assert.deepEqual([r.status, r.data.error.code], [503, 'settle_failed']);
    assert.doesNotMatch(r.data.error.message, noInternals);
    const [job] = jobRows(app);
    assert.deepEqual([job.status, job.error_code, job.ledger], ['failed', 'settle_failed', 'usage']);
    assert.deepEqual([app.budget.unsettled, app.simBudget.unsettled], [true, false], '印は実の帳簿だけ');
    assert.deepEqual(table(app, 'usage').map((x) => [x.cost_usd, x.estimated, x.model, x.status]), [[0.5, 1, 'pending', 'reserved']]);
    assert.equal(table(app, 'sim_usage').length, 0);
    assert.equal(txOpen(app.db), false);
  } finally { await app.close(); }
});
