// gen-approval.test.js と gen-approval-2.test.js が共有する補助（試験ではない。名前を *.test.js にしないのは、試験として拾われないため）。
// 試験ファイルごとに別のプロセスで走るので、setup() / teardown()（静的版の書き出し・配信、ブラウザの起動と後始末）もファイルごとに 1 組ずつ立つ。
// 模擬の有料方式だけ。実際の課金・外部通信・鍵はない。FORM_SHOTS_DIR を指定すると、UI レビュー用の画像をそこへ保存する（既定では何も書かない）。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/index.js';
import { startStaticServer } from '../scripts/serve-static.js';

export const { chromium, devices } = createRequire(import.meta.url)('playwright');
export const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SMALL = { width: 320, height: 568 };
export const PROMPT = '猫の置物を作って';
export const ULTRA = { FORM_GEN_ULTRA: 'mock' };
export const SHOTS = process.env.FORM_SHOTS_DIR || null;
export let browser;
export const servers = [];
export let site;
export let dir;
export async function setup() {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'form-approval-e2e-'));
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'scripts/build-static.js'), path.join(dir, 'site')], { stdio: 'pipe' });
  site = await startStaticServer({ dir: path.join(dir, 'site') });
  browser = await chromium.launch();
  if (SHOTS) await fs.mkdir(SHOTS, { recursive: true });
}
export async function teardown() {
  await browser?.close();
  for (const server of servers) await server.close();
  await site?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
}
/** テストごとに新しいサーバー（帳簿が独立する）。 */
export async function serve(env = {}) {
  const server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:', ...env }, { log: () => {} });
  servers.push(server);
  return server;
}
export let dbFiles = 0;
/** DB をファイルに置くサーバー。ledger(server) で、承認つきのジョブ（gen_jobs の quote_id のある行）と模擬の帳簿（sim_usage）の行数を直接数える。 */
export async function serveFile(env = {}) {
  const file = path.join(dir, `ledger-${++dbFiles}.sqlite`);
  const server = await serve({ ...env, FORM_DB_FILE: file });
  server.file = file;
  return server;
}
export function ledger(server) {
  const db = new DatabaseSync(server.file);
  try {
    return { jobs: db.prepare('SELECT COUNT(*) AS n FROM gen_jobs WHERE quote_id IS NOT NULL').get().n, sim: db.prepare('SELECT COUNT(*) AS n FROM sim_usage').get().n };
  } finally { db.close(); }
}
export async function openApp(url, viewport = null) {
  const base = SHOTS ? { ...iphone, deviceScaleFactor: 2 } : iphone; // 画像を撮るときは 2 倍
  const context = await browser.newContext(viewport ? { ...base, viewport, screen: viewport } : base);
  const page = await context.newPage();
  const problems = [];
  const reqs = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/gen/')) reqs.push({ method: request.method(), pathname, search: new URL(request.url()).search, body: request.postData() });
  });
  await page.goto(url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { context, page, problems, reqs };
}
export const only = (reqs, pathname, method = 'POST') => reqs.filter((r) => r.pathname === pathname && r.method === method);
export const quotesOf = (reqs) => only(reqs, '/api/gen/quotes');
export const jobsOf = (reqs) => only(reqs, '/api/gen/jobs');
/** 照合（読むだけ）の要求。query の idempotencyKey・quoteId を返す */
export const lookupsOf = (reqs) => only(reqs, '/api/gen/jobs', 'GET').map((r) => Object.fromEntries(new URLSearchParams(r.search)));
export const shot = async (page, name, viewport) => { if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: path.join(SHOTS, `${viewport ? '320' : '390'}-${name}.png`) }); } };
export async function openPlan(page, state = 'mock', prompt = PROMPT) {
  await page.fill('#prompt', prompt);
  await page.locator('#open-menu').tap();
  await page.locator('#menu-gen').tap();
  await page.waitForSelector(`#gen[data-state=${state}]`);
}
export const ask = (page) => page.locator('#gen-offer-list .gen-ask');
export const waitState = (page, state) => page.waitForSelector(`#gen[data-state="${state}"]`);
export const sheetText = (page, selector) => page.locator(selector).innerText();
export const waitResult = (page) => page.waitForFunction(() => window.__form.state().genResult === true);
/** どの状態でも守ること: 押せる要素は 44px 以上・横にはみ出さない・キーボードでシートの中へ入れて輪が見える・読み上げの領域（status/alert）は 1 か所。 */
export async function checkSheet(page, label) {
  const small = await page.evaluate(() => [...document.querySelectorAll('#gen button, #gen summary, #gen a, #gen [role=button]')]
    .filter((el) => el.getClientRects().length)
    .map((el) => ({ id: el.id || el.className || el.tagName, box: el.getBoundingClientRect() }))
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
  assert.ok(await page.locator('#gen [role=status]:visible, #gen [role=alert]:visible').count() <= 1, `${label}: 読み上げの領域（status/alert）は 1 か所`);
  await page.locator('#gen-title').focus();
  await page.keyboard.press('Tab');
  const ring = await page.evaluate(() => {
    const el = document.activeElement;
    const style = getComputedStyle(el);
    return { inside: Boolean(el.closest('#gen')), outline: parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== 'none', focusVisible: el.matches(':focus-visible') };
  });
  assert.deepEqual(ring, { inside: true, outline: true, focusVisible: true }, `${label}: フォーカスの輪`);
}
/** 入口 → 見積もり → カード（まだ何も実行していない）。 */
export async function toCard(page) {
  await openPlan(page);
  await ask(page).first().tap();
  await waitState(page, 'quote');
}
export const approveButton = (page) => page.locator('#gen-run');
/** 押し間違いを防ぐ猶予（aria-disabled）が終わるのを待つ。猶予の中の押下は受け付けない仕様（確認を出した直後の「手放す」・照合で未実行と確定した直後の「もう一度実行する」）。 */
export const waitEnabled = (page, selector = '#gen-run') => page.waitForFunction((sel) => { const b = document.querySelector(sel); return b && b.getAttribute('aria-disabled') !== 'true'; }, selector);
/** 承認の要求（POST）を 1 回だけ、サーバーに届けてから応答を失わせる（サーバーは実行・記録済み）。照合（GET）は止めない。 */
export async function cutOnce(page) {
  let cut = true;
  await page.route('**/api/gen/jobs', async (route) => {
    if (cut && route.request().method() === 'POST') { cut = false; await route.fetch(); await route.abort('connectionreset'); return; }
    await route.continue();
  });
}
export async function closeSheet(page) {
  await page.evaluate(() => document.getElementById('close-gen').click());
  await page.waitForFunction(() => !document.getElementById('gen').open);
}
// 状態の文には承認の時刻だけ（指示と上限は承認のカードが出す。同じ内容を 2 度出さない）
/** #gen-run の下端（画面の上端から。主操作が画面に見えているかの検査用） */
export const runBottom = (page) => page.evaluate(() => Math.round(document.getElementById('gen-run').getBoundingClientRect().bottom));
export const PENDING_LINE = /承認 \d{1,2}:\d{2}。同じ承認で受け取り直せます/;
// ---------------------------------------------------------------- 再読み込み・戻る→進むのあとの、承認済みで未受信の実行（sessionStorage に 1 件だけ覚える）
export const PENDING = 'form.gen.pendingApproval';
export const pendingOf = (page) => page.evaluate((key) => sessionStorage.getItem(key), PENDING);
