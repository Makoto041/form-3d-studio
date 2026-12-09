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
async function openApp(url, viewport = null) {
  const context = await browser.newContext(viewport ? { ...iphone, viewport, screen: viewport } : iphone);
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
      assert.equal(await page.locator('#gen-alt').innerText(), '入力欄へ');
      assert.equal(await page.locator('#gen-decision').getAttribute('aria-live'), 'polite');
      assert.equal(await page.locator('#gen-run').count(), 0, '生成の操作はこの段階では出さない');
      assert.equal(await page.locator('#gen-offers').isVisible(), false);
      assert.equal(await page.locator('#gen-methods').evaluate((el) => el.open), false);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'gen-title');
      // 方式の一覧は閉じたまま開ける
      await page.locator('#gen-methods summary').tap();
      assert.ok((await page.locator('#gen-method-list li').allInnerTexts()).some((text) => text.includes('使える・模擬')));
      await checkSheet(page, `2 mock ${viewport ? '320' : '390'}`);
      // 「入力欄へ」: 文脈リンクから開いたときは、その指示を入力欄に入れず、フォーカスだけ移す
      await page.locator('#gen-alt').tap();
      assert.equal(await page.locator('#gen').evaluate((el) => el.open), false);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'prompt');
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
    assert.equal(await page.locator('#gen-run').count(), 0);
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
      assert.equal(await page.locator('#gen-run').count(), 0);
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
    assert.equal(await page.locator('#gen-run').count(), 0);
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
    assert.deepEqual(genRequests, []);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
