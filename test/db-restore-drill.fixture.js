// 復元の演習（test/db-restore-drill.test.js）の補助。一時ディレクトリの合成 DB だけを使う。鍵・外部通信・実データなし。
// 製品のコードは変えない: DB はアプリの経路（openDb / WorkStore / Budget / appendMeshVersion）で作る。
// 生の SQL は、既存の関数で作れないものだけ（mesh_originals / mesh_assets の行と gen_jobs の行、旧い版への巻き戻し）。各所に理由を書く。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, WorkStore } from '../server/db.js';
import { Budget, LEDGER_TABLES } from '../server/budget.js';
import { appendMeshVersion, listMeshWorks, meshSnapshot } from '../server/gen/mesh-works.js';
import { assetToken } from '../server/gen/token.js';
import { hashTables, verifyDb } from '../server/tools/db-backup.js';
import { MATERIAL_IDS, defaultSpec } from '../shared/spec.js';

export const DB_NAME = 'form-studio.sqlite';
export const DB_FILES = [DB_NAME, `${DB_NAME}-wal`, `${DB_NAME}-shm`];

// 時計は固定（時刻に依存しない）。
const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-02T00:00:00.000Z';
const T2 = '2026-12-03T00:00:00.000Z';
const AI = { monthlyBudgetUsd: 20, dailyRequestLimit: 50 };
const PRINTER = { name: 'X2D', build: [256, 256, 256] };

const spec = (name, extra = {}) => ({ ...defaultSpec(), name, ...extra });
const stl = (n) => Buffer.from(`solid drill-${n}\n${'facet normal 0 0 1\n'.repeat(400)}endsolid\n`); // 内容のハッシュが主キー。数 KB（複数ページ）

const report = () => ({
  level: 'warn', issues: [{ id: 'filled_large', level: 'warn', text: 'x' }], unverified: ['印刷できるかどうか'],
  metrics: { dimensions: [90, 90, 90], triangles: 12, vertices: 8, volumeMm3: 1000, meanThicknessMm: 3 },
  selfIntersection: { status: 'clear', count: 0, pairs: [], tested: 12, degenerate: 0 },
});
const makeAsset = (sha, to) => ({
  format: 'form-mesh-asset', version: 1, name: '演習の像', material: MATERIAL_IDS[0], color: '#aabbcc',
  source: { tier: 'creative', provider: 'mock-creative', model: 'mock', mock: true, prompt: '像', image: false, jobId: 'job-1', createdAt: T0, costUsd: 0, license: null },
  original: { sha256: sha, format: 'stl', bytes: 10, vertices: 8, triangles: 12, size: [1, 1, 1] },
  operations: [{ op: 'scale', axis: 'longest', to }],
});

/** 作品・版・メッシュ作品・生成の帳簿・予算の帳簿を持つ合成 DB を、アプリの経路で作る。接続は開いたまま返す（呼び出し側が閉じる）。 */
export function buildSynthetic(dir, name = 'src.sqlite') {
  const file = path.join(dir, name);
  const db = openDb(file);
  const store = new WorkStore(db, () => new Date(T0));
  const budget = new Budget(db, AI, () => new Date(T0));
  const simBudget = new Budget(db, AI, () => new Date(T0), { table: LEDGER_TABLES.simulated });

  const a = store.create({ spec: spec('演習A'), source: 'manual', prompt: '指示A' });
  store.addVersion(a.id, { spec: spec('演習A', { color: '#112233' }), source: 'ai', prompt: '指示A2', reply: '返答' });
  store.create({ spec: spec('演習B'), source: 'manual' });

  // 帳簿: 実の予算（予約 → 精算。生成ジョブの行を予約と同じトランザクションで書く）、記録のみ、模擬の帳簿。
  // gen_jobs の行は GenJobs の経路（プール・提供元が要る）でしか作れないので、予約の within で生の SQL で書く（予約と同じ取引になる点は本物と同じ）。
  const reservation = budget.reserve({
    provider: 'drill-paid', model: 'm', worstCaseUsd: 0.5,
    within: (id) => db.prepare("INSERT INTO gen_jobs (id, idempotency_key, provider, tier, status, prompt, estimated_usd, cost_usd, created_at) VALUES (?, ?, 'drill-paid', 'creative', 'running', ?, 0.5, 0.5, ?)").run(`job-${id}`, `key-${id}`, '指示', T0),
  });
  budget.settle(reservation, { inputTokens: 10, outputTokens: 20, costUsd: 0.25, status: 'ok' });
  db.prepare("UPDATE gen_jobs SET status = 'succeeded', cost_usd = 0.25, finished_at = ? WHERE id = ?").run(T0, `job-${reservation}`);
  budget.record({ provider: 'drill-paid', model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0.125, status: 'ok' });
  simBudget.record({ provider: 'mock-ultra', model: 'm', costUsd: 1, status: 'ok' });

  // メッシュ作品。原本と資産の行は、生成・組み立ての経路（GenJobs）を通さずに書く（そこは外部の生成物が要るため）。保存は本物の appendMeshVersion。
  const original = stl(1);
  const sha = createHash('sha256').update(original).digest('hex');
  db.prepare("INSERT INTO mesh_originals (sha256, format, data, created_at) VALUES (?, 'stl', ?, ?)").run(sha, original, T0);
  const ctx = { file, db, store, budget, simBudget, assetId: '11111111-1111-4111-8111-111111111111', sha, designId: a.id };
  putAsset(ctx, makeAsset(sha, 90), T0);
  ctx.meshWork = saveMesh(ctx, makeAsset(sha, 90), { at: T0 });
  return ctx;
}

function putAsset({ db, assetId, sha }, asset, at) {
  db.prepare('INSERT OR REPLACE INTO mesh_assets (id, original_sha256, doc_json, created_at, updated_at, confirmed_json) VALUES (?, ?, ?, ?, ?, NULL)').run(assetId, sha, JSON.stringify(asset), at, at);
}
function saveMesh({ db, assetId, sha }, asset, { at, workId = null, baseSeq }) {
  const row = db.prepare('SELECT doc_json, updated_at, confirmed_json FROM mesh_assets WHERE id = ?').get(assetId);
  const token = assetToken(asset);
  const shape = 'b'.repeat(64);
  const snapshotJson = meshSnapshot({ assetId, asset, token, shape, report: report(), printer: PRINTER, confirmedAt: at, savedAt: at });
  return appendMeshVersion(db, { assetId, expect: row, workId, baseSeq, token, shape, originalSha256: sha, snapshotJson, name: asset.name, at });
}

/** 退避の後に、元へ追記する（作品の保存・版の追加・帳簿の記録・メッシュ作品の版）。 */
export function appendAfterBackup(ctx) {
  const { db, store, budget, simBudget, sha, meshWork } = ctx;
  store.create({ spec: spec('退避の後の作品'), source: 'manual' });
  store.addVersion(ctx.designId, { spec: spec('演習A', { color: '#abcdef' }), source: 'manual' });
  budget.record({ provider: 'drill-paid', model: 'm', costUsd: 2, status: 'ok' });
  simBudget.record({ provider: 'mock-ultra', model: 'm', costUsd: 3, status: 'ok' });
  const next = makeAsset(sha, 70);
  putAsset(ctx, next, T1); // 操作の一覧を更新した資産（利用者の編集に相当。ここも生の SQL）
  saveMesh(ctx, next, { at: T2, workId: meshWork.workId, baseSeq: 1 });
}

/** 表ごとのハッシュと、アプリの読み口（作品一覧・確定版・メッシュ作品・原本の SHA・帳簿の合計）。中身の文字列はそのまま比べるだけで出力しない。 */
export function facts(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const store = new WorkStore(db);
  const works = store.list();
  const heads = works.map((w) => { const v = store.getVersion(w.id); return [w.id, v.id, v.seq, JSON.stringify(v.spec)]; });
  const originals = db.prepare('SELECT sha256, data FROM mesh_originals ORDER BY sha256').all()
    .map((r) => [r.sha256, createHash('sha256').update(r.data).digest('hex')]);
  const status = (table) => new Budget(db, AI, () => new Date(T0), { table }).status();
  const sums = (t) => db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS usd FROM ${t}`).get();
  return {
    tableHashes: hashTables(db, names),
    works, heads,
    meshWorks: listMeshWorks(db, { limit: 100 }),
    originals,
    ledger: { real: { ...sums('usage'), status: status(LEDGER_TABLES.real) }, simulated: { ...sums('sim_usage'), status: status(LEDGER_TABLES.simulated) }, jobs: db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS usd FROM gen_jobs').get() },
  };
}

// ---- 手順書 docs/phase8-runbook.md 4 章の手作業を、そのままの順で行う補助。自動復元の道具ではなく、試験の中だけで使う ----

export class DrillRefused extends Error {
  constructor(step, message) { super(message); this.step = step; }
}

const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };

/** 検査（手順 3 章の verify）。通らなければ ToolError。置く段へは進まない。 */
export const stepVerify = (copy) => verifyDb(copy);

/** 手順 2: 既存の DB と -wal / -shm を mv でよける（コピーではない。消さない）。よけたファイル名を返す。 */
export function stepMoveAside(dataDir, asideDir) {
  fs.mkdirSync(asideDir, { recursive: true });
  const moved = [];
  for (const n of DB_FILES) {
    if (!exists(path.join(dataDir, n))) continue;
    if (exists(path.join(asideDir, n))) throw new DrillRefused('move', `よけ先に ${n} が既にあります`);
    fs.renameSync(path.join(dataDir, n), path.join(asideDir, n));
    moved.push(n);
  }
  return moved;
}

/** 手順 3: 3 つとも無いことを確かめる（ls に当たる）。1 つでも残っていれば止める。何も変えない。 */
export function stepAssertNoneRemain(dataDir) {
  const left = DB_FILES.filter((n) => exists(path.join(dataDir, n)));
  if (left.length) throw new DrillRefused('assert-none', `置き先に残っています: ${left.join(', ')}`);
}

/**
 * 手順 4: 検査済みの写しを本名で置く。-wal / -shm は置かない。
 * 注意: 「一時名で書く → 検査 → 本名にする」は、手順書が今書いている形（本名へ直接 cp / mv）より安全な形の【提案】であり、製品の機能ではない。
 * 本名にするのは link（既にあれば EEXIST で失敗。rename と違い上書きしない）+ 一時名の削除。失敗時は一時名も消す。
 * options.onChunk(i) は試験用: 書き込みの途中に例外を注入する。options.afterWrite(tmp) は書いた後・検査の前の改変の注入。
 */
export function stepPlace(dataDir, copy, { onChunk, afterWrite, chunkBytes = 4096 } = {}) {
  stepAssertNoneRemain(dataDir); // 置く直前にも 3 つとも無いことを確かめる（手順 3 を省いても、ここで止まる）
  const dest = path.join(dataDir, DB_NAME);
  const tmp = `${dest}.restore-tmp-${process.pid}`;
  try {
    const src = fs.openSync(copy, 'r');
    const out = fs.openSync(tmp, 'wx', 0o600);
    try {
      const buf = Buffer.allocUnsafe(chunkBytes);
      for (let i = 0; ; i++) {
        const n = fs.readSync(src, buf, 0, chunkBytes, null);
        if (n === 0) break;
        onChunk?.(i);
        fs.writeSync(out, buf, 0, n);
      }
    } finally { fs.closeSync(src); fs.closeSync(out); }
    afterWrite?.(tmp);
    verifyDb(tmp); // 置いた写しそのものを検査する（持ち出し中・書き込み中の破損を拾う）
    fs.linkSync(tmp, dest);
  } finally {
    for (const s of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${tmp}${s}`, { force: true });
  }
  return dest;
}

/**
 * 手順 1〜4 の順（1 の「止める」は呼び出し側が DB を閉じる）。skip に 'move' を渡すと、手順 2 を忘れた操作を再現する。
 * 検査（verify）は置く段より前（失敗なら、よける段にも進まない = 既存の DB に触れない）。
 */
export function restoreByRunbook(dataDir, copy, asideDir, { skip = [], ...place } = {}) {
  stepVerify(copy);
  if (!skip.includes('move')) stepMoveAside(dataDir, asideDir);
  stepAssertNoneRemain(dataDir);
  return stepPlace(dataDir, copy, place);
}

// 旧い版（5）へ巻き戻す SQL。test/mesh-works.test.js の BACK_TO_V5 と同じもの（旧版の DB を作る正規の手段は無く、既存の移行の試験もこの方法）。
// 後の移行が増えたら、その取り消しをここと既存の試験の両方へ足す。
export const BACK_TO_V5 = 'DROP INDEX gen_jobs_quote; ALTER TABLE gen_jobs DROP COLUMN quote_id; DROP TABLE gen_quotes; DROP TABLE sim_usage; DROP TABLE mesh_versions; ALTER TABLE works DROP COLUMN content; PRAGMA user_version = 5;';
