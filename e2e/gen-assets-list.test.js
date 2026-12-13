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
const NOT_ALLOWED = /下書き|確定|token/i; // 「保存」は、作品に保存の入口ができたので使ってよい（C-3b）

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
    assert.deepEqual(genRequests.map((r) => `${r.method} ${r.pathname}${r.search}`), ['GET /api/gen/mesh-works?limit=50', 'GET /api/gen/assets?limit=50'], '作品一覧を開いたときのメッシュの作品の読み取り（C-2b）と、一覧の読み取りだけ');
    const text = await page.locator('#assets').innerText();
    assert.match(text, /生成したメッシュ/);
    assert.match(text, /猫の置物/);
    assert.match(text, /模擬の形/);
    assert.equal((text.match(/模擬/g) ?? []).length, 1, '模擬の注記は見出しの下に 1 回だけ');
    assert.match(text, /三角形/);
    assert.doesNotMatch(text, NOT_ALLOWED);
    await page.locator('#assets .asset-row button.open').first().tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    assert.equal(await page.evaluate(() => window.__form.state().genResult), true);
    assert.match(await page.locator('#gen-subtitle .sub-long').textContent(), /生成したメッシュ: 猫の置物/);

    assert.equal(await page.locator('#assets').evaluate((el) => el.open), false);
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
    const after = genRequests.slice(2).map((r) => `${r.method} ${r.pathname.replace(id, ':id')}${r.search}`);
    assert.deepEqual(after, ['GET /api/gen/assets/:id?recheck=1', 'GET /api/gen/assets/:id/preview', 'GET /api/gen/assets/:id?recheck=1'], '書き込み（POST・PUT）は 1 つも送らない（大きさ未指定の形は確定の対象ではない）');
    assert.ok(after.every((r) => !r.startsWith('PUT') && !r.includes('model.')), '操作の PUT・書き出しはしない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('2. broken の行は「開けません」で押せない / more の注記 / サーバーの文字列は文字として描く', async () => {
  const id = await make(2);
  const broken = '11111111-1111-4111-8111-111111111111';
  const { context, page, problems, genRequests } = await openApp();
  try {
    await page.route('**/api/gen/assets?*', (route) => route.fulfill(json(200, { assets: [row(id, { name: '<img src=x onerror=alert(1)>' }), { id: broken, broken: true }, row('66666666-6666-4666-8666-666666666666', { mock: false, name: '実の形' })], more: true })));
    await gotoApp(page);
    await openList(page);
    assert.equal(await page.locator('#assets .asset-row').count(), 3);
    assert.equal(await page.locator('#assets .asset-row button').count(), 1, '押せるのは、壊れていない模擬の行だけ');
    assert.match(await page.locator('#assets .asset-row.broken').first().innerText(), /読み込めない項目\s+データが壊れているため開けません/);
    assert.match(await page.locator('#assets .asset-row.broken').nth(1).innerText(), /実の形[\s\S]*表示できない形式です/);
    assert.equal(await page.locator('#assets img').count(), 0, 'HTML として解釈しない');
    assert.match(await page.locator('#assets').innerText(), /<img src=x onerror=alert\(1\)>/);
    assert.match(await page.locator('.asset-more').innerText(), /新しい 50 件を表示しています。それより古いものはここには出ません。/);
    const lines = await page.evaluate(() => { const m = document.querySelector('.asset-more'); const prev = m.previousElementSibling; return { top: getComputedStyle(m).borderTopWidth, prevBottom: getComputedStyle(prev).borderBottomWidth }; });
    assert.equal(lines.top, '0px', 'more の注記の上に二重の線を引かない');
    await page.locator('#assets .asset-row.broken').first().tap({ force: true });
    await page.locator('#assets .asset-row.broken').nth(1).tap({ force: true });
    assert.equal(genRequests.filter((r) => r.pathname.includes(broken) || r.pathname.includes('66666666')).length, 0);
    assert.equal(await page.evaluate(() => window.__form.state().genResult), false);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('3. 空の表示 / 読み込み失敗と再試行 / 応答全体の形が違えば失敗として扱う', async () => {
  const { context, page, problems } = await openApp();
  try {
    let mode = 'empty';
    await page.route('**/api/gen/assets?*', (route) => {
      if (mode === 'empty') return route.fulfill(json(200, { assets: [], more: false }));
      if (mode === 'fail') return route.fulfill(json(500, { error: { code: 'x', message: 'boom' } }));
      if (mode === 'shape') return route.fulfill(json(200, { assets: {}, more: false }));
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
    await page.route(new RegExp(`/api/gen/assets/${id}\\?recheck=1`), (route) => route.fulfill(json(200, { asset: { id } })));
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

const many = (n) => Array.from({ length: n }, (_, i) => row(`77777777-7777-4777-8777-${String(i).padStart(12, '0')}`, { name: `形 ${i}` }));

test('6. 開けなかった理由は、50 件の一覧でも画面の中に墨色で出る（見出しの下に貼り付く）。開いている間は行に「開いています…」・ほかの行は押せない', async () => {
  const list = many(50);
  const { context, page, problems } = await openApp();
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/api/gen/assets?*', (route) => route.fulfill(json(200, { assets: list, more: true })));
    await page.route(new RegExp(`/api/gen/assets/${list[0].id}\\?recheck=1`), (route) => route.fulfill(json(200, { asset: { id: list[0].id } })));
    await page.route(new RegExp(`/api/gen/assets/${list[0].id}/preview`), async (route) => { await gate; await route.fulfill(json(404, { error: { code: 'not_found', message: '見つかりません' } })); });
    await gotoApp(page);
    await openList(page);
    await page.locator('#assets .asset-row button.open').first().tap();
    await page.waitForSelector('#assets .asset-row[aria-busy=true]');
    assert.match(await page.locator('#assets .asset-row[aria-busy=true]').innerText(), /開いています…/);
    assert.equal(await page.locator('#assets .asset-row button.open:disabled').count(), 49, 'ほかの行は押せない');
    release();
    await page.waitForSelector('#assets-status:not([hidden])');
    assert.equal(await page.locator('#assets .asset-row button.open:disabled').count(), 0);
    await page.locator('#assets .asset-row').last().scrollIntoViewIfNeeded(); // 一覧の末尾まで進めても理由は見える
    const box = await page.locator('#assets-status').evaluate((el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return { top: r.top, bottom: r.bottom, vh: innerHeight, color: s.color, size: s.fontSize }; });
    assert.ok(box.top >= 0 && box.bottom <= box.vh, JSON.stringify(box));
    assert.notEqual(box.color, await page.evaluate(() => getComputedStyle(document.querySelector('.fine')).color), '灰色ではなく墨色');
    assert.equal(box.size, '14px');
    assert.match(await page.locator('#assets-status').innerText(), /見つかりません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('7. 一覧を閉じたあとに遅れて返った preview では、結果の画面に入らない', async () => {
  const list = [row(await make(7))]; // 実在する資産（遅れて返れば、本当に結果の画面に入れる）
  const { context, page, problems } = await openApp();
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/api/gen/assets?*', (route) => route.fulfill(json(200, { assets: list, more: false })));
    await page.route(new RegExp(`/api/gen/assets/${list[0].id}/preview`), async (route) => { await gate; await route.continue(); });
    await gotoApp(page);
    await openList(page);
    await page.locator('#assets .asset-row button.open').first().tap();
    await page.waitForSelector('#assets .asset-row[aria-busy=true]');
    await page.locator('#close-assets').tap();
    release();
    await page.waitForTimeout(600);
    assert.equal(await page.evaluate(() => window.__form.state().genResult), false);
    assert.equal(await page.locator('#mesh-ops').isVisible(), false);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('7b. 一覧を閉じたあとに遅れて返った再検査（recheck の GET）では、preview を呼ばず、結果の画面に入らない', async () => {
  const list = [row(await make(70))];
  const { context, page, problems, genRequests } = await openApp();
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/api/gen/assets?*', (route) => route.fulfill(json(200, { assets: list, more: false })));
    await page.route(new RegExp(`/api/gen/assets/${list[0].id}\\?recheck=1`), async (route) => { await gate; await route.continue(); });
    await gotoApp(page);
    await openList(page);
    await page.locator('#assets .asset-row button.open').first().tap();
    await page.waitForSelector('#assets .asset-row[aria-busy=true]');
    await page.locator('#close-assets').tap();
    release();
    await page.waitForTimeout(600);
    assert.equal(genRequests.filter((r) => r.pathname.endsWith('/preview')).length, 0, 'preview は呼ばない');
    assert.equal(await page.evaluate(() => window.__form.state().genResult), false);
    assert.equal(await page.locator('#mesh-ops').isVisible(), false);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('7c. 前の組み立ての失敗（preview が 504）を覚えていても、行を押せば再検査が先に走って開ける。再検査が 500 なら理由を出し、preview へ進まない', async () => {
  const id = await make(71);
  const { context, page, problems, genRequests } = await openApp();
  try {
    let rechecked = false;
    let failRecheck = false;
    await page.route('**/api/gen/assets?*', (route) => route.fulfill(json(200, { assets: [row(id)], more: false })));
    await page.route(new RegExp(`/api/gen/assets/${id}\\?recheck=1`), (route) => {
      if (failRecheck) return route.fulfill(json(500, { error: { code: 'internal', message: '再検査に失敗しました' } }));
      rechecked = true;
      return route.continue();
    });
    await page.route(new RegExp(`/api/gen/assets/${id}/preview`), (route) => (rechecked
      ? route.continue()
      : route.fulfill(json(504, { error: { code: 'task_timeout', message: '時間がかかりすぎました' } }))));
    await gotoApp(page);
    await openList(page);
    failRecheck = true;
    await page.locator('#assets .asset-row button.open').tap();
    await page.waitForSelector('#assets-status:not([hidden])');
    assert.match(await page.locator('#assets-status').innerText(), /再検査に失敗しました/);
    assert.equal(genRequests.filter((r) => r.pathname.endsWith('/preview')).length, 0, '再検査が失敗したら preview へ進まない');
    assert.equal(await page.evaluate(() => window.__form.state().genResult), false);
    failRecheck = false;
    await page.locator('#assets .asset-row button.open').tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    assert.equal(await page.evaluate(() => window.__form.state().genResult), true);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('8. 大きさを合わせて再読み込みしても、一覧から開き直せる。操作は残り、末尾の文は事実と合う。「詳細」に空の指示は出ない', async () => {
  const { context, page, problems } = await openApp();
  try {
    await gotoApp(page);
    await page.fill('#prompt', '猫の置物を作って');
    await page.click('#send');
    await page.waitForFunction(() => document.querySelectorAll('.msg.assistant').length > 0 && !window.__form.state().busy);
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await page.locator('#gen-ops').tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    assert.match(await page.locator('#ops-foot').innerText(), /作品一覧の「生成したメッシュ」から開き直せます/);
    await page.locator('#ops-kind').selectOption('scale');
    await page.locator('#ops-to').fill('80');
    await page.locator('#ops-add-scale').tap();
    await page.waitForSelector('#ops-list li');
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true);
    assert.equal(await page.evaluate(() => window.__form.state().genResult), false);
    await openList(page);
    await page.locator('#assets .asset-row button.open').first().tap();
    await page.waitForSelector('#mesh-ops[data-state=ready]');
    assert.equal(await page.locator('#ops-list li').count(), 1, '加工の操作が残っている');
    assert.equal(await page.locator('#ops-foot').innerText(), '作品に保存していない形も、作品一覧の「生成したメッシュ」から開き直せます。');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /開けなくなります/);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-detail').tap();
    await page.waitForSelector('#gen[open]');
    assert.equal(await page.locator('#gen-target').isHidden(), true, '指示が空のときは「」を出さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
