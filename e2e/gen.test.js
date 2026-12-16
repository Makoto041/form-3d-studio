// 生成方式の提案（Issue #19 PR-A）の通し確認: iPhone 相当の画面で、入口 → シート → 状態の表示まで。
// 読むだけの機能なので、/api/gen/jobs は一度も呼ばれず、approval は一度も送られないことも確かめる。
// 鍵・外部通信なし（サーバーは一時ポート・メモリ上の DB）。Chromium による模擬で、実機 Safari の確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/index.js';
import { startStaticServer } from '../scripts/serve-static.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SMALL = { width: 320, height: 568 };

let server;
let offServer;
let site;
let dir;
let browser;
before(async () => {
  server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:' }, { log: () => {} });
  // 自由造形を切った環境（シナリオ 7）
  offServer = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:', FORM_GEN_CREATIVE: 'off' }, { log: () => {} });
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'form-gen-e2e-'));
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'scripts/build-static.js'), path.join(dir, 'site')], { stdio: 'pipe' });
  site = await startStaticServer({ dir: path.join(dir, 'site') });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
  await offServer?.close();
  await site?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

/** 画面を開き、/api/gen/* へのすべての要求を記録する。 */
async function openApp(url, viewport = null, setup = null) {
  const context = await browser.newContext({ ...(viewport ? { ...iphone, viewport, screen: viewport } : iphone), ...(setup ? { serviceWorkers: 'block' } : {}) });
  if (setup) await setup(context); // 読み込み前に仕込む（WebGL なし・カーネル読み込み失敗など）
  const page = await context.newPage();
  const problems = [];
  const genRequests = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/gen/')) genRequests.push({ method: request.method(), pathname, body: request.postData() });
  });
  await page.goto(url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { context, page, problems, genRequests };
}

async function say(page, text) {
  const count = await page.locator('.msg.assistant').count();
  await page.fill('#prompt', text);
  await page.click('#send');
  await page.waitForFunction((n) => document.querySelectorAll('.msg.assistant').length > n && !window.__form.state().busy, count);
}

const openFromMenu = async (page) => {
  await page.locator('#open-menu').tap();
  await page.locator('#menu-gen').tap();
};

/** どの状態でも守ること: 押せる要素は 44px 以上・横にはみ出さない・キーボードで #gen の中へ入れてフォーカスの輪が見える。 */
async function checkSheet(page, label) {
  const small = await page.evaluate(() => [...document.querySelectorAll('#gen button, #gen summary, #gen a, #gen [role=button]')]
    .filter((el) => el.getClientRects().length)
    .map((el) => ({ id: el.id || el.tagName, box: el.getBoundingClientRect() }))
    .filter(({ box }) => box.width < 43.5 || box.height < 43.5)
    .map(({ id, box }) => `${id} ${Math.round(box.width)}x${Math.round(box.height)}`));
  assert.deepEqual(small, [], `${label}: 44px 未満の押せる要素`);
  const wide = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const sheet = document.getElementById('gen');
    const over = [...sheet.querySelectorAll('*')].filter((el) => el.getClientRects().length && (el.getBoundingClientRect().right > width + 0.5 || el.getBoundingClientRect().left < -0.5)).map((el) => el.id || el.tagName);
    return { over, page: document.documentElement.scrollWidth - width, sheet: sheet.scrollWidth - sheet.clientWidth };
  });
  assert.deepEqual(wide, { over: [], page: 0, sheet: 0 }, `${label}: 横へのはみ出し`);
  await page.locator('#gen-title').focus();
  await page.keyboard.press('Tab');
  const ring = await page.evaluate(() => {
    const el = document.activeElement;
    const style = getComputedStyle(el);
    return { inside: Boolean(el.closest('#gen')), outline: parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== 'none', focusVisible: el.matches(':focus-visible') };
  });
  assert.deepEqual(ring, { inside: true, outline: true, focusVisible: true }, `${label}: フォーカスの輪`);
}

/** 通知（#gen-status）は、操作（#gen-alt）より DOM で上にある（読み上げも同じ順）。 */
const statusBeforeAlt = (page) => page.evaluate(() => Boolean(document.getElementById('gen-status').compareDocumentPosition(document.getElementById('gen-alt')) & Node.DOCUMENT_POSITION_FOLLOWING));
const genState = (page) => page.locator('#gen').getAttribute('data-state');

test('1. 精密設計の動線は変わらない: 寸法の指示はそのまま適用され、/api/gen/* への要求は 0 件で、文脈リンクも出ない', async () => {
  const { context, page, problems, genRequests } = await openApp(server.url);
  try {
    await say(page, '高さを150mmに');
    assert.equal((await page.evaluate(() => window.__form.state())).spec.params.height, 150);
    assert.notEqual(await page.locator('#note-action').innerText(), '方式を見る');
    // 入力欄・送信・添付には何も足していない
    assert.equal(await page.locator('#composer > *').count(), 4); // 添付・ファイル入力・入力欄・送信（変更前と同じ）
    assert.deepEqual(genRequests, []);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('2. 文脈の入口: 「変更なし」の後に「方式を見る」→ 模擬の提案（理由・札・費用の行）。jobs は呼ばない', async () => {
  for (const viewport of [null, SMALL]) {
    const { context, page, problems, genRequests } = await openApp(server.url, viewport);
    try {
      const specBefore = JSON.stringify((await page.evaluate(() => window.__form.state())).spec);
      await say(page, '猫の置物を作って');
      assert.equal(await page.locator('#note .badge').innerText(), '変更なし');
      assert.equal(await page.locator('#note-action').innerText(), '方式を見る');
      assert.equal(await page.locator('#note-action').getAttribute('aria-label'), 'この指示に合う生成方式を見る');
      // 320×568 でも、メモの見出し（Studio note）は切れない
      assert.deepEqual(await page.evaluate(() => {
        const heading = document.querySelector('h2.label:has(.label-text)');
        const text = heading.querySelector('.label-text');
        return { heading: heading.scrollWidth <= heading.clientWidth, text: text.scrollWidth <= text.clientWidth };
      }), { heading: true, text: true }, `見出しが切れる ${viewport ? '320' : '390'}`);
      assert.deepEqual(genRequests, [], '開く前は /api/gen/* を呼ばない');
      const box = await page.locator('#note-action').boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44);
      await page.locator('#note-action').tap();
      await page.waitForSelector('#gen[data-state=mock]');
      assert.equal(await page.locator('#gen-method-name').innerText(), '自由造形（模擬）');
      assert.equal(await page.locator('#gen-method-mock').innerText(), '模擬');
      assert.match(await page.locator('#gen-target').innerText(), /猫の置物を作って[\s\S]*直前の指示/);
      assert.ok((await page.locator('#gen-reasons li').allInnerTexts()).some((text) => text.includes('模擬')));
      assert.equal(await page.locator('#gen-cost').innerText(), '費用はかかりません。外部へは送りません。');
      assert.equal(await page.locator('#gen-foot').innerText(), '方式の判定は、決まった規則による模擬です（AI は使っていません）。');
      assert.equal(await page.locator('#gen-desc').innerText(), '決まった形を返す模擬の方式です。指示の内容は形に反映されません。');
      assert.equal(await page.locator('#gen-next').innerText(), 'いまは精密設計で作れます。寸法や形を言葉で指定してください（例: 直径120mmの鉢）。');
      assert.equal(await page.locator('#gen-alt').isVisible(), false, '操作は #gen-run の 1 つだけ');
      assert.equal(await page.locator('#gen-decision').getAttribute('aria-live'), 'polite');
      assert.equal(await page.locator('#gen-run').innerText(), '模擬の形を表示');
      assert.equal(await page.locator('#gen-run').getAttribute('aria-disabled'), null);
      assert.equal(genRequests.filter((r) => r.pathname === '/api/gen/jobs').length, 0, '押すまで jobs は 0 件');
      assert.equal(await page.locator('#gen-offers').isVisible(), false);
      assert.equal(await page.locator('#gen-methods').evaluate((el) => el.open), false);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'gen-title');
      // 方式の一覧は閉じたまま開ける
      await page.locator('#gen-methods summary').tap();
      assert.ok((await page.locator('#gen-method-list li').allInnerTexts()).some((text) => text.includes('使える・模擬')));
      await checkSheet(page, `2 mock ${viewport ? '320' : '390'}`);
      // 閉じても jobs は呼ばれず、入力欄にも指示は入らない（文脈リンクから開いたときは、その指示がすでに「変更なし」になっている）
      await page.locator('#close-gen').tap();
      assert.equal(await page.locator('#gen').evaluate((el) => el.open), false);
      assert.equal(await page.inputValue('#prompt'), '');
      // 閉じても設計は変わらず、jobs は一度も呼ばれない
      assert.equal(JSON.stringify((await page.evaluate(() => window.__form.state())).spec), specBefore);
      assert.deepEqual(genRequests.map((r) => `${r.method} ${r.pathname}`), ['POST /api/gen/plan']);
      assert.deepEqual(JSON.parse(genRequests[0].body), { prompt: '猫の置物を作って', hasImage: false });
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  }
});

test('4. メニューの入口: 入力欄の指示が精密設計と判定され、生成の操作は無く、入力欄へ戻れる。空のときは入力欄へ案内する', async () => {
  const { context, page, problems, genRequests } = await openApp(server.url);
  try {
    // 空: 要求を出さずに案内する
    await openFromMenu(page);
    assert.equal(await genState(page), 'empty');
    assert.equal(genRequests.length, 0);
    assert.match(await page.locator('#gen-status').innerText(), /入力欄に書いてから/);
    assert.equal(await page.locator('#gen-status').getAttribute('role'), 'status');
    assert.equal(await statusBeforeAlt(page), true);
    assert.equal(await page.locator('#gen-status').evaluate((el) => parseFloat(getComputedStyle(el).borderLeftWidth)), 0, '空の案内は失敗の書式にしない');
    await checkSheet(page, '4 empty');
    await page.locator('#gen-alt').tap();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'prompt');

    await page.fill('#prompt', '直径120mmの鉢');
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=precision]');
    assert.equal(await page.locator('#gen-method-name').innerText(), '精密設計');
    assert.equal(await page.locator('#gen-method-mock').isVisible(), false);
    assert.match(await page.locator('#gen-target').innerText(), /入力欄の指示/);
    assert.equal(await page.locator('#gen-run').isVisible(), false);
    await checkSheet(page, '4 precision');
    await page.keyboard.press('Escape'); // Tab で動いたフォーカスはそのままシートを閉じられる
    assert.equal(await page.locator('#gen').evaluate((el) => el.open), false);
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=precision]');
    await page.locator('#gen-alt').tap();
    assert.equal(await page.locator('#gen').evaluate((el) => el.open), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'prompt');
    assert.equal(await page.inputValue('#prompt'), '直径120mmの鉢', '入力欄の文字は残り、自動では送らない');
    assert.equal((await page.evaluate(() => window.__form.state())).busy, false);
    assert.deepEqual(genRequests.map((r) => r.pathname), ['/api/gen/plan', '/api/gen/plan']);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('4b. 入力欄が空なら直前の利用者の指示を評価する。添付があれば hasImage を送る（画像そのものは送らない）', async () => {
  const { context, page, genRequests } = await openApp(server.url);
  try {
    await say(page, '猫の置物を作って');
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=mock]');
    assert.match(await page.locator('#gen-target').innerText(), /猫の置物を作って[\s\S]*直前の指示/);
    await page.locator('#close-gen').tap();
    // 画像の添付は入力欄の指示のときだけ「送らない」と明示し、要求には真偽だけを載せる
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    await page.setInputFiles('#attach-input', { name: 'a.png', mimeType: 'image/png', buffer: png });
    await page.waitForFunction(() => window.__form.state().attached);
    await page.fill('#prompt', 'ドラゴンのフィギュア');
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=mock], #gen[data-state=degraded]');
    assert.match(await page.locator('#gen-target').innerText(), /参考画像は送りません/);
    const last = genRequests.at(-1);
    assert.deepEqual(JSON.parse(last.body), { prompt: 'ドラゴンのフィギュア', hasImage: true });
    assert.ok(!last.body.includes('data'));
  } finally { await context.close(); }
});

/** 有料の方式の提案を模した plan の応答（ultra の offer 2 件: 使えるものと予算超過）。 */
function paidPlan() {
  const decision = { providerId: 'mock-creative', tier: 'creative', label: '自由造形（模擬）', output: 'mesh', paid: false, estimatedUsd: 0, mock: true };
  const offer = (providerId, label, blocked) => ({ providerId, tier: 'ultra', label, estimatedUsd: 0.4, sendsDataOut: true, requires: 'approval', blocked });
  const provider = (id, tier, label, extra) => ({ id, tier, tierLabel: label, label, output: 'mesh', accepts: { text: true, image: false }, paid: false, estimatedUsd: 0, available: true, unavailableReason: null, mock: false, sendsDataOut: false, ...extra });
  return {
    intent: { need: 'freeform', dimensionCritical: false, quality: 'high', reasons: [] },
    route: { decision, wanted: 'ultra', degraded: true, reasons: ['自由な造形の依頼です', 'この環境の自由造形は模擬です'], offers: [offer('paid-a', '有料 A', null), offer('paid-b', '有料 B', { code: 'over_budget', message: '今月の予算の残り（$0.10）を超えます。' })], approvalRejected: null },
    providers: [provider('precision', 'precision', '精密設計'), provider('mock-creative', 'creative', '自由造形（模擬）', { mock: true }), provider('paid-a', 'ultra', '有料 A', { paid: true, estimatedUsd: 0.4, sendsDataOut: true }), provider('paid-b', 'ultra', '有料 B', { paid: true, estimatedUsd: 0.4, sendsDataOut: true })],
    intentBy: 'mock-rules',
  };
}

test('5. 有料の方式は起動できない: 行の中に押せる要素は 0、jobs・approval を含む要求は 0 件', async () => {
  for (const viewport of [null, SMALL]) {
    const { context, page, problems, genRequests } = await openApp(server.url, viewport);
    try {
      await page.route('**/api/gen/plan', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(paidPlan()) }));
      await page.fill('#prompt', '高品質なドラゴンの彫刻');
      await openFromMenu(page);
      await page.waitForSelector('#gen[data-state=degraded]');
      assert.equal(await page.locator('#gen-degraded').innerText(), '自由造形（有料）の代わりに、この方式を提案します。');
      assert.equal(await page.locator('#gen-method-mock').innerText(), '模擬');
      assert.equal(await page.locator('#gen-offers h3').innerText(), '有料の方式');
      const rows = page.locator('#gen-offer-list li');
      assert.equal(await rows.count(), 2);
      assert.equal(await page.locator('#gen-offer-list button, #gen-offer-list a, #gen-offer-list [role=button], #gen-offer-list [tabindex], #gen-offer-list input, #gen-offer-list summary').count(), 0);
      const texts = await rows.allInnerTexts();
      assert.match(texts[0], /有料 A[\s\S]*有料[\s\S]*外部へ送信[\s\S]*見積もり \$0\.40[\s\S]*毎回の承認が必要なため、この画面からは使えません。/);
      assert.match(texts[1], /利用不可: 今月の予算の残り（\$0\.10）を超えます。/);
      // 起動できるのは、無料で形を返す「模擬」の 1 つだけ（有料の行は押せる要素を持たない）
      assert.equal(await page.locator('#gen-run').innerText(), '模擬の形を表示');
      // 行を押しても何も起きない
      await rows.first().click();
      await page.locator('#gen-methods summary').tap();
      assert.ok((await page.locator('#gen-method-list li').allInnerTexts()).filter((t) => t.includes('有料・この画面からは使えません')).length === 2);
      await checkSheet(page, `5 offers ${viewport ? '320' : '390'}`);
      assert.deepEqual(genRequests.filter((r) => r.pathname !== '/api/gen/plan'), []);
      assert.deepEqual(genRequests.filter((r) => /approval|preference/.test(r.body ?? '')), []);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  }
});

test('5b. 通信の失敗: plan が 404 なら利用不可、通信が切れていれば接続なし（もう一度試すで取り直せる）。古い応答は捨てる', async () => {
  const { context, page, problems } = await openApp(server.url, SMALL);
  try {
    await page.route('**/api/gen/plan', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { code: 'not_found', message: 'API が見つかりません。' } }) }));
    await page.fill('#prompt', '猫の置物');
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=unavailable]');
    assert.match(await page.locator('#gen-status').innerText(), /利用不可[\s\S]*このサーバーでは生成方式の提案を使えません。/);
    assert.equal(await page.locator('#gen-status').getAttribute('role'), 'alert');
    assert.equal(await page.locator('#gen-alt').isVisible(), false);
    await checkSheet(page, '5b unavailable');
    await page.locator('#close-gen').tap();

    await page.unroute('**/api/gen/plan');
    await page.route('**/api/gen/plan', (route) => route.abort('connectionreset'));
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=offline]');
    assert.match(await page.locator('#gen-status').innerText(), /接続なし[\s\S]*サーバーに接続できないため、方式を確かめられません。/);
    assert.equal(await page.locator('#gen-alt').innerText(), 'もう一度試す');
    assert.equal(await page.locator('#gen-status').getAttribute('role'), 'alert');
    assert.equal(await statusBeforeAlt(page), true);
    await checkSheet(page, '5b offline');
    await page.keyboard.press('Escape');
    await page.unroute('**/api/gen/plan');
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=mock]');
    // 取り直し: 失敗から「もう一度試す」で復帰する
    await page.locator('#close-gen').tap();
    await page.route('**/api/gen/plan', (route) => route.abort('connectionreset'));
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=offline]');
    await page.unroute('**/api/gen/plan');
    await page.locator('#gen-alt').tap();
    await page.waitForSelector('#gen[data-state=mock]');

    // 古い応答（中断の経路を確かめている。中断されない遅い応答の破棄は test/gen-view.test.js の latestOnly で確かめる）:
    // 遅い応答の途中で閉じて別の指示を開くと、最初の応答は画面に出ない
    await page.locator('#close-gen').tap();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route('**/api/gen/plan', async (route) => {
      if (route.request().postData().includes('猫の置物')) { await held; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(paidPlan()) }); } else await route.continue();
    });
    await openFromMenu(page); // 入力欄は「猫の置物」（応答は止めてある）
    await page.waitForSelector('#gen[data-state=loading]');
    assert.equal(await page.locator('#gen-decision').getAttribute('aria-busy'), 'true');
    await page.locator('#close-gen').tap();
    await page.fill('#prompt', '直径120mmの鉢');
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=precision]');
    release();
    await page.waitForTimeout(300);
    assert.equal(await genState(page), 'precision');
    assert.equal(await page.locator('#gen-offers').isVisible(), false);
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_|404/.test(p)), []);
  } finally { await context.close(); }
});

test('5c. 失敗の分け方: 5xx は「失敗」＋もう一度試す、応答の形が違うときは再試行なし。方式の一覧は開くたびに閉じる', async () => {
  const { context, page, problems } = await openApp(server.url);
  try {
    await page.route('**/api/gen/plan', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: 'サーバーで問題が起きました。' } }) }));
    await page.fill('#prompt', '猫の置物');
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=failed-retry]');
    assert.equal(await page.locator('#gen-status .badge.solid').innerText(), '失敗');
    assert.match(await page.locator('#gen-status').innerText(), /方式を確かめられませんでした。サーバーで問題が起きました。/);
    assert.equal(await page.locator('#gen-status').getAttribute('role'), 'alert');
    assert.equal(await page.locator('#gen-alt').innerText(), 'もう一度試す');
    assert.equal(await statusBeforeAlt(page), true);
    await checkSheet(page, '5c failed-retry');
    await page.locator('#close-gen').tap();

    await page.unroute('**/api/gen/plan');
    await page.route('**/api/gen/plan', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ route: 'x' }) }));
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=failed]');
    assert.match(await page.locator('#gen-status').innerText(), /失敗[\s\S]*入力欄の指示を変えて、もう一度開いてください。/);
    assert.equal(await page.locator('#gen-alt').isVisible(), false, '再試行のボタンは出さない');
    assert.equal(await page.locator('#gen-status').getAttribute('role'), 'alert');
    await checkSheet(page, '5c failed');
    await page.locator('#close-gen').tap();

    await page.unroute('**/api/gen/plan');
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=mock]');
    assert.equal(await page.locator('#gen-status').getAttribute('role'), 'status');
    await page.locator('#gen-methods summary').tap();
    assert.equal(await page.locator('#gen-methods').evaluate((el) => el.open), true);
    await page.locator('#close-gen').tap();
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=mock]');
    assert.equal(await page.locator('#gen-methods').evaluate((el) => el.open), false, '開くたびに閉じた状態');
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_|500/.test(p)), []);
  } finally { await context.close(); }
});

test('7. 自由造形を切った環境: 精密設計に倒れたことと理由を出し、生成の操作は無い', async () => {
  const { context, page, problems, genRequests } = await openApp(offServer.url, SMALL);
  try {
    await say(page, '猫の置物を作って');
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=degraded]');
    assert.equal(await page.locator('#gen-method-name').innerText(), '精密設計');
    assert.equal(await page.locator('#gen-method-mock').isVisible(), false);
    assert.ok((await page.locator('#gen-reasons li').allInnerTexts()).some((t) => t.includes('この環境では自由造形の方式を使えない')));
    assert.equal(await page.locator('#gen-degraded').isVisible(), true);
    assert.equal(await page.locator('#gen-run').isVisible(), false);
    assert.equal(await page.locator('#gen-alt').innerText(), '入力欄へ戻る');
    assert.equal(await page.locator('#gen-cost').isVisible(), false, '精密設計に倒れたときは費用なしと書かない');
    assert.match(await page.locator('#gen-next').innerText(), /^いまは精密設計で作れます。/);
    await checkSheet(page, '7 degraded');
    assert.deepEqual(genRequests.map((r) => r.pathname), ['/api/gen/plan']);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('8. 静的版（サーバーなし）: メニューの入口は出ず、説明が出て、文脈リンクも出ない。/api/gen/* への要求は 0 件', async () => {
  const { context, page, problems, genRequests } = await openApp(site.url);
  try {
    await page.locator('#open-menu').tap();
    assert.equal(await page.locator('#menu-gen').isVisible(), false);
    assert.equal(await page.locator('#menu-gen').evaluate((el) => el.hidden), true);
    assert.equal(await page.locator('#menu .rows:visible').count(), 3, '空の区切りを残さない（元の 3 まとまり）');
    assert.match(await page.locator('#ai-detail').innerText(), /生成方式の提案と自由造形の模擬は、サーバー版だけの機能です。$/);
    await page.locator('#close-menu').tap();
    await say(page, '猫の置物を作って');
    assert.equal(await page.locator('#note .badge').innerText(), '変更なし');
    assert.notEqual(await page.locator('#note-action').innerText(), '方式を見る');
    // 書き出し（21-C）の入口も、静的版では出ない（模擬の形の画面に入れないため）
    assert.equal(await page.locator('#gen-ops, #ops-export-box, #ops-export-stl, #ops-export-glb').evaluateAll((els) => els.filter((el) => el.getClientRects().length).length), 0);
    assert.equal(await page.evaluate(() => window.__form.state().genResult), false);
    assert.deepEqual(genRequests, []);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- PR-B: 模擬の形の生成と結果の表示

const jobsOf = (genRequests) => genRequests.filter((r) => r.pathname === '/api/gen/jobs');
const design = (page) => page.evaluate(() => ({ state: window.__form.state(), draft: localStorage.getItem('form-studio-draft-v2'), keys: Object.keys(localStorage).sort() }));
const SERVER_BUSY = { status: 429, contentType: 'application/json', body: JSON.stringify({ error: { code: 'busy', message: '前の生成が終わっていません。少し待ってください。' } }) };

/** 「猫の置物を作って」を送り、文脈リンクから提案（mock）を開く。 */
async function openMock(page) {
  await say(page, '猫の置物を作って');
  await page.locator('#note-action').tap();
  await page.waitForSelector('#gen[data-state=mock]');
}

/**
 * 位置を比べてよい状態になるまで待つ。シートは開くとき translateY(28px) から上がってくる（`rise`、0.28 秒）ので、
 * 途中で測ると、別々の呼び出しで測った 2 つの要素の位置が動いた分だけずれる（隙間が負に見える）。
 * 待つ条件: 対象の中のアニメーションがすべて終わり、さらに連続する 2 フレームで位置が変わらないこと。
 * 位置を比べる assert は、待ったあとに measureRects で 1 回の evaluate の中で同時に測る。
 */
async function waitSettled(page, selector, targets) {
  await page.evaluate(async ({ selector, targets }) => {
    const root = document.querySelector(selector);
    await Promise.all(root.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {})));
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const read = () => targets.map((target) => { const r = document.querySelector(target).getBoundingClientRect(); return [r.x, r.y, r.width, r.height].join(); }).join('|');
    let before = read();
    for (let stable = 0, tries = 0; stable < 2; tries += 1) {
      if (tries > 120) throw new Error(`位置が落ち着かない: ${selector}`);
      await frame();
      const now = read();
      stable = now === before ? stable + 1 : 0;
      before = now;
    }
  }, { selector, targets });
}

/** 複数の要素の位置を、1 回の evaluate の中で同時に測る（測定の間に動かない）。 */
const measureRects = (page, selectors) => page.evaluate((list) => list.map((selector) => {
  const r = document.querySelector(selector).getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}), selectors);

test('3. 結果を表示して設計に戻る: 設計・下書き・undo は不変、保存・書き出し・編集は出ず、jobs の本体は 3 項目だけ', async () => {
  for (const viewport of [null, SMALL]) {
    const { context, page, problems, genRequests } = await openApp(server.url, viewport);
    try {
      await openMock(page);
      await page.waitForTimeout(700); // 下書きの保存を待つ
      const specLine = await page.locator('#spec-line').innerText();
      const before = await design(page);
      const stageBefore = await page.locator('#stage').boundingBox();
      const designProbe = await page.evaluate(() => window.__form.probe());
      assert.equal(jobsOf(genRequests).length, 0);
      await checkSheet(page, `3 mock ${viewport ? '320' : '390'}`);
      await page.locator('#gen-run').tap();
      await page.waitForSelector('#app[data-gen=result]');
      assert.equal(await page.locator('#gen').evaluate((el) => el.open), false, '結果の表示に入るとシートは閉じる');
      for (const id of ['composer', 'open-details', 'open-output', 'open-collection', 'open-menu', 'studio', 'work-name', 'spec-line', 'quality-note', 'note-action']) {
        assert.equal(await page.locator(`#${id}`).isVisible(), false, `${id} は結果の表示中は隠れる`);
      }
      for (const id of ['gen-dock', 'gen-back', 'gen-detail', 'gen-badge', 'gen-dims', 'reset-view', ...(viewport ? [] : ['open-preview'])]) assert.equal(await page.locator(`#${id}`).isVisible(), true, `${id} は出る`);
      assert.equal(await page.locator('#gen-badge').innerText(), '模擬');
      assert.equal(await page.locator('#gen-dims').innerText(), '大きさ未指定（単位なし）');
      // 背の低い画面（既定の 390×664）は短い副題、320×568 は副題なし。長い副題は 3h で確かめる
      if (viewport) assert.equal(await page.locator('#gen-subtitle').isVisible(), false);
      else assert.match(await page.locator('#gen-subtitle').innerText(), /^指示は形に反映されていません$/);
      assert.equal(await page.locator('#gen-dock-status').innerText(), '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります');
      assert.match(await page.locator('#gen-note').innerText(), /模擬[\s\S]*指示は形に反映されません/);
      assert.equal(await page.locator('#stage').getAttribute('aria-label'), '3D プレビュー（模擬の形。保存・書き出しはできません）');
      assert.match(await page.locator('#view').getAttribute('aria-label'), /^模擬の形です。/);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'view');
      assert.equal(await page.evaluate(() => /\d\s*mm/.test(document.getElementById('stage').innerText)), false, '大きさ未指定の形に mm を出さない');
      // 塗りのボタンは設計に戻るだけ。押せる要素は 44px 以上・横にはみ出さない
      const small = await page.evaluate(() => [...document.querySelectorAll('#gen-dock button')].filter((el) => el.getClientRects().length).map((el) => ({ id: el.id, box: el.getBoundingClientRect() })).filter(({ box }) => box.width < 43.5 || box.height < 43.5).map(({ id, box }) => `${id} ${Math.round(box.width)}x${Math.round(box.height)}`));
      assert.deepEqual(small, []);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
      assert.equal(await page.locator('#gen-dock .primary').count(), 1);
      // ステージの大きさは変わらず、実メッシュが描かれている
      const stageDuring = await page.locator('#stage').boundingBox();
      assert.deepEqual([stageDuring.width, stageDuring.height], [stageBefore.width, stageBefore.height]);
      const shown = await page.evaluate(() => window.__form.probe());
      assert.ok(shown.coverage > 0.02 && shown.triangles > 0, `模擬の形が描かれている（面積 ${shown.coverage}）`);
      assert.notEqual(shown.checksum, designProbe.checksum);
      // 設計・下書き・undo・版は、押す前と同じ
      await page.waitForTimeout(700);
      const during = await design(page);
      assert.equal(JSON.stringify(during.state.spec), JSON.stringify(before.state.spec));
      assert.equal(during.draft, before.draft);
      assert.deepEqual(during.keys, before.keys);
      assert.equal(during.state.undoCount, before.state.undoCount);
      assert.equal(during.state.redoCount, before.state.redoCount);
      assert.equal(during.state.versions, before.state.versions);
      assert.equal(during.state.technical, before.state.technical, '技術表示の設定は変えない（描画だけ一時的に切る）');
      assert.equal(during.state.mode, 'studio');
      // jobs の要求: 3 項目だけ。image・approval は無い
      const jobs = jobsOf(genRequests);
      assert.equal(jobs.length, 1);
      const body = JSON.parse(jobs[0].body);
      assert.deepEqual(Object.keys(body).sort(), ['idempotencyKey', 'prompt', 'providerId']);
      assert.equal(body.providerId, 'mock-creative');
      assert.ok(!/image|approval/.test(jobs[0].body));
      assert.deepEqual(genRequests.map((r) => `${r.method} ${r.pathname.replace(/[0-9a-f-]{36}/, ':id')}`), ['POST /api/gen/plan', 'POST /api/gen/jobs', 'GET /api/gen/assets/:id/preview'], '書き出し（model.stl）や保存は呼ばない');
      // 詳細
      await page.locator('#gen-detail').tap();
      await page.waitForSelector('#gen[data-state=result]');
      const detail = await page.locator('#gen-detail-list').innerText();
      assert.match(detail, /方式: 自由造形（模擬）/);
      assert.match(detail, /大きさ: 未指定（単位なし）/);
      assert.match(detail, /書き出し: できません（大きさ（mm）が決まっていません）/);
      assert.doesNotMatch(detail, /指定してください/, 'この画面でできない操作の指示は出さない');
      assert.match(detail, /未検証: /);
      assert.match(detail, /三角形 [\d,]+ 個/);
      assert.match(detail, /印刷できることを保証しません。/);
      assert.equal(await page.locator('#gen-run').isVisible(), false);
      await checkSheet(page, `3 result ${viewport ? '320' : '390'}`);
      await page.locator('#close-gen').tap();
      assert.equal(await page.locator('#app').getAttribute('data-gen'), 'result', '詳細を閉じても結果の表示のまま');
      // 設計に戻る（ボタン）
      await page.locator('#gen-back').tap();
      assert.equal(await page.locator('#app').getAttribute('data-gen'), null);
      assert.equal(await page.locator('#spec-line').innerText(), specLine);
      assert.equal(await page.locator('#gen-dock').isVisible(), false);
      for (const id of ['composer', 'open-details', 'open-output', 'open-collection', 'open-menu']) assert.equal(await page.locator(`#${id}`).isVisible(), true, `${id} が戻る`);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'note-action', '開いた要素へフォーカスが戻る');
      assert.match(await page.locator('#toast').innerText().catch(() => ''), /設計に戻りました。模擬の形は作品に保存していません。/);
      assert.equal(await page.locator('#stage').getAttribute('aria-label'), '3D プレビュー');
      const stageAfter = await page.locator('#stage').boundingBox();
      assert.deepEqual([stageAfter.width, stageAfter.height], [stageBefore.width, stageBefore.height]);
      const back = await page.evaluate(() => window.__form.probe());
      assert.equal(back.checksum, designProbe.checksum, '設計のメッシュが元どおり描き直された');
      const after = await design(page);
      assert.equal(JSON.stringify(after.state.spec), JSON.stringify(before.state.spec));
      assert.equal(after.draft, before.draft);
      assert.equal(after.state.undoCount, before.state.undoCount);
      // もう一度開くと「もう一度表示」。同じキーなので再生成しない（jobs は 1 件のまま）。Esc でも戻る
      await page.locator('#note-action').tap();
      await page.waitForSelector('#gen[data-state=mock]');
      assert.equal(await page.locator('#gen-run').innerText(), 'もう一度表示');
      await page.locator('#gen-run').tap();
      await page.waitForSelector('#app[data-gen=result]');
      assert.equal(jobsOf(genRequests).length, 1);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#app').getAttribute('data-gen'), null, 'Esc で設計に戻る');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'note-action');
      assert.equal(JSON.stringify((await design(page)).state.spec), JSON.stringify(before.state.spec));
      // 再読み込みすると設計の画面に戻り、結果は残らない
      await page.locator('#note-action').tap();
      await page.waitForSelector('#gen[data-state=mock]');
      await page.locator('#gen-run').tap();
      await page.waitForSelector('#app[data-gen=result]');
      await page.reload();
      await page.waitForFunction(() => window.__form?.state().online === true);
      assert.equal(await page.locator('#app').getAttribute('data-gen'), null);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  }
});

test('3b. 全画面: 結果の表示から全画面に入り、Esc はまず全画面だけを閉じ、次の Esc で設計に戻る', async () => {
  const { context, page, problems } = await openApp(server.url);
  try {
    await openMock(page);
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await page.locator('#open-preview').tap();
    await page.waitForFunction(() => window.__form.state().preview === true);
    // 全画面の間も「模擬」が見える（見出しが隠れるので、寸法の行に添える）
    assert.equal(await page.locator('#gen-dims .gen-dims-badge').isVisible(), true);
    assert.equal(await page.locator('#gen-dims .gen-dims-badge').innerText(), '模擬');
    assert.equal(await page.locator('#gen-dims').isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__form.state().preview === false);
    assert.equal(await page.locator('#gen-dims .gen-dims-badge').isVisible(), false, '全画面でなければ、見出しの札だけ（重ねて出さない）');
    assert.equal(await page.locator('#app').getAttribute('data-gen'), 'result', '全画面だけを閉じる');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#app').getAttribute('data-gen'), null);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('6. 待機・失敗・利用不可の区別: running は押せない形、busy は同じキー、gen_failed は新しいキー、invalid_output は再試行なし、404 は利用不可', async () => {
  const { context, page, problems, genRequests } = await openApp(server.url, SMALL);
  try {
    // running: 2 秒遅らせる。aria-disabled（disabled にはしない）で、押しても二重に送らない
    await page.route('**/api/gen/jobs', async (route) => { await new Promise((resolve) => setTimeout(resolve, 2000)); await route.continue(); });
    await openMock(page);
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#gen[data-state=running]');
    assert.equal(await page.locator('#gen-run').getAttribute('aria-disabled'), 'true');
    assert.equal(await page.locator('#gen-decision').getAttribute('aria-busy'), 'true', '待機中は #gen-decision も busy');
    assert.equal(await page.locator('#gen-run').evaluate((el) => el.disabled), false);
    assert.match(await page.locator('#gen-run').innerText(), /^模擬の形を作っています…/);
    assert.equal(await page.locator('#gen-cancel').isVisible(), false, '10 秒までは「待つのをやめる」を出さない');
    await page.locator('#gen-run').click({ force: true });
    await checkSheet(page, '6 running');
    await page.waitForSelector('#app[data-gen=result]');
    assert.equal(jobsOf(genRequests).length, 1, '待機中の押し直しは送らない');
    await page.locator('#gen-back').tap();
    await page.unroute('**/api/gen/jobs');

    // busy（429）: failed-retry。もう一度で送る冪等キーは同じ
    const keys = [];
    await page.route('**/api/gen/jobs', async (route) => { keys.push(JSON.parse(route.request().postData()).idempotencyKey); if (keys.length === 1) await route.fulfill(SERVER_BUSY); else await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ job: { status: 'failed', error: { code: 'gen_failed', message: '生成に失敗しました。' } } }) }); });
    await say(page, 'ネコのぬいぐるみを作って');
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#gen[data-state=failed-retry]');
    assert.equal(await page.locator('#gen-status .badge.solid').innerText(), '失敗');
    assert.match(await page.locator('#gen-status').innerText(), /前の生成が終わっていません。少し待ってから、もう一度押してください。/);
    assert.equal(await page.locator('#gen-status').getAttribute('role'), 'alert');
    assert.equal(await page.locator('#gen-run').innerText(), 'もう一度');
    assert.equal(await page.locator('#gen-run').isVisible(), true);
    await checkSheet(page, '6 busy');
    await page.locator('#gen-run').tap();
    // gen_failed の job: failed-retry。2 回目の要求のキーは同じ（busy の再試行）。次の再試行は新しいキー
    await page.waitForFunction(() => document.getElementById('gen-status').innerText.includes('生成に失敗しました。'));
    assert.equal(keys[1], keys[0], 'busy の再試行は同じ冪等キー');
    assert.equal(await genState(page), 'failed-retry');
    await page.locator('#gen-run').tap();
    await page.waitForTimeout(500);
    assert.equal(keys.length, 3);
    assert.notEqual(keys[2], keys[1], 'gen_failed の再試行は新しい冪等キー');
    assert.match(keys[2], /^[A-Za-z0-9_-]{8,64}$/);
    await page.unroute('**/api/gen/jobs');

    // invalid_output: failed。再試行のボタンは出さず、方式の提案からやり直すよう案内する
    await page.route('**/api/gen/jobs', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ job: { status: 'failed', error: { code: 'invalid_output', message: '出力が不正です。' } } }) }));
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#gen[data-state=failed]');
    assert.equal(await page.locator('#gen-run').isVisible(), false);
    assert.equal(await page.locator('#gen-alt').innerText(), '閉じる', '押せるものを残す（静かなボタン）');
    assert.equal(await page.locator('#gen-alt').getAttribute('class'), 'quiet wide');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'gen-status', '消えた #gen-run からフォーカスが body に落ちない');
    assert.match(await page.locator('#gen-status').innerText(), /失敗[\s\S]*方式の提案からやり直してください。/);
    assert.equal(await page.locator('#gen-status').getAttribute('role'), 'alert');
    await checkSheet(page, '6 failed');
    await page.unroute('**/api/gen/jobs');

    // jobs が 404: 利用不可（札と理由。再試行なし）
    await page.route('**/api/gen/jobs', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { code: 'not_found', message: 'API が見つかりません。' } }) }));
    await page.locator('#close-gen').tap();
    await say(page, 'ウサギの置物を作って'); // 同じ指示では、直前の失敗（invalid_output）を覚えているため
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#gen[data-state=unavailable]');
    assert.match(await page.locator('#gen-status').innerText(), /利用不可[\s\S]*このサーバーでは模擬の形を作れません。/);
    assert.doesNotMatch(await page.locator('#gen-status').innerText(), /生成方式の提案/, 'plan の 404 の文とは分ける');
    assert.equal(await page.locator('#gen-run').isVisible(), false);
    await checkSheet(page, '6 unavailable');
    await page.unroute('**/api/gen/jobs');
    // 失敗のどの段階でも、設計は変わらない・結果の表示には入らない
    assert.equal(await page.locator('#app').getAttribute('data-gen'), null);
    assert.deepEqual(genRequests.filter((r) => /approval/.test(r.body ?? '') || /"image"/.test(r.body ?? '')), []);
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_|404|429/.test(p)), []);
  } finally { await context.close(); }
});

test('6b. 形のデータがおかしいときは描かずに失敗にする。10 秒を過ぎたら「待つのをやめる」', async () => {
  const { context, page, problems } = await openApp(server.url, SMALL);
  try {
    await openMock(page);
    // 面の添字が範囲外のメッシュ（サーバーの応答を書き換える）
    await page.route('**/api/gen/assets/*/preview', async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.mesh.f[0] = [0, 1, data.mesh.v.length + 5];
      await route.fulfill({ response, json: data });
    });
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#gen[data-state=failed]');
    assert.match(await page.locator('#gen-status').innerText(), /形のデータが想定と違うため、表示しません。/);
    assert.equal(await page.locator('#app').getAttribute('data-gen'), null, '描かない');
    assert.equal(await page.locator('#gen-run').isVisible(), false);
    await page.unroute('**/api/gen/assets/*/preview');
    await page.locator('#close-gen').tap();
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=failed]'); // 同じ指示・同じ方式の間は、失敗を覚えている
    await page.locator('#close-gen').tap();
    await say(page, 'ウサギの置物を作って');
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    // 待つのをやめる
    await page.route('**/api/gen/jobs', async (route) => { await new Promise((resolve) => setTimeout(resolve, 14000)); await route.abort('failed').catch(() => {}); });
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#gen[data-state=running]');
    await page.waitForSelector('#gen-cancel', { state: 'visible', timeout: 13000 });
    assert.match(await page.locator('#gen-run').innerText(), /（1\d 秒）/);
    await checkSheet(page, '6b running 10s');
    await page.locator('#gen-cancel').tap();
    assert.equal(await genState(page), 'mock');
    assert.match(await page.locator('#gen-status').innerText(), /サーバー側の処理は止まりません。/);
    assert.equal(await page.locator('#gen-run').getAttribute('aria-disabled'), null);
    assert.match(await page.locator('#gen-status').innerText(), /もう一度押すと、続きの結果を受け取ります。/);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'gen-status', '消えた「待つのをやめる」からフォーカスが body に落ちない');
    assert.equal(await page.locator('#app').getAttribute('data-gen'), null);
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_|ABORTED/.test(p)), []);
  } finally { await context.close(); }
});

const jsonRoute = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const stageHeight = async (page) => Math.round((await page.locator('#stage').boundingBox()).height * 10) / 10;

test('6c. 同じキーの再試行で running が返る: 「まだ作っています」で同じキーを保つ。知らない code は出どころで分ける', async () => {
  const { context, page, problems } = await openApp(server.url, SMALL);
  try {
    await openMock(page);
    const keys = [];
    let mode = 'busy';
    await page.route('**/api/gen/jobs', async (route) => {
      keys.push(JSON.parse(route.request().postData()).idempotencyKey);
      if (mode === 'busy') return route.fulfill(SERVER_BUSY);
      if (mode === 'running') return route.fulfill(jsonRoute(200, { job: { id: 'j-1', status: 'running' } }));
      if (mode === 'weird-job') return route.fulfill(jsonRoute(200, { job: { status: 'failed', error: { code: 'weird_code', message: '知らない失敗' } } }));
      if (mode === 'weird-http') return route.fulfill(jsonRoute(500, { error: { code: 'weird_code', message: '知らない失敗' } }));
      return route.continue();
    });
    const press = async (next, count) => {
      mode = next;
      await page.locator('#gen-run').tap();
      await page.waitForFunction((n) => document.getElementById('gen').dataset.state !== 'running' && n, count);
      await page.waitForFunction(() => document.getElementById('gen').dataset.state !== 'running');
    };
    await press('busy', 1);
    assert.equal(await genState(page), 'failed-retry');
    // 同じキーの再試行で、処理中の job が返る → 再試行なしの失敗ではなく「待つ」扱い（同じキー・もう一度のボタン）
    await press('running', 2);
    assert.equal(keys[1], keys[0], 'running の再試行は同じ冪等キー');
    assert.equal(await genState(page), 'failed-retry');
    assert.match(await page.locator('#gen-status').innerText(), /まだ作っています。少し待ってから、もう一度押してください。/);
    assert.equal(await page.locator('#gen-run').innerText(), 'もう一度');
    // 失敗した job の知らない code → 次は新しいキー
    await press('weird-job', 3);
    assert.equal(keys[2], keys[1], 'running の次も同じキー');
    assert.equal(await genState(page), 'failed-retry');
    await press('weird-http', 4);
    assert.notEqual(keys[3], keys[2], '失敗した job の知らない code は新しいキー');
    // HTTP エラーの知らない code → 同じキー
    assert.equal(await genState(page), 'failed-retry');
    mode = 'real';
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    assert.equal(keys[4], keys[3], 'HTTP エラーの知らない code は同じキー');
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_|429|500/.test(p)), []);
  } finally { await context.close(); }
});

test('3c. AI の返答待ちでシートを開いても、返答が成功でも失敗でも、終われば「模擬の形を表示」が出る', async () => {
  for (const outcome of ['ok', 'fail']) {
    const { context, page, problems } = await openApp(server.url, SMALL);
    try {
      await page.route('**/api/generate', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (outcome === 'fail') await route.fulfill(jsonRoute(500, { error: { code: 'boom', message: '生成に失敗しました。' } }));
        else await route.continue();
      });
      await page.fill('#prompt', '猫の置物を作って');
      await page.click('#send');
      await page.waitForFunction(() => window.__form.state().busy);
      await openFromMenu(page);
      await page.waitForSelector('#gen[data-state=busy-ai]');
      assert.equal(await page.locator('#gen-run').isVisible(), false);
      assert.match(await page.locator('#gen-status').innerText(), /AI の返答を待っています/);
      await page.waitForSelector('#gen[data-state=mock]', { timeout: 10000 });
      assert.equal(await page.locator('#gen-run').isVisible(), true, `返答が ${outcome} で終わったあとにボタンが出る`);
      assert.equal(await page.locator('#gen-run').innerText(), '模擬の形を表示');
      assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_|500/.test(p)), []);
    } finally { await context.close(); }
  }
});

test('5d. decision が有料・模擬でないときは #gen-run を出さず、jobs も呼ばない', async () => {
  for (const patch of [{ paid: true, estimatedUsd: 0.4 }, { mock: false }]) {
    const { context, page, problems, genRequests } = await openApp(server.url, SMALL);
    try {
      await page.route('**/api/gen/plan', async (route) => {
        const response = await route.fetch();
        const data = await response.json();
        Object.assign(data.route.decision, patch);
        await route.fulfill({ response, json: data });
      });
      await page.fill('#prompt', '猫の置物を作って');
      await openFromMenu(page);
      await page.waitForFunction(() => !['loading', 'empty'].includes(document.getElementById('gen').dataset.state));
      assert.equal(await page.locator('#gen-run').isVisible(), false, JSON.stringify(patch));
      assert.deepEqual(jobsOf(genRequests), []);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  }
});

test('3d. 設計に戻ったとき設計の形がまだ無ければ、模擬の形をステージに残さない', async () => {
  const { context, page } = await openApp(server.url, null, (ctx) => ctx.route('**/manifold.wasm', (route) => route.abort()));
  try {
    await page.locator('#open-collection').tap();
    await page.locator('[data-sample=modular]').tap();
    await page.waitForFunction(() => window.__form.state().spec.name === 'Modular');
    assert.match(await page.locator('#stage-note').innerText(), /形状カーネル.*読み込めませんでした/);
    await openMock(page);
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    assert.ok((await page.evaluate(() => window.__form.probe())).coverage > 0.02, '模擬の形が描かれている');
    await page.locator('#gen-back').tap();
    assert.equal(await page.locator('#app').getAttribute('data-gen'), null);
    assert.equal((await page.evaluate(() => window.__form.probe())).coverage, 0, '設計の形が無いので、模擬の形を残さない');
    assert.match(await page.locator('#stage-note').innerText(), /形状カーネル.*読み込めませんでした/);
    assert.equal(await page.locator('#stage-note').isVisible(), true);
  } finally { await context.close(); }
});

test('3e. WebGL が使えない端末: 結果の表示中は「寸法の編集と書き出しは使えます」を出さず、戻れば元に戻る', async () => {
  const { context, page } = await openApp(server.url, null, (ctx) => ctx.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function getContext(type, ...rest) { return /webgl/i.test(type) ? null : original.call(this, type, ...rest); };
  }));
  try {
    assert.equal(await page.locator('#webgl-fallback').isVisible(), true);
    await openMock(page);
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    assert.equal(await page.locator('#webgl-fallback').isVisible(), false, '結果の表示中は、設計向けの文を出さない');
    assert.equal(await page.locator('#stage-note').innerText(), 'この端末では 3D 表示が使えないため、模擬の形は表示できません。');
    assert.equal(await page.locator('#gen-back').isVisible(), true);
    await page.locator('#gen-back').tap();
    assert.equal(await page.locator('#webgl-fallback').isVisible(), true, '戻れば設計向けの文が戻る');
  } finally { await context.close(); }
});

test('3f. 向き・高さが変わっても、結果のステージは同じ大きさの設計の画面と同じ高さで、見出しの位置もそろう', async () => {
  const { context, page, problems } = await openApp(server.url);
  try {
    await say(page, '猫の置物を作って');
    const title = (selector) => page.locator(selector).evaluate((el) => { const box = el.getBoundingClientRect(); return { top: Math.round(box.top * 10) / 10, size: getComputedStyle(el).fontSize }; });
    const sizes = [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 390, height: 664 }, { width: 320, height: 568 }];
    const enter = async () => {
      await page.locator('#note-action').tap();
      await page.waitForSelector('#gen[data-state=mock]');
      await page.locator('#gen-run').tap();
      await page.waitForSelector('#app[data-gen=result]');
    };
    const dockHeight = async (selector) => Math.round((await page.locator(selector).boundingBox()).height * 10) / 10;
    for (const size of sizes) {
      await page.setViewportSize(size);
      await page.waitForTimeout(250);
      const design = { stage: await stageHeight(page), dock: await dockHeight('#studio'), title: await title('#work-name') };
      await enter();
      await page.waitForTimeout(250);
      const result = { stage: await stageHeight(page), dock: await dockHeight('#gen-dock'), title: await title('.gen-h1 .title') };
      const label = `${size.width}x${size.height}`;
      assert.equal(result.stage, design.stage, `${label}: ステージの高さ`);
      assert.equal(result.dock, design.dock, `${label}: ドックの高さ`);
      assert.deepEqual(result.title, design.title, `${label}: 見出し（作品名の位置）`);
      assert.equal(await page.locator('#gen-note').evaluate((el) => el.scrollHeight <= el.clientHeight + 0.5), true, `${label}: 説明が切れない`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
      if (size.width === 390 && size.height === 844) {
        // 結果を見たまま向きを変える（px で固定していると潰れる）
        await page.setViewportSize({ width: 844, height: 390 });
        await page.waitForTimeout(300);
        const rotated = { stage: await stageHeight(page), dock: await dockHeight('#gen-dock') };
        await page.locator('#gen-back').tap();
        await page.waitForTimeout(250);
        assert.deepEqual(rotated, { stage: await stageHeight(page), dock: await dockHeight('#studio') }, '結果の表示のまま 844x390 に回したとき、同じ大きさの設計の画面と同じ');
        await page.setViewportSize(size);
        continue;
      }
      await page.locator('#gen-back').tap();
    }
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('6d. 再試行なしの失敗は覚えておく: 「閉じる」で閉じ、開き直しても #gen-run を出さず、指示が変われば解く', async () => {
  const { context, page, genRequests } = await openApp(server.url, SMALL);
  try {
    await openMock(page);
    await page.route('**/api/gen/jobs', (route) => route.fulfill(jsonRoute(200, { job: { status: 'failed', error: { code: 'invalid_output', message: '出力が不正です。' } } })));
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#gen[data-state=failed]');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'gen-status');
    await page.locator('#gen-alt').tap();
    assert.equal(await page.locator('#gen').evaluate((el) => el.open), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'note-action', '閉じたら開いた要素へ');
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=failed]');
    assert.equal(await page.locator('#gen-run').isVisible(), false, '同じ指示・同じ方式の間は、開き直しても再試行を出さない');
    assert.match(await page.locator('#gen-status').innerText(), /失敗[\s\S]*方式の提案からやり直してください。/);
    assert.equal(await page.locator('#gen-alt').innerText(), '閉じる');
    assert.equal(jobsOf(genRequests).length, 1);
    await checkSheet(page, '6d failed reopen');
    await page.locator('#close-gen').tap();
    // 指示が変わったら解く
    await page.unroute('**/api/gen/jobs');
    await say(page, 'ネコのぬいぐるみを作って');
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    assert.equal(await page.locator('#gen-run').isVisible(), true);
    assert.equal(await page.locator('#gen-run').innerText(), '模擬の形を表示');
  } finally { await context.close(); }
});

test('3g. 「もう一度表示」で入ったときは、今回開いた要素へフォーカスが戻る', async () => {
  const { context, page, genRequests } = await openApp(server.url, SMALL);
  try {
    await openMock(page);
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await page.locator('#gen-back').tap();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'note-action');
    await openFromMenu(page);
    await page.waitForSelector('#gen[data-state=mock]');
    assert.equal(await page.locator('#gen-run').innerText(), 'もう一度表示');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await page.locator('#gen-back').tap();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'open-menu', '今回開いた要素へ戻る');
    assert.equal(jobsOf(genRequests).length, 1);
  } finally { await context.close(); }
});

test('3h. 画面の細部: 小さい画面では費用の行を実行ボタンの直下に、背の低い画面の副題は肝心の文だけ、区切りの各部分は折り返さない', async () => {
  // 320×568: #gen-cost は #gen-run の直下
  {
    const { context, page } = await openApp(server.url, SMALL);
    try {
      await openMock(page);
      await waitSettled(page, '#gen', ['#gen-run', '#gen-cost']); // シートが開き終わってから測る（開く途中は両方が一緒に動く）
      const [run, cost] = await measureRects(page, ['#gen-run', '#gen-cost']);
      assert.ok(cost.y >= run.y + run.height - 0.5 && cost.y - (run.y + run.height) < 24, `費用の行が実行ボタンの直下（隙間 ${cost.y - run.y - run.height}）`);
      assert.ok(run.y + run.height <= 568, '#gen-run は画面内');
      await page.locator('#gen-run').tap();
      await page.waitForSelector('#app[data-gen=result]');
      for (const part of await page.locator('#gen-dock-status .part').all()) assert.equal(await part.evaluate((el) => el.getClientRects().length), 1, '語の途中で折り返さない');
    } finally { await context.close(); }
  }
  for (const [viewport, expected] of [[{ width: 390, height: 664 }, /^指示は形に反映されていません$/], [{ width: 390, height: 844 }, /^指示: 猫の置物を作って・内容は形に反映されていません$/]]) {
    const { context, page } = await openApp(server.url, viewport);
    try {
      await openMock(page);
      await page.locator('#gen-run').tap();
      await page.waitForSelector('#app[data-gen=result]');
      assert.match(await page.locator('#gen-subtitle').innerText(), expected, `${viewport.height}`);
      assert.equal(await page.locator('#gen-subtitle').evaluate((el) => el.scrollWidth <= el.clientWidth), true, '切れない');
    } finally { await context.close(); }
  }
});
