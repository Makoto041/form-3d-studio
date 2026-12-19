// 模擬の有料方式の承認（D3・D4）の通し確認: iPhone 相当の画面で、入口 → 見積もり → 承認のカード → 模擬の実行 → 結果の費用、と失敗の分け方まで。
// 有料の方式は模擬（FORM_GEN_ULTRA=mock）だけ。実際の課金・外部通信・鍵はない（サーバーは一時ポート・メモリ上の DB）。Chromium による模擬で、実機 Safari の確認ではない。
// FORM_SHOTS_DIR を指定すると、UI レビュー用の画像をそこへ保存する（既定では何も書かない）。
// gen-approval.test.js の続き（試験 17〜33）。分けた理由はそちらの冒頭に書いた。ファイルごとに別のプロセス・別のサーバー・別のブラウザで走るので、試験どうしは互いの状態に頼らない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { SMALL, PROMPT, ULTRA, setup, teardown, serve, serveFile, ledger, openApp, only, quotesOf, jobsOf, lookupsOf, shot, openPlan, ask, waitState, sheetText, waitResult, checkSheet, toCard, approveButton, waitEnabled, cutOnce, closeSheet, runBottom, PENDING_LINE, PENDING, pendingOf } from './gen-approval-helpers.js';
before(setup);
after(teardown);

const EVIL = '猫の置物を作って<b>x</b>'; // 要素として描かれたら子要素ができる（textContent で入れる検査用）
const stateOf = (page) => page.locator('#gen').getAttribute('data-state');

test('17. 実行中に閉じたあと、別の指示で開いても未確定は消えない: 前の指示・上限・時刻を示し、主操作は「結果を受け取り直す」。提案に戻っても入口は「前の実行を確かめる」。手放す前の確認（既定は手放さない）。照合で受け取り、帳簿 1 行', async () => {
  for (const viewport of [null, SMALL]) {
    const server = await serveFile(ULTRA);
    const { context, page, reqs, problems } = await openApp(server.url, viewport);
    const size = viewport ? '320' : '390';
    try {
      let hold = true;
      await page.route('**/api/gen/jobs', async (route) => { if (hold) { hold = false; await route.fetch(); await new Promise((r) => setTimeout(r, 1500)); await route.abort('connectionreset').catch(() => {}); return; } await route.continue(); });
      await openPlan(page, 'mock', EVIL);
      await ask(page).first().tap();
      await waitState(page, 'quote');
      await approveButton(page).tap();
      await page.waitForSelector('#gen[data-state=paid-running]');
      await closeSheet(page);
      await page.waitForFunction(async () => (await (await fetch('/api/gen/assets')).json()).assets.length === 1); // サーバーは実行・記録した
      await page.fill('#prompt', '犬の置物を作って');
      await page.locator('#open-menu').tap();
      await page.locator('#menu-gen').tap();
      await waitState(page, 'unreceived');
      assert.equal(await page.evaluate(() => document.getElementById('gen').scrollTop), 0, '開いたら一番上から（承認した指示が画面外に出ない）');
      if (viewport) {
        // 実行中の画面は中身があふれず scrollTop は動かない。あふれる未受信の画面（320×568）で下へスクロールして閉じ、開き直したら 0 に戻る
        const dims = await page.evaluate(() => { const g = document.getElementById('gen'); return { sh: g.scrollHeight, ch: g.clientHeight }; });
        assert.ok(dims.sh > dims.ch, `未受信の画面は 320×568 であふれる（scrollHeight ${dims.sh} > clientHeight ${dims.ch}）`);
        await page.evaluate(() => { document.getElementById('gen').scrollTop = 9999; });
        assert.ok(await page.evaluate(() => document.getElementById('gen').scrollTop) > 0, '下へスクロールできた（検査が空振りしない）');
        await closeSheet(page);
        await page.locator('#open-menu').tap();
        await page.locator('#menu-gen').tap();
        await waitState(page, 'unreceived');
        assert.equal(await page.evaluate(() => document.getElementById('gen').scrollTop), 0, '下へスクロールして閉じても、開き直したら一番上から');
      }
      const status = await sheetText(page, '#gen-status');
      assert.match(status, /承認した実行の結果をまだ受け取っていません。/);
      assert.match(status, PENDING_LINE);
      assert.match(status, /実行されたか（\$0\.40 までの模擬の費用が記録されたか）は、まだ分かりません。/, '費用が記録された可能性を言う');
      assert.doesNotMatch(status, /失敗|実行されていません|実行されました/, '成否を断定しない');
      assert.equal(await sheetText(page, '#gen-run'), '結果を受け取り直す');
      assert.equal(await page.locator('#gen-quote').isVisible(), true, '承認した上限が見える');
      // 承認の対象の指示は、カードの見出しのすぐ下（「模擬の金額です」の 1 行の次）に出る（入力欄の指示「犬の置物を作って」を承認したように見えない）
      assert.equal(await page.locator('#gen-quote-prompt').innerText(), `承認した指示「${EVIL}」`);
      assert.equal(await page.evaluate(() => document.getElementById('gen-quote-prompt').previousElementSibling.id), 'gen-quote-sim');
      assert.equal(await page.locator('#gen-quote-prompt *').count(), 0, 'textContent で入れる（HTML の文字は要素にならず、そのまま出る）');
      assert.match(await sheetText(page, '#gen-quote-list'), /上限[\s\S]*\$0\.40[\s\S]*承認済み/);
      assert.equal(await sheetText(page, '#gen-release'), '結果を確かめずに手放す…');
      await shot(page, 'P1-pending-other-prompt', viewport);
      await checkSheet(page, `17 pending ${size}`);
      // 提案に戻る: 入口の代わりに「前の実行を確かめる」
      await page.locator('#gen-alt').tap();
      await waitState(page, 'mock');
      assert.equal(await ask(page).innerText(), '前の実行を確かめる');
      await ask(page).scrollIntoViewIfNeeded();
      await shot(page, 'P2-pending-row', viewport);
      await checkSheet(page, `17 pending-row ${size}`);
      await ask(page).tap();
      await waitState(page, 'unreceived');
      // 手放す前の確認: 主操作は「手放さない」。閉じる・手放さないでは何も変わらない
      await page.locator('#gen-release').tap();
      await waitState(page, 'release-confirm');
      assert.match(await sheetText(page, '#gen-status'), /前の実行の結果を確かめずに手放しますか。[\s\S]*実行されていた場合、模擬の費用は記録済みです/);
      assert.equal(await sheetText(page, '#gen-run'), '手放さない');
      assert.equal(await sheetText(page, '#gen-alt'), '手放す');
      assert.equal(await page.locator('#gen-release').isVisible(), false);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'gen-status');
      await shot(page, 'P3-release-confirm', viewport);
      await checkSheet(page, `17 release-confirm ${size}`);
      await page.locator('#gen-run').tap(); // 手放さない
      await waitState(page, 'unreceived');
      assert.notEqual(await pendingOf(page), null);
      await page.waitForTimeout(300);
      assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length, quotesOf(reqs).length], [1, 0, 1], 'ここまで何も送っていない');
      await page.locator('#gen-run').tap(); // 照合
      await waitResult(page);
      assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length, quotesOf(reqs).length], [1, 1, 1]);
      assert.deepEqual(ledger(server), { jobs: 1, sim: 1 });
      assert.equal(only(reqs, '/api/gen/plan').length, viewport ? 3 : 2, '開くたびに提案を 1 回取る（320 は、スクロールの検査で 1 回多く開き直す）');
      assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_/.test(p)), []);
    } finally { await context.close(); }
  }
});

test('18. 期限: カードを出している間に期限が来ると「期限切れ」になり、主ボタンは「見積もり直す」。押すと新しい見積もりだけ取る（自動では取らない・承認も送らない）', async () => {
  const server = await serve({ ...ULTRA, FORM_GEN_QUOTE_TTL_SEC: '30' });
  const { context, page, reqs, problems } = await openApp(server.url);
  try {
    await toCard(page);
    assert.match(await sheetText(page, '#gen-quote-list'), /期限\s*あと 1 分未満/);
    assert.equal(await sheetText(page, '#gen-run'), '$0.40 までで模擬実行');
    await page.waitForFunction(() => document.getElementById('gen-run').textContent === '見積もり直す', null, { timeout: 45_000 });
    assert.match(await sheetText(page, '#gen-quote-list'), /期限\s*期限切れ/);
    await shot(page, '7-expired', null);
    await checkSheet(page, '18 expired 390');
    await page.waitForTimeout(500);
    assert.deepEqual([quotesOf(reqs).length, jobsOf(reqs).length], [1, 0], '自動では見積もらない・承認は送らない');
    await page.locator('#gen-run').tap();
    await page.waitForFunction(() => document.getElementById('gen-run').textContent === '$0.40 までで模擬実行');
    assert.deepEqual([quotesOf(reqs).length, jobsOf(reqs).length], [2, 0], '押したときだけ新しい見積もり。実行はしない');
    assert.match(await sheetText(page, '#gen-quote-list'), /期限\s*あと 1 分未満/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('18b. 期限の描き直しのタイマーは、承認の前のカードを出している間だけ動く（やめる・閉じる・承認・指示の変更で止まる）。タイマーは通信しない', async () => {
  const server = await serve(ULTRA);
  const { context, page, reqs } = await openApp(server.url);
  try {
    await page.addInitScript(() => {
      const live = new Set();
      const set = window.setInterval.bind(window);
      const clear = window.clearInterval.bind(window);
      window.setInterval = (fn, ms, ...rest) => { const id = set(fn, ms, ...rest); if (ms >= 10_000) live.add(id); return id; };
      window.clearInterval = (id) => { live.delete(id); clear(id); };
      window.__slowTimers = () => live.size;
    });
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true);
    const timers = () => page.evaluate(() => window.__slowTimers());
    assert.equal(await timers(), 0);
    await toCard(page);
    assert.equal(await timers(), 1, 'カードの間は 1 つ');
    await page.locator('#gen-alt').tap(); // やめる
    await waitState(page, 'mock');
    assert.equal(await timers(), 0, 'やめるで止まる');
    await ask(page).first().tap();
    await waitState(page, 'quote');
    assert.equal(await timers(), 1);
    await page.evaluate(() => document.getElementById('close-gen').click());
    await page.waitForFunction(() => !document.getElementById('gen').open);
    await page.waitForFunction(() => window.__slowTimers() === 0, null, { timeout: 3000 }); // close イベントは非同期に届く
    assert.equal(await timers(), 0, '閉じると止まる');
    await toCard(page);
    assert.equal(await timers(), 1);
    await approveButton(page).tap();
    await waitResult(page);
    assert.equal(await timers(), 0, '承認したあと・結果の画面では止まっている');
    assert.equal(only(reqs, '/api/gen/plan').length + quotesOf(reqs).length + jobsOf(reqs).length, 2 + 3 + 1, 'タイマーだけでは通信しない');
  } finally { await context.close(); }
});

test('19. 見積もり中のフォーカス: 押したボタンが消えても、フォーカスは body に落ちず通知（#gen-status）へ移る', async () => {
  const server = await serve(ULTRA);
  const { context, page } = await openApp(server.url);
  try {
    await page.route('**/api/gen/quotes', async (route) => { await new Promise((r) => setTimeout(r, 700)); await route.continue(); });
    await openPlan(page);
    await ask(page).first().tap();
    await waitState(page, 'quoting');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'gen-status');
    assert.match(await sheetText(page, '#gen-status'), /費用を確かめています/);
    await waitState(page, 'quote');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'gen-quote-title', 'カードではカードの見出し（既存）');
  } finally { await context.close(); }
});

/** 承認 → サーバーは実行・記録済み → 応答は届かない（実行中のまま）。応答は、再読み込みするまで止めておく。 */
async function approveAndHold(page) {
  await page.route('**/api/gen/jobs', async (route) => {
    if (!route.request().headers()['x-hold-done'] && !page.__held) { page.__held = true; await route.fetch(); await new Promise((r) => setTimeout(r, 20_000)); await route.abort('connectionreset').catch(() => {}); return; }
    await route.continue();
  });
  await toCard(page);
  await approveButton(page).tap();
  await page.waitForSelector('#gen[data-state=paid-running]');
  await page.waitForFunction(async () => (await (await fetch('/api/gen/assets')).json()).assets.length === 1); // サーバーは実行・記録した
}

async function reopen(page, prompt = PROMPT, state = 'unreceived') {
  await page.waitForFunction(() => window.__form?.state().online === true);
  await page.fill('#prompt', prompt);
  await page.locator('#open-menu').tap();
  await page.locator('#menu-gen').tap();
  await page.waitForSelector(`#gen[data-state=${state}]`);
}

test('20. 承認して応答を受け取る前に再読み込み → 開くと「結果を受け取り直す」が出る（新しい見積もりのカードは出ない）。押すと同じ冪等キー・見積もりで照合し（読むだけ）、ジョブ・帳簿は 1 行のまま。受け取ったら覚えを消す', async () => {
  for (const viewport of [null, SMALL]) {
    const server = await serveFile(ULTRA);
    const { context, page, reqs, problems } = await openApp(server.url, viewport);
    try {
      await approveAndHold(page);
      const saved = JSON.parse(await pendingOf(page));
      assert.deepEqual(Object.keys(saved).sort(), ['key', 'prompt', 'providerId', 'quote', 'savedAt', 'v'], '照合に要る項目だけ');
      assert.deepEqual(Object.keys(saved.quote).sort(), ['id', 'label', 'maxUsd', 'providerId']);
      const first = JSON.parse(jobsOf(reqs)[0].body);
      assert.deepEqual([saved.key, saved.quote.id, saved.quote.maxUsd, saved.prompt], [first.idempotencyKey, first.approval.quoteId, 0.4, PROMPT]);
      assert.equal(await page.locator('#gen-status').isVisible(), false, '保存できた環境では、実行中に注意の行を足さない');
      await page.reload();
      await reopen(page);
      assert.equal(await page.locator('#gen-quote-heading').innerText().catch(() => ''), '費用の承認', '承認した内容は見える（上限・承認済み）');
      assert.match(await sheetText(page, '#gen-quote-list'), /上限[\s\S]*\$0\.40[\s\S]*承認済み/);
      assert.doesNotMatch(await sheetText(page, '#gen-quote-list'), /残り|期限/, '古い残額・期限は出さない');
      assert.equal(await page.locator('#gen-status .badge').first().innerText(), '未受信');
      assert.equal(await sheetText(page, '#gen-run'), '結果を受け取り直す');
      assert.equal(await page.locator('#gen-offers').isVisible(), false, '新しい見積もりの入口は出さない');
      if (viewport) assert.ok(await runBottom(page) <= 613, `320×568 再読み込みの後: #gen-run の下端 ${await runBottom(page)}px が前の版（613px）以下`);
      await shot(page, '7-reload-unreceived', viewport);
      await checkSheet(page, `20 reload ${viewport ? '320' : '390'}`);
      await page.waitForTimeout(500);
      assert.equal(quotesOf(reqs).length, 1, '新しい見積もりは取らない');
      assert.equal(jobsOf(reqs).length, 1, '開いただけでは何も送らない（自動では送り直さない）');
      await page.locator('#gen-run').tap();
      await waitResult(page);
      assert.equal(jobsOf(reqs).length, 1, '実行の要求は最初の 1 回だけ（受け取り直しは照合）');
      assert.deepEqual(lookupsOf(reqs), [{ idempotencyKey: first.idempotencyKey, quoteId: first.approval.quoteId }], '照合は同じ冪等キー・同じ見積もりで 1 回');
      assert.equal(quotesOf(reqs).length, 1);
      assert.deepEqual(ledger(server), { jobs: 1, sim: 1 });
      assert.equal((await (await fetch(`${server.url}/api/gen/assets`)).json()).assets.length, 1, '記録は 1 件');
      assert.equal((await (await fetch(`${server.url}/api/gen/providers`)).json()).budget.simulatedRemainingUsd, 1.6, '模擬の費用は 1 回分だけ');
      assert.equal(await pendingOf(page), null, '決着したら覚えを消す');
      assert.equal(await page.locator('#gen-note .badge').getAttribute('aria-hidden'), 'true', '記録額の文は「模擬の費用…」で始まる。札は読み上げから外して 1 回だけ読む');
      assert.equal(await sheetText(page, '#gen-note-cost'), '模擬の費用 $0.40 を記録しました。指示は形に反映されません。');
      assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_/.test(p)), []);
    } finally { await context.close(); }
  }
});

test('21. 再読み込みのあと別の指示で開いても未確定は消さない。覚えが壊れているときは使わない（消す）。値を差し替えても、承認していない見積もり・上限額では実行されない（照合は記録なし → 押すとサーバーが拒否し、費用は記録されない）', async () => {
  const server = await serveFile(ULTRA);
  const { context, page, reqs } = await openApp(server.url);
  try {
    await approveAndHold(page);
    await page.reload();
    // 別の指示: 未確定を示し、消さない
    await reopen(page, '犬の置物を作って', 'unreceived');
    assert.match(await sheetText(page, '#gen-status'), PENDING_LINE);
    assert.notEqual(await pendingOf(page), null, '別の指示で開いても消さない');
    await page.locator('#gen-run').tap();
    await waitResult(page);
    assert.equal(await pendingOf(page), null, '受け取ったら消す');
    assert.deepEqual(ledger(server), { jobs: 1, sim: 1 });
    await page.locator('#gen-back').tap();
    // 壊れた内容・未知のキー・別の方式の見積もり: 捨てる
    const good = { v: 1, prompt: PROMPT, providerId: 'mock-ultra', key: 'g-0123456789abcdef', quote: { id: `qt_${'A'.repeat(43)}`, providerId: 'mock-ultra', maxUsd: 0.4, label: '自由造形（有料・模擬）' }, savedAt: Date.now() };
    const bads = ['{"v":1,', JSON.stringify({ ...good, extra: 1 }), JSON.stringify({ ...good, quote: { ...good.quote, providerId: 'other' } }), JSON.stringify({ ...good, key: 'x' }), JSON.stringify({ ...good, quote: { ...good.quote, maxUsd: -1 } })];
    for (const bad of bads) {
      await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [PENDING, bad]);
      await reopen(page, PROMPT, 'mock');
      assert.doesNotMatch(await page.locator('#gen').innerText(), /結果を受け取り直す|未受信/, bad);
      assert.equal(await pendingOf(page), null, '壊れた覚えは消す');
      await closeSheet(page);
    }
    assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length], [1, 1], '何も送っていない');
    // 差し替えた見積もりの id（サーバーに無い）: 照合は「記録なし」（未実行）。押すと送るが、サーバーが拒否する。見積もり直すだけで、費用は記録されない
    await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [PENDING, JSON.stringify(good)]);
    await reopen(page);
    await page.locator('#gen-run').tap();
    await page.waitForFunction(() => document.getElementById('gen-run').textContent === 'もう一度実行する');
    assert.equal(await pendingOf(page), null, '記録が無いと確定したので消す');
    await waitEnabled(page);
    await page.locator('#gen-run').tap();
    await waitState(page, 'failed');
    assert.match(await sheetText(page, '#gen-status'), /承認が使えなくなりました。[\s\S]*費用は記録されていません。/);
    assert.equal(await sheetText(page, '#gen-run'), '見積もり直す');
    // 本物の見積もりでも、上限額を差し替えれば（quote_mismatch）実行されない
    const quote = await page.evaluate(async (prompt) => (await (await fetch('/api/gen/quotes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt, providerId: 'mock-ultra', imageSha256: null }) })).json()).quote, PROMPT);
    await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [PENDING, JSON.stringify({ ...good, key: 'g-fedcba9876543210', quote: { ...good.quote, id: quote.id, maxUsd: 9.99 } })]);
    await closeSheet(page);
    await reopen(page);
    await page.locator('#gen-run').tap();
    await page.waitForFunction(() => document.getElementById('gen-run').textContent === 'もう一度実行する');
    await waitEnabled(page);
    await page.locator('#gen-run').tap();
    await waitState(page, 'failed');
    assert.match(await sheetText(page, '#gen-status'), /費用は記録されていません。/);
    assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length], [3, 3]);
    assert.equal((await (await fetch(`${server.url}/api/gen/assets`)).json()).assets.length, 1, '増えていない（最初の 1 件だけ）');
    assert.equal((await (await fetch(`${server.url}/api/gen/providers`)).json()).budget.simulatedRemainingUsd, 1.6, '費用の記録は最初の 1 回だけ');
    assert.deepEqual(ledger(server), { jobs: 1, sim: 1 });
  } finally { await context.close(); }
});

test('22. sessionStorage が使えない環境（取得が例外になる Safari の設定）: 画面は動き、実行中のカードに「結果を受け取れないことがあります」の注意が 1 行出る。結果は普通に受け取れる', async () => {
  const server = await serve(ULTRA);
  const { context, page, reqs, problems } = await openApp(server.url);
  try {
    await context.addInitScript(() => { Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('denied', 'SecurityError'); } }); });
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true);
    await page.route('**/api/gen/jobs', async (route) => { await new Promise((r) => setTimeout(r, 600)); await route.continue(); });
    await toCard(page);
    await approveButton(page).tap();
    await page.waitForSelector('#gen[data-state=paid-running]');
    assert.equal(await sheetText(page, '#gen-status'), 'この画面を閉じたり再読み込みしたりすると、結果を受け取れないことがあります。');
    assert.equal(await page.locator('#gen-status').getAttribute('role'), 'status');
    await checkSheet(page, '22 no-storage');
    await waitResult(page);
    assert.equal(jobsOf(reqs).length, 1);
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_/.test(p)), []);
  } finally { await context.close(); }
});

test('23. 文言: 承認が使えなくなったときは「費用は記録されていません。」（quote_used だけは言わない）/ 実行されていない（busy）には、押すと模擬の費用が記録されることを言う / 予算で使えなくなった行にも「模擬」の札が残る', async () => {
  const server = await serve(ULTRA);
  const { context, page } = await openApp(server.url);
  try {
    for (const [code, status] of [['quote_expired', 403], ['quote_used', 409]]) {
      let stub = true;
      await page.route('**/api/gen/jobs', (route) => (stub ? route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: { code, message: 'サーバーのメッセージ' } }) }) : route.continue()), { times: 1 });
      await toCard(page);
      await approveButton(page).tap();
      await waitState(page, 'failed');
      const text = await sheetText(page, '#gen-status');
      assert.match(text, /承認が使えなくなりました。サーバーのメッセージ/, code);
      assert.equal(/費用は記録されていません。/.test(text), code !== 'quote_used', code);
      stub = false;
      await page.locator('#gen-alt').tap();
      await page.evaluate(() => document.getElementById('close-gen').click());
      await page.waitForFunction(() => !document.getElementById('gen').open);
    }
    await page.route('**/api/gen/jobs', (route) => route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: { code: 'busy', message: 'x' } }) }), { times: 1 });
    await toCard(page);
    await approveButton(page).tap();
    await waitState(page, 'failed-retry');
    assert.match(await sheetText(page, '#gen-status'), /実行されていません。同じ承認でもう一度実行できます。\s*押すと、\$0\.40 までの費用が模擬で記録されます。/);
    assert.equal(await sheetText(page, '#gen-run'), 'もう一度実行する');
  } finally { await context.close(); }
  const budget = await serve({ ...ULTRA, FORM_GEN_SIM_MONTHLY_BUDGET_USD: '0.4' });
  const second = await openApp(budget.url);
  try {
    const { page: p } = second;
    await toCard(p);
    await approveButton(p).tap();
    await waitResult(p);
    await p.locator('#gen-back').tap();
    await p.locator('#prompt').fill(PROMPT);
    await p.locator('#open-menu').tap();
    await p.locator('#menu-gen').tap();
    await p.waitForSelector('#gen[data-state=mock], #gen[data-state=degraded]');
    assert.match(await sheetText(p, '#gen-offer-list'), /利用不可: 模擬の予算の残り/);
    assert.equal(await p.locator('#gen-offer-list li .badge.mock').count(), 1, '予算で使えなくなった行にも「模擬」の札');
  } finally { await second.context.close(); }
});

test('24. 成立後の応答の失敗（500・task_busy・task_timeout。サーバーは実行・記録済み）: 「未実行」にせず未確定として残す → 照合で結果を受け取る（二重タップでも照合は 1 回）→ ジョブ・帳簿は 1 行', async () => {
  for (const [code, status] of [['internal', 500], ['task_busy', 503], ['task_timeout', 504]]) {
    const server = await serveFile(ULTRA);
    const { context, page, reqs, problems } = await openApp(server.url);
    try {
      let fail = true;
      await page.route('**/api/gen/jobs', async (route) => {
        if (!fail || route.request().method() !== 'POST') { await route.continue(); return; }
        fail = false;
        await route.fetch(); // サーバーはジョブを書き、模擬の費用を記録した
        await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: { code, message: '応答を作れませんでした。' } }) });
      });
      await toCard(page);
      await approveButton(page).tap();
      await waitState(page, 'failed-retry');
      assert.equal(await page.locator('#gen-status .badge').first().innerText(), '未受信', `${code}: 未実行にしない`);
      assert.match(await sheetText(page, '#gen-status'), /結果を確かめられませんでした。応答を作れませんでした。\s*同じ承認で受け取り直せます/, code);
      assert.doesNotMatch(await sheetText(page, '#gen-status'), /実行されていません/, code);
      assert.equal(await sheetText(page, '#gen-run'), '結果を受け取り直す', code);
      assert.notEqual(await pendingOf(page), null, `${code}: 未確定を残す`);
      assert.deepEqual(ledger(server), { jobs: 1, sim: 1 }, `${code}: サーバーには 1 回分`);
      await page.waitForTimeout(300);
      assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length], [1, 0], `${code}: 自動では送らない`);
      if (code === 'task_busy') await page.evaluate(() => { const b = document.getElementById('gen-run'); b.click(); b.click(); b.click(); });
      else await page.locator('#gen-run').tap();
      await waitResult(page);
      await page.waitForTimeout(300);
      const first = JSON.parse(jobsOf(reqs)[0].body);
      assert.equal(jobsOf(reqs).length, 1, `${code}: 実行の要求は 1 回`);
      assert.deepEqual(lookupsOf(reqs), [{ idempotencyKey: first.idempotencyKey, quoteId: first.approval.quoteId }], `${code}: 照合は 1 回`);
      assert.equal(await sheetText(page, '#gen-note-cost'), '模擬の費用 $0.40 を記録しました。指示は形に反映されません。', code);
      assert.deepEqual(ledger(server), { jobs: 1, sim: 1 }, `${code}: 照合のあとも 1 行`);
      assert.equal(await pendingOf(page), null, code);
      assert.deepEqual(problems.filter((p) => !/Failed to load resource|50[0-9]/.test(p)), [], code);
    } finally { await context.close(); }
  }
});

test('24b. 成立後の応答の作成中に組み立てが 1 度 task_busy で失敗（サーバーはその失敗を記憶し、preview は復旧するまで 503）: 「結果を受け取り直す」1 回につき照合 1 回 + 明示の再検査 1 回。再検査も失敗なら未確定のまま「未受信」。次の押下で受け取る。実行の要求・帳簿は 1 回分', async () => {
  const server = await serveFile(ULTRA);
  const { context, page, reqs, problems } = await openApp(server.url);
  try {
    let postFailed = false;
    let rechecks = 0;
    let healed = false;
    const busy = { status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'task_busy', message: '処理が混み合っています。' } }) };
    await page.route('**/api/gen/jobs', async (route) => {
      if (postFailed || route.request().method() !== 'POST') { await route.continue(); return; }
      postFailed = true;
      await route.fetch(); // サーバーはジョブを書き、模擬の費用を記録した
      await route.fulfill(busy);
    });
    // 記憶された組み立ての失敗の模擬: 再検査（?recheck=1）が成功するまで、preview は同じ失敗を返す。再検査の 1 回目はまだ混雑
    await page.route('**/api/gen/assets/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/preview')) { if (healed) await route.continue(); else await route.fulfill(busy); return; }
      if (url.searchParams.get('recheck') !== '1') { await route.continue(); return; }
      rechecks += 1;
      if (rechecks === 1) { await route.fulfill(busy); return; }
      healed = true;
      await route.continue();
    });
    await toCard(page);
    await approveButton(page).tap();
    await waitState(page, 'failed-retry');
    assert.equal(await sheetText(page, '#gen-run'), '結果を受け取り直す');
    await page.locator('#gen-run').tap(); // 1 回目: 照合は成功、再検査が混雑で失敗
    await waitState(page, 'failed-retry');
    assert.equal(await page.locator('#gen-status .badge').first().innerText(), '未受信', '再検査も失敗: 未確定のまま');
    assert.notEqual(await pendingOf(page), null);
    assert.equal(await sheetText(page, '#gen-run'), '結果を受け取り直す', 'もう一度押せる');
    assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length, rechecks], [1, 1, 1], '自動の繰り返しはしない');
    await page.waitForTimeout(300);
    assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length, rechecks], [1, 1, 1]);
    await page.locator('#gen-run').tap(); // 2 回目: 照合 + 再検査が通り、結果を受け取る
    await waitResult(page);
    assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length, rechecks], [1, 2, 2], '押下 1 回につき照合 1 回・再検査 1 回');
    assert.equal(await sheetText(page, '#gen-note-cost'), '模擬の費用 $0.40 を記録しました。指示は形に反映されません。');
    assert.deepEqual(ledger(server), { jobs: 1, sim: 1 }, '帳簿は 1 行のまま');
    assert.equal(await pendingOf(page), null);
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|50[0-9]/.test(p)), []);
  } finally { await context.close(); }
});

test('25. 明示して手放したあとの新しい承認は、独立の決定として実行できる。最初の実行が記録済みなら、帳簿は 2 行になる（意図どおり: 手放す確認でそのことを示している）', async () => {
  const server = await serveFile(ULTRA);
  const { context, page, reqs, problems } = await openApp(server.url);
  try {
    await cutOnce(page);
    await toCard(page);
    await approveButton(page).tap();
    await waitState(page, 'failed-retry');
    await page.locator('#gen-release').tap();
    await waitState(page, 'release-confirm');
    assert.match(await sheetText(page, '#gen-status'), /新しく承認すると、別の実行として記録されます。/);
    await waitEnabled(page, '#gen-alt');
    await page.locator('#gen-alt').tap(); // 手放す
    await waitState(page, 'mock');
    assert.equal(await pendingOf(page), null, '手放したら未確定を解く');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'gen-title');
    assert.equal(await ask(page).innerText(), '費用を確かめる', '入口が戻る');
    assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length, quotesOf(reqs).length], [1, 0, 1], '手放すだけでは何も送らない');
    await ask(page).tap();
    await waitState(page, 'quote');
    await approveButton(page).tap();
    await waitResult(page);
    const jobs = jobsOf(reqs).map((r) => JSON.parse(r.body));
    assert.equal(jobs.length, 2);
    assert.notEqual(jobs[1].idempotencyKey, jobs[0].idempotencyKey, '新しいキー');
    assert.notEqual(jobs[1].approval.quoteId, jobs[0].approval.quoteId, '新しい見積もり');
    assert.deepEqual(ledger(server), { jobs: 2, sim: 2 }, '独立の 2 回の承認として 2 行（意図どおり）');
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_/.test(p)), []);
  } finally { await context.close(); }
});

/** 押す位置（要素の中心）。 */
async function centerOf(page, selector) {
  await page.locator(selector).scrollIntoViewIfNeeded();
  const box = await page.locator(selector).boundingBox();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
const inside = (point, box) => box !== null && point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height;

test('26. 「結果を確かめずに手放す…」を同じ位置で二度押ししても、確認を通り抜けない: 確認の「手放す」は押した位置から離れ、出した直後は受け付けない（150ms・350ms。390×664・320×568）。未確定は残り、あとから押せば手放せる', async () => {
  for (const viewport of [null, SMALL]) {
    for (const gap of [150, 350]) {
      const server = await serveFile(ULTRA);
      const { context, page, reqs, problems } = await openApp(server.url, viewport);
      const size = viewport ? '320' : '390';
      try {
        await cutOnce(page);
        await toCard(page);
        await approveButton(page).tap();
        await waitState(page, 'failed-retry');
        const point = await centerOf(page, '#gen-release');
        await page.touchscreen.tap(point.x, point.y);
        await waitState(page, 'release-confirm');
        if (gap === 150) await shot(page, 'R1-release-confirm', viewport);
        const altBox = await page.locator('#gen-alt').boundingBox();
        assert.equal(inside(point, altBox), false, `${size}: 確認の「手放す」は、押した位置（${Math.round(point.x)},${Math.round(point.y)}）の外にある`);
        assert.equal(await page.locator('#gen-alt').getAttribute('aria-disabled'), 'true', '出した直後は押せない形');
        assert.equal(await sheetText(page, '#gen-run'), '手放さない', '主操作は「手放さない」のまま');
        await page.evaluate(() => document.getElementById('gen-alt').click()); // 猶予中に、位置を通さず直接押しても手放さない
        assert.notEqual(await pendingOf(page), null, `${size}: 猶予中の直接の押下では手放さない`);
        assert.equal(await stateOf(page), 'release-confirm', `${size}: 確認の画面のまま`);
        await page.waitForTimeout(gap);
        await page.touchscreen.tap(point.x, point.y); // 同じ位置をもう一度
        await page.waitForTimeout(150);
        assert.notEqual(await pendingOf(page), null, `${size} ${gap}ms: 二度押しでは手放さない（未確定が残る）`);
        assert.equal(await page.evaluate(() => /^(unreceived|failed-retry|release-confirm)$/.test(document.getElementById('gen').dataset.state)), true);
        assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length], [1, 0], '何も送らない');
        await page.waitForTimeout(700);
        // 猶予のあとに「手放す」を明示して押せば、手放せる（猶予で塞がったままにしない）
        if ((await stateOf(page)) !== 'release-confirm') { await page.locator('#gen-release').tap(); await waitState(page, 'release-confirm'); }
        await waitEnabled(page, '#gen-alt');
        await page.locator('#gen-alt').tap();
        await waitState(page, 'mock');
        assert.equal(await pendingOf(page), null);
        assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_/.test(p)), []);
      } finally { await context.close(); }
    }
  }
});

test('27. 「結果を受け取り直す」の二度押し（150・400・800ms）: 照合が「記録なし」を返して「もう一度実行する」に変わっても、続けて押した 2 回目は実行にならない。帳簿は 0 行、実行の要求（POST）は最初の 1 回だけ', async () => {
  for (const [viewport, gaps] of [[null, [150, 400, 800]], [SMALL, [400, 800]]]) {
    for (const gap of gaps) {
      const server = await serveFile(ULTRA);
      const { context, page, reqs, problems } = await openApp(server.url, viewport);
      const size = viewport ? '320' : '390';
      try {
        let dropped = false;
        await page.route('**/api/gen/jobs', async (route) => { // 届けずに切る（サーバーには何も記録されない）
          if (!dropped && route.request().method() === 'POST') { dropped = true; await route.abort('connectionreset'); return; }
          await route.continue();
        });
        await toCard(page);
        await approveButton(page).tap();
        await waitState(page, 'failed-retry');
        assert.equal(await sheetText(page, '#gen-run'), '結果を受け取り直す');
        const point = await centerOf(page, '#gen-run');
        await page.touchscreen.tap(point.x, point.y);
        await page.waitForFunction(() => document.getElementById('gen-run').textContent === 'もう一度実行する');
        if (gap === 400) await shot(page, 'R2-notrun-guard', viewport);
        assert.equal(await page.locator('#gen-run').getAttribute('aria-disabled'), 'true', `${size} ${gap}ms: 変わった直後は押せない形`);
        await page.waitForTimeout(gap);
        await page.touchscreen.tap(point.x, point.y); // 同じ位置をもう一度
        await page.waitForTimeout(400);
        assert.deepEqual(ledger(server), { jobs: 0, sim: 0 }, `${size} ${gap}ms: 帳簿 0 行（費用の説明を読まないまま実行にならない）`);
        assert.equal(jobsOf(reqs).length, 1, '実行の要求（POST）は最初の 1 回だけ');
        assert.equal(lookupsOf(reqs).length, 1, '照合も 1 回');
        assert.equal(await sheetText(page, '#gen-run'), 'もう一度実行する');
        // 猶予が終われば、利用者が押したときだけ実行できる
        await waitEnabled(page);
        await page.locator('#gen-run').tap();
        await waitResult(page);
        assert.deepEqual(ledger(server), { jobs: 1, sim: 1 });
        assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_/.test(p)), []);
      } finally { await context.close(); }
    }
  }
});

test('28. 照合の 1 回目が 500・2 回目が通信断でも「未受信」のまま未確定が残り（未実行にしない）、3 回目で受け取れる。帳簿は 1 行', async () => {
  const server = await serveFile(ULTRA);
  const { context, page, reqs, problems } = await openApp(server.url);
  try {
    await cutOnce(page); // サーバーは実行・記録済みで、POST の応答だけ失う
    let n = 0;
    await page.route('**/api/gen/jobs?*', async (route) => {
      n += 1;
      if (n === 1) { await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: '内部のエラー' } }) }); return; }
      if (n === 2) { await route.abort('connectionreset'); return; }
      await route.continue();
    });
    await toCard(page);
    await approveButton(page).tap();
    await waitState(page, 'failed-retry');
    for (const [round, text] of [[1, /結果を確かめられませんでした。内部のエラー/], [2, /応答を受け取れませんでした。実行されたか（\$0\.40 までの模擬の費用が記録されたか）は、まだ分かりません。/]]) {
      await page.locator('#gen-run').tap();
      await page.waitForFunction(([, re]) => document.getElementById('gen-run').textContent === '結果を受け取り直す' && !document.getElementById('gen-run').hasAttribute('aria-disabled') && new RegExp(re).test(document.getElementById('gen-status').innerText), [round, text.source]);
      assert.equal(lookupsOf(reqs).length, round, `${round} 回目の照合`);
      assert.equal(await page.locator('#gen-status .badge').first().innerText(), '未受信', `${round} 回目: 未実行にしない`);
      assert.notEqual(await pendingOf(page), null, `${round} 回目: 未確定が残る`);
      assert.deepEqual(ledger(server), { jobs: 1, sim: 1 });
    }
    await page.locator('#gen-run').tap();
    await waitResult(page);
    assert.equal(lookupsOf(reqs).length, 3);
    assert.equal(jobsOf(reqs).length, 1, '実行の要求（POST）は 1 回だけ');
    assert.deepEqual(ledger(server), { jobs: 1, sim: 1 }, '帳簿は 1 行');
    assert.equal(await pendingOf(page), null);
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_|50[0-9]/.test(p)), []);
  } finally { await context.close(); }
});

const OTHER_PENDING = { v: 1, prompt: '別の指示<b>x</b>', providerId: 'mock-ultra', key: 'g-0123456789abcdef', quote: { id: `qt_${'A'.repeat(43)}`, providerId: 'mock-ultra', maxUsd: 0.4, label: '自由造形（有料・模擬）' } };

test('29. 別のタブなどで未確定が書かれたあとに、古い入口（費用を確かめる）を押しても、新しい見積もりは取らず、未確定の表示へ戻る', async () => {
  const server = await serveFile(ULTRA);
  const { context, page, reqs, problems } = await openApp(server.url);
  try {
    await openPlan(page);
    await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [PENDING, JSON.stringify({ ...OTHER_PENDING, savedAt: Date.now() })]);
    await ask(page).first().tap(); // 画面はまだ「費用を確かめる」の入口を出している
    await waitState(page, 'unreceived');
    assert.match(await sheetText(page, '#gen-status'), /承認 \d{1,2}:\d{2}/);
    assert.equal(await page.locator('#gen-quote-prompt').innerText(), '承認した指示「別の指示<b>x</b>」', '承認の対象の指示が見える');
    assert.equal(await page.locator('#gen-quote-prompt *').count(), 0, 'textContent で入れる（子要素 0 個・文字がそのまま出る）');
    assert.equal(quotesOf(reqs).length, 0, '新しい見積もりは取らない');
    assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length], [0, 0]);
    assert.notEqual(await pendingOf(page), null);
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_/.test(p)), []);
  } finally { await context.close(); }
});

test('30. 承認のカードを出したあとに、別のタブなどで未確定が書かれたら、承認を押しても実行の要求は送らず、未確定の表示へ戻る（新しい承認を出さない）', async () => {
  const server = await serveFile(ULTRA);
  const { context, page, reqs, problems } = await openApp(server.url);
  try {
    await toCard(page);
    await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [PENDING, JSON.stringify({ ...OTHER_PENDING, savedAt: Date.now() })]);
    await approveButton(page).tap();
    await waitState(page, 'unreceived');
    assert.match(await sheetText(page, '#gen-status'), /承認 \d{1,2}:\d{2}/);
    assert.equal(await page.locator('#gen-quote-prompt').innerText(), '承認した指示「別の指示<b>x</b>」');
    assert.equal(await page.locator('#gen-quote-prompt *').count(), 0, 'textContent で入れる（子要素 0 個・文字がそのまま出る）');
    assert.deepEqual([jobsOf(reqs).length, lookupsOf(reqs).length], [0, 0], '実行の要求は送らない');
    assert.deepEqual(ledger(server), { jobs: 0, sim: 0 });
    assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_/.test(p)), []);
  } finally { await context.close(); }
});

test('31. 未実行と確定した直後 1.2 秒の「もう一度実行する」は、押せない見た目（破線・灰色の文字。#gen-alt の猶予と同じ）。待機中の見た目とは別。320×568 で主操作が画面に収まる', async () => {
  const server = await serve(ULTRA);
  const { context, page, reqs } = await openApp(server.url, SMALL);
  try {
    await page.route('**/api/gen/jobs', (route) => (route.request().method() === 'POST' ? route.abort('connectionreset') : route.continue())); // 要求はサーバーに届かない
    await toCard(page);
    await approveButton(page).tap();
    await waitState(page, 'failed-retry');
    await page.locator('#gen-run').tap(); // 照合 → 記録なし → 未実行と確定（猶予の始まり）
    await page.waitForFunction(() => document.getElementById('gen-run').textContent === 'もう一度実行する');
    const style = (selector) => page.evaluate((sel) => { const s = getComputedStyle(document.querySelector(sel)); return [s.borderTopStyle, s.color]; }, selector);
    assert.equal(await page.locator('#gen-run').getAttribute('aria-disabled'), 'true', '出した直後は押せない');
    assert.equal(await page.locator('#gen-run').getAttribute('data-guard'), '', '猶予の印');
    const guarded = await style('#gen-run');
    assert.equal(guarded[0], 'dashed', '破線');
    assert.ok(await runBottom(page) <= SMALL.height, `未実行 320×568: #gen-run の下端 ${await runBottom(page)}px が画面に収まる`);
    await page.evaluate(() => { document.getElementById('gen-alt').setAttribute('aria-disabled', 'true'); });
    assert.deepEqual(guarded, await style('#gen-alt'), '#gen-alt の猶予と同じ（破線・文字色）');
    await waitEnabled(page);
    assert.equal(await page.locator('#gen-run').getAttribute('data-guard'), null);
    assert.notEqual((await style('#gen-run'))[0], 'dashed', '猶予が終われば、塗りの主操作に戻る');
    assert.equal(jobsOf(reqs).length, 1, '自動では送らない');
  } finally { await context.close(); }
});

test('32. 提案の取得が終わる前に「結果を受け取り直す」を押し、照合が記録なし（no_job）・通信断のどちらでも、「提案に戻る」で提案が出て無料の生成の主操作が押せる。提案は 1 回だけ取り直す（読むだけ。費用の出る要求は送らない）', async () => {
  for (const [label, cut] of [['no_job', false], ['通信断', true]]) {
    const server = await serveFile(ULTRA);
    const { context, page, reqs, problems } = await openApp(server.url);
    try {
      await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [PENDING, JSON.stringify({ ...OTHER_PENDING, prompt: PROMPT, savedAt: Date.now() })]);
      let planCalls = 0;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      await page.route('**/api/gen/plan', async (route) => {
        planCalls += 1;
        if (planCalls === 1) { await gate; await route.continue().catch(() => {}); return; } // 最初の取得は、照合が終わるまで届かない
        await route.continue();
      });
      if (cut) await page.route('**/api/gen/jobs?*', (route) => route.abort('connectionreset'));
      await page.fill('#prompt', PROMPT);
      await page.locator('#open-menu').tap();
      await page.locator('#menu-gen').tap();
      await waitState(page, 'unreceived'); // 提案はまだ届いていない
      await page.locator('#gen-run').tap(); // 結果を受け取り直す（提案の取得を捨てる）
      await page.waitForFunction(() => document.getElementById('gen').dataset.state !== 'unreceived' && document.getElementById('gen-alt').textContent === '提案に戻る');
      assert.equal(lookupsOf(reqs).length, 1, `${label}: 照合は 1 回`);
      await page.locator('#gen-alt').tap(); // 提案に戻る
      await waitState(page, 'mock'); // 読み込み中のまま止まらない
      assert.equal(await sheetText(page, '#gen-run'), '模擬の形を表示', `${label}: 無料の生成の主操作`);
      assert.equal(await page.locator('#gen-run').getAttribute('aria-disabled'), null, `${label}: 押せる`);
      release();
      await page.waitForTimeout(300);
      assert.equal(await stateOf(page), 'mock', `${label}: 遅れて届いた古い応答で画面は変わらない`);
      assert.equal(only(reqs, '/api/gen/plan').length, 2, `${label}: 提案の要求は最初の 1 回と取り直しの 1 回だけ`);
      assert.deepEqual([quotesOf(reqs).length, jobsOf(reqs).length], [0, 0], `${label}: 費用の出る要求は送らない`);
      assert.deepEqual(ledger(server), { jobs: 0, sim: 0 });
      if (cut) assert.notEqual(await pendingOf(page), null, `${label}: 結果が分からないので未確定は残る`);
      else assert.equal(await pendingOf(page), null, `${label}: 未実行と確定したので覚えは消える`);
      assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_/.test(p)), []);
    } finally { await context.close(); }
  }
});

test('33. 提案の取得が終わる前に未確定のシートを開き、照合を押さずに「提案に戻る」を押しても、読み込み中のまま止まらず提案が出る（取得は中断しない・要求は 1 回）。同じ状態から「結果を確かめずに手放す…」→ 猶予後に「手放す」でも提案が出る', async () => {
  for (const via of ['back', 'release']) {
    const server = await serveFile(ULTRA);
    const { context, page, reqs, problems } = await openApp(server.url);
    try {
      await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [PENDING, JSON.stringify({ ...OTHER_PENDING, prompt: PROMPT, savedAt: Date.now() })]);
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      await page.route('**/api/gen/plan', async (route) => { await gate; await route.continue().catch(() => {}); }); // 提案は、戻る操作のあとに届く
      await page.fill('#prompt', PROMPT);
      await page.locator('#open-menu').tap();
      await page.locator('#menu-gen').tap();
      await waitState(page, 'unreceived'); // 提案はまだ届いていない。照合は押さない
      if (via === 'back') {
        await page.locator('#gen-alt').tap(); // 提案に戻る
      } else {
        await page.locator('#gen-release').tap(); // 結果を確かめずに手放す…
        await waitState(page, 'release-confirm');
        await waitEnabled(page, '#gen-alt'); // 猶予のあと
        await page.locator('#gen-alt').tap(); // 手放す
      }
      release();
      await waitState(page, 'mock'); // 読み込み中のまま止まらない
      assert.equal(await sheetText(page, '#gen-run'), '模擬の形を表示', `${via}: 無料の生成の主操作`);
      assert.equal(await page.locator('#gen-run').getAttribute('aria-disabled'), null, `${via}: 押せる`);
      assert.equal(only(reqs, '/api/gen/plan').length, 1, `${via}: 提案の要求は 1 回だけ`);
      assert.deepEqual([quotesOf(reqs).length, jobsOf(reqs).length, lookupsOf(reqs).length], [0, 0, 0], `${via}: 費用の出る要求・照合は送らない`);
      assert.deepEqual(ledger(server), { jobs: 0, sim: 0 });
      if (via === 'back') assert.notEqual(await pendingOf(page), null, '未確定は残る');
      else assert.equal(await pendingOf(page), null, '手放したので覚えは消える');
      assert.deepEqual(problems.filter((p) => !/Failed to load resource|ERR_/.test(p)), []);
    } finally { await context.close(); }
  }
});
