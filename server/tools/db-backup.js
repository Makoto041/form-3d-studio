// SQLite の退避（backup）と検査（verify）の道具。Node 組み込みの node:sqlite だけを使う（追加依存なし）。
//   node server/tools/db-backup.js backup <元の DB> <出力先>
//   node server/tools/db-backup.js verify <DB の写し>
// 復元は自動で行わない（運用中の DB の置き換えは本人の手作業。docs/phase8-runbook.md）。
// DB の中身（指示文・作品名など）は読み出さず、出力は版・表ごとの件数・SHA-256・大きさだけ。
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SCHEMA_VERSION } from '../db.js';

const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

/** 失敗の種類。code は終了コードと対応する。 */
export class ToolError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}
export const EXIT = { usage: 1, corrupt: 2, not_sqlite: 3, too_new: 4, exists: 5, missing: 6, failed: 7, wal_present: 8, timeout: 9 };

/** 全体の時間の上限（ミリ秒）の既定。1 回で写し切る設定では通常ほぼ使わない（書き込みが続いて区切りが何度も来る場合の安全弁）。 */
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/** ファイルの SHA-256。固定の大きさで読みながら計算する（2GiB を超えても、DB 全体をメモリに載せない）。 */
export function sha256File(file, chunkBytes = 1 << 20) {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(chunkBytes);
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, chunkBytes, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
const quoteId = (name) => `"${name.replaceAll('"', '""')}"`;

/** 値を型の印つき・長さつきで直列化してハッシュに足す（区切りの曖昧さが無い）。中身は出力しない。 */
function feedValue(hash, v) {
  const head = Buffer.alloc(9);
  let body = null;
  if (v === null || v === undefined) head[0] = 0x4e; // N
  else if (typeof v === 'bigint') { head[0] = 0x49; body = Buffer.from(v.toString(), 'latin1'); } // I
  else if (typeof v === 'number') { head[0] = 0x52; body = Buffer.alloc(8); body.writeDoubleBE(v); } // R
  else if (typeof v === 'string') { head[0] = 0x54; body = Buffer.from(v, 'utf8'); } // T
  else { head[0] = 0x42; body = Buffer.from(v.buffer, v.byteOffset, v.byteLength); } // B
  head.writeBigUInt64BE(BigInt(body ? body.length : 0), 1);
  hash.update(head);
  if (body) hash.update(body);
}

/**
 * 表ごとの内容のハッシュ。主キー（無ければ rowid）の順に行を 1 つずつ読み、全列を決まった形で直列化して SHA-256 に足す。
 * 主キーのある表では、同じ内容なら（挿入の順や物理配置が違っても）同じ値、1 つでも値が違えば別の値。主キーの無い表は rowid の順なので、挿入の順で値が変わる。BLOB を含め 1 行ぶんしかメモリに載せない。
 * 列名と列の数も含める（表の形が変わったら値が変わる）。
 */
export function hashTables(db, names) {
  const out = {};
  for (const name of names) {
    const cols = db.prepare(`PRAGMA table_info(${quoteId(name)})`).all();
    const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => quoteId(c.name));
    const order = pk.length ? pk.join(', ') : 'rowid';
    const stmt = db.prepare(`SELECT * FROM ${quoteId(name)} ORDER BY ${order}`);
    stmt.setReadBigInts(true);
    const hash = createHash('sha256');
    feedValue(hash, name);
    feedValue(hash, cols.length); // 列の数（列名の並びと行の値の境目。これが無いと、列 2 つで行 0 件の表と、列 1 つで行 1 件の表が同じ値になりうる）
    for (const c of cols) feedValue(hash, c.name);
    for (const row of stmt.iterate()) for (const c of cols) feedValue(hash, row[c.name]);
    out[name] = hash.digest('hex');
  }
  return out;
}

/**
 * 写しのファイルを読み取り専用で検査する。元のファイルを変えない（immutable で開くので -wal / -shm も作らない）。
 * 失敗は ToolError（corrupt / not_sqlite / too_new / missing）。
 * 注意: immutable は隣の -wal を読まない（古い件数のまま ok になる）。そのため隣に -wal / -shm があれば wal_present で拒否する（動いている DB には使わない）。
 */
export function verifyDb(file, { allowNewer = false } = {}) {
  let stat;
  try { stat = fs.statSync(file); } catch { throw new ToolError('missing', 'ファイルがありません'); }
  if (!stat.isFile()) throw new ToolError('missing', 'ファイルではありません');
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${file}${suffix}`)) throw new ToolError('wal_present', `隣に ${path.basename(file)}${suffix} があります（動いている DB かもしれません。写しに対して使ってください）`);
  }
  const fd = fs.openSync(file, 'r');
  let head = Buffer.alloc(100);
  let read;
  try { read = fs.readSync(fd, head, 0, 100, 0); } finally { fs.closeSync(fd); }
  if (read === 0) throw new ToolError('not_sqlite', '空のファイルです（SQLite ではありません）');
  if (read < 16 || !head.subarray(0, 16).equals(MAGIC)) throw new ToolError('not_sqlite', 'SQLite のファイルではありません');
  if (read < 100) throw new ToolError('corrupt', 'ヘッダーが途中で切れています');
  // 途中で切れたファイルの検出（ヘッダーの「ページ数」と実際の大きさ）。SQLite 自身の検査より先に、はっきりした理由を返す。
  let pageSize = head.readUInt16BE(16);
  if (pageSize === 1) pageSize = 65536;
  const pages = head.readUInt32BE(28);
  if (pages > 0 && stat.size < pages * pageSize) throw new ToolError('corrupt', `ファイルが途中で切れています（${stat.size} バイト、必要 ${pages * pageSize} バイト以上）`);

  const abs = path.resolve(file);
  const uri = `${pathToFileURL(abs).href}?immutable=1`;
  let db;
  try {
    db = new DatabaseSync(uri, { readOnly: true });
    const userVersion = db.prepare('PRAGMA user_version').get().user_version;
    const check = db.prepare('PRAGMA integrity_check').all().map((r) => r.integrity_check);
    if (check.length !== 1 || check[0] !== 'ok') throw new ToolError('corrupt', `integrity_check が失敗しました（${check.length} 件の指摘）`);
    if (userVersion > SCHEMA_VERSION && !allowNewer) throw new ToolError('too_new', `DB の版（${userVersion}）がこのコードの版（${SCHEMA_VERSION}）より新しいです`);
    const tables = {};
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const { name } of names) tables[name] = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteId(name)}`).get().n;
    if (userVersion === 0 && names.length === 0) throw new ToolError('not_sqlite', '中身が空の DB です（版 0・表なし）');
    const tableHashes = hashTables(db, names.map((n) => n.name));
    return {
      file: abs, ok: true, userVersion, codeSchemaVersion: SCHEMA_VERSION, integrity: 'ok', tables, tableHashes,
      newerThanCode: userVersion > SCHEMA_VERSION,
      // ヘッダーの書き込み形式が WAL（18 バイト目が 2）か。true の写しは、隣の -wal に未反映の内容があったかもしれない（動いている DB の本体だけを写した場合。verify では分からない）。
      walHeader: head[18] === 2,
      sha256: sha256File(abs), bytes: stat.size,
    };
  } catch (error) {
    if (error instanceof ToolError) throw error;
    if (/not a database/i.test(error.message)) throw new ToolError('not_sqlite', 'SQLite のファイルではありません');
    throw new ToolError('corrupt', `開けません（${error.code ?? 'sqlite'}: ${String(error.message).slice(0, 120)}）`);
  } finally {
    try { db?.close(); } catch { /* 閉じられなくても検査結果は変わらない */ }
  }
}

const activeTmps = new Set();
const removeTmp = (tmp) => { for (const s of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${tmp}${s}`, { force: true }); };

/**
 * SIGTERM / SIGINT で止められたとき、作りかけの一時ファイルを消して終了する（128 + シグナル番号）。CLI だけが呼ぶ。
 * SIGKILL は捕まえられないので、そのときは一時ファイルが残る（docs/phase8-runbook.md 3.1）。
 * 注意: 写しの 1 区切りは同期処理なので、シグナルはその区切りが終わってから処理される。
 */
export function installSignalCleanup() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => {
      for (const tmp of activeTmps) removeTmp(tmp);
      process.exit(code);
    });
  }
}

/**
 * 動いている DB（WAL に未チェックポイントの書き込みがあってもよい）から、整合した 1 ファイルの写しを作る。
 * SQLite の online backup（node:sqlite の backup）を使う。元は読み取り専用で開く（止まっている WAL の DB では、元の隣に -shm と空の -wal が残ることがある。本体は変わらない）。
 * 既定は 1 回で写し切る（rate: -1）。区切りを小さくすると、別の接続が書くたびに最初からやり直して終わらなくなる（60MB で 20 秒たっても終わらないことを実測）。
 * WAL では読み手が書き手を止めないので、1 回の読み取りの間もサーバーは書ける。
 * 出力先が既にあれば上書きせず失敗（exists）。一時名で書いて検査し、検査に通ったときだけ本名にする。失敗時は一時ファイルも消す（SIGKILL・電源断を除く）。
 * options.rate / options.progress / options.timeoutMs は試験用・調整用。timeoutMs を超えると、次の区切りで timeout として失敗する。
 */
export async function backupDb(src, dest, options = {}) {
  const from = path.resolve(src);
  const to = path.resolve(dest);
  if (dest.endsWith('/')) throw new ToolError('usage', '出力先の末尾が / です（ファイル名まで指定してください）');
  // 同じ場所かどうかは、ディレクトリの実体のパスで比べる（シンボリックリンクにしたディレクトリ経由で、元の -journal などの名前を指せないように）。
  const real = (file) => { try { return path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); } catch { return file; } };
  const realFrom = real(from);
  const realTo = real(to);
  if (from === to || realFrom === realTo) throw new ToolError('usage', '元と出力先が同じです');
  if (['-wal', '-shm', '-journal'].some((s) => to === `${from}${s}` || realTo === `${realFrom}${s}`)) throw new ToolError('usage', '出力先が元の -wal / -shm / -journal と同じ名前です（サーバーが古いジャーナルとして消すため使えません）');
  if (!fs.existsSync(from)) throw new ToolError('missing', '元の DB がありません');
  if (fs.existsSync(to)) {
    throw new ToolError('exists', fs.statSync(to).isDirectory() ? '出力先はディレクトリです（その下のファイル名まで指定してください）' : '出力先が既にあります（上書きしません）');
  }
  if (!fs.existsSync(path.dirname(to))) throw new ToolError('missing', '出力先のディレクトリがありません');
  const tmp = `${to}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let source;
  try {
    // 私的なデータなので、一時ファイルの段階から本人だけが読める権限（0600）にする。journal は本体の権限を引き継ぐ。
    activeTmps.add(tmp);
    fs.closeSync(fs.openSync(tmp, 'wx', 0o600));
    source = new DatabaseSync(from, { readOnly: true, timeout: 5000 });
    await backup(source, tmp, {
      rate: options.rate ?? -1,
      progress: (info) => {
        if (Date.now() > deadline) throw new ToolError('timeout', '退避が時間の上限を超えました（途中の写しは消しました）');
        options.progress?.(info);
      },
    });
    source.close();
    source = null;
    // 写しは WAL を使わない単一ファイルにする（-wal / -shm を伴わない。検査と持ち出しが 1 ファイルで済む）。
    const copy = new DatabaseSync(tmp);
    try { copy.exec('PRAGMA journal_mode = DELETE'); } finally { copy.close(); }
    for (const s of ['-wal', '-shm']) fs.rmSync(`${tmp}${s}`, { force: true });
    // 元がこのコードより新しい版でも、写しは取れる（newerThanCode: true で知らせる。開くには新しいコードが要る）。
    const result = verifyDb(tmp, { allowNewer: true });
    fs.linkSync(tmp, to); // 既にあれば EEXIST（上書きしない。確認から改名までの競合も防ぐ）
    fs.rmSync(tmp, { force: true });
    return { ...result, file: to };
  } catch (error) {
    if (error.code === 'EEXIST') throw new ToolError('exists', '出力先が既にあります（上書きしません）');
    if (error instanceof ToolError) throw error;
    throw new ToolError('failed', `退避に失敗しました（${error.code ?? 'error'}: ${String(error.message).slice(0, 120)}）`);
  } finally {
    try { source?.close(); } catch { /* 無視 */ }
    removeTmp(tmp);
    activeTmps.delete(tmp);
  }
}

async function main(argv) {
  const [cmd, a, b] = argv;
  try {
    let result;
    if (cmd === 'backup' && a && b && argv.length === 3) result = await backupDb(a, b);
    else if (cmd === 'verify' && a && argv.length === 2) result = verifyDb(a);
    else throw new ToolError('usage', '使い方: db-backup.js backup <元の DB> <出力先> | verify <DB の写し>');
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    const kind = error instanceof ToolError ? error.kind : 'failed';
    process.stderr.write(`${JSON.stringify({ ok: false, error: kind, message: error instanceof ToolError ? error.message : '想定外の失敗' })}\n`);
    return EXIT[kind] ?? EXIT.failed;
  }
}

// 直接起動されたときだけ動く。空白・日本語を含むパスやシンボリックリンク経由でも一致するよう、実体のパス同士で比べる。
const isCli = (() => {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isCli) {
  installSignalCleanup();
  process.exitCode = await main(process.argv.slice(2));
}
