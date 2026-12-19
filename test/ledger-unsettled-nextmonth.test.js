// 前月の残骸 → 翌月に初めて起動（FORM-PREAPI-D 独立 QA の P2-2）: 未精算の予約（残骸）を数える照合は「当月の行だけ」ではなく、月をまたいで残る。
// 残骸を数える SQL に当月だけの条件を足すと、前月に残った予約が翌月の起動で見えなくなり、有料の予約・見積もりが通ってしまう。それを検出する。
// 前月の予約は、別の子プロセスが now を前月に固定して予約し、精算せずに異常終了して作る（隔離した一時 DB）。翌月の Budget は now を翌月に差し替える（実時間に依存しない）。
// 実の帳簿（usage）と模擬の帳簿（sim_usage。server/index.js と同じく table 指定の別の Budget）の両方。鍵・実 API・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { openDb } from '../server/db.js';
import { Budget, LEDGER_TABLES } from '../server/budget.js';

const AI = { monthlyBudgetUsd: 20, dailyRequestLimit: 100 };
const SIMAI = { monthlyBudgetUsd: 2, dailyRequestLimit: 10 };
const NOV = '2026-11-20T09:00:00.000Z';
const DEC = '2026-12-05T09:00:00.000Z';
const at = (iso) => () => new Date(iso);
const real = (db, iso = DEC) => new Budget(db, AI, at(iso));
const sim = (db, iso = DEC) => new Budget(db, SIMAI, at(iso), { table: LEDGER_TABLES.simulated });
const all = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }));
const halts = (db) => all(db, 'SELECT ledger, overrun_id, reason FROM ledger_halts ORDER BY ledger');
const INTERNAL = /unsettled_reservation|holder|reserved|SQLITE|sqlite/;
const RESERVE = { provider: 'p', model: 'm', worstCaseUsd: 0.01 };
const TABLES = [[LEDGER_TABLES.real, real, sim, '有料の AI 生成を停止'], [LEDGER_TABLES.simulated, sim, real, '模擬の有料方式を停止']];

const withFile = async (fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-nextmonth-'));
  try { await fn(path.join(dir, 'db.sqlite')); } finally { rmSync(dir, { recursive: true, force: true }); }
};

const DB_URL = new URL('../server/db.js', import.meta.url).href;
const BUDGET_URL = new URL('../server/budget.js', import.meta.url).href;
/** 別のプロセスが、now を nowIso に固定して帳簿 table に 0.5 の予約を取り、精算せずに異常終了する（予約の ID を返す）。 */
function crashAt(file, table, nowIso) {
  const code = `
    import { openDb } from ${JSON.stringify(DB_URL)};
    import { Budget } from ${JSON.stringify(BUDGET_URL)};
    const [file, table, nowIso] = process.argv.slice(1);
    const db = openDb(file);
    const b = new Budget(db, { monthlyBudgetUsd: 20, dailyRequestLimit: 100 }, () => new Date(nowIso), { table });
    const id = b.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
    process.stdout.write(JSON.stringify({ id }) + '\\n');
    process.exit(1);`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, file, table, nowIso], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += String(c); });
    child.stderr.on('data', (c) => { err += String(c); });
    child.on('error', reject);
    child.on('close', (status) => {
      if (status !== 1) { reject(new Error(`子の終了が想定と違う（status=${status}, stderr=${JSON.stringify(err.slice(0, 300))}）`)); return; }
      try { resolve(JSON.parse(out).id); } catch (e) { reject(e); }
    });
  });
}

for (const [table, make, other, why] of TABLES) {
  const label = table === LEDGER_TABLES.real ? '実の帳簿' : '模擬の帳簿';
  const otherTable = table === LEDGER_TABLES.real ? LEDGER_TABLES.simulated : LEDGER_TABLES.real;

  test(`前月の残骸 → 翌月の最初の起動（${label}）: 予約・確認が budget_halted で拒否され、停止の行は翌月の時刻で書かれる。もう一方の帳簿は止まらない`, async () => {
    await withFile(async (file) => {
      const id = await crashAt(file, table, NOV);
      const db = openDb(file);
      try {
        assert.deepEqual(all(db, `SELECT id, at, status FROM ${table}`), [{ id, at: NOV, status: 'reserved' }], '残骸は前月の日時');
        const b = make(db); // 翌月に初めて作る Budget
        assert.equal(b.unsettled, false, '停止の印が書けたので未精算の印は立てない');
        assert.equal(b.halted()?.reason, 'unsettled_reservation');
        assert.equal(b.halted()?.at, DEC, '停止の印は照合した（翌月の）時刻');
        assert.equal(b.status().spentUsd, 0, '当月の支出には前月の行は入らない（月の集計は当月のまま）');
        assert.throws(() => b.reserve(RESERVE), (e) => e.status === 402 && e.code === 'budget_halted' && !INTERNAL.test(e.message) && e.message.includes(why));
        assert.throws(() => b.check(0), (e) => e.status === 402 && e.code === 'budget_halted');
        assert.throws(() => b.check(0.01), (e) => e.code === 'budget_halted');
        assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 1, '予約は増えない');
        assert.deepEqual(halts(db), [{ ledger: table, overrun_id: null, reason: 'unsettled_reservation' }]);
        // もう一方の帳簿は、この残骸では止まらない
        const o = other(db);
        assert.deepEqual([o.unsettled, o.halted()], [false, null]);
        assert.doesNotThrow(() => o.check(0));
        assert.doesNotThrow(() => o.reserve(RESERVE));
      } finally { db.close(); }
    });
  });

  test(`前月の残骸 → 翌月の最初の起動（${label}）: 停止の印の書き込みが失敗したら、黙って通さず budget_unsettled（fail closed）。再起動後も残骸の行の観測で拒否する`, async () => {
    await withFile(async (file) => {
      await crashAt(file, table, NOV);
      const db = openDb(file);
      try {
        db.exec("CREATE TRIGGER boom BEFORE INSERT ON ledger_halts BEGIN SELECT RAISE(ABORT, 'boom'); END");
        const b = make(db);
        assert.deepEqual([b.unsettled, b.halted()], [true, null]);
        assert.throws(() => b.reserve(RESERVE), (e) => e.status === 402 && e.code === 'budget_unsettled' && !INTERNAL.test(e.message));
        assert.throws(() => b.check(0), (e) => e.code === 'budget_unsettled');
        assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 1, '予約は増えない');
        assert.doesNotThrow(() => other(db).check(0), 'もう一方の帳簿は止まらない');
        // 再起動（未精算の印は消える）後も、停止の印が書けなければ残骸の行そのものの観測で拒否する
        const again = make(db, '2027-01-03T00:00:00.000Z');
        assert.throws(() => again.check(0), (e) => e.code === 'budget_unsettled');
        assert.throws(() => again.reserve(RESERVE), (e) => e.code === 'budget_unsettled');
        // 原因を除いた次の起動では、停止の印が書かれる
        db.exec('DROP TRIGGER boom');
        assert.equal(make(db).halted()?.reason, 'unsettled_reservation');
      } finally { db.close(); }
    });
  });

  test(`前月の残骸 → 翌月（${label}）: 残骸の行は書き換えられない（reserved・額のまま）。翌月の精算・再精算の試みも拒否される`, async () => {
    await withFile(async (file) => {
      const id = await crashAt(file, table, NOV);
      const db = openDb(file);
      try {
        const b = make(db);
        const before = JSON.stringify(all(db, `SELECT * FROM ${table}`));
        assert.deepEqual(all(db, `SELECT cost_usd, status, estimated, at FROM ${table}`), [{ cost_usd: 0.5, status: 'reserved', estimated: 1, at: NOV }]);
        for (const entry of [{ costUsd: 0.1, status: 'ok' }, { costUsd: 0.9, status: 'ok' }, { costUsd: 0.5, estimated: true, status: 'ok' }]) {
          assert.throws(() => b.settle(id, entry), (e) => e.status === 500 && e.code === 'ledger_invalid', JSON.stringify(entry));
        }
        assert.equal(JSON.stringify(all(db, `SELECT * FROM ${table}`)), before, '行は 1 バイトも変わらない');
        assert.deepEqual(all(db, 'SELECT COUNT(*) AS n FROM ledger_overruns'), [{ n: 0 }]);
        // 起動を重ねても（さらに翌月でも）書き換わらない
        make(db, '2027-01-03T00:00:00.000Z');
        assert.equal(JSON.stringify(all(db, `SELECT * FROM ${table}`)), before);
        assert.equal(b.halted()?.reason, 'unsettled_reservation');
      } finally { db.close(); }
    });
  });

  test(`精算済みの前月の行だけ（${label}）: 翌月の最初の起動は止まらず、予約・確認が通る（否定側）`, async () => {
    await withFile(async (file) => {
      const db = openDb(file);
      try {
        const nov = make(db, NOV);
        const id = nov.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.5 });
        nov.settle(id, { costUsd: 0.2, status: 'ok' });
        // 同じ帳簿の前月の行は精算済み。別の接続（翌月の起動）で作り直す
        const b = make(db);
        assert.deepEqual([b.unsettled, b.halted()], [false, null]);
        assert.doesNotThrow(() => b.check(0));
        assert.doesNotThrow(() => b.reserve(RESERVE));
        assert.deepEqual(halts(db), []);
        assert.deepEqual(all(db, `SELECT cost_usd, status, at FROM ${table} ORDER BY id`), [{ cost_usd: 0.2, status: 'ok', at: NOV }, { cost_usd: 0.01, status: 'reserved', at: DEC }]);
      } finally { db.close(); }
    });
  });
}

test('前月の残骸が両方の帳簿に残っていれば、両方が停止する（それぞれ別の停止の行）', async () => {
  await withFile(async (file) => {
    await crashAt(file, LEDGER_TABLES.real, NOV);
    await crashAt(file, LEDGER_TABLES.simulated, NOV);
    const db = openDb(file);
    try {
      assert.equal(real(db).halted()?.reason, 'unsettled_reservation');
      assert.equal(sim(db).halted()?.reason, 'unsettled_reservation');
      assert.deepEqual(halts(db), [{ ledger: 'sim_usage', overrun_id: null, reason: 'unsettled_reservation' }, { ledger: 'usage', overrun_id: null, reason: 'unsettled_reservation' }]);
    } finally { db.close(); }
  });
});
