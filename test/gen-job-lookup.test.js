// 承認つきの実行の照合（GET /api/gen/jobs?idempotencyKey=&quoteId=）。読むだけで、成立後の応答の失敗（500・task_busy・task_timeout）のあとでも
// 記録された結果をそのまま返す（ジョブ・模擬の帳簿は 1 回分のまま）。費用はすべて模擬。実 API・鍵・外部通信は無い。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, approve } from './helpers.js';
import { AppError } from '../server/errors.js';
import { createGenApi } from '../server/gen/api.js';

const SIM = { FORM_GEN_ULTRA: 'mock' };
const PROMPT = '猫の置物';
const KEY = 'lookup-key-0001';
const count = (app, table) => app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const lookup = (app, query) => app.call('GET', `/api/gen/jobs${query}`);
const q = (key, quoteId) => `?idempotencyKey=${encodeURIComponent(key)}&quoteId=${encodeURIComponent(quoteId)}`;

test('照合の口の入力検証: 2 つを 1 つずつだけ。未知の名前・重複・欠落・形式違いは 400（何も書かない）', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'mock-ultra' });
    const id = a.quote.id;
    const bads = [
      '', `?idempotencyKey=${KEY}`, `?quoteId=${id}`, `${q(KEY, id)}&extra=1`, `${q(KEY, id)}&idempotencyKey=${KEY}`, `${q(KEY, id)}&quoteId=${id}`,
      q('short', id), q('a'.repeat(65), id), q('bad key!', id), q(KEY, 'qt_short'), q(KEY, `QT_${'a'.repeat(43)}`), q(KEY, ''), q('', id), `${q(KEY, id)}&recheck=1`,
    ];
    for (const query of bads) {
      const r = await lookup(app, query);
      assert.deepEqual([r.status, r.data.error.code], [400, 'invalid_request'], query);
    }
    assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage')], [0, 0]);
    // POST 以外の書き込みの口ではない（同じパスへの PUT は 404）
    assert.equal((await app.call('PUT', `/api/gen/jobs${q(KEY, id)}`, {})).status, 404);
  } finally { await app.close(); }
});

test('照合: 記録が無ければ 404 no_job（未知のキー・別の見積もり・無料のジョブのキー）。あれば POST と同じジョブを返し、読むだけ（帳簿・ジョブ・タスクは増えない）', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'mock-ultra' });
    const none = await lookup(app, q(KEY, a.quote.id));
    assert.deepEqual([none.status, none.data.error.code], [404, 'no_job'], '実行前');
    const post = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: KEY, approval: a.approval });
    assert.equal(post.status, 201);
    const tasksBefore = app.jobs.tasks.calls.length;
    const found = await lookup(app, q(KEY, a.quote.id));
    assert.equal(found.status, 200);
    assert.deepEqual(Object.keys(found.data), ['job']);
    assert.deepEqual(found.data.job, post.data.job, 'GET /jobs/:id と同じ形・同じ内容');
    assert.deepEqual([found.data.job.status, found.data.job.costUsd, found.data.job.mock], ['succeeded', 0.4, true]);
    assert.equal(app.jobs.tasks.calls.length, tasksBefore, '組み立て・検査をしない');
    // 別の見積もり・未知のキー・無料のジョブ（quote_id が無い）は、照合できない
    const b = await approve(app, { prompt: PROMPT, providerId: 'mock-ultra' });
    assert.equal((await lookup(app, q(KEY, b.quote.id))).data.error.code, 'no_job', '別の見積もり');
    assert.equal((await lookup(app, q('lookup-key-9999', a.quote.id))).data.error.code, 'no_job', '未知のキー');
    assert.equal((await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'mock-creative', idempotencyKey: 'free-key-0001' })).status, 201);
    assert.equal((await lookup(app, q('free-key-0001', a.quote.id))).data.error.code, 'no_job', '無料のジョブは承認の照合で返さない');
    assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage')], [2, 1], '照合では何も増えない');
  } finally { await app.close(); }
});

test('成立後の応答の失敗（500・task_busy・task_timeout）: POST は失敗を返すが、ジョブと模擬の帳簿は 1 回分。照合で結果を受け取れ、何度照合しても増えない', async () => {
  const cases = [
    ['500', () => new Error('応答の組み立てで想定外'), 500, 'internal'],
    ['task_busy', () => new AppError(503, 'task_busy', '処理が混み合っています。'), 503, 'task_busy'],
    ['task_timeout', () => new AppError(504, 'task_timeout', '処理が時間内に終わらなかったため、中止しました。'), 504, 'task_timeout'],
  ];
  for (const [label, error, status, code] of cases) {
    const app = await startTestApp({ env: SIM });
    try {
      const a = await approve(app, { prompt: PROMPT, providerId: 'mock-ultra' });
      app.jobs.view = async () => { throw error(); }; // start の成立後の再検査（応答の組み立て）だけが失敗する
      const post = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: KEY, approval: a.approval });
      assert.deepEqual([post.status, post.data.error.code], [status, code], label);
      assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage')], [1, 1], `${label}: 記録は 1 回分`);
      for (let i = 0; i < 2; i++) {
        const found = await lookup(app, q(KEY, a.quote.id));
        assert.deepEqual([found.status, found.data.job.status, found.data.job.costUsd], [200, 'succeeded', 0.4], label);
        assert.match(found.data.job.assetId, /^[0-9a-f-]{36}$/, label);
      }
      assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage')], [1, 1], `${label}: 照合のあとも 1 回分`);
      assert.equal(app.simBudget.status().spentUsd, 0.4, label);
    } finally { await app.close(); }
  }
});

test('ジョブを書く前の失敗（busy・承認の拒否）は、照合でも「無い」（no_job）。帳簿 0 行', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    const a = await approve(app, { prompt: PROMPT, providerId: 'mock-ultra' });
    app.jobs.running = true; // 前の生成が終わっていない（ジョブを書く前に 429 busy）
    const busy = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: KEY, approval: a.approval });
    app.jobs.running = false;
    assert.deepEqual([busy.status, busy.data.error.code], [429, 'busy']);
    assert.equal((await lookup(app, q(KEY, a.quote.id))).data.error.code, 'no_job');
    // 上限額の改変（quote_mismatch）も、書く前に断る
    const bad = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: 'lookup-key-0002', approval: { ...a.approval, maxUsd: 9 } });
    assert.equal(bad.data.error.code, 'quote_mismatch');
    assert.equal((await lookup(app, q('lookup-key-0002', a.quote.id))).data.error.code, 'no_job');
    assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage')], [0, 0]);
  } finally { await app.close(); }
});

test('別の主体: 別の主体が発行した見積もりでは実行も記録もされず、照合も no_job。照合の主体の形式違いは 400（ジョブの行は主体を持たないので、主体ごとの区別は認証を入れるとき）', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    const quote = app.jobs.quote({ prompt: PROMPT, providerId: 'mock-ultra', approver: 'someone' });
    const post = await app.call('POST', '/api/gen/jobs', { prompt: PROMPT, providerId: 'mock-ultra', idempotencyKey: KEY, approval: { quoteId: quote.id, providerId: 'mock-ultra', maxUsd: quote.maxUsd } });
    assert.deepEqual([post.status, post.data.error.code], [403, 'quote_mismatch']);
    assert.equal((await lookup(app, q(KEY, quote.id))).data.error.code, 'no_job');
    assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage')], [0, 0]);
    for (const approver of [null, '', 'Owner', 'x'.repeat(40), 42]) {
      assert.throws(() => app.jobs.findApproved({ idempotencyKey: KEY, quoteId: quote.id, approver }), (e) => e instanceof AppError && e.status === 400, String(approver));
    }
  } finally { await app.close(); }
});

test('照合の口: searchParams が渡されなくても落ちない（他の読み取りと同じく、欠落として 400 invalid_request）', async () => {
  const app = await startTestApp({ env: SIM });
  try {
    const api = createGenApi({ jobs: app.jobs });
    for (const searchParams of [undefined, null, new URLSearchParams()]) {
      await assert.rejects(() => api({ method: 'GET', pathname: '/api/gen/jobs', searchParams, readJson: async () => ({}) }), (error) => error instanceof AppError && error.status === 400 && error.code === 'invalid_request');
    }
    assert.deepEqual([count(app, 'gen_jobs'), count(app, 'sim_usage')], [0, 0]);
  } finally { await app.close(); }
});
