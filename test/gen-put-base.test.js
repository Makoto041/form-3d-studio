// PUT /assets/:id/operations の条件付き更新（baseToken）の回帰試験。
// 古い版からの置き換えを 409 で断る・組み立て中に別の書き手が変えた行を上書きしない・baseToken なし（旧画面）は 400 で何も書かない。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineTasks, startTestApp } from './helpers.js';
import { createDevTaskPool as createTaskPool } from './task-dev-pool.js';

const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const url = (id) => `/api/gen/assets/${id}/operations`;

/** inlineTasks に、asset.build の呼び出しの数と実行の保留（hold）を足した代役のプール。 */
function harness() {
  const inner = inlineTasks({});
  const w = {
    calls: inner.calls,
    hold: null,
    waiting: 0, // 保留で待っている組み立ての数
    async run(name, input) {
      if (name === 'asset.build' && w.hold) { w.waiting += 1; await w.hold; w.waiting -= 1; }
      return inner.run(name, input);
    },
    close: async () => {},
  };
  return w;
}
const builds = (pool) => pool.calls.filter((n) => n === 'asset.build').length;
function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}
/** 組み立てが保留に入るまで待つ（要求がサーバーに届き、番の始めの読み取りを終えた印）。 */
async function reached(pool) {
  for (let n = 0; n < 3000 && pool.waiting < 1; n += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(pool.waiting >= 1, '組み立てが保留に入らない');
}
/**
 * 2 本目の PUT が資産ごとの直列の待ちに入るまで待つ（時間ではなく状態）。setOperations は入った時点で同期的に
 * jobs.serial.get(id) を自分の tail に差し替えるので、その差し替わりを見る（製品コードに口は足さない）。
 */
async function queued(app, id, before) {
  for (let n = 0; n < 500 && app.jobs.serial.get(id) === before; n += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.notEqual(app.jobs.serial.get(id), before, '2 本目が直列の待ちに入らない');
}
const row = (app, id) => app.db.prepare('SELECT doc_json, updated_at, confirmed_json FROM mesh_assets WHERE id = ?').get(id);
const ops = (app, id) => JSON.parse(row(app, id).doc_json).operations;

async function setup() {
  const pool = harness();
  const app = await startTestApp({ tasks: pool });
  const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'put-base-0001' });
  assert.equal(created.status, 201);
  const id = created.data.job.assetId;
  const put = async (operations, baseToken) => app.call('PUT', url(id), baseToken === undefined ? { operations } : { operations, baseToken }); // 省くと、試験の補助関数（app.call）がその時点の版の token を足す
  const token = async () => (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
  return { app, pool, id, put, token };
}

test('1. baseToken なし（旧画面）・null・形式不正は 400。行（doc_json・updated_at・confirmed_json）は不変・組み立ては 0 回', async () => {
  const { app, pool, id, put, token } = await setup();
  try {
    const good = await token();
    assert.equal((await put(scale(50), good)).status, 200); // 確定版つきの行にしておく
    const before = row(app, id);
    assert.ok(before.confirmed_json);
    const n = builds(pool);
    const bodies = [{ operations: scale(60) }, { operations: scale(60), baseToken: null }, { operations: scale(60), baseToken: '' }, { operations: scale(60), baseToken: good.toUpperCase() }, { operations: scale(60), baseToken: good.slice(1) }, { operations: scale(60), baseToken: 7 }];
    for (const body of bodies) {
      const res = await app.call('PUT', url(id), { ...body, baseToken: Object.hasOwn(body, 'baseToken') ? body.baseToken : undefined });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.data.error?.code, 'invalid_request');
      assert.match(res.data.error?.message, /読み込み直してください/);
    }
    // 生の本文（キーが無い。旧画面と同じ）
    assert.equal((await app.call('PUT', url(id), JSON.stringify({ operations: scale(60) }))).status, 400);
    assert.deepEqual(row(app, id), before);
    assert.equal(builds(pool), n, '組み立ては走らない');
    // jobs 層も、token なしでは組み立てずに断る
    await assert.rejects(app.jobs.setOperations(id, scale(60)), (e) => e.status === 400 && e.code === 'invalid_request');
    await assert.rejects(app.jobs.setOperations(id, scale(60), { baseToken: null }), (e) => e.status === 400);
    assert.deepEqual(row(app, id), before);
    assert.equal(builds(pool), n);
  } finally { await app.close(); }
});

test('2. 一致する baseToken なら 200', async () => {
  const { app, id, put, token } = await setup();
  try {
    const res = await put(scale(50), await token());
    assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 300));
    assert.deepEqual(ops(app, id), scale(50));
  } finally { await app.close(); }
});

test('3. 古い baseToken は 409 conflict。行は不変・組み立ては 0 回', async () => {
  const { app, pool, id, put, token } = await setup();
  try {
    const old = await token();
    assert.equal((await put(scale(50))).status, 200);
    const before = row(app, id);
    const n = builds(pool);
    const res = await put(scale(70), old);
    assert.equal(res.status, 409);
    assert.equal(res.data.error?.code ?? res.data.code, 'conflict');
    assert.deepEqual(row(app, id), before);
    assert.equal(builds(pool), n);
  } finally { await app.close(); }
});

test('4. baseToken の形の誤りと未知の項目は 400。何も書かない', async () => {
  const { app, id, put, token } = await setup();
  try {
    const good = await token();
    const before = row(app, id);
    for (const bad of [null, 5, good.slice(0, 63), good.toUpperCase(), `${good}0`, '', {}, [good]]) {
      assert.equal((await put(scale(50), bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await app.call('PUT', url(id), { operations: scale(50), baseToken: good, extra: 1 })).status, 400);
    assert.deepEqual(row(app, id), before);
  } finally { await app.close(); }
});

test('5. 同じ baseToken の同時の 2 本は 200 が 1 本・409 が 1 本。DB は勝った方', async () => {
  const { app, pool, id, put, token } = await setup();
  try {
    const base = await token();
    const hold = gate();
    pool.hold = hold.promise;
    const first = put(scale(50), base);
    await reached(pool);
    const firstTail = app.jobs.serial.get(id);
    const second = put(scale(70), base);
    await queued(app, id, firstTail); // 2 本目が直列の待ちに入る（1 本目の保留が外れるまで始まらない）
    pool.hold = null;
    hold.open();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual([a.status, b.status], [200, 409]);
    assert.deepEqual(ops(app, id), scale(50));
  } finally { await app.close(); }
});

test('6. 組み立て中に別の書き手が行を変えたら 409。外から書いた値と confirmed_json が残る', async () => {
  const { app, pool, id, put } = await setup();
  try {
    assert.equal((await put(scale(40))).status, 200); // 確定版を持たせる
    const hold = gate();
    pool.hold = hold.promise;
    const pending = put(scale(80));
    await reached(pool);
    const doc = JSON.parse(row(app, id).doc_json);
    doc.operations = scale(55);
    app.db.prepare('UPDATE mesh_assets SET doc_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(doc), '2099-01-01T00:00:00.000Z', id);
    const before = row(app, id);
    pool.hold = null;
    hold.open();
    assert.equal((await pending).status, 409);
    assert.deepEqual(row(app, id), before);
    assert.ok(before.confirmed_json);
  } finally { await app.close(); }
});

test('7. A → B → A のあと、古い baseToken A は 200（token は内容から計算する。検知しない既知の制約）', async () => {
  const { app, id, put, token } = await setup();
  try {
    assert.equal((await put(scale(40))).status, 200);
    const a = await token();
    assert.equal((await put(scale(50))).status, 200);
    assert.equal((await put(scale(40))).status, 200);
    assert.equal((await put(scale(45), a)).status, 200);
    assert.deepEqual(ops(app, id), scale(45));
  } finally { await app.close(); }
});

test('8. 確定（confirm）のあとも同じ baseToken が使える（確定版が無い状態から確定して確かめる）', async () => {
  const { app, id, put, token } = await setup();
  try {
    assert.equal((await put(scale(40))).status, 200); // 大きさを決める（確定版もできる）
    app.db.prepare('UPDATE mesh_assets SET confirmed_json = NULL WHERE id = ?').run(id); // 確定版が無い状態にする
    const t = await token();
    assert.equal(row(app, id).confirmed_json, null);
    const confirmed = await app.call('POST', `/api/gen/assets/${id}/confirm`, { token: t });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data).slice(0, 300));
    assert.ok(row(app, id).confirmed_json, 'confirm が confirmed_json を書いていない');
    assert.equal((await put(scale(45), t)).status, 200);
    assert.deepEqual(ops(app, id), scale(45));
  } finally { await app.close(); }
});

test('8b. PUT の組み立て中の confirm は PUT を 409 にする（関門を通る形）。何も書かず、確定版は confirm の値のまま', async () => {
  const { app, pool, id, put, token } = await setup();
  try {
    assert.equal((await put(scale(40))).status, 200); // 大きさを決める（確定版もできる）
    app.db.prepare('UPDATE mesh_assets SET confirmed_json = NULL WHERE id = ?').run(id); // 確定版が無い状態にする
    const t = await token();
    const hold = gate();
    pool.hold = hold.promise;
    const pending = put(scale(50), t);
    await reached(pool);
    pool.hold = null; // confirm の組み立ては保留しない
    const confirmed = await app.call('POST', `/api/gen/assets/${id}/confirm`, { token: t });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data).slice(0, 300));
    const before = row(app, id);
    assert.ok(before.confirmed_json, 'confirm が confirmed_json を書いていない');
    hold.open();
    const res = await pending;
    assert.equal(res.status, 409);
    assert.equal(res.data.error?.code ?? res.data.code, 'conflict');
    assert.deepEqual(row(app, id), before);
    assert.deepEqual(ops(app, id), scale(40));
  } finally { await app.close(); }
});

test('8c. PUT の組み立て中の confirm は、関門を通らない形（下書き）の PUT も 409 にする。何も書かない', async () => {
  const { app, pool, id, put, token } = await setup();
  try {
    assert.equal((await put(scale(40))).status, 200);
    app.db.prepare('UPDATE mesh_assets SET confirmed_json = NULL WHERE id = ?').run(id);
    const t = await token();
    const hold = gate();
    pool.hold = hold.promise;
    const pending = put([{ op: 'orient', up: '+y' }], t); // 大きさ未指定: 関門を通らない（doc_json だけを書く分岐）
    await reached(pool);
    pool.hold = null;
    assert.equal((await app.call('POST', `/api/gen/assets/${id}/confirm`, { token: t })).status, 200);
    const before = row(app, id);
    assert.ok(before.confirmed_json);
    hold.open();
    assert.equal((await pending).status, 409);
    assert.deepEqual(row(app, id), before);
    assert.deepEqual(ops(app, id), scale(40));
  } finally { await app.close(); }
});

test('8d. confirmed_json が NULL の行でも PUT は通る（関門を通る形・通らない形の両方）', async () => {
  const { app, id, put } = await setup();
  try {
    assert.equal(row(app, id).confirmed_json, null);
    const draft = await put([]);
    assert.equal(draft.status, 200, JSON.stringify(draft.data).slice(0, 300));
    assert.equal(row(app, id).confirmed_json, null);
    const passed = await put(scale(50));
    assert.equal(passed.status, 200, JSON.stringify(passed.data).slice(0, 300));
    assert.deepEqual(JSON.parse(row(app, id).confirmed_json).operations, scale(50));
    app.db.prepare('UPDATE mesh_assets SET confirmed_json = NULL WHERE id = ?').run(id);
    assert.equal((await put(scale(60))).status, 200);
    assert.deepEqual(JSON.parse(row(app, id).confirmed_json).operations, scale(60));
  } finally { await app.close(); }
});

test('8e. ABA（A → B を確定 → A に戻す → 古い token A で C）: C が関門を通れば確定版は C、通らなければ確定版 B が残り version もそれを指す', async () => {
  for (const passes of [true, false]) {
    const { app, id, put, token } = await setup();
    try {
      const a = await token(); // A: 操作なし（下書き）
      assert.equal((await put(scale(50))).status, 200); // B（確定）
      assert.equal((await put([])).status, 200); // A に戻す（下書き。確定版 B は残る）
      assert.equal(await token(), a);
      const c = passes ? scale(60) : [{ op: 'orient', up: '+y' }]; // 後者は大きさ未指定で関門を通らない
      const res = await put(c, a);
      assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 300));
      assert.deepEqual(ops(app, id), c);
      const confirmed = JSON.parse(row(app, id).confirmed_json).operations;
      assert.deepEqual(confirmed, passes ? scale(60) : scale(50));
      assert.deepEqual(res.data.asset.version.confirmed.operations, confirmed);
      assert.equal(res.data.asset.version.state, passes ? 'confirmed' : 'draft');
    } finally { await app.close(); }
  }
});

test('8f. 逆順: PUT が先に書いたあとの confirm（古い token）は 409。確定版は PUT のもの', async () => {
  const { app, id, put, token } = await setup();
  try {
    assert.equal((await put(scale(40))).status, 200);
    const t = await token();
    assert.equal((await put(scale(50), t)).status, 200);
    const before = row(app, id);
    const res = await app.call('POST', `/api/gen/assets/${id}/confirm`, { token: t });
    assert.equal(res.status, 409);
    assert.deepEqual(row(app, id), before);
    assert.deepEqual(JSON.parse(before.confirmed_json).operations, scale(50));
  } finally { await app.close(); }
});

test('8g. 実際の子プロセスで組み立てている間の confirm: PUT は 409・何も書かず確定版は confirm の値のまま', { timeout: 180_000 }, async () => {
  const real = createTaskPool({ size: 2 }); // 製品と同じ子プロセスのプール
  // 子の組み立ては本物。子が結果を返したあと、親が結果を受け取る前で止める（時間ではなく状態で待つ）。
  const wrapped = {
    hold: null,
    waiting: 0,
    async run(name, input) {
      const out = await real.run(name, input);
      if (name === 'asset.build' && wrapped.hold) { wrapped.waiting += 1; await wrapped.hold; wrapped.waiting -= 1; }
      return out;
    },
    close: () => real.close(),
  };
  const app = await startTestApp({ tasks: wrapped });
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'put-base-child1' });
    assert.equal(created.status, 201);
    const id = created.data.job.assetId;
    const put = (operations, baseToken) => app.call('PUT', url(id), { operations, baseToken });
    const t0 = (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
    assert.equal((await put(scale(40), t0)).status, 200);
    app.db.prepare('UPDATE mesh_assets SET confirmed_json = NULL WHERE id = ?').run(id);
    const t = (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
    const hold = gate();
    wrapped.hold = hold.promise;
    const pending = put(scale(50), t);
    await reached(wrapped);
    wrapped.hold = null;
    const confirmed = await app.call('POST', `/api/gen/assets/${id}/confirm`, { token: t });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data).slice(0, 300));
    const before = row(app, id);
    assert.ok(before.confirmed_json);
    hold.open();
    assert.equal((await pending).status, 409);
    assert.deepEqual(row(app, id), before);
    assert.deepEqual(JSON.parse(before.confirmed_json).operations, scale(40));
  } finally {
    await app.close();
    await real.close();
  }
});

test('9. 409 の文は固定で、内部の情報（パス・SQL・token）を含まない', async () => {
  const { app, pool, id, put, token } = await setup();
  try {
    const old = await token();
    assert.equal((await put(scale(50))).status, 200);
    const stale = await put(scale(70), old);
    const hold = gate();
    pool.hold = hold.promise;
    const pending = put(scale(80));
    await reached(pool);
    app.db.prepare('UPDATE mesh_assets SET updated_at = ? WHERE id = ?').run('2099-01-01T00:00:00.000Z', id);
    pool.hold = null;
    hold.open();
    const raced = await pending;
    for (const res of [stale, raced]) {
      assert.equal(res.status, 409);
      const text = JSON.stringify(res.data);
      assert.ok(!/UPDATE|mesh_assets|doc_json|\/home|\/tmp|[0-9a-f]{32}/.test(text), text);
      assert.ok(!text.includes(old));
    }
    assert.equal(JSON.stringify(stale.data).includes('確かめた内容'), true);
  } finally { await app.close(); }
});
