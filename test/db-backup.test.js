// SQLite の退避・検査の道具（server/tools/db-backup.js）。一時ディレクトリだけを使い、後始末する。鍵・外部通信なし。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, SCHEMA_VERSION, WorkStore } from '../server/db.js';
import { backupDb, verifyDb, ToolError, EXIT } from '../server/tools/db-backup.js';
import { defaultSpec } from '../shared/spec.js';

const TOOL = path.resolve('server/tools/db-backup.js');
const SECRET = '秘密の指示文-内容は出さない';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'form-dbbak-'));
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const kind = async (fn) => { try { await fn(); } catch (e) { assert.ok(e instanceof ToolError, String(e)); return e.kind; } return null; };

/** WAL に未チェックポイントの書き込みを残した DB（自動チェックポイントなし。接続は開いたまま = サーバーが動いている状態）。 */
function liveDb(dir) {
  const file = path.join(dir, 'live.sqlite');
  const db = openDb(file);
  db.exec('PRAGMA wal_autocheckpoint = 0');
  const store = new WorkStore(db);
  store.create({ spec: { ...defaultSpec(), name: SECRET }, source: 'manual', prompt: SECRET });
  db.prepare("INSERT INTO mesh_originals (sha256, format, data, created_at) VALUES (?, 'stl', x'00', 't')").run('a'.repeat(64));
  return { file, db, store };
}

test('退避: WAL に未反映の書き込みがあっても最新の行が入り、写しを openDb で開いて作品・版が読める', async () => {
  const dir = tmp();
  const { file, db, store } = liveDb(dir);
  try {
    const walSize = statSync(`${file}-wal`).size;
    assert.ok(walSize > 0, 'WAL に未反映の書き込みがある前提');
    const last = store.create({ spec: { ...defaultSpec(), name: '最後の作品' }, source: 'manual' });
    const out = path.join(dir, 'copy.sqlite');
    const r = await backupDb(file, out);
    assert.equal(r.ok, true);
    assert.equal(r.userVersion, SCHEMA_VERSION);
    assert.equal(r.tables.works, 2);
    assert.equal(r.tables.versions, 2);
    assert.equal(r.tables.mesh_originals, 1);
    assert.equal(r.sha256, sha(out));
    assert.equal(r.bytes, statSync(out).size);
    assert.equal(existsSync(`${out}-wal`), false);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), []);
    // 本体のファイルには最新の行が無い（WAL の中）のに、写しには入っている = 単なるファイルコピーとの違い
    const bare = path.join(dir, 'bare-main-only.sqlite');
    writeFileSync(bare, readFileSync(file));
    assert.ok(await kind(() => verifyDb(bare)), '本体だけのコピーは空（最新の行は WAL の中）');

    const copy = openDb(out);
    const list = new WorkStore(copy).list();
    assert.equal(list.length, 2);
    assert.ok(new WorkStore(copy).get(last.id));
    assert.equal(copy.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    copy.close();
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('退避: 出力先が既にあれば上書きせず失敗し、既存を 1 バイトも変えない（一時ファイルも残さない）', async () => {
  const dir = tmp();
  const { file, db } = liveDb(dir);
  try {
    const out = path.join(dir, 'copy.sqlite');
    writeFileSync(out, 'これは既存のファイル');
    const before = sha(out);
    assert.equal(await kind(() => backupDb(file, out)), 'exists');
    assert.equal(sha(out), before);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), []);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('退避: 元が無い・同じ場所を指す・出力先のディレクトリが無い、は失敗し何も作らない', async () => {
  const dir = tmp();
  try {
    assert.equal(await kind(() => backupDb(path.join(dir, 'none.sqlite'), path.join(dir, 'o.sqlite'))), 'missing');
    const { file, db } = liveDb(dir);
    assert.equal(await kind(() => backupDb(file, file)), 'usage');
    assert.equal(await kind(() => backupDb(file, path.join(dir, 'nodir', 'o.sqlite'))), 'missing');
    db.close();
    assert.equal(existsSync(path.join(dir, 'o.sqlite')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('退避: 元が SQLite でないとき失敗し、不完全な出力（本名・一時名）を残さない', async () => {
  const dir = tmp();
  try {
    const bad = path.join(dir, 'bad.sqlite');
    writeFileSync(bad, 'SQLite ではない文字列'.repeat(500));
    const out = path.join(dir, 'o.sqlite');
    const k = await kind(() => backupDb(bad, out));
    assert.ok(k === 'failed' || k === 'not_sqlite', k);
    assert.deepEqual(readdirSync(dir).sort(), ['bad.sqlite']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('退避: 写しの最中に別の接続が書き込み続けても、整合した（取引の途中でない）写しになる', async () => {
  const dir = tmp();
  const file = path.join(dir, 'live.sqlite');
  const db = openDb(file);
  try {
    db.exec('CREATE TABLE pairs (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER)');
    // 数ページぶんのデータ。1 回に 1 ページずつ写すので、区切りが何度も来る
    for (let i = 0; i < 300; i++) db.prepare('INSERT INTO pairs (n) VALUES (?)').run(i);
    db.exec("INSERT INTO mesh_originals (sha256, format, data, created_at) VALUES ('" + 'c'.repeat(64) + "', 'stl', zeroblob(300000), 't')");
    const writer = new DatabaseSync(file);
    writer.exec('PRAGMA busy_timeout = 2000');
    let steps = 0;
    const out = path.join(dir, 'copy.sqlite');
    const r = await backupDb(file, out, {
      rate: 1,
      progress: () => {
        steps += 1;
        if (steps <= 5) { // 写しの最中に、2 行を 1 つの取引で足す（行数は常に偶数が増える）
          writer.exec('BEGIN IMMEDIATE'); writer.exec('INSERT INTO pairs (n) VALUES (-1)'); writer.exec('INSERT INTO pairs (n) VALUES (-2)'); writer.exec('COMMIT');
        }
      },
    });
    writer.close();
    assert.ok(steps > 5, `区切りが複数回あること（${steps}）`);
    assert.equal(r.ok, true);
    assert.equal(r.tables.pairs % 2, 0, '取引の途中の状態が写されていない');
    assert.ok(r.tables.pairs >= 300 && r.tables.pairs <= 310);
    const copy = new DatabaseSync(out, { readOnly: true });
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM pairs').get().n, r.tables.pairs);
    copy.close();
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('検査: 正常な写しは版・件数・SHA-256・大きさを返し、元のファイルを 1 バイトも変えない（-wal / -shm も作らない）', async () => {
  const dir = tmp();
  const { file, db } = liveDb(dir);
  try {
    const out = path.join(dir, 'copy.sqlite');
    await backupDb(file, out);
    const before = { sha: sha(out), mtime: statSync(out).mtimeMs, names: readdirSync(dir).sort() };
    const r = verifyDb(out);
    assert.equal(r.ok, true);
    assert.equal(r.walPresent, false);
    assert.equal(r.userVersion, SCHEMA_VERSION);
    assert.equal(sha(out), before.sha);
    assert.equal(statSync(out).mtimeMs, before.mtime);
    assert.deepEqual(readdirSync(dir).sort(), before.names);
    assert.equal(existsSync(`${out}-wal`) || existsSync(`${out}-shm`), false);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('検査: WAL モードのままの単一ファイル（-wal / -shm が無い）を検査しても、それらを作らない', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'w.sqlite');
    const db = openDb(file);
    db.close(); // 閉じると -wal / -shm は消える。本体は WAL モードのまま
    assert.equal(existsSync(`${file}-wal`), false);
    const before = sha(file);
    const r = verifyDb(file);
    assert.equal(r.ok, true);
    assert.equal(sha(file), before);
    assert.deepEqual(readdirSync(dir), ['w.sqlite']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('検査: 壊れている・SQLite でない・空・途中で切れている・新しすぎる版・存在しない、を区別する', async () => {
  const dir = tmp();
  try {
    const { file, db } = liveDb(dir);
    const good = path.join(dir, 'good.sqlite');
    await backupDb(file, good);
    db.close();

    const notSqlite = path.join(dir, 'text.sqlite');
    writeFileSync(notSqlite, 'ただの文章'.repeat(100));
    assert.equal(await kind(() => verifyDb(notSqlite)), 'not_sqlite');

    const empty = path.join(dir, 'empty.sqlite');
    writeFileSync(empty, '');
    assert.equal(await kind(() => verifyDb(empty)), 'not_sqlite');

    const cut = path.join(dir, 'cut.sqlite');
    writeFileSync(cut, readFileSync(good));
    truncateSync(cut, Math.floor(statSync(good).size / 2));
    assert.equal(await kind(() => verifyDb(cut)), 'corrupt');

    const tinyHead = path.join(dir, 'tiny.sqlite');
    writeFileSync(tinyHead, readFileSync(good).subarray(0, 40));
    assert.equal(await kind(() => verifyDb(tinyHead)), 'corrupt');

    // 中身の破損: 2 ページ目以降を壊す（ヘッダーと大きさは正しい）
    const broken = path.join(dir, 'broken.sqlite');
    const bytes = Buffer.from(readFileSync(good));
    for (let i = 4096 * 2; i < bytes.length; i += 97) bytes[i] = 0xff;
    writeFileSync(broken, bytes);
    assert.equal(await kind(() => verifyDb(broken)), 'corrupt');

    const newer = path.join(dir, 'newer.sqlite');
    writeFileSync(newer, readFileSync(good));
    const n = new DatabaseSync(newer);
    n.exec('PRAGMA journal_mode = DELETE');
    n.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    n.close();
    assert.equal(await kind(() => verifyDb(newer)), 'too_new');
    assert.equal(verifyDb(newer, { allowNewer: true }).newerThanCode, true);

    assert.equal(await kind(() => verifyDb(path.join(dir, 'none.sqlite'))), 'missing');
    assert.equal(await kind(() => verifyDb(dir)), 'missing');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('退避: 元がこのコードより新しい版でも写しは取れ、newerThanCode で知らせる（元は変えない）', async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'n.sqlite');
    const db = openDb(file);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    const before = sha(file);
    const out = path.join(dir, 'o.sqlite');
    const r = await backupDb(file, out);
    assert.equal(r.newerThanCode, true);
    assert.equal(r.userVersion, SCHEMA_VERSION + 1);
    assert.equal(sha(file), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: backup / verify の標準出力に DB の中身（指示文・作品名）が出ず、失敗は終了コードで区別される', async () => {
  const dir = tmp();
  const { file, db } = liveDb(dir);
  try {
    const out = path.join(dir, 'copy.sqlite');
    const run = (...args) => spawnSync(process.execPath, ['--no-warnings', TOOL, ...args], { encoding: 'utf8' });
    const b = run('backup', file, out);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(JSON.parse(b.stdout).tables.works, 1);
    const v = run('verify', out);
    assert.equal(v.status, 0, v.stderr);
    for (const text of [b.stdout, b.stderr, v.stdout, v.stderr]) assert.equal(text.includes(SECRET), false);

    assert.equal(run('backup', file, out).status, EXIT.exists);
    assert.equal(run('verify', path.join(dir, 'none')).status, EXIT.missing);
    const text = path.join(dir, 't.txt');
    writeFileSync(text, 'x'.repeat(5000));
    assert.equal(run('verify', text).status, EXIT.not_sqlite);
    assert.equal(run().status, EXIT.usage);
    assert.equal(run('restore', out, file).status, EXIT.usage, '復元の自動実行は無い');
    const cut = path.join(dir, 'cut.sqlite');
    writeFileSync(cut, readFileSync(out));
    truncateSync(cut, 5000);
    assert.equal(run('verify', cut).status, EXIT.corrupt);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
