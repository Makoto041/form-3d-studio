// 「大きさ・加工」パネルの条件付き更新（PUT の baseToken）の通し確認: 同じ端末の 2 つのタブ（同じ browser context の 2 ページ）で同じ形を開き、
// 片方で変えたあとの、もう片方の古い一覧からの加工・取り消し・元に戻すは、適用されず（409）、最新を表示する。自動では送り直さない。
// 鍵・外部通信なし（サーバーは一時ポート・メモリ上の DB）。Chromium による模擬で、実機 Safari の確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];

let server;
let browser;
let counter = 0;
before(async () => {
  server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:' }, { log: () => {} });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

const HEX64 = /^[0-9a-f]{64}$/;
const serverAsset = async (id) => (await (await fetch(`${server.url}/api/gen/assets/${id}`)).json()).asset;
const serverOps = async (id) => (await serverAsset(id)).asset.operations;
const makeAsset = async () => {
  counter += 1;
  const response = await fetch(`${server.url}/api/gen/jobs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '猫の置物', providerId: 'mock-creative', idempotencyKey: `e2e-conflict-${String(counter).padStart(4, '0')}` }),
  });
  return (await response.json()).job.assetId;
};

/** 同じ context の 2 ページ（同じ端末の 2 つのタブ）。PUT の本文を記録する。 */
async function openTabs() {
  const context = await browser.newContext(iphone);
  const problems = [];
  const tabs = [];
  for (const name of ['A', 'B']) {
    const page = await context.newPage();
    const puts = [];
    page.on('pageerror', (error) => problems.push(`${name} pageerror: ${error.message}`));
    page.on('console', (message) => { if (message.type() === 'error' && !/ERR_|Failed to load resource/.test(message.text())) problems.push(`${name} console: ${message.text()}`); });
    page.on('request', (request) => { if (request.method() === 'PUT' && new URL(request.url()).pathname.startsWith('/api/gen/')) puts.push(JSON.parse(request.postData())); });
    await page.goto(server.url);
    await page.waitForFunction(() => window.__form?.state().online === true);
    tabs.push({ page, puts });
  }
  return { context, problems, A: tabs[0], B: tabs[1] };
}

/** 生成したメッシュの一覧から、その形を開く（パネルは開き直しの流れで ready になる）。 */
async function openAsset(page, id) {
  await page.locator('#open-collection').tap();
  await page.locator('#open-assets').tap();
  await page.waitForSelector(`#assets .asset-row[data-id="${id}"] button.open`);
  await page.locator(`#assets .asset-row[data-id="${id}"] button.open`).tap();
  await page.waitForSelector('#mesh-ops[data-state=ready]');
}

const ready = (page) => page.waitForSelector('#mesh-ops[data-state=ready]');
const listCount = (page, n) => page.waitForFunction((count) => document.querySelectorAll('#ops-list li').length === count, n);
const listTexts = (page) => page.locator('#ops-list li').evaluateAll((items) => items.map((li) => li.querySelector('b').textContent));
const resultText = (page) => page.locator('#ops-result').innerText();

async function addScale(page, to) {
  await page.locator('#ops-kind').selectOption('scale');
  await page.locator('#ops-axis').selectOption('longest');
  await page.locator('#ops-to').fill(String(to));
  await page.locator('#ops-add-scale').tap();
}
async function addOrient(page, up) {
  await page.locator('#ops-kind').selectOption('orient');
  await page.locator('#ops-up').selectOption(up);
  await page.locator('#ops-add-orient').tap();
}
const SCALE = { op: 'scale', axis: 'longest', to: 100 };

/** 409 のあとの画面: 適用していない旨の文・最新の一覧・使える状態。 */
async function expectRefreshed(page, name, id, expectedOps) {
  await page.waitForFunction(() => /適用していません/.test(document.getElementById('ops-result').innerText));
  await ready(page);
  assert.equal(await page.locator('#ops-result span:not(.badge)').innerText(), `別の画面で変更されていたため、${name}は適用していません。最新の内容を表示しました。`);
  assert.equal(await page.locator('#ops-list li').count(), expectedOps.length, '一覧は最新（別のタブの変更）');
  assert.deepEqual(await serverOps(id), expectedOps, 'サーバーの一覧も別のタブのまま（こちらの加工は入っていない）');
  assert.equal(await page.locator('#ops-retry').isVisible(), false);
}

test('a. 別のタブで大きさを足したあと、古い一覧から向きを足すと、適用されず最新が出る。もう一度足せば通る', async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await openAsset(A.page, id);
    await openAsset(B.page, id);
    await addScale(B.page, 100);
    await listCount(B.page, 1);
    await ready(B.page);
    await addOrient(A.page, '+x');
    await expectRefreshed(A.page, '向き', id, [SCALE]);
    assert.equal(A.puts.length, 1, '自動では送り直さない');
    assert.deepEqual(A.puts[0].operations, [{ op: 'orient', up: '+x' }]);
    assert.match(A.puts[0].baseToken, HEX64);
    assert.match(await A.page.locator('#ops-list li').innerText(), /長辺を 100 mm に/);
    // 次の加工は新しい土台から
    await addOrient(A.page, '+x');
    await listCount(A.page, 2);
    await ready(A.page);
    assert.equal(A.puts.length, 2);
    assert.deepEqual(A.puts[1].operations, [SCALE, { op: 'orient', up: '+x' }]);
    assert.doesNotMatch(await resultText(A.page), /適用していません/);
    assert.deepEqual(await serverOps(id), [SCALE, { op: 'orient', up: '+x' }], '両方が入る');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('b-1. 別のタブで足したあとの、古い一覧からの取り消しは、適用されず最新が出る', async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await openAsset(A.page, id);
    await addScale(A.page, 100);
    await listCount(A.page, 1);
    await ready(A.page);
    await openAsset(B.page, id);
    await addOrient(B.page, '+x');
    await listCount(B.page, 2);
    await ready(B.page);
    await A.page.locator('#ops-undo').tap();
    await expectRefreshed(A.page, '取り消し', id, [SCALE, { op: 'orient', up: '+x' }]);
    assert.deepEqual(A.puts.at(-1).operations, [], '送ろうとしたのは空の一覧（最後の 1 件を外した）');
    assert.equal(A.puts.length, 2, '自動では送り直さない');
    // 新しい土台から取り消せる
    await A.page.locator('#ops-undo').tap();
    await listCount(A.page, 1);
    await ready(A.page);
    assert.deepEqual(await serverOps(id), [SCALE]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('b-2. 別のタブで変わったあとの、古い一覧からの「元の形に戻す」（確認あり）は、適用されず最新が出る', async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await openAsset(A.page, id);
    await addScale(A.page, 100);
    await listCount(A.page, 1);
    await ready(A.page);
    await addOrient(A.page, '+x');
    await listCount(A.page, 2);
    await ready(A.page);
    await openAsset(B.page, id);
    await B.page.locator('#ops-undo').tap();
    await listCount(B.page, 1);
    await ready(B.page);
    await A.page.locator('#ops-reset').tap();
    await A.page.waitForSelector('#confirm[open]');
    await A.page.locator('#confirm-ok').tap();
    await expectRefreshed(A.page, '元の形に戻す操作', id, [SCALE]);
    assert.deepEqual(A.puts.at(-1).operations, []);
    assert.equal(A.puts.length, 3, '自動では送り直さない');
    // 新しい土台からなら通る（1 件なので確認なし）
    await A.page.locator('#ops-reset').tap();
    await listCount(A.page, 0);
    await ready(A.page);
    assert.deepEqual(await serverOps(id), []);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('c. 1 つのタブの通常の流れ（追加 → 取り消し → 追加）は従来どおり。PUT の本文には、直前に読んだ版の baseToken が入る', async () => {
  const id = await makeAsset();
  const { context, problems, A } = await openTabs();
  try {
    await openAsset(A.page, id);
    const t0 = (await serverAsset(id)).version.token;
    await addScale(A.page, 100);
    await listCount(A.page, 1);
    await ready(A.page);
    assert.match(await A.page.locator('#ops-status').innerText(), /大きさを反映しました。/);
    const t1 = (await serverAsset(id)).version.token;
    await A.page.locator('#ops-undo').tap();
    await listCount(A.page, 0);
    await ready(A.page);
    assert.match(await A.page.locator('#ops-status').innerText(), /取り消しを反映しました。/);
    const t2 = (await serverAsset(id)).version.token;
    await addOrient(A.page, '+x');
    await listCount(A.page, 1);
    await ready(A.page);
    assert.match(await A.page.locator('#ops-status').innerText(), /向きを反映しました。/);
    assert.equal(A.puts.length, 3);
    assert.deepEqual(A.puts.map((p) => Object.keys(p).sort()), [['baseToken', 'operations'], ['baseToken', 'operations'], ['baseToken', 'operations']]);
    assert.deepEqual(A.puts.map((p) => p.baseToken), [t0, t1, t2], '読んだ時点の版');
    for (const token of [t0, t1, t2]) assert.match(token, HEX64);
    assert.doesNotMatch(await resultText(A.page), /適用していません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('d. 409 のあとの読み直しが失敗したら、「もう一度確かめる」の流れ。確かめれば最新が出て、使える状態に戻る', async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await openAsset(A.page, id);
    await openAsset(B.page, id);
    await addScale(B.page, 100);
    await listCount(B.page, 1);
    await ready(B.page);
    const assetGet = /\/api\/gen\/assets\/[0-9a-f-]{36}(\?.*)?$/;
    await A.page.route(assetGet, (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await addOrient(A.page, '+x');
    await A.page.waitForSelector('#mesh-ops[data-state=checking]');
    await A.page.waitForSelector('#ops-retry:not([hidden])');
    assert.doesNotMatch(await A.page.locator('#ops-line').innerText() + await resultText(A.page), /適用していません|反映しました/);
    assert.equal(A.puts.length, 1, '自動では送り直さない');
    assert.deepEqual(await serverOps(id), [SCALE], 'こちらの加工は入っていない');
    await A.page.unroute(assetGet);
    await A.page.locator('#ops-retry').tap();
    await ready(A.page);
    await listCount(A.page, 1);
    assert.equal(A.puts.length, 1);
    await addOrient(A.page, '+x');
    await listCount(A.page, 2);
    await ready(A.page);
    assert.deepEqual(await serverOps(id), [SCALE, { op: 'orient', up: '+x' }]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
