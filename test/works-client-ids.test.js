// 保存の契約: クライアントが決める id（Issue #62 P2-1）。作品の id（id）と版の id（versionId）は任意。省略時は従来どおり。
// 既にある id は上書きせず 409 already_exists。サーバーとプレビュー版（local-backend）で同じ契約を確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createLocalBackend } from '../web/js/local-backend.js';
import { ApiError } from '../web/js/api-error.js';
import { startTestApp } from './helpers.js';
import { defaultSpec } from '../shared/spec.js';

const spec = (name) => ({ ...defaultSpec(), name });
const body = (name, extra = {}) => ({ spec: spec(name), source: 'manual', ...extra });

test('サーバー: id・versionId を指定して保存でき、読み直しで同じ id が見える。省略時は従来どおり', async () => {
  const app = await startTestApp();
  try {
    const id = randomUUID();
    const versionId = randomUUID();
    const created = await app.call('POST', '/api/works', body('A', { id, versionId }));
    assert.equal(created.status, 201);
    assert.equal(created.data.work.id, id);
    assert.equal(created.data.work.versions[0].id, versionId);
    const read = await app.call('GET', `/api/works/${id}`);
    assert.equal(read.data.work.versions[0].id, versionId);
    const v2 = randomUUID();
    const added = await app.call('POST', `/api/works/${id}/versions`, body('A2', { versionId: v2 }));
    assert.equal(added.status, 201);
    assert.deepEqual(added.data.work.versions.map((v) => v.id), [v2, versionId]);
    const plain = await app.call('POST', '/api/works', body('B'));
    assert.equal(plain.status, 201);
    assert.match(plain.data.work.id, /^[0-9a-f-]{36}$/);
  } finally { await app.close(); }
});

test('サーバー: id の形が不正（大文字・短い・文字列以外）、新規以外での id 指定は 400', async () => {
  const app = await startTestApp();
  try {
    for (const bad of [randomUUID().toUpperCase(), 'abc', 12, null, '0'.repeat(36)]) {
      assert.equal((await app.call('POST', '/api/works', body('X', { id: bad }))).status, 400, `id ${bad}`);
      assert.equal((await app.call('POST', '/api/works', body('X', { versionId: bad }))).status, 400, `versionId ${bad}`);
    }
    const ok = await app.call('POST', '/api/works', body('Y'));
    assert.equal((await app.call('POST', `/api/works/${ok.data.work.id}/versions`, body('Y', { id: randomUUID() }))).status, 400, '版の追加では id は受けない');
    assert.equal((await app.call('POST', `/api/works/${ok.data.work.id}/versions`, body('Y', { versionId: 'nope' }))).status, 400);
    assert.equal((await app.call('GET', '/api/works')).data.works.length, 1, '不正な要求は何も書かない');
  } finally { await app.close(); }
});

test('サーバー: 作品の id・版の id の衝突は 409 already_exists で、既存は変わらない。別の作品の版の id とも衝突する。同じ要求の送り直しも 409 で二重にならない', async () => {
  const app = await startTestApp();
  try {
    const id = randomUUID();
    const versionId = randomUUID();
    const first = await app.call('POST', '/api/works', body('A', { id, versionId }));
    assert.equal(first.status, 201);
    const before = JSON.stringify((await app.call('GET', `/api/works/${id}`)).data);
    // 同じ要求の送り直し
    const again = await app.call('POST', '/api/works', body('A', { id, versionId }));
    assert.equal(again.status, 409);
    assert.equal(again.data.error.code, 'already_exists');
    // 作品の id だけ衝突（別の内容でも上書きしない）
    assert.equal((await app.call('POST', '/api/works', body('Other', { id }))).status, 409);
    // 版の id だけ衝突（新規）
    assert.equal((await app.call('POST', '/api/works', body('Other', { versionId }))).status, 409);
    // 版の追加で、同じ作品・別の作品の版の id と衝突
    assert.equal((await app.call('POST', `/api/works/${id}/versions`, body('A', { versionId }))).status, 409);
    const other = await app.call('POST', '/api/works', body('C'));
    assert.equal((await app.call('POST', `/api/works/${other.data.work.id}/versions`, body('C2', { versionId }))).status, 409);
    assert.equal(JSON.stringify((await app.call('GET', `/api/works/${id}`)).data), before, '既存の作品は変わらない');
    assert.equal((await app.call('GET', `/api/works/${other.data.work.id}`)).data.work.versions.length, 1);
    assert.equal((await app.call('GET', '/api/works')).data.works.length, 2, '二重にならない');
  } finally { await app.close(); }
});

function fakeStorage() {
  const items = new Map();
  return { getItem: (k) => (items.has(k) ? items.get(k) : null), setItem: (k, v) => items.set(k, String(v)) };
}
const rejectsWith = (promise, code, status) => assert.rejects(promise, (e) => e instanceof ApiError && e.code === code && e.status === status);

test('プレビュー版: サーバーと同じ契約（id の指定・形の検証・409 already_exists・上書きしない）', async () => {
  const backend = createLocalBackend({ storage: fakeStorage() });
  const id = randomUUID();
  const versionId = randomUUID();
  const created = await backend.createWork(body('A', { id, versionId }));
  assert.equal(created.work.id, id);
  assert.equal(created.work.versions[0].id, versionId);
  await rejectsWith(backend.createWork(body('A', { id, versionId })), 'already_exists', 409);
  await rejectsWith(backend.createWork(body('B', { id })), 'already_exists', 409);
  await rejectsWith(backend.createWork(body('B', { versionId })), 'already_exists', 409);
  await rejectsWith(backend.createWork(body('B', { id: 'nope' })), 'invalid_request', 400);
  await rejectsWith(backend.addVersion(id, body('A', { versionId })), 'already_exists', 409);
  await rejectsWith(backend.addVersion(id, body('A', { id: randomUUID() })), 'invalid_request', 400);
  const v2 = randomUUID();
  const added = await backend.addVersion(id, body('A2', { versionId: v2 }));
  assert.deepEqual(added.work.versions.map((v) => v.id), [v2, versionId]);
  assert.equal((await backend.listWorks()).works.length, 1);
});
