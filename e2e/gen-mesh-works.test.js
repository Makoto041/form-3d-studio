// 作品一覧の「メッシュ」の節（C-2b）の通し確認: iPhone 相当の画面で、節の表示 → 行から開く（読むだけ）。
// 作品の用意は API（jobs → PUT 大きさ → GET → save）。画面からの保存の入口はまだ無い。鍵・外部通信なし（一時ポート・メモリ上の DB）。Chromium による模擬で、実機 Safari の確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';
import { defaultSpec } from '../shared/spec.js';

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
const post = async (path, body) => (await fetch(`${server.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
const FORBIDDEN = /確定|下書き|token/i;

/** 実際の作品を 1 つ用意する（jobs → PUT scale → GET → save）。一度だけ作る。 */
let prepared = null;
async function prepare() {
  if (prepared) return prepared;
  const assetId = (await post('/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'e2e-meshworks-0001' })).job.assetId;
  const put = await fetch(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'z', to: 100 }] }) });
  assert.equal(put.status, 200);
  const token = (await (await fetch(`${server.url}/api/gen/assets/${assetId}`)).json()).asset.version.token;
  const saved = await post(`/api/gen/assets/${assetId}/save`, { token, workId: null });
  assert.ok(saved.workId ?? saved.version, JSON.stringify(saved).slice(0, 200));
  const workId = (await (await fetch(`${server.url}/api/gen/mesh-works?limit=50`)).json()).works[0].id;
  const design = await post('/api/works', { spec: defaultSpec(), source: 'manual', prompt: null, reply: null });
  assert.ok(design.work?.id, JSON.stringify(design).slice(0, 200));
  prepared = { assetId, workId };
  return prepared;
}

async function openApp(viewport = null) {
  const context = await browser.newContext(viewport ? { ...iphone, viewport, screen: viewport } : iphone);
  const page = await context.newPage();
  const problems = [];
  const requests = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error' && !/status of (404|500)/.test(message.text())) problems.push(`console: ${message.text()}`); });
  page.on('request', (request) => {
    const { pathname, search } = new URL(request.url());
    if (pathname.startsWith('/api/') && request.method() !== 'GET' || pathname.startsWith('/api/gen/') || pathname === '/api/works') requests.push(`${request.method()} ${pathname}${search}`);
  });
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { context, page, problems, requests };
}
const openCollection = async (page) => {
  await page.locator('#open-collection').tap();
  await page.waitForFunction(() => !document.querySelector('#work-list > p') && !!document.querySelector('#work-list > *'));
};
const meshRow = (extra = {}, head = {}) => ({
  id: '11111111-1111-4111-8111-111111111111', name: '猫の置物', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T10:30:00.000Z', versionCount: 3,
  head: { id: '12121212-1111-4111-8111-111111111111', seq: 3, savedAt: '2026-12-02T10:30:00.000Z', assetId: '22222222-2222-4222-8222-222222222222', token: 'a'.repeat(64), color: '#c0c0c0', material: 'PLA', mock: true, tier: 'creative', provider: 'mock-creative', dimensions: [100, 80, 60], level: 'ok', ...head },
  ...extra,
});
const listRoute = (page, handler) => page.route('**/api/gen/mesh-works?*', handler);

test('1. 作品一覧に「メッシュ」の節が 1 行で出る（設計の作品の番号・件数は不変）。末尾は #open-assets のまま。行から開くと、要求は作品の GET・?recheck=1・preview・?recheck=1 だけ', async () => {
  const { assetId, workId } = await prepare();
  const { context, page, problems, requests } = await openApp();
  try {
    await openCollection(page);
    await page.waitForSelector('#mesh-work-list .mesh-row');
    assert.equal(await page.locator('#collection-count').innerText(), '1 点', '件数は設計の作品の数のまま');
    assert.equal(await page.locator('#work-list .work').count(), 1);
    assert.match(await page.locator('#work-list .work .label').innerText(), /^no\. 001/i);
    assert.equal(await page.locator('#mesh-work-list .mesh-row').count(), 1);
    const text = await page.locator('#mesh-work-list .mesh-row').innerText();
    assert.match(text, /^模擬\n/i);
    assert.doesNotMatch(text, /メッシュ ・/, '小見出しは「模擬」だけ（見出し Mesh と重ねない）');
    assert.match(text, /猫の置物/);
    assert.match(text, /最新 v1 ・ [\d.]+ × [\d.]+ × [\d.]+ mm ・ /);
    assert.doesNotMatch(text, /no\.\s*\d/i, '番号は付けない');
    assert.equal(await page.locator('#mesh-work-list .mesh-row button').count(), 1, '押せるのは行の 1 つだけ（削除の操作は置かない）');
    assert.equal(await page.locator('#mesh-work-list .mesh-row img').count(), 0, '小さな絵は描かない');
    assert.equal(await page.locator('#mesh-work-list .mesh-frame svg').count(), 1);
    assert.equal(await page.locator('#collection > :last-child').getAttribute('id'), 'open-assets');
    const order = await page.evaluate(() => [...document.querySelectorAll('#collection > *')].map((el) => el.id).filter(Boolean));
    assert.ok(order.indexOf('work-list') < order.indexOf('mesh-work-list') && order.indexOf('mesh-work-list') < order.indexOf('sample-list') && order.indexOf('sample-list') < order.indexOf('open-assets'), order.join(','));
    assert.doesNotMatch(await page.locator('#collection').innerText(), FORBIDDEN);

    requests.length = 0;
    await page.locator('#mesh-work-list .mesh-row button.open').tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    assert.equal(await page.evaluate(() => window.__form.state().genResult), true);
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
    assert.match(await page.locator('#gen-subtitle .sub-long').textContent(), /作品: 猫の置物 ・ v1/);
    assert.deepEqual(requests.map((r) => r.replace(workId, ':work').replace(assetId, ':id')), ['GET /api/gen/mesh-works/:work', 'GET /api/gen/assets/:id?recheck=1', 'GET /api/gen/assets/:id/preview', 'GET /api/gen/assets/:id?recheck=1'], 'PUT・POST・書き出しは 1 つも送らない');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), FORBIDDEN);
    assert.equal(await page.locator('#ops-work').innerText(), '猫の置物 ・ v1', '開いた形が作品の最新の版と同じなら、名前と版');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('2. メッシュの一覧が 500 でも設計の作品は出る。失敗は節の中だけに出て、再試行で節が出る', async () => {
  await prepare();
  const { context, page, problems } = await openApp();
  try {
    let fail = true;
    await listRoute(page, (route) => (fail ? route.fulfill(json(500, { error: { code: 'x', message: 'boom' } })) : route.continue()));
    await openCollection(page);
    await page.waitForSelector('#mesh-works-retry');
    assert.equal(await page.locator('#work-list .work').count(), 1, '設計の作品は出る');
    assert.equal(await page.locator('#collection-count').innerText(), '1 点');
    assert.match(await page.locator('#mesh-work-list').innerText(), /メッシュの作品を読み込めませんでした。[\s\S]*もう一度読み込む/);
    assert.equal(await page.locator('#mesh-work-list .mesh-row').count(), 0);
    fail = false;
    await page.locator('#mesh-works-retry').tap();
    await page.waitForSelector('#mesh-work-list .mesh-row');
    assert.equal(await page.locator('#mesh-works-retry').count(), 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('3. 設計の作品の一覧が失敗しても、メッシュの節は出る / 設計が 0 件でメッシュがあるときの空の文 / メッシュが 0 件なら節が無い', async () => {
  const { context, page, problems } = await openApp();
  try {
    let mode = 'fail';
    await page.route('**/api/works', (route) => (mode === 'fail' ? route.fulfill(json(500, { error: { code: 'x', message: 'boom' } })) : route.fulfill(json(200, { works: [] }))));
    await listRoute(page, (route) => route.fulfill(json(200, { works: mode === 'zero' ? [] : [meshRow()], more: false })));
    await page.locator('#open-collection').tap();
    await page.waitForSelector('#mesh-work-list .mesh-row');
    assert.match(await page.locator('#work-list').innerText(), /boom/, '設計の側の失敗は設計の側に出る');
    mode = 'empty';
    await page.locator('#close-collection').tap();
    await page.locator('#open-collection').tap();
    await page.waitForSelector('#mesh-work-list .mesh-row');
    await page.waitForFunction(() => /設計した作品はまだありません。/.test(document.getElementById('work-list').innerText));
    assert.equal(await page.locator('#collection-count').innerText(), '', '件数は設計の作品の数のまま');
    mode = 'zero';
    await page.locator('#close-collection').tap();
    await page.locator('#open-collection').tap();
    await page.waitForSelector('#work-list .empty-state');
    await page.waitForFunction(() => !document.getElementById('mesh-work-list').querySelector('.mesh-row'));
    assert.match(await page.locator('#work-list').innerText(), /保存した作品はまだありません。/);
    assert.equal(await page.locator('#mesh-work-list').isVisible(), false, '0 件なら節ごと隠す');
    assert.equal(await page.locator('#mesh-works-label').isVisible(), false);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('4. 壊れた行・模擬でない行は押せない / 名前は文字として描く / 件数の行（応答の形が違えば失敗として扱う）', async () => {
  const { context, page, problems, requests } = await openApp();
  try {
    const xss = '<img src=x onerror=alert(1)>';
    const broken = '33333333-3333-4333-8333-333333333333';
    await listRoute(page, (route) => route.fulfill(json(200, { works: [
      meshRow({ name: xss }), { id: broken, broken: true }, meshRow({ id: '44444444-4444-4444-8444-444444444444', name: '実の形' }, { mock: false }), meshRow({ id: '55555555-5555-4555-8555-555555555555', name: 42 }),
    ], more: false })));
    await openCollection(page);
    await page.waitForSelector('#mesh-work-list .mesh-row');
    assert.equal(await page.locator('#mesh-work-list .mesh-row').count(), 4);
    assert.equal(await page.locator('#mesh-work-list .mesh-row button').count(), 1, '押せるのは、壊れていない模擬の行だけ');
    assert.equal(await page.locator('#mesh-work-list img').count(), 0, 'HTML として解釈しない');
    assert.match(await page.locator('#mesh-work-list').innerText(), /<img src=x onerror=alert\(1\)>/);
    const rows = page.locator('#mesh-work-list .mesh-row.broken');
    assert.equal(await rows.count(), 3);
    assert.match(await rows.nth(0).innerText(), /読み込めない項目/);
    assert.match(await rows.nth(1).innerText(), /実の形[\s\S]*表示できない形式です/);
    assert.doesNotMatch(await rows.nth(1).innerText(), /模擬/, '模擬でない行に「模擬」は出さない');
    assert.match(await rows.nth(2).innerText(), /読み込めない項目/, 'name が文字列でない行は broken');
    requests.length = 0;
    for (let i = 0; i < 3; i += 1) await rows.nth(i).tap({ force: true });
    assert.deepEqual(requests, [], '押しても何も要求しない');
    assert.equal(await page.evaluate(() => window.__form.state().genResult), false);
    await page.unroute('**/api/gen/mesh-works?*');
    await listRoute(page, (route) => route.fulfill(json(200, { works: {}, more: false })));
    await page.locator('#close-collection').tap();
    await page.locator('#open-collection').tap();
    await page.waitForSelector('#mesh-works-retry');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('5. 開いている間は行に「開いています…」と aria-busy、ほかの行は押せない。開けなければ理由が出て、一覧は開いたまま', async () => {
  const { assetId, workId } = await prepare();
  const { context, page, problems, requests } = await openApp();
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const other = meshRow({ id: '66666666-6666-4666-8666-666666666666', name: '別の形' });
    await listRoute(page, (route) => route.fulfill(json(200, { works: [meshRow({ id: workId }, { assetId }), other], more: false })));
    await page.route(new RegExp(`/api/gen/mesh-works/${workId}$`), async (route) => { await gate; await route.fulfill(json(404, { error: { code: 'not_found', message: 'SERVER-TEXT' } })); });
    await openCollection(page);
    await page.waitForSelector('#mesh-work-list .mesh-row');
    requests.length = 0;
    await page.locator('#mesh-work-list .mesh-row button.open').first().tap();
    await page.waitForSelector('#mesh-work-list .mesh-row[aria-busy=true]');
    assert.match(await page.locator('#mesh-work-list .mesh-row[aria-busy=true]').innerText(), /開いています…/);
    assert.equal(await page.locator('#mesh-work-list button.open:disabled').count(), 1);
    release();
    await page.waitForSelector('#mesh-works-status:not([hidden])');
    assert.equal(await page.locator('#mesh-works-status').innerText(), '「猫の置物」を開けませんでした。作品が見つかりません。', '作品名つき・サーバーの文は出さない');
    assert.equal(await page.locator('#mesh-work-list button.open:disabled').count(), 0);
    assert.equal(await page.locator('#mesh-work-list [aria-busy]').count(), 0);
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), true);
    assert.equal(await page.evaluate(() => window.__form.state().genResult), false);
    assert.ok(requests.every((r) => r.startsWith('GET ')), requests.join());
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('6. 320×568 で横スクロールが出ない（長い名前・多い行でも）。押せる要素は 44px 以上', async () => {
  await prepare();
  const { context, page, problems } = await openApp({ width: 320, height: 568 });
  try {
    const rows = Array.from({ length: 12 }, (_, i) => meshRow({ id: `77777777-7777-4777-8777-${String(i).padStart(12, '0')}`, name: `とても長い名前のメッシュ${'あ'.repeat(60)}` }, { dimensions: [1234.5, 2345.6, 3456.7] }));
    await listRoute(page, (route) => route.fulfill(json(200, { works: [...rows, { id: '88888888-8888-4888-8888-888888888888', broken: true }, meshRow({ id: '99999999-9999-4999-8999-999999999999' }, { mock: false })], more: true })));
    await openCollection(page);
    await page.waitForSelector('#mesh-work-list .mesh-row');
    const m = await page.evaluate(() => {
      const d = document.getElementById('collection');
      const boxes = [...document.querySelectorAll('#mesh-work-list .mesh-row')].map((el) => el.getBoundingClientRect().height);
      const buttons = [...document.querySelectorAll('#mesh-work-list button')].map((el) => el.getBoundingClientRect().height);
      return { scroll: d.scrollWidth, client: d.clientWidth, doc: document.documentElement.scrollWidth, vw: innerWidth, minRow: Math.min(...boxes), minButton: Math.min(...buttons) };
    });
    assert.ok(m.scroll <= m.client && m.doc <= m.vw, JSON.stringify(m));
    assert.ok(m.minButton >= 44 && m.minRow >= 44, JSON.stringify(m));
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('7. 資産の一覧の注記は、作品一覧の「Mesh」を指す（利用者に保存の画面があるかのようには言わない）', async () => {
  await prepare();
  const { context, page, problems } = await openApp();
  try {
    await page.locator('#open-collection').tap();
    await page.locator('#open-assets').tap();
    await page.waitForSelector('#assets .asset-note');
    assert.equal(await page.locator('#assets .asset-note').innerText(), '生成した模擬の形をすべて並べます。作品に入っているものは、作品一覧の「Mesh」にも並びます。');
    assert.ok(await page.locator('#assets .asset-note').evaluate((el) => parseFloat(getComputedStyle(el).marginBottom) >= 12), '注記が罫線に接しない');
    assert.doesNotMatch(await page.locator('#assets').innerText(), FORBIDDEN);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('8. 資産が作品の最新の版と違う形（保存していない加工）のとき、版の番号だけを出さず、副題とパネルの上部に注意が出る。読むだけ（PUT・POST なし）。320×568 でも見える', async () => {
  const assetId = (await post('/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'e2e-meshworks-0002' })).job.assetId;
  const put = (z) => fetch(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'z', to: z }] }) });
  assert.equal((await put(100)).status, 200);
  const token = (await (await fetch(`${server.url}/api/gen/assets/${assetId}`)).json()).asset.version.token;
  await post(`/api/gen/assets/${assetId}/save`, { token, workId: null });
  const workId = (await (await fetch(`${server.url}/api/gen/mesh-works?limit=50&asset=${assetId}`)).json()).works[0].id;
  assert.equal((await put(180)).status, 200, '保存しないまま、資産の形だけ変える');
  for (const viewport of [null, { width: 320, height: 568 }]) {
    const { context, page, problems, requests } = await openApp(viewport);
    try {
      await listRoute(page, (route) => route.fulfill(json(200, { works: [meshRow({ id: workId, name: '猫の置物' }, { assetId, token })], more: false })));
      await openCollection(page);
      await page.waitForSelector('#mesh-work-list .mesh-row');
      requests.length = 0;
      await page.locator('#mesh-work-list .mesh-row button.open').tap();
      await page.waitForSelector('#mesh-ops[data-state=ready]');
      const note = 'v1 のあとに、作品に入っていない変更があります。';
      const panel = await page.locator('#ops-work').innerText();
      assert.match(panel, /猫の置物/);
      assert.ok(panel.includes(note), panel);
      assert.doesNotMatch(panel, /猫の置物 ・ v1/, '版の番号だけを出さない');
      const sub = await page.locator('#gen-subtitle').evaluate((el) => [...el.children].map((c) => c.textContent));
      for (const text of sub) { assert.ok(text.includes(note), text); assert.notEqual(text, '作品: 猫の置物 ・ v1'); }
      const box = await page.locator('#ops-work').evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, vh: innerHeight, w: el.scrollWidth, cw: el.clientWidth }; });
      assert.ok(box.top >= 0 && box.bottom <= box.vh && box.w <= box.cw, JSON.stringify(box));
      assert.match(await page.locator('#ops-size').innerText(), /180/, '開いた形はいまの資産の形（自動では戻さない）');
      await page.locator('#ops-export-box').scrollIntoViewIfNeeded();
      assert.equal(await page.locator('#ops-work').isVisible(), true, '書き出しの欄を見ている間も注意が見える');
      assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), FORBIDDEN);
      const sent = requests.map((r) => r.replace(workId, ':work').replace(assetId, ':id'));
      assert.deepEqual(sent, ['GET /api/gen/mesh-works/:work', 'GET /api/gen/assets/:id?recheck=1', 'GET /api/gen/assets/:id/preview', 'GET /api/gen/assets/:id?recheck=1'], 'PUT・POST は送らない');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  }
});

test('9. more の注記 / 一覧は list（名前が読み上げの先頭）/ 「もう一度読み込む」のあとのフォーカス', async () => {
  await prepare();
  const { context, page, problems } = await openApp();
  try {
    let mode = 'fail';
    await listRoute(page, (route) => (mode === 'fail' ? route.fulfill(json(500, { error: { code: 'x', message: 'boom' } })) : route.fulfill(json(200, { works: [meshRow()], more: true }))));
    await openCollection(page);
    await page.waitForSelector('#mesh-works-retry');
    await page.locator('#mesh-works-retry').tap();
    await page.waitForSelector('#mesh-works-retry');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'mesh-works-retry', '失敗したら新しいボタンへ');
    mode = 'ok';
    await page.locator('#mesh-works-retry').tap();
    await page.waitForSelector('#mesh-work-list .mesh-row');
    assert.equal(await page.evaluate(() => document.activeElement?.closest('#mesh-work-list') !== null && document.activeElement.tagName), 'BUTTON', '成功したら最初の行へ');
    assert.equal(await page.locator('#mesh-work-list .asset-more').innerText(), '新しい 1 件を表示しています。それより古いものはここには出ません。');
    const list = page.locator('#mesh-work-list ul');
    assert.equal(await list.getAttribute('role'), 'list');
    assert.equal(await list.getAttribute('aria-labelledby'), 'mesh-works-label');
    assert.match(await page.locator('#mesh-work-list button.open').getAttribute('aria-label'), /^猫の置物。/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
