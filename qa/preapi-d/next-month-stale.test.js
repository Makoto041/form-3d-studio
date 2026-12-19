// PREAPI D（残骸の予約で有料を止める）の回帰試験の案: 「前月に残った予約 → 翌月の最初の起動」。
// 置き場所は qa/（npm test の対象外）。採用するときは test/ へ移す。
// 対象の実装（予約行の holder と unsettled_reservation の停止）が無い枝では skip する。
// 実行: node --disable-warning=ExperimentalWarning --test qa/preapi-d/next-month-stale.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { openDb } from '../../server/db.js';
import { Budget } from '../../server/budget.js';

const SELF = fileURLToPath(import.meta.url);
const AI = { monthlyBudgetUsd: 20, dailyRequestLimit: 100 };
const PREV = '2026-11-20T10:00:00Z'; // 残骸ができる月
const NEXT = '2026-12-05T10:00:00Z'; // 翌月の最初の起動
const at = (iso) => () => new Date(iso);
const ledgers = [{ name: '実費', options: { table: 'usage' }, table: 'usage' }, { name: '模擬', options: { table: 'sim_usage' }, table: 'sim_usage' }];

// 子プロセス: 前月の時刻で予約し、end に従って終わる（holder はプロセスごとなので、同じプロセスで開き直しても残骸にならない）。
if (process.argv[2] === 'child') {
  const [, , , file, ledger, end] = process.argv;
  const db = openDb(file);
  const b = new Budget(db, AI, at(PREV), ledgers[Number(ledger)].options);
  const r = b.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.4 });
  if (end === 'settle') b.settle(r, { costUsd: 0.1, status: 'ok' });
  if (end === 'kill') process.kill(process.pid, 'SIGKILL');
  db.close();
  process.exit(0);
}

const child = (file, ledger, end) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SELF, 'child', file, String(ledger), end], { stdio: 'ignore' });
const supported = (() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qa-d-'));
  try {
    const db = openDb(path.join(dir, 'p.sqlite'));
    const has = db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('usage') WHERE name = 'holder'").get().n === 1;
    db.close();
    return has;
  } finally { rmSync(dir, { recursive: true, force: true }); }
})();
const REFUSED = ['budget_unsettled', 'budget_halted']; // 停止の印が書けた後は budget_halted、書けなかったときは budget_unsettled
const attempt = (b) => { try { b.reserve({ provider: 'p', model: 'm', worstCaseUsd: 0.01 }); return 'reserved'; } catch (e) { return e.code; } };

for (const [i, ledger] of ledgers.entries()) {
  for (const end of ['exit', 'kill']) {
    test(`${ledger.name}: 前月に残った予約（${end}）があれば、翌月の最初の起動でも有料を拒否し、停止を残す`, { skip: !supported && '対象の実装が無い枝' }, () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'qa-d-'));
      try {
        const file = path.join(dir, 'a.sqlite');
        child(file, i, end);
        const db = openDb(file);
        assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${ledger.table} WHERE status = 'reserved' AND at < '2026-12'`).get().n, 1, '前提: 前月の予約が 1 行残っている');
        const b = new Budget(db, AI, at(NEXT), ledger.options);
        assert.ok(REFUSED.includes(attempt(b)), '翌月の最初の予約は拒否');
        assert.equal(b.halted()?.reason, 'unsettled_reservation');
        assert.equal(b.status().spentUsd, 0, '前月の行は今月の利用額には入らない（止める根拠にだけ使う）');
        db.close();
        // 開き直しても、月がさらに進んでも解けない
        const db2 = openDb(file);
        assert.ok(REFUSED.includes(attempt(new Budget(db2, AI, at('2027-01-03T00:00:00Z'), ledger.options))));
        db2.close();
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
  test(`${ledger.name}: 対照 — 前月に清算まで終えた記録だけなら、翌月は通る`, { skip: !supported && '対象の実装が無い枝' }, () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qa-d-'));
    try {
      const file = path.join(dir, 'a.sqlite');
      child(file, i, 'settle');
      const db = openDb(file);
      const b = new Budget(db, AI, at(NEXT), ledger.options);
      assert.equal(attempt(b), 'reserved');
      assert.equal(b.halted(), null);
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
