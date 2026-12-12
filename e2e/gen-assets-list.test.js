// 生成したメッシュの一覧（B-2）の通し確認: iPhone 相当の画面で、入口 → 一覧 → 行から開き直し。
// 一覧は読むだけ（GET /api/gen/assets）。開き直しは既存の流れ（preview → 「大きさ・加工」が ?recheck=1 で確かめる）に乗せる。
// 鍵・外部通信なし（サーバーは一時ポート・メモリ上の DB）。Chromium による模擬で、実機 Safari の確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];

let server;
let browser;
before(async () => {
  server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:' }, { log: () => {} });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

const json = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

async function openApp(viewport = null) {
  const context = await browser.newContext(viewport ? { ...iphone, viewport, screen: viewport } : iphone);
  const page = await context.newPage();
  const problems = [];
  const genRequests = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error' && !/status of (404|500)/.test(message.text())) problems.push(`console: ${message.text()}`); });
  page.on('request', (request) => {
    const { pathname, search } = new URL(request.url());
    if (pathname.startsWith('/api/gen/')) genRequests.push({ method: request.method(), pathname, search });
  });
  return { context, page, problems, genRequests };
}
async function gotoApp(page) {
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);
}
async function openList(page) {
  await page.locator('#open-collection').tap();
  await page.locator('#open-assets').tap();
  await page.waitForFunction(() => !document.querySelector('#assets-body .asset-loading'));
}
const make = async (n, prompt = '猫の置物') => (await (await fetch(`${server.url}/api/gen/jobs`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt, providerId: 'mock-creative', idempotencyKey: `e2e-list-${String(n).padStart(4, '0')}` }),
})).json()).job.assetId;
const row = (id, extra = {}) => ({ id, name: '猫の置物', color: '#c0c0c0', material: 'PLA', mock: true, tier: 'creative', provider: 'mock-creative', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', triangles: 120, sized: false, hasConfirmed: false, ...extra });
const NOT_ALLOWED = /保存|下書き|確定/;

test('1. 入口は作品一覧の末尾に 1 行。一覧が出て、行から開き直せる（再検査つきの GET は開いたときだけ。書き込みは確定の POST 以外に無い）', async () => {
  const id = await make(1);
  const { context, page, problems, genRequests } = await openApp();
  try {
    await gotoApp(page);
    await page.locator('#open-collection').tap();
    assert.equal(await page.locator('#open-assets').innerText(), '生成したメッシュ');
    assert.equal(await page.locator('#collection > :last-child').getAttribute('id'), 'open-assets', '作品一覧の末尾');
    await page.locator('#open-assets').tap();
    await page.waitForSelector('#assets .asset-row button.open');
    assert.deepEqual(genRequests.map((r) => `${r.method} ${r.pathname}${r.search}`), ['GET /api/gen/assets?limit=50']);
    const text = await page.locator('#assets').innerText();
    assert.match(text, /生成したメッシュ/);
    assert.match(text, /猫の置物/);
    assert.match(text, /模擬/);
    assert.match(text, /三角形/);
    assert.doesNotMatch(text, NOT_ALLOWED);
    await page.locator('#assets .asset-row button.open').first().tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    assert.equal(await page.evaluate(() => window.__form.state().genResult), true);
    assert.equal(await page.locator('#assets').evaluate((el) => el.open), false);
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
    const after = genRequests.slice(1).map((r) => `${r.method} ${r.pathname.replace(id, ':id')}${r.search}`);
    assert.deepEqual(after.filter((r) => !r.startsWith('POST')), ['GET /api/gen/assets/:id/preview', 'GET /api/gen/assets/:id?recheck=1']);
    assert.ok(after.every((r) => !r.startsWith('PUT') && !r.includes('model.')), '操作の PUT・書き出しはしない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('2. broken の行は「開けません」で押せない / more の注記 / サーバーの文字列は文字として描く', async () => {
  const id = await make(2);
  const broken = '11111111-1111-4111-8111-111111111111';
  const { context, page, problems, genRequests } = await openApp();
  try {
    await page.route('**/api/gen/assets?*', (route) => route.fulfill(json(200, { assets: [row(id, { name: '<img src=x onerror=alert(1)>' }), { id: broken, broken: true }], more: true })));
    await gotoApp(page);
    await openList(page);
    assert.equal(await page.locator('#assets .asset-row').count(), 2);
    assert.equal(await page.locator('#assets .asset-row button').count(), 1, '押せるのは壊れていない行だけ');
    assert.equal(await page.locator('#assets .asset-row.broken').innerText(), '開けません');
    assert.equal(await page.locator('#assets img').count(), 0, 'HTML として解釈しない');
    assert.match(await page.locator('#assets').innerText(), /<img src=x onerror=alert\(1\)>/);
    assert.match(await page.locator('.asset-more').innerText(), /さらに古いものがあります/);
    await page.locator('#assets .asset-row.broken').tap({ force: true });
    assert.equal(genRequests.filter((r) => r.pathname.includes(broken)).length, 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('3. 空の表示 / 読み込み失敗と再試行 / 形の違う応答は失敗として扱う', async () => {
  const { context, page, problems } = await openApp();
  try {
    let mode = 'empty';
    await page.route('**/api/gen/assets?*', (route) => {
      if (mode === 'empty') return route.fulfill(json(200, { assets: [], more: false }));
      if (mode === 'fail') return route.fulfill(json(500, { error: { code: 'x', message: 'boom' } }));
      if (mode === 'shape') return route.fulfill(json(200, { assets: [{ id: 'not-a-uuid', name: 'x' }], more: false }));
      return route.fulfill(json(200, { assets: [row('22222222-2222-4222-8222-222222222222')], more: false }));
    });
    await gotoApp(page);
    await openList(page);
    assert.match(await page.locator('#assets-body').innerText(), /まだありません/);
    for (const next of ['fail', 'shape']) {
      mode = next;
      await page.locator('#close-assets').tap();
      await page.locator('#open-assets').tap();
      await page.waitForSelector('#assets-retry');
      assert.match(await page.locator('#assets-body').innerText(), /読み込めませんでした/);
      assert.doesNotMatch(await page.locator('#assets').innerText(), NOT_ALLOWED);
    }
    mode = 'ok';
    await page.locator('#assets-retry').tap();
    await page.waitForSelector('#assets .asset-row button.open');
    assert.equal(await page.locator('#assets-retry').count(), 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('4. 開けなかったとき（preview が 404）は一覧に理由を出し、結果の画面には入らない', async () => {
  const id = '33333333-3333-4333-8333-333333333333';
  const { context, page, problems } = await openApp();
  try {
    await page.route('**/api/gen/assets?*', (route) => route.fulfill(json(200, { assets: [row(id)], more: false })));
    await page.route(new RegExp(`/api/gen/assets/${id}/preview`), (route) => route.fulfill(json(404, { error: { code: 'not_found', message: '見つかりません' } })));
    await gotoApp(page);
    await openList(page);
    await page.locator('#assets .asset-row button.open').tap();
    await page.waitForSelector('#assets-status:not([hidden])');
    assert.match(await page.locator('#assets-status').innerText(), /見つかりません/);
    assert.equal(await page.evaluate(() => window.__form.state().genResult), false);
    assert.equal(await page.locator('#assets').evaluate((el) => el.open), true);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('5. 320px 幅で横スクロールが出ない（長い名前・多い行でも）', async () => {
  const { context, page, problems } = await openApp({ width: 320, height: 568 });
  try {
    const rows = Array.from({ length: 12 }, (_, i) => row(`44444444-4444-4444-8444-${String(i).padStart(12, '0')}`, { name: `とても長い名前の生成したメッシュ${'あ'.repeat(60)}`, triangles: 1234567 }));
    await page.route('**/api/gen/assets?*', (route) => route.fulfill(json(200, { assets: [...rows, { id: '55555555-5555-4555-8555-555555555555', broken: true }], more: true })));
    await gotoApp(page);
    await page.locator('#open-collection').tap();
    const entry = await page.locator('#open-assets').evaluate((el) => ({ scroll: el.ownerDocument.getElementById('collection').scrollWidth, client: el.ownerDocument.getElementById('collection').clientWidth }));
    assert.ok(entry.scroll <= entry.client, '作品一覧でも横にはみ出さない');
    await page.locator('#open-assets').tap();
    await page.waitForSelector('#assets .asset-row');
    const m = await page.evaluate(() => { const d = document.getElementById('assets'); return { scroll: d.scrollWidth, client: d.clientWidth, doc: document.documentElement.scrollWidth, vw: innerWidth }; });
    assert.ok(m.scroll <= m.client && m.doc <= m.vw, JSON.stringify(m));
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
