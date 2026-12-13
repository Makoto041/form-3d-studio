// メッシュ作品の読み取り API（GET /api/gen/mesh-works...。C-2a）と、1 資産 = 1 作品（409 work_exists）。実 DB・mock-creative・inlineTasks。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inlineTasks, startTestApp } from './helpers.js';
import { MESH_VERSIONS_RETURNED } from '../server/gen/mesh-works.js';

const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const made = async (app, n) => (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `read-${String(n).padStart(4, '0')}` })).data.job.assetId;
const put = (app, id, operations) => app.call('PUT', `/api/gen/assets/${id}/operations`, { operations });
const tokenOf = async (app, id) => (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
const save = (app, id, body) => app.call('POST', `/api/gen/assets/${id}/save`, body);
const dump = (app) => JSON.stringify(['works', 'mesh_versions', 'mesh_assets', 'mesh_originals', 'versions', 'usage', 'gen_jobs'].map((t) => app.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const err = (r, status, code) => assert.deepEqual([r.status, r.data.error?.code], [status, code]);
const app0 = () => startTestApp({ tasks: inlineTasks() });
const saved = async (app, n, to = 90) => {
  const id = await made(app, n);
  await put(app, id, scale(to));
  const r = await save(app, id, { token: await tokenOf(app, id), workId: null });
  assert.equal(r.status, 201);
  return { id, work: r.data.work, version: r.data.version };
};
const UUID0 = '55555555-5555-4555-8555-555555555555';

test('1 一覧: 2 資産の作品が更新の新しい順で、最新の版の値が正しい。設計の作品は混ざらず、保存の前後で /api/works は変わらない', async () => {
  const app = await app0();
  try {
    const design = await app.call('POST', '/api/works', { spec: (await import('../shared/spec.js')).defaultSpec(), source: 'manual' });
    assert.equal(design.status, 201);
    const worksBefore = (await app.call('GET', '/api/works')).data;
    const a = await saved(app, 1, 90);
    const b = await saved(app, 2, 70);
    assert.deepEqual((await app.call('GET', '/api/works')).data, worksBefore);
    const r = await app.call('GET', '/api/gen/mesh-works?limit=10');
    assert.equal(r.status, 200);
    assert.equal(r.data.more, false);
    assert.deepEqual(r.data.works.map((w) => w.id), [b.work.id, a.work.id]);
    const w = r.data.works[0];
    assert.deepEqual([w.name, w.versionCount, w.head.seq, w.head.assetId, w.head.token, w.head.id], ['猫の置物', 1, 1, b.id, b.version.token, b.version.id]);
    assert.deepEqual(w.head.dimensions, b.version.check.dimensions);
    assert.deepEqual([w.head.mock, w.head.provider, w.head.level], [true, 'mock-creative', b.version.check.level]);
    assert.ok(!r.data.works.some((x) => x.id === design.data.work.id));
  } finally { await app.close(); }
});

test('2 limit / more と不正な limit は 400', async () => {
  const app = await app0();
  try {
    await saved(app, 1); await saved(app, 2);
    const one = await app.call('GET', '/api/gen/mesh-works?limit=1');
    assert.deepEqual([one.data.works.length, one.data.more], [1, true]);
    assert.equal((await app.call('GET', '/api/gen/mesh-works')).data.works.length, 2);
    for (const q of ['limit=0', 'limit=101', 'limit=1.5', 'limit=1&limit=2', 'limit=a']) err(await app.call('GET', `/api/gen/mesh-works?${q}`), 400, 'invalid_request');
  } finally { await app.close(); }
});

test('3 asset= で、その資産の作品だけ。不正な uuid・重複は 400、知らない資産は空', async () => {
  const app = await app0();
  try {
    const a = await saved(app, 1); const b = await saved(app, 2, 70);
    const r = await app.call('GET', `/api/gen/mesh-works?asset=${a.id}`);
    assert.deepEqual(r.data.works.map((w) => w.id), [a.work.id]);
    assert.deepEqual((await app.call('GET', `/api/gen/mesh-works?asset=${b.id}&limit=5`)).data.works.map((w) => w.id), [b.work.id]);
    assert.deepEqual((await app.call('GET', `/api/gen/mesh-works?asset=${UUID0}`)).data, { works: [], more: false });
    for (const q of ['asset=x', `asset=${a.id}&asset=${b.id}`, 'asset=', `asset=${a.id}x`]) err(await app.call('GET', `/api/gen/mesh-works?${q}`), 400, 'invalid_request');
  } finally { await app.close(); }
});

test('4 壊れた行: 一覧は { id, broken: true } で 200、作品の GET はその版だけ broken、版の GET は 500 version_broken（固定の文）', async () => {
  const app = await app0();
  try {
    const a = await saved(app, 1); const b = await saved(app, 2, 70);
    app.db.prepare('UPDATE mesh_versions SET snapshot_json = ? WHERE id = ?').run('{"secret":"SNAPSHOT-LEAK"', a.version.id);
    const list = await app.call('GET', '/api/gen/mesh-works');
    assert.equal(list.status, 200);
    assert.deepEqual(list.data.works.find((w) => w.id === a.work.id), { id: a.work.id, broken: true });
    assert.equal(list.data.works.find((w) => w.id === b.work.id).head.seq, 1);
    const work = await app.call('GET', `/api/gen/mesh-works/${a.work.id}`);
    assert.equal(work.status, 200);
    assert.deepEqual(work.data.work.versions, [{ id: a.version.id, seq: 1, broken: true }]);
    const v = await app.call('GET', `/api/gen/mesh-works/${a.work.id}/versions/${a.version.id}`);
    err(v, 500, 'version_broken');
    assert.ok(!JSON.stringify(v.data).includes('SNAPSHOT-LEAK'));
    // 版が 0 件の作品も broken
    app.db.prepare('DELETE FROM mesh_versions WHERE id = ?').run(b.version.id);
    assert.deepEqual((await app.call('GET', '/api/gen/mesh-works')).data.works.find((w) => w.id === b.work.id), { id: b.work.id, broken: true });
  } finally { await app.close(); }
});

test('5 作品の GET: 版は seq の降順で最大 100 件、versionCount は全件', async () => {
  const app = await app0();
  try {
    const a = await saved(app, 1);
    const stmt = app.db.prepare('INSERT INTO mesh_versions (id, work_id, seq, asset_id, original_sha256, token, shape, snapshot_json, created_at) SELECT ?, work_id, ?, asset_id, original_sha256, token, shape, snapshot_json, created_at FROM mesh_versions WHERE id = ?');
    for (let seq = 2; seq <= 101; seq += 1) stmt.run(`00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, seq, a.version.id);
    const r = await app.call('GET', `/api/gen/mesh-works/${a.work.id}`);
    const { work } = r.data;
    assert.equal(work.versionCount, 101);
    assert.equal(work.versions.length, MESH_VERSIONS_RETURNED);
    assert.equal(work.versions[0].seq, 101);
    assert.equal(work.versions.at(-1).seq, 2);
    assert.ok(work.versions.every((v, i, all) => i === 0 || all[i - 1].seq > v.seq));
  } finally { await app.close(); }
});

test('6 404: 存在しない作品・設計の作品の id（不変）・別の作品の版', async () => {
  const app = await app0();
  try {
    const a = await saved(app, 1); const b = await saved(app, 2, 70);
    const design = await app.call('POST', '/api/works', { spec: (await import('../shared/spec.js')).defaultSpec(), source: 'manual' });
    const before = dump(app);
    const designBefore = (await app.call('GET', `/api/works/${design.data.work.id}`)).data;
    err(await app.call('GET', `/api/gen/mesh-works/${UUID0}`), 404, 'not_found');
    err(await app.call('GET', `/api/gen/mesh-works/${design.data.work.id}`), 404, 'not_found');
    err(await app.call('GET', `/api/gen/mesh-works/${design.data.work.id}/versions/${a.version.id}`), 404, 'not_found');
    err(await app.call('GET', `/api/gen/mesh-works/${a.work.id}/versions/${b.version.id}`), 404, 'not_found');
    err(await app.call('GET', `/api/gen/mesh-works/${a.work.id}/versions/${UUID0}`), 404, 'not_found');
    err(await app.call('GET', '/api/gen/mesh-works/not-a-uuid'), 404, 'not_found');
    assert.equal(dump(app), before);
    assert.deepEqual((await app.call('GET', `/api/works/${design.data.work.id}`)).data, designBefore);
    // 設計の作品の一覧に、メッシュの作品は出ない
    assert.ok(!(await app.call('GET', '/api/works')).data.works.some((w) => w.id === a.work.id));
  } finally { await app.close(); }
});

test('7 GET は書かない: 行（works・版・資産・原本・usage・生成）が前後で同じ。タスクも呼ばない', async () => {
  const tasks = inlineTasks();
  const app = await startTestApp({ tasks });
  try {
    const a = await saved(app, 1);
    const before = dump(app);
    const calls = tasks.calls.length;
    for (const path of ['/api/gen/mesh-works', `/api/gen/mesh-works?asset=${a.id}`, `/api/gen/mesh-works/${a.work.id}`, `/api/gen/mesh-works/${a.work.id}/versions/${a.version.id}`]) assert.equal((await app.call('GET', path)).status, 200);
    assert.equal(dump(app), before);
    assert.equal(tasks.calls.length, calls);
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await app.call(method, '/api/gen/mesh-works', {})).status, 404);
  } finally { await app.close(); }
});

test('8 asset と shape は一覧・作品に含めない。版の GET は asset を含み、保存の応答の version と同じ', async () => {
  const app = await app0();
  try {
    const a = await saved(app, 1);
    const list = await app.call('GET', '/api/gen/mesh-works');
    const work = await app.call('GET', `/api/gen/mesh-works/${a.work.id}`);
    for (const text of [JSON.stringify(list.data), JSON.stringify(work.data)]) assert.ok(!/"asset":|"shape":|"snapshot|"original"/.test(text), text.slice(0, 200));
    assert.deepEqual(Object.keys(work.data.work.versions[0]).sort(), ['assetId', 'check', 'color', 'confirmedAt', 'id', 'material', 'name', 'operations', 'printer', 'savedAt', 'seq', 'source', 'token'].sort());
    assert.deepEqual(work.data.work.versions[0].source, { tier: 'creative', provider: 'mock-creative', mock: true });
    assert.ok(!/猫の置物".*prompt|"prompt"|"jobId"|"costUsd"/.test(JSON.stringify(work.data)));
    const v = await app.call('GET', `/api/gen/mesh-works/${a.work.id}/versions/${a.version.id}`);
    assert.equal(v.status, 200);
    assert.ok(v.data.version.source.prompt && v.data.version.source.jobId);
    assert.deepEqual(v.data.version, a.version);
    assert.ok(v.data.version.asset && v.data.version.shape);
  } finally { await app.close(); }
});

const OPS = {
  scale: [{ op: 'scale', axis: 'z', to: 80 }],
  orient: [{ op: 'orient', up: '+x' }, { op: 'scale', axis: 'longest', to: 60 }],
  repair: [{ op: 'repair', steps: ['clean', 'holes'], holeEdges: 8 }, { op: 'scale', axis: 'z', to: 70 }],
  flatten: [{ op: 'scale', axis: 'z', to: 90 }, { op: 'flatten', depth: 2 }],
  drill: [{ op: 'scale', axis: 'z', to: 90 }, { op: 'drill', axis: 'z', at: [0, 0], diameter: 4 }],
};

test('9 E2 の前提: 版の operations を PUT すると、token が版の token に戻る（scale・orient・repair・flatten・drill）', async () => {
  const app = await app0();
  try {
    for (const [name, operations] of Object.entries(OPS)) {
      const id = await made(app, 100 + Object.keys(OPS).indexOf(name));
      const first = await put(app, id, operations);
      assert.equal(first.status, 200, `${name}: PUT ${JSON.stringify(first.data)}`);
      const s = await save(app, id, { token: await tokenOf(app, id), workId: null });
      assert.equal(s.status, 201, `${name}: save ${JSON.stringify(s.data)}`);
      await put(app, id, scale(33)); // 別の形にしてから戻す
      assert.notEqual(await tokenOf(app, id), s.data.version.token);
      const back = await put(app, id, s.data.version.operations);
      assert.equal(back.status, 200, name);
      assert.equal(await tokenOf(app, id), s.data.version.token, name);
      assert.equal(back.data.asset.version.token, s.data.version.token, name);
    }
  } finally { await app.close(); }
});

test('10 E2 の前提: v1 に戻した後、model.stl?token=v1.token は 200 でヘッダーが一致。v2 の token は 409', async () => {
  const app = await app0();
  try {
    const a = await saved(app, 1, 90);
    await put(app, a.id, scale(70));
    const v2 = await save(app, a.id, { token: await tokenOf(app, a.id), workId: a.work.id, baseSeq: 1 });
    assert.equal(v2.status, 201);
    await put(app, a.id, a.version.operations); // v1 に戻す
    const ok = await app.call('GET', `/api/gen/assets/${a.id}/model.stl?token=${a.version.token}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('x-form-asset-token'), a.version.token);
    err(await app.call('GET', `/api/gen/assets/${a.id}/model.stl?token=${v2.data.version.token}`), 409, 'conflict');
  } finally { await app.close(); }
});

test('11 import の走査: mesh-works.js は db.js を取り込まない（gen-fail-closed.test.js が全体を確かめる）', () => {
  const imports = readFileSync(new URL('../server/gen/mesh-works.js', import.meta.url), 'utf8').split('\n').filter((line) => line.startsWith('import '));
  assert.ok(imports.length > 0 && !imports.some((line) => /db\.js/.test(line)));
});

test('12 K1 1 資産 = 1 作品: 別の token で workId null は 409 work_exists（2 つ目の作品は出来ない）。同じ token の再送は 200', async () => {
  const app = await app0();
  try {
    const a = await saved(app, 1, 90);
    await put(app, a.id, scale(70));
    const token2 = await tokenOf(app, a.id);
    const before = dump(app);
    const r = await save(app, a.id, { token: token2, workId: null });
    err(r, 409, 'work_exists');
    assert.ok(!JSON.stringify(r.data).includes(a.id));
    assert.equal(dump(app), before);
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM works WHERE content = 'mesh'").get().n, 1);
    // 足すなら既存の作品へ
    assert.equal((await save(app, a.id, { token: token2, workId: a.work.id, baseSeq: 1 })).status, 201);
    // 同じ token（最新の版）の再送は従来どおり 200
    const again = await save(app, a.id, { token: token2, workId: null });
    assert.deepEqual([again.status, again.data.created, again.data.work.id], [200, false, a.work.id]);
  } finally { await app.close(); }
});

test('13 K1 事前確認: work_exists は組み立ての前に断る（タスクが呼ばれない）', async () => {
  const tasks = inlineTasks();
  const app = await startTestApp({ tasks });
  try {
    const a = await saved(app, 1, 90);
    await put(app, a.id, scale(70));
    const token2 = await tokenOf(app, a.id);
    app.jobs.builds.clear();
    const n = tasks.calls.length;
    err(await save(app, a.id, { token: token2, workId: null }), 409, 'work_exists');
    assert.equal(tasks.calls.length, n);
    // v1=T → v2=T2 → T に戻す: T は最新の版ではないので、workId null は 409（最新の版の token の条件）
    assert.equal((await save(app, a.id, { token: token2, workId: a.work.id, baseSeq: 1 })).status, 201);
    await put(app, a.id, a.version.operations);
    const tokenT = await tokenOf(app, a.id);
    assert.equal(tokenT, a.version.token);
    app.jobs.builds.clear();
    const m = tasks.calls.length;
    const before = dump(app);
    err(await save(app, a.id, { token: tokenT, workId: null }), 409, 'work_exists');
    assert.equal(tasks.calls.length, m);
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('14 works の列の改ざん: name が文字列でない・長すぎる・日付が文字列でない・長すぎる行は、一覧では broken、作品の GET は 500 version_broken（固定の文）', async () => {
  const app = await app0();
  try {
    const a = await saved(app, 1); const b = await saved(app, 2, 70);
    const set = (id, col, value) => app.db.prepare(`UPDATE works SET ${col} = ? WHERE id = ?`).run(value, id);
    for (const [col, value] of [['name', Buffer.from('abc')], ['name', 'x'.repeat(61)], ['created_at', Buffer.from('t')], ['updated_at', 'y'.repeat(41)], ['updated_at', 5]]) {
      const orig = app.db.prepare(`SELECT ${col} AS v FROM works WHERE id = ?`).get(a.work.id).v;
      set(a.work.id, col, value);
      const list = await app.call('GET', '/api/gen/mesh-works');
      assert.equal(list.status, 200, col);
      assert.deepEqual(list.data.works.find((w) => w.id === a.work.id), { id: a.work.id, broken: true }, col);
      assert.equal(list.data.works.find((w) => w.id === b.work.id).head.seq, 1);
      const r = await app.call('GET', `/api/gen/mesh-works/${a.work.id}`);
      err(r, 500, 'version_broken');
      assert.ok(!JSON.stringify(r.data).includes('xxxx'));
      set(a.work.id, col, orig);
    }
    assert.equal((await app.call('GET', `/api/gen/mesh-works/${a.work.id}`)).status, 200);
  } finally { await app.close(); }
});
