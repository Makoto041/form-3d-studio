// 自由造形の書き出しの関門を fail closed に保つための是正（2026-12-12 の PM の決定 1〜5）の回帰試験。
//   1. 自動の読み取り（画面の同期・保存の失敗の後の確認・preview）は、いまの状態を読むだけ。失敗した組み立て・検査を再起動しない。
//      やり直すのは利用者の明示的な操作（開き直す ?recheck=1・PUT・書き出し・生成の実行）だけ。
//   2. 同じプロセスで重い処理をする経路は無い（GenJobs はプール必須）。試験の代役 inlineTasks は test/ の中だけ。製品の起動はプールを使う。
//   3. 取り込みの自動の再試行は、処理の開始前の task_busy だけ 1 回（原因不明の失敗も再試行しない）。
//   4. 同じ形の要求が重なっても、組み立て・検査は 1 回（recheck の有無でキーを分けない）。結果を取り違えない・古い結果を流用しない。
//   5. 関門を通らない保存は未確定の下書き。確定版（confirmed_json）を上書きしない。全出力経路（STL / GLB）は 422。
// 鍵・外部通信なし。検査の失敗は、同じプロセスの代役（inlineTasks）の自己交差の検査の差し替えで起こす（実際の子での失敗は
// test/gen-self-intersect-tasks.test.js・test/gen-tasks-http.test.js）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { inlineTasks, startTestApp } from './helpers.js';
import { AppError } from '../server/errors.js';
import { FAILURE_MEMORY_ENTRIES, GenJobs, readConfirmed } from '../server/gen/jobs.js';
import { openDb, SCHEMA_VERSION } from '../server/db.js';
import { startServer } from '../server/index.js';
import { loadConfig } from '../server/config.js';
import { selfIntersections } from '../shared/mesh/intersect.js';
import { SELF_INTERSECTION_UNCHECKED_REASONS } from '../shared/mesh/asset.js';
import { defineProvider } from '../shared/gen/providers.js';

const ROOT = new URL('../', import.meta.url).pathname;
const key = (n) => `fail-closed-${String(n).padStart(4, '0')}`;
const scale = (to) => [{ op: 'scale', axis: 'z', to }];
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const childrenOf = () => spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);

/**
 * 自己交差の検査（inlineTasks の mesh.selfIntersections）を、mode で失敗させる差し替え。mode が null なら製品の検査器のまま。
 * task_* は、プールのエラーと同じ AppError（コードは同じに対応する）。mismatch は別の形の指紋を返す。
 */
function controlledCheck() {
  const state = { mode: null, calls: 0 };
  const fn = (mesh) => {
    state.calls += 1;
    const { mode } = state;
    if (mode === null) return selfIntersections(mesh);
    if (mode === 'found') return { ...selfIntersections(mesh), status: 'found', count: 1, pairs: [[0, 1]] };
    if (mode === 'limitedFound') return { ...selfIntersections(mesh, { workLimit: 1000 }), count: 1, pairs: [[0, 1]] };
    if (mode === 'limited') return selfIntersections(mesh, { workLimit: 1000 });
    if (mode === 'invalid') return { status: 'invalid', reason: { code: 'size' } };
    if (mode === 'throw') throw new RangeError('boom /home/secret');
    if (mode === 'mismatch') return { ...selfIntersections(mesh), shape: '0'.repeat(64) };
    throw new AppError(500, mode, '内部の文言 /secret/path'); // task_timeout など
  };
  return { state, fn };
}

/**
 * 代役のプール: inlineTasks に、タスクごとの呼び出しの数・組み立ての失敗（buildFault）・実行の保留（hold）を足す。
 * hold[name] が Promise なら、その件はそれが解決するまで始めない（重なった要求を確実に作るため）。
 */
function harness(selfIntersect) {
  const inner = inlineTasks({ selfIntersect });
  const w = {
    calls: inner.calls,
    inputs: [],
    buildFault: null,
    hold: {},
    async run(name, input) {
      w.inputs.push({ name, keys: Object.keys(input).sort() });
      if (w.hold[name]) await w.hold[name];
      if (name === 'asset.build' && w.buildFault) { inner.calls.push(name); throw new AppError(504, w.buildFault, '内部の文言'); }
      return inner.run(name, input);
    },
    close: async () => {},
  };
  return w;
}
const count = (pool, name) => pool.calls.filter((n) => n === name).length;
function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

async function made(app, n = 1) {
  const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(n) });
  assert.equal(created.status, 201, JSON.stringify(created.data).slice(0, 300));
  return created.data.job.assetId;
}
const confirmedJson = (app, id) => app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(id).confirmed_json;
const docOps = (app, id) => JSON.parse(app.db.prepare('SELECT doc_json FROM mesh_assets WHERE id = ?').get(id).doc_json).operations;

// ---------------------------------------------------------------- 2. プールなしの経路は無い

test('決定 2: GenJobs はプール必須。無い・run を持たない・null は構築しない（TypeError。同じプロセスへ切り替える先が無い）', async () => {
  const app = await startTestApp();
  try {
    const base = { db: app.db, budget: app.budget, gen: app.config.gen, printer: app.config.printer, providers: app.jobs.providers };
    for (const tasks of [undefined, null, {}, { run: 'x' }, 5, 'pool']) {
      assert.throws(() => new GenJobs({ ...base, tasks }), TypeError, String(tasks));
    }
    assert.doesNotThrow(() => new GenJobs({ ...base, tasks: inlineTasks() }));
  } finally { await app.close(); }
});

test('決定 2: 製品のコードに、同じプロセスで形を組み立て・検査・書き出す経路も、試験の代役への参照も無い（ソースの走査）', () => {
  for (const file of ['jobs.js', 'mesh-works.js']) {
    const source = readFileSync(path.join(ROOT, 'server/gen', file), 'utf8');
    const imports = source.split('\n').filter((line) => line.startsWith('import '));
    // 親で重い処理をする関数（組み立て・検査器・読み取り・書き出しの符号化）を取り込んでいない
    for (const name of ['buildAsset', 'selfIntersections', 'parseMesh', 'encodeAssetMesh', 'applyOperations', 'checkMesh', 'findTask']) {
      assert.ok(!imports.some((line) => new RegExp(`\\b${name}\\b`).test(line)), `${file} が ${name} を取り込んでいる`);
    }
  }
  const jobs = readFileSync(path.join(ROOT, 'server/gen/jobs.js'), 'utf8');
  assert.ok(!/this\.tasks\s*\?|!this\.tasks|tasks\s*=\s*null/.test(jobs), 'プールの有無で分かれる経路が無い');
  // 試験の代役（inlineTasks）・test/ への参照は、製品のコード（server・shared・web・scripts）に無い
  const files = [];
  for (const dir of ['server', 'shared', 'web', 'scripts']) {
    for (const f of readdirSync(path.join(ROOT, dir), { recursive: true })) if (/\.(m?js|cjs)$/.test(f) && !f.includes('vendor')) files.push(path.join(dir, f));
  }
  assert.ok(files.length > 30, `${files.length} files`);
  // コメントの行は除いて、コード（import・呼び出し）だけを見る
  const code = (f) => readFileSync(path.join(ROOT, f), 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
  for (const f of files) assert.ok(!/inlineTasks|test\/helpers|from ['"]\.\.?\/(\.\.\/)*test\//.test(code(f)), f);
  // GenJobs を作るのは製品の起動（server/index.js）だけで、必ず createTaskPool のプールを渡す
  const constructing = files.filter((f) => /new GenJobs\(/.test(code(f)));
  assert.deepEqual(constructing, ['server/index.js']);
  const index = readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
  assert.match(index, /const tasks = createTaskPool\(config\.tasks\);\n\s*const jobs = new GenJobs\(\{[^}]*\btasks \}\)/);
});

test('決定 2: 製品の起動（startServer）は、自由造形の取り込み・組み立て・自己交差の検査を子プロセスで行い、close で子を残さない', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-fail-closed-'));
  const running = await startServer({ FORM_PORT: '0', FORM_DB_FILE: path.join(dir, 'db.sqlite') }, { log: () => {} });
  try {
    assert.deepEqual(childrenOf(), [], '前提: 子はまだ無い（最初の件で起動する）');
    const response = await fetch(`${running.url}/api/gen/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: running.url }, body: JSON.stringify({ prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(900) }) });
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body).slice(0, 300));
    assert.equal(body.asset.report.selfIntersection.status, 'clear', '自己交差の検査が行われた');
    assert.ok(childrenOf().length >= 1, '子プロセスが動いた');
    assert.equal(loadConfig({}).tasks.maxOldGenerationSizeMb, 256);
  } finally {
    await running.close();
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(childrenOf(), [], 'close の後に子が残らない');
});

// ---------------------------------------------------------------- 3. 取り込みの自動の再試行

test('決定 3: 取り込みの原因不明の失敗（AppError でない例外）は再試行しない。プロバイダーは 1 回・費用の記録は 1 回', async () => {
  let ingests = 0;
  const inner = inlineTasks();
  const tasks = { run: async (name, input) => { if (name === 'asset.ingest') { ingests += 1; throw new Error('unknown'); } return inner.run(name, input); } };
  const app = await startTestApp({ tasks });
  try {
    const r = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(30) });
    assert.equal(r.status, 500);
    assert.equal(ingests, 1, '再試行しない');
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 1);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM mesh_assets').get().n, 0);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------- 1. 自動の読み取りは、失敗した重い処理を再起動しない

test('決定 1: 組み立てに失敗した形は、自動の読み取り（GET・preview）では組み立て直さず同じエラー。開き直す ?recheck=1・生成の再実行（同じキー）だけがやり直す', async () => {
  const check = controlledCheck();
  const pool = harness(check.fn);
  const app = await startTestApp({ tasks: pool });
  try {
    const id = await made(app, 10);
    app.jobs.builds.clear();
    pool.buildFault = 'task_timeout';
    const first = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([first.status, first.data.error.code], [504, 'task_timeout']);
    pool.buildFault = null; // 直っていても、自動の読み取りではやり直さない
    const builds = count(pool, 'asset.build');
    for (const p of ['/preview', '', '/preview']) {
      const again = await app.call('GET', `/api/gen/assets/${id}${p}`);
      assert.deepEqual([again.status, again.data.error.code], [504, 'task_timeout'], p || 'GET');
    }
    assert.equal(count(pool, 'asset.build'), builds, '自動の読み取りでは子を呼ばない');
    // 生成の再実行（同じキーの再送。利用者がボタンを押す）は明示的な操作: 組み立て直す
    const replay = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(10) });
    assert.deepEqual([replay.status, replay.data.replayed, replay.data.asset.report.selfIntersection.status], [200, true, 'clear']);
    assert.equal(count(pool, 'asset.build'), builds + 1);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/preview`)).status, 200);
    // 開き直す ?recheck=1 も、失敗した組み立てをやり直す
    app.jobs.builds.clear();
    pool.buildFault = 'task_out_of_memory';
    assert.equal((await app.call('GET', `/api/gen/assets/${id}`)).status, 500);
    pool.buildFault = null;
    assert.equal((await app.call('GET', `/api/gen/assets/${id}`)).data.error.code, 'task_out_of_memory', '自動の同期は同じエラー');
    const reopened = await app.call('GET', `/api/gen/assets/${id}?recheck=1`);
    assert.equal(reopened.status, 200);
    assert.equal(app.jobs.failedBuilds.size, 0, '直ったら失敗の記憶を消す');
    assert.equal(app.jobs.pending.size, 0);
  } finally { await app.close(); }
});

test('決定 1: 失敗の記憶には件数の上限がある（FAILURE_MEMORY_ENTRIES 件。古いものから捨てる）。結果としては使わない', async () => {
  const check = controlledCheck();
  const pool = harness(check.fn);
  const app = await startTestApp({ tasks: pool });
  try {
    assert.equal(FAILURE_MEMORY_ENTRIES, 256);
    const id = await made(app, 11);
    check.state.mode = 'task_timeout';
    for (let n = 0; n < 3; n += 1) assert.equal((await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(40 + n) })).status, 200);
    assert.equal(app.jobs.uncheckedShapes.size, 3);
    assert.equal(app.jobs.intersections.size, 1, '行えなかった検査は結果として持たない（生成直後の 1 件だけ）');
    for (let n = 0; n < FAILURE_MEMORY_ENTRIES + 5; n += 1) app.jobs.uncheckedShapes.set(`x${n}`, 'task_timeout'); // 直接は増やせないので、記憶の上限の確認は件数だけ
    assert.ok(app.jobs.uncheckedShapes.size > FAILURE_MEMORY_ENTRIES, '前提');
    check.state.mode = 'task_busy';
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(50) });
    assert.equal(app.jobs.uncheckedShapes.size, FAILURE_MEMORY_ENTRIES, '次に覚えるときに上限まで捨てる');
  } finally { await app.close(); }
});

test('決定 1: 一時的な失敗を覚えた後、障害が直っても preview（recheck なし）は同じ失敗のまま。?recheck=1 の GET の後は preview が 200（一覧から開き直す順序）', async () => {
  const check = controlledCheck();
  const pool = harness(check.fn);
  const app = await startTestApp({ tasks: pool });
  try {
    const id = await made(app, 11);
    app.jobs.builds.clear();
    pool.buildFault = 'task_timeout';
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/preview`)).data.error.code, 'task_timeout');
    pool.buildFault = null;
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/preview`)).data.error.code, 'task_timeout', '直っても recheck なしでは同じ失敗');
    assert.equal((await app.call('GET', `/api/gen/assets/${id}?recheck=1`)).status, 200);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/preview`)).status, 200);
  } finally { await app.close(); }
});

test('決定 1: API の recheck は ?recheck=1 だけ。ほかの値・重複は 400。preview は常に読むだけ', async () => {
  const app = await startTestApp();
  try {
    const id = await made(app, 12);
    for (const q of ['?recheck=2', '?recheck=', '?recheck=1&recheck=1', '?recheck=true']) {
      const r = await app.call('GET', `/api/gen/assets/${id}${q}`);
      assert.deepEqual([r.status, r.data.error.code], [400, 'invalid_request'], q);
    }
    assert.equal((await app.call('GET', `/api/gen/assets/${id}?other=1`)).status, 200, '知らない引数は従来どおり無視する');
    assert.equal((await app.call('GET', `/api/gen/assets/${id}?recheck=1`)).status, 200);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------- 4. 重なった要求

test('決定 4: 同じ形への preview・自動の GET・開き直す GET・書き出し（STL / GLB）が重なっても、組み立て・検査・書き出しは各 1 回で、全員が同じ判定', async () => {
  const check = controlledCheck();
  const pool = harness(check.fn);
  const app = await startTestApp({ tasks: pool });
  try {
    const id = await made(app, 20);
    assert.equal((await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) })).status, 200);
    app.jobs.builds.clear();
    app.jobs.intersections.clear();
    pool.calls.length = 0;
    const checksBefore = check.state.calls;
    const held = gate();
    pool.hold['asset.build'] = held.promise;
    const all = Promise.all([
      app.jobs.build(id), // preview（自動）
      app.jobs.view(id), // 自動の同期
      app.jobs.view(id, { recheck: true }), // 開き直す
      app.jobs.export(id, 'stl'),
      app.jobs.export(id, 'stl'),
      app.jobs.export(id, 'glb'),
    ]);
    await tick();
    assert.equal(app.jobs.pending.size, 1, '組み立ては 1 件だけ実行中（recheck の有無でキーを分けない）');
    held.open();
    delete pool.hold['asset.build'];
    const [preview, auto, reopened, stl, stl2, glb] = await all;
    assert.deepEqual([count(pool, 'asset.build'), count(pool, 'mesh.selfIntersections'), count(pool, 'asset.export')], [1, 1, 2], '組み立て 1・検査 1・書き出しは形式ごとに 1');
    assert.equal(check.state.calls - checksBefore, 1);
    for (const r of [auto, reopened]) assert.deepEqual(r.report, preview.report);
    assert.equal(reopened.version.state, 'confirmed');
    assert.ok(Buffer.compare(Buffer.from(stl.data), Buffer.from(stl2.data)) === 0 && glb.data.byteLength > 0);
    assert.equal(app.jobs.pending.size, 0);
    // 親は作業量の上限・検査の上限を変えない（子のタスクには形だけを渡す。上限は子の既定値）
    for (const input of pool.inputs.filter((entry) => entry.name === 'mesh.selfIntersections')) assert.deepEqual(input.keys, ['mesh']);
  } finally { await app.close(); }
});

test('決定 4: 自動の読み取りが始めた組み立てに、開き直す要求が合流したら、前に行えなかった形の検査もやり直す（古い失敗を渡さない）', async () => {
  const check = controlledCheck();
  const pool = harness(check.fn);
  const app = await startTestApp({ tasks: pool });
  try {
    const id = await made(app, 21);
    check.state.mode = 'task_timeout';
    const put = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    assert.deepEqual([put.data.asset.report.selfIntersection.reason, put.data.asset.version.state], [{ code: 'task_timeout' }, 'draft']);
    check.state.mode = null;
    app.jobs.builds.clear(); // 組み立て結果は落ち、検査を行えなかった記憶だけが残る
    const calls = check.state.calls;
    const held = gate();
    pool.hold['asset.build'] = held.promise;
    const preview = app.jobs.build(id); // 自動（先に始まる）
    await tick();
    const reopened = app.jobs.view(id, { recheck: true }); // 組み立ての途中で合流する
    const auto = app.jobs.view(id);
    held.open();
    delete pool.hold['asset.build'];
    const [p, r, a] = await Promise.all([preview, reopened, auto]);
    assert.equal(check.state.calls, calls + 1, '合流した開き直しのために、検査を 1 回だけやり直す');
    assert.equal(count(pool, 'asset.build'), 3, '生成・PUT・組み立て直しの 3 回（重なった 3 件で 1 回）');
    for (const report of [p.report, r.report, a.report]) assert.deepEqual([report.selfIntersection.status, report.exportable], ['clear', true]);
    assert.equal(r.version.state, 'draft', '開き直す GET は確定版を書かない（確定は POST confirm）');
    // 自動の読み取りだけのときは、やり直さない（同じ理由の invalid）
    check.state.mode = 'task_crashed';
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(91) });
    check.state.mode = null;
    app.jobs.builds.clear();
    const before = check.state.calls;
    const [p2, a2] = await Promise.all([app.jobs.build(id), app.jobs.view(id)]);
    assert.equal(check.state.calls, before, '自動の読み取りどうしの合流では検査しない');
    for (const report of [p2.report, a2.report]) assert.deepEqual(report.selfIntersection.reason, { code: 'task_crashed' });
  } finally { await app.close(); }
});

test('決定 4: 結果を取り違えない: 同じ元のファイルで操作の違う 2 つの資産を同時に開いても、それぞれ自分の寸法と判定。検査の結果の形の指紋が違えば使わない', async () => {
  const check = controlledCheck();
  const pool = harness(check.fn);
  const app = await startTestApp({ tasks: pool });
  try {
    const a = await made(app, 22);
    const b = await made(app, 23);
    await app.call('PUT', `/api/gen/assets/${a}/operations`, { operations: scale(60) });
    await app.call('PUT', `/api/gen/assets/${b}/operations`, { operations: scale(120) });
    app.jobs.builds.clear();
    app.jobs.intersections.clear();
    const [va, vb] = await Promise.all([app.jobs.view(a, { recheck: true }), app.jobs.view(b, { recheck: true })]);
    assert.deepEqual([va.report.metrics.dimensions[2], vb.report.metrics.dimensions[2]], [60, 120]);
    assert.deepEqual([va.asset.operations, vb.asset.operations], [scale(60), scale(120)]);
    // 子が別の形の指紋を返したら（取り違え）、その結果は使わず、持たず、書き出さない
    check.state.mode = 'mismatch';
    const wrong = await app.call('PUT', `/api/gen/assets/${a}/operations`, { operations: scale(61) });
    assert.deepEqual([wrong.status, wrong.data.asset.report.blocking, wrong.data.asset.report.selfIntersection.reason, wrong.data.asset.version.state], [200, ['self_intersection_unchecked'], { code: 'shape_mismatch' }, 'draft']);
    assert.ok(wrong.data.asset.report.issues.some((issue) => issue.text.includes(SELF_INTERSECTION_UNCHECKED_REASONS.shape_mismatch)));
    assert.ok(![...app.jobs.intersections.values()].some((summary) => summary.status === 'invalid'), '取り違えた結果は持たない');
    for (const kind of ['stl', 'glb']) assert.equal((await app.call('GET', `/api/gen/assets/${a}/model.${kind}`)).status, 422, kind);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------- 5. 確定版と下書き

const FAILURES = [
  ['found', ['self_intersection'], null],
  ['limitedFound', ['self_intersection'], null],
  ['invalid', ['self_intersection_unchecked'], 'size'],
  ['throw', ['self_intersection_unchecked'], 'task_failed'],
  ['task_timeout', ['self_intersection_unchecked'], 'task_timeout'],
  ['task_out_of_memory', ['self_intersection_unchecked'], 'task_out_of_memory'],
  ['task_crashed', ['self_intersection_unchecked'], 'task_crashed'],
  ['task_busy', ['self_intersection_unchecked'], 'task_busy'],
  ['mismatch', ['self_intersection_unchecked'], 'shape_mismatch'],
];

test('決定 5: 関門を通らない保存（found / invalid / 例外 / 時間切れ / メモリ不足 / 異常終了 / 混雑 / 形の不一致）は未確定の下書き。確定版を上書きせず、理由を返し、STL / GLB・preview・自動の GET のどれでも書き出せる形として扱わない', async () => {
  const check = controlledCheck();
  const app = await startTestApp({ selfIntersect: check.fn });
  try {
    const id = await made(app, 50);
    const good = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    assert.deepEqual([good.status, good.data.asset.version.state, good.data.asset.version.confirmed.operations], [200, 'confirmed', scale(90)]);
    const stored = confirmedJson(app, id);
    assert.deepEqual(readConfirmed(stored).operations, scale(90));
    let to = 100;
    for (const [mode, blocking, reason] of FAILURES) {
      to += 1;
      check.state.mode = mode;
      const put = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(to) });
      const label = `${mode}: `;
      assert.equal(put.status, 200, `${label}未確定の下書きとしては保存する`);
      const { report, version } = put.data.asset;
      assert.deepEqual([report.exportable, report.blocking, version.state], [false, blocking, 'draft'], label);
      if (reason) assert.deepEqual(report.selfIntersection.reason, { code: reason }, label);
      assert.ok(report.issues.some((issue) => issue.level === 'error' && blocking.includes(issue.id)), `${label}理由を返す`);
      assert.deepEqual(version.confirmed, { operations: scale(90), savedAt: good.data.asset.version.confirmed.savedAt }, `${label}前の確定版は残る`);
      assert.equal(confirmedJson(app, id), stored, `${label}確定版の列は書き換えない`);
      assert.deepEqual(docOps(app, id), scale(to), `${label}作業中の一覧は保存する`);
      assert.ok(!/boom|secret|内部の文言/.test(JSON.stringify(put.data)), `${label}例外・内部の文を出さない`);
      // 全出力経路: 失敗が続く間は STL / GLB とも 422（書き出しは検査をやり直すが、同じく失敗する）
      for (const kind of ['stl', 'glb']) {
        const out = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
        assert.deepEqual([out.status, out.data.error?.code], [422, 'not_exportable'], `${label}${kind}`);
      }
      const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
      assert.deepEqual([preview.status, preview.data.exportable], [200, false], `${label}preview`);
      const auto = await app.call('GET', `/api/gen/assets/${id}`);
      assert.deepEqual([auto.data.asset.version.state, auto.data.asset.report.exportable], ['draft', false], `${label}自動の GET`);
      assert.equal(confirmedJson(app, id), stored, `${label}書き出しの拒否・読み取りでも確定版は変わらない`);
      check.state.mode = null;
    }
    // limited（検出なし）だけは従前どおり書き出せ、確定版になる
    check.state.mode = 'limited';
    const limited = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(150) });
    assert.deepEqual([limited.data.asset.report.selfIntersection.status, limited.data.asset.report.exportable, limited.data.asset.report.level, limited.data.asset.version.state], ['limited', true, 'warn', 'confirmed']);
    assert.deepEqual(readConfirmed(confirmedJson(app, id)).operations, scale(150));
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200);
    check.state.mode = null;
    // 履歴（生成ジョブの記録）は変わらない。設計の作品（works）には何も足さない
    const job = (await app.call('GET', `/api/gen/jobs/${(await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(50) })).data.job.id}`)).data.job;
    assert.deepEqual([job.status, job.assetId], ['succeeded', id]);
    assert.deepEqual((await app.call('GET', '/api/works')).data.works, []);
  } finally { await app.close(); }
});

test('決定 5: 再編集: 下書きから関門を通る一覧に戻せば、新しい確定版になる。組み立てがタスクの失敗で終わった置き換えは、下書きとしても保存しない', async () => {
  const check = controlledCheck();
  const pool = harness(check.fn);
  const app = await startTestApp({ tasks: pool });
  try {
    const id = await made(app, 51);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    check.state.mode = 'found';
    assert.equal((await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) })).data.asset.version.state, 'draft');
    check.state.mode = null;
    const back = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'orient', up: '+y' }, ...scale(80)] });
    assert.deepEqual([back.data.asset.version.state, back.data.asset.version.confirmed.operations], ['confirmed', [{ op: 'orient', up: '+y' }, ...scale(80)]]);
    const stored = confirmedJson(app, id);
    // 組み立ての失敗（時間切れ）: 保存しない（作業中の一覧も確定版も変わらない）
    pool.buildFault = 'task_timeout';
    const failed = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(70) });
    assert.deepEqual([failed.status, failed.data.error.code], [504, 'task_timeout']);
    pool.buildFault = null;
    assert.deepEqual([docOps(app, id), confirmedJson(app, id)], [[{ op: 'orient', up: '+y' }, ...scale(80)], stored]);
    // 大きさ未指定に戻す（空の一覧）: 下書き（unsized）。確定版は残る
    const reset = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [] });
    assert.deepEqual([reset.data.asset.report.blocking, reset.data.asset.version.state], [['unsized'], 'draft']);
    assert.equal(confirmedJson(app, id), stored);
  } finally { await app.close(); }
});

test('決定 5: 確定版にするのは利用者の明示的な操作だけ: 一時的な失敗の下書きは、自動の GET では書き込まず、開き直す ?recheck=1・書き出しも確定版を書かない。確定は POST confirm だけ', async () => {
  const check = controlledCheck();
  const app = await startTestApp({ selfIntersect: check.fn });
  try {
    const id = await made(app, 52);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    const stored = confirmedJson(app, id);
    check.state.mode = 'task_timeout';
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(95) });
    check.state.mode = null;
    const calls = check.state.calls;
    const auto = await app.call('GET', `/api/gen/assets/${id}`);
    assert.deepEqual([auto.data.asset.version.state, confirmedJson(app, id), check.state.calls], ['draft', stored, calls], '自動の GET は検査も書き込みもしない');
    const reopened = await app.call('GET', `/api/gen/assets/${id}?recheck=1`);
    assert.deepEqual([reopened.data.asset.version.state, reopened.data.asset.report.exportable, check.state.calls, confirmedJson(app, id)], ['draft', true, calls + 1, stored], '開き直す GET は検査をやり直すが、確定版は書かない');
    const confirmedNow = await app.call('POST', `/api/gen/assets/${id}/confirm`, { token: reopened.data.asset.version.token });
    assert.deepEqual([confirmedNow.status, confirmedNow.data.asset.version.state], [200, 'confirmed']);
    assert.deepEqual(readConfirmed(confirmedJson(app, id)).operations, scale(95));
    assert.equal(reopened.data.asset.updatedAt, auto.data.asset.updatedAt, '確定版にしても、作業中の一覧の更新時刻は変えない');
    // 確定版の列が無い（移行前の行など）関門を通る形: 自動の GET・書き出しは下書きのまま書き込まず、確定は POST confirm だけ
    app.db.prepare('UPDATE mesh_assets SET confirmed_json = NULL WHERE id = ?').run(id);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.state, 'draft');
    assert.equal(confirmedJson(app, id), null);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.glb`)).status, 200);
    assert.equal(confirmedJson(app, id), null, '書き出し（GET）は確定版を書かない');
    assert.equal((await app.call('POST', `/api/gen/assets/${id}/confirm`, { token: reopened.data.asset.version.token })).status, 200);
    assert.deepEqual(readConfirmed(confirmedJson(app, id)).operations, scale(95));
    assert.equal((await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.state, 'confirmed');
    // 壊れた確定版の列は、確定版が無いものとして扱う（下書き。例外にしない）
    app.db.prepare('UPDATE mesh_assets SET confirmed_json = ? WHERE id = ?').run('{"operations":[{"op":"exec"}],"shape":"x","savedAt":"y"}', id);
    const broken = await app.call('GET', `/api/gen/assets/${id}`);
    assert.deepEqual([broken.status, broken.data.asset.version], [200, { state: 'draft', confirmed: null, token: reopened.data.asset.version.token }]);
    for (const bad of [null, '', '{', '[]', '{"operations":[],"shape":"' + 'a'.repeat(64) + '","savedAt":"2026-12-12T00:00:00.000Z","x":1}']) assert.equal(readConfirmed(bad), null, String(bad));
  } finally { await app.close(); }
});

test('決定 5: DB の移行: 確定版の列が無かった DB（user_version 3）を開くと列が足され、既存の行は確定版なし（NULL）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-migrate-'));
  const file = path.join(dir, 'old.sqlite');
  try {
    const db = openDb(file);
    db.exec('ALTER TABLE gen_jobs DROP COLUMN ledger; DROP INDEX gen_jobs_quote; ALTER TABLE gen_jobs DROP COLUMN quote_id; DROP TABLE gen_quotes; DROP TABLE sim_usage; DROP TABLE mesh_versions; ALTER TABLE works DROP COLUMN content; ALTER TABLE mesh_assets DROP COLUMN confirmed_json; DROP TABLE ledger_halts; DROP TABLE ledger_overruns; ALTER TABLE usage DROP COLUMN holder; PRAGMA user_version = 3;');
    db.prepare("INSERT INTO mesh_originals (sha256, format, data, created_at) VALUES ('s', 'stl', x'00', 't')").run();
    db.prepare("INSERT INTO mesh_assets (id, original_sha256, doc_json, created_at, updated_at) VALUES ('a', 's', '{}', 't', 't')").run();
    db.close();
    const reopened = openDb(file);
    assert.equal(reopened.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.equal(reopened.prepare("SELECT confirmed_json FROM mesh_assets WHERE id = 'a'").get().confirmed_json, null);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('決定 5: 生成で found の形（貫通する 2 つの立方体）は、大きさを決めても下書きのまま。確定版は作られない', async () => {
  const lines = [];
  [[[0, 0, 0], 2], [[1, 1, 1], 2]].forEach(([o, s], n) => {
    for (const p of [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]]) lines.push(`v ${p.map((x, k) => o[k] + s * x).join(' ')}`);
    for (const t of [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]]) lines.push(`f ${t.map((i) => 8 * n + i + 1).join(' ')}`);
  });
  const bytes = new TextEncoder().encode(lines.join('\n'));
  const fake = {
    descriptor: defineProvider({ id: 'fake-free', tier: 'creative', label: '無料（偽物）', output: 'mesh', accepts: { text: true, image: false }, paid: false, costUsd: 0, available: true, sendsDataOut: false }),
    async generate() { return { bytes, model: 'fake-model-1' }; },
  };
  const app = await startTestApp({ genProviders: [fake] });
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '偽の形', providerId: 'fake-free', idempotencyKey: key(53) });
    const id = created.data.job.assetId;
    assert.deepEqual(created.data.asset.version, { state: 'draft', confirmed: null, token: created.data.asset.version.token });
    assert.match(created.data.asset.version.token, /^[0-9a-f]{64}$/);
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(60) });
    assert.deepEqual([sized.data.asset.report.blocking, sized.data.asset.version], [['self_intersection'], { state: 'draft', confirmed: null, token: sized.data.asset.version.token }]);
    assert.equal(confirmedJson(app, id), null);
    for (const kind of ['stl', 'glb']) assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.${kind}`)).status, 422);
    assert.equal((await app.call('GET', `/api/gen/assets/${id}?recheck=1`)).data.asset.version.state, 'draft');
    assert.equal(confirmedJson(app, id), null, '開き直しても、関門を通らない形は確定版にしない');
  } finally { await app.close(); }
});

test('決定 5: 開き直しの古い結果は、その間に保存された新しい確定版を上書きしない（比較つき更新）', async () => {
  let failCheck = false;
  const inner = inlineTasks({
    selfIntersect: (mesh) => {
      if (failCheck) throw new AppError(504, 'task_timeout', 'x');
      return selfIntersections(mesh);
    },
  });
  let hold = null;
  const tasks = {
    calls: inner.calls,
    async run(name, input) {
      if (name === 'asset.build' && hold) {
        const waiting = hold;
        hold = null;
        await waiting;
      }
      return inner.run(name, input);
    },
  };
  const app = await startTestApp({ tasks });
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(9001) });
    const id = created.data.job.assetId;
    failCheck = true;
    const draft = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    assert.equal(draft.data.asset.version.state, 'draft');
    failCheck = false;
    app.jobs.builds.clear();
    let open;
    hold = new Promise((resolve) => { open = resolve; });
    const stale = app.jobs.view(id, { recheck: true }); // 90mm の組み立てを止めておく
    await tick();
    const newer = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(70) });
    assert.equal(newer.data.asset.version.state, 'confirmed');
    open();
    await stale;
    const row = app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(id);
    assert.deepEqual(readConfirmed(row.confirmed_json).operations, scale(70), '新しい確定版が残る');
  } finally {
    await app.close();
  }
});
