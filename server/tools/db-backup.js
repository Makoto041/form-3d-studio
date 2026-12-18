// SQLite の退避（backup）と検査（verify）の道具。Node 組み込みの node:sqlite だけを使う（追加依存なし）。
//   node server/tools/db-backup.js backup <元の DB> <出力先>
//   node server/tools/db-backup.js verify <DB の写し>
// 復元は自動で行わない（運用中の DB の置き換えは本人の手作業。docs/phase8-runbook.md）。
// DB の中身（指示文・作品名など）は読み出さず、出力は版・表ごとの件数・SHA-256・大きさだけ。
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCHEMA_VERSION } from '../db.js';

const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

/** 失敗の種類。code は終了コードと対応する。 */
export class ToolError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}
export const EXIT = { usage: 1, corrupt: 2, not_sqlite: 3, too_new: 4, exists: 5, missing: 6, failed: 7 };

const sha256File = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const quoteId = (name) => `"${name.replaceAll('"', '""')}"`;

/**
 * 写しのファイルを読み取り専用で検査する。元のファイルを変えない（immutable で開くので -wal / -shm も作らない）。
 * 失敗は ToolError（corrupt / not_sqlite / too_new / missing）。
 * 注意: immutable は隣の -wal を読まない。退避の道具が作る写しは単一ファイルなので問題ない。-wal が残っていれば walPresent を報告する。
 */
export function verifyDb(file, { allowNewer = false } = {}) {
  let stat;
  try { stat = fs.statSync(file); } catch { throw new ToolError('missing', 'ファイルがありません'); }
  if (!stat.isFile()) throw new ToolError('missing', 'ファイルではありません');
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
    return {
      file: abs, ok: true, userVersion, codeSchemaVersion: SCHEMA_VERSION, integrity: 'ok', tables,
      newerThanCode: userVersion > SCHEMA_VERSION,
      sha256: sha256File(abs), bytes: stat.size,
      walPresent: fs.existsSync(`${abs}-wal`) && fs.statSync(`${abs}-wal`).size > 0,
    };
  } catch (error) {
    if (error instanceof ToolError) throw error;
    if (/not a database/i.test(error.message)) throw new ToolError('not_sqlite', 'SQLite のファイルではありません');
    throw new ToolError('corrupt', `開けません（${error.code ?? 'sqlite'}: ${String(error.message).slice(0, 120)}）`);
  } finally {
    try { db?.close(); } catch { /* 閉じられなくても検査結果は変わらない */ }
  }
}

/**
 * 動いている DB（WAL に未チェックポイントの書き込みがあってもよい）から、整合した 1 ファイルの写しを作る。
 * SQLite の online backup（node:sqlite の backup）を使う。元は読み取り専用で開く。
 * 出力先が既にあれば上書きせず失敗（exists）。一時名で書いて検査し、検査に通ったときだけ本名にする。失敗時は一時ファイルも消す。
 * options.rate / options.progress は試験用（1 回に写すページ数と、各区切りで呼ばれる関数）。
 */
export async function backupDb(src, dest, options = {}) {
  const from = path.resolve(src);
  const to = path.resolve(dest);
  if (from === to) throw new ToolError('usage', '元と出力先が同じです');
  if (!fs.existsSync(from)) throw new ToolError('missing', '元の DB がありません');
  if (fs.existsSync(to)) throw new ToolError('exists', '出力先が既にあります（上書きしません）');
  if (!fs.existsSync(path.dirname(to))) throw new ToolError('missing', '出力先のディレクトリがありません');
  const tmp = `${to}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  const cleanup = () => { for (const s of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${tmp}${s}`, { force: true }); };
  let source;
  try {
    source = new DatabaseSync(from, { readOnly: true, timeout: 5000 });
    await backup(source, tmp, { rate: options.rate ?? 256, progress: options.progress });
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
    cleanup();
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

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  process.exitCode = await main(process.argv.slice(2));
}
