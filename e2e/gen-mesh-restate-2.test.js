// 「作品に保存」の再保存（409 version_mismatch のあとの案内・再保存の通信断・印の引き渡し）の通し確認。gen-mesh-save.test.js から分けたもの（試験の中身は同じ。1 ファイルでは通しの所要時間が長すぎるため）。
// 実サーバー（一時ポート・メモリ上の DB・モック）に対して行い、失敗の再現にだけ route を使う。鍵・外部通信なし。Chromium による模擬で、実機 Safari の確認ではない。共通の補助は gen-mesh-save-helpers.js。
// gen-mesh-restate.test.js の続き（試験 RV2〜RR4）。分けた理由はそちらの冒頭に書いた。ファイルごとに別のプロセス・別のサーバーで走るので、試験どうしは互いの状態に頼らない。
import test, { after, before } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setup, teardown, SMALL, rdb, json, post, putOps, SCALE, openApp, box, text, settled, openAsset, saveButton, pressSave, resultText, waitResult, addOrient, holdSaveResponse, toastText, RESTATE_UNSURE_TOAST, RESTATE_PENDING_TOAST, RESTATE_NONE_TOAST, RESTATE_UNREAD_TOAST, clearToast, backToDesign, reopen, loseResponseAfter, rewrite, breakVersion, withPrinter, mismatchScene, withPrinterC, withShape, goButton, offerShown, versionsOf, GO3, SERVER_ERR, reopenFromListAndLeave, verifyButton, UNVERIFIED_NOTE, LOST3, inBody } from './gen-mesh-save-helpers.js';

before(setup);
after(teardown);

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
