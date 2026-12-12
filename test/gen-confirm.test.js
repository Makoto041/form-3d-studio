// PM の決定（#50 REVISE 指摘 2）の回帰試験: GET / HEAD は永続状態を変えない。確定版は、書き込み保護を受ける明示的な変更リクエスト
// （POST /api/gen/assets/:id/confirm、PUT operations）だけが書く（POST jobs の再送は書き換えない）。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineTasks, startTestApp } from './helpers.js';
import { AppError } from '../server/errors.js';
import { readConfirmed } from '../server/gen/jobs.js';
import { selfIntersections } from '../shared/mesh/intersect.js';

const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const rowOf = (app, id) => app.db.prepare('SELECT * FROM mesh_assets WHERE id = ?').get(id);
const made = async (app, n) => (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `confirm-${String(n).padStart(4, '0')}` })).data.job.assetId;

/** 利用者が GET で確かめた版の識別子（応答の version.token）。 */
const tokenOf = async (app, id) => (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
const confirmOf = async (app, id, token = undefined) => app.call('POST', `/api/gen/assets/${id}/confirm`, { token: token ?? await tokenOf(app, id) });

/** 検査の失敗を切り替えられる app（失敗中の PUT は下書きになる。直したあとは関門を通る形のまま、確定版だけが古い）。 */
async function draftApp() {
  let fail = false;
  let inspected = 0;
  const app = await startTestApp({ selfIntersect: (mesh) => { inspected += 1; if (fail) throw new AppError(504, 'task_timeout', 'x'); return selfIntersections(mesh); } });
  return { app, setFail: (v) => { fail = v; }, inspections: () => inspected };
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
    const r = await confirmOf(app, id);
    assert.deepEqual([r.status, r.data.asset.version.state, r.data.asset.updatedAt], [200, 'confirmed', before.updated_at]);
    const after = rowOf(app, id);
    assert.deepEqual([after.doc_json, after.updated_at], [before.doc_json, before.updated_at]);
    assert.deepEqual(readConfirmed(after.confirmed_json).operations, scale(95));
    const again = await confirmOf(app, id);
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
    const token = await tokenOf(app, id);
    assert.equal((await app.call('POST', url, { token }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await app.call('POST', url, { token }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await app.call('POST', url, 'x', { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await app.call('POST', url, { token, force: true })).status, 400);
    assert.equal((await app.call('POST', `/api/gen/assets/${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}/confirm`, { token })).status, 404);
    for (const method of ['GET', 'PUT']) assert.notEqual((await app.call(method, url, method === 'PUT' ? {} : undefined)).status, 200, `${method} では確定にできない`);
    assert.deepEqual(rowOf(app, id), before);
    assert.equal((await app.call('POST', url, { token }, { Origin: app.base, 'Sec-Fetch-Site': 'same-origin' })).status, 200, '同一オリジンなら通る');
  } finally { await app.close(); }
});

test('(c) POST confirm: 関門を通らない形（大きさ未指定・検査を行えない）は 422 で、確定版を書かない', async () => {
  const { app, setFail } = await draftApp();
  try {
    const id = await made(app, 4);
    const unsized = rowOf(app, id);
    const r = await confirmOf(app, id);
    assert.deepEqual([r.status, r.data.error.code], [422, 'not_exportable']);
    assert.deepEqual(rowOf(app, id), unsized);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    setFail(true);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) });
    const draft = rowOf(app, id);
    app.jobs.builds.clear();
    app.jobs.intersections.clear?.();
    const r2 = await confirmOf(app, id);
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
    const token = await tokenOf(app, id); // 利用者が確かめた版（先に GET。組み立てを持っておいたものは、次に捨てる）
    app.jobs.builds.clear();
    let open;
    hold = new Promise((resolve) => { open = resolve; });
    const stale = app.call('POST', `/api/gen/assets/${id}/confirm`, { token }); // 90mm の組み立てを止めておく
    await new Promise((resolve) => setTimeout(resolve, 50));
    const newer = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(70) });
    assert.equal(newer.data.asset.version.state, 'confirmed');
    const mid = rowOf(app, id);
    open();
    const r = await stale;
    assert.deepEqual([r.status, r.data.error.code], [409, 'conflict'], '(e) 処理中の競合は、識別子が開始時に一致していても 409（比較つきの更新）');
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

test('(a) GET → 別の画面の PUT（関門を通る別の大きさ）→ 古い識別子で POST confirm: 409 で何も書かない。(c) 新しい識別子なら確定する', async () => {
  const { app, setFail } = await draftApp();
  try {
    const id = await made(app, 7);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    setFail(true);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) }); // 下書き
    setFail(false);
    const got = (await app.call('GET', `/api/gen/assets/${id}`)).data.asset;
    assert.deepEqual([got.version.state, got.version.token.length], ['draft', 64]);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(70) }); // 別の画面が、関門を通る別の大きさにした
    const mid = rowOf(app, id);
    const r = await confirmOf(app, id, got.version.token);
    assert.deepEqual([r.status, r.data.error.code], [409, 'conflict']);
    assert.deepEqual(rowOf(app, id), mid, '行（doc_json・updated_at・confirmed_json）は PUT のあとのまま');
    const fresh = await confirmOf(app, id);
    assert.deepEqual([fresh.status, fresh.data.asset.version.state], [200, 'confirmed'], '(c) 正しい識別子なら通る');
  } finally { await app.close(); }
});

test('(b) GET → 別の画面の PUT で下書き（検査失敗）→ 古い識別子で confirm: 409 で、前の確定版が残る', async () => {
  const { app, setFail, inspections } = await draftApp();
  try {
    const id = await made(app, 8);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    const got = (await app.call('GET', `/api/gen/assets/${id}`)).data.asset;
    setFail(true);
    assert.equal((await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) })).data.asset.version.state, 'draft');
    setFail(false);
    const mid = rowOf(app, id);
    const before = inspections();
    const r = await confirmOf(app, id, got.version.token);
    assert.deepEqual([r.status, r.data.error.code], [409, 'conflict']);
    assert.equal(inspections(), before, '識別子が違えば、組み立て・検査を始める前に断る（検査は 1 回も増えない）');
    assert.deepEqual(rowOf(app, id), mid);
    assert.deepEqual(readConfirmed(mid.confirmed_json).operations, scale(90), '前の確定版（90）が残る');
  } finally { await app.close(); }
});

test('識別子は資産の内容（元のメッシュと操作の一覧）から決まる: 時刻に依存せず、A → B → A で同じ値に戻る', async () => {
  const { app } = await draftApp();
  try {
    const id = await made(app, 9);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    const a = await tokenOf(app, id);
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(await tokenOf(app, id), a, '読むだけでは変わらない');
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(70) });
    const b = await tokenOf(app, id);
    assert.notEqual(b, a);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) }); // updated_at は変わるが、内容は A と同じ
    assert.equal(await tokenOf(app, id), a);
    const other = await made(app, 10);
    await app.call('PUT', `/api/gen/assets/${other}/operations`, { operations: scale(90) });
    const r = await confirmOf(app, other, a);
    assert.equal(r.status, 200, '同じ元のメッシュ（同じ決定論的なモック）なら、同じ操作の一覧は同じ識別子（行をまたぐ）');
  } finally { await app.close(); }
});

test('(d) POST confirm の本文: token の欠落・形式違い・型違い・未知の項目は 400。行は変わらない', async () => {
  const { app, setFail } = await draftApp();
  try {
    const id = await made(app, 11);
    setFail(true);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) });
    setFail(false);
    const before = rowOf(app, id);
    const token = await tokenOf(app, id);
    const url = `/api/gen/assets/${id}/confirm`;
    const bad = [{}, { token: '' }, { token: 'abc' }, { token: token.toUpperCase() }, { token: `${token}0` }, { token: 1 }, { token: null }, { token: [token] }, { token, extra: 1 }, { tok: token }];
    for (const body of bad) {
      const r = await app.call('POST', url, body);
      assert.deepEqual([r.status, r.data.error.code], [400, 'invalid_request'], JSON.stringify(body));
    }
    assert.equal((await app.call('POST', url, [token])).status, 400);
    assert.deepEqual(rowOf(app, id), before);
    assert.equal((await app.call('POST', url, { token: '0'.repeat(64) })).status, 409, '形式が正しくても、別の版の識別子は 409');
    assert.deepEqual(rowOf(app, id), before);
  } finally { await app.close(); }
});
