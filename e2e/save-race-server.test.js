// 「保存」の応答を待つ間に画面が変わったとき、(1) サーバーに残る状態、(2) 応答が HTTP 500 のときの画面、の検証（Issue #62 の補い。画面側の本体は e2e/save-race.test.js）。
//  s. 応答が届いたあと、サーバーの作品の中身・件数が期待どおり（待つ間に開いた別の作品は書き換わらない。保存済みの作品が重複・混入しない）。
//     さらに、あとから保存したとき、版が正しい作品に積まれる（応答の id が、いまの作品に結び付いていない）ことで確かめる。
//  h. 応答が 500 のとき（サーバーでは保存されていない）。待つ間の編集・別の作品の画面が壊れず、エラーは保存しようとした作品にだけ出る。
// 順序は page.route の関門で決める（固定の待ちには頼らない）。鍵・外部通信・自宅サーバーなし。iPhone 相当の Chromium による模擬で、実機 Safari の確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';
import { defaultSpec } from '../shared/spec.js';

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

const formState = (page) => page.evaluate(() => window.__form.state());
// 比べる対象は、作品・設計・保存の扱い・履歴だけ（品質の判定などは非同期に後から埋まるので除く）
const core = ({ workId, spec, dirty, versions, undoCount, redoCount }) => ({ workId, spec, dirty, versions, undoCount, redoCount });
const frames = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const settled = async (page) => { await page.waitForLoadState('networkidle'); await frames(page); };
const toastText = (page) => page.locator('#toast').textContent();
const waitToast = (page, pattern) => page.waitForFunction((source) => new RegExp(source).test(document.getElementById('toast').textContent), pattern.source, { timeout: 5000 });
const waitStatus = (page, pattern) => page.waitForFunction((source) => new RegExp(source).test(document.getElementById('output-status').textContent), pattern.source, { timeout: 5000 });
// 500 の応答でブラウザが出す「Failed to load resource」だけは、想定内の出力
// 500 と、自分の id での読み直し（GET /api/works/<id>）の 404 だけを想定内にする（ほかの資源の 404 は見逃さない）
const unexpected = (problems) => problems.filter((p) => !/Failed to load resource.*status of 500/.test(p) && !/Failed to load resource.*status of 404.*\/api\/works\/[0-9a-f-]{36}$/.test(p));

async function createWork(name, height) {
  const spec = { ...defaultSpec(), name, params: { ...defaultSpec().params, height } };
  const res = await fetch(`${server.url}/api/works`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ spec, source: 'manual', prompt: null, reply: null }) });
  const body = await res.json();
  assert.ok(body.work?.id, JSON.stringify(body).slice(0, 200));
  return body.work.id;
}
const serverWork = async (id) => (await (await fetch(`${server.url}/api/works/${id}`)).json()).work;

/** サーバーにある全作品の中身（版を含む）を、id ごとの文字列にして取る。 */
async function snapshot() {
  const { works } = await (await fetch(`${server.url}/api/works`)).json();
  const map = new Map();
  for (const { id } of works) map.set(id, JSON.stringify(await serverWork(id)));
  return map;
}
/** 2 つの snapshot の違い: 増えた作品・中身が変わった作品・消えた作品の id。 */
function diff(from, to) {
  return {
    added: [...to.keys()].filter((id) => !from.has(id)),
    changed: [...to.keys()].filter((id) => from.has(id) && from.get(id) !== to.get(id)),
    removed: [...from.keys()].filter((id) => !to.has(id)),
  };
}

async function openApp() {
  const context = await browser.newContext({ ...iphone });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()} ${message.location().url ?? ''}`); });
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { context, page, problems };
}

const SAVE_URL = /\/api\/works(\/[0-9a-f-]{36}\/versions)?$/;
/** 保存（POST）の応答を 1 回だけ止める。要求は実際にサーバーへ送り、本物の応答を、release() のあとで画面へ渡す。 */
async function holdSave(page) {
  let release;
  let reached;
  const gate = new Promise((resolve) => { release = resolve; });
  const held = new Promise((resolve) => { reached = resolve; });
  let taken = false;
  await page.route(SAVE_URL, async (route) => {
    if (route.request().method() !== 'POST' || taken) return route.continue();
    taken = true;
    const response = await route.fetch();
    reached();
    await gate;
    await route.fulfill({ response });
  });
  return { release, held };
}
/** 保存（POST）を 1 回だけ止め、release() のあとで HTTP 500（サーバー内部のエラー）を返す。要求はサーバーへ送らない（保存されない）。2 回目からは通す。 */
async function holdSave500(page) {
  let release;
  let reached;
  const gate = new Promise((resolve) => { release = resolve; });
  const held = new Promise((resolve) => { reached = resolve; });
  let taken = false;
  await page.route(SAVE_URL, async (route) => {
    if (route.request().method() !== 'POST' || taken) return route.continue();
    taken = true;
    reached();
    await gate;
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: 'サーバー内部でエラーが発生しました。' } }) });
  });
  return { release, held };
}
/** 返答を止めた AI への送信（応答はあとで release）。 */
async function holdAi(page, prompt) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/generate', async (route) => { await gate; await route.continue(); });
  await page.fill('#prompt', prompt);
  await page.click('#send');
  await page.waitForFunction(() => window.__form.state().busy === true);
  return release;
}

async function rename(page, name) {
  // 前の知らせ（toast）が作品名に重なっている間は押せない。消えるのを待つと 1 件あたり数秒かかるので、判定の済んだ知らせは隠してから押す
  await page.evaluate(() => { document.getElementById('toast').hidden = true; });
  await page.locator('#work-name').tap();
  await page.locator('#rename-input').fill(name);
  await page.locator('#rename-form button[type=submit]').tap();
  await page.waitForFunction((n) => document.getElementById('work-name').innerText.includes(n), name);
}
/** 保存の応答待ちを作る: シートで保存を押し、要求が届いたあと、シートを閉じる。release を返す。 */
async function startSave(page, hold) {
  await page.locator('#open-output').tap();
  await page.locator('#save').tap();
  await hold.held;
  await page.locator('#close-output').tap();
  return hold.release;
}
const openList = async (page) => {
  await page.locator('#open-collection').tap();
  await page.waitForFunction(() => document.querySelectorAll('#work-list .work button.open').length >= 1);
  await settled(page);
};
const openFromList = async (page, name, { confirm = false } = {}) => {
  await openList(page);
  await page.locator('#work-list .work button.open', { hasText: name }).tap();
  if (confirm) { await page.waitForSelector('#confirm[open]'); await page.locator('#confirm-ok').tap(); }
  await page.waitForFunction((n) => document.getElementById('work-name').innerText.includes(n) && !document.getElementById('collection').open, name);
};
async function startNewWork(page, markerName) {
  await page.locator('#open-collection').tap();
  await page.evaluate(() => document.getElementById('new-work').click());
  await page.waitForSelector('#confirm[open]');
  await page.locator('#confirm-ok').tap();
  await page.waitForFunction((n) => !document.getElementById('work-name').innerText.includes(n), markerName);
}
const saveFromSheet = async (page) => { await page.locator('#open-output').tap(); await page.locator('#save').tap(); };

// ---------------------------------------------------------------- s. 応答のあとのサーバーの状態

test('s1. 新規保存の応答を待つ間に名前を編集。サーバーには保存した版だけが 1 件（重複なし）。保存し直すと同じ作品に v2 が積まれ、v1 は変わらない', async () => {
  const { context, page, problems } = await openApp();
  try {
    await rename(page, 'S1 Saved');
    const base = await snapshot();
    const release = await startSave(page, await holdSave(page));
    await rename(page, 'S1 Edited');
    release();
    await page.waitForFunction(() => window.__form.state().workId !== null);
    await settled(page);
    const mid = diff(base, await snapshot());
    assert.equal(mid.added.length, 1, '増えた作品は 1 件だけ');
    assert.deepEqual([mid.changed, mid.removed], [[], []]);
    const work = await serverWork(mid.added[0]);
    assert.equal(work.versions.length, 1);
    assert.equal(work.versions[0].spec.name, 'S1 Saved', 'サーバーには保存した内容。待つ間の編集は入らない');
    // 保存し直す: 同じ作品の v2 になり、新しい作品は増えない
    const afterRelease = await snapshot();
    await saveFromSheet(page);
    await page.waitForFunction(() => window.__form.state().versions === 2 && !window.__form.state().dirty);
    const last = diff(afterRelease, await snapshot());
    assert.deepEqual([last.added, last.changed, last.removed], [[], mid.added, []]);
    const saved = await serverWork(mid.added[0]);
    assert.deepEqual(saved.versions.map((v) => [v.seq, v.spec.name]), [[2, 'S1 Edited'], [1, 'S1 Saved']]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('s2. 新規保存の応答を待つ間に作品 D を開く。サーバーでは D は変わらず、保存した作品が 1 件増える。D を編集して保存すると、版は D に積まれ、保存した作品には積まれない', async () => {
  const idD = await createWork('S2 作品 D', 120);
  const { context, page, problems } = await openApp();
  try {
    await rename(page, 'S2 Saved');
    const base = await snapshot();
    const release = await startSave(page, await holdSave(page));
    await openFromList(page, 'S2 作品 D', { confirm: true });
    release();
    await waitToast(page, /として保存しました/);
    await settled(page);
    const mid = diff(base, await snapshot());
    assert.equal(mid.added.length, 1);
    assert.deepEqual([mid.changed, mid.removed], [[], []], 'D（後から開いた作品）は書き換わらない');
    const idNew = mid.added[0];
    assert.equal((await serverWork(idNew)).versions.length, 1);
    assert.equal((await serverWork(idNew)).versions[0].spec.name, 'S2 Saved');
    assert.equal((await serverWork(idD)).versions.length, 1);
    // 応答のあとの画面で D を編集して保存する: 変わるのは D だけ
    const afterRelease = await snapshot();
    await rename(page, 'S2 D edited');
    await saveFromSheet(page);
    await page.waitForFunction(() => window.__form.state().versions === 2 && !window.__form.state().dirty);
    assert.equal((await formState(page)).workId, idD);
    const last = diff(afterRelease, await snapshot());
    assert.deepEqual([last.added, last.changed, last.removed], [[], [idD], []]);
    const d = await serverWork(idD);
    assert.deepEqual(d.versions.map((v) => [v.seq, v.spec.name]), [[2, 'S2 D edited'], [1, 'S2 作品 D']]);
    assert.equal((await serverWork(idNew)).versions.length, 1, '保存した作品には、D の版は積まれない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('s3. 版の追加の応答を待つ間に、別の作品 E を開く。サーバーでは D に v2 が 1 つ積まれ、E は変わらない。E を編集して保存すると E に積まれ、D は v2 のまま', async () => {
  const idD = await createWork('S3 作品 D', 121);
  const idE = await createWork('S3 作品 E', 141);
  const { context, page, problems } = await openApp();
  try {
    await openFromList(page, 'S3 作品 D');
    await rename(page, 'S3 D saved');
    const base = await snapshot();
    const release = await startSave(page, await holdSave(page));
    await openFromList(page, 'S3 作品 E', { confirm: true });
    release();
    await waitToast(page, /として保存しました/);
    await settled(page);
    const mid = diff(base, await snapshot());
    assert.deepEqual([mid.added, mid.changed, mid.removed], [[], [idD], []], '変わったのは D だけ。E は書き換わらない');
    assert.deepEqual((await serverWork(idD)).versions.map((v) => [v.seq, v.spec.name]), [[2, 'S3 D saved'], [1, 'S3 作品 D']]);
    assert.equal((await serverWork(idE)).versions.length, 1);
    assert.equal((await serverWork(idE)).versions[0].spec.params.height, 141);
    // E を編集して保存する
    await rename(page, 'S3 E edited');
    await saveFromSheet(page);
    await page.waitForFunction(() => window.__form.state().versions === 2 && !window.__form.state().dirty);
    assert.equal((await formState(page)).workId, idE);
    assert.deepEqual((await serverWork(idE)).versions.map((v) => [v.seq, v.spec.name]), [[2, 'S3 E edited'], [1, 'S3 作品 E']]);
    assert.equal((await serverWork(idD)).versions.length, 2, 'D は v2 のまま');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('s4. 新規保存の応答を待つ間に「新しい作品」を始める。サーバーには保存した作品が 1 件だけ。新しい作品を保存すると、別の作品として増える', async () => {
  const { context, page, problems } = await openApp();
  try {
    await rename(page, 'S4 Saved');
    const base = await snapshot();
    const release = await startSave(page, await holdSave(page));
    await startNewWork(page, 'S4 Saved');
    release();
    await waitToast(page, /として保存しました/);
    await settled(page);
    const mid = diff(base, await snapshot());
    assert.equal(mid.added.length, 1);
    assert.deepEqual([mid.changed, mid.removed], [[], []]);
    const first = mid.added[0];
    assert.equal((await serverWork(first)).versions.length, 1);
    assert.equal((await formState(page)).workId, null, '新しい作品は、保存した作品に結び付かない');
    // 新しい作品を保存する
    await rename(page, 'S4 Fresh');
    await saveFromSheet(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const idFresh = (await formState(page)).workId;
    assert.notEqual(idFresh, first);
    const last = diff(base, await snapshot());
    assert.deepEqual([...last.added].sort(), [first, idFresh].sort(), '作品は 2 件。保存した作品に版は足されない');
    assert.equal((await serverWork(first)).versions.length, 1);
    assert.equal((await serverWork(first)).versions[0].spec.name, 'S4 Saved');
    assert.equal((await serverWork(idFresh)).versions[0].spec.name, 'S4 Fresh');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('s5. 新規保存の応答を待つ間に AI が形の種類を変える（鉢カバー→トレー）。サーバーの作品は鉢カバーの 1 版だけで、トレーは別の作品として保存される', async () => {
  const { context, page, problems } = await openApp();
  try {
    const base = await snapshot();
    const releaseAi = await holdAi(page, 'トレーを作って');
    const release = await startSave(page, await holdSave(page));
    releaseAi();
    await page.waitForFunction(() => !window.__form.state().busy);
    await page.waitForFunction(() => /保存の応答を待っています/.test(document.getElementById('messages').textContent), null, { timeout: 5000 });
    release();
    await waitToast(page, /として保存しました/);
    await settled(page);
    const mid = diff(base, await snapshot());
    assert.equal(mid.added.length, 1);
    assert.deepEqual([mid.changed, mid.removed], [[], []]);
    const first = mid.added[0];
    assert.deepEqual((await serverWork(first)).versions.map((v) => v.spec.type), ['planter']);
    // トレーを保存する: 別の作品として増え、最初の作品は変わらない
    const afterRelease = await snapshot();
    await saveFromSheet(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const last = diff(afterRelease, await snapshot());
    assert.equal(last.added.length, 1);
    assert.deepEqual([last.changed, last.removed], [[], []]);
    assert.notEqual(last.added[0], first);
    assert.deepEqual((await serverWork(last.added[0])).versions.map((v) => v.spec.type), ['tray']);
    assert.deepEqual((await serverWork(first)).versions.map((v) => v.spec.type), ['planter']);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- h. 保存の応答が HTTP 500

test('h1. 新規保存の応答（500）を待つ間に名前を編集。編集と未保存は残り、エラーはこの作品のシートに出る。サーバーには何も保存されず、保存し直せる', async () => {
  const { context, page, problems } = await openApp();
  try {
    await rename(page, 'H1 Saved');
    const base = await snapshot();
    const release = await startSave(page, await holdSave500(page));
    await rename(page, 'H1 Edited');
    release();
    await waitStatus(page, /サーバー内部でエラーが発生しました/);
    await settled(page);
    const state = await formState(page);
    assert.equal(state.workId, null, 'サーバーには保存されていないので id はない');
    assert.equal(state.spec.name, 'H1 Edited', '待つ間の編集が残る');
    assert.equal(state.dirty, true);
    assert.equal(state.versions, 0);
    assert.ok(state.undoCount > 0);
    assert.match(await page.locator('#output-status').innerText(), /下書き(として|は)[^。]*残っています/);
    assert.doesNotMatch(await toastText(page), /前の作品/, '同じ作品なので、別の作品向けの知らせは出ない');
    assert.deepEqual(diff(base, await snapshot()), { added: [], changed: [], removed: [] }, 'サーバーは変わらない');
    // 保存し直す（2 回目は通る）: 編集した内容で 1 件だけ保存される
    await saveFromSheet(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const last = diff(base, await snapshot());
    assert.equal(last.added.length, 1);
    assert.deepEqual([last.changed, last.removed], [[], []]);
    assert.deepEqual((await serverWork(last.added[0])).versions.map((v) => v.spec.name), ['H1 Edited']);
    assert.doesNotMatch(await page.locator('#output-status').innerText(), /サーバー内部|下書き/, '成功したら失敗の表示は消える');
    assert.deepEqual(unexpected(problems), []);
  } finally { await context.close(); }
});

test('h2. 版の追加の応答（500）を待つ間に名前を編集。編集・作品の id・版の数は変わらず、エラーはこの作品に出る。サーバーの版は増えず、保存し直すと v2 になる', async () => {
  const idD = await createWork('H2 作品 D', 123);
  const { context, page, problems } = await openApp();
  try {
    await openFromList(page, 'H2 作品 D');
    await rename(page, 'H2 Saved');
    const base = await snapshot();
    const release = await startSave(page, await holdSave500(page));
    await rename(page, 'H2 Edited');
    release();
    await waitStatus(page, /サーバー内部でエラーが発生しました/);
    await settled(page);
    const state = await formState(page);
    assert.equal(state.workId, idD);
    assert.equal(state.spec.name, 'H2 Edited');
    assert.equal(state.dirty, true);
    assert.equal(state.versions, 1, '版は増えていない');
    assert.match(await page.locator('#output-status').innerText(), /下書き(として|は)[^。]*残っています/);
    assert.deepEqual(diff(base, await snapshot()), { added: [], changed: [], removed: [] });
    await saveFromSheet(page);
    await page.waitForFunction(() => window.__form.state().versions === 2 && !window.__form.state().dirty);
    assert.deepEqual((await serverWork(idD)).versions.map((v) => [v.seq, v.spec.name]), [[2, 'H2 Edited'], [1, 'H2 作品 D']]);
    assert.deepEqual(unexpected(problems), []);
  } finally { await context.close(); }
});

test('h3. 版の追加の応答（500）を待つ間に別の作品 E を開く。E の画面・シートにはエラーを出さず、エラーは「前の作品」として toast で知らせる。サーバーの D・E は変わらない', async () => {
  const idD = await createWork('H3 作品 D', 124);
  const idE = await createWork('H3 作品 E', 144);
  const { context, page, problems } = await openApp();
  try {
    await openFromList(page, 'H3 作品 D');
    await rename(page, 'H3 D edited');
    const base = await snapshot();
    const release = await startSave(page, await holdSave500(page));
    await openFromList(page, 'H3 作品 E', { confirm: true });
    const before = await formState(page);
    assert.equal(before.workId, idE);
    release();
    await waitToast(page, /の保存の結果を確認できませんでした。「作品一覧」で確かめてください/);
    await settled(page);
    assert.match(await page.locator('#toast').getAttribute('class'), /\bcaution\b/, '結果不明は「注意」として知らせる（失敗とは言わない。レビュー D4）');
    assert.equal(await page.locator('#toast').getAttribute('role'), 'alert');
    const state = await formState(page);
    assert.deepEqual(core(state), core(before), 'E の画面の状態は変わらない');
    assert.equal(state.dirty, false);
    await page.locator('#open-output').tap();
    assert.doesNotMatch(await page.locator('#output-status').innerText(), /サーバー内部|下書き|保存できませんでした/, 'E のシートに、D の保存の失敗を出さない');
    assert.deepEqual(diff(base, await snapshot()), { added: [], changed: [], removed: [] }, 'D も E もサーバーでは変わらない');
    assert.equal((await serverWork(idD)).versions.length, 1);
    assert.equal((await serverWork(idE)).versions.length, 1);
    assert.deepEqual(unexpected(problems), []);
  } finally { await context.close(); }
});

test('h4. 新規保存の応答（500）を待つ間に「新しい作品」を始める。新しい作品の id・版・設計は変わらず、エラーは toast に出る。サーバーには何も保存されず、新しい作品はあとで保存できる', async () => {
  const { context, page, problems } = await openApp();
  try {
    await rename(page, 'H4 Saved');
    const base = await snapshot();
    const release = await startSave(page, await holdSave500(page));
    await startNewWork(page, 'H4 Saved');
    const before = await formState(page);
    assert.equal(before.workId, null);
    release();
    await waitToast(page, /の保存の結果を確認できませんでした。「作品一覧」で確かめてください/);
    await settled(page);
    assert.match(await page.locator('#toast').getAttribute('class'), /\bcaution\b/);
    assert.equal(await page.locator('#toast').getAttribute('role'), 'alert');
    assert.deepEqual(core(await formState(page)), core(before), '新しい作品の画面の状態は変わらない');
    await page.locator('#open-output').tap();
    assert.doesNotMatch(await page.locator('#output-status').innerText(), /サーバー内部|下書きとして残っています/, '新しい作品のシートに、前の作品の失敗を出さない');
    await page.locator('#close-output').tap();
    assert.deepEqual(diff(base, await snapshot()), { added: [], changed: [], removed: [] });
    // 新しい作品を保存できる（2 回目は通る）
    await rename(page, 'H4 Fresh');
    await saveFromSheet(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const last = diff(base, await snapshot());
    assert.equal(last.added.length, 1);
    assert.deepEqual((await serverWork(last.added[0])).versions.map((v) => v.spec.name), ['H4 Fresh']);
    assert.deepEqual(unexpected(problems), []);
  } finally { await context.close(); }
});

test('h5. 新規保存の応答（500）を待つ間に作品 D を開く。D の画面・シートにはエラーを出さず、toast で知らせる。サーバーの D は変わらず、D を編集して保存すると D に版が積まれる', async () => {
  const idD = await createWork('H5 作品 D', 125);
  const { context, page, problems } = await openApp();
  try {
    await rename(page, 'H5 Saved');
    const base = await snapshot();
    const release = await startSave(page, await holdSave500(page));
    await openFromList(page, 'H5 作品 D', { confirm: true });
    const before = await formState(page);
    assert.equal(before.workId, idD);
    release();
    await waitToast(page, /の保存の結果を確認できませんでした。「作品一覧」で確かめてください/);
    await settled(page);
    assert.match(await page.locator('#toast').getAttribute('class'), /\bcaution\b/);
    assert.equal(await page.locator('#toast').getAttribute('role'), 'alert');
    assert.deepEqual(core(await formState(page)), core(before), 'D の画面の状態は変わらない');
    await page.locator('#open-output').tap();
    assert.doesNotMatch(await page.locator('#output-status').innerText(), /サーバー内部|下書き|保存できませんでした/);
    await page.locator('#close-output').tap();
    assert.deepEqual(diff(base, await snapshot()), { added: [], changed: [], removed: [] });
    await rename(page, 'H5 D edited');
    await saveFromSheet(page);
    await page.waitForFunction(() => window.__form.state().versions === 2 && !window.__form.state().dirty);
    assert.deepEqual((await serverWork(idD)).versions.map((v) => [v.seq, v.spec.name]), [[2, 'H5 D edited'], [1, 'H5 作品 D']]);
    assert.deepEqual(diff(base, await snapshot()).added, [], 'D の保存で、新しい作品は増えない');
    assert.deepEqual(unexpected(problems), []);
  } finally { await context.close(); }
});

test('h6. 保存の応答が失われ、読み直しも通じない（結果不明）。成功とも失敗とも言わず、次の保存の前に読み直して、書かれていれば二重に保存しない（Issue #62 P2）', async () => {
  const { context, page, problems } = await openApp();
  try {
    const name = `H6 ${Date.now().toString(36)}`;
    await rename(page, name);
    const before = (await snapshot()).size;
    let dropped = false;
    let readsBlocked = true;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST' && !dropped) { dropped = true; await route.fetch(); return route.abort('connectionreset'); } // 書かれる。応答だけ落ちる
      if (route.request().method() === 'GET' && readsBlocked) return route.abort('connectionreset');
      return route.continue();
    });
    await page.route('**/api/works/*', async (route) => (route.request().method() === 'GET' && readsBlocked ? route.abort('connectionreset') : route.fallback())); // 自分の id での読み直し
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await waitStatus(page, /結果を確認できませんでした/);
    const status = await page.locator('#output-status').innerText();
    assert.doesNotMatch(status, /保存できませんでした|保存に失敗/, '書かれているかもしれないので、失敗と言い切らない');
    assert.match(status, /下書き(として|は)[^。]*残っています/);
    assert.equal((await formState(page)).workId, null);
    assert.equal((await formState(page)).dirty, true);
    assert.equal((await snapshot()).size, before + 1, 'サーバーには書かれている');
    // 読み直せるようになってから保存し直す: 書かれていたものを採用し、新しい作品は増えない
    readsBlocked = false;
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    assert.equal((await snapshot()).size, before + 1, '二重に保存されない');
    assert.match(await page.locator('#output-status').innerText(), /v1 として保存されていました/);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- Issue #62 P2-1: 結果不明の保存は、自分で決めた id で厳密に確かめる（推測で別の作品を採用しない）
const ORIGIN = () => ({ Origin: server.url });
const listWorks = async () => (await (await fetch(`${server.url}/api/works`)).json()).works;
const clearWorks = async () => { for (const w of await listWorks()) await fetch(`${server.url}/api/works/${w.id}`, { method: 'DELETE', headers: ORIGIN() }); };
const hideToast = (page) => page.evaluate(() => { document.getElementById('toast').hidden = true; });
async function pressSave(page) {
  await hideToast(page);
  if (!(await page.locator('#output').evaluate((el) => el.open))) await page.locator('#open-output').tap();
  await page.locator('#save').tap();
}
const idle = (page) => page.waitForFunction(() => !document.getElementById('save').textContent.includes('保存中'));
const unsureShown = (page) => page.waitForFunction(() => /結果を確認できませんでした/.test(document.getElementById('output-status').textContent), null, { timeout: 5000 });

test('i1. 別のタブが同名・同内容を保存した直後に、自分の保存が届かなかった（502）。そのタブの作品を自分のものとして採用しない（レビュー R1）', async () => {
  await clearWorks();
  const t1 = await openApp();
  const t2 = await openApp();
  try {
    await pressSave(t2.page);
    await t2.page.waitForFunction(() => window.__form.state().workId !== null);
    const idB = (await formState(t2.page)).workId;
    let first = true;
    await t1.page.route(SAVE_URL, (route) => (route.request().method() === 'POST' && first ? ((first = false), route.fulfill({ status: 502, body: 'Bad Gateway' })) : route.continue()));
    await pressSave(t1.page);
    await unsureShown(t1.page);
    assert.equal((await formState(t1.page)).workId, null, '他のタブの作品を採用していない');
    assert.equal((await listWorks()).length, 1);
    // 保存し直すと、届いていなかったので、自分の作品が 1 件だけできる（B には触れない）
    await pressSave(t1.page);
    await t1.page.waitForFunction(() => window.__form.state().workId !== null);
    const mine = (await formState(t1.page)).workId;
    assert.notEqual(mine, idB);
    assert.equal((await listWorks()).length, 2);
    assert.equal((await serverWork(idB)).versions.length, 1, 'B に版は足されていない');
  } finally { await t1.context.close(); await t2.context.close(); }
});

test('i2. 結果不明のあと別のタブが同名・同内容を保存し、こちらは内容を変えて保存する。他のタブの作品へ版を足さない（レビュー R4）', async () => {
  await clearWorks();
  const t1 = await openApp();
  const t2 = await openApp();
  try {
    let first = true;
    let block = true;
    await t1.page.route(SAVE_URL, (route) => {
      const m = route.request().method();
      if (m === 'POST' && first) { first = false; return route.fulfill({ status: 502, body: 'Bad Gateway' }); }
      if (m === 'GET' && block) return route.abort('connectionreset');
      return route.continue();
    });
    await pressSave(t1.page);
    await unsureShown(t1.page);
    await pressSave(t2.page);
    await t2.page.waitForFunction(() => window.__form.state().workId !== null);
    const idB = (await formState(t2.page)).workId;
    block = false;
    await t1.page.locator('#close-output').tap();
    await rename(t1.page, 'I2 own edit');
    await pressSave(t1.page);
    await t1.page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    assert.notEqual((await formState(t1.page)).workId, idB);
    assert.equal((await serverWork(idB)).versions.length, 1, 'B に版は足されていない');
    assert.equal((await listWorks()).length, 2);
  } finally { await t1.context.close(); await t2.context.close(); }
});

test('i3. 作品の一覧を読んでいない（state.catalog が未取得）でも、結果不明のあと別の作品を採用しない（レビュー R2）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const idA = (await formState(page)).workId;
    await page.locator('#close-output').tap();
    await page.evaluate(() => document.getElementById('new-work').click());
    await page.waitForFunction(() => window.__form.state().workId === null);
    let first = true;
    await page.route(SAVE_URL, (route) => (route.request().method() === 'POST' && first ? ((first = false), route.fulfill({ status: 502, body: 'Bad Gateway' })) : route.continue()));
    await pressSave(page);
    await unsureShown(page);
    assert.notEqual((await formState(page)).workId, idA, '前に保存した同名・同内容の作品を採用していない');
    assert.equal((await listWorks()).length, 1);
  } finally { await context.close(); }
});

test('i4. 版の保存が結果不明のあと、作品が消された。保存し直すと「接続できません」で止まらず、保存先が無い案内になり、POST は新しい作品の保存だけ（レビュー R5）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I4 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    await page.locator('#close-output').tap();
    let first = true;
    let block = true;
    await page.route(SAVE_URL, (route) => {
      const m = route.request().method();
      if (m === 'POST' && first) { first = false; return route.fulfill({ status: 502, body: 'Bad Gateway' }); }
      if (m === 'GET' && block) return route.abort('connectionreset');
      return route.continue();
    });
    await rename(page, 'I4 v2');
    await pressSave(page);
    await unsureShown(page);
    await fetch(`${server.url}/api/works/${id}`, { method: 'DELETE', headers: ORIGIN() });
    block = false;
    await pressSave(page);
    await page.waitForFunction(() => /保存先の作品が見つかりません/.test(document.getElementById('output-status').textContent), null, { timeout: 5000 });
    assert.doesNotMatch(await page.locator('#output-status').innerText(), /接続できません/);
    await pressSave(page); // 案内どおり、新しい作品として保存
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    assert.notEqual((await formState(page)).workId, id);
    assert.equal((await listWorks()).length, 1);
  } finally { await context.close(); }
});

test('i5. 要求が届いていなかった（502）が、そのあと遅れて書かれた。保存し直すと、送り直す前の読み直しで採用する（二重にならない）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    let captured = null;
    await page.route(SAVE_URL, (route) => {
      if (route.request().method() === 'POST' && !captured) { captured = { url: route.request().url(), body: route.request().postData() }; return route.fulfill({ status: 502, body: 'Bad Gateway' }); }
      return route.continue();
    });
    await pressSave(page);
    await unsureShown(page);
    assert.equal((await listWorks()).length, 0, '届いていない');
    // 遅れて、同じ要求が書かれる（中継の再配送の模擬）
    const late = await fetch(captured.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: captured.body });
    assert.equal(late.status, 201);
    await pressSave(page); // 同じ id で送り直し → 409 → 読み直して採用
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    assert.equal((await listWorks()).length, 1, '二重にならない');
    assert.equal((await formState(page)).workId, (await listWorks())[0].id);
    assert.match(await page.locator('#output-status').innerText(), /v1 として保存されていました/);
  } finally { await context.close(); }
});

test('i6. 要求が届かなかった（abort）。保存し直すと 1 件だけできる', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    let first = true;
    await page.route(SAVE_URL, (route) => (route.request().method() === 'POST' && first ? ((first = false), route.abort('connectionreset')) : route.continue()));
    await pressSave(page);
    await unsureShown(page);
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    assert.equal((await listWorks()).length, 1);
  } finally { await context.close(); }
});

test('i7. 版の追加の要求が遅れて書かれた（読み直し時は無く、送り直しは同じ版の id で 409）。版は 1 つだけ増える', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I7 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    await page.locator('#close-output').tap();
    let captured = null;
    await page.route(SAVE_URL, (route) => {
      if (route.request().method() === 'POST' && !captured) { captured = { url: route.request().url(), body: route.request().postData() }; return route.fulfill({ status: 502, body: 'Bad Gateway' }); }
      return route.continue();
    });
    await rename(page, 'I7 v2');
    await pressSave(page);
    await unsureShown(page);
    assert.equal((await serverWork(id)).versions.length, 1, '届いていない');
    const late = await fetch(captured.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: captured.body });
    assert.equal(late.status, 201);
    // 読み直しは、書かれる前の古い答え（404）を 1 回だけ返す（読み直しと送り直しの間に書かれた状況）。送り直しは同じ版の id なので 409 になり、読み直して採用する
    let stale = true;
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && stale ? ((stale = false), route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { code: 'not_found', message: '作品が見つかりません。' } }) })) : route.fallback()));
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().dirty);
    assert.equal(stale, false, '古い答えを返した');
    assert.equal((await serverWork(id)).versions.length, 2, '二重にならない');
  } finally { await context.close(); }
});

test('i8. 新規保存が遅れて書かれた（読み直しは古い 404、送り直しは同じ作品 id・版の id で 409）。読み直して採用し、作品は 1 件のまま', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    let captured = null;
    await page.route(SAVE_URL, (route) => {
      if (route.request().method() === 'POST' && !captured) { captured = { url: route.request().url(), body: route.request().postData() }; return route.fulfill({ status: 502, body: 'Bad Gateway' }); }
      return route.continue();
    });
    await pressSave(page);
    await unsureShown(page);
    assert.equal((await listWorks()).length, 0);
    assert.equal((await fetch(captured.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: captured.body })).status, 201);
    let stale = true;
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && stale ? ((stale = false), route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { code: 'not_found', message: '作品が見つかりません。' } }) })) : route.fallback()));
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    assert.equal(stale, false);
    assert.equal((await listWorks()).length, 1, '二重にならない');
    assert.match(await page.locator('#output-status').innerText(), /v1 として保存されていました/);
  } finally { await context.close(); }
});

for (const secondLost of [false, true]) {
  test(`i9. 前の試行が書かれていた（結果不明）あと内容を変えて保存（2 回目の POST は${secondLost ? '書かれて応答が落ちる' : '成功'}）。保存済みと表示し、未保存にならず、版は二重にならない（レビュー R6）`, async () => {
    await clearWorks();
    const { context, page } = await openApp();
    try {
      await rename(page, 'I9 v1');
      await pressSave(page);
      await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
      const id = (await formState(page)).workId;
      let posts = 0;
      let block = true;
      await page.route(SAVE_URL, async (route) => {
        const m = route.request().method();
        if (m === 'POST') {
          posts += 1;
          if (posts === 1 || (posts === 2 && secondLost)) { await route.fetch(); return route.abort('connectionreset'); }
        }
        return route.continue();
      });
      await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && block ? route.abort('connectionreset') : route.fallback())); // 自分の id での読み直し
      await page.locator('#close-output').tap();
      await rename(page, 'I9 v2');
      await pressSave(page);
      await unsureShown(page);
      block = false;
      await page.locator('#close-output').tap();
      await rename(page, 'I9 v3');
      await pressSave(page);
      await page.waitForFunction(() => /v\d+ として保存しました/.test(document.getElementById('output-status').textContent) && !window.__form.state().saving);
      const status = await page.locator('#output-status').innerText();
      assert.equal((await formState(page)).dirty, false, '現在の内容は保存済み');
      assert.equal(status, '前回の保存（v2）は届いていました。いまの形を v3 として保存しました。', '版の番号が進んだ理由を言う（レビュー B2）');
      const names = (await serverWork(id)).versions.map((v) => v.spec.name);
      assert.deepEqual(names, ['I9 v3', 'I9 v2', 'I9 v1'], '版は二重にならない');
    } finally { await context.close(); }
  });
}

test('i10. 前の試行を採用したあと、今回の POST が届かなかった（502）が遅れて書かれた。今回の試行を忘れず、結果不明と知らせ、もう一度保存しても版は二重にならない（レビュー A1）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I10 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    let posts = 0;
    let block = true;
    let captured = null;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST') {
        posts += 1;
        if (posts === 1) { await route.fetch(); return route.abort('connectionreset'); } // 書かれる。応答だけ落ちる
        if (posts === 2) { captured = { url: route.request().url(), body: route.request().postData() }; return route.fulfill({ status: 502, body: 'Bad Gateway' }); } // 届かない（あとで遅れて書く）
      }
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && block ? route.abort('connectionreset') : route.fallback()));
    await page.locator('#close-output').tap();
    await rename(page, 'I10 v2');
    await pressSave(page);
    await unsureShown(page);
    block = false;
    await page.locator('#close-output').tap();
    await rename(page, 'I10 v3');
    await pressSave(page);
    await idle(page);
    const status = await page.locator('#output-status').innerText();
    assert.match(status, /結果を確認できませんでした/, '今回の試行は結果不明のまま');
    assert.match(status, /^注意以前の保存（v2）は届いていました。\n/, '確かめられた前の版を先に言う（レビュー D3）');
    assert.doesNotMatch(status, /接続できません/, '読み直しは通じているので、接続できないとは言わない（P3 A）');
    assert.match(status, /今回の保存の通信が途中で途切れました。/);
    await page.waitForFunction(() => window.__form.state().online === true, null, { timeout: 5000 }); // 読み直しは通じた（応答は 502）: オフラインの表示を残さない
    assert.doesNotMatch(status, /として保存しました|保存できませんでした|保存に失敗/, '成功とも失敗とも言い切らない');
    const st = await formState(page);
    assert.equal(st.dirty, true, '今回の内容は保存済みと扱わない');
    assert.equal(st.versions, 2, '前の試行（v2）は作品に反映する');
    // 今回の要求が遅れて書かれる（中継の再配送の模擬）
    assert.equal((await fetch(captured.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: captured.body })).status, 201);
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().saving && !window.__form.state().dirty);
    const names = (await serverWork(id)).versions.map((v) => v.spec.name);
    assert.deepEqual(names, ['I10 v3', 'I10 v2', 'I10 v1'], '版は二重にならない');
    assert.equal(posts, 2, '保存し直しは読み直しで済み、送り直さない');
  } finally { await context.close(); }
});

test('i11. 結果不明の版の保存のあと内容を変えて保存し、その POST の最中に前の試行が遅れて書かれ、今回の応答は失われた。今回の試行を忘れず、もう一度保存しても版は二重にならない（レビュー A1）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I11 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    let posts = 0;
    let c1 = null;
    let c2 = null;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST') {
        posts += 1;
        if (posts === 1) { c1 = { url: route.request().url(), body: route.request().postData() }; return route.fulfill({ status: 502, body: 'Bad Gateway' }); }
        if (posts === 2) {
          c2 = { url: route.request().url(), body: route.request().postData() };
          await fetch(c1.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: c1.body }); // 前の試行が遅れて書かれる
          return route.fulfill({ status: 502, body: 'Bad Gateway' });
        }
      }
      return route.continue();
    });
    await page.locator('#close-output').tap();
    await rename(page, 'I11 v2');
    await pressSave(page);
    await unsureShown(page);
    await page.locator('#close-output').tap();
    await rename(page, 'I11 v3');
    await pressSave(page);
    await idle(page);
    const status = await page.locator('#output-status').innerText();
    assert.match(status, /結果を確認できませんでした/);
    assert.doesNotMatch(status, /として保存しました|保存できませんでした|保存に失敗/);
    assert.equal((await formState(page)).dirty, true);
    assert.equal((await formState(page)).versions, 2, '前の試行（v2）は作品に反映する');
    assert.equal((await fetch(c2.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: c2.body })).status, 201); // 今回の要求も遅れて書かれる
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().saving && !window.__form.state().dirty);
    assert.deepEqual((await serverWork(id)).versions.map((v) => v.spec.name), ['I11 v3', 'I11 v2', 'I11 v1'], '版は二重にならない');
    assert.equal(posts, 2);
  } finally { await context.close(); }
});

test('i12. 結果不明が 2 回続いたあと、読み直しで古い試行だけが見つかった。それより新しい試行を捨てず、同じ id で送り直す（遅れて書かれていれば 409 → 採用。二重にならない）（レビュー A2）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I12 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    let posts = 0;
    let block = true;
    let c2 = null;
    const versionIds = [];
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST') {
        posts += 1;
        versionIds.push(JSON.parse(route.request().postData()).versionId);
        if (posts === 1) { await route.fetch(); return route.abort('connectionreset'); } // v2 は書かれる。応答だけ落ちる
        if (posts === 2) { c2 = { url: route.request().url(), body: route.request().postData() }; return route.abort('connectionreset'); } // v3 は届かない（あとで遅れて書く）
      }
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && block ? route.abort('connectionreset') : route.fallback()));
    await page.locator('#close-output').tap();
    await rename(page, 'I12 v2');
    await pressSave(page);
    await unsureShown(page);
    await page.locator('#close-output').tap();
    await rename(page, 'I12 v3');
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    // 読み直せるようになる。読み直しの時点では v2 だけがあり、v3 の要求はその直後に遅れて書かれる
    block = false;
    let wrote = false;
    await page.route('**/api/works/*', async (route) => {
      if (route.request().method() !== 'GET' || wrote) return route.fallback();
      const response = await route.fetch();
      wrote = true;
      await fetch(c2.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: c2.body });
      return route.fulfill({ response });
    });
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().saving && !window.__form.state().dirty);
    assert.equal(wrote, true);
    assert.equal(posts, 3);
    assert.equal(versionIds[2], versionIds[1], '新しい試行（v3）を捨てず、同じ版の id で送り直す');
    assert.equal(await page.locator('#output-status').innerText(), '以前の保存（v2）は届いていました。いまの形を v3 として保存しました。', '見つかったのは直前の試行ではないので「前回」とは言わない（レビュー C5）');
    assert.deepEqual((await serverWork(id)).versions.map((v) => v.spec.name), ['I12 v3', 'I12 v2', 'I12 v1'], '版は二重にならない');
  } finally { await context.close(); }
});

test('i13. 保存が結果不明のあと、シートを閉じて開き直しても「まだ保存していません」「v◯ として保存」と言い切らない。札は「注意」で読み上げは alert、フォーカスは保存ボタン（レビュー B1・B5・B6・B7）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    let first = true;
    await page.route(SAVE_URL, (route) => (route.request().method() === 'POST' && first ? ((first = false), route.fulfill({ status: 502, body: 'Bad Gateway' })) : route.continue()));
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback())); // 読み直しも通じない
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    const status = page.locator('#output-status');
    assert.equal(await status.getAttribute('role'), 'alert', '結果不明は急ぎで伝える');
    assert.equal(await status.locator('.badge').innerText(), '注意', '札は「エラー」ではなく「注意」');
    assert.match(await status.innerText(), /保存されていたかを確かめてから保存します/);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'save', 'フォーカスは保存ボタン');
    assert.equal(await page.locator('#save').innerText(), '確かめて保存', 'ボタンは版の番号を言わない');
    assert.match(await page.locator('#output-target').innerText(), /保存の結果を未確認/);
    // メイン画面も言い切らない（レビュー D1）
    assert.equal(await page.locator('#version-mark').innerText(), '未確認');
    assert.equal(await page.locator('#version-mark').getAttribute('aria-label'), '保存の結果を未確認');
    assert.equal(await page.locator('#save-state').textContent(), '保存の結果を未確認');
    // 書き出しの結果も「保存していない形」と言い切らない
    await page.waitForFunction(() => !document.getElementById('export-stl').disabled);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-stl').tap()]);
    await download.path();
    await page.waitForSelector('#output-result:not([hidden])');
    assert.match(await page.locator('#output-result').innerText(), /保存されたかを確かめていない形/);
    assert.doesNotMatch(await page.locator('#output-result').innerText(), /保存していない形/);
    // 閉じて開き直す
    await page.locator('#close-output').tap();
    await page.locator('#open-output').tap();
    const reopened = await status.innerText();
    assert.equal(reopened, '前回の保存の結果はまだ確かめていません。保存を押すと、先に確かめます。');
    assert.doesNotMatch(reopened, /まだ保存していません|v\d/, '未保存・版の番号を言い切らない');
    assert.equal(await page.locator('#save').innerText(), '確かめて保存');
    assert.equal(await page.locator('#save').isVisible(), true);
    const target = await page.locator('#output-target').innerText();
    assert.match(target, /保存の結果を未確認/);
    assert.doesNotMatch(target, /下書き（未保存）/);
    // 確かめて保存すると、言い切りの表示に戻る（届いていなかったので 1 件だけできる）
    await page.unroute('**/api/works/*');
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    assert.match(await status.innerText(), /v1 として保存しました/);
    assert.equal((await listWorks()).length, 1);
    assert.equal(await page.locator('#version-mark').innerText(), 'V.01', '確かめたあとは、ふだんの表示に戻る');
  } finally { await context.close(); }
});

test('i14. 別の作品へ移ったあとに出るトーストでは、長い作品名を 16 文字で切って「…」を付ける（レビュー B4）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    const name = 'とても長い名前の作品です鉢カバー大きめの試作その二の改';
    await rename(page, name);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let reached;
    const held = new Promise((resolve) => { reached = resolve; });
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      reached();
      await gate;
      return route.fulfill({ status: 502, body: 'Bad Gateway' });
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await startSave(page, { held, release });
    await startNewWork(page, name);
    release();
    await waitToast(page, /保存の結果を確認できませんでした/);
    const text = await toastText(page);
    assert.ok(text.includes(`「${[...name].slice(0, 16).join('')}…」の保存の結果を確認できませんでした。`), text);
    assert.ok(!text.includes(name), '作品名を全部は入れない');
    assert.equal(await page.locator('#toast .badge').innerText(), '注意', '札は「注意」（レビュー D4）');
    assert.equal(await page.locator('#toast').getAttribute('role'), 'alert', '読み上げは変えない');
  } finally { await context.close(); }
});

test('i15. 版の保存が結果不明（届いていない）のあと、保存済みの内容へ戻して「確かめて保存」。送らずに事実だけを言い、同じ内容の版を増やさない（レビュー C1・S4）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I15 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    let posts = 0;
    await page.route(SAVE_URL, (route) => (route.request().method() === 'POST' && ++posts === 1 ? route.fulfill({ status: 502, body: 'Bad Gateway' }) : route.continue()));
    await page.locator('#close-output').tap();
    await rename(page, 'I15 v2');
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    await page.locator('#close-output').tap();
    await rename(page, 'I15 v1');
    await page.locator('#open-output').tap();
    assert.equal(await page.locator('#save').innerText(), '確かめて保存', '結果不明のあいだは、内容が保存済みと同じでも確かめられる');
    await page.locator('#save').tap();
    await idle(page);
    await page.waitForFunction(() => /保存済みです/.test(document.getElementById('output-status').textContent));
    assert.equal(await page.locator('#output-status').innerText(), 'いまの形は v1 として保存済みです。読み直した時点では、前回の保存は届いていません。');
    assert.equal(posts, 1, '送らない');
    assert.equal((await serverWork(id)).versions.length, 1, '同じ内容の版を増やさない');
    assert.equal(await page.locator('#save').isVisible(), false, '確かめ終わったので、保存ボタンは出さない');
    assert.equal((await formState(page)).dirty, false);
  } finally { await context.close(); }
});

/** v1 保存 → v2（書かれる・応答だけ落ちる・読み直し不可）→ v3（前の試行を反映、今回は届かず結果不明）。c2 は v3 の要求。 */
async function twoUnsure(page, tag) {
  await rename(page, `${tag} v1`);
  await pressSave(page);
  await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
  const id = (await formState(page)).workId;
  const ctl = { posts: 0, block: true, c2: null };
  await page.route(SAVE_URL, async (route) => {
    if (route.request().method() === 'POST') {
      ctl.posts += 1;
      if (ctl.posts === 1) { await route.fetch(); return route.abort('connectionreset'); }
      if (ctl.posts === 2) { ctl.c2 = { url: route.request().url(), body: route.request().postData() }; return route.fulfill({ status: 502, body: 'Bad Gateway' }); }
    }
    return route.continue();
  });
  await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && ctl.block ? route.abort('connectionreset') : route.fallback()));
  await page.locator('#close-output').tap();
  await rename(page, `${tag} v2`);
  await pressSave(page);
  await unsureShown(page);
  ctl.block = false;
  await page.locator('#close-output').tap();
  await rename(page, `${tag} v3`);
  await pressSave(page);
  await unsureShown(page);
  await idle(page);
  return { id, ctl };
}

test('i15b. 結果不明のあいだに作品が消された。保存済みの内容へ戻して「確かめて保存」しても「保存済みです」と言わず、保存先が無い案内になる（P3 G）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I15b v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    let posts = 0;
    await page.route(SAVE_URL, (route) => (route.request().method() === 'POST' && ++posts === 1 ? route.fulfill({ status: 502, body: 'Bad Gateway' }) : route.continue()));
    await page.locator('#close-output').tap();
    await rename(page, 'I15b v2');
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    assert.equal((await fetch(`${server.url}/api/works/${id}`, { method: 'DELETE', headers: ORIGIN() })).status < 300, true);
    await page.locator('#close-output').tap();
    await rename(page, 'I15b v1');
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await page.waitForFunction(() => /保存先の作品が見つかりません/.test(document.getElementById('output-status').textContent) && !window.__form.state().saving);
    assert.doesNotMatch(await page.locator('#output-status').innerText(), /保存済みです/);
  } finally { await context.close(); }
});

test('i16. 試行が 2 つ未確認のあと、届いていた前の試行と同じ内容へ戻して保存。送らずに確かめたことだけを言い、後の試行は覚えたまま（レビュー C1・S2）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    const { id, ctl } = await twoUnsure(page, 'I16');
    await page.locator('#close-output').tap();
    await rename(page, 'I16 v2');
    await pressSave(page);
    await page.waitForFunction(() => /保存済みです/.test(document.getElementById('output-status').textContent) && !window.__form.state().saving);
    assert.equal(await page.locator('#output-status').innerText(), '以前の保存（v2）は届いていました。いまの形は v2 として保存済みです。\nこの画面でのその後の保存の結果は、まだ確かめていません。');
    assert.equal(ctl.posts, 2, '送らない');
    assert.deepEqual((await serverWork(id)).versions.map((v) => v.spec.name), ['I16 v2', 'I16 v1'], '同じ内容の版を増やさない');
    assert.equal(await page.locator('#save').innerText(), '確かめて保存', '後の試行（v3）は未確認のまま覚えている');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'save', 'フォーカスは保存ボタンへ戻す（P3 B）');
    assert.match(await page.locator('#output-target').innerText(), /v2（保存済み） ・ その後の保存を未確認/, '作品の欄も本文と食い違わない（P3 C）');
    assert.equal(await page.locator('#version-mark').innerText(), 'V.02 ・ 未確認');
    // 押し直し: 送らず、2 回目以降は読み直したと分かる前置きが付く
    const first = await page.locator('#output-status').innerText();
    for (let n = 0; n < 2; n += 1) {
      await page.locator('#save').tap();
      await page.waitForFunction(() => !window.__form.state().saving && /^読み直しました。/.test(document.getElementById('output-status').textContent));
      assert.equal(await page.locator('#output-status').innerText(), `読み直しました。${first}`);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'save');
    }
    assert.equal(ctl.posts, 2, '押し直しても送らない');
    assert.equal((await serverWork(id)).versions.length, 2, '版は増えない');
    // 後の試行（v3）が遅れて書かれていた: もう一度確かめると見つけて採用する（v3 の内容を、いまの形 v2 の版として送り直す）
    assert.equal((await fetch(ctl.c2.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: ctl.c2.body })).status, 201);
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().saving && !window.__form.state().dirty && /として保存しました/.test(document.getElementById('output-status').textContent));
    assert.deepEqual((await serverWork(id)).versions.map((v) => v.spec.name), ['I16 v2', 'I16 v3', 'I16 v2', 'I16 v1'], 'v3 を見つけたうえで、いまの形 v2 を最新にする');
  } finally { await context.close(); }
});

test('i16b. 新規の作品が書かれていたが応答が失われ、作品ごとの読み直しだけが通じない。作品一覧の下書きの行に、同じ id の作品があることだけを添える（P3 D）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I16b a');
    let posts = 0;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST') { posts += 1; if (posts === 1) { await route.fetch(); return route.abort('connectionreset'); } }
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    assert.equal((await listWorks()).length, 1, '書かれている');
    await page.locator('#close-output').tap();
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.draft-row');
    const row = await page.locator('.draft-row').innerText();
    assert.match(row, /編集中 ・ 保存の結果を未確認/);
    assert.match(row, /No\. 001 として保存されていた可能性があります。「確かめて保存」で確かめられます。/);
    assert.doesNotMatch(row, /下の作品/);
    assert.equal(await page.locator('#work-list .work').count(), 1);
    // 添え書きは独立した行（寸法の行の下端より下から始まる）
    const boxes = await page.locator('.draft-row').evaluate((el) => { const spans = [...el.querySelectorAll('span')]; return { size: spans[1].getBoundingClientRect().bottom, fine: el.querySelector('.fine').getBoundingClientRect().top }; });
    assert.ok(boxes.fine >= boxes.size, `添え書きの上端 ${boxes.fine} が寸法の行の下端 ${boxes.size} より下`);
  } finally { await context.close(); }
});

test('i17. 新規の作品: 前の試行が遅れて書かれ、今回の応答は失われた（前の試行を反映）。次の保存は、読み直せなくても新しい作品ではなく版として送る（レビュー C4 M6）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I17 a');
    let posts = 0;
    let c1 = null;
    let block = false;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST') {
        posts += 1;
        if (posts === 1) { c1 = { url: route.request().url(), body: route.request().postData() }; return route.fulfill({ status: 502, body: 'Bad Gateway' }); }
        if (posts === 2) { await fetch(c1.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: c1.body }); return route.fulfill({ status: 502, body: 'Bad Gateway' }); }
      }
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && block ? route.abort('connectionreset') : route.fallback()));
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    assert.equal((await listWorks()).length, 0, '届いていない');
    await page.locator('#close-output').tap();
    await rename(page, 'I17 b');
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    const st = await formState(page);
    assert.notEqual(st.workId, null, '届いていた前の試行（作品）を反映した');
    assert.equal(st.versions, 1);
    block = true; // 次は読み直せない
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().saving && !window.__form.state().dirty);
    assert.equal(posts, 3);
    const works = await listWorks();
    assert.equal(works.length, 1, '作品は 1 件');
    assert.deepEqual((await serverWork(works[0].id)).versions.map((v) => v.spec.name), ['I17 b', 'I17 a']);
  } finally { await context.close(); }
});

test('i18. 前の試行を反映して送った版が、はっきり断られた（400）。前の試行は確かめ済みなので、結果不明の表示に戻さない（レビュー C4 M11）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I18 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    let posts = 0;
    let block = true;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST') {
        posts += 1;
        if (posts === 1) { await route.fetch(); return route.abort('connectionreset'); }
        if (posts === 2) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 'invalid_request', message: '保存できない内容です。' } }) });
      }
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && block ? route.abort('connectionreset') : route.fallback()));
    await page.locator('#close-output').tap();
    await rename(page, 'I18 v2');
    await pressSave(page);
    await unsureShown(page);
    block = false;
    await page.locator('#close-output').tap();
    await rename(page, 'I18 v3');
    await pressSave(page);
    await page.waitForFunction(() => /保存できない内容です/.test(document.getElementById('output-status').textContent) && !window.__form.state().saving);
    assert.equal(await page.locator('#save').innerText(), 'v3 として保存', '前の試行（v2）は確かめ済み。今回ははっきり断られたので、結果不明ではない');
    assert.doesNotMatch(await page.locator('#output-target').innerText(), /未確認/);
  } finally { await context.close(); }
});

test('i19. 前の試行を反映して結果不明になったとき（応答は 500、接続は保たれる）、見出しの版の表示も反映した版に描き直す（レビュー C4 M12）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'I19 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const internal = (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: 'サーバー内部でエラーが発生しました。' } }) });
    let posts = 0;
    let block = true;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST') {
        posts += 1;
        if (posts === 1) { await route.fetch(); return internal(route); } // 書かれる。応答は 500
        if (posts === 2) return internal(route); // 届かない
      }
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && block ? route.abort('connectionreset') : route.fallback()));
    await page.locator('#close-output').tap();
    await rename(page, 'I19 v2');
    await pressSave(page);
    await unsureShown(page);
    block = false;
    await page.locator('#close-output').tap();
    await rename(page, 'I19 v3');
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    assert.equal((await formState(page)).online, true, '前提: 接続は保たれている');
    assert.equal((await formState(page)).versions, 2);
    assert.equal(await page.locator('#version-mark').innerText(), 'V.02 ・ 未確認', '反映した版（v2）を見出しにも出し、未確認と言う');
    assert.equal(await page.locator('#save-state').textContent(), '保存の結果を未確認');
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- Issue #62 P3: 読み直しまでに別の画面が新しい版を足していても、自分の版を「最新」と取り違えない
/** 別の画面（API 直叩き）が、同じ作品へ新しい版を足す。 */
async function otherTabAdds(id, name, height) {
  const spec = { ...defaultSpec(), name, params: { ...defaultSpec().params, height } };
  const res = await fetch(`${server.url}/api/works/${id}/versions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: JSON.stringify({ spec, source: 'manual', prompt: null, reply: null }) });
  assert.equal(res.status, 201);
}
/** 取り違えが無い状態の確認: 一覧の先頭は他の画面の版、画面は自分の形（変更あり）、書き出しの名前は下書き扱い。 */
async function assertNotMistaken(page, { id, mineName, theirsSeq, unsure = false }) {
  const st = await formState(page);
  assert.equal(st.dirty, true, '画面の形は最新の版と違うので「変更あり」');
  assert.equal(st.spec.params.height, defaultSpec().params.height, '画面は自分の形のまま');
  assert.equal(st.versions, theirsSeq);
  assert.equal((await serverWork(id)).versions[0].spec.params.height, 150);
  const status = await page.locator('#output-status').innerText();
  assert.doesNotMatch(status, new RegExp(`v${theirsSeq} として保存しました`), '他の画面の版の番号で「保存しました」と言わない');
  assert.match(status, new RegExp(`そのあとに v${theirsSeq} が保存されています（別の画面での保存）`));
  assert.match(status, new RegExp(`いまの形は最新の版（v${theirsSeq}）とは違います`));
  assert.match(await page.locator('#output-target').innerText(), unsure ? /保存の結果を未確認/ : new RegExp(`v${theirsSeq} から変更あり`)); // 未確認の試行が残るあいだは、未確認と言う（設計どおり）
  await page.waitForFunction(() => !document.getElementById('export-stl').disabled);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-stl').tap()]);
  assert.match(download.suggestedFilename(), /-draft\.stl$/, `書き出しは保存していない形（${mineName}）の名前`);
  assert.doesNotMatch(download.suggestedFilename(), new RegExp(`-v${theirsSeq}\\.`));
}

test('p1. 保存の応答が失われ（自分の版 v2 は書かれた）、読み直しの前に別の画面が v3（高さ 150）を足した。v2 として保存されていたと言い、v3 とは言わない。画面は変更あり・書き出しは下書き名', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'P1 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    await page.locator('#close-output').tap();
    let posts = 0;
    let injected = false;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST' && ++posts === 1) { await route.fetch(); return route.abort('connectionreset'); } // 書かれる。応答だけ失われる
      return route.continue();
    });
    await page.route('**/api/works/*', async (route) => {
      if (route.request().method() === 'GET' && !injected) { injected = true; await otherTabAdds(id, 'P1 theirs', 150); } // 読み直しの直前に、別の画面が v3 を足す
      return route.fallback();
    });
    await rename(page, 'P1 mine');
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().saving && /そのあとに v3/.test(document.getElementById('output-status').textContent));
    assert.match(await page.locator('#output-status').innerText(), /いまの形は v2 として保存されていました。/);
    await assertNotMistaken(page, { id, mineName: 'P1 mine', theirsSeq: 3 });
    assert.equal((await serverWork(id)).versions.length, 3, '自動の再送・上書きはしない');
    assert.equal(posts, 1);
  } finally { await context.close(); }
});

test('p2. 前の試行（v2）だけ届き、後の試行（v3 の内容）は未確認。読み直しの前に別の画面が v3 を足し、いまの形は v2 と同じ。何度押しても止まらず、押すと版が 1 つ増えて v4 になる（同じ内容の版が増えるのは、利用者が押した保存だから）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    const { id, ctl } = await twoUnsure(page, 'P2');
    await otherTabAdds(id, 'P2 theirs', 150);
    await page.locator('#close-output').tap();
    await rename(page, 'P2 v2');
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().saving && /として保存しました/.test(document.getElementById('output-status').textContent));
    const status = await page.locator('#output-status').innerText();
    assert.match(status, /^以前の保存（v2）は届いていました。そのあとに v3 が保存されています（別の画面での保存）。いまの形を v4 として保存しました。/, '間の v3 は別の画面の版と言い、文が版番号と合う');
    assert.equal(ctl.posts, 3, '押した保存を 1 回送る');
    assert.deepEqual((await serverWork(id)).versions.map((v) => v.spec.name), ['P2 v2', 'P2 theirs', 'P2 v2', 'P2 v1'], '版は 1 つだけ増える');
    assert.equal((await formState(page)).dirty, false);
    assert.equal(await page.locator('#save').isVisible(), false, 'ボタンは塞がらず、保存済みなので出さない');
  } finally { await context.close(); }
});

test('p5. 前の試行（v2）だけ届き、後の試行は未確認。別の画面が、いまの形と同じ内容を v3 として足した。送らず「v3 と同じ内容です」と言い、変更なし', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    const { id, ctl } = await twoUnsure(page, 'P5');
    const mine = (await formState(page)).spec;
    const res = await fetch(`${server.url}/api/works/${id}/versions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: JSON.stringify({ spec: mine, source: 'manual', prompt: null, reply: null }) });
    assert.equal(res.status, 201);
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().saving && /いまの形は v3 と同じ内容です/.test(document.getElementById('output-status').textContent));
    assert.equal(ctl.posts, 2, '送らない');
    assert.equal((await serverWork(id)).versions.length, 3);
    assert.equal((await formState(page)).dirty, false);
  } finally { await context.close(); }
});

test('p6. 前の試行（v2）が届き、今回は 500（書かれない）。別の画面が v3 を足していた。結果不明の文に「そのあとに v3」を添える', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'P6 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    await page.locator('#close-output').tap();
    let posts = 0;
    let block = true;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST') {
        posts += 1;
        if (posts === 1) { await route.fetch(); return route.abort('connectionreset'); }
        if (posts === 2) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: 'サーバーで問題が起きました。' } }) });
      }
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && block ? route.abort('connectionreset') : route.fallback()));
    await rename(page, 'P6 A');
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    block = false;
    await otherTabAdds(id, 'P6 theirs', 150);
    await page.locator('#close-output').tap();
    await rename(page, 'P6 B');
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    const status = await page.locator('#output-status').innerText();
    assert.match(status, /以前の保存（v2）は届いていました。そのあとに v3 が保存されています（別の画面での保存）。/);
    assert.match(status, /結果を確認できませんでした/);
    // 見出しの読み上げ名「保存済みの版 3」は、「保存済みの版の番号」を言うだけで、自分が保存したとは言っていないため、変えていない
  } finally { await context.close(); }
});

test('p7. 別の画面が、いまの形と同じ内容を v3 として足していた（自分の版は v2）。文は v3 と同じ内容だと添え、見出し・書き出し名の v3 と食い違わない', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'P7 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    await page.locator('#close-output').tap();
    await rename(page, 'P7 mine');
    const mine = (await formState(page)).spec;
    let posts = 0;
    let injected = false;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST' && ++posts === 1) { await route.fetch(); return route.abort('connectionreset'); }
      return route.continue();
    });
    await page.route('**/api/works/*', async (route) => {
      if (route.request().method() === 'GET' && !injected) {
        injected = true;
        const res = await fetch(`${server.url}/api/works/${id}/versions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: JSON.stringify({ spec: mine, source: 'manual', prompt: null, reply: null }) });
        assert.equal(res.status, 201);
      }
      return route.fallback();
    });
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().saving && /いまの形は v3 と同じ内容です/.test(document.getElementById('output-status').textContent));
    const status = await page.locator('#output-status').innerText();
    assert.match(status, /そのあとに v3 が保存されています（別の画面での保存）。いまの形は v3 と同じ内容です。/);
    assert.equal((await formState(page)).dirty, false);
    assert.match(await page.locator('#output-target').innerText(), /v3（保存済み）/);
    await page.waitForFunction(() => !document.getElementById('export-stl').disabled);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-stl').tap()]);
    assert.match(download.suggestedFilename(), /-v3\.stl$/);
  } finally { await context.close(); }
});

test('p3. 版の追加が遅れて書かれ、送り直しは 409。読み直しの前に別の画面が v3 を足していた。v2 として保存されていたと言い、v3 とは言わない', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'P3 v1');
    await pressSave(page);
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    const id = (await formState(page)).workId;
    await page.locator('#close-output').tap();
    let captured = null;
    await page.route(SAVE_URL, (route) => {
      if (route.request().method() === 'POST' && !captured) { captured = { url: route.request().url(), body: route.request().postData() }; return route.fulfill({ status: 502, body: 'Bad Gateway' }); }
      return route.continue();
    });
    await rename(page, 'P3 mine');
    await pressSave(page);
    await unsureShown(page);
    assert.equal((await fetch(captured.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ORIGIN() }, body: captured.body })).status, 201);
    await otherTabAdds(id, 'P3 theirs', 150);
    // 最初の読み直しだけ古い答え（404）。送り直しは同じ版の id なので 409 → 読み直して採用する（先頭は他の画面の v3）
    let stale = true;
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && stale ? ((stale = false), route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { code: 'not_found', message: '作品が見つかりません。' } }) })) : route.fallback()));
    await pressSave(page);
    await page.waitForFunction(() => !window.__form.state().saving && /そのあとに v3/.test(document.getElementById('output-status').textContent));
    assert.match(await page.locator('#output-status').innerText(), /いまの形は v2 として保存されていました。/);
    await assertNotMistaken(page, { id, mineName: 'P3 mine', theirsSeq: 3 });
    assert.equal((await serverWork(id)).versions.length, 3);
  } finally { await context.close(); }
});

test('p4. 一覧が 3 件で、結果不明の作品より新しい作品が間にある。下書きの行の添え書きは、位置ではなく id で照合した作品の番号を言う', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'P4 mine');
    let posts = 0;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST') { posts += 1; if (posts === 1) { await route.fetch(); return route.abort('connectionreset'); } }
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await createWork('P4 other 2', 100);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await createWork('P4 other 3', 110);
    await page.locator('#close-output').tap();
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.draft-row');
    await page.waitForFunction(() => document.querySelectorAll('#work-list .work').length === 3);
    const row = await page.locator('.draft-row').innerText();
    assert.match(row, /No\. 001 として保存されていた可能性があります。/);
    const mineRow = await page.locator('#work-list .work', { hasText: 'P4 mine' }).locator('.label').innerText();
    assert.match(mineRow, /no\. 001/i, '指している番号は、結果不明の作品の行の番号');
  } finally { await context.close(); }
});

// ---------------------------------------------------------------- q. Issue #62 P3 の残件（接続の言い方・フォーカス・複数の別画面・トースト・一覧・破棄の確認）
const activeId = (page) => page.evaluate(() => document.activeElement?.id ?? null);
/** 保存済み（v1）の作品を作り、シートを閉じて、v2 の名前に替えたところまで進める。 */
async function savedThenEdited(page, tag) {
  await rename(page, `${tag} v1`);
  await pressSave(page);
  await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
  const id = (await formState(page)).workId;
  await page.locator('#close-output').tap();
  await rename(page, `${tag} v2`);
  return id;
}

test('q1. 保存の要求が届かず（通信断）、読み直しは通じた（作品が返る）: 「サーバーに接続できません」と言わず、オフラインの表示も出さない。保存ボタンへフォーカス（P3 A）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await savedThenEdited(page, 'Q1');
    let posts = 0;
    await page.route(SAVE_URL, (route) => { if (route.request().method() === 'POST') { posts += 1; return route.abort('connectionreset'); } return route.continue(); });
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    const status = await page.locator('#output-status').innerText();
    assert.doesNotMatch(status, /接続できません/, '読み直しは通じているので、接続できないとは言わない');
    assert.match(status, /^注意今回の保存の通信が途中で途切れました。\n保存の結果を確認できませんでした。/);
    assert.equal((await formState(page)).online, true, 'オフラインの表示を残さない');
    assert.notEqual(await page.locator('#ai-state').textContent(), 'オフライン', 'ヘッダー（状態の行 #ai-state）のオフライン表示も出さない');
    assert.equal(await activeId(page), 'save', 'フォーカスは保存ボタンへ');
    assert.equal(posts, 1, '自動の再送はしない');
  } finally { await context.close(); }
});

test('q1b. 保存の要求も読み直しも通じない（応答なし）: 今のまま「サーバーに接続できません。」とオフラインの表示。alert と保存ボタンへのフォーカスは変えない（P3 A）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await savedThenEdited(page, 'Q1b');
    await page.route(SAVE_URL, (route) => (route.request().method() === 'POST' ? route.abort('connectionreset') : route.continue()));
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    assert.match(await page.locator('#output-status').innerText(), /サーバーに接続できません。/);
    assert.equal((await formState(page)).online, false);
    assert.equal(await page.locator('#ai-state').textContent(), 'オフライン');
    assert.equal(await page.locator('#output-status').getAttribute('role'), 'alert');
    assert.equal(await activeId(page), 'save');
  } finally { await context.close(); }
});

test('q2. 保存が断られて（400）保存ボタンが残るとき、フォーカスを保存ボタンへ戻す。保存中に利用者がほかへ動かしていたら動かさない（P3 C）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await savedThenEdited(page, 'Q2');
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let reached;
    const held = new Promise((resolve) => { reached = resolve; });
    let count = 0;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      count += 1;
      reached();
      await gate;
      return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 'invalid', message: '保存できません。' } }) });
    });
    await pressSave(page);
    await held;
    release();
    await idle(page);
    assert.equal(await page.locator('#save').isVisible(), true);
    assert.equal(await activeId(page), 'save', '保存のあと、フォーカスが body に落ちない');
    assert.equal(await page.locator('#save').getAttribute('disabled'), null, '保存中の disabled は保存のあとに外れる');
    // 保存中にほかへ動かしたら、動かさない
    let release2;
    const gate2 = new Promise((resolve) => { release2 = resolve; });
    let reached2;
    const held2 = new Promise((resolve) => { reached2 = resolve; });
    await page.unroute(SAVE_URL);
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      reached2();
      await gate2;
      return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 'invalid', message: '保存できません。' } }) });
    });
    await page.locator('#save').tap();
    await held2;
    await page.evaluate(() => document.getElementById('close-output').focus());
    release2();
    await idle(page);
    assert.equal(await activeId(page), 'close-output', '利用者が動かしたフォーカスは動かさない');
    assert.equal(count, 1);
  } finally { await context.close(); }
});

for (const n of [2, 4]) {
  test(`q3-${n}. 読み直しの前に別の画面が ${n} 件の版を足した: 版を並べて言い、「最新の版（v${2 + n}）とは違います」と言う（P3 D）`, async () => {
    await clearWorks();
    const { context, page } = await openApp();
    try {
      const id = await savedThenEdited(page, `Q3-${n}`);
      let posts = 0;
      let injected = false;
      await page.route(SAVE_URL, async (route) => {
        if (route.request().method() === 'POST' && ++posts === 1) { await route.fetch(); return route.abort('connectionreset'); } // 書かれる。応答だけ失われる
        return route.continue();
      });
      await page.route('**/api/works/*', async (route) => {
        if (route.request().method() === 'GET' && !injected) { injected = true; for (let i = 0; i < n; i += 1) await otherTabAdds(id, `Q3 theirs ${i}`, 150 + i); }
        return route.fallback();
      });
      await pressSave(page);
      await page.waitForFunction(() => !window.__form.state().saving && /そのあとに/.test(document.getElementById('output-status').textContent));
      const status = await page.locator('#output-status').innerText();
      const expected = n === 2 ? 'そのあとに v3・v4 が保存されています（別の画面での保存）。' : 'そのあとに v3〜v6 の 4 件が保存されています（別の画面での保存）。';
      assert.ok(status.includes(expected), status);
      assert.ok(status.includes(`いまの形は最新の版（v${2 + n}）とは違います。`), status);
      assert.equal((await serverWork(id)).versions.length, 2 + n, '自動の再送・上書きはしない');
      assert.equal(posts, 1);
    } finally { await context.close(); }
  });
}

test('q4. 別の作品へ移ったあとの保存の知らせ: 読み直しで分かったときは「保存されていました」、前の試行が届いていたときは「前回の保存（v2）は届いていました」（P3 E）', async () => {
  await clearWorks();
  const idE = await createWork('Q4 作品 E', 141);
  const { context, page } = await openApp();
  try {
    await savedThenEdited(page, 'Q4');
    // (a) 応答は失われたが書かれていた。待つ間に別の作品を開く
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let reached;
    const held = new Promise((resolve) => { reached = resolve; });
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await route.fetch();
      reached();
      await gate;
      return route.abort('connectionreset');
    });
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await held;
    await page.locator('#close-output').tap();
    await openFromList(page, 'Q4 作品 E', { confirm: true });
    release();
    await waitToast(page, /として保存されていました/);
    assert.match(await toastText(page), /^「Q4 v2」は v2 として保存されていました。$/);
    assert.equal(await page.locator('#toast').getAttribute('role'), 'status');
    assert.equal((await formState(page)).workId, idE, '画面の作品は動かさない');
    await page.unroute(SAVE_URL);
    // (b) 前の試行が届いていて、今回の保存の応答を待つ間に別の作品を開く
    await openFromList(page, 'Q4 v2', { confirm: false });
    await rename(page, 'Q4 v3');
    let posts = 0;
    let block = true;
    let release2;
    const gate2 = new Promise((resolve) => { release2 = resolve; });
    let reached2;
    const held2 = new Promise((resolve) => { reached2 = resolve; });
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      posts += 1;
      if (posts === 1) { await route.fetch(); return route.abort('connectionreset'); }
      reached2();
      await gate2;
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' && block ? route.abort('connectionreset') : route.fallback()));
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    block = false;
    await page.locator('#close-output').tap();
    await rename(page, 'Q4 v4');
    await pressSave(page);
    await held2;
    await page.locator('#close-output').tap();
    await openFromList(page, 'Q4 作品 E', { confirm: true });
    release2();
    await waitToast(page, /前回の保存/);
    assert.match(await toastText(page), /^「Q4 v4」: 前回の保存（v3）は届いていました。いまの形を v4 として保存しました。$/);
  } finally { await context.close(); }
});

test('q5. 作品一覧: 結果不明の作品の行（いまの画面の入れ物でなくても）に「この画面での保存を未確認」。下書きの行は「この画面での保存が No. 001 として…」（P3 F）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await savedThenEdited(page, 'Q5');
    await page.route(SAVE_URL, (route) => (route.request().method() === 'POST' ? route.abort('connectionreset') : route.continue()));
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    await page.locator('#close-output').tap();
    await page.locator('#open-collection').tap();
    await page.waitForFunction(() => document.querySelectorAll('#work-list .work').length === 1);
    assert.equal(await page.locator('#work-list .work .label').first().textContent(), 'No. 001 ・ 編集中 ・ この画面での保存を未確認');
  } finally { await context.close(); }
});

test('q5b. 新しい作品の保存が結果不明のまま: 下書きの行は「この画面での保存が No. 001 として保存されていた可能性があります。」、作品の行に「この画面での保存を未確認」（P3 F）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'Q5b mine');
    let posts = 0;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST' && ++posts === 1) { await route.fetch(); return route.abort('connectionreset'); }
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    await page.locator('#close-output').tap();
    await page.locator('#open-collection').tap();
    await page.waitForSelector('.draft-row');
    await page.waitForFunction(() => document.querySelectorAll('#work-list .work').length === 1);
    assert.match(await page.locator('.draft-row').innerText(), /この画面での保存が No\. 001 として保存されていた可能性があります。「確かめて保存」で確かめられます。/);
    assert.equal(await page.locator('#work-list .work .label').first().textContent(), 'No. 001 ・ この画面での保存を未確認');
  } finally { await context.close(); }
});

test('q6. 保存の結果を確かめていない変更を破棄するときの確認は、保存されていたかもしれないことと作品一覧を言う（P3 H）。確かめていない変更が無いときは今の文', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    await rename(page, 'Q6 mine');
    await page.locator('#open-collection').tap();
    await page.evaluate(() => document.getElementById('new-work').click());
    await page.waitForSelector('#confirm[open]');
    assert.equal(await page.locator('#confirm-text').innerText(), '保存していない変更があります。\n破棄すると、いまの形は元に戻せません。');
    await page.locator('#confirm-cancel').tap();
    await page.locator('#close-collection').tap().catch(() => {});
    await page.evaluate(() => document.getElementById('collection').close());
    let posts = 0;
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() === 'POST' && ++posts === 1) { await route.fetch(); return route.abort('connectionreset'); }
      return route.continue();
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    await page.locator('#close-output').tap();
    await page.locator('#open-collection').tap();
    await page.evaluate(() => document.getElementById('new-work').click());
    await page.waitForSelector('#confirm[open]');
    assert.equal(await page.locator('#confirm-text').innerText(), '保存の結果を確かめていない変更があります。\n破棄すると、この画面の形は元に戻せません（確かめていない保存が届いていた場合は、その時点の形が作品一覧に残っています）。');
    assert.equal(await page.locator('#confirm-ok').innerText(), '変更を破棄する');
    await page.locator('#confirm-cancel').tap();
  } finally { await context.close(); }
});

test('q7. 結果不明の作品とは別の作品の保存が成功しても、その作品の「この画面での保存を未確認」は消えない（P3 レビュー 2）', async () => {
  await clearWorks();
  const idE = await createWork('Q7 作品 E', 141);
  const { context, page } = await openApp();
  try {
    await savedThenEdited(page, 'Q7');
    await page.route(SAVE_URL, (route) => (route.request().method() === 'POST' ? route.abort('connectionreset') : route.continue()));
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await pressSave(page);
    await unsureShown(page);
    await idle(page);
    await page.locator('#close-output').tap();
    await page.unroute(SAVE_URL);
    await page.unroute('**/api/works/*');
    await openFromList(page, 'Q7 作品 E', { confirm: true });
    await rename(page, 'Q7 E edited');
    await saveFromSheet(page);
    await page.waitForFunction(() => window.__form.state().versions === 2 && !window.__form.state().dirty);
    assert.equal((await formState(page)).workId, idE);
    await page.locator('#close-output').tap();
    await page.locator('#open-collection').tap();
    await page.waitForFunction(() => document.querySelectorAll('#work-list .work').length === 2);
    const labels = await page.locator('#work-list .work', { hasText: 'Q7 v1' }).locator('.label').textContent();
    assert.match(labels, /この画面での保存を未確認/, '別の作品の保存の成功で消さない');
    assert.doesNotMatch(await page.locator('#work-list .work', { hasText: 'Q7 E edited' }).locator('.label').textContent(), /未確認/);
  } finally { await context.close(); }
});

test('q8. 保存中に利用者がシート内の別のボタンへフォーカスを動かしていたら、成功でも結果不明でも奪わない（P3 レビュー 7）', async () => {
  await clearWorks();
  const { context, page } = await openApp();
  try {
    // 成功
    await rename(page, 'Q8 ok');
    const hold = await holdSave(page);
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await hold.held;
    await page.evaluate(() => document.getElementById('output-quality-open').focus());
    assert.equal(await activeId(page), 'output-quality-open');
    hold.release();
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    await idle(page);
    assert.equal(await activeId(page), 'output-quality-open', '成功のとき、利用者が動かしたフォーカスは奪わない');
    // 結果不明
    await page.locator('#close-output').tap();
    await rename(page, 'Q8 unsure');
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let reached;
    const held = new Promise((resolve) => { reached = resolve; });
    await page.route(SAVE_URL, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      reached();
      await gate;
      return route.abort('connectionreset');
    });
    await page.route('**/api/works/*', (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.fallback()));
    await pressSave(page);
    await held;
    await page.evaluate(() => document.getElementById('output-quality-open').focus());
    release();
    await unsureShown(page);
    await idle(page);
    assert.equal(await activeId(page), 'output-quality-open', '結果不明のとき、利用者が動かしたフォーカスは奪わない');
  } finally { await context.close(); }
});
