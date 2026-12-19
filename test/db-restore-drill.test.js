// バックアップからの復元の演習（docs/phase8-runbook.md 4 章）を、一時ディレクトリの合成 DB だけで通す。実データ・実環境・外部通信・鍵なし。
// 製品のコードは変えない。手順の手作業は fixture の補助（restoreByRunbook 等）が、手順書の順のまま行う。DB の中身は標準出力に出さない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, SCHEMA_VERSION, WorkStore } from '../server/db.js';
import { backupDb, verifyDb, ToolError } from '../server/tools/db-backup.js';
import { defaultSpec } from '../shared/spec.js';
import { BACK_TO_V5, DB_FILES, DB_NAME, DrillRefused, appendAfterBackup, buildSynthetic, facts, restoreByRunbook, stepAssertNoneRemain } from './db-restore-drill.fixture.js';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'form-drill-'));
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const rejects = async (fn, Type) => { try { await fn(); } catch (e) { assert.ok(e instanceof Type, String(e)); return e; } assert.fail('拒否されるはず'); };

/** 退避（backup → 持ち出し先へコピー → ハッシュ照合 → verify）。持ち出し先の写しと、退避時の facts を返す。 */
async function takeBackup(dir, ctx) {
  const made = path.join(dir, 'backups', 'b.sqlite');
  mkdirSync(path.dirname(made));
  const result = await backupDb(ctx.file, made);
  const carried = path.join(dir, 'carried', 'b.sqlite'); // 別のディレクトリへ持ち出す
  mkdirSync(path.dirname(carried));
  copyFileSync(made, carried);
  assert.equal(sha(carried), result.sha256, '持ち出し先で SHA が一致する');
  const verified = verifyDb(carried);
  assert.deepEqual(verified.tableHashes, result.tableHashes);
  return { carried, result, atBackup: facts(ctx.db) };
}

test('R1: 合成 DB → backup → verify → 持ち出し → 手順どおりに置く → 開く。表ごとのハッシュ・作品一覧・確定版・メッシュ作品（原本の SHA）が退避時と同じ', async () => {
  const dir = tmp();
  const ctx = buildSynthetic(dir);
  try {
    const { carried, result, atBackup } = await takeBackup(dir, ctx);
    assert.ok(atBackup.works.length >= 2 && JSON.stringify(atBackup.meshWorks).includes('演習の像'), '作品 2 件以上とメッシュ作品がある前提');
    assert.ok(atBackup.originals.length === 1 && atBackup.ledger.real.n >= 2 && atBackup.ledger.jobs.n === 1);
    ctx.db.close(); // 手順 1: 止める

    const data = path.join(dir, 'data');
    mkdirSync(data);
    const dest = restoreByRunbook(data, carried, path.join(dir, 'aside'));
    assert.equal(dest, path.join(data, DB_NAME));
    assert.deepEqual(readdirSync(data), [DB_NAME], '置き先には本名の 1 ファイルだけ（-wal / -shm・一時名なし）');

    const restored = openDb(dest); // 手順 5: 起動（アプリと同じ openDb）
    try {
      const after = facts(restored);
      assert.deepEqual(after.tableHashes, result.tableHashes, '表ごとのハッシュが退避時と一致');
      assert.deepEqual(after, atBackup, '作品一覧・確定版・メッシュ作品・原本の SHA・帳簿が退避時と同じ');
      assert.equal(after.originals[0][0], after.originals[0][1], '原本の主キー（SHA）が中身の SHA と一致');
      assert.equal(restored.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    } finally { restored.close(); }
  } finally { try { ctx.db.close(); } catch { /* 閉じ済み */ } rmSync(dir, { recursive: true, force: true }); }
});

test('R2: 退避の後の記録は復元で戻らず、退避時点の内容になる（予算の使用額も退避時点に巻き戻る。退避時点までの帳簿に二重計上・欠けはない）', async () => {
  const dir = tmp();
  const ctx = buildSynthetic(dir);
  try {
    const { carried, atBackup } = await takeBackup(dir, ctx);
    appendAfterBackup(ctx);
    const grown = facts(ctx.db);
    assert.notDeepEqual(grown.tableHashes.works, atBackup.tableHashes.works, '追記は元に入っている（前提）');
    assert.ok(grown.ledger.real.usd > atBackup.ledger.real.usd && grown.ledger.simulated.usd > atBackup.ledger.simulated.usd);
    assert.ok(grown.works.length > atBackup.works.length);
    ctx.db.close();

    const data = path.join(dir, 'data');
    mkdirSync(data);
    const restored = openDb(restoreByRunbook(data, carried, path.join(dir, 'aside')));
    try {
      const after = facts(restored);
      assert.deepEqual(after, atBackup, '追記は無く、退避時点そのもの');
      assert.equal(after.ledger.real.usd, atBackup.ledger.real.usd);
      assert.equal(after.ledger.real.n, atBackup.ledger.real.n);
      assert.equal(after.ledger.simulated.usd, atBackup.ledger.simulated.usd);
      assert.equal(after.ledger.jobs.n, atBackup.ledger.jobs.n);
      assert.equal(after.works.some((w) => w.name === '退避の後の作品'), false);
    } finally { restored.close(); }
  } finally { try { ctx.db.close(); } catch { /* 閉じ済み */ } rmSync(dir, { recursive: true, force: true }); }
});

test('R3: 置き先に既存の DB / -wal / -shm が残っていれば、検査が止め、既存のファイルを 1 バイトも変えない（SHA で照合）。置く段へ進まない', async () => {
  const dir = tmp();
  const ctx = buildSynthetic(dir);
  try {
    const { carried } = await takeBackup(dir, ctx);
    ctx.db.close();
    for (const leftover of [[DB_FILES[0]], [DB_FILES[1]], [DB_FILES[2]], DB_FILES]) {
      const data = path.join(dir, `data-${leftover.length}-${leftover[0]}`);
      mkdirSync(data);
      leftover.forEach((n, i) => writeFileSync(path.join(data, n), `既存${i}-${n}`.repeat(50)));
      const before = Object.fromEntries(leftover.map((n) => [n, sha(path.join(data, n))]));
      const namesBefore = readdirSync(data).sort();
      // 手順 2（mv）を忘れた操作。手順 3 の確認が止める
      const e = await rejects(() => restoreByRunbook(data, carried, path.join(dir, 'aside-x'), { skip: ['move'] }), DrillRefused);
      assert.equal(e.step, 'assert-none');
      for (const n of leftover) assert.equal(sha(path.join(data, n)), before[n], `${n} は変わらない`);
      assert.deepEqual(readdirSync(data).sort(), namesBefore, '何も足さない・消さない（一時名も作らない）');
      assert.equal(existsSync(path.join(dir, 'aside-x')), false);
      assert.throws(() => stepAssertNoneRemain(data), DrillRefused);
    }
    // 手順どおり（mv でよける）なら通り、よけたファイルは中身のまま残る（消さない）
    const data = path.join(dir, 'data-ok');
    mkdirSync(data);
    writeFileSync(path.join(data, DB_FILES[0]), '古い本体');
    writeFileSync(path.join(data, DB_FILES[1]), '古い wal');
    const aside = path.join(dir, 'aside-ok');
    restoreByRunbook(data, carried, aside);
    assert.deepEqual(readdirSync(aside).sort(), [DB_FILES[0], DB_FILES[1]].sort());
    assert.equal(readFileSync(path.join(aside, DB_FILES[1]), 'utf8'), '古い wal');
    assert.equal(verifyDb(path.join(data, DB_NAME)).ok, true);
  } finally { try { ctx.db.close(); } catch { /* 閉じ済み */ } rmSync(dir, { recursive: true, force: true }); }
});

test('R3: 古い -wal を残したまま写しを本名で置くと、写しが古い WAL の内容に入れ替わる（手順書の警告の再現。補助関数は置く前に止める）', async () => {
  const dir = tmp();
  const ctx = buildSynthetic(dir);
  try {
    const { carried, atBackup } = await takeBackup(dir, ctx);
    ctx.db.close();
    // 「古い -wal」: 別の（古い）DB が動いている間の -wal を、そのバイト列のまま取っておく（自動チェックポイント無効 = 全部の書き込みが WAL に残る）
    const old = path.join(dir, 'old', DB_NAME);
    const oldDb = openDb(old);
    oldDb.exec('PRAGMA wal_autocheckpoint = 0');
    new WorkStore(oldDb).create({ spec: { ...defaultSpec(), name: '古い作品' }, source: 'manual' });
    const staleWal = readFileSync(`${old}-wal`);
    oldDb.close();
    assert.ok(staleWal.length > 0);

    // 手順書が警告する誤った操作（手順 2・3 を省き、写しをそのまま置く）を、補助関数を通さずに再現する
    const bad = path.join(dir, 'bad');
    mkdirSync(bad);
    copyFileSync(carried, path.join(bad, DB_NAME));
    writeFileSync(path.join(bad, `${DB_NAME}-wal`), staleWal);
    let outcome;
    try {
      const db = new DatabaseSync(path.join(bad, DB_NAME));
      try { outcome = facts(db); } finally { db.close(); }
    } catch (e) { outcome = String(e.message); }
    // 実測の形: 写しの表が古い WAL の内容（作品 1 件）に入れ替わる。open は成功し、integrity も通るので、気づけない
    assert.equal(typeof outcome, 'object', '開けてしまう（エラーにならない）');
    assert.deepEqual(outcome.works.map((w) => w.name), ['古い作品']);
    assert.notDeepEqual(outcome.tableHashes, atBackup.tableHashes);

    // 同じ状況は、補助関数（手順 3）が置く前に止める
    const data = path.join(dir, 'data');
    mkdirSync(data);
    writeFileSync(path.join(data, `${DB_NAME}-wal`), staleWal);
    await rejects(() => restoreByRunbook(data, carried, path.join(dir, 'aside'), { skip: ['move'] }), DrillRefused);
    assert.deepEqual(readdirSync(data), [`${DB_NAME}-wal`]);
  } finally { try { ctx.db.close(); } catch { /* 閉じ済み */ } rmSync(dir, { recursive: true, force: true }); }
});

test('R4: 途中で切れた写し・SQLite でない写し・新しすぎる版の写しは verify が拒否し、置く段へ進まない（置き先に何も作らず、既存の DB にも触れない）', async () => {
  const dir = tmp();
  const ctx = buildSynthetic(dir);
  try {
    const { carried } = await takeBackup(dir, ctx);
    ctx.db.close();
    const cut = path.join(dir, 'cut.sqlite');
    copyFileSync(carried, cut);
    truncateSync(cut, 5000);
    const text = path.join(dir, 'text.sqlite');
    writeFileSync(text, 'ただの文章'.repeat(2000));
    const newer = path.join(dir, 'newer.sqlite');
    copyFileSync(carried, newer);
    const n = new DatabaseSync(newer);
    n.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    n.close();

    for (const [file, kind] of [[cut, 'corrupt'], [text, 'not_sqlite'], [newer, 'too_new']]) {
      const empty = path.join(dir, `empty-${kind}`);
      mkdirSync(empty);
      const e = await rejects(() => restoreByRunbook(empty, file, path.join(dir, `aside-${kind}`)), ToolError);
      assert.equal(e.kind, kind);
      assert.deepEqual(readdirSync(empty), [], '置き先に何も作らない');
      assert.equal(existsSync(path.join(dir, `aside-${kind}`)), false, 'よける段にも進まない');

      // 既存の DB がある置き先でも、検査が先なので既存は動かない
      const live = path.join(dir, `live-${kind}`);
      mkdirSync(live);
      writeFileSync(path.join(live, DB_NAME), '運用中のつもりの DB');
      const before = sha(path.join(live, DB_NAME));
      await rejects(() => restoreByRunbook(live, file, path.join(dir, `aside2-${kind}`)), ToolError);
      assert.equal(sha(path.join(live, DB_NAME)), before);
      assert.deepEqual(readdirSync(live), [DB_NAME]);
    }
  } finally { try { ctx.db.close(); } catch { /* 閉じ済み */ } rmSync(dir, { recursive: true, force: true }); }
});

// 注意: R5 は「手順の安全な形の提案」の確認であって、製品の機能ではない（fixture の stepPlace は試験の中だけの補助）。
test('R5: 置く途中で例外（書き込みの途中・書いた後の破損）が起きても、本名を作らず、一時名も残さない', async () => {
  const dir = tmp();
  const ctx = buildSynthetic(dir);
  try {
    const { carried } = await takeBackup(dir, ctx);
    ctx.db.close();
    const data = path.join(dir, 'data');
    mkdirSync(data);

    // 書き込みの途中（3 つ目の区切り）で失敗
    let reached = 0;
    await rejects(() => restoreByRunbook(data, carried, path.join(dir, 'aside'), { chunkBytes: 4096, onChunk: (i) => { reached = i; if (i === 3) throw new Error('注入: 書き込みの途中'); } }), Error);
    assert.equal(reached, 3, '途中まで書いてから失敗した（前提）');
    assert.deepEqual(readdirSync(data), [], '本名も一時名も無い');

    // 書き込みは終わったが、写しが壊れた（持ち出し・書き込みの破損）: 検査が止める
    await rejects(() => restoreByRunbook(data, carried, path.join(dir, 'aside'), { afterWrite: (t) => truncateSync(t, 5000) }), ToolError);
    assert.deepEqual(readdirSync(data), []);

    // 失敗のあとにやり直せる（一時名が残っていない）
    restoreByRunbook(data, carried, path.join(dir, 'aside'));
    assert.deepEqual(readdirSync(data), [DB_NAME]);
  } finally { try { ctx.db.close(); } catch { /* 閉じ済み */ } rmSync(dir, { recursive: true, force: true }); }
});

test('R6: 旧い版（user_version 5）の写しを置いて openDb で移行でき、移行後に作品が読める。持ち出し先の写しは不変（SHA）', async () => {
  const dir = tmp();
  try {
    // 旧版の DB の作り方は、既存の移行の試験（test/mesh-works.test.js）と同じ（現行の DB を旧い版へ巻き戻す）。旧い表には WorkStore が使えないので、行だけ生の SQL
    const src = path.join(dir, 'old.sqlite');
    const old = openDb(src);
    old.exec(BACK_TO_V5);
    old.prepare("INSERT INTO works (id, name, created_at, updated_at) VALUES ('w', '古い作品', 't', 't')").run();
    old.prepare("INSERT INTO versions (id, work_id, seq, spec_json, source, created_at) VALUES ('v', 'w', 1, ?, 'manual', 't')").run(JSON.stringify(defaultSpec()));
    const made = path.join(dir, 'made.sqlite');
    const r = await backupDb(src, made); // 旧い版でも、写しは取れる
    old.close();
    assert.equal(r.userVersion, 5);
    const carried = path.join(dir, 'carried.sqlite');
    copyFileSync(made, carried);
    const before = sha(carried);
    assert.equal(verifyDb(carried).userVersion, 5);

    const data = path.join(dir, 'data');
    mkdirSync(data);
    const dest = restoreByRunbook(data, carried, path.join(dir, 'aside'));
    const placed = new DatabaseSync(dest, { readOnly: true });
    try { assert.equal(placed.prepare('PRAGMA user_version').get().user_version, 5, '置いた直後はまだ旧い版'); } finally { placed.close(); }
    const db = openDb(dest);
    try {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, '起動（openDb）で移行された');
      const list = new WorkStore(db).list();
      assert.equal(list.length, 1);
      assert.equal(list[0].name, '古い作品');
      assert.equal(db.prepare("SELECT content FROM works WHERE id = 'w'").get().content, 'design');
    } finally { db.close(); }
    assert.equal(sha(carried), before, '持ち出し先の写しは移行されず、そのまま');
    assert.equal(sha(made), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
