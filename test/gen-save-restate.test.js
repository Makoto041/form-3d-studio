// 明示の再保存（POST /api/gen/assets/:id/save の restate）。実 DB・mock-creative・inlineTasks。鍵・外部通信なし。
// 仕様: 409 で渡した照合キー（最新の版と、いま作る版の写しを、時刻を除いてハッシュしたもの）を返したときだけ、同じ token の上に版を積む。
// どこで止まっても何も書かない。既存の行は更新も削除もしない（works.updated_at を除く）。プールの通し（子プロセス）は gen-save-pool.test.js、
// 版の違いの分類・キー・旧い版との互換は mesh-works.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineTasks, startTestApp } from './helpers.js';
import { selfIntersections } from '../shared/mesh/intersect.js';

const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const made = async (app, n) => (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `restate-${String(n).padStart(4, '0')}` })).data.job.assetId;
const put = (app, id, operations) => app.call('PUT', `/api/gen/assets/${id}/operations`, { operations });
const tokenOf = async (app, id) => (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
const save = (app, id, body) => app.call('POST', `/api/gen/assets/${id}/save`, body);
const TABLES = ['works', 'mesh_versions', 'mesh_assets', 'mesh_originals', 'versions', 'usage', 'gen_jobs'];
const dump = (app) => JSON.stringify(TABLES.map((t) => app.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((row) => (row.data instanceof Uint8Array ? { ...row, data: [...row.data] } : row))));
const count = (app, t) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
const err = (r, status, code) => assert.deepEqual([r.status, r.data.error?.code], [status, code], JSON.stringify(r.data).slice(0, 300));
const KEY_A = 'a'.repeat(64);
const PRINTER_B = { name: '別のプリンター B', build: [200, 200, 200] };
const PRINTER_C = { name: '別のプリンター C', build: [180, 180, 180] };

/** 組み立ての停止を切り替えられる app。hold を置くと、次の組み立て（asset.build）がその promise を待つ。held は待ち始めたときに解ける。 */
async function ctl() {
  const state = { hold: null, held: null };
  const inner = inlineTasks({ selfIntersect: (mesh) => selfIntersections(mesh) });
  const tasks = {
    calls: inner.calls,
    async run(name, input) {
      if (name === 'asset.build' && state.hold) { const waiting = state.hold; state.hold = null; state.held?.(); await waiting; }
      return inner.run(name, input);
    },
    close: async () => {},
  };
  const app = await startTestApp({ tasks });
  return { app, state, calls: inner.calls };
}
const latch = () => { let open; const promise = new Promise((resolve) => { open = resolve; }); return { promise, open }; };

/** 版 seq の写しと列を、矛盾なく書き換える（改ざんの代わりに「違う確認結果で保存された版」を作る）。 */
const rewrite = (app, seq, edit) => {
  const row = app.db.prepare('SELECT id, snapshot_json FROM mesh_versions WHERE seq = ?').get(seq);
  const snap = JSON.parse(row.snapshot_json);
  edit(snap);
  app.db.prepare('UPDATE mesh_versions SET snapshot_json = ?, shape = ? WHERE id = ?').run(JSON.stringify(snap), snap.shape, row.id);
};
const breakSeq = (app, seq) => app.db.prepare("UPDATE mesh_versions SET snapshot_json = '{broken' WHERE seq = ?").run(seq);

/** 確定版を 1 つ保存した app（seq 1）。 */
async function saved(n) {
  const env = await ctl();
  const { app } = env;
  const id = await made(app, n);
  await put(app, id, scale(90));
  const token = await tokenOf(app, id);
  const first = await save(app, id, { token, workId: null });
  assert.equal(first.status, 201);
  return { ...env, id, token, first, workId: first.data.work.id };
}
const again = (s, extra = {}) => save(s.app, s.id, { token: s.token, workId: s.workId, baseSeq: 1, ...extra });
/** 通常の保存を 1 回送り、409 version_mismatch の再保存の手がかり（error.details.restate）を受け取る。 */
async function offered(s) {
  const r = await again(s);
  err(r, 409, 'version_mismatch');
  assert.ok(r.data.error.details?.restate, '再保存の手がかりがある');
  return r.data.error.details.restate;
}
const KINDS = {
  shape: { prepare: (s) => rewrite(s.app, 1, (snap) => { snap.shape = 'c'.repeat(64); }), differs: ['shape'], checkFields: [] },
  'check.level': { prepare: (s) => rewrite(s.app, 1, (snap) => { snap.check.level = snap.check.level === 'ok' ? 'warn' : 'ok'; }), differs: ['check'], checkFields: ['level'] },
  'check.dimensions': { prepare: (s) => rewrite(s.app, 1, (snap) => { snap.check.dimensions = [1, 2, 3]; }), differs: ['check'], checkFields: ['dimensions'] },
  'printer（jobs.printer の差し替え）': { prepare: (s) => { s.app.jobs.printer = PRINTER_B; }, differs: ['printer'], checkFields: [] },
  'printer（写しの書き換え）': { prepare: (s) => rewrite(s.app, 1, (snap) => { snap.printer.name = '書き換えた名前'; }), differs: ['printer'], checkFields: [] },
};

test('1 restate なしの 409 は変わらない: status・code・message・行（違いが 3 種類の外なら付加情報も無い）', async () => {
  // 守るもの: 通常の保存の経路（既存の 409 version_mismatch の status・code・message）を restate の追加で変えない
  const s = await saved(1);
  try {
    rewrite(s.app, 1, (snap) => { snap.asset.name = '書き換えた名前'; }); // other（資産の名前）
    const before = dump(s.app);
    for (const body of [{ token: s.token, workId: null }, { token: s.token, workId: s.workId, baseSeq: 1 }]) {
      const r = await save(s.app, s.id, body);
      assert.deepEqual([r.status, r.data], [409, { error: { code: 'version_mismatch', message: '保存済みの版と、いまの形の確認結果が一致しません。' } }]);
    }
    assert.equal(dump(s.app), before);
    // restate なしで 3 種類の違いなら、同じ status・code・message に details だけが足される
    rewrite(s.app, 1, (snap) => { snap.asset.name = JSON.parse(s.app.db.prepare('SELECT doc_json FROM mesh_assets').get().doc_json).name; snap.printer.name = 'X'; });
    const r = await again(s);
    assert.deepEqual([r.status, r.data.error.code, r.data.error.message, Object.keys(r.data.error).sort()], [409, 'version_mismatch', '保存済みの版と、いまの形の確認結果が一致しません。', ['code', 'details', 'message']]);
  } finally { await s.app.close(); }
});

test('2 通常の 409 の付加情報は決めた項目だけ（形の指紋・asset・原本の sha256・token・確定の時刻・面や頂点の数・体積は出さない）', async () => {
  // 守るもの: 409 の本文に出してよい値（GET で公開済みのもの）だけを出し、内部の値を漏らさない
  const s = await saved(2);
  try {
    s.app.jobs.printer = PRINTER_B;
    const r = await again(s);
    err(r, 409, 'version_mismatch');
    const v = s.first.data.version;
    const summary = (printer) => ({ level: v.check.level, dimensions: v.check.dimensions, warnings: v.check.warnings, unverified: v.check.unverified, selfIntersection: v.check.selfIntersection?.status ?? null, printer });
    const { key, ...rest } = r.data.error.details.restate;
    assert.deepEqual(r.data.error.details, { restate: { ...rest, key } });
    assert.deepEqual(rest, { workId: s.workId, versionId: v.id, seq: 1, savedAt: v.savedAt, differs: ['printer'], checkFields: [], saved: summary(v.printer), current: summary(PRINTER_B) });
    assert.match(key, /^[0-9a-f]{64}$/);
    const body = JSON.stringify(r.data);
    const sha = s.app.db.prepare('SELECT original_sha256 AS s FROM mesh_versions').get().s;
    const secrets = { shape: v.shape, token: s.token, sha256: sha, confirmedAt: v.confirmedAt };
    for (const [label, value] of Object.entries(secrets)) assert.ok(value && !body.includes(value), `${label} が本文に無い`);
    for (const word of ['"asset"', '"shape"', '"token"', 'triangles', 'vertices', 'volumeMm3', 'confirmedAt', 'original']) assert.ok(!body.includes(word), word);
  } finally { await s.app.close(); }
});

for (const [label, kind] of Object.entries(KINDS)) {
  test(`3-5 違いが ${label} だけ: 409 のキーで restate → 201・seq 2。seq 1 の行はバイト単位で同じ。differs・checkFields が正しい`, async () => {
    // 守るもの: 3 種類の違いだけのときに限り、見せた要約のキーと一致した再保存が、版を 1 つ積む（既存の行は変えない）
    const s = await saved(3);
    try {
      kind.prepare(s);
      const detail = await offered(s);
      assert.deepEqual([detail.differs, detail.checkFields, detail.seq, detail.workId], [kind.differs, kind.checkFields, 1, s.workId]);
      const seq1 = JSON.stringify(s.app.db.prepare('SELECT * FROM mesh_versions WHERE seq = 1').all());
      const workBefore = s.app.db.prepare('SELECT * FROM works').get();
      const others = JSON.stringify(['mesh_assets', 'mesh_originals', 'usage', 'gen_jobs', 'versions'].map((t) => s.app.db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r, data: r.data ? r.data.length : undefined }))));
      const r = await again(s, { restate: detail.key });
      assert.equal(r.status, 201, JSON.stringify(r.data).slice(0, 300));
      assert.deepEqual([r.data.created, r.data.version.seq, r.data.work.versionCount, r.data.version.token], [true, 2, 2, s.token]);
      assert.equal(JSON.stringify(s.app.db.prepare('SELECT * FROM mesh_versions WHERE seq = 1').all()), seq1, 'seq 1 の行は変わらない');
      assert.equal(count(s.app, 'mesh_versions'), 2);
      const workAfter = s.app.db.prepare('SELECT * FROM works').get();
      assert.deepEqual({ ...workAfter, updated_at: 0 }, { ...workBefore, updated_at: 0 }, 'works は updated_at のほか変わらない');
      assert.equal(workAfter.updated_at, r.data.version.savedAt);
      assert.equal(JSON.stringify(['mesh_assets', 'mesh_originals', 'usage', 'gen_jobs', 'versions'].map((t) => s.app.db.prepare(`SELECT * FROM ${t}`).all().map((x) => ({ ...x, data: x.data ? x.data.length : undefined })))), others, '資産・原本・課金・生成は変わらない');
    } finally { await s.app.close(); }
  });
}

test('6 shape が違うのに確定版の指紋が古いまま: restate でも 422 not_confirmed・何も書かない', async () => {
  // 守るもの: 再保存でも、確定した形といまの形が一致しなければ書かない（確定版の確認は通常の保存と同じ経路）
  const s = await saved(6);
  try {
    s.app.jobs.printer = PRINTER_B;
    const detail = await offered(s);
    const row = s.app.db.prepare('SELECT confirmed_json FROM mesh_assets').get();
    s.app.db.prepare('UPDATE mesh_assets SET confirmed_json = ?').run(JSON.stringify({ ...JSON.parse(row.confirmed_json), shape: 'f'.repeat(64) }));
    const before = dump(s.app);
    err(await again(s, { restate: detail.key }), 422, 'not_confirmed');
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});

test('7 資産の名前を写しで書き換え（other）: 通常の 409 も restate も付加情報なしの 409 version_mismatch・何も書かない', async () => {
  // 守るもの: shape・check・printer 以外の違い（other）は、キーが合っていても再保存を通さない
  const s = await saved(7);
  try {
    s.app.jobs.printer = PRINTER_B; // 3 種類の違いも同時にあるが、other が立てば手がかりを出さない
    rewrite(s.app, 1, (snap) => { snap.asset.name = '書き換えた名前'; });
    const before = dump(s.app);
    for (const extra of [{}, { restate: KEY_A }]) {
      const r = await again(s, extra);
      err(r, 409, 'version_mismatch');
      assert.deepEqual(Object.keys(r.data.error).sort(), ['code', 'message']);
    }
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});

test('8 原本を壊す（組み立てのキャッシュは残る）: restate は 500 asset_broken・何も書かない', async () => {
  // 守るもの: 原本の hash 確認を再保存でも必ず通す
  const s = await saved(8);
  try {
    s.app.jobs.printer = PRINTER_B;
    const detail = await offered(s);
    assert.ok(s.app.jobs.builds.size > 0, '前提: 組み立てのキャッシュが残っている');
    const sha = s.app.db.prepare('SELECT sha256 FROM mesh_originals').get().sha256;
    s.app.db.prepare('UPDATE mesh_originals SET data = ? WHERE sha256 = ?').run(new Uint8Array([1, 2, 3]), sha);
    const before = dump(s.app);
    err(await again(s, { restate: detail.key }), 500, 'asset_broken');
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});

test('9 操作を変えた後（token が変わる）に古いキーで restate: 409 conflict・組み立てなし・何も書かない', async () => {
  // 守るもの: 古い承認（別の形のときのキー）を、組み立ての前に断る
  const s = await saved(9);
  try {
    s.app.jobs.printer = PRINTER_B;
    const detail = await offered(s);
    await put(s.app, s.id, scale(70));
    s.app.jobs.builds.clear();
    const before = dump(s.app);
    const n = s.calls.length;
    err(await again(s, { restate: detail.key }), 409, 'conflict');
    assert.equal(s.calls.length, n, '組み立てを呼ばない');
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});

test('10 キーを受け取った後にプリンターを変える／最新の版の写しを書き換える: 409 restate_stale・付加情報は新しいキー・何も書かない', async () => {
  // 守るもの: 見せた要約と違う状態になったら通さず、新しいキーを渡して見せ直させる
  for (const [label, change] of Object.entries({
    プリンターを変える: (s) => { s.app.jobs.printer = PRINTER_C; },
    最新の版の写しを書き換える: (s) => rewrite(s.app, 1, (snap) => { snap.printer.name = '書き換えた名前'; }),
  })) {
    const s = await saved(10);
    try {
      s.app.jobs.printer = PRINTER_B;
      const detail = await offered(s);
      change(s);
      const before = dump(s.app);
      const r = await again(s, { restate: detail.key });
      assert.deepEqual([label, r.status, r.data.error?.code], [label, 409, 'restate_stale']);
      assert.match(r.data.error.details.restate.key, /^[0-9a-f]{64}$/);
      assert.notEqual(r.data.error.details.restate.key, detail.key, label);
      assert.equal(dump(s.app), before, label);
      // 新しいキーなら通る（見せ直した後の再保存）
      assert.equal((await again(s, { restate: r.data.error.details.restate.key })).status, 201, label);
    } finally { await s.app.close(); }
  }
});

test('11 同じ操作を確定し直す（確定の時刻だけ変わる）: 古いキーで 201', async () => {
  // 守るもの: confirmedAt はキーに含めない（同じ形の確かめ直しで承認を無効にしない）
  const s = await saved(11);
  try {
    s.app.jobs.printer = PRINTER_B;
    const detail = await offered(s);
    const confirmed = s.app.db.prepare('SELECT confirmed_json FROM mesh_assets').get().confirmed_json;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await put(s.app, s.id, scale(90));
    assert.equal(await tokenOf(s.app, s.id), s.token);
    assert.notEqual(s.app.db.prepare('SELECT confirmed_json FROM mesh_assets').get().confirmed_json, confirmed, '前提: 確定の時刻が変わっている');
    assert.equal((await again(s, { restate: detail.key })).status, 201);
  } finally { await s.app.close(); }
});

test('12 古い baseSeq（最新が N+2）: 409 conflict・何も書かない。最新が別内容の N+1 でも同じ', async () => {
  // 守るもの: 見ていない版が積まれた後の再保存を通さない
  const s = await saved(12);
  try {
    await put(s.app, s.id, scale(70));
    const second = await save(s.app, s.id, { token: await tokenOf(s.app, s.id), workId: s.workId, baseSeq: 1 });
    assert.equal(second.status, 201);
    await put(s.app, s.id, scale(60));
    const token3 = await tokenOf(s.app, s.id);
    assert.equal((await save(s.app, s.id, { token: token3, workId: s.workId, baseSeq: 2 })).status, 201);
    const before = dump(s.app);
    s.app.jobs.builds.clear();
    const n = s.calls.length;
    err(await save(s.app, s.id, { token: token3, workId: s.workId, baseSeq: 1, restate: KEY_A }), 409, 'conflict'); // 最新が N+2
    assert.equal(s.calls.length, n, '事前の断りで止まり、組み立てを呼ばない');
    err(await save(s.app, s.id, { token: token3, workId: s.workId, baseSeq: 2, restate: KEY_A }), 409, 'conflict'); // 最新が N+1（キーが合わない）
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});

test('13 201 の後に同じ要求を再送: 200・created:false・同じ版の id・行は変わらない', async () => {
  // 守るもの: 再送の証明（token・中身・キーの 3 つが揃う）が成り立てば、版を増やさず同じ版を返す
  const s = await saved(13);
  try {
    s.app.jobs.printer = PRINTER_B;
    const detail = await offered(s);
    const first = await again(s, { restate: detail.key });
    assert.equal(first.status, 201);
    const before = dump(s.app);
    const r = await again(s, { restate: detail.key });
    assert.deepEqual([r.status, r.data.created, r.data.version.id], [200, false, first.data.version.id]);
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});

test('14 プリンター B のキーで 201 → プリンター C に変えて同じキーで再送: 409 conflict（token が同じでも中身が違う）', async () => {
  // 守るもの: 再送の証明は「最新の版がいまの中身と同じ」であること。token だけでは「保存済み」と答えない
  const s = await saved(14);
  try {
    s.app.jobs.printer = PRINTER_B;
    const detail = await offered(s);
    assert.equal((await again(s, { restate: detail.key })).status, 201);
    s.app.jobs.printer = PRINTER_C;
    const before = dump(s.app);
    err(await again(s, { restate: detail.key }), 409, 'conflict');
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});

test('15 別の要求が restate で N+1 を書いた後、自分の古い baseSeq と別のキーで送る: 409・何も書かない', async () => {
  // 守るもの: 別の要求が積んだ版を、自分のキーでは「再送」と認めない
  const s = await saved(15);
  try {
    s.app.jobs.printer = PRINTER_B;
    const detail = await offered(s);
    assert.equal((await again(s, { restate: detail.key })).status, 201);
    const before = dump(s.app);
    for (const key of [KEY_A, 'b'.repeat(64)]) err(await again(s, { restate: key }), 409, 'conflict');
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});

test('16 同じキーの restate を同時に 2 本: 201 と 200 が 1 つずつ・版は N+1 の 1 件', async () => {
  // 守るもの: 判定と書き込みが 1 つのトランザクションで、二重に積まない（どちらの順でも 201 と 200 になる）
  const s = await saved(16);
  try {
    s.app.jobs.printer = PRINTER_B;
    const detail = await offered(s);
    const gate = latch();
    const reached = latch();
    s.app.jobs.builds.clear();
    s.state.hold = gate.promise;
    s.state.held = reached.open;
    const both = [again(s, { restate: detail.key }), again(s, { restate: detail.key })];
    await reached.promise; // 先の要求が組み立てで止まっている（事前の断りは最新 = N を見て通過済み）
    // 2 本目も事前の断りを通り、同じ組み立てに合流したことを確かめてから開く（合流すると recheckWanted に再び載る。待ち時間は固定しない）
    s.app.jobs.recheckWanted.clear();
    while (s.app.jobs.recheckWanted.size === 0) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(count(s.app, 'mesh_versions'), 1, '開く前: まだどちらも書いていない（2 本とも最新 = N を見ている）');
    gate.open();
    const rs = await Promise.all(both);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 201], rs.map((r) => JSON.stringify(r.data).slice(0, 200)).join());
    assert.deepEqual(rs.map((r) => r.data.created).sort(), [false, true], '後に書き込み側へ入った方は最新 = N+1 を見て、再送の証明で 200');
    assert.equal(rs[0].data.version.id, rs[1].data.version.id);
    assert.deepEqual(s.app.db.prepare('SELECT seq FROM mesh_versions ORDER BY seq').all().map((r) => r.seq), [1, 2]);
  } finally { await s.app.close(); }
});

test('17 restate と PUT /operations の競合: PUT が先に書けば restate は 409 で何も書かない。restate が先なら版は保存した時点の形のまま', async () => {
  // 守るもの: 組み立てを待つ間に資産が変われば、古い形では書かない（資産の行の照合）
  const s = await saved(17);
  try {
    s.app.jobs.printer = PRINTER_B;
    const detail = await offered(s);
    // (i) restate の組み立てを止め、その間に PUT が完了する
    const gate = latch();
    const reached = latch();
    s.app.jobs.builds.clear();
    s.state.hold = gate.promise;
    s.state.held = reached.open;
    const pending = again(s, { restate: detail.key });
    await reached.promise;
    assert.equal((await put(s.app, s.id, scale(70))).status, 200);
    const afterPut = dump(s.app);
    gate.open();
    err(await pending, 409, 'conflict');
    assert.equal(dump(s.app), afterPut);
    assert.equal(count(s.app, 'mesh_versions'), 1);
  } finally { await s.app.close(); }
  // (ii) PUT の組み立てを止め、その間に restate が完了する
  const t = await saved(18);
  try {
    t.app.jobs.printer = PRINTER_B;
    const detail = await offered(t);
    const gate = latch();
    const reached = latch();
    t.state.hold = gate.promise;
    t.state.held = reached.open;
    const slowPut = put(t.app, t.id, scale(60));
    await reached.promise;
    const r = await again(t, { restate: detail.key });
    assert.equal(r.status, 201, JSON.stringify(r.data).slice(0, 300));
    gate.open();
    assert.equal((await slowPut).status, 200);
    assert.deepEqual(JSON.parse(t.app.db.prepare('SELECT snapshot_json FROM mesh_versions WHERE seq = 2').get().snapshot_json).asset.operations, scale(90), '版は保存した時点の形のまま');
  } finally { await t.app.close(); }
});

test('18 壊れた版: 最新が壊れている／baseSeq+1 の証明で prev が壊れている／証明の最新が壊れている → 500 version_broken・何も書かない', async () => {
  // 守るもの: 読めない版の上には積まず、読めない版を「保存済み」の証明に使わない
  const s = await saved(19);
  try {
    breakSeq(s.app, 1);
    const before = dump(s.app);
    err(await again(s, { restate: KEY_A }), 500, 'version_broken');
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
  const t = await saved(20);
  try {
    t.app.jobs.printer = PRINTER_B;
    const detail = await offered(t);
    assert.equal((await again(t, { restate: detail.key })).status, 201);
    breakSeq(t.app, 1); // prev が壊れている
    const before = dump(t.app);
    err(await again(t, { restate: detail.key }), 500, 'version_broken');
    assert.equal(dump(t.app), before);
  } finally { await t.app.close(); }
  const u = await saved(21);
  try {
    u.app.jobs.printer = PRINTER_B;
    const detail = await offered(u);
    assert.equal((await again(u, { restate: detail.key })).status, 201);
    breakSeq(u.app, 2); // 証明に使う最新が壊れている
    const before = dump(u.app);
    err(await again(u, { restate: detail.key }), 500, 'version_broken');
    assert.equal(dump(u.app), before);
  } finally { await u.app.close(); }
});

test('19 違いが無い状態で restate: 409 restate_stale（付加情報なし）・何も書かない', async () => {
  // 守るもの: 見せるべき違いが無いなら、再保存の入口にしない
  const s = await saved(22);
  try {
    const before = dump(s.app);
    const r = await again(s, { restate: KEY_A });
    err(r, 409, 'restate_stale');
    assert.deepEqual(Object.keys(r.data.error).sort(), ['code', 'message']);
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});

test('20 入力: restate が true・null・短い・大文字・workId が null・baseSeq が無い・未知のキー → 400・何も書かない', async () => {
  // 守るもの: restate は 64 桁の 16 進だけ。既存の作品（workId と baseSeq）が必須。曖昧な形は通さない
  const s = await saved(23);
  try {
    const { token, workId } = s;
    // 組み立てのキャッシュを空にする: 入力の検証が組み立ての前にあることを固定する（温まったままだと、検証を外しても組み立てが走らず見逃す）
    s.app.jobs.builds.clear();
    const before = dump(s.app);
    const calls = s.calls.length;
    for (const body of [
      { token, workId, baseSeq: 1, restate: true }, { token, workId, baseSeq: 1, restate: null }, { token, workId, baseSeq: 1, restate: 'abc' },
      { token, workId, baseSeq: 1, restate: KEY_A.toUpperCase() }, { token, workId, baseSeq: 1, restate: `${KEY_A}0` }, { token, workId, baseSeq: 1, restate: 5 },
      { token, workId: null, restate: KEY_A }, { token, workId: null, baseSeq: 1, restate: KEY_A }, { token, workId, restate: KEY_A },
      { token, workId, baseSeq: 1, restate: KEY_A, extra: 1 },
    ]) err(await save(s.app, s.id, body), 400, 'invalid_request');
    assert.equal(s.calls.length, calls);
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});

test('21 再保存でも確定版の確認は同じ: 確定版が無い／確定版と操作が食い違う → 422 not_confirmed・全テーブル不変', async () => {
  // 守るもの: 確定版でない形を、restate で保存させない（not_confirmed の判定は通常の保存と同じ 1 本の経路）
  for (const [label, change] of Object.entries({
    '確定版が無い（confirmed_json が null）': (app) => app.db.prepare('UPDATE mesh_assets SET confirmed_json = NULL').run(),
    '確定版と操作が食い違う': (app) => {
      const row = app.db.prepare('SELECT confirmed_json FROM mesh_assets').get();
      app.db.prepare('UPDATE mesh_assets SET confirmed_json = ?').run(JSON.stringify({ ...JSON.parse(row.confirmed_json), operations: scale(33) }));
    },
  })) {
    const s = await saved(24);
    try {
      s.app.jobs.printer = PRINTER_B;
      const detail = await offered(s);
      change(s.app);
      const before = dump(s.app);
      const r = await again(s, { restate: detail.key });
      assert.deepEqual([label, r.status, r.data.error?.code], [label, 422, 'not_confirmed']);
      assert.equal(dump(s.app), before, label);
    } finally { await s.app.close(); }
  }
});

test('22 unverified（未検証の事項）だけが違う: differs は check・checkFields は unverified。要約に両方の値が出て、キーで 201', async () => {
  // 守るもの: checkFields に出た項目の値を、利用者が要約で見られる
  const s = await saved(25);
  try {
    rewrite(s.app, 1, (snap) => { snap.check.unverified = ['古い未検証の事項']; });
    const d = await offered(s);
    assert.deepEqual([d.differs, d.checkFields, d.saved.unverified], [['check'], ['unverified'], ['古い未検証の事項']]);
    assert.deepEqual(d.current.unverified, s.first.data.version.check.unverified);
    assert.notDeepEqual(d.current.unverified, d.saved.unverified);
    assert.equal((await again(s, { restate: d.key })).status, 201);
  } finally { await s.app.close(); }
});

test('26 token が古くても、workId が null の restate は 400（形式の検査で断る。409 conflict にしない）・何も書かない', async () => {
  // 守るもの: restate は既存の作品（workId）が必須。token の照合より前に、API の形式の検査で断る
  const s = await saved(26);
  try {
    await put(s.app, s.id, scale(70)); // s.token は古くなる
    const before = dump(s.app);
    err(await save(s.app, s.id, { token: s.token, workId: null, restate: KEY_A }), 400, 'invalid_request');
    assert.equal(dump(s.app), before);
  } finally { await s.app.close(); }
});
