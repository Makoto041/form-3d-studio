// Phase 6 の受入（ROADMAP 30 行目）の証跡: 合成の異常系の通し 1 本。部品ごとの試験（task-rss-http / task-rss / gen-tasks-http / task-pool）を、
// 「確定版を持つ 1 つのサーバー」に順に当てて 1 本につなぐ。鍵・実 API・外部通信なし。DB はメモリ上の一時 DB、ポートは一時ポート。
//
// 先に模擬の生成で確定版（作品の版つき）を作り、版の識別子・資産と作品の一覧・STL のバイト列のハッシュを控える。そのあと次の異常を順に当てる:
//   (1a) ヒープ外メモリ（RSS）の超過   実際の確保: 試験用の子で 200MB の Buffer を確保して保持 → 親が実際の /proc で読んで 96MB の上限で止める
//                                       （合成の部分: 製品のタスクの代わりに試験用の子のタスク hold を呼ぶ。製品の子は小さな Buffer しか持たない）
//   (1c) 製品の子のヒープ外（RSS）超過  実際の確保: 製品の子（RSS 上限 96MB。起動直後は約 67MB）に、約 4MB・6 万面の GLB を取り込ませ、取り込み中の RSS（約 137MB）が上限を超えて止まる。理由が rss（heap でない）ことを記録で確かめる
//   (1b) ヒープ（old）の超過            実際の確保: 製品の子（上限 24MB）に大きな GLB を取り込ませ、V8 のヒープ超過で子が落ちる
//   (2)  時間切れ                       実際: 1 ms の期限（件ごとに注入。製品の既定 30 秒は変えない）
//   (3)  同時数・待ち行列のあふれ       実際: 子 1 体・待ち行列 0 のプールに、別々の書き出しを同時に 2 件
//   (4)  子の異常終了                   実際: 実行中の製品の子へ親から SIGKILL
//   (4b) 検査・書き出しの段階         同じ時間切れ・SIGKILL を、組み立て（asset.build）だけでなく、自己交差の検査（mesh.selfIntersections）と書き出し（asset.export）のタスクにも 1 回ずつ当てる
//   (5)  壊れた・上限超の入力           実際: 壊れた JSON・上限超の本文・不正な操作・不正な版の識別子・壊れた GLB を返す方式
// 各回のあとで必ず確かめる: 親が応答する（health）／失敗の応答は固定の code と文だけで出力のバイト列も内部の情報も含まない／
// 確定版の一覧・識別子・STL のハッシュが前と同一／直後の同じ種類の要求が成功する（子が新しく起動して回収・復旧）。最後に子プロセスが残っていない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { startTestApp } from './helpers.js';
import { createDevTaskPool } from './task-dev-pool.js';
import { createTaskPoolForTest } from '../server/tasks/pool.js';
import { readProcMemory } from '../server/tasks/procmem.js';
import { defineProvider } from '../shared/gen/providers.js';
import { toGlb } from '../shared/geometry/export.js';
import { blobMesh } from '../server/gen/mock.js';

const NO_PROC = !existsSync('/proc/self/status');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitUntil = async (fn, ms = 5000) => { for (let t = 0; t < ms && !fn(); t += 20) await new Promise((r) => setTimeout(r, 20)); return Boolean(fn()); }; // 条件が成り立ったか（待ちきれなければ false）
const childrenOf = () => spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
const fakeProvider = (id, bytes) => ({
  descriptor: defineProvider({ id, tier: 'creative', label: `${id}（偽物）`, output: 'mesh', accepts: { text: true, image: false }, paid: false, costUsd: 0, available: true, sendsDataOut: false }),
  async generate() { return { bytes, model: 'fake-model-1' }; },
});
const MESH_TABLES = ['mesh_originals', 'mesh_assets', 'mesh_versions', 'works', 'versions'];
const dump = (db) => Object.fromEntries(MESH_TABLES.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((r) => ({ ...r }))]));
// 失敗の応答に出てはいけないもの（内部の理由・数値・パス・スタック・指示文）
const FORBIDDEN = /rss_|task_memory|VmRSS|VmHWM|\/proc|heap|node_modules|\.js\b|\bat [\w.<]|stack|\/home\/|\/tmp\/|Error:|SECRETPROMPT|SIGKILL|\bpid\b/i;

test('Phase 6 ゲート（合成の異常系）: 確定版を持つサーバーに 資源超過・時間切れ・あふれ・異常終了・壊れた入力 を順に当てても、親が続き、確定版は不変で、失敗は出力を出さず、直後の正常処理が通る', { timeout: 120_000 }, async () => {
  const pids = new Set(); // 起動した全ての子（最後に残っていないことを確かめる）
  const watch = (hook) => (pid) => { pids.add(pid); hook?.(pid); return readProcMemory(pid); };
  let killNext = false;
  const reads = new Map();
  const killHook = (pid) => { const n = (reads.get(pid) ?? 0) + 1; reads.set(pid, n); if (killNext && n >= 2) { killNext = false; setImmediate(() => process.kill(pid, 'SIGKILL')); } }; // 1 回目は準備完了の確認。2 回目以降は件の実行中
  let mainPid = null; // 主のプールの子（件ごとの SIGKILL の宛先）
  const common = { rssPollMs: 10, rssUnmeasured: NO_PROC ? 'allow-dev' : 'reject' };
  const main = createDevTaskPool({ ...common, size: 1, maxQueue: 0, readMemory: watch((pid) => { mainPid = pid; killHook(pid); }) });
  const smallHeap = createDevTaskPool({ ...common, maxOldGenerationSizeMb: 24, timeoutMs: 60000, readMemory: watch() });
  const rssEvents = [];
  const rssPool = createDevTaskPool({ ...common, maxRssMb: 96, timeoutMs: 60000, readMemory: watch(), onEvent: (e) => rssEvents.push(e) }); // 製品の子。ヒープの上限は既定（256MB）なのでヒープ超過にはならない
  const hog = createTaskPoolForTest({ ...common, workerFile: new URL('./task-worker.fixture.js', import.meta.url), checkHeap: false, maxRssMb: 96, timeoutMs: 20000, readMemory: watch() });
  const rig = { target: main, timeoutMs: undefined, hold: false, fault: null };
  const fired = []; // 段階ごとの異常が実際に当たったタスクの名前
  const tasks = {
    run: (name, input) => {
      if (rig.hold) { rig.hold = false; return hog.run('hold', { mb: 200, ms: 1500 }); } // 実際に 200MB を確保して保持する子
      if (rig.fault?.task === name) { // 指定したタスクの 1 件だけに異常を当てる（ほかのタスクは通常どおり）
        const { kind } = rig.fault; rig.fault = null; fired.push(`${name}:${kind}`);
        if (kind === 'timeout') return rig.target.run(name, input, { timeoutMs: 1 });
        const running = rig.target.run(name, input); // 子へ送った直後（同じ tick）に、その子へ SIGKILL
        assert.ok(mainPid !== null && alive(mainPid), `${name}: 件を受けた子が生きている`);
        process.kill(mainPid, 'SIGKILL');
        return running;
      }
      const timeoutMs = rig.timeoutMs; rig.timeoutMs = undefined;
      return rig.target.run(name, input, timeoutMs === undefined ? {} : { timeoutMs });
    },
    close: async () => {},
  };
  const bigGlb = new Uint8Array(toGlb(blobMesh(5, { around: 200, stacks: 150 }))); // 24MB のヒープでは読み切れない形
  const app = await startTestApp({ tasks, genProviders: [fakeProvider('fake-big', bigGlb), fakeProvider('fake-rss', bigGlb), fakeProvider('fake-junk', new Uint8Array(4096).fill(0x41))] });
  const get = (path) => app.call('GET', path);
  const create = (key, extra = {}) => app.call('POST', '/api/gen/jobs', { prompt: 'SECRETPROMPT 猫の置物', providerId: 'mock-creative', idempotencyKey: `p6-gate-${key}`, ...extra });
  const recompute = (path) => { app.jobs.builds.clear(); return get(path); }; // キャッシュを捨て、子から組み立て直させる

  try {
    // ---- 準備: 模擬の生成 → 大きさ指定（確定版）→ 作品の版として保存。版の識別子・一覧・STL のハッシュを控える
    const created = await create('base');
    assert.equal(created.status, 201, JSON.stringify(created.data).slice(0, 300));
    const id = created.data.job.assetId;
    assert.equal((await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] })).status, 200);
    const token = (await get(`/api/gen/assets/${id}`)).data.asset.version.token;
    assert.equal((await get(`/api/gen/assets/${id}`)).data.asset.version.state, 'confirmed');
    const saved = await app.call('POST', `/api/gen/assets/${id}/save`, { token, workId: null });
    assert.equal(saved.status, 201, JSON.stringify(saved.data).slice(0, 300));
    const stl0 = await get(`/api/gen/assets/${id}/model.stl?token=${token}`);
    assert.equal(stl0.status, 200);
    assert.equal(stl0.data.length, 84 + 50 * stl0.data.readUInt32LE(80), 'STL の長さ = 84 + 50n');
    const frozen = { token, hash: sha(stl0.data), assets: (await get('/api/gen/assets')).data, works: (await get('/api/gen/mesh-works')).data, db: dump(app.db) };
    assert.equal(frozen.assets.assets.length, 1);
    assert.equal(frozen.works.works.length, 1);

    // ---- 各回の後の確認（回収・復旧）
    const afterEach = async (label) => {
      const health = await get('/api/health');
      assert.equal(health.status, 200, `${label}: 親が応答する`);
      assert.equal(app.jobs.pending.size, 0, `${label}: 失敗は実行中の記録に残さない`);
      const reopened = await get(`/api/gen/assets/${id}?recheck=1`); // 利用者が開き直す（失敗した組み立ては自動ではやり直さない仕様）
      assert.equal(reopened.status, 200, `${label}: 開き直すと読める`);
      assert.equal(reopened.data.asset.version.token, frozen.token, `${label}: 版の識別子が同じ`);
      assert.equal(reopened.data.asset.version.state, 'confirmed', `${label}: 確定版のまま`);
      assert.deepEqual((await get('/api/gen/assets')).data, frozen.assets, `${label}: 資産の一覧が同じ`);
      assert.deepEqual((await get('/api/gen/mesh-works')).data, frozen.works, `${label}: 作品の一覧が同じ`);
      assert.deepEqual(dump(app.db), frozen.db, `${label}: 確定版・作品の版の行が 1 行も変わらない`);
      const again = await recompute(`/api/gen/assets/${id}/model.stl?token=${frozen.token}`); // 同じ種類の要求が、新しい子で通る
      assert.equal(again.status, 200, `${label}: 直後の正常な書き出し`);
      assert.equal(sha(again.data), frozen.hash, `${label}: STL のバイト列が同じ`);
      assert.deepEqual(app.logs.filter((l) => l.level === 'error'), [], `${label}: 想定外のエラーログなし`);
    };
    // 失敗の応答: 状態・固定の code と文・JSON（STL のバイト列を含まない）・内部の情報なし
    const assertRefused = (res, status, code, label) => {
      assert.equal(res.status, status, `${label}: 状態（${JSON.stringify(res.data).slice(0, 200)}）`);
      assert.ok(!Buffer.isBuffer(res.data), `${label}: 出力のバイト列を返さない`);
      assert.equal(res.data.error.code, code, `${label}: 固定の code`);
      const text = JSON.stringify(res.data);
      assert.ok(text.length < 600, `${label}: 本文は短い固定の文だけ`);
      assert.doesNotMatch(text, FORBIDDEN, `${label}: 内部の情報を含まない`);
      assert.ok(!res.headers.get('content-type').includes('stl') && !res.headers.get('content-disposition'), `${label}: 書き出しのヘッダーが付かない`);
    };
    const stlPath = `/api/gen/assets/${id}/model.stl?token=${frozen.token}`;

    // ---- (1a) ヒープ外メモリ（RSS）の実際の確保
    if (!NO_PROC) {
      app.jobs.builds.clear(); rig.hold = true;
      assertRefused(await get(stlPath), 500, 'task_out_of_memory', '1a RSS 超過');
      assert.equal(hog.stats().workers, 0, '1a: 超過した子は捨てられている');
      await afterEach('1a RSS 超過');
    }
    // ---- (1c) 製品の子のヒープ外（RSS）の超過: 起動直後（約 67MB）より少し大きい上限（96MB）と、重い取り込み（約 137MB に達する）
    if (!NO_PROC) {
      rig.target = rssPool;
      const rss = await create('rss', { providerId: 'fake-rss' });
      rig.target = main;
      assert.deepEqual([rss.status, rss.data.job.status, rss.data.job.error.code, rss.data.job.assetId], [201, 'failed', 'task_out_of_memory', null], '1c 製品の子の RSS 超過');
      assert.doesNotMatch(JSON.stringify(rss.data), FORBIDDEN);
      const over = rssEvents.filter((e) => e.event === 'task_memory' && /^rss_(poll|peak)$/.test(e.reason));
      assert.ok(over.length >= 1 && over.every((e) => e.limitMb === 96 && e.rssMb !== undefined && e.peakMb >= 96), `1c: 理由は RSS の超過（${JSON.stringify(rssEvents)}）`);
      assert.ok(await waitUntil(() => rssPool.stats().workers === 0), '1c: 超過した子が捨てられている');
      await afterEach('1c 製品の子の RSS 超過');
    }
    // ---- (1b) ヒープ（old）の超過: 24MB の子に大きな GLB を取り込ませる（実際の V8 のヒープ超過）
    rig.target = smallHeap;
    const heap = await create('heap', { providerId: 'fake-big' });
    rig.target = main;
    assert.deepEqual([heap.status, heap.data.job.status, heap.data.job.error.code, heap.data.job.assetId], [201, 'failed', 'task_out_of_memory', null], '1b ヒープ超過');
    assert.doesNotMatch(JSON.stringify(heap.data), FORBIDDEN);
    assert.ok(await waitUntil(() => smallHeap.stats().workers === 0), '1b: ヒープ超過した子が捨てられている（待ち時間内に workers が 0 になる）');
    await afterEach('1b ヒープ超過');
    // ---- (2) 時間切れ
    app.jobs.builds.clear(); rig.timeoutMs = 1;
    assertRefused(await get(stlPath), 504, 'task_timeout', '2 時間切れ');
    await afterEach('2 時間切れ');
    // ---- (3) 同時数・待ち行列のあふれ（子 1 体・待ち行列 0）。実行できた 1 件は確定版と同じ STL
    app.jobs.builds.clear();
    const both = await Promise.all([get(stlPath), get(`/api/gen/assets/${id}/model.glb?token=${frozen.token}`)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 503], '3 同時: 1 件は実行・1 件は即拒否');
    assertRefused(both.find((r) => r.status === 503), 503, 'task_busy', '3 あふれ');
    const winner = both.find((r) => r.status === 200);
    assert.ok(Buffer.isBuffer(winner.data) && winner.data.length > 100, '3: 実行できた件は書き出せている');
    if (winner === both[0]) assert.equal(sha(winner.data), frozen.hash, '3: 実行できた STL は確定版と同じ');
    await afterEach('3 あふれ');
    // ---- (4) 子の異常終了: 実行中の製品の子へ SIGKILL
    app.jobs.builds.clear(); killNext = true;
    assertRefused(await get(stlPath), 500, 'task_crashed', '4 異常終了');
    assert.equal(killNext, false, '4: 実際に子へ SIGKILL を送った');
    await afterEach('4 異常終了');
    // ---- (4b) 検査・書き出しの段階の異常: 組み立て（asset.build）は成功させ、あとの段階のタスクだけに時間切れ・異常終了を当てる
    //   検査（mesh.selfIntersections）の失敗は「検査できなかった」として書き出さない（422 not_exportable。出力なし）。書き出し（asset.export）の失敗は 504 / 500。
    const stages = [
      ['mesh.selfIntersections', 'timeout', 422, 'not_exportable'],
      ['mesh.selfIntersections', 'kill', 422, 'not_exportable'],
      ['asset.export', 'timeout', 504, 'task_timeout'],
      ['asset.export', 'kill', 500, 'task_crashed'],
    ];
    for (const [task, kind, status, code] of stages) {
      const label = `4b ${task} ${kind}`;
      app.jobs.builds.clear(); app.jobs.intersections.clear(); app.jobs.uncheckedShapes.clear(); // 組み立て・検査の結果の記憶を捨て、その段階のタスクを実際に子で実行させる
      if (kind === 'kill') assert.ok(await waitUntil(() => mainPid !== null && alive(mainPid)), `${label}: 件を受ける子が生きている`); // 件を受ける子を用意しておく
      rig.fault = { task, kind };
      const before = fired.length;
      assertRefused(await get(stlPath), status, code, label);
      assert.deepEqual(fired.slice(before), [`${task}:${kind}`], `${label}: 指定したタスクに実際に異常が当たった`);
      assert.equal(rig.fault, null, `${label}: 異常は 1 回で消費された`);
      await afterEach(label);
    }
    // ---- (5) 壊れた・上限超の入力
    const put = (body, headers) => app.call('PUT', `/api/gen/assets/${id}/operations`, body, headers);
    const bad = [
      ['未知の操作（コード実行の試み）', await put({ operations: [{ op: 'exec', code: 'process.exit()' }], baseToken: frozen.token }), 400, 'invalid_request'],
      ['壊れた JSON', await put('{"operations": ['), 400, 'invalid_json'],
      ['範囲外の値（1e9 mm）', await put({ operations: [{ op: 'scale', axis: 'z', to: 1e9 }], baseToken: frozen.token }), 400, 'invalid_request'],
      ['上限超の本文（3MiB）', await put(JSON.stringify({ operations: [], pad: 'x'.repeat(3 * 1024 * 1024), baseToken: frozen.token })), 413, 'payload_too_large'],
      ['別の版の識別子での書き出し', await get(`/api/gen/assets/${id}/model.stl?token=${'0'.repeat(64)}`), 409, 'conflict'],
    ];
    for (const [label, res, status, code] of bad) assertRefused(res, status, code, `5 ${label}`);
    const junk = await create('junk', { providerId: 'fake-junk' });
    assert.deepEqual([junk.data.job.status, junk.data.job.assetId], ['failed', null], '5 壊れた GLB は取り込まない');
    assert.doesNotMatch(JSON.stringify(junk.data), FORBIDDEN);
    await afterEach('5 壊れた・上限超の入力');
  } finally {
    await app.close();
    await Promise.all([main.close(), smallHeap.close(), rssPool.close(), hog.close()]);
  }
  await waitUntil(() => [...pids].every((pid) => !alive(pid)));
  assert.deepEqual([...pids].filter(alive), [], '起動した子が 1 つも残らない');
  assert.deepEqual(childrenOf(), [], 'close の後に子プロセスが残らない');
  assert.ok(pids.size >= 4, `複数の子が実際に起動・回収された（${pids.size}）`);
});
