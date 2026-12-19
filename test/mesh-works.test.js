// 生成メッシュの確定版を作品・版として持つデータ層（server/gen/mesh-works.js、migration 6）。保存 API の試験は gen-save.test.js。
// 資産の行は直接 DB に作る（生成・組み立てを通さない）。鍵・外部通信なし。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, SCHEMA_VERSION, WorkStore } from '../server/db.js';

// 版 5 相当へ戻す SQL（後の移行が増えたら、その分の取り消しをここへ足す）。版の数は SCHEMA_VERSION から取り、試験に数字を埋め込まない
const BACK_TO_V5 = 'ALTER TABLE gen_jobs DROP COLUMN ledger; DROP INDEX gen_jobs_quote; ALTER TABLE gen_jobs DROP COLUMN quote_id; DROP TABLE gen_quotes; DROP TABLE sim_usage; DROP TABLE ledger_halts; DROP TABLE ledger_overruns; ALTER TABLE usage DROP COLUMN holder; DROP TABLE mesh_versions; ALTER TABLE works DROP COLUMN content; PRAGMA user_version = 5;';
const NEWER = SCHEMA_VERSION + 1;
import { AppError } from '../server/errors.js';
import { assetToken } from '../server/gen/token.js';
import { appendMeshVersion, meshSnapshot, meshVersionView, meshWorkView, MESH_VERSION_SNAPSHOT_MAX, PRINTER_NAME_MAX, readMeshVersion, restateKey, versionDifference } from '../server/gen/mesh-works.js';
import { MATERIAL_IDS, defaultSpec } from '../shared/spec.js';
import { startServer } from '../server/index.js';
import { startTestApp } from './helpers.js';

const SHA = 'a'.repeat(64);
const SHAPE = 'b'.repeat(64);
const AT = '2026-12-12T00:00:00.000Z';
const ID = '11111111-1111-4111-8111-111111111111';

const makeAsset = (to = 90, extra = {}) => ({
  format: 'form-mesh-asset', version: 1, name: 'テスト像', material: MATERIAL_IDS[0], color: '#aabbcc',
  source: { tier: 'creative', provider: 'mock-creative', model: 'mock', mock: true, prompt: '像', image: false, jobId: 'job-1', createdAt: AT, costUsd: 0, license: null },
  original: { sha256: SHA, format: 'stl', bytes: 10, vertices: 8, triangles: 12, size: [1, 1, 1] },
  operations: [{ op: 'scale', axis: 'longest', to }],
  ...extra,
});
const report = () => ({
  level: 'warn', issues: [{ id: 'filled_large', level: 'warn', text: 'ほぼ全面を塞ぎました（本文）' }, { id: 'e', level: 'ok', text: 'x' }], unverified: ['印刷できるかどうか'],
  metrics: { dimensions: [90, 90, 90], triangles: 12, vertices: 8, volumeMm3: 1000, meanThicknessMm: 3 },
  selfIntersection: { status: 'clear', count: 0, pairs: [[1, 2]], tested: 12, degenerate: 0 },
});
const printer = { name: 'X2D', build: [256, 256, 256] };

function setup(assetId = ID, asset = makeAsset()) {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO mesh_originals (sha256, format, data, created_at) VALUES (?, 'stl', x'00', 't')").run(SHA);
  putAsset(db, assetId, asset);
  return db;
}
function putAsset(db, assetId, asset, updatedAt = 't1') {
  db.prepare('INSERT OR REPLACE INTO mesh_assets (id, original_sha256, doc_json, created_at, updated_at, confirmed_json) VALUES (?, ?, ?, ?, ?, NULL)').run(assetId, SHA, JSON.stringify(asset), 't', updatedAt);
}
const expectOf = (db, assetId = ID) => { const r = db.prepare('SELECT doc_json, updated_at, confirmed_json FROM mesh_assets WHERE id = ?').get(assetId); return { doc_json: r.doc_json, updated_at: r.updated_at, confirmed_json: r.confirmed_json }; };
const snapshotOf = (asset, at = AT, assetId = ID) => meshSnapshot({ assetId, asset, token: assetToken(asset), shape: SHAPE, report: report(), printer, confirmedAt: AT, savedAt: at });
function append(db, { asset = makeAsset(), workId = null, baseSeq, at = AT, assetId = ID, expect, name = asset.name } = {}) {
  return appendMeshVersion(db, {
    assetId, expect: expect ?? expectOf(db, assetId), workId, baseSeq, token: assetToken(asset), shape: SHAPE, originalSha256: SHA, snapshotJson: snapshotOf(asset, at, assetId), name, at,
  });
}
const dump = (db) => JSON.stringify(['works', 'mesh_versions', 'mesh_assets', 'versions'].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof AppError, String(e)); return `${e.status} ${e.code}`; } return 'ok'; };

test('追記: 新規作成（作品 1 件 content=mesh、版 seq 1）と、版の読み戻し', () => {
  const db = setup();
  const r = append(db);
  assert.equal(r.created, true);
  const work = meshWorkView(db, r.workId);
  assert.deepEqual(work, { id: r.workId, name: 'テスト像', content: 'mesh', createdAt: AT, updatedAt: AT, versionCount: 1 });
  const row = db.prepare('SELECT * FROM mesh_versions WHERE work_id = ?').get(r.workId);
  assert.equal(row.seq, 1);
  const v = meshVersionView(row);
  assert.equal(v.id, r.versionId);
  assert.deepEqual(v.operations, [{ op: 'scale', axis: 'longest', to: 90 }]);
  assert.equal(v.check.level, 'warn');
  assert.equal(meshWorkView(db, 'nope'), null);
});

test('追記: 既存の作品へ seq+1。updated_at は更新され、名前は変わらない。冪等（同じ token の再送）で版は増えない', () => {
  const db = setup();
  const first = append(db);
  const asset2 = makeAsset(70, { name: '別の名前' });
  putAsset(db, ID, asset2, 't2');
  const second = append(db, { asset: asset2, workId: first.workId, baseSeq: 1, at: '2026-12-13T00:00:00.000Z' });
  assert.deepEqual([second.created, second.workId], [true, first.workId]);
  const work = meshWorkView(db, first.workId);
  assert.deepEqual([work.versionCount, work.name, work.updatedAt, work.createdAt], [2, 'テスト像', '2026-12-13T00:00:00.000Z', AT]);
  // 再送: 同じ token・古い baseSeq でも、最新の版が同じ token なら既存の版を返す（何も書かない）
  const before = dump(db);
  const again = append(db, { asset: asset2, workId: first.workId, baseSeq: 1 });
  assert.deepEqual([again.created, again.versionId], [false, second.versionId]);
  assert.equal(dump(db), before);
  // 新規作成の再送（workId null）も同じ作品の最新の版を返す
  const dup = append(db, { asset: asset2 });
  assert.deepEqual([dup.created, dup.workId, dup.versionId], [false, first.workId, second.versionId]);
  assert.equal(dump(db), before);
  // 最新の版でなくなった token を保存し直すと、新しい版になる（前の形に戻す）
  putAsset(db, ID, makeAsset(), 't3');
  const back = append(db, { workId: first.workId, baseSeq: 2 });
  assert.equal(back.created, true);
  assert.equal(meshWorkView(db, first.workId).versionCount, 3);
});

test('追記: 古い baseSeq は 409 conflict、資産の行が変わっていたら 409 conflict。どちらも何も書かない', () => {
  const db = setup();
  const first = append(db);
  const asset2 = makeAsset(70);
  putAsset(db, ID, asset2, 't2');
  append(db, { asset: asset2, workId: first.workId, baseSeq: 1 });
  const asset3 = makeAsset(60);
  putAsset(db, ID, asset3, 't3');
  let before = dump(db);
  assert.equal(code(() => append(db, { asset: asset3, workId: first.workId, baseSeq: 1 })), '409 conflict');
  assert.equal(dump(db), before);
  // 組み立てを待つ間に別の書き込みが入った: expect と行が違う（3 つの値のどれでも）
  for (const change of [
    (d) => d.prepare("UPDATE mesh_assets SET updated_at = 'zz'").run(),
    (d) => d.prepare("UPDATE mesh_assets SET doc_json = doc_json || ' '").run(),
    (d) => d.prepare("UPDATE mesh_assets SET confirmed_json = '{}'").run(),
  ]) {
    const d = setup();
    const w = append(d);
    const stale = expectOf(d);
    change(d);
    before = dump(d);
    assert.equal(code(() => append(d, { asset: makeAsset(50), workId: w.workId, baseSeq: 1, expect: stale })), '409 conflict');
    assert.equal(code(() => append(d, { asset: makeAsset(50), expect: stale })), '409 conflict');
    assert.equal(dump(d), before);
  }
});

test('追記: 別の資産の作品は 409 asset_mismatch、作品が無い・設計の作品は 404、資産が無いのも 404。何も書かない', () => {
  const db = setup();
  const first = append(db);
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const other = makeAsset(50, { name: '別の像' });
  putAsset(db, OTHER, other);
  let before = dump(db);
  assert.equal(code(() => append(db, { asset: other, assetId: OTHER, workId: first.workId, baseSeq: 1 })), '409 asset_mismatch');
  assert.equal(code(() => append(db, { workId: '33333333-3333-4333-8333-333333333333', baseSeq: 1 })), '404 not_found');
  assert.equal(code(() => append(db, { workId: 'not-a-uuid', baseSeq: 1 })), '404 not_found');
  assert.equal(code(() => append(db, { assetId: '44444444-4444-4444-8444-444444444444', expect: expectOf(db), workId: null })), '404 not_found');
  const design = new WorkStore(db).create({ spec: defaultSpec(), source: 'manual' });
  before = dump(db);
  assert.equal(code(() => append(db, { workId: design.id, baseSeq: 1 })), '404 not_found');
  assert.equal(dump(db), before);
});

test('snapshot: 長いプリンター名は読む側の上限（PRINTER_NAME_MAX）に切り詰めて写す（保存が 500 にならない）', () => {
  const asset = makeAsset();
  const json = meshSnapshot({ assetId: ID, asset, token: assetToken(asset), shape: SHAPE, report: report(), printer: { name: 'P'.repeat(200), build: [1, 2, 3] }, confirmedAt: AT, savedAt: AT });
  assert.equal(JSON.parse(json).printer.name.length, PRINTER_NAME_MAX);
  assert.ok(readMeshVersion({ id: 'x', seq: 1, asset_id: ID, original_sha256: SHA, token: assetToken(asset), shape: SHAPE, snapshot_json: json, created_at: AT }));
});

test('追記: 失敗したら何も書かれない（版の挿入で失敗 → 作品の行も残らない。トランザクションも閉じている）', () => {
  const db = setup();
  const before = dump(db);
  assert.throws(() => appendMeshVersion(db, { assetId: ID, expect: expectOf(db), workId: null, token: 'short', shape: SHAPE, originalSha256: SHA, snapshotJson: '{}', name: 'x', at: AT }));
  assert.equal(dump(db), before);
  assert.throws(() => appendMeshVersion(db, { assetId: ID, expect: expectOf(db), workId: null, token: assetToken(makeAsset()), shape: SHAPE, originalSha256: 'f'.repeat(64), snapshotJson: '{}', name: 'x', at: AT }));
  assert.equal(dump(db), before);
  assert.equal(append(db).created, true);
});

test('追記: 書く写しが列・名前と食い違えば、何も書かずに 500（読めない版を残さない）', () => {
  const db = setup();
  const asset = makeAsset();
  const good = { assetId: ID, expect: expectOf(db), workId: null, token: assetToken(asset), shape: SHAPE, originalSha256: SHA, snapshotJson: snapshotOf(asset), name: asset.name, at: AT };
  const before = dump(db);
  for (const bad of [{ snapshotJson: '{}' }, { name: '' }, { name: '別の名前' }, { at: 'not-a-time' }, { at: '2026-12-13T00:00:00.000Z' }, { shape: 'c'.repeat(64) }, { token: 'c'.repeat(64) }, { assetId: '22222222-2222-4222-8222-222222222222' }]) {
    assert.throws(() => appendMeshVersion(db, { ...good, ...bad }), (e) => e instanceof AppError && e.status === 500, JSON.stringify(bad));
    assert.equal(dump(db), before);
  }
  assert.equal(appendMeshVersion(db, good).created, true);
});

test('追記: 1 資産 = 1 作品。v1=T, v2=T2 のあとに workId null で T を送ると、新しい作品は作らず 409 work_exists（同じ token が最新の版なら冪等）', () => {
  const db = setup();
  const T = makeAsset();
  const first = append(db);
  const T2 = makeAsset(70);
  putAsset(db, ID, T2, 't2');
  append(db, { asset: T2, workId: first.workId, baseSeq: 1 });
  putAsset(db, ID, T, 't3');
  const before = dump(db);
  assert.equal(code(() => append(db, { asset: T })), '409 work_exists');
  assert.equal(code(() => append(db, { asset: makeAsset(50) })), '409 work_exists');
  assert.equal(dump(db), before);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM works WHERE content = 'mesh'").get().n, 1);
  putAsset(db, ID, T2, 't4');
  assert.equal(append(db, { asset: T2 }).created, false); // 最新の版と同じ token は従来どおり既存の版を返す
});

test('壊れた行（数値）: 負の値は読まない', () => {
  const db = setup();
  const row = db.prepare('SELECT * FROM mesh_versions WHERE id = ?').get(append(db).versionId);
  const snap = JSON.parse(row.snapshot_json);
  for (const mutate of [(s) => { s.check.dimensions[0] = -1; }, (s) => { s.printer.build[2] = -5; }, (s) => { s.check.volumeMm3 = -1; }, (s) => { s.check.meanThicknessMm = -0.1; }, (s) => { s.check.triangles = -1; }]) {
    const s = structuredClone(snap);
    mutate(s);
    assert.equal(readMeshVersion({ ...row, snapshot_json: JSON.stringify(s) }), null);
  }
});

test('壊れた行: 余計なキー・token が列と違う・不正な asset・JSON でない・上限超えは readMeshVersion が null、meshVersionView は 500 version_broken', () => {
  const db = setup();
  const r = append(db);
  const row = db.prepare('SELECT * FROM mesh_versions WHERE id = ?').get(r.versionId);
  assert.ok(readMeshVersion(row));
  const snap = JSON.parse(row.snapshot_json);
  const bad = (changes) => ({ ...row, ...changes });
  const withSnap = (mutate) => { const s = structuredClone(snap); mutate(s); return bad({ snapshot_json: JSON.stringify(s) }); };
  const cases = [
    withSnap((s) => { s.extra = 1; }),
    withSnap((s) => { s.check.pairs = []; }),
    withSnap((s) => { delete s.printer.build; }),
    withSnap((s) => { s.format = 'x'; }),
    withSnap((s) => { s.token = 'c'.repeat(64); }),
    withSnap((s) => { s.asset.color = 'red'; }),
    withSnap((s) => { s.asset.operations[0].to = 70; }),
    withSnap((s) => { s.check.triangles = Infinity; }),
    withSnap((s) => { s.check.warnings = new Array(17).fill('a'); }),
    withSnap((s) => { s.confirmedAt = 'x'.repeat(41); }),
    bad({ token: 'c'.repeat(64) }),
    bad({ shape: 'c'.repeat(64) }),
    bad({ original_sha256: 'c'.repeat(64) }),
    bad({ created_at: 'later' }),
    bad({ snapshot_json: '{' }),
    bad({ snapshot_json: null }),
    bad({ snapshot_json: ' '.repeat(MESH_VERSION_SNAPSHOT_MAX + 1) }),
    bad({ seq: 0 }),
    null,
  ];
  cases.forEach((c, i) => assert.equal(readMeshVersion(c), null, `case ${i}`));
  assert.throws(() => meshVersionView(cases[0]), (e) => e.status === 500 && e.code === 'version_broken');
  db.prepare('UPDATE mesh_versions SET snapshot_json = ? WHERE id = ?').run('{', r.versionId);
  assert.equal(code(() => meshVersionView(db.prepare('SELECT * FROM mesh_versions').get())), '500 version_broken');
});

test('snapshot: pairs と issue の文を含まず、来歴・printer・check を持ち、上限未満。上限超え・読み戻せないものは書かない', () => {
  const asset = makeAsset();
  const json = snapshotOf(asset);
  assert.ok(json.length < MESH_VERSION_SNAPSHOT_MAX);
  assert.ok(!json.includes('pairs') && !json.includes('塞ぎました'));
  const s = JSON.parse(json);
  assert.deepEqual(s.check.warnings, ['filled_large']);
  assert.deepEqual(s.check.selfIntersection, { status: 'clear', tested: 12, degenerate: 0 });
  assert.deepEqual(s.printer, printer);
  assert.deepEqual([s.asset.source.mock, s.asset.source.provider, s.asset.source.tier, s.asset.source.jobId], [true, 'mock-creative', 'creative', 'job-1']);
  assert.equal(s.savedAt, AT);
  const huge = { ...makeAsset(), source: { ...makeAsset().source, prompt: 'あ'.repeat(500) } };
  assert.ok(snapshotOf(huge).length < MESH_VERSION_SNAPSHOT_MAX);
  const many = report();
  many.unverified = new Array(40).fill('x'.repeat(200));
  assert.ok(JSON.parse(meshSnapshot({ assetId: ID, asset, token: assetToken(asset), shape: SHAPE, report: many, printer, confirmedAt: AT, savedAt: AT })).check.unverified.length <= 16);
  const long = report();
  long.unverified = ['x'.repeat(40000)];
  assert.throws(() => meshSnapshot({ assetId: ID, asset, token: assetToken(asset), shape: SHAPE, report: long, printer, confirmedAt: AT, savedAt: AT }));
  const errorReport = { ...report(), level: 'error' };
  assert.throws(() => meshSnapshot({ assetId: ID, asset, token: assetToken(asset), shape: SHAPE, report: errorReport, printer, confirmedAt: AT, savedAt: AT }));
});

test('既存の作品 API は変わらない: メッシュ作品は一覧に出ず、個別の操作は 404 で行も変わらない。設計の作品の応答に content は無い', async () => {
  const app = await startTestApp();
  try {
    const spec = defaultSpec();
    const created = await app.call('POST', '/api/works', { spec, source: 'manual' });
    assert.equal(created.status, 201);
    assert.ok(!('content' in created.data.work));
    const listBefore = await app.call('GET', '/api/works');
    const getBefore = await app.call('GET', `/api/works/${created.data.work.id}`);
    assert.ok(!('content' in getBefore.data.work));
    // メッシュ作品を直接作る
    app.db.prepare("INSERT INTO mesh_originals (sha256, format, data, created_at) VALUES (?, 'stl', x'00', 't')").run(SHA);
    putAsset(app.db, ID, makeAsset());
    const mesh = append(app.db);
    const list = await app.call('GET', '/api/works');
    assert.deepEqual([list.status, list.data], [200, listBefore.data]);
    assert.deepEqual((await app.call('GET', `/api/works/${created.data.work.id}`)).data, getBefore.data);
    const before = dump(app.db);
    const base = `/api/works/${mesh.workId}`;
    const results = [
      await app.call('GET', base),
      await app.call('PATCH', base, { name: 'x' }),
      await app.call('DELETE', base),
      await app.call('POST', `${base}/versions`, { spec, source: 'manual' }),
      await app.call('GET', `${base}/model.stl`),
    ];
    assert.deepEqual(results.map((r) => [r.status, r.data.error?.code ?? r.data.code]), results.map(() => [404, 'not_found']));
    assert.equal(dump(app.db), before);
    // 設計の作品の操作は従来どおり
    assert.equal((await app.call('PATCH', `/api/works/${created.data.work.id}`, { name: '改名' })).status, 200);
    assert.equal((await app.call('DELETE', `/api/works/${created.data.work.id}`)).status, 200);
  } finally { await app.close(); }
});

test('移行: user_version 5 相当の DB を開くと 6 になり、既存の作品は content=design・一覧は同じ。開き直しても何もしない', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-migrate-'));
  const file = path.join(dir, 'old.sqlite');
  try {
    const db = openDb(file);
    db.exec(BACK_TO_V5);
    db.prepare("INSERT INTO works (id, name, created_at, updated_at) VALUES ('w', '古い作品', 't', 't')").run();
    db.prepare("INSERT INTO versions (id, work_id, seq, spec_json, source, created_at) VALUES ('v', 'w', 1, ?, 'manual', 't')").run(JSON.stringify(defaultSpec()));
    db.close();
    let listed;
    for (let i = 0; i < 2; i += 1) {
      const reopened = openDb(file);
      assert.equal(reopened.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(reopened.prepare("SELECT content FROM works WHERE id = 'w'").get().content, 'design');
      assert.equal(reopened.prepare('SELECT COUNT(*) AS n FROM mesh_versions').get().n, 0);
      const list = new WorkStore(reopened).list();
      assert.equal(list.length, 1);
      if (listed) assert.deepEqual(list, listed);
      listed = list;
      reopened.close();
    }
    // DEFAULT が効いている: content を書かない INSERT は design になる
    const again = openDb(file);
    again.prepare("INSERT INTO works (id, name, created_at, updated_at) VALUES ('x', 'n', 't', 't')").run();
    assert.equal(again.prepare("SELECT content FROM works WHERE id = 'x'").get().content, 'design');
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('移行: DB の版がコードより新しければ開かない（古いコードで新しい DB を壊さない）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-migrate-'));
  const file = path.join(dir, 'new.sqlite');
  try {
    const db = openDb(file);
    db.exec(`PRAGMA user_version = ${NEWER}`);
    db.close();
    assert.throws(() => openDb(file), /新しい/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const countOf = (db, sql) => db.prepare(sql).get().n;

test('移行: 新しい版の DB は開かず、中身も版も変えず、接続を閉じる。サーバーの起動も失敗する（握りつぶさない）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-newer-'));
  const file = path.join(dir, 'newer.sqlite');
  try {
    const db = openDb(file);
    db.prepare("INSERT INTO works (id, name, created_at, updated_at) VALUES ('w', '作品', 't', 't')").run();
    db.exec(`PRAGMA user_version = ${NEWER}`);
    const before = dump(db);
    db.close();
    const bytes = readFileSync(file);
    assert.throws(() => openDb(file), new RegExp(`DB の版（${NEWER}）.*新しい`));
    // 接続が閉じられている: 最後の接続が閉じれば WAL の補助ファイルは消える
    assert.equal(existsSync(`${file}-wal`), false);
    assert.equal(existsSync(`${file}-shm`), false);
    assert.deepEqual(readFileSync(file), bytes);
    const check = new (await import('node:sqlite')).DatabaseSync(file);
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, NEWER);
    assert.equal(JSON.stringify(['works', 'mesh_versions', 'mesh_assets', 'versions'].map((t) => check.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all())), before);
    check.close();
    // 起動経路: openDb の例外はそのまま startServer の失敗になる
    await assert.rejects(startServer({ FORM_PORT: '0', FORM_DB_FILE: file }, { log: () => {} }), new RegExp(`DB の版（${NEWER}）`));
    assert.deepEqual(readFileSync(file), bytes);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('移行: 新しい版の DB が WAL 以外の記録方式でも、拒否の前に記録方式を変えない（ファイルのバイト列も、開き直したときの方式も同じ）', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(path.join(tmpdir(), 'form-newer-delete-'));
  const file = path.join(dir, 'newer.sqlite');
  try {
    const db = new DatabaseSync(file); // openDb を通さない = WAL にしていない DB（別の道具で作った・戻したファイルを想定）
    assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
    db.exec(`CREATE TABLE t (x); INSERT INTO t VALUES (1); PRAGMA user_version = ${NEWER}`);
    db.close();
    const bytes = readFileSync(file);
    assert.throws(() => openDb(file), new RegExp(`DB の版（${NEWER}）.*新しい`));
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(existsSync(`${file}-wal`), false);
    assert.equal(existsSync(`${file}-shm`), false);
    const check = new DatabaseSync(file);
    assert.equal(check.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, NEWER);
    check.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('復元: 版 5 相当の DB をコピーしてバックアップ → 移行（6）・メッシュ作品を保存 → バックアップを戻すと、設計作品は読め、移行が再び当たり、メッシュ作品は無い', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-restore-'));
  const file = path.join(dir, 'live.sqlite');
  const backup = path.join(dir, 'backup.sqlite');
  try {
    const old = openDb(file);
    old.exec(BACK_TO_V5);
    old.prepare("INSERT INTO works (id, name, created_at, updated_at) VALUES ('w', '設計作品', 't', 't')").run();
    old.prepare("INSERT INTO versions (id, work_id, seq, spec_json, source, created_at) VALUES ('v', 'w', 1, ?, 'manual', 't')").run(JSON.stringify(defaultSpec()));
    old.close(); // 閉じてから（WAL を本体へ書き戻して）コピーする = サーバー停止中のバックアップ
    assert.equal(existsSync(`${file}-wal`), false);
    copyFileSync(file, backup);

    // 現行コードで移行し、メッシュ作品を保存する
    const db = openDb(file);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    db.prepare("INSERT INTO mesh_originals (sha256, format, data, created_at) VALUES (?, 'stl', x'00', 't')").run(SHA);
    putAsset(db, ID, makeAsset());
    const saved = append(db);
    assert.equal(meshWorkView(db, saved.workId).content, 'mesh');
    assert.equal(countOf(db, "SELECT COUNT(*) AS n FROM works WHERE content = 'mesh'"), 1);
    db.close();

    // バックアップを戻す（-wal / -shm は残さない）
    for (const suffix of ['-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
    copyFileSync(backup, file);

    const restored = openDb(file);
    assert.equal(restored.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION); // 移行が再び当たった
    assert.equal(countOf(restored, "SELECT COUNT(*) AS n FROM works WHERE content = 'mesh'"), 0);
    assert.equal(countOf(restored, 'SELECT COUNT(*) AS n FROM mesh_versions'), 0);
    assert.equal(countOf(restored, 'SELECT COUNT(*) AS n FROM mesh_assets'), 0);
    const list = new WorkStore(restored).list();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'w');
    assert.equal(list[0].name, '設計作品');
    assert.deepEqual(new WorkStore(restored).get('w').versions.at(-1).spec, defaultSpec());
    restored.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('追記: 壊れた最新の版の上には積まない（500 version_broken。何も書かない）。再送も同じ', () => {
  const db = setup();
  const first = append(db);
  db.prepare("UPDATE mesh_versions SET snapshot_json = '{broken'").run();
  const next = makeAsset(70);
  putAsset(db, ID, next, 't2');
  const before = dump(db);
  assert.equal(code(() => append(db, { asset: next, workId: first.workId, baseSeq: 1 })), '500 version_broken');
  assert.equal(code(() => append(db)), '500 version_broken');
  assert.equal(dump(db), before);
});

test('追記: 再送は既存の版の中身を照合する（shape・printer・check が違えば 409 version_mismatch。保存時刻の違いは許す）', () => {
  const db = setup();
  const first = append(db);
  assert.equal(append(db, { at: '2026-12-13T01:00:00.000Z' }).created, false);
  assert.equal(append(db, { workId: first.workId, baseSeq: 1, at: '2026-12-13T01:00:00.000Z' }).created, false);
  const row = db.prepare('SELECT id, snapshot_json FROM mesh_versions').get();
  const snap = JSON.parse(row.snapshot_json);
  snap.printer.name = '別';
  db.prepare('UPDATE mesh_versions SET snapshot_json = ? WHERE id = ?').run(JSON.stringify(snap), row.id);
  const before = dump(db);
  assert.equal(code(() => append(db)), '409 version_mismatch');
  assert.equal(code(() => append(db, { workId: first.workId, baseSeq: 1 })), '409 version_mismatch');
  assert.equal(dump(db), before);
});

// ---- 再保存（restate）: 版の違いの分類・照合キー・旧い版との互換（HTTP の通しは gen-save-restate.test.js）----

// 現在の形式（form-mesh-version v1）の写しを固定した文字列。meshSnapshot の出力を貼ったもの（作り直さない。形式が変わったら、この試験が落ちる）
const FIXED_TOKEN = '3cfaaa81afcac8fd85a0e5011823a16427127dd48fd3719cb9f2f5d4f344d6e9';
const FIXED_SNAPSHOT = '{"format":"form-mesh-version","v":1,"assetId":"11111111-1111-4111-8111-111111111111","token":"3cfaaa81afcac8fd85a0e5011823a16427127dd48fd3719cb9f2f5d4f344d6e9","shape":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","asset":{"format":"form-mesh-asset","version":1,"name":"テスト像","material":"PLA","color":"#aabbcc","source":{"tier":"creative","provider":"mock-creative","model":"mock","mock":true,"prompt":"像","image":false,"jobId":"job-1","createdAt":"2026-12-12T00:00:00.000Z","costUsd":0,"license":null},"original":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","format":"stl","bytes":10,"vertices":8,"triangles":12,"size":[1,1,1]},"operations":[{"op":"scale","axis":"longest","to":90}]},"check":{"level":"warn","warnings":["filled_large"],"unverified":["印刷できるかどうか"],"dimensions":[90,90,90],"triangles":12,"vertices":8,"volumeMm3":1000,"meanThicknessMm":3,"selfIntersection":{"status":"clear","tested":12,"degenerate":0}},"printer":{"name":"X2D","build":[256,256,256]},"confirmedAt":"2026-12-12T00:00:00.000Z","savedAt":"2026-12-12T00:00:00.000Z"}';
const TOP_KEYS_NOW = ['format', 'v', 'assetId', 'token', 'shape', 'asset', 'check', 'printer', 'confirmedAt', 'savedAt'];

test('restate 24 旧い版との互換: 固定の写しを読める。その版の上で restate が通り、追記した写しのキー集合は変わらない', () => {
  const db = setup();
  assert.equal(assetToken(makeAsset()), FIXED_TOKEN, '前提: 固定の写しの token は、この資産から決まる値');
  const workId = '22222222-2222-4222-8222-222222222222';
  db.prepare("INSERT INTO works (id, name, created_at, updated_at, content) VALUES (?, 'テスト像', ?, ?, 'mesh')").run(workId, AT, AT);
  db.prepare('INSERT INTO mesh_versions (id, work_id, seq, asset_id, original_sha256, token, shape, snapshot_json, created_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)')
    .run('33333333-3333-4333-8333-333333333333', workId, ID, SHA, FIXED_TOKEN, SHAPE, FIXED_SNAPSHOT, AT);
  const row = db.prepare('SELECT * FROM mesh_versions WHERE seq = 1').get();
  const existing = readMeshVersion(row);
  assert.ok(existing, '固定の写しを読める');
  assert.deepEqual([existing.token, existing.check.level, existing.printer.name], [FIXED_TOKEN, 'warn', 'X2D']);
  assert.deepEqual(Object.keys(JSON.parse(FIXED_SNAPSHOT)), TOP_KEYS_NOW);
  // いまの写し（プリンターだけが違う）を作り、その版の上へ restate で積む
  const at = '2026-12-13T00:00:00.000Z';
  const asset = makeAsset();
  const snapshotJson = meshSnapshot({ assetId: ID, asset, token: FIXED_TOKEN, shape: SHAPE, report: report(), printer: { name: '別機', build: [200, 200, 200] }, confirmedAt: at, savedAt: at });
  const written = readMeshVersion({ id: 'x', seq: 1, asset_id: ID, original_sha256: SHA, token: FIXED_TOKEN, shape: SHAPE, snapshot_json: snapshotJson, created_at: at });
  assert.deepEqual(versionDifference(existing, written), { kinds: ['printer'], checkFields: [], other: false });
  const key = restateKey(workId, existing, written);
  assert.match(key, /^[0-9a-f]{64}$/);
  const args = { assetId: ID, expect: expectOf(db), workId, baseSeq: 1, token: FIXED_TOKEN, shape: SHAPE, originalSha256: SHA, snapshotJson, name: asset.name, at };
  const before = dump(db);
  assert.equal(code(() => appendMeshVersion(db, { ...args, restate: '0'.repeat(64) })), '409 restate_stale', '違うキーは通らない');
  assert.equal(dump(db), before);
  const done = appendMeshVersion(db, { ...args, restate: key });
  assert.deepEqual([done.created, done.workId], [true, workId]);
  const seq2 = db.prepare('SELECT * FROM mesh_versions WHERE seq = 2').get();
  assert.deepEqual(Object.keys(JSON.parse(seq2.snapshot_json)), TOP_KEYS_NOW, '追記した写しのキー集合は変わらない');
  assert.equal(db.prepare('SELECT snapshot_json FROM mesh_versions WHERE seq = 1').get().snapshot_json, FIXED_SNAPSHOT, '既存の行は書き換えない');
  assert.equal(meshWorkView(db, workId).updatedAt, at);
  // 同じ要求の再送は 200 相当（created: false）で、行は増えない
  const again = appendMeshVersion(db, { ...args, restate: key });
  assert.deepEqual([again.created, again.versionId], [false, done.versionId]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mesh_versions').get().n, 2);
});

test('restate: 違いの分類（shape・check・printer と、それ以外＝other）とキーの性質（時刻に依らず、中身・最新の版・作品で変わる）', () => {
  const asset = makeAsset();
  const mk = (edit, at = AT) => {
    const snap = JSON.parse(snapshotOf(asset, at));
    edit(snap);
    return readMeshVersion({ id: 'x', seq: 1, asset_id: ID, original_sha256: SHA, token: snap.token, shape: snap.shape, snapshot_json: JSON.stringify(snap), created_at: at });
  };
  const base = mk(() => {});
  assert.deepEqual(versionDifference(base, mk(() => {}, '2027-01-01T00:00:00.000Z')), { kinds: [], checkFields: [], other: false }, '時刻（savedAt）は違いではない');
  assert.deepEqual(versionDifference(base, mk((s) => { s.confirmedAt = '2027-01-01T00:00:00.000Z'; })), { kinds: [], checkFields: [], other: false }, 'confirmedAt は違いではない');
  const shape = mk((s) => { s.shape = 'c'.repeat(64); });
  assert.deepEqual(versionDifference(base, shape), { kinds: ['shape'], checkFields: [], other: false });
  assert.deepEqual(versionDifference(base, mk((s) => { s.check.level = 'ok'; s.check.dimensions = [1, 2, 3]; })), { kinds: ['check'], checkFields: ['level', 'dimensions'], other: false });
  assert.deepEqual(versionDifference(base, mk((s) => { s.printer.name = 'Y'; s.shape = 'c'.repeat(64); })).kinds, ['shape', 'printer'], '並びは shape・check・printer の順');
  for (const [label, edit] of Object.entries({
    name: (s) => { s.asset.name = '別名'; }, color: (s) => { s.asset.color = '#000000'; }, source: (s) => { s.asset.source.prompt = '別'; },
  })) {
    const d = versionDifference(base, mk(edit));
    assert.equal(d.other, true, label);
  }
  assert.equal(versionDifference(base, mk((s) => { s.asset.name = '別名'; s.printer.name = 'Y'; })).other, true, 'other は 3 種類の違いと同時でも立つ');
  // キー
  const w = '22222222-2222-4222-8222-222222222222';
  const k = restateKey(w, base, shape);
  assert.equal(restateKey(w, base, mk((s) => { s.shape = 'c'.repeat(64); }, '2027-01-01T00:00:00.000Z')), k, '時刻が変わってもキーは同じ');
  assert.notEqual(restateKey(w, base, mk((s) => { s.shape = 'd'.repeat(64); })), k, 'いまの形が変わればキーも変わる');
  assert.notEqual(restateKey(w, mk((s) => { s.printer.name = 'Z'; }), shape), k, '最新の版が変わればキーも変わる');
  assert.notEqual(restateKey('33333333-3333-4333-8333-333333333333', base, shape), k, '作品が変わればキーも変わる');
  assert.notEqual(restateKey(w, { ...base, id: 'other', seq: 1 }, shape), k, '最新の版の id が変わればキーも変わる');
  assert.notEqual(restateKey(w, { ...base, seq: 2 }, shape), k, '最新の版の seq が変わればキーも変わる');
});

// appendMeshVersion を直接呼ぶ（GenJobs の事前の断りを通らない経路。トランザクションの中の判定そのものを確かめる）
const PB = { name: '別機 B', build: [200, 200, 200] };
const PC = { name: '別機 C', build: [180, 180, 180] };
const snapWith = (asset, p, at) => meshSnapshot({ assetId: ID, asset, token: assetToken(asset), shape: SHAPE, report: report(), printer: p, confirmedAt: AT, savedAt: at });
const writtenWith = (asset, p, at) => readMeshVersion({ id: 'x', seq: 1, asset_id: ID, original_sha256: SHA, token: assetToken(asset), shape: SHAPE, snapshot_json: snapWith(asset, p, at), created_at: at });
const headRow = (db, workId, seq) => db.prepare('SELECT * FROM mesh_versions WHERE work_id = ? AND seq = ?').get(workId, seq);
const keyFor = (db, workId, seq, asset, p, at) => restateKey(workId, readMeshVersion(headRow(db, workId, seq)), writtenWith(asset, p, at));
const rArgs = (db, asset, workId, baseSeq, p, at, restate) => ({ assetId: ID, expect: expectOf(db), workId, baseSeq, token: assetToken(asset), shape: SHAPE, originalSha256: SHA, snapshotJson: snapWith(asset, p, at), name: asset.name, at, restate });
const T2 = '2026-12-13T00:00:00.000Z';
const T3 = '2026-12-14T00:00:00.000Z';
const T4 = '2026-12-15T00:00:00.000Z';

test('restate（直接）: 違いが無い・other・壊れた版・最新の token 違いは、正しいキーを持っていても書かない', () => {
  // 守るもの: トランザクションの中の判定そのもの（事前の断りに頼らない）。正しいキーがあっても通さない条件を、1 つずつ確かめる
  const asset = makeAsset();
  const mk = () => { const db = setup(); const first = append(db); return { db, workId: first.workId }; };
  { // 違いが無い（同じ printer）
    const { db, workId } = mk();
    const before = dump(db);
    assert.equal(code(() => appendMeshVersion(db, rArgs(db, asset, workId, 1, printer, T2, keyFor(db, workId, 1, asset, printer, T2)))), '409 restate_stale');
    assert.equal(dump(db), before);
  }
  { // other（資産の名前。token は名前に依らない）
    const { db, workId } = mk();
    const renamed = makeAsset(90, { name: '別の名前' });
    const before = dump(db);
    assert.equal(code(() => appendMeshVersion(db, rArgs(db, renamed, workId, 1, PB, T2, keyFor(db, workId, 1, renamed, PB, T2)))), '409 version_mismatch');
    assert.equal(dump(db), before);
  }
  { // 最新の版が壊れている
    const { db, workId } = mk();
    const key = keyFor(db, workId, 1, asset, PB, T2);
    db.prepare("UPDATE mesh_versions SET snapshot_json = '{broken'").run();
    const before = dump(db);
    assert.equal(code(() => appendMeshVersion(db, rArgs(db, asset, workId, 1, PB, T2, key))), '500 version_broken');
    assert.equal(dump(db), before);
  }
  { // 最新の版の token が、いまの token と違う（別の形の版が最新）
    const { db, workId } = mk();
    const asset2 = makeAsset(70);
    putAsset(db, ID, asset2, 't2');
    const before = dump(db);
    assert.equal(code(() => appendMeshVersion(db, rArgs(db, asset2, workId, 1, printer, T2, 'a'.repeat(64)))), '409 restate_stale');
    assert.equal(dump(db), before);
  }
});

test('restate（直接）: baseSeq+1 の再送の証明。prev・最新が壊れていれば 500、最新が中身違いなら 409、2 つ以上前の baseSeq は再送とみなさない', () => {
  // 守るもの: 再送の証明（最新の版が、この要求の結果として書かれたものである）が、3 つ揃ったときだけ成り立つ
  const asset = makeAsset();
  const db = setup();
  const workId = append(db).workId;
  const kB = keyFor(db, workId, 1, asset, PB, T2);
  const kC1 = keyFor(db, workId, 1, asset, PC, T2); // seq 1 から見た C のキー（あとで古い baseSeq のまま使う）
  assert.equal(appendMeshVersion(db, rArgs(db, asset, workId, 1, PB, T2, kB)).created, true); // seq 2（B）
  const ok = appendMeshVersion(db, rArgs(db, asset, workId, 1, PB, T3, kB));
  assert.equal(ok.created, false, '再送の証明が成り立つ');
  const before = dump(db);
  // 最新（B）と中身が違う C の要求は、キーが C のもの（seq 1 → C）でも再送とみなさない
  assert.equal(code(() => appendMeshVersion(db, rArgs(db, asset, workId, 1, PC, T3, kC1))), '409 conflict');
  assert.equal(dump(db), before);
  // seq 3（C）を積んだあとの、baseSeq 1 の要求は、最新の中身と同じでも再送とみなさない（2 つ以上前）
  const kC2 = keyFor(db, workId, 2, asset, PC, T3);
  assert.equal(appendMeshVersion(db, rArgs(db, asset, workId, 2, PC, T3, kC2)).created, true);
  const before3 = dump(db);
  assert.equal(code(() => appendMeshVersion(db, rArgs(db, asset, workId, 1, PC, T4, kC1))), '409 conflict');
  assert.equal(dump(db), before3);
  // 証明に使う最新が壊れている／prev が壊れている
  const ok2 = rArgs(db, asset, workId, 2, PC, T4, kC2);
  db.prepare("UPDATE mesh_versions SET snapshot_json = '{broken' WHERE seq = 3").run();
  const b1 = dump(db);
  assert.equal(code(() => appendMeshVersion(db, ok2)), '500 version_broken');
  assert.equal(dump(db), b1);
  const db2 = setup();
  const w2 = append(db2).workId;
  const k2 = keyFor(db2, w2, 1, asset, PB, T2);
  appendMeshVersion(db2, rArgs(db2, asset, w2, 1, PB, T2, k2));
  db2.prepare("UPDATE mesh_versions SET snapshot_json = '{broken' WHERE seq = 1").run();
  const b2 = dump(db2);
  assert.equal(code(() => appendMeshVersion(db2, rArgs(db2, asset, w2, 1, PB, T3, k2))), '500 version_broken');
  assert.equal(dump(db2), b2);
});
