// 3456c44 のレビュー再現の回帰: プリンター設定があとから変わると、サーバーは自分の版（v(N+1) がいまと同じ内容）でも 409 conflict を返す。
// 画面は、それを「いまと違います」「同じ内容の版ではありません」と断定してはならない（事実と逆になる）。実 DB・mock-creative・inlineTasks。鍵・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineTasks, startTestApp } from './helpers.js';
import { selfIntersections } from '../shared/mesh/intersect.js';
import { ApiError } from '../web/js/api-error.js';
import { restateVerifyResult, saveView, saveStanding } from '../web/js/mesh-works.js';

const PRINTER_B = { name: '別のプリンター B', build: [200, 200, 200] };
const PRINTER_C = { name: '別のプリンター C', build: [180, 180, 180] };

test('R7. v(N+1) が「いま」と同じ内容でも 409 になる（サーバーの事実）。そのとき画面の文は、違うと断定せず、確かめられなかったと言う', async () => {
  const app = await startTestApp({ tasks: inlineTasks({ selfIntersect: (m) => selfIntersections(m) }) });
  try {
    const id = (await app.call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'zz-foreign-0001' })).data.job.assetId;
    await app.call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'z', to: 90 }] });
    const token = (await app.call('GET', `/api/gen/assets/${id}`)).data.asset.version.token;
    const first = await app.call('POST', `/api/gen/assets/${id}/save`, { token, workId: null });
    assert.equal(first.status, 201);
    const workId = first.data.work.id;
    app.jobs.printer = PRINTER_B;
    const offer1 = (await app.call('POST', `/api/gen/assets/${id}/save`, { token, workId, baseSeq: 1 })).data.error.details.restate;
    app.jobs.printer = PRINTER_C; // その後、プリンター設定が変わり、別の端末がいまの内容で再保存した（v2 = いま）
    const offer2 = (await app.call('POST', `/api/gen/assets/${id}/save`, { token, workId, baseSeq: 1 })).data.error.details.restate;
    const w2 = await app.call('POST', `/api/gen/assets/${id}/save`, { token, workId, baseSeq: 1, restate: offer2.key });
    assert.equal(w2.status, 201);
    const v = await app.call('POST', `/api/gen/assets/${id}/save`, { token, workId, baseSeq: 1, restate: offer1.key });
    assert.deepEqual([v.status, v.data.error.code], [409, 'conflict'], '内容が同じ自分の版でも、設定が変わると 409（サーバーは理由を区別しない）');
    // 画面の判定（3 条件が揃う）と、欄・先頭行の文
    const mark = { workId, seq: 1, versionId: first.data.version.id, token, key: offer1.key, content: offer1.current, prev: offer1.saved };
    const r = restateVerifyResult(mark, { error: new ApiError('conflict', 'x', 409), assetId: id, reread: { work: { id: workId, seq: 2, headId: w2.data.version.id }, token, headId: w2.data.version.id } });
    assert.equal(r.kind, 'foreign');
    const sizing = { sized: true, exportable: true, blocking: [], dimensions: [100, 80, 60], confirmed: true };
    const ctx = { status: 'work', id: workId, name: 'x', seq: 2, token, versions: [] };
    const sv = saveView({ view: { version: { state: 'confirmed', token } }, sizing, work: ctx, differs: 'foreign' });
    for (const text of [r.text, sv.text]) assert.doesNotMatch(text, /違います|同じ内容の版ではありません|行われませんでした|保存済み/, text);
    assert.deepEqual(saveStanding({ sizing, work: ctx, token, differs: true, foreign: true }), { kind: 'foreign', seq: 2 });
  } finally { await app.close?.(); }
});
