// GET /api/gen/assets（資産の一覧）。読むだけで、組み立て・検査・タスク・DB への書き込みをしない。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inlineTasks, startTestApp } from './helpers.js';
import { openDb, SCHEMA_VERSION } from '../server/db.js';
import { AppError } from '../server/errors.js';
import { selfIntersections } from '../shared/mesh/intersect.js';

const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
const made = async (app, n) => (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `list-${String(n).padStart(4, '0')}` })).data.job.assetId;
const rows = (app) => app.db.prepare('SELECT * FROM mesh_assets ORDER BY id').all();

test('一覧: 0 件なら { assets: [], more: false }', async () => {
  const app = await startTestApp();
  try {
    const r = await app.call('GET', '/api/gen/assets');
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { assets: [], more: false });
    assert.equal(r.headers.get('cache-control'), 'no-store');
  } finally { await app.close(); }
});

test('一覧: 更新の新しい順（PUT した資産が先頭）。limit と more。項目は保存された資産から出す', async () => {
  const app = await startTestApp();
  try {
    const ids = [];
    for (let n = 1; n <= 3; n += 1) { ids.push(await made(app, n)); await wait(); }
    await app.call('PUT', `/api/gen/assets/${ids[0]}/operations`, { operations: scale(90) });
    const all = (await app.call('GET', '/api/gen/assets')).data;
    assert.deepEqual(all.assets.map((a) => a.id), [ids[0], ids[2], ids[1]]);
    assert.equal(all.more, false);
    const first = all.assets[0];
    assert.deepEqual(Object.keys(first).sort(), ['color', 'createdAt', 'hasConfirmed', 'id', 'material', 'mock', 'name', 'provider', 'sized', 'tier', 'triangles', 'updatedAt']);
    assert.equal(first.mock, true);
    assert.equal(first.tier, 'creative');
    assert.ok(first.triangles > 0);
    const two = (await app.call('GET', '/api/gen/assets?limit=2')).data;
    assert.deepEqual([two.assets.map((a) => a.id), two.more], [[ids[0], ids[2]], true]);
    const exact = (await app.call('GET', '/api/gen/assets?limit=3')).data;
    assert.deepEqual([exact.assets.length, exact.more], [3, false]);
    assert.equal((await app.call('GET', '/api/gen/assets?limit=1')).data.assets.length, 1);
  } finally { await app.close(); }
});

test('一覧: sized・hasConfirmed が、未指定・大きさ指定して確定・下書きで正しい', async () => {
  let fail = false;
  const app = await startTestApp({ selfIntersect: (mesh) => { if (fail) throw new AppError(504, 'task_timeout', 'x'); return selfIntersections(mesh); } });
  try {
    const plain = await made(app, 1);
    const confirmed = await made(app, 2);
    const draft = await made(app, 3);
    await app.call('PUT', `/api/gen/assets/${confirmed}/operations`, { operations: scale(90) });
    fail = true;
    await app.call('PUT', `/api/gen/assets/${draft}/operations`, { operations: scale(95) });
    fail = false;
    const byId = Object.fromEntries((await app.call('GET', '/api/gen/assets')).data.assets.map((a) => [a.id, a]));
    assert.deepEqual([byId[plain].sized, byId[plain].hasConfirmed], [false, false]);
    assert.deepEqual([byId[confirmed].sized, byId[confirmed].hasConfirmed], [true, true]);
    assert.deepEqual([byId[draft].sized, byId[draft].hasConfirmed], [true, false]);
  } finally { await app.close(); }
});

test('一覧: GET の前後で mesh_assets の全行が変わらず、タスクも呼ばれない', async () => {
  const tasks = inlineTasks();
  const app = await startTestApp({ tasks });
  try {
    const id = await made(app, 1);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    const before = rows(app);
    const calls = tasks.calls.length;
    for (const q of ['', '?limit=1', '?limit=100']) assert.equal((await app.call('GET', `/api/gen/assets${q}`)).status, 200);
    assert.deepEqual(rows(app), before);
    assert.equal(tasks.calls.length, calls);
  } finally { await app.close(); }
});

test('一覧: 壊れた行があっても 200。その行は { id, broken: true }、ほかは正常', async () => {
  const app = await startTestApp();
  try {
    const good = await made(app, 1);
    const badJson = await made(app, 2);
    const badDoc = await made(app, 3);
    app.db.prepare('UPDATE mesh_assets SET doc_json = ? WHERE id = ?').run('{壊れた', badJson);
    app.db.prepare('UPDATE mesh_assets SET doc_json = ? WHERE id = ?').run('{"format":"x"}', badDoc);
    const r = await app.call('GET', '/api/gen/assets');
    assert.equal(r.status, 200);
    const byId = Object.fromEntries(r.data.assets.map((a) => [a.id, a]));
    assert.deepEqual(byId[badJson], { id: badJson, broken: true });
    assert.deepEqual(byId[badDoc], { id: badDoc, broken: true });
    assert.equal(byId[good].broken, undefined);
    assert.equal(byId[good].name.length > 0, true);
  } finally { await app.close(); }
});

test('一覧: limit が 0・101・小数・文字列・空・重複なら 400（何も読まない）', async () => {
  const app = await startTestApp();
  try {
    for (const q of ['limit=0', 'limit=101', 'limit=1.5', 'limit=abc', 'limit=', 'limit=-1', 'limit=1&limit=2', 'limit=1e1', 'limit=%2B5']) {
      const r = await app.call('GET', `/api/gen/assets?${q}`);
      assert.equal(r.status, 400, q);
      assert.equal(r.data.error?.code ?? r.data.code, 'invalid_request', q);
    }
    assert.equal((await app.call('GET', '/api/gen/assets?limit=100')).status, 200);
  } finally { await app.close(); }
});

test('一覧: 既存の経路とぶつからない（:id・preview は従来どおり。POST は 404）', async () => {
  const app = await startTestApp();
  try {
    const id = await made(app, 1);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}`)).status, 200);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/preview`)).status, 200);
    assert.equal((await app.call('POST', '/api/gen/assets', {})).status, 404);
    assert.equal((await app.call('GET', '/api/gen/assets/not-an-id')).status, 404);
  } finally { await app.close(); }
});

test('移行: 索引が無かった DB（user_version 4）を開くと索引が足され、2 回目も変わらない', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-migrate-'));
  const file = path.join(dir, 'old.sqlite');
  const index = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'mesh_assets_updated'").all().length;
  try {
    const db = openDb(file);
    db.exec('ALTER TABLE gen_jobs DROP COLUMN ledger; DROP INDEX gen_jobs_quote; ALTER TABLE gen_jobs DROP COLUMN quote_id; DROP TABLE gen_quotes; DROP TABLE sim_usage; DROP TABLE mesh_versions; ALTER TABLE works DROP COLUMN content; DROP INDEX mesh_assets_updated; DROP TABLE ledger_halts; DROP TABLE ledger_overruns; ALTER TABLE usage DROP COLUMN holder; PRAGMA user_version = 4;');
    db.prepare("INSERT INTO mesh_originals (sha256, format, data, created_at) VALUES ('s', 'stl', x'00', 't')").run();
    db.prepare("INSERT INTO mesh_assets (id, original_sha256, doc_json, created_at, updated_at) VALUES ('a', 's', '{}', 't', 't')").run();
    assert.equal(index(db), 0);
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const reopened = openDb(file);
      assert.equal(reopened.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(index(reopened), 1);
      assert.equal(reopened.prepare('SELECT COUNT(*) AS n FROM mesh_assets').get().n, 1);
      reopened.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('一覧: キャッシュが空の状態でも、タスクは 0 回・実行される SQL は SELECT だけ（mesh_originals は読まず、行も変わらない）', async () => {
  const tasks = inlineTasks();
  const app = await startTestApp({ tasks });
  try {
    const id = await made(app, 1);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    app.jobs.builds.clear();
    const before = rows(app);
    const calls = tasks.calls.length;
    const changes = app.db.prepare('SELECT total_changes() AS n').get().n;
    const sqls = [];
    const prepare = app.db.prepare.bind(app.db);
    app.db.prepare = (sql) => { sqls.push(sql); return prepare(sql); };
    try { assert.equal((await app.call('GET', '/api/gen/assets')).status, 200); } finally { delete app.db.prepare; }
    assert.ok(sqls.length > 0);
    for (const sql of sqls) { assert.match(sql, /^\s*SELECT\b/i); assert.doesNotMatch(sql, /mesh_originals/); }
    assert.equal(tasks.calls.length, calls);
    assert.equal(app.db.prepare('SELECT total_changes() AS n').get().n, changes);
    assert.deepEqual(rows(app), before);
  } finally { await app.close(); }
});

test('一覧: 日付の列が文字列でない・40 文字を超えるときは null', async () => {
  const app = await startTestApp();
  try {
    const a = await made(app, 1);
    const b = await made(app, 2);
    app.db.prepare("UPDATE mesh_assets SET created_at = x'00', updated_at = ? WHERE id = ?").run('x'.repeat(41), a);
    const byId = Object.fromEntries((await app.call('GET', '/api/gen/assets')).data.assets.map((r) => [r.id, r]));
    assert.deepEqual([byId[a].createdAt, byId[a].updatedAt], [null, null]);
    assert.equal(typeof byId[b].createdAt, 'string');
  } finally { await app.close(); }
});

test('一覧: id が不正な行は limit を消費しない（件数と more が食い違わない）。索引を使う', async () => {
  const app = await startTestApp();
  try {
    const ids = [];
    for (let n = 1; n <= 3; n += 1) { ids.push(await made(app, n)); await wait(); }
    app.db.exec('PRAGMA foreign_keys = OFF');
    app.db.prepare("UPDATE mesh_assets SET id = 'short', updated_at = '9999' WHERE id = ?").run(ids[2]); // 最も新しい行の id を不正にする
    const r = (await app.call('GET', '/api/gen/assets?limit=2')).data;
    assert.deepEqual([r.assets.map((x) => x.id), r.more], [[ids[1], ids[0]], false]);
    const one = (await app.call('GET', '/api/gen/assets?limit=1')).data;
    assert.deepEqual([one.assets.length, one.more], [1, true]);
    // 36 文字でも文字種が不正な id（例: z を 36 個）も、SQL の段階で除く（取得枠を埋めて、正常な資産を隠さない）
    app.db.prepare("UPDATE mesh_assets SET id = ?, updated_at = '9999' WHERE id = 'short'").run('z'.repeat(36));
    const wide = (await app.call('GET', '/api/gen/assets?limit=2')).data;
    assert.deepEqual([wide.assets.map((x) => x.id), wide.more], [[ids[1], ids[0]], false]);
    const top = (await app.call('GET', '/api/gen/assets?limit=1')).data;
    assert.deepEqual([top.assets.map((x) => x.id), top.more], [[ids[1]], true]);
    app.db.prepare("UPDATE mesh_assets SET id = ? WHERE id = ?").run('A'.repeat(36), 'z'.repeat(36)); // 大文字も不正（GLOB は大文字と小文字を区別する）
    assert.deepEqual((await app.call('GET', '/api/gen/assets?limit=1')).data.assets.map((x) => x.id), [ids[1]]);
    const plan = app.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM mesh_assets WHERE typeof(id) = 'text' AND length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*' ORDER BY updated_at DESC, id DESC LIMIT 3").all().map((x) => x.detail).join('\n');
    assert.match(plan, /mesh_assets_updated/);
  } finally { await app.close(); }
});
