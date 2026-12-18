// 自己交差の関門を、子プロセスのタスクの経路（server/gen/jobs.js にプールを渡した製品の構成）で確かめる。
//   - 検査は子のタスク mesh.selfIntersections で行い、親で mergeSelfIntersection に合流させる。取り込み・操作の適用（PUT）・
//     書き出しのどの経路でも、found / invalid は書き出せない（422 と blocking、preview の exportable: false）。
//   - 検査を行えなかった（時間切れ・ヒープ超過・異常終了・混雑・例外）ときも書き出さず、理由のコードと文を返す（fail closed）。
//     行えなかった結果は持たず、利用者の明示的な操作（開き直す GET /assets/:id?recheck=1・PUT・書き出し）でだけ検査をやり直す。
//     画面が自動で送る要求（同期の GET・preview）ではやり直さず、同じ理由の invalid を返す（自動の再試行をしない）。親で検査器を走らせることはしない。
//   - 計算量の上限での打ち切り（limited）かつ検出なしだけは書き出せ、「自己交差」は未検証に残る。
//   - 検査の結果は形そのもの（詰めたメッシュの指紋）をキーに持つ。同じ形は検査し直さず、形が変われば検査し直す。
// 失敗は実際の子で起こす（試験用の子の入口 task-selfint-faults.fixture.js と、件ごとの制限時間・待ち行列 0 の注入）。
// 製品の既定の上限（面数・計算量・時間・ヒープ・同時数）は変えない。鍵・外部通信なし。メモリを使うので、このファイルのテストは順に走らせる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { startTestApp } from './helpers.js';
import { loadConfig } from '../server/config.js';
import { AppError } from '../server/errors.js';
import { createGenApi } from '../server/gen/api.js';
import { SELF_INTERSECT_CACHE_ENTRIES, meshDigest } from '../server/gen/jobs.js';
import { taskHttpError } from '../server/gen/tasks.js';
import { createTaskPoolForTest } from '../server/tasks/pool.js';
import { createDevTaskPool as createTaskPool } from './task-dev-pool.js';
import { SELF_INTERSECTION_UNCHECKED_REASONS, mergeSelfIntersection } from '../shared/mesh/asset.js';
import { SELF_INTERSECT_MAX_TRIANGLES, SELF_INTERSECT_WORK_LIMIT } from '../shared/mesh/intersect.js';
import { packMesh } from '../shared/mesh/pack.js';
import { packedMeshDigest } from '../shared/mesh/digest.js';
import { checkMesh } from '../shared/mesh/check.js';
import { parseMesh } from '../shared/mesh/formats.js';
import { defineProvider } from '../shared/gen/providers.js';
import { blockingText } from '../web/js/gen.js';

const FAULT_CHILD = new URL('./task-selfint-faults.fixture.js', import.meta.url);
const key = (n) => `selfint-tasks-${String(n).padStart(4, '0')}`;
const ALL_UNVERIFIED = ['自己交差', '肉厚', '内部に隠れた面', '印刷できるかどうか'];
const childrenOf = () => spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
const scale = (to) => [{ op: 'scale', axis: 'z', to }];

/** 立方体（最小の角 o、1 辺 s）を並べた OBJ。頂点は立方体ごとに別。 */
function cubesObj(...cubes) {
  const lines = [];
  cubes.forEach(([o, s], n) => {
    for (const p of [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]]) lines.push(`v ${p.map((x, k) => o[k] + s * x).join(' ')}`);
    for (const t of [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]]) lines.push(`f ${t.map((i) => 8 * n + i + 1).join(' ')}`);
  });
  return new TextEncoder().encode(lines.join('\n'));
}
const CROSSING = cubesObj([[0, 0, 0], 2], [[1, 1, 1], 2]); // 貫通する 2 つの立方体（閉じていて、向きもそろう）

/** 無料の自由造形を模した偽物（決まったバイト列を返す。実際の通信なし）。 */
function fakeFree(bytes) {
  return {
    descriptor: defineProvider({ id: 'fake-free', tier: 'creative', label: '無料（偽物）', output: 'mesh', accepts: { text: true, image: false }, paid: false, costUsd: 0, available: true, sendsDataOut: false }),
    async generate() { return { bytes, model: 'fake-model-1' }; },
  };
}

/**
 * プールの包み（試験の注入）。呼ばれたタスクを calls に残し、自己交差の検査（mesh.selfIntersections）の件だけ、fault に従って
 * 実際の失敗を起こす / 入力を差し替える。fault は試験が書き換える（null なら製品のとおり）。
 *   timeout: 件の制限時間を 1ms に（時間内に終わらない処理の代わり）。alloc / selfkill / throws: 子の入口の印（ヒープ超過・異常終了・例外）。
 *   busy: 子を長い件でふさいでから送る（size 1・maxQueue 0 のプールで、待ち行列の拒否）。
 *   workLimit: 計算量の上限を小さく（製品のタスクは既定以下の整数だけを受け付ける）。oversize: 面の数が上限を超える形を渡す（検査器の invalid size）。
 */
function faultPool(pool) {
  const wrapper = {
    calls: [],
    fault: null,
    run(task, input, opts) {
      wrapper.calls.push(task);
      const fault = task === 'mesh.selfIntersections' ? wrapper.fault : null;
      if (!fault) return pool.run(task, input, opts);
      if (fault === 'timeout') return pool.run(task, input, { timeoutMs: 1 });
      if (fault === 'busy') {
        pool.run(task, { fault: 'sleep', ms: 1500 }).catch(() => {});
        return pool.run(task, input);
      }
      if (fault === 'workLimit') return pool.run(task, { ...input, workLimit: 1000 });
      // 面の数が上限を超える形の結果を、送られた形の結果として返す（検査器の invalid size の代わり。形の指紋は送られた形のもの）
      if (fault === 'oversize') return pool.run(task, { mesh: { v: new Float64Array(9), f: new Uint32Array(3 * (SELF_INTERSECT_MAX_TRIANGLES + 1)) } }).then((result) => ({ ...result, shape: packedMeshDigest(input.mesh) }));
      return pool.run(task, { ...input, fault });
    },
    close: () => pool.close(),
  };
  return wrapper;
}
const count = (pool, task) => pool.calls.filter((name) => name === task).length;

/** 経路を HTTP を通さずに呼び、投げられた AppError を返す（HTTP の本文には extra.blocking が載らないため）。 */
async function thrown(app, pathname) {
  const api = createGenApi({ jobs: app.jobs });
  try {
    await api({ method: 'GET', pathname, readJson: async () => ({}) });
  } catch (error) {
    assert.ok(error instanceof AppError, String(error));
    return error;
  }
  return assert.fail(`${pathname} は例外を投げなかった`);
}

/** STL / GLB とも 422 not_exportable で、blocking と文（issue の文を含む）を確かめる。 */
async function assertNotExportable(app, id, blocking, text) {
  for (const kind of ['stl', 'glb']) {
    const response = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
    assert.deepEqual([response.status, response.data.error?.code], [422, 'not_exportable'], kind);
    if (text) assert.ok(response.data.error.message.includes(text), `${kind}: ${response.data.error.message}`);
    const error = await thrown(app, `/api/gen/assets/${id}/model.${kind}`);
    assert.deepEqual([error.status, error.code, error.extra.blocking], [422, 'not_exportable', blocking], kind);
  }
}

test('子の経路: 貫通する形（found）は、取り込み・操作の適用（PUT）・preview・書き出しのどれでも書き出せない。検査は子のタスクで行う', { timeout: 180_000 }, async () => {
  const pool = faultPool(createTaskPool()); // 製品と同じ既定（256MB・30 秒・16）
  const app = await startTestApp({ tasks: pool, genProviders: [fakeFree(CROSSING)] });
  try {
    // 取り込み: ジョブは成功し（作業中の形として保存する。書き出しだけが止まる）、応答のレポートは交差を示す
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '偽の形', providerId: 'fake-free', idempotencyKey: key(1) });
    assert.deepEqual([created.status, created.data.job.status], [201, 'succeeded']);
    assert.deepEqual(pool.calls, ['asset.ingest', 'asset.build', 'mesh.selfIntersections'], '検査は子のタスクで行う');
    const first = created.data.asset.report;
    assert.deepEqual([first.check.watertight, first.exportable, first.blocking, first.selfIntersection.status], [true, false, ['unsized', 'self_intersection'], 'found']);
    const id = created.data.job.assetId;
    await assertNotExportable(app, id, ['unsized', 'self_intersection']);

    // 操作の適用（PUT。大きさを決める）: 保存はできるが、交差で書き出せない
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(60) });
    assert.equal(sized.status, 200);
    const report = sized.data.asset.report;
    assert.deepEqual([report.level, report.exportable, report.blocking, report.selfIntersection.status, report.unverified], ['error', false, ['self_intersection'], 'found', ALL_UNVERIFIED.slice(1)]);
    const issue = report.issues.find((entry) => entry.id === 'self_intersection');
    assert.match(issue.text, /^面どうしが交差・接触しています（\d+ 組）/);
    // preview: 形は見られる。書き出せないことは exportable と blocking で伝える
    const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([preview.status, preview.data.exportable, preview.data.report.blocking, preview.data.mesh.f.length > 0], [200, false, ['self_intersection'], true]);
    await assertNotExportable(app, id, ['self_intersection'], issue.text);
    assert.equal(count(pool, 'asset.export'), 0, '関門で止まった形は、書き出しのタスクを呼ばない');
    // 組み立て結果を捨てても（子で組み立て直しても）、同じ形なので検査はやり直さず、同じ判定
    app.jobs.builds.clear();
    const before = count(pool, 'mesh.selfIntersections');
    await assertNotExportable(app, id, ['self_intersection'], issue.text);
    assert.equal(count(pool, 'mesh.selfIntersections'), before);
  } finally { await app.close(); await pool.close(); }
  assert.deepEqual(childrenOf(), [], 'close の後に子が残らない');
});

test('子の経路: 検査器の invalid（面の数が検査の上限を超える）は書き出せない。limited（検出なし）だけは書き出せ、「自己交差」は未検証に残る', { timeout: 180_000 }, async () => {
  const pool = faultPool(createTaskPool());
  const app = await startTestApp({ tasks: pool });
  try {
    pool.fault = 'oversize';
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(2) });
    const id = created.data.job.assetId;
    assert.deepEqual([created.data.asset.report.blocking, created.data.asset.report.selfIntersection.reason], [['unsized', 'self_intersection_unchecked'], { code: 'size' }]);
    const sized = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    const report = sized.data.asset.report;
    assert.deepEqual([sized.status, report.exportable, report.blocking, report.selfIntersection.status, report.unverified], [200, false, ['self_intersection_unchecked'], 'invalid', ALL_UNVERIFIED]);
    const text = report.issues.find((entry) => entry.id === 'self_intersection_unchecked').text;
    assert.ok(text.includes(SELF_INTERSECTION_UNCHECKED_REASONS.size), text);
    const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([preview.status, preview.data.exportable, preview.data.report.blocking], [200, false, ['self_intersection_unchecked']]);
    await assertNotExportable(app, id, ['self_intersection_unchecked'], text);

    // limited かつ検出なし: 書き出せる（warn）。未検証の一覧に「自己交差」が残る
    pool.fault = 'workLimit';
    const limited = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(80) });
    const lr = limited.data.asset.report;
    assert.deepEqual([limited.status, lr.level, lr.exportable, lr.blocking, lr.selfIntersection.status, lr.selfIntersection.count, lr.unverified], [200, 'warn', true, [], 'limited', 0, ALL_UNVERIFIED]);
    assert.match(lr.issues.find((entry) => entry.id === 'self_intersection_unverified').text, /打ち切りました。交差は見つかっていませんが、無いことは確かめていません/);
    const lp = await app.call('GET', `/api/gen/assets/${id}/preview`);
    assert.deepEqual([lp.data.exportable, lp.data.report.level, lp.data.report.unverified], [true, 'warn', ALL_UNVERIFIED]);
    for (const kind of ['stl', 'glb']) {
      const response = await app.call('GET', `/api/gen/assets/${id}/model.${kind}`);
      assert.equal(response.status, 200, kind);
      assert.equal(checkMesh(parseMesh(new Uint8Array(response.data)).mesh).watertight, true, kind);
    }
    assert.equal(count(pool, 'asset.export'), 2);
  } finally { await app.close(); await pool.close(); }
});

test('子の経路: 検査を行えなかった（時間切れ・ヒープ超過・異常終了・混雑・例外）ときは書き出さず、理由のコードと文を返す。結果は持たず、preview・自動の同期ではやり直さず、開き直し（?recheck=1）・書き出しでだけ検査をやり直す', { timeout: 300_000 }, async () => {
  // 試験用の子の入口（製品のタスク＋失敗の印）。ヒープ超過を短く起こすため old を 64MB に（製品の既定 256MB は変えない）。
  // 待ち行列 0・1 体で、子をふさいだときの拒否（混雑）を起こす。
  assert.deepEqual([loadConfig({}).tasks.maxOldGenerationSizeMb, loadConfig({}).tasks.timeoutMs], [256, 30000]);
  const pool = faultPool(createTaskPoolForTest({ workerFile: FAULT_CHILD, size: 1, maxQueue: 0, maxOldGenerationSizeMb: 64, timeoutMs: 60000 }));
  const app = await startTestApp({ tasks: pool });
  try {
    // 生成の直後（画面は応答を受けてすぐ preview を自動で送る）: 生成時の検査が混雑・時間切れなら、preview は検査をやり直さず、同じ理由を返す
    for (const [n, fault, code] of [[31, 'busy', 'task_busy'], [32, 'timeout', 'task_timeout']]) {
      pool.fault = fault;
      const made = await app.call('POST', '/api/gen/jobs', { prompt: `猫の置物 ${n}`, providerId: 'mock-creative', idempotencyKey: key(n) });
      assert.deepEqual([made.data.job.status, made.data.asset.report.selfIntersection.reason], ['succeeded', { code }], fault);
      const madeId = made.data.job.assetId;
      const before = count(pool, 'mesh.selfIntersections');
      for (let k = 0; k < 2; k += 1) {
        const preview = await app.call('GET', `/api/gen/assets/${madeId}/preview`);
        assert.deepEqual([preview.status, preview.data.exportable, preview.data.report.blocking], [200, false, ['unsized', 'self_intersection_unchecked']], fault);
      }
      assert.equal(count(pool, 'mesh.selfIntersections'), before, `${fault}: 生成直後の自動の preview では検査をやり直さない`);
      pool.fault = null;
      await new Promise((resolve) => setTimeout(resolve, fault === 'busy' ? 1600 : 0)); // ふさいだ件が終わるのを待つ
      const synced = await app.call('GET', `/api/gen/assets/${madeId}`); // 画面が自動で送る同期: いまの状態を読むだけ
      assert.deepEqual([synced.status, synced.data.asset.report.selfIntersection.reason], [200, { code }], fault);
      assert.equal(count(pool, 'mesh.selfIntersections'), before, `${fault}: 自動の同期では検査をやり直さない`);
      const reopened = await app.call('GET', `/api/gen/assets/${madeId}?recheck=1`);
      assert.deepEqual([reopened.status, reopened.data.asset.report.selfIntersection.status], [200, 'clear'], fault);
      assert.equal(count(pool, 'mesh.selfIntersections'), before + 1, `${fault}: 開き直すと検査をやり直す`);
      const after = await app.call('GET', `/api/gen/assets/${madeId}/preview`);
      assert.deepEqual(after.data.report.blocking, ['unsized'], `${fault}: 開き直した後の preview は新しい判定（問題の一覧と食い違わない）`);
      assert.equal(count(pool, 'mesh.selfIntersections'), before + 1);
    }
    pool.calls.length = 0;

    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(3) });
    assert.equal(created.data.job.status, 'succeeded');
    const id = created.data.job.assetId;
    const cases = [
      ['timeout', 'task_timeout'],
      ['alloc', 'task_out_of_memory'],
      ['selfkill', 'task_crashed'],
      ['busy', 'task_busy'],
      ['throws', 'task_failed'],
    ];
    let to = 100;
    for (const [fault, code] of cases) {
      to += 1; // 毎回ちがう形（持っておいた結果を使わせない）
      pool.fault = fault;
      const cachedBefore = app.jobs.intersections.size;
      const put = await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(to) });
      assert.equal(put.status, 200, `${fault}: 作業中の一覧は保存する（書き出しだけを止める）`);
      const report = put.data.asset.report;
      assert.deepEqual([report.exportable, report.level, report.blocking, report.selfIntersection.status, report.selfIntersection.reason, report.unverified], [false, 'error', ['self_intersection_unchecked'], 'invalid', { code }, ALL_UNVERIFIED], fault);
      const text = report.issues.find((entry) => entry.id === 'self_intersection_unchecked').text;
      assert.ok(text.includes(SELF_INTERSECTION_UNCHECKED_REASONS[code]), `${fault}: ${text}`);
      if (code === 'task_busy') assert.match(text, /しばらくしてから開き直すと、もう一度検査します/);
      const body = JSON.stringify(put.data);
      assert.ok(!/secret|boom|\/home\/|Error|at /.test(body), `${fault}: 例外の文・パスを出さない`);
      assert.equal(app.jobs.intersections.size, cachedBefore, `${fault}: 行えなかった結果を持っておかない`);
      const saved = JSON.parse(app.db.prepare('SELECT doc_json FROM mesh_assets WHERE id = ?').get(id).doc_json);
      assert.deepEqual(saved.operations, scale(to));

      // preview（画面が PUT の直後に自動で送る）: 検査をやり直さず（+0）、同じ理由の invalid を返す。組み立て結果を捨てても同じ
      let before = count(pool, 'mesh.selfIntersections');
      for (const drop of [false, true]) {
        if (drop && fault === 'busy') await new Promise((resolve) => setTimeout(resolve, 1600)); // 組み立て直し（asset.build）が混雑で断られないよう、ふさいだ件を待つ
        if (drop) app.jobs.builds.clear();
        const preview = await app.call('GET', `/api/gen/assets/${id}/preview`);
        assert.deepEqual([preview.status, preview.data.exportable, preview.data.report.blocking], [200, false, ['self_intersection_unchecked']], fault);
      }
      assert.equal(count(pool, 'mesh.selfIntersections'), before, `${fault}: preview では検査をやり直さない`);
      // 画面が自動で送る同期の GET・保存の失敗の後の確認（いまの状態を読むだけ）: 検査をやり直さない（+0）。下書きと明示する
      const synced = await app.call('GET', `/api/gen/assets/${id}`);
      assert.deepEqual([synced.status, synced.data.asset.report.selfIntersection.reason, synced.data.asset.version.state], [200, { code }, 'draft'], fault);
      assert.equal(count(pool, 'mesh.selfIntersections'), before, `${fault}: 自動の読み取りでは検査をやり直さない`);
      // 開き直す（GET /assets/:id?recheck=1。利用者の明示的な操作）: 検査をやり直す（+1）。失敗が続く間は、同じく止める（親で検査器を走らせることはしない）
      const reopened = await app.call('GET', `/api/gen/assets/${id}?recheck=1`);
      assert.deepEqual([reopened.status, reopened.data.asset.report.exportable, reopened.data.asset.report.selfIntersection.reason], [200, false, { code }], fault);
      assert.equal(count(pool, 'mesh.selfIntersections'), before + 1, `${fault}: 開き直すと検査をやり直す`);
      before = count(pool, 'mesh.selfIntersections');
      const builds = count(pool, 'asset.build');
      const stl = await app.call('GET', `/api/gen/assets/${id}/model.stl`);
      assert.deepEqual([stl.status, stl.data.error.code], [422, 'not_exportable'], fault);
      assert.ok(stl.data.error.message.includes(SELF_INTERSECTION_UNCHECKED_REASONS[code]), fault);
      assert.equal(count(pool, 'mesh.selfIntersections'), before + 1, `${fault}: 書き出しの前に検査をやり直す`);
      assert.equal(count(pool, 'asset.build'), builds, `${fault}: 操作の適用はやり直さない`);
      assert.equal(count(pool, 'asset.export'), 0, `${fault}: 書き出しのタスクを呼ばない`);
      assert.equal((await app.call('GET', '/api/health')).status, 200);

      // 直った（失敗の印を外した）: 次の要求で検査し、書き出せる。以後は持っておいた結果を使う
      pool.fault = null;
      await new Promise((resolve) => setTimeout(resolve, fault === 'busy' ? 1600 : 0)); // ふさいだ件が終わるのを待つ
      before = count(pool, 'mesh.selfIntersections');
      const got = await app.call('GET', `/api/gen/assets/${id}?recheck=1`);
      assert.deepEqual([got.status, got.data.asset.report.exportable, got.data.asset.report.selfIntersection.status, got.data.asset.version.state], [200, true, 'clear', 'draft'], fault); // GET は確定版を書かない
      assert.equal(count(pool, 'mesh.selfIntersections'), before + 1);
      assert.equal(app.jobs.intersections.size, cachedBefore + 1);
      const exports = count(pool, 'asset.export');
      assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200, fault);
      assert.equal(count(pool, 'mesh.selfIntersections'), before + 1, `${fault}: 直った後は検査し直さない`);
      assert.equal(count(pool, 'asset.export'), exports + 1);
      pool.calls.length = 0; // 次の場面の数え直し（asset.export の 0 件の確認のため）
    }
  } finally { await app.close(); await pool.close(); }
  assert.deepEqual(childrenOf(), [], 'close の後に子が残らない');
});

test('子の経路のキャッシュ: 同じ形は検査し直さない（表示・書き出し・操作の行き来・組み立て直し）。形が変われば検査し直す。件数に上限', { timeout: 300_000 }, async () => {
  const pool = faultPool(createTaskPool());
  const app = await startTestApp({ tasks: pool });
  const checks = () => count(pool, 'mesh.selfIntersections');
  try {
    const created = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: key(4) });
    const id = created.data.job.assetId;
    assert.equal(checks(), 1, '生成の応答（操作なし）で 1 回');
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    assert.equal(checks(), 2, '形が変わったので検査する');
    for (const path of ['', '/preview', '/model.stl', '/model.glb']) assert.equal((await app.call('GET', `/api/gen/assets/${id}${path}`)).status, 200, path);
    assert.equal(checks(), 2, '保存のときの結果を、表示と書き出しが使う');
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [] });
    assert.equal(checks(), 2, '操作なしの形は検査済み（同じ形）');
    // 組み立て結果（2 件まで）を捨てて子で組み立て直しても、形が同じなら検査し直さない
    app.jobs.builds.clear();
    const builds = count(pool, 'asset.build');
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    assert.equal((await app.call('GET', `/api/gen/assets/${id}/model.stl`)).status, 200);
    assert.deepEqual([count(pool, 'asset.build') - builds, checks()], [1, 2]);
    // 形が変わる操作（向き・大きさ）は検査し直す
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'orient', up: '+y' }, ...scale(90)] });
    assert.equal(checks(), 3);
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90.5) });
    assert.equal(checks(), 4);
    // 件数の上限（古いものから捨てる）
    for (let n = 0; n < SELF_INTERSECT_CACHE_ENTRIES + 2; n++) await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(20 + n) });
    assert.equal(app.jobs.intersections.size, SELF_INTERSECT_CACHE_ENTRIES);
    assert.equal(SELF_INTERSECT_CACHE_ENTRIES, 32);
    // 捨てられた形（大きさ 90）は検査し直す
    app.jobs.builds.clear();
    const before = checks();
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: scale(90) });
    assert.equal(checks(), before + 1);
  } finally { await app.close(); await pool.close(); }
});

test('形の指紋（検査の結果のキー）: 座標が 1 ビット違えば別、同じ値なら同じ。-0 と 0 も別（検査し直すだけで安全側）', () => {
  const cube = packMesh({ v: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], f: [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]] });
  const same = { v: Float64Array.from(cube.v), f: Uint32Array.from(cube.f) };
  assert.equal(meshDigest(cube), meshDigest(same));
  const nudged = { v: Float64Array.from(cube.v), f: cube.f };
  nudged.v[4] = 1 + Number.EPSILON; // 1 の次の値
  assert.notEqual(meshDigest(cube), meshDigest(nudged));
  const negZero = { v: Float64Array.from(cube.v), f: cube.f };
  negZero.v[0] = -0;
  assert.notEqual(meshDigest(cube), meshDigest(negZero));
  const reordered = { v: cube.v, f: Uint32Array.from([0, 1, 2, ...cube.f.subarray(3)]) };
  assert.notEqual(meshDigest(cube), meshDigest(reordered), '面の番号の違い');
  // 座標と面の境目をずらしても同じにならない（長さを指紋に含める）
  const a = { v: new Float64Array(3), f: new Uint32Array(6) };
  const b = { v: new Float64Array(6), f: new Uint32Array(0) };
  assert.notEqual(meshDigest(a), meshDigest(b));
});

test('理由のコードと文: サーバーが返しうる「検査できなかった」理由はすべて専用の文があり、画面の言い方（BLOCKING_TEXT）も既定の文に落ちない', () => {
  // サーバーが返しうるタスクのエラーのコード（server/gen/tasks.js の対応を通した後のもの）
  const raw = ['task_busy', 'task_timeout', 'task_out_of_memory', 'task_crashed', 'task_unlimited', 'task_closed', 'task_failed', 'unknown_task', 'task_bad_input'];
  const mapped = [...new Set(raw.map((code) => taskHttpError(new AppError(500, code, 'x')).code))];
  assert.deepEqual(mapped.sort(), ['task_busy', 'task_closed', 'task_crashed', 'task_failed', 'task_out_of_memory', 'task_timeout', 'task_unlimited']);
  // 同じプロセスの例外（error）、書き出しのタスクに結果が無い（missing）、検査器の大きさの上限（size）
  const reasons = [...mapped, 'error', 'missing', 'size'];
  const base = { level: 'ok', exportable: true, blocking: [], issues: [], unverified: ['自己交差', '肉厚'], check: { watertight: true } };
  const generic = mergeSelfIntersection(base, { status: 'invalid', reason: { code: 'read' } }).issues[0].text;
  for (const code of reasons) {
    assert.ok(Object.hasOwn(SELF_INTERSECTION_UNCHECKED_REASONS, code), code);
    const report = mergeSelfIntersection(base, { status: 'invalid', reason: { code } });
    assert.deepEqual([report.exportable, report.blocking], [false, ['self_intersection_unchecked']], code);
    assert.notEqual(report.issues[0].text, generic, `${code}: 一般の文に落ちない`);
    assert.ok(report.issues[0].text.includes(SELF_INTERSECTION_UNCHECKED_REASONS[code]), code);
  }
  // 自己交差の合流が blocking に出すコードは、どの状態・理由でも画面の言い方がある（既定の文「書き出せない理由があります」に落ちない）
  const results = [
    { status: 'found', count: 1, pairs: [[0, 1]] },
    { status: 'found', count: 1, pairs: [[0, 1]], limited: true },
    { status: 'clear' },
    { status: 'limited' },
    { status: 'nonsense' },
    ...reasons.map((code) => ({ status: 'invalid', reason: { code } })),
    { status: 'invalid', reason: { code: 'unknown-code' } },
  ];
  const codes = new Set(results.flatMap((result) => mergeSelfIntersection(base, result).blocking));
  assert.deepEqual([...codes].sort(), ['self_intersection', 'self_intersection_unchecked']);
  const other = blockingText(['__unknown__']);
  for (const code of codes) assert.notEqual(blockingText([code]), other, code);
  assert.equal(blockingText(['self_intersection_unchecked']), '自己交差を検査できませんでした');
  // limited の warn は blocking に出ない（書き出しを止めない）
  assert.deepEqual(mergeSelfIntersection(base, { status: 'limited' }).blocking, []);
  assert.equal(SELF_INTERSECT_WORK_LIMIT, 64_000_000, '既定の計算量の上限は変えない');
});
