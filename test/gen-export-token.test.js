// 書き出し（model.stl|glb）の版 token: 期待する版と、ファイルの元にした snapshot を結び付ける。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startTestApp, inlineTasks } from './helpers.js';

const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const rowOf = (app, id) => app.db.prepare('SELECT * FROM mesh_assets WHERE id = ?').get(id);
const made = async (app, n) => (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `etok-${String(n).padStart(4, '0')}` })).data.job.assetId;
const put = (app, id, operations) => app.call('PUT', `/api/gen/assets/${id}/operations`, { operations });
const tokenOf = async (app, id) => (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
const digest = (buf) => createHash('sha256').update(buf).digest('hex');
const modelOf = (app, id, token, ext = 'stl') => app.call('GET', `/api/gen/assets/${id}/model.${ext}${token === undefined ? '' : `?token=${token}`}`);

test('(d) token が一致すれば 200。ファイルは、その版の token つきの応答ヘッダーと、token なしの要求と同じ内容', async () => {
  const app = await startTestApp();
  try {
    const id = await made(app, 1);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    for (const ext of ['stl', 'glb']) {
      const r = await modelOf(app, id, token, ext);
      assert.equal(r.status, 200, ext);
      assert.equal(r.headers.get('x-form-asset-token'), token, `${ext}: 実際に使った版`);
      assert.equal(digest(r.data), digest((await modelOf(app, id, undefined, ext)).data), `${ext}: 内容`);
    }
  } finally { await app.close(); }
});

test('(a) 同じ updatedAt で操作が違うとき、古い token の書き出しは 409 でファイルを返さない（時刻に依存しない）', async () => {
  const fixed = new Date('2030-01-01T00:00:00.000Z');
  const app = await startTestApp({ now: () => fixed });
  try {
    const id = await made(app, 2);
    await put(app, id, scale(90));
    const a = (await app.call('GET', `/api/gen/assets/${id}`)).data.asset;
    await put(app, id, scale(95));
    const b = (await app.call('GET', `/api/gen/assets/${id}`)).data.asset;
    assert.equal(a.updatedAt, b.updatedAt, '時刻は同じ');
    assert.notEqual(a.version.token, b.version.token);
    for (const ext of ['stl', 'glb']) {
      const r = await modelOf(app, id, a.version.token, ext);
      assert.equal(r.status, 409, ext);
      assert.equal(r.data.error.code, 'conflict');
      assert.ok(!Buffer.isBuffer(r.data), 'ファイルは返さない');
    }
    assert.equal((await modelOf(app, id, b.version.token)).status, 200);
  } finally { await app.close(); }
});

test('(b) A→B→A: B の間は A の token の書き出しが 409。A に戻れば成功し、返るファイルは A のもの（B とは別の内容）', async () => {
  const app = await startTestApp();
  try {
    const id = await made(app, 3);
    await put(app, id, scale(90));
    const tokenA = await tokenOf(app, id);
    const fileA = digest((await modelOf(app, id, tokenA)).data);
    await put(app, id, scale(95));
    const tokenB = await tokenOf(app, id);
    assert.notEqual(tokenA, tokenB);
    assert.equal((await modelOf(app, id, tokenA)).status, 409, 'B の間に A の token');
    const fileB = digest((await modelOf(app, id, tokenB)).data);
    assert.notEqual(fileA, fileB, 'A と B のファイルは違う');
    await put(app, id, scale(90));
    assert.equal(await tokenOf(app, id), tokenA, '同じ内容に戻れば同じ token');
    assert.equal((await modelOf(app, id, tokenB)).status, 409, 'A に戻ったあとの B の token');
    const back = await modelOf(app, id, tokenA);
    assert.equal(back.status, 200);
    assert.equal(digest(back.data), fileA, '返るのは A の内容');
  } finally { await app.close(); }
});

test('(e) 形式違い・重複の token は 400。関門（422）は token があっても緩まない。GET は mesh_assets の行を変えない', async () => {
  const app = await startTestApp();
  try {
    const id = await made(app, 4);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const before = rowOf(app, id);
    for (const bad of ['', 'abc', token.toUpperCase(), `${token}0`, token.slice(1), 'z'.repeat(64)]) {
      const r = await modelOf(app, id, bad);
      assert.equal(r.status, 400, `token=${bad}`);
    }
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl?token=${token}&token=${token}`)).status, 400, '重複');
    assert.equal((await modelOf(app, id, '0'.repeat(64))).status, 409, '形式は正しいが別の版');
    assert.equal((await modelOf(app, id, token)).status, 200);
    assert.deepEqual(rowOf(app, id), before, '行が変わらない');
    // 大きさ未指定（書き出せない）の資産: token が一致しても 422
    const other = await made(app, 5);
    const r = await modelOf(app, other, await tokenOf(app, other));
    assert.equal(r.status, 422);
    assert.equal(r.data.error.code, 'not_exportable');
  } finally { await app.close(); }
});

test('preview の応答の token は、メッシュを組み立てた snapshot の版（asset の GET の version.token と同じ）。資産の変更で変わり、同じ内容に戻れば戻る。GET は書かない', async () => {
  const app = await startTestApp();
  try {
    const id = await made(app, 20);
    await put(app, id, scale(90));
    const previewToken = async () => { const r = await app.call('GET', `/api/gen/assets/${id}/preview`); assert.equal(r.status, 200); return r.data.token; };
    const a = await previewToken();
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(a, await tokenOf(app, id));
    const before = JSON.stringify(rowOf(app, id));
    await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.equal(JSON.stringify(rowOf(app, id)), before, 'GET は永続データを書かない');
    await put(app, id, scale(95));
    const b = await previewToken();
    assert.notEqual(a, b);
    assert.equal(b, await tokenOf(app, id));
    await put(app, id, scale(90));
    assert.equal(await previewToken(), a, 'A に戻れば同じ版');
  } finally { await app.close(); }
});

test('preview の組み立て中に資産が B へ変わっても、token は組み立てた snapshot（A）の版（読み直さない）', async () => {
  const inner = inlineTasks();
  let gate = null; let release; let entered;
  const tasks = { run: async (name, input) => {
    if (name === 'asset.build' && gate && JSON.stringify(input.asset.operations) === JSON.stringify(scale(77))) { const g = gate; gate = null; entered(); await g; }
    return inner.run(name, input);
  } };
  const app = await startTestApp({ tasks });
  try {
    const id = (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'etok-race-01' })).data.job.assetId;
    await put(app, id, scale(77)); // A
    const a = await tokenOf(app, id);
    app.jobs.builds.clear(); // キャッシュを空にして、preview で組み立てを走らせる
    gate = new Promise((r) => { release = r; });
    const enteredP = new Promise((r) => { entered = r; });
    const previewP = app.call('GET', `/api/gen/assets/${id}/preview`);
    await enteredP;
    assert.equal((await put(app, id, scale(95))).status, 200); // 組み立ての途中で B に変える
    assert.notEqual(await tokenOf(app, id), a);
    release();
    const p = await previewP;
    assert.equal(p.status, 200);
    assert.equal(p.data.token, a, 'メッシュは A なので、token も A（いまの行を読み直した B ではない）');
  } finally { await app.close(); }
});
