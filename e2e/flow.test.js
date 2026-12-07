// 受入条件の通し確認: iPhone 相当の画面で 指示 → モック生成 → 実メッシュ回転 → 修正 → 保存 → STL 出力。
// 鍵・外部通信・自宅サーバーなしで動く（サーバーは一時ポート、DB はメモリ上）。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
// iPhone 14 の画面サイズ・タッチ・UA を Chromium で再現する（実機 Safari の代わりではない）。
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

async function openApp(context) {
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { page, problems };
}

const formState = (page) => page.evaluate(() => window.__form.state());
const probe = (page) => page.evaluate(() => window.__form.probe());

async function say(page, text) {
  const before = await page.locator('.msg.assistant').count();
  await page.fill('#prompt', text);
  await page.click('#send');
  await page.waitForFunction((n) => document.querySelectorAll('.msg.assistant').length > n && !window.__form.state().busy, before);
  return page.locator('.msg.assistant').last().innerText();
}

/** 実際のタッチ入力（1 本指ドラッグ）を送る。 */
async function touchDrag(page, from, to) {
  const cdp = await page.context().newCDPSession(page);
  const point = (p) => [{ x: p.x, y: p.y, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(from) });
  for (let i = 1; i <= 8; i++) {
    const p = { x: from.x + (to.x - from.x) * i / 8, y: from.y + (to.y - from.y) * i / 8 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(p) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

test('iPhone 相当: 指示 → 生成 → 回転 → 修正 → 保存 → STL/GLB 出力 → 再読み込み後も復元', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context);

    // 画面に収まっていること（横スクロールなし、主要操作が見えている）
    const layout = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: window.innerWidth, height: window.innerHeight }));
    assert.equal(layout.scroll, layout.width);
    for (const id of ['#view', '#prompt', '#send', '#save', '#export-stl']) {
      const box = await page.locator(id).boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= layout.height + 1, `${id} が画面内にない`);
    }
    assert.match(await page.locator('#provider-chip').innerText(), /モック/);

    // 1. 指示 → モック生成
    const reply = await say(page, '直径15cmの鉢が入る鉢カバー、色はセージ');
    assert.match(reply, /逆算/);
    let state = await formState(page);
    assert.equal(state.spec.type, 'planter');
    assert.equal(state.spec.params.diameter, 165);
    assert.equal(state.spec.color, '#788a6e');

    // 2. 実メッシュが WebGL で描画されている
    const first = await probe(page);
    assert.ok(first.triangles > 20000, `三角形数 ${first.triangles}`);
    assert.ok(first.coverage > 0.08 && first.coverage < 0.9, `描画面積 ${first.coverage}`);

    // 3. 指で回転すると視点と描画結果が変わる
    const canvas = await page.locator('#view').boundingBox();
    const center = { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height / 2 };
    await touchDrag(page, center, { x: center.x + 90, y: center.y + 30 });
    const rotated = await probe(page);
    assert.ok(Math.abs(rotated.view.yaw - first.view.yaw) > 0.5, 'yaw が変わっていない');
    assert.notEqual(rotated.checksum, first.checksum);
    assert.ok(rotated.coverage > 0.08);

    // 4. 言葉で修正
    assert.match(await say(page, '高さを20mm高くして'), /高さ 190mm → 210mm/);
    assert.equal((await formState(page)).spec.params.height, 210);
    assert.notEqual((await probe(page)).checksum, rotated.checksum);

    // 5. 寸法スライダーで修正（同じ画面のまま）
    await page.locator('[data-tab=dims]').tap();
    await page.locator('#p-wall').fill('3');
    await page.locator('#p-wall').dispatchEvent('change');
    assert.equal((await formState(page)).spec.params.wall, 3);
    assert.equal(await page.locator('#o-wall').innerText(), '3mm');
    // 元に戻す / やり直す
    await page.locator('#undo').tap();
    assert.equal((await formState(page)).spec.params.wall, 2.4);
    await page.locator('#redo').tap();
    assert.equal((await formState(page)).spec.params.wall, 3);

    // 作品名の変更（このテスト用ブラウザは日本語のダウンロード名を扱えないため、英数字の名前にする）
    await page.locator('#work-name').tap();
    await page.locator('#rename-input').fill('Planter 01');
    await page.locator('#rename-form button[type=submit]').tap();
    assert.equal(await page.locator('#work-name').innerText(), 'Planter 01');

    // 6. 保存 → 履歴
    assert.match(await page.locator('#save-chip').innerText(), /未保存/);
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId && !window.__form.state().dirty);
    assert.match(await page.locator('#save-chip').innerText(), /保存済み v1/);
    // 保存後に「元に戻す」をしても作品との紐付けは保たれる（重複した作品を作らない）
    const savedId = (await formState(page)).workId;
    await page.locator('#undo').tap();
    assert.deepEqual({ id: (await formState(page)).workId, dirty: (await formState(page)).dirty }, { id: savedId, dirty: true });
    await page.locator('#redo').tap();
    assert.equal((await formState(page)).dirty, false);
    await page.locator('[data-tab=material]').tap();
    await page.getByRole('radio', { name: 'PETG' }).tap();
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().versions === 2 && !window.__form.state().dirty);
    await page.locator('[data-tab=history]').tap();
    assert.equal(await page.locator('.version').count(), 2);
    assert.match(await page.locator('.version').last().innerText(), /v1[\s\S]*AI[\s\S]*高さを20mm高くして/);

    // 7. 検証タブ: 検査した項目と、検査していない項目の両方が出る
    await page.locator('[data-tab=quality]').tap();
    await page.waitForSelector('#verdict');
    assert.equal(await page.locator('#verdict').getAttribute('data-level'), 'ok');
    const quality = await page.locator('#quality').innerText();
    assert.match(quality, /閉じたメッシュ/);
    assert.match(quality, /検査していない項目[\s\S]*自己交差/);
    assert.match(quality, /保証しません/);

    // 8. STL 出力（高精細メッシュ・バイナリ STL として整合）
    const [stlDownload] = await Promise.all([page.waitForEvent('download'), page.locator('#export-stl').tap()]);
    assert.equal(stlDownload.suggestedFilename(), 'Planter 01.stl');
    const stl = await fs.readFile(await stlDownload.path());
    const triangles = stl.readUInt32LE(80);
    assert.equal(stl.length, 84 + 50 * triangles);
    assert.ok(triangles > 70000, `STL の面数 ${triangles}`);
    let maxZ = -Infinity;
    let minZ = Infinity;
    for (let i = 0; i < triangles; i++) {
      for (let v = 0; v < 3; v++) {
        const z = stl.readFloatLE(84 + i * 50 + 12 + v * 12 + 8);
        if (z > maxZ) maxZ = z;
        if (z < minZ) minZ = z;
      }
    }
    assert.ok(Math.abs(maxZ - minZ - 210) < 1e-3, `STL の高さ ${maxZ - minZ}`);

    const [glbDownload] = await Promise.all([page.waitForEvent('download'), page.locator('#export-glb').tap()]);
    const glb = await fs.readFile(await glbDownload.path());
    assert.equal(glb.readUInt32LE(0), 0x46546c67);
    assert.equal(glb.readUInt32LE(8), glb.length);

    // 9. 再読み込みしても作品・下書きが復元される
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true && window.__form.state().versions === 2);
    state = await formState(page);
    assert.equal(state.spec.params.height, 210);
    assert.equal(state.spec.material, 'PETG');
    assert.equal(state.dirty, false);

    // 10. 作品一覧から開き直せる / 削除は確認を挟む
    await page.locator('#open-library').tap();
    await page.waitForSelector('.work');
    assert.match(await page.locator('.work').first().innerText(), /Planter 01[\s\S]*2 版/);
    await page.locator('.work .delete').tap();
    assert.match(await page.locator('#confirm-text').innerText(), /取り消せません/);
    await page.locator('#confirm-cancel').tap();
    assert.equal(await page.locator('.work').count(), 1);
    await page.locator('#close-library').tap();

    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('形状の切り替え（受け皿・トレー）は新しい作品になり、どれも描画・出力できる', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context);
    await say(page, '鉢カバーを作って');
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId);
    const plantId = (await formState(page)).workId;

    assert.match(await say(page, 'この鉢に合う受け皿を作って'), /受け皿/);
    let state = await formState(page);
    assert.equal(state.spec.type, 'saucer');
    assert.equal(state.workId, null); // 保存済みの鉢カバーを上書きしない
    assert.ok((await probe(page)).coverage > 0.03);

    await say(page, '200x90x22のペントレー テラコッタ');
    state = await formState(page);
    assert.deepEqual([state.spec.type, state.spec.params.width, state.spec.params.depth, state.spec.params.height], ['tray', 200, 90, 22]);
    assert.ok((await probe(page)).coverage > 0.03);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-stl').tap()]);
    const stl = await fs.readFile(await download.path());
    assert.equal(stl.length, 84 + 50 * stl.readUInt32LE(80));

    // 成立しない寸法の組み合わせは適用されず、理由が表示され、スライダーが有効な値へ戻る
    await page.locator('[data-tab=dims]').tap();
    await page.locator('#p-base').fill('8');
    await page.locator('#p-base').dispatchEvent('change');
    assert.equal((await formState(page)).spec.params.base, 8);
    // ドラッグ中（input のみ、指を離す前）の状態を再現する
    await page.locator('#p-height').evaluate((el) => { el.value = '8'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    assert.equal(await page.locator('#dims-error').isVisible(), true);
    assert.match(await page.locator('#dims-error').innerText(), /底厚が高さに対して厚すぎます/);
    assert.equal((await formState(page)).spec.params.height, 22);
    await page.locator('#p-height').dispatchEvent('change');
    assert.equal(await page.locator('#p-height').inputValue(), '22');
    assert.equal(await page.locator('#dims-error').isVisible(), false);

    // 元に戻すと、保存済みの鉢カバーに戻る
    for (let i = 0; i < 3; i++) await page.locator('#undo').tap();
    state = await formState(page);
    assert.equal(state.spec.type, 'planter');
    assert.equal(state.workId, plantId);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('エラーと復旧: サーバーに届かなくても端末内で解釈を続け、保存は理由を示して下書きを残す', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context);
    await say(page, '鉢カバーを作って');
    await page.route('**/api/**', (route) => route.abort('connectionrefused'));

    const reply = await say(page, '高さを150mmに');
    assert.match(reply, /端末内の簡易解釈/);
    assert.equal((await formState(page)).spec.params.height, 150);
    assert.match(await page.locator('#provider-chip').innerText(), /オフライン/);

    await page.locator('#save').tap();
    await page.waitForSelector('#toast.error:not([hidden])');
    assert.match(await page.locator('#toast').innerText(), /下書き/);
    assert.equal((await formState(page)).workId, null);

    // 接続が戻れば、そのまま保存できる
    await page.unroute('**/api/**');
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId && !window.__form.state().dirty);
    assert.equal((await formState(page)).spec.params.height, 150);
    await page.waitForFunction(() => window.__form.state().online === true);
    assert.match(await page.locator('#provider-chip').innerText(), /モック/);
  } finally {
    await context.close();
  }
});

test('エラーと復旧: サーバーがエラーを返したら設計を変えず、再試行できる', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context);
    let fail = true;
    await page.route('**/api/generate', (route) => (fail
      ? route.fulfill({ status: 402, contentType: 'application/json', body: JSON.stringify({ error: { code: 'budget_exceeded', message: '今月の AI 予算の上限に達するため、AI 生成を停止しました。' } }) })
      : route.fallback()));
    const before = (await formState(page)).spec;
    await page.fill('#prompt', '高さを150mmに');
    await page.click('#send');
    await page.waitForSelector('.msg.error');
    assert.match(await page.locator('.msg.error').innerText(), /予算の上限/);
    assert.deepEqual((await formState(page)).spec, before);

    fail = false;
    await page.locator('.msg.error button').tap();
    await page.waitForFunction(() => window.__form.state().spec.params.height === 150);
    assert.equal(await page.locator('.msg.error').count(), 0);
  } finally {
    await context.close();
  }
});

test('PWA: マニフェストとアイコンが配信され、Service Worker 登録後はオフラインでも起動する', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    const manifest = await page.evaluate(async () => (await fetch(document.querySelector('link[rel=manifest]').href)).json());
    assert.equal(manifest.display, 'standalone');
    for (const icon of manifest.icons) assert.equal((await page.request.get(server.url + icon.src)).status(), 200);
    assert.equal((await page.request.get(server.url + '/icons/apple-touch-icon.png')).status(), 200);

    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await say(page, '高さを150mmに');
    await context.setOffline(true);
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === false);
    assert.equal((await formState(page)).spec.params.height, 150); // 下書きから復元
    assert.ok((await probe(page)).coverage > 0.08); // オフラインでも実メッシュを描画
    assert.match(await say(page, 'もう少し高く'), /端末内の簡易解釈/);
    // オフラインで起動した後に接続が戻れば、そのまま保存できる
    await context.setOffline(false);
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId && !window.__form.state().dirty && window.__form.state().online === true);
    assert.match(await page.locator('#provider-chip').innerText(), /モック/);
    assert.deepEqual(problems.filter((text) => !/ERR_INTERNET_DISCONNECTED|Failed to load resource|Failed to fetch/.test(text)), []);
  } finally {
    await context.setOffline(false);
    await context.close();
  }
});
