// 「作品に保存」の再保存（409 version_mismatch のあとの案内・再保存の通信断・印の引き渡し）の通し確認。gen-mesh-save.test.js から分けたもの（試験の中身は同じ。1 ファイルでは通しの所要時間が長すぎるため）。
// 実サーバー（一時ポート・メモリ上の DB・モック）に対して行い、失敗の再現にだけ route を使う。鍵・外部通信なし。Chromium による模擬で、実機 Safari の確認ではない。共通の補助は gen-mesh-save-helpers.js。
import test, { after, before } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setup, teardown, SMALL, rdb, FORBIDDEN, json, post, getJson, tokenOf, putOps, SCALE, makeAsset, openApp, ready, box, text, settled, openAsset, openReady, saveButton, pressSave, resultText, waitResult, addOrient, holdSaveResponse, toastText, RESTATE_UNSURE_TOAST, RESTATE_PENDING_TOAST, RESTATE_NONE_TOAST, RESTATE_UNREAD_TOAST, clearToast, backToDesign, reopen, loseResponseAfter, rewrite, breakVersion, PRINTER_B, withPrinter, mismatchScene, withPrinterC, withShape, goButton, cancelButton, offerShown, versionsOf, GO3, DOWN, noOfferWords, SERVER_ERR, reopenFromListAndLeave } from './gen-mesh-save-helpers.js';

before(setup);
after(teardown);

test('22. 409 のあと、相違の種類・対象の版・保存時といまの要約を示す案内が出る（自動では送らない）。押すと v3 になり、v2 は残る', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const { workId, t2, v2 } = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    assert.equal(await page.locator('#ops-restate-text').innerText(), 'v2 と同じ形ですが、保存したときのプリンターの設定がいまと違います。v2 は残ります。');
    const rows = await page.locator('#ops-restate-rows').innerText();
    assert.match(rows, /プリンター[\s\S]*保存したとき\s*別のプリンター B（200 × 200 × 200 mm）[\s\S]*いま\s*Bambu Lab X2D（256 × 256 × 260 mm）/);
    assert.doesNotMatch(rows, /判定|寸法|未検証/, '違う行だけを出す');
    assert.equal(await page.locator('#ops-restate-same').innerText(), 'ほかは同じ: 判定・寸法・未検証');
    assert.equal(await page.locator('#ops-work-text').isVisible(), false, '案内があるときは、同じ意味の欄の本文を重ねない');
    assert.equal(await page.locator('#ops-work-result').isVisible(), false, '案内があるときは、結果の複写を重ねない');
    assert.equal(await page.locator('#ops-restate').getAttribute('role'), 'group');
    assert.equal(await page.locator('#ops-restate').getAttribute('aria-label'), '再保存の確認');
    assert.equal(await page.locator('#ops-restate').getAttribute('aria-describedby'), 'ops-restate-text');
    assert.equal(await page.locator('#ops-restate').getAttribute('aria-labelledby'), null);
    assert.equal(await goButton(page).getAttribute('aria-describedby'), 'ops-restate-hint');
    assert.equal(await goButton(page).innerText(), GO3);
    assert.equal(await goButton(page).getAttribute('aria-disabled'), null, '形の違いが無いので、最初から押せる');
    assert.equal(await cancelButton(page).innerText(), 'やめる');
    assert.match(await cancelButton(page).getAttribute('class'), /\bminor\b/, '「やめる」は主のボタンより軽い様式');
    assert.equal(await page.locator('#ops-restate-hint').isVisible(), false);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), FORBIDDEN);
    await page.waitForTimeout(400);
    assert.equal(saves.length, 1, '案内を出しただけでは送っていない（POST は 1 回のまま）');
    assert.deepEqual(await versionsOf(workId), [1, 2]);

    await goButton(page).tap();
    await waitResult(page, /v3 として保存しました（v2 は残っています）。/);
    assert.equal(saves.length, 2);
    assert.deepEqual({ ...saves[1], restate: /^[0-9a-f]{64}$/.test(saves[1].restate) }, { token: t2, workId, baseSeq: 2, restate: true });
    assert.deepEqual(await versionsOf(workId), [1, 2, 3]);
    const work = (await getJson(`/api/gen/mesh-works/${workId}`)).work;
    assert.equal(work.versions.find((v) => v.seq === 2).id, v2, 'v2 は残っている');
    assert.equal(work.versions.find((v) => v.seq === 2).printer.name, PRINTER_B.name, 'v2 の中身は書き換わっていない');
    assert.equal(work.versions.find((v) => v.seq === 3).printer.name, 'Bambu Lab X2D');
    assert.equal(await page.locator('#ops-restate').isVisible(), false, '保存したら案内は消える');
    assert.match(await text(page), /の v3 と同じ形です。$/);
    assert.equal(await page.locator('#ops-history-title').innerText(), '版の履歴（3 件）');
    await page.locator('#ops-history-title').tap();
    assert.equal(await page.locator('#ops-history-list .ops-version').count(), 3, '履歴に v2 が残っている');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('23. 「やめる」: 案内が消え、何も送らない。版は増えない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const { workId } = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await cancelButton(page).tap();
    await page.waitForSelector('#ops-restate', { state: 'hidden' });
    await page.waitForTimeout(400);
    assert.equal(saves.length, 1, '何も送らない');
    assert.deepEqual(await versionsOf(workId), [1, 2]);
    assert.equal(await goButton(page).isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'ops-work-title', 'ボタンが消えたあとは、欄の見出しへフォーカスが移る');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('24. 二重押し: 再保存の POST は 1 回だけ。版は 1 つだけ増える', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const { workId } = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', async (route) => { await new Promise((resolve) => setTimeout(resolve, 600)); await route.continue(); });
    await page.evaluate(() => { const b = document.getElementById('ops-restate-go'); b.click(); b.click(); b.click(); });
    await waitResult(page, /v3 として保存しました/);
    await page.waitForTimeout(400);
    assert.equal(saves.length, 2, '案内の POST は 1 回');
    assert.deepEqual(await versionsOf(workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('25. restate_stale（案内のあとに確認結果が変わった）: 案内を置き換え、「確認結果が変わりました」と言う。自動では送らない。内容を確かめてからもう一度押すと保存できる', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const { workId } = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    assert.match(await page.locator('#ops-restate-rows').innerText(), /別のプリンター B/);
    rewrite(workId, 2, withPrinterC); // 案内を見ている間に、保存済みの版の確認結果が変わった
    await goButton(page).tap();
    const NOTICE = '確認結果が変わりました（変わった項目: プリンター）。';
    await waitResult(page, /確認結果が変わりました/);
    assert.equal(await resultText(page), `注意${NOTICE}`);
    assert.equal(await page.locator('#ops-restate-notice').innerText(), NOTICE, '知らせは案内の先頭に出る');
    assert.equal(saves.length, 2, '送ったのは 1 回だけ（押した分）。断られたあと自動では送らない');
    assert.deepEqual(await versionsOf(workId), [1, 2]);
    assert.equal(await page.locator('#ops-restate').isVisible(), true, '新しい案内に置き換わった');
    assert.match(await page.locator('#ops-restate-rows').innerText(), /別のプリンター C/);
    assert.doesNotMatch(await page.locator('#ops-restate-rows').innerText(), /別のプリンター B/);
    // 違いの種類（プリンター）に関係なく、確かめ直しが済むまで押せない。直後に押しても（二度押し）何も送らない
    assert.equal(await goButton(page).getAttribute('aria-disabled'), 'true');
    assert.equal(await page.locator('#ops-restate-hint').innerText(), '確認結果が変わったため保存していません。「もう一度確かめる」を押してから保存できます。');
    await goButton(page).dispatchEvent('click');
    await goButton(page).dispatchEvent('click');
    // （キーボードの Enter は、フォーカスが押せる「もう一度確かめる」にあるので、確かめ直しになる。主のボタンへの Enter 連打は試験 30 で確かめる）
    await page.waitForTimeout(400);
    assert.equal(saves.length, 2, '状態が変わった直後のもう一度の click で POST が増えない');
    assert.deepEqual(await versionsOf(workId), [1, 2]);
    await page.locator('#ops-restate-recheck').tap();
    await page.waitForFunction(() => document.getElementById('ops-restate-go').getAttribute('aria-disabled') === null);
    assert.equal(saves.length, 2, '確かめ直しでは送らない');
    assert.equal(await page.locator('#ops-restate-notice').innerText(), '確認結果が変わりました（変わった項目: プリンター）。内容を確かめてから保存してください。', 'ボタンの無い指示を残さない');
    assert.equal(await page.locator('#ops-restate-hint').innerText(), 'いまの確認結果を読み直しました。v3 として保存できます。', 'プリンターだけの違いでは「形を表示し直した」と言わない（確認の文を案内の中にも出す）');
    await page.waitForTimeout(800);
    await goButton(page).tap();
    await waitResult(page, /v3 として保存しました（v2 は残っています）。/);
    assert.equal(saves.length, 3);
    assert.deepEqual(await versionsOf(workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('26. 形の計算結果の違いを含む案内: ボタンは無効のまま「先に確かめ直して」と言う。確かめ直しのあとだけ有効。確かめ直しで形が変われば案内を捨てる', async () => {
  const { context, page, problems, saves, requests } = await openApp();
  try {
    const a = await mismatchScene(page, withShape);
    await pressSave(page);
    await offerShown(page);
    assert.equal(await page.locator('#ops-restate-text').innerText(), 'v2 は同じ加工の版です。数値は同じですが、形のデータが保存したときと一致しません。v2 は残ります。');
    assert.equal(await page.locator('#ops-restate-explain').isVisible(), false, '案内の文と説明は 1 文にまとめた');
    assert.equal(await page.locator('#ops-restate-rows').isVisible(), false, '違う行は無い');
    assert.doesNotMatch(await resultText(page), /同じ形|保存済み/, '形の計算結果が違うのに「同じ形」「保存済み」と言わない');
    assert.equal(await resultText(page), '注意v2 は同じ加工の版ですが、中身が違うため新しい版にはしていません。v2 は残っています。下の案内で内容を確かめてください。');
    assert.equal(await goButton(page).getAttribute('aria-disabled'), 'true');
    assert.equal(await page.locator('#ops-restate-hint').innerText(), '先に「もう一度確かめる」で、いまの形を表示し直してください。');
    assert.equal(await page.locator('#ops-restate-recheck').isVisible(), true, '無効のボタンの近く（案内の中）から確かめ直せる');
    assert.equal(await page.locator('#ops-work-recheck').isVisible(), false, '同じボタンを二重に出さない');
    await goButton(page).dispatchEvent('click'); // 無効のボタンは何も送らない
    await page.waitForTimeout(300);
    assert.equal(saves.length, 1);
    requests.length = 0;
    await page.locator('#ops-restate-recheck').tap();
    await page.waitForFunction(() => document.getElementById('ops-restate-go').getAttribute('aria-disabled') === null && !document.getElementById('ops-restate').hidden);
    await page.waitForTimeout(800);
    assert.ok(requests.some((r) => r.startsWith(`GET /api/gen/assets/${a.assetId}?recheck=1`)), '確かめ直した');
    assert.ok(requests.some((r) => r.startsWith(`GET /api/gen/assets/${a.assetId}/preview`)), '形を表示し直した');
    assert.equal(await page.locator('#ops-restate-hint').innerText(), 'いまの形を表示し直しました。v3 として保存できます。', '確かめ直した後の確認の文を案内の中にも出す');
    assert.equal(saves.length, 1, '確かめ直しでは送らない');
    await goButton(page).tap();
    await waitResult(page, /v3 として保存しました（v2 は残っています）。/);
    assert.equal(saves.length, 2);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();

    // 確かめ直しで形（token）が変わった: 案内は捨てる（次の 409 で取り直す）
    const b = await mismatchScene(page, withShape);
    await pressSave(page);
    await offerShown(page);
    await putOps(b.assetId, [...SCALE, { op: 'orient', up: '+y' }]); // 別の画面が形を変えた
    await page.locator('#ops-restate-recheck').tap();
    await page.waitForSelector('#ops-restate', { state: 'hidden' });
    await page.waitForTimeout(300);
    assert.equal(await goButton(page).isVisible(), false);
    assert.equal(saves.length, 3, 'b の保存の 1 回だけ。案内を捨てても送らない');
    assert.deepEqual(await versionsOf(b.workId), [1, 2]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('27. 再保存の通信断: token が同じでも「保存されていました」と言わない。届いていなければ v2 のまま・もう一度押せる。届いていても、読み直しだけでは「確かめられていません」と言い、「確かめる」の 200 で初めて成立と言う', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    // (a) 要求がサーバーに届かない
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    assert.equal(await resultText(page), '注意通信が途切れましたが、読み直したところ、いまのところ v2 のままです（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存されていました|保存しました/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    assert.equal(await goButton(page).isVisible(), true, 'もう一度押せる');
    await page.unroute('**/save');
    await goButton(page).tap();
    await waitResult(page, /v3 として保存しました/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();

    // (b) 要求は届いて保存されたが、応答が届かない（v2 と v3 は同じ token）
    const b = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', async (route) => { await route.fetch(); await route.abort('connectionreset'); });
    await goButton(page).tap();
    await waitResult(page, /この再保存による版かどうかは確かめられていません/);
    assert.match(await resultText(page), /通信が途切れましたが、読み直したところ、作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。v2 は残っています。/);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存されていました|保存しました|作品には v3 があります/);
    assert.deepEqual(await versionsOf(b.workId), [1, 2, 3]);
    assert.equal(await goButton(page).isVisible(), false, '最新が v3 になったので、案内は出さない');
    assert.equal(saves.length, 5, "読み直しだけでは何も送らない");
    // 明示の「確かめる」: 同じ要求を 1 回送り、200（created:false）で初めて成立と言う
    await page.unroute('**/save');
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.equal(saves.length, 6);
    assert.deepEqual(await versionsOf(b.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('28. 送信の待ち中にパネルを閉じて別の作品を開く: あとから届いた応答で表示を書き換えない。開き直すと事実が見える', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    const { reached, release } = await holdSaveResponse(page);
    await goButton(page).tap();
    await reached;
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    const other = await makeAsset();
    await openReady(page, other);
    const before = await text(page);
    release();
    await page.waitForTimeout(500);
    assert.equal(await text(page), before, '別の作品の保存の欄は変わらない');
    assert.equal(await page.locator('#ops-restate').isVisible(), false);
    assert.doesNotMatch(await resultText(page), /保存しました|保存されていました|v3/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], 'サーバーでは保存された');
    assert.equal(saves.length, 2);
    // 閉じたあとに開き直すと、案内は残っておらず、事実（v3 と同じ形）が見える
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await openReady(page, a.assetId);
    assert.equal(await page.locator('#ops-restate').isVisible(), false);
    // 作品に v3 はあるが、この再保存の版かは読み直しだけでは分からない: 「同じ形です」とは言わず、「確かめる」を出す（開き直しでは送らない）
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    assert.equal(await page.locator('#ops-verify-text').innerText(), UNVERIFIED_NOTE);
    assert.equal(await page.locator('#ops-work-text').isVisible(), false);
    assert.equal(saves.length, 2);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('41. 再保存の通信断のあと確かめられない: 設計に戻っても「保存していません」と言い切らない。もう一度押して届けば、印は外れる', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const toast = await toastText(page);
    assert.match(toast, RESTATE_PENDING_TOAST, '再保存が届いたか分からないので、言い切らない（再保存の話だと言う）');
    assert.doesNotMatch(toast, /作品に保存していません/);

    // もう一度押して届いた: 事実が分かるので、印は外れる
    await page.unroute('**/save');
    const b = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    await page.unroute('**/save');
    await goButton(page).tap();
    await waitResult(page, /v3 として保存しました/);
    assert.deepEqual(await versionsOf(b.workId), [1, 2, 3]);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません/);
    assert.equal(saves.length, 5);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('30. 形の違いの確かめ直しが通ったら、案内の位置へ戻り、有効になったボタンにフォーカスが移り、結果の文が出る。Enter の連打・押しっぱなしでは送られない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const { workId } = await mismatchScene(page, withShape);
    await pressSave(page);
    await offerShown(page);
    await page.locator('#ops-restate-recheck').focus();
    await page.keyboard.press('Enter'); // キーボードで確かめ直す
    await page.waitForFunction(() => document.getElementById('ops-restate-go').getAttribute('aria-disabled') === null && !document.getElementById('ops-restate').hidden);
    assert.equal(await resultText(page), 'いまの形を表示し直しました。v3 として保存できます。');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'ops-restate-go', 'フォーカスは有効になったボタン');
    const inside = await page.evaluate(() => { const b = document.getElementById('ops-restate-go').getBoundingClientRect(); const body = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect(); return { top: b.top, bottom: b.bottom, bodyTop: body.top, bodyBottom: body.bottom }; });
    assert.ok(inside.top >= inside.bodyTop - 1 && inside.bottom <= inside.bodyBottom + 1, `ボタンが見える範囲にある ${JSON.stringify(inside)}`);
    // 押しっぱなし・連打の Enter（フォーカスが移った直後）では送られない
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    assert.equal(saves.length, 1, 'Enter の連打で送られていない');
    assert.equal(await resultText(page), 'もう一度押すと保存します。', '黙って無視せず、読み上げ（live 領域）で言う');
    assert.deepEqual(await versionsOf(workId), [1, 2]);
    await page.waitForTimeout(700);
    await page.keyboard.press('Enter'); // 落ち着いてからの明示の操作は通る
    await waitResult(page, /v3 として保存しました（v2 は残っています）。/);
    assert.equal(saves.length, 2);
    assert.deepEqual(await versionsOf(workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('31. 送信中は「保存しています…」が案内の中と読み上げ（結果の文）に出る。応答が来ると保存した旨に替わる', async () => {
  const { context, page, problems } = await openApp();
  try {
    const { workId } = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    const { reached, release } = await holdSaveResponse(page);
    await goButton(page).tap();
    await reached;
    assert.equal(await page.locator('#ops-restate-hint').innerText(), '保存しています…');
    assert.equal(await goButton(page).getAttribute('aria-disabled'), 'true');
    assert.equal(await cancelButton(page).getAttribute('aria-disabled'), 'true');
    assert.equal(await resultText(page), '保存しています…', '読み上げ（live 領域）にも言う');
    release();
    await waitResult(page, /v3 として保存しました（v2 は残っています）。/);
    assert.deepEqual(await versionsOf(workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('32. 案内を捨てる条件: 閉じて開き直す・別の読み直し・別の資産に切り替えると消える。開き直しは形の確かめ直しとして数えない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    // (a) 形の違いの案内を出したまま閉じて開き直す: 案内は消え、有効にもならない（開き直しの読み込みは「確かめ直し」ではない）
    const a = await mismatchScene(page, withShape);
    await pressSave(page);
    await offerShown(page);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-ops').tap();
    await ready(page);
    await settled(page);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#ops-restate').isVisible(), false, '閉じて開き直すと案内は消える');
    assert.equal(await goButton(page).isVisible(), false);
    assert.equal(saves.length, 1);
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();

    // (b) 案内を出したまま、通信断で終わった操作の確認（recheck でない読み直し）が走る: 案内は消える
    const b = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/operations', (route) => route.abort('connectionreset'));
    await page.locator('#ops-undo').tap();
    await page.waitForFunction(() => /適用/.test(document.getElementById('ops-result').innerText));
    await page.unroute('**/operations');
    assert.equal(await page.locator('#ops-restate').isVisible(), false, 'ほかの読み直しの後は案内を捨てる');
    assert.equal(saves.length, 2);
    assert.deepEqual(await versionsOf(b.workId), [1, 2]);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();

    // (c) 案内を出したまま別の資産に切り替える: 別の資産の欄に案内は出ない。元の資産を開き直しても出ない
    const c = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    const other = await makeAsset();
    await openReady(page, other);
    assert.equal(await page.locator('#ops-restate').isVisible(), false);
    assert.equal(await text(page), '新しい作品として作品一覧に入ります。');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await openReady(page, c.assetId);
    assert.equal(await page.locator('#ops-restate').isVisible(), false);
    assert.equal(saves.length, 3);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('33. 保存の欄が隠れる・形が変わる間に、案内を捨てる。元の形に戻っても、確かめた状態のまま再び出ない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    // (a) 大きさを外して（保存の欄が隠れる）同じ大きさを足し直す: 操作を [向き, 大きさ] にして案内 → 確かめ直し → 取り消し → 同じ大きさを足す
    const assetId = await makeAsset({ ops: [{ op: 'orient', up: '+x' }, ...SCALE] });
    const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
    assert.equal(first.status, 201);
    const workId = first.data.work.id;
    await openReady(page, assetId);
    await page.locator('#ops-undo').tap(); // 大きさを外す
    await page.waitForFunction(() => document.getElementById('mesh-ops').dataset.state === 'ready' && !document.getElementById('mesh-ops').hasAttribute('aria-busy'));
    const addScale = async (to) => {
      await page.locator('#ops-kind').selectOption('scale');
      await page.locator('#ops-axis').selectOption('z');
      await page.locator('#ops-to').fill(String(to));
      await page.locator('#ops-add-scale').tap();
      await page.waitForFunction(() => document.getElementById('mesh-ops').dataset.state === 'ready' && !document.getElementById('mesh-ops').hasAttribute('aria-busy'));
    };
    await addScale(90);
    await settled(page);
    const t2 = await tokenOf(assetId);
    const second = await post(`/api/gen/assets/${assetId}/save`, { token: t2, workId, baseSeq: 1 });
    assert.equal(second.status, 201);
    rewrite(workId, 2, withShape);
    await pressSave(page);
    await offerShown(page);
    await page.locator('#ops-restate-recheck').tap();
    await page.waitForFunction(() => document.getElementById('ops-restate-go').getAttribute('aria-disabled') === null);
    await page.locator('#ops-undo').tap(); // 大きさを外す（保存の欄が隠れる）
    await page.waitForFunction(() => document.getElementById('ops-work-box').hidden);
    assert.equal(await page.locator('#ops-restate').isVisible(), false);
    await addScale(90); // 同じ大きさを足す: 形（token）は案内のときと同じに戻る
    await settled(page);
    assert.equal(await tokenOf(assetId), t2);
    assert.equal(await page.locator('#ops-restate').isVisible(), false, '確かめた状態のまま再び出ない');
    assert.equal(await goButton(page).isVisible(), false);
    assert.equal(saves.length, 1);
    assert.deepEqual(await versionsOf(workId), [1, 2]);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();

    // (b) 大きさは残したまま形（token）だけ変わって元に戻る: 取り消して向きを足し直す
    const b = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.locator('#ops-undo').tap(); // 向きを外す（token が変わる。保存の欄は「v1 と同じ形」）
    await page.waitForFunction(() => document.getElementById('ops-restate').hidden);
    await addOrient(page, '+x'); // 同じ向きを足し直す（token は案内のときに戻る）
    await settled(page);
    assert.equal(await tokenOf(b.assetId), b.t2);
    assert.equal(await page.locator('#ops-restate').isVisible(), false, 'token が変わった間に案内を捨てた');
    assert.equal(saves.length, 2);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('34. 案内を出さない 409（details が無い）: 「同じ形」とも理由とも言わない文に、次にできること（書き出し）を添える', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    await mismatchScene(page, withPrinter);
    await page.route('**/save', (route) => route.fulfill(json(409, { error: { code: 'version_mismatch', message: 'サーバーの文' } })));
    await pressSave(page);
    await waitResult(page, /新しい版にはしていません/);
    assert.equal(await resultText(page), '注意v2 は同じ加工の版ですが、中身が違うため新しい版にはしていません。v2 は残っています。書き出しはできます。');
    assert.doesNotMatch(`${await resultText(page)}${await page.locator('#ops-work-result').innerText()}`, /保存済みです|同じ形ですが|サーバーの文/);
    assert.equal(await page.locator('#ops-restate').isVisible(), false);
    assert.equal(saves.length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('35. 履歴: 直前の版と token が同じ版に「確認結果を更新」の札が付く（再保存のあと）', async () => {
  const { context, page, problems } = await openApp();
  try {
    await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await goButton(page).tap();
    await waitResult(page, /v3 として保存しました/);
    await page.locator('#ops-history-title').tap();
    const rows = page.locator('#ops-history-list .ops-version');
    assert.equal(await rows.count(), 3);
    assert.match(await rows.nth(0).innerText(), /v3[\s\S]*確認結果を更新/, 'v3 は v2 と同じ token');
    assert.doesNotMatch(await rows.nth(1).innerText(), /確認結果を更新/, 'v2 は v1 と token が違う');
    assert.doesNotMatch(await rows.nth(2).innerText(), /確認結果を更新/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('36. 案内が消えるすべての経路で、「下の案内」を指す文が残らない（やめる・形が変わる・欄が隠れる・照合が外れる・パネルの開閉）', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    // (a) やめる
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    assert.match(await resultText(page), DOWN, '案内があるあいだは言う');
    await cancelButton(page).tap();
    await page.waitForSelector('#ops-restate', { state: 'hidden' });
    assert.equal(await resultText(page), '新しい版にはしていません。v2 のまま使えます。書き出しはできます。');
    await noOfferWords(page, 'やめる');
    assert.match(await page.locator('#ops-work-result').innerText(), /v2 のまま使えます/);
    // (b) 形（token）が変わる: 向きを取り消す
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    const b = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.locator('#ops-undo').tap();
    await page.waitForSelector('#ops-restate', { state: 'hidden' });
    await page.waitForFunction(() => !/下の案内/.test(document.getElementById('ops-result').innerText));
    await noOfferWords(page, '形が変わる');
    // (c) 欄が隠れる: 大きさを外す
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    const c = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.locator('#ops-undo').tap(); // 向き
    await page.waitForSelector('#ops-restate', { state: 'hidden' });
    await page.locator('#ops-undo').tap(); // 大きさ
    await page.waitForFunction(() => document.getElementById('ops-work-box').hidden);
    assert.doesNotMatch(await resultText(page), DOWN, '欄が隠れたあと');
    // (d) 送信が通信断で終わり、作品を読み直した結果の文に替わる（案内を指す文は残らない）
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    const d = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    assert.match(await resultText(page), DOWN);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    rewrite(d.workId, 2, withPrinterC);
    await goButton(page).tap();
    await page.waitForFunction(() => /読み直したところ/.test(document.getElementById('ops-result').innerText));
    assert.doesNotMatch(await resultText(page), DOWN);
    await page.unroute('**/save');
    // (e) パネルの開閉
    await page.locator('#close-ops').tap();
    await page.locator('#gen-ops').tap();
    await ready(page);
    await settled(page);
    await noOfferWords(page, '開閉');
    assert.doesNotMatch(await resultText(page), DOWN);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('37. 409 で中身が違うと分かっている間は、パネル先頭の行・欄の本文も「保存済み」「同じ形」と言わない（409 を受けていないときの文は変わらない）', async () => {
  const { context, page, problems } = await openApp();
  try {
    await mismatchScene(page, withShape);
    assert.match(await page.locator('#ops-save').innerText(), /書き出/);
    await pressSave(page);
    await offerShown(page);
    await page.waitForTimeout(500);
    assert.doesNotMatch(await page.locator('#ops-save').innerText(), /保存済み/, 'パネル先頭の行');
    assert.match(await page.locator('#ops-save').innerText(), /書き出/);
    assert.doesNotMatch(await page.locator('#gen-dock-status').innerText(), /保存済み/);
    await cancelButton(page).tap();
    await page.waitForSelector('#ops-restate', { state: 'hidden' });
    assert.match(await text(page), /^作品「.+」の v2 と同じ加工です（保存したときの形のデータはいまと違います）。$/, '欄の本文（違いの種類を言う）');
    assert.doesNotMatch(await text(page), /同じ形/);
    // パネルを開き直すと、409 を受けていない通常の文に戻る（読み直しで事実を確かめる前の推測はしない）
    await page.locator('#close-ops').tap();
    await page.locator('#gen-ops').tap();
    await ready(page);
    await settled(page);
    assert.match(await text(page), /^作品「.+」の v2 と同じ形です。$/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('38. 壊れた版: パネルを閉じて開き直しても、壊れた版の文と作品の行（名前）を保つ', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, null);
    breakVersion(a.workId, 2);
    await pressSave(page);
    await waitResult(page, /版を足せません/);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-ops').tap();
    await ready(page);
    await page.waitForTimeout(500);
    const BROKEN = 'この作品の最新の版を読めないため、版を足せません。修復には手作業が要ります。';
    assert.equal(await text(page), BROKEN);
    assert.equal(await page.locator('#ops-work-recheck').isVisible(), false);
    assert.equal(await saveButton(page).isVisible(), false);
    assert.match(await page.locator('#ops-work').innerText(), /^保存の試験 \d+$/);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /確かめられませんでした/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('39. 320×568: 違いが 3 項目の案内は 400px 以下、案内の中のどの文字も 12px 以上', async () => {
  const { context, page, problems } = await openApp(SMALL);
  try {
    await mismatchScene(page, (snap) => {
      withPrinter(snap);
      snap.check.level = snap.check.level === 'ok' ? 'warn' : 'ok';
      snap.check.unverified = ['とても長い名前の未検証の事項その一', 'とても長い名前の未検証の事項その二', 'とても長い名前の未検証の事項その三'];
    });
    await pressSave(page);
    await offerShown(page);
    const m = await page.evaluate(() => {
      const box = document.getElementById('ops-restate');
      const sizes = [...box.querySelectorAll('*')].filter((n) => n.childNodes.length && [...n.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())).map((n) => parseFloat(getComputedStyle(n).fontSize));
      return { height: Math.round(box.getBoundingClientRect().height), min: Math.min(...sizes), rows: box.querySelectorAll('.rr').length, scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth };
    });
    assert.equal(m.rows, 3);
    assert.ok(m.height <= 400, `案内の高さ ${m.height}px`);
    assert.ok(m.min >= 12, `最小の文字 ${m.min}px`);
    assert.ok(m.scroll <= m.client);
    console.log(`# 案内の高さ（320×568・違い 3 項目）: ${m.height}px`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`29. ${label}: 再保存の案内（形の違いを含む・長い要約）が横にはみ出さず、ボタンは 44px 以上`, async () => {
    const { context, page, problems } = await openApp(viewport);
    try {
      await mismatchScene(page, (snap) => {
        withShape(snap);
        withPrinter(snap);
        snap.check.level = snap.check.level === 'ok' ? 'warn' : 'ok';
        snap.check.unverified = ['とても長い名前の未検証の事項その一', 'とても長い名前の未検証の事項その二'];
        snap.check.triangles += 2;
      });
      await pressSave(page);
      await offerShown(page);
      const text = await page.locator('#ops-restate-text').innerText();
      assert.match(text, /^v2 は同じ加工の版ですが、保存したときの検査の結果・プリンターの設定・形のデータがいまと違います。v2 は残ります。$/);
      assert.match(await page.locator('#ops-restate-more').innerText(), /^ほかにも違う項目: 面の数$/);
      await page.locator('#ops-restate').scrollIntoViewIfNeeded();
      const measure = () => page.evaluate(() => {
        const out = [];
        for (const sel of ['#ops-restate-go', '#ops-restate-cancel', '#ops-restate-recheck']) {
          const el = document.querySelector(sel);
          if (!el || el.offsetParent === null) continue;
          const r = el.getBoundingClientRect();
          out.push([sel, Math.round(r.height), Math.round(r.left), Math.round(r.right)]);
        }
        const body = document.querySelector('#mesh-ops .ops-body');
        const box = document.getElementById('ops-restate').getBoundingClientRect();
        return { out, scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, bodyScroll: body.scrollWidth, bodyClient: body.clientWidth, boxRight: box.right };
      });
      let m = await measure();
      assert.equal(m.out.length, 3, '3 つのボタンが見える');
      for (const [sel, height, left, right] of m.out) { assert.ok(height >= 44, `${sel} の高さ ${height}`); assert.ok(left >= 0 && right <= m.client, `${sel} が画面の中 ${left}-${right}`); }
      assert.ok(m.scroll <= m.client && m.bodyScroll <= m.bodyClient + 1 && m.boxRight <= m.client, `横スクロールなし ${JSON.stringify(m)}`);
      await page.locator('#ops-restate-recheck').tap();
      await page.waitForFunction(() => document.getElementById('ops-restate-go').getAttribute('aria-disabled') === null);
      m = await measure();
      assert.ok(m.scroll <= m.client && m.bodyScroll <= m.bodyClient + 1, `確かめ直しのあとも横スクロールなし ${JSON.stringify(m)}`);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('40. 「この版に戻す」の読み直しの間・確認を出している間は、保存を押しても POST を送らない。やめれば保存できる', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  assert.equal(first.status, 201);
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    await addOrient(page, '+x'); // 保存していない加工（v1 と違う形）
    assert.equal(await saveButton(page).innerText(), 'v2 として保存');
    await page.locator('#ops-history-title').tap();
    const rowButton = page.locator('#ops-history-list .ops-version button').first();
    // 読み直し（GET）を止めて押す
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let held = false;
    await page.route(new RegExp(`/api/gen/assets/${assetId}(\\?.*)?$`), async (route) => { if (!held) { held = true; await gate; } await route.continue(); });
    await rowButton.tap();
    await page.waitForFunction(() => document.getElementById('mesh-ops').getAttribute('aria-busy') === 'true');
    assert.equal(await saveButton(page).getAttribute('aria-disabled'), 'true', '読み直しの間は保存を押せない');
    await saveButton(page).dispatchEvent('click'); // aria-disabled でも届いた押下は、処理の側で捨てる
    release();
    // 確認を出している間
    await page.waitForSelector('#confirm[open]');
    assert.equal(await saveButton(page).getAttribute('aria-disabled'), 'true', '確認の間も保存を押せない');
    await saveButton(page).dispatchEvent('click');
    assert.deepEqual(saves, [], 'どちらの間も POST を送っていない');
    await page.locator('#confirm-cancel').tap();
    await page.waitForFunction(() => !document.getElementById('confirm').open && document.getElementById('ops-work-save').getAttribute('aria-disabled') !== 'true');
    assert.equal(await saveButton(page).innerText(), 'v2 として保存', 'やめれば、保存できる状態に戻る');
    await pressSave(page);
    await waitResult(page, /を v2 として作品に保存しました。/);
    assert.equal(saves.length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('42. 再保存の 5xx（書けていた）: 「保存できませんでした」と言わず、作品の最新は v3 だが再保存の版かは確かめられていないと言う。「確かめる」の 200 で成立。版は増えている', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', async (route) => { await route.fetch(); await route.fulfill(json(500, SERVER_ERR)); });
    await goButton(page).tap();
    await waitResult(page, /この再保存による版かどうかは確かめられていません/);
    assert.match(await resultText(page), /サーバーがエラーを返しました。読み直したところ、作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。v2 は残っています。/);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存できませんでした|サーバーの文|作品には v3 があります|保存されていました/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.equal(saves.length, 2, '読み直しだけでは何も送らない');
    await page.unroute('**/save');
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.equal(saves.length, 3);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('43. 5xx のあと読み直しにも失敗: 「保存できませんでした」と断定せず、確かめられなかった旨だけを言う（再保存・通常の保存の両方）', async () => {
  const { context, page, problems } = await openApp();
  try {
    // (a) 再保存
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', async (route) => { await route.fetch(); await route.fulfill(json(500, SERVER_ERR)); });
    await page.route('**/api/gen/mesh-works**', (route) => route.abort('connectionreset'));
    await goButton(page).tap();
    await waitResult(page, /保存できたかを確かめられませんでした/);
    assert.equal(await resultText(page), '注意サーバーがエラーを返しました。保存できたかを確かめられませんでした。');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存できませんでした/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.unroute('**/save');
    await page.unroute('**/api/gen/mesh-works**');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    // (b) 通常の保存
    const assetId = await makeAsset();
    await openReady(page, assetId);
    await page.route('**/save', async (route) => { await route.fetch(); await route.fulfill(json(500, SERVER_ERR)); });
    await page.route('**/api/gen/mesh-works**', (route) => route.abort('connectionreset'));
    await pressSave(page);
    await waitResult(page, /保存できたかを確かめられませんでした/);
    assert.equal(await resultText(page), '注意サーバーがエラーを返しました。保存できたかを確かめられませんでした。');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存できませんでした/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('44. restate_stale が詳細なしで返った（違いが 0 種類に戻った）: 「同じ加工です（中身は違います）」と言わず、確かめたあとに状態が変わった旨だけを言う', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    const v1 = JSON.parse(rdb.prepare('SELECT snapshot_json FROM mesh_versions WHERE work_id = ? AND seq = 1').get(a.workId).snapshot_json);
    rewrite(a.workId, 2, (snap) => { snap.printer = v1.printer; }); // 案内を見ている間に、v2 のプリンター設定が元に戻った（違いが無くなった）
    await goButton(page).tap();
    await waitResult(page, /確かめたあとに状態が変わりました/);
    assert.equal(await resultText(page), '注意確かめたあとに状態が変わりました。作品には保存していません。');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /同じ加工|中身が違|中身は/);
    assert.doesNotMatch(await page.locator('#gen-dock-status').innerText(), /同じ加工|中身/);
    assert.equal(saves.length, 2);
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`45. ${label}: restate_stale のあと、知らせと「もう一度確かめる」が本文の見える範囲に入り、フォーカスは押せるボタンにある`, async () => {
    const { context, page, problems, saves } = await openApp(viewport);
    try {
      const { workId } = await mismatchScene(page, withPrinter);
      await pressSave(page);
      await offerShown(page);
      rewrite(workId, 2, withPrinterC);
      await goButton(page).tap();
      await page.waitForFunction(() => document.activeElement?.id === 'ops-restate-recheck');
      const m = await page.evaluate(() => {
        const r = (id) => document.getElementById(id).getBoundingClientRect();
        const body = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect();
        return { body: [body.top, body.bottom], notice: [r('ops-restate-notice').top, r('ops-restate-notice').bottom], recheck: [r('ops-restate-recheck').top, r('ops-restate-recheck').bottom], noticeText: document.getElementById('ops-restate-notice').innerText };
      });
      assert.match(m.noticeText, /確認結果が変わりました/);
      const inBody = (key) => m[key][0] >= m.body[0] - 1 && m[key][1] <= m.body[1] + 1;
      assert.ok(inBody('recheck'), `recheck が本文の見える範囲にある ${JSON.stringify(m)}`);
      // 知らせの上端から押せるボタンの下端までが本文の高さに入るときは、知らせも見える（320 幅では入らないので、押せるボタンを優先して見せる）
      const fits = m.recheck[1] - m.notice[0] <= m.body[1] - m.body[0];
      if (fits) assert.ok(inBody('notice'), `知らせが本文の見える範囲にある ${JSON.stringify(m)}`);
      console.log(`# ${label}: 知らせと確かめ直しが同時に入る高さか: ${fits}`);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'ops-restate-recheck');
      // フォーカスが「もう一度確かめる」にあるまま Enter: 確かめ直しが動き、保存の POST は増えない。主のボタンにフォーカスが移り、直後の Enter（armedAt の間）でも増えない
      const before = saves.length;
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.getElementById('ops-restate-go').getAttribute('aria-disabled') === null && document.activeElement?.id === 'ops-restate-go');
      await page.keyboard.press('Enter'); // 待ちを挟まず、フォーカスが移った直後（armedAt の間）に送る（試験 30 と同じ。遅い CI で窓を越えないよう、検証はすべてこのあと）
      assert.equal(saves.length, before, '確かめ直しでは送らない');
      await waitResult(page, /もう一度押すと保存します/);
      // 確かめ直しのあとも、主のボタンが本文の見える範囲に入る（320 幅でも画面の外に出ない）
      await page.waitForFunction(() => { const r = document.getElementById('ops-restate-go').getBoundingClientRect(); const b = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect(); return r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1; });
      assert.equal(saves.length, before, '直後の Enter（armedAt の間）でも POST が増えない');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('46. 項目名「プリンター」は折り返さず、320 幅でも横にはみ出さない', async () => {
  const { context, page, problems } = await openApp(SMALL);
  try {
    await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    const m = await page.evaluate(() => {
      const b = document.querySelector('#ops-restate-rows .rr b');
      return { lines: (() => { const rg = document.createRange(); rg.selectNodeContents(b); return new Set([...rg.getClientRects()].map((q) => Math.round(q.top))).size; })(), scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth };
    });
    assert.equal(m.lines, 1, JSON.stringify(m));
    assert.ok(m.scroll <= m.client, JSON.stringify(m));
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('47. 320×568: 再保存の要求が届かなかったときの注意文が、本文の見える範囲に入る', async () => {
  const { context, page, problems } = await openApp(SMALL);
  try {
    await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    await page.waitForFunction(() => { const r = document.getElementById('ops-work-result').getBoundingClientRect(); const b = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect(); return r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1; });
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('48. 再保存の 5xx のあと、作品の最新が v4（他の画面が書いた）: 「保存できませんでした」と断定せず、サーバーがエラーを返した旨と読み直した事実を言う', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', async (route) => {
      await route.fetch(); // v3 が書かれる
      const v3 = rdb.prepare('SELECT * FROM mesh_versions WHERE work_id = ? AND seq = 3').get(a.workId);
      rdb.prepare('INSERT INTO mesh_versions (id, work_id, seq, asset_id, original_sha256, token, shape, snapshot_json, created_at) VALUES (?, ?, 4, ?, ?, ?, ?, ?, ?)').run(globalThis.crypto.randomUUID(), a.workId, v3.asset_id, v3.original_sha256, v3.token, v3.shape, v3.snapshot_json, v3.created_at);
      await route.fulfill(json(500, SERVER_ERR));
    });
    await goButton(page).tap();
    await waitResult(page, /作品の最新は v4 です/);
    assert.equal(await resultText(page), '注意サーバーがエラーを返しました。読み直したところ、作品の最新は v4 です。');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存できませんでした|サーバーの文/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('49. restate_stale の details はあるが読めない: 「違いがある」の印を残し、「同じ形」「保存済み」と言わない（詳細なしの試験 44 とは別）', async () => {
  const { context, page, problems } = await openApp();
  try {
    const { workId } = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    rewrite(workId, 2, withPrinterC);
    await page.route('**/save', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      assert.equal(body.error.code, 'restate_stale');
      body.error.details.restate.saved.printer.name = ''; // 読めない（厳格な検証で拒まれる）details
      await route.fulfill({ response: res, json: body });
    });
    await goButton(page).tap();
    await waitResult(page, /確認結果が変わりました|状態が変わりました|保存/);
    await page.waitForFunction(() => document.getElementById('ops-restate').hidden);
    const all = `${await page.locator('#mesh-ops').innerText()}\n${await page.locator('#gen-dock-status').innerText()}`;
    assert.doesNotMatch(all, /同じ形|保存済み/, '読めない details では「同じ形」「保存済み」と言わない');
    assert.doesNotMatch(all, /サーバーの文/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`50. ${label}: 保存を画面の下端で押して初めて案内が出たとき、案内の先頭と主のボタン・「やめる」が本文の見える範囲に入る。フォーカスは欄の見出しのまま`, async () => {
    const { context, page, problems } = await openApp(viewport);
    try {
      await mismatchScene(page, withPrinter);
      await saveButton(page).evaluate((b) => b.scrollIntoView({ block: 'end' }));
      await pressSave(page);
      await offerShown(page);
      await page.waitForTimeout(600);
      const m = await page.evaluate(() => {
        const r = (id) => document.getElementById(id).getBoundingClientRect();
        const body = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect();
        return { body: [body.top, body.bottom], text: [r('ops-restate-text').top, r('ops-restate-text').bottom], go: [r('ops-restate-go').top, r('ops-restate-go').bottom], cancel: [r('ops-restate-cancel').top, r('ops-restate-cancel').bottom] };
      });
      const inBody = (key) => m[key][0] >= m.body[0] - 1 && m[key][1] <= m.body[1] + 1;
      assert.ok(inBody('go'), `主のボタンが見える範囲にある ${JSON.stringify(m)}`);
      assert.ok(inBody('cancel'), `「やめる」が見える範囲にある ${JSON.stringify(m)}`);
      assert.ok(inBody('text'), `案内の先頭（違いが 1 種類）が見える範囲にある ${JSON.stringify(m)}`);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'ops-work-title', 'フォーカスは欄の見出しのまま');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('RS1. 通常の保存: 要求は届いて 409 version_mismatch（同じ token・確認結果が違う。何も書かない）だが応答が失われた: 「保存されていました」「v2 と同じ形」で言い切らず（「同じ加工の版が v2 として保存済み」と、形のデータ・確認結果・設定が同じかは確かめていないことを言う）、いまの内容で保存されたかは確かめていないと言う', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    let status = null;
    await page.route('**/save', async (route) => { const r = await route.fetch(); status = r.status(); await route.abort('connectionreset'); });
    await pressSave(page);
    await waitResult(page, /読み直/);
    assert.equal(status, 409);
    assert.equal(await resultText(page), '注意通信が途切れましたが、読み直したところ、同じ加工の版が作品の v2 として保存済みです。v2 の形のデータ・確認結果・プリンターの設定がいまと同じかは確かめていません。');
    assert.doesNotMatch(await resultText(page), /保存されていました|保存しました|同じ形です/, '「保存済み」は「同じ加工の版が…として保存済み」の形でだけ言う');
    assert.deepEqual(await versionsOf(a.workId), [1, 2], '何も書かれていない');
    assert.equal(saves.length, 1, '自動では送り直さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS2. 再保存の要求は届かず、別の画面が別の形で v3 を足した: 「作品には v3 があります」と言わず（token が違う）、成立していないと言い、印は外す。最新を取り込む', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await loseResponseAfter(page, async () => {
      const token = await putOps(a.assetId, [...SCALE, { op: 'orient', up: '-x' }]);
      assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token, workId: a.workId, baseSeq: 2 })).status, 201);
    }, 'cut', false);
    const before = await page.locator('#ops-list').innerText();
    await goButton(page).tap();
    await waitResult(page, /この再保存の版ではありません/);
    const result = await resultText(page);
    assert.match(result, /^注意通信が途切れましたが、読み直したところ、作品の最新は v3 ですが、この再保存の版ではありません（別の保存が入っています）。v2 は残っています。最新の内容を表示しました。$/);
    assert.doesNotMatch(result, /作品には v3 があります|保存されていました|保存しました/);
    assert.equal(await goButton(page).isVisible(), false);
    // 言っているとおり、最新（別の画面が足した向きの加工）を取り込んでいる。保存先も最新の v3 を指す
    const after = await page.locator('#ops-list').innerText();
    assert.match(before, /\+x を上にする/);
    assert.match(after, /-x を上にする/, '操作の一覧が、別の画面の加工（-x を上にする）に置き換わっている');
    assert.doesNotMatch(after, /\+x を上にする/);
    assert.match(await text(page), /v3/, '保存先の欄が最新の v3 を指す');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません/, '別の保存が先に入った（token の不一致）と分かったので、印は外れる');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS2b. RS2 の変種: 別の保存が先に入ったが、資産の読み直しが通信断: 「最新の内容を表示しました」とは言わず、確かめられなかった旨と「もう一度確かめる」を出す', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await loseResponseAfter(page, async () => {
      const token = await putOps(a.assetId, [...SCALE, { op: 'orient', up: '-x' }]);
      assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token, workId: a.workId, baseSeq: 2 })).status, 201);
    }, 'cut', false);
    await page.route(`**/api/gen/assets/${a.assetId}`, (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.continue()));
    await goButton(page).tap();
    await waitResult(page, /この再保存の版ではありません/);
    const result = await resultText(page);
    assert.match(result, /最新を確かめられませんでした/);
    assert.doesNotMatch(result, /最新の内容を表示しました/);
    assert.equal(await page.locator('#ops-work-recheck').isVisible(), true);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS5. 再保存の通信断（読み直し時は v2。印が立つ）→ 自分の再保存は遅れて届き v3 → 別の画面が v4 を足す → 開き直すと確かめられなかった事実を 1 回言い、印は外れる（成立とは言わない）', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    let later;
    await page.route('**/save', async (route) => {
      const body = route.request().postData();
      later = new Promise((resolve) => { setTimeout(async () => resolve(await post(`/api/gen/assets/${a.assetId}/save`, JSON.parse(body))), 1000); });
      await route.abort('connectionreset');
    });
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    assert.equal((await later).status, 201);
    await page.unroute('**/save');
    await page.locator('#close-ops').tap();
    const token = await putOps(a.assetId, [...SCALE, { op: 'orient', up: '-x' }]);
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token, workId: a.workId, baseSeq: 3 })).status, 201);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4]);
    await reopen(page);
    await settled(page);
    await waitResult(page, LOST3);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    // 同じ token の v3 は、v4 が入ったあとも読み直しだけでは成立にしない。最新が v4 で確かめる手段がないので、開いたときに事実を 1 回言って印を外す（戻る通知は通常の文）
    const t = await toastText(page);
    assert.doesNotMatch(t, /分かりません|履歴|保存されていました/, `toast: ${t}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS3. 再保存の通信断（読み直し時は v2）のあと、遅れて同じ要求が v3 を書く: 開き直しても成立とは言わず「確かめる」を出す（印は残る）。確かめて 200 になって初めて印が外れる', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    let later;
    await page.route('**/save', async (route) => {
      const body = route.request().postData();
      later = new Promise((resolve) => { setTimeout(async () => resolve(await post(`/api/gen/assets/${a.assetId}/save`, JSON.parse(body))), 1000); });
      await route.abort('connectionreset');
    });
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    assert.equal((await later).status, 201);
    await page.unroute('**/save');
    await page.locator('#close-ops').tap();
    await reopen(page);
    await settled(page);
    // 同じ token・同じ要約の v3 でも、読み直しだけでは成立にしない: 「同じ形です」とは言わず、「確かめる」を出す
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    assert.equal(await page.locator('#ops-work-text').isVisible(), false);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /v3 と同じ形です|保存されていました/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_UNSURE_TOAST, '印は残る');
    // 明示の「確かめる」の 200（created:false）で初めて成立し、印が外れる
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません/, '確かめて成立したので、印は外れる');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS4. 再保存の通信断（v2 のまま）: 開き直しても、v2 が同じ token なだけでは印は外れない。戻る通知は「保存できたかは分かりません」のまま', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    await page.unroute('**/save');
    await page.locator('#close-ops').tap();
    await reopen(page);
    await settled(page);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const kept = await toastText(page);
    assert.match(kept, RESTATE_PENDING_TOAST, 'v2 のままの間は印が残る（token の一致で外さない）。どの保存の話かを言う');
    assert.doesNotMatch(kept, /保存できたかは分かりません。もう一度開いて保存を押しても、版は重複しません。/, '通常の保存の文とは言い分ける');
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS6. 再保存の通信断 → 設計に戻る → 作品一覧から同じ資産を開き直す（v2 のまま）: 再保存の印は資産に結び付いて残り、戻る通知は再保存の「分かりません」のまま。自動では送り直さない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_PENDING_TOAST, '再保存が届いたか分からない');
    const sent = saves.length;
    for (let i = 0; i < 2; i += 1) { // 一覧から開き直す（新しい結果の表示。参照が変わる）。何度開き直しても、v2 のままの間は印が外れない
      const toast = await reopenFromListAndLeave(page, a.assetId);
      assert.match(toast, RESTATE_PENDING_TOAST, `v2 のままの間は再保存の「分かりません」のまま（${i + 1} 回目）`);
      assert.doesNotMatch(toast, /保存できたかは分かりません。もう一度開いて保存を押しても/, '通常の保存の文に変わらない');
      assert.doesNotMatch(toast, /保存していません/);
    }
    assert.equal(saves.length, sent, '自動では送り直さない');
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS7. RS6 のあと、遅れて同じ再保存が v3 を書く: 作品一覧から開き直しても成立とは言わず「確かめる」を出す。確かめて 200 になって初めて印が外れ、戻る通知は「分かりません」と言わない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    const bodies = [];
    await page.route('**/save', async (route) => { bodies.push(JSON.parse(route.request().postData())); await route.abort('connectionreset'); });
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_PENDING_TOAST);
    assert.match(await reopenFromListAndLeave(page, a.assetId), RESTATE_PENDING_TOAST, '反映の前は、分からないまま');
    assert.equal(bodies.length, 1);
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, bodies[0])).status, 201, '遅れてサーバーに届いた');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await clearToast(page);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    assert.equal(await page.locator('#ops-work-text').isVisible(), false, '「v3 と同じ形です」とは言わない（読み直しだけでは成立にしない）');
    assert.equal(bodies.length, 1, '開き直しただけでは送らない');
    await page.unroute('**/save');
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t = await toastText(page);
    assert.doesNotMatch(t, /分かりません/, `確かめて成立したので印は外れる。toast: ${t}`);
    assert.equal(t.trim(), '設計に戻りました。');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RV5. 形のデータ（shape の写し）が違う 409 version_mismatch の応答を失う: 「同じ形」と言わず、同じかは確かめていないと言う（注意の札）', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withShape);
    let status = null;
    await page.route('**/save', async (route) => { const r = await route.fetch(); status = r.status(); await route.abort('connectionreset'); });
    await pressSave(page);
    await waitResult(page, /読み直/);
    assert.equal(status, 409);
    const result = await resultText(page);
    assert.equal(result, '注意通信が途切れましたが、読み直したところ、同じ加工の版が作品の v2 として保存済みです。v2 の形のデータ・確認結果・プリンターの設定がいまと同じかは確かめていません。');
    assert.doesNotMatch(result, /同じ形です|保存されていました|保存しました/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2], '何も書かれていない');
    assert.equal(saves.length, 1, '自動では送り直さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RV1. 再保存の途中で閉じる（要求は届き v3 ができる）→ 開き直すと「確かめる」が出る（成立とは言わない）。確かめて 200 になると印が外れ、戻る通知は「分かりません」と言わない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    const { reached, release } = await holdSaveResponse(page);
    await goButton(page).tap();
    await reached;
    await page.locator('#close-ops').tap();
    await page.waitForFunction(() => /保存の途中で閉じました。/.test(document.body.innerText));
    release();
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.unroute('**/save');
    await reopen(page);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden); // 読み直しだけでは成立にしない: 「確かめる」を出す
    assert.equal(await page.locator('#ops-work-text').isVisible(), false);
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t = await toastText(page);
    assert.doesNotMatch(t, /分かりません|途中で閉じました/, `toast: ${t}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RV2. 再保存の通信断（届かず v2 のまま。印が立つ）→ 別の画面が別の token で v3 → 開き直すと印が外れる', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    await page.unroute('**/save');
    await page.locator('#close-ops').tap();
    const token = await putOps(a.assetId, [...SCALE, { op: 'orient', up: '-x' }]);
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token, workId: a.workId, baseSeq: 2 })).status, 201);
    await reopen(page);
    await settled(page);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t = await toastText(page);
    assert.doesNotMatch(t, /分かりません/, `toast: ${t}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RV3. 再保存の途中で閉じ、要求がサーバーに届かない（v2 のまま）: 印は再保存の印として残り（開き直すと「再保存は、保存できたか分かりません」）、一覧から開き直しても外れない。遅れて届いて v3 ができたら、確かめる 200 で外れる', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    // 要求をサーバーへ出さないまま（届かせない）保持し、送信中にパネルを閉じる。そのあと切断する
    let arrived;
    const reached = new Promise((resolve) => { arrived = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let settledRoute;
    const routeDone = new Promise((resolve) => { settledRoute = resolve; });
    const sent = [];
    await page.route('**/save', async (route) => { sent.push(JSON.parse(route.request().postData())); arrived(); await gate; await route.abort('connectionreset').catch(() => {}); settledRoute(); });
    await goButton(page).tap();
    await reached;
    await page.locator('#close-ops').tap();
    await page.waitForFunction(() => /保存の途中で閉じました。/.test(document.body.innerText));
    release();
    await routeDone; // 切断を返し終えてから外す（外す時に待機中の要求を通さない）
    await page.unroute('**/save');
    assert.deepEqual(await versionsOf(a.workId), [1, 2], '要求は届いていない');

    // 設計に戻る: 「保存していません」と言い切らず、保存の途中で閉じた旨（通常の保存の文）
    await backToDesign(page);
    const left = await toastText(page);
    assert.match(left, /保存の途中で閉じました。保存できたかは分かりません。/, `toast: ${left}`);
    assert.doesNotMatch(left, /保存していません|v3/);
    // 一覧から開き直す（v2 のまま。v2 が同じ token なだけでは外れない）。何度開き直しても、保存済みとは言わず、印は残る。
    // 読み直して確かめられなかった印は、再保存の印として「再保存は、保存できたか分かりません」と言う（通常の保存の文に変わらない）
    for (let i = 0; i < 2; i += 1) {
      const toast = await reopenFromListAndLeave(page, a.assetId);
      assert.match(toast, RESTATE_PENDING_TOAST, `再保存の印が残っている（${i + 1} 回目）: ${toast}`);
      assert.doesNotMatch(toast, /保存できたかは分かりません。もう一度開いて保存を押しても|保存していません|v3 と同じ形/);
    }
    assert.deepEqual(await versionsOf(a.workId), [1, 2], '自動では送り直さない');

    // 切断した要求が、遅れてサーバーに届いて v3 を書いた: 一覧から開き直すと、再保存の成立が確かめられて印が外れる
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, sent[0])).status, 201, '遅れてサーバーに届いた');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await clearToast(page);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden); // 開き直しでは成立と言わず、「確かめる」を出す
    assert.equal(await page.locator('#ops-work-text').isVisible(), false);
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t = await toastText(page);
    assert.doesNotMatch(t, /分かりません|途中で閉じました/, `toast: ${t}`);
    assert.equal(t.trim(), '設計に戻りました。');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RV4. 同じ資産に再保存の印があるまま、通常の保存の通信断のあと最新の版が壊れていると分かった: 通常の保存の確定（壊れた版の文）で、再保存の印は消えない（戻る通知は再保存の「分かりません」のまま）', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    // 1. 再保存が届かず（v2 のまま）、再保存の印が立つ
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    // 2. 同じ資産で形を変えて、通常の保存を押す。切断を返すと同時に最新の版（v2）が壊れる
    await page.unroute('**/save');
    await addOrient(page, '-x');
    await page.route('**/save', async (route) => { breakVersion(a.workId, 2); await route.abort('connectionreset'); });
    await pressSave(page);
    await waitResult(page, /最新の版を読めないため、版を足せません/);
    assert.equal((await page.locator('#ops-work-save').isVisible()), false, '版を足せない');
    // 3. 設計に戻る: 壊れた版の確定で外れるのは、その通常の保存の印だけ。再保存の印は、成否が確かめられていないので残る
    await page.unroute('**/save');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t = await toastText(page);
    assert.match(t, RESTATE_NONE_TOAST, `再保存の印が残っている: ${t}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS8. 再保存の応答を失い、読み直すと同じ token の v3 があるが中身が違う（別の端末が積んだ版かもしれない）: 「作品には v3 があります」と言わず、この再保存による版かは確かめられていないと言う。印は残り、自動では送り直さない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    // 要求は届いて v3 ができるが、v3 の中身は、この再保存が積むはずのものと違う（同じ token のまま別のプリンター設定）
    await loseResponseAfter(page, async () => { rewrite(a.workId, 3, withPrinterC); });
    let posts = 0;
    page.on('request', (req) => { if (/\/save$/.test(req.url()) && req.method() === 'POST') posts += 1; });
    await goButton(page).tap();
    await waitResult(page, /この再保存による版かどうかは確かめられていません/);
    const result = await resultText(page);
    assert.match(result, /通信が途切れましたが、読み直したところ、作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。v2 は残っています。/);
    assert.doesNotMatch(result, /作品には v3 があります|保存されていました|保存しました/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.waitForTimeout(500);
    assert.equal(posts, 1, '自動では送り直さない（再保存の POST は 1 回だけ）');
    await page.unroute('**/save');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_UNSURE_TOAST, '成立が確かめられていないので、印は残る');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS9. 再保存の応答を失い（読み直しでは v2 のまま）、要求は遅れて届いて v3 ができた: 案内のまま「再保存」を押し直すと 200（created:false）の応答で「すでに v3 として保存されています」と言い、版は増えない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    let later;
    let status = null;
    await page.route('**/save', async (route) => {
      const body = route.request().postData();
      later = new Promise((resolve) => { setTimeout(async () => resolve(await post(`/api/gen/assets/${a.assetId}/save`, JSON.parse(body))), 1000); });
      await route.abort('connectionreset');
    });
    await goButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    assert.equal((await later).status, 201);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.unroute('**/save');
    page.on('response', (res) => { if (/\/save$/.test(res.url()) && res.request().method() === 'POST') status = res.status(); });
    // 案内は残っている（読み直しでは v2 のままだったため）。同じ要求を明示の操作で押し直す: 冪等の応答（200）で、版は増えない
    await goButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.equal(await resultText(page), 'すでに v3 として保存されています。');
    assert.equal(status, 200, '冪等の応答（created:false）');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---- 再保存の版かどうか確かめられないとき: 「この再保存の版か確かめる」（同じ要求の冪等の応答で決める。自動では送らない）----

const verifyButton = (page) => page.locator('#ops-verify-go');
const UNVERIFIED_NOTE = '作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。v2 は残っています。';
const FOREIGN_NOTE = '作品の最新は v3 ですが、この再保存の版かは確かめられませんでした。v3 と同じ加工で、このまま書き出せます。v2 は残っています。';
const FOREIGN_ROW = '作品の v3 と同じ加工です（v3 に記録された確認結果・プリンターが、いまと同じかは確かめられていません）。';
const FOREIGN_LINE = 'v3 と同じ加工・STL / GLB を書き出せます';
const MOVED_NOTE = '作品または形が、別の画面で変わりました。v3 がこの再保存の版かは確かめられません。v2 は残っています。';
const CUT_LEAD = '通信が途切れましたが、';
const PENDING_NOTE = '前回の再保存（v3 として保存）は、いまのところ作品に入っていません。v2 は残っています。';
const restatePosts = (saves) => saves.filter((body) => Object.hasOwn(body, 'restate'));
const saveLine = (page) => page.locator('#ops-save').innerText();

/** 形のデータ（shape）だけが違う再保存を押し、応答だけ失う（要求はサーバーに届いて v3 ができる）。読み直すと「この再保存による版かどうか確かめられていません」（unverified）。 */
async function shapeOnlyUnverified(page) {
  const a = await mismatchScene(page, withShape);
  await pressSave(page);
  await offerShown(page);
  await page.locator('#ops-restate-recheck').tap();
  await page.waitForFunction(() => document.getElementById('ops-restate-go').getAttribute('aria-disabled') === null && !document.getElementById('ops-restate').hidden);
  await loseResponseAfter(page, async () => {});
  await goButton(page).tap();
  await waitResult(page, /この再保存による版かどうかは確かめられていません/);
  await page.unroute('**/save');
  return a;
}

test('RS10. shape だけが違う再保存で応答だけ失う: 注意と「確かめる」が出て、先頭の行は「保存済み」と言わない。確かめると同じ要求が 1 回だけ送られ、200（created:false）で「すでに v3 として保存されています」・印が外れる', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await shapeOnlyUnverified(page);
    assert.equal(await page.locator('#ops-verify').isVisible(), true);
    assert.equal(await page.locator('#ops-verify-text').innerText(), `通信が途切れました。${UNVERIFIED_NOTE}`, '通信断の直後の 1 回だけ、欄の先頭に足す');
    assert.equal(await page.locator('#ops-verify').getAttribute('aria-label'), '再保存の版の確認');
    assert.equal(await verifyButton(page).getAttribute('aria-describedby'), 'ops-verify-text');
    assert.equal(await verifyButton(page).innerText(), 'この再保存の版か確かめる');
    assert.ok((await verifyButton(page).boundingBox()).height >= 44, 'ボタンは 44px 以上');
    assert.equal(await verifyButton(page).getAttribute('aria-disabled'), null);
    assert.equal(await saveLine(page), 'v3 と同じ形・再保存は未確認・STL / GLB を書き出せます', '先頭の行は「保存済み」と言わない');
    assert.doesNotMatch(await page.locator('#gen-dock').innerText(), /保存済み/, 'ドックも「保存済み」と言わない');
    assert.equal(await page.locator('#ops-work-text').isVisible(), false, '「同じ形です」とも言わない');
    assert.equal(await page.locator('#ops-work-result').isVisible(), false, '同じ文を重ねない');
    assert.match(await resultText(page), /通信が途切れましたが、読み直したところ、作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。v2 は残っています。/);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存しました|保存されていません|保存されていました/);
    assert.equal(restatePosts(saves).length, 1);
    await page.waitForTimeout(800);
    assert.equal(restatePosts(saves).length, 1, '自動では送らない');
    let status = null;
    page.on('response', (res) => { if (/\/save$/.test(res.url()) && res.request().method() === 'POST') status = res.status(); });
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.equal(await resultText(page), 'すでに v3 として保存されています。');
    assert.equal(status, 200, '同じ要求の冪等の応答（created:false）');
    assert.equal(restatePosts(saves).length, 2, '再保存の POST は最初と確かめるの 2 回');
    assert.deepEqual(saves.at(-1), saves.at(-2), '失われた要求と同じ要求（同じ restate キー・baseSeq・workId・token）');
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '印が外れ、確かめるボタンは消える');
    assert.equal(await saveLine(page), '作品の v3 として保存済み・STL / GLB を書き出せます', '成立が分かったので、通常の文');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const toast = await toastText(page);
    assert.doesNotMatch(toast, /分かりません|保存していません/, '設計に戻る通知は通常のもの');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS11. 同じ token の別内容の v3（RS8 の状況）で「確かめる」: 409 のあと読み直して 3 条件が揃うので「この再保存の版かは確かめられませんでした」。印が外れ、版は増えない。「保存済み」とは言わない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await loseResponseAfter(page, async () => { rewrite(a.workId, 3, withPrinterC); });
    await goButton(page).tap();
    await waitResult(page, /この再保存による版かどうかは確かめられていません/);
    await page.unroute('**/save');
    assert.equal(await page.locator('#ops-verify').isVisible(), true);
    assert.equal(await saveLine(page), 'v3 と同じ形・再保存は未確認・STL / GLB を書き出せます');
    let status = null;
    page.on('response', (res) => { if (/\/save$/.test(res.url()) && res.request().method() === 'POST') status = res.status(); });
    await verifyButton(page).tap();
    await waitResult(page, /この再保存の版かは確かめられませんでした/);
    assert.equal(await resultText(page), `注意${FOREIGN_NOTE}`);
    assert.equal(status, 409);
    assert.equal(restatePosts(saves).length, 2);
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '印が外れる');
    assert.doesNotMatch(await saveLine(page), /保存済み/, '別の内容の版を「保存済み」と言わない');
    assert.equal(await saveLine(page), FOREIGN_LINE, '先頭行は「保存済み」でも「違う」でもなく、同じ形・書き出せる、と言う');
    assert.doesNotMatch(await page.locator('#gen-dock').innerText(), /保存済み|違います/, 'ドックも同じ');
    assert.doesNotMatch(await resultText(page), /別の保存が先/, '設定や検査結果の変化でも起きうるので、別の保存が先とは言わない');
    assert.equal(await page.locator('#ops-work-text').innerText(), FOREIGN_ROW, '欄の文は、v3 と同じ形で、記録された確認結果・プリンターがいまと同じかは確かめていないと言う');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '版は増えない');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません/, '成立しないと分かったので、「分かりません」は残らない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS15. 同じ token・同じ要約で、形の指紋だけが違う v3（別の要求による版）: 応答を失ったあとの読み直しも、開き直しも「成立」「保存されていました」と言わない。「確かめる」は 409 になり、成立と言わず、版は増えない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    // 要求は届いて v3 ができるが、別の要求が書いた版を合成する: token・要約（確認結果・プリンター）は、この再保存が積むはずのものと同じで、形の指紋（shape）だけが違う
    await loseResponseAfter(page, async () => { rewrite(a.workId, 3, withShape); });
    await goButton(page).tap();
    await waitResult(page, /この再保存による版かどうかは確かめられていません/);
    await page.unroute('**/save');
    const result = await resultText(page);
    assert.match(result, /作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。/);
    assert.doesNotMatch(result, /作品には v3 があります|保存されていました|保存しました|成立/);
    assert.equal(await saveLine(page), 'v3 と同じ形・再保存は未確認・STL / GLB を書き出せます');
    assert.equal(await page.locator('#ops-verify').isVisible(), true);
    assert.equal(restatePosts(saves).length, 1, '読み直しでは送らない');
    // 閉じて開き直しても、成立とは言わず、設計に戻る通知は確かめる操作ができると言う。送らない
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_UNSURE_TOAST);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    assert.equal(await page.locator('#ops-work-text').isVisible(), false);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存されていました|v3 と同じ形です|作品には v3 があります/);
    await page.waitForTimeout(500);
    assert.equal(restatePosts(saves).length, 1, '開き直しだけでは送らない');
    // 明示の「確かめる」: サーバーが 409（同じ要求の版ではない）を返し、画面は成立と言わない
    const res = verifyStatus(page);
    await verifyButton(page).tap();
    await waitResult(page, /この再保存の版かは確かめられませんでした/);
    assert.equal(res.status, 409);
    assert.equal(restatePosts(saves).length, 2);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /すでに v3 として保存されています|保存されていました|保存しました/);
    assert.doesNotMatch(await saveLine(page), /保存済み/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '版は増えない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

const LOST3 = /前回の再保存（v3）が作品に入ったかは、確かめられませんでした。/;
const lostSceneBase = async (page) => {
  const a = await mismatchScene(page, withPrinter);
  await pressSave(page);
  await offerShown(page);
  await loseResponseAfter(page, async () => {});
  await goButton(page).tap();
  await waitResult(page, /この再保存による版かどうかは確かめられていません/);
  await page.unroute('**/save');
  return a;
};

test('RP1. 再保存の応答を失い（v3 ができる・未確認）、確かめずに形を変えて v4 を通常の保存: 「確かめられなかった」を 1 回だけ言い、印は外れる。戻る通知は 1 回目も 2 回目も通常の文。v4 のあとの変更の通知を隠さない。v5 のあとも「分かりません」と言わない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await lostSceneBase(page);
    await addOrient(page, '-x');
    assert.equal(await saveButton(page).innerText(), 'v4 として保存');
    await saveButton(page).tap();
    await waitResult(page, /v4 として作品に保存しました/);
    const result = await resultText(page);
    assert.match(result, LOST3);
    assert.doesNotMatch(result, /保存されていました|保存済み|履歴で確かめ|確かめてください/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4]);
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '確かめる手段がないので、ボタンは出さない');
    const posts = saves.length;
    // 形を変えて閉じる: 未保存の変更の通知が出て、「分かりません」は出ない（事実はもう言った）
    await addOrient(page, '+x');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t1 = await toastText(page);
    assert.match(t1, /v4 のあとの変更は作品に入っていません。/, `toast: ${t1}`);
    assert.doesNotMatch(t1, /分かりません|確かめられませんでした|履歴/);
    // 2 回目: 通常の文のまま
    await openAsset(page, a.assetId);
    await settled(page);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t2 = await toastText(page);
    assert.doesNotMatch(t2, /分かりません|確かめられませんでした|履歴/, `toast: ${t2}`);
    // v5 を保存した直後も、古い注意は出ない
    await openAsset(page, a.assetId);
    await settled(page);
    await addOrient(page, '+x');
    await saveButton(page).tap();
    await waitResult(page, /v5 として作品に保存しました/);
    assert.doesNotMatch(await resultText(page), /確かめられませんでした|分かりません|保存されていました/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません|確かめられませんでした/);
    assert.equal(saves.length, posts + 1, '自動では何も送らない（v5 の保存の 1 回だけ）');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RP2. 再保存の応答を失ったあと、別の画面が形を変えて v4 を足した: 開き直すと、確かめられなかった事実を 1 回だけ言い、印は外れる（「確かめる」は出ない）。自動では何も送らず、戻る通知は通常の文', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await lostSceneBase(page);
    await page.locator('#close-ops').tap();
    const token = await putOps(a.assetId, [...SCALE, { op: 'orient', up: '-x' }]);
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token, workId: a.workId, baseSeq: 3 })).status, 201);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4]);
    await reopen(page);
    await settled(page);
    await waitResult(page, LOST3);
    const panel = await page.locator('#mesh-ops').innerText();
    assert.doesNotMatch(panel, /保存されていました|v3 として保存済み|v3 と同じ形/);
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '確かめる手段がないので、ボタンは出さない');
    await page.waitForTimeout(500);
    assert.equal(restatePosts(saves).length, 1, '開き直しでは送らない');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4], '版は増えない');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t = await toastText(page);
    assert.doesNotMatch(t, /分かりません|履歴で確かめ|確かめられませんでした/, `toast: ${t}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RP3. 再保存の応答を失ったあと、形を変えて通常の保存の応答も失う（v4 はできる）→ さらに形を変えて v5 を保存: 確かめられなかった事実は、見える文（読み直しの結果の文）に 1 回だけ。古い「最新は v4」を言わず、v5 の保存の文・戻る通知には出ない。「保存されていました」と言わない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await lostSceneBase(page);
    await addOrient(page, '-x');
    await loseResponseAfter(page, async () => {});
    await saveButton(page).tap();
    await waitResult(page, LOST3);
    await page.unroute('**/save');
    const first = await resultText(page);
    assert.equal(first.split('確かめられませんでした。').length - 1, 1, '1 回だけ');
    assert.doesNotMatch(first, /v3 として保存済み|保存されていました|履歴で確かめ|確かめてください|作品の最新は v4/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4]);
    // さらに形を変えて v5 を保存: 古い事実も番号も持ち回らない
    await addOrient(page, '+x');
    await saveButton(page).tap();
    await waitResult(page, /v5 として作品に保存しました/);
    const second = await resultText(page);
    assert.doesNotMatch(second, /確かめられませんでした|作品の最新は v4|分かりません/, `result: ${second}`);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /確かめられませんでした|分かりません/, '言い済みなので、戻る通知では言わない');
    assert.equal(restatePosts(saves).length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RP7. 再保存の応答を失ったあと、別の端末が v4 を保存して資産を元に戻し、この画面で「v4 として保存」（409）: 確かめられなかった事実が、その結果の文に 1 回だけ出る（上書きで消えない）。戻る通知では言わない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await lostSceneBase(page);
    await addOrient(page, '-x');
    const mine = [...SCALE, { op: 'orient', up: '+x' }, { op: 'orient', up: '-x' }]; // この画面の操作の一覧
    // 別の端末が、別の形で v4 を保存し、資産の操作をこの画面の一覧に戻した（この画面は v3 までしか知らない。保存は 409 conflict になる）
    const other = await putOps(a.assetId, [...SCALE, { op: 'orient', up: '+y' }]);
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token: other, workId: a.workId, baseSeq: 3 })).status, 201);
    await putOps(a.assetId, mine);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4]);
    await saveButton(page).tap();
    await page.waitForFunction(() => /確かめられませんでした|別の画面|保存できませんでした|更新されて/.test(document.getElementById('ops-result')?.innerText ?? ''));
    const result = await resultText(page);
    assert.equal(result.split('確かめられませんでした。').length - 1, 1, `result: ${result}`);
    assert.match(result, LOST3);
    assert.doesNotMatch(result, /保存されていました|履歴で確かめ/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /確かめられませんでした/, '言い済み');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RP4. 再保存の応答を失ったあと、確かめずに形を変えて（保存せず）設計に戻る: 印は残るが、確かめられない手段（版の履歴）は案内せず、v3 のあとの変更の通知を隠さない', async () => {
  const { context, page, problems } = await openApp();
  try {
    await lostSceneBase(page);
    await addOrient(page, '-x');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t = await toastText(page);
    assert.match(t, RESTATE_NONE_TOAST);
    assert.match(t, /v3 のあとの変更は作品に入っていません。/);
    assert.doesNotMatch(t, /履歴|保存されていました|保存済み/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const vp of [{ width: 320, height: 568 }, { width: 390, height: 844 }]) {
  test(`RP5. ${vp.width}×${vp.height}: 未確認・確かめられなかった版のドックの状態の文が、「大きさ・加工」のボタンと重ならず、枠からはみ出さない`, async () => {
    const { context, page, problems } = await openApp(vp);
    try {
      const a = await lostSceneBase(page);
      const clear = async (label) => {
        await page.waitForTimeout(300);
        const r = await page.evaluate(() => {
          const rect = (n) => { const b = n.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; };
          const btn = rect(document.getElementById('gen-ops'));
          const line = rect(document.getElementById('gen-dock-status'));
          const parts = [...document.querySelectorAll('#gen-dock-status .part')].map(rect);
          const hit = (x) => x.l < btn.r && x.r > btn.l && x.t < btn.b && x.b > btn.t;
          return { text: document.getElementById('gen-dock-status').innerText, overlap: parts.some(hit) || hit(line), overflow: parts.some((x) => x.r > line.r + 1 || x.l < line.l - 1), btn, line };
        });
        assert.equal(r.overlap, false, `${label}: ${JSON.stringify(r)}`);
        assert.equal(r.overflow, false, `${label}: ${JSON.stringify(r)}`);
        return r.text;
      };
      await page.locator('#close-ops').tap();
      assert.match(await clear('unverified'), /v3 と同じ形・再保存は未確認/);
      // 確かめて、確かめられなかった版（同じ加工）にする
      rewrite(a.workId, 3, withPrinterC);
      await reopen(page);
      await settled(page);
      await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
      await verifyButton(page).tap();
      await waitResult(page, /この再保存の版かは確かめられませんでした/);
      await page.locator('#close-ops').tap();
      assert.match(await clear('foreign'), /v3 と同じ加工/);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('RP6. 「確かめる」の送信中: パネル上の状態の行は「確かめています…」（「保存しています…」と言わない）。終わると消える', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await lostSceneBase(page);
    const { reached, release } = await holdSaveResponse(page);
    await verifyButton(page).tap();
    await reached;
    const line = await page.locator('#ops-line').innerText();
    assert.match(line, /確かめています…/);
    assert.doesNotMatch(line, /保存しています/);
    release();
    await waitResult(page, /すでに v3 として保存されています/);
    await page.unroute('**/save');
    assert.doesNotMatch(await page.locator('#ops-line').innerText(), /確かめています|保存しています/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS12. unverified のまま閉じて開き直す: 注意と「確かめる」が出る。開き直しただけでは送らない。押すと成立が分かる', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await shapeOnlyUnverified(page);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_UNSURE_TOAST, '設計に戻る通知は、確かめる操作ができると言う（読み直すとは約束しない）');
    assert.doesNotMatch(await toastText(page), /読み直します/);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    assert.equal(await page.locator('#ops-verify-text').innerText(), UNVERIFIED_NOTE);
    assert.equal(await verifyButton(page).innerText(), 'この再保存の版か確かめる');
    assert.equal(await saveLine(page), 'v3 と同じ形・再保存は未確認・STL / GLB を書き出せます');
    assert.equal(await page.locator('#ops-work-text').isVisible(), false);
    await page.waitForTimeout(800);
    assert.equal(restatePosts(saves).length, 1, '開き直しただけでは送らない');
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.equal(restatePosts(saves).length, 2);
    assert.equal(await page.locator('#ops-verify').isVisible(), false);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS13. 「確かめる」が通信断・5xx: 印とボタンが残り、「確かめられませんでした」と言う（保存したとも保存されていないとも言わない）。もう一度押せて、届けば成立が分かる', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await shapeOnlyUnverified(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await verifyButton(page).tap();
    await waitResult(page, /この再保存の版か確かめられませんでした/);
    assert.equal(await resultText(page), '注意この再保存の版か確かめられませんでした。もう一度押せます。');
    assert.equal(await page.locator('#ops-verify').isVisible(), true, '印とボタンが残る');
    assert.equal(await verifyButton(page).getAttribute('aria-disabled'), null, 'もう一度押せる');
    assert.equal(await saveLine(page), 'v3 と同じ形・再保存は未確認・STL / GLB を書き出せます');
    await page.unroute('**/save');
    await page.route('**/save', (route) => route.fulfill(json(500, SERVER_ERR)));
    await verifyButton(page).tap();
    await waitResult(page, /この再保存の版か確かめられませんでした/);
    assert.equal(await page.locator('#ops-verify').isVisible(), true);
    assert.equal(await resultText(page), '注意この再保存の版か確かめられませんでした。通信が戻ってから押してください。閉じても、この形を開けばもう一度確かめられます。', '2 回目以降は、通信が戻ってから押すよう言う');
    assert.equal(restatePosts(saves).length, 3, '押した回数だけ（自動の再送なし）');
    await page.waitForTimeout(800);
    assert.equal(restatePosts(saves).length, 3);
    // 印が残るので、設計に戻る通知も言い切らない
    await page.unroute('**/save');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_UNSURE_TOAST);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.equal(restatePosts(saves).length, 4);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS14. 「確かめる」の連打・Enter の押しっぱなし: 要求は 1 回だけ', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await shapeOnlyUnverified(page);
    const held = await holdSaveResponse(page);
    await verifyButton(page).focus();
    await page.keyboard.down('Enter');
    for (let i = 0; i < 5; i += 1) await page.keyboard.down('Enter'); // 押しっぱなし（repeat）
    await page.keyboard.up('Enter');
    for (let i = 0; i < 3; i += 1) await verifyButton(page).dispatchEvent('click');
    await held.reached;
    assert.equal(await verifyButton(page).getAttribute('aria-disabled'), 'true', '送信中は押せない');
    assert.equal(await verifyButton(page).innerText(), '確かめています…');
    await page.waitForTimeout(300);
    assert.equal(restatePosts(saves).length, 2, '最初の 1 回 + 確かめる 1 回だけ');
    held.release();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.equal(restatePosts(saves).length, 2);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---- 確かめるときに状態が変わっていた（R1・R2・R3）: 409 conflict は原因を区別できないので、読み直して 3 条件が揃うときだけ「この再保存と同じ内容の版ではない」。それ以外は事実だけ（moved）

const insertCopy = (workId, fromSeq, toSeq) => {
  const row = rdb.prepare('SELECT * FROM mesh_versions WHERE work_id = ? AND seq = ?').get(workId, fromSeq);
  rdb.prepare('INSERT INTO mesh_versions (id, work_id, seq, asset_id, original_sha256, token, shape, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(randomUUID(), workId, toSeq, row.asset_id, row.original_sha256, row.token, row.shape, row.snapshot_json, row.created_at);
};
const verifyStatus = (page) => { const box = { status: null }; page.on('response', (res) => { if (/\/save$/.test(res.url()) && res.request().method() === 'POST') box.status = res.status(); }); return box; };

test('R1. 「確かめる」を押す前に、別の画面が v4 を足した: 409 のあと読み直すと最新が v4。「この再保存の版ではない」とは言わず、事実だけ（moved）。印は外れ、版は増えない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await shapeOnlyUnverified(page);
    insertCopy(a.workId, 3, 4);
    const res = verifyStatus(page);
    await verifyButton(page).tap();
    await waitResult(page, /作品または形が、別の画面で変わりました/);
    assert.equal(res.status, 409);
    assert.equal(await resultText(page), `注意${MOVED_NOTE}`);
    assert.doesNotMatch(await mesh(page), /この再保存の版かは確かめられませんでした|別の保存が先|保存しました|保存されていません/);
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '印が外れる');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4], '版は増えない');
    assert.doesNotMatch(await mesh(page), /v3 に記録された確認結果・プリンターが/, 'v3 を foreign と覚えない');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
const mesh = (page) => page.locator('#mesh-ops').innerText();

test('R2. 「確かめる」を押す前に、別の端末が資産の加工を変えた（v3 は自分の版）: 「この再保存の版ではない」とは言わず moved。最新の資産を取り込み、通常の「作品に保存」が出る。押すと v4 になる（D）', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await shapeOnlyUnverified(page);
    await putOps(a.assetId, [...SCALE, { op: 'orient', up: '-x' }]);
    const res = verifyStatus(page);
    await verifyButton(page).tap();
    await waitResult(page, /作品または形が、別の画面で変わりました/);
    assert.equal(res.status, 409);
    const result = await resultText(page);
    assert.equal(result, `注意${MOVED_NOTE}いまの確認結果で残すには、「v4 として保存」を押してください。`);
    assert.doesNotMatch(result, /この再保存の版かは確かめられませんでした|別の保存が先/);
    assert.match(await page.locator('#ops-list').innerText(), /-x を上にする/, '資産を取り込み直し、古い形の表示を残さない');
    assert.equal(await page.locator('#ops-verify').isVisible(), false);
    assert.equal(await saveButton(page).isVisible(), true, '通常の保存のボタンが実際に出ている');
    assert.equal(await saveButton(page).innerText(), 'v4 として保存');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await saveButton(page).tap();
    await waitResult(page, /v4 として作品に保存しました/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4], '案内どおりに押すと残せる');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('R3. 「確かめる」で foreign（3 条件が揃う）: 閉じて開き直しても「保存済み」「同じ形です」と token だけで言わない。作品の最新がその版でなくなったら覚えを捨てる。通常の「作品に保存」は出ない（D の確かめ）', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await loseResponseAfter(page, async () => { rewrite(a.workId, 3, withPrinterC); });
    await goButton(page).tap();
    await waitResult(page, /この再保存による版かどうかは確かめられていません/);
    await page.unroute('**/save');
    await verifyButton(page).tap();
    await waitResult(page, /この再保存の版かは確かめられませんでした/);
    assert.equal(await resultText(page), `注意${FOREIGN_NOTE}`);
    assert.equal(await page.locator('#ops-work-text').innerText(), FOREIGN_ROW);
    // D: foreign のあとに「作品に保存」は出ない（最新の版と同じ token のため。サーバーも同じ token の保存は version_mismatch か冪等）。結果の文は「作品に保存」を案内しない
    assert.equal(await saveButton(page).isVisible(), false, 'foreign のあと、通常の保存のボタンは出ない');
    assert.doesNotMatch(await resultText(page), /作品に保存/, '出ないボタンを案内しない');
    const sent = restatePosts(saves).length;
    for (let i = 0; i < 2; i += 1) {
      await page.locator('#close-ops').tap();
      await backToDesign(page);
      assert.doesNotMatch(await toastText(page), /分かりません/);
      await openAsset(page, a.assetId);
      await settled(page);
      await page.waitForTimeout(300);
      assert.equal(await page.locator('#ops-work-text').innerText(), FOREIGN_ROW, `開き直し（${i + 1} 回目）: token だけで「同じ形です」と言わない`);
      assert.doesNotMatch(await saveLine(page), /保存済み/);
      assert.equal(await page.locator('#ops-verify').isVisible(), false);
    }
    assert.equal(restatePosts(saves).length, sent, '開き直しただけでは送らない');
    // 作品の最新が別の版（v4）になったら、覚えを捨てる（v3 の事実を v4 に当てない）
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    insertCopy(a.workId, 3, 4);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForTimeout(300);
    assert.doesNotMatch(await page.locator('#ops-work-text').innerText(), /確認結果・プリンターが、いまと同じかは確かめられていません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---- 要求が届かず作品が v(N) のまま（B）: 開き直した欄に「前回の再保存は入っていません」と、押したときだけ同じ要求を 1 回送るボタン

/** mismatchScene → 再保存を押す → 要求は届かない（v2 のまま）→ 閉じる → 開き直す。pending 欄が出るまで待つ。 */
async function pendingScene(page, { reopenPanel = true } = {}) {
  const a = await mismatchScene(page, withPrinter);
  await pressSave(page);
  await offerShown(page);
  await page.route('**/save', (route) => route.abort('connectionreset'));
  await goButton(page).tap();
  await waitResult(page, /いまのところ v2 のままです/);
  await page.unroute('**/save');
  await page.locator('#close-ops').tap();
  if (reopenPanel) {
    await reopen(page);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
  }
  return a;
}

test('B1. 再保存の要求が届かず v2 のまま: 戻る通知は「v2 のまま・もう一度再保存できます」。開くと注意とボタンが実際にある。開き直しただけでは送らない。押すと同じ要求が 1 回送られ v3 ができる。印が外れ、戻る通知は通常に戻る', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page, { reopenPanel: false });
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_PENDING_TOAST, '戻る通知は、作品が v2 のままと言う');
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    assert.equal(await page.locator('#ops-verify-text').innerText(), PENDING_NOTE, '通知が約束した操作が、開いた画面にある');
    assert.equal(await verifyButton(page).innerText(), GO3);
    assert.equal(await page.locator('#ops-work-text').isVisible(), false);
    assert.ok((await verifyButton(page).boundingBox()).height >= 44);
    await page.waitForTimeout(800);
    assert.equal(restatePosts(saves).length, 1, '開き直しただけでは送らない');
    const held = await holdSaveResponse(page);
    await verifyButton(page).focus();
    await page.keyboard.down('Enter');
    for (let i = 0; i < 5; i += 1) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    for (let i = 0; i < 3; i += 1) await verifyButton(page).dispatchEvent('click');
    await held.reached;
    assert.equal(await verifyButton(page).getAttribute('aria-disabled'), 'true', '送信中は押せない');
    await page.waitForTimeout(300);
    assert.equal(restatePosts(saves).length, 2, '連打・キーリピートでも 1 回だけ');
    held.release();
    await waitResult(page, /v3 として保存しました（v2 は残っています）。/);
    await page.unroute('**/save');
    assert.equal(await resultText(page), 'v3 として保存しました（v2 は残っています）。');
    assert.deepEqual(saves.at(-1), saves.at(-2), '失われた要求と同じ要求（同じキー）');
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '印が外れる');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません|入っていません/, '戻る通知は通常に戻る');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('B2. 開き直したあと、遅れて元の要求が届いて v3 ができた: 押すと 200（created:false）で「すでに v3」。版は増えない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page);
    const late = await post(`/api/gen/assets/${a.assetId}/save`, saves.at(-1));
    assert.equal(late.status, 201, '遅れて届いた元の要求');
    const res = verifyStatus(page);
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.equal(res.status, 200);
    assert.equal(await resultText(page), 'すでに v3 として保存されています。');
    assert.equal(await page.locator('#ops-verify').isVisible(), false);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '版は増えない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('B3. 開き直したあと確認結果が変わって、キーが古い（409 restate_stale）: 印を外し、同じ内容では保存できないと言う。サーバーが返した新しい案内を出す（版は増えない）', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await pendingScene(page);
    rewrite(a.workId, 2, withPrinterC);
    const res = verifyStatus(page);
    await verifyButton(page).tap();
    await waitResult(page, /確認結果が変わったため、同じ内容では保存できません/);
    assert.equal(res.status, 409);
    assert.equal(await resultText(page), '注意確認結果が変わったため、同じ内容では保存できません。下の案内で内容を確かめてください。');
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '印が外れる');
    assert.equal(await page.locator('#ops-restate').isVisible(), true, '新しい案内（「もう一度確かめる」から）へ進める');
    assert.equal(await goButton(page).getAttribute('aria-disabled'), 'true');
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('B4. 開き直したあと別の画面が資産の加工を変えた（409 conflict）: 版は増えず、moved の文。最新を取り込み、通常の「作品に保存」を案内して、押すと v3 が残る', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await pendingScene(page);
    await putOps(a.assetId, [...SCALE, { op: 'orient', up: '-x' }]);
    await verifyButton(page).tap();
    await waitResult(page, /作品または形が、別の画面で変わった/);
    assert.equal(await resultText(page), '注意作品または形が、別の画面で変わったため、この再保存は行われませんでした。v2 は残っています。いまの確認結果で残すには、「v3 として保存」を押してください。');
    assert.equal(await page.locator('#ops-verify').isVisible(), false);
    assert.match(await page.locator('#ops-list').innerText(), /-x を上にする/);
    assert.equal(await saveButton(page).innerText(), 'v3 として保存');
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    await saveButton(page).tap();
    await waitResult(page, /v3 として作品に保存しました/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('B5. 再送が通信断・5xx: 印とボタンが残り、「保存できたか分かりません」と言う。自動では送らない。もう一度押せる', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await verifyButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    // 分からないまま終わらせず、作品を読み直して、読めた事実（v2 のまま）を言う。再送のボタンは残る
    assert.equal(await resultText(page), `注意${CUT_LEAD}読み直したところ、いまのところ v2 のままです（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。`);
    assert.equal(await page.locator('#ops-verify').isVisible(), true);
    assert.equal(await verifyButton(page).innerText(), GO3);
    assert.equal(await page.locator('#ops-verify-text').innerText(), `通信が途切れました。${PENDING_NOTE}`, '通信断の直後の 1 回だけ、欄の先頭に足す');
    await page.unroute('**/save');
    await page.route('**/save', (route) => route.fulfill(json(500, SERVER_ERR)));
    await verifyButton(page).tap();
    await page.waitForFunction(() => document.getElementById('ops-verify-go').getAttribute('aria-disabled') === null);
    assert.equal(await page.locator('#ops-verify').isVisible(), true);
    await page.waitForTimeout(600);
    assert.equal(await resultText(page), '注意サーバーがエラーを返しました。読み直したところ、いまのところ v2 のままです（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。');
    assert.equal(await page.locator('#ops-verify-text').innerText(), PENDING_NOTE, '5xx は「通信が途切れました。」と言わない');
    assert.equal(restatePosts(saves).length, 3, '押した回数だけ');
    await page.unroute('**/save');
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    await verifyButton(page).tap();
    await waitResult(page, /v3 として保存しました/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('B6. 最新が v4 以降になっていて何も出せない: 開いたとき確かめられなかった事実を 1 回言って印を外し、戻る通知は通常の文。開いても確かめる・保存のボタンは出ない。作品を読めていないまま戻る通知は「確かめ直せます」で、開くと読み直して操作が出る', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await pendingScene(page, { reopenPanel: false });
    await backToDesign(page);
    insertCopy(a.workId, 2, 3);
    insertCopy(a.workId, 2, 4);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForTimeout(400);
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '最新が v4: 確かめる・再送の操作は出ない');
    await waitResult(page, LOST3);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const toast = await toastText(page);
    assert.doesNotMatch(toast, /分かりません|開く|履歴/, `事実は開いたときに言った（印は外れた）: ${toast}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('B7. 作品を読めないまま設計に戻る: 戻る通知は「確かめ直せます」。開くと読み直して、実際に操作が出る', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await pendingScene(page, { reopenPanel: false });
    await backToDesign(page);
    await page.route('**/api/gen/mesh-works**', (route) => route.abort('connectionreset'));
    await openAsset(page, a.assetId);
    await page.waitForFunction(() => /確かめられませんでした/.test(document.getElementById('ops-work-text').innerText));
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_UNREAD_TOAST);
    await page.unroute('**/api/gen/mesh-works**');
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    assert.equal(await verifyButton(page).innerText(), GO3, '約束した操作（読み直しと確かめ直し）が実際にある');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('E. 「確かめる」の途中で閉じた通知は、ほかの「分かりません」と同じ注意の種類。要求は 1 回だけ。印は残る', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await shapeOnlyUnverified(page);
    const held = await holdSaveResponse(page);
    await verifyButton(page).tap();
    await held.reached;
    await page.locator('#close-ops').tap();
    const toast = page.locator('#toast');
    await toast.waitFor({ state: 'visible' });
    assert.match(await toast.innerText(), /確かめている途中で閉じました。結果は分かりません。/);
    assert.match(await toast.getAttribute('class'), /caution/, '注意（長く出る種類）');
    held.release();
    await page.unroute('**/save');
    assert.equal(restatePosts(saves).length, 2);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---- C: 結果とボタンが見える範囲に出る（320×568・390×664・390×844・430×932）

const bodyBox = (page) => page.evaluate(() => { const r = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
const inBody = async (page, selector) => { const b = await bodyBox(page); const r = await page.locator(selector).boundingBox(); return r !== null && r.y >= b.top - 1 && r.y + r.height <= b.bottom + 1; };

for (const vp of [{ width: 320, height: 568 }, { width: 390, height: 664 }, { width: 390, height: 844 }, { width: 430, height: 932 }]) {
  test(`C. ${vp.width}×${vp.height}: 通信断の直後、注意の欄とボタンの下端が見える範囲に入り、フォーカスはボタン。開き直しでも欄まで送られる`, async () => {
    const { context, page, problems } = await openApp(vp);
    try {
      const a = await shapeOnlyUnverified(page);
      assert.equal(await inBody(page, '#ops-verify-go'), true, 'ボタンの下端が見える範囲にある');
      assert.equal(await inBody(page, '#ops-verify-text'), true, '注意の文も見える');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'ops-verify-go', 'フォーカスは押せるボタン');
      assert.match(await resultText(page), /下の「この再保存の版か確かめる」で確かめられます。$/, '結果の文の末尾');
      await page.locator('#close-ops').tap();
      await backToDesign(page);
      await openAsset(page, a.assetId);
      await settled(page);
      await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
      await page.waitForTimeout(300);
      assert.equal(await inBody(page, '#ops-verify-go'), true, '開き直し: 欄までスクロールされ、ボタンが見える');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('C. 320×568: 再送の欄（作品が v2 のまま）も、開き直したとき注意とボタンが見える範囲に入る。先頭の行は折れても読める', async () => {
  const { context, page, problems } = await openApp(SMALL);
  try {
    await pendingScene(page);
    await page.waitForTimeout(300);
    assert.equal(await inBody(page, '#ops-verify-go'), true);
    assert.equal(await inBody(page, '#ops-verify-text'), true);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---- 3456c44 のレビュー指摘の回帰: 再送が「分からない」で終わったとき・再送の 409・foreign は、証拠のないことを断定しない ----

const RESEND_UNREAD = '前回の再保存（v3）が作品に入ったかは、まだ分かりません。v2 は残っています。';
const readFails = (page) => page.route('**/api/gen/mesh-works/*', (route) => route.abort('connectionreset'));

test('R8. レビューの再現: 再送が届かず通信断（v2 のまま）→ 遅れて届いて v3 ができる → 別の端末が加工を変える → もう一度押す: 「この再保存は行われませんでした」と言わない（作品は v3 に進んでいる）。最新の番号と、確かめられないことだけを言う', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await verifyButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    await page.unroute('**/save');
    // 遅れて、同じ要求が届いて v3 ができる（画面はまだ v2 のまま）。そのあと別の端末が加工を変える
    const body = restatePosts(saves).at(-1);
    const landed = await post(`/api/gen/assets/${a.assetId}/save`, body);
    assert.equal(landed.status, 201);
    await putOps(a.assetId, [...SCALE, { op: 'orient', up: '-x' }]);
    assert.equal(await page.locator('#ops-verify').isVisible(), true, '画面は押す前に読んだ作品（v2）のまま');
    const res = verifyStatus(page);
    await verifyButton(page).tap();
    await waitResult(page, /この再保存の版かは確かめられません/);
    assert.equal(res.status, 409);
    const result = await resultText(page);
    assert.match(result, /^注意作品または形が、別の画面で変わりました。作品の最新は v3 です。この再保存の版かは確かめられません。v2 は残っています。/);
    assert.doesNotMatch(result, /行われませんでした|入っていません|保存されていません/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '版は増えない');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /行われませんでした|いまのところ作品に入っていません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('R8b. R8 の変種: 届いて v3 ができたが、中身が要約と合わない（自分の版と証明できない）。別の端末が加工を変えてもう一度押す: 断定せず、印は残る（戻る通知は操作を約束しない）', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await verifyButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    await page.unroute('**/save');
    const landed = await post(`/api/gen/assets/${a.assetId}/save`, restatePosts(saves).at(-1));
    assert.equal(landed.status, 201);
    rewrite(a.workId, 3, withPrinterC);
    await putOps(a.assetId, [...SCALE, { op: 'orient', up: '-x' }]);
    await verifyButton(page).tap();
    await waitResult(page, /この再保存の版かは確かめられません/);
    assert.doesNotMatch(await resultText(page), /行われませんでした|入っていません/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_NONE_TOAST, '印は外さない（自分の版と確かめられていない）。開いても出せる操作は無いので、約束しない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('K1. 場面 K: 再送の要求は届いて v3 ができたが、応答だけ切断。読み直しでは v3 を成立にしない（確かめられていないと言い、「確かめる」に切り替わる）。確かめて 200 で成立し、印が外れる。戻る通知も言わない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page);
    await loseResponseAfter(page, async () => {});
    await verifyButton(page).tap();
    await waitResult(page, /この再保存による版かどうかは確かめられていません/);
    await page.unroute('**/save');
    assert.match(await resultText(page), new RegExp(`${CUT_LEAD}読み直したところ、作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。`));
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /入っていません|v2 のまま|作品には v3 があります/);
    assert.equal(await page.locator('#ops-verify').isVisible(), true, '読み直しだけでは印を外さない。「確かめる」に切り替わる');
    assert.equal(await verifyButton(page).innerText(), 'この再保存の版か確かめる');
    assert.equal(await saveLine(page), 'v3 と同じ形・再保存は未確認・STL / GLB を書き出せます');
    assert.equal(restatePosts(saves).length, 2, '読み直しでは送らない');
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.equal(restatePosts(saves).length, 3);
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '200 で成立し、印が外れる');
    assert.equal(await saveLine(page), '作品の v3 として保存済み・STL / GLB を書き出せます');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません|入っていません|v2 のまま/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('K2. 場面 K の変種: 要求は届いて v3 ができたが、応答が切れ、作品の読み直しも失敗: 「入っていません」「v2 のまま」と言わず、分からないと言う。戻る通知は「確かめ直せます」。開き直すと読み直して「確かめる」が出る。確かめて 200 で成立', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await pendingScene(page);
    await loseResponseAfter(page, async () => {});
    await readFails(page);
    await verifyButton(page).tap();
    await waitResult(page, /まだ分かりません/);
    assert.equal(await resultText(page), `注意${RESEND_UNREAD}`);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /入っていません|v2 のまま/, '押す前に読んだ作品（v2）を根拠にしない');
    await page.unroute('**/save');
    await page.unroute('**/api/gen/mesh-works/*');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const toast = await toastText(page);
    assert.match(toast, RESTATE_UNREAD_TOAST, '戻る通知は leftUnread（開くと確かめ直せる）');
    assert.doesNotMatch(toast, /入っていません|v2 のまま/);
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#ops-verify').isVisible(), true, '読み直しだけでは成立にしない: 「確かめる」を出す');
    assert.equal(await saveLine(page), 'v3 と同じ形・再保存は未確認・STL / GLB を書き出せます');
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '200 で成立した');
    assert.equal(await saveLine(page), '作品の v3 として保存済み・STL / GLB を書き出せます');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('K3. 場面 K の変種: 再送が届いて v3 ができたが、要約では自分の版と証明できない（別の内容に変わった）: 欄と結果が「確かめる」に切り替わる。「入っていません」と言わない。開き直すと「通信が途切れました。」は出ない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await pendingScene(page);
    await loseResponseAfter(page, async () => { rewrite(a.workId, 3, withPrinterC); });
    await verifyButton(page).tap();
    await waitResult(page, /この再保存による版かどうかは確かめられていません/);
    await page.unroute('**/save');
    assert.equal(await page.locator('#ops-verify-text').innerText(), `通信が途切れました。${UNVERIFIED_NOTE}`);
    assert.equal(await verifyButton(page).innerText(), 'この再保存の版か確かめる');
    assert.equal(await page.locator('#ops-verify').getAttribute('aria-label'), '再保存の版の確認');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /入っていません|v2 のまま/);
    assert.equal(await saveLine(page), 'v3 と同じ形・再保存は未確認・STL / GLB を書き出せます');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_UNSURE_TOAST, '開くと確かめる操作ができる');
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    assert.equal(await page.locator('#ops-verify-text').innerText(), UNVERIFIED_NOTE, '開き直しでは「通信が途切れました。」を出さない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('K4. 再送が届かず通信断（v2 のまま）: 読み直して「いまのところ v2 のまま」と言い、再送のボタンが残る。欄の先頭に「通信が途切れました。」（その直後だけ）。読み上げの名前は「前回の再保存の送り直し」。開き直すと先頭の一言は消える', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page);
    assert.equal(await page.locator('#ops-verify').getAttribute('aria-label'), '前回の再保存の送り直し');
    assert.equal(await page.locator('#ops-verify-text').innerText(), PENDING_NOTE, '開き直しでは先頭の一言を出さない');
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await verifyButton(page).tap();
    await waitResult(page, /いまのところ v2 のままです/);
    await page.unroute('**/save');
    assert.equal(await page.locator('#ops-verify-text').innerText(), `通信が途切れました。${PENDING_NOTE}`);
    assert.equal(await verifyButton(page).innerText(), GO3);
    assert.equal(await verifyButton(page).getAttribute('aria-describedby'), 'ops-verify-text');
    assert.equal(restatePosts(saves).length, 2, '自動では送らない');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), RESTATE_PENDING_TOAST, '読み直した直後なので、v2 のままと言ってよい');
    await openAsset(page, a.assetId);
    await settled(page);
    await page.waitForFunction(() => !document.getElementById('ops-verify').hidden);
    assert.equal(await page.locator('#ops-verify-text').innerText(), PENDING_NOTE);
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('K5. 再送の送信中に閉じて設計に戻る: 押す前に読んだ作品（v2）を根拠に「入っていません（v2 のまま）」と言わない。戻る通知は「確かめ直せます」', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await pendingScene(page);
    const held = await holdSaveResponse(page);
    await verifyButton(page).tap();
    await held.reached;
    await page.locator('#close-ops').tap();
    assert.match(await toastText(page), /保存している途中で閉じました。保存できたかは分かりません。この形を開くと、確かめ直せます。/, '再送の送信中に閉じた通知は、保存の話をする（「確かめている途中」ではない）');
    assert.doesNotMatch(await toastText(page), /確かめている途中/);
    await backToDesign(page);
    const toast = await toastText(page);
    assert.match(toast, RESTATE_UNREAD_TOAST);
    assert.doesNotMatch(toast, /入っていません|v2 のまま/);
    held.release();
    await page.unroute('**/save');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3], '要求は届いて v3 ができている（送信中の通知は、それを言い切らない）');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---- 3 回目のレビュー指摘の回帰 ----

test('ZZ6. 再送の応答を失い、その間に別の端末が別の形の v3 と、元の形の v4 を足した: v3 は自分の版ではないと確定している。「作品には v3 があります」（自分の版）と言わず、この再保存の版ではないと言う', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await pendingScene(page);
    await page.route('**/save', async (route) => {
      const ops0 = [...SCALE, { op: 'orient', up: '+x' }];
      const tB = await putOps(a.assetId, [...ops0, { op: 'orient', up: '-x' }]);
      assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token: tB, workId: a.workId, baseSeq: 2 })).status, 201);
      const tA = await putOps(a.assetId, ops0);
      assert.equal(tA, a.t2, '元の形に戻した');
      assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token: tA, workId: a.workId, baseSeq: 3 })).status, 201);
      await route.abort('connectionreset');
    });
    await verifyButton(page).tap();
    await waitResult(page, /この再保存の版ではありません/);
    await page.unroute('**/save');
    const result = await resultText(page);
    assert.equal(result, `注意${CUT_LEAD}読み直したところ、作品の v3 は、この再保存の版ではありません（別の保存が入っています）。v2 は残っています。`);
    assert.doesNotMatch(result, /作品には v3 があります|残っています）。$/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('K6. 再送の通信断で読み直しも失敗（「まだ分かりません」）→ 読み直せるようにして「もう一度確かめる」: 読み直せたので、古い「まだ分かりません」は残らない', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await pendingScene(page);
    await loseResponseAfter(page, async () => {});
    await readFails(page);
    await verifyButton(page).tap();
    await waitResult(page, /まだ分かりません/);
    await page.unroute('**/save');
    await page.unroute('**/api/gen/mesh-works/*');
    await page.locator('#ops-work-recheck').tap();
    await page.waitForFunction(() => !/まだ分かりません/.test(document.getElementById('mesh-ops').innerText));
    await settled(page);
    assert.doesNotMatch(await resultText(page), /まだ分かりません/);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /まだ分かりません/);
    assert.equal(await saveLine(page), 'v3 と同じ形・再保存は未確認・STL / GLB を書き出せます', '読み直しだけでは v3 を自分の版と言わない');
    assert.equal(await verifyButton(page).isVisible(), true);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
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

// ---- 作品の読み直しが失敗したときも、成立の文と矛盾する古い版を残さない / lost の事実を二重に言わない / 次の操作の案内で文を終える ----

/** 保存の応答（実サーバーのもの）はそのまま返し、そのあとの作品の取得だけ失敗させる */
const readFailsAfterSave = (page) => page.route('**/save', async (route) => {
  const res = await route.fetch();
  await readFails(page);
  await route.fulfill({ response: res });
});
const staleVersionFree = (text) => {
  assert.doesNotMatch(text, /v2 に|v2 と同じ|v2 として保存済み|v2 のまま/, `古い版の文が残っている: ${text}`);
};

test('RR1. 再送が 201 で成立 → 直後の作品の取得だけ失敗: 画面は成功の文（v3）と矛盾しない（古い v2・再送のボタンを出さない）。開き直すと履歴が読み直される', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page);
    await readFailsAfterSave(page);
    await verifyButton(page).tap();
    await waitResult(page, /v3 として保存しました（v2 は残っています）。/);
    await page.unroute('**/save');
    assert.equal(await resultText(page), '注意v3 として保存しました（v2 は残っています）。作品の履歴を読み込めませんでした。');
    assert.equal(restatePosts(saves).length, 2);
    assert.equal(await page.locator('#ops-verify').isVisible(), false, '印は外れている。再送・確かめるは出さない');
    assert.equal(await goButton(page).isVisible(), false);
    const line = await saveLine(page);
    staleVersionFree(line);
    const dock = await page.locator('#gen-dock-status').innerText();
    staleVersionFree(dock);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    // 開き直すと読み直され、履歴が出る
    await page.unroute('**/api/gen/mesh-works/*');
    const reads = [];
    page.on('request', (r) => { if (/\/api\/gen\/mesh-works\//.test(r.url()) && r.method() === 'GET') reads.push(r.url()); });
    await page.locator('#close-ops').tap();
    await reopen(page);
    await settled(page);
    assert.ok(reads.length >= 1, '開き直すと作品を読み直す（作品の GET が実際に出る）');
    await page.locator('#ops-history-box').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#ops-history-list > li').count(), 3, '履歴 3 件');
    assert.match(await saveLine(page), /v3/);
    assert.equal(await page.locator('#ops-verify').isVisible(), false);
    assert.equal(restatePosts(saves).length, 2, '自動では送らない');
    assert.deepEqual(problems.filter((p) => !/connectionreset|ERR_|Failed to load resource/i.test(String(p))), []);
  } finally { await context.close(); }
});

test('RR2. 「確かめる」の 200（created:false）で成立 → 直後の作品の取得だけ失敗: 成功の文と矛盾する古い版を残さない。開き直すと履歴が読み直される', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page);
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, saves.at(-1))).status, 201, '遅れて届いた元の要求');
    await readFailsAfterSave(page);
    const res = verifyStatus(page);
    await verifyButton(page).tap();
    await waitResult(page, /すでに v3 として保存されています/);
    await page.unroute('**/save');
    assert.equal(res.status, 200);
    assert.equal(await resultText(page), '注意すでに v3 として保存されています。作品の履歴を読み込めませんでした。');
    assert.equal(await page.locator('#ops-verify').isVisible(), false);
    assert.equal(await goButton(page).isVisible(), false);
    staleVersionFree(await saveLine(page));
    staleVersionFree(await page.locator('#gen-dock-status').innerText());
    await page.unroute('**/api/gen/mesh-works/*');
    const reads = [];
    page.on('request', (r) => { if (/\/api\/gen\/mesh-works\//.test(r.url()) && r.method() === 'GET') reads.push(r.url()); });
    await page.locator('#close-ops').tap();
    await reopen(page);
    await settled(page);
    assert.ok(reads.length >= 1, '開き直すと作品を読み直す（作品の GET が実際に出る）');
    await page.locator('#ops-history-box').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#ops-history-list > li').count(), 3, '履歴 3 件');
    assert.match(await saveLine(page), /v3/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems.filter((p) => !/connectionreset|ERR_|Failed to load resource/i.test(String(p))), []);
  } finally { await context.close(); }
});

test('RR2b. 成立の直後の読み直しも、開き直しの読み直しも失敗: v3 の表示と保存のボタンは保たれ（古い v2 に戻らない）、履歴は出さず、次に開くとまた読み直す', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page);
    await readFailsAfterSave(page);
    await verifyButton(page).tap();
    await waitResult(page, /v3 として保存しました/);
    await page.unroute('**/save');
    const reads = [];
    page.on('request', (r) => { if (/\/api\/gen\/mesh-works\//.test(r.url()) && r.method() === 'GET') reads.push(r.url()); });
    await page.locator('#close-ops').tap();
    await reopen(page);
    await settled(page);
    assert.ok(reads.length >= 1, '開き直しで読み直しを試みる（失敗する）');
    const before = reads.length;
    assert.match(await saveLine(page), /v3/);
    staleVersionFree(await saveLine(page));
    assert.equal(await saveLine(page), '作品の v3 として保存済み・STL / GLB を書き出せます', '保存先（v3）は保たれる。保存のボタンは、同じ形では元々出ない');
    assert.equal(await page.locator('#ops-history-box').isVisible(), false, '履歴は出さない');
    await page.waitForFunction(() => /作品の履歴を読み込めませんでした。/.test(document.getElementById('mesh-ops').innerText)); // 読み直しの失敗は settled のあとに届く
    assert.equal(await page.locator('#ops-history-box').isVisible(), false);
    assert.equal(restatePosts(saves).length, 2, '自動では送らない');
    // 次に開くとまた読み直す。通信が戻れば履歴が出る
    await page.unroute('**/api/gen/mesh-works/*');
    await page.locator('#close-ops').tap();
    await reopen(page);
    await settled(page);
    assert.ok(reads.length > before, '次に開くとまた読み直す');
    await page.locator('#ops-history-box').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#ops-history-list > li').count(), 3);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.deepEqual(problems.filter((p) => !/connectionreset|ERR_|Failed to load resource/i.test(String(p))), []);
  } finally { await context.close(); }
});

test('RR3. 再送の 409 で作品が v4（v(N+2) 以降）: 「この再保存の版かは確かめられません」と言うので、前回の再保存の事実の文は添えない。あとの開き直し・戻る通知でも繰り返さない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await pendingScene(page);
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, saves.at(-1))).status, 201, '遅れて届いた元の要求（v3）');
    const tB = await putOps(a.assetId, [...SCALE, { op: 'orient', up: '-x' }]);
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token: tB, workId: a.workId, baseSeq: 3 })).status, 201, '別の画面の v4');
    const res = verifyStatus(page);
    await verifyButton(page).tap();
    await waitResult(page, /この再保存の版かは確かめられません/);
    assert.equal(res.status, 409);
    const result = await resultText(page);
    assert.equal(result.split('確かめられません').length - 1, 1, `同じ話は 1 回だけ: ${result}`);
    assert.match(result, /^注意作品または形が、別の画面で変わりました。作品の最新は v4 です。この再保存の版かは確かめられません。v2 は残っています。/);
    assert.doesNotMatch(result, /前回の再保存/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3, 4]);
    // 開き直し・戻る通知でも言い直さない
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /前回の再保存|確かめられませんでした/);
    await openAsset(page, a.assetId);
    await settled(page);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /前回の再保存/);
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

test('RR4. 通常の保存の 409 に、前回の再保存の事実（lost）が付く: 事実の文を先に、次の操作の案内（もう一度押すと保存できます。）で文が終わる', async () => {
  const { context, page, problems } = await openApp();
  try {
    const a = await lostSceneBase(page);
    await addOrient(page, '-x');
    // 別の画面が v4 を足す（この画面は v3 までしか知らない）→ 保存は 409 conflict。資産はこの画面の一覧に戻す
    const mine = [...SCALE, { op: 'orient', up: '+x' }, { op: 'orient', up: '-x' }];
    const other = await putOps(a.assetId, [...SCALE, { op: 'orient', up: '+y' }]);
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, { token: other, workId: a.workId, baseSeq: 3 })).status, 201);
    await putOps(a.assetId, mine);
    await saveButton(page).tap();
    await waitResult(page, LOST3);
    const result = await resultText(page);
    assert.equal(result, '注意別の画面で変更されています。最新の内容を表示しました。作品には保存していません。前回の再保存（v3）が作品に入ったかは、確かめられませんでした。もう一度押すと保存できます。');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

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
