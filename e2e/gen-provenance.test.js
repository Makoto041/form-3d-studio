// 開き直したときの来歴の表示（Phase 6 の最小是正）の通し確認: iPhone 相当の画面で、資産一覧・作品一覧・版（この版に戻す）・再読み込みのあとに、
// 詳細が (a) 模擬であること (b) 元の方式の表示名（内部の識別子は出さない） (c) 模擬の費用（無料は行なし。実費・無料・$0 と誤認させない）を保つこと。
// 来歴は、すでに呼んでいる GET の応答（資産の source）だけから出す。表示のための POST / PUT・外部への通信は 0 件。
// 有料の方式は模擬（FORM_GEN_ULTRA=mock。見積もり → 承認 → 実行）。鍵・外部通信なし（一時ポート・メモリ上の DB）。Chromium による模擬で、実機 Safari の確認ではない。
// FORM_SHOTS_DIR を指定すると、UI レビュー用の画像（deviceScaleFactor 2）をそこへ保存する（既定では何も書かない）。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
const SHOTS = process.env.FORM_SHOTS_DIR || null;

let server;
let browser;
let free;
let paid;
before(async () => {
  server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:', FORM_GEN_ULTRA: 'mock' }, { log: () => {} });
  browser = await chromium.launch();
  if (SHOTS) await fs.mkdir(SHOTS, { recursive: true });
  free = await prepare('mock-creative', '猫の置物（無料側）');
  paid = await prepare('mock-ultra', '猫の置物（有料側）');
});
after(async () => {
  await browser?.close();
  await server?.close();
});

const post = async (path, body) => (await fetch(`${server.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
const tokenOf = async (assetId) => (await (await fetch(`${server.url}/api/gen/assets/${assetId}`)).json()).asset.version.token;
const putOps = async (assetId, operations) => {
  const baseToken = await tokenOf(assetId);
  const res = await fetch(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations, baseToken }) });
  assert.equal(res.status, 200);
  return tokenOf(assetId);
};

/** 資産を 1 つ作り（有料は見積もり → 承認つきの実行）、2 つの版を持つ作品にする（API。画面の外の用意）。 */
async function prepare(providerId, prompt) {
  const idempotencyKey = `e2e-prov-${providerId}-0001`;
  let approval;
  if (providerId === 'mock-ultra') {
    const { quote } = await post('/api/gen/quotes', { prompt, providerId, imageSha256: null });
    approval = { quoteId: quote.id, providerId, maxUsd: quote.maxUsd };
  }
  const job = (await post('/api/gen/jobs', { prompt, providerId, idempotencyKey, ...(approval ? { approval } : {}) })).job;
  assert.equal(job.status, 'succeeded', JSON.stringify(job).slice(0, 200));
  const assetId = job.assetId;
  const t1 = await putOps(assetId, [{ op: 'scale', axis: 'z', to: 100 }]);
  assert.ok((await post(`/api/gen/assets/${assetId}/save`, { token: t1, workId: null })).version);
  const workId = (await (await fetch(`${server.url}/api/gen/mesh-works?limit=50&asset=${assetId}`)).json()).works[0].id;
  const t2 = await putOps(assetId, [{ op: 'scale', axis: 'z', to: 100 }, { op: 'orient', up: '+x' }]);
  assert.ok((await post(`/api/gen/assets/${assetId}/save`, { token: t2, workId, baseSeq: 1 })).version);
  return { assetId, workId };
}

async function openApp() {
  const context = await browser.newContext(SHOTS ? { ...iphone, deviceScaleFactor: 2 } : iphone);
  const page = await context.newPage();
  const problems = [];
  const writes = [];
  const external = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin !== server.url && !/^(data|blob):/.test(request.url())) external.push(request.url());
    if (request.method() !== 'GET') writes.push(`${request.method()} ${url.pathname}`);
  });
  await gotoApp(page);
  return { context, page, problems, writes, external };
}
async function gotoApp(page) {
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);
}
// 画像を撮るときだけ、シートが開く動き（rise）などのアニメーションの終了を待つ（通常の実行では待たない）。
const shot = async (page, name) => {
  if (!SHOTS) return;
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

/** 詳細（結果の画面）を読む。操作の欄が開いていれば閉じてから開く。 */
async function detailText(page, name = null) {
  if (await page.locator('#mesh-ops').isVisible()) await page.locator('#close-ops').tap();
  await page.locator('#gen-detail').tap();
  await page.waitForSelector('#gen[open]');
  const text = await page.locator('#gen-detail-list').innerText();
  const method = await page.locator('#gen-method').innerText();
  if (name) await shot(page, name);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('gen').open);
  return { text, method };
}
async function toDesign(page) {
  if (await page.locator('#open-collection').isVisible()) return;
  if (await page.locator('#mesh-ops').isVisible()) await page.locator('#close-ops').tap();
  await page.locator('#gen-back').tap();
  await page.waitForSelector('#open-collection', { state: 'visible' });
}
async function openFromAssets(page, id) {
  await toDesign(page);
  await page.locator('#open-collection').tap();
  await page.locator('#open-assets').tap();
  await page.waitForSelector(`#assets .asset-row[data-id="${id}"] button.open`);
  if (SHOTS) await shot(page, `assets-list-${id === free.assetId ? 'free' : 'paid'}`);
  await page.locator(`#assets .asset-row[data-id="${id}"] button.open`).tap();
  await page.waitForSelector('#mesh-ops[data-state=ready]');
}
async function openFromWorks(page, workId) {
  await toDesign(page);
  await page.locator('#open-collection').tap();
  await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${workId}"]`);
  if (SHOTS) await shot(page, `works-list-${workId === free.workId ? 'free' : 'paid'}`);
  await page.locator(`#mesh-work-list .mesh-row[data-id="${workId}"] button.open`).tap();
  await page.waitForSelector('#mesh-ops[data-state=ready]');
}

const FORBIDDEN_COST = /費用[^\n]*(無料|\$0\.00|\$0(?![.\d])|0 円)|無料[^\n]*費用/;
const NO_INTERNAL = /mock-creative|mock-ultra|mock-ultra-v1|ライセンス|メモ:/;

function assertFree({ text, method }, where) {
  assert.match(text, /^方式: 自由造形（模擬）$/m, `${where}: 方式の表示名`);
  assert.match(method, /自由造形（模擬）\s*模擬/, `${where}: 模擬のバッジ`);
  assert.doesNotMatch(text, /有料/, `${where}: 無料に「有料」は出ない`);
  assert.doesNotMatch(text, /費用/, `${where}: 無料の模擬は生成直後と同じく費用の行を出さない`);
  assert.doesNotMatch(text, FORBIDDEN_COST, where);
  assert.doesNotMatch(text + method, NO_INTERNAL, `${where}: 内部の識別子・メモ・ライセンスは出さない`);
}
function assertPaid({ text, method }, where) {
  assert.match(text, /^方式: 自由造形（有料・模擬）$/m, `${where}: 方式の表示名`);
  assert.match(method, /自由造形（有料・模擬）\s*模擬/, `${where}: 模擬のバッジ`);
  assert.match(text, /^費用（模擬）: \$0\.40（請求なし）$/m, `${where}: 模擬の費用（実費とは書かない）`);
  assert.doesNotMatch(text, FORBIDDEN_COST, where);
  assert.doesNotMatch(text + method, NO_INTERNAL, `${where}: 内部の識別子・メモ・ライセンスは出さない`);
}

for (const [name, kind, assertKind] of [['無料の模擬', 'free', assertFree], ['模擬の有料', 'paid', assertPaid]]) {
  test(`${name}: 資産一覧・作品一覧・版の再表示・再読み込みのあとも、方式（表示名）・模擬・費用が残る。表示で書き込み・外部通信は 0 件。日時に「更新」`, async () => {
    const target = kind === 'free' ? free : paid;
    const { context, page, problems, writes, external } = await openApp();
    try {
      // 資産一覧から
      await openFromAssets(page, target.assetId);
      assertKind(await detailText(page, `reshown-${kind}-from-assets`), '資産一覧から');
      // 再読み込みのあと
      await page.reload();
      await page.waitForFunction(() => window.__form?.state().online === true);
      await openFromAssets(page, target.assetId);
      assertKind(await detailText(page), '再読み込みのあと（資産一覧）');
      // 作品一覧から
      await openFromWorks(page, target.workId);
      assertKind(await detailText(page, `reshown-${kind}-from-works`), '作品一覧から');
      assert.deepEqual(writes, [], '再表示のあいだ、POST / PUT は 0 件');
      assert.deepEqual(external, [], '外部への request は 0 件');
      // 日時のラベル（作品一覧・資産一覧の小さな文）
      await toDesign(page);
      await page.locator('#open-collection').tap();
      await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${target.workId}"]`);
      assert.match(await page.locator(`#mesh-work-list .mesh-row[data-id="${target.workId}"]`).innerText(), /更新 \d/);
      await page.locator('#open-assets').tap();
      await page.waitForSelector(`#assets .asset-row[data-id="${target.assetId}"]`);
      assert.match(await page.locator(`#assets .asset-row[data-id="${target.assetId}"]`).innerText(), /更新 \d/);
      await page.reload();
      await page.waitForFunction(() => window.__form?.state().online === true);
      // 版の再表示（この版に戻す。利用者が押す明示の操作で、書き込みは PUT 1 件だけ）
      await openFromWorks(page, target.workId);
      writes.length = 0;
      await page.locator('#ops-history-title').scrollIntoViewIfNeeded();
      if (!(await page.locator('#ops-history-box').evaluate((el) => el.open))) await page.locator('#ops-history-title').tap();
      await page.locator('#ops-history-list .ops-version').filter({ has: page.locator('b', { hasText: /^v1$/ }) }).locator('button').tap();
      await page.waitForFunction(() => /v1 の形に戻しました。/.test(document.getElementById('ops-result').innerText));
      await page.waitForSelector('#mesh-ops[data-state=ready]:not([aria-busy])');
      assert.deepEqual(writes, [`PUT /api/gen/assets/${target.assetId}/operations`], '書き込みは、押した「この版に戻す」の PUT 1 件だけ');
      assertKind(await detailText(page, `reshown-${kind}-after-restore`), '版を戻したあと');
      assert.deepEqual(external, []);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('応答の値が想定外のとき（provider が未知・費用が不正）は、内部の識別子を出さず「不明」と言う。費用を 0 や無料と言わない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const source = { tier: 'ultra', provider: 'secret-x', model: 'm', mock: true, prompt: '', image: false, jobId: 'j', createdAt: '2026-12-01T00:00:00.000Z', costUsd: 'abc', license: null };
    await page.route(`**/api/gen/assets/${paid.assetId}?*`, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.asset.asset.source = source;
      await route.fulfill({ response, body: JSON.stringify(body) });
    });
    await openFromAssets(page, paid.assetId);
    const shown = await detailText(page, 'reshown-unknown');
    assert.match(shown.text, /^方式: 不明$/m);
    assert.equal(await page.locator('#gen-method-name').innerText(), '方式は不明');
    assert.match(shown.text, /^費用（模擬）: 不明（請求なし）$/m);
    assert.match(shown.method, /模擬/);
    assert.doesNotMatch(shown.text + shown.method, /secret-x|abc|無料|\$0/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('詳細を開き直すと、前回のスクロール位置が残らず、方式名が固定の見出しに覆われない（320×568）', async () => {
  const context = await browser.newContext({ ...iphone, viewport: { width: 320, height: 568 }, screen: { width: 320, height: 568 } });
  const page = await context.newPage();
  try {
    await gotoApp(page);
    await openFromAssets(page, paid.assetId);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-detail').tap();
    await page.waitForSelector('#gen[open]');
    const line = await page.locator('#gen-detail-list li', { hasText: '費用（模擬）' }).innerText();
    assert.equal(line, '費用（模擬）: $0.40（請求なし）');
    assert.equal(await page.locator('#gen-detail-list li', { hasText: '費用（模擬）' }).evaluate((el) => { const r = document.createRange(); r.selectNodeContents(el); return r.getClientRects().length; }), 1, '320 幅で 1 行に収まる');
    await page.locator('#gen-detail-list li').last().scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(() => document.getElementById('gen').scrollTop) > 0, '前提: 下へ送れている');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('gen').open);
    await page.locator('#gen-detail').tap();
    await page.waitForSelector('#gen[open]');
    assert.equal(await page.evaluate(() => document.getElementById('gen').scrollTop), 0);
    const { name, head } = await page.evaluate(() => {
      const h = document.querySelector('#gen .sheet-head, #gen header');
      return { name: document.getElementById('gen-method-name').getBoundingClientRect().top, head: h.getBoundingClientRect().bottom };
    });
    assert.ok(name >= head, `方式名の上端 ${name} は見出しの下端 ${head} 以上`);
  } finally { await context.close(); }
});
