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
const unexpected = (problems) => problems.filter((p) => !/Failed to load resource.*status of 500/.test(p));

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
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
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
    assert.match(await page.locator('#output-status').innerText(), /下書きとして残っています/);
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
    assert.match(await page.locator('#output-status').innerText(), /下書きとして残っています/);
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
    await waitToast(page, /前の作品の保存の結果を確認できませんでした/);
    await settled(page);
    assert.match(await page.locator('#toast').getAttribute('class'), /\berror\b/, '失敗として知らせる');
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
    await waitToast(page, /前の作品の保存の結果を確認できませんでした/);
    await settled(page);
    assert.match(await page.locator('#toast').getAttribute('class'), /\berror\b/);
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
    await waitToast(page, /前の作品の保存の結果を確認できませんでした/);
    await settled(page);
    assert.match(await page.locator('#toast').getAttribute('class'), /\berror\b/);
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
    await page.route('**/api/works', async (route) => (route.request().method() === 'GET' && readsBlocked ? route.abort('connectionreset') : route.fallback()));
    await page.locator('#open-output').tap();
    await page.locator('#save').tap();
    await waitStatus(page, /結果を確認できませんでした/);
    const status = await page.locator('#output-status').innerText();
    assert.doesNotMatch(status, /保存できませんでした|保存に失敗/, '書かれているかもしれないので、失敗と言い切らない');
    assert.match(status, /下書きとして残っています/);
    assert.equal((await formState(page)).workId, null);
    assert.equal((await formState(page)).dirty, true);
    assert.equal((await snapshot()).size, before + 1, 'サーバーには書かれている');
    // 読み直せるようになってから保存し直す: 書かれていたものを採用し、新しい作品は増えない
    readsBlocked = false;
    await page.locator('#save').tap();
    await page.waitForFunction(() => window.__form.state().workId !== null && !window.__form.state().dirty);
    assert.equal((await snapshot()).size, before + 1, '二重に保存されない');
    assert.match(await page.locator('#output-status').innerText(), /v1 として保存しました/);
    assert.deepEqual(problems.filter((p) => !/ERR_|Failed to load resource/.test(p)), []);
  } finally { await context.close(); }
});
