// 実行中のジョブへの照合（サーバー側）。生成の途中（ジョブの行は running・予約は書き込み済み）に、GET /api/gen/jobs?idempotencyKey=&quoteId= は
// 200 で status: 'running' のジョブを返す（404 no_job にしない。画面が「まだ処理中」と「実行されていない」を取り違えないため）。
// 照合は読むだけで、何度繰り返してもジョブ・実の利用記録・模擬の帳簿は増えず、生成は 1 回のまま。生成が終われば照合は succeeded を返す。
// 費用はすべて模擬。実 API・鍵・外部通信は無い。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, approve } from './helpers.js';
import { defineProvider } from '../shared/gen/providers.js';
import { toGlb } from '../shared/geometry/export.js';
import * as mockModule from '../server/gen/mock.js';
const { blobMesh } = mockModule;
// 模擬の有料方式の登録口（asSimulatedProvider）がある版では、偽物もその口を通す（無い版ではそのまま）。旗だけの有料の模擬方式を起動時に拒否する変更の前後どちらでも動くようにするため。
const asSimulated = mockModule.asSimulatedProvider ?? ((provider) => provider);

const PROMPT = '猫の置物';
const KEY = 'running-key-0001';
const count = (app, table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const q = (key, quoteId) => `?idempotencyKey=${encodeURIComponent(key)}&quoteId=${encodeURIComponent(quoteId)}`;
const snapshot = (app) => JSON.stringify({
  jobs: app.db.prepare('SELECT * FROM gen_jobs ORDER BY id').all().map((r) => ({ ...r })),
  usage: app.db.prepare('SELECT * FROM usage ORDER BY id').all().map((r) => ({ ...r })),
  sim: app.db.prepare('SELECT * FROM sim_usage ORDER BY id').all().map((r) => ({ ...r })),
});

// 生成が呼ばれないまま止まる退行で無限に待たないよう、待ちに上限をつける。
async function waitUntil(get, ms = 2000) {
  const end = Date.now() + ms;
  while (!get()) {
    if (Date.now() > end) assert.fail(`${ms}ms 以内に条件が満たされませんでした`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('生成の途中の照合は 200 の running（読むだけ。何度でも同じ・増えない・生成は 1 回）。生成が終われば同じ照合が succeeded を返す', async () => {
  let release = null;
  const sim = {
    calls: 0,
    descriptor: defineProvider({ id: 'fake-sim', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, mock: true, sendsDataOut: false }),
    generate() {
      sim.calls += 1;
      return new Promise((resolve) => { release = () => resolve({ bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-1' }); });
    },
  };
  const app = await startTestApp({ env: { FORM_GEN_ULTRA: 'mock' }, genProviders: [asSimulated(sim)] });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const posting = app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: KEY, approval: a.approval });
    await waitUntil(() => release);

    const before = snapshot(app);
    assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage'), count(app, 'usage')], [1, 1, 0], '実行中: ジョブと予約は 1 回分');
    const first = await app.call('GET', `/api/gen/jobs${q(KEY, a.quote.id)}`);
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.data), ['job']);
    assert.deepEqual([first.data.job.status, first.data.job.provider, first.data.job.assetId, first.data.job.finishedAt], ['running', 'fake-sim', null, null]);
    const second = await app.call('GET', `/api/gen/jobs${q(KEY, a.quote.id)}`);
    assert.deepEqual(second.data, first.data, '繰り返しても同じ');
    assert.equal(snapshot(app), before, '照合では何も書かない（ジョブ・実の記録・模擬の帳簿）');
    assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage'), count(app, 'usage'), sim.calls], [1, 1, 0, 1]);
    // 別の見積もりでの照合は、実行中でも「無い」
    const b = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.equal((await app.call('GET', `/api/gen/jobs${q(KEY, b.quote.id)}`)).data.error.code, 'no_job');

    release();
    const done = await posting;
    assert.deepEqual([done.status, done.data.job.status], [201, 'succeeded']);
    const after = await app.call('GET', `/api/gen/jobs${q(KEY, a.quote.id)}`);
    assert.equal(after.status, 200);
    assert.deepEqual(after.data.job, done.data.job);
    assert.equal(after.data.job.status, 'succeeded');
    assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage'), count(app, 'usage'), sim.calls], [1, 1, 0, 1]);
    assert.equal(app.simBudget.status().spentUsd, 0.5);
  } finally { await app.close(); }
});
