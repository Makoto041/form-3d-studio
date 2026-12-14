// 「作品を開く」途中の遅れた応答・イベントが、編集中の設計や後から開いた作品を置き換えないことの追跡検証（PR #58・#60 の守りの回帰テスト）。
// 既存の e2e/flow.test.js・e2e/gen-mesh-works.test.js（24〜28）はサーバー版だけ。ここでは次の 2 点を確かめる。
//  A. サーバーなしの版（端末内の保存。静的な配信物）でも、openWork の 2 か所の stale() が効くこと。
//     端末内の getWork は localStorage を同期で読むだけで、待ち時間がない。遅れは、同じ 1 回の処理（同期の script）の中で
//     「開く」→「一覧を閉じる／別の作品を開く」を続けて起こし、openWork の続き（マイクロタスク）の前に世代を進めて作る。
//  B. 一覧を閉じる瞬間（close() の直後・close イベントの前）と、開く要求の応答・イベントの間の窓。
// 鍵・外部通信・自宅サーバーなし。iPhone 相当の Chromium による模擬で、実機 Safari の確認ではない。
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
import { defaultSpec } from '../shared/spec.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE_KEY = 'form-studio-works-v1';

let dir;
let site;
let server;
let browser;
before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'form-open-race-'));
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'scripts/build-static.js'), path.join(dir, 'site')], { stdio: 'pipe' });
  site = await startStaticServer({ dir: path.join(dir, 'site') });
  server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:' }, { log: () => {} });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
  await site?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

const formState = (page) => page.evaluate(() => window.__form.state());
const workName = (page) => page.locator('#work-name').innerText();
// 端末内の処理も、画面の描き直しも、次の描画までには終わっている（固定の待ちではなく、2 フレームを待つ）
const frames = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function newPage(context, url) {
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  await page.goto(url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { page, problems };
}

/** 設計に保存していない変更を作る（名前を変える）。 */
async function makeDirty(page) {
  await page.locator('#work-name').tap();
  await page.locator('#rename-input').fill('Edited 01');
  await page.locator('#rename-form button[type=submit]').tap();
  await page.waitForFunction(() => /Edited 01/.test(document.getElementById('work-name').innerText));
}
const stillEdited = async (page, label) => {
  assert.match(await workName(page), /Edited 01/, `${label}: 編集した名前のまま`);
  const state = await formState(page);
  assert.equal(state.workId, null, `${label}: 作品に結びつかない（保存していない形のまま）`);
  assert.equal(state.dirty, true, `${label}: 未保存の編集が残っている`);
};

// ---------------------------------------------------------------- A. サーバーなしの版（端末内の保存）

const ID_E = '0000000e-0000-4000-8000-00000000000e';
const ID_D = '0000000d-0000-4000-8000-00000000000d';
/** 端末内の保存に、設計の作品を 2 つ置く（一覧は更新が新しい順なので、E が先頭・D が次）。 */
function seedStore() {
  const version = (name, height) => ({ id: `v-${name}`, seq: 1, source: 'manual', prompt: null, reply: null, createdAt: '2026-12-01T00:00:00.000Z', spec: { ...defaultSpec(), name, params: { ...defaultSpec().params, height } } });
  const work = (id, name, height, at) => ({ id, name, createdAt: at, updatedAt: at, versions: [version(name, height)] });
  return JSON.stringify({ version: 1, damaged: [], works: [work(ID_D, '作品 D', 120, '2026-12-01T00:00:00.000Z'), work(ID_E, '作品 E', 140, '2026-12-02T00:00:00.000Z')] });
}
async function openLocal() {
  const context = await browser.newContext({ ...iphone });
  await context.addInitScript(({ key, data }) => { if (localStorage.getItem(key) === null) localStorage.setItem(key, data); }, { key: STORE_KEY, data: seedStore() });
  const { page, problems } = await newPage(context, site.url);
  assert.equal(await page.locator('#ai-state').innerText(), '端末内モック', 'サーバーなしの版（端末内の保存）で動いている');
  return { context, page, problems };
}
async function openLocalList(page) {
  await page.locator('#open-collection').tap();
  await page.waitForFunction(() => document.querySelectorAll('#work-list .work button.open').length === 2);
}
const localRow = (page, name) => page.locator('#work-list .work button.open', { hasText: name });

test('A1. 端末内の保存: 破棄の確認が出ている間に一覧が閉じられたら、確認に答えても D は開かない（編集は残る）', async () => {
  const { context, page, problems } = await openLocal();
  try {
    await makeDirty(page);
    await openLocalList(page);
    await localRow(page, '作品 D').tap();
    await page.waitForSelector('#confirm[open]');
    await page.evaluate(() => document.getElementById('collection').close()); // 確認の下の一覧が、確認の間に閉じる
    await page.locator('#confirm-ok').tap();
    await frames(page);
    await stillEdited(page, '確認のあと');
    assert.equal(await page.locator('#toast').isVisible(), false, '取り消しの文も出さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('A2. 端末内の保存: 破棄の確認が出ている間に別の作品 E を押すと、確認は E のものに替わり、E だけが開く（D は開かない）', async () => {
  const { context, page, problems } = await openLocal();
  try {
    await makeDirty(page);
    await openLocalList(page);
    await localRow(page, '作品 D').tap();
    await page.waitForSelector('#confirm[open]');
    // 確認は 1 つの部品なので、あとの確認が前の確認を置き換える（D の答えは二度と来ない）。E の確認に答える
    await page.evaluate(() => [...document.querySelectorAll('#work-list .work button.open')].find((b) => b.textContent.includes('作品 E')).click());
    await page.locator('#confirm-ok').tap();
    await page.waitForFunction((id) => window.__form.state().workId === id, ID_E);
    await frames(page);
    const state = await formState(page);
    assert.equal(state.workId, ID_E, 'E が開いている');
    assert.equal(state.spec.params.height, 140);
    assert.match(await workName(page), /作品 E/);
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// 端末内の getWork は待ち時間のない処理で、openWork の 2 か所の stale()（確認の後・getWork の後）の間に利用者の操作は入らない。
// 同じ処理（1 回の page.evaluate）の中で「D を押す → マイクロタスクを ticks 回進める → 別の操作」をして、openWork の続きの前に世代を進める。
//  ticks 0: 確認の後（1 か所目）より前に起きる。ticks 1: 1 か所目を過ぎ、getWork の後（2 か所目）より前に起きる。
const TICKS = [0, 1];
const pressThen = (page, ticks, after) => page.evaluate(async ({ ticks, after }) => {
  const dialog = document.getElementById('collection');
  const rows = [...dialog.querySelectorAll('#work-list .work button.open')];
  const pick = (name) => rows.find((b) => b.textContent.includes(name));
  const closeEvents = [];
  dialog.addEventListener('close', () => closeEvents.push('close'), { once: true });
  pick('作品 D').click();
  for (let i = 0; i < ticks; i += 1) await null;
  if (after === 'close') dialog.close(); else pick('作品 E').click();
  // 同じ処理の中では、close イベントはまだ届いていない（世代は close のイベントでは進んでいない）
  return { closeEventsSoFar: closeEvents.length, open: dialog.open };
}, { ticks, after });

for (const ticks of TICKS) {
  test(`A3. 端末内の保存（${ticks === 0 ? '確認の後' : 'getWork の後'}の守り）: D を押した直後に一覧を閉じても、close イベントが届く前に D の続きが走っても、D は開かない`, async () => {
    const { context, page, problems } = await openLocal();
    try {
      await openLocalList(page);
      const seen = await pressThen(page, ticks, 'close');
      assert.deepEqual(seen, { closeEventsSoFar: 0, open: false }, '閉じた直後（close イベントの前）');
      await frames(page);
      const state = await formState(page);
      assert.equal(state.workId, null, 'D は開かない');
      assert.doesNotMatch(await workName(page), /作品 D/);
      assert.equal(await page.locator('#toast').isVisible(), false, '文も出さない');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });

  test(`A4. 端末内の保存（${ticks === 0 ? '確認の後' : 'getWork の後'}の守り）: 一覧は開いたまま、D を押した直後に E を押す。E が開き、D は E を置き換えない`, async () => {
    const { context, page, problems } = await openLocal();
    try {
      await openLocalList(page);
      await pressThen(page, ticks, 'other');
      await page.waitForFunction((id) => window.__form.state().workId === id, ID_E, { timeout: 5000 });
      await frames(page);
      const state = await formState(page);
      assert.equal(state.workId, ID_E, 'E が開いている');
      assert.equal(state.spec.params.height, 140);
      assert.match(await workName(page), /作品 E/);
      assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
      assert.equal(await page.locator('#toast').isVisible(), false);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

// ---------------------------------------------------------------- B. 一覧を閉じる瞬間と、開く要求の応答・イベントの間（サーバー版）

let serverDesign = null; // サーバーの作品 D（1 度だけ作る）
async function ensureDesign() {
  if (serverDesign) return serverDesign;
  const spec = { ...defaultSpec(), name: '作品 D', params: { ...defaultSpec().params, height: 120 } };
  const res = await fetch(`${server.url}/api/works`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ spec, source: 'manual', prompt: null, reply: null }) });
  const body = await res.json();
  assert.ok(body.work?.id, JSON.stringify(body).slice(0, 200));
  serverDesign = body.work.id;
  return serverDesign;
}

/** 設計の作品 1 件の GET の「応答の届き方」を、テストの側で決める（要求は実際に送り、本物の応答を受けたあとで、画面へ渡すのを止める）。 */
async function openServer() {
  const context = await browser.newContext({ ...iphone });
  await context.addInitScript(() => {
    const realFetch = window.fetch.bind(window);
    window.__gate = { armed: false, held: false, release: null, requests: [] };
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const gate = window.__gate;
      if (/\/api\/works\/[0-9a-f-]{36}$/.test(url)) gate.requests.push(url);
      if (gate.armed && !gate.held && /\/api\/works\/[0-9a-f-]{36}$/.test(url) && (init?.method ?? 'GET') === 'GET') {
        gate.held = true;
        const response = await realFetch(input, init);
        await new Promise((resolve) => { gate.release = resolve; });
        return response;
      }
      return realFetch(input, init);
    };
  });
  const { page, problems } = await newPage(context, server.url);
  return { context, page, problems };
}
const armGate = (page) => page.evaluate(() => { window.__gate.armed = true; });
const gateHeld = (page) => page.waitForFunction(() => window.__gate.held === true && typeof window.__gate.release === 'function');
const settled = async (page) => { await page.waitForLoadState('networkidle'); await frames(page); };
const listDesigns = async (page) => {
  await page.locator('#open-collection').tap();
  await page.waitForFunction(() => document.querySelectorAll('#work-list .work button.open').length >= 1);
  await settled(page); // 縮小表示の GET が終わってから、待たせる
};
const serverRow = (page, name) => page.locator('#work-list .work button.open', { hasText: name });

test('B1. 一覧を閉じて、開き直す。D の応答がそのあと届いても、開き直した一覧の上で D は開かない（世代で捨てる。一覧は開いているので open の確認では捨てられない）', async () => {
  await ensureDesign();
  const { context, page, problems } = await openServer();
  try {
    await listDesigns(page);
    await armGate(page);
    await serverRow(page, '作品 D').tap();
    await gateHeld(page);
    await page.locator('#close-collection').tap();
    await page.locator('#open-collection').tap(); // すぐ開き直す
    await page.waitForFunction(() => document.getElementById('collection').open);
    await page.evaluate(() => window.__gate.release());
    await settled(page);
    const state = await formState(page);
    assert.equal(state.workId, null, '遅れて届いた作品は開かない');
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), true, '開き直した一覧は開いたまま');
    assert.equal(await page.locator('#toast').isVisible(), false);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('B2. close() の直後（close イベントの前）に D の応答が届く。一覧が閉じているので D は開かず、そのあとの編集も置き換えない', async () => {
  await ensureDesign();
  const { context, page, problems } = await openServer();
  try {
    await listDesigns(page);
    await armGate(page);
    await serverRow(page, '作品 D').tap();
    await gateHeld(page);
    // 同じ処理の中: 閉じる → 応答を渡す（close イベントより前に届く順になり得る）
    await page.evaluate(() => { document.getElementById('collection').close(); window.__gate.release(); });
    await settled(page);
    assert.equal((await formState(page)).workId, null, '遅れて届いた作品は開かない');
    await makeDirty(page);
    await settled(page);
    await stillEdited(page, '編集のあと');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('B3. D を押した直後の同じ処理の中で一覧が閉じられたら、D の GET は送られない（close イベントの前でも、確認の後の守りで止まる）', async () => {
  await ensureDesign();
  const { context, page, problems } = await openServer();
  try {
    await listDesigns(page);
    const before = await page.evaluate(() => window.__gate.requests.length);
    await page.evaluate(() => {
      const dialog = document.getElementById('collection');
      [...dialog.querySelectorAll('#work-list .work button.open')].find((b) => b.textContent.includes('作品 D')).click();
      dialog.close();
    });
    await settled(page);
    assert.equal(await page.evaluate(() => window.__gate.requests.length), before, 'D の GET は送られていない');
    assert.equal((await formState(page)).workId, null);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- C. 確認を通ったあとに設計が変わった場合

test('C1. 一覧で D を押して待つ間に、先に送っていた AI の返答が届いて適用される。そのあと D が届いても、適用済みの AI の編集は残り、D は開かない（文を出し、一覧は開いたまま）', async () => {
  await ensureDesign();
  const { context, page, problems } = await openServer();
  try {
    // 縮小表示の GET を先に済ませて覚えさせる（あとで一覧を開き直しても、D の GET を出さない）
    await listDesigns(page);
    await page.locator('#close-collection').tap();
    let releaseAi;
    const aiGate = new Promise((resolve) => { releaseAi = resolve; });
    await page.route('**/api/generate', async (route) => { await aiGate; await route.continue(); });
    await page.fill('#prompt', '高さを150mmに');
    await page.click('#send');
    await page.waitForFunction(() => window.__form.state().busy === true);
    await page.locator('#open-collection').tap(); // 返答を待つ間に一覧を開く（変更がないので、破棄の確認は出ない）
    await page.waitForFunction(() => document.querySelectorAll('#work-list .work button.open').length >= 1);
    await armGate(page);
    await serverRow(page, '作品 D').tap();
    await gateHeld(page);
    releaseAi();
    await page.waitForFunction(() => !window.__form.state().busy);
    const edited = await formState(page);
    assert.equal(edited.spec.params.height, 150, 'AI の返答が適用された');
    assert.equal(edited.dirty, true);
    await page.evaluate(() => window.__gate.release());
    await page.waitForFunction(() => /開くのをやめました/.test(document.body.innerText), null, { timeout: 5000 });
    const end = await formState(page);
    assert.equal(end.spec.params.height, 150, 'AI の編集が残る');
    assert.equal(end.dirty, true);
    assert.ok(end.undoCount > 0, '元に戻す履歴が残る');
    assert.equal(await page.evaluate(() => document.getElementById('collection').open), true, '一覧は開いたまま');
    assert.match(await page.evaluate(() => document.body.innerText), /開く間に設計が変わったため、開くのをやめました。もう一度選んでください。/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
