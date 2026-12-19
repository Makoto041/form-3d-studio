// 子プロセスの異常（ヒープ超過・異常終了・時間切れ）の合成試験。Phase 6 の完了条件「既存ヒープ・時間・同時数の制限下で、
// 親の継続・停止/回収・確定版不変・正常処理復旧・失敗時出力拒否を確認」のうち、いまある上限（V8 のヒープ・時間切れ・待ち行列・同時数）の下での
// 観測項目を固定する。ヒープ外（Buffer・ArrayBuffer・WASM のメモリ）の上限は未実装（Phase 6、設計確認中）で、ここでは「いまの記録」だけを残す（末尾）。
//
//   1. 確定版の不変: 確定（confirm）・作品への保存（save）の最中に子が失敗しても、DB の全行・作品と版の応答が 1 バイトも変わらず、版は増えない。
//   2. 失敗時の出力拒否: 書き出し（STL / GLB）の最中に子が失敗したら、ファイルの中身は返さず、既存の理由コードのエラーだけを返す。
//      製品のタスクを最後まで実行して出力を作ってから失敗する場合（phase: after）も、その出力は応答に混ざらない。
//   3. 親の継続と後続の正常処理: 各失敗の直後に、同じサーバーへの要求（一覧）が成功し、同じ要求をやり直せば正常に終わる。
//   4. 子の停止と回収: 失敗した子の pid が存在しない（kill(pid, 0) が ESRCH。/proc があれば State が Z でもない）。close のあとも残らない。
//   5. 同時要求: 待ち行列に複数ある状態で先頭が失敗しても、後ろの件は自分の結果で終わる（取り違えない）。
//   6. ヒープ外の割り当て（現状の記録）: 数十 MB の確保・書き込みが上限内で正常に終わる。上限の試験は todo。
// 失敗は実際の子で起こす（試験用の子の入口 task-faults.fixture.js。製品のタスク＋失敗の印）。製品の既定の上限は変えず、
// ヒープ超過を短く起こすため、このファイルのプールだけ old を 64MB にする。時間でなく状態（合図のファイル・待ち行列・pid）で順序を決める。
// 鍵・外部通信・実 API なし。メモリを使うので、このファイルの試験は順に走らせる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startTestApp } from './helpers.js';
import { createTaskPoolForTest } from '../server/tasks/pool.js';
import { SELF_INTERSECTION_UNCHECKED_REASONS } from '../shared/mesh/asset.js';
import { parseMesh } from '../shared/mesh/formats.js';

const FAULT_CHILD = new URL('./task-faults.fixture.js', import.meta.url);
const FAULT_KEY = '__fault'; // 子の入口（task-faults.fixture.js）の失敗の印のキー。入口は import できない（子としてだけ起動できる）ので、ここに写す
const MB = 1048576;
const HAS_PROC = existsSync('/proc/self/status');
const NO_PROC = '/proc が無い環境（Linux 以外）では、ゾンビ（State: Z）の確認ができないため skip';
const key = (n) => `task-faults-${String(n).padStart(4, '0')}`;
const scale = (to) => [{ op: 'scale', axis: 'z', to }];

// いまある上限で起きる 3 種類の失敗（exit と sigkill はどちらも「異常終了」）。コードは既存の理由コード（server/gen/tasks.js の対応後）。
const FAULTS = [
  { name: 'ヒープ超過', mode: 'alloc', status: 500, code: 'task_out_of_memory' },
  { name: '異常終了（process.exit）', mode: 'exit', status: 500, code: 'task_crashed' },
  { name: '異常終了（自分への SIGKILL）', mode: 'selfkill', status: 500, code: 'task_crashed' },
  { name: '時間切れ', mode: 'spin', status: 504, code: 'task_timeout' },
];
const SPIN_TIMEOUT_MS = 800; // 失敗を起こす件だけの制限時間（無限ループが止められるまで）

const until = async (label, condition, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) assert.fail(`${label}: 条件が整わなかった`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

/** pid の状態（/proc/<pid>/status の State の 1 文字目）。無ければ null。 */
function procState(pid) {
  try {
    return /^State:\s*(\S)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? null;
  } catch { return null; }
}

/**
 * 子 pid が存在しない（kill(pid, 0) が ESRCH）。kill で捨てた子は、親が終了を拾うまでゾンビ（State: Z）として一瞬残るので、
 * 消えるまで待つ（上限 5 秒。時間で決めず、状態を見る）。/proc があれば、消えたあとに /proc/<pid> が無いことも確かめる。
 */
async function assertGone(pid, label) {
  assert.ok(Number.isInteger(pid) && pid > 1, `${label}: pid が不正`);
  const end = Date.now() + 5000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal(error.code, 'ESRCH', `${label}: kill(pid, 0) の失敗は ESRCH のはず`);
      break;
    }
    if (Date.now() > end) assert.fail(`${label}: 子 ${pid} が残っている（State: ${procState(pid) ?? '不明'}。Z ならゾンビ）`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (HAS_PROC) assert.equal(existsSync(`/proc/${pid}/status`), false, `${label}: /proc/${pid} が残っている`);
}

/**
 * プールの包み（試験の注入）。rule（task・mode・phase・gateFile・when・once・timeoutMs）に合う件だけ、子の入口の失敗の印を付けて送る。
 * 件が rule に合った回数を hits に数える（失敗が実際に注入されたことを、試験が確かめる）。pid() は子の pid（size 1 のとき、次に失敗する子）。
 */
function faultPool(pool) {
  const wrapper = {
    calls: [],
    rule: null,
    hits: 0,
    run(task, input, opts) {
      wrapper.calls.push(task);
      const { rule } = wrapper;
      if (!rule || rule.task !== task || (rule.when && !rule.when(input))) return pool.run(task, input, opts);
      if (rule.once) wrapper.rule = null;
      wrapper.hits += 1;
      const mark = { mode: rule.mode, ...(rule.phase ? { phase: rule.phase } : {}), ...(rule.gateFile ? { gateFile: rule.gateFile } : {}) };
      const limit = rule.mode === 'spin' ? { ...opts, timeoutMs: rule.timeoutMs ?? SPIN_TIMEOUT_MS } : opts;
      return pool.run(task, { ...input, [FAULT_KEY]: mark }, limit);
    },
    pid: () => pool.run('fault.pid', null),
    stats: () => pool.stats(),
    close: () => pool.close(),
  };
  return wrapper;
}

const newPool = (options = {}) => faultPool(createTaskPoolForTest({ workerFile: FAULT_CHILD, size: 1, maxOldGenerationSizeMb: 64, timeoutMs: 60_000, ...options }));

async function setup(n) {
  const pool = newPool();
  const app = await startTestApp({ tasks: pool });
  const made = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(n) });
  assert.equal(made.data.job.status, 'succeeded');
  return { pool, app, id: made.data.job.assetId, close: async () => { await app.close(); await pool.close(); } };
}

/** 永続状態の全行（版・作品・資産・確定版・履歴・費用・元のメッシュ）。前後で 1 バイトも違わないことを比べる。 */
const dump = (app) => JSON.stringify([
  ...['works', 'mesh_versions', 'mesh_assets', 'versions', 'usage', 'gen_jobs'].map((t) => app.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()),
  app.db.prepare('SELECT sha256, length(data) AS n FROM mesh_originals ORDER BY rowid').all(),
]);
const count = (app, table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

/** 利用者が見る応答（資産の一覧・作品の一覧・作品 1 件・各版）の本文。読むだけの経路なので、失敗の前後で同じはず。 */
async function readings(app) {
  const parts = [];
  for (const url of ['/api/gen/assets?limit=50', '/api/gen/mesh-works?limit=50']) {
    const r = await app.call('GET', url);
    assert.equal(r.status, 200, url);
    parts.push(JSON.stringify(r.data));
  }
  for (const work of (await app.call('GET', '/api/gen/mesh-works?limit=50')).data.works) {
    const one = await app.call('GET', `/api/gen/mesh-works/${work.id}`);
    assert.equal(one.status, 200);
    parts.push(JSON.stringify(one.data));
    for (const version of one.data.work.versions) parts.push(JSON.stringify((await app.call('GET', `/api/gen/mesh-works/${work.id}/versions/${version.id}`)).data));
  }
  return parts.join('\n');
}

/** 失敗のあとの、同じサーバーへの正常な要求（親が生きていて、一覧が読める）。 */
async function assertParentAlive(app, pool, label) {
  assert.equal((await app.call('GET', '/api/health')).status, 200, `${label}: health`);
  const assets = await app.call('GET', '/api/gen/assets?limit=10');
  assert.equal(assets.status, 200, `${label}: 資産の一覧`);
  assert.equal((await app.call('GET', '/api/gen/mesh-works?limit=10')).status, 200, `${label}: 作品の一覧`);
  assert.deepEqual([pool.stats().busy, pool.stats().queued, app.jobs.pending.size], [0, 0, 0], `${label}: 実行中・待ちが残らない`);
}

/** 下書き（確定版は直前のまま）にして、版の識別子（token）を返す。検査の例外を 1 回だけ注入する（子は無傷）。 */
async function makeDraft(app, pool, id, to) {
  pool.rule = { task: 'mesh.selfIntersections', mode: 'throws', once: true };
  const put = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(to) });
  assert.equal(put.status, 200);
  assert.equal(put.data.asset.version.state, 'draft', '前提: 検査を行えなかった形は下書き');
  return put.data.asset.version.token;
}

/** 組み立て結果・検査結果の持ち越しを捨てる（次の要求は、子で組み立て・検査をやり直す）。 */
const forgetBuilds = (app) => { app.jobs.builds.clear(); app.jobs.intersections.clear(); };

test('確定版の不変: confirm の最中に子が失敗（ヒープ超過・異常終了・時間切れ）しても、全行と応答が前後で同じ。親は続き、子は回収され、やり直せば確定する', { timeout: 240_000 }, async () => {
  const { app, pool, id, close } = await setup(1);
  try {
    assert.equal((await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) })).data.asset.version.state, 'confirmed');
    let to = 100;
    // 組み立ての失敗（asset.build）はタスクのエラーのまま、検査の失敗（mesh.selfIntersections）は「検査できなかった」ので 422 not_exportable
    for (const target of ['asset.build', 'mesh.selfIntersections']) {
      for (const fault of FAULTS) {
        to += 1;
        const label = `${target} / ${fault.name}`;
        const token = await makeDraft(app, pool, id, to);
        const confirmedBefore = app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(id).confirmed_json;
        forgetBuilds(app);
        const rows = dump(app);
        const views = await readings(app);
        const pid = await pool.pid();
        pool.rule = { task: target, mode: fault.mode };
        const hits = pool.hits;
        const failed = await app.call('POST', `/api/gen/assets/${id}/confirm`, { token });
        pool.rule = null;
        assert.equal(pool.hits, hits + 1, `${label}: 失敗が実際に注入された`);
        if (target === 'asset.build') assert.deepEqual([failed.status, failed.data.error?.code], [fault.status, fault.code], label);
        else {
          assert.deepEqual([failed.status, failed.data.error?.code], [422, 'not_exportable'], label);
          assert.ok(failed.data.error.message.includes(SELF_INTERSECTION_UNCHECKED_REASONS[fault.code]), `${label}: ${failed.data.error.message}`);
        }
        assert.ok(!/secret|boom|\/home\/|Error|at /.test(JSON.stringify(failed.data)), `${label}: 例外の文・パスを出さない`);
        // 1. 確定版・版が 1 バイトも変わらない
        assert.equal(dump(app), rows, `${label}: 失敗した confirm は何も書かない`);
        assert.equal(app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(id).confirmed_json, confirmedBefore, label);
        assert.equal(await readings(app), views, `${label}: 一覧・作品・版の応答が同じ`);
        // 4. 失敗した子は回収される
        await assertGone(pid, label);
        // 3. 親は続き、同じ要求をやり直せば正常に終わる
        await assertParentAlive(app, pool, label);
        const retried = await app.call('POST', `/api/gen/assets/${id}/confirm`, { token });
        assert.deepEqual([retried.status, retried.data.asset.version.state], [200, 'confirmed'], `${label}: やり直せば確定する`);
        assert.deepEqual(JSON.parse(app.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(id).confirmed_json).operations, scale(to), label);
      }
    }
    assert.equal(count(app, 'mesh_versions') + count(app, 'works'), 0, 'confirm は版も作品も作らない');
  } finally { await close(); }
});

test('確定版の不変: save（作品への保存）の最中に子が失敗しても、作品・版・全行と応答が前後で同じ（版は増えない）。やり直せば次の版ができる', { timeout: 240_000 }, async () => {
  const { app, pool, id, close } = await setup(2);
  try {
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    const first = await app.call('POST', `/api/gen/assets/${id}/save`, { token: (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token, workId: null });
    assert.equal(first.status, 201);
    const workId = first.data.work.id;
    let seq = 1;
    let to = 100;
    for (const target of ['asset.build', 'mesh.selfIntersections']) {
      for (const fault of FAULTS) {
        to += 1;
        const label = `${target} / ${fault.name}`;
        const put = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(to) }); // 関門を通る形（確定版になる）
        assert.equal(put.data.asset.version.state, 'confirmed', label);
        const token = put.data.asset.version.token;
        forgetBuilds(app);
        const rows = dump(app);
        const views = await readings(app);
        const pid = await pool.pid();
        pool.rule = { task: target, mode: fault.mode };
        const hits = pool.hits;
        const failed = await app.call('POST', `/api/gen/assets/${id}/save`, { token, workId, baseSeq: seq });
        pool.rule = null;
        assert.equal(pool.hits, hits + 1, `${label}: 失敗が実際に注入された`);
        if (target === 'asset.build') assert.deepEqual([failed.status, failed.data.error?.code], [fault.status, fault.code], label);
        else assert.deepEqual([failed.status, failed.data.error?.code], [422, 'not_exportable'], label);
        assert.ok(!/secret|boom|\/home\/|Error|at /.test(JSON.stringify(failed.data)), `${label}: 例外の文・パスを出さない`);
        assert.equal(dump(app), rows, `${label}: 失敗した save は何も書かない`);
        assert.equal(count(app, 'mesh_versions'), seq, `${label}: 版が増えない`);
        assert.equal(await readings(app), views, `${label}: 作品・版の応答が 1 バイトも変わらない`);
        await assertGone(pid, label);
        await assertParentAlive(app, pool, label);
        const retried = await app.call('POST', `/api/gen/assets/${id}/save`, { token, workId, baseSeq: seq });
        assert.deepEqual([retried.status, retried.data.created, retried.data.version.seq], [201, true, seq + 1], `${label}: やり直せば次の版ができる`);
        seq += 1;
        assert.equal(count(app, 'mesh_versions'), seq, label);
      }
    }
  } finally { await close(); }
});

test('失敗時の出力拒否: 書き出し（STL / GLB）の最中に子が失敗したら、ファイルの中身を返さずエラーのコードだけ。出力を作り終えてから失敗しても混ざらない', { timeout: 240_000 }, async () => {
  const { app, pool, id, close } = await setup(3);
  try {
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/preview`)).status, 200);
    const baseline = {};
    for (const kind of ['stl', 'glb']) {
      const ok = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
      assert.equal(ok.status, 200, kind);
      assert.ok(Buffer.isBuffer(ok.data) && ok.data.length > 1000, `${kind}: 前提: 正常なら中身を返す`);
      baseline[kind] = ok.data;
    }
    const rows = dump(app);
    let n = 0;
    for (const fault of FAULTS) {
      for (const phase of ['before', 'after']) {
        const kind = n % 2 === 0 ? 'stl' : 'glb';
        n += 1;
        const label = `${fault.name} / ${phase} / ${kind}`;
        const pid = await pool.pid();
        pool.rule = { task: 'asset.export', mode: fault.mode, phase };
        const hits = pool.hits;
        const failed = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
        pool.rule = null;
        assert.equal(pool.hits, hits + 1, `${label}: 失敗が実際に注入された`);
        assert.deepEqual([failed.status, failed.data.error?.code], [fault.status, fault.code], label);
        // 中身（途中まで作った出力を含む）が応答に混ざらない: JSON のエラーだけ。ファイルの形式のしるしも、添付の指定も無い
        assert.ok(!Buffer.isBuffer(failed.data), `${label}: 本文はファイルでなくエラー`);
        assert.match(failed.headers.get('content-type'), /json/, label);
        assert.equal(failed.headers.get('content-disposition'), null, `${label}: ファイルとして保存させない`);
        const body = JSON.stringify(failed.data);
        assert.ok(body.length < 1000, `${label}: 本文が小さい（${body.length} 文字）`);
        assert.ok(!/solid|glTF|facet|vertex/.test(body), `${label}: ファイルの中身が混ざらない`);
        assert.ok(!/secret|boom|\/home\/|Error|at /.test(body), `${label}: 例外の文・パスを出さない`);
        assert.equal(dump(app), rows, `${label}: 書き出しは何も書かない`);
        await assertGone(pid, label);
        await assertParentAlive(app, pool, label);
        // やり直せば正常に終わり、失敗の前と同じバイト列（失敗の影響を持ち越さない）
        const again = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
        assert.equal(again.status, 200, label);
        assert.ok(Buffer.isBuffer(again.data) && again.data.equals(baseline[kind]), `${label}: やり直しの出力が失敗の前と同じ`);
      }
    }
  } finally { await close(); }
});

/** 書き出した STL の高さ（Z の幅）。資産の大きさ（scale z）に一致する。 */
function heightOf(stl) {
  const { v } = parseMesh(new Uint8Array(stl)).mesh;
  const z = v.map((p) => p[2]);
  return Math.max(...z) - Math.min(...z);
}

test('同時要求: 待ち行列に複数ある状態で先頭の書き出しが失敗しても、後ろの件は自分の結果（取り違えない）。失敗した子は回収される', { timeout: 240_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'faults-gate-'));
  const { app, pool, id, close } = await setup(4);
  try {
    const sizes = [60, 80, 100]; // 先頭（60）が失敗し、80 と 100 が待っている。高さで結果を取り違えを見分ける
    const ids = [id];
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(sizes[0]) });
    for (const [k, to] of sizes.slice(1).entries()) {
      const made = await app.call('POST', '/api/gen/jobs', { prompt: `猫の置物 ${to}`, providerId: 'mock-creative', idempotencyKey: key(40 + k) });
      ids.push(made.data.job.assetId);
      await app.call('PUT', `/api/gen/assets/${made.data.job.assetId}/operations`, { operations: scale(to) });
    }
    for (const one of ids) assert.equal((await app.call('GET', `/api/gen/assets/${one}/preview`)).status, 200); // 組み立て・検査は済ませる（書き出しだけを待たせる）
    for (const fault of FAULTS) {
      const label = fault.name;
      const gateFile = path.join(dir, `gate-${fault.mode}`);
      const pid = await pool.pid();
      pool.rule = { task: 'asset.export', mode: fault.mode, once: true, when: (input) => input.asset.operations[0]?.to === sizes[0], ...(fault.mode === 'spin' ? {} : { gateFile }) };
      const hits = pool.hits;
      let settled = false;
      const head = app.call('GET', `/api/gen/assets/${ids[0]}/model.stl`).finally(() => { settled = true; });
      await until(`${label}: 先頭が子に渡る`, () => pool.hits === hits + 1 && pool.stats().busy === 1);
      const tail = ids.slice(1).map((one) => app.call('GET', `/api/gen/assets/${one}/model.stl`));
      await until(`${label}: 後ろの 2 件が待ち行列に入る`, () => pool.stats().queued === 2);
      assert.equal(settled, false, `${label}: 先頭はまだ終わっていない（待ち行列に 2 件ある状態で失敗する）`);
      writeFileSync(gateFile, '');
      const [failed, ...others] = await Promise.all([head, ...tail]);
      assert.deepEqual([failed.status, failed.data.error?.code], [fault.status, fault.code], label);
      assert.ok(!Buffer.isBuffer(failed.data), `${label}: 失敗した件に中身を返さない`);
      others.forEach((r, k) => {
        assert.equal(r.status, 200, `${label}: 後ろの件 ${k}`);
        assert.ok(Math.abs(heightOf(r.data) - sizes[k + 1]) < 1e-3, `${label}: 後ろの件 ${k} は自分の大きさ ${sizes[k + 1]}（実際 ${heightOf(r.data)}）`);
      });
      assert.notEqual(heightOf(others[0].data), heightOf(others[1].data), `${label}: 2 件の結果は別`);
      await assertGone(pid, label);
      await assertParentAlive(app, pool, label);
    }
  } finally { await close(); rmSync(dir, { recursive: true, force: true }); }
});

test('プールの同時要求: 先頭が失敗しても、後ろの件は自分の結果。size 1 は新しい子で、size 2 は別の子で続き、close のあとに子が残らない', { timeout: 120_000 }, async () => {
  for (const size of [1, 2]) {
    for (const fault of FAULTS) {
      const label = `size ${size} / ${fault.name}`;
      const pool = createTaskPoolForTest({ workerFile: FAULT_CHILD, size, maxQueue: 100, maxOldGenerationSizeMb: 64, timeoutMs: 60_000 });
      try {
        // 子を先に起動して pid を知る（size 2 は、同時に出した 2 件が別々の子に渡る）
        const pids = await Promise.all(Array.from({ length: size }, () => pool.run('fault.pid', null)));
        assert.equal(new Set(pids).size, size, label);
        const mark = { [FAULT_KEY]: { mode: fault.mode } };
        const timeoutMs = fault.mode === 'spin' ? SPIN_TIMEOUT_MS : undefined;
        // 同期で一度に出す: 先頭 = 失敗する件、続く 4 件は ok（size 2 では、1 件が 2 つめの子で動き、残りが待つ）
        const head = pool.run('fault.run', { tag: 'head', ...mark }, { timeoutMs }).then(() => null, (error) => error);
        const rest = ['a', 'b', 'c', 'd'].map((tag) => pool.run('fault.run', { tag }));
        const error = await head;
        assert.equal(error?.code, fault.code, label);
        const results = await Promise.all(rest);
        assert.deepEqual(results.map((r) => r.tag), ['a', 'b', 'c', 'd'], `${label}: 結果を取り違えない（順序も保つ）`);
        const used = new Set(results.map((r) => r.pid));
        await assertGone(pids[0], `${label}: 失敗した子（先頭は最初の子に渡る）`);
        if (size === 1) assert.ok(![...used].includes(pids[0]), `${label}: 後ろの件は新しい子で動く`);
        await pool.close();
        for (const pid of new Set([...pids, ...used])) await assertGone(pid, `${label}: close のあと`);
        assert.equal(pool.stats().workers, 0, label);
      } finally { await pool.close(); }
    }
  }
});

test('子の回収（Linux）: 異常終了した子は、親が拒否を返した時点で終了を拾われている（/proc/<pid> が無く、ゾンビで残らない）', { skip: HAS_PROC ? false : NO_PROC, timeout: 60_000 }, async () => {
  const pool = createTaskPoolForTest({ workerFile: FAULT_CHILD, size: 1, maxOldGenerationSizeMb: 64, timeoutMs: 60_000 });
  try {
    for (const fault of FAULTS.filter((f) => f.mode !== 'spin')) { // 時間切れは kill してから拾うので、assertGone の待ちで確かめる（上の試験）
      const pid = await pool.run('fault.pid', null);
      assert.ok(existsSync(`/proc/${pid}/status`), '前提: 生きている子は /proc にある');
      assert.notEqual(procState(pid), 'Z');
      const error = await pool.run('fault.run', { tag: 'x', [FAULT_KEY]: { mode: fault.mode } }).then(() => null, (e) => e);
      assert.equal(error?.code, fault.code, fault.name);
      assert.equal(existsSync(`/proc/${pid}/status`), false, `${fault.name}: 拒否を返した時点で、子はゾンビでも残っていない（State: ${procState(pid)}）`);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, fault.name);
    }
    assert.equal(await pool.run('fault.run', { tag: 'next' }).then((r) => r.tag), 'next', '続けて正常に動く');
  } finally { await pool.close(); }
});

// ---------------------------------------------------------------- ヒープ外の割り当て（現状の記録）
//
// V8 のヒープの上限（--max-old-space-size）は、Buffer・ArrayBuffer・WASM のメモリには効かない。ヒープ外は、親が子の RSS を
// /proc で読む監視（補助。OS による強制ではない）で止める。その試験は test/task-rss.test.js。ここでは、上限内の小さな量
// （数十 MB）で正常に終わることだけを確かめる（監視が正常な処理を誤って止めないための基準）。

test('ヒープ外の割り当て（現状の記録）: Buffer・ArrayBuffer・WASM のメモリを 32MB 確保して全体に書き込んでも、正常に終わり、子はそのまま使える', { timeout: 60_000 }, async () => {
  const pool = createTaskPoolForTest({ workerFile: FAULT_CHILD, size: 1, maxOldGenerationSizeMb: 64, timeoutMs: 30_000 });
  try {
    const pid = await pool.run('fault.pid', null);
    const mb = 32;
    // 期待値: 4KiB おきの (添字 / 4096) & 0xff の合計 + 末尾の 0x5a（子の fillAndSum と同じ規則を、ここで独立に計算する）
    let expected = 0x5a;
    for (let i = 0; i < mb * MB; i += 4096) expected += (i / 4096) & 0xff;
    for (const task of ['fault.buffer', 'fault.arraybuffer', 'fault.wasm']) {
      const result = await pool.run(task, { mb });
      assert.deepEqual(result, { length: mb * MB, sum: expected }, task);
    }
    assert.equal(await pool.run('fault.pid', null), pid, '同じ子のまま（止められていない）');
    // 入口の防御: 数十 MB を超える要求は、この入口が断る（CI の機械のメモリを使い切る試験は書かない）
    const refused = await pool.run('fault.buffer', { mb: 65 }).then(() => null, (e) => e);
    assert.equal(refused?.code, 'task_failed');
  } finally { await pool.close(); }
});

test.todo('ヒープ外（Buffer・ArrayBuffer・WASM のメモリ）の、OS による強制の上限（cgroup など）: 大きな確保が親に影響せず、決まったコードで止まること。RSS の監視（補助）は test/task-rss.test.js で確認済み。OS の強制は未実装・実環境で未検証');
