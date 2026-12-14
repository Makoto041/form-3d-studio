// 破棄の確認を出している間に、先に送っていた AI の返答が届いて設計に適用される場合の検証（Issue #62 の残り）。
//  a. 確認の間に設計が変わったら、破棄を実行せず（開かず・新規にせず）、短い文で知らせる。利用者が見ていない編集を黙って捨てない。
//  b. 確認のあとで別の作品へ移ったなら、前の作品向けの返答は適用しない（既存の守りの固定）。
// 順序は page.route の関門で決める。固定の待ちには頼らない。
// 鍵・外部通信・自宅サーバーなし。iPhone 相当の Chromium による模擬で、実機 Safari の確認ではない。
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

const formState = (page) => page.evaluate(() => window.__form.state());
const NOTE = '確認の間に変更が入ったため、まだ何もしていません。もう一度操作してください。';

async function createWork(name) {
  const spec = { ...defaultSpec(), name };
  const res = await fetch(`${server.url}/api/works`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ spec, source: 'manual', prompt: null, reply: null }) });
  return (await res.json()).work.id;
}

/** 未保存の編集（名前の変更）がある状態で、AI への送信を 1 件、返答を止めて待たせる。 */
async function setup() {
  const context = await browser.newContext({ ...iphone });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  await page.locator('#work-name').tap();
  await page.locator('#rename-input').fill('Edited 01');
  await page.locator('#rename-form button[type=submit]').tap();
  await page.waitForFunction(() => /Edited 01/.test(document.getElementById('work-name').innerText));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/generate', async (route) => { await gate; await route.continue(); });
  await page.fill('#prompt', '高さを150mmに');
  await page.click('#send');
  await page.waitForFunction(() => window.__form.state().busy === true);
  const before = (await formState(page)).spec.params.height;
  return { context, page, problems, release, before };
}

const ways = {
  サンプルを開く: async (page) => { await page.locator('#open-collection').tap(); await page.locator('[data-sample=modular]').tap(); },
  作品を開く: async (page) => { await page.locator('#open-collection').tap(); await page.locator('#work-list .work .open', { hasText: 'Race A' }).first().tap(); },
  新規: async (page) => { await page.locator('#open-collection').tap(); await page.locator('#new-work').tap(); },
};

for (const [label, act] of Object.entries(ways)) {
  test(`a. 確認の間に AI の返答が適用されたら、${label}を実行せず知らせる`, async () => {
    await createWork('Race A');
    const { context, page, problems, release, before } = await setup();
    try {
      await act(page);
      await page.waitForSelector('#confirm[open]');
      release();
      await page.waitForFunction((h) => window.__form.state().spec.params.height !== h, before); // 返答が適用された（確認は出たまま）
      await page.locator('#confirm-ok').tap();
      await page.waitForFunction((t) => document.getElementById('toast')?.innerText.includes(t), NOTE);
      const state = await formState(page);
      assert.notEqual(state.spec.params.height, before, '適用された AI の編集が残っている');
      assert.match(await page.locator('#work-name').innerText(), /Edited 01/);
      assert.equal(state.dirty, true);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('c. 確認の間に保存が終わり失うものが無くなったら、止めずにそのまま開く', async () => {
  const context = await browser.newContext({ ...iphone });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  try {
    await page.goto(server.url);
    await page.waitForFunction(() => window.__form?.state().online === true);
    await page.fill('#prompt', '高さを150mmに');
    await page.click('#send');
    await page.waitForFunction(() => !window.__form.state().busy && window.__form.state().spec.params.height === 150);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route(/\/api\/works$/, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    });
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.locator('#close-output').tap();
    await page.locator('#open-collection').tap();
    await page.locator('[data-sample=modular]').tap();
    await page.waitForSelector('#confirm[open]');
    release();
    await page.waitForFunction(() => window.__form.state().workId !== null && window.__form.state().dirty === false); // 保存の応答が届いた（確認は出たまま）
    await page.locator('#confirm-ok').tap();
    await page.waitForFunction(() => /サンプル/.test(document.body.innerText));
    assert.equal(await page.evaluate(() => document.getElementById('toast')?.hidden !== false), true, '止めた知らせが出ていない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('b. 確認のあとで別の作品へ移ったら、前の作品向けの返答は適用しない', async () => {
  await createWork('Race A');
  const { context, page, problems, release } = await setup();
  try {
    await ways.サンプルを開く(page);
    await page.waitForSelector('#confirm[open]');
    await page.locator('#confirm-ok').tap();
    await page.waitForFunction(() => /サンプル/.test(document.body.innerText));
    const opened = await formState(page);
    release();
    await page.waitForFunction(() => !window.__form.state().busy);
    const after = await formState(page);
    assert.deepEqual(after.spec, opened.spec, '開いたサンプルは書き換わらない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
