// SQLite 永続化（Node 組み込みの node:sqlite。追加依存なし）。
// 作品 (works) と、その版 (versions) を保持する。版は追記のみで、過去の版は書き換えない。
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { kindLabel } from '../shared/design.js';
import { AppError } from './errors.js';

const MIGRATIONS = [
  `CREATE TABLE works (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE versions (
     id TEXT PRIMARY KEY,
     work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
     seq INTEGER NOT NULL,
     spec_json TEXT NOT NULL,
     source TEXT NOT NULL CHECK (source IN ('ai', 'manual', 'restore')),
     prompt TEXT,
     reply TEXT,
     created_at TEXT NOT NULL,
     UNIQUE (work_id, seq)
   );
   CREATE TABLE usage (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at TEXT NOT NULL,
     provider TEXT NOT NULL,
     model TEXT NOT NULL,
     input_tokens INTEGER NOT NULL,
     output_tokens INTEGER NOT NULL,
     cost_usd REAL NOT NULL,
     estimated INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL
   );
   CREATE INDEX usage_at ON usage(at);`,
  // 自由造形（外部で作られたメッシュ）。設計データ（works / versions）とは別の表に持ち、互いに変換しない。
  // mesh_originals は生成されたままのバイト列（内容のハッシュが主キー。書き換えない）。
  // mesh_assets は「元のメッシュ + 来歴 + 決定論的な操作の一覧」の文書。gen_jobs は生成 1 回ぶんの記録（費用と冪等キー）。
  `CREATE TABLE mesh_originals (
     sha256 TEXT PRIMARY KEY,
     format TEXT NOT NULL,
     data BLOB NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE TABLE mesh_assets (
     id TEXT PRIMARY KEY,
     original_sha256 TEXT NOT NULL REFERENCES mesh_originals(sha256),
     doc_json TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE gen_jobs (
     id TEXT PRIMARY KEY,
     idempotency_key TEXT NOT NULL UNIQUE,
     provider TEXT NOT NULL,
     tier TEXT NOT NULL,
     model TEXT,
     status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
     prompt TEXT NOT NULL,
     has_image INTEGER NOT NULL DEFAULT 0,
     estimated_usd REAL NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL DEFAULT 0,
     cost_estimated INTEGER NOT NULL DEFAULT 0,
     asset_id TEXT REFERENCES mesh_assets(id),
     note TEXT,
     error_code TEXT,
     error_message TEXT,
     created_at TEXT NOT NULL,
     finished_at TEXT
   );`,
  // 冪等キーの内容照合に、参考画像の内容（SHA-256）を加える。画像そのものは保存しない。
  // 既存の行（この列が無かった行）は NULL になる。照合では、画像の有無（has_image）だけを比べる。
  'ALTER TABLE gen_jobs ADD COLUMN image_sha256 TEXT;',
  // 自由造形の確定版: 書き出しの関門を通った最後の操作の一覧（{operations, shape, savedAt} の JSON）。doc_json は作業中の一覧
  // （未確定の下書きのこともある）。関門を通らない保存は doc_json だけを書き換え、この列は上書きしない（server/gen/jobs.js）。
  // 既存の行は NULL（確定版なし）。利用者が開き直して関門を通ったときに書き込まれる。
  'ALTER TABLE mesh_assets ADD COLUMN confirmed_json TEXT;',
  // 資産の一覧（更新の新しい順）用の索引。読むだけの GET /api/gen/assets が使う。
  'CREATE INDEX IF NOT EXISTS mesh_assets_updated ON mesh_assets(updated_at, id);',
  // 作品の種類（content）と、生成メッシュの確定版（mesh_versions。追記のみ）。CHECK は付けない（後から変えるには works の作り直しが要るため）。
  // 読み手は content = 'design' に一致する行だけを設計の作品として扱う（知らない値は隠れるだけ）。
  // asset_id に外部キーは付けない（来歴。資産を消しても版は残る）。原本は sha256 で参照し、写さない。
  // 注意: 版 6 の DB でメッシュ作品を保存した後に、版 5 以前のコードへ戻すと GET /api/works が壊れる（docs/architecture.md）。
  `ALTER TABLE works ADD COLUMN content TEXT NOT NULL DEFAULT 'design';
   CREATE TABLE mesh_versions (
     id TEXT PRIMARY KEY,
     work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
     seq INTEGER NOT NULL CHECK (seq >= 1),
     asset_id TEXT NOT NULL,
     original_sha256 TEXT NOT NULL REFERENCES mesh_originals(sha256),
     token TEXT NOT NULL CHECK (length(token) = 64),
     shape TEXT NOT NULL CHECK (length(shape) = 64),
     snapshot_json TEXT NOT NULL,
     created_at TEXT NOT NULL,
     UNIQUE (work_id, seq)
   );
   CREATE INDEX mesh_versions_asset ON mesh_versions(asset_id, token);`,
  // 模擬の有料方式（mock-ultra）専用の帳簿。列は usage と同じだが、別の表で、実際の AI 予算・日次回数・停止の判定には入らない
  // （server/budget.js の Budget は表を取り違えない。ここの金額は仮想で、実際の支出ではない）。既存の表・行は変えない。
  `CREATE TABLE sim_usage (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at TEXT NOT NULL,
     provider TEXT NOT NULL,
     model TEXT NOT NULL,
     input_tokens INTEGER NOT NULL,
     output_tokens INTEGER NOT NULL,
     cost_usd REAL NOT NULL,
     estimated INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL
   );
   CREATE INDEX sim_usage_at ON sim_usage(at);`,
  // 有料の生成の見積もり（サーバーが発行する、期限つき・一回限りの承認の根拠）。承認（POST /api/gen/jobs の approval）は、この表の id に結び付く。
  // 見積もりは、指示と参考画像の識別（SHA-256。本文・画像は保存しない）・方式・上限額・承認した主体・期限に結び付く。
  // 「使用済み」は gen_jobs.quote_id の UNIQUE 索引（部分索引）が保証する: 予約（usage / sim_usage）と gen_jobs の行は同じトランザクションで書くので、
  // 予約だけ・使用済みの印だけが残ることはない。期限切れの行は発行のたびに消す（溜まり続けない）。既存の行は変えない（quote_id は NULL）。
  `ALTER TABLE gen_jobs ADD COLUMN quote_id TEXT;
   CREATE UNIQUE INDEX gen_jobs_quote ON gen_jobs(quote_id) WHERE quote_id IS NOT NULL;
   CREATE TABLE gen_quotes (
     id TEXT PRIMARY KEY CHECK (length(id) = 46),
     provider TEXT NOT NULL,
     approver TEXT NOT NULL,
     prompt_sha256 TEXT NOT NULL CHECK (length(prompt_sha256) = 64),
     image_sha256 TEXT CHECK (image_sha256 IS NULL OR length(image_sha256) = 64),
     estimated_usd REAL NOT NULL CHECK (estimated_usd > 0),
     max_usd REAL NOT NULL CHECK (max_usd >= estimated_usd),
     simulated INTEGER NOT NULL CHECK (simulated IN (0, 1)),
     sends_data_out INTEGER NOT NULL CHECK (sends_data_out IN (0, 1)),
     created_at TEXT NOT NULL,
     expires_at TEXT NOT NULL
   );
   CREATE INDEX gen_quotes_expires ON gen_quotes(expires_at);`,
  // 見積もりの取り消し（void。利用者の明示的な POST /api/gen/quotes/void だけが書く）。取り消した時刻と、取り消しに使った冪等キーを持つ。
  // どちらも NULL = 取り消していない（既存の行はそのまま読める）。取り消した見積もりは、承認（start）の照合で quote_voided として拒否する。
  // 取り消しと開始の排他は、どちらも BEGIN IMMEDIATE の中で「ジョブの有無」「取り消しの印」を確かめて書くことで決まる（server/gen/jobs.js）。
  `ALTER TABLE gen_quotes ADD COLUMN voided_at TEXT;
   ALTER TABLE gen_quotes ADD COLUMN voided_key TEXT;`,
  // 見積もりの置き換え（supersede。FORM-PREAPI-APPROVAL-01 の B）。主体ごとに、生きている未使用の見積もりは 1 件だけ。新しい見積もりの発行は、同じ主体の
  // 古い（ジョブが無く・取り消されておらず・まだ置き換えられていない）見積もりに、置き換えた時刻と置き換えた見積もりの ID を書く（同じトランザクション）。
  // 取り消し（voided_*。利用者が明示した操作）とは別の列にして、利用者に「取り消した」と「置き換えられた」を区別して伝える。どちらも NULL = 置き換えられていない（既存の行はそのまま読める）。
  `ALTER TABLE gen_quotes ADD COLUMN superseded_at TEXT;
   ALTER TABLE gen_quotes ADD COLUMN superseded_by TEXT;`,
  // 実費の超過（overrun。FORM-PREAPI-APPROVAL-01 の D）。精算（settle）で実費が予約額を超えたとき、超過の記録（ledger_overruns）と
  // 永続的な停止の印（ledger_halts。帳簿ごとに最大 1 行）を、精算の UPDATE と同じトランザクションで書く（server/budget.js）。
  // 停止の理由（reason）: 'overrun' = 実費が予約額を超えた（overrun_id が超過の記録を指す）/ 'invalid_cost' = プロバイダーが費用を報告したが読めない値だった
  // （文字列・NaN・負・無限。予約額のまま推定で記録し、超過の記録は書かない = overrun_id は NULL）。
  // 停止の印は自動では消さない（月が変わっても、再起動しても残る）。解除する手段はまだ無い（本人判断待ち。docs/architecture.md）。
  // 帳簿の名前は表の名前（usage = 実際の AI 予算 / sim_usage = 模擬）。既存の表・行は変えない。
  `CREATE TABLE ledger_overruns (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     ledger TEXT NOT NULL CHECK (ledger IN ('usage', 'sim_usage')),
     usage_id INTEGER NOT NULL,
     ref TEXT,
     provider TEXT NOT NULL,
     reserved_usd REAL NOT NULL,
     actual_usd REAL NOT NULL CHECK (actual_usd > reserved_usd),
     at TEXT NOT NULL
   );
   CREATE TABLE ledger_halts (
     ledger TEXT PRIMARY KEY CHECK (ledger IN ('usage', 'sim_usage')),
     overrun_id INTEGER REFERENCES ledger_overruns(id),
     reason TEXT NOT NULL CHECK (reason IN ('overrun', 'invalid_cost')),
     at TEXT NOT NULL,
     CHECK ((reason = 'overrun') = (overrun_id IS NOT NULL))
   );`,
  // 未精算の予約の残骸（FORM-PREAPI-D-UNSETTLED-01）。予約の行に持ち主の印（holder: 予約したプロセスの起動ごとの乱数。server/budget.js）を足し、
  // 停止の理由に 'unsettled_reservation'（起動時の照合で、生存中と区別できない reserved の行を見つけた。overrun_id は NULL）を足す。
  // CHECK は変えられないので ledger_halts は作り直す（既存の停止の行はそのまま写す）。既存の予約の行の holder は NULL = 生存中と区別できない
  // （旧版の DB に reserved が残っていれば、起動時の照合で停止になる）。精算済みの行は変えない。
  `ALTER TABLE usage ADD COLUMN holder TEXT;
   ALTER TABLE sim_usage ADD COLUMN holder TEXT;
   CREATE TABLE ledger_halts_v12 (
     ledger TEXT PRIMARY KEY CHECK (ledger IN ('usage', 'sim_usage')),
     overrun_id INTEGER REFERENCES ledger_overruns(id),
     reason TEXT NOT NULL CHECK (reason IN ('overrun', 'invalid_cost', 'unsettled_reservation')),
     at TEXT NOT NULL,
     CHECK ((reason = 'overrun') = (overrun_id IS NOT NULL))
   );
   INSERT INTO ledger_halts_v12 (ledger, overrun_id, reason, at) SELECT ledger, overrun_id, reason, at FROM ledger_halts;
   DROP TABLE ledger_halts;
   ALTER TABLE ledger_halts_v12 RENAME TO ledger_halts;`,
  // ジョブの記録に「どの帳簿に載せたか」を持つ（gen_jobs.ledger）。有料のジョブの予約と同じトランザクションで、予約に使った Budget の表の名前を書く
  // （プロバイダーの旗や登録の印からは書かない）。値は 'usage'（実際の AI 予算）| 'sim_usage'（模擬）| NULL。
  // NULL は「予約・精算をしない」（無料のジョブ。費用 0 の記録は usage に入る）と「不明」（この列が無かった時代の行。既存の行はそのまま）の両方で、記録だけでは区別しない
  // （有料かどうかは estimated_usd > 0 で分かる。有料なのに NULL なら、帳簿は不明として扱い、実の請求とは表示しない）。
  `ALTER TABLE gen_jobs ADD COLUMN ledger TEXT CHECK (ledger IN ('usage', 'sim_usage'));`,
];

/** このコードが対応する DB の版（移行の数）。これより新しい DB は開かない。 */
export const SCHEMA_VERSION = MIGRATIONS.length;

export const MAX_VERSIONS_RETURNED = 100;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  // 版の確認は、DB ファイルに残る変更（journal_mode）より前に行う。新しい版の DB は 1 バイトも変えずに拒否する。
  const current = db.prepare('PRAGMA user_version').get().user_version;
  if (current > MIGRATIONS.length) {
    db.close();
    throw new Error(`DB の版（${current}）がこのコードの版（${MIGRATIONS.length}）より新しいため、開きません。新しいコードで開くか、バックアップから戻してください。`);
  }
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return db;
}

const versionRow = (r) => ({ id: r.id, seq: r.seq, spec: JSON.parse(r.spec_json), source: r.source, prompt: r.prompt, reply: r.reply, createdAt: r.created_at });

// 一覧に出す種類の名前。読めない spec が 1 件あっても一覧全体を落とさない（名前が出せないときは null。web/js/local-backend.js と同じ）。
function safeKind(spec) {
  try {
    return kindLabel(spec);
  } catch {
    return null;
  }
}

export class WorkStore {
  constructor(db, now = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  #transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  list() {
    return this.db.prepare(
      `SELECT w.id, w.name, w.created_at, w.updated_at,
              (SELECT COUNT(*) FROM versions v WHERE v.work_id = w.id) AS version_count,
              (SELECT spec_json FROM versions v WHERE v.work_id = w.id ORDER BY seq DESC LIMIT 1) AS spec_json
       FROM works w WHERE w.content = 'design' ORDER BY w.updated_at DESC, w.rowid DESC`,
    ).all().map((r) => {
      const spec = JSON.parse(r.spec_json);
      return { id: r.id, name: r.name, type: spec.type ?? null, kind: safeKind(spec), color: spec.color, material: spec.material, createdAt: r.created_at, updatedAt: r.updated_at, versionCount: r.version_count };
    });
  }

  get(id) {
    const work = this.db.prepare("SELECT * FROM works WHERE id = ? AND content = 'design'").get(id);
    if (!work) return null;
    const versions = this.db.prepare('SELECT * FROM versions WHERE work_id = ? ORDER BY seq DESC LIMIT ?').all(id, MAX_VERSIONS_RETURNED).map(versionRow);
    return { id: work.id, name: work.name, createdAt: work.created_at, updatedAt: work.updated_at, versions };
  }

  getVersion(workId, versionId) {
    const row = versionId
      ? this.db.prepare('SELECT * FROM versions WHERE work_id = ? AND id = ?').get(workId, versionId)
      : this.db.prepare('SELECT * FROM versions WHERE work_id = ? ORDER BY seq DESC LIMIT 1').get(workId);
    return row ? versionRow(row) : null;
  }

  // クライアントが決めた id は、既にあれば（作品・版のどちらでも。別の作品の版でも）上書きせず 409 にする。判定は挿入と同じトランザクションの中。
  #requireFreeId(table, id, what) {
    if (id !== undefined && this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)) {
      throw new AppError(409, 'already_exists', `指定された${what}の id は、すでに使われています。`);
    }
  }

  create({ spec, source, prompt = null, reply = null, id: wanted, versionId }) {
    const id = wanted ?? randomUUID();
    const at = this.now().toISOString();
    this.#transaction(() => {
      this.#requireFreeId('works', wanted, '作品');
      this.#requireFreeId('versions', versionId, '版');
      this.db.prepare("INSERT INTO works (id, name, created_at, updated_at, content) VALUES (?, ?, ?, ?, 'design')").run(id, spec.name, at, at);
      this.#insertVersion(id, 1, { spec, source, prompt, reply, versionId }, at);
    });
    return this.get(id);
  }

  addVersion(id, { spec, source, prompt = null, reply = null, versionId }) {
    const at = this.now().toISOString();
    const done = this.#transaction(() => {
      const work = this.db.prepare("SELECT id FROM works WHERE id = ? AND content = 'design'").get(id);
      if (!work) return false;
      this.#requireFreeId('versions', versionId, '版');
      const seq = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM versions WHERE work_id = ?').get(id).next;
      this.#insertVersion(id, seq, { spec, source, prompt, reply, versionId }, at);
      this.db.prepare('UPDATE works SET name = ?, updated_at = ? WHERE id = ?').run(spec.name, at, id);
      return true;
    });
    return done ? this.get(id) : null;
  }

  #insertVersion(workId, seq, { spec, source, prompt, reply, versionId }, at) {
    this.db.prepare('INSERT INTO versions (id, work_id, seq, spec_json, source, prompt, reply, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(versionId ?? randomUUID(), workId, seq, JSON.stringify(spec), source, prompt, reply, at);
  }

  rename(id, name) {
    const result = this.db.prepare("UPDATE works SET name = ?, updated_at = ? WHERE id = ? AND content = 'design'").run(name, this.now().toISOString(), id);
    return result.changes ? this.get(id) : null;
  }

  delete(id) {
    return this.db.prepare("DELETE FROM works WHERE id = ? AND content = 'design'").run(id).changes > 0;
  }
}
