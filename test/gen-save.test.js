// 確定版を作品の版として保存する API（POST /api/gen/assets/:id/save。C-1b）。実 DB・mock-creative・inlineTasks。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineTasks, startTestApp } from './helpers.js';
import { AppError } from '../server/errors.js';
import { selfIntersections } from '../shared/mesh/intersect.js';
import { defaultSpec } from '../shared/spec.js';

const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const made = async (app, n) => (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `save-${String(n).padStart(4, '0')}` })).data.job.assetId;
const put = (app, id, operations) => app.call('PUT', `/api/gen/assets/${id}/operations`, { operations });
const tokenOf = async (app, id) => (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
const save = (app, id, body) => app.call('POST', `/api/gen/assets/${id}/save`, body);
const dump = (app) => JSON.stringify(['works', 'mesh_versions', 'mesh_assets', 'versions', 'usage', 'gen_jobs'].map((t) => app.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const count = (app, t) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
const err = (r, status, code) => assert.deepEqual([r.status, r.data.error?.code], [status, code]);

/** 検査の失敗・組み立ての停止を切り替えられる app。 */
async function ctl() {
  const state = { fail: false, hold: null };
  const inner = inlineTasks({ selfIntersect: (mesh) => { if (state.fail) throw new AppError(504, 'task_timeout', 'x'); return selfIntersections(mesh); } });
  const tasks = {
    calls: inner.calls,
    async run(name, input) {
      if (name === 'asset.build' && state.hold) { const waiting = state.hold; state.hold = null; await waiting; }
      return inner.run(name, input);
    },
    close: async () => {},
  };
  const app = await startTestApp({ tasks });
  return { app, state, calls: inner.calls };
}

test('1 新規保存: 201・作品 1 件（mesh）・版 seq 1。snapshot の asset は GET と一致し、資産の行・usage・生成は変わらない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 1);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const rowBefore = app.db.prepare('SELECT * FROM mesh_assets').all();
    const usageBefore = JSON.stringify(app.db.prepare('SELECT * FROM usage').all());
    const jobsBefore = count(app, 'gen_jobs');
    const r = await save(app, id, { token, workId: null });
    assert.equal(r.status, 201);
    assert.equal(r.data.created, true);
    assert.deepEqual([r.data.work.content, r.data.work.versionCount, r.data.work.name, r.data.version.seq, r.data.version.assetId, r.data.version.token], ['mesh', 1, '猫の置物', 1, id, token]);
    assert.deepEqual(r.data.version.operations, scale(90));
    assert.equal(count(app, 'works'), 1);
    const snap = JSON.parse(app.db.prepare('SELECT snapshot_json FROM mesh_versions').get().snapshot_json);
    assert.deepEqual([snap.asset.operations, snap.asset.name, snap.asset.source.mock, snap.shape.length], [scale(90), '猫の置物', true, 64]);
    assert.deepEqual(app.db.prepare('SELECT * FROM mesh_assets').all(), rowBefore);
    assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM usage').all()), usageBefore);
    assert.equal(count(app, 'gen_jobs'), jobsBefore);
  } finally { await app.close(); }
});

test('2 追記: seq 2・updated_at は更新・名前は変わらない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 2);
    await put(app, id, scale(90));
    const first = await save(app, id, { token: await tokenOf(app, id), workId: null });
    await put(app, id, scale(70));
    const seq1 = JSON.stringify(app.db.prepare('SELECT * FROM mesh_versions WHERE seq = 1').all());
    const r = await save(app, id, { token: await tokenOf(app, id), workId: first.data.work.id, baseSeq: 1 });
    assert.equal(r.status, 201);
    assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM mesh_versions WHERE seq = 1').all()), seq1, '追記しても seq 1 の行は変わらない');
    assert.deepEqual([r.data.version.seq, r.data.work.versionCount, r.data.work.name, r.data.work.createdAt], [2, 2, first.data.work.name, first.data.work.createdAt]);
    assert.deepEqual(r.data.version.operations, scale(70));
    assert.ok(r.data.work.updatedAt >= first.data.work.updatedAt);
  } finally { await app.close(); }
});

test('3 token 不一致: 409。行は増えず、タスクも呼ばれない（組み立ての前）', async () => {
  const { app, calls } = await ctl();
  try {
    const id = await made(app, 3);
    await put(app, id, scale(90));
    const stale = await tokenOf(app, id);
    await put(app, id, scale(70));
    const before = dump(app);
    app.jobs.builds.clear(); // 組み立てを持っていないとき、照合の前に組み立てれば、タスクが呼ばれる
    const n = calls.length;
    err(await save(app, id, { token: stale, workId: null }), 409, 'conflict');
    assert.equal(calls.length, n);
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('4 確定版でない: 下書き・大きさ未指定は 422 not_confirmed。組み立ても書き込みも無い', async () => {
  const { app, state, calls } = await ctl();
  try {
    const id = await made(app, 4);
    const unsized = await tokenOf(app, id); // 大きさ未指定: confirmed_json は NULL
    let before = dump(app);
    let n = calls.length;
    err(await save(app, id, { token: unsized, workId: null }), 422, 'not_confirmed');
    assert.deepEqual([calls.length, dump(app)], [n, before]);
    await put(app, id, scale(90)); // 確定版 90
    state.fail = true;
    await put(app, id, scale(95)); // 下書き 95
    state.fail = false;
    const draft = await tokenOf(app, id);
    before = dump(app);
    n = calls.length;
    err(await save(app, id, { token: draft, workId: null }), 422, 'not_confirmed');
    assert.deepEqual([calls.length, dump(app)], [n, before]);
    assert.equal(count(app, 'mesh_versions'), 0);
  } finally { await app.close(); }
});

test('5 関門で拒否: 確定版はあるが検査を行えなければ 422 not_exportable。行は増えない', async () => {
  const { app, state } = await ctl();
  try {
    const id = await made(app, 5);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    state.fail = true;
    app.jobs.builds.clear();
    app.jobs.intersections.clear?.();
    const before = dump(app);
    const r = await save(app, id, { token, workId: null });
    err(r, 422, 'not_exportable');
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('6a 保存している間に別の画面が変更: 409 で何も書かない', async () => {
  const { app, state } = await ctl();
  try {
    const id = await made(app, 6);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    app.jobs.builds.clear();
    let open;
    state.hold = new Promise((resolve) => { open = resolve; });
    const pending = save(app, id, { token, workId: null });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await put(app, id, scale(70));
    const before = dump(app); // 別の画面の変更が入った後の状態。保存はこれに何も足してはいけない
    open();
    err(await pending, 409, 'conflict');
    assert.equal(count(app, 'works') + count(app, 'mesh_versions'), 0);
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('6b 同じ token の新規保存を同時に 2 本: 201 と 200 が 1 つずつ・作品は 1 件。6c 古い baseSeq は 409', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 7);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const rs = await Promise.all([save(app, id, { token, workId: null }), save(app, id, { token, workId: null })]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 201]);
    assert.equal(rs[0].data.work.id, rs[1].data.work.id);
    assert.equal(rs[0].data.version.id, rs[1].data.version.id);
    assert.deepEqual([count(app, 'works'), count(app, 'mesh_versions')], [1, 1]);
    const workId = rs[0].data.work.id;
    await put(app, id, scale(70));
    assert.equal((await save(app, id, { token: await tokenOf(app, id), workId, baseSeq: 1 })).status, 201);
    await put(app, id, scale(60));
    const before = dump(app);
    err(await save(app, id, { token: await tokenOf(app, id), workId, baseSeq: 1 }), 409, 'conflict');
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('7 冪等: 同じ要求の 2 回目は 200・created:false・同じ版・件数は変わらない。関門は再送でも通す', async () => {
  const { app, state } = await ctl();
  try {
    const id = await made(app, 8);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const a = await save(app, id, { token, workId: null });
    const before = dump(app);
    const b = await save(app, id, { token, workId: null });
    assert.deepEqual([b.status, b.data.created, b.data.version.id], [200, false, a.data.version.id]);
    const c = await save(app, id, { token, workId: a.data.work.id, baseSeq: 1 });
    assert.deepEqual([c.status, c.data.created, c.data.version.id], [200, false, a.data.version.id]);
    assert.equal(dump(app), before);
    state.fail = true; // 関門が通らなければ、保存済みでも「保存済み」と答えない
    app.jobs.builds.clear();
    app.jobs.intersections.clear?.();
    err(await save(app, id, { token, workId: null }), 422, 'not_exportable');
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('8 入力: 400（token・workId・baseSeq・未知のキー）、415、403、404、asset_mismatch', async () => {
  const { app, calls } = await ctl();
  try {
    const id = await made(app, 9);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const first = await save(app, id, { token, workId: null });
    const workId = first.data.work.id;
    const before = dump(app);
    const bads = [
      {}, { workId: null }, { token: 'abc', workId: null }, { token: token.toUpperCase(), workId: null }, { token: 5, workId: null }, { token },
      { token, workId: 'x' }, { token, workId: 5 }, { token, workId: workId.toUpperCase() + 'z' },
      { token, workId, }, { token, workId, baseSeq: 0 }, { token, workId, baseSeq: 1.5 }, { token, workId, baseSeq: '1' },
      { token, workId: null, baseSeq: 1 }, { token, workId: null, extra: 1 }, { token, workId: null, baseSeq: 'x' },
    ];
    for (const body of bads) err(await save(app, id, body), 400, 'invalid_request');
    assert.equal(dump(app), before);
    assert.equal((await app.call('POST', `/api/gen/assets/${id}/save`, 'token=x', { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await app.call('POST', `/api/gen/assets/${id}/save`, { token, workId: null }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    err(await save(app, '55555555-5555-4555-8555-555555555555', { token, workId: null }), 404, 'not_found');
    app.jobs.builds.clear(); // 保存先の事前確認は組み立ての前: 以降の 404 / asset_mismatch では、タスクが 1 回も呼ばれない
    const n = calls.length;
    err(await save(app, id, { token, workId: '33333333-3333-4333-8333-333333333333', baseSeq: 1 }), 404, 'not_found');
    const design = (await app.call('POST', '/api/works', { spec: defaultSpec(), source: 'manual' })).data.work;
    const beforeDesign = dump(app);
    err(await save(app, id, { token, workId: design.id, baseSeq: 1 }), 404, 'not_found');
    assert.equal(dump(app), beforeDesign);
    assert.equal(calls.length, n, '404 でタスクは呼ばれない');
    const other = await made(app, 10);
    await put(app, other, scale(80));
    const beforeOther = dump(app);
    const otherToken = await tokenOf(app, other);
    app.jobs.builds.clear();
    const m = calls.length;
    err(await save(app, other, { token: otherToken, workId, baseSeq: 1 }), 409, 'asset_mismatch');
    assert.equal(calls.length, m, 'asset_mismatch でタスクは呼ばれない');
    assert.equal(dump(app), beforeOther);
  } finally { await app.close(); }
});

test('10 GET は書かない: 保存の後の GET・recheck・preview・書き出し・作品一覧の前後で、行が変わらない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 11);
    await put(app, id, scale(90));
    await save(app, id, { token: await tokenOf(app, id), workId: null });
    const before = dump(app);
    for (const p of ['', '?recheck=1', '/preview', '/model.stl', '/model.glb']) assert.equal((await app.call('GET', `/api/gen/assets/${id}${p}`)).status, 200, p);
    assert.equal((await app.call('GET', '/api/gen/assets')).status, 200);
    assert.deepEqual((await app.call('GET', '/api/works')).data.works, []);
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('9 確定版の形の指紋（confirmed_json の shape）がいまの形と違えば 422 not_confirmed。行は変わらない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 12);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const row = app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(id);
    const forged = JSON.stringify({ ...JSON.parse(row.confirmed_json), shape: 'f'.repeat(64) });
    app.db.prepare('UPDATE mesh_assets SET confirmed_json = ? WHERE id = ?').run(forged, id);
    const before = dump(app);
    err(await save(app, id, { token, workId: null }), 422, 'not_confirmed');
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

const breakVersion = (app) => app.db.prepare("UPDATE mesh_versions SET snapshot_json = '{broken'").run();
const rewriteSnapshot = (app, edit) => {
  const row = app.db.prepare('SELECT id, snapshot_json FROM mesh_versions WHERE seq = 1').get();
  const snap = JSON.parse(row.snapshot_json);
  edit(snap);
  app.db.prepare('UPDATE mesh_versions SET snapshot_json = ? WHERE id = ?').run(JSON.stringify(snap), row.id);
};

test('11 壊れた既存の版への新規の再送: 500 version_broken。行は変わらない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 13);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    assert.equal((await save(app, id, { token, workId: null })).status, 201);
    breakVersion(app);
    const before = dump(app);
    err(await save(app, id, { token, workId: null }), 500, 'version_broken');
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('12 壊れた最新の版への追記: 500 version_broken。行は変わらない（seq 2 を積まない）', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 14);
    await put(app, id, scale(90));
    const first = await save(app, id, { token: await tokenOf(app, id), workId: null });
    breakVersion(app);
    await put(app, id, scale(70));
    const before = dump(app);
    err(await save(app, id, { token: await tokenOf(app, id), workId: first.data.work.id, baseSeq: 1 }), 500, 'version_broken');
    assert.equal(dump(app), before);
    assert.equal(count(app, 'mesh_versions'), 1);
  } finally { await app.close(); }
});

test('13 版の無いメッシュ作品への追記: 500 version_broken。行は変わらない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 15);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const workId = '44444444-4444-4444-8444-444444444444';
    app.db.prepare("INSERT INTO works (id, name, created_at, updated_at, content) VALUES (?, 'x', 't', 't', 'mesh')").run(workId);
    const before = dump(app);
    err(await save(app, id, { token, workId, baseSeq: 1 }), 500, 'version_broken');
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('14 冪等な再送で shape が食い違う（列と写しを矛盾なく書き換え）: どちらの経路も 409 version_mismatch。行は変わらない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 16);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const first = await save(app, id, { token, workId: null });
    app.db.prepare("UPDATE mesh_versions SET shape = ? WHERE seq = 1").run('f'.repeat(64));
    rewriteSnapshot(app, (snap) => { snap.shape = 'f'.repeat(64); });
    assert.ok(app.db.prepare('SELECT 1 FROM mesh_versions WHERE shape = ?').get('f'.repeat(64)));
    const before = dump(app);
    err(await save(app, id, { token, workId: null }), 409, 'version_mismatch');
    err(await save(app, id, { token, workId: first.data.work.id, baseSeq: 1 }), 409, 'version_mismatch');
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('15 冪等な再送で printer・check の写しが食い違う: 失敗し、行は変わらない', async () => {
  const edits = {
    'printer.name': (snap) => { snap.printer.name = '別のプリンター'; },
    'check.dimensions': (snap) => { snap.check.dimensions = [1, 2, 3]; },
    'check.level': (snap) => { snap.check.level = snap.check.level === 'ok' ? 'warn' : 'ok'; },
  };
  for (const [label, edit] of Object.entries(edits)) {
    const { app } = await ctl();
    try {
      const id = await made(app, 17);
      await put(app, id, scale(90));
      const token = await tokenOf(app, id);
      const first = await save(app, id, { token, workId: null });
      rewriteSnapshot(app, edit);
      const before = dump(app);
      for (const body of [{ token, workId: null }, { token, workId: first.data.work.id, baseSeq: 1 }]) {
        const r = await save(app, id, body);
        assert.deepEqual([label, r.status, r.data.error?.code], [label, 409, 'version_mismatch']);
      }
      assert.equal(dump(app), before, label);
    } finally { await app.close(); }
  }
});

test('16 資産の名前を DB で直接変えた後の再送（古い token）は失敗し、行は変わらない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 18);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const first = await save(app, id, { token, workId: null });
    const doc = JSON.parse(app.db.prepare('SELECT doc_json FROM mesh_assets WHERE id = ?').get(id).doc_json);
    app.db.prepare('UPDATE mesh_assets SET doc_json = ? WHERE id = ?').run(JSON.stringify({ ...doc, name: '書き換えた名前' }), id);
    const before = dump(app);
    for (const body of [{ token, workId: null }, { token, workId: first.data.work.id, baseSeq: 1 }]) {
      const r = await save(app, id, body);
      assert.ok(r.status >= 400, String(r.status));
    }
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

test('17 同じ形を確かめ直してからの再送（確定の時刻だけが変わる）は、従来どおり 200・created:false。版は増えない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 17);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const a = await save(app, id, { token, workId: null });
    assert.equal(a.status, 201);
    const confirmedBefore = app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(id).confirmed_json;
    await new Promise((r) => setTimeout(r, 5));
    await put(app, id, scale(90)); // 同じ操作をもう一度確定する（token は同じ、確定の時刻だけが新しくなる）
    assert.equal(await tokenOf(app, id), token);
    assert.notEqual(app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(id).confirmed_json, confirmedBefore, '前提: 確定の記録（時刻）が変わっている');
    const versions = JSON.stringify(app.db.prepare('SELECT * FROM mesh_versions ORDER BY rowid').all());
    const b = await save(app, id, { token, workId: null });
    assert.deepEqual([b.status, b.data.created, b.data.version.id], [200, false, a.data.version.id]);
    const c = await save(app, id, { token, workId: a.data.work.id, baseSeq: 1 });
    assert.deepEqual([c.status, c.data.created, c.data.version.id], [200, false, a.data.version.id]);
    assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM mesh_versions ORDER BY rowid').all()), versions);
  } finally { await app.close(); }
});

test('18 確定の後に元のメッシュが壊れた（組み立てのキャッシュは残っている）: 追記は 500 asset_broken で行を変えない（新規は 1 資産 = 1 作品で 409 work_exists。作品の無い新規は 19、再送は 20）', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 18);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const a = await save(app, id, { token, workId: null });
    assert.equal(a.status, 201);
    await put(app, id, scale(80));
    const token2 = await tokenOf(app, id);
    assert.ok(app.jobs.builds.size > 0, '前提: 組み立てのキャッシュが残っている');
    const sha = app.db.prepare('SELECT sha256 FROM mesh_originals').get().sha256;
    app.db.prepare('UPDATE mesh_originals SET data = ? WHERE sha256 = ?').run(new Uint8Array([1, 2, 3]), sha);
    const before = dump(app);
    // 1 資産 = 1 作品（C-2a）: すでに作品がある資産への新規（workId: null）は、原本の確認より前に 409 work_exists で断られる
    err(await save(app, id, { token: token2, workId: null }), 409, 'work_exists');
    err(await save(app, id, { token: token2, workId: a.data.work.id, baseSeq: 1 }), 500, 'asset_broken');
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});

const breakOriginal = (app) => {
  assert.ok(app.jobs.builds.size > 0, '前提: 組み立てのキャッシュが残っている');
  const sha = app.db.prepare('SELECT sha256 FROM mesh_originals').get().sha256;
  app.db.prepare('UPDATE mesh_originals SET data = ? WHERE sha256 = ?').run(new Uint8Array([1, 2, 3]), sha);
};

test('19 作品の無い資産の新規保存で元のメッシュが壊れている（キャッシュは残っている）: 500 asset_broken。作品は作られない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 19);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    breakOriginal(app);
    const before = dump(app);
    err(await save(app, id, { token, workId: null }), 500, 'asset_broken');
    assert.equal(dump(app), before);
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM works WHERE content = 'mesh'").get().n, 0);
  } finally { await app.close(); }
});

test('20 保存済みの版の再送で元のメッシュが壊れている: 新規・追記のどちらの再送も 500 asset_broken（「保存済み」と答えない）。行は変わらない', async () => {
  const { app } = await ctl();
  try {
    const id = await made(app, 20);
    await put(app, id, scale(90));
    const token = await tokenOf(app, id);
    const a = await save(app, id, { token, workId: null });
    assert.equal(a.status, 201);
    breakOriginal(app);
    const before = dump(app);
    err(await save(app, id, { token, workId: null }), 500, 'asset_broken');
    err(await save(app, id, { token, workId: a.data.work.id, baseSeq: 1 }), 500, 'asset_broken');
    assert.equal(dump(app), before);
  } finally { await app.close(); }
});
