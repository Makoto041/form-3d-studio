// 実費の超過（overrun。FORM-PREAPI-APPROVAL-01 の D）: 実費は切り詰めずに記録し、超過の記録と永続的な停止の印を精算と同じトランザクションで書く。
// 停止中は、その帳簿の有料の予約・見積もりを専用の code（budget_halted）で拒否する。実と模擬の帳簿は互いに止めない。鍵・実 API・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startTestApp, approve, runPaid } from './helpers.js';
import { loadConfig } from '../server/config.js';
import { openDb, SCHEMA_VERSION } from '../server/db.js';
import { Budget, LEDGER_TABLES } from '../server/budget.js';
import { asSimulatedProvider } from '../server/gen/mock.js';
import { AppError } from '../server/errors.js';
import { defineProvider } from '../shared/gen/providers.js';
import { toGlb } from '../shared/geometry/export.js';
import { blobMesh } from '../server/gen/mock.js';

const key = (n) => `ovr-key-${String(n).padStart(4, '0')}`;
const AI = { monthlyBudgetUsd: 20, dailyRequestLimit: 100 };
const SIMAI = { monthlyBudgetUsd: 2, dailyRequestLimit: 10 };

/** 模擬の有料方式の偽物。generate が返す costUsd（実費）を試験が決める（承認額・予約額より高くできる）。 */
function fakeSim({ costUsd = 0.5, actual, fail } = {}) {
  const p = {
    calls: 0,
    descriptor: defineProvider({ id: 'fake-sim', tier: 'ultra', label: '模擬の有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd, available: true, mock: true, sendsDataOut: false }),
    async generate() {
      p.calls += 1;
      if (fail) throw fail;
      return { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-sim-1', ...(actual === undefined ? {} : { costUsd: actual }) };
    },
  };
  return asSimulatedProvider(p);
}
const run = (app, n) => runPaid(app, { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(n) });
const all = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }));
const counts = (db) => ({ overruns: db.prepare('SELECT COUNT(*) AS n FROM ledger_overruns').get().n, halts: db.prepare('SELECT COUNT(*) AS n FROM ledger_halts').get().n });
const pair = () => {
  const db = openDb(':memory:');
  return { db, real: new Budget(db, AI), sim: new Budget(db, SIMAI, undefined, { table: LEDGER_TABLES.simulated }) };
};

test('模擬の超過: 実費は切り詰めずに帳簿とジョブへ記録され、超過の記録（ジョブ・予約額・実費）と停止の印が同時に立つ。実の帳簿は動かない', async () => {
  const p = fakeSim({ costUsd: 0.5, actual: 0.9 });
  const app = await startTestApp({ genProviders: [p] });
  try {
    const r = await run(app, 1);
    assert.equal(r.status, 201);
    assert.deepEqual([r.data.job.costUsd, r.data.job.status], [0.9, 'succeeded']);
    assert.deepEqual(all(app.db, 'SELECT cost_usd, status FROM sim_usage'), [{ cost_usd: 0.9, status: 'ok' }]);
    const overruns = all(app.db, 'SELECT ledger, usage_id, ref, provider, reserved_usd, actual_usd FROM ledger_overruns');
    assert.deepEqual(overruns, [{ ledger: 'sim_usage', usage_id: 1, ref: r.data.job.id, provider: 'fake-sim', reserved_usd: 0.5, actual_usd: 0.9 }]);
    assert.deepEqual(all(app.db, 'SELECT ledger FROM ledger_halts'), [{ ledger: 'sim_usage' }]);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 0, '実の帳簿には何も書かない');
    assert.equal(app.simBudget.status().spentUsd, 0.9, '上限（$2）に丸めず実費のまま');
    assert.deepEqual([r.data.budget.halted, r.data.budget.simulatedHalted], [undefined, true]);
  } finally { await app.close(); }
});

test('失敗の応答が報告した実費が予約額を超えても、そのまま記録して停止する', async () => {
  const p = fakeSim({ costUsd: 0.5, fail: new AppError(502, 'upstream_error', '失敗', { costUsd: 1.7 }) });
  const app = await startTestApp({ genProviders: [p] });
  try {
    const r = await run(app, 1);
    assert.deepEqual([r.data.job.status, r.data.job.costUsd], ['failed', 1.7]);
    assert.deepEqual(all(app.db, 'SELECT cost_usd, status FROM sim_usage'), [{ cost_usd: 1.7, status: 'upstream_error' }]);
    assert.equal(app.simBudget.halted()?.ledger, 'sim_usage');
  } finally { await app.close(); }
});

test('停止中: 見積もりの発行も開始も budget_halted で拒否され、予約・呼び出し・ジョブ・見積もりの行が増えない（実の帳簿は止まらない）', async () => {
  const p = fakeSim({ costUsd: 0.5, actual: 0.9 });
  const app = await startTestApp({ genProviders: [p] });
  try {
    assert.equal((await run(app, 1)).status, 201);
    const state = () => JSON.stringify({ sim: all(app.db, 'SELECT * FROM sim_usage'), jobs: app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, quotes: app.db.prepare('SELECT COUNT(*) AS n FROM gen_quotes').get().n, calls: p.calls });
    const before = state();
    const q = await app.call('POST', '/api/gen/quotes', { prompt: '犬', providerId: 'fake-sim', imageSha256: null });
    assert.deepEqual([q.status, q.data.error.code], [402, 'budget_halted']);
    assert.match(q.data.error.message, /模擬/);
    const r = await run(app, 2);
    assert.deepEqual([r.status, r.data.error.code], [402, 'budget_halted']);
    assert.equal(state(), before);
    // 帳簿の層でも、予約は budget_halted で拒否される
    assert.throws(() => app.simBudget.reserve({ provider: 'fake-sim', model: 'x', worstCaseUsd: 0.01 }), (e) => e.code === 'budget_halted' && e.status === 402);
    assert.equal(state(), before);
    // 実の帳簿は止まらない
    assert.doesNotThrow(() => app.budget.check(0.1));
    assert.equal((await app.call('GET', '/api/gen/providers')).data.budget.halted, undefined);
  } finally { await app.close(); }
});

test('停止の前に発行した見積もりで開始しても、停止していれば呼び出しも予約も起きない', async () => {
  const p = fakeSim({ costUsd: 0.5, actual: 0.9 });
  const app = await startTestApp({ genProviders: [p] });
  try {
    const a = await approve(app, { providerId: 'fake-sim' });
    assert.ok(a.ok);
    const id = app.simBudget.reserve({ provider: 'fake-sim', model: 'x', worstCaseUsd: 0.1 });
    app.simBudget.settle(id, { costUsd: 0.2, status: 'ok' }); // 別の呼び出しで超過
    assert.ok(app.simBudget.halted());
    const rowsBefore = all(app.db, 'SELECT * FROM sim_usage');
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'fake-sim', idempotencyKey: key(1), approval: a.approval });
    assert.deepEqual([r.status, r.data.error.code], [402, 'budget_halted']);
    assert.equal(p.calls, 0);
    assert.deepEqual(all(app.db, 'SELECT * FROM sim_usage'), rowsBefore);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n, 0);
  } finally { await app.close(); }
});

test('原子性: 精算・超過の記録・停止の印のどれかが失敗すれば、全部戻る（予約は最大額のまま残り、停止の印だけ・記録だけは残らない）', () => {
  for (const [label, trigger] of [
    ['停止の印の書き込みが失敗', 'CREATE TRIGGER boom BEFORE INSERT ON ledger_halts BEGIN SELECT RAISE(ABORT, \'boom\'); END'],
    ['超過の記録の書き込みが失敗', 'CREATE TRIGGER boom BEFORE INSERT ON ledger_overruns BEGIN SELECT RAISE(ABORT, \'boom\'); END'],
  ]) {
    const { db, real } = pair();
    const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
    db.exec(trigger);
    assert.throws(() => real.settle(id, { costUsd: 0.9, status: 'ok' }), /boom/, label);
    assert.deepEqual(all(db, 'SELECT cost_usd, status FROM usage'), [{ cost_usd: 0.5, status: 'reserved' }], `${label}: 予約のまま`);
    assert.deepEqual(counts(db), { overruns: 0, halts: 0 }, label);
    db.exec('DROP TRIGGER boom');
    real.settle(id, { costUsd: 0.9, status: 'ok' });
    assert.deepEqual([all(db, 'SELECT cost_usd FROM usage')[0].cost_usd, counts(db)], [0.9, { overruns: 1, halts: 1 }], `${label}: 戻した後は書ける`);
  }
  const { db, real } = pair(); // 精算の UPDATE が失敗する場合も、超過の記録・停止の印は残らない（その逆も無い）
  const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
  db.exec('CREATE TRIGGER boom BEFORE UPDATE ON usage BEGIN SELECT RAISE(ABORT, \'boom\'); END');
  assert.throws(() => real.settle(id, { costUsd: 0.9, status: 'ok' }), /boom/);
  assert.deepEqual(counts(db), { overruns: 0, halts: 0 });
  assert.equal(real.halted(), null);
});

test('持続: 停止の印は月が変わっても、DB を開き直しても残る（自動では解除されない）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-halt-'));
  const file = path.join(dir, 'halt.sqlite');
  try {
    let now = new Date('2026-12-30T10:00:00Z');
    const db = openDb(file);
    const real = new Budget(db, AI, () => now);
    const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
    real.settle(id, { costUsd: 0.6, status: 'ok' });
    assert.ok(real.halted());
    db.close();
    now = new Date('2027-02-03T10:00:00Z'); // 月が変わり、その月の支出は 0
    const re = openDb(file);
    const again = new Budget(re, AI, () => now);
    assert.equal(again.status().spentUsd, 0);
    assert.ok(again.halted());
    assert.throws(() => again.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.01 }), (e) => e.code === 'budget_halted');
    assert.throws(() => again.check(0), (e) => e.code === 'budget_halted');
    assert.equal(re.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 1);
    re.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('帳簿の分離: 実の停止は模擬を止めず、模擬の停止は実を止めない（直接の Budget 操作）', () => {
  for (const [over, other] of [['real', 'sim'], ['sim', 'real']]) {
    const ledgers = pair();
    const a = ledgers[over];
    const b = ledgers[other];
    const id = a.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
    a.settle(id, { costUsd: 0.6, status: 'ok' });
    assert.ok(a.halted(), `${over} は停止`);
    assert.equal(b.halted(), null, `${other} は止まらない`);
    assert.doesNotThrow(() => b.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.1 }), `${other} は予約できる`);
    assert.equal(all(ledgers.db, 'SELECT ledger FROM ledger_halts').length, 1);
    assert.equal(all(ledgers.db, 'SELECT ledger FROM ledger_halts')[0].ledger, a.table);
  }
});

test('実費は上限に丸めない: 月の上限を超える実費でも、そのまま記録され、残りは 0（負にならない）', () => {
  const { real } = pair();
  const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
  real.settle(id, { costUsd: 25, status: 'ok' });
  const s = real.status();
  assert.deepEqual([s.spentUsd, s.remainingUsd], [25, 0]);
});

test('超過でない: 少ない実費・ちょうど同額・0 の精算では停止しない（記録も増えない）。2 回目の超過は印を変えず記録だけ足す', () => {
  const { db, real } = pair();
  for (const cost of [0.1, 0.5, 0]) {
    real.settle(real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 }), { costUsd: cost, status: 'ok' });
  }
  assert.deepEqual([real.halted(), counts(db)], [null, { overruns: 0, halts: 0 }]);
  assert.doesNotThrow(() => real.check(1));
  // 同じ精算の繰り返し（冪等）は、予約でなくなった行を超過と数えない
  const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
  real.settle(id, { costUsd: 0.5, status: 'ok' });
  real.settle(id, { costUsd: 0.5, status: 'ok' });
  assert.equal(counts(db).overruns, 0);
  real.settle(real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 }), { costUsd: 0.5000001, status: 'ok' }); // わずかでも超過
  const first = real.halted();
  assert.ok(first);
  db.exec('DELETE FROM ledger_halts'); // 試験のための手動の解除（コードに解除の手段は無い）
  assert.equal(real.halted(), null);
});

test('2 回の超過: 停止の印は 1 つのまま（最初の超過を指す）、超過の記録は 2 件', () => {
  const { db, real } = pair();
  const a = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
  real.settle(a, { costUsd: 0.6, status: 'ok' });
  const first = real.halted();
  const b = db.prepare("INSERT INTO usage (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES ('2026-12-18T00:00:00.000Z', 'p', 'm', 0, 0, 0.5, 1, 'reserved')").run().lastInsertRowid;
  real.settle(Number(b), { costUsd: 0.7, status: 'ok' });
  assert.deepEqual(counts(db), { overruns: 2, halts: 1 });
  assert.deepEqual(real.halted(), first);
});

test('不正な実費（NaN・負・数でない）は、予約額のまま（推定）で残し、過小に書かない。存在しない予約の精算は拒否', () => {
  for (const bad of [NaN, -1, Infinity, '3', null]) {
    const { db, real } = pair();
    const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
    real.settle(id, { costUsd: bad, status: 'ok' });
    assert.deepEqual(all(db, 'SELECT cost_usd, estimated FROM usage'), [{ cost_usd: 0.5, estimated: 1 }], String(bad));
    assert.equal(real.halted(), null);
  }
  const { real } = pair();
  assert.throws(() => real.settle(999, { costUsd: 1, status: 'ok' }), (e) => e.code === 'ledger_invalid');
});

test('移行: 超過の表が無かった DB（旧版）を開くと表が足され、既存の行は変わらず、停止していない。開き直しても同じ', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-ovr-migrate-'));
  const file = path.join(dir, 'old.sqlite');
  try {
    const db = openDb(file);
    db.exec('DROP TABLE ledger_halts; DROP TABLE ledger_overruns; PRAGMA user_version = ' + (SCHEMA_VERSION - 1));
    db.prepare("INSERT INTO usage (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES ('2026-12-01T00:00:00.000Z', 'p', 'm', 1, 2, 0.3, 0, 'ok')").run();
    const before = JSON.stringify(all(db, 'SELECT * FROM usage'));
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const re = openDb(file);
      assert.equal(re.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(JSON.stringify(all(re, 'SELECT * FROM usage')), before);
      assert.deepEqual(counts(re), { overruns: 0, halts: 0 });
      assert.equal(new Budget(re, loadConfig({}).ai).halted(), null);
      re.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
