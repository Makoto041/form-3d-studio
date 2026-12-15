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

const HEAD = '別の画面で変更されていたため、';
const STALE = '形の表示を更新できませんでした。画面の形は前のままです。「もう一度確かめる」で最新の形を表示してください。';
const NEXT = '最新の一覧を確かめてから、もう一度操作してください。';
/** （小数のずれは 1px まで許す）要素の矩形が、パネル本文（スクロールする .ops-body）の矩形の中に全部入っているか（window 基準ではない。本文で切られて見えない場合を見逃さない）。 */
const inBody = (page, selector) => page.locator(selector).evaluate((node) => {
  const body = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect();
  const rect = node.getBoundingClientRect();
  return { ok: rect.height > 0 && rect.top >= body.top - 1 && rect.bottom <= body.bottom + 1, rect: [rect.top, rect.bottom], body: [body.top, body.bottom] };
});
const expectInBody = async (page, selector, message, minHeight = 0) => {
  const seen = await inBody(page, selector);
  assert.equal(seen.ok, true, `${message}: ${selector} ${JSON.stringify(seen.rect)} は本文 ${JSON.stringify(seen.body)} の外`);
  if (minHeight) assert.ok(seen.rect[1] - seen.rect[0] >= minHeight, `${message}: 高さ ${seen.rect[1] - seen.rect[0]} < ${minHeight}`);
};
const VIEWPORTS_TIGHT = [[320, 568], [390, 664]];
const VIEWPORTS_RETRY = [[320, 568], [390, 844]];

/** 409 のあとの画面: 適用していない旨の文（加工ごとの固定の文）・最新の一覧・使える状態。 */
async function expectRefreshed(page, declined, id, expectedOps) {
  await page.waitForFunction(() => /変更されていたため/.test(document.getElementById('ops-result').innerText));
  await ready(page);
  assert.equal(await page.locator('#ops-result span:not(.badge)').innerText(), `${HEAD}${declined}${NEXT}`);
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
    await expectRefreshed(A.page, '向きは足していません。', id, [SCALE]);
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
    assert.doesNotMatch(await resultText(A.page), /変更されていたため/);
    assert.deepEqual(await serverOps(id), [SCALE, { op: 'orient', up: '+x' }], '両方が入る');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [width, height] of VIEWPORTS_TIGHT) test(`b-1. 別のタブで足したあとの、古い一覧からの取り消しは、適用されず最新が出る（${width}×${height}）`, async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await A.page.setViewportSize({ width, height });
    await openAsset(A.page, id);
    await addScale(A.page, 100);
    await listCount(A.page, 1);
    await ready(A.page);
    for (const [n, up] of [[2, '+x'], [3, '+y'], [4, '-x']]) {
      await addOrient(A.page, up);
      await listCount(A.page, n);
      await ready(A.page);
    }
    await openAsset(B.page, id);
    await addOrient(B.page, '-y');
    await listCount(B.page, 5);
    await ready(B.page);
    await A.page.locator('#ops-undo').tap();
    await expectRefreshed(A.page, '取り消していません。', id, [SCALE, ...['+x', '+y', '-x', '-y'].map((up) => ({ op: 'orient', up }))]);
    // 断られたあとは、一覧（最後の行）と、押した取り消しの欄が見える位置にある（足す欄まで流れない）
    await expectInBody(A.page, '#ops-undo', '取り消しのボタンが本文内');
    await expectInBody(A.page, '#ops-list li:last-child', '一覧の最後の行が本文内');
    await expectInBody(A.page, '#ops-result-near', '断りの文が本文内');
    assert.deepEqual(A.puts.at(-1).operations, [SCALE, ...['+x', '+y'].map((up) => ({ op: 'orient', up }))], '送ろうとしたのは、手元の一覧から最後の 1 件を外したもの');
    assert.equal(A.puts.length, 5, '自動では送り直さない');
    // 新しい土台から取り消せる
    await A.page.locator('#ops-undo').tap();
    await listCount(A.page, 4);
    await ready(A.page);
    assert.deepEqual(await serverOps(id), [SCALE, ...['+x', '+y', '-x'].map((up) => ({ op: 'orient', up }))]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [width, height] of VIEWPORTS_TIGHT) test(`b-2. 別のタブで変わったあとの、古い一覧からの「元の形に戻す」（確認あり）は、適用されず最新が出る（${width}×${height}）`, async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await A.page.setViewportSize({ width, height });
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
    await expectRefreshed(A.page, '元の形には戻していません。', id, [SCALE]);
    await expectInBody(A.page, '#ops-reset', '元に戻すのボタンが本文内');
    await expectInBody(A.page, '#ops-list li:last-child', '一覧の最後の行が本文内');
    await expectInBody(A.page, '#ops-result-near', '断りの文が本文内');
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
    assert.doesNotMatch(await resultText(A.page), /変更されていたため/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [width, height] of VIEWPORTS_RETRY) test(`d. 409 のあとの読み直しが失敗したら、「もう一度確かめる」の流れ。確かめれば最新が出て、使える状態に戻る（${width}×${height}）`, async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await A.page.setViewportSize({ width, height });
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
    const shown = await A.page.locator('#ops-line').innerText() + await resultText(A.page);
    assert.match(shown, /別の画面で変更されていたため、向きは足していません。/, '読み直せなくても、押した加工が入っていないことを言う');
    assert.equal(await A.page.locator('#ops-result span:not(.badge)').innerText(), `${HEAD}向きは足していません。いまの一覧は確かめられませんでした。`, '足したかどうかが分からない文にしない');
    await expectInBody(A.page, '#ops-retry', '「もう一度確かめる」が本文内', 44);
    await expectInBody(A.page, '#ops-result', '断りの文が本文内');
    assert.doesNotMatch(shown, /反映しました/);
    assert.equal(A.puts.length, 1, '自動では送り直さない');
    assert.deepEqual(await serverOps(id), [SCALE], 'こちらの加工は入っていない');
    await A.page.unroute(assetGet);
    await A.page.locator('#ops-retry').tap();
    await ready(A.page);
    await listCount(A.page, 1);
    assert.equal(A.puts.length, 1);
    assert.equal(await A.page.locator('#ops-result span:not(.badge)').innerText(), `${HEAD}向きは足していません。${NEXT}`, '確かめたあとも、押した加工が入っていないことが分かる');
    await addOrient(A.page, '+x');
    await listCount(A.page, 2);
    await ready(A.page);
    assert.deepEqual(await serverOps(id), [SCALE, { op: 'orient', up: '+x' }]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [width, height] of VIEWPORTS_RETRY) test(`e-1. 409 のあと、資産は読めたが preview の取得が失敗（通信断）しても、押した加工が入っていないことを言う。確かめれば最新が出る（${width}×${height}）`, async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await A.page.setViewportSize({ width, height });
    await openAsset(A.page, id);
    await openAsset(B.page, id);
    await addScale(B.page, 100);
    await listCount(B.page, 1);
    await ready(B.page);
    const previewGet = /\/api\/gen\/assets\/[0-9a-f-]{36}\/preview(\?.*)?$/;
    await A.page.route(previewGet, (route) => route.abort('connectionreset'));
    await addOrient(A.page, '+x');
    await A.page.waitForFunction(() => /変更されていたため/.test(document.getElementById('ops-result').innerText));
    const shown = await resultText(A.page);
    assert.match(shown, /別の画面で変更されていたため、向きは足していません。/);
    assert.doesNotMatch(shown, /反映しました/);
    await ready(A.page);
    assert.equal(await A.page.locator('#ops-result span:not(.badge)').innerText(), `${HEAD}向きは足していません。${STALE}`, '一覧は読めているので、接続できなかったとは言わない');
    assert.equal(await A.page.locator('#ops-list li').count(), 1, '一覧は最新');
    await A.page.waitForSelector('#ops-retry:not([hidden])');
    await expectInBody(A.page, '#ops-retry', '「もう一度確かめる」が本文内', 44);
    await expectInBody(A.page, '#ops-result', '断りの文が本文内');
    assert.equal(A.puts.length, 1, '自動では送り直さない');
    assert.deepEqual(await serverOps(id), [SCALE], 'こちらの加工は入っていない');
    await A.page.unroute(previewGet);
    await A.page.locator('#ops-retry').tap();
    await ready(A.page);
    await listCount(A.page, 1);
    assert.equal(await A.page.locator('#ops-result span:not(.badge)').innerText(), `${HEAD}向きは足していません。${NEXT}`);
    assert.equal(A.puts.length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [width, height] of VIEWPORTS_RETRY) test(`e-2. 409 のあと、preview が大きすぎて取得できなくても（preview_too_large）、ready で「適用していない」と「形の表示を更新できなかった」を言う（${width}×${height}）`, async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await A.page.setViewportSize({ width, height });
    await openAsset(A.page, id);
    await openAsset(B.page, id);
    await addScale(B.page, 100);
    await listCount(B.page, 1);
    await ready(B.page);
    const previewGet = /\/api\/gen\/assets\/[0-9a-f-]{36}\/preview(\?.*)?$/;
    await A.page.route(previewGet, (route) => route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: { code: 'preview_too_large', message: '形が大きいため、この画面では表示できません。' } }) }));
    await addOrient(A.page, '+x');
    await A.page.waitForFunction(() => /変更されていたため/.test(document.getElementById('ops-result').innerText));
    await ready(A.page);
    assert.equal(await A.page.locator('#ops-result span:not(.badge)').innerText(), `${HEAD}向きは足していません。${STALE}`);
    assert.equal(await A.page.locator('#ops-list li').count(), 1, '一覧は最新');
    assert.equal(A.puts.length, 1);
    await A.page.waitForSelector('#ops-retry:not([hidden])');
    await expectInBody(A.page, '#ops-retry', '「もう一度確かめる」が本文内', 44);
    await expectInBody(A.page, '#ops-result', '断りの文が本文内');
    await A.page.unroute(previewGet);
    await A.page.locator('#ops-retry').tap();
    await ready(A.page);
    assert.equal(await A.page.locator('#ops-result span:not(.badge)').innerText(), `${HEAD}向きは足していません。${NEXT}`);
    assert.deepEqual(await serverOps(id), [SCALE]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [width, height] of VIEWPORTS_TIGHT) test(`f. 穴あけが断られた（409）あとも、断りの文が本文の中に見える（${width}×${height}）。足す欄の入力が縦に長くても`, async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await A.page.setViewportSize({ width, height });
    await openAsset(A.page, id);
    await addScale(A.page, 100);
    await listCount(A.page, 1);
    await ready(A.page);
    await openAsset(B.page, id);
    await addOrient(B.page, '-y');
    await listCount(B.page, 2);
    await ready(B.page);
    await A.page.locator('#ops-kind').selectOption('drill');
    await A.page.locator('#ops-drill-d').fill('5');
    await A.page.locator('#ops-add-drill').tap();
    await expectRefreshed(A.page, '穴はあけていません。', id, [SCALE, { op: 'orient', up: '-y' }]);
    await expectInBody(A.page, '#ops-result-near', '断りの文が本文内');
    assert.equal(A.puts.length, 2, '自動では送り直さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [width, height] of VIEWPORTS_RETRY) test(`d-2. 大きさ指定済みの一覧から始めても、409 のあと読み直しの GET が通信断なら、「もう一度確かめる」と断りの文が本文の中にある。フォーカスは「もう一度確かめる」へ移り、読み上げは 1 回（${width}×${height}）`, async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await A.page.setViewportSize({ width, height });
    await openAsset(A.page, id);
    await addScale(A.page, 100);
    await listCount(A.page, 1);
    await ready(A.page);
    await addOrient(A.page, '+x');
    await listCount(A.page, 2);
    await ready(A.page);
    await openAsset(B.page, id);
    await addOrient(B.page, '-y');
    await listCount(B.page, 3);
    await ready(B.page);
    const assetGet = /\/api\/gen\/assets\/[0-9a-f-]{36}(\?.*)?$/;
    await A.page.route(assetGet, (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await A.page.evaluate(() => {
      window.__announce = 0;
      new MutationObserver((records) => { for (const r of records) if ([...r.addedNodes].some((n) => (n.textContent ?? '').includes('変更されていたため'))) window.__announce += 1; }).observe(document.getElementById('ops-result'), { childList: true, subtree: true });
    });
    await addOrient(A.page, '+y');
    await A.page.waitForSelector('#mesh-ops[data-state=checking]');
    await A.page.waitForSelector('#ops-retry:not([hidden])');
    await expectInBody(A.page, '#ops-retry', '「もう一度確かめる」が本文内', 44);
    await expectInBody(A.page, '#ops-result', '断りの文が本文内');
    assert.equal(await A.page.evaluate(() => document.activeElement?.id), 'ops-retry', 'フォーカスは「もう一度確かめる」');
    assert.equal(await A.page.evaluate(() => window.__announce), 1, '読み上げる文は 1 回');
    assert.equal(A.puts.length, 3, '自動では送り直さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('e-3. 409 のあと形の取得が失敗した状態（大きさ指定済み）でも、フォーカスは「もう一度確かめる」へ移り、読み上げは 1 回。通常の 409 は押したボタンに残る', async () => {
  const id = await makeAsset();
  const { context, problems, A, B } = await openTabs();
  try {
    await A.page.setViewportSize({ width: 390, height: 844 });
    await openAsset(A.page, id);
    await addScale(A.page, 100);
    await listCount(A.page, 1);
    await ready(A.page);
    await openAsset(B.page, id);
    await addOrient(B.page, '-y');
    await listCount(B.page, 2);
    await ready(B.page);
    const previewGet = /\/api\/gen\/assets\/[0-9a-f-]{36}\/preview(\?.*)?$/;
    await A.page.route(previewGet, (route) => route.abort('connectionreset'));
    await A.page.evaluate(() => {
      window.__announce = 0;
      new MutationObserver((records) => { for (const r of records) if ([...r.addedNodes].some((n) => (n.textContent ?? '').includes('変更されていたため'))) window.__announce += 1; }).observe(document.getElementById('ops-result'), { childList: true, subtree: true });
    });
    await addOrient(A.page, '+x');
    await A.page.waitForFunction(() => /変更されていたため/.test(document.getElementById('ops-result').innerText));
    await ready(A.page);
    await A.page.waitForSelector('#ops-retry:not([hidden])');
    assert.equal(await A.page.evaluate(() => document.activeElement?.id), 'ops-retry');
    assert.equal(await A.page.evaluate(() => window.__announce), 1);
    await expectInBody(A.page, '#ops-retry', '「もう一度確かめる」が本文内', 44);
    await A.page.unroute(previewGet);
    await A.page.locator('#ops-retry').tap();
    await ready(A.page);
    // 通常の 409（読み直し成功）は、押したボタンに残る
    await A.page.locator('#ops-kind').selectOption('orient');
    await A.page.locator('#ops-up').selectOption('+y');
    await B.page.locator('#ops-kind').selectOption('orient');
    await B.page.locator('#ops-up').selectOption('+y');
    await B.page.locator('#ops-add-orient').tap();
    await listCount(B.page, 3);
    await ready(B.page);
    await A.page.locator('#ops-add-orient').tap();
    await expectRefreshed(A.page, '向きは足していません。', id, [SCALE, { op: 'orient', up: '-y' }, { op: 'orient', up: '+y' }]);
    assert.equal(await A.page.evaluate(() => document.activeElement?.id), 'ops-add-orient', '通常の 409 は押したボタンに残す');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---- 確認ダイアログの間に土台が替わっても、未確認の土台を送らない（押した時点の一覧・版を控える） ----
const HELD = '確認の間に画面の内容が変わったため、';
const putOps = async (id, operations) => {
  const token = (await serverAsset(id)).version.token;
  const response = await fetch(`${server.url}/api/gen/assets/${id}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations, baseToken: token }) });
  assert.equal(response.status, 200, '前提: 別の書き手の更新');
  return token;
};
const askFlatten = async (page) => {
  await page.locator('#ops-kind').selectOption('flatten');
  const height = Number((await page.locator('#gen-dims-text').innerText()).split(' × ')[2].replace(' mm', ''));
  const depth = Math.floor(height * 0.6 * 10) / 10;
  await page.locator('#ops-depth').fill(String(depth));
  await page.locator('#ops-add-flatten').tap();
  await page.waitForSelector('#confirm[open]');
  return [{ op: 'flatten', depth }]; // 押した時点に入れた値で足す操作（送った一覧の期待に使う。PUT 自身からは取らない）
};
const askReset = async (page) => {
  await page.locator('#ops-reset').tap();
  await page.waitForSelector('#confirm[open]');
  return null; // 元の形に戻す: 送る一覧は空
};
/** この画面の confirmed を、確認ダイアログを出したまま読み直しで替える（公開された経路: 「もう一度確かめる」の click と同じ）。 */
async function replaceConfirmedWhileAsking(page, id) {
  const loaded = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === `/api/gen/assets/${id}`);
  await page.evaluate(() => document.getElementById('ops-retry').click());
  await loaded;
  await ready(page);
}
const okConfirm = async (page) => {
  await page.locator('#confirm-ok').evaluate((el) => el.click());
  await page.waitForFunction(() => !document.getElementById('confirm').open);
};

for (const [name, ask, declined, setup, other, after] of [
  ['flatten', askFlatten, '底面は平らにしていません。', [{ op: 'scale', axis: 'longest', to: 30 }], [{ op: 'scale', axis: 'longest', to: 30 }, { op: 'orient', up: '+x' }], null],
  ['reset', askReset, '元の形には戻していません。', [SCALE, { op: 'orient', up: '-y' }], [SCALE, { op: 'orient', up: '-y' }, { op: 'orient', up: '+x' }], null],
]) {
  test(`h-${name}. 確認を出している間に別のタブ（API）が更新 → 確認を押すと、控えた版で送って 409。サーバーは無書込・既存の断りの文`, async () => {
    const id = await makeAsset();
    await putOps(id, setup);
    const { context, problems, A } = await openTabs();
    try {
      await openAsset(A.page, id);
      await listCount(A.page, setup.length);
      const old = (await serverAsset(id)).version.token;
      const added = await ask(A.page);
      await putOps(id, other); // 確認の間に別の書き手が更新（この画面の confirmed は替わらない）
      const written = JSON.stringify((await serverAsset(id)).asset.operations);
      await okConfirm(A.page);
      await expectRefreshed(A.page, declined, id, other);
      assert.equal(JSON.stringify(await serverOps(id)), written, 'サーバーは無書込');
      assert.equal(A.puts.length, 1);
      assert.equal(A.puts[0].baseToken, old, '送ったのは押した時点の版');
      assert.deepEqual(A.puts[0].operations, added ? [...setup, ...added] : [], '送ったのは押した時点の一覧（確認の後で作り直さない）');
      assert.match(old, HEX64);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });

  test(`i-${name}. 同一画面で確認の間に confirmed が替わったら、PUT は 0 回。固定の文を本文に出し、自動では送り直さない`, async () => {
    const id = await makeAsset();
    await putOps(id, setup);
    const { context, problems, A } = await openTabs();
    try {
      await openAsset(A.page, id);
      await listCount(A.page, setup.length);
      await ask(A.page);
      await putOps(id, other); // サーバーも更新し、読み直しで画面の版も替える
      await replaceConfirmedWhileAsking(A.page, id);
      await listCount(A.page, other.length);
      await okConfirm(A.page);
      const held = name === 'flatten' ? '底を切り落としていません' : '元の形に戻していません';
      await A.page.waitForFunction((t) => document.getElementById('ops-result').innerText.includes(t), `${HELD}${held}。${NEXT}`);
      assert.equal(await A.page.locator('#ops-result span:not(.badge)').innerText(), `${HELD}${held}。${NEXT}`);
      await expectInBody(A.page, '#ops-result-near', '文（本文内の複写）が本文の中に見える');
      assert.equal(await A.page.locator('#ops-result-near span:not(.badge)').innerText(), `${HELD}${held}。${NEXT}`);
      assert.equal(A.puts.length, 0, 'PUT は 0 回');
      assert.equal(await A.page.locator('#confirm').evaluate((el) => el.open), false, '自動の再確認はしない');
      assert.deepEqual(await serverOps(id), other, 'サーバーは別の書き手のまま');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });

  test(`j-${name}. 確認の間に画面の内容が替わらなければ、押した時点の版・一覧で送る（同一画面）`, async () => {
    const id = await makeAsset();
    await putOps(id, setup);
    const { context, problems, A } = await openTabs();
    try {
      await openAsset(A.page, id);
      await listCount(A.page, setup.length);
      const token = (await serverAsset(id)).version.token;
      const added = await ask(A.page);
      await okConfirm(A.page);
      await A.page.waitForFunction((n) => document.querySelectorAll('#ops-list li').length !== n, setup.length);
      await ready(A.page);
      assert.equal(A.puts.length, 1);
      assert.equal(A.puts[0].baseToken, token);
      assert.deepEqual(A.puts[0].operations, added ? [...setup, ...added] : [], '送ったのは押した時点の一覧');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}
