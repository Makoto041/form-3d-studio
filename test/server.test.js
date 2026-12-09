import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { defaultSpec } from '../shared/spec.js';

test('API: health はプロバイダー・予算・造形範囲を返し、秘密情報を含まない', async () => {
  const app = await startTestApp({ env: { ANTHROPIC_API_KEY: 'sk-ant-test-should-never-appear' } });
  try {
    const { status, data, headers } = await app.call('GET', '/api/health');
    assert.equal(status, 200);
    assert.equal(data.provider.name, 'mock');
    assert.equal(data.provider.billable, false);
    assert.equal(data.budget.monthlyBudgetUsd, 20);
    assert.deepEqual(data.printer.build, [256, 256, 260]);
    assert.ok(!JSON.stringify(data).includes('sk-ant'));
    assert.equal(headers.get('cache-control'), 'no-store');
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
  } finally { await app.close(); }
});

test('API: 指示 → モック生成 → 修正 → 保存 → 版の追加 → 一覧 → STL/GLB 出力 → 削除', async () => {
  const app = await startTestApp();
  try {
    const first = await app.call('POST', '/api/generate', { prompt: '直径15cmの鉢が入る鉢カバー、色はセージ' });
    assert.equal(first.status, 200);
    assert.equal(first.data.provider, 'mock');
    assert.equal(first.data.changed, true);
    assert.equal(first.data.spec.params.diameter, 165);
    assert.equal(first.data.usage.costUsd, 0);

    const second = await app.call('POST', '/api/generate', { prompt: '高さを20mm高く', spec: first.data.spec });
    assert.equal(second.data.spec.params.height, 210);
    const same = await app.call('POST', '/api/generate', { prompt: 'こんにちは', spec: second.data.spec });
    assert.equal(same.data.changed, false);

    const created = await app.call('POST', '/api/works', { spec: first.data.spec, source: 'ai', prompt: '直径15cmの鉢が入る鉢カバー', reply: first.data.reply });
    assert.equal(created.status, 201);
    const id = created.data.work.id;
    assert.equal(created.data.work.versions.length, 1);
    assert.equal(created.data.work.versions[0].seq, 1);

    const renamed = { ...second.data.spec, name: 'リビングの鉢カバー' };
    const added = await app.call('POST', `/api/works/${id}/versions`, { spec: renamed, source: 'manual' });
    assert.equal(added.status, 201);
    assert.deepEqual(added.data.work.versions.map((v) => v.seq), [2, 1]);
    assert.equal(added.data.work.name, 'リビングの鉢カバー');
    assert.equal(added.data.work.versions[1].prompt, '直径15cmの鉢が入る鉢カバー');

    const list = await app.call('GET', '/api/works');
    assert.equal(list.data.works.length, 1);
    assert.deepEqual({ name: list.data.works[0].name, type: list.data.works[0].type, versionCount: list.data.works[0].versionCount }, { name: 'リビングの鉢カバー', type: 'planter', versionCount: 2 });

    const stl = await app.call('GET', `/api/works/${id}/model.stl`);
    assert.equal(stl.status, 200);
    assert.equal(stl.data.length, 84 + 50 * stl.data.readUInt32LE(80));
    assert.match(stl.headers.get('content-disposition'), /filename\*=UTF-8''.*-v2\.stl/);
    const old = await app.call('GET', `/api/works/${id}/model.glb?version=${created.data.work.versions[0].id}`);
    assert.equal(old.status, 200);
    assert.equal(old.data.readUInt32LE(0), 0x46546c67);
    assert.equal((await app.call('GET', `/api/works/${id}/model.stl?version=nope`)).status, 400);
    assert.equal((await app.call('GET', `/api/works/${id}/model.stl?version=00000000-0000-0000-0000-000000000000`)).status, 404);

    assert.equal((await app.call('DELETE', `/api/works/${id}`)).status, 200);
    assert.equal((await app.call('GET', `/api/works/${id}`)).status, 404);
    assert.equal((await app.call('DELETE', `/api/works/${id}`)).status, 404);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM versions').get().n, 0); // 版も連鎖して消える
  } finally { await app.close(); }
});

test('API: 入力検証（不正な JSON・Content-Type・未知の項目・不正な設計・大きすぎる本文）', async () => {
  const app = await startTestApp();
  try {
    const spec = defaultSpec('planter');
    const cases = [
      [await app.call('POST', '/api/generate', '{broken'), 400, 'invalid_json'],
      [await app.call('POST', '/api/generate', '[1]'), 400, 'invalid_json'],
      [await app.call('POST', '/api/generate', '{}', { 'Content-Type': 'text/plain' }), 415, 'unsupported_media_type'],
      [await app.call('POST', '/api/generate', {}), 400, 'invalid_request'],
      [await app.call('POST', '/api/generate', { prompt: '   ' }), 400, 'invalid_request'],
      [await app.call('POST', '/api/generate', { prompt: 'x'.repeat(501) }), 400, 'invalid_request'],
      [await app.call('POST', '/api/generate', { prompt: 'a', code: 'process.exit()' }), 400, 'invalid_request'],
      [await app.call('POST', '/api/generate', { prompt: 'a', spec: { ...spec, params: { ...spec.params, diameter: 9999 } } }), 400, 'invalid_spec'],
      [await app.call('POST', '/api/works', { spec, source: 'robot' }), 400, 'invalid_request'],
      [await app.call('POST', '/api/works', { spec: { ...spec, extra: true }, source: 'manual' }), 400, 'invalid_spec'],
      [await app.call('POST', '/api/works', { spec, source: 'manual', prompt: 'x'.repeat(501) }), 400, 'invalid_request'],
      [await app.call('POST', '/api/works', { spec, source: 'manual', padding: 'x'.repeat(70000) }), 413, 'payload_too_large'],
      [await app.call('POST', '/api/works/not-a-uuid/versions', { spec, source: 'manual' }), 404, 'not_found'],
      [await app.call('POST', '/api/works/00000000-0000-0000-0000-000000000000/versions', { spec, source: 'manual' }), 404, 'not_found'],
      [await app.call('GET', '/api/unknown'), 404, 'not_found'],
    ];
    for (const [response, status, code] of cases) {
      assert.equal(response.status, status, JSON.stringify(response.data));
      assert.equal(response.data.error.code, code);
      assert.equal(typeof response.data.error.message, 'string');
    }
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM works').get().n, 0);
  } finally { await app.close(); }
});

test('API: 他サイトからの書き込みと、許可していない Host を拒否する', async () => {
  const app = await startTestApp();
  try {
    const body = { prompt: '鉢カバー' };
    assert.equal((await app.call('POST', '/api/generate', body, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await app.call('POST', '/api/generate', body, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await app.call('POST', '/api/generate', body, { Origin: app.base, 'Sec-Fetch-Site': 'same-origin' })).status, 200);
    assert.equal((await app.raw('/api/health', { Host: 'evil.example' })).status, 421);
    assert.equal((await app.raw('/', { Host: 'evil.example:8787' })).status, 421);
    assert.equal((await app.raw('/api/health', { Host: `localhost:${app.port}` })).status, 200);
  } finally { await app.close(); }
  const tailnet = await startTestApp({ env: { FORM_ALLOWED_HOSTS: 'studio.example.ts.net' } });
  try {
    assert.equal((await tailnet.raw('/api/health', { Host: 'studio.example.ts.net' })).status, 200);
    assert.equal((await tailnet.raw('/api/health', { Host: 'other.example.ts.net' })).status, 421);
    // 中継プロキシが Host を書き換えても、許可済みホスト名からの書き込みは通す
    const viaProxy = { Origin: 'https://studio.example.ts.net', 'Sec-Fetch-Site': 'same-origin' };
    assert.equal((await tailnet.call('POST', '/api/generate', { prompt: '鉢カバー' }, viaProxy)).status, 200);
    assert.equal((await tailnet.call('POST', '/api/generate', { prompt: '鉢カバー' }, { Origin: 'https://evil.example.ts.net' })).status, 403);
  } finally { await tailnet.close(); }
});

test('静的配信: アプリ本体と共有モジュールだけを配信し、サーバーコードや隠しファイルは出さない', async () => {
  const app = await startTestApp();
  try {
    const index = await app.raw('/');
    assert.equal(index.status, 200);
    assert.match(index.headers['content-type'], /text\/html/);
    assert.match(index.headers['content-security-policy'], /default-src 'self'/);
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(index.body), 'インラインスクリプトを含まない');
    assert.ok(!/\sstyle=/.test(index.body), 'インラインスタイルを含まない');
    for (const path of ['/styles.css', '/js/main.js', '/shared/spec.js', '/shared/shapes/planter.js', '/manifest.webmanifest', '/icons/icon-192.png']) {
      assert.equal((await app.raw(path)).status, 200, path);
    }
    for (const path of ['/server/app.js', '/shared/../server/app.js', '/shared/%2e%2e/server/app.js', '/..%2fpackage.json', '/%2e%2e/package.json',
      '/package.json', '/.env', '/shared/.git/config', '/js/../../CLAUDE.md', '/shared/%00', '/%E0%A4%A']) {
      const response = await app.raw(path);
      assert.ok([400, 404].includes(response.status), `${path} -> ${response.status}`);
      assert.ok(!response.body.includes('createApp'), path);
    }
    assert.equal((await app.call('POST', '/')).status, 405);
  } finally { await app.close(); }
});

test('Service Worker: 配信ファイルを事前キャッシュし、API はキャッシュしない', async () => {
  const app = await startTestApp();
  try {
    const sw = await app.raw('/sw.js');
    assert.equal(sw.status, 200);
    assert.match(sw.headers['content-type'], /javascript/);
    const assets = JSON.parse(/const ASSETS = (\[.*?\]);/.exec(sw.body)[1]);
    assert.ok(assets.includes('/') && assets.includes('/js/main.js') && assets.includes('/shared/interpret.js'));
    assert.ok(!assets.some((url) => url.startsWith('/api/') || url.includes('server')));
    for (const url of assets) assert.equal((await app.raw(url)).status, 200, url);
    assert.match(sw.body, /pathname\.startsWith\('\/api\/'\)\) return;/);
  } finally { await app.close(); }
});

test('ログ: API のメソッド・パス・結果だけを記録し、指示文や本文を残さない', async () => {
  const app = await startTestApp();
  try {
    await app.call('POST', '/api/generate', { prompt: '秘密の指示文' });
    const text = JSON.stringify(app.logs);
    assert.ok(text.includes('/api/generate'));
    assert.ok(!text.includes('秘密の指示文'));
  } finally { await app.close(); }
});

test('DB: 今の形式で読めない設計（古い版）が 1 件あっても、作品の一覧は返り、その作品の kind は null', async () => {
  const { openDb, WorkStore } = await import('../server/db.js');
  const db = openDb(':memory:');
  const works = new WorkStore(db);
  const good = works.create({ spec: defaultSpec('planter'), source: 'manual' });
  const bad = works.create({ spec: defaultSpec('planter'), source: 'manual' });
  const goodId = good.id ?? good.work?.id;
  const badId = bad.id ?? bad.work?.id;
  db.prepare('UPDATE versions SET spec_json = ? WHERE work_id = ?').run(JSON.stringify({ version: 2, parts: [{ id: 'body' }] }), badId);
  const list = works.list();
  assert.equal(list.length, 2);
  assert.equal(list.find((w) => w.id === badId).kind, null);
  assert.equal(typeof list.find((w) => w.id === goodId).kind, 'string');
});
