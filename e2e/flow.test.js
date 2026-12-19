// 受入条件の通し確認: iPhone 相当の画面で 指示 → モック生成 → 実メッシュ回転 → 修正 → 保存 → STL 出力。
// 鍵・外部通信・自宅サーバーなしで動く（サーバーは一時ポート、DB はメモリ上）。
// 画面構成（DESIGN.md。構成は v2、色と操作の是正は v3）の受入条件もここで確かめる。見た目の良し悪しは自動テストでは判定できない。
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

/** 書き出す。結果はシートの中に残る（ファイル名・寸法・面の数・どの版の形か）ので、それも返す。 */
async function exportFromSheet(page, kind) {
  await page.locator('#open-output').tap();
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator(`#export-${kind}`).tap()]);
  const data = await fs.readFile(await download.path());
  await page.waitForSelector('#output-result:not([hidden])');
  const result = await page.locator('#output-result').innerText();
  assert.equal(await page.locator(`#export-${kind}`).isEnabled(), true); // 終わったら、もう一度書き出せる
  await page.locator('#close-output').tap();
  return { download, data, result };
}

/** ドックの最新メモに出ている変更点（読み上げ用の文。「外径 208 から 165 mm」）。 */
const noteChanges = (page) => page.locator('#note .change').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));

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
    // 何を言えばよいかの例へは、メモの横から 1 回で行ける
    assert.equal(await page.locator('#note-action').innerText(), '例を見る'); // 狭い画面で切れないよう、見える文字は短く。読み上げには全文を渡す
    assert.equal(await page.locator('#note-action').getAttribute('aria-label'), '指示の例を見る');
    await page.locator('#note-action').tap();
    assert.equal(await page.locator('.empty .link:visible').count(), 3);
    await page.locator('#close-notes').tap();
    // 入口は文字で読める（アイコンだけにしない）
    assert.equal(await page.locator('#open-collection').innerText(), '作品一覧');
    assert.equal(await page.locator('#open-details').innerText(), '編集');
    assert.equal(await page.locator('#open-notes').innerText(), '制作メモ');
    assert.equal(await page.locator('#open-output').innerText(), '保存・書き出し');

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
    // 1 行目は「何がどう変わったか」（設計の差分から作る。単位つき）、続く行に返答の補足
    assert.deepEqual(await noteChanges(page), ['外径 208 から 165 mm', '色 ストーン から セージ']);
    assert.match(await page.locator('#note .note-body').innerText(), /逆算/);
    // 長い返答（補足の行つき）でもメモは変更点 1 行 + 本文 2 行までで、キャンバスの大きさを変えない
    const noteLines = await page.locator('#note .note-body').evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
    assert.ok(noteLines <= 2, `メモの本文が ${noteLines} 行ある`);
    assert.deepEqual(await page.locator('#view').boundingBox(), stageBefore);
    // 切れた分は「続きを読む」から全文へ行ける。全文には変更点の一覧（前 → 後）も残る
    assert.equal(await page.locator('#note-more').isVisible(), true);
    await page.locator('#note-more').tap();
    assert.equal(await page.locator('.msg.user:visible').innerText(), '直径15cmの鉢が入る鉢カバー、色はセージ');
    assert.match(await page.locator('.msg.assistant:visible').innerText(), /逆算/);
    assert.deepEqual(await page.locator('.msg.assistant:visible .changes .change').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label'))),
      ['外径 208 から 165 mm', '色 ストーン から セージ']);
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
    // 取り消したあとは、古い「変更しました」を出し続けず、いまの形との違いを出す
    assert.match(await page.locator('#note .note-body').innerText(), /^元に戻しました。/);
    assert.deepEqual(await noteChanges(page), ['高さ 210 から 190 mm']);
    assert.equal(await page.locator('#note-action').innerText(), 'やり直す');
    await page.locator('#note-action').tap();
    assert.equal((await formState(page)).spec.params.height, 210);
    assert.deepEqual(await noteChanges(page), ['高さ 190 から 210 mm']);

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
    assert.equal(await page.locator('#p-wall').getAttribute('aria-valuetext'), '3mm');
    await closeDetails(page);
    assert.equal((await formState(page)).mode, 'studio');
    assert.equal(await page.locator('#studio').evaluate((el) => el.inert), false);
    // 手で変えたあとは、AI の返答ではなく「手動で変更しました」と実際の差分が出る
    assert.match(await page.locator('#note .note-body').innerText(), /^手動で変更しました。/);
    assert.deepEqual(await noteChanges(page), ['肉厚 2.4 から 3 mm']);
    assert.equal(await page.locator('#note-more').isVisible(), false); // 会話に無い内容なので、全文への入口は出さない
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
    // ファイル名と結果の行で、どの版の形を書き出したかが分かる（保存済みの v2 と同じ形）
    assert.equal(stl.download.suggestedFilename(), 'Planter 01-v2.stl');
    assert.match(stl.result, /Planter 01-v2\.stl[\s\S]*Ø 165 × H 210 mm[\s\S]*v2 と同じ形/);
    assert.doesNotMatch(stl.result, /印刷できます|印刷 OK/); // 印刷できるとは言わない
    const extent = stlExtent(stl.data);
    assert.ok(extent.triangles > 70000, `STL の面数 ${extent.triangles}`);
    assert.ok(Math.abs(extent.size[2] - 210) < 1e-3, `STL の高さ ${extent.size[2]}`);
    assert.ok(Math.abs(extent.size[0] - 165) < 0.5, `STL の外径 ${extent.size[0]}`);

    const glb = (await exportFromSheet(page, 'glb')).data;
    assert.equal(glb.readUInt32LE(0), 0x46546c67);
    assert.equal(glb.readUInt32LE(8), glb.length);

    // 過去の版へ戻すと、書き出しもその設計になる（古い設計や別の設計を出さない）
    await say(page, '高さを150mmに');
    const draftStl = await exportFromSheet(page, 'stl');
    assert.ok(Math.abs(stlExtent(draftStl.data).size[2] - 150) < 1e-3);
    // 保存していない形は、版の番号を名乗らない
    assert.equal(draftStl.download.suggestedFilename(), 'Planter 01-draft.stl');
    assert.match(draftStl.result, /保存していない形（下書き）/);
    await openDetails(page, 'history');
    await page.locator('.version:not(.current) .link', { hasText: 'この版に戻す' }).first().tap();
    await closeDetails(page);
    assert.equal((await formState(page)).spec.params.height, 210);
    assert.equal((await formState(page)).dirty, false);
    assert.match(await page.locator('#note .note-body').innerText(), /^v2 の形に戻しました/);
    const restored = await exportFromSheet(page, 'stl');
    assert.ok(Math.abs(stlExtent(restored.data).size[2] - 210) < 1e-3);
    assert.equal(restored.download.suggestedFilename(), 'Planter 01-v2.stl');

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
    assert.equal(await page.locator('#collection h2').innerText(), '作品一覧');
    assert.match(await page.locator('.work').first().innerText(), /編集中[\s\S]*Planter 01[\s\S]*鉢カバー ・ 最新 v2/);
    // サムネイルは、保存した設計から描いた実メッシュ（飾りの絵ではない）
    await page.waitForSelector('.work .thumb img');
    const thumb = await page.locator('.work .thumb img').first().evaluate((img) => ({ src: img.src.slice(0, 22), width: img.naturalWidth }));
    assert.equal(thumb.src, 'data:image/png;base64,');
    assert.ok(thumb.width >= 100, `サムネイルの幅 ${thumb.width}`);
    // 削除は行に直接置かず、作品ごとの操作の中にあり、確認を挟む（確認のボタンは何をするかを言う）
    assert.equal(await page.locator('.work button', { hasText: '削除' }).count(), 0);
    await page.getByRole('button', { name: 'Planter 01 の操作' }).tap();
    assert.match(await page.locator('#work-actions-title').innerText(), /Planter 01/);
    await page.locator('#work-delete').tap();
    assert.match(await page.locator('#confirm-text').innerText(), /取り消せません/);
    assert.equal(await page.locator('#confirm-ok').innerText(), 'この作品を削除する');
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
    assert.equal((await exportFromSheet(page, 'stl')).download.suggestedFilename(), 'Spiral-v1.stl');
    const plantId = (await formState(page)).workId;
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work');
    assert.match(await page.locator('.work', { hasText: '編集中' }).innerText(), /Spiral[\s\S]*鉢カバー ・ 最新 v1/);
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
    assert.equal(trayStl.download.suggestedFilename(), 'Tray-draft.stl');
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
    assert.match(await page.locator('#dims-error').innerText(), /注意[\s\S]*底厚が高さに対して厚すぎます/);
    assert.equal((await formState(page)).spec.params.height, 22);
    assert.equal(await page.locator('#o-height').innerText(), '22mm'); // 表示は、適用されている値のまま
    await page.locator('#p-height').dispatchEvent('change');
    assert.equal(await page.locator('#p-height').inputValue(), '22');
    // 指を離しても、戻した理由は読める位置（その項目のすぐ下）に残る
    assert.equal(await page.locator('#dims-error').isVisible(), true);
    assert.match(await page.locator('#dims-error').innerText(), /元の値|戻しました/);
    assert.equal(await page.locator('#p-height + #dims-error').count(), 1);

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
    assert.equal(await page.locator('#save').innerText(), '最初の版（v1）として保存'); // 何が起きるかをボタンが言う
    await page.locator('#save').tap();
    // 理由と次の手は、消えない場所（保存ボタンのすぐ上）に出る。結果が分からないので「エラー」ではなく「注意」の札で示し、読み上げは alert
    await page.waitForSelector('#output-status[role=alert]');
    assert.match(await page.locator('#output-status').innerText(), /^注意[\s\S]*接続できません[\s\S]*結果を確認できませんでした[\s\S]*下書き[\s\S]*もう一度保存/);
    assert.equal(await page.locator('#output-status .badge').innerText(), '注意');
    assert.equal((await formState(page)).workId, null);
    assert.equal(await page.locator('#save').isEnabled(), true);

    // 接続が戻れば、そのまま保存できる
    await page.unroute('**/api/**');
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId && !window.__form.state().dirty);
    assert.match(await page.locator('#output-status').innerText(), /v1 として保存しました/);
    assert.equal(await page.locator('#output-status').getAttribute('role'), 'status');
    assert.equal(await page.locator('#save').isVisible(), false);
    assert.equal((await formState(page)).spec.params.height, 150);
    await page.waitForFunction(() => window.__form.state().online === true);
    assert.match(await page.locator('#ai-state').innerText(), /モック/);
  } finally {
    await context.close();
  }
});

test('エラーと復旧: 一時的な失敗は設計を変えずに再試行でき、予算での停止は再試行を出さず次にできることを示す', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context);
    let failure = { status: 500, code: 'ai_error', message: 'AI の応答を取得できませんでした。' };
    await page.route('**/api/generate', (route) => (failure
      ? route.fulfill({ status: failure.status, contentType: 'application/json', body: JSON.stringify({ error: { code: failure.code, message: failure.message } }) })
      : route.fallback()));
    const before = (await formState(page)).spec;
    await page.fill('#prompt', '高さを150mmに');
    await page.click('#send');
    await page.waitForSelector('#note.error');
    assert.match(await page.locator('#note').innerText(), /エラー[\s\S]*取得できません/); // 色だけでなく文字でも示す
    assert.deepEqual((await formState(page)).spec, before);
    // 制作メモにも同じ内容が残る
    await page.locator('#open-notes').tap();
    assert.match(await page.locator('.msg.error:visible').innerText(), /エラー[\s\S]*取得できません/);
    await page.locator('#close-notes').tap();

    // もう一度送れば通る見込みのある失敗だけ、再試行を出す。再試行しても自分の発言は重複しない
    failure = null;
    assert.equal(await page.locator('#note-action').innerText(), 'もう一度試す');
    await page.locator('#note-action').tap();
    await page.waitForFunction(() => window.__form.state().spec.params.height === 150 && !window.__form.state().busy);
    assert.equal(await page.locator('.msg.error').count(), 0);
    assert.equal(await page.locator('.msg.user').count(), 1);
    assert.deepEqual(await noteChanges(page), ['高さ 190 から 150 mm']);
    assert.equal(await page.locator('#note-action').innerText(), '元に戻す');

    // 予算の上限での停止: もう一度送っても結果は変わらないので再試行は出さず、いま使える操作と再開の条件を示す
    failure = { status: 402, code: 'budget_exceeded', message: '今月の AI 予算の上限に達するため、AI 生成を停止しました。' };
    await page.fill('#prompt', '高さを180mmに');
    await page.click('#send');
    await page.waitForSelector('#note.error');
    assert.equal((await formState(page)).spec.params.height, 150);
    assert.equal(await page.locator('#note-action').isVisible(), false);
    await page.locator('#open-notes').tap();
    const stopped = await page.locator('.msg.error:visible').innerText();
    assert.match(stopped, /エラー[\s\S]*予算の上限[\s\S]*次にできること[\s\S]*保存、書き出しはこのまま使えます[\s\S]*月が替わるか/);
    await page.locator('#close-notes').tap();
    // 止まっていても、手での編集と保存・書き出しは使える
    await openDetails(page, 'dims');
    await page.locator('#p-height').fill('160');
    await page.locator('#p-height').dispatchEvent('change');
    assert.equal((await formState(page)).spec.params.height, 160);
    await closeDetails(page);
    assert.match(await saveFromSheet(page, 1), /v1 として保存しました/);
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

// ---------------------------------------------------------------- 画面構成の受入条件（DESIGN.md v2 の構成 / v3 の配色と是正）

const VIEWPORTS = [[390, 844], [430, 932], [390, 664], [320, 568]];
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
      const head = await boxOf(page, '#work-name'); // 背の低い画面では副題を畳むので、必ず出ている作品名で測る
      const foot = await boxOf(page, '#spec-line');
      const share = (hero.right - hero.left) / width;
      // 背の低い画面でも、見出しを詰めて主役を半分以上の幅に保つ（是正前は 390×664 で 44%、320×568 で 40%）
      assert.ok(tall ? share >= 0.6 && share <= 0.7 : share >= 0.54 && share <= 0.7, `${label}: メッシュの幅の割合 ${share.toFixed(3)}`);
      assert.ok(Math.abs((hero.left + hero.right) / 2 - width / 2) < 3, `${label}: メッシュが中央にない`);
      assert.ok(stage.y + hero.top >= head.y + head.height - 8, `${label}: メッシュが見出しに重なっている`);
      assert.ok(stage.y + hero.bottom <= foot.y + 12, `${label}: メッシュが寸法の行に重なっている`);
      assert.equal((await probe(page)).technical, false); // 方眼は既定で切

      // キャンバスの地はグラデーションで、WebGL は背景を塗らない（メッシュの外は透明）
      assert.match(await page.locator('.stage').evaluate((el) => getComputedStyle(el).backgroundImage), /radial-gradient/);

      // ドック: 余白 22px、墨色の入力欄（角丸 21px）に 44px の送信ボタン。
      // 送れないあいだは塗りを抜いた輪、送れるときは白い塗り（濃淡ではなく形で見分ける）
      const composer = await boxOf(page, '#composer');
      assert.ok(Math.abs(composer.x - 22) < 0.5 && Math.abs(composer.x + composer.width - (width - 22)) < 0.5, `${label}: 入力欄の左右の余白`);
      const composerStyle = () => page.locator('#composer').evaluate((el) => {
        const style = getComputedStyle(el);
        const send = getComputedStyle(document.getElementById('send'));
        return [style.backgroundColor, style.borderTopLeftRadius, send.backgroundColor, send.boxShadow !== 'none', send.width, send.height];
      });
      assert.deepEqual(await composerStyle(), ['rgb(23, 23, 23)', '21px', 'rgba(0, 0, 0, 0)', true, '44px', '44px']);
      await page.fill('#prompt', 'a');
      assert.deepEqual(await composerStyle(), ['rgb(23, 23, 23)', '21px', 'rgb(255, 255, 255)', false, '44px', '44px']);
      await page.fill('#prompt', '');
      if (width === 390 && height === 844) {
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
      assert.equal((await noteChanges(page))[0], '外径 208 から 165 mm');
      // 変更点の行は値の途中で切れない（収まらない分は「ほか n 件」にして全文へ送る）
      assert.equal(await page.locator('#note .note-changes').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true, `${label}: 変更点の行が切れている`);
      // 作品名は「…」で切れていない
      assert.equal(await page.locator('#work-name').evaluate((el) => el.scrollWidth <= el.clientWidth + 3), true, `${label}: 作品名が切れている`);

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
    assert.equal((await noteChanges(page))[0], '外径 208 から 165 mm');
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
    assert.ok((hero.right - hero.left) / 390 >= 0.55, `メッシュの幅 ${hero.right - hero.left}`);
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

test('数値入力: キーボード表示中（模擬）も、すべての寸法の入力欄が 4 つの画面で見えている範囲に残る', async () => {
  // 実機のキーボードは使えないため、visualViewport の高さだけを縮めて同じ経路を通す（高さは各画面の日本語キーボード相当）。
  const KEYBOARD = { '390x844': 336, '430x932': 346, '390x664': 254, '320x568': 253 };
  const raise = (page, keyboard) => page.evaluate((keyboard) => {
    const height = window.innerHeight - keyboard;
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => height });
    window.visualViewport.dispatchEvent(new Event('resize'));
    return height;
  }, keyboard);
  const lower = (page) => page.evaluate(() => { delete window.visualViewport.height; window.visualViewport.dispatchEvent(new Event('resize')); });
  for (const [width, height] of VIEWPORTS) {
    const label = `${width}x${height}`;
    const context = await browser.newContext({ ...iphone, viewport: { width, height }, screen: { width, height } });
    try {
      const { page, problems } = await openApp(context);
      await openDetails(page, 'dims');
      const stageBefore = (await boxOf(page, '.stage')).height;
      const ids = await page.evaluate(() => [...document.querySelectorAll('.control .value')].map((button) => button.id));
      assert.ok(ids.length >= 6, `${label}: 寸法の行が足りない`);
      for (const id of ids) {
        await page.locator(`#${id}`).scrollIntoViewIfNeeded();
        await page.locator(`#${id}`).tap(); // 入力欄に変わってフォーカスが入る → そのあとでキーボードが出る
        const visible = await raise(page, KEYBOARD[label]);
        await settle(page);
        const input = await boxOf(page, '.value-input');
        const body = await boxOf(page, '.details-body');
        assert.ok(input, `${label} ${id}: 入力欄が無い`);
        assert.ok(input.y >= body.y - 0.5 && input.y + input.height <= Math.min(visible, body.y + body.height) + 0.5,
          `${label} ${id}: 入力欄 ${Math.round(input.y)}〜${Math.round(input.y + input.height)} が見えている範囲（シート ${Math.round(body.y)}〜、高さ ${visible}）にない`);
        assert.ok(input.x >= 0 && input.x + input.width <= width + 0.5, `${label} ${id}: 入力欄が横にはみ出している`);
        // 何の値を打っているか（項目名）と、確定して閉じる操作も見えている
        const name = await page.locator(`#${id}`).evaluate((button) => {
          const box = button.closest('.control').querySelector('label').getBoundingClientRect();
          return { y: box.y, bottom: box.bottom };
        });
        assert.ok(name.y >= body.y - 0.5 && name.bottom <= visible + 0.5, `${label} ${id}: 項目名が見えている範囲にない`);
        const close = await boxOf(page, '#close-details');
        assert.ok(close.y >= 0 && close.y + close.height <= visible + 0.5, `${label} ${id}: 「完了」が見えている範囲にない`);
        // AI の入力欄が代わりに出てこない
        assert.equal(await page.locator('#prompt').isVisible(), false, `${label} ${id}: AI の入力欄が出ている`);
        await page.locator('.value-input').press('Escape');
        await lower(page);
        await settle(page);
      }
      // 見えている入力欄に打った値が、そのまま設計に入る
      await page.locator('#o-height').scrollIntoViewIfNeeded();
      await page.locator('#o-height').tap();
      await raise(page, KEYBOARD[label]);
      await settle(page);
      await page.locator('.value-input').fill('152');
      await page.locator('.value-input').press('Enter');
      assert.equal((await formState(page)).spec.params.height, 152);
      // キーボードを閉じると、詳細シートの元の配置（キャンバスの高さ）に戻る
      await lower(page);
      await settle(page);
      assert.equal(await page.locator('#app').evaluate((el) => el.classList.contains('keyboard')), false);
      assert.equal((await boxOf(page, '.stage')).height, stageBefore);
      assert.ok((await probe(page)).coverage > 0.02, `${label}: キャンバスが戻っていない`);
      assert.deepEqual(await overflowing(page), []);
      assert.deepEqual(problems, []);
    } finally {
      await context.close();
    }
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

test('画面構成: 全画面の表示中でも、検証の札を押すと検証の内容が見える', async () => {
  const small = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:', FORM_PRINTER_BUILD_MM: '120,120,120' }, { log: () => {} });
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context, small.url);
    await page.waitForFunction(() => window.__form.state().quality === 'error');
    await page.locator('#open-preview').tap();
    await settle(page);
    assert.equal((await formState(page)).preview, true);
    assert.equal(await page.locator('#quality-note').isVisible(), true); // 全画面でも札は残る
    await page.locator('#quality-note').tap();
    await settle(page);
    // 札を押したら、全画面を抜けて検証の内容が見える（押しても何も出ない状態にしない）
    const state = await formState(page);
    assert.deepEqual([state.mode, state.tab, state.preview], ['details', 'quality', false]);
    assert.equal(await page.locator('#details').isVisible(), true);
    assert.equal(await page.locator('#verdict').isVisible(), true);
    assert.match(await page.locator('.checks li[data-level=error]').first().innerText(), /造形範囲に収まる/);
    // 閉じたあとは通常の画面（下の操作が使える）へ戻る
    await closeDetails(page);
    assert.equal(await page.locator('.dock').isVisible(), true);
  } finally {
    await context.close();
    await small.close();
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

// ---------------------------------------------------------------- DESIGN.md v3 の是正（操作の発見・正確な寸法・結果の伝達）

test('寸法の数値入力: 値を押して正確な数値を入れられ、範囲外・刻み外は理由を示して元の値に戻し、取り消しは 1 回で戻る', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    await openDetails(page, 'dims');
    const value = page.locator('#o-height');
    // 値は押せるボタンで、単位と「押して数値を入力」が読み上げられる
    assert.equal(await value.evaluate((el) => el.tagName), 'BUTTON');
    assert.equal(await value.getAttribute('aria-label'), '高さ 190mm。押して数値を入力');
    const box = await value.boundingBox();
    assert.ok(box.width >= 44 && box.height >= 44, `値のボタンが小さい ${box.width}x${box.height}`);

    // 有効な値: 数字のキーボード（inputmode=decimal）で入れ、Enter で確定。単位は欄の横に出続ける
    await value.tap();
    const input = page.locator('.value-input');
    assert.deepEqual([await input.getAttribute('inputmode'), await input.getAttribute('enterkeyhint')], ['decimal', 'done']);
    assert.equal(await page.locator('.value-edit small').innerText(), 'mm');
    assert.equal(await input.evaluate((el) => document.activeElement === el), true);
    await input.fill('152');
    await input.press('Enter');
    assert.equal((await formState(page)).spec.params.height, 152);
    assert.equal(await page.locator('#o-height').innerText(), '152mm');
    assert.equal(await page.locator('#p-height').inputValue(), '152');
    assert.equal(await page.locator('#dims-error').isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'o-height'); // 確定後は値のボタンへフォーカスが戻る

    // 範囲外: 適用せず、範囲と刻みを添えて理由を出し、表示は元の値のまま
    await page.locator('#o-height').tap();
    await page.locator('.value-input').fill('999');
    await page.locator('.value-input').press('Enter');
    assert.equal((await formState(page)).spec.params.height, 152);
    assert.equal(await page.locator('#o-height').innerText(), '152mm');
    assert.match(await page.locator('#dims-error').innerText(), /注意[\s\S]*範囲外[\s\S]*元の値に戻しました/);
    assert.match(await page.locator('#dims-error').innerText(), /〜[\s\S]*mm/);

    // 刻み外: 勝手に丸めず、指定できないことと近い値を伝える
    await page.locator('#o-wall').tap();
    await page.locator('.value-input').fill('2.5');
    await page.locator('.value-input').press('Enter');
    assert.equal((await formState(page)).spec.params.wall, 2.4);
    assert.match(await page.locator('#dims-error').innerText(), /0\.2 mm 刻み[\s\S]*2\.5[\s\S]*近い値は 2\.4/);
    assert.equal(await page.locator('#p-wall + #dims-error').count(), 1); // 理由は、その項目のすぐ下に出る

    // 全角の数字と小数点のカンマ、単位つきの入力も受け付ける
    await page.locator('#o-wall').tap();
    await page.locator('.value-input').fill('３，２mm');
    await page.locator('.value-input').press('Enter');
    assert.equal((await formState(page)).spec.params.wall, 3.2);
    assert.equal(await page.locator('#dims-error').isVisible(), false);

    // Esc は何も変えずに閉じる（シートごと閉じない）
    await page.locator('#o-height').tap();
    await page.locator('.value-input').fill('120');
    await page.locator('.value-input').press('Escape');
    assert.equal((await formState(page)).spec.params.height, 152);
    assert.equal((await formState(page)).mode, 'details');
    assert.equal(await page.locator('.value-input').count(), 0);

    // 設計として成立しない組み合わせ（検証で弾かれる）も、理由を出して戻す
    await page.locator('#o-base').tap();
    await page.locator('.value-input').fill('8');
    await page.locator('.value-input').press('Enter');
    await page.locator('#o-height').tap();
    await page.locator('.value-input').fill('60');
    await page.locator('.value-input').press('Enter');
    const afterInvalid = (await formState(page)).spec.params;
    if (afterInvalid.height !== 60) assert.equal(await page.locator('#dims-error').isVisible(), true);

    // 数値入力 1 回は、取り消し 1 回で戻る（途中の値が履歴に残らない）
    await closeDetails(page);
    const now = (await formState(page)).spec.params;
    await page.locator('#open-menu').tap();
    await page.locator('#undo').tap();
    const undone = (await formState(page)).spec.params;
    assert.notDeepEqual(undone, now);
    assert.equal(Object.keys(now).filter((key) => now[key] !== undone[key]).length, 1);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('数値入力の是正: 範囲は入力中に見え、通らない値のまま「完了」を押すと閉じずに理由を示し、負の値は ± で入れられる', async () => {
  const context = await browser.newContext({ ...iphone, viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 } });
  try {
    const { page, problems } = await openApp(context);
    await openDetails(page, 'dims');
    const before = (await formState(page)).spec.params;
    // 入力できる範囲と刻みは、失敗する前から入力欄の下に見えている。負の値を取らない項目に ± は出さない
    await page.locator('#o-height').tap();
    assert.match(await page.locator('.value-range').innerText(), /範囲 50〜240 mm、1 mm 刻み/);
    assert.equal(await page.locator('.value-input').getAttribute('aria-describedby'), 'r-height');
    assert.equal(await page.locator('.sign').count(), 0);
    // 範囲外の値を入れたまま「完了」: シートは閉じず、理由がその場に出る（値は変わらない）
    await page.locator('.value-input').fill('999');
    await page.locator('#close-details').tap();
    assert.equal((await formState(page)).mode, 'details');
    assert.equal(await page.locator('#dims-error').isVisible(), true);
    assert.match(await page.locator('#dims-error').innerText(), /注意[\s\S]*999 mm は範囲外[\s\S]*元の値に戻しました/);
    assert.equal((await formState(page)).spec.params.height, before.height);
    assert.equal(await page.locator('.value-range').count(), 0); // 入力が終われば範囲の行は消える
    // 通る値なら、「完了」1 回で適用して閉じる
    await page.locator('#o-height').tap();
    await page.locator('.value-input').fill('152');
    await page.locator('#close-details').tap();
    await settle(page);
    assert.equal((await formState(page)).mode, 'studio');
    assert.equal((await formState(page)).spec.params.height, 152);
    // 開き直したとき、前の理由は残っていない
    await openDetails(page, 'dims');
    assert.equal(await page.locator('#dims-error').isVisible(), false);
    // Enter で拒否された理由も、閉じて開き直せば持ち越さない（2 回目の「完了」は閉じる）
    await page.locator('#o-height').tap();
    await page.locator('.value-input').fill('999');
    await page.locator('.value-input').press('Enter');
    assert.equal(await page.locator('#dims-error').isVisible(), true);
    await closeDetails(page);
    assert.equal((await formState(page)).mode, 'studio');
    await openDetails(page, 'dims');
    assert.equal(await page.locator('#dims-error').isVisible(), false);

    // 負の値を取れる項目（ねじれ −60〜60°）: 数字キーボードにマイナスが無くても、± で符号を切り替えられる
    await page.locator('#o-twist').scrollIntoViewIfNeeded();
    await page.locator('#o-twist').tap();
    assert.match(await page.locator('.value-range').innerText(), /範囲 -60〜60 °、1 ° 刻み（± で符号を切替）/);
    const sign = await boxOf(page, '.sign');
    assert.ok(sign.width >= 44 && sign.height >= 44, `± が小さい ${sign.width}x${sign.height}`);
    assert.match(await page.locator('.sign').getAttribute('aria-label'), /符号を切り替える（いまはプラス）/);
    await page.locator('.sign').tap();
    assert.equal(await page.locator('.value-input').inputValue(), `-${before.twist}`);
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'value-input'); // 入力は続いている
    assert.match(await page.locator('.sign').getAttribute('aria-label'), /いまはマイナス/);
    await page.locator('.sign').tap();
    assert.equal(await page.locator('.value-input').inputValue(), String(before.twist));
    await page.locator('.sign').tap();
    await page.locator('.value-input').press('Enter');
    assert.equal((await formState(page)).spec.params.twist, -before.twist);
    assert.equal(await page.locator('#o-twist').innerText(), `-${before.twist}°`);
    assert.deepEqual(await overflowing(page), []);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('待機と中断: 返答を待つ間は経過秒数を出し、「止める」で取り消すと何も適用せず、あとから届いた返答も適用しない', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    let hold = true;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let calls = 0;
    await page.route('**/api/generate', async (route) => {
      calls += 1;
      if (hold) await gate;
      try { await route.fallback(); } catch { /* 取り消された要求は、返す相手がいない */ }
    });
    const before = (await formState(page)).spec;
    await page.fill('#prompt', '高さを150mmに');
    await page.click('#send');
    await page.waitForFunction(() => window.__form.state().busy);
    // 送った直後は「止める」を受け付けない（二度押しで取り消さない）。無効の間は aria-disabled で伝わる
    assert.equal(await page.locator('#send').getAttribute('aria-disabled'), 'true');
    assert.doesNotMatch(await page.locator('#send').getAttribute('aria-label'), /^止める/);
    const grace = await boxOf(page, '#send');
    await page.touchscreen.tap(grace.x + grace.width / 2, grace.y + grace.height / 2); // 無効の間は Playwright の tap() が待つので、座標で押す
    await page.waitForTimeout(150);
    assert.equal((await formState(page)).busy, true);
    assert.equal(await page.locator('.msg.system').count(), 0);
    // 待っている間: 送信ボタンは「止める」になり、押せる。経過した秒数が出る
    assert.equal(await page.locator('#note').getAttribute('aria-busy'), 'true');
    await page.waitForFunction(() => /考えています…（\d+ 秒）/.test(document.getElementById('note').textContent));
    const stop = await boxOf(page, '#send');
    assert.ok(stop.width >= 44 && stop.height >= 44);
    // 1 秒を過ぎたら、1 回で止まる
    await page.waitForTimeout(1500);
    assert.equal(await page.locator('#send').getAttribute('aria-disabled'), null);
    assert.match(await page.locator('#send').getAttribute('aria-label'), /止める/);
    assert.equal(await page.locator('#send').isEnabled(), true);
    // 止める: すぐ元の状態に戻り、何も適用されない
    await page.locator('#send').tap();
    await page.waitForFunction(() => !window.__form.state().busy);
    assert.deepEqual((await formState(page)).spec, before);
    assert.match(await page.locator('#note').innerText(), /未適用[\s\S]*止めました。この指示は適用していません/);
    assert.equal(await page.locator('#send').getAttribute('aria-label'), '送信');
    assert.equal(await page.locator('#note').getAttribute('aria-busy'), null);
    assert.equal(await page.locator('#prompt').isEditable(), true);
    // 止めたあとでサーバーが返答しても、形は変わらない
    release();
    await page.waitForTimeout(400);
    assert.deepEqual((await formState(page)).spec, before);
    assert.equal(await page.locator('.msg.assistant').count(), 0);
    assert.equal(await page.locator('.msg.pending').count(), 0);
    // 同じ指示はもう一度送れ、今度は適用される（自分の発言は重複しない）
    hold = false;
    assert.equal(await page.locator('#note-action').innerText(), 'もう一度試す');
    await page.locator('#note-action').tap();
    await page.waitForFunction(() => window.__form.state().spec.params.height === 150 && !window.__form.state().busy);
    assert.equal(await page.locator('.msg.user').count(), 1);
    assert.equal(calls, 2);
    assert.deepEqual(problems.filter((text) => !/Failed to load resource|ERR_ABORTED|ERR_FAILED/.test(text)), []);
  } finally {
    await context.close();
  }
});

test('送信の二度押し: 120ms 間隔で 2 回押しても、送った指示は取り消されず適用される', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context);
    await page.route('**/api/generate', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      try { await route.fallback(); } catch { /* 中断された要求 */ }
    });
    await page.fill('#prompt', '高さを150mmに');
    const box = await boxOf(page, '#send');
    const press = () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await press();
    await page.waitForTimeout(120);
    await press();
    await page.waitForFunction(() => window.__form.state().spec.params.height === 150 && !window.__form.state().busy);
    assert.equal(await page.locator('.msg.system').count(), 0);
    assert.equal(await page.locator('.msg.assistant').count(), 1);
  } finally {
    await context.close();
  }
});

test('エラーと復旧の是正: 古い失敗の「もう一度試す」は残さず、上限で止まっている間は要求を出さずに案内し、解除されたら戻る', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page } = await openApp(context);
    let failure = { status: 500, code: 'ai_error', message: 'AI の応答を取得できませんでした。' };
    let calls = 0;
    await page.route('**/api/generate', (route) => {
      calls += 1;
      return failure
        ? route.fulfill({ status: failure.status, contentType: 'application/json', body: JSON.stringify({ error: { code: failure.code, message: failure.message } }) })
        : route.fallback();
    });
    await page.fill('#prompt', '高さを20mm高くして');
    await page.click('#send');
    await page.waitForSelector('#note.error');
    assert.equal(await page.locator('.msg.error .link').count(), 1);
    // 別の指示が通ったら、古い失敗は文字だけにする（あとから押して、いまの形へ当時の指示を送らせない）
    failure = null;
    await say(page, '色をテラコッタに');
    assert.equal(await page.locator('.msg.error').count(), 1);
    assert.equal(await page.locator('.msg.error .link').count(), 0);
    assert.equal(await page.locator('#note-action').innerText(), '元に戻す');

    // 予算の上限で止まったあと: 入力欄の案内文が変わり、送っても要求は出ない（打った文は消さない）
    failure = { status: 402, code: 'budget_exceeded', message: '今月の AI 予算の上限に達するため、AI 生成を停止しました。' };
    await page.fill('#prompt', '高さを180mmに');
    await page.click('#send');
    await page.waitForSelector('#note.error');
    assert.match(await page.locator('#prompt').getAttribute('placeholder'), /今月の AI は停止中/);
    const sent = calls;
    await page.fill('#prompt', '高さを170mmに');
    assert.equal(await page.locator('#send').isDisabled(), true);
    await page.locator('#prompt').press('Enter');
    await page.waitForSelector('#toast:not([hidden])');
    assert.match(await page.locator('#toast').innerText(), /予算の上限で止まっています[\s\S]*「編集」から/);
    assert.equal(calls, sent);
    // 停止中であることは状態の行にも出る（文を打っても、手で寸法を変えても残る）
    assert.match(await page.locator('#ai-state').innerText(), /AI 停止中/);
    assert.equal(await page.locator('#prompt').inputValue(), '高さを170mmに');
    assert.equal((await formState(page)).busy, false);
    // サーバーの予算が変わったことを確かめられたら（入力欄に触れたときに確認する）、元に戻る
    failure = null;
    await page.route('**/api/health', async (route) => {
      const response = await route.fetch();
      const health = await response.json();
      health.budget.monthlyBudgetUsd += 10;
      return route.fulfill({ response, json: health });
    });
    await page.locator('#open-menu').focus();
    await page.locator('#prompt').focus();
    await page.waitForFunction(() => document.getElementById('prompt').placeholder === '形や寸法を伝える…');
    assert.equal(await page.locator('#send').isEnabled(), true);
    await page.click('#send');
    await page.waitForFunction(() => window.__form.state().spec.params.height === 170 && !window.__form.state().busy);
  } finally {
    await context.close();
  }
});

test('表示の是正: 拡大しても検証の知らせと作品名が埋もれず、全画面を閉じると視点が戻り、書き出しの成功を「エラー」と呼ばない', async () => {
  const context = await browser.newContext({ ...iphone, viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 }, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context);
    await say(page, '直径20cmの鉢カバー、高さ5cm、色はチャコール');
    await page.waitForFunction(() => window.__form.state().quality === 'warn');
    // 返答が届いたら、回転の手がかりは引っ込める（モデルや検証の知らせに重ね続けない）
    assert.equal(await page.locator('#gesture-hint').isVisible(), false);
    // 検証の知らせは白い札の上（暗い色のモデルが下に来ても読める）。押せる範囲は 44px 以上
    const pill = await page.locator('#quality-note .note-pill').evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.equal(pill, 'rgb(255, 255, 255)');
    const note = await boxOf(page, '#quality-note');
    assert.ok(note.width >= 44 && note.height >= 44);
    const backing = () => page.locator('#work-name').evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.equal(await backing(), 'rgba(0, 0, 0, 0)'); // 既定の倍率では、作品名に地を敷かない
    const home = (await probe(page)).view;
    await page.locator('#view').focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press('+');
    await page.waitForSelector('#app[data-zoomed]');
    assert.equal(await backing(), 'rgba(255, 255, 255, 0.92)'); // 拡大中は、作品名・副題・寸法に白い地を敷く
    assert.equal(await page.locator('#spec-line').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(255, 255, 255, 0.92)');
    await page.keyboard.press('0');
    await page.waitForSelector('#app:not([data-zoomed])');

    // 全画面で拡大・回転しても、閉じれば入る前の視点に戻る
    await page.keyboard.press('ArrowRight');
    const entered = (await probe(page)).view;
    assert.notDeepEqual(entered, home);
    await page.locator('#open-preview').tap();
    await settle(page);
    await page.locator('#view').focus();
    for (let i = 0; i < 4; i++) await page.keyboard.press('+');
    assert.ok((await probe(page)).view.zoom > 1.5);
    await page.locator('#close-preview').tap();
    await settle(page);
    assert.deepEqual((await probe(page)).view, entered);
    // 拡大したまま形の種類が変わったら、視点を既定に戻して新しい形の全体を見せる
    await page.locator('#view').focus();
    for (let i = 0; i < 4; i++) await page.keyboard.press('+');
    await say(page, 'この鉢に合う受け皿を作って');
    const saucer = await probe(page);
    assert.deepEqual(saucer.view, home);
    const canvas = await boxOf(page, '#view');
    assert.ok(saucer.bounds.left > 0 && saucer.bounds.right < canvas.width && saucer.bounds.top > 0 && saucer.bounds.bottom < canvas.height, '新しい形がキャンバスからはみ出している');
    // 名前を付けていない作品では、変更点に「名前 鉢カバー → 受け皿」を出さない（見出しの呼び名 Saucer と食い違うため）
    await page.locator('#open-notes').tap();
    const changes = await page.locator('.msg.assistant').last().locator('.changes').innerText();
    assert.match(changes, /形[\s\S]*鉢カバー[\s\S]*受け皿/);
    assert.doesNotMatch(changes, /名前/);
    await page.locator('#close-notes').tap();

    // 検証に問題が残る形の書き出し: 成功は「エラー」と呼ばず、「問題あり」の札と「…のまま書き出しました」で示す
    await say(page, '鉢カバー 直径60mm 高さ50mm 肉厚5mm 模様の深さ8mm リブ48本 ねじれ60');
    await page.waitForFunction(() => window.__form.state().quality === 'error');
    await page.locator('#open-output').tap();
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-stl').tap()]);
    await download.path();
    await page.waitForSelector('#output-result:not([hidden])');
    const result = await page.locator('#output-result').innerText();
    assert.match(result, /問題あり[\s\S]*-draft\.stl を、検証の問題 \d 件のまま書き出しました[\s\S]*保存していない形（下書き）/);
    assert.doesNotMatch(result, /エラー/);
    // 保存したら、保存前に書き出した結果（「保存していない形」）は残さない
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().versions === 1 && !window.__form.state().dirty);
    assert.equal(await page.locator('#output-result').isVisible(), false);
    assert.match(await page.locator('#output-status').innerText(), /v1 として保存しました/);
    await page.locator('#close-output').tap();

    // 保存済みの作品で形を切り替えると別の下書きになる。そのことを通常の画面のメモで言う。トレーの選択肢の見出しは「サイズ」
    const saved = await page.locator('#work-name').innerText();
    await openDetails(page, 'dims');
    assert.equal(await page.locator('#preset-label').innerText(), '模様');
    await page.locator('#type-switch [data-type="tray"]').tap();
    assert.equal(await page.locator('#preset-label').innerText(), 'サイズ');
    await closeDetails(page);
    const title = saved.replace(/[.。]$/, '');
    assert.ok((await page.locator('#note').innerText()).includes(`新しい作品として始めました（元の「${title}」は保存済みのまま）`), await page.locator('#note').innerText());
    assert.equal((await formState(page)).workId, null);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('320×568 の是正: ドックの見出しを省略記号で切らず、作品一覧の長い名前と種類・版・日付は折り返して読める', async () => {
  const context = await browser.newContext({ ...iphone, viewport: { width: 320, height: 568 }, screen: { width: 320, height: 568 } });
  try {
    const { page, problems } = await openApp(context);
    const clipped = (selector) => page.locator(selector).evaluateAll((els) => els.filter((el) => el.offsetParent && el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent));
    // 起動直後（メモの横は「例を見る」）と、失敗の直後（「もう一度試す」）のどちらでも、見出しは切れない
    assert.equal(await page.locator('#note-action').innerText(), '例を見る');
    assert.deepEqual(await clipped('.dock-head h2, .dock-head .label-text, #note-action, #open-notes'), []);
    let fail = true;
    await page.route('**/api/generate', (route) => (fail
      ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'ai_error', message: 'AI の応答を取得できませんでした。' } }) })
      : route.fallback()));
    await page.fill('#prompt', '高さを150mmに');
    await page.click('#send');
    await page.waitForSelector('#note.error');
    assert.equal(await page.locator('#note-action').innerText(), 'もう一度試す');
    assert.deepEqual(await clipped('.dock-head h2, .dock-head .label-text, #note-action, #open-notes'), []);
    fail = false;

    // 長い名前の作品: 一覧では 3 行まで折り返し、種類・版・日付の行は切らない
    const name = '玄関に置く大きな観葉植物の鉢カバー';
    const spec = { ...(await formState(page)).spec, name };
    const created = await page.request.post(`${server.url}/api/works`, { data: { spec, source: 'manual', prompt: null, reply: null } });
    assert.equal(created.status(), 201);
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.work .work-title');
    const row = await page.locator('.work').first().evaluate((el) => {
      const title = el.querySelector('.work-title');
      const small = el.querySelector('.open small');
      return { lines: Math.round(title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight)), titleClipped: title.scrollHeight > title.clientHeight + 1, smallClipped: small.scrollWidth > small.clientWidth + 1, text: title.textContent };
    });
    assert.ok(row.lines >= 2 && row.lines <= 3, `折り返しの行数 ${row.lines}`); // 320 幅では 3 行まで使って全文を見せる
    assert.deepEqual({ ...row, lines: 0 }, { lines: 0, titleClipped: false, smallClipped: false, text: name });
    assert.deepEqual(await overflowing(page), []);
    assert.deepEqual(problems.filter((text) => !/Failed to load resource/.test(text)), []);
  } finally {
    await context.close();
  }
});

test('操作の発見: 初回だけ回転・拡大の手がかりを出し、全画面プレビューは 1 回で入って確実に戻れる', async () => {
  const context = await browser.newContext({ ...iphone, viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 } });
  try {
    const { page, problems } = await openApp(context);
    // 手がかりは文字で出て、操作の邪魔をしない（押せない）
    assert.equal(await page.locator('#gesture-hint').innerText(), 'ドラッグで回転 ・ ピンチで拡大');
    assert.equal(await page.locator('#gesture-hint').evaluate((el) => getComputedStyle(el).pointerEvents), 'none');
    const canvas = await page.locator('#view').boundingBox();
    const center = { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height / 2 };
    await touchDrag(page, center, { x: center.x + 60, y: center.y + 10 });
    assert.equal(await page.locator('#gesture-hint').isVisible(), false);
    // 一度動かしたら、次からは出さない
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true);
    assert.equal(await page.locator('#gesture-hint').isVisible(), false);

    // 全画面プレビュー: 主役が大きくなり、下の操作は隠れて触れない。閉じる操作は 44px 以上
    const normal = (await probe(page)).bounds;
    await page.locator('#open-preview').tap();
    await settle(page);
    assert.equal((await formState(page)).preview, true);
    const big = (await probe(page)).bounds;
    assert.ok((big.right - big.left) / 390 >= 0.8, `プレビュー中のメッシュの幅 ${((big.right - big.left) / 390).toFixed(3)}`);
    assert.ok(big.right - big.left > normal.right - normal.left);
    assert.equal(await page.locator('.dock').isVisible(), false);
    assert.equal(await page.locator('#studio').evaluate((el) => el.inert), true);
    const close = await page.locator('#close-preview').boundingBox();
    assert.ok(close.width >= 44 && close.height >= 44);
    assert.equal(await page.locator('#close-preview').getAttribute('aria-label'), '全画面表示を閉じる'); // × の形 + 読み上げ名
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'close-preview');
    assert.equal(await page.locator('#spec-line').isVisible(), true); // 寸法は出したまま
    assert.deepEqual(await overflowing(page), []);
    // Esc でも戻れ、フォーカスは入口へ戻る
    await page.keyboard.press('Escape');
    await settle(page);
    assert.equal((await formState(page)).preview, false);
    assert.equal(await page.locator('.dock').isVisible(), true);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'open-preview');
    // メニューからも入れ、閉じるボタンで戻れる
    await page.locator('#open-menu').tap();
    await page.locator('#menu-preview').tap();
    await settle(page);
    assert.equal((await formState(page)).preview, true);
    await page.locator('#close-preview').tap();
    await settle(page);
    assert.equal((await formState(page)).preview, false);
    assert.deepEqual((await probe(page)).bounds, normal);

    // キーボードだけでも回転・拡大・リセットができる
    await page.locator('#view').focus();
    const before = await probe(page);
    await page.keyboard.press('ArrowRight');
    assert.notEqual((await probe(page)).view.yaw, before.view.yaw);
    await page.keyboard.press('+');
    assert.ok((await probe(page)).view.zoom > before.view.zoom);
    await page.keyboard.press('0');
    assert.deepEqual((await probe(page)).view, before.view);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('結果の伝達: 変わらなかった指示は「変更なし」と示し、保存・書き出しは対象と結果をシートに残して二重に実行しない', async () => {
  const context = await browser.newContext({ ...iphone, acceptDownloads: true });
  try {
    const { page, problems } = await openApp(context);
    // 解釈できなかった指示: 形は変わらず、「変更なし」の札で分かる。取り消しの操作は出さない
    const before = (await formState(page)).spec;
    await say(page, 'いい感じにして');
    assert.deepEqual((await formState(page)).spec, before);
    assert.match(await page.locator('#note .badge').innerText(), /変更なし/);
    assert.deepEqual(await noteChanges(page), []);
    assert.equal(await page.locator('#note-action').isVisible(), false);
    // すでにその値の指示は「結び付けられませんでした」ではなく、すでにその値だと答える。保存の頼みごとには場所を示す
    const same = await say(page, `高さを${before.params.height}mmに`);
    assert.match(same, /すでにその値です/);
    assert.doesNotMatch(same, /結び付けられません/);
    assert.deepEqual((await formState(page)).spec, before);
    assert.match(await say(page, '保存して'), /保存と書き出しは「保存・書き出し」/);
    assert.deepEqual((await formState(page)).spec, before);

    await say(page, '高さを150mmに');
    // 対象の行: 作品名 / 状態 / 寸法。保存前は v1 になることを言う
    await page.locator('#open-output').tap();
    assert.match(await page.locator('#output-target').innerText(), /「Spiral」[\s\S]*未保存[\s\S]*Ø 208 × H 150 mm/);
    assert.match(await page.locator('#output-status').innerText(), /まだ保存していません[\s\S]*v1/);
    assert.deepEqual(await page.locator('#output h3').allInnerTexts().then((texts) => texts.map((text) => text.split('\n')[0].trim())), ['保存', '書き出し']);
    // 保存: 応答を止めているあいだはボタンが「保存中…」で押せず、書き出しも止まる。2 回押しても版は 1 つ
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let posts = 0;
    await page.route('**/api/works', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      posts += 1;
      await gate;
      return route.fallback();
    });
    await page.locator('#save').tap();
    await page.waitForFunction(() => document.getElementById('save').textContent === '保存中…');
    assert.equal(await page.locator('#save').isDisabled(), true);
    assert.equal(await page.locator('#export-stl').isDisabled(), true);
    await page.locator('#save').evaluate((el) => el.click());
    release();
    await page.waitForFunction(() => window.__form.state().versions === 1 && !window.__form.state().dirty);
    await page.unroute('**/api/works');
    assert.equal(posts, 1);
    assert.match(await page.locator('#output-status').innerText(), /「Spiral」を v1 として保存しました/);
    assert.match(await page.locator('#output-target').innerText(), /v1/);
    // 書き出しの結果はシートに残る: ファイル名・大きさ・面の数・どの版の形か・検証の結果。印刷できるとは言わない
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-stl').tap()]);
    await page.waitForSelector('#output-result:not([hidden])');
    assert.equal(download.suggestedFilename(), 'Spiral-v1.stl');
    const result = await page.locator('#output-result').innerText();
    assert.match(result, /Spiral-v1\.stl[\s\S]*Ø 208 × H 150 mm[\s\S]*面[\s\S]*v1 と同じ形/);
    assert.doesNotMatch(result + await page.locator('#output-quality').innerText(), /印刷できます|印刷可能/);
    assert.equal(await page.locator('#output').evaluate((el) => el.open), true); // 続けて GLB も出せる
    await page.locator('#close-output').tap();

    // 変更すると、次の保存が v2 になること（v1 は残ること）を言う
    await say(page, '高さを160mmに');
    await page.locator('#open-output').tap();
    assert.equal(await page.locator('#save').innerText(), 'v2 として保存');
    assert.match(await page.locator('#output-status').innerText(), /v2 として履歴に残ります（v1 も残ります）/);
    assert.match(await page.locator('#output-target').innerText(), /変更あり/);
    await page.locator('#close-output').tap();
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});

test('作品一覧: 空のときは作る操作 1 つだけを見せ、未保存の下書きは一覧の前に示す。素材と色の選択は矢印キーで動く', async () => {
  const empty = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:' }, { log: () => {} });
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context, empty.url);
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.empty-state');
    assert.match(await page.locator('.empty-state').innerText(), /保存した作品はまだありません/);
    // サンプル（別の見出しの下の選択肢）を除いて、作品の一覧としての操作は 1 つだけ
    assert.equal(await page.locator('#collection button:visible:not(#close-collection):not(#open-assets):not(.sample .open)').count(), 1);
    assert.equal(await page.locator('#open-assets').isVisible(), true, '生成したメッシュへの入口は、作品の操作とは別の末尾の 1 行');
    assert.equal(await page.locator('#sample-list .sample .open').count(), 6);
    assert.equal(await page.locator('#empty-create').innerText(), '作品をつくる');
    assert.deepEqual(await overflowing(page), []);
    await page.locator('#empty-create').tap();
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'prompt');

    // 未保存の下書きがあるときは、一覧に無い理由が分かる 1 行を出す
    await say(page, '高さを150mmに');
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.draft-row');
    assert.match(await page.locator('.draft-row').innerText(), /編集中 ・ 未保存の下書き[\s\S]*Spiral ・ Ø 208 × H 150 mm/);
    await page.locator('.draft-row').tap();
    assert.equal(await page.locator('#collection').evaluate((el) => el.open), false);

    // 素材（ラジオ）は矢印キーで選択が動き、選択は aria-checked と形（枠）で分かる
    await openDetails(page, 'material');
    const checked = () => page.locator('#panel-material [role=radio][aria-checked=true]').first().innerText();
    const first = await checked();
    await page.locator('#panel-material [role=radio][aria-checked=true]').first().focus();
    await page.keyboard.press('ArrowRight');
    assert.notEqual(await checked(), first);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-checked')), 'true');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await checked(), first);
    // 色の見本は作品のデータ（自由な色）で、画面の無彩色の規則の外にある
    const swatch = await page.locator('#panel-material [role=radio][style*="--swatch"], #panel-material .swatch').first().evaluate((el) => getComputedStyle(el).getPropertyValue('--swatch') || getComputedStyle(el).backgroundColor);
    assert.ok(swatch, '色の見本が無い');
    await closeDetails(page);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
    await empty.close();
  }
});

test('タッチ操作の中断: 「元に戻す」のあとにつまみを動かしてスクロールへ移っても、「やり直す」は失われない', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    await openDetails(page, 'dims');
    await page.locator('#p-height').fill('160');
    await page.locator('#p-height').dispatchEvent('change');
    await closeDetails(page);
    await page.locator('#open-menu').tap();
    await page.locator('#undo').tap();
    assert.equal((await formState(page)).spec.params.height, 190);
    assert.equal(await page.locator('#redo').isDisabled(), false);
    if (await page.locator('#close-menu').isVisible()) await page.locator('#close-menu').tap();
    await openDetails(page, 'dims');
    // つまみの上でタッチ開始 → 値が動く（input）→ ブラウザがスクロールに切り替える（pointercancel）
    await page.locator('#p-height').evaluate((el) => {
      const box = el.getBoundingClientRect();
      const ratio = (Number(el.value) - Number(el.min)) / (Number(el.max) - Number(el.min));
      const init = { pointerType: 'touch', clientX: box.left + 12 + ratio * (box.width - 24), clientY: box.top + box.height / 2, bubbles: true };
      el.dispatchEvent(new PointerEvent('pointerdown', init));
      el.value = '170';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new PointerEvent('pointercancel', init));
    });
    assert.equal((await formState(page)).spec.params.height, 190, '中断した操作の値は適用しない');
    assert.equal(await page.locator('#redo').isDisabled(), false, '「やり直す」が残っている');
    await closeDetails(page);
    await page.locator('#open-menu').tap();
    await page.locator('#redo').tap();
    assert.equal((await formState(page)).spec.params.height, 160);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
});
