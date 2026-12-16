// 「作品に保存」（C-3b）の通し確認: iPhone 相当の画面で、パネルの「作品に保存」の欄 → 保存 → 作品一覧・履歴・書き出し名に反映される。
// 実サーバー（一時ポート・メモリ上の DB・モック）に対して行い、失敗の再現にだけ route を使う。鍵・外部通信なし。Chromium による模擬で、実機 Safari の確認ではない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';
import { openDb } from '../server/db.js';
import { defaultSpec } from '../shared/spec.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
const SMALL = { width: 320, height: 568 };

let server;
let browser;
let dir;
let rdb; // 試験が「違う確認結果で保存された版」を作るために、同じ DB ファイルを書き換える（サーバーと別の接続）
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'form-save-e2e-'));
  const file = path.join(dir, 'form.sqlite');
  server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: file }, { log: () => {} });
  rdb = openDb(file);
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  rdb?.close();
  await server?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const FORBIDDEN = /確定|下書き|token/i;
const json = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const post = async (path, body) => { const res = await fetch(`${server.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, data: await res.json() }; };
const getJson = async (path) => (await fetch(`${server.url}${path}`)).json();
const tokenOf = async (assetId) => (await getJson(`/api/gen/assets/${assetId}`)).asset.version.token;
const putOps = async (assetId, operations) => { const baseToken = await tokenOf(assetId); const res = await fetch(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations, baseToken }) }); assert.equal(res.status, 200); return tokenOf(assetId); };
const SCALE = [{ op: 'scale', axis: 'z', to: 100 }];
const meshWorks = async (assetId) => (await getJson(`/api/gen/mesh-works?limit=50${assetId ? `&asset=${assetId}` : ''}`)).works;

let jobs = 0;
/** 資産を 1 つ作る。sized: 大きさ（mm）を決める（確定版になる）。名前は指示の文から付く。 */
async function makeAsset({ sized = true, ops = null } = {}) {
  jobs += 1;
  const made = await post('/api/gen/jobs', { prompt: `保存の試験 ${jobs}`, providerId: 'mock-creative', idempotencyKey: `e2e-save-${String(jobs).padStart(4, '0')}` });
  const assetId = made.data.job.assetId;
  if (ops ?? sized) await putOps(assetId, ops ?? SCALE);
  return assetId;
}

async function openApp(viewport = null) {
  const context = await browser.newContext(viewport ? { ...iphone, viewport, screen: viewport } : iphone);
  const page = await context.newPage();
  const problems = [];
  const requests = [];
  const saves = []; // POST /save の本文
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error' && !/status of (4\d\d|5\d\d)|ERR_FAILED|ERR_CONNECTION|ERR_ABORTED/.test(message.text())) problems.push(`console: ${message.text()}`); });
  page.on('request', (request) => {
    const { pathname, search } = new URL(request.url());
    if (pathname.startsWith('/api/gen/') || pathname === '/api/works') requests.push(`${request.method()} ${pathname}${search}`);
    if (request.method() === 'POST' && pathname.endsWith('/save')) saves.push(JSON.parse(request.postData()));
  });
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { context, page, problems, requests, saves };
}

const ready = (page) => page.waitForSelector('#mesh-ops[data-state=ready]');
const box = (page) => page.locator('#ops-work-box');
const text = (page) => page.locator('#ops-work-text').innerText();
/** 保存先の確認が終わる（「確かめています…」でなくなる）まで待つ */
const settled = (page) => page.waitForFunction(() => !document.getElementById('ops-work-box').hidden && !/確かめています/.test(document.getElementById('ops-work-text').innerText));

/** 「生成したメッシュ」の一覧から資産を開く（大きさ・加工のパネルまで）。 */
async function openAsset(page, assetId) {
  await page.locator('#open-collection').tap();
  await page.locator('#open-assets').tap();
  await page.waitForSelector(`#assets .asset-row[data-id="${assetId}"] button.open`);
  await page.locator(`#assets .asset-row[data-id="${assetId}"] button.open`).tap();
  await ready(page);
}
async function openReady(page, assetId) {
  await openAsset(page, assetId);
  await settled(page);
}
const saveButton = (page) => page.locator('#ops-work-save');
/** 保存を押す（押すまでの確認と、押したあとの結果が出るまで）。 */
async function pressSave(page) {
  assert.equal(await saveButton(page).isVisible(), true, '保存のボタンが見える');
  await saveButton(page).tap();
}
const resultText = (page) => page.locator('#ops-result').innerText();
const waitResult = (page, re) => page.waitForFunction((src) => new RegExp(src).test(document.getElementById('ops-result').innerText), re.source);
const addOrient = async (page, up) => {
  await page.locator('#ops-kind').selectOption('orient');
  await page.locator('#ops-up').selectOption(up);
  await page.locator('#ops-add-orient').tap();
  await page.waitForFunction(() => document.getElementById('mesh-ops').dataset.state === 'ready' && !document.getElementById('mesh-ops').hasAttribute('aria-busy'));
};

/** この資産の作品がサーバーにできるまで待つ（ブラウザの外から確かめる）。 */
async function waitSaved(assetId) {
  for (let i = 0; i < 100; i += 1) {
    if ((await meshWorks(assetId)).length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail('保存が届かなかった');
}

/**
 * 保存の要求はサーバーへ届けたうえで、応答だけをブラウザの手前で止める（release で解放）。
 * 要求そのものを止めると（route.continue を待たせると）、パネルを閉じたときの画面側の中断（AbortController）が先に済み、
 * 要求がサーバーへ出ないことがある（CPU を使い切る負荷をかけた実測で、15 回中 9 回）。それは「要求が届かなかった場合」で、この試験の対象は「届いたが応答を受け取る前に閉じた場合」。
 * reached: 要求がサーバーに届いて保存が済んだ（この時点で閉じれば、応答を待つ間に閉じたことになる）。
 */
async function holdSaveResponse(page) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let arrived;
  const reached = new Promise((resolve) => { arrived = resolve; });
  await page.route('**/save', async (route) => {
    const res = await route.fetch();
    arrived();
    await gate;
    await route.fulfill({ response: res }).catch(() => {}); // 画面が中断したあとは、応答を渡せない（それでよい）
  });
  return { reached, release };
}

let designed = false;
const ensureDesign = async () => { if (!designed) { designed = true; const r = await post('/api/works', { spec: defaultSpec(), source: 'manual', prompt: null, reply: null }); assert.ok(r.data.work?.id); } };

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

test('7. 保存中にパネルを閉じると、保存できたかは開き直すと分かる旨を知らせる。応答では何も書き換えない。開き直すと事実が見える', async () => {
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

const toastText = (page) => page.locator('#toast, .toast').allInnerTexts().then((a) => a.join('\n'));
const RESTATE_UNSURE_TOAST = /^注意\s*設計に戻りました。再保存は、保存できたか分かりません。この形を開き直すと、作品の最新の版を読み直します。/; // 再保存の印のときは、どの保存の話かを言う
const UNSURE_TOAST = /^注意\s*設計に戻りました。保存できたかは分かりません。もう一度開いて保存を押しても、版は重複しません。/;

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

/** 前の通知の文が残って、新しい通知と取り違えないように消す（試験の DOM 操作だけ） */
const clearToast = (page) => page.evaluate(() => { const t = document.getElementById('toast'); t.hidden = true; t.replaceChildren(); });
const backToDesign = async (page) => { await page.locator('#gen-back').tap(); await page.waitForFunction(() => /設計に戻りました。/.test(document.body.innerText)); };
const reopen = async (page) => { await page.locator('#gen-ops').tap(); await ready(page); };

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

/** 保存の要求をサーバーへ通したあと、応答を失わせる前に fn（別の画面の操作）を行う。mode: 'cut'（切断）| 数値（その status の JSON 本文つき応答） */
async function loseResponseAfter(page, fn, mode = 'cut', reach = true) {
  await page.route('**/save', async (route) => {
    if (reach) await route.fetch();
    await fn();
    if (mode === 'cut') await route.abort('connectionreset'); else await route.fulfill(json(mode, { error: { code: 'bad_gateway', message: 'サーバーの文' } }));
  });
}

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

test('8. 保存先が分からないときは保存を出さない（POST は 0 回）。「もう一度確かめる」で読み直せる。workId: null に倒さない', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  assert.equal(first.status, 201);
  const { context, page, problems, saves } = await openApp();
  try {
    await page.route('**/api/gen/mesh-works?*', (route) => route.fulfill(json(500, { error: { code: 'internal', message: 'x' } })));
    await openAsset(page, assetId);
    await settled(page);
    assert.equal(await text(page), '保存先を確かめられませんでした。');
    assert.equal(await saveButton(page).isVisible(), false);
    assert.equal(await page.locator('#ops-work-recheck').isVisible(), true);
    // 保存先が分からない間は、「作品に保存できます」とは言わない（書き出しだけ。パネル・ステージ・ドックで同じ）
    assert.equal(await page.locator('#ops-save').innerText(), 'STL / GLB を書き出せます');
    assert.equal(await page.locator('#stage').getAttribute('aria-label'), '3D プレビュー（模擬の形。STL / GLB を書き出せます）');
    await page.locator('#close-ops').tap();
    assert.equal(await page.locator('#gen-dock-status').innerText(), 'STL / GLB を書き出せます');
    await page.locator('#gen-ops').tap();
    await ready(page);
    await settled(page);
    await addOrient(page, '+x'); // 形を変えても、保存先が分からないうちは保存を出さない
    assert.equal(await saveButton(page).isVisible(), false);
    assert.equal(saves.length, 0);
    await page.unroute('**/api/gen/mesh-works?*');
    await page.locator('#ops-work-recheck').tap();
    await page.waitForFunction(() => /に v2 として残します/.test(document.getElementById('ops-work-text').innerText));
    assert.equal(await saveButton(page).innerText(), 'v2 として保存');
    await pressSave(page);
    await waitResult(page, /を v2 として作品に保存しました。/);
    assert.deepEqual(saves.map((s) => [s.workId === null, s.baseSeq]), [[false, 1]], '作品に追記した（新しい作品は作らない）');
    assert.equal((await meshWorks(assetId)).length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('9. すでに作品がある資産に新規として送ってしまう状況（work_exists）: 保存せず、その作品に版として保存する導線を出す', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  assert.equal(first.status, 201);
  const workId = first.data.work.id;
  await putOps(assetId, [...SCALE, { op: 'orient', up: '+x' }]);
  const { context, page, problems, saves } = await openApp();
  try {
    // 保存先の読み取りが「作品なし」と答える（読み取りの古さ・別の画面との行き違いの再現）
    await page.route('**/api/gen/mesh-works?*', (route) => route.fulfill(json(200, { works: [], more: false })));
    await openReady(page, assetId);
    assert.equal(await text(page), '新しい作品として作品一覧に入ります。');
    await page.unroute('**/api/gen/mesh-works?*');
    await pressSave(page);
    await waitResult(page, /この形の作品がすでにあります。/);
    assert.match(await resultText(page), /^注意この形の作品がすでにあります。作品には保存していません。この作品に版として保存できます。もう一度押すと保存できます。$/);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].workId, null);
    assert.equal((await meshWorks(assetId)).length, 1, '2 つ目の作品は作られない');
    assert.equal(await saveButton(page).innerText(), 'v2 として保存');
    await pressSave(page);
    await waitResult(page, /を v2 として作品に保存しました。/);
    assert.deepEqual(saves.at(-1), { token: await tokenOf(assetId), workId, baseSeq: 1 });
    assert.equal((await meshWorks(assetId)).length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('10. サーバーの断り: 422 not_confirmed / 422 not_exportable / 404 / 504 task_timeout / 500 / 応答の形が違う、のどれでも成功とは言わず、固定の文だけを出す', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    const fail = async (status, code, message = 'サーバーの文 <b>x</b>') => { await page.unroute('**/save'); await page.route('**/save', (route) => route.fulfill(json(status, { error: { code, message } }))); };
    const press = async (re) => { await pressSave(page); await waitResult(page, re); };

    await fail(422, 'not_confirmed');
    await press(/書き出せることを確かめ直してから保存してください。作品には保存していません。/);
    assert.equal(await page.locator('#ops-work-recheck').isVisible(), true, '次の操作（もう一度確かめる）が出る');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /サーバーの文|<b>/);
    await page.locator('#ops-work-recheck').tap();
    await ready(page);
    await settled(page);

    await fail(422, 'not_exportable');
    await press(/作品には保存していません。/);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /サーバーの文/);
    assert.doesNotMatch(await resultText(page), /保存しました/);

    await fail(504, 'task_timeout');
    await press(/時間内に終わりませんでした。.*作品には保存していません。/);

    await fail(404, 'not_found');
    await press(/保存先の作品か形が見つかりません。作品には保存していません。/);

    await fail(500, 'internal');
    await press(/^注意サーバーがエラーを返しました。読み直したところ、いまのところ作品には見当たりません（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。$/); // 5xx は書いた後にも返り得るので、「作品にない」を事実の断定にしない
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /サーバーの文|保存しました/);

    // 応答の形が違う（200 だが想定と違う）: 保存したとは言わず、作品を読み直して事実を言う
    await page.unroute('**/save');
    await page.route('**/save', (route) => route.fulfill(json(201, { ok: true })));
    await press(/通信が途切れたため、保存できたか分かりません。読み直したところ、いまのところ作品には見当たりません（サーバーで処理が続いている場合があります）。/); // 応答の形が違う: 書いたかどうかはサーバーの応答からは分からない。「保存されていませんでした」と断定しない
    assert.doesNotMatch(await resultText(page), /保存されていませんでした/);
    assert.doesNotMatch(await resultText(page), /として作品に保存しました/);
    assert.equal((await meshWorks(assetId)).length, 0);
    assert.ok(saves.length >= 6);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), FORBIDDEN);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('11. 応答の版の token が送った token と違えば「保存しました」と言わない（再読み込みで事実を確かめる）', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    await page.route('**/save', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.version.token = 'f'.repeat(64); // 別の版の応答（サーバーは実際には保存した）
      await route.fulfill({ response: res, json: body });
    });
    await pressSave(page);
    await waitResult(page, /通信が途切れましたが、読み直したところ/);
    assert.doesNotMatch(await resultText(page), /として作品に保存しました/);
    assert.match(await resultText(page), /読み直したところ、同じ加工の版が作品の v1 として保存済みです。/, '履歴にある事実（作品を読み直した結果）を言う');
    assert.doesNotMatch(await resultText(page), /保存されていました/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('11b. 応答の版の assetId が違えば「保存しました」と言わない（再読み込みで事実を確かめる）', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    await page.route('**/save', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.version.assetId = '00000000-0000-4000-8000-000000000000'; // 別の資産の応答（サーバーは実際には保存した）
      await route.fulfill({ response: res, json: body });
    });
    await pressSave(page);
    await waitResult(page, /通信が途切れましたが、読み直したところ/);
    assert.doesNotMatch(await resultText(page), /として作品に保存しました/);
    assert.match(await resultText(page), /読み直したところ、同じ加工の版が作品の v1 として保存済みです。/, '履歴にある事実（作品を読み直した結果）を言う');
    assert.doesNotMatch(await resultText(page), /保存されていました/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('12. 保存したあとの書き出し名に版の番号が付く（<名前>-v1-mock.stl）。保存していない形（別の加工のあと）には付かない', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    await pressSave(page);
    await waitResult(page, /を v1 として作品に保存しました。/);
    // ファイル名は結果の文で確かめる（日本語の名前は、Chromium の模擬では suggestedFilename が 'download' になる。既存の deliverFile の挙動で、実機は未確認）
    const name = `保存の試験 ${jobs}`;
    await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    await waitResult(page, /-v1-mock\.stl を書き出しました/);
    assert.match(await resultText(page), new RegExp(`^${name}-v1-mock\\.stl を書き出しました（模擬の形。.* mm。作品の v1 と同じ形）。`));
    await addOrient(page, '+x');
    await Promise.all([page.waitForEvent('download'), page.locator('#ops-export-stl').tap()]);
    await waitResult(page, /-mock\.stl を書き出しました/);
    assert.doesNotMatch(await resultText(page), /-v1-|作品の v1/, '作品の版と同じ形でなければ版の番号は付けない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('13. 文言: 保存できるので「保存はできません」「作品には保存されません」「作品には入りません」は出ない。確かめていない形は作品に保存できるとは言わない', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    const body = await page.locator('#mesh-ops').innerText();
    assert.doesNotMatch(body, /保存はできません|作品には保存されません|作品には入りません/);
    assert.match(await page.locator('#ops-save').innerText(), /^作品に保存・STL \/ GLB の書き出しができます$/);
    assert.equal(await page.locator('#ops-foot').innerText().then((t) => t.includes('作品に保存していない形も、作品一覧の「生成したメッシュ」から開き直せます。')), true);
    assert.equal(await page.locator('#stage').getAttribute('aria-label'), '3D プレビュー（模擬の形。作品に保存・STL / GLB の書き出しができます）');
    assert.doesNotMatch(body, FORBIDDEN);
    await page.locator('#close-ops').tap();
    assert.match(await page.locator('#gen-dock-status').innerText(), /作品に保存・STL \/ GLB の書き出しができます/);
    assert.doesNotMatch(await page.locator('#gen-dock').innerText(), FORBIDDEN);
    await page.locator('#gen-back').tap();
    assert.match(await page.locator('.toast, #toast, [role=status]').allInnerTexts().then((a) => a.join('\n')), /設計に戻りました。/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('14. 保存済みの形から設計に戻ると「保存していません」とは言わない。保存していない形では従来どおり言う', async () => {
  const saved = await makeAsset();
  const unsaved = await makeAsset();
  assert.equal((await post(`/api/gen/assets/${saved}/save`, { token: await tokenOf(saved), workId: null })).status, 201);
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, saved);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    const toast = (p) => p.locator('#toast, .toast').allInnerTexts().then((a) => a.join('\n'));
    await page.waitForFunction(() => /設計に戻りました。/.test(document.body.innerText));
    assert.doesNotMatch(await toast(page), /作品に保存していません/);
    await page.waitForTimeout(100);
    await openReady(page, unsaved);
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await page.waitForFunction(() => /模擬の形は作品に保存していません。/.test(document.body.innerText));
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`15. ${label}: 保存の欄（本文・結果・履歴）が横にはみ出さず、押せる要素は 44px 以上。キーボードで押せる`, async () => {
    const assetId = await makeAsset();
    const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
    assert.equal(first.status, 201);
    await putOps(assetId, [...SCALE, { op: 'orient', up: '+x' }]);
    const { context, page, problems, saves } = await openApp(viewport);
    try {
      await openReady(page, assetId);
      await box(page).scrollIntoViewIfNeeded();
      const metrics = () => page.evaluate(() => {
        const panel = document.getElementById('mesh-ops');
        const out = [];
        for (const sel of ['#ops-work-save', '#ops-work-recheck', '#ops-export-stl', '#ops-export-glb', '#ops-history-title']) {
          const el = document.querySelector(sel);
          if (!el || el.offsetParent === null) continue;
          const r = el.getBoundingClientRect();
          out.push([sel, Math.round(r.height), Math.round(r.right)]);
        }
        const body = document.querySelector('#mesh-ops .ops-body');
        return { out, scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, bodyScroll: body.scrollWidth, bodyClient: body.clientWidth, panelRight: panel.getBoundingClientRect().right };
      });
      let m = await metrics();
      for (const [sel, height] of m.out) assert.ok(height >= 44, `${sel} の高さ ${height}`);
      assert.ok(m.out.some(([sel]) => sel === '#ops-work-save'), '保存のボタンが見える');
      assert.ok(m.scroll <= m.client && m.bodyScroll <= m.bodyClient + 1, `横スクロールなし ${JSON.stringify(m)}`);
      // キーボード: フォーカスして Enter で押せる（読み上げの名前はボタンの文字）
      assert.equal(await saveButton(page).evaluate((el) => el.tagName), 'BUTTON');
      await saveButton(page).focus();
      await page.keyboard.press('Enter');
      await waitResult(page, /を v2 として作品に保存しました。/);
      assert.equal(saves.length, 1);
      m = await metrics();
      assert.ok(m.scroll <= m.client && m.bodyScroll <= m.bodyClient + 1, `保存後も横スクロールなし ${JSON.stringify(m)}`);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'ops-work-title', '押したボタンが消えたあとは、欄の見出しへフォーカスが移る');
      // 保存後も、欄の見出しが本文の領域の外へ出ない（320 幅でも、見出しから結果の文まで見える）
      const inside = await page.evaluate(() => { const t = document.getElementById('ops-work-title').getBoundingClientRect(); const b = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect(); return { top: t.top, bodyTop: b.top, bottom: t.bottom, bodyBottom: b.bottom }; });
      assert.ok(inside.top >= inside.bodyTop - 1 && inside.bottom <= inside.bodyBottom + 1, `保存後も欄の見出しが見える ${JSON.stringify(inside)}`);
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('16. 保存の欄は読み上げに優しい: 結果は #ops-result だけが live 領域（欄の中の複写は aria-hidden）。保存先を確かめている間・保存中は状態を言う', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    assert.equal(await page.locator('#ops-result').getAttribute('aria-live'), 'polite');
    assert.equal(await page.locator('#ops-work-result').getAttribute('aria-hidden'), 'true');
    assert.equal(await page.locator('#ops-work-box').getAttribute('aria-labelledby'), 'ops-work-title');
    assert.equal(await page.locator('#ops-work-box [aria-live]').count(), 0, '欄の中に live 領域を作らない（二重に読ませない）');
    await pressSave(page);
    await waitResult(page, /を v1 として作品に保存しました。/);
    assert.equal(await page.locator('#ops-work-result').isVisible(), true);
    assert.match(await page.locator('#ops-work-result').innerText(), /v1 として作品に保存しました。/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [label, viewport] of [['390×844', null], ['320×568', SMALL]]) {
  test(`17. ${label}: ドックの状態の文（保存済み・保存先の確認失敗）が、大きさ・加工の入口に重ならず、横にはみ出さない`, async () => {
    const saved = await makeAsset();
    const unknown = await makeAsset();
    assert.equal((await post(`/api/gen/assets/${saved}/save`, { token: await tokenOf(saved), workId: null })).status, 201);
    const { context, page, problems } = await openApp(viewport);
    try {
      const measure = () => page.evaluate(() => {
        const rect = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
        return { status: rect('#gen-dock-status'), ops: rect('#gen-ops'), back: rect('#gen-back'), scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, text: document.getElementById('gen-dock-status').innerText };
      });
      const apart = (a, b) => a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5;
      await openReady(page, saved);
      await page.locator('#close-ops').tap();
      let m = await measure();
      assert.equal(m.text, '作品の v1 として保存済み・STL / GLB を書き出せます');
      assert.ok(apart(m.status, m.ops) && apart(m.status, m.back), `保存済み: ドックの文が入口・戻るに重ならない ${JSON.stringify(m)}`);
      assert.ok(m.scroll <= m.client, '横スクロールなし');
      await page.locator('#gen-back').tap();
      await page.route('**/api/gen/mesh-works?*', (route) => route.fulfill(json(500, { error: { code: 'internal', message: 'x' } })));
      await openReady(page, unknown);
      await page.locator('#close-ops').tap();
      m = await measure();
      assert.equal(m.text, 'STL / GLB を書き出せます');
      assert.ok(apart(m.status, m.ops) && apart(m.status, m.back), `確認失敗: ドックの文が入口・戻るに重ならない ${JSON.stringify(m)}`);
      assert.ok(m.scroll <= m.client, '横スクロールなし');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('18. 409 version_mismatch / 500 asset_broken / 500 version_broken: サーバーの文を出さず、固定の文と次の操作を示す。保存済みとは言わず、自動では送り直さない', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    const fail = async (status, code) => { await page.unroute('**/save'); await page.route('**/save', (route) => route.fulfill(json(status, { error: { code, message: 'サーバーの文 <b>x</b>' } }))); };
    const press = async (re) => { await pressSave(page); await waitResult(page, re); };

    await fail(409, 'version_mismatch');
    await press(/保存済みの版と、いまの形の確認結果が一致しません。作品には保存していません。作品を開き直して確かめてください。$/);
    assert.equal(saves.length, 1);
    await page.waitForTimeout(300);
    assert.equal(saves.length, 1, '自動では送り直さない');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /サーバーの文|<b>|保存しました|保存されていました/);
    assert.equal((await meshWorks(assetId)).length, 0);

    await fail(500, 'asset_broken');
    await press(/この形の元のデータが不正なため、保存できません。作品には保存していません。設計に戻って作り直してください。$/);
    assert.equal(saves.length, 2);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /サーバーの文|<b>|保存しました|保存されていました/);

    await fail(500, 'version_broken');
    await press(/作品の保存済みの版を読めませんでした。読み直したところ、いまのところ作品には見当たりません（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。$/); // 書いた後に読み直して失敗し得る 500: 断定しない
    assert.equal(saves.length, 3);
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /サーバーの文|<b>|保存しました|保存されていました/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('19. 保存の待ち中にパネルを閉じて別の資産を開く: あとから届いた保存の応答で、別の資産の表示を書き換えない', async () => {
  const first = await makeAsset();
  const second = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, first);
    const { reached, release } = await holdSaveResponse(page);
    await saveButton(page).tap();
    await reached;
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    await openReady(page, second);
    const before = await text(page);
    assert.equal(before, '新しい作品として作品一覧に入ります。');
    release();
    await waitSaved(first);
    await page.waitForTimeout(400);
    assert.equal(await text(page), before, '別の資産の保存の欄は変わらない');
    assert.doesNotMatch(await resultText(page), /保存しました|保存されていました/);
    assert.equal((await meshWorks(second)).length, 0);
    assert.equal(saves.length, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

/** 作品 workId の版 seq の確認結果（写し）を書き換える（列の shape も写しと揃える）。「違う確認結果で保存された版」を作る。 */
const rewrite = (workId, seq, edit) => {
  const row = rdb.prepare('SELECT id, snapshot_json FROM mesh_versions WHERE work_id = ? AND seq = ?').get(workId, seq);
  const snap = JSON.parse(row.snapshot_json);
  edit(snap);
  rdb.prepare('UPDATE mesh_versions SET snapshot_json = ?, shape = ? WHERE id = ?').run(JSON.stringify(snap), snap.shape, row.id);
};
const breakVersion = (workId, seq) => rdb.prepare("UPDATE mesh_versions SET snapshot_json = '{broken' WHERE work_id = ? AND seq = ?").run(workId, seq);
const PRINTER_B = { name: '別のプリンター B', build: [200, 200, 200] };
const withPrinter = (snap) => { snap.printer = PRINTER_B; };

/**
 * 食い違いの場面を作る。v1（T1）のある資産を開き、向きを足して T2 にする（「v2 として保存」が出ている）。
 * そのあと別の画面が v2 を T2 で保存し（作品に v2 ができる）、その版の確認結果を edit で書き換える（保存したときの確認結果といまが違う）。
 * このあと保存を押すと、サーバーは 409 version_mismatch を返す（同じ token の最新の版がある）。
 */
async function mismatchScene(page, edit) {
  const assetId = await makeAsset();
  const t1 = await tokenOf(assetId);
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: t1, workId: null });
  assert.equal(first.status, 201);
  const workId = first.data.work.id;
  await openReady(page, assetId);
  await addOrient(page, '+x');
  const t2 = await tokenOf(assetId);
  const second = await post(`/api/gen/assets/${assetId}/save`, { token: t2, workId, baseSeq: 1 });
  assert.equal(second.status, 201);
  if (edit) rewrite(workId, 2, edit);
  return { assetId, workId, t1, t2, v2: second.data.version.id };
}

test('20. 409 version_mismatch（最新の版は同じ形・確認結果だけ違う）: 資産と作品を読み直し、「保存済み・新しい版にはしていない・残っている」の固定の文を出す。自動では送らず、サーバーの文は出さない', async () => {
  const { context, page, problems, saves, requests } = await openApp();
  try {
    const { assetId, workId, t2 } = await mismatchScene(page, withPrinter);
    requests.length = 0;
    await pressSave(page);
    await waitResult(page, /新しい版にはしていません/);
    assert.deepEqual(saves.at(-1), { token: t2, workId, baseSeq: 1 });
    assert.equal(await resultText(page), '注意この形は v2 として保存済みです。ただし、保存したときの確認結果といまの確認結果が違うため、新しい版にはしていません。v2 はそのまま残っています。下の案内から v3 として保存できます。');
    assert.ok(requests.some((r) => r === `GET /api/gen/assets/${assetId}`), '資産を（recheck なしで）読み直した');
    assert.ok(requests.some((r) => r === `GET /api/gen/mesh-works/${workId}`), '作品を読み直した');
    assert.ok(!requests.some((r) => r.includes('recheck')), 'recheck は付けない');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /サーバーの文|一致しません|保存しました|保存されていました/);
    assert.equal(await saveButton(page).isVisible(), false, '同じ形なので保存のボタンは出ない');
    await page.waitForTimeout(400);
    assert.equal(saves.length, 1, '画面の POST は 1 回だけ（自動の再送はしない。v2 を作った試験側の POST は画面の外）');
    assert.equal((await getJson(`/api/gen/mesh-works/${workId}`)).work.versionCount, 2, '版は増えていない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('20b. 409 version_mismatch でも、読み直した最新の版の形がいまと違えば従来の文（「保存済み」とは言わない）', async () => {
  const assetId = await makeAsset();
  const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    await addOrient(page, '+x');
    await page.route('**/save', (route) => route.fulfill(json(409, { error: { code: 'version_mismatch', message: 'サーバーの文 <b>x</b>' } })));
    await pressSave(page);
    await waitResult(page, /一致しません/);
    assert.match(await resultText(page), /保存済みの版と、いまの形の確認結果が一致しません。作品には保存していません。作品を開き直して確かめてください。$/);
    assert.doesNotMatch(await resultText(page), /として保存済みです|サーバーの文|<b>/);
    assert.equal(await page.locator('#ops-restate').isVisible(), false, '詳細（details）の無い 409 では案内を出さない');
    assert.equal(saves.length, 1);
    assert.equal((await getJson(`/api/gen/mesh-works/${first.data.work.id}`)).work.versionCount, 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('21. 最新の版が壊れた作品: 500 version_broken（書いた後ではなく壊れた版）でも、409 のあとの読み直しで壊れていると分かっても、「版を足せない」旨だけを言い、保存のボタンを出さない。保存できたかは断定しない', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    // (a) サーバーが 500 version_broken を返す（最新の版は同じ token で壊れている）
    const a = await mismatchScene(page, null);
    breakVersion(a.workId, 2);
    await pressSave(page);
    await waitResult(page, /版を足せません/);
    const BROKEN = 'この作品の最新の版を読めないため、版を足せません。修復には手作業が要ります。';
    assert.equal(await resultText(page), `注意${BROKEN}`);
    assert.equal(await saveButton(page).isVisible(), false);
    assert.equal(await page.locator('#ops-restate').isVisible(), false, '壊れた版には案内を出さない');
    assert.equal(await page.locator('#ops-restate-go').isVisible(), false);
    assert.equal(await text(page), BROKEN, '欄の本文も壊れた版の文（「保存先を確かめられませんでした」ではない）');
    assert.equal(await page.locator('#ops-work-recheck').isVisible(), false, '押しても同じ表示に戻るだけの「もう一度確かめる」は出さない');
    assert.match(await page.locator('#ops-work').innerText(), /^保存の試験 \d+$/, '作品の行（名前）は残す。版の番号は言わない');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存しました|保存されていました|保存されていません|見当たりません|もう一度押せます|確かめられませんでした/);
    await page.waitForTimeout(300);
    assert.equal(saves.length, 1, '自動の再送はしない（画面の POST は 1 回）');
    await page.locator('#close-ops').tap();
    await page.locator('#gen-back').tap();
    // (b) 409 を受け、読み直したら最新の版が壊れていた
    const b = await mismatchScene(page, withPrinter);
    await page.route('**/save', (route) => { breakVersion(b.workId, 2); return route.fulfill(json(409, { error: { code: 'version_mismatch', message: 'x' } })); });
    await pressSave(page);
    await waitResult(page, /版を足せません/);
    assert.equal(await resultText(page), `注意${BROKEN}`);
    assert.equal(await saveButton(page).isVisible(), false);
    assert.equal(await page.locator('#ops-restate').isVisible(), false, '壊れた版には案内を出さない（409 に詳細があっても）');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

// ---- 明示の再保存（案内とボタン）。サーバーは本物。確認結果の違いは、保存済みの版の写しの書き換えで起こす（応答の差し替えは通信断などに限る）
const PRINTER_C = { name: '別のプリンター C', build: [180, 180, 180] };
const withPrinterC = (snap) => { snap.printer = PRINTER_C; };
const withShape = (snap) => { snap.shape = 'e'.repeat(64); };
const goButton = (page) => page.locator('#ops-restate-go');
const cancelButton = (page) => page.locator('#ops-restate-cancel');
const offerShown = (page) => page.waitForSelector('#ops-restate:not([hidden])');
const versionsOf = async (workId) => (await getJson(`/api/gen/mesh-works/${workId}`)).work.versions.map((v) => v.seq).sort();
const GO3 = 'いまの確認結果で v3 として保存';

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

test('27. 再保存の通信断: token が同じでも「保存されていました」と言わない。届いていなければ v2 のまま・もう一度押せる。届いていれば「作品には v3 があります」', async () => {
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
    await waitResult(page, /作品には v3 があります/);
    assert.equal(await resultText(page), '通信が途切れましたが、読み直したところ、作品には v3 があります（v2 は残っています）。');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存されていました|保存しました/);
    assert.deepEqual(await versionsOf(b.workId), [1, 2, 3]);
    assert.equal(await goButton(page).isVisible(), false, '最新が v3 になったので、案内は出さない');
    assert.match(await text(page), /の v3 と同じ形です。$/);
    assert.equal(saves.length, 5);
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
    assert.match(await text(page), /の v3 と同じ形です。$/);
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
    assert.match(toast, RESTATE_UNSURE_TOAST, '再保存が届いたか分からないので、言い切らない（再保存の話だと言う）');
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

const DOWN = /下の案内/;
/** 案内が出ている画面の、案内を指す文が残っていないこと（結果の文・欄の中の複写・パネル先頭の行） */
const noOfferWords = async (page, label) => {
  const all = [await resultText(page), await page.locator('#ops-work-result').innerText(), await page.locator('#ops-work-text').innerText(), await page.locator('#ops-save').innerText()].join('\n');
  assert.doesNotMatch(all, DOWN, `${label}: 案内が無いのに「下の案内」と言わない`);
};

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


// ---- レビュー指摘の修正（再保存の 5xx・stale の細部・スクロール）
const SERVER_ERR = { error: { code: 'internal_error', message: 'サーバーの文 <b>x</b>' } };

test('42. 再保存の 5xx（書けていた）: 「保存できませんでした」と言わず、応答はエラーでしたが作品には v3 がある旨を言う。版は増えている', async () => {
  const { context, page, problems, saves } = await openApp();
  try {
    const a = await mismatchScene(page, withPrinter);
    await pressSave(page);
    await offerShown(page);
    await page.route('**/save', async (route) => { await route.fetch(); await route.fulfill(json(500, SERVER_ERR)); });
    await goButton(page).tap();
    await waitResult(page, /作品には v3 があります/);
    assert.equal(await resultText(page), '応答はエラーでしたが、読み直したところ、作品には v3 があります（v2 は残っています）。');
    assert.doesNotMatch(await page.locator('#mesh-ops').innerText(), /保存できませんでした|サーバーの文/);
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    assert.equal(saves.length, 2);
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
    assert.match(result, /^注意通信が途切れましたが、読み直したところ、作品の最新は v3 ですが、この再保存の版ではありません（別の保存が先に入っています）。v2 は残っています。最新の内容を表示しました。$/);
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

test('RS5. 再保存の通信断（読み直し時は v2。印が立つ）→ 自分の再保存は遅れて届き v3 → 別の画面が v4 を足す → 開き直して設計に戻ると、印は外れる（別の版が足されても外れる）', async () => {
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
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t = await toastText(page);
    assert.match(t, /設計に戻りました。/);
    assert.doesNotMatch(t, /分かりません/, `toast: ${t}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS3. 再保存の通信断（読み直し時は v2）のあと、遅れて同じ要求が v3 を書く: 開き直すと印が外れ、戻る通知は「保存できたかは分かりません」と言わない', async () => {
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
    assert.match(await text(page), /v3 と同じ形です/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません/, '成立が確かめられた（同じ token の v3・基にした v2 の id が同じ）ので、印は外れる');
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
    assert.match(kept, RESTATE_UNSURE_TOAST, 'v2 のままの間は印が残る（token の一致で外さない）。どの保存の話かを言う');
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
    assert.match(await toastText(page), RESTATE_UNSURE_TOAST, '再保存が届いたか分からない');
    const sent = saves.length;
    for (let i = 0; i < 2; i += 1) { // 一覧から開き直す（新しい結果の表示。参照が変わる）。何度開き直しても、v2 のままの間は印が外れない
      const toast = await reopenFromListAndLeave(page, a.assetId);
      assert.match(toast, RESTATE_UNSURE_TOAST, `v2 のままの間は再保存の「分かりません」のまま（${i + 1} 回目）`);
      assert.doesNotMatch(toast, /保存できたかは分かりません。もう一度開いて保存を押しても/, '通常の保存の文に変わらない');
      assert.doesNotMatch(toast, /保存していません/);
    }
    assert.equal(saves.length, sent, '自動では送り直さない');
    assert.deepEqual(await versionsOf(a.workId), [1, 2]);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('RS7. RS6 のあと、遅れて同じ再保存が v3 を書く: 作品一覧から開き直すと照合が走って印が外れ、戻る通知は「分かりません」と言わない', async () => {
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
    assert.match(await toastText(page), RESTATE_UNSURE_TOAST);
    assert.match(await reopenFromListAndLeave(page, a.assetId), RESTATE_UNSURE_TOAST, '反映の前は、分からないまま');
    assert.equal(bodies.length, 1);
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, bodies[0])).status, 201, '遅れてサーバーに届いた');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await clearToast(page);
    await openAsset(page, a.assetId);
    await settled(page);
    assert.match(await text(page), /v3 と同じ形です/, '事実（v3 と同じ形）の表示になる');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    const t = await toastText(page);
    assert.doesNotMatch(t, /分かりません/, `成立が確かめられたので印は外れる。toast: ${t}`);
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

test('RV1. 再保存の途中で閉じる（要求は届き v3 ができる）→ 開き直すと印が外れ、戻る通知は「分かりません」と言わない', async () => {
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
    assert.match(await text(page), /v3 と同じ形です/);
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

test('RV3. 再保存の途中で閉じ、要求がサーバーに届かない（v2 のまま）: 印は再保存の印として残り（開き直すと「再保存は、保存できたか分かりません」）、一覧から開き直しても外れない。遅れて届いて v3 ができれば外れる', async () => {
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
      assert.match(toast, RESTATE_UNSURE_TOAST, `再保存の印が残っている（${i + 1} 回目）: ${toast}`);
      assert.doesNotMatch(toast, /保存できたかは分かりません。もう一度開いて保存を押しても|保存していません|v3 と同じ形/);
    }
    assert.deepEqual(await versionsOf(a.workId), [1, 2], '自動では送り直さない');

    // 切断した要求が、遅れてサーバーに届いて v3 を書いた: 一覧から開き直すと、再保存の成立が確かめられて印が外れる
    assert.equal((await post(`/api/gen/assets/${a.assetId}/save`, sent[0])).status, 201, '遅れてサーバーに届いた');
    assert.deepEqual(await versionsOf(a.workId), [1, 2, 3]);
    await clearToast(page);
    await openAsset(page, a.assetId);
    await settled(page);
    assert.match(await text(page), /v3 と同じ形です/);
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
    assert.match(t, RESTATE_UNSURE_TOAST, `再保存の印が残っている: ${t}`);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});


// ---------------------------------------------------------------- 保存できたか分からない要求の印: 資産 ID と要求に結び付ける（表示中の結果の参照には結び付けない）

const ASSET_SAVE = (assetId) => new RegExp(`/api/gen/assets/${assetId}/save$`);
/** この資産の保存の要求はサーバーに届かせず（切断）、要求の本文を記録する。返すのは { body() }（遅れて届かせるときに使う）。 */
async function dropSaves(page, assetId) {
  const sent = [];
  await page.route(ASSET_SAVE(assetId), async (route) => { sent.push(JSON.parse(route.request().postData())); await route.abort('connectionreset'); });
  return { sent, body: () => sent.at(-1) };
}
/** 作品一覧から資産を開き、保存を押して「見当たらない（結果不明）」にして、設計に戻る。 */
async function unsureThenLeave(page, assetId) {
  await openReady(page, assetId);
  const drop = await dropSaves(page, assetId);
  await pressSave(page);
  await waitResult(page, /いまのところ作品には見当たりません/);
  await page.locator('#close-ops').tap();
  await backToDesign(page);
  assert.match(await toastText(page), UNSURE_TOAST, '設計に戻る通知は、保存できたか分からないと言う');
  return drop;
}
/** 作品一覧から同じ資産を開き直して（新しい結果の表示。保存先を読み直す）、すぐ設計に戻り、そのときの通知の文を返す。 */
async function reopenFromListAndLeave(page, assetId) {
  await clearToast(page);
  await openAsset(page, assetId);
  await settled(page);
  await page.locator('#close-ops').tap();
  await backToDesign(page);
  return toastText(page);
}

test('U1. 保存の通信断（サーバーには届かない）→ 設計に戻る → 作品一覧から同じ資産を開き直す → 遅延反映の前に設計へ戻る: 通知は「保存できたかは分かりません」のまま（「保存していません」と言わない）。自動では送り直さない', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await unsureThenLeave(page, assetId);
    const toast = await reopenFromListAndLeave(page, assetId); // 新しい結果の表示（参照が変わる）。保存先は「作品なし」と読める
    assert.match(toast, UNSURE_TOAST);
    assert.doesNotMatch(toast, /保存していません/);
    const again = await reopenFromListAndLeave(page, assetId); // 何度開き直しても、読み直せただけでは外れない
    assert.match(again, UNSURE_TOAST);
    assert.equal(saves.length, 1, '自動では送り直さない');
    assert.equal((await meshWorks(assetId)).length, 0);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('U2. U1 のあと、遅れて保存が反映される: 一覧から開き直すと、印が外れて事実（保存済みの版）の表示になる', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    const drop = await unsureThenLeave(page, assetId);
    assert.match(await reopenFromListAndLeave(page, assetId), UNSURE_TOAST, '反映の前は、分からないまま');
    assert.equal((await post(`/api/gen/assets/${assetId}/save`, drop.body())).status, 201, 'サーバーに遅れて届いた');
    await clearToast(page);
    await openAsset(page, assetId);
    await settled(page);
    assert.match(await text(page), /^作品「.+」の v1 と同じ形です。$/, '事実（作品の v1 と同じ形）の表示になる');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.equal((await toastText(page)).trim(), '設計に戻りました。', '印が外れたので、「分かりません」と言わない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('U3. 資産 A が結果不明のまま、資産 B を開いて保存に成功: B の成功で A の印は消えず、B の通知に A の「分かりません」が混ざらない。A を開き直すと A の印が残っている', async () => {
  const a = await makeAsset();
  const b = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await unsureThenLeave(page, a);
    await clearToast(page);
    await openReady(page, b);
    await pressSave(page);
    await waitResult(page, /を v1 として作品に保存しました。/);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.equal((await toastText(page)).trim(), '設計に戻りました。', 'B の通知に A の「分かりません」が混ざらない');
    const toast = await reopenFromListAndLeave(page, a);
    assert.match(toast, UNSURE_TOAST, 'A の印は、B の成功では消えない');
    assert.doesNotMatch(toast, /保存していません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('U3b. 資産 A も B も結果不明: A の保存が遅れて反映されて A の印だけ外れる。B の印は残る', async () => {
  const a = await makeAsset();
  const b = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    const dropA = await unsureThenLeave(page, a);
    await clearToast(page);
    await unsureThenLeave(page, b);
    assert.equal((await post(`/api/gen/assets/${a}/save`, dropA.body())).status, 201);
    await clearToast(page);
    assert.equal((await reopenFromListAndLeave(page, a)).trim(), '設計に戻りました。', 'A は事実が分かったので印が外れる');
    assert.match(await reopenFromListAndLeave(page, b), UNSURE_TOAST, 'B の印は A の事実では消えない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('U4. 同じ資産で結果不明のあと、保存が遅れて反映され、押し直す（冪等の 200）: 「すでに v1 として保存されています」で、その要求の印が外れる', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    const drop = await dropSaves(page, assetId);
    await pressSave(page);
    await waitResult(page, /いまのところ作品には見当たりません/);
    assert.equal((await post(`/api/gen/assets/${assetId}/save`, drop.body())).status, 201); // 遅れて届いた
    await page.unroute(ASSET_SAVE(assetId));
    await pressSave(page);
    await waitResult(page, /すでに v1 として保存されています。/);
    assert.deepEqual(saves.at(-1), drop.body(), '押し直しは同じ要求（同じ本文）');
    assert.equal((await getJson(`/api/gen/mesh-works/${(await meshWorks(assetId))[0].id}`)).work.versionCount, 1, '版は 1 つ');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('U4b. 同じ資産で結果不明のあと、別の形に直して保存に成功（201）: その位置には別の形の版が入ったので、前の要求は成立しないと分かって印が外れる', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    const drop = await dropSaves(page, assetId);
    await pressSave(page);
    await waitResult(page, /いまのところ作品には見当たりません/);
    await page.unroute(ASSET_SAVE(assetId));
    await addOrient(page, '+x');
    await pressSave(page);
    await waitResult(page, /を v1 として作品に保存しました。/);
    assert.notEqual(saves.at(-1).token, drop.body().token, '別の形の要求');
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('U4c. 同じ資産で複数の要求が結果不明: 作品が見当たらない間はどちらの印も残る。一方が遅れて反映されると、成立した要求と成立しない要求の両方が確かめられて外れる', async () => {
  const assetId = await makeAsset();
  const { context, page, problems, saves } = await openApp();
  try {
    await openReady(page, assetId);
    const drop = await dropSaves(page, assetId);
    await pressSave(page);
    await waitResult(page, /いまのところ作品には見当たりません/);
    await addOrient(page, '+x'); // 別の形の要求（2 つ目）も結果不明にする
    await pressSave(page);
    await waitResult(page, /いまのところ作品には見当たりません/);
    assert.equal(saves.length, 2);
    assert.notEqual(drop.sent[0].token, drop.sent[1].token);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), UNSURE_TOAST);
    assert.match(await reopenFromListAndLeave(page, assetId), UNSURE_TOAST, '読み直せただけでは、どちらの印も外れない');
    assert.equal((await post(`/api/gen/assets/${assetId}/save`, drop.sent[1])).status, 201); // 2 つ目が遅れて反映（資産はもう 2 つ目の形。1 つ目の形は受け付けられない）
    assert.equal((await reopenFromListAndLeave(page, assetId)).trim(), '設計に戻りました。', '2 つ目は成立、1 つ目は同じ位置に別の形が入ったので成立しない: どちらも確かめられた');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

for (const [label, edit] of [['形のデータ（shape の写し）', (snap) => { snap.shape = 'e'.repeat(64); }], ['プリンターの設定', (snap) => { snap.printer = { name: '別のプリンター B', build: [200, 200, 200] }; }]]) {
  test(`U5(${label}). 409 version_mismatch（同じ加工の版が保存済みで、${label}が違う。何も書かない）の応答を失う: 「保存されていました」「同じ形」と言わず、同じ加工の版が履歴にあることと、いまと同じかは確かめていないことを言う（注意の札）`, async () => {
    const assetId = await makeAsset();
    const first = await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null });
    assert.equal(first.status, 201);
    const workId = first.data.work.id;
    const { context, page, problems, saves } = await openApp();
    try {
      await openReady(page, assetId);
      await addOrient(page, '+x');
      const t2 = await tokenOf(assetId);
      assert.equal((await post(`/api/gen/assets/${assetId}/save`, { token: t2, workId, baseSeq: 1 })).status, 201); // 別の画面が v2 を保存（この画面はまだ v1 を見ている）
      rewrite(workId, 2, edit);
      let status = null;
      await page.route('**/save', async (route) => { const r = await route.fetch(); status = r.status(); await route.abort('connectionreset'); });
      await pressSave(page);
      await waitResult(page, /読み直/);
      assert.equal(status, 409);
      const result = await resultText(page);
      assert.equal(result, '注意通信が途切れましたが、読み直したところ、同じ加工の版が作品の v2 として保存済みです。v2 の形のデータ・確認結果・プリンターの設定がいまと同じかは確かめていません。');
      assert.doesNotMatch(result, /保存されていました|保存しました|同じ形です/);
      assert.deepEqual(await versionsOf(workId), [1, 2], '何も書かれていない');
      assert.equal(saves.length, 1, '自動では送り直さない');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

for (const mode of [500, 'invalid']) {
  test(`U6(${mode}). 5xx・不正な応答のあと、作品に見当たらない: 「保存されていませんでした」と断定せず、遅れて反映される場合を言う。設計に戻る通知も「分かりません」。あとで反映されると事実に更新される`, async () => {
    const assetId = await makeAsset();
    const { context, page, problems } = await openApp();
    try {
      await openReady(page, assetId);
      let body;
      await page.route(ASSET_SAVE(assetId), (route) => { body = JSON.parse(route.request().postData()); return mode === 500 ? route.fulfill(json(500, { error: { code: 'internal', message: 'x' } })) : route.fulfill(json(201, { nonsense: true })); });
      await pressSave(page);
      await waitResult(page, /いまのところ作品には見当たりません（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。/);
      assert.doesNotMatch(await resultText(page), /保存されていませんでした|もう一度押せます/);
      await page.locator('#close-ops').tap();
      await backToDesign(page);
      assert.match(await toastText(page), UNSURE_TOAST);
      assert.doesNotMatch(await toastText(page), /保存していません/);
      assert.equal((await post(`/api/gen/assets/${assetId}/save`, body)).status, 201);
      assert.equal((await reopenFromListAndLeave(page, assetId)).trim(), '設計に戻りました。');
      assert.deepEqual(problems, []);
    } finally { await context.close(); }
  });
}

test('U7. 保存の途中で閉じ（要求はサーバーに届いて保存済み）、設計に戻る。一覧から同じ資産を開き直す（新しい結果の表示）: 保存先を読み直して事実が分かり、印が外れる', async () => {
  const assetId = await makeAsset();
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    const { reached, release } = await holdSaveResponse(page);
    await saveButton(page).tap();
    await reached; // 要求はサーバーに届いて保存が済み、応答だけを止めている
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.match(await toastText(page), /保存の途中で閉じました。/);
    release();
    await waitSaved(assetId);
    await page.unroute('**/save');
    assert.equal((await reopenFromListAndLeave(page, assetId)).trim(), '設計に戻りました。', '開き直して読み直すと、保存されていた事実が分かり、印が外れる');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('U8. 作品（v1）のある資産で、保存の途中で閉じ（要求は届いて v2 ができる）、同じ結果のまま開き直す: 印のある資産は保存先を読み直すので、古い v1 のままにならず v2 の事実が見える。印は外れる', async () => {
  const assetId = await makeAsset();
  assert.equal((await post(`/api/gen/assets/${assetId}/save`, { token: await tokenOf(assetId), workId: null })).status, 201);
  const { context, page, problems } = await openApp();
  try {
    await openReady(page, assetId);
    await addOrient(page, '+x');
    assert.equal(await saveButton(page).innerText(), 'v2 として保存');
    const { reached, release } = await holdSaveResponse(page);
    await saveButton(page).tap();
    await reached;
    await page.locator('#close-ops').tap();
    release();
    await page.unroute('**/save');
    await reopen(page);
    await settled(page);
    assert.match(await text(page), /の v2 と同じ形です。$/, '読み直して v2 が見える（古い v1 のまま「v2 として保存」を出さない）');
    assert.equal(await saveButton(page).isVisible(), false);
    await page.locator('#close-ops').tap();
    await backToDesign(page);
    assert.doesNotMatch(await toastText(page), /分かりません|途中で閉じました/);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
