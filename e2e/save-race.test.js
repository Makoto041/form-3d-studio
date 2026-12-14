// 「保存」の応答を待つ間に画面が変わっても、届いた応答が編集中の設計や別の作品を書き換えないことの検証（Issue #62）。
// 順序は page.route の関門で決める（保存の要求は実際にサーバーへ送り、本物の応答を受けてから、画面へ渡すのを止める）。固定の待ちには頼らない。
//  a. 同じ作品のまま、待つ間に設計が変わる（寸法・名前の編集、先に送っていた AI の返答の適用）。新規保存（POST）と版の追加の両方。
//  b. 待つ間に別の作品を開く・新しい作品を始める。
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
const frames = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const settled = async (page) => { await page.waitForLoadState('networkidle'); await frames(page); };

async function createWork(name, height) {
  const spec = { ...defaultSpec(), name, params: { ...defaultSpec().params, height } };
  const res = await fetch(`${server.url}/api/works`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ spec, source: 'manual', prompt: null, reply: null }) });
  const body = await res.json();
  assert.ok(body.work?.id, JSON.stringify(body).slice(0, 200));
  return body.work.id;
}
const serverWork = async (id) => (await (await fetch(`${server.url}/api/works/${id}`)).json()).work;

async function openApp() {
  const context = await browser.newContext({ ...iphone });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { context, page, problems };
}

/** 保存（POST）の応答を 1 回だけ止める。release() で本物の応答を画面へ渡す。 */
async function holdSave(page) {
  let release;
  let reached;
  const gate = new Promise((resolve) => { release = resolve; });
  const held = new Promise((resolve) => { reached = resolve; });
  let taken = false;
  await page.route(/\/api\/works(\/[0-9a-f-]{36}\/versions)?$/, async (route) => {
    if (route.request().method() !== 'POST' || taken) return route.continue();
    taken = true;
    const response = await route.fetch(); // 要求は実際に送られ、サーバーでは保存が済む
    reached();
    await gate;
    await route.fulfill({ response });
  });
  return { release, held };
}
/** 返答を止めた AI への送信（応答はあとで release）。 */
async function holdAi(page, prompt) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/generate', async (route) => { await gate; await route.continue(); });
  await page.fill('#prompt', prompt);
  await page.click('#send');
  await page.waitForFunction(() => window.__form.state().busy === true);
  return release;
}

async function rename(page, name) {
  await page.locator('#work-name').tap();
  await page.locator('#rename-input').fill(name);
  await page.locator('#rename-form button[type=submit]').tap();
  await page.waitForFunction((n) => document.getElementById('work-name').innerText.includes(n), name);
}
/** 保存の応答待ちを作る: シートで保存を押し、要求がサーバーへ届いたあと、シートを閉じる。 */
async function startSave(page) {
  const hold = await holdSave(page);
  await page.locator('#open-output').tap();
  await page.locator('#save').tap();
  await hold.held;
  await page.locator('#close-output').tap();
  return hold.release;
}
const openList = async (page) => {
  await page.locator('#open-collection').tap();
  await page.waitForFunction(() => document.querySelectorAll('#work-list .work button.open').length >= 1);
  await settled(page);
};
const openFromList = async (page, name) => {
  await openList(page);
  await page.locator('#work-list .work button.open', { hasText: name }).tap();
  await page.waitForFunction((n) => document.getElementById('work-name').innerText.includes(n) && !document.getElementById('collection').open, name);
};

// ---------------------------------------------------------------- a. 同じ作品のまま、待つ間に設計が変わる

test('a1. 新規保存（POST）の応答を待つ間に名前を編集。応答が届いても編集は残り、未保存のまま。保存した版は保存した内容', async () => {
  const { context, page, problems } = await openApp();
  try {
    await rename(page, 'Saved 01');
    const release = await startSave(page);
    await rename(page, 'Edited 02');
    release();
    await page.waitForFunction(() => window.__form.state().workId !== null);
    await settled(page);
    const state = await formState(page);
    assert.equal(state.spec.name, 'Edited 02', '待つ間の編集が残る');
    assert.equal(state.dirty, true, '未保存のまま');
    assert.equal(state.versions, 1, '保存した版は反映される');
    assert.ok(state.undoCount > 0, '元に戻す履歴が残る');
    assert.equal((await serverWork(state.workId)).versions[0].spec.name, 'Saved 01', 'サーバーには保存した内容');
    // 保存し直すと、編集が次の版になる
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().versions === 2 && !window.__form.state().dirty);
    assert.equal((await serverWork(state.workId)).versions[0].spec.name, 'Edited 02');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('a2. 版の追加（既存の作品への保存）の応答を待つ間に名前を編集。編集は残り、未保存のまま', async () => {
  const id = await createWork('作品 V', 130);
  const { context, page, problems } = await openApp();
  try {
    await openFromList(page, '作品 V');
    await rename(page, 'Saved 01');
    const release = await startSave(page);
    await rename(page, 'Edited 02');
    release();
    await page.waitForFunction(() => window.__form.state().versions === 2);
    await settled(page);
    const state = await formState(page);
    assert.equal(state.workId, id);
    assert.equal(state.spec.name, 'Edited 02', '待つ間の編集が残る');
    assert.equal(state.dirty, true, '未保存のまま');
    assert.ok(state.undoCount > 0, '元に戻す履歴が残る');
    const latest = (await serverWork(id)).versions[0];
    assert.equal(latest.seq, 2);
    assert.equal(latest.spec.name, 'Saved 01');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('a3. 保存の応答を待つ間に、先に送っていた AI の返答が適用される。応答が届いても AI の編集は残り、未保存のまま', async () => {
  const { context, page, problems } = await openApp();
  try {
    const before = (await formState(page)).spec.params.height;
    const releaseAi = await holdAi(page, '高さを150mmに');
    const release = await startSave(page);
    releaseAi();
    await page.waitForFunction(() => !window.__form.state().busy);
    assert.equal((await formState(page)).spec.params.height, 150, 'AI の返答が適用された');
    release();
    await page.waitForFunction(() => window.__form.state().workId !== null);
    await settled(page);
    const state = await formState(page);
    assert.equal(state.spec.params.height, 150, 'AI の編集が残る');
    assert.equal(state.dirty, true, '未保存のまま');
    assert.ok(state.undoCount > 0);
    assert.equal((await serverWork(state.workId)).versions[0].spec.params.height, before, '保存した版は AI の編集の前');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- b. 待つ間に別の作品へ替わる

test('b1. 新規保存（POST）の応答を待つ間に作品 D を開く。応答は D の画面を書き換えない（保存自体は済んでいる）', async () => {
  const idD = await createWork('作品 D', 120);
  const { context, page, problems } = await openApp();
  try {
    const release = await startSave(page); // 既定の設計を新規保存
    await openFromList(page, '作品 D');
    const before = await formState(page);
    assert.equal(before.workId, idD);
    release();
    await settled(page);
    await page.waitForFunction(() => /として保存しました/.test(document.getElementById('toast').textContent), null, { timeout: 5000 }); // 保存済みの知らせは出る
    const state = await formState(page);
    assert.equal(state.workId, idD, 'D のまま');
    assert.equal(state.spec.params.height, 120);
    assert.equal(state.dirty, false);
    assert.equal(state.versions, before.versions);
    assert.deepEqual(state.spec, before.spec);
    assert.match(await page.locator('#work-name').innerText(), /作品 D/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('b2. 版の追加の応答を待つ間に、別の作品 E を開く。応答は E の画面を書き換えない（D の版はサーバーに積まれる）', async () => {
  const idD = await createWork('作品 D2', 121);
  const idE = await createWork('作品 E2', 141);
  const { context, page, problems } = await openApp();
  try {
    await openFromList(page, '作品 D2');
    await rename(page, 'Saved 01');
    const release = await startSave(page);
    await openList(page);
    await page.locator('#work-list .work button.open', { hasText: '作品 E2' }).tap();
    await page.waitForSelector('#confirm[open]'); // 保存の応答前は、まだ未保存の扱い
    await page.locator('#confirm-ok').tap();
    await page.waitForFunction((id) => window.__form.state().workId === id, idE);
    const before = await formState(page);
    release();
    await page.waitForFunction(() => /として保存しました/.test(document.getElementById('toast').textContent), null, { timeout: 5000 });
    await settled(page);
    const state = await formState(page);
    assert.equal(state.workId, idE, 'E のまま');
    assert.deepEqual(state.spec, before.spec);
    assert.equal(state.spec.params.height, 141);
    assert.equal(state.dirty, false);
    assert.equal(state.versions, before.versions);
    assert.equal((await serverWork(idD)).versions[0].spec.name, 'Saved 01', 'D の保存は済んでいる');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('b3. 新規保存（POST）の応答を待つ間に「新しい作品」を始める。応答は新しい作品に id も版も書かない', async () => {
  const { context, page, problems } = await openApp();
  try {
    await rename(page, 'Saved 01');
    const release = await startSave(page);
    await page.locator('#open-collection').tap();
    await page.evaluate(() => document.getElementById('new-work').click());
    await page.waitForSelector('#confirm[open]');
    await page.locator('#confirm-ok').tap();
    await page.waitForFunction(() => !/Saved 01/.test(document.getElementById('work-name').innerText));
    const before = await formState(page);
    assert.equal(before.workId, null);
    release();
    await page.waitForFunction(() => /として保存しました/.test(document.getElementById('toast').textContent), null, { timeout: 5000 });
    await settled(page);
    const state = await formState(page);
    assert.equal(state.workId, null, '新しい作品は未保存のまま');
    assert.equal(state.versions, 0);
    assert.deepEqual(state.spec, before.spec);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
