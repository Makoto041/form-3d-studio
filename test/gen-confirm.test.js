// PM の決定（#50 REVISE 指摘 2）の回帰試験: GET / HEAD は永続状態を変えない。確定版は、書き込み保護を受ける明示的な変更リクエスト
// （POST /api/gen/assets/:id/confirm、PUT operations、POST jobs）だけが書く。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineTasks, startTestApp } from './helpers.js';
import { AppError } from '../server/errors.js';
import { readConfirmed } from '../server/gen/jobs.js';
import { selfIntersections } from '../shared/mesh/intersect.js';

const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const rowOf = (app, id) => app.db.prepare('SELECT * FROM mesh_assets WHERE id = ?').get(id);
const made = async (app, n) => (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `confirm-${String(n).padStart(4, '0')}` })).data.job.assetId;

/** 検査の失敗を切り替えられる app（失敗中の PUT は下書きになる。直したあとは関門を通る形のまま、確定版だけが古い）。 */
async function draftApp() {
  let fail = false;
  const app = await startTestApp({ selfIntersect: (mesh) => { if (fail) throw new AppError(504, 'task_timeout', 'x'); return selfIntersections(mesh); } });
  return { app, setFail: (v) => { fail = v; } };
}

test('(a)(b) GET / HEAD（素の GET・?recheck=1・preview・STL / GLB・HEAD）の前後で mesh_assets の行は変わらない。同じ GET の再送でも確定版は書き換わらない', async () => {
  const { app, setFail } = await draftApp();
  try {
    const id = await made(app, 1);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    setFail(true);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) }); // 下書き（確定版は 90）
    setFail(false);
    const before = rowOf(app, id);
    assert.deepEqual(readConfirmed(before.confirmed_json).operations, scale(90));
    const requests = [
      ['GET', ''], ['GET', '?recheck=1'], ['GET', '/preview'], ['GET', '/model.stl'], ['GET', '/model.glb'],
      ['HEAD', ''], ['HEAD', '?recheck=1'], ['HEAD', '/preview'], ['HEAD', '/model.stl'],
    ];
    for (let round = 0; round < 2; round += 1) { // 同じ GET の再送
      for (const [method, tail] of requests) {
        const status = method === 'HEAD' ? (await fetch(`${app.base}/api/gen/assets/${id}${tail}`, { method })).status : (await app.call(method, `/api/gen/assets/${id}${tail}`)).status;
        assert.ok(status === 200 || (method === 'HEAD' && status === 404), `${method} ${tail} ${round}: ${status}`); // HEAD は未対応（404）でもよい。どちらでも行は変わらない
        assert.deepEqual(rowOf(app, id), before, `${method} ${tail} ${round}: 行（doc_json・updated_at・confirmed_json）が変わらない`);
      }
    }
    assert.equal((await app.call('GET', `/api/gen/assets/${id}?recheck=1`)).data.asset.version.state, 'draft', '関門を通っても GET は確定にしない');
  } finally { await app.close(); }
});

test('(c) POST confirm: 関門を通れば確定版にする（作業中の一覧と updated_at は変えない）。同じ形への再送は何も書かない', async () => {
  const { app, setFail } = await draftApp();
  try {
    const id = await made(app, 2);
    setFail(true);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) });
    setFail(false);
    const before = rowOf(app, id);
    assert.equal(before.confirmed_json, null);
    const r = await app.call('POST', `/api/gen/assets/${id}/confirm`, {});
    assert.deepEqual([r.status, r.data.asset.version.state, r.data.asset.updatedAt], [200, 'confirmed', before.updated_at]);
    const after = rowOf(app, id);
    assert.deepEqual([after.doc_json, after.updated_at], [before.doc_json, before.updated_at]);
    assert.deepEqual(readConfirmed(after.confirmed_json).operations, scale(95));
    const again = await app.call('POST', `/api/gen/assets/${id}/confirm`, {});
    assert.equal(again.status, 200);
    assert.deepEqual(rowOf(app, id), after, '同じ確定版への再送は書かない');
  } finally { await app.close(); }
});

test('(c) POST confirm: 書き込み保護（別オリジン 403・JSON でない 415・未知の項目 400・不正な id 404）で拒否され、行は変わらない', async () => {
  const { app, setFail } = await draftApp();
  try {
    const id = await made(app, 3);
    setFail(true);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) });
    setFail(false);
    const before = rowOf(app, id);
    const url = `/api/gen/assets/${id}/confirm`;
    assert.equal((await app.call('POST', url, {}, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await app.call('POST', url, {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await app.call('POST', url, 'x', { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await app.call('POST', url, { force: true })).status, 400);
    assert.equal((await app.call('POST', `/api/gen/assets/${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}/confirm`, {})).status, 404);
    for (const method of ['GET', 'PUT']) assert.notEqual((await app.call(method, url, method === 'PUT' ? {} : undefined)).status, 200, `${method} では確定にできない`);
    assert.deepEqual(rowOf(app, id), before);
    assert.equal((await app.call('POST', url, {}, { Origin: app.base, 'Sec-Fetch-Site': 'same-origin' })).status, 200, '同一オリジンなら通る');
  } finally { await app.close(); }
});

test('(c) POST confirm: 関門を通らない形（大きさ未指定・検査を行えない）は 422 で、確定版を書かない', async () => {
  const { app, setFail } = await draftApp();
  try {
    const id = await made(app, 4);
    const unsized = rowOf(app, id);
    const r = await app.call('POST', `/api/gen/assets/${id}/confirm`, {});
    assert.deepEqual([r.status, r.data.error.code], [422, 'not_exportable']);
    assert.deepEqual(rowOf(app, id), unsized);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    setFail(true);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) });
    const draft = rowOf(app, id);
    app.jobs.builds.clear();
    app.jobs.intersections.clear?.();
    const r2 = await app.call('POST', `/api/gen/assets/${id}/confirm`, {});
    assert.deepEqual([r2.status, r2.data.error.code], [422, 'not_exportable'], '検査を行えない間は確定にしない');
    assert.deepEqual(rowOf(app, id), draft, '前の確定版（90）も残る');
  } finally { await app.close(); }
});

test('(c) 競合: 確定リクエストの途中で別の保存が入ったら、古い形で確定版を上書きせず 409。新しい確定版が残る', async () => {
  let fail = false;
  const inner = inlineTasks({ selfIntersect: (mesh) => { if (fail) throw new AppError(504, 'task_timeout', 'x'); return selfIntersections(mesh); } });
  let hold = null;
  const tasks = {
    calls: inner.calls,
    async run(name, input) {
      if (name === 'asset.build' && hold) { const waiting = hold; hold = null; await waiting; }
      return inner.run(name, input);
    },
    close: async () => {},
  };
  const app = await startTestApp({ tasks });
  try {
    const id = await made(app, 5);
    fail = true;
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) }); // 下書き
    fail = false;
    app.jobs.builds.clear();
    let open;
    hold = new Promise((resolve) => { open = resolve; });
    const stale = app.call('POST', `/api/gen/assets/${id}/confirm`, {}); // 90mm の組み立てを止めておく
    await new Promise((resolve) => setTimeout(resolve, 50));
    const newer = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(70) });
    assert.equal(newer.data.asset.version.state, 'confirmed');
    const mid = rowOf(app, id);
    open();
    const r = await stale;
    assert.deepEqual([r.status, r.data.error.code], [409, 'conflict']);
    assert.deepEqual(rowOf(app, id), mid, '新しい確定版・作業中の一覧は変わらない');
    assert.deepEqual(readConfirmed(rowOf(app, id).confirmed_json).operations, scale(70));
  } finally { await app.close(); }
});

test('決定 3: 書き出し（GET）の可否の判定は維持: 関門を通らなければ 422、通れば 200。どちらも行は変わらない', async () => {
  const { app } = await draftApp();
  try {
    const id = await made(app, 6);
    const unsized = rowOf(app, id);
    for (const kind of ['stl', 'glb']) assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.${kind}`)).status, 422);
    assert.deepEqual(rowOf(app, id), unsized);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    const sized = rowOf(app, id);
    for (const kind of ['stl', 'glb']) assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.${kind}`)).status, 200);
    assert.deepEqual(rowOf(app, id), sized);
  } finally { await app.close(); }
});

test('POST /jobs の再送（replayed）は確定版を書き換えない: 下書き（95）があっても、確定版は 90 のまま・行は変わらない', async () => {
  const { app, setFail } = await draftApp();
  try {
    const body = { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'confirm-replay-1' };
    const first = await app.call('POST', '/api/gen/jobs', body);
    const id = first.data.job.assetId;
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    setFail(true);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) }); // 下書き
    setFail(false);
    const before = rowOf(app, id);
    assert.deepEqual(readConfirmed(before.confirmed_json).operations, scale(90));
    const again = await app.call('POST', '/api/gen/jobs', body);
    assert.deepEqual([again.status, again.data.replayed, again.data.asset.version.state], [200, true, 'draft']);
    assert.deepEqual(rowOf(app, id), before, '再送で行（doc_json・updated_at・confirmed_json）は変わらない');
    assert.deepEqual(readConfirmed(rowOf(app, id).confirmed_json).operations, scale(90));
  } finally { await app.close(); }
});
