// 実費の超過（overrun。FORM-PREAPI-APPROVAL-01 の D）: 実費は切り詰めずに記録し、超過の記録と永続的な停止の印を精算と同じトランザクションで書く。
// 停止中は、その帳簿の有料の予約・見積もりを専用の code（budget_halted）で拒否する。実と模擬の帳簿は互いに止めない。鍵・実 API・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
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
function fakeSim({ costUsd = 0.5, actual, fail, before } = {}) {
  const p = {
    calls: 0,
    descriptor: defineProvider({ id: 'fake-sim', tier: 'ultra', label: '模擬の有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd, available: true, mock: true, sendsDataOut: false }),
    async generate() {
      p.calls += 1;
      if (before) await before();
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
  // 2 つの予約を先に取る（停止の後は予約できないため。どちらもこのプロセスの生存中の予約）
  const a = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
  const b = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
  real.settle(a, { costUsd: 0.6, status: 'ok' });
  const first = real.halted();
  real.settle(b, { costUsd: 0.7, status: 'ok' });
  assert.deepEqual(counts(db), { overruns: 2, halts: 1 });
  assert.deepEqual(real.halted(), first);
});

test('不正な実費（NaN・負・無限・数でない・null）は、予約額のまま（推定）で残し、過小に書かない。帳簿は止まる（reason invalid_cost・超過の記録は書かない）。存在しない予約の精算は拒否', () => {
  for (const bad of [NaN, -1, Infinity, '3', null]) {
    const { db, real } = pair();
    const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
    real.settle(id, { costUsd: bad, status: 'ok' });
    assert.deepEqual(all(db, 'SELECT cost_usd, estimated FROM usage'), [{ cost_usd: 0.5, estimated: 1 }], String(bad));
    assert.deepEqual([real.halted()?.reason, real.halted()?.overrunId, counts(db)], ['invalid_cost', null, { overruns: 0, halts: 1 }], String(bad));
    assert.throws(() => real.check(0), (e) => e.code === 'budget_halted' && e.status === 402 && !/超過|超えた/.test(e.message), '不正な報告のとき「超過した」と言わない');
  }
  const { real } = pair();
  assert.throws(() => real.settle(999, { costUsd: 1, status: 'ok' }), (e) => e.code === 'ledger_invalid');
});

test('費用は読めるがトークン数だけが不正（P3-1）: 報告された費用を捨てず、予約額との大きいほうを記録する。実費 > 予約なら超過の記録と停止（overrun）を残す。以下なら予約額・推定で invalid_cost。トークン数は 0', () => {
  for (const tokens of [{ inputTokens: -1, outputTokens: 1 }, { inputTokens: 1, outputTokens: NaN }, { inputTokens: '1', outputTokens: 1 }, { inputTokens: 1.5, outputTokens: 1 }]) {
    const label = JSON.stringify(tokens);
    const over = pair();
    const id = over.real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
    over.real.settle(id, { ...tokens, costUsd: 0.9, status: 'ok' });
    assert.deepEqual(all(over.db, 'SELECT input_tokens, output_tokens, cost_usd, estimated FROM usage'), [{ input_tokens: 0, output_tokens: 0, cost_usd: 0.9, estimated: 1 }], label);
    assert.deepEqual(all(over.db, 'SELECT usage_id, reserved_usd, actual_usd FROM ledger_overruns'), [{ usage_id: id, reserved_usd: 0.5, actual_usd: 0.9 }], label);
    assert.equal(over.real.halted()?.reason, 'overrun', label);
    assert.throws(() => over.real.check(0), (e) => e.code === 'budget_halted', label);
    // 同じ値での再精算は冪等（例外なし・行・超過・停止は変わらない）
    const snap = (x) => JSON.stringify([all(x.db, 'SELECT * FROM usage'), all(x.db, 'SELECT * FROM ledger_overruns'), all(x.db, 'SELECT * FROM ledger_halts')]);
    const beforeOver = snap(over);
    over.real.settle(id, { ...tokens, costUsd: 0.9, status: 'ok' });
    assert.equal(snap(over), beforeOver, `${label}: 予約額超の再精算`);

    const under = pair();
    const id2 = under.real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
    under.real.settle(id2, { ...tokens, costUsd: 0.3, status: 'ok' });
    assert.deepEqual(all(under.db, 'SELECT input_tokens, output_tokens, cost_usd, estimated FROM usage'), [{ input_tokens: 0, output_tokens: 0, cost_usd: 0.5, estimated: 1 }], label);
    assert.deepEqual([under.real.halted()?.reason, counts(under.db)], ['invalid_cost', { overruns: 0, halts: 1 }], label);
    const beforeUnder = JSON.stringify([all(under.db, 'SELECT * FROM usage'), all(under.db, 'SELECT * FROM ledger_overruns'), all(under.db, 'SELECT * FROM ledger_halts')]);
    under.real.settle(id2, { ...tokens, costUsd: 0.3, status: 'ok' });
    assert.equal(JSON.stringify([all(under.db, 'SELECT * FROM usage'), all(under.db, 'SELECT * FROM ledger_overruns'), all(under.db, 'SELECT * FROM ledger_halts')]), beforeUnder, `${label}: 予約額以下の再精算`);
  }
});

test('移行: 超過の表が無かった DB（旧版）を開くと表が足され、既存の行は変わらず、停止していない。開き直しても同じ', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-ovr-migrate-'));
  const file = path.join(dir, 'old.sqlite');
  try {
    const db = openDb(file);
    // 版 10 の形へ戻す（移行 11 の表と、移行 12 の holder 列と移行 13 の gen_jobs.ledger 列を消す）
    db.exec('ALTER TABLE gen_jobs DROP COLUMN ledger; DROP TABLE ledger_halts; DROP TABLE ledger_overruns; ALTER TABLE usage DROP COLUMN holder; ALTER TABLE sim_usage DROP COLUMN holder; PRAGMA user_version = ' + (SCHEMA_VERSION - 3));
    db.prepare("INSERT INTO usage (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES ('2026-12-01T00:00:00.000Z', 'p', 'm', 1, 2, 0.3, 0, 'ok')").run();
    const COLS = 'SELECT id, at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status FROM usage'; // 版 10 の列（移行 12 の holder は NULL で足される）
    const before = JSON.stringify(all(db, COLS));
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const re = openDb(file);
      assert.equal(re.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(JSON.stringify(all(re, COLS)), before);
      assert.deepEqual(all(re, 'SELECT holder FROM usage'), [{ holder: null }]);
      assert.deepEqual(counts(re), { overruns: 0, halts: 0 });
      assert.equal(new Budget(re, loadConfig({}).ai).halted(), null);
      re.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- 精算の失敗（busy）・報告が読めない実費・再精算・停止の読み取り失敗

/** 別プロセスが、指定の時間だけ DB の書き込みの権利（BEGIN IMMEDIATE）を持つ。権利を取ったら解決する（取れなかったら拒否）。 */
function holdLock(file, ms) {
  const code = `const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(process.argv[1]); d.exec('BEGIN IMMEDIATE'); console.log('locked'); setTimeout(() => { d.exec('ROLLBACK'); process.exit(0); }, Number(process.argv[2]));`;
  const child = spawn(process.execPath, ['-e', code, file, String(ms)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  return new Promise((resolve, reject) => {
    child.stdout.once('data', () => resolve({ exited }));
    child.on('error', reject);
    child.on('exit', (c) => reject(new Error(`ロックを取れませんでした（${c}）`)));
  });
}
const RAW_SQLITE = /database is locked|SQLITE|sqlite|BEGIN IMMEDIATE/i;
const withFile = async (fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-busy-'));
  try { await fn(path.join(dir, 'db.sqlite')); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('精算が busy のまま失敗: 未精算の印が立ち、次の見積もり・予約が budget_unsettled で拒否される。予約も呼び出しも増えず、ジョブは running で残らず、応答に SQLite の文が出ない', async () => {
  await withFile(async (file) => {
    let held;
    const p = fakeSim({ costUsd: 0.5, actual: 0.9, before: async () => { held = await holdLock(file, 1500); } }); // 精算の再試行（1000ms）より長く、閉じる書き込みの再試行（さらに 1000ms）の中で放す（余裕を広げて、遅い環境でも順序が崩れないように）
    const app = await startTestApp({ dbFile: file, genProviders: [p], settleRetry: { maxMs: 1000, intervalMs: 10 } });
    try {
      const r = await run(app, 1);
      assert.deepEqual([r.status, r.data.error.code], [503, 'settle_failed']);
      assert.doesNotMatch(JSON.stringify(r.data), RAW_SQLITE);
      await held.exited;
      assert.deepEqual(all(app.db, 'SELECT cost_usd, status FROM sim_usage'), [{ cost_usd: 0.5, status: 'reserved' }], '予約は予約額のまま（過小に書かない）');
      assert.deepEqual(all(app.db, 'SELECT status, cost_usd, cost_estimated, error_code FROM gen_jobs'), [{ status: 'failed', cost_usd: 0.9, cost_estimated: 0, error_code: 'settle_failed' }], 'ジョブは running で残らず、分かっている報告額（予約額 0.5 を超える 0.9）で閉じる');
      assert.deepEqual([app.simBudget.unsettled, app.budget.unsettled, counts(app.db)], [true, false, { overruns: 0, halts: 0 }]);
      // 次の見積もり・予約は専用の code で拒否される（実の帳簿は止まらない）
      const q = await app.call('POST', '/api/gen/quotes', { prompt: '犬', providerId: 'fake-sim' });
      assert.deepEqual([q.status, q.data.error.code], [402, 'budget_unsettled']);
      assert.match(q.data.error.message, /費用の記録.*確定できなかった.*止めています.*再起動しても解消しない場合があります/);
      assert.doesNotMatch(q.data.error.message, /実費|AI 生成/, '模擬の帳簿の文を、実の帳簿の文と取り違えない');
      assert.throws(() => app.simBudget.reserve({ provider: 'fake-sim', model: 'x', worstCaseUsd: 0.01 }), (e) => e.code === 'budget_unsettled' && e.status === 402);
      assert.doesNotThrow(() => app.budget.check(0));
      assert.deepEqual([p.calls, all(app.db, 'SELECT id FROM sim_usage').length, all(app.db, 'SELECT id FROM gen_quotes').length], [1, 1, 1], '呼び出し・予約・見積もりは増えない');
      // 印は自動では消えない（ロックが外れても）
      assert.equal(app.simBudget.unsettled, true);
      assert.throws(() => app.simBudget.check(0), (e) => e.code === 'budget_unsettled');
    } finally { await app.close(); }
  });
});

test('精算の再試行: 別接続が短時間でロックを放せば、再試行で精算が成功する（超過なら停止の印が立つ。未精算の印は立たない）', async () => {
  await withFile(async (file) => {
    let held;
    const p = fakeSim({ costUsd: 0.5, actual: 0.9, before: async () => { held = await holdLock(file, 250); } });
    const app = await startTestApp({ dbFile: file, genProviders: [p], settleRetry: { maxMs: 5000, intervalMs: 20 } });
    try {
      const r = await run(app, 1);
      assert.deepEqual([r.status, r.data.job.status, r.data.job.costUsd], [201, 'succeeded', 0.9]);
      await held.exited;
      assert.deepEqual(all(app.db, 'SELECT cost_usd, status FROM sim_usage'), [{ cost_usd: 0.9, status: 'ok' }]);
      assert.equal(app.simBudget.halted()?.reason, 'overrun');
      assert.deepEqual([app.simBudget.unsettled, counts(app.db)], [false, { overruns: 1, halts: 1 }]);
    } finally { await app.close(); }
  });
});

test('精算もジョブを閉じる書き込みも失敗: 握りつぶさず元の例外を投げ（500。SQLite の文は出ない）、未精算の印は立つ。busy 以外の失敗は再試行しない', async () => {
  await withFile(async (file) => {
    const other = new DatabaseSync(file);
    const p = fakeSim({ costUsd: 0.5, actual: 0.9, before: () => other.exec('BEGIN IMMEDIATE') }); // ロックを放さない
    const app = await startTestApp({ dbFile: file, genProviders: [p], settleRetry: { maxMs: 40, intervalMs: 10 } });
    try {
      const r = await run(app, 1);
      assert.equal(r.status, 500);
      assert.doesNotMatch(JSON.stringify(r.data), RAW_SQLITE);
      assert.equal(app.simBudget.unsettled, true);
      other.exec('ROLLBACK');
      assert.deepEqual(all(app.db, 'SELECT status FROM gen_jobs'), [{ status: 'running' }], '閉じられなかったジョブは、起動時に「中断」として閉じられる（この試験は事実を固定する）');
      assert.deepEqual(all(app.db, 'SELECT cost_usd, status FROM sim_usage'), [{ cost_usd: 0.5, status: 'reserved' }]);
    } finally { other.close(); await app.close(); }
  });
  // busy 以外の失敗（トリガーの失敗）は、待たずに 1 回で失敗し、未精算の印が立つ
  const db = openDb(':memory:');
  const real = new Budget(db, AI, undefined, { settleRetry: { maxMs: 60_000, intervalMs: 1000 } });
  const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
  db.exec("CREATE TRIGGER boom BEFORE UPDATE ON usage BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const t0 = Date.now();
  assert.throws(() => real.settle(id, { costUsd: 0.4, status: 'ok' }), /boom/);
  assert.ok(Date.now() - t0 < 1000, '再試行しない');
  assert.equal(real.unsettled, true);
  assert.throws(() => real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.01 }), (e) => e.code === 'budget_unsettled' && /有料の AI 生成/.test(e.message));
});

test('AI 解釈（/api/generate）の精算の失敗: 未精算の印が立ち、応答に SQLite の文が出ない。次の呼び出しは budget_unsettled で拒否される', async () => {
  await withFile(async (file) => {
    const other = new DatabaseSync(file);
    const provider = { name: 'fake-ai', model: 'm', billable: true, worstCaseUsd: () => 0.5, generate: async () => { other.exec('BEGIN IMMEDIATE'); return { reply: 'ok', spec: null, usage: { inputTokens: 10, outputTokens: 10 } }; } };
    const app = await startTestApp({ dbFile: file, provider, settleRetry: { maxMs: 40, intervalMs: 10 } });
    try {
      const r = await app.call('POST', '/api/generate', { prompt: '鉢カバー' });
      assert.deepEqual([r.status, r.data.error.code], [503, 'settle_failed']);
      assert.doesNotMatch(JSON.stringify(r.data), RAW_SQLITE);
      assert.equal(app.budget.unsettled, true);
      other.exec('ROLLBACK');
      const again = await app.call('POST', '/api/generate', { prompt: '鉢カバー' });
      assert.deepEqual([again.status, again.data.error.code], [402, 'budget_unsettled']);
      assert.match(again.data.error.message, /有料の AI 生成を止めています/);
      assert.equal(all(app.db, 'SELECT status FROM usage').length, 1, '予約は増えない');
    } finally { other.close(); await app.close(); }
  });
});

test('報告された実費が読めない（P2-1）: 報告なしは予約額・推定で止めない。報告が不正（"9.9"・NaN・負・Infinity）は予約額・推定で記録し、帳簿を止める（invalid_cost。超過の記録なし）。文言は「超過」と言わない', async () => {
  for (const [label, actual, invalid] of [['未報告', undefined, false], ['null', null, false], ['文字列', '9.9', true], ['NaN', NaN, true], ['負', -1, true], ['Infinity', Infinity, true], ['1e308 は有限の数', 1e308, false]]) {
    const app = await startTestApp({ genProviders: [fakeSim({ costUsd: 0.5, actual })] });
    try {
      const r = await run(app, 1);
      assert.equal(r.status, 201, label);
      if (label === '1e308 は有限の数') { // 読める数の報告は、そのまま記録する（超過として止まる）
        assert.deepEqual([r.data.job.costEstimated, app.simBudget.halted()?.reason], [false, 'overrun'], label);
        continue;
      }
      assert.deepEqual([r.data.job.costUsd, r.data.job.costEstimated], [0.5, true], `${label}: 予約額・推定の印（画面・API でも推定）`);
      assert.deepEqual(all(app.db, 'SELECT cost_usd, estimated, status FROM sim_usage'), [{ cost_usd: 0.5, estimated: 1, status: 'ok' }], label);
      assert.equal(app.simBudget.halted()?.reason ?? null, invalid ? 'invalid_cost' : null, label);
      assert.equal(app.budget.halted(), null, `${label}: 実の帳簿は止まらない`);
      assert.deepEqual(counts(app.db), { overruns: 0, halts: invalid ? 1 : 0 }, label);
      if (invalid) {
        const q = await app.call('POST', '/api/gen/quotes', { prompt: '犬', providerId: 'fake-sim' });
        assert.deepEqual([q.status, q.data.error.code], [402, 'budget_halted'], label);
        assert.match(q.data.error.message, /模擬の費用を読めなかった/, label);
        assert.doesNotMatch(q.data.error.message, /超過|超えた|実費/, `${label}: 不正な報告のとき「超過した」と言わない`);
      }
    } finally { await app.close(); }
  }
  // 超過のときの文言は「模擬の費用（報告された額）」（実費とは言わない）。実の帳簿は従来どおり「実費」
  const app = await startTestApp({ genProviders: [fakeSim({ costUsd: 0.5, actual: 0.9 })] });
  try {
    await run(app, 1);
    const q = await app.call('POST', '/api/gen/quotes', { prompt: '犬', providerId: 'fake-sim' });
    assert.match(q.data.error.message, /模擬の費用（報告された額）が予約額を超えた/);
    assert.doesNotMatch(q.data.error.message, /実費/);
  } finally { await app.close(); }
  const { real } = pair();
  real.settle(real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 }), { costUsd: 0.6, status: 'ok' });
  assert.throws(() => real.check(0), (e) => e.code === 'budget_halted' && /実費が予約額を超えた/.test(e.message));
});

test('停止の理由の列: reason は overrun / invalid_cost だけ、overrun のときだけ overrun_id がある（移行 11 の制約）', () => {
  const { db } = pair();
  const at = '2026-12-18T00:00:00.000Z';
  assert.throws(() => db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('usage', NULL, 'overrun', ?)").run(at), /constraint/i);
  assert.throws(() => db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('usage', NULL, 'other', ?)").run(at), /constraint/i);
  assert.doesNotThrow(() => db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('usage', NULL, 'invalid_cost', ?)").run(at));
});

test('再精算: 精算済みの行へ、同じ値なら何もしない・違う値なら 500 ledger_invalid で拒否（書き換えない・未精算の印は立てない）', () => {
  const { db, real } = pair();
  const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
  real.settle(id, { inputTokens: 3, outputTokens: 4, costUsd: 0.4, status: 'ok' });
  const before = JSON.stringify(all(db, 'SELECT * FROM usage'));
  real.settle(id, { inputTokens: 3, outputTokens: 4, costUsd: 0.4, status: 'ok' });
  assert.equal(JSON.stringify(all(db, 'SELECT * FROM usage')), before);
  for (const other of [{ costUsd: 0.9 }, { status: 'error' }, { inputTokens: 9 }, { estimated: true }]) {
    assert.throws(() => real.settle(id, { inputTokens: 3, outputTokens: 4, costUsd: 0.4, status: 'ok', ...other }), (e) => e.status === 500 && e.code === 'ledger_invalid', JSON.stringify(other));
  }
  assert.equal(JSON.stringify(all(db, 'SELECT * FROM usage')), before, '書き換えない');
  assert.deepEqual([real.unsettled, real.halted(), counts(db)], [false, null, { overruns: 0, halts: 0 }]);
});

test('停止の印が読めない（ledger_halts が無い）: reserve も見積もりも例外になり、通さない（fail closed）', async () => {
  const { db, real } = pair();
  db.exec('DROP TABLE ledger_halts');
  assert.throws(() => real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.1 }), /ledger_halts/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 0);
  const app = await startTestApp({ genProviders: [fakeSim()] });
  try {
    app.db.exec('DROP TABLE ledger_halts');
    const q = await app.call('POST', '/api/gen/quotes', { prompt: '猫', providerId: 'fake-sim' });
    assert.ok(q.status >= 500, `見積もりは通らない（${q.status}）`);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM gen_quotes').get().n, 0);
  } finally { await app.close(); }
});

test('budgetView: 実の帳簿が停止すると halted: true（模擬は simulatedHalted。互いに出ない）。API の応答にも出る', async () => {
  const app = await startTestApp({ genProviders: [fakeSim()] });
  try {
    assert.deepEqual([app.jobs.budgetView().halted, app.jobs.budgetView().simulatedHalted], [undefined, undefined]);
    app.budget.settle(app.budget.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 }), { costUsd: 0.6, status: 'ok' });
    const view = app.jobs.budgetView();
    assert.deepEqual([view.halted, view.simulatedHalted], [true, undefined]);
    assert.equal((await app.call('GET', '/api/gen/providers')).data.budget.halted, true);
  } finally { await app.close(); }
});

test('精算に失敗したジョブの費用（P2-A）: 予約額と有効な報告額の大きいほう。報告額が予約額を超えたら報告された額・痕跡の note。それ以外（以下・報告なし・不正）は予約額・推定。応答に内部の文が出ない', async () => {
  const cases = [
    ['報告額が予約額を超える', { actual: 0.9 }, { cost_usd: 0.9, cost_estimated: 0, trace: true }],
    ['報告額が予約額以下', { actual: 0.3 }, { cost_usd: 0.5, cost_estimated: 1, trace: false }],
    ['報告額が予約額と同額', { actual: 0.5 }, { cost_usd: 0.5, cost_estimated: 1, trace: false }],
    ['報告なし', {}, { cost_usd: 0.5, cost_estimated: 1, trace: false }],
    ['報告が不正（文字列）', { actual: '9.9' }, { cost_usd: 0.5, cost_estimated: 1, trace: false }],
  ];
  for (const [label, opts, want] of cases) {
    await withFile(async (file) => {
      let held;
      const p = fakeSim({ costUsd: 0.5, ...opts, before: async () => { held = await holdLock(file, 600); } }); // 精算の再試行（400ms）より長く、閉じる書き込みの再試行（さらに 400ms）の中で放す
      const app = await startTestApp({ dbFile: file, genProviders: [p], settleRetry: { maxMs: 400, intervalMs: 10 } });
      try {
        const r = await run(app, 1);
        assert.deepEqual([r.status, r.data.error.code], [503, 'settle_failed'], label);
        assert.doesNotMatch(JSON.stringify(r.data), RAW_SQLITE, label);
        assert.match(r.data.error.message, /帳簿の行は、予約した最大額のまま残っています.*ジョブには、分かっている額を記録しました.*費用の記録は確定していません/, label);
        assert.doesNotMatch(r.data.error.message, /最大額のまま記録されています/, label);
        await held.exited;
        const job = app.db.prepare('SELECT status, cost_usd, cost_estimated, note, error_code, error_message FROM gen_jobs').get();
        assert.deepEqual([job.status, job.cost_usd, job.cost_estimated, job.error_code], ['failed', want.cost_usd, want.cost_estimated, 'settle_failed'], label);
        assert.equal(job.note !== null, want.trace, `${label}: 痕跡`);
        if (want.trace) assert.doesNotMatch(job.note, RAW_SQLITE);
        assert.doesNotMatch(job.error_message, RAW_SQLITE, label);
        assert.deepEqual(all(app.db, 'SELECT cost_usd, status FROM sim_usage'), [{ cost_usd: 0.5, status: 'reserved' }], `${label}: 帳簿の行は予約額のまま`);
      } finally { await app.close(); }
    });
  }
});

test('無料のジョブの帳簿への記録が失敗しても、精算失敗の扱い（settle_failed・有料の文言・未精算の印）には入らない', async () => {
  const p = {
    calls: 0,
    descriptor: defineProvider({ id: 'fake-free', tier: 'creative', label: '無料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: false, costUsd: 0, available: true, mock: true, sendsDataOut: false }),
    async generate() { p.calls += 1; return { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'free-1' }; },
  };
  const app = await startTestApp({ genProviders: [p] });
  try {
    app.db.exec("CREATE TRIGGER boom BEFORE INSERT ON usage BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫', providerId: 'fake-free', idempotencyKey: key(1) });
    // 変更前（f1708e4）と同じ: 例外はそのまま上がり（500 internal）、ジョブの行は閉じない（再試行・有料の文言・精算失敗の 503 を使わない）
    assert.deepEqual([r.status, r.data.error.code], [500, 'internal']);
    assert.deepEqual(all(app.db, 'SELECT status, error_code FROM gen_jobs'), [{ status: 'running', error_code: null }]);
    assert.doesNotMatch(JSON.stringify(r.data), /有料の AI 生成|確定できませんでした/);
    assert.equal(app.budget.unsettled, false);
    assert.equal(app.simBudget.unsettled, false);
  } finally { await app.close(); }
});

test('精算の UPDATE にモデル名も含まれる: 停止の印の書き込みが失敗すれば、モデル名も戻る（setModel の別書き込みに頼らない）', () => {
  const { db, real } = pair();
  const id = real.reserve({ provider: 'p', model: 'pending', worstCaseUsd: 0.5 });
  db.exec("CREATE TRIGGER boom BEFORE INSERT ON ledger_halts BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => real.settle(id, { costUsd: 0.9, status: 'ok', model: 'm-real' }), /boom/);
  assert.deepEqual(all(db, 'SELECT model, status FROM usage'), [{ model: 'pending', status: 'reserved' }]);
  db.exec('DROP TRIGGER boom');
  real.settle(id, { costUsd: 0.9, status: 'ok', model: 'm-real' });
  assert.deepEqual(all(db, 'SELECT model, cost_usd, status FROM usage'), [{ model: 'm-real', cost_usd: 0.9, status: 'ok' }]);
});

test('停止の印の書き込みは ON CONFLICT(ledger) DO NOTHING: 一意制約だけを無視し、CHECK 違反は例外になる（INSERT OR IGNORE を使わない）', () => {
  const src = readFileSync(new URL('../server/budget.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /INSERT OR IGNORE INTO ledger_halts/);
  assert.equal((src.match(/INSERT INTO ledger_halts[^`"]*ON CONFLICT\(ledger\) DO NOTHING/g) ?? []).length, 3); // 超過・不正な実費・起動時の照合（未精算の予約）
  const { db, real } = pair();
  const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
  real.settle(id, { costUsd: 0.9, status: 'ok' });
  const insert = (reason) => db.prepare('INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES (?, NULL, ?, ?) ON CONFLICT(ledger) DO NOTHING').run('usage', reason, 'x');
  assert.doesNotThrow(() => insert('invalid_cost'), '同じ帳簿の 2 つ目は無視');
  assert.throws(() => insert('bogus'), /CHECK|constraint/i, 'CHECK 違反は無視されない');
  assert.equal(counts(db).halts, 1);
});

test('Budget.settle の ROLLBACK の保護: ROLLBACK 自体が失敗しても、元の例外が出る', () => {
  const db = openDb(':memory:');
  const wrapped = { prepare: (sql) => db.prepare(sql), exec: (sql) => { if (sql === 'ROLLBACK') throw new Error('rollback-failed'); return db.exec(sql); } };
  const real = new Budget(wrapped, AI);
  const id = real.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 }); // 予約の ROLLBACK 経路は通らない
  db.exec("CREATE TRIGGER boom BEFORE UPDATE ON usage BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => real.settle(id, { costUsd: 0.4, status: 'ok' }), /boom/);
  assert.equal(real.unsettled, true);
  db.exec('ROLLBACK');
});

test('画面（web/js/main.js）の AI_STOP と NEXT_STEP に budget_unsettled と budget_halted がある', () => {
  const src = readFileSync(new URL('../web/js/main.js', import.meta.url), 'utf8');
  for (const name of ['NEXT_STEP', 'AI_STOP']) {
    const m = src.match(new RegExp(`const ${name} = \\{([\\s\\S]*?)\\n\\};`));
    assert.ok(m, `${name} が読める`);
    for (const code of ['budget_unsettled', 'budget_halted']) assert.match(m[1], new RegExp(`^  ${code}:`, 'm'), `${name}.${code}`);
  }
});
