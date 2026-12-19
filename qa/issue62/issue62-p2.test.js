// Issue #62 の P2 3 件を「修正後に通るべき回帰試験」として書き起こしたもの（QA 用）。
// 置き場所は qa/。e2e/*.test.js と test/*.test.js の glob に入らないので、npm test / npm run e2e / test/e2e-groups.test.js には影響しない。
// 実行: node --disable-warning=ExperimentalWarning --test --test-reporter=spec qa/issue62/issue62-p2.test.js
//
// 本体の件は、現行 main では失敗する（再現済み）。そのため { todo } を付けてある。修正を入れる PR で todo を外すこと。
// 対照の件（todo なし）は現行でも通る。試験の仕掛け（応答だけ落とす・順序の関門）が正しく働いていることの証明で、
// 本体の失敗が「仕掛けの失敗」ではなく「製品の挙動」であることを示す。
//
// 鍵・実 API・外部通信なし。サーバーは一時ポート・メモリ上の DB。Chromium（iPhone 14 相当）による模擬で、実機 Safari・実ネットワークの確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer } from '../../server/index.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const todo = (n, what) => ({ todo: `Issue #62 P2-${n}: ${what}（修正後に todo を外す）` });

// ---------------------------------------------------------------- 判定（文言の完全一致は避け、言い切りの否定文を含むかどうかで見る）
/** 「保存できませんでした」「失敗」など、結果が分かっているかのように失敗を言い切る文。 */
const SAVE_FAIL_ASSERTION = /保存(でき|され)(ませんでした|ていません|なかった)|保存に失敗|失敗しました|できませんでした/;
/** 「適用されていませんでした」「反映していません」など、未適用を言い切る文。 */
const NOT_APPLIED_ASSERTION = /適用(され)?て(い)?(ません|いなかった)|適用されていませんでした|反映(され)?て(い)?ません/;
/** 「設計が変わった」という理由で返答を捨てた文。 */
const DESIGN_CHANGED_REASON = /設計が変わった/;

test('判定の確認（対照）: 言い切りの文を拾い、言い切らない文・成功の文は拾わない（判定が常に失敗・常に成功ではない）', () => {
  assert.match('サーバーに接続できないため、保存できませんでした。', SAVE_FAIL_ASSERTION);
  assert.match('保存に失敗しました。', SAVE_FAIL_ASSERTION);
  assert.doesNotMatch('保存の結果を確認できませんでした。サーバーに書かれている場合があります。', /保存(でき|され)(ませんでした|ていません|なかった)|保存に失敗|失敗しました/);
  assert.doesNotMatch('「作品」を v1 として保存しました。', SAVE_FAIL_ASSERTION);
  assert.match('大きさは適用されていませんでした。もう一度試せます。', NOT_APPLIED_ASSERTION);
  assert.doesNotMatch('大きさが適用されたか確認できませんでした。', NOT_APPLIED_ASSERTION);
  assert.doesNotMatch('大きさは適用されていました。', NOT_APPLIED_ASSERTION);
  assert.match('返答を待つ間に作品または設計が変わったため、この返答は適用していません。', DESIGN_CHANGED_REASON);
  assert.doesNotMatch('高さ 190mm → 120mm に変更しました。', DESIGN_CHANGED_REASON);
});

// ---------------------------------------------------------------- 共通の補助
async function openApp() {
  const context = await browser.newContext({ ...iphone });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { context, page, problems };
}
const serverWorks = async () => (await (await fetch(`${server.url}/api/works`)).json()).works;
async function rename(page, name) {
  await page.locator('#work-name').tap();
  await page.locator('#rename-input').fill(name);
  await page.locator('#rename-form button[type=submit]').tap();
  await page.waitForFunction((n) => document.getElementById('work-name').innerText.includes(n), name);
}
const notSaving = (page) => page.waitForFunction(() => !document.getElementById('save').textContent.includes('保存中'));

// ================================================================ P2-1: 保存の応答だけ落ちる → 保存し直しで二重にならない
// 模擬: page.route で、保存（POST）の要求を本物のサーバーへ送ってから（= サーバーには書かれる）、応答だけを abort / 500 / 502 に差し替える。
const RE_SAVE = /\/api\/works(\/[0-9a-f-]{36}\/versions)?$/;
const FAULTS = {
  abort: (route) => route.abort(),
  http500: (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: '内部エラー' } }) }),
  http502: (route) => route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad Gateway' }),
};

/**
 * 1 回目の保存の応答だけが落ちる。そのあと保存し直す（保存ボタンが残っていれば押す）。
 * phase=new: 新規保存。phase=version: v1 を保存済みの作品を編集（名前を変更）して v2 を保存。
 * 返す値は観測だけ（判定は呼び出し側）。前提（サーバーには 1 回目で書かれている）はここで確かめる。
 */
async function saveWithLostResponse(fault, phase) {
  const { page, context, problems } = await openApp();
  try {
    const base = `P62-1-${fault}-${phase}-${Date.now().toString(36)}`;
    let name = base;
    await rename(page, name);
    if (phase === 'version') {
      await page.locator('#open-output').tap();
      await page.locator('#save').tap();
      await page.waitForFunction(() => /保存しました/.test(document.getElementById('output-status').innerText));
      await page.locator('#close-output').tap();
      name = `${base}b`;
      await rename(page, name); // 編集 → 次の保存は v2
    }
    let first = true;
    await page.route(RE_SAVE, async (route) => {
      if (route.request().method() !== 'POST' || !first) return route.continue();
      first = false;
      await route.fetch(); // サーバーでは保存済み
      await FAULTS[fault](route);
    });
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await notSaving(page);
    const statusAfterFirst = await page.locator('#output-status').innerText();
    const mine = async () => (await serverWorks()).filter((w) => w.name === name);
    const afterFirst = await mine();
    // 前提（模擬の仕掛け）: 応答を落としても、サーバーには 1 回目の保存が書かれている
    assert.equal(first, false, '1 回目の保存の POST が模擬に掛かった');
    assert.equal(afterFirst.length, 1, `前提: 1 回目の保存はサーバーに書かれている（${phase}）`);
    assert.equal(afterFirst[0].versionCount, phase === 'version' ? 2 : 1, '前提: 1 回目の版数');
    // 保存し直し（保存ボタンが見えて押せるときだけ）
    const saveVisible = (await page.locator('#save').isVisible()) && (await page.locator('#save').isEnabled());
    if (saveVisible) {
      await page.locator('#save').tap();
      await notSaving(page);
    }
    const statusAfterSecond = await page.locator('#output-status').innerText();
    const afterSecond = await mine();
    return { statusAfterFirst, statusAfterSecond, saveVisible, afterFirst, afterSecond, phase, problems };
  } finally {
    await context.close();
  }
}

for (const phase of ['new', 'version']) {
  for (const fault of Object.keys(FAULTS)) {
    test(`P2-1 保存の応答だけ落ちる（${fault} / ${phase === 'new' ? '新規保存' : '版の保存'}）: 保存し直しても二重にならず、1 回目の画面の文は失敗を言い切らない`, todo(1, '保存の応答が落ちたあとの保存し直しで同名の作品・版が増える'), async () => {
      const r = await saveWithLostResponse(fault, phase);
      assert.deepEqual(r.problems, []);
      // 2 つの期待を両方とも評価してから、まとめて判定する（片方が先に失敗して、もう片方の状態が見えなくならないように）
      const failures = [];
      // 1 回目: 結果不明のはずなのに「保存できませんでした」と言い切らない（書かれているので、言い切りは事実に反する）
      if (SAVE_FAIL_ASSERTION.test(r.statusAfterFirst)) failures.push(`1 回目の画面の文が失敗を言い切っている: ${JSON.stringify(r.statusAfterFirst)}`);
      // 保存し直したあと: サーバーの件数・版数は 1 回分のまま
      const expectedVersions = phase === 'new' ? 1 : 2; // 版の保存は v1 + 1 回分
      if (r.afterSecond.length !== 1) failures.push(`同名の作品がサーバーに ${r.afterSecond.length} 件ある（期待 1 件）`);
      else if (r.afterSecond[0].versionCount !== expectedVersions) failures.push(`版が ${r.afterSecond[0].versionCount} になった（期待 ${expectedVersions}）`);
      assert.deepEqual(failures, []);
    });
  }
}

test('P2-1 対照: 応答だけ落ちる模擬は、サーバーに書かれた状態を作れる（新規 / abort と版 / 502。件数の前提を確かめる）', async () => {
  const a = await saveWithLostResponse('abort', 'new');
  assert.equal(a.afterFirst.length, 1);
  const b = await saveWithLostResponse('http502', 'version');
  assert.equal(b.afterFirst[0].versionCount, 2);
});

test('P2-1 対照: 応答が落ちない通常の保存は、新規で 1 件・版の保存で 1 版だけ増える（比べる基準）', async () => {
  const { page, context } = await openApp();
  try {
    const name = `P62-1-ok-${Date.now().toString(36)}`;
    await rename(page, name);
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.waitForFunction(() => /保存しました/.test(document.getElementById('output-status').innerText));
    const status = await page.locator('#output-status').innerText();
    assert.doesNotMatch(status, SAVE_FAIL_ASSERTION);
    const rows = (await serverWorks()).filter((w) => w.name === name);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].versionCount, 1);
  } finally {
    await context.close();
  }
});

// ================================================================ P2-2: 加工の PUT が画面では失敗に見え、遅れてサーバーに書かれる
// 模擬: 1 回目の PUT .../operations を abort する（サーバーには届かない）。画面は確認の読み直し（GET）で「未適用」と判断する。
// そのあと、abort した要求と同じ本文の PUT を Node から送る（= 中継やネットワークが遅れて同じ要求を届けた状態の模擬。実ネットワークの再現ではない）。
const say = async (page, text) => {
  const n = await page.locator('.msg.assistant').count();
  await page.fill('#prompt', text);
  await page.click('#send');
  await page.waitForFunction((c) => document.querySelectorAll('.msg.assistant').length > c && !window.__form.state().busy, n);
};
async function enterOps(page) {
  await say(page, '猫の置物を作って');
  await page.locator('#note-action').tap();
  await page.waitForSelector('#gen[data-state=mock]');
  await page.locator('#gen-run').tap();
  await page.waitForSelector('#app[data-gen=result]');
  await page.locator('#gen-ops').tap();
  await page.waitForSelector('#mesh-ops[data-state=ready]');
}
const assetIdOf = (paths) => /\/api\/gen\/assets\/([0-9a-f-]{36})\//.exec(paths.find((u) => u.includes('/preview')))[1];
const addScale = async (page, to) => {
  await page.locator('#ops-kind').selectOption('scale');
  await page.locator('#ops-axis').selectOption('longest');
  await page.locator('#ops-to').fill(String(to));
  await page.locator('#ops-add-scale').tap();
};
async function opsSnapshot(page, id) {
  const asset = (await (await fetch(`${server.url}/api/gen/assets/${id}`)).json()).asset;
  return {
    status: await page.locator('#ops-status').innerText(),
    uiList: await page.locator('#ops-list li b').allInnerTexts(),
    serverOps: asset.asset.operations,
    state: await page.locator('#mesh-ops').getAttribute('data-state'),
  };
}
/** 画面の「いまの加工」の一覧と、サーバーの加工の件数が同じ（= 画面が実体と一致している）。 */
const uiMatchesServer = (s) => s.uiList.length === s.serverOps.length;

async function lateWriteScenario({ dropMode }) {
  const { page, context, problems } = await openApp();
  try {
    const paths = [];
    page.on('request', (r) => paths.push(new URL(r.url()).pathname));
    await enterOps(page);
    const id = assetIdOf(paths);
    let captured = null;
    let hit;
    const hitP = new Promise((resolve) => { hit = resolve; });
    await page.route('**/api/gen/assets/*/operations', async (route) => {
      if (captured) return route.continue();
      captured = { url: route.request().url(), body: route.request().postData() };
      if (dropMode === 'after-write') await route.fetch(); // サーバーには書かれ、応答だけ落ちる
      await route.abort(dropMode === 'after-write' ? 'connectionreset' : 'timedout');
      hit();
    });
    await addScale(page, 100);
    await hitP;
    // 確認の読み直しが終わって、画面が操作できる状態に戻るまで（文言には頼らない）
    await page.waitForFunction(() => document.getElementById('mesh-ops')?.dataset.state === 'ready' && (document.getElementById('ops-result')?.innerText ?? '').trim() !== '', null, { timeout: 8000 });
    await sleep(300);
    const beforeLate = await opsSnapshot(page, id);
    let lateHttp = null;
    if (dropMode === 'before-write') {
      lateHttp = (await fetch(captured.url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: captured.body })).status; // 遅れて届く（模擬）
    }
    // 画面が実体と一致する、または未適用を言い切らない文になる、のどちらかが一定時間内に成り立つか（画面操作はしない）
    let after;
    const until = Date.now() + 4000;
    do {
      await sleep(250);
      after = await opsSnapshot(page, id);
    } while (Date.now() < until && NOT_APPLIED_ASSERTION.test(after.status) && !uiMatchesServer(after));
    return { beforeLate, after, lateHttp, problems };
  } finally {
    await context.close();
  }
}

test('P2-2 加工の PUT が画面では失敗に見え、遅れてサーバーに書かれる: 画面が「適用されていませんでした」と言い切ったままにならない', todo(2, '遅れて書かれたあとも画面が「適用されていませんでした」のまま（サーバーには加工が 1 件ある）'), async () => {
  const r = await lateWriteScenario({ dropMode: 'before-write' });
  assert.deepEqual(r.problems, []);
  // 前提（模擬の仕掛け）: 遅れた PUT は受理され、サーバーに加工が 1 件ある
  assert.equal(r.lateHttp, 200);
  assert.equal(r.after.serverOps.length, 1);
  // 期待: 言い切らない文になっている、または画面の一覧が実体（サーバー）と一致している
  const assertive = NOT_APPLIED_ASSERTION.test(r.after.status);
  assert.ok(!assertive || uiMatchesServer(r.after), `画面の文: ${JSON.stringify(r.after.status)} / 画面の一覧 ${r.after.uiList.length} 件 / サーバーの加工 ${r.after.serverOps.length} 件`);
});

test('P2-2 対照: 書かれたあと応答だけ落ちる場合は、読み直しで実体と一致する（現行でも通る。確認の仕組みと模擬の仕掛けの証明）', async () => {
  const r = await lateWriteScenario({ dropMode: 'after-write' });
  assert.deepEqual(r.problems, []);
  assert.equal(r.after.serverOps.length, 1);
  assert.equal(r.after.uiList.length, 1);
  assert.equal(r.after.state, 'ready');
});

test('P2-2 対照: 遅れて書かれる前（まだサーバーに無い）の時点では、画面が未適用と言っても実体と一致している（言い切りが誤りになるのは遅れて書かれたあとだけ）', async () => {
  const r = await lateWriteScenario({ dropMode: 'before-write' });
  assert.equal(r.beforeLate.serverOps.length, 0);
  assert.equal(r.beforeLate.uiList.length, 0);
});

// ================================================================ P2-3: 自動の名前の作品で、保存の応答が先・AI の返答が後
// 模擬: /api/generate の応答と、保存（POST）の応答を、それぞれ page.route の関門で止め、順序を固定する。固定の待ちには頼らない。
async function orderScenario(order, { autoNamed }) {
  const { page, context, problems } = await openApp();
  try {
    if (!autoNamed) await rename(page, `P62-3-${Date.now().toString(36)}`);
    const before = await page.evaluate(() => window.__form.state().spec.params.height);
    let relAi;
    const gAi = new Promise((resolve) => { relAi = resolve; });
    await page.route('**/api/generate', async (route) => { await gAi; await route.continue(); });
    let relSave;
    let savedReached;
    const gSave = new Promise((resolve) => { relSave = resolve; });
    const reached = new Promise((resolve) => { savedReached = resolve; });
    await page.route(RE_SAVE, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      savedReached();
      await gSave;
      await route.fulfill({ response });
    });
    await page.fill('#prompt', '高さを 120mm にして');
    await page.click('#send');
    await page.waitForFunction(() => window.__form.state().busy === true);
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await reached; // サーバーでは保存済み。応答は関門で止まっている
    await page.locator('#close-output').tap();
    const settledMsgs = () => page.waitForFunction(() => !window.__form.state().busy && document.querySelectorAll('.msg').length >= 2);
    if (order === 'save-first') {
      relSave();
      await page.waitForFunction(() => !!window.__form.state().workId, null, { timeout: 8000 }); // 保存の応答が先に画面へ届く
      relAi();
      await settledMsgs();
    } else {
      relAi();
      await settledMsgs();
      relSave();
      await page.waitForFunction(() => !!window.__form.state().workId, null, { timeout: 8000 });
    }
    await sleep(300); // 保存の応答の後始末（描き直し）が終わるのを少し待つ
    const after = await page.evaluate(() => { const s = window.__form.state(); return { height: s.spec.params?.height, name: s.spec.name, dirty: s.dirty, workId: !!s.workId }; });
    const msgs = (await page.locator('.msg').allInnerTexts()).map((t) => t.replace(/\n/g, ' / '));
    return { order, autoNamed, before, after, msgs, problems };
  } finally {
    await context.close();
  }
}
/** AI の返答が適用された（高さ 120）か、捨てられても「設計が変わった」と事実に反する理由を言っていない。 */
function replyJudgement(r) {
  const applied = r.after.height === 120;
  const claimsDesignChanged = r.msgs.some((m) => DESIGN_CHANGED_REASON.test(m));
  return { applied, claimsDesignChanged, ok: applied || !claimsDesignChanged };
}

test('P2-3 自動の名前の作品で、保存の応答が先・AI の返答が後: 返答が適用される（高さ 120）か、「設計が変わった」と事実と違う理由で捨てられない', todo(3, '自動の名前が保存で置き換わるだけで、AI の返答が「設計が変わった」として捨てられる'), async () => {
  const r = await orderScenario('save-first', { autoNamed: true });
  assert.deepEqual(r.problems, []);
  assert.equal(r.before, 190, '前提: 初期の高さ');
  assert.equal(r.after.workId, true, '前提: 保存の応答は画面に届いている');
  const j = replyJudgement(r);
  assert.ok(j.ok, `高さ ${r.after.height}（期待 120）/ 画面の文: ${JSON.stringify(r.msgs.at(-1))}`);
});

test('P2-3 対照: 名前つきの作品で、保存の応答が先・AI の返答が後 → 返答が適用される（現行でも通る）', async () => {
  const r = await orderScenario('save-first', { autoNamed: false });
  assert.deepEqual(r.problems, []);
  assert.equal(r.after.workId, true);
  assert.equal(r.after.height, 120);
  assert.equal(replyJudgement(r).claimsDesignChanged, false);
});

test('P2-3 対照: 自動の名前の作品でも、AI の返答が先・保存の応答が後 → 返答が適用される（現行でも通る）', async () => {
  const r = await orderScenario('ai-first', { autoNamed: true });
  assert.deepEqual(r.problems, []);
  assert.equal(r.after.workId, true);
  assert.equal(r.after.height, 120);
  assert.equal(replyJudgement(r).claimsDesignChanged, false);
});
