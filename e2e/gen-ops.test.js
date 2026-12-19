// 模擬の形の「大きさ・加工」パネル（Issue #21 の 21-A）の通し確認: iPhone 相当の画面で、入口 → 大きさ・向きの適用 → 取り消し → 設計に戻る。
// 既存の API（GET /api/gen/assets/:id と PUT .../operations）を呼ぶだけ。書き出し（model.stl|glb）・approval・image は一度も送らないことも確かめる。
// 鍵・外部通信なし（サーバーは一時ポート・メモリ上の DB）。Chromium による模擬で、実機 Safari の確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';

/** PUT .../operations は baseToken が必須。直前の GET の version.token を本文に足して送る（画面の通しの外から、別の書き手として置き換える試験用）。 */
async function putWithBase(url, init) {
  const token = (await (await fetch(url.replace(/\/operations$/, ''))).json()).asset.version.token;
  return fetch(url, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), baseToken: token }) });
}

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
const SMALL = { width: 320, height: 568 };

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

/** 画面を開き、/api/gen/* へのすべての要求（と本体）を記録する。 */
async function openApp(viewport = null) {
  const context = await browser.newContext(viewport ? { ...iphone, viewport, screen: viewport } : iphone);
  const page = await context.newPage();
  const problems = [];
  const genRequests = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  page.on('request', (request) => {
    const { pathname, search } = new URL(request.url());
    if (pathname.startsWith('/api/gen/')) genRequests.push({ method: request.method(), pathname, search, body: request.postData() });
  });
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { context, page, problems, genRequests };
}

async function say(page, text) {
  const count = await page.locator('.msg.assistant').count();
  await page.fill('#prompt', text);
  await page.click('#send');
  await page.waitForFunction((n) => document.querySelectorAll('.msg.assistant').length > n && !window.__form.state().busy, count);
}

/** 「猫の置物を作って」→ 方式の提案 → 模擬の形の結果を表示する。作った資産の id を返す。 */
async function enterResult(page) {
  await say(page, '猫の置物を作って');
  await page.locator('#note-action').tap();
  await page.waitForSelector('#gen[data-state=mock]');
  await page.locator('#gen-run').tap();
  await page.waitForSelector('#app[data-gen=result]');
}

const assetIdOf = (genRequests) => /\/api\/gen\/assets\/([0-9a-f-]{36})\//.exec(genRequests.find((r) => r.pathname.includes('/preview')).pathname)[1];
const kind = (r) => `${r.method} ${r.pathname.replace(/[0-9a-f-]{36}/, ':id')}`;
// 画面が送る PUT は、すべての加工（大きさ・向き・修復・平坦化・穴あけ・取り消し・元に戻す）で、本文が operations と baseToken（64 文字の小文字 16 進）だけ。
// サーバーは baseToken を必須にしているので、これが崩れると実サーバーの 400 になる。puts を読む試験のすべてで確かめる。
const puts = (genRequests) => genRequests.filter((r) => r.method === 'PUT').map((r) => {
  const body = JSON.parse(r.body);
  assert.deepEqual(Object.keys(body).sort(), ['baseToken', 'operations'], 'PUT の本文は operations と baseToken だけ');
  assert.match(body.baseToken, /^[0-9a-f]{64}$/, 'PUT に baseToken（読んだ時点の版）を添える');
  return r;
});
const gets = (genRequests) => genRequests.filter((r) => r.method === 'GET' && /^\/api\/gen\/assets\/[0-9a-f-]{36}$/.test(r.pathname));
const design = (page) => page.evaluate(() => ({ state: window.__form.state(), draft: localStorage.getItem('form-studio-draft-v2'), keys: Object.keys(localStorage).sort() }));
const json = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const opsState = (page) => page.locator('#mesh-ops').getAttribute('data-state');
const ready = (page) => page.waitForSelector('#mesh-ops[data-state=ready]');
/** 開き直すと、「作品なし」と読んだ保存先を捨てて読み直す（その間は「保存先を確かめています…」で、#ops-save は「作品に保存」を出さない）。読み終えてから判定する。 */
const workResolved = (page) => page.waitForFunction(() => !/保存先を確かめています/.test(document.getElementById('ops-work-text').innerText));
const serverAsset = async (id) => (await (await fetch(`${server.url}/api/gen/assets/${id}`)).json()).asset;
const DIMS = /^[\d.]+ × [\d.]+ × [\d.]+ mm$/;

async function openPanel(page) {
  await page.locator('#gen-ops').tap();
  await ready(page);
}

async function addScale(page, to, axis = 'longest') {
  await page.locator('#ops-kind').selectOption('scale');
  await page.locator('#ops-axis').selectOption(axis);
  await page.locator('#ops-to').fill(String(to));
  await page.locator('#ops-add-scale').tap();
}

async function addOrient(page, up) {
  await page.locator('#ops-kind').selectOption('orient');
  await page.locator('#ops-up').selectOption(up);
  await page.locator('#ops-add-orient').tap();
}

/** 押せる要素は 44px 以上、横にはみ出さない。 */
async function checkLayout(page, label, scope = '#mesh-ops') {
  const small = await page.evaluate((root) => [...document.querySelectorAll(`${root} button, ${root} select, ${root} input, ${root} summary`)]
    .filter((el) => el.getClientRects().length)
    .map((el) => ({ id: el.id || el.tagName, box: el.getBoundingClientRect() }))
    .filter(({ box }) => box.width < 43.5 || box.height < 43.5)
    .map(({ id, box }) => `${id} ${Math.round(box.width)}x${Math.round(box.height)}`), scope);
  assert.deepEqual(small, [], `${label}: 44px 未満の押せる要素`);
  const wide = await page.evaluate((root) => {
    const width = document.documentElement.clientWidth;
    const over = [...document.querySelector(root).querySelectorAll('*')].filter((el) => el.getClientRects().length && (el.getBoundingClientRect().right > width + 0.5 || el.getBoundingClientRect().left < -0.5)).map((el) => el.id || el.tagName);
    return { over, page: document.documentElement.scrollWidth - width };
  }, scope);
  assert.deepEqual(wide, { over: [], page: 0 }, `${label}: 横へのはみ出し`);
}

test('1. 入口とパネル（大きさ未指定）: 塗りのボタンは 1 つのまま、会話の領域だけを覆いステージは見える。足す操作の種類は 5 つ（伸縮は出さない）', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    // 入口: 最下行に静かなボタン。塗りは「設計に戻る」だけ
    assert.equal(await page.locator('#gen-ops').innerText(), '大きさ・加工');
    assert.equal(await page.locator('#gen-ops').evaluate((el) => el.classList.contains('quiet')), true);
    assert.equal(await page.locator('#gen-dock .primary').count(), 1);
    assert.equal(await page.locator('#gen-back').evaluate((el) => el.classList.contains('primary')), true);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#gen-dock button')].map((el) => el.id)), ['gen-detail', 'gen-back', 'gen-ops']);
    assert.equal(await page.locator('#gen-dock-status').isVisible(), true);
    assert.equal(gets(genRequests).length, 0, '開く前は asset を読まない（作ったばかり）');
    const stageBefore = await page.locator('#stage').boundingBox();
    await page.locator('#gen-ops').tap();
    await page.waitForSelector('#mesh-ops[data-state=loading], #mesh-ops[data-state=ready]');
    await ready(page);
    assert.equal(gets(genRequests).length, 1, '開くと asset を 1 回読む');
    assert.equal(await page.locator('#mesh-ops').getAttribute('aria-busy'), null);
    // 会話の領域だけを覆う: ステージは見えたまま・描かれたまま。設計のドックと結果のドックは隠れる
    assert.equal(await page.locator('#gen-dock').isVisible(), false);
    assert.equal(await page.locator('#studio').isVisible(), false);
    assert.equal(await page.locator('#mesh-ops').isVisible(), true);
    const stage = await page.locator('#stage').boundingBox();
    assert.ok(stage.height >= 150 && stage.height <= stageBefore.height, `ステージの高さ ${stage.height}`);
    const probe = await page.evaluate(() => window.__form.probe());
    assert.ok(probe.coverage > 0.02 && probe.triangles > 0, 'ステージの形が描かれたまま');
    assert.equal(await page.locator('#gen-dims').isVisible(), true);
    assert.equal(await page.locator('.gen-dims-badge').isVisible(), true, '札「模擬」は残る');
    assert.equal(await page.locator('#mesh-ops .ops-head .badge.mock').innerText(), '模擬');
    // 内容: 状態 → 一覧 → 取り消し → 足す → 問題・注意 → 未検証 → 保証しない
    assert.equal(await page.locator('#ops-size').innerText(), '大きさ未指定（単位なし）');
    assert.equal(await page.locator('#gen-dims-text').innerText(), '大きさ未指定（単位なし）');
    assert.equal(await page.locator('#ops-list li').count(), 0);
    assert.equal(await page.locator('#ops-empty').isVisible(), true);
    assert.equal(await page.locator('#ops-undo-box').isVisible(), false, '操作が無ければ、取り消しの欄ごと隠す');
    assert.equal(await page.locator('#ops-empty').innerText(), '操作はありません（元の形のままです）。');
    assert.equal(await page.locator('#ops-save').innerText(), '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります', '未指定は、保存できない旨と次の操作');
    assert.equal(await page.locator('#ops-unverified li').count(), 0, '未検証は 1 行にまとめる');
    assert.match(await page.locator('#ops-unverified').innerText(), /^未検証: .+/);
    assert.equal(await page.locator('#ops-status [aria-live], #ops-status[aria-live]').count(), 1, '読み上げる領域は結果の文だけ');
    assert.equal(await page.locator('#ops-status').getAttribute('aria-live'), null);
    assert.equal(await page.locator('#ops-result').getAttribute('role'), 'status');
    assert.deepEqual(await page.locator('#ops-up option').allInnerTexts(), ['+z（いまの向きのまま）', '-z', '+x', '-x', '+y', '-y']);
    assert.deepEqual(await page.locator('#ops-axis option').allInnerTexts(), ['長辺', '幅（x）', '奥行き（y）', '高さ（z）']);
    assert.deepEqual(await page.locator('#ops-up option').evaluateAll((els) => els.map((el) => el.value)), ['+z', '-z', '+x', '-x', '+y', '-y']);
    const text = await page.locator('#mesh-ops').innerText();
    for (const absent of ['伸縮', 'stretch']) assert.ok(!text.includes(absent), `${absent} は出さない`);
    assert.deepEqual(await page.locator('#ops-kind option').evaluateAll((els) => els.map((el) => el.value)), ['scale', 'orient', 'repair', 'flatten', 'drill'], '足せる操作の種類（stretch は出さない）');
    assert.equal(await page.locator('#ops-kind').inputValue(), 'scale', '大きさ未指定のときの最初の画面は「大きさを合わせる」');
    assert.equal(await page.locator('#ops-add-scale').isVisible(), true);
    assert.equal(await page.locator('#ops-add-orient').isVisible(), false, '選んだ種類の入力だけが出る');
    assert.equal(await page.locator('#ops-depth').isVisible(), false);
    assert.equal(await page.locator('#ops-drill-d').isVisible(), false);
    const order = await page.evaluate(() => ['ops-status', 'ops-add-box', 'ops-list-box', 'ops-issues-box', 'ops-unverified-box'].map((id) => document.getElementById(id).getBoundingClientRect().top));
    assert.deepEqual(order, [...order].sort((a, b) => a - b), '未指定のときは、状態の行のすぐ下に「操作を足す」。そのあとに一覧・問題・未検証');
    assert.equal(await page.locator('#ops-issues li .badge.solid').first().innerText(), '問題', '問題は札と文字で区別する');
    assert.match(await page.locator('#ops-issues li').first().innerText(), /大きさ（mm）がまだ決まっていません/);
    assert.match(text, /検査は印刷できることを保証しません。/);
    assert.match(text, /作品に保存していない形も、作品一覧の「生成したメッシュ」から開き直せます。/);
    assert.equal((text.match(/保証しません/g) ?? []).length, 1, '末尾の注記は 1 つ');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'ops-title');
    await checkLayout(page, '1 390');
    // Esc で、パネルだけを閉じる（結果の表示のまま）
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#mesh-ops').isVisible(), false);
    assert.equal(await page.locator('#app').getAttribute('data-gen'), 'result');
    assert.equal(await page.locator('#gen-dock').isVisible(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'gen-ops', '開いた要素へフォーカスが戻る');
    assert.equal(await page.locator('#gen-dims-text').innerText(), '大きさ未指定（単位なし）');
    assert.equal(await page.locator('#gen-dock-status').innerText(), '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります');
    assert.equal(puts(genRequests).length, 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('2. 長辺を 100mm に: mm 表示になり、ステージの形が更新される。一覧は前 → 後。設計・下書き・undo は不変', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await page.waitForTimeout(700);
    const before = await design(page);
    const id = assetIdOf(genRequests);
    await openPanel(page);
    const checksumBefore = (await page.evaluate(() => window.__form.probe())).checksum;
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelector('#ops-list li') !== null);
    await ready(page);
    assert.equal(await page.locator('#ops-save').innerText(), '作品に保存・STL / GLB の書き出しができます', '100 mm（書き出せる形）のパネルは、作品に保存・書き出しができる旨（保存のボタンが出る形）');
    assert.equal(await page.locator('#ops-save').isVisible(), true);
    assert.equal(puts(genRequests).length, 1);
    const sentBody = JSON.parse(puts(genRequests)[0].body);
    assert.match(sentBody.baseToken, /^[0-9a-f]{64}$/, '読んだ時点の版（baseToken）を添える');
    assert.deepEqual(sentBody, { operations: [{ op: 'scale', axis: 'longest', to: 100 }], baseToken: sentBody.baseToken }, '送るのは operations と baseToken だけ');
    // 寸法はサーバーの report.metrics.dimensions
    const asset = await serverAsset(id);
    assert.equal(asset.report.sized, true);
    const expected = `${asset.report.metrics.dimensions.map((n) => String(Number(n.toFixed(1)))).join(' × ')} mm`;
    assert.equal(await page.locator('#ops-size').innerText(), expected);
    assert.equal(await page.locator('#gen-dims-text').innerText(), expected);
    assert.match(expected, DIMS);
    assert.equal(Math.max(...asset.report.metrics.dimensions), 100);
    // 一覧: 前 → 後。最初の scale より前は単位なし、後は mm
    assert.equal(await page.locator('#ops-list li').count(), 1);
    const row = await page.locator('#ops-list li').innerText();
    assert.match(row, /大きさ: 長辺を 100 mm に/);
    assert.match(row, /前 [\d.]+ × [\d.]+ × [\d.]+（単位なし）/);
    assert.match(row, /後 [\d.]+ × [\d.]+ × [\d.]+ mm/);
    assert.equal(await page.locator('#ops-undo').getAttribute('aria-disabled'), null);
    assert.match(await page.locator('#ops-status').innerText(), /大きさを反映しました。/);
    // ステージの形が更新された（preview を取り直した）
    assert.equal(genRequests.map(kind).filter((k) => k === 'GET /api/gen/assets/:id/preview').length, 2, 'PUT のあとに preview を取り直した');
    const probe = await page.evaluate(() => window.__form.probe());
    assert.ok(probe.coverage > 0.02 && probe.triangles > 0);
    assert.equal(probe.checksum, checksumBefore, '等倍の拡大なので、視点を合わせ直したステージの見た目は同じ（形の向きを変える操作は、下で確かめる）');
    // 閉じると、ドックの文も更新されている（保存できないことは残り、書き出しのボタンは出ない）
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#gen-dims-text').innerText(), expected);
    assert.equal(await page.locator('#gen-dock-status').innerText(), '作品に保存・STL / GLB の書き出しができます');
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#gen-dock button')].map((el) => el.id)), ['gen-detail', 'gen-back', 'gen-ops']);
    assert.equal(await page.locator('#gen-dock .primary').count(), 1);
    assert.equal(await page.locator('.gen-dims-badge').isVisible(), false, 'パネルを閉じれば、札は見出し（#gen-badge）に戻る');
    assert.equal(await page.locator('#gen-badge').innerText(), '模擬', '札「模擬」は大きさを指定した後も残る');
    // 詳細も更新された結果を使う
    await page.locator('#gen-detail').tap();
    await page.waitForSelector('#gen[data-state=result]');
    assert.match(await page.locator('#gen-detail-list').innerText(), /大きさ: 指定済み（mm）/);
    await page.locator('#close-gen').tap();
    // 向きも足せる
    await page.locator('#gen-ops').tap();
    await ready(page);
    await addOrient(page, '+x');
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 2);
    await ready(page);
    assert.deepEqual(JSON.parse(puts(genRequests)[1].body).operations, [{ op: 'scale', axis: 'longest', to: 100 }, { op: 'orient', up: '+x' }], '土台は最後に確かめたサーバーの一覧');
    assert.notEqual((await page.evaluate(() => window.__form.probe())).checksum, probe.checksum, '向きを変えると、ステージの形が変わる');
    assert.match(await page.locator('#ops-list li').nth(1).innerText(), /向き: \+x を上にする[\s\S]*前 [\d.]+ × [\d.]+ × [\d.]+ mm[\s\S]*後 [\d.]+ × [\d.]+ × [\d.]+ mm/, 'scale の後は mm');
    // 設計に戻る: 設計・下書き・undo は不変
    await page.keyboard.press('Escape');
    await page.locator('#gen-back').tap();
    await page.waitForTimeout(700);
    const after = await design(page);
    assert.equal(JSON.stringify(after.state.spec), JSON.stringify(before.state.spec));
    assert.equal(after.draft, before.draft);
    assert.deepEqual(after.keys, before.keys);
    assert.equal(after.state.undoCount, before.state.undoCount);
    assert.equal(after.state.redoCount, before.state.redoCount);
    assert.equal(after.state.versions, before.state.versions);
    assert.equal(await page.locator('#mesh-ops').isVisible(), false);
    assert.equal(await page.locator('#app').getAttribute('data-ops'), null);
    // 要求の衛生: 書き出し・承認・画像は一度も送らない
    for (const request of genRequests) {
      assert.doesNotMatch(request.pathname, /model\.(stl|glb)/);
      if (request.pathname.startsWith('/api/gen/assets/')) assert.ok(!/approval|image/.test(request.body ?? ''), `${kind(request)} に approval・image が無い`);
    }
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('3. 500mm: 成功するが、造形範囲の超過は「問題」の行に出る。書き出せない旨のまま（保存・書き出しできません）。書き出しの入口は出さず、理由を出す', async () => {
  const { context, page, problems } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 500);
    await page.waitForFunction(() => document.querySelector('#ops-list li') !== null);
    await ready(page);
    assert.match(await page.locator('#ops-size').innerText(), DIMS);
    assert.equal(await page.locator('#ops-save').innerText(), 'この形は保存・書き出しできません');
    assert.doesNotMatch(await page.locator('#ops-status').innerText(), /書き出し不可|この画面からは書き出しません/);
    assert.match(await page.locator('#ops-status').innerText(), /大きさを反映しました。書き出せません（造形範囲に収まりません）。/, '大きさを合わせた直後の結果の文に、書き出せない理由を添える（21-C の修正）');
    assert.equal(await page.locator('#ops-issues li .badge.solid').first().innerText(), '問題');
    assert.match(await page.locator('#ops-issues li').first().innerText(), /造形範囲/);
    assert.match(await page.locator('#gen-dims-text').innerText(), DIMS);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#gen-dock-status').innerText(), 'この形は保存・書き出しできません');
    assert.equal(await page.locator('#gen-dock .primary').count(), 1);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#gen-dock button')].map((el) => el.id)), ['gen-detail', 'gen-back', 'gen-ops'], '書き出しのボタンは出さない');
    const probe = await page.evaluate(() => window.__form.probe());
    assert.ok(probe.coverage > 0.01 && probe.triangles > 0, '大きな形でもステージに描かれる');
    await page.locator('#gen-detail').tap();
    await page.waitForSelector('#gen[data-state=result]');
    assert.match(await page.locator('#gen-detail-list').innerText(), /書き出し: できません（造形範囲に収まりません）/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('4. 拒否（400）: 文を出し、一覧とステージは前のまま。そのまま次の操作もできる', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelector('#ops-list li') !== null);
    await ready(page);
    const listBefore = await page.locator('#ops-list').innerText();
    const dimsBefore = await page.locator('#gen-dims-text').innerText();
    const checksum = (await page.evaluate(() => window.__form.probe())).checksum;
    const previews = genRequests.filter((r) => r.pathname.endsWith('/preview')).length;
    await page.route('**/api/gen/assets/*/operations', (route) => route.fulfill(json(400, { error: { code: 'invalid_request', message: 'operations[1]: この操作は適用できません（テスト）。' } })));
    await addOrient(page, '-z');
    await page.waitForSelector('#mesh-ops[data-state=rejected]');
    assert.match(await page.locator('#ops-status').innerText(), /適用できません[\s\S]*この操作は適用できませんでした。一覧は変わっていません。/);
    assert.doesNotMatch(await page.locator('#ops-status').innerText(), /operations\[1\]|テスト/, 'サーバーの文はそのまま出さない');
    assert.equal(await page.locator('#ops-list').innerText(), listBefore);
    assert.equal(await page.locator('#gen-dims-text').innerText(), dimsBefore);
    assert.equal((await page.evaluate(() => window.__form.probe())).checksum, checksum);
    assert.equal(genRequests.filter((r) => r.pathname.endsWith('/preview')).length, previews, '成功していないので preview は取り直さない');
    assert.equal(await page.locator('#ops-add-orient').getAttribute('aria-disabled'), null, '操作は続けられる');
    // 差し替えを外せば、次の操作は成功する（土台は、確かめたサーバーの一覧のまま）
    await page.unroute('**/api/gen/assets/*/operations');
    await page.locator('#ops-add-orient').tap();
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 2);
    await ready(page);
    assert.deepEqual(JSON.parse(puts(genRequests).at(-1).body).operations, [{ op: 'scale', axis: 'longest', to: 100 }, { op: 'orient', up: '-z' }]);
    assert.deepEqual(problems.filter((p) => !/400/.test(p)), []);
  } finally { await context.close(); }
});

test('5. 範囲外・数値でない入力は、要求を送らずに理由を出す', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    for (const bad of ['5,000', '12，5']) {
      await page.locator('#ops-to').fill(bad);
      await page.locator('#ops-add-scale').tap();
      assert.match(await page.locator('#ops-error').innerText(), /小数点は \. で入力してください/, `「${bad}」はカンマを拒否`);
    }
    for (const bad of ['', 'abc', '4.9', '1000.1', '-5', '100.25', '1e2']) {
      await page.locator('#ops-to').fill(bad);
      await page.locator('#ops-add-scale').tap();
      assert.equal(await page.locator('#ops-error').isVisible(), true, `「${bad}」は理由を出す`);
      assert.match(await page.locator('#ops-error').innerText(), /5〜1000 mm|0\.1 mm 刻み/);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'ops-to', '入力欄へフォーカスを戻す');
      assert.equal(await page.locator('#ops-to').getAttribute('aria-invalid'), 'true');
      assert.equal(await page.locator('#ops-to').getAttribute('aria-describedby'), 'ops-error');
    }
    assert.equal(puts(genRequests).length, 0, '要求は 1 件も送っていない');
    assert.equal(await opsState(page), 'ready');
    assert.equal(await page.locator('#ops-list li').count(), 0);
    await page.locator('#ops-to').fill('12');
    assert.equal(await page.locator('#ops-error').isVisible(), false, '入力し直すと理由は消える');
    assert.equal(await page.locator('#ops-to').getAttribute('aria-invalid'), null);
    await page.locator('#ops-to').press('Enter');
    await page.waitForFunction(() => document.querySelector('#ops-list li') !== null);
    assert.equal(puts(genRequests).length, 1);
    assert.deepEqual(JSON.parse(puts(genRequests)[0].body).operations, [{ op: 'scale', axis: 'longest', to: 12 }]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('6. 処理中（applying）: aria-busy・操作は aria-disabled で二重に送れない・閉じられない。終われば元に戻る', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await page.route('**/api/gen/assets/*/operations', async (route) => { await new Promise((resolve) => setTimeout(resolve, 2000)); await route.continue(); });
    await page.locator('#ops-to').fill('80');
    await page.locator('#ops-add-scale').tap();
    await page.waitForSelector('#mesh-ops[data-state=applying]');
    assert.equal(await page.locator('#mesh-ops').getAttribute('aria-busy'), 'true');
    assert.match(await page.locator('#ops-status').innerText(), /適用しています…/);
    for (const id of ['ops-add-scale', 'ops-add-orient', 'ops-undo', 'ops-reset', 'close-ops']) assert.equal(await page.locator(`#${id}`).getAttribute('aria-disabled'), 'true', id);
    assert.equal(await page.locator('#ops-add-scale').evaluate((el) => el.disabled), false, 'disabled にはしない（フォーカスを失わないため）');
    const closeStyle = await page.locator('#close-ops').evaluate((el) => { const css = getComputedStyle(el); return { line: css.textDecorationLine, color: css.color }; });
    const mutedColor = await page.evaluate(() => { const probe = document.createElement('span'); probe.style.color = 'var(--muted)'; document.body.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c; });
    assert.deepEqual(closeStyle, { line: 'none', color: mutedColor }, '適用中の「完了」は無効の見た目（muted・下線なし）');
    await page.locator('#ops-add-scale').click({ force: true });
    await page.locator('#ops-add-orient').dispatchEvent('click');
    await page.locator('#close-ops').click({ force: true });
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#mesh-ops').isVisible(), true, '処理中は閉じない');
    await ready(page);
    assert.equal(puts(genRequests).length, 1, '処理中は操作を受け付けない');
    assert.equal(await page.locator('#mesh-ops').getAttribute('aria-busy'), null);
    assert.equal(await page.locator('#ops-add-scale').getAttribute('aria-disabled'), null);
    assert.equal(await page.locator('#ops-list li').count(), 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('7. 通信が切れたとき（checking）: 実際の状態を GET して確かめる。届いていなかった場合と、届いていて応答だけ失われた場合', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    // (a) 要求が届かなかった
    await page.route('**/api/gen/assets/*/operations', (route) => route.abort('connectionreset'));
    const getsBefore = gets(genRequests).length;
    await page.locator('#ops-to').fill('100');
    await page.locator('#ops-add-scale').tap();
    await page.waitForFunction(() => document.getElementById('ops-status').innerText.includes('反映を確認できませんでした'));
    await ready(page);
    assert.equal(gets(genRequests).length, getsBefore + 1, '通信が切れた後に GET して確かめた');
    assert.equal(gets(genRequests).at(-1).search, '', '保存の失敗の後の自動の確認は、いまの状態を読むだけ（recheck を付けない）');
    assert.match(await page.locator('#ops-status').innerText(), /大きさの反映を確認できませんでした。遅れて反映される場合があります。「もう一度確かめる」で確かめられます。/);
    assert.doesNotMatch(await page.locator('#ops-status').innerText(), /適用されていませんでした/, '遅れて書かれうるので、未適用と言い切らない');
    assert.doesNotMatch(await page.locator('#ops-status').innerText(), /もう一度試せます/, '遅れて反映されていると押し直しは競合になるので、押し直しを勧めない');
    assert.equal(await page.locator('#ops-retry').isVisible(), true, '「もう一度確かめる」で一覧を読み直せる');
    assert.equal(await page.locator('#ops-list li').count(), 0);
    assert.equal(await page.locator('#gen-dims-text').innerText(), '大きさ未指定（単位なし）');
    // (b) 届いて保存されたが、応答が失われた
    await page.unroute('**/api/gen/assets/*/operations');
    await page.route('**/api/gen/assets/*/operations', async (route) => { await route.fetch(); await route.abort('connectionreset'); });
    await page.locator('#ops-add-scale').tap();
    await page.waitForFunction(() => document.getElementById('ops-status').innerText.includes('適用されていました'));
    await ready(page);
    assert.match(await page.locator('#ops-status').innerText(), /通信は途切れましたが、大きさは適用されていました。/);
    assert.equal(await page.locator('#ops-list li').count(), 1, 'GET で確かめた実際の一覧');
    assert.match(await page.locator('#gen-dims-text').innerText(), DIMS);
    assert.ok(genRequests.map(kind).filter((k) => k === 'GET /api/gen/assets/:id/preview').length >= 2, '適用されていたので preview を取り直した');
    // (c) GET も通じない: checking のまま。「もう一度確かめる」で取り直せる
    await page.unroute('**/api/gen/assets/*/operations');
    await page.route('**/api/gen/assets/*/operations', (route) => route.abort('connectionreset'));
    await page.route('**/api/gen/assets/*', (route) => (route.request().method() === 'GET' && !route.request().url().endsWith('/preview') ? route.abort('connectionreset') : route.fallback()));
    await addOrient(page, '+y');
    await page.waitForSelector('#mesh-ops[data-state=checking]');
    await page.waitForSelector('#ops-retry:not([hidden])');
    assert.match(await page.locator('#ops-status').innerText(), /実際の状態を確かめられませんでした。/);
    assert.equal(await page.locator('#ops-add-orient').getAttribute('aria-disabled'), 'true', '確かめるまで操作を受け付けない');
    assert.equal(await page.locator('#ops-list li').count(), 1, '一覧は最後に確かめたままで、勝手に増やさない');
    await page.unroute('**/api/gen/assets/*');
    await page.unroute('**/api/gen/assets/*/operations');
    await page.locator('#ops-retry').tap();
    await ready(page);
    assert.equal(gets(genRequests).at(-1).search, '?recheck=1', '「もう一度確かめる」は利用者の明示的な操作（recheck=1）');
    assert.match(await page.locator('#ops-status').innerText(), /反映を確認できませんでした/);
    assert.equal(await page.locator('#ops-add-orient').getAttribute('aria-disabled'), null);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('7b. 反映を確認できなかった加工のあと「もう一度確かめる」: 遅れて届いた自分の加工を「別の画面で変更」と言わず適用されていたと言い、届いていなければ読み直した時点の事実だけを言い、あとで届けば適用されていたと言う（レビュー D2・E）', async () => {
  const { context, page, problems } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    const unsureOnce = async (to) => {
      let captured = null;
      await page.route('**/api/gen/assets/*/operations', (route) => { captured = { url: route.request().url(), body: route.request().postData() }; return route.abort('connectionreset'); });
      await page.evaluate(() => { document.getElementById('toast').hidden = true; });
      await addScale(page, to);
      await page.waitForFunction(() => document.getElementById('ops-status').innerText.includes('反映を確認できませんでした'));
      await ready(page);
      await page.unroute('**/api/gen/assets/*/operations');
      await page.waitForSelector('#ops-retry:not([hidden])');
      return captured;
    };
    // (a) 遅れて届いた（中継の再配送の模擬）
    const c = await unsureOnce(100);
    assert.equal((await fetch(c.url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: c.body })).status, 200);
    await page.locator('#ops-retry').tap();
    await page.waitForFunction(() => document.getElementById('ops-result').innerText.includes('適用されていました'));
    await ready(page);
    const said = [await page.locator('#ops-result').innerText(), await page.locator('#ops-result-near').innerText(), (await page.locator('#toast').isVisible()) ? await page.locator('#toast').innerText() : ''].join('\n');
    assert.match(said, /通信は途切れましたが、大きさは適用されていました。/);
    assert.doesNotMatch(said, /別の画面で変更されています/, '自分の加工を別の画面の変更と言わない（結果の欄・近くの写し・トースト）');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'ops-title', '決着したら見出しへ（「もう一度確かめる」は消える）');
    assert.equal(await page.locator('#ops-list li').count(), 1);
    // (b) 届いていない（読み直した時点では）: 未適用とは言い切らない。押し直しを勧めず、読み直す操作は残す
    const before = await page.locator('#ops-list li').count();
    const c2 = await unsureOnce(120);
    await page.locator('#ops-retry').tap();
    await page.waitForFunction(() => document.getElementById('ops-result').innerText.includes('読み直した時点では'));
    await ready(page);
    const second = await page.locator('#ops-result').innerText();
    assert.match(second, /読み直した時点では、大きさは反映されていません。遅れて反映される場合があります。「もう一度確かめる」で確かめられます。/);
    assert.doesNotMatch(second, /もう一度試せます|適用されていませんでした/, '未適用と言い切らず、押し直しを勧めない');
    assert.equal(await page.locator('#ops-retry').isVisible(), true, '読み直す操作は残る');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'ops-retry', '結果が分からないままなら、フォーカスは「もう一度確かめる」へ（P3 G）');
    assert.equal(await page.locator('#ops-list li').count(), before);
    // (c) そのあと遅れた PUT が届く: もう一度確かめると、自分の加工として取り込む（別の画面の変更と言わない）
    assert.equal((await fetch(c2.url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: c2.body })).status, 200);
    await page.locator('#ops-retry').tap();
    await page.waitForFunction(() => document.getElementById('ops-result').innerText.includes('適用されていました'));
    await ready(page);
    const said2 = [await page.locator('#ops-result').innerText(), await page.locator('#ops-result-near').innerText(), (await page.locator('#toast').isVisible()) ? await page.locator('#toast').innerText() : ''].join('\n');
    assert.match(said2, /通信は途切れましたが、大きさは適用されていました。/);
    assert.doesNotMatch(said2, /別の画面で変更されています/);
    assert.equal(await page.locator('#ops-list li').count(), before + 1);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('7c. 最初の結果不明で、押したボタンが本文の見える範囲の外にあるとき、フォーカスを「もう一度確かめる」へ移す（P3 G）', async () => {
  const { context, page, problems } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await page.route('**/api/gen/assets/*/operations', async (route) => {
      await page.evaluate(() => { const body = document.querySelector('#mesh-ops .ops-body'); body.scrollTop = body.scrollHeight; }); // 押したボタンを本文の外へ送る
      return route.abort('connectionreset');
    });
    await page.locator('#ops-to').fill('100');
    await page.locator('#ops-add-scale').tap();
    await page.waitForFunction(() => document.getElementById('ops-status').innerText.includes('反映を確認できませんでした'));
    await ready(page);
    const outside = await page.evaluate(() => { const body = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect(); const box = document.getElementById('ops-add-scale').getBoundingClientRect(); return box.top < body.top - 1 || box.bottom > body.bottom + 1; });
    assert.equal(outside, true, '前提: 押したボタンは本文の見える範囲の外');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'ops-retry');
    assert.equal(await page.locator('#ops-retry').isVisible(), true);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('8. 取り消し: 最後を外す（先頭部分を PUT）／元の形に戻す（空を PUT）。元のメッシュは変わらず、画面の文で書き換えを伝える', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const id = assetIdOf(genRequests);
    const original = (await serverAsset(id)).asset.original;
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    await addOrient(page, '+x');
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 2);
    await ready(page);
    const checksum = (await page.evaluate(() => window.__form.probe())).checksum;
    assert.match(await page.locator('#ops-undo-box').innerText(), /取り消すと、サーバーに残した操作の一覧も書き換わります。元のメッシュは変わりません。/);
    // 最後を外す
    await page.locator('#ops-undo').tap();
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    assert.deepEqual(JSON.parse(puts(genRequests).at(-1).body).operations, [{ op: 'scale', axis: 'longest', to: 100 }], '前の一覧（先頭部分）');
    assert.match(await page.locator('#ops-status').innerText(), /取り消しを反映しました。/);
    assert.match(await page.locator('#gen-dims-text').innerText(), DIMS, '大きさは指定したまま');
    assert.notEqual((await page.evaluate(() => window.__form.probe())).checksum, checksum, 'ステージの形も戻った');
    assert.deepEqual((await serverAsset(id)).asset.operations, [{ op: 'scale', axis: 'longest', to: 100 }], 'サーバーの保存が書き換わっている');
    // 元の形に戻す
    await page.locator('#ops-reset').tap();
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 0);
    await ready(page);
    assert.deepEqual(JSON.parse(puts(genRequests).at(-1).body).operations, []);
    assert.equal(await page.locator('#ops-size').innerText(), '大きさ未指定（単位なし）');
    assert.equal(await page.locator('#gen-dims-text').innerText(), '大きさ未指定（単位なし）');
    assert.match(await page.locator('#ops-status').innerText(), /元の形に戻しました。/);
    assert.equal(await page.locator('#ops-undo-box').isVisible(), false, '操作が無くなれば、取り消しの欄ごと隠す');
    assert.equal(await page.locator('#ops-empty').isVisible(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'ops-title', '隠れた欄からフォーカスを見出しへ戻す');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#gen-dock-status').innerText(), '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります');
    const restored = await serverAsset(id);
    assert.deepEqual(restored.asset.operations, []);
    assert.deepEqual(restored.asset.original, original, '元のメッシュ（original.sha256 など）は変わらない');
    assert.equal(restored.report.sized, false);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('9. 結果を見せ直すたびに asset を GET し直す。別の画面での変更（updatedAt の食い違い）は、表示するだけで知らせる', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const id = assetIdOf(genRequests);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const dims = await page.locator('#gen-dims-text').innerText();
    await page.keyboard.press('Escape');
    await page.locator('#gen-back').tap();
    // 見せ直す: GET して、変わっていなければ何も言わない
    const getsBefore = gets(genRequests).length;
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    assert.equal(await page.locator('#gen-run').innerText(), 'もう一度表示');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await page.waitForFunction((n) => performance.getEntriesByType('resource').filter((e) => /\/api\/gen\/assets\/[0-9a-f-]{36}$/.test(e.name)).length > n, 0);
    assert.equal(gets(genRequests).length, getsBefore + 1, '見せ直すたびに asset を GET する');
    assert.equal(await page.locator('#gen-dims-text').innerText(), dims, 'mm のまま');
    assert.equal(await page.locator('#toast').isVisible().catch(() => false) && /別の画面/.test(await page.locator('#toast').innerText()), false);
    assert.equal(puts(genRequests).length, 1, '見せ直しで PUT はしない');
    // 別の画面（ここでは直接の PUT）で変更される
    await page.locator('#gen-back').tap();
    const put = await putWithBase(`${server.url}/api/gen/assets/${id}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'longest', to: 60 }] }) });
    assert.equal(put.status, 200);
    const checksum = (await page.evaluate(() => window.__form.probe())).checksum;
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await page.waitForFunction(() => /別の画面で変更されています。最新の内容を表示しました。/.test(document.getElementById('toast').innerText));
    const latest = await serverAsset(id);
    const expected = `${latest.report.metrics.dimensions.map((n) => String(Number(n.toFixed(1)))).join(' × ')} mm`;
    await page.waitForFunction((text) => document.getElementById('gen-dims-text').innerText === text, expected);
    assert.equal(Math.max(...latest.report.metrics.dimensions), 60);
    assert.equal(puts(genRequests).length, 1, '表示するだけ（こちらからは PUT しない）');
    assert.notEqual((await page.evaluate(() => window.__form.probe())).checksum, checksum, '最新の形に更新された');
    // パネルを開いても同じ最新の一覧
    await openPanel(page);
    assert.match(await page.locator('#ops-list li').innerText(), /長辺を 60 mm に/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('10. 取得できないとき（unavailable）: 404 と 500 は「開けません」。応答の形が違えば表示しない', async () => {
  const { context, page, problems } = await openApp();
  try {
    await enterResult(page);
    await page.route('**/api/gen/assets/*', (route) => (route.request().method() === 'GET' && !route.request().url().endsWith('/preview') ? route.fulfill(json(404, { error: { code: 'not_found', message: 'アセットが見つかりません。' } })) : route.fallback()));
    await page.locator('#gen-ops').tap();
    await page.waitForSelector('#mesh-ops[data-state=unavailable]');
    assert.match(await page.locator('#ops-status').innerText(), /開けません[\s\S]*この形はサーバーに見つかりません。/);
    assert.equal(await page.locator('#ops-add-box').isVisible(), false, '操作は出さない');
    assert.equal(await page.locator('#ops-retry').isVisible(), false);
    await page.keyboard.press('Escape');
    await page.unroute('**/api/gen/assets/*');
    await page.route('**/api/gen/assets/*', (route) => (route.request().method() === 'GET' && !route.request().url().endsWith('/preview') ? route.fulfill(json(500, { error: { code: 'asset_broken', message: '保存されているアセットが不正です。' } })) : route.fallback()));
    await page.locator('#gen-ops').tap();
    await page.waitForSelector('#mesh-ops[data-state=unavailable]');
    assert.match(await page.locator('#ops-status').innerText(), /保存されている形のデータが不正なため、開けません。/);
    assert.doesNotMatch(await page.locator('#ops-status').innerText(), /アセット/, 'サーバーの文はそのまま出さない');
    assert.equal(await page.locator('#ops-retry').isVisible(), true);
    await page.unroute('**/api/gen/assets/*');
    // 形の違う応答（座標を含む・未知の op）は表示しない
    await page.route('**/api/gen/assets/*', (route) => (route.request().method() === 'GET' && !route.request().url().endsWith('/preview') ? route.fulfill(json(200, { asset: { id: 'x' } })) : route.fallback()));
    await page.locator('#ops-retry').tap();
    await page.waitForSelector('#mesh-ops[data-state=unavailable]');
    assert.match(await page.locator('#ops-status').innerText(), /応答の形が想定と違う/);
    await page.unroute('**/api/gen/assets/*');
    await page.locator('#ops-retry').tap();
    await ready(page);
    assert.deepEqual(problems.filter((p) => !/404|500/.test(p)), []);
  } finally { await context.close(); }
});

test('11. 320×568: 横スクロール 0・押せる要素は 44px 以上。入口のボタンと状態の行が同じ行に収まる', async () => {
  const { context, page, problems } = await openApp(SMALL);
  try {
    await enterResult(page);
    const gap = await page.evaluate(() => {
      const status = document.getElementById('gen-dock-status').getBoundingClientRect();
      const button = document.getElementById('gen-ops').getBoundingClientRect();
      return { overlap: status.right > button.left + 0.5, rightEdge: Math.round(button.right) <= document.documentElement.clientWidth, height: Math.round(button.height) };
    });
    assert.deepEqual(gap, { overlap: false, rightEdge: true, height: 44 });
    await checkLayout(page, '11 dock', '#gen-dock');
    for (const part of await page.locator('#gen-dock-status .part').all()) assert.equal(await part.evaluate((el) => el.getClientRects().length), 1, '未指定の文は、語の途中で折り返さない');
    await openPanel(page);
    await checkLayout(page, '11 panel（未指定）');
    // パネルのせり上がり（rise、0.32 秒で 28px）が終わってから測る。途中で測ると、下にずれた位置で判定してしまう（結果が実行の時間取りで変わる）
    await page.locator('#mesh-ops').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    const first = await page.evaluate(() => {
      const body = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect();
      const button = document.getElementById('ops-add-scale').getBoundingClientRect();
      return { inside: button.top >= body.top && button.bottom <= body.bottom, inViewport: button.bottom <= window.innerHeight };
    });
    assert.deepEqual(first, { inside: true, inViewport: true }, '最初の画面（スクロール前）に「大きさを合わせる」が入る');
    await addScale(page, 500);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    await checkLayout(page, '11 panel（500mm）');
    const body = await page.locator('#mesh-ops .ops-body').evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    assert.ok(body.scrollWidth <= body.clientWidth, '本文は横にはみ出さない');
    assert.ok((await page.locator('#stage').boundingBox()).height >= 150, 'ステージは見える');
    await page.keyboard.press('Escape');
    await checkLayout(page, '11 dock（500mm）', '#gen-dock');
    const status = await page.locator('#gen-dock-status').evaluate((el) => ({ box: el.getBoundingClientRect().height, text: el.innerText }));
    assert.equal(status.text, 'この形は保存・書き出しできません');
    assert.ok(status.box <= 50, `状態の行の高さ ${status.box}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

/** 要素が、パネルの見えている領域（本文の枠と画面）の中に収まっているか。 */
const visibleInPanel = (page, selector) => page.evaluate((sel) => {
  const body = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect();
  const box = document.querySelector(sel).getBoundingClientRect();
  return { top: box.top >= body.top - 1, bottom: box.bottom <= body.bottom + 1, viewport: box.bottom <= window.innerHeight + 1 && box.height > 0 };
}, selector);

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`12. 無効な値の理由は、入力欄の直下で、見えている領域に収まる（${label}）。向きの理由も同じ`, async () => {
    const { context, page, problems, genRequests } = await openApp(viewport);
    try {
      await enterResult(page);
      await openPanel(page);
      // 大きさ未指定
      await page.locator('#ops-to').fill('abc');
      await page.locator('#ops-add-scale').tap();
      assert.deepEqual(await visibleInPanel(page, '#ops-error'), { top: true, bottom: true, viewport: true }, `${label} 未指定`);
      assert.equal(await page.evaluate(() => document.getElementById('ops-error').closest('#ops-add-box') !== null && document.getElementById('ops-error').closest('.ops-form') !== null), true, 'エラー文は大きさのフォームの中');
      const gap = await page.evaluate(() => document.getElementById('ops-error').getBoundingClientRect().top - document.getElementById('ops-to').getBoundingClientRect().bottom);
      assert.ok(gap >= 0 && gap < 80, `入力欄の直下（${gap}px）`);
      // 向き: +z は何も変えないので断る
      await addOrient(page, '+z');
      assert.match(await page.locator('#ops-orient-error').innerText(), /変わらない操作は足しません/);
      assert.deepEqual(await visibleInPanel(page, '#ops-orient-error'), { top: true, bottom: true, viewport: true }, `${label} 向き`);
      assert.equal(puts(genRequests).length, 0, '何も変えない操作は送らない');
      assert.equal(await page.locator('#ops-list li').count(), 0);
      await page.locator('#ops-up').selectOption('-z');
      assert.equal(await page.locator('#ops-orient-error').isVisible(), false);
      await page.locator('#ops-kind').selectOption('scale');
      // 大きさ指定済み（「操作を足す」は一覧の後ろ）: 本文を上へ戻してから間違えても、理由が見える位置へ寄る
      await page.locator('#ops-to').fill('100');
      await page.locator('#ops-add-scale').tap();
      await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
      await ready(page);
      assert.equal(await page.evaluate(() => document.getElementById('ops-add-box').previousElementSibling.id), 'ops-undo-box', '指定済みなら、一覧・取り消しの後ろ');
      await page.locator('#mesh-ops .ops-body').evaluate((el) => { el.scrollTop = 0; });
      await page.locator('#ops-to').fill('4.9');
      await page.locator('#ops-add-scale').tap();
      assert.deepEqual(await visibleInPanel(page, '#ops-error'), { top: true, bottom: true, viewport: true }, `${label} 指定済み`);
      await checkLayout(page, `12 ${label}`);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('13. 元の形に戻す: 操作が 2 件以上のときだけ確認する（件数を示す）。やめれば何も送らない。1 件なら確認なし', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    await addOrient(page, '+x');
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 2);
    await ready(page);
    const putsBefore = puts(genRequests).length;
    await page.locator('#ops-reset').tap();
    await page.waitForSelector('#confirm[open]');
    assert.equal(await page.locator('#confirm-text').innerText(), '2 件の操作を消して元の形に戻します。この操作は取り消せません。');
    assert.equal(await page.locator('#confirm-ok').innerText(), '元の形に戻す');
    await page.locator('#confirm-cancel').tap();
    await page.waitForFunction(() => !document.getElementById('confirm').open);
    assert.equal(puts(genRequests).length, putsBefore, 'やめれば何も送らない');
    assert.equal(await page.locator('#ops-list li').count(), 2);
    await page.locator('#ops-reset').tap();
    await page.waitForSelector('#confirm[open]');
    await page.locator('#confirm-ok').tap();
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 0);
    await ready(page);
    assert.deepEqual(JSON.parse(puts(genRequests).at(-1).body).operations, []);
    assert.match(await page.locator('#ops-status').innerText(), /元の形に戻しました。/);
    assert.doesNotMatch(await page.locator('#ops-status').innerText(), /復帰/);
    // 1 件なら確認なし
    await addScale(page, 80);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    await page.locator('#ops-reset').tap();
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 0);
    assert.equal(await page.locator('#confirm').evaluate((el) => el.open), false, '1 件なら確認しない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('14. 遅れた応答が別の生成結果を書き換えない: A を見せ直してすぐ戻り、別の指示で B を表示 → 遅れた A の応答のあとも B は大きさ未指定のまま', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const idA = assetIdOf(genRequests);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    await page.keyboard.press('Escape');
    await page.locator('#gen-back').tap();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route(`**/api/gen/assets/${idA}`, async (route) => { await held; await route.continue().catch(() => {}); });
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await page.locator('#gen-back').tap(); // 開いていないパネルの close でも、進行中の要求は捨てる
    await say(page, '犬の置物を作って');
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    const before = { dims: await page.locator('#gen-dims-text').innerText(), dock: await page.locator('#gen-dock-status').innerText() };
    assert.equal(before.dims, '大きさ未指定（単位なし）');
    release();
    await page.waitForTimeout(1200);
    assert.equal(await page.locator('#gen-dims-text').innerText(), '大きさ未指定（単位なし）', '遅れた A の応答のあとも B は単位なし');
    assert.equal(await page.locator('#gen-dock-status').innerText(), before.dock);
    assert.equal(await page.locator('#toast').isVisible().catch(() => false) && /別の画面/.test(await page.locator('#toast').innerText()), false, 'トーストも出ない');
    assert.equal(puts(genRequests).length, 1);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('15. 保存されたが形を取り直せなかったとき: ドックは mm を出さず「形の表示を更新できませんでした」。取り直せれば元に戻る', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    assert.match(await page.locator('#gen-dims-text').innerText(), DIMS);
    await page.route('**/api/gen/assets/*/preview', (route) => route.abort('connectionreset'));
    await page.locator('#ops-reset').tap(); // 1 件なので確認なし
    await page.waitForFunction(() => /反映されましたが/.test(document.getElementById('ops-status').innerText));
    await ready(page);
    assert.match(await page.locator('#ops-status').innerText(), /形の表示を更新できませんでした。/);
    assert.equal(await page.locator('#ops-size').innerText(), '大きさ未指定（単位なし）', 'パネルはサーバーの状態');
    await page.keyboard.press('Escape');
    const dims = await page.locator('#gen-dims-text').innerText();
    const dock = await page.locator('#gen-dock-status').innerText();
    assert.doesNotMatch(`${dims} ${dock}`, /mm|\d+ × \d+/, '古い mm の寸法を出さない');
    assert.match(dock, /形の表示を更新できませんでした/);
    assert.match(dock, /この形は保存・書き出しできません/);
    assert.equal(await page.evaluate(() => window.__form.state().genResult), true);
    // 取り直せるようになって、パネルを開き直せば元に戻る
    await page.unroute('**/api/gen/assets/*/preview');
    await openPanel(page);
    await page.waitForFunction(() => document.getElementById('gen-dims-text').innerText === '大きさ未指定（単位なし）');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#gen-dock-status').innerText(), '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります');
    assert.equal(puts(genRequests).length, 2);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('16. 通信が切れたまま閉じた後でも、自分の変更を「別の画面で変更されています」と言わない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const id = assetIdOf(genRequests);
    await openPanel(page);
    // PUT は届いて保存されるが、応答は失われ、確かめの GET も通じない
    await page.route('**/api/gen/assets/*/operations', async (route) => { await route.fetch(); await route.abort('connectionreset'); });
    await page.route('**/api/gen/assets/*', (route) => (route.request().method() === 'GET' && !route.request().url().endsWith('/preview') ? route.abort('connectionreset') : route.fallback()));
    await page.locator('#ops-to').fill('100');
    await page.locator('#ops-add-scale').tap();
    await page.waitForSelector('#mesh-ops[data-state=checking]');
    await page.waitForSelector('#ops-retry:not([hidden])');
    assert.equal((await serverAsset(id)).asset.operations.length, 1, 'サーバーには保存されている');
    await page.keyboard.press('Escape');
    await page.unroute('**/api/gen/assets/*');
    await page.unroute('**/api/gen/assets/*/operations');
    await page.locator('#gen-back').tap();
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await page.waitForFunction(() => /^[\d.]+ × [\d.]+ × [\d.]+ mm$/.test(document.getElementById('gen-dims-text').innerText));
    assert.equal(await page.locator('#toast').isVisible().catch(() => false) && /別の画面/.test(await page.locator('#toast').innerText()), false, '自分の変更は「別の画面での変更」ではない');
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- 21-B: 修復・底面の平坦化・穴あけ

const pickKind = (page, kindName) => page.locator('#ops-kind').selectOption(kindName);
const listCount = (page, n) => page.waitForFunction((count) => document.querySelectorAll('#ops-list li').length === count, n);
const whyOf = (page, kindName) => page.locator(`#ops-add-box .ops-form[data-kind=${kindName}] .ops-why`);

test('17. 操作の種類を選ぶと、その入力だけが出る。足せない種類は選べるが、入力を隠して理由を出す（大きさ指定前の平坦化・穴あけ・scale 後の修復）', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    assert.deepEqual(await page.locator('#ops-kind option').allInnerTexts(), ['大きさを合わせる', '向きを変える', '修復', '底面を平らにする（いまは足せません）', '穴をあける（いまは足せません）']);
    const formsVisible = () => page.evaluate(() => [...document.querySelectorAll('#ops-add-box .ops-form')].filter((el) => el.getClientRects().length).map((el) => el.dataset.kind));
    assert.deepEqual(await formsVisible(), ['scale']);
    for (const [name, expectedForm] of [['orient', '#ops-add-orient'], ['repair', '#ops-add-repair']]) {
      await pickKind(page, name);
      assert.deepEqual(await formsVisible(), [name]);
      assert.equal(await page.locator(expectedForm).isVisible(), true);
    }
    // 大きさ指定前の平坦化・穴あけ: 理由を出し、入力と追加ボタンは出さない。要求は送らない
    await pickKind(page, 'flatten');
    assert.equal(await whyOf(page, 'flatten').isVisible(), true);
    assert.equal(await whyOf(page, 'flatten').innerText(), '平坦化は mm で指定するため、先に「大きさを合わせる」で大きさを決めてください。');
    assert.equal(await page.locator('#ops-depth').isVisible(), false);
    assert.equal(await page.locator('#ops-add-flatten').isVisible(), false);
    await pickKind(page, 'drill');
    assert.equal(await whyOf(page, 'drill').innerText(), '穴あけは mm で指定するため、先に「大きさを合わせる」で大きさを決めてください。');
    assert.equal(await page.locator('#ops-drill-d').isVisible(), false);
    await checkLayout(page, '17 blocked');
    assert.equal(puts(genRequests).length, 0);
    // 大きさを指定すると、平坦化・穴あけは足せる。修復は足せなくなる（理由つき）
    await addScale(page, 100);
    await listCount(page, 1);
    await ready(page);
    assert.deepEqual(await page.locator('#ops-kind option').allInnerTexts(), ['大きさを合わせる', '向きを変える', '修復（いまは足せません）', '底面を平らにする', '穴をあける']);
    await pickKind(page, 'repair');
    assert.equal(await whyOf(page, 'repair').innerText(), '修復は、大きさを合わせる前にだけ足せます（修復で外寸が変わると、指定した大きさが守られないため）。最後の操作を取り消すと足せます。');
    assert.equal(await page.locator('#ops-add-repair').isVisible(), false);
    await pickKind(page, 'flatten');
    assert.equal(await whyOf(page, 'flatten').isVisible(), false);
    assert.equal(await page.locator('#ops-add-flatten').isVisible(), true);
    // 平坦化の後は、大きさを足せない（理由つき）。向き・穴あけは足せる
    await page.locator('#ops-depth').fill('2');
    await page.locator('#ops-add-flatten').tap();
    await listCount(page, 2);
    await ready(page);
    await pickKind(page, 'scale');
    assert.match(await whyOf(page, 'scale').innerText(), /平坦化・穴あけのあとで大きさを変えることはできません/);
    assert.equal(await page.locator('#ops-add-scale').isVisible(), false);
    await pickKind(page, 'flatten');
    assert.equal(await whyOf(page, 'flatten').innerText(), '底面の平坦化は 1 件までです。最後の操作を取り消すと足せます。');
    // 平坦化のあとは、向きも足せない（画面側だけの規則。平らにした面が底でなくなるため）。最後の操作を取り消せば足せる
    await pickKind(page, 'orient');
    assert.equal(await whyOf(page, 'orient').innerText(), '底面を平らにしたあとで向きを変えることはできません（平らにした面が底でなくなるため）。最後の操作を取り消すと足せます。');
    assert.equal(await page.locator('#ops-add-orient').isVisible(), false);
    assert.deepEqual(await page.locator('#ops-kind option').allInnerTexts(), ['大きさを合わせる（いまは足せません）', '向きを変える（いまは足せません）', '修復（いまは足せません）', '底面を平らにする（いまは足せません）', '穴をあける']);
    assert.equal(puts(genRequests).length, 2, '理由の表示だけでは何も送らない');
    await page.locator('#ops-undo').tap();
    await listCount(page, 1);
    await ready(page);
    assert.equal(await whyOf(page, 'orient').isVisible(), false, '最後の操作（平坦化）を取り消すと、向きは足せる（案内のとおり）');
    assert.equal(await page.locator('#ops-add-orient').isVisible(), true);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('18. 底面の平坦化: 深さを入れる → 一覧に「削った体積・接地する面積」が出て、ステージの形・寸法が変わる。範囲外・カンマは送らない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await listCount(page, 1);
    await ready(page);
    const checksum = (await page.evaluate(() => window.__form.probe())).checksum;
    const dims = await page.locator('#gen-dims-text').innerText();
    await pickKind(page, 'flatten');
    for (const [bad, pattern] of [['0.1', /範囲外/], ['51', /範囲外/], ['abc', /0\.2〜50 mm の数値/], ['2,5', /小数点は \./], ['2.25', /0\.1 mm 刻み/], ['', /0\.2〜50 mm の数値/]]) {
      await page.locator('#ops-depth').fill(bad);
      await page.locator('#ops-add-flatten').tap();
      assert.match(await page.locator('#ops-flatten-error').innerText(), pattern, `「${bad}」`);
      assert.equal(await page.locator('#ops-depth').getAttribute('aria-invalid'), 'true');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'ops-depth');
    }
    assert.equal(puts(genRequests).length, 1, '無効な入力は送らない');
    assert.match(await page.locator('#ops-flatten-note').innerText(), /^いちばん低い所から、指定の深さを水平に切り落とします（いまの高さ [\d.]+ mm）。$/);
    // 高さの半分を超える深さは、送る前に確認する（やめれば何も送らない）
    const height = Number((await page.locator('#gen-dims-text').innerText()).split(' × ')[2].replace(' mm', ''));
    const deep = Math.floor(height * 0.6 * 10) / 10;
    await page.locator('#ops-depth').fill(String(deep));
    await page.locator('#ops-add-flatten').tap();
    await page.waitForSelector('#confirm[open]');
    assert.equal(await page.locator('#confirm-text').innerText(), `高さ ${height} mm のうち ${deep} mm を切り落とします。`);
    assert.equal(await page.locator('#confirm-ok').innerText(), '切り落とす');
    await page.locator('#confirm-cancel').tap();
    await page.waitForFunction(() => !document.getElementById('confirm').open);
    assert.equal(puts(genRequests).length, 1, 'やめれば何も送らない');
    await page.locator('#ops-depth').fill('2');
    assert.equal(await page.locator('#ops-flatten-error').isVisible(), false, '入力し直すと理由は消える');
    await page.locator('#ops-depth').press('Enter');
    await listCount(page, 2);
    await ready(page);
    assert.deepEqual(JSON.parse(puts(genRequests).at(-1).body).operations, [{ op: 'scale', axis: 'longest', to: 100 }, { op: 'flatten', depth: 2 }]);
    const row = await page.locator('#ops-list li').nth(1).innerText();
    assert.match(row, /底面を 2 mm 切り落とす/);
    assert.match(row, /削った体積 \d+(\.\d)? mm³/, '体積は丸めて出す');
    assert.match(row, /平坦化した時点の接地面積 \d+(\.\d)? mm²/);
    assert.doesNotMatch(row, /[a-z]{3,}/, '内部の名前を出さない（単位は除く）');
    assert.match(row, /前 [\d.]+ × [\d.]+ × [\d.]+ mm[\s\S]*後 [\d.]+ × [\d.]+ × [\d.]+ mm/);
    assert.match(await page.locator('#ops-status').innerText(), /底面を平らにしました。/);
    assert.notEqual(await page.locator('#gen-dims-text').innerText(), dims, '高さが減る');
    assert.notEqual((await page.evaluate(() => window.__form.probe())).checksum, checksum, 'ステージの形が変わる');
    assert.equal(await page.locator('#ops-save').innerText(), '作品に保存・STL / GLB の書き出しができます');
    await checkLayout(page, '18');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`19. 穴あけ: 向き・直径・位置を入れる → 一覧に位置と貫通した穴。当たらない位置の 400 は決まった文で、一覧は変わらない（${label}）`, async () => {
    const { context, page, problems, genRequests } = await openApp(viewport);
    try {
      await enterResult(page);
      await openPanel(page);
      await addScale(page, 100);
      await listCount(page, 1);
      await ready(page);
      await pickKind(page, 'drill');
      assert.equal(await page.locator('#ops-drill-a-name').innerText(), '幅（x）方向のずれ（mm）');
      assert.match(await page.locator('#ops-add-box .ops-form[data-kind=drill]').innerText(), /穴は外寸の中心を通ります。0・0 で真ん中です。/);
      // マイナスを打てるキーボードにする（iOS の decimal にはマイナスが無い、と推定。実機は未確認）。初期値は 0・空欄は 0 として読む
      assert.deepEqual(await page.locator('#ops-drill-a, #ops-drill-b, #ops-drill-d').evaluateAll((els) => els.map((el) => [el.id, el.inputMode, el.value])), [['ops-drill-d', 'decimal', ''], ['ops-drill-a', 'text', '0'], ['ops-drill-b', 'text', '0']]);
      await page.locator('#ops-drill-axis').selectOption('x');
      assert.deepEqual(await page.locator('#ops-drill-a-name, #ops-drill-b-name').allInnerTexts(), ['奥行き（y）方向のずれ（mm）', '高さ（z）方向のずれ（mm）'], '軸ごとに、ずれの向きの名前が変わる（大きさの選択肢と同じ呼び方）');
      await page.locator('#ops-drill-axis').selectOption('z');
      // 無効な入力は送らない
      for (const [a, b, d, pattern] of [['0', '0', '', /直径は 1〜100 mm の数値/], ['600', '0', '5', /幅（x）方向のずれは -500〜500 mm で指定します/], ['0', 'abc', '5', /奥行き（y）方向のずれは/], ['0', '0', '0.5', /直径は 1〜100 mm で指定します/]]) {
        await page.locator('#ops-drill-a').fill(a);
        await page.locator('#ops-drill-b').fill(b);
        await page.locator('#ops-drill-d').fill(d);
        await page.locator('#ops-add-drill').tap();
        assert.match(await page.locator('#ops-drill-error').innerText(), pattern);
        assert.deepEqual(await visibleInPanel(page, '#ops-drill-error'), { top: true, bottom: true, viewport: true }, `${label} 理由が見える`);
      }
      assert.equal(puts(genRequests).length, 1);
      // 成功
      await page.locator('#ops-drill-a').fill('3');
      await page.locator('#ops-drill-b').fill('-2');
      await page.locator('#ops-drill-d').fill('5');
      await page.locator('#ops-add-drill').tap();
      await listCount(page, 2);
      await ready(page);
      assert.deepEqual(JSON.parse(puts(genRequests).at(-1).body).operations.at(-1), { op: 'drill', axis: 'z', at: [3, -2], diameter: 5 });
      const row = await page.locator('#ops-list li').nth(1).innerText();
      assert.match(row, /穴あけ: z 向き・直径 5 mm/);
      assert.match(row, /中心からのずれ x 3 mm・y -2 mm/);
      assert.match(row, /削った体積 \d+(\.\d)? mm³/);
      assert.match(row, /貫通した穴 1 個/);
      assert.match(await page.locator('#ops-status').innerText(), /穴をあけました。/);
      await checkLayout(page, `19 ${label} 成功`);
      // 当たらない位置: サーバーが 400。決まった文（区分は分かる）で、一覧・形は前のまま
      const checksum = (await page.evaluate(() => window.__form.probe())).checksum;
      const listBefore = await page.locator('#ops-list').innerText();
      const previews = genRequests.filter((r) => r.pathname.endsWith('/preview')).length;
      await page.locator('#ops-drill-a').fill('400');
      await page.locator('#ops-drill-b').fill('0');
      await page.locator('#ops-add-drill').tap();
      await page.waitForSelector('#mesh-ops[data-state=rejected]');
      const status = await page.locator('#ops-status').innerText();
      assert.match(status, /適用できません[\s\S]*この位置には穴が当たりません（形から外れているか、かすめるだけです）。位置か直径を見直してください。一覧は変わっていません。/);
      assert.doesNotMatch(status, /mm³|体積|operations|0\.000/, 'サーバーの文はそのまま出さない');
      assert.equal(puts(genRequests).at(-1).body.includes('400'), true, 'サーバーに送って断られた');
      assert.equal(await page.locator('#ops-list').innerText(), listBefore);
      assert.equal((await page.evaluate(() => window.__form.probe())).checksum, checksum);
      assert.equal(genRequests.filter((r) => r.pathname.endsWith('/preview')).length, previews);
      assert.equal(await page.locator('#ops-add-drill').getAttribute('aria-disabled'), null, '続けて直せる');
      await checkLayout(page, `19 ${label} 400`);
      assert.deepEqual(problems.filter((p) => !/400/.test(p)), []);
    } finally { await context.close(); }
  });
}

// 足す欄の入力が縦に長い穴あけでも、結果の文（足す欄の上の複写 #ops-result-near）が本文の中に全部入る（本文 .ops-body の矩形基準）
for (const [width, height] of [[320, 568], [390, 664]]) {
  test(`19-b. 穴あけが成功したあと、結果の文が本文の中に見える（${width}×${height}）`, async () => {
    const { context, page, problems } = await openApp({ width, height });
    try {
      await enterResult(page);
      await openPanel(page);
      await addScale(page, 100);
      await listCount(page, 1);
      await ready(page);
      await pickKind(page, 'drill');
      await page.locator('#ops-drill-d').fill('5');
      await page.locator('#ops-add-drill').tap();
      await listCount(page, 2);
      await ready(page);
      assert.match(await page.locator('#ops-status').innerText(), /穴をあけました。/);
      const seen = await page.locator('#ops-result-near').evaluate((node) => {
        const body = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect();
        const rect = node.getBoundingClientRect();
        return { ok: rect.height > 0 && rect.top >= body.top - 1 && rect.bottom <= body.bottom + 1, rect: [rect.top, rect.bottom], body: [body.top, body.bottom] };
      });
      assert.equal(seen.ok, true, `結果の文 ${JSON.stringify(seen.rect)} は本文 ${JSON.stringify(seen.body)} の外`);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('20. 修復: 大きさ指定前に、手順を選んで足す。結果（直す所があったか・閉じた形か）が一覧の行に出る。手順が空なら送らない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await pickKind(page, 'repair');
    assert.equal(await page.locator('#ops-repair-hint').innerText(), 'この形に、必ず直す所は見つかっていません。');
    assert.match(await page.locator('#ops-add-box .ops-form[data-kind=repair]').innerText(), /形を書き換えます。直す必要がなければ足さなくて構いません。/);
    assert.deepEqual(await page.locator('.ops-checks input').evaluateAll((els) => els.map((el) => [el.id, el.checked])), [['ops-step-clean', true], ['ops-step-debris', false], ['ops-step-orient', true], ['ops-step-holes', false]]);
    await page.locator('#ops-step-clean').uncheck();
    await page.locator('#ops-step-orient').uncheck();
    await page.locator('#ops-add-repair').tap();
    assert.equal(await page.locator('#ops-repair-error').innerText(), '修復の手順を 1 つ以上選んでください。');
    assert.equal(puts(genRequests).length, 0);
    await page.locator('#ops-step-orient').check();
    assert.equal(await page.locator('#ops-repair-error').isVisible(), false);
    await page.locator('#ops-step-holes').check();
    await page.locator('#ops-add-repair').tap();
    await listCount(page, 1);
    await ready(page);
    assert.deepEqual(JSON.parse(puts(genRequests).at(-1).body).operations, [{ op: 'repair', steps: ['orient', 'holes'], holeEdges: 200 }], '手順は決まった順・holeEdges は既定');
    const row = await page.locator('#ops-list li').first().innerText();
    assert.match(row, /修復（2 手順）/);
    assert.match(row, /面の向きをそろえる・小さな穴を塞ぐ/, '手順は選択肢と同じ日本語名で、行の下に');
    assert.doesNotMatch(row.replace(/mm[²³]?/g, ''), /[a-z]{3,}/, '一覧の行に内部の名前（clean・orient など）を出さない');
    assert.match(row, /直す所は見つかりませんでした/);
    assert.match(row, /修復後は閉じた形です/);
    assert.doesNotMatch(row, /0 個/, '0 個の項目は並べない');
    assert.match(row, /寸法は変わりません: [\d.]+ × [\d.]+ × [\d.]+（単位なし）/, '前後で寸法が変わらない行は 1 行にまとめる');
    assert.match(await page.locator('#ops-status').innerText(), /修復を反映しました。/);
    // 修復は 1 件まで。大きさが未指定でも、2 件目は足せない
    await pickKind(page, 'repair');
    assert.equal(await whyOf(page, 'repair').innerText(), '修復は 1 件までです（手順は 1 件の中でまとめて選べます）。最後の操作を取り消すと足せます。');
    assert.equal(await page.locator('#gen-dims-text').innerText(), '大きさ未指定（単位なし）');
    await checkLayout(page, '20');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('21. 上限: 16 件に達すると、どの種類も足せない（理由つき）。穴あけは 8 件まで', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const id = assetIdOf(genRequests);
    const put = async (operations) => (await putWithBase(`${server.url}/api/gen/assets/${id}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations }) })).status;
    const sized = { op: 'scale', axis: 'longest', to: 100 };
    const drills = Array.from({ length: 8 }, (_, i) => ({ op: 'drill', axis: 'z', at: [-20 + i * 6, 0], diameter: 2 }));
    assert.equal(await put([sized, ...drills]), 200);
    await openPanel(page);
    assert.equal(await page.locator('#ops-list li').count(), 9);
    await pickKind(page, 'drill');
    assert.equal(await whyOf(page, 'drill').innerText(), '穴あけは 8 件までです。最後の操作を取り消すと足せます。');
    assert.equal(await page.locator('#ops-add-drill').isVisible(), false);
    await pickKind(page, 'orient'); // 向きは足せる
    assert.equal(await whyOf(page, 'orient').isVisible(), false);
    // 向きを 7 件足して 16 件にする（直接 PUT）。画面は開き直して読む
    await page.keyboard.press('Escape');
    assert.equal(await put([sized, ...drills.slice(0, 7), ...Array.from({ length: 8 }, (_, i) => ({ op: 'orient', up: ['+x', '+y'][i % 2] }))]), 200);
    await openPanel(page);
    assert.equal(await page.locator('#ops-list li').count(), 16);
    for (const [name, text] of [['orient', '操作は 16 件までです。最後の操作を取り消すと足せます。'], ['drill', '操作は 16 件までです。最後の操作を取り消すと足せます。'], ['flatten', '操作は 16 件までです。最後の操作を取り消すと足せます。']]) {
      await pickKind(page, name);
      assert.equal(await whyOf(page, name).innerText(), text, name);
    }
    assert.equal(await page.locator('#ops-kind option').evaluateAll((els) => els.filter((el) => el.textContent.includes('いまは足せません')).length), 5, '5 種類ともいまは足せない');
    await checkLayout(page, '21');
    const putsBefore = puts(genRequests).length;
    await page.locator('#ops-add-orient').dispatchEvent('click');
    await page.locator('#ops-add-drill').dispatchEvent('click');
    await page.waitForTimeout(200);
    assert.equal(puts(genRequests).length, putsBefore, '17 件目は送らない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('22. タスクのエラー区分: 503 task_busy / 504 task_timeout / 500 task_out_of_memory は決まった文で、実際の状態を確かめて「適用されていませんでした」。503 task_unlimited は実行できない旨（応答を差し替え）', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await listCount(page, 1);
    await ready(page);
    const listBefore = await page.locator('#ops-list').innerText();
    const putsBefore = puts(genRequests).length;
    for (const [status, code, text] of [
      [503, 'task_busy', 'いま混み合っています。少し待ってからもう一度試してください。'],
      [504, 'task_timeout', '時間内に終わりませんでした。少し待ってからもう一度試すか、操作を減らしてください。'],
      [500, 'task_out_of_memory', 'この形は大きすぎて処理できませんでした。操作を減らすか、取り消してください。'],
    ]) {
      await page.route('**/api/gen/assets/*/operations', (route) => route.fulfill(json(status, { error: { code, message: `worker pool internal: ${code}` } })));
      const getsBefore = gets(genRequests).length;
      await pickKind(page, 'flatten');
      await page.locator('#ops-depth').fill('2');
      await page.locator('#ops-add-flatten').tap();
      await page.waitForFunction((t) => document.getElementById('ops-status').innerText.includes(t) && document.getElementById('mesh-ops').dataset.state === 'ready', text);
      const status2 = await page.locator('#ops-status').innerText();
      if (code === 'task_out_of_memory') {
        assert.match(status2, new RegExp(`${text}底面の平坦化は適用されていませんでした。`), code);
        assert.doesNotMatch(status2, /もう一度試/, '大きすぎるときは、再試行を勧めない');
      } else assert.match(status2, new RegExp(`${text}底面の平坦化は適用されていませんでした。もう一度試せます。`), code);
      assert.doesNotMatch(status2, /worker|internal/, 'サーバーの文は出さない');
      assert.equal(gets(genRequests).length, getsBefore + 1, `${code}: 適用されたか分からないので GET して確かめた`);
      assert.equal(gets(genRequests).at(-1).search, '', `${code}: 自動の確認は recheck を付けない（失敗した重い処理を自動でやり直させない）`);
      assert.equal(await page.locator('#ops-list').innerText(), listBefore);
      await page.unroute('**/api/gen/assets/*/operations');
    }
    assert.equal(puts(genRequests).length, putsBefore + 3);
    // 503 task_unlimited: このサーバーでは実行できない。一覧は前のまま・やり直しの案内は出さない
    await page.route('**/api/gen/assets/*/operations', (route) => route.fulfill(json(503, { error: { code: 'task_unlimited', message: 'x' } })));
    await page.locator('#ops-depth').fill('2');
    await page.locator('#ops-add-flatten').tap();
    await page.waitForSelector('#mesh-ops[data-state=rejected]');
    assert.match(await page.locator('#ops-status').innerText(), /適用できません[\s\S]*このサーバーでは加工を実行できません。/);
    assert.equal(await page.locator('#ops-list').innerText(), listBefore);
    await page.unroute('**/api/gen/assets/*/operations');
    // GET（パネルを開くとき）の失敗: 504 は「確かめられませんでした」＋もう一度。unlimited は開けない旨でやり直しなし
    await page.keyboard.press('Escape');
    await page.route('**/api/gen/assets/*', (route) => (route.request().method() === 'GET' && !route.request().url().endsWith('/preview') ? route.fulfill(json(504, { error: { code: 'task_timeout', message: 'x' } })) : route.fallback()));
    await page.locator('#gen-ops').tap();
    await page.waitForSelector('#mesh-ops[data-state=checking]');
    assert.match(await page.locator('#ops-status').innerText(), /時間内に終わりませんでした。少し待ってからもう一度試すか、操作を減らしてください。実際の状態を確かめられませんでした。/);
    assert.equal(await page.locator('#ops-retry').isVisible(), true);
    await page.unroute('**/api/gen/assets/*');
    await page.route('**/api/gen/assets/*', (route) => (route.request().method() === 'GET' && !route.request().url().endsWith('/preview') ? route.fulfill(json(503, { error: { code: 'task_unlimited', message: 'x' } })) : route.fallback()));
    await page.locator('#ops-retry').tap();
    await page.waitForSelector('#mesh-ops[data-state=unavailable]');
    assert.match(await page.locator('#ops-status').innerText(), /開けません[\s\S]*このサーバーでは加工を実行できません。/);
    assert.equal(await page.locator('#ops-retry').isVisible(), false);
    await page.unroute('**/api/gen/assets/*');
    // preview の失敗（保存は成功している）: 保存された旨と、形の表示を更新できない旨
    await page.keyboard.press('Escape');
    await openPanel(page);
    await page.route('**/api/gen/assets/*/preview', (route) => route.fulfill(json(503, { error: { code: 'task_busy', message: 'x' } })));
    await pickKind(page, 'flatten');
    await page.locator('#ops-depth').fill('2');
    await page.locator('#ops-add-flatten').tap();
    await page.waitForFunction(() => /反映されましたが/.test(document.getElementById('ops-status').innerText));
    assert.match(await page.locator('#ops-status').innerText(), /底面の平坦化は反映されましたが、形の表示を更新できませんでした。/);
    // 表示を更新できなかった状態: 上部のやり直しも出る。押すと明示的な開き直し（recheck=1）
    assert.equal(await page.locator('#ops-retry').isVisible(), true, '表示を更新できなかったら、上部にもやり直しを出す');
    assert.equal(await page.locator('#ops-retry').evaluate((el) => el.className), await page.locator('#ops-export-retry').evaluate((el) => el.className), '二つの「もう一度確かめる」は同じ様式');
    const retryGets = gets(genRequests).length;
    await page.locator('#ops-retry').tap();
    for (let i = 0; i < 100 && gets(genRequests).length <= retryGets; i += 1) await page.waitForTimeout(50);
    assert.equal(gets(genRequests).at(-1).search, '?recheck=1', '押すと recheck=1 の GET（明示的な開き直し）');
    await page.waitForFunction(() => document.getElementById('mesh-ops').dataset.state !== 'loading');
    await page.keyboard.press('Escape');
    assert.doesNotMatch(await page.locator('#gen-dims-text').innerText(), /mm/, '古い寸法を出さない');
    await page.unroute('**/api/gen/assets/*/preview');
    await openPanel(page);
    assert.equal(await page.locator('#ops-retry').isVisible(), false, '取り直せたらやり直しは消える');
    assert.deepEqual(problems.filter((p) => !/50[034]|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('23. 適用が「開けません」で終わっても、「完了」をタップして閉じられる（PUT が 404 / 500）', async () => {
  const { context, page, problems } = await openApp();
  try {
    await enterResult(page);
    for (const [status, code] of [[404, 'not_found'], [500, 'asset_broken']]) {
      await openPanel(page);
      await page.route('**/api/gen/assets/*/operations', async (route) => { await new Promise((resolve) => setTimeout(resolve, 600)); await route.fulfill(json(status, { error: { code, message: 'x' } })); });
      await page.locator('#ops-to').fill('80');
      await page.locator('#ops-add-scale').tap();
      await page.waitForSelector('#mesh-ops[data-state=applying]');
      assert.equal(await page.locator('#close-ops').getAttribute('aria-disabled'), 'true', '適用中は閉じられない');
      await page.waitForSelector('#mesh-ops[data-state=unavailable]');
      assert.equal(await page.locator('#close-ops').getAttribute('aria-disabled'), null, `${code}: 「完了」は押せる状態に戻る`);
      await page.unroute('**/api/gen/assets/*/operations');
      await page.locator('#close-ops').tap();
      await page.waitForSelector('#mesh-ops', { state: 'hidden' });
      assert.equal(await page.locator('#gen-back').isVisible(), true, `${code}: 「設計に戻る」に届く`);
    }
    assert.deepEqual(problems.filter((p) => !/404|500/.test(p)), []);
  } finally { await context.close(); }
});

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`24. 6 件以上の一覧でも、足した結果・断られた理由は「操作を足す」の欄と同時に見える。読み上げる領域は 1 か所のまま（${label}）`, async () => {
    const { context, page, problems, genRequests } = await openApp(viewport);
    try {
      await enterResult(page);
      const id = assetIdOf(genRequests);
      const sized = { op: 'scale', axis: 'longest', to: 100 };
      const base = [sized, ...Array.from({ length: 7 }, (_, i) => ({ op: 'orient', up: ['+x', '+y'][i % 2] }))];
      const put = async (operations) => (await putWithBase(`${server.url}/api/gen/assets/${id}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations }) })).status;
      assert.equal(await put(base), 200);
      await openPanel(page);
      assert.equal(await page.locator('#ops-list li').count(), 8);
      // 開いたとき、別の画面での変更（上の PUT）の文が出る。足す欄の上にも同じ文（見るための複写）
      assert.match(await page.locator('#ops-result').innerText(), /別の画面で変更されています/);
      assert.equal(await page.locator('#ops-result-near').innerText(), await page.locator('#ops-result').innerText());
      // 足す欄へ送ってから足す（一覧の後ろにある）。結果の文と、足す欄のボタンが同時に見え、先頭へ戻らない
      await page.locator('#ops-add-box').scrollIntoViewIfNeeded();
      await pickKind(page, 'orient');
      await page.locator('#ops-up').selectOption('-z');
      await page.locator('#ops-add-orient').tap();
      await listCount(page, 9);
      await ready(page);
      assert.equal(await page.locator('#ops-result-near').innerText(), await page.locator('#ops-result').innerText(), '同じ文');
      assert.match(await page.locator('#ops-result-near').innerText(), /向きを反映しました。/);
      assert.deepEqual(await visibleInPanel(page, '#ops-result-near'), { top: true, bottom: true, viewport: true }, `${label} 結果の文が見える`);
      assert.deepEqual(await visibleInPanel(page, '#ops-add-orient'), { top: true, bottom: true, viewport: true }, `${label} 足すボタンも同時に見える`);
      assert.ok(await page.locator('#mesh-ops .ops-body').evaluate((el) => el.scrollTop) > 0, '先頭へ戻さない');
      // 読み上げは 1 か所: 複写は aria-hidden で、role / aria-live を持たない
      assert.equal(await page.locator('#ops-result-near').getAttribute('aria-hidden'), 'true');
      assert.equal(await page.locator('#ops-result-near').getAttribute('role'), null);
      assert.equal(await page.locator('#ops-result-near').getAttribute('aria-live'), null);
      assert.equal(await page.locator('#mesh-ops [aria-live], #mesh-ops [role=status]').count(), 1);
      // 断られたとき: 理由と、直す入力が同時に見える
      await page.route('**/api/gen/assets/*/operations', (route) => route.fulfill(json(400, { error: { code: 'invalid_request', message: 'x' } })));
      await page.locator('#ops-up').selectOption('+x');
      await page.locator('#ops-add-orient').tap();
      await page.waitForSelector('#mesh-ops[data-state=rejected]');
      assert.match(await page.locator('#ops-result-near').innerText(), /適用できません[\s\S]*一覧は変わっていません。/);
      assert.deepEqual(await visibleInPanel(page, '#ops-result-near'), { top: true, bottom: true, viewport: true }, `${label} 理由が見える`);
      assert.deepEqual(await visibleInPanel(page, '#ops-up'), { top: true, bottom: true, viewport: true }, `${label} 直す入力も同時に見える`);
      assert.deepEqual(await visibleInPanel(page, '#ops-add-orient'), { top: true, bottom: true, viewport: true });
      await page.unroute('**/api/gen/assets/*/operations');
      await checkLayout(page, `24 ${label}`);
      assert.deepEqual(problems.filter((p) => !/400/.test(p)), []);
    } finally { await context.close(); }
  });
}

test('25. 穴が形より大きく形が残らないときは、「当たらない」ではない文（直径を小さくする）。当たらないときの文とは別', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 10);
    await listCount(page, 1);
    await ready(page);
    await pickKind(page, 'drill');
    await page.locator('#ops-drill-d').fill('100');
    await page.locator('#ops-add-drill').tap();
    await page.waitForSelector('#mesh-ops[data-state=rejected]');
    const status = await page.locator('#ops-status').innerText();
    assert.match(status, /適用できません[\s\S]*穴が形より大きく、形が残りません。直径を小さくしてください。一覧は変わっていません。/);
    assert.doesNotMatch(status, /当たりません|位置か直径/, '「当たらない」の文にしない');
    assert.equal(await page.locator('#ops-list li').count(), 1);
    // 空欄のずれは 0（真ん中）として読む
    await page.locator('#ops-drill-a').fill('');
    await page.locator('#ops-drill-b').fill('');
    await page.locator('#ops-drill-d').fill('2');
    await page.locator('#ops-add-drill').tap();
    await listCount(page, 2);
    await ready(page);
    assert.deepEqual(JSON.parse(puts(genRequests).at(-1).body).operations.at(-1), { op: 'drill', axis: 'z', at: [0, 0], diameter: 2 });
    // 負のずれ（マイナス）も打てる
    await page.locator('#ops-drill-a').fill('-3.5');
    await page.locator('#ops-drill-d').fill('1');
    await page.locator('#ops-add-drill').tap();
    await listCount(page, 3);
    assert.deepEqual(JSON.parse(puts(genRequests).at(-1).body).operations.at(-1).at, [-3.5, 0]);
    // 閉じていない形の文は、実際にできる手順（取り消してから、先に修復）
    await page.route('**/api/gen/assets/*/operations', (route) => route.fulfill(json(400, { error: { code: 'invalid_request', message: '穴あけは、閉じた立体にしか使えません。先に修復してください。' } })));
    await ready(page);
    await page.locator('#ops-drill-a').fill('1');
    await page.locator('#ops-add-drill').tap();
    await page.waitForSelector('#mesh-ops[data-state=rejected]');
    assert.match(await page.locator('#ops-status').innerText(), /この形は閉じていないため、平坦化・穴あけはできません。操作を取り消してから、先に修復を足してください。/);
    await page.unroute('**/api/gen/assets/*/operations');
    assert.deepEqual(problems.filter((p) => !/400/.test(p)), []);
  } finally { await context.close(); }
});

test('26. 平坦化のあとに向きがある一覧（別の画面での変更）は、問題・注意に出す。向きを足すと平らにした面が底でなくなる旨は、足す前に理由で出す', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const id = assetIdOf(genRequests);
    const status = (await putWithBase(`${server.url}/api/gen/assets/${id}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'longest', to: 100 }, { op: 'flatten', depth: 2 }, { op: 'orient', up: '+x' }] }) })).status;
    assert.equal(status, 200, 'サーバーは許す（画面だけが厳しい）');
    await openPanel(page);
    const issue = page.locator('#ops-issues li', { hasText: '平らにした面が底にありません' });
    assert.equal(await issue.count(), 1);
    assert.match(await issue.innerText(), /平らにした面が底にありません（平坦化のあとで向きが変わっています）。/);
    assert.equal(await issue.locator('.badge').innerText(), '注意');
    await pickKind(page, 'orient');
    assert.match(await whyOf(page, 'orient').innerText(), /^底面を平らにしたあとで向きを変えることはできません（平らにした面が底でなくなるため）。後ろの操作から順に取り消すと足せます。$/);
    // 平坦化の行: いまの接地面積ではなく「平坦化した時点」
    assert.match(await page.locator('#ops-list li').nth(1).innerText(), /平坦化した時点の接地面積 \d+(\.\d)? mm²/);
    assert.equal(puts(genRequests).length, 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- 21-C: 模擬の形の書き出し（STL / GLB）

const modelRequests = (genRequests) => genRequests.filter((r) => /\/model\.(stl|glb)$/.test(r.pathname));
const exportButtons = (page) => page.evaluate(() => ['ops-export-stl', 'ops-export-glb'].map((id) => { const el = document.getElementById(id); return { id, visible: el.getClientRects().length > 0, busy: el.getAttribute('aria-disabled') }; }));
/** ダウンロードされたファイルの数を数える（渡された回数）。 */
function countDownloads(page) {
  const files = [];
  page.on('download', (download) => files.push(download));
  return files;
}
const readDownload = async (download) => (await import('node:fs/promises')).readFile(await download.path());

test('27. 書き出しの入口: 大きさ未指定では出ない。scale のあとに出て、STL / GLB が実際に渡る（中身も妥当）。保存はしない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const before = await design(page);
    await openPanel(page);
    assert.equal(await page.locator('#ops-export-box').isVisible(), false, '未指定では書き出しの欄ごと出さない');
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [false, false]);
    assert.equal(await page.locator('#ops-save').innerText(), '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります');
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    // 入口と、模擬の札・保証しない旨が、同じ欄に見える
    const box = page.locator('#ops-export-box');
    assert.equal(await box.isVisible(), true);
    assert.match(await page.locator('#ops-result').innerText(), /大きさを反映しました。下の「作品に保存」「書き出し」から、作品に保存・STL \/ GLB の書き出しができます。/); // 保存のボタンが出る形なので、作品に保存もできると案内する
    assert.equal(await page.locator('#ops-result').evaluate((el) => el.getAttribute('aria-live')), 'polite', '読み上げは 1 か所');
    assert.equal(await page.locator('#ops-result-near').getAttribute('aria-hidden'), 'true');
    assert.equal(await page.locator('#ops-foot').innerText(), '作品に保存していない形も、作品一覧の「生成したメッシュ」から開き直せます。');
    assert.doesNotMatch(await page.locator('#ops-foot').innerText(), /保証しません|保存されません/);
    assert.equal(await box.locator('.badge.mock').innerText(), '模擬');
    assert.match(await box.innerText(), /検査は印刷できることを保証しません/);
    assert.match(await box.innerText(), /いま表示している形をファイルにします。/);
    assert.doesNotMatch(await box.innerText(), /保存されません/, '作品に保存できるので、「保存されません」とは言わない');
    assert.deepEqual((await exportButtons(page)).map((b) => [b.visible, b.busy]), [[true, null], [true, null]]);
    assert.equal(await page.locator('#ops-export-stl').innerText(), 'STL を書き出す');
    assert.equal(await page.locator('#ops-export-box .primary, #ops-export-box .row-button').count(), 0, '塗りのボタンを増やさない');
    assert.equal(await page.locator('#stage').getAttribute('aria-label'), '3D プレビュー（模擬の形。作品に保存・STL / GLB の書き出しができます）');
    const id = assetIdOf(genRequests);
    const files = countDownloads(page);
    // STL
    const getsBefore = gets(genRequests).length;
    const [stl] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    // ファイル名は結果の文で確かめる（日本語の名前は、Chromium の模擬では suggestedFilename が 'download' になる。既存の deliverFile の挙動で、実機は未確認）
    const stlData = await readDownload(stl);
    assert.ok(stlData.length > 84 && (stlData.length - 84) % 50 === 0, 'STL の長さが面の数と合う');
    assert.equal(stlData.readUInt32LE(80), (stlData.length - 84) / 50);
    assert.ok(stlData.readUInt32LE(80) > 100, '面がある');
    assert.match(stlData.subarray(0, 20).toString('latin1'), /^FORM 3D Studio/);
    await page.waitForFunction(() => /書き出しました/.test(document.getElementById('ops-result').innerText));
    assert.match(await page.locator('#ops-result').innerText(), /-mock\.stl を書き出しました（模擬の形。[\d.]+ × [\d.]+ × [\d.]+ mm）。検査は印刷できることを保証しません。/);
    assert.match(await page.locator('#ops-export-result').innerText(), /書き出しました/, '結果は書き出しの欄にも見える');
    assert.equal(await page.locator('#ops-export-result').isVisible(), true);
    const style = await page.locator('#ops-export-result').evaluate((el) => { const c = getComputedStyle(el); return { width: c.borderLeftWidth, ink: c.borderLeftColor === c.color }; });
    assert.deepEqual(style, { width: '3px', ink: true }, '設計の画面の書き出しの結果（.sheet-result）と同じ様式（左の線・ink の色）');
    // 押した直後に GET して確かめてから、model.stl を取る（この順）
    const tail = genRequests.slice(-3).map(kind);
    assert.deepEqual(tail, ['GET /api/gen/assets/:id', 'GET /api/gen/assets/:id/model.stl', 'GET /api/gen/assets/:id'], '押した直後に GET → model → 渡す前にもう一度 GET（取っている間の変更を確かめる）');
    assert.equal(gets(genRequests).length, getsBefore + 2);
    // GLB
    const [glb] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-glb').tap()]);
    const glbData = await readDownload(glb);
    assert.equal(glbData.subarray(0, 4).toString('latin1'), 'glTF');
    assert.equal(glbData.readUInt32LE(4), 2);
    assert.equal(glbData.readUInt32LE(8), glbData.length);
    await page.waitForFunction(() => /-mock\.glb を書き出しました/.test(document.getElementById('ops-result').innerText));
    await ready(page);
    assert.equal(files.length, 2);
    // 保存・版・下書きには触れない。PUT は増えない。承認・画像は送らない
    assert.deepEqual(await design(page), { ...before, state: { ...before.state, ops: (await design(page)).state.ops } });
    assert.equal(puts(genRequests).length, 1);
    assert.deepEqual(modelRequests(genRequests).map(kind), ['GET /api/gen/assets/:id/model.stl', 'GET /api/gen/assets/:id/model.glb']);
    assert.ok(modelRequests(genRequests).every((r) => r.body === null));
    assert.equal((await serverAsset(id)).asset.operations.length, 1, '書き出しは一覧を変えない');
    await checkLayout(page, '27');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('28. 書き出せない形（500mm）: 入口は出さず、理由を出す。model は一度も取りに行かない。向きだけ足した形は、その後も同じ', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 500);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    assert.equal(await page.locator('#ops-export-box').isVisible(), true);
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [false, false], '入口は出さない');
    assert.match(await page.locator('#ops-export-text').innerText(), /^書き出せません（造形範囲に収まりません）。大きさを小さく合わせ直すか、操作を取り消してください。$/);
    assert.match(await page.locator('#ops-result').innerText(), /大きさを反映しました。書き出せません（造形範囲に収まりません）。/, '大きさを合わせた直後の結果の文に、書き出せない旨を添える');
    assert.equal(await page.locator('#ops-foot').innerText(), '作品に保存していない形も、作品一覧の「生成したメッシュ」から開き直せます。', '書き出しの欄と重複する文は末尾から外す');
    assert.equal(await page.locator('#ops-export-box .badge.mock').innerText(), '模擬');
    assert.equal(await page.locator('#ops-save').innerText(), 'この形は保存・書き出しできません');
    assert.equal(await page.locator('#stage').getAttribute('aria-label'), '3D プレビュー（模擬の形。保存・書き出しはできません）');
    assert.deepEqual(modelRequests(genRequests), []);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('44. PM の決定 1・5: パネルを開く・「もう一度確かめる」だけが recheck=1。見せ直しの同期は recheck なし。関門を通らない保存は、書き出せないことを示し（「保存」「下書き」「確定」の語は出さない）、前の確定版を上書きしない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const id = assetIdOf(genRequests);
    assert.ok(gets(genRequests).every((r) => r.search === ''), '結果の表示までに、recheck を付けた GET は送らない');
    await openPanel(page);
    assert.equal(gets(genRequests).at(-1).search, '?recheck=1', 'パネルを開く（開き直す）は利用者の明示的な操作');
    await addScale(page, 100);
    await listCount(page, 1);
    await ready(page);
    assert.doesNotMatch(await page.locator('#ops-status').innerText(), /下書き/, '関門を通った保存は確定版（下書きと言わない）');
    const confirmed = (await serverAsset(id)).version;
    assert.equal(confirmed.state, 'confirmed');
    // 造形範囲を超える大きさ: 未確定として扱い、前の確定版は上書きしない
    await addScale(page, 500);
    await page.waitForFunction(() => /前に書き出せた形の記録は残っています/.test(document.getElementById('ops-status').innerText));
    await ready(page);
    const status = await page.locator('#ops-status').innerText();
    assert.match(status, /大きさを反映しました。書き出せません（造形範囲に収まりません）。前に書き出せた形の記録は残っています。/);
    assert.doesNotMatch(await page.locator('#ops-result').innerText(), /保存|下書き|確定|書き出せない理由は/, '結果の文に「保存」「下書き」「確定」の語を使わず、理由を重ねない');
    assert.match(status, /注意/, '書き出せない理由があるので注意の印');
    const after = await serverAsset(id);
    assert.deepEqual([after.version.state, after.version.confirmed], ['draft', confirmed.confirmed]);
    assert.match(await page.locator('#ops-issues').innerText(), /造形範囲/);
    await checkLayout(page, '下書きの文');
    // 見せ直し（結果へ戻る）の同期 GET は recheck を付けない
    await page.keyboard.press('Escape');
    await page.locator('#gen-back').tap();
    const before = gets(genRequests).length;
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    for (let i = 0; i < 100 && gets(genRequests).length <= before; i += 1) await page.waitForTimeout(50); // 見せ直しの同期 GET を待つ
    assert.ok(gets(genRequests).length > before, '見せ直すと asset を GET する');
    assert.ok(gets(genRequests).slice(before).every((r) => r.search === ''), '見せ直しの同期は、いまの状態を読むだけ');
    assert.ok(genRequests.every((r) => !/model\.(stl|glb)$/.test(r.pathname)), 'この画面からは書き出さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('29. 422 not_exportable（応答を差し替え）: 応答には blocking が無いので asset を GET し直して理由を出す。ファイルは渡さない。入口は消える', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const files = countDownloads(page);
    let reads = 0;
    await page.route(/\/api\/gen\/assets\/[0-9a-f-]{36}$/, async (route) => {
      reads += 1;
      const response = await route.fetch();
      const body = await response.json();
      if (reads >= 2) { body.asset.report.exportable = false; body.asset.report.blocking = ['build']; body.asset.version = { state: 'draft', confirmed: body.asset.version.confirmed, token: body.asset.version.token }; } // 2 回目（422 のあとの GET）だけ、書き出せない形にする
      await route.fulfill({ response, json: body });
    });
    await page.route(/\/model\.stl(\?|$)/, (route) => route.fulfill(json(422, { error: { code: 'not_exportable', message: 'SERVER-SECRET-TEXT' } })));
    await page.locator('#ops-export-stl').tap();
    await page.waitForFunction(() => /書き出せません/.test(document.getElementById('ops-export-result').innerText));
    assert.equal(reads, 2, '押した直後の GET と、422 のあとの GET');
    const text = await page.locator('#ops-export-result').innerText();
    assert.match(text, /書き出せません（造形範囲に収まりません）。ファイルは渡していません。/);
    assert.doesNotMatch(text, /SERVER-SECRET-TEXT/, 'サーバーの文は出さない');
    assert.match(text, /大きさを小さく合わせ直すか、操作を取り消してください。/, '理由に応じた、実際にできる次の操作');
    assert.doesNotMatch(text, /\d+(\.\d+)? ?mm/, '造形範囲の数値は画面が持たないので書かない');
    assert.match(await page.locator('#ops-result').innerText(), /失敗[\s\S]*書き出せません/);
    await ready(page);
    assert.equal(await page.locator('#ops-export-text').isVisible(), false, '結果が「書き出せない」のときは説明文を出さず、結果の文 1 つにする');
    assert.equal(await page.locator('#ops-export-box').innerText().then((t) => (t.match(/造形範囲に収まりません/g) ?? []).length), 1, '同じ理由を同じ欄に 2 回出さない');
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [false, false], '理由が分かったので入口は消える');
    assert.equal(await page.locator('#ops-save').innerText(), 'この形は保存・書き出しできません');
    await page.waitForTimeout(300);
    assert.equal(files.length, 0, 'ファイルは渡していない');
    assert.deepEqual(problems.filter((p) => !/422/.test(p)), []);
  } finally { await context.close(); }
});

test('30. そのほかの失敗（通信断・時間切れ・404・500・task_*）は決まった文で、サーバーの文は出さない。ファイルは渡さない。直ればもう一度書き出せる', async () => {
  const { context, page, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const files = countDownloads(page);
    const cases = [
      ['offline', (route) => route.abort('failed'), /サーバーに接続できませんでした。ファイルは渡していません。もう一度試せます。/],
      ['task_timeout', (route) => route.fulfill(json(504, { error: { code: 'task_timeout', message: 'SERVER-SECRET-TEXT' } })), /時間内に終わりませんでした。.*ファイルは渡していません。/],
      ['task_busy', (route) => route.fulfill(json(503, { error: { code: 'task_busy', message: 'SERVER-SECRET-TEXT' } })), /いま混み合っています。.*ファイルは渡していません。/],
      ['task_out_of_memory', (route) => route.fulfill(json(500, { error: { code: 'task_out_of_memory', message: 'SERVER-SECRET-TEXT' } })), /大きすぎて処理できませんでした。.*ファイルは渡していません。$/],
      ['asset_broken', (route) => route.fulfill(json(500, { error: { code: 'asset_broken', message: 'SERVER-SECRET-TEXT' } })), /書き出せませんでした。ファイルは渡していません。$/],
      ['無効なファイル', (route) => route.fulfill({ status: 200, contentType: 'model/stl', body: Buffer.from('not an stl') }), /受け取ったファイルの形が想定と違うため、渡していません。/],
    ];
    for (const [name, handler, pattern] of cases) {
      await page.route(/\/model\.stl(\?|$)/, handler);
      await page.locator('#ops-export-stl').tap();
      await page.waitForFunction(() => /(渡していません)/.test(document.getElementById('ops-export-result').innerText));
      const text = await page.locator('#ops-export-result').innerText();
      assert.match(text, pattern, name);
      assert.doesNotMatch(text, /SERVER-SECRET-TEXT/, `${name}: サーバーの文を出さない`);
      await ready(page);
      assert.deepEqual((await exportButtons(page)).map((b) => [b.visible, b.busy]), [[true, null], [true, null]], `${name}: 押し直せる`);
      await page.unroute(/\/model\.stl(\?|$)/, handler);
    }
    // 404（形がサーバーに無い）
    await page.route(/\/model\.stl(\?|$)/, (route) => route.fulfill(json(404, { error: { code: 'not_found', message: 'SERVER-SECRET-TEXT' } })));
    await page.locator('#ops-export-stl').tap();
    await page.waitForSelector('#mesh-ops[data-state=unavailable]');
    assert.match(await page.locator('#ops-result').innerText(), /この形はサーバーに見つかりません。/);
    assert.equal(files.length, 0);
    assert.equal(modelRequests(genRequests).length, cases.length + 1);
  } finally { await context.close(); }
});

test('31. 押す直前に updatedAt を確かめる: 別の画面で変更されていたら書き出さず、最新を表示して知らせる', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const id = assetIdOf(genRequests);
    const files = countDownloads(page);
    const dimsBefore = await page.locator('#gen-dims-text').innerText();
    // 別の画面（別のタブ）が、大きさを 120 mm に変えた
    const put = await putWithBase(`${server.url}/api/gen/assets/${id}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'longest', to: 120 }] }) });
    assert.equal(put.status, 200);
    await page.locator('#ops-export-stl').tap();
    await page.waitForFunction(() => /別の画面で変更されています/.test(document.getElementById('ops-export-result').innerText));
    assert.match(await page.locator('#ops-export-result').innerText(), /別の画面で変更されています。最新の内容を表示しました。ファイルは渡していません。/);
    assert.match(await page.locator('#ops-result').innerText(), /別の画面で変更されています/);
    assert.match(await page.locator('#ops-result').innerText(), /もう一度押すと、最新の形を書き出せます。/, '次の操作を添える');
    assert.equal(await page.locator('#toast').isVisible().catch(() => false) && /別の画面/.test(await page.locator('#toast').innerText()), false, '読み上げは #ops-result の 1 か所だけ（トーストは出さない）');
    await ready(page);
    assert.deepEqual(modelRequests(genRequests), [], 'model は取りに行かない');
    assert.equal(files.length, 0);
    assert.match(await page.locator('#ops-list li').first().innerText(), /120 mm/, '一覧が最新になる');
    assert.notEqual(await page.locator('#gen-dims-text').innerText(), dimsBefore, '寸法も最新');
    // 最新を見たあとは、そのまま書き出せる
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-glb').tap()]);
    assert.ok(download);
    await page.waitForFunction(() => /-mock\.glb を書き出しました/.test(document.getElementById('ops-result').innerText));
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('32. 書き出し中: 二重に押せない。閉じる・設計に戻る・別の結果に替わった後に届いた応答では、ファイルを渡さない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const files = countDownloads(page);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route(/\/model\.stl(\?|$)/, async (route) => { await gate; await route.continue(); });
    // 1. 二重に押せない
    await page.locator('#ops-export-stl').tap();
    await page.waitForFunction(() => document.getElementById('ops-export-stl').getAttribute('aria-disabled') === 'true');
    assert.equal(await page.locator('#mesh-ops').getAttribute('aria-busy'), 'true');
    assert.deepEqual((await exportButtons(page)).map((b) => b.busy), ['true', 'true']);
    assert.match(await page.locator('#ops-export-result').innerText(), /書き出しています…/);
    for (const id of ['ops-export-stl', 'ops-export-glb', 'ops-add-scale']) await page.locator(`#${id}`).dispatchEvent('click'); // 押せない状態のボタンを押しても、何も起きない
    await page.waitForTimeout(300);
    // 2. 書き出し中に、パネルを閉じる → 設計に戻る
    await page.keyboard.press('Escape');
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => window.__form.state().genResult === false);
    release();
    await page.waitForTimeout(800);
    assert.equal(files.length, 0, '閉じた後に届いた応答では渡さない');
    assert.ok(modelRequests(genRequests).length <= 1, '二重に送っていない');
    assert.equal(puts(genRequests).length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('33. 書き出し中に別の結果に替わっても、遅れて届いた応答でファイルを渡さない（A の書き出し中に戻って B を表示）', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const files = countDownloads(page);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let entered;
    const inFlight = new Promise((resolve) => { entered = resolve; });
    await page.route(/\/model\.glb(\?|$)/, async (route) => { entered(); await gate; await route.continue().catch(() => {}); });
    await page.locator('#ops-export-glb').tap();
    await page.waitForFunction(() => document.getElementById('ops-export-glb').getAttribute('aria-disabled') === 'true');
    await inFlight; // model の取得が始まってから閉じる（始まる前に閉じて「渡さない」を見かけ上通すことがないように）
    await page.keyboard.press('Escape');
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => window.__form.state().genResult === false);
    await say(page, '犬の置物を作って'); // 別の指示で別の結果 B
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    release();
    await page.waitForTimeout(800);
    assert.equal(files.length, 0);
    assert.ok(modelRequests(genRequests).length <= 1);
    assert.equal(await page.locator('#ops-export-box').isVisible(), false);
    assert.equal(await page.locator('#gen-dock-status').innerText(), '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります', 'B は未指定のまま');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('45. #50 指摘 2: GET は確定版を書かない。開き直しで関門を通ったのに下書きのときだけ、POST /confirm を 1 回送る。自動の同期・再表示では送らない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const id = assetIdOf(genRequests);
    const confirms = () => genRequests.filter((r) => r.method === 'POST' && r.pathname.endsWith('/confirm'));
    // 開き直し（?recheck=1）の応答だけ、確定版が書かれていない下書きに見せる（サーバーの GET は確定版を書かない状態の再現）
    let hideConfirmed = true;
    let lastToken = null; // 直前の GET（?recheck=1）の応答の version.token
    await page.route(`**/api/gen/assets/${id}?recheck=1`, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      lastToken = json.asset.version.token;
      if (hideConfirmed) json.asset.version = { state: 'draft', confirmed: null, token: json.asset.version.token };
      await route.fulfill({ response, json });
    });
    await openPanel(page);
    assert.equal(confirms().length, 0, '大きさ未指定は関門を通らない: 確定を求めない');
    await addScale(page, 100);
    await listCount(page, 1);
    await ready(page);
    assert.equal(confirms().length, 0, 'PUT（変更メソッド）が確定版を書く。確定の要求は送らない');
    await page.locator('#close-ops').tap();
    await openPanel(page); // 開き直す: 応答は下書き（関門は通る）
    for (let i = 0; i < 100 && confirms().length === 0; i += 1) await page.waitForTimeout(50);
    await ready(page);
    assert.equal(confirms().length, 1, '関門を通ったのに下書きなら、確定の要求を 1 回だけ送る');
    assert.match(lastToken, /^[0-9a-f]{64}$/);
    assert.equal(confirms()[0].body, JSON.stringify({ token: lastToken }), '確定の要求の本文は、直前の GET の応答の識別子だけ');
    assert.doesNotMatch(await page.locator('#ops-status').innerText(), /下書き/, '確定の応答を表示する');
    // 自動の同期（結果の見せ直し）では確定の要求を送らない
    // 同じ結果（同じ資産）を見せ直す。素の GET は確定版を書かないので、確定版が書かれていない下書きに見える応答にして確かめる
    await page.unroute(`**/api/gen/assets/${id}?recheck=1`);
    await page.route(`**/api/gen/assets/${id}`, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.asset.version = { state: 'draft', confirmed: null, token: json.asset.version.token };
      await route.fulfill({ response, json });
    });
    await page.keyboard.press('Escape');
    await page.locator('#gen-back').tap();
    const getsBefore = gets(genRequests).length;
    const postsBefore = genRequests.filter((r) => r.method === 'POST' && r.pathname === '/api/gen/jobs').length;
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    assert.equal(await page.locator('#gen-run').innerText(), 'もう一度表示', '同じ結果を見せ直す（生成をやり直さない）');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    for (let i = 0; i < 100 && gets(genRequests).length <= getsBefore; i += 1) await page.waitForTimeout(50);
    assert.ok(gets(genRequests).slice(getsBefore).some((r) => r.pathname.endsWith(`/assets/${id}`) && r.search === ''), '同じ資産を recheck なしで GET した');
    await page.waitForTimeout(500);
    assert.equal(genRequests.filter((r) => r.method === 'POST' && r.pathname === '/api/gen/jobs').length, postsBefore, '生成は送り直していない');
    assert.equal(confirms().length, 1, '自動の同期・再表示は確定の要求を送らない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('34. 適用中（PUT 中）は書き出せない。書き出し中は適用も取り消しもできない', async () => {
  const { context, page, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const files = countDownloads(page);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/operations', async (route) => { await gate; await route.continue(); });
    await addOrient(page, '+x');
    await page.waitForSelector('#mesh-ops[data-state=applying]');
    assert.deepEqual((await exportButtons(page)).map((b) => b.busy), ['true', 'true']);
    await page.locator('#ops-export-stl').dispatchEvent('click');
    await page.waitForTimeout(200);
    assert.deepEqual(modelRequests(genRequests), [], '適用中は取りに行かない');
    release();
    await ready(page);
    await page.unroute('**/operations');
    assert.equal(files.length, 0);
    // 書き出し中の適用・取り消しは受け付けない
    let free;
    const gate2 = new Promise((resolve) => { free = resolve; });
    await page.route(/\/model\.stl(\?|$)/, async (route) => { await gate2; await route.continue(); });
    const putsBefore = puts(genRequests).length;
    await page.locator('#ops-export-stl').tap();
    await page.waitForFunction(() => document.getElementById('ops-export-stl').getAttribute('aria-disabled') === 'true');
    assert.equal(await page.locator('#ops-undo').getAttribute('aria-disabled'), 'true');
    await page.locator('#ops-undo').dispatchEvent('click');
    await page.locator('#ops-kind').selectOption('orient');
    await page.locator('#ops-up').selectOption('-x');
    await page.locator('#ops-add-orient').dispatchEvent('click');
    assert.equal(puts(genRequests).length, putsBefore, '書き出し中は PUT しない');
    const [download] = await Promise.all([page.waitForEvent('download'), Promise.resolve(free())]);
    assert.ok(download);
    await page.waitForFunction(() => /-mock\.stl を書き出しました/.test(document.getElementById('ops-result').innerText));
  } finally { await context.close(); }
});

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`35. 書き出しの欄は画面に収まる: 押せる要素は 44px 以上、横にはみ出さず、模擬の札・保証しない旨・STL/GLB が同時に見える。ドックの文も収まる（${label}）`, async () => {
    const { context, page, problems } = await openApp(viewport);
    try {
      await enterResult(page);
      await openPanel(page);
      await addScale(page, 100);
      await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
      await ready(page);
      await page.locator('#ops-export-box').scrollIntoViewIfNeeded();
      for (const selector of ['#ops-export-stl', '#ops-export-glb', '#ops-export-box .badge.mock']) {
        assert.deepEqual(await visibleInPanel(page, selector), { top: true, bottom: true, viewport: true }, `${label} ${selector}`);
      }
      const guarantee = page.locator('#ops-export-box > p.fine').last();
      assert.match(await guarantee.innerText(), /検査は印刷できることを保証しません/);
      assert.deepEqual(await visibleInPanel(page, '#ops-export-box > p.fine:last-of-type'), { top: true, bottom: true, viewport: true });
      await checkLayout(page, `35 panel ${label}`);
      await page.keyboard.press('Escape');
      await checkLayout(page, `35 dock ${label}`, '#gen-dock');
      const status = await page.locator('#gen-dock-status').evaluate((el) => ({ box: el.getBoundingClientRect().height, text: el.innerText, right: el.getBoundingClientRect().right, ops: document.getElementById('gen-ops').getBoundingClientRect().left }));
      assert.equal(status.text, '作品に保存・STL / GLB の書き出しができます');
      assert.ok(status.box <= 66, `状態の行の高さ ${status.box}`);
      assert.ok(status.right <= status.ops + 0.5, '入口のボタンと重ならない');
      const overflow = await page.evaluate(() => { const left = document.getElementById('gen-ops').getBoundingClientRect().left; return [...document.querySelectorAll('#gen-dock-status .part')].flatMap((el) => [...el.getClientRects()]).filter((r) => r.right > left + 0.5).length; });
      assert.equal(overflow, 0, '文字そのものが入口のボタンに重ならない（文の切れ目で折り返す）');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

// ---------------------------------------------------------------- 21-C の修正（独立レビューの指摘）

const UNSIZED = '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります';
const NOT_OFFERED = '保存・書き出しはできません';

/** 5 か所（パネル上部・書き出しの欄・ドック・ステージの aria-label・詳細）が、書き出せるかどうかについて同じことを言っているか。 */
async function exportSaid(page) {
  const panel = await page.locator('#ops-save').innerText();
  const box = await page.locator('#ops-export-box').isVisible() ? { buttons: (await exportButtons(page)).every((b) => b.visible), text: await page.locator('#ops-export-text').innerText().catch(() => '') } : null;
  const stage = await page.locator('#stage').getAttribute('aria-label');
  return { panel, box, stage };
}

test('36. 競合: model を取っている間に別の画面が変更しても、画面と違う形のファイルは渡さない。最新を表示し、押し直せば最新の形が出る', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const id = assetIdOf(genRequests);
    const files = countDownloads(page);
    const handler = async (route) => {
      // model を取っている間に、別の画面が 200 mm に変える
      const put = await putWithBase(`${server.url}/api/gen/assets/${id}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'longest', to: 200 }] }) });
      assert.equal(put.status, 200);
      await route.continue();
    };
    await page.route(/\/model\.stl(\?|$)/, handler);
    await page.locator('#ops-export-stl').tap();
    await page.waitForFunction(() => /別の画面で変更されています/.test(document.getElementById('ops-export-result').innerText));
    await ready(page);
    const text = await page.locator('#ops-export-result').innerText();
    assert.match(text, /別の画面で変更されています。最新の内容を表示しました。ファイルは渡していません。もう一度押すと、最新の形を書き出せます。/);
    assert.doesNotMatch(text, /書き出しました/);
    await page.waitForTimeout(300);
    assert.equal(files.length, 0, '画面（100 mm）と違う形（200 mm）のファイルは渡さない');
    assert.match(await page.locator('#ops-list li').first().innerText(), /200 mm/, '表示は最新');
    assert.match(await page.locator('#gen-dims-text').innerText(), /200/);
    assert.match(await page.locator('#ops-result').innerText(), /別の画面で変更されています/);
    assert.equal(await page.locator('#toast').isVisible().catch(() => false) && /別の画面/.test(await page.locator('#toast').innerText()), false, 'トーストと #ops-result の二重の読み上げをしない');
    // 押し直せば、最新の形（200 mm の形）が渡る
    await page.unroute(/\/model\.stl(\?|$)/, handler);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    assert.ok((await readDownload(download)).length > 84);
    await page.waitForFunction(() => /書き出しました/.test(document.getElementById('ops-result').innerText));
    assert.match(await page.locator('#ops-result').innerText(), /\b200(\.0)?\b/, '渡したのは最新（200 mm）の形');
    assert.equal(problems.filter((p) => /status of 409/.test(p)).length, 1, '409 の記録（サーバーが版の違いを断った印）はちょうど 1 件');
    assert.deepEqual(problems.filter((p) => !/status of 409/.test(p)), [], 'それ以外の問題は無い');
  } finally { await context.close(); }
});

test('37. 形の表示を取り直せないとき（previewStale）: パネル上部・書き出しの欄・ドック・ステージ・詳細が、そろって「書き出せない」と言う。次の操作（もう一度確かめる）で戻れる', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    await page.route('**/api/gen/assets/*/preview', (route) => route.abort('connectionreset'));
    await addOrient(page, '+x'); // 保存はされるが、形の表示を取り直せない
    await page.waitForFunction(() => /反映されましたが/.test(document.getElementById('ops-status').innerText));
    await ready(page);
    // 1. パネル上部
    assert.equal(await page.locator('#ops-save').innerText(), 'この形は保存・書き出しできません');
    // 2. 書き出しの欄: 入口は出さず、理由と次の操作
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [false, false]);
    assert.match(await page.locator('#ops-export-text').innerText(), /形の表示を更新できていないため、書き出せません。「もう一度確かめる」で、表示を取り直せます。/);
    assert.equal(await page.locator('#ops-export-retry').isVisible(), true);
    assert.ok((await page.locator('#ops-export-retry').boundingBox()).height >= 43.5);
    await checkLayout(page, '37 stale panel');
    await page.keyboard.press('Escape');
    // 3. ドック 4. ステージ
    assert.match(await page.locator('#gen-dock-status').innerText(), /この形は保存・書き出しできません/);
    assert.doesNotMatch(await page.locator('#gen-dock-status').innerText(), /書き出せます/);
    assert.equal(await page.locator('#stage').getAttribute('aria-label'), `3D プレビュー（模擬の形。${NOT_OFFERED}）`);
    // 5. 詳細
    await page.locator('#gen-detail').tap();
    await page.waitForSelector('#gen[data-state=result]');
    const detail = await page.locator('#gen-detail-list').innerText();
    assert.match(detail, /書き出し: できません（形の表示を更新できていません）/);
    assert.doesNotMatch(detail, /書き出せます/);
    await page.locator('#close-gen').tap();
    // 取り直せるようになって「もう一度確かめる」→ 5 か所そろって「書き出せる」
    await page.unroute('**/api/gen/assets/*/preview');
    await page.locator('#gen-ops').tap();
    await ready(page);
    await workResolved(page);
    assert.equal(await page.locator('#ops-save').innerText(), '作品に保存・STL / GLB の書き出しができます');
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [true, true]);
    assert.equal(await page.locator('#ops-export-retry').isVisible(), false);
    await page.keyboard.press('Escape');
    assert.match(await page.locator('#gen-dock-status').innerText(), /作品に保存・STL \/ GLB の書き出しができます/);
    assert.match(await page.locator('#stage').getAttribute('aria-label'), /作品に保存・STL \/ GLB の書き出しができます/);
    await page.locator('#gen-detail').tap();
    assert.match(await page.locator('#gen-detail-list').innerText(), /書き出し: 「大きさ・加工」から作品への保存と STL \/ GLB の書き出しができます/);
    await page.locator('#close-gen').tap();
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
    assert.equal(puts(genRequests).length, 2);
  } finally { await context.close(); }
});

test('38. 表示が古いまま開いたパネルでは、「もう一度確かめる」を押すと表示を取り直して、書き出せる状態に戻る', async () => {
  const { context, page, problems } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const route = (r) => r.abort('connectionreset');
    await page.route('**/api/gen/assets/*/preview', route);
    await addOrient(page, '+x');
    await page.waitForFunction(() => /反映されましたが/.test(document.getElementById('ops-status').innerText));
    await ready(page);
    assert.equal(await page.locator('#ops-export-retry').isVisible(), true);
    await page.locator('#ops-export-retry').tap(); // まだ取り直せない: 確かめられない状態（書き出せるとは言わない）
    await page.waitForSelector('#mesh-ops[data-state=checking]');
    assert.equal(await page.locator('#ops-retry').isVisible(), true);
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [false, false]);
    await page.unroute('**/api/gen/assets/*/preview', route);
    await page.locator('#ops-retry').tap();
    await ready(page);
    assert.equal(await page.locator('#ops-export-retry').isVisible(), false);
    assert.equal(await page.locator('#ops-save').innerText(), '作品に保存・STL / GLB の書き出しができます');
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [true, true]);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('39. 適用が 400 で断られた直後に書き出すと、「適用できません」の札を外して書き出しの結果だけを出す', async () => {
  const { context, page, problems } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    await page.route('**/operations', (route) => route.fulfill(json(400, { error: { code: 'invalid_request', message: 'x' } })));
    await addOrient(page, '+x');
    await page.waitForSelector('#mesh-ops[data-state=rejected]');
    assert.match(await page.locator('#ops-result').innerText(), /適用できません/);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    assert.ok(download);
    await page.waitForFunction(() => /書き出しました/.test(document.getElementById('ops-result').innerText));
    await ready(page);
    const result = await page.locator('#ops-result').innerText();
    assert.doesNotMatch(result, /適用できません/, '断られた適用の札と書き出しの文を混ぜない');
    assert.match(result, /書き出しました/);
    assert.deepEqual(problems.filter((p) => !/400/.test(p)), []);
  } finally { await context.close(); }
});

test('40. 書き出し中に閉じて開き直す: 遅れた model の応答ではファイルを渡さず、中止を知らせる。開き直したパネルは書き出せる', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const files = countDownloads(page);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let entered;
    const inFlight = new Promise((resolve) => { entered = resolve; });
    await page.route(/\/model\.stl(\?|$)/, async (route) => { entered(); await gate; await route.continue().catch(() => {}); });
    await page.locator('#ops-export-stl').tap();
    await inFlight; // model の取得に入ってから閉じる
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => /書き出しを中止しました（ファイルは渡していません）/.test(document.getElementById('toast').innerText));
    await openPanel(page);
    release();
    await page.waitForTimeout(800);
    assert.equal(files.length, 0, '開き直したあとに届いた応答でも渡さない');
    assert.equal(await page.locator('#ops-export-result').isVisible(), false, '古い書き出しの結果を、開き直したパネルに出さない');
    assert.deepEqual((await exportButtons(page)).map((b) => [b.visible, b.busy]), [[true, null], [true, null]]);
    assert.ok(modelRequests(genRequests).length <= 1);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('41. 書き出し中に設計へ戻り、別の結果 B を開いてパネルを使っても、A のファイルは渡らない', async () => {
  const { context, page, problems } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const files = countDownloads(page);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let entered;
    const inFlight = new Promise((resolve) => { entered = resolve; });
    await page.route(/\/model\.stl(\?|$)/, async (route) => { entered(); await gate; await route.continue().catch(() => {}); });
    await page.locator('#ops-export-stl').tap();
    await inFlight;
    await page.keyboard.press('Escape');
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => window.__form.state().genResult === false);
    await say(page, '犬の置物を作って');
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await openPanel(page);
    await addScale(page, 80);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    release();
    await page.waitForTimeout(800);
    assert.equal(files.length, 0);
    assert.equal(await page.locator('#ops-export-result').isVisible(), false, 'A の結果を B のパネルに出さない');
    assert.deepEqual((await exportButtons(page)).map((b) => [b.visible, b.busy]), [[true, null], [true, null]]);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('42. asset の応答の形が違うとき: 「ファイルの形」ではなく、応答の形が違う旨の文。ファイルは渡さない', async () => {
  const { context, page, problems } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    const files = countDownloads(page);
    await page.route(/\/api\/gen\/assets\/[0-9a-f-]{36}$/, (route) => route.fulfill(json(200, { nonsense: true })));
    await page.locator('#ops-export-stl').tap();
    await page.waitForFunction(() => /書き出しませんでした/.test(document.getElementById('ops-export-result').innerText));
    const text = await page.locator('#ops-export-result').innerText();
    assert.match(text, /サーバーの応答の形が想定と違うため、書き出しませんでした。ファイルは渡していません。/);
    assert.doesNotMatch(text, /受け取ったファイルの形/);
    assert.equal(files.length, 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`43. 大きさ未指定の文は次の操作つき。ドックでは、ボタンと重ならず折り返す（${label}）`, async () => {
    const { context, page, problems } = await openApp(viewport);
    try {
      await enterResult(page);
      assert.equal(await page.locator('#gen-dock-status').innerText(), UNSIZED);
      const status = await page.locator('#gen-dock-status').evaluate((el) => ({ box: el.getBoundingClientRect().height, right: el.getBoundingClientRect().right, ops: document.getElementById('gen-ops').getBoundingClientRect().left }));
      assert.ok(status.right <= status.ops + 0.5, '入口のボタンと重ならない');
      const overflow = await page.evaluate(() => { const left = document.getElementById('gen-ops').getBoundingClientRect().left; return [...document.querySelectorAll('#gen-dock-status .part')].flatMap((el) => [...el.getClientRects()]).filter((r) => r.right > left + 0.5).length; });
      assert.equal(overflow, 0);
      await checkLayout(page, `43 dock ${label}`, '#gen-dock');
      assert.equal(await page.locator('#stage').getAttribute('aria-label'), `3D プレビュー（模擬の形。${NOT_OFFERED}）`);
      await openPanel(page);
      assert.equal(await page.locator('#ops-save').innerText(), UNSIZED);
      assert.equal(await page.locator('#ops-foot').innerText(), '検査は印刷できることを保証しません。作品に保存していない形も、作品一覧の「生成したメッシュ」から開き直せます。', '書き出しの欄が無いときは、末尾に全文');
      await checkLayout(page, `43 panel ${label}`);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('46. #50 指摘 2: 確定の要求が 409（別の画面や保存で変わった）なら、古い内容のままにせず recheck なしで読み直す。確定は再送しない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const id = assetIdOf(genRequests);
    const confirms = () => genRequests.filter((r) => r.method === 'POST' && r.pathname.endsWith('/confirm'));
    await openPanel(page);
    await addScale(page, 100);
    await listCount(page, 1);
    await ready(page);
    let lastToken = null;
    await page.route(`**/api/gen/assets/${id}?recheck=1`, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      lastToken = json.asset.version.token;
      json.asset.version = { state: 'draft', confirmed: null, token: json.asset.version.token };
      await route.fulfill({ response, json });
    });
    await page.route(`**/api/gen/assets/${id}/confirm`, (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'conflict', message: '確定している間に、別の画面で変更されました。最新の状態を開き直してください。' } }) }));
    await page.locator('#close-ops').tap();
    const before = genRequests.length;
    await openPanel(page); // 開き直す: 関門を通るのに下書き → 確定の要求が 409
    for (let i = 0; i < 100 && confirms().length === 0; i += 1) await page.waitForTimeout(50);
    await ready(page);
    await page.waitForTimeout(500);
    const after = genRequests.slice(before).filter((r) => r.pathname.startsWith(`/api/gen/assets/${id}`)).map((r) => `${r.method} ${r.pathname.endsWith('/confirm') ? 'confirm' : 'asset'}${r.search}`);
    assert.deepEqual(after, ['GET asset?recheck=1', 'POST confirm', 'GET asset'], '409 のあと、recheck なしで読み直す。確定は再送しない');
    assert.equal(confirms().length, 1, '確定の要求は 1 回だけ');
    assert.match(lastToken, /^[0-9a-f]{64}$/);
    assert.equal(confirms()[0].body, JSON.stringify({ token: lastToken }), '確定の要求の本文は、直前の GET の応答の識別子');
    // 409 は、この試験が意図して起こしたもの（ブラウザが資源の読み込み失敗として 1 件出す）。それ以外の問題は許さない
    assert.deepEqual(problems.filter((p) => p !== 'console: Failed to load resource: the server responded with a status of 409 (Conflict)'), []);
  } finally { await context.close(); }
});

test('47. 21-C × 関門: 書き出し（GET）は確定版を書かない。前後の照合は recheck なしで、確定の要求も送らない。入口はサーバーが書き出せると言うときだけ（下書き・確定版の表示と矛盾しない）', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await enterResult(page);
    const id = assetIdOf(genRequests);
    const confirms = () => genRequests.filter((r) => r.method === 'POST' && r.pathname.endsWith('/confirm'));
    await openPanel(page);
    await addScale(page, 100);
    await listCount(page, 1);
    await ready(page);
    // 確定版（サーバーの関門を通った）: 入口が出る
    const confirmed = (await serverAsset(id)).version;
    assert.equal(confirmed.state, 'confirmed');
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [true, true]);
    const confirmsBefore = confirms().length;
    const getsBefore = gets(genRequests).length;
    const modelsBefore = modelRequests(genRequests).length;
    const mark = genRequests.length;
    const [stl] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    assert.ok((await readDownload(stl)).length > 84);
    await ready(page);
    const around = genRequests.slice(mark);
    assert.ok(gets(genRequests).length - getsBefore >= 2, '書き出しの前後に asset を GET して照合する');
    assert.ok(gets(genRequests).slice(getsBefore).every((r) => r.search === ''), '前後の照合は recheck なし');
    assert.equal(modelRequests(genRequests).length - modelsBefore, 1);
    assert.equal(confirms().length, confirmsBefore, '書き出しは確定の要求を送らない');
    assert.ok(around.every((r) => r.method !== 'PUT'), '書き出しは保存しない');
    assert.deepEqual((await serverAsset(id)).version, confirmed, '書き出しのあとも確定版は変わらない（GET は書かない）');
    // 書き出せない形（500mm）は下書き: 入口は出ない。前の確定版は残る
    await addScale(page, 500);
    await page.waitForFunction(() => /前に書き出せた形の記録は残っています/.test(document.getElementById('ops-status').innerText));
    await ready(page);
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [false, false], '書き出せないときは入口を出さない');
    const draft = (await serverAsset(id)).version;
    assert.equal(draft.state, 'draft');
    assert.deepEqual(draft.confirmed, confirmed.confirmed, '前の確定版は上書きしない');
    // 書き出せるが確定していない（確定の要求が失敗した開き直し）: 入口は出る。書き出しは確定を試みず、確定版は書かれない
    await page.locator('#ops-undo').tap();
    await listCount(page, 1);
    await ready(page);
    await page.locator('#close-ops').tap();
    await page.route(`**/api/gen/assets/${id}/confirm`, (route) => route.fulfill(json(503, { error: { code: 'unavailable', message: 'x' } })));
    await page.route(`**/api/gen/assets/${id}?recheck=1`, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.asset.version = { state: 'draft', confirmed: null, token: body.asset.version.token };
      await route.fulfill({ response, json: body });
    });
    await openPanel(page);
    for (let i = 0; i < 100 && confirms().length === confirmsBefore; i += 1) await page.waitForTimeout(50);
    await ready(page);
    const confirmsOpen = confirms().length;
    assert.ok(confirmsOpen > confirmsBefore, '開き直しで確定の要求を 1 回送った（失敗した）');
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [true, true], 'サーバーが書き出せると言う形は、確定の要求が失敗しても入口を出す');
    const [glb] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-glb').tap()]);
    assert.ok((await readDownload(glb)).length > 20);
    await ready(page);
    assert.equal(confirms().length, confirmsOpen, '書き出しは確定の要求を送らない（再送もしない）');
    assert.equal((await serverAsset(id)).version.state, 'confirmed', '実際の確定版は、書き出しでは変わらない');
    assert.deepEqual(problems.filter((p) => !/status of 503/.test(p)), []);
  } finally { await context.close(); }
});

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`48. 造形範囲を超える大きさ（500 mm）の直後: 結果の文は重複せず、ボタンのそばの複写は 1 文目だけ。「大きさを合わせる」が画面内に収まる（${label}）`, async () => {
    const { context, page, problems } = await openApp(viewport);
    try {
      await enterResult(page);
      await openPanel(page);
      await addScale(page, 100);
      await listCount(page, 1);
      await ready(page);
      await addScale(page, 500);
      await page.waitForFunction(() => /前に書き出せた形の記録は残っています/.test(document.getElementById('ops-status').innerText));
      await ready(page);
      assert.equal(await page.locator('#ops-result').innerText(), '注意大きさを反映しました。書き出せません（造形範囲に収まりません）。前に書き出せた形の記録は残っています。');
      assert.equal(await page.locator('#ops-result-near').innerText(), '注意大きさを反映しました。', 'ボタンのそばは 1 文目だけ');
      assert.doesNotMatch(await page.locator('#ops-status').innerText(), /下書き|確定|書き出せない理由は/);
      const box = await page.locator('#ops-add-scale').boundingBox();
      const height = await page.evaluate(() => window.innerHeight);
      assert.ok(box.y >= 0 && box.y + box.height <= height + 0.5, `「大きさを合わせる」が画面内（${Math.round(box.y)}〜${Math.round(box.y + box.height)} / ${height}）`);
      await checkLayout(page, `500mm のあと（${label}）`);
      assert.equal(await page.locator('#ops-retry').isVisible(), false, '表示は更新できているので、やり直しは出さない');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

// ---------------------------------------------------------------- 書き出しの版 token（ファイルの版と、確かめた版の結び付き）

/** 画面で 100 mm にして書き出せる状態にする。 */
async function readyToExport(page) {
  await enterResult(page);
  await openPanel(page);
  await addScale(page, 100);
  await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
  await ready(page);
}
const ASSET_URL = /\/api\/gen\/assets\/[0-9a-f-]{36}(\?.*)?$/;

test('49. 書き出しの要求には、確かめた版の token（asset の version.token）が付き、一致すればファイルが渡る', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await readyToExport(page);
    const id = assetIdOf(genRequests);
    const token = (await serverAsset(id)).version.token;
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    assert.ok((await readDownload(download)).length > 84);
    const models = modelRequests(genRequests);
    assert.equal(models.length, 1);
    assert.equal(models[0].search, `?token=${token}`, '期待する版を付けて取る');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('50. サーバーが 409（版が違う）を返したら、ファイルを渡さず最新を表示して知らせる。ダウンロードは起きない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await readyToExport(page);
    const files = countDownloads(page);
    await page.route(/\/model\.stl(\?|$)/, (route) => route.fulfill(json(409, { error: { code: 'conflict', message: 'SERVER-SECRET-TEXT' } })));
    await page.locator('#ops-export-stl').tap();
    await page.waitForFunction(() => /別の画面で変更されています/.test(document.getElementById('ops-export-result').innerText));
    await ready(page);
    const text = await page.locator('#ops-export-result').innerText();
    assert.match(text, /別の画面で変更されています。.*ファイルは渡していません。/);
    assert.doesNotMatch(text, /SERVER-SECRET-TEXT|書き出しました/);
    await page.waitForTimeout(300);
    assert.equal(files.length, 0);
    assert.equal(modelRequests(genRequests).length, 1);
    assert.equal(problems.filter((p) => /status of 409/.test(p)).length, 1, '409 の記録はちょうど 1 件');
    assert.deepEqual(problems.filter((p) => !/status of 409/.test(p)), []);
  } finally { await context.close(); }
});

test('51. 同じ時刻（updatedAt が同じ）で内容だけが変わっていても、書き出し直前の読み直しの token が違えば書き出さない（model は取りに行かない）', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await readyToExport(page);
    const files = countDownloads(page);
    const other = 'f'.repeat(64);
    await page.route(ASSET_URL, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const body = await response.json();
      body.asset.version.token = other; // 時刻・操作の一覧は同じ。版の識別子だけ違う
      return route.fulfill({ response, json: body });
    });
    await page.locator('#ops-export-stl').tap();
    await page.waitForFunction(() => /別の画面で変更されています/.test(document.getElementById('ops-export-result').innerText));
    await ready(page);
    assert.match(await page.locator('#ops-export-result').innerText(), /ファイルは渡していません。/);
    assert.deepEqual(modelRequests(genRequests), [], 'token が違う版のファイルは取りに行かない');
    assert.equal(files.length, 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('52. 取得後の照合: ファイルの版（応答の X-Form-Asset-Token）が確かめた版と違う・無いときは渡さない', async () => {
  const { context, page, problems } = await openApp();
  try {
    await readyToExport(page);
    const files = countDownloads(page);
    for (const [name, header] of [['違う版', { 'X-Form-Asset-Token': 'a'.repeat(64) }], ['版が無い', {}]]) {
      const handler = async (route) => {
        const response = await route.fetch();
        const { 'x-form-asset-token': _drop, ...rest } = response.headers();
        await route.fulfill({ status: 200, headers: { ...rest, ...header }, body: await response.body() });
      };
      await page.route(/\/model\.stl(\?|$)/, handler);
      await page.locator('#ops-export-stl').tap();
      await page.waitForFunction(() => /渡していません/.test(document.getElementById('ops-export-result').innerText));
      await ready(page);
      assert.match(await page.locator('#ops-export-result').innerText(), /渡していません。/, name);
      await page.unroute(/\/model\.stl(\?|$)/, handler);
    }
    await page.waitForTimeout(300);
    assert.equal(files.length, 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('53. 取得後の読み直し: token が違えば渡さない（model は取った。読み直しの応答だけ別の版）', async () => {
  const { context, page, problems } = await openApp();
  try {
    await readyToExport(page);
    const files = countDownloads(page);
    let modelSeen = false;
    await page.route(/\/model\.stl(\?|$)/, async (route) => { modelSeen = true; await route.continue(); });
    await page.route(ASSET_URL, async (route) => {
      if (route.request().method() !== 'GET' || !modelSeen) return route.continue();
      const response = await route.fetch();
      const body = await response.json();
      body.asset.version.token = 'e'.repeat(64);
      return route.fulfill({ response, json: body });
    });
    await page.locator('#ops-export-stl').tap();
    await page.waitForFunction(() => /渡していません/.test(document.getElementById('ops-export-result').innerText));
    await ready(page);
    assert.ok(modelSeen, '取得後の照合まで進んだ（model の要求が出た）');
    assert.match(await page.locator('#ops-export-result').innerText(), /別の画面で変更されています。.*ファイルは渡していません。/);
    await page.waitForTimeout(300);
    assert.equal(files.length, 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('54. 取得後の読み直しに失敗したら渡さない（確かめられないものは渡さない）', async () => {
  const { context, page, problems } = await openApp();
  try {
    await readyToExport(page);
    const files = countDownloads(page);
    let modelSeen = false;
    let aborted = 0;
    await page.route(/\/model\.stl(\?|$)/, async (route) => { modelSeen = true; await route.continue(); });
    await page.route(ASSET_URL, (route) => {
      if (route.request().method() !== 'GET' || !modelSeen) return route.continue();
      aborted += 1;
      return route.abort('failed');
    });
    await page.locator('#ops-export-stl').tap();
    await page.waitForFunction(() => /渡していません/.test(document.getElementById('ops-export-result').innerText));
    await ready(page);
    assert.ok(modelSeen, '取得後の照合まで進んだ（model の要求が出た）');
    assert.ok(aborted >= 1, '読み直しが実際に失敗した');
    assert.match(await page.locator('#ops-export-result').innerText(), /ファイルは渡していません。/);
    await page.waitForTimeout(300);
    assert.equal(files.length, 0);
    assert.equal(problems.filter((p) => /net::ERR_FAILED/.test(p)).length, 1, '失敗の記録はちょうど 1 件');
    assert.deepEqual(problems.filter((p) => !/net::ERR_FAILED/.test(p)), []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- 表示メッシュと版の結び付き（preview の token）

const PREVIEW_URL = /\/api\/gen\/assets\/[0-9a-f-]{36}\/preview$/;
const STALE_EXPORT = /形の表示を更新できていないため、書き出せません/;
const putOps = async (id, operations) => {
  const response = await putWithBase(`${server.url}/api/gen/assets/${id}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: server.url }, body: JSON.stringify({ operations }) });
  assert.equal(response.status, 200, 'サーバー側の版の変更');
};
/** 適用（PUT）のあとの preview の取り直しを、変えた応答に差し替える。画面は、その直前の PUT の応答（版 A）を持っている。 */
async function applyWithPreview(page, edit) {
  await page.route(PREVIEW_URL, edit);
  await addOrient(page, '+x');
  await page.waitForFunction(() => /反映されましたが/.test(document.getElementById('ops-status').innerText));
  await ready(page);
}
async function expectStale(page, files, genRequests, label) {
  assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [false, false], `${label}: 書き出しの入口を出さない`);
  assert.match(await page.locator('#ops-export-text').innerText(), STALE_EXPORT, label);
  assert.equal(await page.locator('#ops-export-retry').isVisible(), true, `${label}: 読み直しの入口`);
  await page.waitForTimeout(200);
  assert.equal(files.length, 0, `${label}: ファイルは渡さない`);
  assert.deepEqual(modelRequests(genRequests), [], `${label}: model も取りに行かない`);
}

test('55. A → B → A: 画面が A を持つ間に preview だけ B になっても、B を A として表示済みにしない。stale になり書き出せず、A に戻って読み直すと書き出せる', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await readyToExport(page);
    const id = assetIdOf(genRequests);
    const files = countDownloads(page);
    await applyWithPreview(page, async (route) => {
      const a = (await serverAsset(id)).asset.operations; // 画面が持つ版 A（PUT の直後）
      await putOps(id, a.map((o) => (o.op === 'scale' ? { ...o, to: 95 } : o))); // 別の画面が B にする
      const response = await route.fetch(); // preview は B で組み立てられる
      await putOps(id, a); // その後 A に戻る
      await route.fulfill({ response });
    });
    await expectStale(page, files, genRequests, 'A→B→A');
    // サーバーは A に戻っているが、表示済みの形は B。token つきの書き出しで A を出させない
    await page.unroute(PREVIEW_URL);
    await page.locator('#ops-export-retry').tap();
    await ready(page);
    await page.waitForFunction(() => document.getElementById('ops-export-retry').getClientRects().length === 0);
    const token = (await serverAsset(id)).version.token;
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    assert.ok((await readDownload(download)).length > 84);
    assert.equal(modelRequests(genRequests).at(-1).search, `?token=${token}`);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('56. 生成直後の表示で preview の版が違えば stale（パネルを開くと読み直す）。適用のあとに版だけ違う preview も stale', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    // 生成直後: 表示した preview の token が生成の応答の版と違う
    await page.route(PREVIEW_URL, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.token = 'd'.repeat(64);
      await route.fulfill({ response, json: body });
    });
    await enterResult(page);
    const files = countDownloads(page);
    assert.equal(await page.locator('#gen-dims-text').innerText(), '形の表示が古いままです', '生成直後: 版の違う preview は表示済みと扱わない');
    assert.doesNotMatch(await page.locator('#gen-dock-status').innerText(), /書き出せます/, '確かめられない表示は「書き出せます」と言わない');
    await page.unroute(PREVIEW_URL);
    await page.locator('#gen-ops').tap(); // 開くと、表示の版が違うので preview を取り直す（asset の updatedAt は変わっていない）
    await ready(page);
    assert.equal(genRequests.filter((r) => r.pathname.endsWith('/preview')).length, 2, '版が違うので取り直した');
    await addScale(page, 100);
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 1);
    await ready(page);
    // 適用のあと: preview の版だけ違う（同じ時刻で版が違う場合は、サーバーの単体テストが固定時刻で確かめる）
    const id = assetIdOf(genRequests);
    const before = (await serverAsset(id)).updatedAt;
    await applyWithPreview(page, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.token = 'b'.repeat(64);
      await route.fulfill({ response, json: body });
    });
    assert.ok((await serverAsset(id)).updatedAt >= before);
    await expectStale(page, files, genRequests, '版だけ違う');
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('57. preview に token が無い（欠落）: 確かめられない表示として stale。書き出せない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await readyToExport(page);
    const files = countDownloads(page);
    await applyWithPreview(page, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      delete body.token;
      await route.fulfill({ response, json: body });
    });
    await expectStale(page, files, genRequests, 'token 欠落');
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('58. preview の token が、期待する版と違う（形式は正しい）: stale。書き出せない', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await readyToExport(page);
    const files = countDownloads(page);
    await applyWithPreview(page, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.token = '0'.repeat(64);
      await route.fulfill({ response, json: body });
    });
    await expectStale(page, files, genRequests, 'token 不一致');
    await checkLayout(page, '58 stale panel');
    if (process.env.FORM_SHOT_DIR) await page.screenshot({ path: `${process.env.FORM_SHOT_DIR}/stale-390.png` });
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

test('59. 通常の成功: preview の token が asset の version.token と一致し、表示と書き出しが従来どおり進む（stale にならない）', async () => {
  const { context, page, problems, genRequests } = await openApp();
  try {
    await readyToExport(page);
    const id = assetIdOf(genRequests);
    const tokens = [];
    await page.route(PREVIEW_URL, async (route) => {
      const response = await route.fetch();
      tokens.push((await response.json()).token);
      await route.fulfill({ response });
    });
    await addOrient(page, '+x');
    await page.waitForFunction(() => document.querySelectorAll('#ops-list li').length === 2);
    await ready(page);
    assert.deepEqual(tokens, [(await serverAsset(id)).version.token], '取り直した preview の版は、サーバーの版と同じ');
    assert.equal(await page.locator('#ops-export-retry').isVisible(), false);
    assert.deepEqual((await exportButtons(page)).map((b) => b.visible), [true, true]);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    assert.ok((await readDownload(download)).length > 84);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
