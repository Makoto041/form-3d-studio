// UI レビュー用のスクリーンショットを撮る（DESIGN.md「Acceptance」）。
//   npm run shots -- [出力先ディレクトリ]   既定は dist/screenshots
// Chromium による iPhone 相当画面の模擬であり、実機 Safari の画像ではない。
// 写っている 3D は実際のメッシュを WebGL で描いたもの。サーバーはモック・メモリ上の DB で起動する。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];

// [幅, 高さ, 模擬キーボードの高さ]。390×664 は Safari のツールバーが出ているときの表示領域、
// 320px は横にはみ出さないことの確認用。
const VIEWPORTS = [[390, 844, 336], [430, 932, 346], [390, 664, 300], [320, 568, 253]];
const outRoot = path.resolve(process.argv[2] || 'dist/screenshots');

const browser = await chromium.launch();
try {
  for (const [width, height, keyboard] of VIEWPORTS) {
    const server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:' }, { log: () => {} });
    const out = path.join(outRoot, `${width}x${height}`);
    fs.mkdirSync(out, { recursive: true });
    const context = await browser.newContext({ ...iphone, viewport: { width, height }, screen: { width, height }, deviceScaleFactor: 2, acceptDownloads: true });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.error(`pageerror (${width}): ${error.message}`));
    const shot = async (name) => {
      await page.waitForTimeout(500); // 開閉のアニメーションが終わるのを待つ
      await page.screenshot({ path: path.join(out, `${name}.png`) });
      const wide = await page.evaluate(() => [...document.querySelectorAll('body *')]
        .filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > document.documentElement.clientWidth + 0.5).length);
      if (wide) console.error(`横にはみ出す要素があります: ${width}px ${name}（${wide} 個）`);
    };
    const say = async (text) => {
      const count = await page.locator('.msg.assistant').count();
      await page.fill('#prompt', text);
      await page.click('#send');
      await page.waitForFunction((n) => document.querySelectorAll('.msg.assistant').length > n && !window.__form.state().busy, count);
    };
    const details = async (tab) => {
      if ((await page.evaluate(() => window.__form.state().mode)) !== 'details') await page.locator('#open-details').tap();
      await page.locator(`#tab-${tab}`).tap();
    };

    await page.goto(server.url);
    await page.waitForFunction(() => window.__form?.state().online === true);
    await shot('01-start');
    await say('直径15cmの鉢が入る鉢カバー、色はセージ');
    await shot('02-normal');
    await page.locator('#open-notes').tap();
    await shot('02b-notes');
    await page.locator('#close-notes').tap();
    await details('dims');
    await shot('03-details-dims');
    await details('material');
    await shot('04-details-material');
    await details('quality');
    await page.waitForSelector('#verdict');
    await shot('05-details-quality');
    await page.locator('#close-details').tap();
    await page.locator('#open-output').tap();
    await shot('07-export');
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId && !window.__form.state().dirty);
    await shot('07b-export-saved');
    await page.locator('#close-output').tap();
    await details('history');
    await shot('06-details-history');
    await page.locator('#close-details').tap();

    // キーボードの模擬: visualViewport の高さだけを縮め、空いた領域に灰色の板を置く。
    await page.locator('#prompt').focus();
    await page.locator('#prompt').fill('もう少し背を高く');
    await page.evaluate((kb) => {
      const visible = window.innerHeight - kb;
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => visible });
      window.visualViewport.dispatchEvent(new Event('resize'));
      const board = document.createElement('div');
      board.id = 'fake-keyboard';
      board.textContent = 'キーボード（模擬）';
      board.style.cssText = `position:fixed;left:0;right:0;bottom:0;height:${kb}px;background:#cfd2d8;color:#555;display:grid;place-items:center;font:14px system-ui;z-index:99`;
      document.body.append(board);
    }, keyboard);
    await shot('08-keyboard');
    await page.evaluate(() => {
      delete window.visualViewport.height;
      window.visualViewport.dispatchEvent(new Event('resize'));
      document.getElementById('fake-keyboard').remove();
      const prompt = document.getElementById('prompt');
      prompt.value = '';
      prompt.dispatchEvent(new Event('input'));
      prompt.blur();
    });

    await page.route('**/api/generate', (route) => route.fulfill({
      status: 402, contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'budget_exceeded', message: '今月の AI 予算の上限に達するため、AI 生成を停止しました。' } }),
    }));
    await page.fill('#prompt', '高さを150mmに');
    await page.click('#send');
    await page.waitForSelector('#note.error');
    await shot('09-error');
    await page.unroute('**/api/generate');

    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work');
    await shot('10-collection');
    await page.locator('#close-collection').tap();
    await page.locator('#open-menu').tap();
    await shot('11-menu');
    await page.keyboard.press('Escape');

    // ほかの形と、検証に注意があるときの既定の画面
    await page.locator('#note-action').tap();
    await page.waitForFunction(() => window.__form.state().spec.params.height === 150 && !window.__form.state().busy);
    await say('200x90x22のペントレー テラコッタ');
    await shot('12-tray');
    await say('この鉢に合う受け皿、色はアイボリー');
    await shot('13-saucer');
    await say('鉢カバーにして、直径100mm 高さ100mm チャコール');
    await page.waitForFunction(() => window.__form.state().quality !== null);
    await shot('14-quality-note');
    await context.close();

    if (width === 390 && height === 844) {
      // ホーム画面から起動したとき（上 47px・下 34px のセーフエリア）の模擬。Chromium の機能で env() の値だけを与える。
      const standalone = await browser.newContext({ ...iphone, viewport: { width, height }, screen: { width, height }, deviceScaleFactor: 2 });
      const safe = await standalone.newPage();
      try {
        await (await standalone.newCDPSession(safe)).send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } });
        await safe.goto(server.url);
        await safe.waitForFunction(() => window.__form?.state().online === true);
        await safe.waitForTimeout(500);
        await safe.screenshot({ path: path.join(out, '15-safe-area.png') });
      } catch (error) {
        console.error(`セーフエリアの模擬は撮れませんでした: ${error.message}`);
      }
      await standalone.close();
    }
    await server.close();
  }
} finally {
  await browser.close();
}
console.log(`スクリーンショットを ${outRoot} に保存しました（Chromium による模擬。実機ではありません）。`);
