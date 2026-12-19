// 「作品に保存」（C-3b）の通し確認: iPhone 相当の画面で、パネルの「作品に保存」の欄 → 保存 → 作品一覧・履歴・書き出し名に反映される。
// 実サーバー（一時ポート・メモリ上の DB・モック）に対して行い、失敗の再現にだけ route を使う。鍵・外部通信なし。Chromium による模擬で、実機 Safari の確認ではない。
// 1 ファイルでは CI の組の所要が長くなりすぎるため、試験 1〜8x をこのファイルに、8w〜U8 を gen-mesh-save-2.test.js に置く（試験の中身は同じ。移しただけ）。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, SMALL, FORBIDDEN, json, post, getJson, tokenOf, putOps, SCALE, meshWorks, jobs, makeAsset, openApp, ready, box, text, settled, openAsset, openReady, saveButton, pressSave, resultText, waitResult, addOrient, waitSaved, holdSaveResponse, ensureDesign, toastText, UNSURE_TOAST, clearToast, backToDesign, reopen, loseResponseAfter } from './gen-mesh-save-helpers.js';

before(setup);
after(teardown);

test('1. 新しい作品として保存: 本文はちょうど { token, workId: null }。結果の文が出て、作品一覧の「Mesh」に 1 行。設計の作品の件数・番号は変わらない', async () => {
  await ensureDesign();
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    assert.equal(await text(page), '新しい作品として作品一覧に入ります。');
    assert.equal(await page.locator('#ops-work-title').innerText().then((t) => t.replace(/\s*模擬\s*$/, '')), '作品に保存', '見出しはそのまま');
    assert.equal(await saveButton(page).innerText(), '新しい作品として保存', '新規のとき、見出しとボタンを同じ文にしない');
    assert.equal(saves.length, 0, '開いただけでは保存を送らない');
    const token = await tokenOf(assetId);
    await pressSave(page);
    await waitResult(page, /を v1 として作品に保存しました。/);
    assert.deepEqual(saves, [{ token, workId: null }]);
    assert.match(await resultText(page), /^「保存の試験 \d+」を v1 として作品に保存しました。$/);
    assert.match(await text(page), /^作品「保存の試験 \d+」の v1 と同じ形です。$/);
    assert.equal(await saveButton(page).isVisible(), false, '保存したあとは、同じ形をもう一度保存する操作を出さない');
    assert.equal((await meshWorks(assetId)).length, 1);
    // 保存済みの形は、「作品に保存できます」とは言わず、保存済みの版を言う（パネル・ステージ・ドックで同じ）
    const SAVED_NOTE = '作品の v1 として保存済み・STL / GLB を書き出せます';
    assert.equal(await page.locator('#ops-save').innerText(), SAVED_NOTE);
    assert.equal(await page.locator('#stage').getAttribute('aria-label'), `3D プレビュー（模擬の形。${SAVED_NOTE}）`);
    assert.equal(await page.locator('#gen-dock-status').innerText(), SAVED_NOTE);
    assert.match(await page.locator('#ops-work b').innerText(), /v1$/, '作品の行・副題が新しい版を言う');
    assert.match(await page.locator('#gen-subtitle .sub-long').textContent(), /作品: .* ・ v1/);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), FORBIDDEN);
    await page.locator('#close-ops').tap();
    assert.equal(await page.locator('#gen-dock-status').innerText(), SAVED_NOTE, 'パネルを閉じたあとのドックも同じ');
    assert.doesNotMatch(await page.locator('#gen-dock-status').innerText(), /作品に保存・/);
    await page.locator('#gen-back').tap();
    await page.locator('#open-collection').tap();
    await page.waitForSelector('#mesh-work-list .mesh-row');
    assert.equal(await page.locator('#mesh-work-list .mesh-row').filter({ hasText: /保存の試験/ }).count() >= 1, true);
    assert.match(await page.locator('#mesh-work-list .mesh-row').filter({ hasText: `保存の試験 ${jobs}` }).first().innerText(), /最新 v1/);
    assert.equal(await page.locator('#work-list .work').count(), 1, '設計の作品は 1 件のまま');
    assert.match(await page.locator('#work-list .work .label').innerText(), /^no\. 001/i);
    assert.equal(await page.locator('#collection-count').count(), 0, '合計の件数は出さない（下の層の仕様。設計の作品の件数は 1 件のまま上で確かめた）');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('2. 次の版として保存: 本文は { token, workId, baseSeq }。v2 になり、履歴・作品の行・副題・作品一覧が新しい版を言う。作品は 1 つのまま', async () => {
  const assetId = await makeAsset();
  const t1 = await tokenOf(assetId);
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: t1, workId: null });
  assert.equal(first.status, 201);
  const workId = first.data.work.id;
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    assert.match(await text(page), /^作品「.+」の v1 と同じ形です。$/);
    assert.equal(await saveButton(page).isVisible(), false);
    await addOrient(page, '+x');
    const t2 = await tokenOf(assetId);
    assert.notEqual(t1, t2);
    assert.match(await text(page), /^「保存の試験 \d+」に v2 として残します（いまは v1）。$/);
    assert.equal(await saveButton(page).innerText(), 'v2 として保存');
    await pressSave(page);
    await waitResult(page, /を v2 として作品に保存しました。/);
    assert.deepEqual(saves, [{ token: t2, workId, baseSeq: 1 }]);
    assert.equal((await meshWorks(assetId)).length, 1, '作品は 1 つのまま');
    assert.equal((await getJson(`/api/gen/mesh-works/${workId}`)).work.versionCount, 2);
    assert.match(await text(page), /の v2 と同じ形です。$/);
    assert.equal(await page.locator('#ops-history-title').innerText(), '版の履歴（2 件）');
    await page.locator('#ops-history-title').tap();
    assert.match(await page.locator('#ops-history-list .ops-version').first().innerText(), /v2\s*最新\s*いまの形|v2[\s\S]*最新[\s\S]*いまの形/);
    assert.equal(await page.locator('#ops-history-list .ops-version button').count(), 1, '戻せるのは v1 だけ');
    assert.match(await page.locator('#gen-subtitle .sub-long').textContent(), /作品: .* ・ v2/);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), FORBIDDEN);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.locator('#open-collection').tap();
    await page.waitForSelector('#mesh-work-list .mesh-row');
    await page.waitForFunction((name) => [...document.querySelectorAll('#mesh-work-list .mesh-row')].some((row) => row.innerText.includes(name) && /最新 v2/.test(row.innerText)), `保存の試験 ${jobs}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('3. 保存できない形では、保存のボタンを出さず、POST も送らない（大きさ未指定・書き出せない形・確かめていない形）', async () => {
  const unsized = await makeAsset({ sized: false });
  const tooBig = await makeAsset({ ops: [{ op: 'scale', axis: 'longest', to: 500 }] });
  const { context, page, problems, saves } = await openApp();
  try {
    await openAsset(page, unsized);
    assert.equal(await box(page).isVisible(), false, '大きさ未指定では欄ごと隠す（状態の行が理由を言う）');
    assert.match(await page.locator('#ops-save').innerText(), /大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります/);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();

    await openAsset(page, tooBig);
    await settled(page);
    assert.equal(await text(page), 'この形は作品に保存できません。書き出せない理由は「問題・注意」にあります。');
    assert.equal(await saveButton(page).isVisible(), false);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();

    // 確かめていない形（書き出せるが確定版ではない）: GET の応答の version を「確定していない」に差し替える（サーバーの検査結果は変えない）。確定の要求も通さない
    const draft = await makeAsset({ ops: SCALE });
    await page.route(new RegExp(`/api/gen/assets/${draft}(\\?recheck=1)?$`), async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.asset.version = { ...body.asset.version, state: 'draft', confirmed: null };
      await route.fulfill({ response: res, json: body });
    });
    await page.route('**/confirm', (route) => route.abort('connectionreset'));
    await openAsset(page, draft);
    await settled(page);
    assert.equal(await text(page), '作品に保存する前に、もう一度確かめてください。');
    assert.equal(await saveButton(page).isVisible(), false, '確かめていない形には保存のボタンを出さない');
    assert.equal(await page.locator('#ops-work-recheck').innerText(), 'もう一度確かめる');
    assert.equal(saves.length, 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('4. 保存の直前に資産が変わっていた（409 conflict）: 保存せず、最新を取り込んで知らせる。自動では送り直さず、もう一度押すと保存できる', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    const stale = await tokenOf(assetId);
    const fresh = await putOps(assetId, [...SCALE, { op: 'orient', up: '+x' }]); // 別の画面が変更した
    assert.notEqual(stale, fresh);
    await pressSave(page);
    await waitResult(page, /作品には保存していません。/);
    assert.deepEqual(saves, [{ token: stale, workId: null }], '古い版の token で 1 回だけ送った');
    const shown = await resultText(page);
    assert.match(shown, /別の画面で変更されています。最新の内容を表示しました。作品には保存していません。もう一度押すと保存できます。/);
    assert.equal((await meshWorks(assetId)).length, 0, '何も保存されていない');
    await page.waitForTimeout(400);
    assert.equal(saves.length, 1, '自動の再送はしない');
    assert.equal(await saveButton(page).isVisible(), true);
    await pressSave(page);
    await waitResult(page, /を v1 として作品に保存しました。/);
    assert.deepEqual(saves.at(-1), { token: fresh, workId: null }, '取り込んだ最新の版の token で保存した');
    assert.equal(saves.length, 2);
    assert.equal((await meshWorks(assetId)).length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('5. 通信断のあと: 作品を読み直して事実を言う。届いていなければ言い切らず（見当たらない・処理が続く場合がある。もう一度押せる）、届いていれば「同じ加工の版が v1 として保存済み」（いまの内容で保存されたかは確かめていないと言う。版は 1 つ）', async () => {
  const lost = await makeAsset();
  const arrived = await makeAsset();
  const { context, page, problems, saves, requests } = await openApp();
  try {
    // (a) 要求がサーバーに届かない
    await openReady(page, lost);
    await page.route('**/save', (route) => route.abort('connectionreset'));
    requests.length = 0;
    await pressSave(page);
    await waitResult(page, /いまのところ作品には見当たりません/);
    assert.match(await resultText(page), /^注意通信が途切れたため、保存できたか分かりません。読み直したところ、いまのところ作品には見当たりません（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。$/);
    assert.doesNotMatch(await resultText(page), /保存されていませんでした/, '通信が途切れたあとは「保存されていない」と言い切らない');
    assert.ok(requests.some((r) => r.startsWith(`GET /api/gen/mesh-works?limit=1&asset=${lost}`)), '作品を読み直して確かめた');
    assert.equal((await meshWorks(lost)).length, 0);
    assert.equal(await saveButton(page).isVisible(), true, 'もう一度押せる');
    await page.unroute('**/save');
    await pressSave(page);
    await waitResult(page, /を v1 として作品に保存しました。/);
    assert.equal((await meshWorks(lost)).length, 1);
    assert.equal((await getJson(`/api/gen/mesh-works/${(await meshWorks(lost))[0].id}`)).work.versionCount, 1);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();

    // (b) 要求は届いて保存されたが、応答が届かない
    await openReady(page, arrived);
    await page.route('**/save', async (route) => { await route.fetch(); await route.abort('connectionreset'); });
    await pressSave(page);
    await waitResult(page, /同じ加工の版が作品の v1 として保存済みです。/);
    assert.equal(await resultText(page), '注意通信が途切れましたが、読み直したところ、同じ加工の版が作品の v1 として保存済みです。v1 の形のデータ・確認結果・プリンターの設定がいまと同じかは確かめていません。');
    assert.equal((await meshWorks(arrived)).length, 1);
    assert.equal(saves.length, 3);
    assert.equal(await saveButton(page).isVisible(), false, '保存済みなので、もう一度保存する操作は出さない');
    assert.match(await text(page), /の v1 と同じ形です。$/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('5b. 切断を返したあと、要求がサーバーに遅れて届く: 読み直した時点では「保存されていませんでした」と言い切らない。押し直すと「すでに v1 として保存されています」で、版は 1 つ', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    let later;
    await page.route('**/save', async (route) => {
      const body = route.request().postData();
      later = new Promise((resolve) => { setTimeout(async () => resolve(await post(`/api/gen/assets/${assetId}/save`, JSON.parse(body))), 1500); });
      await route.abort('connectionreset');
    });
    await pressSave(page);
    await waitResult(page, /いまのところ作品には見当たりません/);
    assert.doesNotMatch(await resultText(page), /保存されていませんでした/, '処理が続いているかもしれないので、言い切らない');
    assert.match(await resultText(page), /もう一度押しても版は重複しません。/);
    assert.equal((await later).status, 201, 'サーバーには遅れて届いて保存された');
    await page.unroute('**/save');
    await pressSave(page);
    await waitResult(page, /すでに v1 として保存されています。/);
    assert.equal(saves.length, 2);
    assert.equal((await meshWorks(assetId)).length, 1, '作品は 1 つ');
    assert.equal((await getJson(`/api/gen/mesh-works/${(await meshWorks(assetId))[0].id}`)).work.versionCount, 1, '版は 1 つ');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('5c. 作品 v1 のある資産に加工を足し、保存の要求がサーバーに届かない: 読み直した最新の版は v1 のままなので「保存されていました」とは言わない（token の照合）', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  assert.equal(first.status, 201);
  const workId = first.data.work.id;
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    await addOrient(page, '+x');
    await page.route('**/save', (route) => route.abort('connectionreset')); // サーバーへ届かない
    await pressSave(page);
    await waitResult(page, /いまのところ作品には見当たりません/);
    assert.doesNotMatch(await resultText(page), /保存されていました/, '最新の版の token が送ったものと違えば、保存されていたとは言わない');
    assert.equal(saves.length, 1);
    assert.equal((await getJson(`/api/gen/mesh-works/${workId}`)).work.versionCount, 1);
    assert.equal(await saveButton(page).innerText(), 'v2 として保存', 'もう一度押せる');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('6. 二重タップ: 保存は 1 回だけ送られ、版は 1 つ。保存中は押せず（aria-disabled）、適用・書き出しもできない', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/save', async (route) => { await gate; await route.continue(); });
    await saveButton(page).dispatchEvent('click');
    await page.waitForFunction(() => document.getElementById('ops-work-save').getAttribute('aria-disabled') === 'true');
    await saveButton(page).dispatchEvent('click');
    await saveButton(page).dispatchEvent('click');
    assert.equal(await text(page), '保存しています…');
    assert.equal(await page.locator('#mesh-ops').getAttribute('aria-busy'), 'true');
    assert.equal(await page.locator('#ops-export-stl').getAttribute('aria-disabled'), 'true', '保存中は書き出せない');
    assert.equal(await page.locator('#ops-add-orient').getAttribute('aria-disabled'), 'true', '保存中は適用できない');
    await page.waitForTimeout(150);
    release();
    await waitResult(page, /を v1 として作品に保存しました。/);
    assert.equal(saves.length, 1);
    assert.equal((await getJson(`/api/gen/mesh-works/${(await meshWorks(assetId))[0].id}`)).work.versionCount, 1);
    assert.equal(await page.locator('#ops-export-stl').getAttribute('aria-disabled'), null, '終われば書き出せる');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('7. 保存中にパネルを閉じると、保存できたかは分からない旨を知らせる。応答では何も書き換えない。開き直すと事実が見える', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    const { reached, release } = await holdSaveResponse(page);
    await saveButton(page).tap();
    await page.waitForFunction(() => document.getElementById('ops-work-save').getAttribute('aria-disabled') === 'true');
    await reached; // 要求はサーバーに届いている（応答は止めてある）
    await page.locator('#close-ops').tap();
    await page.waitForFunction(() => /保存の途中で閉じました。保存できたかは分かりません。もう一度開いて保存を押しても、版は重複しません。/.test(document.body.innerText));
    release();
    await waitSaved(assetId); // この資産の作品ができるまで待つ（ほかの試験の作品では待ち終えない）
    await page.unroute('**/save');
    await page.locator('#gen-ops').tap();
    await ready(page);
    await settled(page);
    assert.match(await text(page), /^作品「.+」の v1 と同じ形です。$/, '開き直すと、保存されていた事実が見える');
    assert.equal(saves.length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('7b. 既存の作品へ次の版を保存中に閉じる → サーバーで v2 ができる → 開き直すと v2 と同じ形（保存のボタンなし・注意なし）。設計に戻る通知も保存済みの文', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  assert.equal(first.status, 201);
  const workId = first.data.work.id;
  await putOps(assetId, [...SCALE, { op: 'orient', up: '+x' }]);
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    assert.match(await text(page), /に v2 として残します（いまは v1）。/);
    const { reached, release } = await holdSaveResponse(page);
    await saveButton(page).tap();
    await page.waitForFunction(() => document.getElementById('ops-work-save').getAttribute('aria-disabled') === 'true');
    await reached; // 要求はサーバーに届いている（応答は止めてある）
    await page.locator('#close-ops').tap();
    await page.waitForFunction(() => /保存の途中で閉じました。保存できたかは分かりません。もう一度開いて保存を押しても、版は重複しません。/.test(document.body.innerText));
    release();
    for (let i = 0; i < 100 && (await getJson(`/api/gen/mesh-works/${workId}`)).work.versionCount < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await getJson(`/api/gen/mesh-works/${workId}`)).work.versionCount, 2, 'サーバーに v2 ができた');
    await page.unroute('**/save');
    await page.locator('#gen-ops').tap();
    await ready(page);
    await settled(page);
    assert.match(await text(page), /^作品「.+」の v2 と同じ形です。$/, '開き直すと、v2 と同じ形（作品がある場合も保存先を読み直す）');
    assert.equal(await saveButton(page).isVisible(), false, '保存のボタンを出さない');
    assert.equal(await page.locator('#ops-work .warn').count(), 0, '作品に入っていない変更の注意を出さない');
    assert.equal(await page.locator('#ops-history-title').innerText(), '版の履歴（2 件）');
    assert.equal(await page.locator('#ops-save').innerText(), '作品の v2 として保存済み・STL / GLB を書き出せます');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    const toast = (await page.locator('#toast, .toast').allInnerTexts()).join('\n');
    assert.equal(toast.trim(), '設計に戻りました。', '印が外れているので、通知は「設計に戻りました。」だけ');
    assert.doesNotMatch(toast, /保存していません/, '保存済みの形では「保存していません」と言わない');
    assert.equal(saves.length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('7c. 保存中に閉じてそのまま設計に戻る: 「保存していません」と言い切らず、保存の途中で閉じた旨を言う', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/save', async (route) => { await gate; await route.continue(); });
    await saveButton(page).tap();
    await page.waitForFunction(() => document.getElementById('ops-work-save').getAttribute('aria-disabled') === 'true');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => /設計に戻りました。/.test(document.body.innerText));
    const toast = (await page.locator('#toast, .toast').allInnerTexts()).join('\n');
    assert.match(toast, /保存の途中で閉じました。保存できたかは分かりません。もう一度開いて保存を押しても、版は重複しません。/);
    assert.doesNotMatch(toast, /作品に保存していません/);
    release(); // 設計に戻ったあと（応答は捨てられる）。サーバーに届くかは、この試験では問わない
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('R1. 保存の要求は届いたが応答が切れ、読み直しも切れた: ドック・ステージは「作品に保存」と言わず、設計に戻る通知も「保存していません」と言い切らない', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    await page.route('**/save', async (route) => { await route.fetch(); await route.abort('connectionreset'); });
    await page.route('**/api/gen/mesh-works**', (route) => route.abort('connectionreset'));
    await pressSave(page);
    await waitResult(page, /保存できたかを確かめられませんでした。/);
    assert.equal((await meshWorks(assetId)).length, 1, 'サーバーには作品ができている');
    await page.locator('#close-ops').tap();
    assert.equal(await page.locator('#gen-dock-status').innerText(), 'STL / GLB を書き出せます', 'ドックは「作品に保存」と言わない（試験 8 と同じ）');
    assert.equal(await page.locator('#stage').getAttribute('aria-label'), '3D プレビュー（模擬の形。STL / GLB を書き出せます）');
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => /設計に戻りました。/.test(document.body.innerText));
    const toast = await toastText(page);
    assert.match(toast, UNSURE_TOAST);
    assert.doesNotMatch(toast, /作品に保存していません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('R2. 切断を返したあと要求が遅れて届く（読み直した時点では見当たらない）: 設計に戻る通知は「保存していません」と言い切らない。保存し直せば事実が分かり、印は外れる', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    let later;
    await page.route('**/save', async (route) => {
      const body = route.request().postData();
      later = new Promise((resolve) => { setTimeout(async () => resolve(await post(`/api/gen/assets/${assetId}/save`, JSON.parse(body))), 1500); });
      await route.abort('connectionreset');
    });
    await pressSave(page);
    await waitResult(page, /いまのところ作品には見当たりません/);
    assert.equal((await later).status, 201);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => /設計に戻りました。/.test(document.body.innerText));
    const toast = await toastText(page);
    assert.match(toast, UNSURE_TOAST);
    assert.doesNotMatch(toast, /作品に保存していません/);
    // 事実が分かったら印は外れる: 開き直して読み直せば「保存済み」。戻る通知は言い切らない文にならない
    await openReady(page, assetId);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => document.getElementById('toast')?.innerText.trim() === '設計に戻りました。'); // 新しい通知（前の通知ではない）
    assert.doesNotMatch(await toastText(page), /作品に保存していません|分かりません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('L1. 確かめられなかったあと、通信断のまま開き直して読めずに戻る: 開き直しても「不確か」は消えず、「保存していません」と言い切らない', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    await page.route('**/save', async (route) => { await route.fetch(); await route.abort('connectionreset'); });
    await page.route('**/api/gen/mesh-works**', (route) => route.abort('connectionreset'));
    await pressSave(page);
    await waitResult(page, /保存できたかを確かめられませんでした。/);
    await page.locator('#close-ops').tap();
    await reopen(page); // 読み直しも通信断のまま
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const toast = await toastText(page);
    assert.match(toast, UNSURE_TOAST);
    assert.doesNotMatch(toast, /作品に保存していません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('L1c. 確かめられなかったあと、同じ結果のまま開き直して保存先を読めた: 事実が分かるので「不確か」は外れ、戻る通知は保存済みの文になる', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    await page.route('**/save', async (route) => { await route.fetch(); await route.abort('connectionreset'); });
    await page.route('**/api/gen/mesh-works**', (route) => route.abort('connectionreset'));
    await pressSave(page);
    await waitResult(page, /保存できたかを確かめられませんでした。/);
    await page.locator('#close-ops').tap();
    await page.unroute('**/api/gen/mesh-works**');
    await reopen(page);
    await settled(page);
    assert.match(await text(page), /の v1 と同じ形です。$/, '読み直して、保存されていたと分かった');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => document.getElementById('toast')?.innerText.trim() === '設計に戻りました。');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('L1b. 保存の途中で閉じ、通信断のまま開き直して読めずに戻る: 「保存の途中で閉じました」のまま。一覧から開き直して読めて作品が見当たらなければ、「分かりません」の案内に替わる（「保存していません」と言わない）', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/save', async (route) => { await gate; await route.continue().catch(() => {}); });
    await saveButton(page).tap();
    await page.waitForFunction(() => document.getElementById('ops-work-save').getAttribute('aria-disabled') === 'true');
    await page.locator('#close-ops').tap();
    await page.route('**/api/gen/mesh-works**', (route) => route.abort('connectionreset'));
    await reopen(page); // 読めない
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), /設計に戻りました。保存の途中で閉じました。/);
    assert.doesNotMatch(await toastText(page), /作品に保存していません/);
    // 注意の札は黒い通知の上で見える色（地と同じ色にしない）
    const seen = await page.evaluate(() => { const t = document.querySelector('.toast'); const b = t.querySelector('.badge'); return { badge: getComputedStyle(b).color, ground: getComputedStyle(t).backgroundColor, text: getComputedStyle(t).color }; });
    assert.notEqual(seen.badge, seen.ground, '注意の札の文字が通知の地と同じ色');
    assert.equal(seen.badge, seen.text, '注意の札の文字は通知の本文と同じ明るい色');
    // 読める状態で一覧から開き直し、作品が見当たらなくても、保存の途中で閉じた要求の成否は分からないまま（要求が遅れて届く場合がある）。「保存していません」と言わない
    await page.unroute('**/api/gen/mesh-works**');
    await clearToast(page);
    await openAsset(page, assetId);
    await settled(page);
    assert.equal(await saveButton(page).isVisible(), true, '作品は無い（保存の応答は止めている）と読めた');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), UNSURE_TOAST); // 開き直して読めたが成否は決まらなかった: 「もう一度開くと分かります」とは言い続けない
    assert.doesNotMatch(await toastText(page), /保存していません/);
    release();
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('L5. 応答の形が違い、読み直しで作品が見当たらない: 「保存されていませんでした」と断定せず（書いたかは応答から分からない）、戻る通知も「保存していません」と言わず分からないと言う', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    await page.route('**/save', (route) => route.fulfill(json(201, { nonsense: true })));
    await pressSave(page);
    await waitResult(page, /いまのところ作品には見当たりません（サーバーで処理が続いている場合があります）。/);
    assert.doesNotMatch(await resultText(page), /保存されていませんでした/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const toast = await toastText(page);
    assert.match(toast, UNSURE_TOAST);
    assert.doesNotMatch(toast, /保存していません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const mode of ['cut', 500, 502]) {
  test(`T1(${mode}). 二つの画面: A の保存はサーバーで成功し、別の画面が次の版を足したあと A の応答が失われる: A は「保存されなかった」と言わず、版の履歴から自分の版（v2）を事実として示す`, async () => {
    const assetId = await makeAsset();
    const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
    assert.equal(first.status, 201);
    const workId = first.data.work.id;
    const { context, page, problems, saves } = await openApp();
    try {
      await openReady(page, assetId);
      await addOrient(page, '+x'); // A の版（v2 になる）
      await loseResponseAfter(page, async () => { // B: 別の版（v3）を足す
        const token = await putOps(assetId, [...SCALE, { op: 'orient', up: '-x' }]);
        assert.equal((await post(`/api/gen/assets/${assetId}/save`, { token, workId, baseSeq: 2 })).status, 201);
      }, mode);
      await pressSave(page);
      await waitResult(page, /同じ加工の版が作品の v2 として保存済みです。/);
      const result = await resultText(page);
      assert.doesNotMatch(result, /見当たりません|保存されていませんでした|保存できませんでした|作品には保存していません|保存されていました/);
      assert.equal(saves.length, 1, '自動では送り直さない');
      assert.equal((await getJson(`/api/gen/mesh-works/${workId}`)).work.versionCount, 3);
      await page.locator('#close-ops').tap();
      await backToDesign(page);
      assert.doesNotMatch(await toastText(page), /分かりません/, '事実が分かったので、不確かの印は外れる');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('T1b. 二つの画面: A の要求はサーバーに届かず、別の画面が先に v2 を足した: 「別の画面の保存が先に入っていて、この保存は反映されていません。最新の内容を表示しました。」（409 と同じ扱い。「もう一度押せます」とは言わない）', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  const workId = first.data.work.id;
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    await addOrient(page, '+x');
    await loseResponseAfter(page, async () => {
      const token = await putOps(assetId, [...SCALE, { op: 'orient', up: '-x' }]);
      assert.equal((await post(`/api/gen/assets/${assetId}/save`, { token, workId, baseSeq: 1 })).status, 201);
    }, 'cut', false);
    await pressSave(page);
    await waitResult(page, /別の画面の保存が先に入っていて、この保存は反映されていません。/);
    assert.equal(await resultText(page), '注意通信が途切れましたが、読み直したところ、別の画面の保存が先に入っていて、この保存は反映されていません。最新の内容を表示しました。');
    assert.doesNotMatch(await resultText(page), /保存されていました|もう一度押せます/);
    // 最新（別の画面の v2）を取り込んでいる: 自分の古い形をもう一度送る導線は残らない（押しても 409 にならない・自分の加工が消えない、の逆）
    assert.match(await text(page), /の v2 と同じ形です。$/);
    assert.equal(await saveButton(page).isVisible(), false);
    assert.equal(saves.length, 1, '自動では送り直さない');
    assert.equal((await getJson(`/api/gen/mesh-works/${workId}`)).work.versionCount, 2);
    // 事実が分かったので、印は残らない（閉じて開き直して戻っても「分かりません」と言わない）
    await page.locator('#close-ops').tap();
    await reopen(page);
    await settled(page);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('T1c. 二つの画面: 別の画面が v2（別の形）を足したあと元の形に戻していた（最新の資産は自分の形のまま）: 押し直しが成立するので「もう一度押せます」のまま。押すと v3 で保存され、409 にならない', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  const workId = first.data.work.id;
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    await addOrient(page, '+x');
    const mine = await tokenOf(assetId);
    await loseResponseAfter(page, async () => {
      const token = await putOps(assetId, [...SCALE, { op: 'orient', up: '-x' }]);
      assert.equal((await post(`/api/gen/assets/${assetId}/save`, { token, workId, baseSeq: 1 })).status, 201);
      assert.equal(await putOps(assetId, [...SCALE, { op: 'orient', up: '+x' }]), mine, '自分の形に戻った');
    }, 'cut', false);
    await pressSave(page);
    await waitResult(page, /読み直したところ、別の保存が先に入っていて、この保存は反映されていません。もう一度押せます。/);
    assert.equal(await saveButton(page).innerText(), 'v3 として保存');
    await page.unroute('**/save');
    await pressSave(page);
    await waitResult(page, /を v3 として作品に保存しました。/);
    assert.deepEqual(saves.at(-1), { token: mine, workId, baseSeq: 2 });
    assert.equal((await getJson(`/api/gen/mesh-works/${workId}`)).work.versionCount, 3);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('T1d. 二つの画面: A の要求は冪等の 200（created: false）で成立したが応答が切れた。別の画面が別の形（v2）のあと A と同じ形（v3）を足していた: 「同じ加工の版が v3 として保存済み」（いまの内容で保存されたかは確かめていないと言う。「反映されていません」と言わない）', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  const workId = first.data.work.id;
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    await addOrient(page, '+x');
    const mine = await tokenOf(assetId);
    let status = null;
    await page.route('**/save', async (route) => {
      const tY = await putOps(assetId, [...SCALE, { op: 'orient', up: '-x' }]);
      assert.equal((await post(`/api/gen/assets/${assetId}/save`, { token: tY, workId, baseSeq: 1 })).status, 201);
      assert.equal(await putOps(assetId, [...SCALE, { op: 'orient', up: '+x' }]), mine);
      assert.equal((await post(`/api/gen/assets/${assetId}/save`, { token: mine, workId, baseSeq: 2 })).status, 201);
      status = (await route.fetch()).status(); // A の要求は、同じ token の最新の版があるので 200（created: false）
      await route.abort('connectionreset');
    });
    await pressSave(page);
    await waitResult(page, /同じ加工の版が作品の v3 として保存済みです。/);
    assert.equal(status, 200);
    assert.equal(await resultText(page), '注意通信が途切れましたが、読み直したところ、同じ加工の版が作品の v3 として保存済みです。v3 の形のデータ・確認結果・プリンターの設定がいまと同じかは確かめていません。');
    assert.doesNotMatch(await resultText(page), /反映されていません|もう一度押せます/);
    assert.equal((await getJson(`/api/gen/mesh-works/${workId}`)).work.versionCount, 3, '版は増えていない');
    assert.equal(saves.length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('T1e. 320×568: いちばん長い結果の文（作品に見当たらない・処理が続く場合がある）の最後の行（次にすること）が、本文の見える範囲に入る', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  assert.equal(first.status, 201);
  const { context, page, problems } = await openApp(SMALL);
  try {
    await openReady(page, assetId);
    await addOrient(page, '+x');
    await page.route('**/save', (route) => route.abort('connectionreset'));
    await pressSave(page);
    await waitResult(page, /もう一度押しても版は重複しません。/);
    await page.waitForTimeout(300);
    const m = await page.evaluate(() => { const r = document.getElementById('ops-work-result').getBoundingClientRect(); const b = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect(); return { bottom: r.bottom, top: r.top, bodyBottom: b.bottom, bodyTop: b.top }; });
    assert.ok(m.bottom <= m.bodyBottom + 1 && m.top >= m.bodyTop - 1, `結果の文が本文の見える範囲に入る ${JSON.stringify(m)}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('T2. 切断のあと遅れて保存が反映される: 「作品なし」を読んだあとにパネルを開き直す・設計へ戻るときも「保存していません」と言い切らない。遅れた保存が届いたあと読み直すと事実に更新される', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    let body;
    await page.route('**/save', async (route) => { body = JSON.parse(route.request().postData()); await route.abort('connectionreset'); });
    await pressSave(page);
    await waitResult(page, /いまのところ作品には見当たりません/);
    await page.locator('#close-ops').tap();
    await reopen(page); // 読み直せたが、作品なし（遅れた保存はまだ届いていない）
    await settled(page);
    assert.equal(await saveButton(page).isVisible(), true);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), UNSURE_TOAST);
    assert.doesNotMatch(await toastText(page), /作品に保存していません/);
    // 遅れた保存が届く
    assert.equal((await post(`/api/gen/assets/${assetId}/save`, body)).status, 201);
    await openAsset(page, assetId);
    await settled(page);
    assert.match(await text(page), /の v1 と同じ形です。$/, '読み直すと事実（保存されていた）に更新される');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => document.getElementById('toast')?.innerText.trim() === '設計に戻りました。');
    assert.doesNotMatch(await toastText(page), /作品に保存していません|分かりません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const status of [502, 503, 504]) {
  test(`T3(${status}). JSON の本文つきの中継の ${status}: 結果不明として扱う（「保存できませんでした」と言わず、読み直しても見当たらないときは処理が続く場合を言い、設計に戻っても言い切らない）`, async () => {
    const assetId = await makeAsset();
    const { context, page, problems, saves } = await openApp();
    try {
      await openReady(page, assetId);
      await page.route('**/save', (route) => route.fulfill(json(status, { error: { code: 'bad_gateway', message: 'サーバーの文 <b>x</b>' } })));
      await pressSave(page);
      await waitResult(page, /保存できたか分かりません/);
      assert.match(await resultText(page), /^注意通信が途切れたため、保存できたか分かりません。読み直したところ、いまのところ作品には見当たりません（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。$/);
      assert.doesNotMatch(await resultText(page), /保存できませんでした|サーバーの文|保存されていませんでした/);
      await page.locator('#close-ops').tap();
      await backToDesign(page);
      assert.match(await toastText(page), UNSURE_TOAST);
      assert.equal(saves.length, 1);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('T4. 既知の「書かない」エラー（422 not_confirmed）は従来どおり確定の文で、設計に戻っても「分かりません」とは言わない', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    await page.route('**/save', (route) => route.fulfill(json(422, { error: { code: 'not_confirmed', message: 'x' } })));
    await pressSave(page);
    await waitResult(page, /書き出せることを確かめ直してから保存してください。作品には保存していません。/);
    // 保存の断りでは、上部の「もう一度確かめる」（加工の結果不明のときだけ）を出さない（同じ名前のボタンを 2 つにしない）
    assert.equal(await page.locator('#ops-retry').isVisible(), false);
    assert.equal((await page.locator('#mesh-ops button:visible').allInnerTexts()).filter((t) => t === 'もう一度確かめる').length <= 1, true);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('T2b. 保存の途中で閉じ、同じ画面のまま開き直して「作品なし」を読んだ: 設計に戻るときも「保存していません」と言い切らず、「分かりません」の案内に替わる', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/save', async (route) => { await gate; await route.continue().catch(() => {}); });
    await saveButton(page).tap();
    await page.waitForFunction(() => document.getElementById('ops-work-save').getAttribute('aria-disabled') === 'true');
    await page.locator('#close-ops').tap();
    await reopen(page);
    await settled(page);
    assert.equal(await saveButton(page).isVisible(), true, '作品なしと読めた（保存の要求はまだ処理中かもしれない）');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), UNSURE_TOAST); // 開き直して読めたが成否は決まらなかった: 「もう一度開くと分かります」とは言い続けない
    assert.doesNotMatch(await toastText(page), /作品に保存していません/);
    release();
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('R3. 409 conflict のあと資産の読み直しが通信断: 「最新の内容を表示しました」とは言わず、確かめられなかった旨と「もう一度確かめる」を出す', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    await putOps(assetId, [...SCALE, { op: 'orient', up: '+x' }]); // 別の画面が変更した
    await page.route(`**/api/gen/assets/${assetId}`, (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.continue()));
    await pressSave(page);
    await waitResult(page, /最新を確かめられませんでした。/);
    assert.equal(saves.length, 1);
    assert.equal(await resultText(page), '注意最新を確かめられませんでした。作品には保存していません。「もう一度確かめる」で確かめてください。');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /最新の内容を表示しました/);
    assert.equal(await page.locator('#ops-work-recheck').isVisible(), true);
    assert.equal((await meshWorks(assetId)).length, 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('8z. 保存先を読めないまま設計に戻る: 「保存していません」と言い切らず、「確かめていません」と注意で言う（保存済みの作品があっても）', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  assert.equal(first.status, 201);
  const { context, page, saves } = await openApp();
  try {
    await page.route('**/api/gen/mesh-works?*', (route) => route.fulfill(json(500, { error: { code: 'internal', message: 'x' } })));
    await openAsset(page, assetId);
    await settled(page);
    assert.equal(await text(page), '保存先を確かめられませんでした。');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => /設計に戻りました。/.test(document.body.innerText));
    const toast = await toastText(page);
    assert.match(toast, /^注意\s*設計に戻りました。作品に保存されているかは確かめていません。/);
    assert.doesNotMatch(toast, /保存していません/);
    assert.equal(saves.length, 0);
  } finally { await context.close(); }
});

test('8y. 保存先を読めないまま戻ったあと、指示から新しく作った形で戻る: 前の資産の「確かめていません」を持ち越さない（従来どおり「保存していません」）', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  assert.equal(first.status, 201);
  const { context, page } = await openApp();
  try {
    await page.route('**/api/gen/mesh-works?*', (route) => route.fulfill(json(500, { error: { code: 'internal', message: 'x' } })));
    await openAsset(page, assetId);
    await settled(page);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => /確かめていません。/.test(document.getElementById('toast')?.innerText ?? ''));
    await page.unroute('**/api/gen/mesh-works?*');
    // 指示から新しい形を作り、パネルを開かずに戻る
    const count = await page.locator('.msg.assistant').count();
    await page.fill('#prompt', '猫の置物を作って');
    await page.click('#send');
    await page.waitForFunction((n) => document.querySelectorAll('.msg.assistant').length > n && !window.__form.state().busy, count);
    await page.locator('#note-action').tap();
    await page.waitForSelector('#gen[data-state=mock]');
    await page.locator('#gen-run').tap();
    await page.waitForSelector('#app[data-gen=result]');
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => /保存していません。/.test(document.getElementById('toast')?.innerText ?? ''));
    const toast = await toastText(page);
    assert.match(toast, /^設計に戻りました。模擬の形は作品に保存していません。/);
    assert.doesNotMatch(toast, /確かめていません|注意/);
  } finally { await context.close(); }
});

test('8x. 保存先を読んでいる途中で設計に戻る: 保存済みの作品があっても「保存していません」と言い切らず、「確かめていません」と言う', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  assert.equal(first.status, 201);
  const { context, page } = await openApp();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  try {
    await page.route('**/api/gen/mesh-works?*', async (route) => { await gate; await route.abort().catch(() => {}); });
    await openAsset(page, assetId);
    await page.waitForFunction(() => /保存先を確かめています/.test(document.getElementById('mesh-ops')?.innerText ?? ''));
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => /設計に戻りました。/.test(document.getElementById('toast')?.innerText ?? ''));
    const toast = await toastText(page);
    assert.match(toast, /^注意\s*設計に戻りました。作品に保存されているかは確かめていません。/);
    assert.doesNotMatch(toast, /保存していません/);
  } finally { release(); await context.close(); }
});
