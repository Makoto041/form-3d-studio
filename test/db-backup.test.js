// SQLite の退避・検査の道具（server/tools/db-backup.js）。一時ディレクトリだけを使い、後始末する。鍵・外部通信なし。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, SCHEMA_VERSION, WorkStore } from '../server/db.js';
import { backupDb, verifyDb, hashTables, sha256File, ToolError, EXIT } from '../server/tools/db-backup.js';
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
    assert.equal(await kind(() => backupDb(bad, out)), 'failed', '元が SQLite でないときの分類は failed（SQLite の "not a database"）');
    assert.deepEqual(readdirSync(dir).sort(), ['bad.sqlite']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('退避: BEGIN と COMMIT の間に写しを取っても、未コミットの行は写らず、件数は決まった値になる', async () => {
  const dir = tmp();
  const file = path.join(dir, 'live.sqlite');
  const db = openDb(file);
  try {
    db.exec('CREATE TABLE pairs (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER)');
    for (let i = 0; i < 300; i++) db.prepare('INSERT INTO pairs (n) VALUES (?)').run(i);
    const writer = new DatabaseSync(file);
    writer.exec('PRAGMA busy_timeout = 2000');
    writer.exec('BEGIN IMMEDIATE');
    writer.exec('INSERT INTO pairs (n) VALUES (-1)');
    writer.exec('INSERT INTO pairs (n) VALUES (-2)');
    const during = await backupDb(file, path.join(dir, 'during.sqlite'));
    assert.equal(during.tables.pairs, 300, '未コミットの 2 行は写らない');
    writer.exec('COMMIT');
    const after = await backupDb(file, path.join(dir, 'after.sqlite'));
    assert.equal(after.tables.pairs, 302, 'コミット後は 2 行が写る');
    const copy = new DatabaseSync(path.join(dir, 'during.sqlite'), { readOnly: true });
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM pairs WHERE n < 0').get().n, 0);
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    copy.close();
    writer.close();
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('退避: 区切りを小さく（rate: 1）して複数回に分けても、取引の途中の状態は写らない', async () => {
  const dir = tmp();
  const file = path.join(dir, 'live.sqlite');
  const db = openDb(file);
  try {
    db.exec('CREATE TABLE pairs (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER)');
    for (let i = 0; i < 300; i++) db.prepare('INSERT INTO pairs (n) VALUES (?)').run(i);
    db.exec("INSERT INTO mesh_originals (sha256, format, data, created_at) VALUES ('" + 'c'.repeat(64) + "', 'stl', zeroblob(300000), 't')");
    const writer = new DatabaseSync(file);
    writer.exec('PRAGMA busy_timeout = 2000');
    let steps = 0;
    const r = await backupDb(file, path.join(dir, 'copy.sqlite'), {
      rate: 1,
      progress: () => {
        steps += 1;
        if (steps <= 5) { writer.exec('BEGIN IMMEDIATE'); writer.exec('INSERT INTO pairs (n) VALUES (-1)'); writer.exec('INSERT INTO pairs (n) VALUES (-2)'); writer.exec('COMMIT'); }
      },
    });
    writer.close();
    assert.ok(steps > 5, `区切りが複数回あること（${steps}）`);
    assert.equal(r.tables.pairs % 2, 0, '取引の途中の状態が写されていない');
    assert.ok(r.tables.pairs >= 300 && r.tables.pairs <= 310);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

const WRITER = `
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec('PRAGMA busy_timeout = 2000');
console.log('ready');
for (;;) { db.prepare('INSERT INTO big (b) VALUES (?)').run(Buffer.alloc(500)); await new Promise((r) => setTimeout(r, 5)); }
`;

test('退避: 別のプロセスが 5ms ごとにコミットし続けていても、既定の設定で一定時間内に終わり、一時ファイルを残さない', async () => {
  const dir = tmp();
  const file = path.join(dir, 'live.sqlite');
  const db = openDb(file);
  let child;
  try {
    db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY AUTOINCREMENT, b BLOB)');
    db.exec('BEGIN');
    for (let i = 0; i < 20; i++) db.prepare('INSERT INTO big (b) VALUES (?)').run(Buffer.alloc(1_000_000, i));
    db.exec('COMMIT');
    const script = path.join(dir, 'writer.mjs');
    writeFileSync(script, WRITER);
    child = spawn(process.execPath, ['--no-warnings', script, file], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', reject); });
    const t0 = Date.now();
    const r = await backupDb(file, path.join(dir, 'copy.sqlite'));
    const ms = Date.now() - t0;
    assert.ok(r.tables.big >= 20);
    // 実測は 100ms 前後。区切りを 256 ページにすると、同じ条件で終わらない（書き込みのたびに最初からやり直す）。余裕を大きく取る。
    assert.ok(ms < 15000, `書き込みが続いても終わること（${ms}ms）`);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), []);
  } finally { child?.kill('SIGKILL'); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('退避: 全体の時間の上限を超えると timeout で失敗し、一時ファイルも本名も残さない', async () => {
  const dir = tmp();
  const file = path.join(dir, 'live.sqlite');
  const db = openDb(file);
  try {
    db.exec('CREATE TABLE pairs (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER)');
    for (let i = 0; i < 2000; i++) db.prepare('INSERT INTO pairs (n) VALUES (?)').run(i);
    const out = path.join(dir, 'copy.sqlite');
    assert.equal(await kind(() => backupDb(file, out, { rate: 1, timeoutMs: -1 })), 'timeout');
    assert.equal(existsSync(out), false);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), []);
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

test('CLI: 空白・日本語を含むパスと、シンボリックリンク経由の起動でも動き、未知のコマンドは非 0 で終わる', async () => {
  const dir = tmp();
  try {
    // ツール一式を、空白と日本語を含むディレクトリへ写す（../db.js と ../../shared を相対で読むので、server と shared ごと）
    const root = path.join(dir, '空白 と 日本語');
    mkdirSync(root, { recursive: true });
    const cp = spawnSync('cp', ['-r', path.resolve('server'), path.resolve('shared'), root]);
    assert.equal(cp.status, 0);
    const tool = path.join(root, 'server', 'tools', 'db-backup.js');
    const link = path.join(dir, 'link to tool.js');
    symlinkSync(tool, link);
    const dirLink = path.join(dir, 'dirlink');
    symlinkSync(path.join(root, 'server', 'tools'), dirLink);

    const db = openDb(path.join(dir, 'a.sqlite'));
    db.close();
    for (const entry of [tool, link, path.join(dirLink, 'db-backup.js')]) {
      const run = (...args) => spawnSync(process.execPath, ['--no-warnings', entry, ...args], { encoding: 'utf8' });
      assert.equal(run('bogus').status, EXIT.usage, `未知のコマンドは非 0（${entry}）`);
      assert.equal(run().status, EXIT.usage);
      const v = run('verify', path.join(dir, 'a.sqlite'));
      assert.equal(v.status, 0, v.stderr);
      assert.equal(JSON.parse(v.stdout).ok, true);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('検査: 隣に -wal / -shm があれば、大きさによらず wal_present で拒否する（古い件数の ok を返さない）', async () => {
  const dir = tmp();
  const { file, db } = liveDb(dir);
  try {
    assert.ok(statSync(`${file}-wal`).size > 0);
    assert.equal(await kind(() => verifyDb(file)), 'wal_present', '動いている DB（-wal が残る）');
    const empty = path.join(dir, 'e.sqlite');
    const copy = path.join(dir, 'c.sqlite');
    await backupDb(file, copy);
    writeFileSync(`${copy}-wal`, ''); // 空の -wal でも拒否
    assert.equal(await kind(() => verifyDb(copy)), 'wal_present');
    rmSync(`${copy}-wal`);
    writeFileSync(`${copy}-shm`, '');
    assert.equal(await kind(() => verifyDb(copy)), 'wal_present');
    rmSync(`${copy}-shm`);
    assert.equal(verifyDb(copy).ok, true);
    const cli = spawnSync(process.execPath, ['--no-warnings', TOOL, 'verify', file], { encoding: 'utf8' });
    assert.equal(cli.status, EXIT.wal_present);
    assert.equal(existsSync(empty), false);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('SHA-256: 固定の大きさで読んで計算する（区切りの大きさによらず同じ値。2GiB 超の疎ファイルでも失敗せず、メモリに全部載せない）', () => {
  const dir = tmp();
  try {
    const small = path.join(dir, 's.bin');
    writeFileSync(small, Buffer.from('あいうえお'.repeat(1000)));
    const expected = sha(small);
    for (const chunk of [1, 7, 4096, 1 << 20]) assert.equal(sha256File(small, chunk), expected);

    // 2GiB + 1 バイトの疎ファイル（ディスクはほぼ使わない。readFileSync だと ERR_FS_FILE_TOO_LARGE になる大きさ。数秒かかる）
    const big = path.join(dir, 'big.bin');
    const fd = openSync(big, 'w');
    ftruncateSync(fd, 2 ** 31 + 1);
    closeSync(fd);
    const st = statSync(big);
    assert.equal(st.size, 2 ** 31 + 1);
    if (st.blocks * 512 > 64 * 1024 * 1024) return; // 疎ファイルにならないファイルシステムでは、ディスクを食うので省く
    const hash = createHash('sha256');
    const zeros = Buffer.alloc(1 << 20);
    for (let i = 0; i < 2048; i++) hash.update(zeros);
    hash.update(Buffer.alloc(1));
    const before = process.memoryUsage().rss;
    assert.equal(sha256File(big), hash.digest('hex'));
    assert.ok(process.memoryUsage().rss - before < 512 * 1024 * 1024, 'ファイル全体をメモリに載せない');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function tableDb(rows) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, score REAL, data BLOB, note TEXT)');
  for (const r of rows) db.prepare('INSERT INTO t VALUES (?, ?, ?, ?, ?)').run(...r);
  return db;
}
const ROWS = [
  [1, '指示文A', 1.5, Buffer.from([0, 1, 2]), null],
  [2, 'b', -0.25, Buffer.alloc(0), 'メモ'],
  [3, 'c', 3, Buffer.from('xyz'), ''],
  [9007199254740993n, 'big-int', 0, Buffer.from([255]), null],
];

test('表のハッシュ: 同じ内容なら同じ値、1 つの値を変えると変わる、挿入の順が違っても主キーが同じなら変わらない', () => {
  const a = tableDb(ROWS);
  const b = tableDb(ROWS);
  const reversed = tableDb([...ROWS].reverse());
  const hA = hashTables(a, ['t']).t;
  assert.match(hA, /^[0-9a-f]{64}$/);
  assert.equal(hashTables(b, ['t']).t, hA, '同じ内容は同じ値');
  assert.equal(hashTables(reversed, ['t']).t, hA, '行の入れ替え（挿入順だけが違う）では変わらない');
  const edits = [
    ["UPDATE t SET name = 'B' WHERE id = 2"],
    ['UPDATE t SET score = 3.0000001 WHERE id = 3'],
    ["UPDATE t SET data = x'ff' WHERE id = 1"],
    ["UPDATE t SET note = NULL WHERE id = 3"], // '' から NULL
    ['UPDATE t SET note = NULL, name = NULL WHERE id = 2'],
    ['UPDATE t SET id = 9007199254740992 WHERE id = 9007199254740993'], // 2^53 を超える整数も丸めない
    ['DELETE FROM t WHERE id = 1'],
  ];
  for (const [sql] of edits) {
    const c = tableDb(ROWS);
    c.exec(sql);
    assert.notEqual(hashTables(c, ['t']).t, hA, sql);
    c.close();
  }
  // 値の境界の曖昧さ（'ab','c' と 'a','bc'）で同じにならない
  const x = new DatabaseSync(':memory:'); x.exec("CREATE TABLE t (a TEXT, b TEXT); INSERT INTO t VALUES ('ab', 'c')");
  const y = new DatabaseSync(':memory:'); y.exec("CREATE TABLE t (a TEXT, b TEXT); INSERT INTO t VALUES ('a', 'bc')");
  assert.notEqual(hashTables(x, ['t']).t, hashTables(y, ['t']).t);
  // 主キーが rowid と別（TEXT）の表: 挿入順（= rowid の順）が違っても、主キー順で同じ値になる
  const mk = (keys) => { const d = new DatabaseSync(':memory:'); d.exec('CREATE TABLE k (id TEXT PRIMARY KEY, v INTEGER)'); for (const k of keys) d.prepare('INSERT INTO k VALUES (?, ?)').run(k, k.charCodeAt(0)); return d; };
  const k1 = mk(['b', 'c', 'a']);
  const k2 = mk(['a', 'b', 'c']);
  assert.equal(hashTables(k1, ['k']).k, hashTables(k2, ['k']).k);
  for (const d of [a, b, reversed, x, y, k1, k2]) d.close();
});

test('表のハッシュ: backup と verify の結果に表ごとに入り、確定版の表が変わらなければ、別の表に行が足されても変わらない', async () => {
  const dir = tmp();
  const { file, db, store } = liveDb(dir);
  try {
    const one = await backupDb(file, path.join(dir, 'one.sqlite'));
    assert.deepEqual(Object.keys(one.tableHashes), Object.keys(one.tables));
    for (const n of ['works', 'versions', 'mesh_originals', 'usage', 'gen_jobs']) assert.match(one.tableHashes[n], /^[0-9a-f]{64}$/, n);
    assert.deepEqual(verifyDb(path.join(dir, 'one.sqlite')).tableHashes, one.tableHashes);
    // 異常系で usage に行が足される場面: ファイル全体の SHA-256 は変わるが、確定版の表のハッシュは変わらない
    db.prepare("INSERT INTO usage (at, provider, model, input_tokens, output_tokens, cost_usd, status) VALUES ('t', 'mock', 'm', 1, 1, 0, 'ok')").run();
    const two = await backupDb(file, path.join(dir, 'two.sqlite'));
    assert.notEqual(two.sha256, one.sha256);
    assert.notEqual(two.tableHashes.usage, one.tableHashes.usage);
    for (const n of ['works', 'versions', 'mesh_originals', 'mesh_versions']) assert.equal(two.tableHashes[n], one.tableHashes[n], n);
    // 確定版の表の 1 行を書き換えると、件数は同じでもハッシュが変わる
    db.prepare("UPDATE mesh_originals SET data = x'01' WHERE format = 'stl'").run();
    const three = await backupDb(file, path.join(dir, 'three.sqlite'));
    assert.equal(three.tables.mesh_originals, one.tables.mesh_originals);
    assert.notEqual(three.tableHashes.mesh_originals, one.tableHashes.mesh_originals);
    void store;
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('退避: 出力先の検査（末尾が / ・ディレクトリ・元の -wal / -shm / -journal の名前は拒否。何も作らない）', async () => {
  const dir = tmp();
  const { file, db } = liveDb(dir);
  try {
    const before = readdirSync(dir).sort();
    assert.equal(await kind(() => backupDb(file, path.join(dir, 'newname/'))), 'usage');
    assert.equal(await kind(() => backupDb(file, `${file}-wal`)), 'usage');
    assert.equal(await kind(() => backupDb(file, `${file}-shm`)), 'usage');
    assert.equal(await kind(() => backupDb(file, `${file}-journal`)), 'usage');
    // シンボリックリンクにしたディレクトリ経由でも、元と同じ場所・元の -journal などの名前は拒否する（実体のパスで比べる）
    const alias = path.join(tmpdir(), `form-dbbak-alias-${process.pid}`);
    symlinkSync(dir, alias);
    try {
      const viaAlias = path.join(alias, path.basename(file));
      assert.equal(await kind(() => backupDb(file, viaAlias)), 'usage');
      for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(await kind(() => backupDb(file, `${viaAlias}${suffix}`)), 'usage', suffix);
    } finally { rmSync(alias, { force: true }); }
    const sub = path.join(dir, 'sub');
    mkdirSync(sub);
    const e = await backupDb(file, sub).catch((x) => x);
    assert.equal(e.kind, 'exists');
    assert.match(e.message, /ディレクトリ/);
    const f = path.join(dir, 'plain');
    writeFileSync(f, 'x');
    const e2 = await backupDb(file, f).catch((x) => x);
    assert.doesNotMatch(e2.message, /ディレクトリ/);
    rmSync(f);
    rmSync(sub, { recursive: true });
    assert.deepEqual(readdirSync(dir).sort(), before);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('退避: 写しの権限は 0600（途中の一時ファイルも）', async () => {
  const dir = tmp();
  const { file, db } = liveDb(dir);
  try {
    const out = path.join(dir, 'copy.sqlite');
    let midMode = null;
    const r = await backupDb(file, out, {
      rate: 1,
      progress: () => {
        const tmpName = readdirSync(dir).find((n) => /\.tmp-\d+-[0-9a-f]+$/.test(n));
        if (tmpName && midMode === null) midMode = statSync(path.join(dir, tmpName)).mode & 0o777;
      },
    });
    assert.equal(r.ok, true);
    assert.equal(midMode, 0o600, '一時ファイルの段階から 0600');
    assert.equal(statSync(out).mode & 0o777, 0o600);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('退避: SIGTERM / SIGINT で止めると、一時ファイル（-journal を含む）を消して 128+n で終わる。SIGKILL では残る', async () => {
  const dir = tmp();
  const file = path.join(dir, 'big.sqlite');
  const db = openDb(file);
  try {
    db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, b BLOB)');
    db.exec('BEGIN');
    for (let i = 0; i < 20; i++) db.prepare('INSERT INTO big (b) VALUES (?)').run(Buffer.alloc(1_000_000, i));
    db.exec('COMMIT');
    const script = path.join(dir, 'slow.mjs');
    // rate 1 + 区切りごとの待ちで、止めるまでの間、写しの途中が続く。CLI と同じ後始末（installSignalCleanup）を使う
    writeFileSync(script, `
      import { backupDb, installSignalCleanup } from ${JSON.stringify(path.resolve('server/tools/db-backup.js'))};
      installSignalCleanup();
      let said = false;
      await backupDb(process.argv[2], process.argv[3], { rate: 1, timeoutMs: 600000, progress: () => { if (!said) { said = true; console.log('started'); } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); } });
    `);
    const run = async (signal, name) => {
      const out = path.join(dir, name);
      const child = spawn(process.execPath, ['--no-warnings', script, file, out], { stdio: ['ignore', 'pipe', 'pipe'] });
      await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', () => reject(new Error('先に終わった'))); });
      assert.ok(readdirSync(dir).some((n) => n.startsWith(`${name}.tmp-`)), '写しの途中は一時ファイルがある');
      const exited = new Promise((resolve) => child.once('exit', (code, sig) => resolve({ code, sig })));
      child.kill(signal);
      return { ...(await exited), left: readdirSync(dir).filter((n) => n.startsWith(`${name}.tmp-`)) };
    };
    const term = await run('SIGTERM', 'o1.sqlite');
    assert.equal(term.code, 143);
    assert.deepEqual(term.left, []);
    const int = await run('SIGINT', 'o2.sqlite');
    assert.equal(int.code, 130);
    assert.deepEqual(int.left, []);
    const kill = await run('SIGKILL', 'o3.sqlite');
    assert.equal(kill.sig, 'SIGKILL');
    assert.ok(kill.left.length >= 1, 'SIGKILL では一時ファイルが残る（文書に見分け方と消し方を書いた）');
    assert.ok(kill.left.every((n) => /^o3\.sqlite\.tmp-\d+-[0-9a-f]{8}(-journal)?$/.test(n)), kill.left.join(','));
    assert.equal(existsSync(path.join(dir, 'o3.sqlite')), false, '本名は作られない');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('表のハッシュ: 列の数を含める（列 2 つで行 0 件の表と、列 1 つで値が次の列名と同じ行 1 件の表が、別の値になる）', () => {
  const dir = tmp();
  try {
    const one = new DatabaseSync(path.join(dir, 'one.sqlite'));
    const two = new DatabaseSync(path.join(dir, 'two.sqlite'));
    try {
      one.exec("CREATE TABLE t (a TEXT PRIMARY KEY, b TEXT)");
      two.exec("CREATE TABLE t (a TEXT PRIMARY KEY); INSERT INTO t VALUES ('b')");
      assert.notEqual(hashTables(one, ['t']).t, hashTables(two, ['t']).t);
    } finally { one.close(); two.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('検査: walHeader は、ヘッダーの書き込み形式が WAL かを返す（この道具の写しと、動いている DB の本体だけを写したファイルの区別の手がかり）', async () => {
  const dir = tmp();
  try {
    const src = path.join(dir, 'src.sqlite');
    const db = new DatabaseSync(src);
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 1; CREATE TABLE t (a INTEGER PRIMARY KEY); INSERT INTO t VALUES (1)');
      const dest = path.join(dir, 'copy.sqlite');
      await backupDb(src, dest, { allowNewer: true });
      const viaTool = verifyDb(dest, { allowNewer: true });
      assert.equal(typeof viaTool.walHeader, 'boolean');
      // 本体だけを写したファイル（-wal を持ち出さない）は、WAL のヘッダーのまま
      // WAL を本体へ反映してから 1 行足す（足した行は -wal にだけある）
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO t VALUES (2)');
      const bare = path.join(dir, 'bare.sqlite');
      writeFileSync(bare, readFileSync(src));
      const partial = verifyDb(bare, { allowNewer: true });
      assert.deepEqual([partial.ok, partial.tables.t, partial.walHeader], [true, 1, true], '古い件数のまま ok になる。walHeader が手がかり');
      // rollback 形式の DB
      const plain = path.join(dir, 'plain.sqlite');
      const p = new DatabaseSync(plain);
      try { p.exec('PRAGMA user_version = 1; CREATE TABLE t (a INTEGER PRIMARY KEY)'); } finally { p.close(); }
      assert.equal(verifyDb(plain, { allowNewer: true }).walHeader, false);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
