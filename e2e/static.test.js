// プレビュー版（サーバーなし）の通し確認: 静的な配信物だけで、iPhone 相当の画面から
// 指示 → モック生成 → 実メッシュ回転 → 修正 → 保存 → STL 出力 → 再読み込み後も復元 が通ること。
// 配信は scripts/serve-static.js（ファイルだけを返し、/api/... は 404。vercel.json のヘッダーを付ける）。
// Vercel そのものや iPhone 実機の確認ではない。画面の細部ではなく、状態（window.__form）と実際のファイルで確かめる。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startStaticServer } from '../scripts/serve-static.js';
import { startServer } from '../server/index.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE_KEY = 'form-studio-works-v1';

let dir;
let site;
let browser;
before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'form-site-e2e-'));
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'scripts/build-static.js'), path.join(dir, 'site')], { stdio: 'pipe' });
  site = await startStaticServer({ dir: path.join(dir, 'site') });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await site?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

async function openApp(context, url) {
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  await page.goto(url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { page, problems };
}

const formState = (page) => page.evaluate(() => window.__form.state());
const probe = (page) => page.evaluate(() => window.__form.probe());
const stored = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) || 'null'), STORE_KEY);

async function say(page, text) {
  const count = await page.locator('.msg.assistant').count();
  await page.fill('#prompt', text);
  await page.click('#send');
  await page.waitForFunction((n) => document.querySelectorAll('.msg.assistant').length > n && !window.__form.state().busy, count);
  return page.locator('.msg.assistant').last().evaluate((el) => el.textContent);
}

async function touchDrag(page, from, to) {
  const cdp = await page.context().newCDPSession(page);
  const point = (p) => [{ x: p.x, y: p.y, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(from) });
  for (let i = 1; i <= 8; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point({ x: from.x + (to.x - from.x) * i / 8, y: from.y + (to.y - from.y) * i / 8 }) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

const closeOutput = async (page) => { if (await page.locator('#output').evaluate((el) => el.open)) await page.locator('#close-output').tap(); };

async function save(page, versions) {
  await page.locator('#open-output').tap();
  await page.locator('#save').tap();
  await page.waitForFunction((n) => window.__form.state().versions === n && !window.__form.state().dirty, versions);
  await closeOutput(page);
}

async function exportStl(page) {
  await page.locator('#open-output').tap();
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-stl').tap()]);
  const data = await fs.readFile(await download.path());
  await closeOutput(page);
  return { download, data };
}

/** バイナリ STL の整合と外形寸法（mm）。 */
function stlExtent(stl) {
  const triangles = stl.readUInt32LE(80);
  assert.equal(stl.length, 84 + 50 * triangles);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < triangles; i++) {
    for (let v = 0; v < 3; v++) {
      for (let k = 0; k < 3; k++) {
        const value = stl.readFloatLE(84 + i * 50 + 12 + v * 12 + k * 4);
        if (value < min[k]) min[k] = value;
        if (value > max[k]) max[k] = value;
      }
    }
  }
  return { triangles, size: max.map((value, k) => value - min[k]) };
}

test('プレビュー版（サーバーなし）: 指示 → モック生成 → 回転 → 修正 → 保存 → STL 出力 → 再読み込み後も作品と版が復元される', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context, site.url);
    // 何であるかを正直に出す: モック応答で、作品はこの端末に保存する
    assert.equal(await page.locator('#ai-state').innerText(), '端末内モック');
    const detail = await page.locator('#ai-detail').evaluate((el) => el.textContent);
    assert.match(detail, /プレビュー版/);
    assert.match(detail, /実際の AI は呼ばず/);
    assert.match(detail, /この端末のブラウザ内に保存/);
    assert.match(detail, /同期しません/);
    // 状態の行は画面の幅に収まり、保存の状態（未保存など）も切れずに読める
    const status = await page.locator('.status').evaluate((el) => ({ fits: el.scrollWidth <= el.clientWidth + 1, text: el.textContent }));
    assert.ok(status.fits, `状態の行が切れている: ${status.text}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), await page.evaluate(() => window.innerWidth));

    // 1. 指示 → モック生成（ブラウザの中の決定論的な規則。サーバーのモックと同じ結果）
    assert.match(await say(page, '直径15cmの鉢が入る鉢カバー、色はセージ'), /逆算/);
    let state = await formState(page);
    assert.deepEqual([state.spec.type, state.spec.params.diameter, state.spec.color], ['planter', 165, '#788a6e']);
    assert.doesNotMatch(await page.locator('.msg.assistant').last().evaluate((el) => el.textContent), /接続できない/); // オフラインの代替ではなく、通常の経路

    // 2. 実メッシュが WebGL で描かれ、指で回転できる
    const first = await probe(page);
    assert.ok(first.triangles > 20000, `三角形数 ${first.triangles}`);
    assert.ok(first.coverage > 0.08 && first.coverage < 0.9, `描画面積 ${first.coverage}`);
    const canvas = await page.locator('#view').boundingBox();
    const center = { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height / 2 };
    await touchDrag(page, center, { x: center.x + 90, y: center.y + 30 });
    const rotated = await probe(page);
    assert.ok(Math.abs(rotated.view.yaw - first.view.yaw) > 0.5, 'yaw が変わっていない');
    assert.notEqual(rotated.checksum, first.checksum);

    // 3. 修正
    await say(page, '高さを20mm高くして');
    assert.equal((await formState(page)).spec.params.height, 210);

    // 4. 保存（この端末の中に、版として残る）
    await save(page, 1);
    state = await formState(page);
    assert.match(state.workId, /^[0-9a-f-]{36}$/);
    let data = await stored(page);
    assert.deepEqual(data.works.map((work) => [work.id, work.versions.map((v) => [v.seq, v.source, v.spec.params.height])]), [[state.workId, [[1, 'ai', 210]]]]);
    await say(page, '高さを150mmに');
    assert.equal((await formState(page)).dirty, true);
    await save(page, 2);
    data = await stored(page);
    assert.deepEqual(data.works[0].versions.map((v) => [v.seq, v.spec.params.height]), [[1, 210], [2, 150]]);

    // 5. STL 出力（ブラウザの中で高精細メッシュから作る。寸法はいまの設計どおり）
    const stl = await exportStl(page);
    assert.match(stl.download.suggestedFilename(), /\.stl$/);
    const extent = stlExtent(stl.data);
    assert.ok(extent.triangles > 70000, `STL の面数 ${extent.triangles}`);
    assert.ok(Math.abs(extent.size[2] - 150) < 1e-3, `STL の高さ ${extent.size[2]}`);
    assert.ok(Math.abs(extent.size[0] - 165) < 0.5, `STL の外径 ${extent.size[0]}`);

    // 6. 履歴の版ごとの書き出し（サーバーの URL の代わりに、端末内で作る）: v1 は高さ 210 のまま
    await page.locator('#open-details').tap();
    await page.locator('#tab-history').tap();
    assert.equal(await page.locator('.version').count(), 2);
    const [old] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'v1 の STL' }).tap()]);
    assert.match(old.suggestedFilename(), /-v1\.stl$/);
    assert.ok(Math.abs(stlExtent(await fs.readFile(await old.path())).size[2] - 210) < 1e-3);
    assert.equal(new URL(page.url()).hash, ''); // リンクの既定の動作（移動）は起きていない
    await page.locator('#close-details').tap();

    // 7. 再読み込みしても、作品と版が復元される
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true && window.__form.state().versions === 2);
    state = await formState(page);
    assert.deepEqual([state.spec.params.height, state.spec.params.diameter, state.dirty], [150, 165, false]);
    assert.ok((await probe(page)).coverage > 0.08);

    // 8. 作品の一覧に出て、開き直せる
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work');
    assert.equal(await page.locator('.work').count(), 1);
    // サーバーの無い版には、メッシュの節（サーバーの API が前提）は出ない
    assert.equal(await page.locator('#mesh-works-label').isVisible(), false);
    assert.equal(await page.locator('#mesh-work-list').isVisible(), false);
    await page.locator('#close-collection').tap();

    // 通信は配信物の取得だけ。API は一度も呼んでいない（呼べば 404 でコンソールにエラーが出る）
    assert.deepEqual(site.requests.filter((line) => line.includes('/api/')), []);
    assert.ok(site.requests.every((line) => line.startsWith('GET ')), '読み取り以外の通信がある');
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('プレビュー版（サーバーなし）: 一度開けば通信なしでも起動し、指示・保存・書き出しが使える。作品はオリジンごと（ほかのプレビューとは別）', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page } = await openApp(context, site.url);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await say(page, '200x90x22のペントレー テラコッタ');
    await save(page, 1);

    await context.setOffline(true);
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true && window.__form.state().versions === 1);
    // 通信が無くても「オフライン（保存は接続後）」にはならない。保存先はこの端末だから
    assert.equal(await page.locator('#ai-state').innerText(), '端末内モック');
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    assert.equal(await page.locator('#ai-state').innerText(), '端末内モック');
    await say(page, '幅を180mmに');
    assert.equal((await formState(page)).spec.params.width, 180);
    await save(page, 2);
    assert.ok(Math.abs(stlExtent((await exportStl(page)).data).size[0] - 180) < 1e-3);
    assert.deepEqual((await stored(page)).works[0].versions.map((v) => v.seq), [1, 2]);
  } finally {
    await context.setOffline(false);
    await context.close();
  }

  // 別のオリジン（別のプレビュー URL に相当）からは、先の作品は見えない
  const other = await startStaticServer({ dir: path.join(dir, 'site'), host: '127.0.0.1' });
  const context2 = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context2, other.url);
    assert.equal(await stored(page), null);
    assert.equal((await formState(page)).workId, null);
  } finally {
    await context2.close();
    await other.close();
  }
});

test('プレビュー版（サーバーなし）: localStorage の取得が例外になるブラウザ設定でも、画面は起動して生成・書き出しでき、保存はエラー表示になる', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  // Safari で保存が禁止されている状態: window.localStorage を読むだけで SecurityError になる
  await context.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('The operation is insecure.', 'SecurityError'); } });
  });
  try {
    const { page, problems } = await openApp(context, site.url);
    assert.deepEqual(problems, []);
    // 起動時に、保存できないことを知らせる（オフライン表示にはしない）
    assert.equal(await page.locator('#ai-state').innerText(), '端末内モック');
    assert.match(await page.locator('body').innerText(), /保存領域を読めません/);

    await say(page, '200x90x22のペントレー テラコッタ');
    assert.equal((await formState(page)).spec.params.width, 200);
    assert.ok((await exportStl(page)).data.length > 84); // 書き出しは使える

    // 保存は黙って成功せず、エラーとして伝わる。作品は作られない
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.waitForFunction(() => /保存領域/.test(document.body.innerText) && !window.__form.state().busy);
    assert.equal((await formState(page)).workId, null);
    assert.equal((await formState(page)).versions, 0);
    assert.deepEqual(problems.filter((p) => !/SecurityError|insecure/.test(p)), []);
  } finally {
    await context.close();
  }
});

test('プレビュー版（サーバーなし）: 幅 320px でも、状態の行で保存の状態（未保存の変更）まで切れずに読める', async () => {
  const size = { width: 320, height: 568 };
  const context = await browser.newContext({ ...iphone, viewport: size, screen: size });
  try {
    const { page } = await openApp(context, site.url);
    await say(page, '高さを150mmに');
    await save(page, 1);
    await say(page, '高さを160mmに');
    const status = await page.locator('.status').evaluate((el) => ({ fits: el.scrollWidth <= el.clientWidth, text: el.textContent }));
    assert.equal(status.text, '端末内モック未保存の変更');
    assert.ok(status.fits, `状態の行が切れている: ${status.text}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  } finally {
    await context.close();
  }
});

test('サーバー版は変わらない: 作品はサーバーに保存し、端末の作品用の保存領域は使わない。届かないときは保存を失敗として伝える', async () => {
  const server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:' }, { log: () => {} });
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context, server.url);
    assert.equal(await page.locator('#ai-state').innerText(), 'モック応答');
    await say(page, '高さを150mmに');
    await save(page, 1);
    assert.equal(await stored(page), null);
    const works = await page.evaluate(async () => (await (await fetch('/api/works')).json()).works);
    assert.equal(works.length, 1);

    // サーバーに届かなくなっても、端末内の保存へ黙って切り替えない
    await page.route('**/api/**', (route) => route.abort('connectionrefused'));
    await say(page, '高さを160mmに');
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().online === false);
    const state = await formState(page);
    assert.deepEqual([state.dirty, state.versions], [true, 1]);
    assert.equal(await stored(page), null);
    assert.match(await page.locator('#ai-state').innerText(), /オフライン/);
  } finally {
    await context.close();
    await server.close();
  }
});

test('プレビュー版（サーバーなし）: 設計モデル（v2）の生成 → 保存 → 履歴から 3MF 出力 → 一覧の種類表示。参考画像は解析していないと正直に返す。CSP 違反・WASM 失敗が出ない', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context, site.url);
    await page.waitForFunction(() => window.__form.state().kernel === 'ready'); // 形状カーネル（WASM）が CSP の下で読み込めている
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    await page.locator('#attach-input').setInputFiles({ name: 'ref.png', mimeType: 'image/png', buffer: png });
    await page.waitForFunction(() => window.__form.probe && document.querySelector('#attach img'));
    const reply = await say(page, '花瓶を作って、仕切りも追加');
    assert.match(reply, /画像を解析していません/);
    const state = await formState(page);
    assert.equal(state.spec.version, 2);
    assert.ok((await probe(page)).triangles > 1000);

    await save(page, 1);
    await page.locator('#open-details').tap();
    await page.locator('#tab-history').tap();
    const [mf] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'v1 の 3MF' }).tap()]);
    assert.match(mf.suggestedFilename(), /-v1\.3mf$/);
    const bytes = await fs.readFile(await mf.path());
    assert.deepEqual([...bytes.subarray(0, 2)], [0x50, 0x4b]); // ZIP
    await page.locator('#close-details').tap();

    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work');
    assert.doesNotMatch(await page.locator('.work').first().innerText(), /undefined|null/);
    await page.locator('#close-collection').tap();
    assert.deepEqual(site.requests.filter((line) => line.includes('/api/')), []);
    assert.deepEqual(problems, []); // CSP 違反・WASM の読み込み失敗はコンソールの error になる
  } finally {
    await context.close();
  }
});

test('プレビュー版（サーバーなし）: 今の形式で読めない古い版があっても、作品を開け、履歴に読めない旨が出て、指示・再読み込みも止まらない', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context, site.url);
    await save(page, 1);
    const data = await stored(page);
    data.works[0].versions[0].seq = 2;
    data.works[0].versions.push({ id: 'old', seq: 1, spec: { version: 2, parts: [{ id: 'body' }] }, source: 'manual', prompt: null, reply: null, createdAt: '2026-12-01T00:00:00.000Z' });
    await page.evaluate(([key, value]) => localStorage.setItem(key, JSON.stringify(value)), [STORE_KEY, data]);
    await page.locator('#open-collection').tap();
    await page.waitForFunction(() => !document.querySelector('#work-list').textContent.includes('読み込み中'));
    await page.locator('#work-list .work').first().locator('button.open').tap();
    await page.waitForFunction(() => window.__form.state().versions === 2);
    assert.doesNotMatch(await page.locator('.toast').allInnerTexts().then((t) => t.join('')), /Cannot read|undefined/);

    await page.locator('#open-details').tap();
    await page.locator('#tab-history').tap();
    const old = page.locator('#history .version').filter({ hasText: 'v1' });
    assert.match(await old.innerText(), /この版は今の形式では読めません/);
    assert.equal(await old.getByRole('button', { name: 'この版に戻す' }).count(), 0);
    assert.equal(await old.locator('a').count(), 0);
    assert.ok(await page.locator('#history .version').filter({ hasText: 'v2' }).locator('a').count() >= 3);
    await page.locator('#close-details').tap();

    const reply = await say(page, '高さを 160mm に');
    assert.ok(reply.length > 0);
    assert.deepEqual(problems, []);
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});
