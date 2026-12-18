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
    assert.deepEqual([s.data.job.ledger, r.data.job.ledger], ['sim_usage', 'usage']);
    const g = await app.call('GET', `/api/gen/jobs/${s.data.job.id}`);
    assert.equal(g.data.job.ledger, 'sim_usage');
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

test('照合: 実行中に記録の帳簿が書き換わると、精算は帳簿に書かずに 500 ledger_invalid で止まる（模擬・実の両方）', async () => {
  for (const [id, flipTo, from] of [['fake-sim', 'usage', 'sim_usage'], ['fake-real', 'sim_usage', 'usage']]) {
    let app;
    const flip = () => app.db.prepare('UPDATE gen_jobs SET ledger = ?').run(flipTo);
    const gen = () => { flip(); return { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'm', costUsd: 0.5 }; };
    app = await startTestApp({ genProviders: [fakeReal({ generate: gen }), fakeSim({ generate: gen })] });
    try {
      const r = await run(app, id, 1);
      assert.deepEqual([r.status, r.data.error.code], [500, 'ledger_invalid'], id);
      const [own, other] = from === 'usage' ? ['usage', 'sim_usage'] : ['sim_usage', 'usage'];
      // 予約のまま（精算されていない: 推定・モデル pending）。反対側の帳簿には何も書かれない
      assert.deepEqual(table(app, own).map((x) => [x.estimated, x.model]), [[1, 'pending']], id);
      assert.equal(table(app, other).length, 0, id);
    } finally { await app.close(); }
  }
});

test('照合: 無料のジョブの行に帳簿が書かれていれば、帳簿に書かずに止まる', async () => {
  const app = await startTestApp();
  try {
    app.jobs.providers.find((p) => p.descriptor.id === 'mock-creative'); // 存在の確認（無料の方式）
    const original = app.jobs.providers.find((p) => p.descriptor.id === 'mock-creative').generate;
    app.jobs.providers.find((p) => p.descriptor.id === 'mock-creative').generate = async (input) => {
      app.db.prepare("UPDATE gen_jobs SET ledger = 'usage'").run();
      return original(input);
    };
    const before = app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n;
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'mock-creative', idempotencyKey: key(1) });
    assert.deepEqual([r.status, r.data.error.code], [500, 'ledger_invalid']);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, before);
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
