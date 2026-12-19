// 作品一覧の「メッシュ」の節（C-2b）の通し確認: iPhone 相当の画面で、節の表示 → 行から開く（読むだけ）。
// 作品の用意は API（jobs → PUT 大きさ → GET → save）。画面からの保存の入口はまだ無い。鍵・外部通信なし（一時ポート・メモリ上の DB）。Chromium による模擬で、実機 Safari の確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';
import { defaultSpec } from '../shared/spec.js';

/** PUT .../operations は baseToken が必須。直前の GET の version.token を本文に足して送る（画面の通しの外から、別の書き手として置き換える試験用）。 */
async function putWithBase(url, init) {
  const token = (await (await fetch(url.replace(/\/operations$/, ''))).json()).asset.version.token;
  return fetch(url, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), baseToken: token }) });
}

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
  const put = await putWithBase(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'z', to: 100 }] }) });
  assert.equal(put.status, 200);
  const token = (await (await fetch(`${server.url}/api/gen/assets/${assetId}`)).json()).asset.version.token;
  const saved = await post(`/api/gen/assets/${assetId}/save`, { token, workId: null });
  assert.ok(saved.workId ?? saved.version, JSON.stringify(saved).slice(0, 200));
  const workId = (await (await fetch(`${server.url}/api/gen/mesh-works?limit=50`)).json()).works[0].id;
  const design = await post('/api/works', { spec: defaultSpec(), source: 'manual', prompt: null, reply: null });
  assert.ok(design.work?.id, JSON.stringify(design).slice(0, 200));
  prepared = { assetId, workId, designId: design.work.id };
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

test('7. 資産の一覧の注記は、作品に保存したものが作品一覧の「Mesh」にも並ぶことを言う', async () => {
  await prepare();
  const { context, page, problems } = await openApp();
  try {
    await page.locator('#open-collection').tap();
    await page.locator('#open-assets').tap();
    await page.waitForSelector('#assets .asset-note');
    assert.equal(await page.locator('#assets .asset-note').innerText(), '生成した模擬の形をすべて並べます。作品に保存したものは、作品一覧の「Mesh」にも並びます。');
    assert.ok(await page.locator('#assets .asset-note').evaluate((el) => parseFloat(getComputedStyle(el).marginBottom) >= 12), '注記が罫線に接しない');
    assert.doesNotMatch(await page.locator('#assets').innerText(), FORBIDDEN);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('8. 資産が作品の最新の版と違う形（保存していない加工）のとき、版の番号だけを出さず、副題とパネルの上部に注意が出る。読むだけ（PUT・POST なし）。320×568 でも見える', async () => {
  const assetId = (await post('/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: 'e2e-meshworks-0002' })).job.assetId;
  const put = (z) => putWithBase(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'z', to: z }] }) });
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

// ---------------------------------------------------------------- C-2c: 版の履歴・「この版に戻す」・版つきの書き出し名

let historySeq = 0;
/** 2 つの版を持つ作品を API で用意する（v1: 高さ 100 mm / v2: 高さ 100 mm + 向き）。作品ごとに別の資産。 */
async function prepareHistory() {
  historySeq += 1;
  const assetId = (await post('/api/gen/jobs', { prompt: `履歴の試験 ${historySeq}`, providerId: 'mock-creative', idempotencyKey: `e2e-history-${String(historySeq).padStart(4, '0')}` })).job.assetId;
  const ops1 = [{ op: 'scale', axis: 'z', to: 100 }];
  const ops2 = [...ops1, { op: 'orient', up: '+x' }];
  const put = async (operations) => {
    const res = await putWithBase(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations }) });
    assert.equal(res.status, 200);
    return tokenOf(assetId);
  };
  const t1 = await put(ops1);
  const saved1 = await post(`/api/gen/assets/${assetId}/save`, { token: t1, workId: null });
  assert.ok(saved1.version, JSON.stringify(saved1).slice(0, 200));
  const workId = (await (await fetch(`${server.url}/api/gen/mesh-works?limit=50&asset=${assetId}`)).json()).works[0].id;
  const t2 = await put(ops2);
  const saved2 = await post(`/api/gen/assets/${assetId}/save`, { token: t2, workId, baseSeq: 1 });
  assert.ok(saved2.version, JSON.stringify(saved2).slice(0, 200));
  assert.notEqual(t1, t2);
  return { assetId, workId, t1, t2, ops1, ops2 };
}
const tokenOf = async (assetId) => (await (await fetch(`${server.url}/api/gen/assets/${assetId}`)).json()).asset.version.token;
const putAssetOps = async (assetId, operations) => assert.equal((await putWithBase(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations }) })).status, 200);

/** PUT の本文と、書き出しの要求の URL を記録する。 */
function recordWrites(page) {
  const log = { puts: [], models: [], posts: [] };
  page.on('request', (request) => {
    const { pathname, search } = new URL(request.url());
    if (request.method() === 'PUT' && pathname.endsWith('/operations')) log.puts.push(JSON.parse(request.postData()));
    if (request.method() === 'POST' && pathname.startsWith('/api/gen/')) log.posts.push(pathname);
    if (/\/model\.(stl|glb)$/.test(pathname)) log.models.push(`${pathname.split('/').at(-1)}${search}`);
  });
  return log;
}
async function openWork(page, workId) {
  await openCollection(page);
  await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${workId}"]`);
  await page.locator(`#mesh-work-list .mesh-row[data-id="${workId}"] button.open`).tap();
  await page.waitForSelector('#mesh-ops[data-state=ready]');
}
const rowOf = (page, seq) => page.locator('#ops-history-list .ops-version').filter({ has: page.locator('b', { hasText: new RegExp(`^v${seq}$`) }) });
const expandHistory = async (page) => {
  await page.locator('#ops-history-title').scrollIntoViewIfNeeded();
  if (!(await page.locator('#ops-history-box').evaluate((el) => el.open))) await page.locator('#ops-history-title').tap();
};
const settled = (page) => page.waitForSelector('#mesh-ops[data-state=ready]:not([aria-busy])');

test('10. 作品から開くと「版の履歴」が畳んで置かれ、開くと版ごとの行（番号・最新・いまの形・日時・外寸・来歴・操作の要約）が出る。いまの形の行に戻す操作は無い。読むだけ（PUT・POST なし）', async () => {
  const { workId, t2 } = await prepareHistory();
  const { context, page, problems, requests } = await openApp();
  try {
    await openWork(page, workId);
    requests.length = 0;
    assert.equal(await page.locator('#ops-history-box').isVisible(), true);
    assert.equal(await page.locator('#ops-history-box').evaluate((el) => el.open), false, '既定は畳む');
    assert.equal(await page.locator('#ops-history-title').innerText(), '版の履歴（2 件）');
    await expandHistory(page);
    assert.equal(await page.locator('#ops-history-list .ops-version').count(), 2);
    assert.equal(await page.locator('#ops-history-explain').isVisible(), true);
    assert.equal(await page.locator('#ops-history-explain').innerText(), '戻すと、いまの形がその版と同じになります。この操作では版は増えず、保存した版も消えません。戻した形を作品に残すには、上の「作品に保存」で新しい版として保存します。', '戻す前に、何が起きるかを言う');
    const v2 = await rowOf(page, 2).innerText();
    assert.match(v2, /最新/);
    assert.match(v2, /いまの形/);
    assert.match(v2, /[\d.]+ × [\d.]+ × [\d.]+ mm/);
    assert.match(v2, /・ 模擬$/m);
    assert.doesNotMatch(v2, /mock-creative/, '模擬のときは内部の識別子を出さない');
    assert.match(v2, /大きさ: 高さ（z）を 100 mm に ほか 1 件/);
    assert.equal(await rowOf(page, 2).locator('button').count(), 0, 'いまの形と同じ版には戻す操作を出さない');
    const v1 = await rowOf(page, 1).innerText();
    assert.doesNotMatch(v1, /最新|いまの形/);
    assert.match(v1, /大きさ: 高さ（z）を 100 mm に$/m);
    assert.equal(await rowOf(page, 1).locator('button').innerText(), 'この版に戻す');
    assert.equal(await rowOf(page, 1).locator('button').getAttribute('aria-label'), 'この版に戻す（v1）', '読み上げの名前に画面の文字を含む');
    assert.equal(await tokenOf((await (await fetch(`${server.url}/api/gen/mesh-works/${workId}`)).json()).work.versions[0].assetId), t2);
    assert.equal(await page.locator('#ops-work').innerText(), `${await page.locator('#ops-work b').innerText()}`, '最新の版と同じ形なので、注意は出ない');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), FORBIDDEN);
    assert.deepEqual(requests.filter((r) => !r.startsWith('GET ')), [], '開いて履歴を見るだけでは何も書かない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('11. 「この版に戻す」: 版の操作を PUT で入れ直し、資産の版が v1 と一致すると「v1 の形に戻しました」。保存した版どうしの行き来に確認は挟まない。注意（作品に入っていない変更）も矛盾しない。書き出し名は一致する版の番号つき', async () => {
  const { assetId, workId, t1, t2, ops1, ops2 } = await prepareHistory();
  const { context, page, problems } = await openApp();
  try {
    const log = recordWrites(page);
    await openWork(page, workId);
    await expandHistory(page);
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /v1 の形に戻しました。/.test(document.getElementById('ops-result').innerText));
    await settled(page);
    assert.equal(await page.locator('#confirm').evaluate((el) => el.open), false, 'いまの形が保存した版と同じなら確認しない');
    assert.deepEqual(log.puts, [{ operations: ops1, baseToken: t2 }], 'v1 の操作の一覧だけを、押した時点の版（v2）を土台として送る');
    assert.equal(await tokenOf(assetId), t1, '資産の版が v1 と一致する');
    assert.equal(await rowOf(page, 1).locator('button').count(), 0);
    assert.match(await rowOf(page, 1).innerText(), /いまの形/);
    assert.doesNotMatch(await rowOf(page, 2).innerText(), /いまの形/);
    assert.equal(await rowOf(page, 2).locator('button').innerText(), 'この版に戻す');
    assert.match(await page.locator('#ops-work').innerText(), /^履歴の試験 \d+ ・ v1 と同じ形（最新は v2）$/, '保存済みの過去の版と同じ形: 注意は出さない');
    assert.doesNotMatch(await page.locator('#ops-work').innerText(), /作品に入っていない変更|注意/);
    assert.match(await page.locator('#gen-subtitle .sub-long').textContent(), /作品: 履歴の試験 \d+ ・ v1 と同じ形（最新は v2）/);
    assert.equal(await page.locator('#ops-history-note').isVisible(), false, 'どれかの版と一致しているので、「どの版とも違います」は出ない');
    assert.match(await page.locator('#ops-history-result').innerText(), /v1 の形に戻しました。/, '結果の文は履歴の欄の中にも見える');
    assert.match(await page.locator('#ops-result').innerText(), /^v1 の形に戻しました。作品に残すには「v3 として保存」を押します。$/, '保存のボタンが出ているので、作品に残す方法を言う（ボタンの文言・番号と同じ）');
    assert.equal(await page.locator('#ops-work-save').innerText(), 'v3 として保存');
    assert.equal(await page.locator('#ops-history-result').getAttribute('aria-hidden'), 'true', '複写は読み上げない');
    assert.equal(await page.locator('#ops-result-near').isVisible(), false, '操作を足す欄の上には出さない');
    assert.equal(await page.evaluate(() => document.activeElement?.closest('#ops-history-list') !== null), true, 'フォーカスは履歴の行に残る（パネルの先頭へ飛ばない）');
    const gap = await page.evaluate(() => ({ work: document.getElementById('ops-work').getBoundingClientRect().bottom, body: document.querySelector('#mesh-ops .ops-body').getBoundingClientRect().top }));
    assert.ok(gap.work <= gap.body + 0.5, `作品の行が本文に重ならない ${JSON.stringify(gap)}`);
    // 書き出し: いまの形は v1 と一致 → v1 の番号つき。送る token は v1 の
    const [stl] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    assert.ok(stl);
    await page.waitForFunction(() => /書き出しました/.test(document.getElementById('ops-result').innerText));
    assert.match(await page.locator('#ops-result').innerText(), /-v1-mock\.stl を書き出しました（模擬の形。[\d.]+ × [\d.]+ × [\d.]+ mm。作品の v1 と同じ形）。/);
    assert.deepEqual(log.models, [`model.stl?token=${t1}`]);
    // v2 に戻し直す → v2 の番号
    await rowOf(page, 2).locator('button').tap();
    await page.waitForFunction(() => /v2 の形に戻しました。/.test(document.getElementById('ops-result').innerText));
    await settled(page);
    assert.deepEqual(log.puts.at(-1), { operations: ops2, baseToken: t1 });
    assert.equal(await tokenOf(assetId), t2);
    assert.equal(await page.locator('#ops-work').innerText(), await page.locator('#ops-work b').innerText(), '最新の版と同じ形に戻ったので、注意は消える');
    assert.doesNotMatch(await page.locator('#ops-result').innerText(), /作品に残すには/, '保存のボタンが出ていないときは、保存の案内を足さない');
    await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-glb').tap()]);
    await page.waitForFunction(() => /-v2-mock\.glb を書き出しました/.test(document.getElementById('ops-result').innerText));
    assert.deepEqual(log.models.at(-1), `model.glb?token=${t2}`);
    assert.deepEqual(log.posts.filter((p) => p.endsWith('/save')), [], '戻しても保存はしない');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), FORBIDDEN);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('12. 作品に入っていない加工があるとき（どの版とも違う形）: 戻す前に確認が出る。やめれば何も送らない。実行すると v1 に戻る。書き出し名に版の番号は付かない', async () => {
  const { assetId, workId, t1, ops1 } = await prepareHistory();
  await putAssetOps(assetId, [{ op: 'scale', axis: 'z', to: 140 }]); // 保存しないまま、資産の形だけ変える
  const unsaved = await tokenOf(assetId);
  assert.notEqual(unsaved, t1);
  const { context, page, problems } = await openApp();
  try {
    const log = recordWrites(page);
    await openWork(page, workId);
    await expandHistory(page);
    assert.equal(await page.locator('#ops-history-list .ops-version').filter({ hasText: 'いまの形' }).count(), 0, 'どの版も「いまの形」ではない');
    // 書き出し: どの版とも一致しない形には、版の名前を付けない
    await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    await page.waitForFunction(() => /書き出しました/.test(document.getElementById('ops-result').innerText));
    const unversioned = await page.locator('#ops-result').innerText();
    assert.match(unversioned, /-mock\.stl を書き出しました/);
    assert.doesNotMatch(unversioned, /-v\d+-mock|作品の v\d/);
    assert.deepEqual(log.models, [`model.stl?token=${unsaved}`]);
    // 戻す: 確認 → やめる
    await rowOf(page, 1).locator('button').tap();
    await page.waitForSelector('#confirm[open]');
    assert.equal(await page.locator('#confirm-text').innerText(), 'いまの加工は作品に保存されていません。v1 の形に戻すと、いまの加工の内容は消えます。');
    assert.equal(await page.locator('#confirm-ok').innerText(), 'v1 の形に戻す');
    await page.locator('#confirm-cancel').tap();
    await page.waitForFunction(() => !document.getElementById('confirm').open);
    assert.deepEqual(log.puts, [], 'やめれば何も送らない');
    assert.equal(await tokenOf(assetId), unsaved);
    // 実行
    await rowOf(page, 1).locator('button').tap();
    await page.waitForSelector('#confirm[open]');
    await page.locator('#confirm-ok').tap();
    await page.waitForFunction(() => /v1 の形に戻しました。/.test(document.getElementById('ops-result').innerText));
    await settled(page);
    assert.deepEqual(log.puts, [{ operations: ops1, baseToken: unsaved }], '押した時点の版（保存していない加工）を土台として送る');
    assert.equal(await tokenOf(assetId), t1);
    assert.match(await rowOf(page, 1).innerText(), /いまの形/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('13. 戻しの失敗: 別の操作が入ってしまい版の token と一致しない場合・サーバーが断った場合は、「戻せませんでした」と正直に出す（成功とは言わない）', async () => {
  const { assetId, workId, t2 } = await prepareHistory();
  const { context, page, problems } = await openApp();
  try {
    await openWork(page, workId);
    await expandHistory(page);
    let mode = 'mismatch';
    await page.route(`**/api/gen/assets/${assetId}/operations`, async (route) => {
      if (mode === 'mismatch') await route.continue({ postData: JSON.stringify({ operations: [{ op: 'scale', axis: 'z', to: 120 }], baseToken: JSON.parse(route.request().postData()).baseToken }) }); // 版と違う操作が入った（土台の版は画面が送ったまま）
      else await route.fulfill(json(400, { error: { code: 'invalid_request', message: 'SERVER-TEXT' } }));
    });
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /戻せませんでした/.test(document.getElementById('ops-result').innerText));
    await settled(page);
    let text = await page.locator('#ops-result').innerText();
    assert.match(text, /失敗/);
    assert.match(text, /v1 の形に戻せませんでした。いまの形は v1 と同じになりませんでした。/);
    assert.doesNotMatch(text, /戻しました/);
    assert.equal(await rowOf(page, 1).locator('button').count(), 1, '一致していないので、v1 は「いまの形」にならない');
    assert.equal(await page.locator('#ops-history-list .ops-version').filter({ hasText: 'いまの形' }).count(), 0);
    assert.notEqual(await tokenOf(assetId), t2);
    // サーバーが断った
    mode = 'reject';
    await rowOf(page, 1).locator('button').tap();
    await page.waitForSelector('#confirm[open]'); // 版と違う形になっているので、確認が出る
    await page.locator('#confirm-ok').tap();
    await page.waitForFunction(() => document.getElementById('mesh-ops').dataset.state === 'rejected');
    text = await page.locator('#ops-result').innerText();
    assert.match(text, /v1 の形に戻せませんでした（サーバーが受け付けませんでした）。いまの形と操作の一覧は変わっていません。/);
    assert.doesNotMatch(text, /SERVER-TEXT|戻しました/);
    assert.match(await page.locator('#ops-history-result').innerText(), /サーバーが受け付けませんでした/, '履歴の欄の中にも出す');
    assert.deepEqual(problems.filter((p) => !/status of 400/.test(p)), []);
  } finally { await context.close(); }
});

test('14. 壊れた版（broken:true・操作の一覧が不正）は「読み込めない版です」の選べない行。ほかの版は戻せる', async () => {
  const { workId, assetId, t1, ops1 } = await prepareHistory();
  const { context, page, problems } = await openApp();
  try {
    await page.route(new RegExp(`/api/gen/mesh-works/${workId}$`), async (route) => {
      const body = await (await route.fetch()).json();
      body.work.versions = [...body.work.versions, { id: '33333333-3333-4333-8333-333333333333', seq: 3, broken: true }, { ...body.work.versions.find((v) => v.seq === 1), id: '44444444-4444-4444-8444-444444444444', seq: 4, operations: [{ op: 'run', code: 'x' }] }];
      body.work.versionCount = 4;
      await route.fulfill(json(200, body));
    });
    await openWork(page, workId);
    await expandHistory(page);
    assert.equal(await page.locator('#ops-history-title').innerText(), '版の履歴（4 件）');
    for (const seq of [3, 4]) {
      assert.match(await rowOf(page, seq).innerText(), /読み込めない版です（この版には戻せません）/);
      assert.equal(await rowOf(page, seq).locator('button').count(), 0);
    }
    assert.equal(await page.locator('#ops-history-list .ops-version').nth(0).locator('b').innerText(), 'v4', '番号の降順');
    assert.equal(await rowOf(page, 3).locator('.badge').count(), 0);
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /v1 の形に戻しました。/.test(document.getElementById('ops-result').innerText));
    assert.equal(await tokenOf(assetId), t1);
    assert.ok(ops1.length);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('15. 320×568 で履歴（開いたところ・長い名前）に横スクロールが出ず、押せる要素は 44px 以上。履歴の行に XSS の文字列も文字として描く', async () => {
  const { workId } = await prepareHistory();
  const { context, page, problems } = await openApp({ width: 320, height: 568 });
  const evil = '<img src=x onerror=alert(1)>'.repeat(2); // 56 文字（80 文字の上限以内: 版は壊れた行にならず、実際に描かれる）
  const longName = 'あ'.repeat(120);
  try {
    await page.route(new RegExp(`/api/gen/mesh-works/${workId}$`), async (route) => {
      const body = await (await route.fetch()).json();
      body.work.name = longName;
      body.work.versions.find((v) => v.seq === 1).source.provider = evil;
      await route.fulfill(json(200, body));
    });
    await openWork(page, workId);
    await expandHistory(page);
    await page.locator('#ops-history-box').scrollIntoViewIfNeeded();
    assert.equal(await rowOf(page, 1).locator('button').count(), 1, '版は壊れた行ではなく、戻せる行として描かれている');
    assert.doesNotMatch(await rowOf(page, 1).innerText(), /読み込めない版/);
    assert.ok((await rowOf(page, 1).innerText()).includes(evil), '悪意のある文字列が文字のまま見える');
    assert.ok((await page.locator('#ops-work').innerText()).includes('あ'.repeat(20)), '長い名前も実際に差し込まれている');
    const m = await page.evaluate(() => {
      const body = document.querySelector('#mesh-ops .ops-body');
      const buttons = [...document.querySelectorAll('#ops-history-list button')].map((el) => el.getBoundingClientRect().height);
      const summary = document.getElementById('ops-history-title').getBoundingClientRect().height;
      return { scroll: body.scrollWidth, client: body.clientWidth, doc: document.documentElement.scrollWidth, vw: innerWidth, buttons: buttons.length, minButton: buttons.length ? Math.min(...buttons) : 0, summary, historyImgs: document.querySelectorAll('#mesh-ops img, #ops-history-list img').length };
    });
    assert.ok(m.scroll <= m.client && m.doc <= m.vw, JSON.stringify(m));
    assert.ok(m.buttons >= 1, `ボタンが 1 つ以上ある ${JSON.stringify(m)}`);
    assert.ok(m.minButton >= 44 && m.summary >= 44, JSON.stringify(m));
    assert.equal(m.historyImgs, 0, 'HTML として解釈しない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('16. 「生成したメッシュ」の一覧から開いた形: 作品のある資産には、その作品の版の履歴が出る（保存先が決まる）。作品の無い資産には版の履歴を出さない', async () => {
  const { assetId, workId } = await prepareHistory();
  const lone = (await post('/api/gen/jobs', { prompt: '作品に入れていない形', providerId: 'mock-creative', idempotencyKey: 'e2e-history-lone-0001' })).job.assetId;
  await putAssetOps(lone, [{ op: 'scale', axis: 'z', to: 100 }]);
  const { context, page, problems, requests } = await openApp();
  try {
    const open = async (id) => {
      await page.locator('#open-collection').tap();
      await page.locator('#open-assets').tap();
      await page.waitForSelector(`#assets .asset-row[data-id="${id}"] button.open`);
      await page.locator(`#assets .asset-row[data-id="${id}"] button.open`).tap();
      await page.waitForSelector('#mesh-ops[data-state=ready]');
      await page.waitForFunction(() => document.getElementById('ops-work-text').innerText !== '' && !/確かめています/.test(document.getElementById('ops-work-text').innerText));
    };
    await open(assetId);
    assert.equal(await page.locator('#ops-history-box').isVisible(), true, '作品のある資産は、その作品の履歴を出す');
    assert.equal(await page.locator('#ops-history-title').innerText(), '版の履歴（2 件）');
    assert.match(await page.locator('#ops-work-text').innerText(), /作品「.+」の v2 と同じ形です。/);
    assert.ok(requests.some((r) => r === `GET /api/gen/mesh-works?limit=1&asset=${assetId}`), '保存先は、資産で絞った一覧と作品の GET で読む');
    assert.deepEqual(requests.filter((r) => !r.startsWith('GET ') && !/\/confirm$/.test(r)), [], '開くだけでは保存の POST を送らない（確定の POST だけは既存の流れ）');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await open(lone);
    assert.equal(await page.locator('#ops-history-box').isVisible(), false, '作品の無い資産には版の履歴を出さない');
    assert.equal(await page.locator('#ops-work-text').innerText(), '新しい作品として作品一覧に入ります。');
    assert.ok(workId);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

/** 要素が .ops-body の見える範囲に（全部）入っているか。 */
const inView = (page, selector) => page.evaluate((sel) => {
  const body = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect();
  const r = document.querySelector(sel).getBoundingClientRect();
  return { ok: r.height > 0 && r.top >= body.top - 1 && r.bottom <= body.bottom + 1, r: [r.top, r.bottom], body: [body.top, body.bottom] };
}, selector);

/** 要素が .ops-body の見える範囲に入るまで待つ（固定の待ちは使わない。入らなければ待ちが切れて落ちる）。 */
const inViewSettled = (page, selector) => page.waitForFunction((sel) => {
  const node = document.querySelector(sel);
  if (!node) return false;
  const body = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect();
  const r = node.getBoundingClientRect();
  return r.height > 0 && r.top >= body.top - 1 && r.bottom <= body.bottom + 1;
}, selector);

test('17. 320×568 で戻したあと: 結果の文と「いまの形」の行が .ops-body の見える範囲に入る（成功・失敗とも）。「操作を足す」の欄へはスクロールしない', async () => {
  const { assetId, workId } = await prepareHistory();
  const { context, page, problems } = await openApp({ width: 320, height: 568 });
  try {
    await openWork(page, workId);
    await expandHistory(page);
    await rowOf(page, 1).locator('button').scrollIntoViewIfNeeded();
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /v1 の形に戻しました。/.test((document.getElementById('ops-history-result')?.innerText ?? '')));
    await settled(page);
    await inViewSettled(page, '#ops-history-result'); // スクロールが落ち着くまで、条件で待つ
    const ok1 = await inView(page, '#ops-history-result');
    const ok2 = await inView(page, '#ops-history-list .ops-version[data-seq="1"]');
    assert.ok(ok1.ok, `結果の文が見える ${JSON.stringify(ok1)}`);
    assert.ok(ok2.ok, `「いまの形」の付いた行が見える ${JSON.stringify(ok2)}`);
    assert.match(await page.locator('#ops-history-list .ops-version[data-seq="1"]').innerText(), /いまの形/);
    assert.equal(await page.locator('#ops-history-result').getAttribute('aria-hidden'), 'true');
    assert.match(await page.locator('#ops-result').innerText(), /v1 の形に戻しました。/, '読み上げは #ops-result');
    // 失敗（サーバーが断る）
    await page.route(`**/api/gen/assets/${assetId}/operations`, (route) => route.fulfill(json(400, { error: { code: 'invalid_request', message: 'SERVER-TEXT' } })));
    await rowOf(page, 2).locator('button').scrollIntoViewIfNeeded();
    await rowOf(page, 2).locator('button').tap();
    await page.waitForFunction(() => document.getElementById('mesh-ops').dataset.state === 'rejected');
    await inViewSettled(page, '#ops-history-result');
    const bad = await inView(page, '#ops-history-result');
    assert.ok(bad.ok, `失敗の文も見える ${JSON.stringify(bad)}`);
    assert.match(await page.locator('#ops-history-result').innerText(), /v2 の形に戻せませんでした（サーバーが受け付けませんでした）。/);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /SERVER-TEXT/);
    assert.deepEqual(problems.filter((p) => !/status of 400/.test(p)), []);
  } finally { await context.close(); }
});

test('18. 戻す前に資産を読み直す: 他の端末で加工が入っていれば確認が出る（上書きしない）。読み直せなければ戻さず（PUT なし）、その旨を出す', async () => {
  const { assetId, workId, ops1 } = await prepareHistory();
  const { context, page, problems } = await openApp();
  try {
    const log = recordWrites(page);
    await openWork(page, workId);
    await expandHistory(page);
    assert.equal(await page.locator('#ops-history-list .ops-version').filter({ hasText: 'いまの形' }).count(), 1, '開いた時点では v2 が いまの形');
    // 他の端末が、保存しない加工を入れた（この画面はまだ知らない）
    await putAssetOps(assetId, [{ op: 'scale', axis: 'z', to: 140 }]);
    // 押した時点の画面（v2 がいまの形）と、読み直した状態（別の加工が入った）が違う: 確認も PUT も出さずに断る
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /v1 の形には戻していません。/.test((document.getElementById('ops-history-result')?.innerText ?? '')));
    await settled(page);
    assert.equal(await page.locator('#confirm').evaluate((el) => el.open), false, '押した時点に無かった加工の確認は出さない');
    assert.deepEqual(log.puts, [], '版が替わっていれば PUT しない');
    assert.equal(await page.locator('#ops-history-list .ops-version').filter({ hasText: 'いまの形' }).count(), 0, '読み直した状態で履歴が新しくなる');
    // 新しい画面からもう一度押す: 保存していない加工があるので確認が出る。やめれば何も送らない
    await rowOf(page, 1).locator('button').tap();
    await page.waitForSelector('#confirm[open]');
    await page.locator('#confirm-cancel').tap();
    await page.waitForFunction(() => !document.getElementById('confirm').open);
    assert.deepEqual(log.puts, [], 'やめれば何も送らない');
    assert.match(await page.locator('#ops-history-note').innerText(), /いまの形はどの版とも違います。/);
    assert.equal(await page.evaluate(() => document.activeElement?.closest('li[data-seq]')?.dataset.seq ?? null), '1', 'やめたあとのフォーカスは同じ版に戻る（パネルの先頭へ飛ばない）');
    // 読み直せない
    let armed = true;
    await page.route(new RegExp(`/api/gen/assets/${assetId}(\\?.*)?$`), (route) => (armed && route.request().method() === 'GET' ? route.fulfill(json(500, { error: { code: 'x', message: 'boom' } })) : route.continue()));
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /いまの状態を確かめられなかったため、戻していません。/.test((document.getElementById('ops-history-result')?.innerText ?? '')));
    await settled(page);
    assert.deepEqual(log.puts, [], '読み直せなければ PUT しない');
    assert.equal(await page.locator('#confirm').evaluate((el) => el.open), false);
    armed = false;
    assert.ok(ops1.length);
    assert.deepEqual(problems.filter((p) => !/status of 500/.test(p)), []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- 取り消しと世代（一覧から開く操作の競合）

let extra = 0;
/** 別の作品を 1 つ作る（一覧に並ぶ）。 */
async function makeWork() {
  extra += 1;
  const assetId = (await post('/api/gen/jobs', { prompt: `形${extra}`, providerId: 'mock-creative', idempotencyKey: `e2e-meshworks-x${String(extra).padStart(4, '0')}` })).job.assetId;
  const put = await putWithBase(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'z', to: 100 + extra }] }) });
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
/** 取り消された（クライアント側で中断された）要求を数える。待たせている要求は、取り消した時点で失敗として届く。 */
const watchFailed = (page, pattern) => { const failed = []; page.on('requestfailed', (request) => { if (pattern.test(request.url())) failed.push(request.url()); }); return failed; };
const aborted = async (failed, label) => { for (let i = 0; i < 150 && failed.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20)); assert.equal(failed.length, 1, `${label}: 待たせた要求が取り消されている`); };
const notEntered = async (page) => {
  assert.equal(await page.evaluate(() => window.__form.state().genResult), false, '結果の画面に入らない');
  assert.equal(await page.locator('#mesh-ops').isVisible(), false, '大きさ・加工のパネルも開かない');
};

for (const stage of ['作品の GET', '資産の再検査']) {
  test(`19. ${stage}の待ち中に一覧を閉じたら、遅れて届いても結果の画面もパネルも開かない`, async () => {
    const { assetId, workId } = await prepare();
    const { context, page, problems } = await openApp();
    try {
      const gate = await hold(page, stage === '作品の GET' ? new RegExp(`/api/gen/mesh-works/${workId}$`) : new RegExp(`/api/gen/assets/${assetId}\\?recheck=1`));
      const seen = watchAsset(page, assetId);
      const failed = watchFailed(page, stage === '作品の GET' ? new RegExp(`/api/gen/mesh-works/${workId}$`) : new RegExp(`/api/gen/assets/${assetId}\\?recheck=1`));
      await openCollection(page);
      await page.waitForSelector('#mesh-work-list .mesh-row');
      await rowButton(page, workId).tap();
      await page.waitForFunction(() => document.querySelector('#mesh-work-list .mesh-row[aria-busy=true]'));
      await page.waitForFunction(() => true);
      for (let i = 0; i < 50 && !gate.arrived(); i += 1) await page.waitForTimeout(20);
      assert.equal(gate.arrived(), true, '待たせた GET に届いている');
      await page.locator('#close-collection').tap();
      assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
      await aborted(failed, stage); // 解放の前に、すでに取り消されている
      gate.release();
      await settle(page);
      await notEntered(page);
      // 通信も見る: 遅れて届いた応答のあとに、資産を開く続きの GET（preview・再検査）を送らない
      assert.deepEqual(seen.filter((url) => url.endsWith('/preview')), [], '遅れた応答のあと、preview を取りに行かない');
      if (stage === '作品の GET') assert.deepEqual(seen, [], '作品の応答を捨てたので、資産には触れない');
      else assert.equal(seen.length, 1, '資産の再検査は 1 回だけ（待たせた 1 回）');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('20. 作品 A の GET の待ち中に閉じて開き直し、B を開く。あとから届いた A の応答は、表示を入れ替えない', async () => {
  const a = await prepare();
  const b = await makeWork();
  const { context, page, problems } = await openApp();
  try {
    const gate = await hold(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    const seenA = watchAsset(page, a.assetId);
    const failedA = watchFailed(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    await openCollection(page);
    await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${b.workId}"]`);
    await rowButton(page, a.workId).tap();
    for (let i = 0; i < 50 && !gate.arrived(); i += 1) await page.waitForTimeout(20);
    await page.locator('#close-collection').tap();
    await aborted(failedA, '閉じた時点');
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

test('21. 作品の GET の待ち中に、生成物の一覧から別の資産を開く。あとから届いた作品の応答は上書きしない（一覧の close が生成物の開き直しを取り消さない）', async () => {
  const a = await prepare();
  const b = await makeWork();
  const { context, page, problems } = await openApp();
  try {
    const gate = await hold(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    const seenA = watchAsset(page, a.assetId);
    const failedA = watchFailed(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    await openCollection(page);
    await page.waitForSelector('#mesh-work-list .mesh-row');
    await rowButton(page, a.workId).tap();
    for (let i = 0; i < 50 && !gate.arrived(); i += 1) await page.waitForTimeout(20);
    await page.locator('#open-assets').tap();
    await page.waitForSelector(`#assets .asset-row[data-id="${b.assetId}"] button.open`);
    await page.locator(`#assets .asset-row[data-id="${b.assetId}"] button.open`).tap();
    await aborted(failedA, '別の資産を開いた時点');
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    await page.waitForFunction(() => /^形\d+ ・ v1/.test(document.getElementById('ops-work').innerText));
    assert.doesNotMatch(await page.locator('#ops-work').innerText(), /猫の置物/, '生成物から開いた形の作品の行は、その資産の作品（B）で、作品 A ではない');
    const subtitle = await page.locator('#gen-subtitle .sub-long').textContent();
    gate.release();
    await settle(page);
    assert.match(await page.locator('#ops-work').innerText(), /^形\d+ ・ v1/, '作品 A の応答で上書きしない');
    assert.doesNotMatch(await page.locator('#ops-work').innerText(), /猫の置物/);
    assert.equal(await page.locator('#gen-subtitle .sub-long').textContent(), subtitle);
    assert.deepEqual(seenA, [], '遅れて届いた A の応答のあと、A の資産は開かない');
    assert.equal(await page.locator('#mesh-ops').isVisible(), true);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('22. 一覧から生成物の一覧を開くのも別の操作。作品の行から開く途中の A は取り消され、生成物の一覧を閉じても A は開かない（一覧は開いたまま。もう一度押せば開く）', async () => {
  const { assetId, workId } = await prepare();
  const { context, page, problems } = await openApp();
  try {
    const gate = await hold(page, new RegExp(`/api/gen/mesh-works/${workId}$`));
    const seenA = watchAsset(page, assetId);
    const failedA = watchFailed(page, new RegExp(`/api/gen/mesh-works/${workId}$`));
    await openCollection(page);
    await page.waitForSelector('#mesh-work-list .mesh-row');
    await rowButton(page, workId).tap();
    await reach(page, gate);
    const doneA = requestDone(page, new RegExp(`/api/gen/mesh-works/${workId}$`));
    await page.locator('#open-assets').tap();
    await aborted(failedA, '生成物の一覧を開いた時点');
    await page.locator('#close-assets').tap();
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), true, '作品一覧は開いたまま');
    gate.release();
    await doneA;
    await settle(page);
    await noResult(page, seenA, '生成物の一覧を閉じたあと');
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), true, 'A の結果で一覧が閉じない');
    assert.equal(await page.locator('#mesh-work-list [aria-busy]').count(), 0, '「開いています…」は残らない');
    assert.equal(await page.locator('#mesh-works-status').isVisible(), false, '取り消しの文は出さない');
    await rowButton(page, workId).tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    assert.equal(await page.locator('#ops-work').innerText(), '猫の置物 ・ v1', 'もう一度押せば開く');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('23. 作品から開いたあと「設計に戻る」: 保存済みの形に「保存していません」とは言わない。変えたあとは、最新の版のあとの変更だけを伝える', async () => {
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

test('24. 作品の節の読み込み中は、見出しと「読み込み中…」の 1 行が見え、届いたら行に置き換わる', async () => {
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
  test(`25. ${width}×${height}: 作品名と版の行が、下の本文に重ならない（高さがあり、下端が本文の上端以下）`, async () => {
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

test('26. 「この版に戻す」の読み直し（GET）の待ち中に、別の作品を開く。あとから届いた応答で、別の作品に PUT しない・表示を入れ替えない', async () => {
  const a = await prepareHistory();
  const b = await makeWork();
  const { context, page, problems } = await openApp();
  try {
    const log = recordWrites(page);
    await openWork(page, a.workId);
    await expandHistory(page);
    // 作品を開いたあとの、戻すための読み直し（GET）だけを待たせる
    const gate = await hold(page, new RegExp(`/api/gen/assets/${a.assetId}(\\?.*)?$`));
    await rowOf(page, 1).locator('button').tap();
    for (let i = 0; i < 50 && !gate.arrived(); i += 1) await page.waitForTimeout(20);
    assert.equal(gate.arrived(), true, '読み直しの GET が待たされている');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await openCollection(page);
    await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${b.workId}"] button.open:not([disabled])`);
    await rowButton(page, b.workId).tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    const before = await page.locator('#ops-work').innerText();
    const subtitle = await page.locator('#gen-subtitle .sub-long').textContent();
    gate.release();
    await settle(page);
    assert.deepEqual(log.puts, [], '遅れて届いた応答のあとに、戻す PUT を送らない');
    assert.equal(await page.locator('#confirm').evaluate((el) => el.open), false);
    assert.equal(await page.locator('#ops-work').innerText(), before, 'B のまま');
    assert.equal(await page.locator('#gen-subtitle .sub-long').textContent(), subtitle);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('27. 設計の見出し（Design · N）が出ているとき、見出しの下端と一覧の上端の間は Mesh の節と同じ（12px）', async () => {
  const { workId } = await prepare();
  const { context, page, problems } = await openApp();
  try {
    await openCollection(page);
    await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${workId}"]`);
    await page.locator('#design-works-label:not([hidden])').waitFor();
    const gaps = await page.evaluate(() => {
      const gap = (label, list) => document.querySelector(list).getBoundingClientRect().top - document.querySelector(label).getBoundingClientRect().bottom;
      return { design: gap('#design-works-label', '#work-list'), mesh: gap('#mesh-works-label', '#mesh-work-list'), samples: gap('#samples-label', '#sample-list') };
    });
    assert.equal(gaps.mesh, 12, `Mesh の節は 12px: ${JSON.stringify(gaps)}`);
    assert.equal(gaps.design, gaps.mesh, `Design の節も Mesh と同じ: ${JSON.stringify(gaps)}`);
    assert.equal(gaps.samples, gaps.mesh, `Samples とも同じ: ${JSON.stringify(gaps)}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- 一覧の中のほかの操作・描き直しと、開く操作の取り消し（P2-1・P2-2）

/** 条件を満たすまで待たせ、あとから解放できる GET。arm() を呼んだあとの最初の 1 件だけを待たせる（サムネイルなどの先行する GET を巻き込まない）。 */
async function holdArmed(page, pattern, { armed = false } = {}) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let isArmed = armed;
  let held = false;
  await page.route(pattern, async (route) => {
    if (isArmed && !held) { held = true; await gate; }
    try { await route.continue(); } catch { /* 取り消されて、すでに閉じた要求 */ }
  });
  return { arm: () => { isArmed = true; }, release: () => release(), arrived: () => held };
}
const reach = async (page, gate) => { for (let i = 0; i < 150 && !gate.arrived(); i += 1) await page.waitForTimeout(20); assert.equal(gate.arrived(), true, '待たせた要求に届いている'); };
/** 指定した要求が終わった（成功でも取り消しでも）ことを待つ。解放の前に呼んで、解放のあとに await する。 */
const requestDone = (page, pattern) => new Promise((resolve) => {
  const done = (request) => { if (pattern.test(request.url())) { page.off('requestfinished', done); page.off('requestfailed', done); resolve(); } };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
});
const workName = async (workId) => (await (await fetch(`${server.url}/api/gen/mesh-works/${workId}`)).json()).work.name;
const idle = (page) => page.waitForFunction(() => !document.querySelector('#mesh-work-list .mesh-row[aria-busy=true]'));
const formState = (page) => page.evaluate(() => window.__form.state());
/** 設計に保存していない変更を作る（名前を変える）。一覧には「下書き」の行が出て、設計の作品・サンプル・新しい作品は破棄の確認が出る。 */
async function makeDirty(page) {
  await page.locator('#work-name').tap();
  await page.locator('#rename-input').fill('Edited 01');
  await page.locator('#rename-form button[type=submit]').tap();
  await page.waitForFunction(() => /Edited 01/.test(document.getElementById('work-name').innerText));
}
const noResult = async (page, seenA, label) => {
  assert.equal(await page.evaluate(() => window.__form.state().genResult), false, `${label}: 結果の画面に入らない`);
  assert.equal(await page.locator('#mesh-ops').isVisible(), false, `${label}: 大きさ・加工のパネルも開かない`);
  assert.deepEqual(seenA, [], `${label}: A の資産には触れない`);
};

test('28. A を押して待つ間に、設計の作品 D を開く（D の GET も待たせる）。A の応答が先に届いても A は開かず、D が開く', async () => {
  const a = await prepare();
  const { context, page, problems } = await openApp();
  try {
    const gA = await hold(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    const gD = await holdArmed(page, new RegExp(`/api/works/${a.designId}$`));
    const seenA = watchAsset(page, a.assetId);
    const failedA = watchFailed(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    await openCollection(page);
    await page.waitForSelector('#work-list .work button.open');
    await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${a.workId}"]`);
    await settle(page);
    await rowButton(page, a.workId).tap();
    await reach(page, gA);
    const doneA = requestDone(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`)); // 取り消しで先に終わっても、解放で終わってもよい
    gD.arm();
    await page.locator('#work-list .work button.open').first().tap();
    await reach(page, gD);
    await aborted(failedA, 'D を押した時点');
    gA.release();
    await doneA;
    await idle(page);
    await noResult(page, seenA, 'D の応答の前');
    assert.equal(await page.locator('#mesh-work-list [aria-busy]').count(), 0, 'A の行に「開いています…」は残らない');
    const doneD = requestDone(page, new RegExp(`/api/works/${a.designId}$`));
    gD.release();
    await doneD;
    // networkidle は一度達していればすぐ返る。D の応答を画面が処理して作品を開くまで、状態の変化そのものを待ってから判定する
    await page.waitForFunction((id) => window.__form.state().workId === id, a.designId, { timeout: 10000 });
    await settle(page);
    await noResult(page, seenA, 'D の応答のあと');
    assert.equal((await formState(page)).workId, a.designId, '開いたのは設計の作品 D');
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// 破棄の確認が出ている間に A の応答が届いても、A は開かない。「キャンセル」で戻ったら、A の行はもう一度押せて、開ける。
const ENTRIES = [
  { name: '設計の作品', tap: (page) => page.locator('#work-list .work button.open').first().tap() },
  { name: 'サンプル', tap: (page) => page.locator('#sample-list button.open').first().tap() },
  { name: '新しい作品', tap: (page) => page.locator('#new-work').tap() },
];
for (const entry of ENTRIES) {
  test(`29. 変更がある状態で、A を押して待つ間に「${entry.name}」を押す（破棄の確認）。A は取り消され、キャンセルしたあと A をもう一度押せる`, async () => {
    const a = await prepare();
    const { context, page, problems } = await openApp();
    try {
      await makeDirty(page);
      const gA = await hold(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
      const seenA = watchAsset(page, a.assetId);
      const failedA = watchFailed(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
      await openCollection(page);
      await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${a.workId}"]`);
      await page.waitForSelector('#work-list .draft-row');
      await rowButton(page, a.workId).tap();
      await reach(page, gA);
      const doneA = requestDone(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`)); // 取り消しで先に終わっても、解放で終わってもよい
      await entry.tap(page);
      await page.waitForSelector('#confirm[open]');
      await aborted(failedA, '確認の最中');
      gA.release();
      await doneA;
      await settle(page);
      await noResult(page, seenA, '確認の最中');
      await page.locator('#confirm-cancel').tap();
      await settle(page);
      await noResult(page, seenA, 'やめたあと');
      assert.equal(await page.locator('#collection').evaluate((el) => el.open), true, '一覧は開いたまま');
      assert.equal(await page.locator('#mesh-work-list [aria-busy]').count(), 0, '「開いています…」は残らない');
      assert.equal(await page.locator('#mesh-work-list button.open:disabled').count(), 0, '押せない行は残らない');
      assert.equal(await page.locator('#mesh-works-status').isVisible(), false, '取り消しの文は出さない');
      await rowButton(page, a.workId).tap();
      await page.waitForSelector('#mesh-ops[data-state=ready]');
      assert.equal(await page.locator('#ops-work').innerText(), '猫の置物 ・ v1', 'もう一度押せば開く');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('30. 変更がある状態で、A を押して待つ間に「下書き」の行を押す。A は開かない', async () => {
  const a = await prepare();
  const { context, page, problems } = await openApp();
  try {
    await makeDirty(page);
    const gA = await hold(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    const seenA = watchAsset(page, a.assetId);
    const failedA = watchFailed(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    await openCollection(page);
    await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${a.workId}"]`);
    await page.waitForSelector('#work-list .draft-row');
    await rowButton(page, a.workId).tap();
    await reach(page, gA);
    await page.locator('#work-list .draft-row').tap();
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
    await aborted(failedA, '下書きの行');
    gA.release();
    await settle(page);
    await noResult(page, seenA, '下書きの行');
    assert.match(await page.locator('#work-name').innerText(), /Edited 01/, '編集中の形のまま');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('31. 設計の作品が 0 件の一覧で、A を押して待つ間に「作品をつくる」を押す。A は開かない', async () => {
  const a = await prepare();
  const { context, page, problems } = await openApp();
  try {
    await page.route('**/api/works', (route) => (route.request().method() === 'GET' ? route.fulfill(json(200, { works: [] })) : route.continue()));
    const gA = await hold(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    const seenA = watchAsset(page, a.assetId);
    const failedA = watchFailed(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    await page.locator('#open-collection').tap();
    await page.waitForSelector('#empty-create');
    await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${a.workId}"]`);
    await rowButton(page, a.workId).tap();
    await reach(page, gA);
    await page.locator('#empty-create').tap();
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
    await aborted(failedA, '作品をつくる');
    gA.release();
    await settle(page);
    await noResult(page, seenA, '作品をつくる');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('32. 一覧が開いたまま世代だけが進む（「この作品の操作」のシートを開く）。A の応答が届いても A は開かない。シートを閉じて A をもう一度押せば開く', async () => {
  const a = await prepare();
  const { context, page, problems } = await openApp();
  try {
    const gA = await hold(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    const seenA = watchAsset(page, a.assetId);
    const failedA = watchFailed(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    await openCollection(page);
    await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${a.workId}"]`);
    await rowButton(page, a.workId).tap();
    await reach(page, gA);
    const doneA = requestDone(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`)); // 取り消しで先に終わっても、解放で終わってもよい
    await page.locator('#work-list .work button.more').first().tap();
    await page.waitForSelector('#work-actions[open]');
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), true, '一覧は開いたまま（open の条件だけでは捨てられない）');
    await aborted(failedA, '操作のシート');
    gA.release();
    await doneA;
    await settle(page);
    await noResult(page, seenA, '操作のシート');
    await page.locator('#close-work-actions').tap();
    assert.equal(await page.locator('#mesh-work-list [aria-busy]').count(), 0);
    await rowButton(page, a.workId).tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const bOutcome of ['失敗（404）', '成功']) {
  test(`33. A の preview の待ち中に、設計の一覧を読み直して行が描き直される。そのあと B を押す（B は${bOutcome}）。遅れて届いた A の preview は表示されない`, async () => {
    const a = await prepare();
    const b = await makeWork();
    const bName = await workName(b.workId);
    const { context, page, problems } = await openApp();
    try {
      let failList = true;
      await page.route(/\/api\/works$/, (route) => {
        if (failList && route.request().method() === 'GET') { failList = false; return route.fulfill(json(500, { error: { code: 'http_error', message: 'x' } })); }
        return route.continue();
      });
      const gP = await hold(page, new RegExp(`/api/gen/assets/${a.assetId}/preview$`));
      const failedP = watchFailed(page, new RegExp(`/api/gen/assets/${a.assetId}/preview$`));
      if (bOutcome !== '成功') await page.route(new RegExp(`/api/gen/mesh-works/${b.workId}$`), (route) => route.fulfill(json(404, { error: { code: 'not_found', message: 'nf' } })));
      await page.locator('#open-collection').tap();
      await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${a.workId}"]`);
      await page.waitForSelector('#work-list button.link');
      await rowButton(page, a.workId).tap();
      await reach(page, gP);
      const doneP = requestDone(page, new RegExp(`/api/gen/assets/${a.assetId}/preview$`));
      await page.locator('#work-list button.link').tap(); // もう一度読み込む（行が描き直される）
      await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${b.workId}"] button.open:not([disabled])`);
      await aborted(failedP, '描き直しの時点');
      await rowButton(page, b.workId).tap();
      if (bOutcome === '成功') await page.waitForSelector('#mesh-ops[data-state=ready]');
      else await page.waitForSelector('#mesh-works-status:not([hidden])');
      gP.release();
      await doneP;
      await settle(page);
      if (bOutcome === '成功') {
        assert.equal(await page.locator('#ops-work').innerText(), `${bName} ・ v1`, 'B のまま');
        assert.equal(await page.evaluate(() => window.__form.state().genResult), true);
        assert.equal(await page.locator('#mesh-ops').isVisible(), true);
      } else {
        await notEntered(page);
        assert.equal(await page.locator('#mesh-works-status').innerText(), `「${bName}」を開けませんでした。作品が見つかりません。`, 'B の失敗の文のまま');
        assert.equal(await page.locator('#collection').evaluate((el) => el.open), true, '一覧は開いたまま');
      }
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('34. A の作品 GET の待ち中に、生成物の一覧から X を押して再検査が 500。そのあと A が届いても A は開かない', async () => {
  const a = await prepare();
  const x = await makeWork();
  const { context, page, problems } = await openApp();
  try {
    const gA = await hold(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    const seenA = watchAsset(page, a.assetId);
    const failedA = watchFailed(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`));
    await page.route(new RegExp(`/api/gen/assets/${x.assetId}\\?recheck=1$`), (route) => route.fulfill(json(500, { error: { code: 'http_error', message: 'x' } })));
    await openCollection(page);
    await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${a.workId}"]`);
    await rowButton(page, a.workId).tap();
    await reach(page, gA);
    const doneA = requestDone(page, new RegExp(`/api/gen/mesh-works/${a.workId}$`)); // 取り消しで先に終わっても、解放で終わってもよい
    await page.locator('#open-assets').tap();
    await page.waitForSelector(`#assets .asset-row[data-id="${x.assetId}"] button.open`);
    const failed = page.waitForResponse((response) => response.url().includes(`/api/gen/assets/${x.assetId}?recheck=1`) && response.status() === 500);
    await page.locator(`#assets .asset-row[data-id="${x.assetId}"] button.open`).tap();
    await failed;
    await aborted(failedA, 'X を開いた時点');
    gA.release();
    await doneA;
    await settle(page);
    await noResult(page, seenA, 'X の失敗のあと');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- 設計の作品を開く途中の操作（Issue #59）。編集・別の作品・一覧を閉じるで、遅れて届いた応答は捨てる

/** 設計の作品を 1 つ作る（一覧では、あとに作ったものが先頭）。 */
async function makeDesign() {
  const design = await post('/api/works', { spec: defaultSpec(), source: 'manual', prompt: null, reply: null });
  assert.ok(design.work?.id, JSON.stringify(design).slice(0, 200));
  return design.work.id;
}
const designRow = (page, index) => page.locator('#work-list .work button.open').nth(index);
/** 一覧の先頭 count 行（無ければある分）の縮小表示が描き終わるまで待つ。縮小表示は、行を押すときと同じ GET /api/works/:id を、直列の待ち行列で
 *  通信のない間（WASM の準備・描画）を挟んで後から送るので、networkidle だけでは終わりを保証できない。待たせる GET を arm する前に、これで縮小表示の GET を済ませる。 */
const thumbsDrawn = (page, count) => page.waitForFunction((n) => {
  const rows = [...document.querySelectorAll('#work-list .work')].slice(0, n);
  return rows.length > 0 && rows.every((row) => row.querySelector('.thumb img'));
}, count);
const stillEdited = async (page, label) => {
  assert.match(await page.locator('#work-name').innerText(), /Edited 01/, `${label}: 編集した名前のまま`);
  const state = await formState(page);
  assert.equal(state.workId, null, `${label}: 作品に結びつかない（保存していない形のまま）`);
  assert.equal(state.dirty, true, `${label}: 未保存の編集が残っている`);
};

test('35. 設計の作品 D の GET の待ち中に、一覧を閉じて編集する。D が遅れて届いても、編集（名前・未保存・作品なし）は上書きされない', async () => {
  const dId = await makeDesign();
  const { context, page, problems } = await openApp();
  try {
    const pattern = new RegExp(`/api/works/${dId}$`);
    const gD = await holdArmed(page, pattern);
    const failedD = watchFailed(page, pattern);
    await openCollection(page);
    await page.waitForSelector('#work-list .work button.open');
    await settle(page); // 縮小表示の読み込みが終わってから、待たせる
    await thumbsDrawn(page, 2); // 縮小表示の GET が済んでから、待たせる
    gD.arm();
    await designRow(page, 0).tap(); // 最後に作った D が先頭
    await reach(page, gD);
    const doneD = requestDone(page, pattern);
    await page.locator('#close-collection').tap();
    await aborted(failedD, '一覧を閉じた時点');
    await makeDirty(page);
    gD.release();
    await doneD;
    await settle(page);
    await stillEdited(page, 'D が届いたあと');
    assert.equal(await page.locator('#toast').isVisible(), false, '文も出さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('36. D の GET の待ち中に、別の設計の作品 E を開く。E が開き、遅れて届いた D は捨てる', async () => {
  const dId = await makeDesign();
  const eId = await makeDesign();
  const { context, page, problems } = await openApp();
  try {
    const pattern = new RegExp(`/api/works/${dId}$`);
    const gD = await holdArmed(page, pattern);
    const failedD = watchFailed(page, pattern);
    await openCollection(page);
    await page.waitForSelector('#work-list .work button.open');
    await settle(page);
    await thumbsDrawn(page, 2); // 縮小表示の GET が済んでから、待たせる
    gD.arm();
    await designRow(page, 1).tap(); // 先頭は E、次が D
    await reach(page, gD);
    const doneD = requestDone(page, pattern);
    await designRow(page, 0).tap();
    await page.waitForFunction((id) => window.__form.state().workId === id, eId);
    await aborted(failedD, 'E を押した時点');
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
    gD.release();
    await doneD;
    await settle(page);
    assert.equal((await formState(page)).workId, eId, 'E のまま');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('37. 同じ D を二度押す。古い 1 回目は捨て、2 回目で開く。そのあと編集すると、遅れた 1 回目の応答は編集を上書きしない', async () => {
  const dId = await makeDesign();
  const { context, page, problems } = await openApp();
  try {
    const pattern = new RegExp(`/api/works/${dId}$`);
    const gD = await holdArmed(page, pattern); // 待たせるのは最初の 1 回だけ
    const failedD = watchFailed(page, pattern);
    await openCollection(page);
    await page.waitForSelector('#work-list .work button.open');
    await settle(page);
    await thumbsDrawn(page, 2); // 縮小表示の GET が済んでから、待たせる
    gD.arm();
    await designRow(page, 0).tap();
    await reach(page, gD);
    const doneD = requestDone(page, pattern);
    await designRow(page, 0).tap();
    await page.waitForFunction((id) => window.__form.state().workId === id, dId);
    await aborted(failedD, '二度押した時点');
    await makeDirty(page);
    gD.release();
    await doneD;
    await settle(page);
    assert.match(await page.locator('#work-name').innerText(), /Edited 01/, '編集のまま');
    assert.equal((await formState(page)).dirty, true);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('38. メッシュを開かない経路: D の GET の待ち中に、生成物の一覧から X を開き「設計に戻る」→ 名前を変える。D が遅れて届いても上書きしない', async () => {
  const dId = await makeDesign();
  const x = await makeWork();
  const { context, page, problems } = await openApp();
  try {
    const pattern = new RegExp(`/api/works/${dId}$`);
    const gD = await holdArmed(page, pattern);
    const failedD = watchFailed(page, pattern);
    await openCollection(page);
    await page.waitForSelector('#work-list .work button.open');
    await settle(page);
    await thumbsDrawn(page, 2); // 縮小表示の GET が済んでから、待たせる
    gD.arm();
    await designRow(page, 0).tap();
    await reach(page, gD);
    const doneD = requestDone(page, pattern);
    await page.locator('#open-assets').tap();
    await page.waitForSelector(`#assets .asset-row[data-id="${x.assetId}"] button.open`);
    await page.locator(`#assets .asset-row[data-id="${x.assetId}"] button.open`).tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    await aborted(failedD, 'X を開いた時点');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForSelector('#toast:not([hidden])');
    await makeDirty(page);
    gD.release();
    await doneD;
    await settle(page);
    await stillEdited(page, 'D が届いたあと');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('39. 破棄の確認が出ている間に一覧が閉じられたら、確認に答えても D は開かない（確認の答えは古い）', async () => {
  const dId = await makeDesign();
  const { context, page, problems } = await openApp();
  try {
    await makeDirty(page);
    await openCollection(page);
    await page.waitForSelector('#work-list .work button.open');
    await settle(page);
    await designRow(page, 0).tap();
    await page.waitForSelector('#confirm[open]');
    await page.evaluate(() => document.getElementById('collection').close()); // 確認の下の一覧が、確認の間に閉じる
    await page.locator('#confirm-ok').tap();
    await settle(page);
    await stillEdited(page, '確認のあと');
    assert.notEqual((await formState(page)).workId, dId);
    assert.equal(await page.locator('#toast').isVisible(), false, '取り消しの文も出さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- 戻す途中の失敗（サーバー 500・通信断）と、戻している間の表示

const OPS_URL = (assetId) => `**/api/gen/assets/${assetId}/operations`;
const historyShown = async (page) => {
  assert.equal(await page.locator('#ops-history-box').isVisible(), true, '履歴は消えない');
  assert.equal(await page.locator('#ops-history-box').evaluate((el) => el.open), true);
  assert.notEqual(await page.locator('#mesh-ops').getAttribute('data-state'), 'unavailable');
  assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /開けません|この形を開けませんでした/);
};

test('40. 戻す途中で PUT がサーバーの 500: 履歴は表示したまま、読み直して分かった結果を履歴の中に出す（届いていなければ「戻せませんでした」、届いていれば「戻っていました」）。「開けません」にはしない', async () => {
  const { assetId, workId, t1, t2 } = await prepareHistory();
  const { context, page, problems } = await openApp();
  try {
    await openWork(page, workId);
    await expandHistory(page);
    // 500 を返して、PUT は届かせない
    let puts = 0;
    await page.route(OPS_URL(assetId), (route) => { puts += 1; return route.fulfill(json(500, { error: { code: 'internal', message: 'SERVER-TEXT' } })); });
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /戻せませんでした/.test(document.getElementById('ops-history-result')?.innerText ?? ''));
    await settled(page);
    await historyShown(page);
    const text = await page.locator('#ops-history-result').innerText();
    assert.match(text, /サーバーで問題が起きたため、v1 の形には戻せませんでした。いまの形は v2 です。/);
    assert.match(await page.locator('#ops-result').innerText(), /v1 の形には戻せませんでした。いまの形は v2 です。/, '読み上げも同じ文');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /SERVER-TEXT/);
    assert.equal(await tokenOf(assetId), t2);
    assert.equal(puts, 1, '1 回押すごとに PUT は 1 回（自動の再送なし）');
    assert.equal(await rowOf(page, 1).locator('button').count(), 1, 'もう一度押せる');
    // 実際には届いていた（応答だけが 500）
    await page.unroute(OPS_URL(assetId));
    puts = 0;
    await page.route(OPS_URL(assetId), async (route) => { puts += 1; await route.fetch(); await route.fulfill(json(500, { error: { code: 'internal', message: 'x' } })); });
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /サーバーで問題が起きましたが、v1 の形に戻っていました。/.test(document.getElementById('ops-history-result')?.innerText ?? ''));
    await settled(page);
    await historyShown(page);
    assert.equal(await tokenOf(assetId), t1);
    assert.equal(puts, 1, '届いていた場合も PUT は 1 回');
    assert.match(await rowOf(page, 1).innerText(), /いまの形/);
    assert.deepEqual(problems.filter((p) => !/status of 500/.test(p)), []);
  } finally { await context.close(); }
});

test('41. 戻す途中で PUT が通信断: 読み直して結果が分かれば、確かめてもらう文ではなく結果を言う。読み直せなければ「確かめてください」', async () => {
  const { assetId, workId, t1, t2 } = await prepareHistory();
  await putAssetOps(assetId, [{ op: 'scale', axis: 'z', to: 100 }, { op: 'orient', up: '+x' }]); // v2 に戻しておく（前の試験の影響を消す）
  assert.equal(await tokenOf(assetId), t2);
  const { context, page, problems } = await openApp();
  try {
    await openWork(page, workId);
    await expandHistory(page);
    let puts = 0;
    await page.route(OPS_URL(assetId), (route) => { puts += 1; return route.abort('connectionfailed'); });
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /通信が途切れました。いまの時点では v1 の形に戻っていません（いまの形は v2 です）。遅れて反映されることがあります。/.test(document.getElementById('ops-history-result')?.innerText ?? ''));
    await settled(page);
    await historyShown(page);
    assert.match(await page.locator('#ops-history-result').innerText(), /いまの形は v2 です）。/);
    assert.doesNotMatch(await page.locator('#ops-history-result').innerText(), /確かめてください|確かめます/, '分かっている結果を、利用者に確かめさせない');
    assert.equal(puts, 1, '1 回押すごとに PUT は 1 回（自動の再送なし）');
    // 届いていたが応答が切れた
    await page.unroute(OPS_URL(assetId));
    puts = 0;
    await page.route(OPS_URL(assetId), async (route) => { puts += 1; await route.fetch(); await route.abort('connectionfailed'); });
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /通信は途切れましたが、v1 の形に戻っていました。/.test(document.getElementById('ops-history-result')?.innerText ?? ''));
    await settled(page);
    assert.equal(await tokenOf(assetId), t1);
    assert.equal(puts, 1, '届いていた場合も PUT は 1 回');
    // 読み直せない: 確かめてもらう
    await page.unroute(OPS_URL(assetId));
    let unreadable = false;
    await page.route(OPS_URL(assetId), (route) => { unreadable = true; return route.abort('connectionfailed'); });
    await page.route(new RegExp(`/api/gen/assets/${assetId}(\\?.*)?$`), (route) => (unreadable && route.request().method() === 'GET' ? route.abort('connectionfailed') : route.continue()));
    await rowOf(page, 2).locator('button').tap();
    await page.waitForFunction(() => /「もう一度確かめる」を押すと、v2 の形に戻ったかを確かめます。/.test(document.getElementById('ops-result')?.innerText ?? ''));
    await historyShown(page);
    assert.deepEqual(problems.filter((p) => !/ERR_|net::|status of/.test(p)), []);
  } finally { await context.close(); }
});

test('42. 戻している間: 押した行のボタンが「戻しています…」に変わり、読み直しの間もパネルに aria-busy が付く。終われば元に戻る', async () => {
  const { assetId, workId } = await prepareHistory();
  const { context, page, problems } = await openApp();
  try {
    await openWork(page, workId);
    await expandHistory(page);
    // 読み直し（GET）の間
    const readGate = await hold(page, new RegExp(`/api/gen/assets/${assetId}(\\?.*)?$`));
    await rowOf(page, 1).locator('button').tap();
    await reach(page, readGate);
    assert.equal(await page.locator('#mesh-ops').getAttribute('aria-busy'), 'true', '読み直しの間も busy');
    assert.equal(await rowOf(page, 1).locator('button').innerText(), '戻しています…');
    assert.equal(await rowOf(page, 1).locator('button').getAttribute('aria-disabled'), 'true');
    readGate.release();
    await settled(page);
    assert.match(await rowOf(page, 1).innerText(), /いまの形/);
    // PUT の間
    let releasePut;
    const putGate = new Promise((resolve) => { releasePut = resolve; });
    await page.route(OPS_URL(assetId), async (route) => { await putGate; await route.continue(); });
    await rowOf(page, 2).locator('button').tap();
    await page.waitForFunction(() => document.getElementById('mesh-ops').dataset.state === 'applying');
    assert.equal(await rowOf(page, 2).locator('button').innerText(), '戻しています…');
    assert.equal(await rowOf(page, 2).locator('button').getAttribute('aria-label'), 'v2 の形に戻しています');
    assert.equal(await rowOf(page, 2).locator('button').evaluate((el) => el.getBoundingClientRect().height >= 44), true);
    releasePut();
    await page.waitForFunction(() => /v2 の形に戻しました。/.test(document.getElementById('ops-result').innerText));
    await settled(page);
    assert.equal(await rowOf(page, 1).locator('button').innerText(), 'この版に戻す', '終われば元の文');
    assert.equal(await rowOf(page, 1).locator('button').getAttribute('aria-label'), 'この版に戻す（v1）');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('43. 320×568 で、戻す前の説明の 1 行と、PUT 中の「戻しています…」の状態でも横スクロールが出ない', async () => {
  const { assetId, workId } = await prepareHistory();
  const { context, page, problems } = await openApp({ width: 320, height: 568 });
  try {
    await openWork(page, workId);
    await expandHistory(page);
    assert.equal(await page.locator('#ops-history-explain').isVisible(), true);
    const measure = () => page.evaluate(() => ({ scroll: document.querySelector('#mesh-ops .ops-body').scrollWidth, client: document.querySelector('#mesh-ops .ops-body').clientWidth, doc: document.documentElement.scrollWidth, vw: innerWidth }));
    let m = await measure();
    assert.ok(m.scroll <= m.client && m.doc <= m.vw, JSON.stringify(m));
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route(OPS_URL(assetId), async (route) => { await gate; await route.continue(); });
    const target = (await rowOf(page, 1).locator('button').count()) ? 1 : 2;
    await rowOf(page, target).locator('button').tap();
    await page.waitForFunction(() => document.getElementById('mesh-ops').dataset.state === 'applying');
    assert.equal(await rowOf(page, target).locator('button').innerText(), '戻しています…');
    m = await measure();
    assert.ok(m.scroll <= m.client && m.doc <= m.vw, `戻している間: ${JSON.stringify(m)}`);
    assert.equal(await rowOf(page, target).locator('button').evaluate((el) => el.getBoundingClientRect().height >= 44), true);
    release();
    await settled(page);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('44. 戻す前の読み直しのあと、表示中の結果が替わっていたら（パネルは開いたまま・要求も最新のまま）、戻す PUT を送らない', async () => {
  const { assetId, workId } = await prepareHistory();
  const { context, page, problems } = await openApp();
  try {
    // 画面の本体とは別の、もう 1 つのパネル（同じ部品・本物のサーバー）を作り、読み直しの完了の直後に表示中の結果だけを入れ替える
    const outcome = await page.evaluate(async ({ assetId }) => {
      const { createMeshOps } = await import('/js/mesh-ops.js');
      const { api } = await import('/js/api.js');
      const { validatePreview } = await import('/js/gen.js');
      const preview = validatePreview(await api.genPreview(assetId)).preview;
      const asset = (await api.genAsset(assetId)).asset;
      const make = () => ({ preview: { ...preview }, updatedAt: asset.updatedAt, token: asset.version.token, previewStale: false });
      const first = make();
      const second = make();
      let current = first;
      let swap = false;
      const puts = [];
      const row = { seq: 1, token: 'f'.repeat(64), operations: [{ op: 'scale', axis: 'z', to: 100 }], broken: false, current: false };
      const fake = {
        ...api,
        genSetOperations: async (...args) => { puts.push(args[1]); return api.genSetOperations(...args); },
      };
      const ops = createMeshOps({
        api: fake,
        getShown: () => current,
        onShown: () => { if (swap) { swap = false; current = second; } },
        history: () => ({ title: '版の履歴（1 件）', note: null, rows: [row, { ...row, seq: 2, token: asset.version.token, current: true }] }),
      });
      document.getElementById('gen-ops').click();
      for (let i = 0; i < 200 && document.getElementById('mesh-ops').dataset.state !== 'ready'; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      if (document.getElementById('mesh-ops').dataset.state !== 'ready') return { error: 'not ready' };
      document.getElementById('ops-history-box').open = true;
      swap = true; // 読み直しの結果を取り込んだ直後（onShown）に、表示中の結果が替わる
      document.querySelector('#ops-history-list button[data-seq="1"]').click();
      for (let i = 0; i < 200 && swap; i += 1) await new Promise((resolve) => setTimeout(resolve, 20)); // 入れ替えが起きるまで（条件で待つ）
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))); // 続きの処理（マイクロタスク）が流れ終わるまで
      return { puts: puts.length, open: ops.isOpen(), swapped: current === second };
    }, { assetId });
    assert.deepEqual(outcome, { puts: 0, open: true, swapped: true });
    assert.ok(workId);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('45. 戻す途中のタスクの失敗（task_busy）は「通信が途切れた」ではなくサーバー側の言い分け。「もう一度確かめる」を押している間は「確かめています…」で、「戻しています…」とは言わない', async () => {
  const { assetId, workId } = await prepareHistory();
  await putAssetOps(assetId, [{ op: 'scale', axis: 'z', to: 100 }, { op: 'orient', up: '+x' }]);
  const { context, page, problems } = await openApp();
  try {
    await openWork(page, workId);
    await expandHistory(page);
    await page.route(OPS_URL(assetId), (route) => route.fulfill(json(503, { error: { code: 'task_busy', message: 'x' } })));
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /戻せませんでした/.test(document.getElementById('ops-history-result')?.innerText ?? ''));
    await settled(page);
    const text = await page.locator('#ops-history-result').innerText();
    assert.match(text, /サーバーで問題が起きたため、v1 の形には戻せませんでした。/);
    assert.doesNotMatch(text, /通信が途切れ/);
    // 通信断 → 読み直しも通信断 → 「もう一度確かめる」
    await page.unroute(OPS_URL(assetId));
    let down = false; // 戻す前の読み直しは通し、PUT のあとの読み直しだけ落とす
    await page.route(new RegExp(`/api/gen/assets/${assetId}(\\?.*)?$`), (route) => (down && route.request().method() === 'GET' ? route.abort('connectionfailed') : route.continue()));
    await page.route(OPS_URL(assetId), (route) => { down = true; return route.abort('connectionfailed'); });
    await rowOf(page, 1).locator('button').tap();
    await page.waitForFunction(() => /実際の状態を確かめられませんでした。「もう一度確かめる」を押すと、v1 の形に戻ったかを確かめます。/.test(document.getElementById('ops-result')?.innerText ?? ''));
    down = false;
    const gate = await hold(page, new RegExp(`/api/gen/assets/${assetId}(\\?.*)?$`));
    await page.locator('#ops-retry').tap();
    await reach(page, gate);
    assert.equal(await rowOf(page, 1).locator('button').innerText(), '確かめています…');
    assert.equal(await rowOf(page, 1).locator('button').getAttribute('aria-label'), 'v1 の形を確かめています');
    gate.release();
    await settled(page);
    assert.equal(await rowOf(page, 1).locator('button').count(), 1);
    assert.deepEqual(problems.filter((p) => !/ERR_|net::|status of/.test(p)), []);
  } finally { await context.close(); }
});
