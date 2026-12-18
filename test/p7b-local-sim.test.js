// Phase 7B: ローカル画像→3D 生成のモック基盤。実際の生成モデル・GPU・外部通信は使わない（偽のランナー server/gen/local-sim.js）。
// 実機に進む前に、ローカル生成ランナーの失敗の仕方（未対応環境・時間切れ・異常終了・壊れた出力・上限超過）で
// 「安全に止まる・何も残さない・次が通る・有料へ切り替わらない・帳簿が動かない」ことを固定する。実機の測定は docs/phase7b-local-gen.md。
// 既に固定されている項目（時間切れの中止の伝達と最大費用: test/server-gen.test.js「時間切れ」、
// 方式なし時に有料へ倒れない: 同「FORM_GEN_CREATIVE=off」、無料の方式の来歴・帳簿の通し: 同 105 行付近）は、無料のローカル方式として別の観点だけを足す。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { GenJobs } from '../server/gen/jobs.js';
import { AppError } from '../server/errors.js';
import { createGenProviders } from '../server/gen/registry.js';
import { createLocalSimProvider, LOCAL_SIM_MODEL, LOCAL_SIM_NOTE, LOCAL_SIM_MODES } from '../server/gen/local-sim.js';

const key = (n) => `p7b-${String(n).padStart(4, '0')}`;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const IMG = { mediaType: 'image/png', data: PNG };
const count = (app, table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const tables = (app) => Object.fromEntries(['gen_jobs', 'mesh_assets', 'mesh_originals', 'mesh_versions', 'works', 'versions', 'usage', 'sim_usage'].map((t) => [t, count(app, t)]));
const ledger = (app) => JSON.stringify({ real: app.budget.status(), sim: app.simBudget.status(), usage: app.db.prepare('SELECT provider, model, cost_usd, status FROM usage ORDER BY id').all().map((r) => ({ ...r })), sim_usage: app.db.prepare('SELECT * FROM sim_usage ORDER BY id').all().map((r) => ({ ...r })) });
const run = (app, n, extra = {}) => app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'local-sim', idempotencyKey: key(n), ...extra });
const withSim = (options, env = {}) => { const sim = createLocalSimProvider(options); return startTestApp({ env, genProviders: [sim] }).then((app) => ({ app, sim })); };
const shortTimeout = (app, ms = 30) => { app.jobs.gen = { ...app.jobs.gen, timeoutMs: ms }; }; // 設定の下限（1 秒）より短くして、実時間の待ちを避ける

test('偽ランナーの契約: descriptor は creative・無料・模擬・外部送信なし。既定では登録されない。未知の振る舞い・空の理由は拒否', () => {
  const sim = createLocalSimProvider();
  assert.deepEqual([sim.descriptor.tier, sim.descriptor.paid, sim.descriptor.mock, sim.descriptor.sendsDataOut, sim.descriptor.output], ['creative', false, true, false, 'mesh']);
  assert.ok(Object.isFrozen(sim.descriptor));
  assert.equal(createGenProviders({ creative: 'mock', ultra: 'off' }).some((p) => p.descriptor.id === 'local-sim'), false, '既定では登録しない');
  assert.throws(() => createLocalSimProvider({ mode: 'gpu' }), /未知/);
  assert.throws(() => createLocalSimProvider({ unavailableReason: ' ' }), /unavailableReason/);
  assert.throws(() => sim.setMode('x'), /未知/);
  assert.ok(LOCAL_SIM_MODES.length >= 8);
});

test('成功: 指示文と画像から決まる同じ形（決定論）。別の指示・別の画像なら別の形', async () => {
  const sim = createLocalSimProvider();
  const a = await sim.generate({ prompt: '猫', image: null });
  const b = await sim.generate({ prompt: '猫', image: null });
  const c = await sim.generate({ prompt: '犬', image: null });
  const d = await sim.generate({ prompt: '猫', image: IMG });
  assert.deepEqual(Buffer.from(a.bytes), Buffer.from(b.bytes));
  assert.notDeepEqual(Buffer.from(a.bytes), Buffer.from(c.bytes));
  assert.notDeepEqual(Buffer.from(a.bytes), Buffer.from(d.bytes));
  assert.deepEqual([a.model, a.license], [LOCAL_SIM_MODEL, null]);
});

// ---------------------------------------------------------------- 未対応環境

test('未対応環境: 方式一覧に理由つきで出る。生成要求は 409 で断られ、何も書かず・呼ばれない', async () => {
  const reason = 'GPU が見つかりません（VRAM 24GB 以上が必要）。';
  const { app, sim } = await withSim({ unavailableReason: reason });
  try {
    const before = tables(app);
    const list = (await app.call('GET', '/api/gen/providers')).data.providers.find((p) => p.id === 'local-sim');
    assert.deepEqual([list.available, list.unavailableReason, list.paid, list.mock, list.sendsDataOut], [false, reason, false, true, false]);
    const r = await run(app, 1);
    assert.deepEqual([r.status, r.data.error.code, r.data.error.message], [409, 'provider_unavailable', reason]);
    assert.equal(sim.calls, 0);
    assert.deepEqual(tables(app), before);
  } finally { await app.close(); }
});

test('未対応環境: 有料（mock-ultra）が登録されていても、ルーターは有料へ自動で切り替えない。VRAM 不足の理由も別の文言で出せる', async () => {
  // 自由造形の模擬（mock-creative）は外し、使える無料の自由造形がローカルの偽ランナー（未対応）だけの状態にする。
  const { app, sim } = await withSim({ unavailableReason: 'VRAM が足りません（必要 24GB、実際 8GB）。' }, { FORM_GEN_ULTRA: 'mock', FORM_GEN_CREATIVE: 'off' });
  try {
    const ids = (await app.call('GET', '/api/gen/providers')).data.providers.map((p) => p.id);
    assert.ok(ids.includes('mock-ultra') && ids.includes('local-sim'));
    const before = ledger(app);
    for (const preference of [null, 'creative']) {
      const plan = await app.call('POST', '/api/gen/plan', { prompt: '猫の置物', hasImage: true, ...(preference ? { preference } : {}) });
      assert.equal(plan.status, 200);
      const { decision, offers } = plan.data.route;
      assert.equal(decision.providerId, 'precision', '有料にも未対応のローカルにも切り替わらず、精密設計へ倒れる');
      assert.equal(decision.paid, false);
      assert.deepEqual(offers.map((o) => [o.providerId, o.requires]), [['mock-ultra', 'approval']], '有料は提案に出るだけで、承認が要る');
    }
    // 承認なしで有料を呼べない（自動の切り替えが起きても、承認が無ければ止まる）
    const paid = await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-ultra', idempotencyKey: key(2) });
    assert.deepEqual([paid.status, paid.data.error.code], [403, 'approval_required']);
    assert.equal(sim.calls, 0);
    assert.equal(ledger(app), before, '帳簿は動かない');
    assert.equal(count(app, 'gen_jobs'), 0);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------- 時間切れ・中止

test('時間切れ: ジョブは failed（error.code = gen_timeout。HTTP は 201 で、失敗はジョブの状態で返す）。ランナーは中止を観測し、あとから届いた結果は資産にならない', async () => {
  const { app, sim } = await withSim({ mode: 'ignore-abort' });
  try {
    shortTimeout(app);
    const before = tables(app);
    const r = await run(app, 1);
    assert.equal(r.status, 201);
    assert.deepEqual([r.data.job.status, r.data.job.error.code, r.data.job.assetId, r.data.asset], ['failed', 'gen_timeout', null, null]);
    assert.equal(sim.ignoredAbort, 1, 'ランナーは中止の信号を受け取った');
    sim.release(); // 中止を無視していたランナーが、時間切れのあとに正常な結果を返す
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sim.returned.length, 1, '遅れた結果は実際に届いた');
    const after = tables(app);
    for (const table of ['mesh_assets', 'mesh_originals', 'mesh_versions', 'works', 'versions', 'sim_usage']) assert.equal(after[table], before[table], `${table} は増えない`);
    assert.equal((await app.call('GET', `/api/gen/jobs/${r.data.job.id}`)).data.job.status, 'failed', '後から成功に書き換わらない');
    assert.deepEqual((await app.call('GET', '/api/gen/assets')).data.assets, []);
  } finally { await app.close(); }
});

test('時間切れ: 中止を受けて速やかに打ち切るランナー（hang）。次の生成はすぐ受け付ける', async () => {
  const { app, sim } = await withSim({ mode: 'hang' });
  try {
    shortTimeout(app);
    const r = await run(app, 1);
    assert.equal(r.data.job.error.code, 'gen_timeout');
    assert.equal(sim.aborted, 1, '中止を観測して打ち切った');
    sim.setMode('success');
    assert.equal((await run(app, 2)).status, 201);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------- 失敗復旧

test('失敗復旧: 異常終了・メモリ不足のあと、次の正常な生成が成功する。失敗は資産・確定版・作品に何も残さず、内部の文を返さない', async () => {
  const { app, sim } = await withSim({ mode: 'crash' });
  try {
    let n = 0;
    for (const mode of ['crash', 'oom']) {
      sim.setMode(mode);
      n += 1;
      const before = tables(app);
      const r = await run(app, n);
      assert.deepEqual([r.status, r.data.job.status, r.data.job.error.code, r.data.job.assetId, r.data.asset], [201, 'failed', 'gen_failed', null, null], mode);
      assert.equal(JSON.stringify(r.data).includes('/secret/'), false, '内部の文・パスを返さない');
      assert.equal(JSON.stringify(r.data).includes('CUDA'), false);
      const after = tables(app);
      assert.deepEqual([after.mesh_assets, after.mesh_originals, after.mesh_versions, after.works, after.versions], [0, 0, 0, 0, 0], mode);
      assert.equal(after.gen_jobs, before.gen_jobs + 1);
      assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM mesh_assets WHERE confirmed_json IS NOT NULL').get().n, 0);
      assert.deepEqual((await app.call('GET', '/api/gen/assets')).data.assets, []);
      assert.deepEqual((await app.call('GET', '/api/gen/mesh-works')).data.works, []);
      // 同じキーの再送は、失敗したジョブをそのまま返す（ランナーを呼び直さない）
      const calls = sim.calls;
      const again = await run(app, n);
      assert.deepEqual([again.data.replayed, again.data.job.status, sim.calls], [true, 'failed', calls]);
    }
    sim.setMode('success');
    const ok = await run(app, 3);
    assert.deepEqual([ok.status, ok.data.job.status, typeof ok.data.job.assetId], [201, 'succeeded', 'string']);
    assert.equal(count(app, 'mesh_assets'), 1);
    assert.equal((await app.call('GET', `/api/gen/assets/${ok.data.job.assetId}`)).status, 200);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------- 不信入力

test('不信入力: 壊れた出力・面数の上限超過・極端な大きさは検査で拒否され、書き出せない。拒否した生バイトを保存しない', async () => {
  const { app, sim } = await withSim({ mode: 'corrupt' });
  try {
    let n = 0;
    for (const mode of ['corrupt', 'too-many-faces', 'extreme-size']) {
      sim.setMode(mode);
      n += 1;
      const r = await run(app, n);
      assert.equal(r.status, 201, mode);
      const { job } = r.data;
      assert.deepEqual([job.status, job.error.code, job.assetId], ['failed', 'invalid_output', null], mode);
      assert.equal(count(app, 'mesh_originals'), 0, `${mode}: 拒否した生バイトを残さない`);
      assert.equal(count(app, 'mesh_assets'), 0, mode);
      assert.deepEqual((await app.call('GET', '/api/gen/assets')).data.assets, [], `${mode}: 書き出す資産が無い`);
      assert.equal((await app.call('GET', '/api/gen/assets/00000000-0000-0000-0000-000000000000/model.stl')).status, 404);
      assert.equal(JSON.stringify(r.data).includes('/secret/'), false);
    }
    sim.setMode('success');
    assert.equal((await run(app, 9)).data.job.status, 'succeeded', '拒否のあとに正常な生成が通る');
  } finally { await app.close(); }
});

// ---------------------------------------------------------------- 来歴

test('来歴: 資産に方式 id・model・note・模擬の別・画像の有無が残り、再取得しても同じ。ジョブの行にも残る', async () => {
  const { app } = await withSim({});
  try {
    const r = await run(app, 1, { image: IMG });
    assert.equal(r.data.job.status, 'succeeded');
    const { job } = r.data;
    assert.deepEqual([job.provider, job.tier, job.model, job.mock, job.paid, job.costUsd], ['local-sim', 'creative', LOCAL_SIM_MODEL, true, false, 0]);
    assert.ok(job.note.includes(LOCAL_SIM_NOTE), '模擬であることを note に残す');
    assert.match(job.note, /模擬/);
    const pick = (a) => a.source;
    const first = (await app.call('GET', `/api/gen/assets/${job.assetId}`)).data.asset.asset;
    const second = (await app.call('GET', `/api/gen/assets/${job.assetId}`)).data.asset.asset;
    assert.deepEqual([first.source.provider, first.source.model, first.source.mock, first.source.tier, first.source.image, first.source.jobId], ['local-sim', LOCAL_SIM_MODEL, true, 'creative', true, job.id]);
    assert.deepEqual(pick(second), pick(first), '再取得しても来歴は同じ');
    assert.deepEqual((await app.call('GET', `/api/gen/jobs/${job.id}`)).data.job, job);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------- 予算

test('予算: 無料のローカル方式は予約を作らず、模擬の帳簿（sim_usage）を使わず、月予算の残り・日次の回数を変えない（成功も失敗も）', async () => {
  const { app, sim } = await withSim({}, { FORM_GEN_ULTRA: 'mock' });
  try {
    const before = { real: app.budget.status(), sim: app.simBudget.status(), view: app.jobs.budgetView() };
    await run(app, 1);
    sim.setMode('crash');
    await run(app, 2);
    sim.setMode('corrupt');
    await run(app, 3);
    assert.equal(count(app, 'sim_usage'), 0, '模擬の帳簿に記録しない');
    const usage = app.db.prepare('SELECT provider, cost_usd, status FROM usage').all().map((r) => ({ ...r }));
    assert.equal(usage.some((u) => u.status === 'reserved'), false, '予約を作らない');
    assert.deepEqual([...new Set(usage.map((u) => `${u.provider}:${u.cost_usd}`))], ['mock:0'], '無料の方式は費用 0・provider は mock の記録だけ（status() の集計の対象外）');
    assert.deepEqual({ real: app.budget.status(), sim: app.simBudget.status(), view: app.jobs.budgetView() }, before);
    assert.equal(before.real.spentUsd, 0);
  } finally { await app.close(); }
});

test('GenJobs 層: 注入した偽ランナーが失敗しても running の状態を残さず、次を受け付ける（HTTP を通さない）', async () => {
  const { app, sim } = await withSim({ mode: 'crash' });
  try {
    const { jobs } = app;
    assert.ok(jobs instanceof GenJobs);
    const failed = await jobs.start({ prompt: '猫', image: null, providerId: 'local-sim', idempotencyKey: key(1), approver: 'owner' });
    assert.deepEqual([failed.job.status, failed.job.error.code, jobs.running], ['failed', 'gen_failed', false]);
    sim.setMode('success');
    const ok = await jobs.start({ prompt: '猫', image: null, providerId: 'local-sim', idempotencyKey: key(2), approver: 'owner' });
    assert.equal(ok.job.status, 'succeeded');
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM gen_jobs WHERE status = 'running'").get().n, 0);
    await assert.rejects(() => jobs.start({ prompt: '猫', image: null, providerId: 'nothing', idempotencyKey: key(3), approver: 'owner' }), (e) => e instanceof AppError && e.code === 'unknown_provider');
  } finally { await app.close(); }
});
