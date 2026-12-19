// 「作品に保存」の再保存の、foreign（確かめられなかった v(N+1)）のあとの「いまの確認結果と同じか確かめる」の通し確認（試験 FS1〜FS22）。gen-mesh-restate-2.test.js の続きの場面を、1 ファイルあたりの所要を伸ばさないよう別のファイルにしたもの。
// 実サーバー（一時ポート・メモリ上の DB・モック）に対して行い、失敗の再現にだけ route を使う。鍵・外部通信なし。Chromium による模擬で、実機 Safari の確認ではない。共通の補助は gen-mesh-save-helpers.js。
// ファイルごとに別のプロセス・別のサーバーで走るので、試験どうしは互いの状態に頼らない。
import test, { after, before } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setup, teardown, verifyButton, inBody, SMALL, rdb, FORBIDDEN, json, post, getJson, tokenOf, putOps, SCALE, makeAsset, openApp, ready, box, text, settled, openAsset, openReady, saveButton, pressSave, resultText, waitResult, addOrient, holdSaveResponse, toastText, RESTATE_UNSURE_TOAST, RESTATE_PENDING_TOAST, RESTATE_NONE_TOAST, RESTATE_UNREAD_TOAST, clearToast, backToDesign, reopen, loseResponseAfter, rewrite, breakVersion, PRINTER_B, withPrinter, mismatchScene, withPrinterC, withShape, goButton, cancelButton, offerShown, versionsOf, GO3, DOWN, noOfferWords, SERVER_ERR, reopenFromListAndLeave } from './gen-mesh-save-helpers.js';

before(setup);
after(teardown);

// gen-mesh-restate-2.test.js で使っている補助のうち、この試験が使うもの（そちらはファイルの中のもので、共有していないため同じ定義を置く）
const FOREIGN_ROW = '作品の v3 と同じ加工です（v3 に記録された確認結果・プリンターが、いまと同じかは確かめられていません）。';
const FOREIGN_LINE = 'v3 と同じ加工・STL / GLB を書き出せます';
const mesh = (page) => page.locator('#mesh-ops').innerText();
const saveLine = (page) => page.locator('#ops-save').innerText();
const insertCopy = (workId, fromSeq, toSeq) => {
  const row = rdb.prepare('SELECT * FROM mesh_versions WHERE work_id = ? AND seq = ?').get(workId, fromSeq);
  rdb.prepare('INSERT INTO mesh_versions (id, work_id, seq, asset_id, original_sha256, token, shape, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(randomUUID(), workId, toSeq, row.asset_id, row.original_sha256, row.token, row.shape, row.snapshot_json, row.created_at);
};
const verifyStatus = (page) => { const box = { status: null }; page.on('response', (res) => { if (/\/save$/.test(res.url()) && res.request().method() === 'POST') box.status = res.status(); }); return box; };
const readFails = (page) => page.route('**/api/gen/mesh-works/*', (route) => route.abort('connectionreset'));
const readFailsAfterSave = (page) => page.route('**/save', async (route) => {
  const res = await route.fetch();
  await readFails(page);
  await route.fulfill({ response: res });
});

// ---- foreign のあとの行き止まり: 「いまの確認結果と同じか確かめる」（押したときだけ、通常の保存を 1 回送る）----
// 200 created:false（応答の版が v(N+1) の id・番号と合う）→ 内容が同じと分かる（「この再保存の版だった」とは言わない）／409 version_mismatch → 既存の違いの案内／それ以外 → 読み直した事実だけ

const sameButton = (page) => page.locator('#ops-same-go');
const normalPosts = (saves) => saves.filter((body) => !Object.hasOwn(body, 'restate'));
const SAME_HINT = 'v3 の記録と、いまの確認結果を照らし合わせます。押しただけでは版は増えません。';
const SAME_FOUND = 'v3 に記録された内容は、いまの確認結果と同じでした。新しい版は作っていません。';
const SAME_MOVED = '作品または形が、別の画面で変わりました。v3 がいまの確認結果と同じかは確かめられていません。';

/**
 * foreign の場面。再保存の応答を失い（v3 が書かれる）、その版を別の確認結果に書き換えて「確かめる」→ foreign（R3 と同じ）。
 * same: true なら、そのあと v3 を書かれたときの内容に戻す（いまの確認結果と同じ内容の v3）。false なら v3 はプリンター C の記録のまま（いまと違う）。
 */
async function foreignScene(page, { same = false } = {}) {
  const a = await mismatchScene(page, withPrinter);
  return foreignAfter(page, a, same);
}
async function foreignAfter(page, a, same) {
  await pressSave(page);
  await offerShown(page);
  let original = null;
  await loseResponseAfter(page, async () => {
    original = rdb.prepare('SELECT snapshot_json, shape FROM mesh_versions WHERE work_id = ? AND seq = 3').get(a.workId);
    rewrite(a.workId, 3, withPrinterC);
  });
  await goButton(page).tap();
  await waitResult(page, /この再保存による版かどうかは確かめられていません/);
  await page.unroute('**/save');
  await verifyButton(page).tap();
  await waitResult(page, /この再保存の版かは確かめられませんでした/);
  if (same) rdb.prepare('UPDATE mesh_versions SET snapshot_json = ?, shape = ? WHERE work_id = ? AND seq = 3').run(original.snapshot_json, original.shape, a.workId);
  return a;
}

test('FS1. foreign のあと、「いまの確認結果と同じか確かめる」が出る。補足は何が起きるかを言い、押すまで送らない（待機・開き直し）', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await foreignScene(page);
    assert.equal(await page.locator('#ops-same').isVisible(), true);
    assert.equal(await sameButton(page).innerText(), 'いまの確認結果と同じか確かめる');
    assert.equal(await page.locator('#ops-same-text').innerText(), SAME_HINT);
    assert.equal(await page.locator('#ops-same').getAttribute('aria-label'), '記録された内容の確認');
    assert.equal(await sameButton(page).getAttribute('aria-describedby'), 'ops-same-text');
    assert.ok((await sameButton(page).boundingBox()).height >= 44, 'ボタンは 44px 以上');
    assert.equal(await page.locator('#ops-work-text').innerText(), FOREIGN_ROW, '欄の文は今のまま');
    assert.equal(await saveLine(page), FOREIGN_LINE, '先頭の行も今のまま');
    const before = saves.length;
    await page.waitForTimeout(800);
    for (let i = 0; i < 2; i += 1) {
      await page.locator('#close-ops').tap();
      await backToDesign(page);
      assert.doesNotMatch(await toastText(page), /分かりません/, '設計に戻る通知も今のまま');
      await openAsset(page, a.assetId);
      await settled(page);
      await page.waitForTimeout(300);
      assert.equal(await sameButton(page).isVisible(), true, `開き直し（${i + 1} 回目）: ボタンは残る`);
    }
    assert.equal(saves.length, before, '待機・開き直しでは送らない');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('FS2. 内容が同じ: 通常の保存が 1 回送られ 200（created:false）。「同じでした」と言い、保存済みの表示になる。版は増えない。「この再保存の版だった」とは言わない。開き直しても同じ', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    const posts = normalPosts(saves).length;
    const res = verifyStatus(page);
    await sameButton(page).tap();
    await waitResult(page, /同じでした/);
    assert.equal(res.status, 200);
    assert.equal(await resultText(page), SAME_FOUND);
    assert.equal(normalPosts(saves).length, posts + 1, '通常の保存を 1 回だけ送る');
    const sent = saves.at(-1);
    assert.deepEqual(sent, { token: sent.token, workId: a.workId, baseSeq: 3 }, 'restate なし・baseSeq は v3');
    assert.equal(await page.locator('#ops-same').isVisible(), false, '確かめた印は外れ、ボタンは消える');
    assert.equal(await saveLine(page), '作品の v3 として保存済み・STL / GLB を書き出せます');
    assert.match(await text(page), /の v3 と同じ形です。$/);
    assert.doesNotMatch(await mesh(page), /この再保存の版でした|この再保存の版です|確かめられていません/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '版は増えない');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません|保存していません/);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#ops-same').isVisible(), false, '開き直しても foreign に戻らない');
    assert.match(await text(page), /の v3 と同じ形です。$/);
    assert.equal(normalPosts(saves).length, posts + 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('FS3. 内容が違う: 409 version_mismatch → 既存の再保存の案内（違いの表・v4 として保存・やめる）。保存すると v4。やめると版は増えない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await foreignScene(page);
    const res = verifyStatus(page);
    await sameButton(page).tap();
    await offerShown(page);
    assert.equal(res.status, 409);
    assert.equal(await page.locator('#ops-same').isVisible(), false, '案内の間は確かめるボタンを出さない');
    assert.equal(await page.locator('#ops-restate-text').innerText(), 'v3 と同じ形ですが、保存したときのプリンターの設定がいまと違います。v3 は残ります。');
    assert.match(await page.locator('#ops-restate-rows').innerText(), /プリンター[\s\S]*保存したとき\s*別のプリンター C（180 × 180 × 180 mm）[\s\S]*いま\s*Bambu Lab X2D/);
    assert.equal(await goButton(page).innerText(), 'いまの確認結果で v4 として保存');
    assert.equal(await cancelButton(page).innerText(), 'やめる');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    const posts = saves.length;
    await page.waitForTimeout(500);
    assert.equal(saves.length, posts, '案内を出しただけでは送らない');
    // やめる: 版は増えない。閉じて開き直すと、また確かめられる（行き止まりにならない）
    await cancelButton(page).tap();
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForTimeout(300);
    await sameButton(page).tap();
    await offerShown(page);
    await goButton(page).tap();
    await waitResult(page, /v4 として保存しました（v3 は残っています）。/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4]);
    assert.equal(await page.locator('#ops-same').isVisible(), false);
    assert.equal(await saveLine(page), '作品の v4 として保存済み・STL / GLB を書き出せます');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('FS4. 通信断・5xx・409 conflict（何も変わっていない）: 断定しない文（同じとも違うとも言わない）。作品を読み直した事実だけ。ボタンは残り、もう一度押せる。版は増えない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    // 通信断（要求は届かない）
    await loseResponseAfter(page, async () => {}, 'cut', false);
    await sameButton(page).tap();
    await waitResult(page, /同じかは確かめられていません/);
    assert.equal(await resultText(page), '注意通信が途切れました。同じかは確かめられていません。作品の最新は v3 のままです。');
    assert.doesNotMatch(await mesh(page), /同じでした|違います|保存しました|保存されていません/);
    assert.equal(await sameButton(page).isVisible(), true, 'ボタンが残る');
    assert.equal(await page.locator('#ops-work-text').innerText(), FOREIGN_ROW, 'foreign のまま');
    await page.unroute('**/save');
    // 5xx
    await loseResponseAfter(page, async () => {}, 500, false);
    await sameButton(page).tap();
    await waitResult(page, /サーバーがエラーを返しました/);
    assert.equal(await resultText(page), '注意サーバーがエラーを返しました。同じかは確かめられていません。作品の最新は v3 のままです。');
    await page.unroute('**/save');
    // 409 conflict（原因は区別できない）
    await page.route('**/save', (route) => route.fulfill(json(409, { error: { code: 'conflict', message: 'サーバーの文' } })));
    await sameButton(page).tap();
    await waitResult(page, /同じかは確かめられていません/);
    assert.equal(await resultText(page), '注意同じかは確かめられていません。作品の最新は v3 のままです。', '何も変わっていない（最新は v3 のまま・資産の token も同じ）: 「変わりました」と言い切らず、読めた事実だけ言う');
    assert.doesNotMatch(await resultText(page), /変わりました/);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'ops-same-go', '409 conflict のあと、ボタンが残るならフォーカスはボタンに留まる');
    assert.doesNotMatch(await mesh(page), /別の保存が先|同じでした|違います/);
    await page.unroute('**/save');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '版は増えない');
    // 戻ったら、押して届く
    await sameButton(page).tap();
    await waitResult(page, /同じでした/);
    assert.equal(await resultText(page), SAME_FOUND);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('FS5. 応答を読み直せない通信断: 作品を読み直せなかったと言い、同じかは確かめられていないと言う（もう一度確かめる）', async () => {
  const { context, page, problems } = await openApp();
  try {
    await foreignScene(page, { same: true });
    await loseResponseAfter(page, async () => {}, 'cut', false);
    await readFails(page);
    await sameButton(page).tap();
    await waitResult(page, /作品を読み直せませんでした/);
    assert.equal(await resultText(page), '注意通信が途切れました。同じかは確かめられていません。作品を読み直せませんでした。');
    assert.doesNotMatch(await mesh(page), /同じでした|保存しました/);
    await page.unroute('**/save');
    await page.unroute('**/api/gen/mesh-works/*');
    // 通信が戻って「もう一度確かめる」: 作品は読めるので、古い「読み直せませんでした」は残さない（K6 と同じ）
    await page.locator('#ops-work-recheck').tap();
    await page.waitForFunction(() => !/読み直せませんでした/.test(document.getElementById('mesh-ops').innerText));
    await settled(page);
    assert.doesNotMatch(await mesh(page), /読み直せませんでした/);
    assert.equal(await sameButton(page).isVisible(), true, '読めたので foreign の文とボタンが戻る');
    assert.equal(await page.locator('#ops-work-text').innerText(), FOREIGN_ROW);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('FS6. 連打・Enter の押しっぱなし: 通常の保存は 1 回だけ。送信中は押せない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    const posts = normalPosts(saves).length;
    const held = await holdSaveResponse(page);
    await sameButton(page).focus();
    await page.keyboard.down('Enter');
    for (let i = 0; i < 5; i += 1) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    for (let i = 0; i < 3; i += 1) await sameButton(page).dispatchEvent('click');
    await held.reached;
    assert.equal(await sameButton(page).getAttribute('aria-disabled'), 'true');
    assert.equal(await sameButton(page).innerText(), '確かめています…');
    await page.waitForTimeout(300);
    assert.equal(normalPosts(saves).length, posts + 1);
    held.release();
    await waitResult(page, /同じでした/);
    assert.equal(normalPosts(saves).length, posts + 1);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('FS7. 確かめている途中で閉じる: 結果は分からないと言い、版は増えない。開き直すとまた確かめられる', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    const held = await holdSaveResponse(page);
    await sameButton(page).tap();
    await held.reached;
    await page.locator('#close-ops').tap();
    const toast = page.locator('#toast');
    await toast.waitFor({ state: 'visible' });
    assert.match(await toast.innerText(), /確かめている途中で閉じました。結果は分かりません。/);
    assert.match(await toast.getAttribute('class'), /caution/);
    held.release();
    await page.waitForTimeout(300);
    await backToDesign(page);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForTimeout(300);
    assert.equal(await sameButton(page).isVisible(), true);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.equal(normalPosts(saves).length >= 1, true);
    // 版を作らない要求なので、「保存できたか不確か」の印は立たない: 開き直して設計に戻っても、「保存できたか分かりません」は出ない
    await clearToast(page);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません|保存していません/, '設計に戻る通知は通常のもの');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('FS10. 確かめる間に作品が進み、同じ token・同じ内容の v4 が足された: v4 についての 200 は証拠にならない（「同じでした」と言わない）。作品の最新だけ言い、版は増えない。foreign の印は外れる', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    insertCopy(a.workId, 3, 4); // 画面はまだ v3 を最新と思っている
    const res = verifyStatus(page);
    const posts = normalPosts(saves).length;
    await sameButton(page).tap();
    await waitResult(page, /同じかは確かめられていません/);
    assert.equal(res.status, 200, 'サーバーは v4 について 200（created:false）を返す');
    assert.equal(await resultText(page), '注意応答が想定と違いました。同じかは確かめられていません。作品の最新は v4 です。');
    assert.doesNotMatch(await mesh(page), /同じでした|新しい版は作っていません/);
    assert.equal(normalPosts(saves).length, posts + 1);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4], '版は増えない');
    assert.equal(await page.locator('#ops-same').isVisible(), false, '作品の最新が v3 でなくなったので、foreign の印は外れる（既存の規則）');
    assert.doesNotMatch(await page.locator('#ops-work-text').innerText(), /確認結果・プリンターが、いまと同じかは確かめられていません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

/** 指示から模擬の形を作って結果の画面まで進む（保存パネルは開かない）。資産の ID を返す（gen-mesh-save.test.js の同名の補助と同じ）。 */
async function generateFromPrompt(page, prompt) {
  const count = await page.locator('.msg.assistant').count();
  await page.fill('#prompt', prompt);
  await page.click('#send');
  await page.waitForFunction((n) => document.querySelectorAll('.msg.assistant').length > n && !window.__form.state().busy, count);
  const jobResp = page.waitForResponse((r) => r.url().includes('/api/gen/jobs') && r.request().method() === 'POST');
  await page.locator('#note-action').tap();
  await page.waitForSelector('#gen[data-state=mock]');
  await page.locator('#gen-run').tap();
  const assetId = (await (await jobResp).json()).job.assetId;
  await page.waitForSelector('#app[data-gen=result]');
  return assetId;
}
const SAME_LEFT = /設計に戻りました。「いまの確認結果と同じか」の確認は途中でした。結果は分かりません。この形を開くと、作品の状態を確かめられます。/;
const leaveToast = async (page) => {
  await page.evaluate(() => document.getElementById('toast')?.replaceChildren());
  await page.locator('#gen-back').tap();
  await page.waitForFunction(() => /設計に戻りました。/.test(document.getElementById('toast')?.innerText ?? ''));
  return toastText(page);
};

test('FS12. 確かめている途中で閉じて戻った通知は 1 回だけ: 同じ結果をパネルを開かずに見せ直して戻っても、同じ通知を繰り返さない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const assetId = await generateFromPrompt(page, 'FS の置物を作って');
    await putOps(assetId, SCALE);
    const t1 = await tokenOf(assetId);
    const first = await post(`/api/gen/assets/${assetId}/save`, { token: t1, workId: null });
    assert.equal(first.status, 201);
    const workId = first.data.work.id;
    await page.locator('#gen-ops').tap();
    await ready(page);
    await settled(page);
    await addOrient(page, '+x');
    const second = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId, baseSeq: 1 });
    assert.equal(second.status, 201);
    rewrite(workId, 2, withPrinter);
    const a = { assetId, workId };
    await foreignAfter(page, a, true);
    const held = await holdSaveResponse(page);
    await sameButton(page).tap();
    await held.reached;
    await page.locator('#close-ops').tap();
    assert.match(await leaveToast(page), SAME_LEFT, '1 回目: 伝える');
    held.release();
    await page.waitForTimeout(300);
    await page.unroute('**/save');
    // 同じ結果を、パネルを開かずに見せ直す（作り直さない）
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await page.waitForTimeout(400);
    assert.doesNotMatch(await leaveToast(page), /確認は途中でした/, '2 回目: 繰り返さない');
    assert.deepEqual(await versionsOf(workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('FS11. 確かめている途中で「設計に戻る」: 通知が結果は分からないことを言う（通常の「設計に戻りました。」だけで上書きしない）。版は増えない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    const held = await holdSaveResponse(page);
    await sameButton(page).tap();
    await held.reached;
    await page.locator('#close-ops').tap();
    await page.locator('#toast').waitFor({ state: 'visible' });
    assert.match(await toastText(page), /確かめている途中で閉じました。結果は分かりません。この形を開いて、作品の状態を確かめてください。/);
    await backToDesign(page);
    const toast = await toastText(page);
    assert.match(toast, /設計に戻りました。「いまの確認結果と同じか」の確認は途中でした。結果は分かりません。この形を開くと、作品の状態を確かめられます。/);
    assert.doesNotMatch(toast, /保存していません|保存できたか/, '保存の話にしない');
    assert.match(await page.locator('#toast').getAttribute('class'), /caution/);
    held.release();
    await page.waitForTimeout(300);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const vp of [{ width: 320, height: 568 }, { width: 390, height: 664 }]) {
  test(`FS8. ${vp.width}×${vp.height}: 押す前のボタンと補足、通信断の結果と押し直せるボタン、200 の結果が、本文の見える範囲に入る`, async () => {
    const { context, page, problems } = await openApp(vp);
    try {
      const a = await foreignScene(page, { same: true });
      await page.locator('#ops-same').scrollIntoViewIfNeeded();
      assert.equal(await inBody(page, '#ops-same-go'), true, '押す前: ボタンが見える');
      // 通信断
      await loseResponseAfter(page, async () => {}, 'cut', false);
      await sameButton(page).tap();
      await waitResult(page, /同じかは確かめられていません/);
      await page.waitForTimeout(200);
      assert.equal(await inBody(page, '#ops-work-result'), true, '通信断: 結果の文が見える');
      assert.equal(await inBody(page, '#ops-same-go'), true, '通信断: もう一度押せるボタンも見える');
      await page.unroute('**/save');
      // 200
      await sameButton(page).tap();
      await waitResult(page, /同じでした/);
      await page.waitForTimeout(200);
      assert.equal(await inBody(page, '#ops-work-result'), true, '200: 結果の文が見える');
      assert.deepEqual(problems, []);
      assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    } finally { await context.close(); }
  });

  test(`FS9. ${vp.width}×${vp.height}: 409 の案内の先頭と主のボタン・「やめる」が見える範囲に入る`, async () => {
    const { context, page, problems } = await openApp(vp);
    try {
      await foreignScene(page);
      await sameButton(page).tap();
      await offerShown(page);
      await page.waitForTimeout(300);
      assert.equal(await inBody(page, '#ops-restate-text'), true, '案内の先頭が見える');
      assert.equal(await inBody(page, '#ops-restate-go'), true, '主のボタンが見える');
      assert.equal(await inBody(page, '#ops-restate-cancel'), true, '「やめる」が見える');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}


// ---- 「同じか確かめる」の仕上げ（独立レビューの指摘）----

/** foreign の場面（v3 は同じ内容）で、別の画面が v4 を足し、資産はこの画面の形（v3 と同じ token）に戻す。この画面は v3 までしか知らない。 */
async function movedAheadScene(page) {
  const a = await foreignScene(page, { same: true });
  const other = await putOps(a.assetId, [...SCALE, { op: 'orient', up: '+x' }, { op: 'orient', up: '+y' }]);
  assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token: other, workId: a.workId, baseSeq: 3 })).status, 201, '別の画面の v4');
  await putOps(a.assetId, [...SCALE, { op: 'orient', up: '+x' }]);
  return a;
}

test('FS13. 「同じか確かめる」が 200（同じ）で成立した直後に作品の取得だけ失敗: 成立の文に履歴を読めなかった旨が添い（注意の札）、ボタンが消え、保存の欄は v3。開き直すと作品を読み直して履歴が出る。送信は 1 回だけ', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    const posts = normalPosts(saves).length;
    await readFailsAfterSave(page);
    const res = verifyStatus(page);
    await sameButton(page).tap();
    await waitResult(page, /同じでした/);
    await page.unroute('**/save');
    assert.equal(res.status, 200);
    assert.equal(await resultText(page), '注意v3 に記録された内容は、いまの確認結果と同じでした。新しい版は作っていません。作品の履歴を読み込めませんでした。');
    assert.equal(await page.locator('#ops-same').isVisible(), false, 'ボタンが消える');
    assert.match(await saveLine(page), /v3/);
    assert.equal(normalPosts(saves).length, posts + 1, '保存の送信は 1 回だけ');
    await page.unroute('**/api/gen/mesh-works/*');
    const reads = [];
    page.on('request', (r) => { if (/\/api\/gen\/mesh-works\//.test(r.url()) && r.method() === 'GET') reads.push(r.url()); });
    await page.locator('#close-ops').tap();
    await reopen(page);
    await settled(page);
    await page.locator('#ops-history-box').waitFor({ state: 'visible' });
    assert.ok(reads.length >= 1, '開き直すと作品を読み直す（作品の GET が実際に出る）'); // 履歴が出た = 読み直しが済んだあとで数える
    assert.equal(await page.locator('#ops-history-list > li').count(), 3, '履歴 3 件');
    assert.match(await saveLine(page), /v3/);
    assert.equal(normalPosts(saves).length, posts + 1, '開き直しても送らない');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems.filter((p) => !/connectionreset|ERR_|Failed to load resource/i.test(String(p))), []);
  } finally { await context.close(); }
});

test('FS14. 409 conflict（別の画面が v4 を足した・資産はこの画面の形のまま）: 次の操作の案内が文末に来る。完全一致で固定する', async () => {
  // 注: lost の事実（前回の再保存が作品に入ったかは確かめられませんでした）との重なりは、この通しでは作れなかった。foreign の場面では、再保存の印は「確かめる」の 409（foreign）の時点で外れており、
  // 同じ資産に、v3 の次に lost へ進める別の未確定の印を立てる UI の手順が無い（印は token・版が同じなら同じ要求として 1 つにまとまり、別の token の印は読み直しの時点で foreign として外れる）。
  // そのため lost の有無による文の順（本文 → lost → 案内）は、ここでは「lost が無いとき、本文のすぐあとに案内が来て文が案内で終わる」ことだけを固定する。
  const { context, page, problems } = await openApp();
  try {
    const a = await movedAheadScene(page);
    await sameButton(page).tap();
    await waitResult(page, /作品または形が、別の画面で変わりました/);
    assert.equal(await resultText(page), `注意${SAME_MOVED}いまの確認結果で残すには、「v5 として保存」を押してください。`, '最新が進んでいたときは従来どおり「変わりました」と言う');
    assert.doesNotMatch(await resultText(page), /前回の再保存/, 'lost は言わない（言う印が無い）');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /前回の再保存/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4]);
    assert.deepEqual(problems.filter((p) => !/Failed to load resource/i.test(String(p))), []);
  } finally { await context.close(); }
});

test('FS15. 確かめている途中で、利用者が別の押せる要素へフォーカスを移した: 結果が出たあと（ボタンが残る結果）も、そこにフォーカスが留まる（ボタンへ引き戻さない）', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    // 応答を保留し、解放したら通信断にする（結果のあともボタンが残る場面。200 だとボタンは消えるので守りが働かない）
    let release; const gate = new Promise((r) => { release = r; });
    let arrived; const reached = new Promise((r) => { arrived = r; });
    await page.route('**/save', async (route) => { arrived(); await gate; await route.abort('connectionreset'); });
    await sameButton(page).tap();
    await reached;
    const other = await page.evaluate(() => {
      const c = [...document.querySelectorAll('#mesh-ops button')].find((n) => n.id && n.id !== 'close-ops' && n.id !== 'ops-same-go' && n.offsetParent !== null);
      c?.focus();
      return c?.id ?? null;
    });
    assert.ok(other, '別の押せる要素がある');
    assert.equal(await page.evaluate(() => document.activeElement?.id), other);
    release();
    await waitResult(page, /同じかは確かめられていません/);
    await page.unroute('**/save');
    assert.equal(await sameButton(page).isVisible(), true, 'ボタンは残る');
    assert.equal(await page.evaluate(() => document.activeElement?.id), other, '結果が出たあともフォーカスは利用者が移した先');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems.filter((p) => !/connectionreset|ERR_|Failed to load resource/i.test(String(p))), []);
  } finally { await context.close(); }
});

test('FS16. 通信断・5xx で、読み直した作品が v4 に進んでいた: 同じとも違うとも言わず、最新の番号だけを言う。lost は言わない（言う印が無い）。戻る通知・開き直しでも言わない', async () => {
  // 注: settleSameCheck の settleUnsure（読み直した作品で別の印が lost になる場面）は、この通しでは作れなかった（FS14 の注記と同じ理由）。ここは、その行が何も言わない場面での文を固定する。
  for (const [mode, lead] of [['cut', '通信が途切れました。'], [500, 'サーバーがエラーを返しました。']]) {
    const { context, page, problems } = await openApp();
    try {
      const a = await movedAheadScene(page);
      await loseResponseAfter(page, async () => {}, mode, false);
      await sameButton(page).tap();
      await waitResult(page, /同じかは確かめられていません/);
      await page.unroute('**/save');
      assert.equal(await resultText(page), `注意${lead}同じかは確かめられていません。作品の最新は v4 です。`, `${mode}`);
      await page.locator('#close-ops').tap();
      await backToDesign(page);
      assert.doesNotMatch(await toastText(page), /前回の再保存/, `${mode}: 戻る通知`);
      await openAsset(page, a.assetId);
      await settled(page);
      assert.doesNotMatch(await mesh(page), /前回の再保存/, `${mode}: 開き直し`);
      assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4]);
      assert.deepEqual(problems.filter((p) => !/connectionreset|ERR_|Failed to load resource/i.test(String(p))), []);
    } finally { await context.close(); }
  }
});

test('FS17. 確かめている途中: パネルの状態の行は「確かめています…」（「保存しています…」と言わない）。版を作らない操作なので保存と言わず、終わると消える', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    const held = await holdSaveResponse(page);
    await sameButton(page).tap();
    await held.reached;
    assert.equal(await page.locator('#ops-line').innerText(), '確かめています…');
    assert.doesNotMatch(await mesh(page), /保存しています/, '欄・ボタンのどこも「保存しています…」と言わない');
    assert.doesNotMatch(await page.locator('#gen-dock-status').innerText(), /保存しています/);
    held.release();
    await waitResult(page, /同じでした/);
    await page.unroute('**/save');
    assert.doesNotMatch(await page.locator('#ops-line').innerText(), /確かめています|保存しています/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('FS18. 409 conflict の前に、資産の token だけが変わった（作品は v3 のまま）: 「のままです」と言わず、従来の「変わりました」の文。押せる操作は残り、自動では送り直さない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    const posts = normalPosts(saves).length;
    const token0 = await tokenOf(a.assetId);
    let changed = null;
    // 409 を返す前に、別の画面が資産の加工だけを変える（作品に版は足さない）。読み直した資産の token が、確かめる前と違う
    await page.route('**/save', async (route) => {
      changed = await putOps(a.assetId, [...SCALE, { op: 'orient', up: '+x' }, { op: 'orient', up: '+y' }]);
      await route.fulfill(json(409, { error: { code: 'conflict', message: 'サーバーの文' } }));
    });
    await sameButton(page).tap();
    await waitResult(page, /別の画面で変わりました/);
    await page.unroute('**/save');
    await settled(page);
    assert.notEqual(changed, token0, '資産の token が実際に変わっている');
    assert.equal(await tokenOf(a.assetId), changed);
    const text = await resultText(page);
    assert.ok(text.startsWith(`注意${SAME_MOVED}`), `従来の文で始まる: ${text}`);
    assert.doesNotMatch(text, /のままです|同じでした|違います/, '作品が v3 のままでも、token が変わっていれば「のままです」と言わない');
    assert.equal(await saveButton(page).isVisible(), true, '押せる操作として保存のボタンが出ている');
    assert.equal(text, `注意${SAME_MOVED}いまの確認結果で残すには、「${await saveButton(page).innerText()}」を押してください。`, '完全一致（次の操作の案内は文末）');
    assert.equal(normalPosts(saves).length, posts + 1, '送ったのは確かめる 1 回だけ（自動の再送なし）');
    await page.waitForTimeout(300);
    assert.equal(normalPosts(saves).length, posts + 1, '待っても増えない');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '版は増えない');
    assert.deepEqual(problems.filter((p) => !/Failed to load resource/i.test(String(p))), []);
  } finally { await context.close(); }
});

test('FS19. 409 conflict と同時に作品の読み直しが失敗した: 作品の最新が v3 のままと言い切らない（読めていない）。押せる操作は残り、自動では送り直さない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    const posts = normalPosts(saves).length;
    // 409 を返すのと同時に、そのあとの作品の取得（resolveWork の読み直し）だけ失敗させる。資産の token は変わらない
    await page.route('**/save', async (route) => {
      await readFails(page);
      await route.fulfill(json(409, { error: { code: 'conflict', message: 'サーバーの文' } }));
    });
    await sameButton(page).tap();
    await waitResult(page, /同じかは確かめられていません/);
    await page.unroute('**/save');
    await page.unroute('**/api/gen/mesh-works/*');
    await settled(page);
    const text = await resultText(page);
    assert.doesNotMatch(text, /のままです/, '読み直せていないのに、作品の最新を言い切らない');
    assert.equal(text, `注意${SAME_MOVED}`, '完全一致（作品を読めていないので保存先は出さず、次の操作の案内も付かない）');
    assert.equal(await page.locator('#ops-work-recheck').isVisible(), true, '押せる操作として「もう一度確かめる」（作品の読み直し）が出ている');
    assert.equal(normalPosts(saves).length, posts + 1, '送ったのは確かめる 1 回だけ（自動の再送なし）');
    await page.waitForTimeout(300);
    assert.equal(normalPosts(saves).length, posts + 1, '待っても増えない');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '版は増えない');
    assert.deepEqual(problems.filter((p) => !/connectionreset|ERR_|Failed to load resource/i.test(String(p))), []);
  } finally { await context.close(); }
});

const assetGetFails = (page) => page.route(/\/api\/gen\/assets\/[^/?]+(\?.*)?$/, (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));

test('FS20. 409 conflict と同時に資産の読み直しが失敗した: 古い表示を確定として扱わない（「変わりました」「のままです」と言わない）。書き込みなしで、「もう一度確かめる」の案内（通常の保存の 409 と同じ系統）。押すと読み直せて、案内は消える', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    const posts = normalPosts(saves).length;
    await page.route('**/save', async (route) => {
      await assetGetFails(page);
      await route.fulfill(json(409, { error: { code: 'conflict', message: 'サーバーの文' } }));
    });
    await sameButton(page).tap();
    await waitResult(page, /最新を確かめられませんでした/);
    await page.unroute('**/save');
    await settled(page);
    assert.equal(await resultText(page), '注意同じかは確かめられていません。最新を確かめられませんでした。「もう一度確かめる」で確かめてください。', '完全一致（古い表示の事実を言わない）');
    assert.doesNotMatch(await resultText(page), /変わりました|のままです|同じでした|違います|保存しました/);
    assert.equal(await page.locator('#ops-work-recheck').isVisible(), true, '押せる操作として「もう一度確かめる」が出ている（読み直しが成功したときと同じ入口）');
    assert.equal(normalPosts(saves).length, posts + 1, '送ったのは確かめる 1 回だけ（自動の再送なし）');
    await page.waitForTimeout(300);
    assert.equal(normalPosts(saves).length, posts + 1, '待っても増えない');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '書き込みなし（版は増えない）');
    // 通信が戻ってから押すと、読み直せる（案内は消え、同じか確かめるが押せる）
    await page.unroute(/\/api\/gen\/assets\/[^/?]+(\?.*)?$/);
    await page.locator('#ops-work-recheck').tap();
    await settled(page);
    await page.waitForFunction(() => !/最新を確かめられませんでした/.test(document.getElementById('ops-result')?.innerText ?? ''));
    assert.equal(await page.locator('#ops-work-recheck').isVisible(), false, '読み直せたので入口は消える');
    assert.equal(await sameButton(page).isVisible(), true, '「同じか確かめる」は押せる');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems.filter((p) => !/connectionreset|ERR_|Failed to load resource/i.test(String(p))), []);
  } finally { await context.close(); }
});

// 422・404 は settleSameCheck を通らず、通常の保存の失敗と同じ既存の文になる（確かめる操作は版を作らないので「作品には保存していません」は事実）。504 は通信断と同じ系統（読み直した事実だけ）
for (const [status, code, expected, wait] of [
  [422, 'not_confirmed', '注意書き出せることを確かめ直してから保存してください。作品には保存していません。', /確かめ直してから保存/],
  [404, 'not_found', '失敗保存先の作品か形が見つかりません。作品には保存していません。', /見つかりません/],
  [504, 'gateway_timeout', null, /同じかは確かめられていません/],
]) {
  test(`FS21. 確かめる操作が ${status}（${code}）で断られた: 確定版（作品の版）に書かない。同じとも違うとも「保存しました」とも言わない${status === 504 ? '。読み直した最新の版だけを言い、ボタンは残る' : '。既存の失敗の文（作品には保存していません）'}`, async () => {
    const { context, page, problems, saves } = await openApp();
    try {
      const a = await foreignScene(page, { same: true });
      const posts = normalPosts(saves).length;
      await page.route('**/save', (route) => route.fulfill(json(status, { error: { code, message: 'サーバーの文' } })));
      await sameButton(page).tap();
      await waitResult(page, wait);
      await page.unroute('**/save');
      await settled(page);
      const text = await resultText(page);
      if (expected !== null) assert.equal(text, expected);
      else {
        assert.match(text, /^注意.*同じかは確かめられていません。作品の最新は v3 のままです。$/, text);
        assert.equal(await sameButton(page).isVisible(), true, 'ボタンが残る（押し直せる）');
        assert.equal(await page.locator('#ops-work-text').innerText(), FOREIGN_ROW, 'foreign のまま');
      }
      assert.doesNotMatch(text, /同じでした|違います|保存しました|サーバーの文/);
      assert.equal(normalPosts(saves).length, posts + 1, '送ったのは 1 回だけ（自動の再送なし）');
      assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '確定版に書かれていない');
      assert.deepEqual(problems.filter((p) => !/Failed to load resource/i.test(String(p))), []);
    } finally { await context.close(); }
  });
}

test('FS22. 確かめている途中は、設計に戻るボタンがパネルに覆われて押せない（利用者の操作から、パネルを開いたまま設計へ戻る経路は無い）', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await foreignScene(page, { same: true });
    const held = await holdSaveResponse(page);
    await sameButton(page).tap();
    await held.reached;
    assert.equal(await page.locator('#gen-back').count(), 1, '「設計へ戻る」は画面にある（無いから押せない、ではない）');
    await assert.rejects(page.locator('#gen-back').tap({ timeout: 2000 }), /intercepts pointer events|not visible|Timeout/, 'パネルが開いている間は押せない');
    held.release();
    await settled(page);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
