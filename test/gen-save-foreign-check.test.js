// 「いまの確認結果と同じか確かめる」（画面。foreign のあと）が頼るサーバーの既存の挙動の固定。サーバーは変えない。
// 通常の保存（restate なし）を { token（いまの資産）, workId, baseSeq: N+1 } で送ったとき、最新の版（v(N+1)）について:
//  - 中身が同じ → 200 created:false（版の id は v(N+1) のもの。何も書かない）
//  - 確認結果・プリンター・形だけが違う → 409 version_mismatch ＋ error.details.restate（versionId・seq は v(N+1)。キーで再保存できる）
//  - 作品が進んでいる → 別の token なら 409 conflict。同じ token の v(N+2) なら、その版について 200 / 409（版の id・seq が v(N+1) と違う。画面は証拠にしない）
// 鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inlineTasks, startTestApp } from './helpers.js';
import { selfIntersections } from '../shared/mesh/intersect.js';

const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const PRINTER_B = { name: '別のプリンター B', build: [200, 200, 200] };
const save = (app, id, body) => app.call('POST', `/api/gen/assets/${id}/save`, body);
const err = (r, status, code) => assert.deepEqual([r.status, r.data.error?.code], [status, code], JSON.stringify(r.data).slice(0, 300));
const TABLES = ['works', 'mesh_versions', 'mesh_assets', 'mesh_originals'];
const dump = (app) => JSON.stringify(TABLES.map((t) => app.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((row) => (row.data instanceof Uint8Array ? { ...row, data: [...row.data] } : row))));
const versions = (app) => app.db.prepare('SELECT seq FROM mesh_versions ORDER BY seq').all().map((r) => r.seq);

/** v1（保存）→ プリンターを変えて再保存で v2（同じ token の 2 つ目の版）。foreign のあとの状態（v(N+1) = v2）を作る。 */
async function scene(n) {
  const app = await startTestApp({ tasks: inlineTasks({ selfIntersect: (mesh) => selfIntersections(mesh) }) });
  const id = (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `foreign-${String(n).padStart(4, '0')}` })).data.job.assetId;
  await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
  const token = (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
  const first = await save(app, id, { token, workId: null });
  assert.equal(first.status, 201);
  const workId = first.data.work.id;
  const defaultPrinter = app.jobs.printer;
  app.jobs.printer = PRINTER_B;
  const r = await save(app, id, { token, workId, baseSeq: 1 });
  err(r, 409, 'version_mismatch');
  const done = await save(app, id, { token, workId, baseSeq: 1, restate: r.data.error.details.restate.key });
  assert.equal(done.status, 201);
  return { app, id, token, workId, v2: done.data.version.id, defaultPrinter };
}
const check = (s, baseSeq = 2) => save(s.app, s.id, { token: s.token, workId: s.workId, baseSeq });
const copyHead = (s, toSeq, edit) => {
  const row = s.app.db.prepare('SELECT * FROM mesh_versions WHERE work_id = ? AND seq = ?').get(s.workId, toSeq - 1);
  const snap = JSON.parse(row.snapshot_json);
  edit?.(snap);
  const token = snap.token ?? row.token;
  s.app.db.prepare('INSERT INTO mesh_versions (id, work_id, seq, asset_id, original_sha256, token, shape, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(randomUUID(), s.workId, toSeq, row.asset_id, row.original_sha256, token, snap.shape, JSON.stringify(snap), row.created_at);
};

test('F1 v(N+1) の中身がいまと同じ: 200 created:false・版の id と番号は v(N+1)・何も書かない', async () => {
  const s = await scene(1);
  try {
    const before = dump(s.app);
    const r = await check(s);
    assert.equal(r.status, 200);
    assert.equal(r.data.created, false);
    assert.equal(r.data.version.id, s.v2);
    assert.equal(r.data.version.seq, 2);
    assert.equal(dump(s.app), before, '行は変わらない');
    assert.deepEqual(versions(s.app), [1, 2]);
  } finally { await s.app.close(); }
});

test('F2 いまの確認結果・プリンターだけが違う: 409 version_mismatch ＋ restate の要約（v(N+1) の id・番号・キー）。キーで v(N+2) が積める', async () => {
  const s = await scene(2);
  try {
    s.app.jobs.printer = s.defaultPrinter; // v2 はプリンター B で記録されている。いまは別のプリンター
    const before = dump(s.app);
    const r = await check(s);
    err(r, 409, 'version_mismatch');
    const d = r.data.error.details.restate;
    assert.equal(d.versionId, s.v2);
    assert.equal(d.seq, 2);
    assert.equal(d.workId, s.workId);
    assert.deepEqual(d.differs, ['printer']);
    assert.match(d.key, /^[0-9a-f]{64}$/);
    assert.equal(dump(s.app), before, '何も書かない');
    const done = await save(s.app, s.id, { token: s.token, workId: s.workId, baseSeq: 2, restate: d.key });
    assert.equal(done.status, 201);
    assert.deepEqual(versions(s.app), [1, 2, 3]);
  } finally { await s.app.close(); }
});

test('F3 作品が進んでいる: 別の token の v(N+2) なら 409 conflict。同じ token の v(N+2) なら、その版について答える（v(N+1) の id ではない）', async () => {
  const s = await scene(3);
  try {
    copyHead(s, 3); // 同じ token・同じ内容の v3
    const same = await check(s);
    assert.equal(same.status, 200);
    assert.equal(same.data.version.seq, 3, 'v2 ではなく v3 についての 200（画面は v(N+1) の id・番号と合わなければ証拠にしない）');
    assert.notEqual(same.data.version.id, s.v2);
    s.app.db.prepare('DELETE FROM mesh_versions WHERE seq = 3').run();
    // 別の保存が先に入った: 加工を変えて v3（別の token）を保存し、加工を元に戻す（いまの資産の token は v2 と同じ）
    await s.app.call('PUT', `/api/gen/assets/${s.id}/operations`, { operations: scale(80) });
    const t3 = (await s.app.call('GET', `/api/gen/assets/${s.id}`)).data.asset.version.token;
    assert.equal((await save(s.app, s.id, { token: t3, workId: s.workId, baseSeq: 2 })).status, 201);
    await s.app.call('PUT', `/api/gen/assets/${s.id}/operations`, { operations: scale(90) });
    const before = dump(s.app);
    err(await check(s), 409, 'conflict');
    assert.equal(dump(s.app), before, '何も書かない');
  } finally { await s.app.close(); }
});

test('F4 同じ token の v(N+2) の中身が違う: 409 version_mismatch の restate は v(N+2) のもの（seq・id が v(N+1) と違う）', async () => {
  const s = await scene(4);
  try {
    copyHead(s, 3, (snap) => { snap.printer.name = '書き換えた名前'; });
    const r = await check(s);
    err(r, 409, 'version_mismatch');
    assert.equal(r.data.error.details.restate.seq, 3);
    assert.notEqual(r.data.error.details.restate.versionId, s.v2);
  } finally { await s.app.close(); }
});
