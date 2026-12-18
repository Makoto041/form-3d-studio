// gen-mesh-save.test.js・gen-mesh-save-2.test.js・gen-mesh-restate.test.js・gen-mesh-restate-2.test.js が共有する補助（試験ではない。名前を *.test.js にしないのは、試験として拾われないため）。
// 試験ファイルごとに別のプロセスで走るので、setup() / teardown() もファイルごとに 1 組ずつ立つ。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';
import { openDb } from '../server/db.js';
import { defaultSpec } from '../shared/spec.js';

export const { chromium, devices } = createRequire(import.meta.url)('playwright');
export const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
export const SMALL = { width: 320, height: 568 };

export let server;
export let browser;
export let dir;
export let rdb; // 試験が「違う確認結果で保存された版」を作るために、同じ DB ファイルを書き換える（サーバーと別の接続）
/** 各試験ファイルの before に渡す（サーバー・DB・ブラウザの起動）。ファイルごとに 1 組が立つ */
export async function setup() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'form-save-e2e-'));
  const file = path.join(dir, 'form.sqlite');
  server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: file }, { log: () => {} });
  rdb = openDb(file);
  browser = await chromium.launch();
}
/** 各試験ファイルの after に渡す（後始末） */
export async function teardown() {
  await browser?.close();
  rdb?.close();
  await server?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}

export const FORBIDDEN = /確定|下書き|token/i;
export const json = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
export const post = async (path, body) => { const res = await fetch(`${server.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, data: await res.json() }; };
export const getJson = async (path) => (await fetch(`${server.url}${path}`)).json();
export const tokenOf = async (assetId) => (await getJson(`/api/gen/assets/${assetId}`)).asset.version.token;
export const putOps = async (assetId, operations) => { const baseToken = await tokenOf(assetId); const res = await fetch(`${server.url}/api/gen/assets/${assetId}/operations`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations, baseToken }) }); assert.equal(res.status, 200); return tokenOf(assetId); };
export const SCALE = [{ op: 'scale', axis: 'z', to: 100 }];
export const meshWorks = async (assetId) => (await getJson(`/api/gen/mesh-works?limit=50${assetId ? `&asset=${assetId}` : ''}`)).works;

export let jobs = 0;
/** 資産を 1 つ作る。sized: 大きさ（mm）を決める（確定版になる）。名前は指示の文から付く。 */
export async function makeAsset({ sized = true, ops = null } = {}) {
  jobs += 1;
  const made = await post('/api/gen/jobs', { prompt: `保存の試験 ${jobs}`, providerId: 'mock-creative', idempotencyKey: `e2e-save-${String(jobs).padStart(4, '0')}` });
  const assetId = made.data.job.assetId;
  if (ops ?? sized) await putOps(assetId, ops ?? SCALE);
  return assetId;
}

export async function openApp(viewport = null) {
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

export const ready = (page) => page.waitForSelector('#mesh-ops[data-state=ready]');
export const box = (page) => page.locator('#ops-work-box');
export const text = (page) => page.locator('#ops-work-text').innerText();
/** 保存先の確認が終わる（「確かめています…」でなくなる）まで待つ */
export const settled = (page) => page.waitForFunction(() => !document.getElementById('ops-work-box').hidden && !/確かめています/.test(document.getElementById('ops-work-text').innerText));

/** 「生成したメッシュ」の一覧から資産を開く（大きさ・加工のパネルまで）。 */
export async function openAsset(page, assetId) {
  await page.locator('#open-collection').tap();
  await page.locator('#open-assets').tap();
  await page.waitForSelector(`#assets .asset-row[data-id="${assetId}"] button.open`);
  await page.locator(`#assets .asset-row[data-id="${assetId}"] button.open`).tap();
  await ready(page);
}
export async function openReady(page, assetId) {
  await openAsset(page, assetId);
  await settled(page);
}
export const saveButton = (page) => page.locator('#ops-work-save');
/** 保存を押す（押すまでの確認と、押したあとの結果が出るまで）。 */
export async function pressSave(page) {
  assert.equal(await saveButton(page).isVisible(), true, '保存のボタンが見える');
  await saveButton(page).tap();
}
export const resultText = (page) => page.locator('#ops-result').innerText();
export const waitResult = (page, re) => page.waitForFunction((src) => new RegExp(src).test(document.getElementById('ops-result').innerText), re.source);
export const addOrient = async (page, up) => {
  await page.locator('#ops-kind').selectOption('orient');
  await page.locator('#ops-up').selectOption(up);
  await page.locator('#ops-add-orient').tap();
  await page.waitForFunction(() => document.getElementById('mesh-ops').dataset.state === 'ready' && !document.getElementById('mesh-ops').hasAttribute('aria-busy'));
};

/** この資産の作品がサーバーにできるまで待つ（ブラウザの外から確かめる）。 */
export async function waitSaved(assetId) {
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
export async function holdSaveResponse(page) {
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

export let designed = false;
export const ensureDesign = async () => { if (!designed) { designed = true; const r = await post('/api/works', { spec: defaultSpec(), source: 'manual', prompt: null, reply: null }); assert.ok(r.data.work?.id); } };

export const toastText = (page) => page.locator('#toast, .toast').allInnerTexts().then((a) => a.join('\n'));

export const RESTATE_UNSURE_TOAST = /^注意\s*設計に戻りました。再保存は、保存できたか分かりません。この形を開くと、確かめる操作ができます。/; // 再保存の印のときは、どの保存の話かを言う

export const RESTATE_PENDING_TOAST = /^注意\s*設計に戻りました。再保存は、いまのところ作品に入っていません（v2 のまま）。この形を開くと、もう一度再保存できます。/; // 作品が v(N) のまま: 開くと「いまの確認結果で保存」が出る
export const RESTATE_UNREAD_TOAST = /^注意\s*設計に戻りました。再保存は、保存できたか分かりません。この形を開くと、確かめ直せます。/; // 作品を読めていない: 開くと読み直す
export const RESTATE_NONE_TOAST = /^注意\s*設計に戻りました。再保存は、保存できたか分かりません。/; // 開いても操作を出せない（最新が v(N+2) 以降・壊れた版など）: 操作を約束しない

export const UNSURE_TOAST = /^注意\s*設計に戻りました。保存できたかは分かりません。もう一度開いて保存を押しても、版は重複しません。/;

/** 前の通知の文が残って、新しい通知と取り違えないように消す（試験の DOM 操作だけ） */
export const clearToast = (page) => page.evaluate(() => { const t = document.getElementById('toast'); t.hidden = true; t.replaceChildren(); });

export const backToDesign = async (page) => { await page.locator('#gen-back').tap(); await page.waitForFunction(() => /設計に戻りました。/.test(document.body.innerText)); };

export const reopen = async (page) => { await page.locator('#gen-ops').tap(); await ready(page); };

/** 保存の要求をサーバーへ通したあと、応答を失わせる前に fn（別の画面の操作）を行う。mode: 'cut'（切断）| 数値（その status の JSON 本文つき応答） */
export async function loseResponseAfter(page, fn, mode = 'cut', reach = true) {
  await page.route('**/save', async (route) => {
    if (reach) await route.fetch();
    await fn();
    if (mode === 'cut') await route.abort('connectionreset'); else await route.fulfill(json(mode, { error: { code: 'bad_gateway', message: 'サーバーの文' } }));
  });
}

/** 作品 workId の版 seq の確認結果（写し）を書き換える（列の shape も写しと揃える）。「違う確認結果で保存された版」を作る。 */
export const rewrite = (workId, seq, edit) => {
  const row = rdb.prepare('SELECT id, snapshot_json FROM mesh_versions WHERE work_id = ? AND seq = ?').get(workId, seq);
  const snap = JSON.parse(row.snapshot_json);
  edit(snap);
  rdb.prepare('UPDATE mesh_versions SET snapshot_json = ?, shape = ? WHERE id = ?').run(JSON.stringify(snap), snap.shape, row.id);
};

export const breakVersion = (workId, seq) => rdb.prepare("UPDATE mesh_versions SET snapshot_json = '{broken' WHERE work_id = ? AND seq = ?").run(workId, seq);

export const PRINTER_B = { name: '別のプリンター B', build: [200, 200, 200] };

export const withPrinter = (snap) => { snap.printer = PRINTER_B; };

/**
 * 食い違いの場面を作る。v1（T1）のある資産を開き、向きを足して T2 にする（「v2 として保存」が出ている）。
 * そのあと別の画面が v2 を T2 で保存し（作品に v2 ができる）、その版の確認結果を edit で書き換える（保存したときの確認結果といまが違う）。
 * このあと保存を押すと、サーバーは 409 version_mismatch を返す（同じ token の最新の版がある）。
 */
export async function mismatchScene(page, edit) {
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

// ---- 明示の再保存（案内とボタン）。サーバーは本物。確認結果の違いは、保存済みの版の写しの書き換えで起こす（応答の差し替えは通信断などに限る）
export const PRINTER_C = { name: '別のプリンター C', build: [180, 180, 180] };

export const withPrinterC = (snap) => { snap.printer = PRINTER_C; };

export const withShape = (snap) => { snap.shape = 'e'.repeat(64); };

export const goButton = (page) => page.locator('#ops-restate-go');

export const cancelButton = (page) => page.locator('#ops-restate-cancel');

export const offerShown = (page) => page.waitForSelector('#ops-restate:not([hidden])');

export const versionsOf = async (workId) => (await getJson(`/api/gen/mesh-works/${workId}`)).work.versions.map((v) => v.seq).sort();

export const GO3 = 'いまの確認結果で v3 として保存';

export const DOWN = /下の案内/;

/** 案内が出ている画面の、案内を指す文が残っていないこと（結果の文・欄の中の複写・パネル先頭の行） */
export const noOfferWords = async (page, label) => {
  const all = [await resultText(page), await page.locator('#ops-work-result').innerText(), await page.locator('#ops-work-text').innerText(), await page.locator('#ops-save').innerText()].join('\n');
  assert.doesNotMatch(all, DOWN, `${label}: 案内が無いのに「下の案内」と言わない`);
};

// ---- レビュー指摘の修正（再保存の 5xx・stale の細部・スクロール）
export const SERVER_ERR = { error: { code: 'internal_error', message: 'サーバーの文 <b>x</b>' } };

// ---------------------------------------------------------------- 保存できたか分からない要求の印: 資産 ID と要求に結び付ける（表示中の結果の参照には結び付けない）

export const ASSET_SAVE = (assetId) => new RegExp(`/api/gen/assets/${assetId}/save$`);

/** この資産の保存の要求はサーバーに届かせず（切断）、要求の本文を記録する。返すのは { body() }（遅れて届かせるときに使う）。 */
export async function dropSaves(page, assetId) {
  const sent = [];
  await page.route(ASSET_SAVE(assetId), async (route) => { sent.push(JSON.parse(route.request().postData())); await route.abort('connectionreset'); });
  return { sent, body: () => sent.at(-1) };
}

/** 作品一覧から資産を開き、保存を押して「見当たらない（結果不明）」にして、設計に戻る。 */
export async function unsureThenLeave(page, assetId) {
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
export async function reopenFromListAndLeave(page, assetId) {
  await clearToast(page);
  await openAsset(page, assetId);
  await settled(page);
  await page.locator('#close-ops').tap();
  await backToDesign(page);
  return toastText(page);
}

// gen-mesh-restate.test.js と gen-mesh-restate-2.test.js の両方で使う補助・定数（試験ファイルを 2 つに分けたとき、複製せずにここへ移した。中身は元のまま）。
export const verifyButton = (page) => page.locator('#ops-verify-go');
export const UNVERIFIED_NOTE = '作品の最新は v3 です。ただし、この再保存による版かどうかは確かめられていません。v2 は残っています。';
export const LOST3 = /前回の再保存（v3）が作品に入ったかは、確かめられませんでした。/;
export const bodyBox = (page) => page.evaluate(() => { const r = document.querySelector('#mesh-ops .ops-body').getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
export const inBody = async (page, selector) => { const b = await bodyBox(page); const r = await page.locator(selector).boundingBox(); return r !== null && r.y >= b.top - 1 && r.y + r.height <= b.bottom + 1; };
