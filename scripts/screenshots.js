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
    await shot('01-start'); // 初回: 回転・拡大の手がかりが出ている
    // 空の状態: 保存した作品が無いときの作品一覧
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.empty-state');
    await shot('00-collection-empty');
    await page.locator('#close-collection').tap();
    // 返答待ち: 応答を止めて、待っているあいだの画面を撮る
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/api/generate', async (route) => { await gate; await route.fallback(); });
    await page.fill('#prompt', '直径15cmの鉢が入る鉢カバー、色はセージ');
    await page.click('#send');
    await page.waitForFunction(() => window.__form.state().busy);
    await shot('02a-pending');
    release();
    await page.waitForFunction(() => document.querySelectorAll('.msg.assistant').length > 0 && !window.__form.state().busy);
    await page.unroute('**/api/generate');
    await shot('02-normal');
    await page.locator('#open-notes').tap();
    await shot('02b-notes');
    await page.locator('#close-notes').tap();
    // 取り消したあと: 古い返答ではなく、いまの形との違いを出す
    await page.locator('#note-action').tap();
    await shot('02c-undone');
    await page.locator('#note-action').tap();
    // キーボード操作のフォーカス表示（Tab で移動）
    await page.locator('#open-collection').focus();
    await page.keyboard.press('Tab');
    await shot('16-focus');
    await page.evaluate(() => document.activeElement?.blur());
    // 全画面プレビュー（背の低い画面では入口がメニューの中にある）
    if (await page.locator('#open-preview').isVisible()) await page.locator('#open-preview').tap();
    else { await page.locator('#open-menu').tap(); await page.locator('#menu-preview').tap(); }
    await shot('17-preview');
    await page.locator('#close-preview').tap();
    await details('dims');
    await shot('03-details-dims');
    // 数値入力: 値を押すと入力欄になる（数字のキーボードは実機でのみ出る）→ 範囲外は理由を出して戻す
    await page.locator('#o-height').tap();
    await page.locator('.value-input').fill('152');
    await shot('03b-dims-input');
    await page.locator('.value-input').fill('999');
    await page.locator('.value-input').press('Enter');
    await shot('03c-dims-invalid');
    await page.locator('#o-height').tap();
    await page.locator('.value-input').fill('190');
    await page.locator('.value-input').press('Enter');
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
    // 書き出しの結果はシートに残る（ファイル名・大きさ・面の数・どの版の形か）
    await Promise.all([page.waitForEvent('download'), page.locator('#export-stl').tap()]);
    await page.waitForSelector('#output-result:not([hidden])');
    await shot('07c-export-done');
    await page.locator('#close-output').tap();
    // 保存の失敗（サーバーに届かない）: 理由と次の手がシートに残る
    await say('高さを200mmに');
    await page.route('**/api/works/**', (route) => route.abort('connectionrefused'));
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.waitForSelector('#output-status[role=alert]');
    await shot('07d-save-failed');
    await page.unroute('**/api/works/**');
    await page.locator('#save').tap();
    await page.waitForFunction(() => !window.__form.state().dirty);
    await page.waitForFunction(() => window.__form.state().online === true);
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
    // 予算の上限での停止: 再試行は出さず、次にできることを示す
    await page.fill('#prompt', '高さを150mmに');
    await page.click('#send');
    await page.waitForSelector('#note.error');
    await shot('09-error');
    await page.locator('#open-notes').tap();
    await shot('09a-error-notes');
    await page.locator('#close-notes').tap();
    await page.unroute('**/api/generate');
    // 一時的な失敗: 再試行できる
    await page.route('**/api/generate', (route) => route.fulfill({
      status: 500, contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'ai_error', message: 'AI の応答を取得できませんでした。' } }),
    }));
    await page.fill('#prompt', '高さを150mmに');
    await page.click('#send');
    await page.waitForFunction(() => document.getElementById('note-action').textContent === 'もう一度試す');
    await shot('09b-error-retry');
    await page.unroute('**/api/generate');
    await page.locator('#note-action').tap();
    await page.waitForFunction(() => window.__form.state().spec.params.height === 150 && !window.__form.state().busy);
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.waitForFunction(() => !window.__form.state().dirty);
    await page.locator('#close-output').tap();
    // 2 点目（トレー）も保存して、一覧に実メッシュのサムネイルを並べる
    await say('200x90x22のペントレー テラコッタ');
    await shot('12-tray');
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId && !window.__form.state().dirty);
    await page.locator('#close-output').tap();

    await page.locator('#open-collection').tap();
    await page.waitForFunction(() => document.querySelectorAll('.work .thumb img').length === document.querySelectorAll('.work').length && document.querySelectorAll('.work').length > 0);
    await shot('10-collection');
    await page.locator('.work .more').first().tap();
    await shot('10b-work-actions');
    await page.locator('#work-delete').tap();
    await shot('10c-delete-confirm');
    await page.locator('#confirm-cancel').tap();
    if (await page.locator('#work-actions').evaluate((el) => el.open)) await page.locator('#close-work-actions').tap();
    await page.locator('#close-collection').tap();
    await page.locator('#open-menu').tap();
    await shot('11-menu');
    await page.keyboard.press('Escape');

    // ほかの形と、検証に注意があるときの既定の画面
    await say('この鉢に合う受け皿、色はホワイト');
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
