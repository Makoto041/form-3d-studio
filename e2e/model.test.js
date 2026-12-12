// 新しい設計モデル（version 2）の通し確認: iPhone 相当の画面で
// 指示 → モック生成 → 実メッシュ回転 → 修正 → 詳細で編集 → 保存 → STL / 3MF 出力、サンプル作品、参考画像、
// 形状カーネルを読み込めない場合。鍵・外部通信・自宅サーバーなしで動く。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';
import { read3mf } from '../test/zip.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { SAMPLES } from '../shared/model/samples.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
// iPhone 14 の画面サイズ・タッチ・UA を Chromium で再現する（実機 Safari の代わりではない）。
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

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

async function openApp(context, { kernel = 'ready', url = server.url } = {}) {
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  await page.goto(url);
  await page.waitForFunction((want) => window.__form?.state().online === true && window.__form.state().kernel === want, kernel);
  return { page, problems };
}

const formState = (page) => page.evaluate(() => window.__form.state());
const probe = (page) => page.evaluate(() => window.__form.probe());
const body = (state) => state.spec.parts.find((part) => part.id === 'body');

async function say(page, text) {
  const count = await page.locator('.msg.assistant').count();
  await page.fill('#prompt', text);
  await page.click('#send');
  await page.waitForFunction((n) => document.querySelectorAll('.msg.assistant').length > n && !window.__form.state().busy, count);
  return page.locator('.msg.assistant').last().evaluate((el) => el.textContent);
}

/** 実測つきの検証（別スレッド）が、いまの設計に対して終わるのを待つ。 */
async function quality(page) {
  await page.waitForFunction(() => window.__form.state().quality !== null, null, { timeout: 30000 });
  return (await formState(page)).quality;
}

async function touchDrag(page, from, to) {
  const cdp = await page.context().newCDPSession(page);
  const point = (p) => [{ x: p.x, y: p.y, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(from) });
  for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point({ x: from.x + (to.x - from.x) * i / 8, y: from.y + (to.y - from.y) * i / 8 }) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

async function settle(page) {
  await page.waitForFunction(() => new Promise((resolve) => {
    const height = () => document.getElementById('view').getBoundingClientRect().height;
    const first = height();
    setTimeout(() => resolve(height() === first), 120);
  }));
}
const openDetails = async (page, tab) => {
  if ((await formState(page)).mode !== 'details') { await page.locator('#open-details').tap(); await settle(page); }
  await page.locator(`#tab-${tab}`).tap();
};
const closeDetails = async (page) => { await page.locator('#close-details').tap(); await settle(page); };
/** 折りたたまれた項目のまとまりを開く（すでに開いていれば何もしない）。 */
const openGroup = async (page, id) => {
  if (!(await page.locator(`#group-${id}`).evaluate((el) => el.open))) await page.locator(`#group-${id} summary`).tap();
};
/** スライダーを値まで動かして離す（input → change）。 */
const slide = async (page, id, value) => {
  await page.locator(`#p-${id}`).fill(String(value));
  await page.locator(`#p-${id}`).dispatchEvent('change');
};

async function saveFromSheet(page, versions) {
  await page.locator('#open-output').tap();
  await page.locator('#save').tap();
  await page.waitForFunction((n) => window.__form.state().versions === n && !window.__form.state().dirty, versions);
  const status = await page.locator('#output-status').innerText();
  await page.locator('#close-output').tap();
  return status;
}

async function exportFromSheet(page, kind) {
  await quality(page); // 検証が終わるまで、書き出しは押せない
  await page.locator('#open-output').tap();
  await page.waitForFunction((id) => !document.getElementById(id).disabled, `export-${kind}`);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator(`#export-${kind}`).tap()]);
  const data = await fs.readFile(await download.path());
  // 書き出したあともシートは開いたまま、結果（ファイル名・寸法・どの版か）を示す。次の操作のために閉じる
  await page.waitForFunction((id) => !document.getElementById('output-result').hidden && document.getElementById(id).getAttribute('aria-busy') !== 'true', `export-${kind}`);
  await page.locator('#close-output').tap();
  await page.waitForFunction(() => !document.getElementById('output').open);
  return { download, data };
}

function stlExtent(stl) {
  const triangles = stl.readUInt32LE(80);
  assert.equal(stl.length, 84 + 50 * triangles);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < triangles; i++) {
    for (let k = 0; k < 9; k++) {
      const value = stl.readFloatLE(84 + i * 50 + 12 + k * 4);
      if (value < min[k % 3]) min[k % 3] = value;
      if (value > max[k % 3]) max[k % 3] = value;
    }
  }
  return { triangles, min, size: max.map((value, k) => value - min[k]) };
}

// 画面の横幅からはみ出している要素。列の中だけで横に流す選択肢（.choices の中身）は、列自体が収まっていればはみ出しではない。
const overflowing = (page) => page.evaluate(() => {
  const width = document.documentElement.clientWidth;
  return [...document.querySelectorAll('body *')]
    .filter((el) => !el.parentElement.classList.contains('choices'))
    .filter((el) => el.getClientRects().length && (el.getBoundingClientRect().right > width + 0.5 || el.getBoundingClientRect().left < -0.5))
    .map((el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${el.className}`);
});

test('iPhone 相当（新しい設計モデル）: 指示 → 生成 → 回転 → 修正 → 詳細で編集 → 保存 → STL / 3MF 出力 → 再読み込み後も復元', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context);

    // 1. 自然言語から、テンプレートの寸法違いではない形を作る
    const first = await say(page, '陶器のような高級感のある6号鉢カバーを作って。');
    assert.match(first, /前提: 6 号鉢を直径約 180mm とみなし/);
    let state = await formState(page);
    assert.equal(state.spec.version, 2);
    assert.ok(body(state).profile.length >= 3);
    assert.equal(await page.locator('#subtitle').innerText(), '鉢カバー • PLA ストーン');
    assert.equal(await page.locator('#spec-line').innerText(), 'Ø 203 × H 171 mm'); // 実測。幅 203mm（最も太い位置）と一致する
    assert.deepEqual([body(state).form.width, body(state).form.height], [203, 171]);
    const drawn = await probe(page);
    assert.ok(drawn.coverage > 0.15 && drawn.triangles > 5000, `実メッシュが描かれている: ${JSON.stringify({ coverage: drawn.coverage, triangles: drawn.triangles })}`);

    // 2. 実メッシュを指で回す
    const box = await page.locator('#view').boundingBox();
    await touchDrag(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, { x: box.x + box.width / 2 + 90, y: box.y + box.height / 2 + 20 });
    assert.notEqual((await probe(page)).checksum, drawn.checksum);

    // 3. 修正: 指示で触れた項目だけが変わる
    const before = body(state);
    await say(page, '上部を少し絞って、下部を膨らませて。');
    state = await formState(page);
    assert.notDeepEqual(body(state).profile, before.profile);
    // 胴を膨らませたぶん、最も太い位置の寸法（幅・奥行き）が増える。それ以外の値は変わらない
    assert.deepEqual([body(state).form.width, body(state).form.depth], [221, 221]);
    assert.deepEqual({ ...body(state), profile: null, form: { ...body(state).form, width: 0, depth: 0 } }, { ...before, profile: null, form: { ...before.form, width: 0, depth: 0 } });
    assert.equal(await page.locator('#spec-line').innerText(), 'Ø 221 × H 171 mm');
    assert.equal(await page.locator('#note-action').innerText(), '元に戻す');
    const ribs = await say(page, '縦のリブを滑らかな曲線にして。');
    assert.match(ribs, /模様 なし → リブ/);
    assert.equal(body(await formState(page)).surface.kind, 'ribs');
    await say(page, '受け皿と本体を別部品にして。');
    state = await formState(page);
    assert.deepEqual(state.spec.parts.map((part) => part.role), ['body', 'saucer']);
    assert.equal(await page.locator('#subtitle').innerText(), '鉢と受け皿 • PLA ストーン');
    // 未対応の要求は、反映したふりをしない
    const refused = await say(page, '蓋をつけて名前を刻印して');
    assert.match(refused, /未対応のため反映していません/);
    assert.deepEqual((await formState(page)).spec, state.spec);

    // 4. 詳細: よく使う項目だけが見え、残りは折りたたまれている。既定の画面は増えていない
    await openDetails(page, 'dims');
    assert.equal(await page.locator('#type-row').isVisible(), false);
    assert.deepEqual(await page.locator('#model-controls .control:visible').evaluateAll((els) => els.map((el) => el.firstChild.textContent)), ['幅', '奥行き', '高さ']);
    assert.deepEqual(await page.locator('#model-controls .group summary span:first-child').allInnerTexts(), ['輪郭', '模様の細部', '断面', '厚みと底', '加工']);
    assert.equal(await page.locator('#c-body-surface-kind [aria-pressed=true]').innerText(), 'リブ');
    await slide(page, 'body-form-height', 150);
    assert.equal(body(await formState(page)).form.height, 150);
    assert.equal(await page.locator('#o-body-form-height').innerText(), '150mm');
    // 成立しない値は適用せず、理由を示して有効な値へ戻す
    await openGroup(page, 'wall');
    const chamfer = body(await formState(page)).form.chamfer;
    await page.locator('#p-body-form-chamfer').evaluate((el) => { el.value = '8'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.waitForSelector('#dims-error:not([hidden])');
    assert.match(await page.locator('#dims-error').innerText(), /面取り.*この値は適用していません/);
    assert.equal(body(await formState(page)).form.chamfer, chamfer);
    await page.locator('#p-body-form-chamfer').dispatchEvent('change');
    assert.equal(Number(await page.locator('#p-body-form-chamfer').inputValue()), chamfer);
    // 加工の追加（排水穴）と、部品の切り替え
    await openGroup(page, 'features');
    assert.match(await page.locator('#group-features').innerText(), /蓋・ねじ・文字の刻印.*未対応/);
    await page.locator('#feature-drain').tap();
    await page.waitForFunction(() => Boolean(window.__form.state().spec.parts[0].features.drain));
    assert.equal(await page.locator('#feature-drain').getAttribute('aria-checked'), 'true');
    assert.equal(await page.locator('#group-features').evaluate((el) => el.open), true, '作り直しても開いたまま');
    await page.locator('#part-switch [data-value=saucer]').tap();
    assert.deepEqual(await page.locator('#model-controls .control:visible').evaluateAll((els) => els.map((el) => el.firstChild.textContent)), ['高さ', 'すき間', '肉厚', '底厚']);
    await slide(page, 'saucer-fit-clearance', 2);
    assert.equal((await formState(page)).spec.parts[1].fit.clearance, 2);
    assert.deepEqual(await overflowing(page), []);

    // 5. 検証: 実測・推定・検査していない項目を区別して出す
    assert.ok(['ok', 'warn'].includes(await quality(page)));
    await openDetails(page, 'quality');
    await page.waitForSelector('#verdict');
    const report = await page.locator('#quality').innerText();
    assert.match(report, /最小肉厚（実測・標本）/);
    assert.match(report, /本体と受け皿のすき間\s*実測[\s\S]*指定 2mm/);
    assert.match(report, /接地と安定\s*推定/);
    assert.match(report, /検査していない項目[\s\S]*水密性[\s\S]*嵌合の実寸/);
    assert.match(report, /保証しません/);
    await closeDetails(page);

    // 6. 保存 → STL / 3MF 出力（いま表示している設計から作られる）
    await page.locator('#work-name').tap();
    await page.locator('#rename-input').fill('Pot set 01');
    await page.locator('#rename-form button[type=submit]').tap();
    assert.match(await saveFromSheet(page, 1), /v1 として保存しました/);
    state = await formState(page);
    const stl = await exportFromSheet(page, 'stl');
    assert.equal(stl.download.suggestedFilename(), 'Pot set 01-v1.stl');
    const extent = stlExtent(stl.data);
    assert.ok(Math.abs(extent.size[2] - 150) < 1e-3, `STL の高さ ${extent.size[2]}（部品は積まずに並べる）`);
    assert.ok(Math.abs(extent.min[2]) < 1e-6, '底が z = 0');
    const threemf = await exportFromSheet(page, '3mf');
    assert.equal(threemf.download.suggestedFilename(), 'Pot set 01-v1.3mf');
    const { objects, xml } = read3mf(threemf.data);
    assert.match(xml, /unit="millimeter"/);
    assert.deepEqual(objects.map((object) => object.name), ['本体', '受け皿']);
    const meshes = objects.map((object) => inspectMesh(object.mesh));
    assert.ok(meshes.every((mesh) => mesh.valid));
    assert.equal(meshes[0].triangles + meshes[1].triangles, extent.triangles, 'STL と 3MF は同じメッシュ');
    assert.ok(Math.abs(meshes[0].dimensions[2] - 150) < 0.01);
    const glb = (await exportFromSheet(page, 'glb')).data;
    assert.equal(glb.readUInt32LE(0), 0x46546c67);

    // 7. 再読み込み後も、同じ作品・同じ設計に戻る
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true && window.__form.state().kernel === 'ready' && window.__form.state().versions === 1);
    const restored = await formState(page);
    assert.deepEqual(restored.spec, state.spec);
    assert.equal(restored.workId, state.workId);
    assert.equal(restored.dirty, false);
    assert.ok((await probe(page)).coverage > 0.15);
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work');
    assert.match(await page.locator('.work').first().innerText(), /編集中[\s\S]*Pot set 01[\s\S]*鉢と受け皿 ・ 最新 v1/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('サンプル 6 作品: コレクションから開け、実メッシュが描かれ、実測つきの検証が出て、書き出せる', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context);
    const seen = new Set();
    for (const sample of SAMPLES) {
      await page.locator('#open-collection').tap();
      assert.equal(await page.locator('#sample-list .sample').count(), 6);
      await page.locator(`[data-sample=${sample.id}]`).tap();
      await page.waitForFunction((name) => window.__form.state().spec.name === name, sample.model.name); // 開いただけでは「未保存の変更」にならず、確認を挟まない
      const state = await formState(page);
      assert.deepEqual(state.spec, sample.model);
      assert.equal(state.workId, null);
      assert.equal(await page.locator('#work-name').innerText(), sample.title);
      const level = await quality(page);
      assert.ok(['ok', 'warn'].includes(level), `${sample.id}: 検証 ${level}`);
      const drawn = await probe(page);
      assert.ok(drawn.coverage > 0.05 && drawn.triangles > 1000, `${sample.id}: ${JSON.stringify({ coverage: drawn.coverage, triangles: drawn.triangles })}`);
      seen.add(drawn.checksum);
      await page.locator('#open-output').tap();
      assert.deepEqual(await page.locator('#export-stl, #export-3mf, #export-glb').evaluateAll((els) => els.map((el) => el.disabled)), [false, false, false], sample.id);
      await page.locator('#close-output').tap();
    }
    assert.equal(seen.size, SAMPLES.length, 'どの作品も違う絵になる');

    // 最後に開いている Duo を書き出す: 2 部品が 256mm 角のプレートに収まる並びで出る
    const stl = stlExtent((await exportFromSheet(page, 'stl')).data);
    assert.ok(stl.size[0] <= 256 && stl.size[1] <= 256 && Math.abs(stl.size[2] - 138) < 0.01, `Duo の STL ${stl.size}`);

    // 仕切りと切り欠きのある形（カーネルの加工）: 寸法どおりに書き出せる
    await page.locator('#open-collection').tap();
    await page.locator('[data-sample=modular]').tap();
    await page.waitForFunction(() => window.__form.state().spec.name === 'Modular');
    const modular = stlExtent((await exportFromSheet(page, 'stl')).data);
    // 曲面は多角形で近似するので、幅と奥行きは指定より最大 0.05mm 小さくなる（高さは正確）
    assert.ok(Math.abs(modular.size[0] - 224) < 0.05 && Math.abs(modular.size[1] - 112) < 0.05 && Math.abs(modular.size[2] - 58) < 1e-3, `Modular の STL ${modular.size}`);

    // 320px 幅でも、詳細シートの項目が横にはみ出さない
    await page.setViewportSize({ width: 320, height: 568 });
    await openDetails(page, 'dims');
    for (const id of ['profile', 'section', 'wall', 'features']) await openGroup(page, id);
    assert.deepEqual(await overflowing(page), []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'ページは横に動かない');
    // 収まらない選択肢は列の中で流れ、選んだ項目は見える位置に来る
    await page.locator('#c-body-surface-kind [data-value=diamond]').tap();
    await page.waitForFunction(() => window.__form.state().spec.parts[0].surface.kind === 'diamond');
    const shown = await page.locator('#c-body-surface-kind').evaluate((row) => {
      const pressed = row.querySelector('[aria-pressed=true]').getBoundingClientRect();
      const box = row.getBoundingClientRect();
      return { text: row.querySelector('[aria-pressed=true]').textContent, inside: pressed.left >= box.left - 0.5 && pressed.right <= box.right + 0.5, scrolls: row.scrollWidth > row.clientWidth };
    });
    assert.deepEqual(shown, { text: 'ダイヤ', inside: true, scrolls: true });
    const small = await page.locator('#model-controls button:visible, #model-controls summary:visible, #model-controls input:visible').evaluateAll((els) => els
      .map((el) => ({ id: el.id || el.textContent.slice(0, 12), height: el.getBoundingClientRect().height }))
      .filter((el) => el.height < 44));
    assert.deepEqual(small, [], '押せるものは 44px 以上');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('旧形式の作品: 表せない指示は同じ作品のまま変換して続け、別の種類への作り直しは新しい作品になる', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    await openDetails(page, 'dims');
    await page.locator('#type-switch [data-type=tray]').tap();
    await closeDetails(page);
    await saveFromSheet(page, 1);
    const saved = await formState(page);
    assert.deepEqual([saved.spec.version, saved.spec.type], [1, 'tray']);

    // 旧形式で表せる指示は、旧形式のまま
    await say(page, '高さを30mmに');
    assert.deepEqual([(await formState(page)).spec.version, (await formState(page)).spec.params.height], [1, 30]);

    const reply = await say(page, 'デスク用のトレーに仕切りを追加して。');
    assert.match(reply, /新しい造形エンジンの設計に変換しました（形は近似です/);
    let state = await formState(page);
    assert.equal(state.spec.version, 2);
    assert.ok(state.spec.parts[0].features.dividers);
    assert.equal(state.workId, saved.workId, '同じ作品のまま続ける');
    assert.equal(await page.locator('#subtitle').innerText(), 'デスク収納 • PLA ストーン');
    await saveFromSheet(page, 2);
    await openDetails(page, 'history');
    assert.equal(await page.locator('.version').count(), 2);
    assert.match(await page.locator('.version').last().innerText(), /v1[\s\S]*トレー/);
    // 変換前の版へ戻せる（旧形式の操作に戻る）
    await page.locator('.version').last().getByRole('button', { name: 'この版に戻す' }).tap();
    state = await formState(page);
    assert.deepEqual([state.spec.version, state.spec.type, state.workId], [1, 'tray', saved.workId]);
    await openDetails(page, 'dims');
    assert.equal(await page.locator('#type-row').isVisible(), true);
    assert.equal(await page.locator('#model-controls').isVisible(), false);
    await closeDetails(page);
    await saveFromSheet(page, 3);

    // 別の種類への作り直しは、保存済みの作品を上書きせず、新しい作品として始める
    await say(page, '左右非対称の有機的な花瓶にして。');
    state = await formState(page);
    assert.equal(state.workId, null);
    assert.ok(state.spec.parts[0].form.organic > 0);
    assert.match(await page.locator('#messages').evaluate((el) => el.textContent), /新しい作品として始めました（元の「Tray」は保存済みのままです）/);
    const kept = await page.evaluate(async (id) => (await (await fetch(`/api/works/${id}`)).json()).work.versions.length, saved.workId);
    assert.equal(kept, 3);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('参考画像: 端末内で縮小して添え、モックは解析していないことを明示する。送った画像は 1 回かぎりで外れる', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    const sent = [];
    page.on('request', (request) => { if (request.url().endsWith('/api/generate')) sent.push(request.postDataJSON()); });

    assert.equal(await page.locator('#attach').getAttribute('aria-label'), '参考画像を添付');
    await page.setInputFiles('#attach-input', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') });
    await page.waitForSelector('.toast.error:not([hidden])');
    assert.equal((await formState(page)).attached, false);

    await page.setInputFiles('#attach-input', { name: 'reference.png', mimeType: 'image/png', buffer: PNG });
    await page.waitForFunction(() => window.__form.state().attached);
    assert.equal(await page.locator('#attach').getAttribute('aria-label'), '参考画像を外す');
    assert.match(await page.locator('#toast').innerText(), /モック応答のため、画像は解析されません/);
    // もう一度押すと外れる
    await page.locator('#attach').tap();
    assert.equal((await formState(page)).attached, false);

    await page.setInputFiles('#attach-input', { name: 'reference.png', mimeType: 'image/png', buffer: PNG });
    await page.waitForFunction(() => window.__form.state().attached);
    const reply = await say(page, 'この写真のような花瓶にして');
    assert.match(reply, /モック応答では画像を解析していません/);
    assert.ok(!/画像から読み取った特徴/.test(reply), '解析していない画像の「特徴」を出さない');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].image.mediaType, 'image/jpeg'); // 端末内で JPEG に変換して送る
    assert.match(sent[0].image.data, /^\/9j\//);
    assert.equal((await formState(page)).attached, false, '送った画像は次の指示には付かない');
    assert.equal(await page.locator('.msg.user .msg-thumb').count(), 1);
    assert.equal((await formState(page)).spec.version, 2);

    await say(page, '高さを 180mm に');
    assert.equal(sent.length, 2);
    assert.equal(sent[1].image, undefined);
    // 下書きには画像を残さない
    // 下書きは少し遅れて書かれる。最後の指示まで入った下書きを待ってから確かめる（書かれる前に読むと null になる）
    const draft = await (await page.waitForFunction(() => {
      const text = localStorage.getItem('form-studio-draft-v2');
      return text && text.includes('高さを 180mm に') ? text : null;
    })).jsonValue();
    assert.ok(!draft.includes('/9j/'));
    assert.deepEqual(problems.filter((line) => !/text\/plain|画像/.test(line)), []);
  } finally { await context.close(); }
});

test('形状カーネルを読み込めない場合: 加工のない形は表示・編集でき、加工のある形は理由を示して書き出さない', async () => {
  const context = await browser.newContext({ ...iphone, serviceWorkers: 'block' });
  try {
    await context.route('**/manifold.wasm', (route) => route.abort());
    const { page } = await openApp(context, { kernel: 'failed' });
    // 旧形式の作品は、これまでどおり表示・検証・書き出しができる
    assert.ok((await probe(page)).coverage > 0.15);
    assert.equal(await quality(page), 'ok');
    // 加工のない新しい形は表示できる
    await page.locator('#open-collection').tap();
    await page.locator('[data-sample=spiral]').tap();
    await page.waitForFunction(() => window.__form.state().spec.name === 'Spiral');
    assert.ok((await probe(page)).coverage > 0.15);
    assert.equal(await page.locator('#stage-note').isVisible(), false);
    // ただし実測（肉厚など）ができないので、検証していない形は書き出さない
    await page.locator('#open-output').tap();
    await page.waitForFunction(() => /読み込めませんでした|書き出せません/.test(document.getElementById('output-quality').textContent));
    assert.deepEqual(await page.locator('#export-stl, #export-3mf, #export-glb').evaluateAll((els) => els.map((el) => el.disabled)), [true, true, true]);
    await page.locator('#close-output').tap();
    // 穴や仕切りのある形は、作れない理由をキャンバスに出す（古い形を黙って見せ続けない）
    await page.locator('#open-collection').tap();
    await page.locator('[data-sample=modular]').tap();
    await page.waitForFunction(() => window.__form.state().spec.name === 'Modular');
    assert.match(await page.locator('#stage-note').innerText(), /形状カーネル.*読み込めませんでした/);
    assert.equal(await page.locator('#view').evaluate((el) => el.classList.contains('stale')), true);
  } finally { await context.close(); }
});

test('検証はプリンター設定ごとにやり直す: 設定が届く前に頼んだ結果を、届いたあとの表示に使い回さない', async () => {
  // 造形範囲の小さいプリンターを設定したサーバー。Duo（外寸 152mm）は収まらない。
  const small = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:', FORM_PRINTER_BUILD_MM: '120,120,120' }, { log: () => {} });
  // 通信を横取りして順序を固定するので、Service Worker は使わない
  const context = await browser.newContext({ ...iphone, serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await page.goto(small.url);
    await page.waitForFunction(() => window.__form?.state().online === true && window.__form.state().kernel === 'ready');
    await page.locator('#open-collection').tap();
    await page.locator('[data-sample=duo]').tap();
    await page.waitForFunction(() => window.__form.state().spec.name === 'Duo');
    assert.equal(await quality(page), 'error', '設定が届いたあとに開いた作品は、その設定で検証される');
    await say(page, '高さを 130mm に'); // 下書きとして端末に残す

    // 再読み込み後、サーバーの設定が届く前（既定の 256mm 角）に検証が頼まれるよう、設定の応答を止めておく。
    // 検証用の Worker が作られた（= 既定の設定で頼んだ）あとで応答を通し、古い設定での「問題なし」が表示に残らないことを確かめる。
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route('**/api/health', async (route) => { await held; await route.continue(); });
    const requested = page.waitForEvent('worker');
    await page.reload();
    await requested;
    assert.notEqual((await formState(page)).online, true, '設定はまだ届いていない');
    release();
    await page.waitForFunction(() => window.__form?.state().online === true && window.__form.state().spec.name === 'Duo');
    assert.equal(body(await formState(page)).form.height, 130);
    assert.equal(await quality(page), 'error');
    await page.locator('#open-output').tap();
    assert.deepEqual(await page.locator('#export-stl, #export-3mf, #export-glb').evaluateAll((els) => els.map((el) => el.disabled)), [true, true, true]);
  } finally {
    await context.close();
    await small.close();
  }
});

// 回帰（2608130）: 3MF の圧縮を待つ間に別の作品を開いても、書き出す作品の版番号とメモを取り違えない。
test('書き出しを待つ間に別の作品を開いても、書き出した作品の名前と版でファイルを渡し、別の作品の画面にメモを出さない', async () => {
  // 作品一覧の中身を確定させるため、この試験だけ別のサーバー（空の DB）を使う。
  const own = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:' }, { log: () => {} });
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    // 圧縮の結果を、試験が解放するまで返さない（解放前は __compression.waiting が増えるだけ）。
    await context.addInitScript(() => {
      const Real = window.CompressionStream;
      const control = { armed: false, waiting: 0, release: null, gate: null };
      window.__compression = control;
      window.CompressionStream = class {
        constructor(format) {
          const real = new Real(format);
          const hold = async () => { if (!control.armed) return; control.waiting += 1; await control.gate; };
          this.writable = real.writable;
          this.readable = real.readable.pipeThrough(new TransformStream({
            async transform(chunk, out) { await hold(); out.enqueue(chunk); },
          }));
        }
      };
      control.arm = () => { control.armed = true; control.gate = new Promise((resolve) => { control.release = resolve; }); };
    });
    const { page, problems } = await openApp(context, { url: own.url });
    const downloads = [];
    page.on('download', (download) => downloads.push(download));

    // 作品 A（v1 だけ）と作品 B（v2 まで）を保存する。最新の版番号が違うので、取り違えるとファイル名で分かる。
    await say(page, '陶器のような高級感のある6号鉢カバーを作って。');
    await page.locator('#work-name').tap();
    await page.locator('#rename-input').fill('Alpha');
    await page.locator('#rename-form button[type=submit]').tap();
    assert.match(await saveFromSheet(page, 1), /Alpha」を v1 として保存しました/);
    const idA = (await formState(page)).workId;
    const heightA = body(await formState(page)).form.height;
    await page.locator('#open-menu').tap();
    await page.locator('#menu-new').tap();
    await page.waitForFunction(() => window.__form.state().workId === null);
    await say(page, '高さを120mmに');
    await page.locator('#work-name').tap();
    await page.locator('#rename-input').fill('Bravo');
    await page.locator('#rename-form button[type=submit]').tap();
    await saveFromSheet(page, 1);
    await say(page, '高さを130mmに');
    assert.match(await saveFromSheet(page, 2), /Bravo」を v2 として保存しました/);
    const idB = (await formState(page)).workId;
    assert.notEqual(idA, idB);

    // A を開き、検証が終わってから 3MF の書き出しを始める（圧縮が止まる）。
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work.current');
    await page.locator('.work:not(.current) .open').first().tap();
    await page.waitForFunction((id) => window.__form.state().workId === id, idA);
    await quality(page);
    await page.evaluate(() => window.__compression.arm());
    await page.locator('#open-output').tap();
    await page.waitForFunction(() => !document.getElementById('export-3mf').disabled);
    await page.locator('#export-3mf').tap();
    await page.waitForFunction(() => window.__compression.waiting > 0); // 圧縮の途中で止まっている
    assert.equal(await page.locator('#export-3mf').getAttribute('aria-busy'), 'true');
    assert.equal(downloads.length, 0, '差し替えが効いている間は、ダウンロードは始まらない');

    // 待つ間にシートを閉じて、別の作品 B を開ける（書き出し中でも作品の切り替えは止められない）。
    await page.locator('#close-output').tap();
    await page.waitForFunction(() => !document.getElementById('output').open);
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work.current');
    await page.locator('.work:not(.current) .open').first().tap();
    await page.waitForFunction((id) => window.__form.state().workId === id, idB);
    await page.locator('#open-output').tap();
    assert.match(await page.locator('#output-target').innerText(), /Bravo[\s\S]*v2（保存済み）/);
    assert.equal(downloads.length, 0);

    // 解放する。渡るファイルは A の名前と A の版。B の画面には A の書き出し結果を出さない。
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.evaluate(() => window.__compression.release()),
    ]);
    assert.equal(download.suggestedFilename(), 'Alpha-v1.3mf');
    const { objects } = read3mf(await fs.readFile(await download.path()));
    const zs = objects.flatMap((object) => object.mesh.v.map((vertex) => vertex[2]));
    const depth = Math.max(...zs) - Math.min(...zs);
    assert.ok(Math.abs(depth - heightA) < 1e-3 && Math.abs(depth - 130) > 1, `A のメッシュ（高さ ${heightA}）が渡る: ${depth}`);
    await page.waitForFunction(() => document.getElementById('export-3mf').getAttribute('aria-busy') === 'false' && !document.getElementById('export-3mf').disabled);
    assert.equal(await page.locator('#output-result').isHidden(), true, `B の画面に A の結果が出ている: ${await page.locator('#output-result').innerText()}`);
    assert.match(await page.locator('#output-target').innerText(), /Bravo[\s\S]*v2（保存済み）/);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
    await own.close();
  }
});

// 回帰（2608130）: 画像つきの要求が予算で拒否されても、画像を外せば送信できる。生成 API の応答は page.route で差し替える（実 API は使わない）。
test('AI 停止: 画像つきの予算停止は画像を外せば送れる。画像なしの予算停止と日次上限は、画像を外しても止まったまま', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    let failure = null;
    const sent = [];
    await page.route('**/api/generate', (route) => {
      sent.push(route.request().postDataJSON());
      return failure
        ? route.fulfill({ status: failure.status, contentType: 'application/json', body: JSON.stringify({ error: { code: failure.code, message: failure.message } }) })
        : route.fallback();
    });
    // 日次上限は、サーバーの集計が上限に達しているときだけ「止まったまま」と判定される（入力欄に触れたときの確認）。
    let atDailyLimit = false;
    await page.route('**/api/health', async (route) => {
      const response = await route.fetch();
      const health = await response.json();
      if (atDailyLimit) health.budget.requestsToday = health.budget.dailyRequestLimit;
      return route.fulfill({ response, json: health });
    });
    const BUDGET = { status: 402, code: 'budget_exceeded', message: '今月の AI 予算の上限に達するため、AI 生成を停止しました。' };
    const DAILY = { status: 429, code: 'daily_limit', message: '本日の AI 呼び出し上限に達しました。' };
    const stopped = async () => ({
      send: await page.locator('#send').isDisabled(),
      placeholder: await page.locator('#prompt').getAttribute('placeholder'),
      header: /AI 停止中/.test(await page.locator('#ai-state').innerText()),
    });
    // 入力欄に触れると、サーバーに停止の解除を確かめにいく。その応答が処理されたあとの状態を見る。
    // 送れる状態に戻るはずの場面（open）では、時間ではなく、送信ボタンが有効になるのを待つ。
    const typeAfterRecheck = async (text, { open = false } = {}) => {
      await page.locator('#prompt').blur();
      await Promise.all([page.waitForResponse('**/api/health'), page.fill('#prompt', text)]);
      if (open) await page.waitForFunction(() => !document.querySelector('#send').disabled);
      else await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))));
    };
    const attach = async () => {
      await page.setInputFiles('#attach-input', { name: 'reference.png', mimeType: 'image/png', buffer: PNG });
      await page.waitForFunction(() => window.__form.state().attached);
    };
    const detach = async () => {
      await page.locator('#attach').tap();
      assert.equal((await formState(page)).attached, false);
    };
    const submit = async (text, fail) => {
      failure = fail;
      const count = sent.length;
      await page.fill('#prompt', text);
      await page.click('#send');
      await page.waitForFunction(() => !window.__form.state().busy);
      assert.equal(sent.length, count + 1, '要求はサーバー（の代わりの route）まで出ている');
    };
    const NORMAL = '形や寸法を伝える…';

    // ① 画像つきで送る → 予算で拒否 → 画像が付いている間は止まる
    await attach();
    await submit('高さを170mmに', BUDGET);
    await page.waitForSelector('#note.error');
    assert.ok(sent[0].image, '画像つきで送っている');
    assert.deepEqual(await stopped(), { send: true, placeholder: '今月の AI は停止中', header: true });
    assert.equal((await formState(page)).attached, true, '拒否された画像は付いたまま（送信は 1 回かぎりで消えない）');
    const heightBefore = (await formState(page)).spec.params?.height;

    // ② 画像を外す → 文を打つと送れる状態に戻る（状態の行の「AI 停止中」も消える）
    assert.match(await page.locator('#note.error').last().innerText(), /参考画像を外すと、文章だけの指示は送れる場合があります/, '回復の道を案内している');
    assert.doesNotMatch(await page.locator('#note.error').last().innerText(), /もう一度送っても結果は変わりません/);
    await detach();
    await typeAfterRecheck('高さを170mmに', { open: true });
    assert.deepEqual(await stopped(), { send: false, placeholder: NORMAL, header: false });

    // ③ 画像なしで送る（本来のモック応答）→ 形が更新され、停止は解除されたまま
    failure = null;
    const count = sent.length;
    await page.click('#send');
    await page.waitForFunction(() => window.__form.state().spec.params.height === 170 && !window.__form.state().busy);
    assert.equal(sent.length, count + 1);
    assert.equal(sent.at(-1).image, undefined, '画像なしで送っている');
    assert.notEqual(heightBefore, 170);
    await page.fill('#prompt', '高さを160mmに'); // 通ったので止まりの記録は消えている（確かめにいく必要もない）
    assert.deepEqual(await stopped(), { send: false, placeholder: NORMAL, header: false });
    await page.fill('#prompt', '');

    // ④-a 画像なしで予算の拒否 → 止まる。画像を添えても外しても、止まったまま
    await submit('高さを150mmに', BUDGET);
    await page.waitForSelector('#note.error');
    assert.equal(sent.at(-1).image, undefined);
    assert.match(await page.locator('#note.error').last().innerText(), /もう一度送っても結果は変わりません/, '画像なしの予算停止は、従来の案内のまま');
    assert.deepEqual(await stopped(), { send: true, placeholder: '今月の AI は停止中', header: true });
    await page.fill('#prompt', '高さを150mmに');
    await attach();
    assert.deepEqual(await stopped(), { send: true, placeholder: '今月の AI は停止中', header: true });
    await detach();
    await typeAfterRecheck('高さを150mmに');
    assert.deepEqual(await stopped(), { send: true, placeholder: '今月の AI は停止中', header: true });
    assert.equal((await formState(page)).spec.params.height, 170, '止まっている間は形を変えていない');

    // サーバーの予算が増えたことが確かめられたら、止まりは解ける（既存の復旧経路は変わらない）
    await page.route('**/api/health', async (route) => {
      const response = await route.fetch();
      const health = await response.json();
      health.budget.monthlyBudgetUsd += 10;
      return route.fulfill({ response, json: health });
    });
    await typeAfterRecheck('高さを150mmに', { open: true });
    assert.deepEqual(await stopped(), { send: false, placeholder: NORMAL, header: false });
    await page.unroute('**/api/health');
    await page.route('**/api/health', async (route) => {
      const response = await route.fetch();
      const health = await response.json();
      if (atDailyLimit) health.budget.requestsToday = health.budget.dailyRequestLimit;
      return route.fulfill({ response, json: health });
    });

    // ④-b 日次上限（429）で画像つきが拒否された場合は、画像を外しても止まったまま
    atDailyLimit = true;
    await page.fill('#prompt', '');
    await attach();
    await submit('高さを140mmに', DAILY);
    await page.waitForSelector('#note.error');
    assert.ok(sent.at(-1).image);
    assert.deepEqual(await stopped(), { send: true, placeholder: '今日の AI は停止中', header: true });
    await detach();
    await typeAfterRecheck('高さを140mmに');
    assert.deepEqual(await stopped(), { send: true, placeholder: '今日の AI は停止中', header: true });
    assert.equal((await formState(page)).spec.params.height, 170);
    assert.deepEqual(problems.filter((line) => !/40[29]|429|Failed to load resource/.test(line)), []);
  } finally { await context.close(); }
});
