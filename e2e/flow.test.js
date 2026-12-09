// 受入条件の通し確認: iPhone 相当の画面で 指示 → モック生成 → 実メッシュ回転 → 修正 → 保存 → STL 出力。
// 鍵・外部通信・自宅サーバーなしで動く（サーバーは一時ポート、DB はメモリ上）。
// 画面構成（DESIGN.md v2）の受入条件もここで確かめる。見た目の良し悪しは自動テストでは判定できない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
// iPhone 14 の画面サイズ・タッチ・UA を Chromium で再現する（実機 Safari の代わりではない）。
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

async function openApp(context, url = server.url) {
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  await page.goto(url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { page, problems };
}

const formState = (page) => page.evaluate(() => window.__form.state());
const probe = (page) => page.evaluate(() => window.__form.probe());

async function say(page, text) {
  const before = await page.locator('.msg.assistant').count();
  await page.fill('#prompt', text);
  await page.click('#send');
  await page.waitForFunction((n) => document.querySelectorAll('.msg.assistant').length > n && !window.__form.state().busy, before);
  // 会話の全文は「制作メモ」のシート内にある（閉じていても中身は読める）。
  return page.locator('.msg.assistant').last().evaluate((el) => el.textContent);
}

/** キャンバスに重ねた小さな英字（CSS で大文字にしている）の元の文字列。 */
const mark = (page, id) => page.locator(id).evaluate((el) => el.textContent);

/** 実際のタッチ入力（1 本指ドラッグ）を送る。 */
async function touchDrag(page, from, to) {
  const cdp = await page.context().newCDPSession(page);
  const point = (p) => [{ x: p.x, y: p.y, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(from) });
  for (let i = 1; i <= 8; i++) {
    const p = { x: from.x + (to.x - from.x) * i / 8, y: from.y + (to.y - from.y) * i / 8 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(p) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/** 2 本指のピンチ（指の間隔を from → to に変える）。 */
async function pinch(page, center, from, to) {
  const cdp = await page.context().newCDPSession(page);
  const points = (gap) => [{ x: center.x - gap / 2, y: center.y, id: 1 }, { x: center.x + gap / 2, y: center.y, id: 2 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(from) });
  for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(from + (to - from) * i / 6) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/** キャンバスの高さの変化（詳細の開閉・キーボード・メモの行数）が落ち着くのを待つ。 */
async function settle(page) {
  await page.waitForFunction(() => new Promise((resolve) => {
    const height = () => document.getElementById('view').getBoundingClientRect().height;
    const first = height();
    setTimeout(() => resolve(height() === first), 120);
  }));
}

const openDetails = async (page, tab) => {
  if ((await formState(page)).mode !== 'details') {
    await page.locator('#open-details').tap();
    await settle(page);
  }
  await page.locator(`#tab-${tab}`).tap();
};
const closeDetails = async (page) => {
  await page.locator('#close-details').tap();
  await settle(page);
};

async function saveFromSheet(page, versions) {
  await page.locator('#open-output').tap();
  await page.locator('#save').tap();
  await page.waitForFunction((n) => window.__form.state().versions === n && !window.__form.state().dirty, versions);
  // 保存の約 0.35 秒後に、検証の表示の更新でシートが描き直される。保存の知らせは、それでも残っていること
  // （以前はここで「保存済みです」に置き換わり、遅い環境でだけ失敗していた）。
  await page.waitForTimeout(500);
  const status = await page.locator('#output-status').innerText();
  await page.locator('#close-output').tap();
  return status;
}

async function exportFromSheet(page, kind) {
  await page.locator('#open-output').tap();
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator(`#export-${kind}`).tap()]);
  const data = await fs.readFile(await download.path());
  await page.waitForFunction(() => !document.getElementById('output').open);
  return { download, data };
}

/** バイナリ STL の整合と外形寸法（mm）を読む。 */
function stlExtent(stl) {
  const triangles = stl.readUInt32LE(80);
  assert.equal(stl.length, 84 + 50 * triangles);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < triangles; i++) {
    for (let v = 0; v < 3; v++) {
      for (let k = 0; k < 3; k++) {
        const value = stl.readFloatLE(84 + i * 50 + 12 + v * 12 + k * 4);
        if (value < min[k]) min[k] = value;
        if (value > max[k]) max[k] = value;
      }
    }
  }
  return { triangles, size: max.map((value, k) => value - min[k]) };
}

/** 画面からはみ出している要素（横スクロールの原因）を列挙する。 */
const overflowing = (page) => page.evaluate(() => {
  const width = document.documentElement.clientWidth;
  return [...document.querySelectorAll('body *')]
    .filter((el) => el.getClientRects().length && (el.getBoundingClientRect().right > width + 0.5 || el.getBoundingClientRect().left < -0.5))
    .map((el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${el.className}`);
});

test('iPhone 相当: 指示 → 生成 → 回転 → 修正 → 保存 → STL/GLB 出力 → 再読み込み後も復元', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context);

    // 既定の画面: 横にはみ出さず、キャンバス・作品名・最新のメモ・入力欄が見えている
    const layout = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: window.innerWidth, height: window.innerHeight }));
    assert.equal(layout.scroll, layout.width);
    assert.deepEqual(await overflowing(page), []);
    for (const id of ['#view', '#work-name', '#open-details', '#reset-view', '#note', '#open-notes', '#open-output', '#prompt', '#send']) {
      const box = await page.locator(id).boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= layout.height + 1, `${id} が画面内にない`);
    }
    assert.match(await page.locator('#ai-state').innerText(), /モック/);
    // キャンバスに重ねた文字は実データ: 未保存の 1 点目、模様の呼び名、形と素材と色、寸法
    assert.equal(await mark(page, '#object-mark'), 'Object / 001');
    assert.equal(await mark(page, '#version-mark'), 'Draft');
    assert.equal(await page.locator('#work-name').innerText(), 'Spiral');
    assert.equal(await page.locator('#subtitle').innerText(), '鉢カバー • PLA ストーン');
    assert.equal(await page.locator('#spec-line').innerText(), 'Ø 208 × H 190 mm');
    // 会話がまだ無いときは「制作メモ」の中で例を見せ、始まったら消える
    assert.match(await page.locator('#note').innerText(), /どんな形/);
    assert.equal(await page.locator('#note-action').isVisible(), false);
    await page.locator('#open-notes').tap();
    assert.equal(await page.locator('.empty .link:visible').count(), 3);
    await page.locator('#close-notes').tap();

    // 1. 指示 → モック生成
    const stageBefore = await page.locator('#view').boundingBox();
    const reply = await say(page, '直径15cmの鉢が入る鉢カバー、色はセージ');
    assert.match(reply, /逆算/);
    assert.equal(await page.locator('.empty').count(), 0);
    let state = await formState(page);
    assert.equal(state.spec.type, 'planter');
    assert.equal(state.spec.params.diameter, 165);
    assert.equal(state.spec.color, '#788a6e');
    assert.equal(await page.locator('#spec-line').innerText(), 'Ø 165 × H 190 mm');
    assert.equal(await page.locator('#subtitle').innerText(), '鉢カバー • PLA セージ');
    // 既定の画面には最新の返答だけを出し、全文は「制作メモ」で読める
    assert.match(await page.locator('#note').innerText(), /^変更しました: 外径 208mm → 165mm/);
    // 長い返答（補足の行つき）でもメモは 2 行までで、キャンバスの大きさを変えない
    const noteLines = await page.locator('#note').evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
    assert.ok(noteLines <= 2, `メモが ${noteLines} 行ある`);
    assert.deepEqual(await page.locator('#view').boundingBox(), stageBefore);
    await page.locator('#open-notes').tap();
    assert.equal(await page.locator('.msg.user:visible').innerText(), '直径15cmの鉢が入る鉢カバー、色はセージ');
    assert.match(await page.locator('.msg.assistant:visible').innerText(), /逆算/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#notes').evaluate((el) => el.open), false);

    // 2. 実メッシュが WebGL で描画されている
    const first = await probe(page);
    assert.ok(first.triangles > 20000, `三角形数 ${first.triangles}`);
    assert.ok(first.coverage > 0.08 && first.coverage < 0.9, `描画面積 ${first.coverage}`);

    // 3. 指で回転すると視点と描画結果が変わり、「視点を戻す」で元の視点に戻る
    const canvas = await page.locator('#view').boundingBox();
    const center = { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height / 2 };
    await touchDrag(page, center, { x: center.x + 90, y: center.y + 30 });
    const rotated = await probe(page);
    assert.ok(Math.abs(rotated.view.yaw - first.view.yaw) > 0.5, 'yaw が変わっていない');
    assert.notEqual(rotated.checksum, first.checksum);
    assert.ok(rotated.coverage > 0.08);
    await pinch(page, center, 80, 200);
    const zoomed = await probe(page);
    assert.ok(zoomed.view.zoom > rotated.view.zoom * 1.5, `zoom ${zoomed.view.zoom}`);
    assert.ok(zoomed.coverage > rotated.coverage);
    await page.locator('#reset-view').tap();
    assert.deepEqual((await probe(page)).view, first.view);
    assert.equal((await probe(page)).checksum, first.checksum);

    // 4. 言葉で修正。直前の変更は最新のメモの横から取り消せる
    assert.match(await say(page, '高さを20mm高くして'), /高さ 190mm → 210mm/);
    assert.equal((await formState(page)).spec.params.height, 210);
    assert.notEqual((await probe(page)).checksum, first.checksum);
    assert.equal(await page.locator('#note-action').innerText(), '元に戻す');
    await page.locator('#note-action').tap();
    assert.equal((await formState(page)).spec.params.height, 190);
    assert.equal(await page.locator('#note-action').innerText(), 'やり直す');
    await page.locator('#note-action').tap();
    assert.equal((await formState(page)).spec.params.height, 210);

    // 5. 詳細シートの寸法スライダーで修正（キャンバスは見えたまま）
    await openDetails(page, 'dims');
    assert.equal((await formState(page)).mode, 'details');
    const stage = await page.locator('#view').boundingBox();
    assert.ok(stage.height > 150, `詳細を開いている間のキャンバスの高さ ${stage.height}`);
    assert.ok((await probe(page)).coverage > 0.08);
    assert.equal(await page.locator('#studio').evaluate((el) => el.inert), true);
    await page.locator('#p-wall').fill('3');
    await page.locator('#p-wall').dispatchEvent('change');
    assert.equal((await formState(page)).spec.params.wall, 3);
    assert.equal(await page.locator('#o-wall').innerText(), '3mm');
    await closeDetails(page);
    assert.equal((await formState(page)).mode, 'studio');
    assert.equal(await page.locator('#studio').evaluate((el) => el.inert), false);
    // 元に戻す / やり直す（メニュー）
    await page.locator('#open-menu').tap();
    await page.locator('#undo').tap();
    assert.equal((await formState(page)).spec.params.wall, 2.4);
    await page.locator('#open-menu').tap();
    await page.locator('#redo').tap();
    assert.equal((await formState(page)).spec.params.wall, 3);

    // 作品名の変更（このテスト用ブラウザは日本語のダウンロード名を扱えないため、英数字の名前にする）
    await page.locator('#work-name').tap();
    await page.locator('#rename-input').fill('Planter 01');
    await page.locator('#rename-form button[type=submit]').tap();
    assert.equal(await page.locator('#work-name').innerText(), 'Planter 01');

    // 6. 保存 → 履歴
    assert.match(await page.locator('#save-state').innerText(), /未保存/);
    assert.match(await saveFromSheet(page, 1), /v1 として保存しました/);
    assert.equal(await page.locator('#save-state').innerText(), '保存済み');
    assert.deepEqual([await mark(page, '#object-mark'), await mark(page, '#version-mark')], ['Object / 001', 'V.01']);
    // 保存後に「元に戻す」をしても作品との紐付けは保たれる（重複した作品を作らない）
    const savedId = (await formState(page)).workId;
    await page.locator('#open-menu').tap();
    await page.locator('#undo').tap();
    assert.deepEqual({ id: (await formState(page)).workId, dirty: (await formState(page)).dirty }, { id: savedId, dirty: true });
    assert.match(await page.locator('#save-state').innerText(), /未保存の変更/);
    await page.locator('#open-menu').tap();
    await page.locator('#redo').tap();
    assert.equal((await formState(page)).dirty, false);
    // 保存済みで変更が無いときは、保存ボタンを出さない（書き出しだけが残る）
    await page.locator('#open-output').tap();
    assert.equal(await page.locator('#save').isVisible(), false);
    assert.match(await page.locator('#output-status').innerText(), /v1 として保存済み/);
    await page.locator('#close-output').tap();

    await openDetails(page, 'material');
    await page.getByRole('radio', { name: 'PETG' }).tap();
    assert.equal(await page.getByRole('radio', { name: 'PETG' }).getAttribute('aria-checked'), 'true');
    await closeDetails(page);
    assert.equal(await page.locator('#subtitle').innerText(), '鉢カバー • PETG セージ');
    await saveFromSheet(page, 2);
    assert.equal(await mark(page, '#version-mark'), 'V.02');
    await openDetails(page, 'history');
    assert.equal(await page.locator('.version').count(), 2);
    assert.match(await page.locator('.version').last().innerText(), /v1[\s\S]*AI[\s\S]*高さを20mm高くして/);

    // 7. 検証: 検査した項目と、検査していない項目の両方が出る
    await openDetails(page, 'quality');
    await page.waitForSelector('#verdict');
    assert.equal(await page.locator('#verdict').getAttribute('data-level'), 'ok');
    const quality = await page.locator('#quality').innerText();
    assert.match(quality, /閉じたメッシュ/);
    assert.match(quality, /検査していない項目[\s\S]*自己交差/);
    assert.match(quality, /保証しません/);
    await closeDetails(page);
    assert.equal(await page.locator('#quality-note').isVisible(), false); // 問題が無いときは既定の画面に出さない

    // 8. STL 出力（高精細メッシュ・バイナリ STL として整合。いま表示している設計から作られる）
    const stl = await exportFromSheet(page, 'stl');
    assert.equal(stl.download.suggestedFilename(), 'Planter 01.stl');
    const extent = stlExtent(stl.data);
    assert.ok(extent.triangles > 70000, `STL の面数 ${extent.triangles}`);
    assert.ok(Math.abs(extent.size[2] - 210) < 1e-3, `STL の高さ ${extent.size[2]}`);
    assert.ok(Math.abs(extent.size[0] - 165) < 0.5, `STL の外径 ${extent.size[0]}`);

    const glb = (await exportFromSheet(page, 'glb')).data;
    assert.equal(glb.readUInt32LE(0), 0x46546c67);
    assert.equal(glb.readUInt32LE(8), glb.length);

    // 過去の版へ戻すと、書き出しもその設計になる（古い設計や別の設計を出さない）
    await say(page, '高さを150mmに');
    assert.ok(Math.abs(stlExtent((await exportFromSheet(page, 'stl')).data).size[2] - 150) < 1e-3);
    await openDetails(page, 'history');
    await page.locator('.version:not(.current) .link', { hasText: 'この版に戻す' }).first().tap();
    await closeDetails(page);
    assert.equal((await formState(page)).spec.params.height, 210);
    assert.equal((await formState(page)).dirty, false);
    assert.ok(Math.abs(stlExtent((await exportFromSheet(page, 'stl')).data).size[2] - 210) < 1e-3);

    // 9. 再読み込みしても作品・下書きが復元される
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true && window.__form.state().versions === 2);
    state = await formState(page);
    assert.equal(state.spec.params.height, 210);
    assert.equal(state.spec.material, 'PETG');
    assert.equal(state.dirty, false);
    await page.waitForFunction(() => document.getElementById('object-mark').textContent === 'Object / 001');
    assert.equal(await mark(page, '#version-mark'), 'V.02');

    // 10. コレクション（独立した画面）から開き直せる / 削除は確認を挟む
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work');
    const view = await page.locator('#collection').boundingBox();
    assert.ok(view.width >= layout.width && view.height >= layout.height - 1, 'コレクションが全画面で開いていない');
    assert.match(await page.locator('.work').first().innerText(), /Planter 01[\s\S]*2 版[\s\S]*編集中/);
    await page.getByRole('button', { name: 'Planter 01 を削除' }).tap();
    assert.match(await page.locator('#confirm-text').innerText(), /取り消せません/);
    await page.locator('#confirm-cancel').tap();
    assert.equal(await page.locator('.work').count(), 1);
    await page.locator('#close-collection').tap();

    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('形状の切り替え（受け皿・トレー）は新しい作品になり、どれも描画・出力できる', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context);
    await say(page, '鉢カバーを作って');
    // 名前を付けていない作品は、見出しに出ている呼び名のまま保存され、コレクションと書き出しのファイル名も同じになる
    assert.match(await saveFromSheet(page, 1), /「Spiral」を v1 として保存しました/);
    assert.equal((await formState(page)).spec.name, 'Spiral');
    assert.equal((await formState(page)).dirty, false);
    assert.equal((await exportFromSheet(page, 'stl')).download.suggestedFilename(), 'Spiral.stl');
    const plantId = (await formState(page)).workId;
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work');
    assert.match(await page.locator('.work', { hasText: '編集中' }).innerText(), /Spiral[\s\S]*鉢カバー · 1 版/);
    await page.locator('#close-collection').tap();
    // 通し番号は保存した順（このテスト用サーバーには、先のテストで保存した作品も残っている）
    const number = Number((await mark(page, '#object-mark')).replace('Object / ', ''));
    assert.ok(number >= 1);

    assert.match(await say(page, 'この鉢に合う受け皿を作って'), /受け皿/);
    let state = await formState(page);
    assert.equal(state.spec.type, 'saucer');
    assert.equal(state.workId, null); // 保存済みの鉢カバーを上書きしない
    assert.ok((await probe(page)).coverage > 0.03);

    await say(page, '200x90x22のペントレー テラコッタ');
    state = await formState(page);
    assert.deepEqual([state.spec.type, state.spec.params.width, state.spec.params.depth, state.spec.params.height], ['tray', 200, 90, 22]);
    assert.ok((await probe(page)).coverage > 0.03);
    assert.equal(await page.locator('#spec-line').innerText(), 'W 200 × D 90 × H 22 mm');
    assert.deepEqual([await page.locator('#work-name').innerText(), await page.locator('#subtitle').innerText()], ['Tray', 'トレー • PLA テラコッタ']);
    assert.equal(await mark(page, '#object-mark'), `Object / ${String(number + 1).padStart(3, '0')}`); // 未保存の作品は、保存したら付く次の番号
    assert.equal(await mark(page, '#version-mark'), 'Draft');
    const trayStl = await exportFromSheet(page, 'stl');
    assert.equal(trayStl.download.suggestedFilename(), 'Tray.stl');
    const extent = stlExtent(trayStl.data);
    assert.ok(extent.size.every((value, k) => Math.abs(value - [200, 90, 22][k]) < 1e-3), `STL の外形 ${extent.size}`);

    // 成立しない寸法の組み合わせは適用されず、理由が表示され、スライダーが有効な値へ戻る
    await openDetails(page, 'dims');
    await page.locator('#p-base').fill('8');
    await page.locator('#p-base').dispatchEvent('change');
    assert.equal((await formState(page)).spec.params.base, 8);
    // ドラッグ中（input のみ、指を離す前）の状態を再現する
    await page.locator('#p-height').evaluate((el) => { el.value = '8'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    assert.equal(await page.locator('#dims-error').isVisible(), true);
    assert.match(await page.locator('#dims-error').innerText(), /底厚が高さに対して厚すぎます/);
    assert.equal((await formState(page)).spec.params.height, 22);
    await page.locator('#p-height').dispatchEvent('change');
    assert.equal(await page.locator('#p-height').inputValue(), '22');
    assert.equal(await page.locator('#dims-error').isVisible(), false);

    // 詳細の「形」からも切り替えられる
    await page.locator('#type-switch [data-type=saucer]').tap();
    assert.equal((await formState(page)).spec.type, 'saucer');
    assert.equal(await page.locator('#type-switch [data-type=saucer]').getAttribute('aria-pressed'), 'true');
    await closeDetails(page);

    // 元に戻すと、保存済みの鉢カバーに戻る
    for (let i = 0; i < 4; i++) {
      await page.locator('#open-menu').tap();
      await page.locator('#undo').tap();
    }
    state = await formState(page);
    assert.equal(state.spec.type, 'planter');
    assert.equal(state.workId, plantId);
    assert.deepEqual([await mark(page, '#object-mark'), await mark(page, '#version-mark')], [`Object / ${String(number).padStart(3, '0')}`, 'V.01']);

    // 模様のプリセットは実際の設計値を変え、選択状態が分かる
    await openDetails(page, 'dims');
    await page.locator('#presets [data-preset=plain]').tap();
    assert.equal((await formState(page)).spec.params.ribs, 0);
    assert.equal(await page.locator('#presets [data-preset=plain]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#presets [data-preset=spiral]').getAttribute('aria-pressed'), 'false');
    await closeDetails(page);
    assert.equal(await page.locator('#work-name').innerText(), 'Plain'); // 見出しは実際の模様に追従する
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('エラーと復旧: サーバーに届かなくても端末内で解釈を続け、保存は理由を示して下書きを残す', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context);
    await say(page, '鉢カバーを作って');
    await page.route('**/api/**', (route) => route.abort('connectionrefused'));

    const reply = await say(page, '高さを150mmに');
    assert.match(reply, /端末内の簡易解釈/);
    assert.equal((await formState(page)).spec.params.height, 150);
    assert.match(await page.locator('#ai-state').innerText(), /オフライン/);

    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.waitForSelector('#toast.error:not([hidden])');
    assert.match(await page.locator('#toast').innerText(), /下書き/);
    // 通知はシートの上に見えている（モーダルの裏に隠れない）
    const toast = await page.locator('#toast').boundingBox();
    assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, { x: toast.x + toast.width / 2, y: toast.y + toast.height / 2 }), 'toast');
    assert.equal((await formState(page)).workId, null);

    // 接続が戻れば、そのまま保存できる
    await page.unroute('**/api/**');
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId && !window.__form.state().dirty);
    assert.equal((await formState(page)).spec.params.height, 150);
    await page.waitForFunction(() => window.__form.state().online === true);
    assert.match(await page.locator('#ai-state').innerText(), /モック/);
  } finally {
    await context.close();
  }
});

test('エラーと復旧: サーバーがエラーを返したら設計を変えず、再試行できる', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context);
    let fail = true;
    await page.route('**/api/generate', (route) => (fail
      ? route.fulfill({ status: 402, contentType: 'application/json', body: JSON.stringify({ error: { code: 'budget_exceeded', message: '今月の AI 予算の上限に達するため、AI 生成を停止しました。' } }) })
      : route.fallback()));
    const before = (await formState(page)).spec;
    await page.fill('#prompt', '高さを150mmに');
    await page.click('#send');
    await page.waitForSelector('#note.error');
    assert.match(await page.locator('#note').innerText(), /エラー[\s\S]*予算の上限/); // 色だけでなく文字でも示す
    assert.deepEqual((await formState(page)).spec, before);
    // 制作メモにも同じ内容が残る
    await page.locator('#open-notes').tap();
    assert.match(await page.locator('.msg.error:visible').innerText(), /エラー[\s\S]*予算の上限/);
    await page.locator('#close-notes').tap();

    fail = false;
    assert.equal(await page.locator('#note-action').innerText(), 'もう一度試す');
    await page.locator('#note-action').tap();
    await page.waitForFunction(() => window.__form.state().spec.params.height === 150 && !window.__form.state().busy);
    assert.equal(await page.locator('.msg.error').count(), 0);
    assert.match(await page.locator('#note').innerText(), /高さ 190mm → 150mm/);
    assert.equal(await page.locator('#note-action').innerText(), '元に戻す');
  } finally {
    await context.close();
  }
});

test('PWA: マニフェストとアイコンが配信され、Service Worker 登録後はオフラインでも起動する', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    const manifest = await page.evaluate(async () => (await fetch(document.querySelector('link[rel=manifest]').href)).json());
    assert.equal(manifest.display, 'standalone');
    for (const icon of manifest.icons) assert.equal((await page.request.get(server.url + icon.src)).status(), 200);
    assert.equal((await page.request.get(server.url + '/icons/apple-touch-icon.png')).status(), 200);

    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await say(page, '高さを150mmに');
    await context.setOffline(true);
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === false);
    assert.equal((await formState(page)).spec.params.height, 150); // 下書きから復元
    assert.ok((await probe(page)).coverage > 0.08); // オフラインでも実メッシュを描画
    assert.match(await say(page, 'もう少し高く'), /端末内の簡易解釈/);
    // 形状カーネル（WebAssembly）もキャッシュから読み込め、加工のある形をオフラインで作れる
    await page.waitForFunction(() => window.__form.state().kernel === 'ready');
    assert.match(await say(page, '排水穴のある植木鉢を作って'), /端末内の簡易解釈/);
    const offline = await formState(page);
    assert.ok(offline.spec.version === 2 && offline.spec.parts[0].features.drain);
    assert.ok((await probe(page)).coverage > 0.08);
    assert.equal(await page.locator('#stage-note').isVisible(), false);
    // オフラインで起動した後に接続が戻れば、そのまま保存できる
    await context.setOffline(false);
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId && !window.__form.state().dirty && window.__form.state().online === true);
    assert.match(await page.locator('#ai-state').innerText(), /モック/);
    assert.deepEqual(problems.filter((text) => !/ERR_INTERNET_DISCONNECTED|Failed to load resource|Failed to fetch/.test(text)), []);
  } finally {
    await context.setOffline(false);
    await context.close();
  }
});

// ---------------------------------------------------------------- 画面構成の受入条件（DESIGN.md v2）

const VIEWPORTS = [[390, 844], [430, 932], [320, 568]];
const boxOf = (page, selector) => page.locator(selector).boundingBox();

test('画面構成: 参照画像の構成（ヘッダー / 実メッシュが主役のキャンバス / 下部ドック）で、どの画面サイズでも横にはみ出さない', async () => {
  for (const [width, height] of VIEWPORTS) {
    const context = await browser.newContext({ ...iphone, viewport: { width, height }, screen: { width, height } });
    try {
      const { page, problems } = await openApp(context);
      const label = `${width}x${height}`;
      const tall = height >= 800;

      // --- 起動直後（参照画像と同じ状態） ---
      const bar = await boxOf(page, '.topbar');
      const stage = await boxOf(page, '.stage');
      const dock = await boxOf(page, '.dock');
      assert.equal(bar.height, tall ? 68 : 52, `${label}: ヘッダーの高さ`);
      assert.ok(Math.abs(stage.y - bar.height) < 0.5 && Math.abs(stage.width - width) < 0.5, `${label}: キャンバスは枠なしの全幅`);
      assert.ok(Math.abs(dock.y + dock.height - height) < 0.5 && Math.abs(stage.y + stage.height - dock.y) < 0.5, `${label}: ドックは最下部`);
      const ratio = stage.height / height;
      // キャンバスは画面のおよそ 60%（背の低い画面では入力欄を優先して 50% 強）
      assert.ok(tall ? ratio >= 0.585 && ratio <= 0.65 : ratio >= 0.5, `${label}: キャンバスの割合 ${ratio.toFixed(3)}`);

      // 実メッシュが主役: 幅のおよそ 68% を占め、重ねた文字や操作と重ならず、左右の中央にある
      const hero = (await probe(page)).bounds;
      const head = await boxOf(page, '#subtitle');
      const foot = await boxOf(page, '#spec-line');
      const share = (hero.right - hero.left) / width;
      assert.ok(tall ? share >= 0.6 && share <= 0.7 : share >= 0.35 && share <= 0.7, `${label}: メッシュの幅の割合 ${share.toFixed(3)}`);
      assert.ok(Math.abs((hero.left + hero.right) / 2 - width / 2) < 3, `${label}: メッシュが中央にない`);
      assert.ok(stage.y + hero.top >= head.y + head.height, `${label}: メッシュが見出しに重なっている`);
      assert.ok(stage.y + hero.bottom <= foot.y + 12, `${label}: メッシュが寸法の行に重なっている`);
      assert.equal((await probe(page)).technical, false); // 方眼は既定で切

      // キャンバスの地はグラデーションで、WebGL は背景を塗らない（メッシュの外は透明）
      assert.match(await page.locator('.stage').evaluate((el) => getComputedStyle(el).backgroundImage), /radial-gradient/);

      // ドック: 余白 22px、暗い入力欄（角丸 21px）に明るい 44px の送信ボタン
      const composer = await boxOf(page, '#composer');
      assert.ok(Math.abs(composer.x - 22) < 0.5 && Math.abs(composer.x + composer.width - (width - 22)) < 0.5, `${label}: 入力欄の左右の余白`);
      assert.deepEqual(await page.locator('#composer').evaluate((el) => {
        const style = getComputedStyle(el);
        const send = getComputedStyle(document.getElementById('send'));
        return [style.backgroundColor, style.borderTopLeftRadius, send.backgroundColor, send.width, send.height];
      }), ['rgb(37, 38, 35)', '21px', 'rgb(250, 249, 246)', '44px', '44px']);
      if (width === 390) {
        // 参照画像（390×844）と同じ位置
        assert.deepEqual([stage.y, stage.height, dock.y, composer.y, composer.height], [68, 505, 573, 709, 59]);
      }

      await say(page, '直径15cmの鉢が入る鉢カバー、色はセージ');
      await settle(page);

      // 常設のタブ・候補チップ・同格の保存/出力ボタンを置かない
      assert.equal(await page.locator('[role=tab]:visible').count(), 0, `${label}: 既定の画面にタブがある`);
      assert.equal(await page.locator('.empty:visible, .suggestions:visible, .msg:visible').count(), 0, `${label}: 候補や会話の全文が常設されている`);
      assert.equal(await page.locator('#save:visible, #export-stl:visible, #export-glb:visible').count(), 0, `${label}: 保存・出力ボタンが常設されている`);
      assert.equal(await page.locator('.primary:visible').count(), 0, `${label}: 塗りのボタンが既定の画面にある`);
      // 送信は文字を入れるまで無効
      assert.equal(await page.locator('#send').isDisabled(), true);
      await page.fill('#prompt', 'もう少し高く');
      assert.equal(await page.locator('#send').isDisabled(), false);
      await page.fill('#prompt', '');

      // 返答が長くても、キャンバスは半分以上を保つ
      const after = (await boxOf(page, '.stage')).height / height;
      assert.ok(tall ? after >= 0.55 : after >= 0.5, `${label}: 返答後のキャンバスの割合 ${after.toFixed(3)}`);

      // 作品名・寸法・入口・最新のメモ・入力欄が画面内に収まる
      for (const id of ['#open-collection', '#open-menu', '#work-name', '#spec-line', '#reset-view', '#open-details', '#note', '#note-action', '#open-notes', '#prompt', '#send', '#ai-state', '#save-state', '#open-output']) {
        const box = await boxOf(page, id);
        assert.ok(box && box.x >= 0 && box.x + box.width <= width + 0.5 && box.y >= 0 && box.y + box.height <= height + 0.5, `${label}: ${id} が画面内にない`);
      }
      assert.match(await page.locator('#note').innerText(), /^変更しました/);

      // 各画面で横にはみ出す要素が無い
      assert.deepEqual(await overflowing(page), [], `${label}: 既定の画面`);
      for (const tab of ['dims', 'material', 'quality', 'history']) {
        await openDetails(page, tab);
        assert.deepEqual(await overflowing(page), [], `${label}: 詳細 ${tab}`);
      }
      await closeDetails(page);
      for (const [opener, closer] of [['#open-notes', '#close-notes'], ['#open-output', '#close-output'], ['#open-collection', '#close-collection']]) {
        await page.locator(opener).tap();
        assert.deepEqual(await overflowing(page), [], `${label}: ${opener}`);
        await page.locator(closer).tap();
      }
      await page.locator('#open-menu').tap();
      assert.deepEqual(await overflowing(page), [], `${label}: メニュー`);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#menu').evaluate((el) => el.open), false);

      // 押せる要素は 44px 以上の大きさを持ち、名前が付いている
      const small = await page.evaluate(() => [...document.querySelectorAll('button, a.link, textarea')]
        .filter((el) => el.getClientRects().length)
        .map((el) => ({ el, box: el.getBoundingClientRect(), name: (el.getAttribute('aria-label') || el.innerText || '').trim() }))
        .filter(({ box, name }) => box.width < 43.5 || box.height < 43.5 || !name)
        .map(({ el, box, name }) => `${el.id || el.className} ${Math.round(box.width)}x${Math.round(box.height)} "${name}"`));
      assert.deepEqual(small, [], `${label}: 小さすぎる、または名前の無い操作`);
      assert.deepEqual(problems, []);
    } finally {
      await context.close();
    }
  }
});

test('画面構成: キーボード表示中（模擬）もキャンバス・最新のメモ・入力欄が見え、設計は失われない', async () => {
  const context = await browser.newContext({ ...iphone, viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 } });
  try {
    const { page } = await openApp(context);
    await say(page, '直径15cmの鉢が入る鉢カバー、色はセージ');
    const before = (await formState(page)).spec;
    await page.locator('#prompt').focus();
    // 実機のキーボードは使えないため、visualViewport の高さだけを 336px 縮めて同じ経路を通す。
    const visible = await page.evaluate(() => {
      const height = window.innerHeight - 336;
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => height });
      window.visualViewport.dispatchEvent(new Event('resize'));
      return height;
    });
    await settle(page);
    assert.equal(await page.locator('#app').evaluate((el) => el.classList.contains('keyboard')), true);
    for (const id of ['.topbar', '#view', '#work-name', '#note', '#prompt', '#send']) {
      const box = await page.locator(id).boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= visible + 0.5, `${id} が見えている範囲にない`);
    }
    assert.ok((await page.locator('#view').boundingBox()).height >= 180, 'キャンバスが潰れている');
    assert.match(await page.locator('#note').innerText(), /^変更しました/);
    // 下の行（保存・書き出しと状態）は畳むが、モックであることは見出しの横に出し続ける
    assert.equal(await page.locator('#open-output').isVisible(), false);
    assert.match(await page.locator('#ai-inline').innerText(), /モック/);
    const shrunk = await probe(page);
    assert.ok(shrunk.coverage > 0.05);
    const name = await page.locator('#work-name').boundingBox();
    const canvas = await page.locator('#view').boundingBox();
    assert.ok(canvas.y + shrunk.bounds.top >= name.y + name.height - 8, 'メッシュが作品名に重なっている');

    await say(page, '高さを20mm高くして');
    assert.equal((await formState(page)).spec.params.height, before.params.height + 20);
    // キーボードを閉じると元の配置に戻る
    await page.evaluate(() => { delete window.visualViewport.height; window.visualViewport.dispatchEvent(new Event('resize')); });
    await settle(page);
    assert.equal(await page.locator('#app').evaluate((el) => el.classList.contains('keyboard')), false);
    assert.ok((await page.locator('.stage').boundingBox()).height / 844 >= 0.55);
    assert.equal(await page.locator('#open-output').isVisible(), true);
    assert.match(await page.locator('#ai-state').innerText(), /モック/);
  } finally {
    await context.close();
  }
});

test('画面構成: Safari のツールバーで低くなった画面（390×664）でも主役を保ち、キーボード中（模擬）はヘッダーと見出しを畳む', async () => {
  const context = await browser.newContext({ ...iphone }); // iPhone 14 の Safari 内の表示領域は 390×664
  try {
    const { page } = await openApp(context);
    const size = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
    assert.deepEqual(size, [390, 664]);
    const stage = await boxOf(page, '.stage');
    assert.ok(stage.height / 664 >= 0.55, `キャンバスの割合 ${(stage.height / 664).toFixed(3)}`);
    const hero = (await probe(page)).bounds;
    assert.ok((hero.right - hero.left) / 390 >= 0.4, `メッシュの幅 ${hero.right - hero.left}`);
    assert.ok(stage.y + hero.top >= (await boxOf(page, '#subtitle')).y + 18, 'メッシュが見出しに重なっている');
    assert.deepEqual(await overflowing(page), []);

    await say(page, '高さを150mmに');
    await page.locator('#prompt').focus();
    const visible = await page.evaluate(() => {
      const height = window.innerHeight - 300;
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => height });
      window.visualViewport.dispatchEvent(new Event('resize'));
      return height;
    });
    await settle(page);
    assert.equal(await page.locator('#app').evaluate((el) => el.classList.contains('tight')), true);
    assert.equal(await page.locator('.topbar').isVisible(), false);
    assert.equal(await page.locator('#work-name').isVisible(), false);
    for (const id of ['#view', '#spec-line', '#note', '#note-action', '#prompt', '#send']) {
      const box = await boxOf(page, id);
      assert.ok(box && box.y >= 0 && box.y + box.height <= visible + 0.5, `${id} が見えている範囲にない`);
    }
    assert.ok((await boxOf(page, '#view')).height >= 140, 'キャンバスが潰れている');
    assert.ok((await probe(page)).coverage > 0.05);
    assert.match(await page.locator('#ai-inline').innerText(), /モック/);
    await page.evaluate(() => { delete window.visualViewport.height; window.visualViewport.dispatchEvent(new Event('resize')); });
    await settle(page);
    assert.equal(await page.locator('.topbar').isVisible(), true);
    assert.equal(await page.locator('#work-name').isVisible(), true);
  } finally {
    await context.close();
  }
});

test('画面構成: 詳細シートとメニューはキーボードでも操作でき、フォーカスが元の場所へ戻る', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context);
    const active = () => page.evaluate(() => document.activeElement?.id);

    await page.locator('#open-details').focus();
    await page.keyboard.press('Enter');
    assert.equal(await active(), 'details-title');
    assert.equal(await page.locator('#open-details').getAttribute('aria-expanded'), 'true');
    await page.locator('#tab-dims').focus();
    await page.keyboard.press('ArrowRight');
    assert.deepEqual([await active(), (await formState(page)).tab], ['tab-material', 'material']);
    assert.equal(await page.locator('#tab-material').getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('#panel-material').isVisible(), true);
    await page.keyboard.press('ArrowLeft');
    assert.equal(await active(), 'tab-dims');
    await page.keyboard.press('Escape');
    assert.equal((await formState(page)).mode, 'studio');
    assert.equal(await active(), 'open-details');
    await settle(page);

    // メニュー: 技術表示（方眼）は任意で入れられ、再読み込み後も保たれる
    await page.locator('#open-menu').focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#menu').evaluate((el) => el.open), true);
    const plain = await probe(page);
    await page.locator('#toggle-technical').tap();
    assert.equal(await page.locator('#menu').evaluate((el) => el.open), false);
    assert.equal(await active(), 'open-menu');
    assert.equal((await formState(page)).technical, true);
    assert.equal(await page.locator('#toggle-technical').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#technical-state').textContent(), 'オン'); // 入・切が文字で見える
    assert.equal((await probe(page)).checksum, plain.checksum); // 方眼は表示だけで、メッシュの描画は同じ
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true);
    assert.equal((await probe(page)).technical, true);

    // 新しい作品: 未保存の変更があれば確認を挟む
    await say(page, '高さを150mmに');
    await page.locator('#open-menu').tap();
    await page.locator('#menu-new').tap();
    assert.match(await page.locator('#confirm-text').innerText(), /保存していない変更/);
    await page.locator('#confirm-cancel').tap();
    assert.equal((await formState(page)).spec.params.height, 150);
  } finally {
    await context.close();
  }
});

test('未保存データの保護: 再読み込みで復元した下書きも、破棄の前に確認を挟む', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context);
    // 何も変えていない最初の状態は、確認なしで新しい作品にできる
    await page.locator('#open-menu').tap();
    await page.locator('#menu-new').tap();
    assert.equal(await page.locator('#confirm').evaluate((el) => el.open), false);

    await say(page, '高さを150mmに');
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('form-studio-draft-v2') || 'null')?.spec.params.height === 150);
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true);
    assert.equal((await formState(page)).spec.params.height, 150); // 下書きが復元されている（「元に戻す」の履歴は無い）
    assert.equal(await page.locator('#undo').isDisabled(), true);

    // 新しい作品: 確認が出て、キャンセルすれば下書きは残る
    await page.locator('#open-menu').tap();
    await page.locator('#menu-new').tap();
    assert.match(await page.locator('#confirm-text').innerText(), /保存していない変更/);
    await page.locator('#confirm-cancel').tap();
    assert.equal((await formState(page)).spec.params.height, 150);

    // 保存済みの作品を開くときも同じ（このテスト用サーバーには先のテストの作品が残っている。無ければ作る）
    await page.locator('#open-collection').tap();
    await page.waitForFunction(() => document.querySelector('#work-list .work, #work-list p:not(:empty)') && !/読み込み中/.test(document.getElementById('work-list').textContent));
    if (await page.locator('.work').count()) {
      await page.locator('.work .open').first().tap();
      assert.match(await page.locator('#confirm-text').innerText(), /保存していない変更/);
      await page.locator('#confirm-cancel').tap();
      assert.equal((await formState(page)).workId, null);
      assert.equal((await formState(page)).spec.params.height, 150);
    }
    await page.locator('#close-collection').tap();
    // 再読み込みをもう一度しても、下書きは上書きされずに残っている
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true);
    assert.equal((await formState(page)).spec.params.height, 150);
  } finally {
    await context.close();
  }
});

test('AI の返答は送信した時点の作品と設計にだけ適用する（待つ間に別の作品を開いても、その作品を書き換えない）', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    // 作品 A（高さ 150）と作品 B（高さ 120）を保存する
    await say(page, '高さを150mmに');
    await saveFromSheet(page, 1);
    const idA = (await formState(page)).workId;
    await page.locator('#open-menu').tap();
    await page.locator('#menu-new').tap();
    await page.waitForFunction(() => window.__form.state().workId === null);
    await say(page, '高さを120mmに');
    await saveFromSheet(page, 1);
    const idB = (await formState(page)).workId;
    assert.notEqual(idA, idB);

    // B で生成を始め、返答を止めておく
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/api/generate', async (route) => { await gate; await route.fallback(); });
    await page.fill('#prompt', '高さを200mmに');
    await page.click('#send');
    await page.waitForFunction(() => window.__form.state().busy);

    // 返答を待つ間に、コレクションから A を開く（A は B の次に新しい）
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work.current');
    await page.locator('.work:not(.current) .open').first().tap();
    await page.waitForFunction((id) => window.__form.state().workId === id, idA);

    release();
    await page.waitForFunction(() => !window.__form.state().busy);
    await page.unroute('**/api/generate');
    // A は書き換わらず、保存済みのまま。返答は適用されなかったことが文字で分かり、やり直せる
    let state = await formState(page);
    assert.deepEqual([state.workId, state.spec.params.height, state.dirty], [idA, 150, false]);
    assert.match(await page.locator('#note').innerText(), /適用していません/);
    assert.equal(await page.locator('#note-action').innerText(), 'もう一度試す');
    await page.locator('#note-action').tap();
    await page.waitForFunction(() => window.__form.state().spec.params.height === 200 && !window.__form.state().busy);
    state = await formState(page);
    assert.deepEqual([state.workId, state.dirty], [idA, true]);

    // 返答を待つ間に設計を変えた場合（元に戻す）も、古い返答で上書きしない
    let release2;
    const gate2 = new Promise((resolve) => { release2 = resolve; });
    await page.route('**/api/generate', async (route) => { await gate2; await route.fallback(); });
    await page.fill('#prompt', '高さを100mmに');
    await page.click('#send');
    await page.waitForFunction(() => window.__form.state().busy);
    await page.locator('#open-menu').tap();
    await page.locator('#undo').tap();
    assert.equal((await formState(page)).spec.params.height, 150);
    release2();
    await page.waitForFunction(() => !window.__form.state().busy);
    assert.equal((await formState(page)).spec.params.height, 150);
    assert.match(await page.locator('#note').innerText(), /適用していません/);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('画面構成: 検証の注意や問題は既定の画面に現れ、問題があれば書き出しを止める', async () => {
  // 造形範囲を小さく設定したサーバーで「造形範囲に収まらない」状態を作る。
  const small = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:', FORM_PRINTER_BUILD_MM: '120,120,120' }, { log: () => {} });
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context, small.url);
    await page.waitForFunction(() => window.__form.state().quality === 'error');
    assert.equal(await page.locator('#quality-note').isVisible(), true);
    assert.match(await page.locator('#quality-note').innerText(), /問題 1 件/);
    assert.match(await page.locator('#tab-quality').evaluate((el) => el.textContent), /検証（1）/);

    await page.locator('#open-output').tap();
    assert.equal(await page.locator('#export-stl').isDisabled(), true);
    assert.equal(await page.locator('#export-glb').isDisabled(), true);
    assert.match(await page.locator('#output-quality').innerText(), /書き出せません/);
    await page.locator('#output-quality-open').tap();
    assert.deepEqual([(await formState(page)).mode, (await formState(page)).tab], ['details', 'quality']);
    assert.equal(await page.locator('#verdict').getAttribute('data-level'), 'error');
    assert.match(await page.locator('.checks li[data-level=error]').innerText(), /造形範囲に収まる/);
    await closeDetails(page);

    // 収まる大きさに直すと書き出せるようになる。残った注意（模様で壁が薄くなる）は文字で示し続ける
    await say(page, '直径を100mm、高さを100mmに');
    await page.waitForFunction(() => window.__form.state().quality === 'warn');
    assert.match(await page.locator('#quality-note').innerText(), /注意 1 件/);
    await page.locator('#open-output').tap();
    assert.equal(await page.locator('#export-stl').isDisabled(), false);
    assert.match(await page.locator('#output-quality').innerText(), /基本検証 OK（注意 1 件）/);
    await page.locator('#close-output').tap();
    // 注意の原因を無くすと、既定の画面から表示が消える
    await page.locator('#quality-note').tap();
    assert.match(await page.locator('.checks li[data-level=warn]').innerText(), /実効肉厚/);
    await page.locator('#tab-dims').tap();
    await page.locator('#presets [data-preset=plain]').tap();
    await closeDetails(page);
    await page.waitForFunction(() => window.__form.state().quality === 'ok');
    assert.equal(await page.locator('#quality-note').isVisible(), false);
  } finally {
    await context.close();
    await small.close();
  }
});
