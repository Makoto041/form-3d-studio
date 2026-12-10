// 模擬の形の「大きさ・加工」パネル（Issue #21 の 21-A）の通し確認: iPhone 相当の画面で、入口 → 大きさ・向きの適用 → 取り消し → 設計に戻る。
// 既存の API（GET /api/gen/assets/:id と PUT .../operations）を呼ぶだけ。書き出し（model.stl|glb）・approval・image は一度も送らないことも確かめる。
// 鍵・外部通信なし（サーバーは一時ポート・メモリ上の DB）。Chromium による模擬で、実機 Safari の確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';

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
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/gen/')) genRequests.push({ method: request.method(), pathname, body: request.postData() });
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
const puts = (genRequests) => genRequests.filter((r) => r.method === 'PUT');
const gets = (genRequests) => genRequests.filter((r) => r.method === 'GET' && /^\/api\/gen\/assets\/[0-9a-f-]{36}$/.test(r.pathname));
const design = (page) => page.evaluate(() => ({ state: window.__form.state(), draft: localStorage.getItem('form-studio-draft-v2'), keys: Object.keys(localStorage).sort() }));
const json = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const opsState = (page) => page.locator('#mesh-ops').getAttribute('data-state');
const ready = (page) => page.waitForSelector('#mesh-ops[data-state=ready]');
const serverAsset = async (id) => (await (await fetch(`${server.url}/api/gen/assets/${id}`)).json()).asset;
const DIMS = /^[\d.]+ × [\d.]+ × [\d.]+ mm$/;

async function openPanel(page) {
  await page.locator('#gen-ops').tap();
  await ready(page);
}

async function addScale(page, to, axis = 'longest') {
  await page.locator('#ops-axis').selectOption(axis);
  await page.locator('#ops-to').fill(String(to));
  await page.locator('#ops-add-scale').tap();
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

test('1. 入口とパネル（大きさ未指定）: 塗りのボタンは 1 つのまま、会話の領域だけを覆いステージは見える。足せるのは大きさと向きだけ', async () => {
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
    assert.equal(await page.locator('#mesh-ops .badge.mock').innerText(), '模擬');
    // 内容: 状態 → 一覧 → 取り消し → 足す → 問題・注意 → 未検証 → 保証しない
    assert.equal(await page.locator('#ops-size').innerText(), '大きさ未指定（単位なし）');
    assert.equal(await page.locator('#gen-dims-text').innerText(), '大きさ未指定（単位なし）');
    assert.equal(await page.locator('#ops-list li').count(), 0);
    assert.equal(await page.locator('#ops-empty').isVisible(), true);
    assert.equal(await page.locator('#ops-undo-box').isVisible(), false, '操作が無ければ、取り消しの欄ごと隠す');
    assert.equal(await page.locator('#ops-empty').innerText(), '操作はありません（元の形のままです）。');
    assert.equal(await page.locator('#ops-save').innerText(), 'この形は保存・書き出しできません', '未指定でも書き出しの文は同じ');
    assert.equal(await page.locator('#ops-unverified li').count(), 0, '未検証は 1 行にまとめる');
    assert.match(await page.locator('#ops-unverified').innerText(), /^未検証: .+/);
    assert.equal(await page.locator('#ops-status [aria-live], #ops-status[aria-live]').count(), 1, '読み上げる領域は結果の文だけ');
    assert.equal(await page.locator('#ops-status').getAttribute('aria-live'), null);
    assert.equal(await page.locator('#ops-result').getAttribute('role'), 'status');
    assert.deepEqual(await page.locator('#ops-up option').allInnerTexts(), ['+z（いまの向きのまま）', '-z', '+x', '-x', '+y', '-y']);
    assert.deepEqual(await page.locator('#ops-axis option').allInnerTexts(), ['長辺', '幅（x）', '奥行き（y）', '高さ（z）']);
    assert.deepEqual(await page.locator('#ops-up option').evaluateAll((els) => els.map((el) => el.value)), ['+z', '-z', '+x', '-x', '+y', '-y']);
    const text = await page.locator('#mesh-ops').innerText();
    for (const absent of ['修復', '平坦化', '穴あけ', '伸縮', 'repair', 'flatten', 'drill', 'stretch']) assert.ok(!text.includes(absent), `${absent} は出さない`);
    const order = await page.evaluate(() => ['ops-status', 'ops-add-box', 'ops-list-box', 'ops-issues-box', 'ops-unverified-box'].map((id) => document.getElementById(id).getBoundingClientRect().top));
    assert.deepEqual(order, [...order].sort((a, b) => a - b), '未指定のときは、状態の行のすぐ下に「操作を足す」。そのあとに一覧・問題・未検証');
    assert.equal(await page.locator('#ops-issues li .badge.solid').first().innerText(), '問題', '問題は札と文字で区別する');
    assert.match(await page.locator('#ops-issues li').first().innerText(), /大きさ（mm）がまだ決まっていません/);
        assert.match(text, /検査は印刷できることを保証しません。/);
    assert.match(text, /作品には保存されません。再読み込みすると、この形と加工の内容は開けなくなります。/);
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
    assert.equal(await page.locator('#gen-dock-status').innerText(), 'この形は保存・書き出しできません · 大きさ未指定');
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
    assert.equal(await page.locator('#ops-save').innerText(), 'この形は保存・書き出しできません', '100 mm のパネルにも、書き出せない旨が 1 行見える');
    assert.equal(await page.locator('#ops-save').isVisible(), true);
    assert.equal(puts(genRequests).length, 1);
    assert.deepEqual(JSON.parse(puts(genRequests)[0].body), { operations: [{ op: 'scale', axis: 'longest', to: 100 }] }, '送るのは operations だけ');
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
    assert.equal(await page.locator('#gen-dock-status').innerText(), 'この形は保存・書き出しできません');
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
    await page.locator('#ops-up').selectOption('+x');
    await page.locator('#ops-add-orient').tap();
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

test('3. 500mm: 成功するが、造形範囲の超過は「問題」の行に出る。書き出しの文は 100mm と同じ（保存・書き出しできません）', async () => {
  const { context, page, problems } = await openApp();
  try {
    await enterResult(page);
    await openPanel(page);
    await addScale(page, 500);
    await page.waitForFunction(() => document.querySelector('#ops-list li') !== null);
    await ready(page);
    assert.match(await page.locator('#ops-size').innerText(), DIMS);
    assert.equal(await page.locator('#ops-save').innerText(), 'この形は保存・書き出しできません');
    assert.doesNotMatch(await page.locator('#ops-status').innerText(), /書き出せません（|書き出し不可|この画面からは書き出しません/);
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
    await page.locator('#ops-up').selectOption('-z');
    await page.locator('#ops-add-orient').tap();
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
    await page.locator('#ops-add-orient').click({ force: true });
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
    await page.waitForFunction(() => document.getElementById('ops-status').innerText.includes('適用されていませんでした'));
    await ready(page);
    assert.equal(gets(genRequests).length, getsBefore + 1, '通信が切れた後に GET して確かめた');
    assert.match(await page.locator('#ops-status').innerText(), /大きさは適用されていませんでした。もう一度試せます。/);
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
    await page.locator('#ops-up').selectOption('+y');
    await page.locator('#ops-add-orient').tap();
    await page.waitForSelector('#mesh-ops[data-state=checking]');
    await page.waitForSelector('#ops-retry:not([hidden])');
    assert.match(await page.locator('#ops-status').innerText(), /実際の状態を確かめられませんでした。/);
    assert.equal(await page.locator('#ops-add-orient').getAttribute('aria-disabled'), 'true', '確かめるまで操作を受け付けない');
    assert.equal(await page.locator('#ops-list li').count(), 1, '一覧は最後に確かめたままで、勝手に増やさない');
    await page.unroute('**/api/gen/assets/*');
    await page.unroute('**/api/gen/assets/*/operations');
    await page.locator('#ops-retry').tap();
    await ready(page);
    assert.match(await page.locator('#ops-status').innerText(), /適用されていませんでした/);
    assert.equal(await page.locator('#ops-add-orient').getAttribute('aria-disabled'), null);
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
    await page.locator('#ops-up').selectOption('+x');
    await page.locator('#ops-add-orient').tap();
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
    assert.equal(await page.locator('#gen-dock-status').innerText(), 'この形は保存・書き出しできません · 大きさ未指定');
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
    const put = await fetch(`${server.url}/api/gen/assets/${id}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [{ op: 'scale', axis: 'longest', to: 60 }] }) });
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
      await page.locator('#ops-up').selectOption('+z');
      await page.locator('#ops-add-orient').tap();
      assert.match(await page.locator('#ops-orient-error').innerText(), /変わらない操作は足しません/);
      assert.deepEqual(await visibleInPanel(page, '#ops-orient-error'), { top: true, bottom: true, viewport: true }, `${label} 向き`);
      assert.equal(puts(genRequests).length, 0, '何も変えない操作は送らない');
      assert.equal(await page.locator('#ops-list li').count(), 0);
      await page.locator('#ops-up').selectOption('-z');
      assert.equal(await page.locator('#ops-orient-error').isVisible(), false);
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
    await page.locator('#ops-up').selectOption('+x');
    await page.locator('#ops-add-orient').tap();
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
    await page.waitForFunction(() => /保存されましたが/.test(document.getElementById('ops-status').innerText));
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
    assert.equal(await page.locator('#gen-dock-status').innerText(), 'この形は保存・書き出しできません · 大きさ未指定');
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

test('17. 適用が「開けません」で終わっても、「完了」をタップして閉じられる（PUT が 404 / 500）', async () => {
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
