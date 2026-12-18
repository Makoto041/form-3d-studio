// 見積もりの期限切れ・掃除の後の受け取り直し。成立した承認つきの実行は、見積もりの行が期限切れで消えたあとも、
// 同じ冪等キー・同じ承認の再送（POST /api/gen/jobs → 200 replayed）と照合（GET /api/gen/jobs?idempotencyKey=&quoteId=）で、
// 記録されたジョブをそのまま受け取れる（生成を呼び直さず、模擬の帳簿・実の利用記録も増えない）。
// 再送・照合が gen_quotes の行の存在や期限を要求すると、応答を受け取れなかった画面が結果を取り戻せなくなる。
// 一方、期限切れの見積もりで「新しい」実行はできない（別の冪等キーは quote_expired / quote_invalid）。費用はすべて模擬。実 API・鍵・外部通信は無い。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, approve } from './helpers.js';
import { defineProvider } from '../shared/gen/providers.js';
import { toGlb } from '../shared/geometry/export.js';
import * as mockModule from '../server/gen/mock.js';
const { blobMesh } = mockModule;
// 模擬の有料方式の登録口（asSimulatedProvider）がある版では、偽物もその口を通す（無い版ではそのまま）。旗だけの有料の模擬方式を起動時に拒否する変更の前後どちらでも動くようにするため。
const asSimulated = mockModule.asSimulatedProvider ?? ((provider) => provider);

const SIM = { FORM_GEN_ULTRA: 'mock', FORM_GEN_QUOTE_TTL_SEC: '60' };
const PROMPT = '猫の置物';
const KEY = 'expiry-key-0001';
const count = (app, table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const snapshotReal = (app) => JSON.stringify({ usage: app.db.prepare('SELECT * FROM usage ORDER BY id').all().map((r) => ({ ...r })), status: app.budget.status() });
const q = (key, quoteId) => `?idempotencyKey=${encodeURIComponent(key)}&quoteId=${encodeURIComponent(quoteId)}`;

/** 模擬の有料方式の偽物（通信しない）。generate の呼ばれた回数を数える。 */
function fakeSim() {
  const provider = {
    calls: 0,
    descriptor: defineProvider({ id: 'fake-sim', tier: 'ultra', label: '有料（偽物）', output: 'mesh', accepts: { text: true, image: true }, paid: true, costUsd: 0.5, available: true, mock: true, sendsDataOut: false }),
    async generate() { provider.calls += 1; return { bytes: new Uint8Array(toGlb(blobMesh(3))), model: 'fake-1' }; },
  };
  return asSimulated(provider);
}

test('期限切れ・掃除の後も、同じ冪等キー・同じ承認の再送と照合は記録されたジョブを返す（呼び出し・帳簿・実の記録は増えない）', async () => {
  let at = new Date('2026-12-12T10:00:00.000Z');
  const sim = fakeSim();
  const app = await startTestApp({ env: SIM, genProviders: [sim], now: () => at });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const body = { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: KEY, approval: a.approval };
    const first = await app.call('POST', '/api/gen/jobs', body);
    assert.deepEqual([first.status, first.data.replayed, first.data.job.status], [201, false, 'succeeded']);
    assert.deepEqual([sim.calls, count(app, 'sim_usage'), count(app, 'gen_jobs')], [1, 1, 1]);
    const real = snapshotReal(app);

    // 時計を期限（60 秒）より十分先へ進め、別の見積もりの発行で期限切れの行を掃除させる
    at = new Date('2026-12-12T11:00:00.000Z');
    const other = await approve(app, { prompt: '犬の置物', providerId: 'fake-sim' });
    assert.equal(other.ok, true);
    assert.deepEqual(app.db.prepare('SELECT id FROM gen_quotes').all().map((r) => r.id), [other.quote.id], '期限切れの見積もりの行は消えている（使用済みでも消える）');

    // (a) 同じ冪等キー・同じ承認の再送
    const again = await app.call('POST', '/api/gen/jobs', body);
    assert.deepEqual([again.status, again.data.replayed, again.data.job.id, again.data.job.status], [200, true, first.data.job.id, 'succeeded']);
    assert.equal(again.data.error, undefined, 'quote_expired / quote_invalid にならない');
    assert.equal(again.data.asset.id, first.data.asset.id);

    // (b) 照合（読むだけ）
    for (let i = 0; i < 2; i += 1) {
      const found = await app.call('GET', `/api/gen/jobs${q(KEY, a.quote.id)}`);
      assert.equal(found.status, 200);
      assert.deepEqual(found.data.job, first.data.job, '最初の POST と同じジョブ');
    }

    assert.deepEqual([sim.calls, count(app, 'sim_usage'), count(app, 'gen_jobs')], [1, 1, 1], '再送・照合では呼ばない・増えない');
    assert.equal(app.simBudget.status().spentUsd, 0.5);
    assert.equal(snapshotReal(app), real, '実の利用記録・実の予算は変わらない');
  } finally { await app.close(); }
});

test('期限切れ・掃除の後でも、期限切れの見積もりで新しい実行はできない（別のキーは quote_invalid。呼び出し・帳簿は増えない）。別の見積もりでの同じキーは conflict', async () => {
  let at = new Date('2026-12-12T10:00:00.000Z');
  const sim = fakeSim();
  const app = await startTestApp({ env: SIM, genProviders: [sim], now: () => at });
  try {
    const used = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    const unused = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    assert.equal((await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: KEY, approval: used.approval })).status, 201);
    at = new Date('2026-12-12T11:00:00.000Z');
    await approve(app, { prompt: '犬の置物', providerId: 'fake-sim' }); // 掃除
    assert.equal(count(app, 'gen_quotes'), 1);

    // 掃除で行が消えた未使用の見積もり: 新しいキーでは使えない
    const gone = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: 'expiry-key-0002', approval: unused.approval });
    assert.deepEqual([gone.status, gone.data.error.code], [403, 'quote_invalid']);
    // 行が残っている期限切れの見積もり（掃除の前）も、期限切れとして断る
    at = new Date('2026-12-12T11:00:30.000Z');
    const fresh = await approve(app, { prompt: PROMPT, providerId: 'fake-sim' });
    at = new Date('2026-12-12T11:01:30.000Z'); // fresh の期限（11:01:30）ちょうど
    const expired = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: 'expiry-key-0003', approval: fresh.approval });
    assert.deepEqual([expired.status, expired.data.error.code], [403, 'quote_expired']);
    // 同じキーを別の見積もりで再送するのは誤り（期限切れ・掃除の後でも）
    const conflict = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'fake-sim', idempotencyKey: KEY, approval: unused.approval });
    assert.deepEqual([conflict.status, conflict.data.error.code], [409, 'idempotency_conflict']);
    assert.deepEqual([sim.calls, count(app, 'sim_usage'), count(app, 'gen_jobs')], [1, 1, 1]);
  } finally { await app.close(); }
});
