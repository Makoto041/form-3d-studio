// 未精算の予約の残骸（FORM-PREAPI-D-UNSETTLED-01）: 精算できないままプロセスが終わると、帳簿の行は reserved（予約額）のまま残る。
// 起動時（Budget を作るとき）に帳簿ごとに残骸を照合し、永続的な停止の印（reason 'unsettled_reservation'）を書く。書けない・読めないときは未精算の印で拒否し、
// check は残骸の行そのものの観測でも拒否する。生存中の予約（このプロセスの印 holder を持つ行）では止めない。実と模擬は互いに止めない。
// 異常終了は、別の子プロセスが予約して終了することで作る（隔離した一時 DB）。鍵・実 API・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { startTestApp, runPaid } from './helpers.js';
import { openDb, SCHEMA_VERSION } from '../server/db.js';
import { Budget, LEDGER_TABLES } from '../server/budget.js';
import { asSimulatedProvider } from '../server/gen/mock.js';
import { defineProvider } from '../shared/gen/providers.js';
import { toGlb } from '../shared/geometry/export.js';
import { blobMesh } from '../server/gen/mock.js';

const AI = { monthlyBudgetUsd: 20, dailyRequestLimit: 100 };
const SIMAI = { monthlyBudgetUsd: 2, dailyRequestLimit: 10 };
const key = (n) => `uns-key-${String(n).padStart(4, '0')}`;
const all = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }));
const halts = (db) => all(db, 'SELECT ledger, overrun_id, reason FROM ledger_halts ORDER BY ledger');
const real = (db, now) => new Budget(db, AI, now);
const sim = (db, now) => new Budget(db, SIMAI, now, { table: LEDGER_TABLES.simulated });
const INTERNAL = /unsettled_reservation|holder|reserved|SQLITE|sqlite/;

const withFile = async (fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-unsettled-'));
  try { await fn(path.join(dir, 'db.sqlite')); } finally { rmSync(dir, { recursive: true, force: true }); }
};

const DB_URL = new URL('../server/db.js', import.meta.url).href;
const BUDGET_URL = new URL('../server/budget.js', import.meta.url).href;
/**
 * 別のプロセス（別の接続）が、帳簿 table に 0.5 の予約を取る。
 * mode 'crash': 予約したら精算せずに異常終了する（終了まで待って予約の ID を返す）。
 * mode 'hold': 予約を持ったまま生き続ける（ID を返す。settle() で精算して終了させる）。
 */
function other(file, table, mode) {
  const code = `
    import { openDb } from ${JSON.stringify(DB_URL)};
    import { Budget } from ${JSON.stringify(BUDGET_URL)};
    const [file, table, mode] = process.argv.slice(1);
    const db = openDb(file);
    const b = new Budget(db, { monthlyBudgetUsd: 20, dailyRequestLimit: 100 }, undefined, { table });
    const id = b.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
    process.stdout.write(JSON.stringify({ id }) + '\\n');
    if (mode === 'crash') process.exit(1);
    setTimeout(() => process.exit(2), 20000); // 試験が途中で落ちても残らない（安全網）
    process.stdin.once('data', () => { b.settle(id, { costUsd: 0.2, status: 'ok' }); db.close(); process.exit(0); });`;
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, file, table, mode], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); }); // 子の異常は、失敗の文に含める（試験の出力を汚さない）
  children.add(child);
  child.on('exit', () => children.delete(child));
  const exited = new Promise((resolve) => child.on('exit', resolve));
  return new Promise((resolve, reject) => {
    let got = false;
    let buffered = '';
    // 出力が来る前に子が終わった（起動の失敗・例外）ら、待たずに失敗させる。'close' は標準出力を読み切ったあとなので、終了の直前に書かれた出力を取りこぼさない。
    child.on('error', reject);
    child.on('close', (status, signal) => { if (!got) reject(new Error(`子プロセスが出力の前に終了した（status=${status}, signal=${signal}, 出力=${JSON.stringify(buffered)}, stderr=${JSON.stringify(stderr.slice(0, 300))}）`)); });
    child.stdout.on('data', (chunk) => {
      if (got) return;
      buffered += String(chunk);
      if (!buffered.includes('\n')) return;
      got = true;
      let id;
      try { ({ id } = JSON.parse(buffered)); } catch (error) { reject(error); return; }
      if (mode === 'crash') exited.then((status) => resolve({ id, status }));
      else resolve({ id, settle: async () => { child.stdin.write('go\n'); return exited; } });
    });
  });
}
const crash = (file, table) => other(file, table, 'crash');
const children = new Set();
test.afterEach(() => { for (const child of children) child.kill('SIGKILL'); }); // 失敗した試験の子（予約を持ったまま待つもの）を残さない

/** 模擬の有料方式の偽物（呼ばれた回数を数える。通信しない）。 */
function fakeSim() {
  const p = {
    calls: 0,
    descriptor: defineProvider({ id: 'fake-sim', tier: 'ultra', label: '模擬の有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, mock: true, sendsDataOut: false }),
    async generate() { p.calls += 1; return { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-sim-1' }; },
  };
  return asSimulatedProvider(p);
}
/** 課金される設計の AI の偽物（/api/generate。通信しない）。 */
function fakeAi() {
  const p = { calls: 0, name: 'fake-ai', model: 'm', billable: true, worstCaseUsd: () => 0.5, generate: async () => { p.calls += 1; return { reply: 'ok', spec: null, usage: { inputTokens: 1, outputTokens: 1 } }; } };
  return p;
}

test('異常終了（実の帳簿）: 残った予約で再起動後の有料の見積もり・開始・設計の AI が budget_halted で拒否され、模擬・無料・設計の AI のモックは止まらない', async () => {
  await withFile(async (file) => {
    const { id, status } = await crash(file, LEDGER_TABLES.real);
    assert.equal(status, 1, '子は精算せずに終了した');
    const ai = fakeAi();
    const app = await startTestApp({ dbFile: file, provider: ai, genProviders: [fakeSim()] });
    try {
      assert.deepEqual(halts(app.db), [{ ledger: 'usage', overrun_id: null, reason: 'unsettled_reservation' }]);
      assert.deepEqual(all(app.db, 'SELECT id, cost_usd, status, estimated FROM usage'), [{ id, cost_usd: 0.5, status: 'reserved', estimated: 1 }], '残骸は予約額・推定のまま（過小に書かない・真の実費と断定しない）');
      assert.equal(app.budget.status().spentUsd, 0.5, '残骸は支出に数えたまま');
      assert.throws(() => app.budget.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.01 }), (e) => e.status === 402 && e.code === 'budget_halted' && !INTERNAL.test(e.message) && /有料の AI 生成を停止/.test(e.message));
      const g = await app.call('POST', '/api/generate', { prompt: '鉢カバー' });
      assert.deepEqual([g.status, g.data.error.code, ai.calls], [402, 'budget_halted', 0], '課金される設計の AI も呼ばない');
      assert.doesNotMatch(JSON.stringify(g.data), INTERNAL);
      assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 1, '予約は増えない');
      // 模擬の帳簿は止まらない（実と模擬は独立）
      assert.equal(app.simBudget.halted(), null);
      const r = await runPaid(app, { prompt: '猫', providerId: 'fake-sim', idempotencyKey: key(1) });
      assert.deepEqual([r.status, r.data.job.status], [201, 'succeeded']);
      // 無料のジョブ（予約しない経路）は止まらない
      const free = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(2) });
      assert.equal(free.status, 201);
      assert.equal(app.budget.unsettled, false, '停止の印が書けたので、未精算の印は立てない');
    } finally { await app.close(); }
    // 設計の AI のモック（課金されない・予約しない）は、実の帳簿が止まっていても動く
    const mockApp = await startTestApp({ dbFile: file });
    try {
      assert.equal((await mockApp.call('POST', '/api/generate', { prompt: '鉢カバー' })).status, 200);
    } finally { await mockApp.close(); }
  });
});

test('異常終了（模擬の帳簿）: 模擬の見積もり・開始が budget_halted で拒否され、呼び出し・予約・見積もり・ジョブが増えない。実の帳簿は止まらない', async () => {
  await withFile(async (file) => {
    await crash(file, LEDGER_TABLES.simulated);
    const p = fakeSim();
    const ai = fakeAi();
    const app = await startTestApp({ dbFile: file, provider: ai, genProviders: [p] });
    try {
      assert.deepEqual(halts(app.db), [{ ledger: 'sim_usage', overrun_id: null, reason: 'unsettled_reservation' }]);
      const q = await app.call('POST', '/api/gen/quotes', { prompt: '犬', providerId: 'fake-sim' });
      assert.deepEqual([q.status, q.data.error.code], [402, 'budget_halted']);
      assert.match(q.data.error.message, /模擬の有料方式を停止/);
      assert.doesNotMatch(q.data.error.message, INTERNAL);
      const r = await runPaid(app, { prompt: '犬', providerId: 'fake-sim', idempotencyKey: key(1) });
      assert.deepEqual([r.status, r.data.error.code], [402, 'budget_halted']);
      assert.deepEqual([p.calls, app.db.prepare('SELECT COUNT(*) AS n FROM sim_usage').get().n, app.db.prepare('SELECT COUNT(*) AS n FROM gen_quotes').get().n, app.db.prepare('SELECT COUNT(*) AS n FROM gen_jobs').get().n], [0, 1, 0, 0]);
      assert.equal((await app.call('GET', '/api/gen/providers')).data.budget.simulatedHalted, true);
      // 実の帳簿（課金される設計の AI）は止まらない
      assert.equal(app.budget.halted(), null);
      assert.equal((await app.call('POST', '/api/generate', { prompt: '鉢カバー' })).status, 200);
      assert.equal(ai.calls, 1);
    } finally { await app.close(); }
  });
});

test('持続: 停止は月が変わっても、もう一度再起動しても残る（自動では解除されない）。停止の行は 1 つのまま', async () => {
  await withFile(async (file) => {
    await crash(file, LEDGER_TABLES.real);
    let now = new Date('2026-12-30T10:00:00Z');
    for (const at of ['2026-12-30T10:00:00Z', '2027-01-02T10:00:00Z', '2027-03-01T00:00:00Z']) {
      now = new Date(at);
      const db = openDb(file);
      try {
        const b = real(db, () => now);
        assert.equal(b.halted()?.reason, 'unsettled_reservation', at);
        assert.throws(() => b.check(0), (e) => e.code === 'budget_halted', at);
        assert.equal(halts(db).length, 1, at);
        assert.deepEqual(all(db, 'SELECT cost_usd, status FROM usage'), [{ cost_usd: 0.5, status: 'reserved' }], at);
      } finally { db.close(); }
    }
    // 子プロセス（新しいプロセス = 新しい持ち主の印）からも拒否される
    const db = openDb(file);
    try { assert.ok(real(db).halted()); } finally { db.close(); }
  });
});

test('停止の印の書き込みが失敗: 未精算の印で拒否し、再起動後（印は消える）も残骸の行の観測で拒否する', async () => {
  await withFile(async (file) => {
    await crash(file, LEDGER_TABLES.real);
    const db = openDb(file);
    try {
      db.exec("CREATE TRIGGER boom BEFORE INSERT ON ledger_halts BEGIN SELECT RAISE(ABORT, 'boom'); END");
      const b = real(db);
      assert.deepEqual([b.unsettled, b.halted()], [true, null]);
      assert.throws(() => b.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.01 }), (e) => e.status === 402 && e.code === 'budget_unsettled');
      assert.throws(() => b.check(0), (e) => e.code === 'budget_unsettled');
      assert.equal(sim(db).unsettled, false, '模擬の帳簿は止まらない（残骸は実の帳簿だけ）');
      assert.doesNotThrow(() => sim(db).check(0));
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 1);
    } finally { db.close(); }
  });
});

test('観測だけでも拒否: 停止の印も未精算の印も無いまま、生存中と区別できない予約が見えたら budget_unsettled（起動後に別のプロセスが予約した場合）。精算されれば観測は消える', async () => {
  await withFile(async (file) => {
    const db = openDb(file);
    try {
      const b = real(db); // 先に起動（照合の時点では残骸なし）
      const s = sim(db);
      assert.deepEqual([b.unsettled, b.halted()], [false, null]);
      const held = await other(file, LEDGER_TABLES.real, 'hold'); // 起動後に、別のプロセスが予約を持つ（単一の実行主体の契約の外）
      assert.deepEqual([b.unsettled, b.halted()], [false, null], '印は無い');
      assert.throws(() => b.check(0), (e) => e.status === 402 && e.code === 'budget_unsettled');
      assert.throws(() => b.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.01 }), (e) => e.code === 'budget_unsettled');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 1, '予約は増えない');
      assert.doesNotThrow(() => s.check(0), '模擬の帳簿は止まらない');
      assert.equal(await held.settle(), 0);
      assert.doesNotThrow(() => b.check(0), '別のプロセスの予約が精算されれば、観測の根拠は消える（停止の行は無い）');
      assert.deepEqual(halts(db), []);
    } finally { db.close(); }
  });
});

test('競合: 別のプロセスが生きた予約を持っている間に起動すると、残骸と区別できないので永続的に停止する（単一の実行主体の契約。精算されても解除しない）', async () => {
  await withFile(async (file) => {
    const held = await other(file, LEDGER_TABLES.simulated, 'hold');
    const db = openDb(file);
    try {
      const s = sim(db);
      assert.equal(s.halted()?.reason, 'unsettled_reservation');
      assert.equal(real(db).halted(), null, '実の帳簿は止まらない');
      assert.equal(await held.settle(), 0);
      assert.deepEqual(all(db, 'SELECT cost_usd, status FROM sim_usage'), [{ cost_usd: 0.2, status: 'ok' }], '持ち主のプロセスは自分の予約を精算できる');
      assert.throws(() => s.check(0), (e) => e.code === 'budget_halted', '停止は精算されても自動では解除しない');
    } finally { db.close(); }
  });
});

test('競合: 起動時に別の接続が書き込みの権利を持っていて停止の印を書けないときは、未精算の印で拒否する（待ちは上限つき）', async () => {
  await withFile(async (file) => {
    await crash(file, LEDGER_TABLES.real);
    const db = openDb(file);
    const lock = new DatabaseSync(file);
    try {
      lock.exec('BEGIN IMMEDIATE');
      const b = new Budget(db, AI, undefined, { settleRetry: { maxMs: 50, intervalMs: 10 } });
      lock.exec('ROLLBACK');
      assert.deepEqual([b.unsettled, b.halted()], [true, null]);
      assert.throws(() => b.check(0), (e) => e.code === 'budget_unsettled');
      // 次の起動（権利が空いている）では、停止の印が書かれる
      assert.equal(real(db).halted()?.reason, 'unsettled_reservation');
    } finally { lock.close(); db.close(); }
  });
});

test('DB が読めない・状態が不明: 起動時の照合が読めなければ未精算の印で拒否する。読めないままなら check も通さない（例外）', () => {
  const db = openDb(':memory:');
  let fail = 1;
  const flaky = { prepare: (sql) => { if (fail > 0 && /status = 'reserved'/.test(sql)) { fail -= 1; throw new Error('disk I/O error'); } return db.prepare(sql); }, exec: (sql) => db.exec(sql) };
  const b = new Budget(flaky, AI);
  assert.equal(b.unsettled, true);
  assert.throws(() => b.check(0), (e) => e.status === 402 && e.code === 'budget_unsettled');
  const dead = { prepare: () => { throw new Error('disk I/O error'); }, exec: () => { throw new Error('disk I/O error'); } };
  const d = new Budget(dead, AI);
  assert.equal(d.unsettled, true);
  assert.throws(() => d.check(0), (e) => e.code === 'budget_unsettled');
  assert.throws(() => d.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.01 }), /disk I\/O error/, '予約は書き込みを始められずに失敗する（通らない）');
});

test('再精算: 残骸の行を、あとから（別のプロセスから）精算しようとしても書き換えない（予約額のまま・過小に記録しない）。停止は残る', async () => {
  await withFile(async (file) => {
    const { id } = await crash(file, LEDGER_TABLES.real);
    const db = openDb(file);
    try {
      const b = real(db);
      const before = JSON.stringify(all(db, 'SELECT * FROM usage'));
      for (const entry of [{ costUsd: 0.1, status: 'ok' }, { costUsd: 0.9, status: 'ok' }, { costUsd: 0.5, estimated: true, status: 'ok' }]) {
        assert.throws(() => b.settle(id, entry), (e) => e.status === 500 && e.code === 'ledger_invalid', JSON.stringify(entry));
      }
      assert.equal(JSON.stringify(all(db, 'SELECT * FROM usage')), before);
      assert.deepEqual(all(db, 'SELECT COUNT(*) AS n FROM ledger_overruns'), [{ n: 0 }]);
      assert.equal(b.status().spentUsd, 0.5);
      assert.throws(() => b.check(0), (e) => e.code === 'budget_unsettled' || e.code === 'budget_halted');
      assert.equal(b.halted()?.reason, 'unsettled_reservation');
    } finally { db.close(); }
  });
});

test('生存中の予約では止めない: 同じプロセスの予約（別の接続・別の Budget を含む）は起動時の照合でも check でも残骸と数えない', async () => {
  await withFile(async (file) => {
    const a = openDb(file);
    const c = openDb(file);
    try {
      const ra = real(a);
      const id = ra.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
      assert.doesNotThrow(() => ra.check(0.5));
      const rc = real(c); // 同じプロセスの別の接続で「起動」しても止めない
      assert.deepEqual([rc.unsettled, rc.halted()], [false, null]);
      assert.doesNotThrow(() => rc.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 }));
      ra.settle(id, { costUsd: 0.3, status: 'ok' });
      assert.deepEqual(halts(a), []);
    } finally { a.close(); c.close(); }
  });
});

/** 版 11 の形を作る（holder 列を消し、ledger_halts を旧い CHECK で作り直して、user_version を 11 に戻す）。ledger_overruns（版 11 で追加）はそのまま。 */
function makeV11(db) {
  db.exec(`ALTER TABLE gen_jobs DROP COLUMN ledger; ALTER TABLE usage DROP COLUMN holder; ALTER TABLE sim_usage DROP COLUMN holder; DROP TABLE ledger_halts;
    CREATE TABLE ledger_halts (ledger TEXT PRIMARY KEY CHECK (ledger IN ('usage', 'sim_usage')), overrun_id INTEGER REFERENCES ledger_overruns(id),
      reason TEXT NOT NULL CHECK (reason IN ('overrun', 'invalid_cost')), at TEXT NOT NULL, CHECK ((reason = 'overrun') = (overrun_id IS NOT NULL)));
    PRAGMA user_version = ${SCHEMA_VERSION - 2};`);
}
const columns = (db, table) => all(db, `PRAGMA table_info(${table})`).map((c) => c.name);

test('移行: 版 11 の DB（holder 列・新しい理由なし）を上げても、既存の行・停止の行は保たれる。reserved が残っていた旧 DB の帳簿は停止になる', async () => {
  await withFile(async (file) => {
    const db = openDb(file);
    makeV11(db);
    const ins = (table, cost, status) => db.prepare(`INSERT INTO ${table} (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES ('2026-12-01T00:00:00.000Z', 'p', 'm', 1, 2, ?, 1, ?)`).run(cost, status);
    ins('usage', 0.3, 'ok');
    ins('usage', 0.5, 'reserved'); // 旧版のプロセスが残した予約
    ins('sim_usage', 0.4, 'ok');
    db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('sim_usage', NULL, 'invalid_cost', '2026-12-02T00:00:00.000Z')").run();
    const COLS = 'SELECT id, at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status FROM';
    const before = JSON.stringify([all(db, `${COLS} usage`), all(db, `${COLS} sim_usage`)]);
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const re = openDb(file);
      try {
        assert.equal(re.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
        assert.equal(JSON.stringify([all(re, `${COLS} usage`), all(re, `${COLS} sim_usage`)]), before, '既存の行は変わらない');
        if (i === 0) assert.deepEqual(halts(re), [{ ledger: 'sim_usage', overrun_id: null, reason: 'invalid_cost' }], '移行だけでは停止の行を足さない（既存の停止は保つ）');
        assert.equal(real(re).halted()?.reason, 'unsettled_reservation', '旧版の reserved は残骸として停止');
        const s = sim(re);
        assert.equal(s.halted()?.reason, 'invalid_cost', '既存の停止の理由は変わらない');
        assert.deepEqual(halts(re), [{ ledger: 'sim_usage', overrun_id: null, reason: 'invalid_cost' }, { ledger: 'usage', overrun_id: null, reason: 'unsettled_reservation' }]);
        // 新しい CHECK: 新しい理由は overrun_id なしでだけ書ける。知らない理由は拒否
        assert.throws(() => re.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('usage', NULL, 'bogus', 'x') ON CONFLICT(ledger) DO NOTHING").run(), /constraint/i);
      } finally { re.close(); }
    }
  });
});

test('reason の制約（移行 12）: unsettled_reservation は overrun_id なしでだけ書ける', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO ledger_overruns (ledger, usage_id, provider, reserved_usd, actual_usd, at) VALUES ('usage', 1, 'p', 0.1, 0.2, 'x')").run();
  assert.throws(() => db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('usage', 1, 'unsettled_reservation', 'x')").run(), /constraint/i);
  assert.doesNotThrow(() => db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('usage', NULL, 'unsettled_reservation', 'x')").run());
});

test('移行 12（overrun の停止がある旧 DB）: 停止の行と overrun_id が保たれ、外部キーは壊れず（foreign_key_check が空）、新しい CHECK が入る', async () => {
  await withFile(async (file) => {
    const db = openDb(file);
    makeV11(db);
    db.prepare("INSERT INTO ledger_overruns (ledger, usage_id, ref, provider, reserved_usd, actual_usd, at) VALUES ('usage', 7, 'job-1', 'p', 0.5, 0.9, '2026-12-01T00:00:00.000Z')").run();
    db.prepare("INSERT INTO ledger_overruns (ledger, usage_id, ref, provider, reserved_usd, actual_usd, at) VALUES ('sim_usage', 3, 'job-2', 'p', 0.1, 0.2, '2026-12-01T00:00:01.000Z')").run();
    db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('usage', 2, 'overrun', '2026-12-02T00:00:00.000Z')").run(); // 帳簿と別の行を指す（値がそのまま保たれることを見るため）
    const COLS = 'SELECT ledger, overrun_id, reason, at FROM ledger_halts ORDER BY ledger';
    const overrunsBefore = JSON.stringify(all(db, 'SELECT * FROM ledger_overruns ORDER BY id'));
    const before = JSON.stringify(all(db, COLS));
    assert.deepEqual(all(db, COLS), [{ ledger: 'usage', overrun_id: 2, reason: 'overrun', at: '2026-12-02T00:00:00.000Z' }]);
    db.close();
    const re = openDb(file);
    try {
      assert.equal(re.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(JSON.stringify(all(re, COLS)), before, '停止の行（overrun_id・reason・at）はそのまま');
      assert.equal(JSON.stringify(all(re, 'SELECT * FROM ledger_overruns ORDER BY id')), overrunsBefore, '超過の記録も変わらない');
      assert.deepEqual(all(re, 'PRAGMA foreign_key_check'), [], '外部キーの不整合がない');
      assert.deepEqual(all(re, 'PRAGMA foreign_key_list(ledger_halts)').map((f) => [f.table, f.from, f.to]), [['ledger_overruns', 'overrun_id', 'id']], '外部キーの定義が残る');
      assert.deepEqual(all(re, "SELECT name FROM sqlite_master WHERE name LIKE 'ledger_halts%'"), [{ name: 'ledger_halts' }], '作業用の表は残らない');
      // 外部キーは効いている（存在しない超過の記録は指せない）
      assert.throws(() => re.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('sim_usage', 999, 'overrun', 'x')").run(), /FOREIGN KEY|constraint/i);
      // 新しい CHECK: unsettled_reservation を overrun_id なしで受け付け、overrun_id つきと知らない理由は拒否する
      assert.throws(() => re.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('sim_usage', 1, 'unsettled_reservation', 'x')").run(), /constraint/i);
      assert.throws(() => re.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('sim_usage', NULL, 'bogus', 'x')").run(), /constraint/i);
      assert.doesNotThrow(() => re.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('sim_usage', NULL, 'unsettled_reservation', 'x')").run());
      assert.deepEqual(all(re, 'PRAGMA foreign_key_check'), []);
      // 旧い overrun の停止は、新しい Budget から見ても overrun のまま（理由・overrun_id を上書きしない）
      const b = real(re);
      assert.deepEqual([b.halted()?.reason, b.halted()?.overrunId], ['overrun', 2]);
    } finally { re.close(); }
  });
});

test('移行 12 が途中で失敗: 全体が戻る（版 11 のまま・holder 列なし・停止の行はそのまま）。原因を除けば、もう一度の起動で上がる', async () => {
  await withFile(async (file) => {
    const db = openDb(file);
    makeV11(db);
    db.prepare("INSERT INTO ledger_overruns (ledger, usage_id, provider, reserved_usd, actual_usd, at) VALUES ('usage', 1, 'p', 0.5, 0.9, '2026-12-01T00:00:00.000Z')").run();
    db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES ('usage', 1, 'overrun', '2026-12-02T00:00:00.000Z')").run();
    db.prepare("INSERT INTO usage (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES ('2026-12-01T00:00:00.000Z', 'p', 'm', 1, 2, 0.3, 1, 'ok')").run();
    // 移行 12 は holder 列を足した後、ledger_halts_v12 を作る。先に同名の表があると、その CREATE TABLE が失敗する（列の追加のあと・表の入れ替えの前）
    db.exec('CREATE TABLE ledger_halts_v12 (x INTEGER)');
    const snapshot = (d) => JSON.stringify([all(d, 'SELECT * FROM ledger_halts'), all(d, 'SELECT * FROM ledger_overruns'), all(d, 'SELECT * FROM usage'), all(d, 'SELECT * FROM sim_usage'), columns(d, 'usage'), columns(d, 'sim_usage'), all(d, 'SELECT name, sql FROM sqlite_master ORDER BY name')]);
    const before = snapshot(db);
    db.close();
    assert.throws(() => openDb(file), /ledger_halts_v12|already exists/i);
    const raw = new DatabaseSync(file);
    try {
      assert.equal(raw.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION - 2, '版は 11 のまま');
      assert.equal(columns(raw, 'usage').includes('holder'), false, 'usage に holder が残らない');
      assert.equal(columns(raw, 'sim_usage').includes('holder'), false, 'sim_usage に holder が残らない');
      assert.deepEqual(all(raw, 'SELECT ledger, overrun_id, reason FROM ledger_halts'), [{ ledger: 'usage', overrun_id: 1, reason: 'overrun' }], '停止の行はそのまま');
    } finally { raw.close(); }
    const check = new DatabaseSync(file);
    try {
      assert.equal(snapshot(check), before, '移行の前と同じ（表・列・行・定義）');
      assert.match(all(check, "SELECT sql FROM sqlite_master WHERE name = 'ledger_halts'")[0].sql, /reason IN \('overrun', 'invalid_cost'\)/, '旧い CHECK のまま');
      check.exec('DROP TABLE ledger_halts_v12'); // 原因を除く
    } finally { check.close(); }
    const re = openDb(file);
    try {
      assert.equal(re.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.ok(columns(re, 'usage').includes('holder'));
      assert.deepEqual(all(re, 'SELECT ledger, overrun_id, reason FROM ledger_halts'), [{ ledger: 'usage', overrun_id: 1, reason: 'overrun' }]);
      assert.deepEqual(all(re, 'PRAGMA foreign_key_check'), []);
    } finally { re.close(); }
  });
});

test('試験の補助（other）: 子が出力の前に終了したら、待ち続けずに失敗する（子は残らない）', async () => {
  await withFile(async (file) => {
    const started = Date.now();
    // 不正な帳簿の表名で、子は Budget の構築で例外を出して出力の前に終了する
    await assert.rejects(other(file, 'no_such_table', 'hold'), /出力の前に終了/);
    assert.ok(Date.now() - started < 10000, '子の安全網（20 秒）を待たずに失敗する');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(children.size, 0, '終了した子は追跡から外れる');
  });
});
