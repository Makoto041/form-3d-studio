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
    assert.equal(await page.locator('#design-works-label').textContent(), 'Design · 1', '件数は各節の見出しに出す（見出し直下の「N 点」は無い）');
    assert.equal(await page.locator('#mesh-works-label').textContent(), 'Mesh · 1');
    assert.equal(await page.locator('#collection-count').count(), 0);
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
    assert.equal(await page.locator('#design-works-label').textContent(), 'Design · 1');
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
    assert.equal(await page.locator('#design-works-label').isVisible(), false, '設計が 0 件なら、設計の節の見出しは出さない');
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

// ---------------------------------------------------------------- 取り消しと世代（一覧から開く操作の競合）

let extra = 0;
/** 別の作品を 1 つ作る（一覧に並ぶ）。 */
async function makeWork() {
  extra += 1;
  const assetId = (await post('/api/gen/jobs', { prompt: `形${extra}`, providerId: 'mock-creative', idempotencyKey: `e2e-meshworks-x${String(extra).padStart(4, '0')}` })).job.assetId;
  const put = await fetch(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'z', to: 100 + extra }] }) });
  assert.equal(put.status, 200);
  const token = (await (await fetch(`${server.url}/api/gen/assets/${assetId}`)).json()).asset.version.token;
  await post(`/api/gen/assets/${assetId}/save`, { token, workId: null });
  const workId = (await (await fetch(`${server.url}/api/gen/mesh-works?limit=50&asset=${assetId}`)).json()).works[0].id;
  return { assetId, workId };
}
/** 特定の GET だけを、release() まで待たせる。 */
async function hold(page, pattern) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let held = false;
  await page.route(pattern, async (route) => { if (!held) { held = true; await gate; } await route.continue(); });
  return { release: () => release(), arrived: () => held };
}
/** 資産 id への要求を数える（遅れた応答のあとに、その資産を開く GET が続いていないことを確かめる）。 */
const watchAsset = (page, assetId) => { const seen = []; page.on('request', (request) => { if (request.url().includes(`/api/gen/assets/${assetId}`)) seen.push(request.url()); }); return seen; };
const rowButton = (page, workId) => page.locator(`#mesh-work-list .mesh-row[data-id="${workId}"] button.open`);
// 通信が止まるまで待つ（遅れて届いた応答のあとに続く GET の連鎖が終わるまで。固定の待ちには頼らない）
const settle = async (page) => { await page.waitForLoadState('networkidle'); await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))); };
const notEntered = async (page) => {
  assert.equal(await page.evaluate(() => window.__form.state().genResult), false, '結果の画面に入らない');
  assert.equal(await page.locator('#mesh-ops').isVisible(), false, '大きさ・加工のパネルも開かない');
};

for (const stage of ['作品の GET', '資産の再検査']) {
  test(`10. ${stage}の待ち中に一覧を閉じたら、遅れて届いても結果の画面もパネルも開かない`, async () => {
    const { assetId, workId } = await prepare();
    const { context, page, problems } = await openApp();
    try {
      const gate = await hold(page, stage === '作品の GET' ? new RegExp(`/api/gen/mesh-works/${workId}$`) : new RegExp(`/api/gen/assets/${assetId}\\?recheck=1`));
      await openCollection(page);
      await page.waitForSelector('#mesh-work-list .mesh-row');
      await rowButton(page, workId).tap();
      await page.waitForFunction(() => document.querySelector('#mesh-work-list .mesh-row[aria-busy=true]'));
      await page.waitForFunction(() => true);
      for (let i = 0; i < 50 && !gate.arrived(); i += 1) await page.waitForTimeout(20);
      assert.equal(gate.arrived(), true, '待たせた GET に届いている');
      await page.locator('#close-collection').tap();
      assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
      gate.release();
      await settle(page);
      await notEntered(page);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('11. 作品 A の GET の待ち中に閉じて開き直し、B を開く。あとから届いた A の応答は、表示を入れ替えない', async () => {
  const a = await prepare();
  const b = await makeWork();
  const { context, page, problems } = await openApp();
  try {
    const gate = await hold(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    const seenA = watchAsset(page, a.assetId);
    await openCollection(page);
    await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${b.workId}"]`);
    await rowButton(page, a.workId).tap();
    for (let i = 0; i < 50 && !gate.arrived(); i += 1) await page.waitForTimeout(20);
    await page.locator('#close-collection').tap();
    await page.locator('#open-collection').tap();
    await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${b.workId}"] button.open:not([disabled])`);
    await rowButton(page, b.workId).tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    const shown = await page.evaluate(() => window.__form.state().genResult);
    assert.equal(shown, true);
    const before = await page.locator('#ops-work').innerText();
    const subtitle = await page.locator('#gen-subtitle .sub-long').textContent();
    gate.release();
    await settle(page);
    assert.equal(await page.locator('#ops-work').innerText(), before, 'B のまま');
    assert.equal(await page.locator('#gen-subtitle .sub-long').textContent(), subtitle);
    assert.equal(await page.locator('#mesh-ops').isVisible(), true);
    assert.deepEqual(seenA, [], '遅れて届いた A の応答のあと、A の資産は開かない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('12. 作品の GET の待ち中に、生成物の一覧から別の資産を開く。あとから届いた作品の応答は上書きしない（一覧の close が生成物の開き直しを取り消さない）', async () => {
  const a = await prepare();
  const b = await makeWork();
  const { context, page, problems } = await openApp();
  try {
    const gate = await hold(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    const seenA = watchAsset(page, a.assetId);
    await openCollection(page);
    await page.waitForSelector('#mesh-work-list .mesh-row');
    await rowButton(page, a.workId).tap();
    for (let i = 0; i < 50 && !gate.arrived(); i += 1) await page.waitForTimeout(20);
    await page.locator('#open-assets').tap();
    await page.waitForSelector(`#assets .asset-row[data-id="${b.assetId}"] button.open`);
    await page.locator(`#assets .asset-row[data-id="${b.assetId}"] button.open`).tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    assert.equal(await page.locator('#ops-work').isVisible(), false, '生成物から開いた形に、作品の行は無い');
    const subtitle = await page.locator('#gen-subtitle .sub-long').textContent();
    gate.release();
    await settle(page);
    assert.equal(await page.locator('#ops-work').isVisible(), false, '作品 A の応答で上書きしない');
    assert.equal(await page.locator('#gen-subtitle .sub-long').textContent(), subtitle);
    assert.deepEqual(seenA, [], '遅れて届いた A の応答のあと、A の資産は開かない');
    assert.equal(await page.locator('#mesh-ops').isVisible(), true);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('13. 一覧から生成物の一覧を開いても、作品の行から開く操作は取り消されない（一覧の close は発火しない）', async () => {
  const { workId } = await prepare();
  const { context, page, problems } = await openApp();
  try {
    const gate = await hold(page, new RegExp(`/api/gen/mesh-works/${workId}$`));
    await openCollection(page);
    await page.waitForSelector('#mesh-work-list .mesh-row');
    await rowButton(page, workId).tap();
    for (let i = 0; i < 50 && !gate.arrived(); i += 1) await page.waitForTimeout(20);
    await page.locator('#open-assets').tap();
    await page.locator('#close-assets').tap();
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), true, '作品一覧は開いたまま');
    gate.release();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    assert.equal(await page.locator('#ops-work').innerText(), '猫の置物 ・ v1');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('14. 作品から開いたあと「設計に戻る」: 保存済みの形に「保存していません」とは言わない。変えたあとは、最新の版のあとの変更だけを伝える', async () => {
  const { workId } = await prepare();
  const { context, page, problems } = await openApp();
  try {
    await openCollection(page);
    await page.waitForSelector('#mesh-work-list .mesh-row');
    await rowButton(page, workId).tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForSelector('#toast:not([hidden])');
    const text = await page.locator('#toast').innerText();
    assert.equal(text, '設計に戻りました。');
    assert.doesNotMatch(text, /保存していません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('15. 作品の節の読み込み中は、見出しと「読み込み中…」の 1 行が見え、届いたら行に置き換わる', async () => {
  await prepare();
  const { context, page, problems } = await openApp();
  try {
    const gate = await hold(page, '**/api/gen/mesh-works?*');
    await page.locator('#open-collection').tap();
    for (let i = 0; i < 50 && !gate.arrived(); i += 1) await page.waitForTimeout(20);
    assert.equal(await page.locator('#mesh-works-label').isVisible(), true);
    assert.equal(await page.locator('#mesh-works-label').textContent(), 'Mesh');
    assert.equal(await page.locator('#mesh-work-list').innerText(), '読み込み中…');
    gate.release();
    await page.waitForSelector('#mesh-work-list .mesh-row');
    assert.doesNotMatch(await page.locator('#mesh-work-list').innerText(), /読み込み中/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [width, height] of [[390, 844], [320, 568]]) {
  test(`16. ${width}×${height}: 作品名と版の行が、下の本文に重ならない（高さがあり、下端が本文の上端以下）`, async () => {
    const { workId } = await prepare();
    const { context, page, problems } = await openApp({ width, height });
    try {
      await openCollection(page);
      await page.waitForSelector('#mesh-work-list .mesh-row');
      await rowButton(page, workId).tap();
      await page.waitForSelector('#mesh-ops[data-state=ready]');
      assert.equal(await page.locator('#ops-work').isVisible(), true);
      // アニメーションが終わってから、1 回の evaluate で同時に測る
      const rects = await page.evaluate(() => new Promise((resolve) => {
        const box = (selector) => { const r = document.querySelector(selector).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; };
        const measure = () => ({ head: box('#mesh-ops .ops-head'), 'ops-work': box('#ops-work'), body: box('#mesh-ops .ops-body') });
        let last = JSON.stringify(measure());
        let still = 0;
        const tick = () => { const now = JSON.stringify(measure()); still = now === last ? still + 1 : 0; last = now; if (still >= 5) resolve(JSON.parse(now)); else requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
      }));
      assert.ok(rects['ops-work'].height > 0, `作品の行に高さがある: ${JSON.stringify(rects)}`);
      assert.ok(rects['ops-work'].bottom <= rects.body.top + 0.5, `作品の行の下端が本文の上端以下: ${JSON.stringify(rects)}`);
      assert.ok(rects['ops-work'].top >= rects.head.bottom - 0.5, '見出しの下にある');
      assert.ok(rects.body.height > 0 && rects.body.bottom <= height + 0.5, '本文は画面の中に収まる');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}
