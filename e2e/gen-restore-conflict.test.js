// 作品の履歴の「この版に戻す」の条件付き更新（PUT の baseToken）の通し確認: 同じ端末の 2 つのタブ（同じ browser context の 2 ページ）で同じ作品を開き、
// 片方が変えたあとの、もう片方の「この形に戻す」は、押した時点の版を土台とする（確認や読み直しの間に差し替えない）。
// 読み直しの時点で版が替わっていれば、確認も送信も出さずに断る。読み直しのあとに替わった場合は、サーバーが 409 で断る。どちらも何も書かれず、自動では送り直さない。
// 断られたあとは、履歴の欄の中に「戻していません」を出す。読み直し・形の取得が失敗しても、その事実と「もう一度確かめる」が見える。
// 鍵・外部通信なし（サーバーは一時ポート・メモリ上の DB）。Chromium による模擬で、実機 Safari の確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';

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

const HEX64 = /^[0-9a-f]{64}$/;
const post = async (path, body) => (await fetch(`${server.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
const assetOf = async (id) => (await (await fetch(`${server.url}/api/gen/assets/${id}`)).json()).asset;
const tokenOf = async (id) => (await assetOf(id)).version.token;
const serverOps = async (id) => (await assetOf(id)).asset.operations;
/** PUT .../operations は baseToken が必須。直前の GET の version.token を足して送る（画面の外から、別の書き手として置き換える）。 */
async function putWithBase(assetId, operations) {
  const res = await fetch(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations, baseToken: await tokenOf(assetId) }) });
  assert.equal(res.status, 200);
}

let counter = 0;
const OPS = [
  [{ op: 'scale', axis: 'z', to: 100 }],
  [{ op: 'scale', axis: 'z', to: 100 }, { op: 'orient', up: '+x' }],
  [{ op: 'scale', axis: 'z', to: 100 }, { op: 'orient', up: '+x' }, { op: 'flatten', depth: 1 }],
];
/** 3 つの版を持つ作品を API で用意する（v1: 高さ 100 mm / v2: + 向き / v3: + 底面の平坦化）。資産の形は v3 のまま。 */
async function prepareThree() {
  counter += 1;
  const assetId = (await post('/api/gen/jobs', { prompt: `戻しの競合 ${counter}`, providerId: 'mock-creative', idempotencyKey: `e2e-restore-conflict-${String(counter).padStart(4, '0')}` })).job.assetId;
  const tokens = [];
  let workId = null;
  for (const [index, operations] of OPS.entries()) {
    await putWithBase(assetId, operations);
    const token = await tokenOf(assetId);
    const saved = await post(`/api/gen/assets/${assetId}/save`, index === 0 ? { token, workId: null } : { token, workId, baseSeq: index });
    assert.ok(saved.version, JSON.stringify(saved).slice(0, 200));
    if (index === 0) workId = (await (await fetch(`${server.url}/api/gen/mesh-works?limit=50&asset=${assetId}`)).json()).works[0].id;
    tokens.push(token);
  }
  assert.equal(new Set(tokens).size, 3);
  return { assetId, workId, tokens };
}

/** 同じ context の 2 ページ（同じ端末の 2 つのタブ）。PUT の本文を記録する。 */
async function openTabs(viewport = null) {
  const context = await browser.newContext(viewport ? { ...iphone, viewport, screen: viewport } : iphone);
  const problems = [];
  const tabs = [];
  for (const name of ['A', 'B']) {
    const page = await context.newPage();
    const puts = [];
    page.on('pageerror', (error) => problems.push(`${name} pageerror: ${error.message}`));
    page.on('console', (message) => { if (message.type() === 'error' && !/ERR_|net::|Failed to load resource|status of/.test(message.text())) problems.push(`${name} console: ${message.text()}`); });
    page.on('request', (request) => { if (request.method() === 'PUT' && new URL(request.url()).pathname.endsWith('/operations')) puts.push(JSON.parse(request.postData())); });
    await page.goto(server.url);
    await page.waitForFunction(() => window.__form?.state().online === true);
    tabs.push({ page, puts });
  }
  return { context, problems, A: tabs[0], B: tabs[1] };
}
async function openWork(page, workId) {
  await page.locator('#open-collection').tap();
  await page.waitForFunction(() => !document.querySelector('#work-list > p') && !!document.querySelector('#work-list > *'));
  await page.waitForSelector(`#mesh-work-list .mesh-row[data-id="${workId}"]`);
  await page.locator(`#mesh-work-list .mesh-row[data-id="${workId}"] button.open`).tap();
  await page.waitForSelector('#mesh-ops[data-state=ready]');
  await page.locator('#ops-history-title').scrollIntoViewIfNeeded();
  if (!(await page.locator('#ops-history-box').evaluate((el) => el.open))) await page.locator('#ops-history-title').tap();
}
const rowOf = (page, seq) => page.locator('#ops-history-list .ops-version').filter({ has: page.locator('b', { hasText: new RegExp(`^v${seq}$`) }) });
const settled = (page) => page.waitForSelector('#mesh-ops[data-state=ready]:not([aria-busy])');
const historyText = (page) => page.locator('#ops-history-result span:not(.badge)').innerText();
const resultSpan = (page) => page.locator('#ops-result span:not(.badge)').innerText();

/** 待たせる要求を、arm() のあとの最初の 1 回だけ release() まで止める。 */
async function holdArmed(page, pattern) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let armed = false;
  let held = false;
  await page.route(pattern, async (route) => {
    if (armed && !held && route.request().method() === 'GET') { held = true; await gate; }
    try { await route.fallback(); } catch { /* 取り消されて、すでに閉じた要求 */ }
  });
  return { arm: () => { armed = true; }, release: () => release(), arrived: () => held };
}
const reach = async (page, gate) => { for (let i = 0; i < 150 && !gate.arrived(); i += 1) await page.waitForTimeout(20); assert.equal(gate.arrived(), true, '待たせた要求に届いている'); };
const assetGet = (assetId) => new RegExp(`/api/gen/assets/${assetId}(\\?.*)?$`);
const opsUrl = (assetId) => `**/api/gen/assets/${assetId}/operations`;

const HEAD = '別の画面で変更されていたため、';
const declinedText = (seq) => `v${seq} の形には戻していません。`;
const NEXT = '最新の一覧と履歴を確かめてから、もう一度操作してください。';
const STALE = '形の表示を更新できませんでした。画面の形は前のままです。「もう一度確かめる」で最新の形を表示してください。';
/** （小数のずれは 1px まで許す）要素の矩形が、パネル本文（スクロールする .ops-body）の矩形の中に全部入っているか。 */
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

/**
 * 読み直しの待ち中の競合: A は v3（いまの形・保存済み）を見ている。A が v1 の「この形に戻す」を押し、戻す前の読み直し（GET）の待ち中に、B が v2 に戻す。
 * 読み直しが届くと、A の画面は v2 になっていて押した時点の版（v3）と違うので、確認も PUT も出さずに断る。
 */
async function raceWithoutConfirm({ A, B }, { assetId, tokens }) {
  const gate = await holdArmed(A.page, assetGet(assetId));
  gate.arm();
  await rowOf(A.page, 1).locator('button').tap();
  await reach(A.page, gate);
  await rowOf(B.page, 2).locator('button').tap();
  await B.page.waitForFunction(() => /v2 の形に戻しました。/.test(document.getElementById('ops-result').innerText));
  await settled(B.page);
  assert.equal(await tokenOf(assetId), tokens[1], 'B が v2 に戻した');
  gate.release();
}

test('a. 読み直しの待ち中に B が v2 に戻すと、A は確認も PUT も出さずに断る。何も書かれず、履歴の欄に「戻していません」。新しい版からならもう一度押せる', async () => {
  const set = await prepareThree();
  const { assetId, workId, tokens } = set;
  const { context, problems, A, B } = await openTabs();
  try {
    await openWork(A.page, workId);
    await openWork(B.page, workId);
    await raceWithoutConfirm({ A, B }, set);
    await A.page.waitForFunction(() => /戻していません/.test(document.getElementById('ops-history-result')?.innerText ?? ''));
    await settled(A.page);
    assert.equal(await A.page.locator('#confirm').evaluate((el) => el.open), false, '確認を出さない');
    assert.equal(A.puts.length, 0, 'PUT は送らない');
    assert.deepEqual(await serverOps(assetId), OPS[1], 'サーバーの一覧は B のまま（書かれていない）');
    assert.equal(await tokenOf(assetId), tokens[1]);
    assert.equal(await resultSpan(A.page), `${HEAD}${declinedText(1)}${NEXT}`);
    assert.equal(await historyText(A.page), `${HEAD}${declinedText(1)}${NEXT}`, '履歴の欄の中にも同じ文が出る');
    assert.doesNotMatch(await A.page.locator('#mesh-ops').innerText(), /戻しました|戻ったかを確かめます|戻しています/, '「戻しました」と「戻していません」を並べない。「戻しています…」は残らない');
    assert.equal(await A.page.locator('#ops-list li').count(), OPS[1].length, '一覧は最新（B の変更）');
    assert.match(await rowOf(A.page, 2).innerText(), /いまの形/, '履歴も最新');
    assert.equal(await rowOf(A.page, 1).locator('button').count(), 1, '新しい土台から、もう一度押せる');
    // 新しい土台からなら通る
    await rowOf(A.page, 1).locator('button').tap();
    await A.page.waitForFunction(() => /v1 の形に戻しました。/.test(document.getElementById('ops-result').innerText));
    await settled(A.page);
    assert.equal(A.puts.length, 1);
    assert.equal(A.puts[0].baseToken, tokens[1], '次の操作は、押した時点の（最新の）版から');
    assert.equal(await tokenOf(assetId), tokens[0]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('b. 確認なしの経路（別のタブが「操作を足す」）: A が戻す PUT を送る直前に B が加工を足すと、押した時点の版を土台に送って 409。サーバーは B のまま', async () => {
  const { assetId, workId, tokens } = await prepareThree();
  const { context, problems, A } = await openTabs();
  try {
    await openWork(A.page, workId);
    let advanced = false;
    // A の PUT を、B が加工を足し終わるまで止める（A の戻す前の読み直しは、もう済んでいる）
    await A.page.route(opsUrl(assetId), async (route) => {
      if (!advanced) {
        advanced = true;
        await putWithBase(assetId, [...OPS[2], { op: 'drill', axis: 'z', at: [3, -2], diameter: 5 }]); // B（別のタブ）が穴あけを足した
      }
      await route.continue();
    });
    await rowOf(A.page, 1).locator('button').tap();
    await A.page.waitForFunction(() => /戻していません/.test(document.getElementById('ops-history-result')?.innerText ?? ''));
    await settled(A.page);
    assert.equal(advanced, true);
    assert.equal(A.puts.length, 1, '自動では送り直さない');
    assert.equal(A.puts[0].baseToken, tokens[2]);
    assert.equal(await resultSpan(A.page), `${HEAD}${declinedText(1)}${NEXT}`);
    assert.equal((await serverOps(assetId)).length, 4, 'サーバーの一覧は別のタブのまま（A の戻しは書かれていない）');
    assert.equal(await A.page.locator('#ops-list li').count(), 4, '一覧は最新');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('c-1. 確認ありの経路: 読み直しの待ち中に B が保存していない加工を足すと、確認ダイアログは出ず、PUT もなく、履歴の欄に「戻していません」', async () => {
  const set = await prepareThree();
  const { assetId, workId } = set;
  await putWithBase(assetId, [{ op: 'scale', axis: 'z', to: 140 }]); // 保存しないまま、資産の形だけ変える（どの版とも違う）
  const pressed = await tokenOf(assetId);
  const { context, problems, A, B } = await openTabs();
  try {
    await openWork(A.page, workId);
    await openWork(B.page, workId);
    // 押した直後の読み直しの待ち中に、B が加工を足す（A の画面は、読み直しで B の版を見る）
    const gate = await holdArmed(A.page, assetGet(assetId));
    gate.arm();
    await rowOf(A.page, 1).locator('button').tap();
    await reach(A.page, gate);
    await B.page.locator('#ops-kind').selectOption('orient');
    await B.page.locator('#ops-up').selectOption('+x');
    await B.page.locator('#ops-add-orient').tap();
    await B.page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 2);
    await settled(B.page);
    const seenByA = await tokenOf(assetId);
    assert.notEqual(seenByA, pressed);
    const serverBefore = await serverOps(assetId);
    gate.release();
    await A.page.waitForFunction(() => /戻していません/.test(document.getElementById('ops-history-result')?.innerText ?? ''));
    await settled(A.page);
    assert.equal(await A.page.locator('#confirm').evaluate((el) => el.open), false, '押した時点に無かった加工の確認は出さない');
    assert.equal(A.puts.length, 0, 'PUT は送らない');
    assert.deepEqual(await serverOps(assetId), serverBefore, '書かれていない（サーバーは B のまま）');
    assert.equal(await tokenOf(assetId), seenByA);
    assert.equal(await resultSpan(A.page), `${HEAD}${declinedText(1)}${NEXT}`);
    assert.equal(await historyText(A.page), `${HEAD}${declinedText(1)}${NEXT}`);
    assert.doesNotMatch(await A.page.locator('#mesh-ops').innerText(), /戻しました|戻しています/);
    assert.equal(await A.page.locator('#ops-list li').count(), 2, '一覧は最新');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('c-2. 確認ありの経路: 読み直しでは替わらず、確認を出している間にサーバーだけが変わると、OK のあとの PUT は押した時点の版を土台に送って 409。何も書かれず、履歴の欄に「戻していません」', async () => {
  const set = await prepareThree();
  const { assetId, workId } = set;
  await putWithBase(assetId, [{ op: 'scale', axis: 'z', to: 140 }]); // 保存しないまま、資産の形だけ変える（どの版とも違う）
  const pressed = await tokenOf(assetId);
  const { context, problems, A } = await openTabs();
  try {
    await openWork(A.page, workId);
    await rowOf(A.page, 1).locator('button').tap();
    await A.page.waitForSelector('#confirm[open]');
    assert.equal(await A.page.locator('#confirm-text').innerText(), 'いまの加工は作品に保存されていません。v1 の形に戻すと、いまの加工の内容は消えます。');
    // 確認を出している間に、サーバーだけが変わる（A の画面は取り込まない）
    await putWithBase(assetId, [{ op: 'scale', axis: 'z', to: 150 }]);
    const latest = await tokenOf(assetId);
    assert.notEqual(latest, pressed);
    assert.deepEqual(A.puts, [], '確認の間は何も送らない');
    await A.page.locator('#confirm-ok').tap();
    await A.page.waitForFunction(() => /戻していません/.test(document.getElementById('ops-history-result')?.innerText ?? ''));
    await settled(A.page);
    assert.equal(A.puts.length, 1, '自動では送り直さない');
    assert.deepEqual(A.puts[0].operations, OPS[0]);
    assert.equal(A.puts[0].baseToken, pressed, '押した時点の版。確認の間に変わった版には差し替えない');
    assert.deepEqual(await serverOps(assetId), [{ op: 'scale', axis: 'z', to: 150 }], '書かれていない');
    assert.equal(await resultSpan(A.page), `${HEAD}${declinedText(1)}${NEXT}`);
    assert.equal(await historyText(A.page), `${HEAD}${declinedText(1)}${NEXT}`);
    assert.doesNotMatch(await A.page.locator('#mesh-ops').innerText(), /戻しました/);
    assert.equal(await A.page.locator('#ops-list li').count(), 1, '一覧は最新');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// 通常の操作では届かない経路（確認ダイアログの間は、画面が最新の版を取り込む操作が画面に無い。隠れた「もう一度確かめる」をプログラムから押す）で、
// 「土台の版を押した時点で固定する」（restoreVersion の baseToken: pressedToken）が消えたことを検知するための試験。
// 固定が消えると、取り込んだ最新の版が PUT の土台になり、別のタブの加工を 409 なしで上書きしてしまう。
test('c-3. 確認ありの経路: 確認を出している間に、別のタブの加工を画面が取り込んでも、OK のあとの PUT は押した時点の版を土台に送って 409。別のタブの加工は上書きされない（隠れた「もう一度確かめる」をプログラムから押す経路）', async () => {
  const set = await prepareThree();
  const { assetId, workId } = set;
  await putWithBase(assetId, [{ op: 'scale', axis: 'z', to: 140 }]); // 保存しないまま、資産の形だけ変える（どの版とも違う）
  const pressed = await tokenOf(assetId);
  const { context, problems, A } = await openTabs();
  try {
    await openWork(A.page, workId);
    assert.equal(await A.page.locator('#ops-list li').count(), 1, '押す前の A の一覧は 1 件');
    await rowOf(A.page, 1).locator('button').tap();
    await A.page.waitForSelector('#confirm[open]'); // 読み直しでは版は替わらず、確認が出る
    assert.equal(await A.page.locator('#confirm-text').innerText(), 'いまの加工は作品に保存されていません。v1 の形に戻すと、いまの加工の内容は消えます。');
    assert.equal(await A.page.locator('#ops-retry').evaluate((el) => el.hidden), true, '「もう一度確かめる」は隠れている（利用者は押せない）');
    // 確認を出している間に、別の書き手（別のタブの代わり）が加工を足す
    const added = [{ op: 'scale', axis: 'z', to: 150 }, { op: 'orient', up: '+x' }];
    await putWithBase(assetId, added);
    const latest = await tokenOf(assetId);
    assert.notEqual(latest, pressed);
    // A の画面に最新の版を取り込ませる（通常の操作では届かない: 隠れたボタンをプログラムから押す）。取り込まれたことは一覧の件数（1 → 2）で確かめる
    await A.page.evaluate(() => document.getElementById('ops-retry').click());
    await A.page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 2);
    await settled(A.page);
    assert.equal(await A.page.locator('#confirm').evaluate((el) => el.open), true, '確認はまだ開いている');
    assert.deepEqual(A.puts, [], '取り込みでも確認の間でも、何も送らない');
    await A.page.locator('#confirm-ok').tap();
    await A.page.waitForFunction(() => /戻していません|戻しました/.test(document.getElementById('ops-result')?.innerText ?? '')); // 固定が消えていれば「戻しました」になる。待ち切れずに時間切れとせず、下の assertion で落とす
    await settled(A.page);
    assert.equal(A.puts.length, 1, '自動では送り直さない');
    assert.deepEqual(A.puts[0].operations, OPS[0]);
    assert.equal(A.puts[0].baseToken, pressed, '押した時点の版。取り込んだ最新の版には差し替えない');
    assert.notEqual(A.puts[0].baseToken, latest);
    assert.deepEqual(await serverOps(assetId), added, '別のタブの加工のまま（書かれていない）');
    assert.equal(await tokenOf(assetId), latest);
    assert.equal(await resultSpan(A.page), `${HEAD}${declinedText(1)}${NEXT}`);
    assert.equal(await historyText(A.page), `${HEAD}${declinedText(1)}${NEXT}`);
    assert.doesNotMatch(await A.page.locator('#mesh-ops').innerText(), /戻しました/);
    assert.equal(await A.page.locator('#ops-list li').count(), 2, '一覧は最新');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('d-1. 競合がなければ、確認なしで今までどおり戻せる。PUT の本文には押した時点の版が入る', async () => {
  const { assetId, workId, tokens } = await prepareThree();
  const { context, problems, A } = await openTabs();
  try {
    await openWork(A.page, workId);
    await rowOf(A.page, 1).locator('button').tap(); // 確認なし（v3 はいまの形で保存済み）
    await A.page.waitForFunction(() => /v1 の形に戻しました。/.test(document.getElementById('ops-result').innerText));
    await settled(A.page);
    assert.equal(await A.page.locator('#confirm').evaluate((el) => el.open), false);
    assert.deepEqual(A.puts, [{ operations: OPS[0], baseToken: tokens[2] }]);
    assert.equal(await tokenOf(assetId), tokens[0]);
    assert.equal(await historyText(A.page), 'v1 の形に戻しました。作品に残すには「v4 として保存」を押します。');
    assert.doesNotMatch(await A.page.locator('#mesh-ops').innerText(), /戻していません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('d-2. 競合がなければ、確認ありでも今までどおり戻せる。PUT の本文には押した時点の版（保存していない加工の版）が入る', async () => {
  const { assetId, workId, tokens } = await prepareThree();
  await putWithBase(assetId, [{ op: 'scale', axis: 'z', to: 140 }]); // 保存しないまま、資産の形だけ変える（どの版とも違う）
  const unsaved = await tokenOf(assetId);
  assert.ok(!tokens.includes(unsaved));
  const { context, problems, A } = await openTabs();
  try {
    await openWork(A.page, workId);
    await rowOf(A.page, 2).locator('button').tap();
    await A.page.waitForSelector('#confirm[open]');
    await A.page.locator('#confirm-ok').tap();
    await A.page.waitForFunction(() => /v2 の形に戻しました。/.test(document.getElementById('ops-result').innerText));
    await settled(A.page);
    assert.deepEqual(A.puts, [{ operations: OPS[1], baseToken: unsaved }]);
    assert.equal(await tokenOf(assetId), tokens[1]);
    assert.doesNotMatch(await A.page.locator('#mesh-ops').innerText(), /戻していません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [width, height] of [[320, 568], [390, 844]]) test(`e. 409 のあと、読み直しの GET が通信断でも「戻していません」が出て、「もう一度確かめる」が本文の中に見える。確かめれば最新と断りの文が出る（${width}×${height}）`, async () => {
  const set = await prepareThree();
  const { assetId, workId, tokens } = set;
  const { context, problems, A, B } = await openTabs({ width, height });
  try {
    await openWork(A.page, workId);
    await openWork(B.page, workId);
    let down = false;
    let failedGets = 0;
    await A.page.route(assetGet(assetId), (route) => { if (down && route.request().method() === 'GET') { failedGets += 1; return route.abort('connectionreset'); } return route.fallback(); });
    // A の戻す前の読み直しは通し（A の画面は v3）、PUT を止めている間に B が v2 に戻す。PUT は 409 になり、そのあとの読み直しだけ落とす
    await A.page.route(opsUrl(assetId), async (route) => { await putWithBase(assetId, OPS[1]); down = true; await route.fallback(); });
    await rowOf(A.page, 1).locator('button').tap();
    await A.page.waitForSelector('#mesh-ops[data-state=checking]');
    await A.page.waitForSelector('#ops-retry:not([hidden])');
    assert.equal(A.puts.length, 1);
    assert.equal(A.puts[0].baseToken, tokens[2]);
    const shown = await A.page.locator('#ops-result').innerText();
    assert.match(shown, /別の画面で変更されていたため、v1 の形には戻していません。いまの一覧は確かめられませんでした。/);
    assert.doesNotMatch(shown, /戻ったかを確かめます|戻しました|通信が途切れたため/, '戻していないと分かっている（409）ので、「戻ったかを確かめる」とは言わない');
    assert.match(await historyText(A.page), /v1 の形には戻していません。/, '履歴の欄の中にも、戻していない旨を残す');
    await expectInBody(A.page, '#ops-retry', '「もう一度確かめる」が本文内', 44);
    await expectInBody(A.page, '#ops-result', '断りの文が本文内');
    assert.equal(await A.page.evaluate(() => document.activeElement?.id), 'ops-retry', 'フォーカスは「もう一度確かめる」');
    // 確かめ直しも失敗しても、履歴の欄の「戻していません」は消えない
    const before = failedGets;
    await A.page.locator('#ops-retry').tap();
    for (let i = 0; i < 150 && failedGets === before; i += 1) await A.page.waitForTimeout(20);
    assert.ok(failedGets > before, '確かめ直しの GET も落ちた');
    await A.page.waitForSelector('#mesh-ops[data-state=checking]');
    await A.page.waitForSelector('#ops-retry:not([hidden])');
    assert.match(await historyText(A.page), /v1 の形には戻していません。/, '確かめ直しも失敗したあとも、履歴の欄の写しが残る');
    assert.match(await A.page.locator('#ops-result').innerText(), /v1 の形には戻していません。/);
    assert.equal(A.puts.length, 1);
    assert.deepEqual(await serverOps(assetId), OPS[1], '書かれていない');
    down = false;
    await A.page.locator('#ops-retry').tap();
    await settled(A.page);
    assert.equal(await resultSpan(A.page), `${HEAD}${declinedText(1)}${NEXT}`);
    assert.equal(await A.page.locator('#ops-list li').count(), OPS[1].length, '一覧は最新');
    assert.equal(A.puts.length, 1, '確かめても送り直さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [width, height] of [[320, 568], [390, 844]]) for (const [label, abort] of [['通信断', true], ['preview_too_large', false]]) test(`f. 409 のあと、資産は読めたが形の取得が失敗（${label}）しても、戻していないことが出て、「もう一度確かめる」が本文の中に見える（${width}×${height}）`, async () => {
  const { assetId, workId, tokens } = await prepareThree();
  const { context, problems, A } = await openTabs({ width, height });
  try {
    await openWork(A.page, workId);
    let down = false;
    const previewGet = new RegExp(`/api/gen/assets/${assetId}/preview(\\?.*)?$`);
    await A.page.route(previewGet, (route) => (down ? (abort ? route.abort('connectionreset') : route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: { code: 'preview_too_large', message: 'x' } }) })) : route.fallback()));
    // A の戻す前の読み直しが済んだあと（A の画面は v3）、PUT を止めている間に別のタブが v2 に戻す。断られたあとの読み直しで、形（preview）を取り直す必要が出る
    await A.page.route(opsUrl(assetId), async (route) => { await putWithBase(assetId, OPS[1]); down = true; await route.fallback(); });
    await rowOf(A.page, 1).locator('button').tap();
    await A.page.waitForFunction(() => /戻していません/.test(document.getElementById('ops-result').innerText));
    await settled(A.page);
    await A.page.waitForSelector('#ops-retry:not([hidden])');
    assert.equal(A.puts.length, 1);
    assert.equal(A.puts[0].baseToken, tokens[2]);
    assert.equal(await resultSpan(A.page), `${HEAD}${declinedText(1)}${STALE}`);
    assert.doesNotMatch(await A.page.locator('#mesh-ops').innerText(), /戻しました|戻ったかを確かめます/);
    assert.match(await historyText(A.page), /v1 の形には戻していません。/);
    assert.equal(await A.page.locator('#ops-list li').count(), OPS[1].length, '一覧は最新');
    await expectInBody(A.page, '#ops-retry', '「もう一度確かめる」が本文内', 44);
    await expectInBody(A.page, '#ops-result', '断りの文が本文内');
    assert.deepEqual(await serverOps(assetId), OPS[1], '書かれていない');
    down = false;
    await A.page.locator('#ops-retry').tap();
    await settled(A.page);
    assert.equal(await resultSpan(A.page), `${HEAD}${declinedText(1)}${NEXT}`);
    assert.equal(A.puts.length, 1, '確かめても送り直さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
