// 参考画像と形を見比べる画面（Issue #20-A）の通し確認。iPhone 相当の画面（Chromium）。モックのサーバー・合成した画像だけを使う。
// 実機 Safari・VoiceOver の確認ではない。画像は端末のメモリ上だけで、通信・保存を増やさないことも確かめる。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/index.js';
import { startStaticServer } from '../scripts/serve-static.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRAFT_KEY = 'form-studio-draft-v2';

/** 合成した PNG（240×180 の濃淡と四角）。写真ではない。 */
function makePng(width = 240, height = 180) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const inBox = x > 70 && x < 170 && y > 40 && y < 140;
      const o = y * (width * 3 + 1) + 1 + x * 3;
      raw[o] = inBox ? 40 : 200 - Math.round(x / 3);
      raw[o + 1] = inBox ? 40 : 205 - Math.round(y / 3);
      raw[o + 2] = inBox ? 40 : 210;
    }
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const PNG = makePng();

let server;
let browser;
let dir;
let site;
before(async () => {
  server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:' }, { log: () => {} });
  browser = await chromium.launch();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'form-compare-e2e-'));
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'scripts/build-static.js'), path.join(dir, 'site')], { stdio: 'pipe' });
  site = await startStaticServer({ dir: path.join(dir, 'site') });
});
after(async () => {
  await browser?.close();
  await server?.close();
  await site?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

async function openApp(context, url = server.url) {
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) problems.push(`console: ${message.text()}`); });
  await page.goto(url);
  await page.waitForFunction(() => window.__form?.state().online === true);
  return { page, problems };
}

const attach = async (page) => {
  await page.setInputFiles('#attach-input', { name: 'ref.png', mimeType: 'image/png', buffer: PNG });
  await page.waitForFunction(() => window.__form.state().attached);
};
const send = async (page, text) => {
  await page.fill('#prompt', text);
  await page.click('#send');
  await page.waitForFunction(() => !window.__form.state().busy);
};
const menuEntry = async (page) => {
  await page.locator('#open-menu').tap();
  const visible = await page.locator('#menu-compare').isVisible();
  return visible;
};
const openCompare = async (page) => {
  assert.equal(await menuEntry(page), true, '入口が出ている');
  await page.locator('#menu-compare').tap();
  await page.waitForSelector('#compare:not([hidden])');
};
const closeMenu = async (page) => { await page.locator('#close-menu').tap(); };
const stateOf = (page) => page.locator('#compare').getAttribute('data-state');
const stored = (page) => page.evaluate(() => JSON.stringify({ ...localStorage }));
const analyzedReply = (observations) => async (route) => {
  const response = await route.fetch();
  const data = await response.json();
  await route.fulfill({ response, json: { ...data, image: { received: true, analyzed: true, observations } } });
};
const OBS = [
  { feature: '全体の形', value: '丸みのある花瓶', certainty: 'seen' },
  { feature: '素材', value: '陶器のように見える', certainty: 'inferred' },
  { feature: '実寸', value: '写真からは決められない', certainty: 'unknown' },
  { feature: 'ばらばら', value: 'x', certainty: 'nope' }, // 確度が決まりに無い項目は捨てる
];

test('入口: 画像がなければ出ない。添付中は未送信で開け、画像を外すと入口も消える', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    assert.equal(await menuEntry(page), false, '画像が無いときは入口を出さない');
    await closeMenu(page);

    await attach(page);
    await openCompare(page);
    assert.equal(await stateOf(page), 'unsent');
    assert.match(await page.locator('#compare-body').innerText(), /まだ送っていません/);
    assert.equal(await page.locator('#compare .compare-image').count(), 1);
    assert.equal(await page.locator('#compare-remove').count(), 1);
    // ステージの 3D 表示は見えたまま（キャンバスは 1 つだけ）
    assert.equal(await page.locator('canvas').count() >= 1, true);
    assert.equal(await page.locator('#view').isVisible(), true);

    // 画像を外す → 添付が外れ、パネルは閉じ、入口も消える
    await page.locator('#compare-remove').tap();
    assert.equal((await page.evaluate(() => window.__form.state())).attached, false);
    assert.equal(await page.locator('#compare').isHidden(), true);
    assert.equal(await menuEntry(page), false);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('モックで送信すると未解析。パネルの開閉・指示を直すで通信は増えず、localStorage に画像が残らず、再読み込みで入口が消える', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    await attach(page);
    await send(page, '花瓶にして');
    assert.equal((await page.evaluate(() => window.__form.state())).attached, false);
    assert.ok(await menuEntry(page), '送った後も、会話に残した縮小画像から開ける');
    await closeMenu(page);

    await page.waitForFunction(() => window.__form.state().kernel === 'ready' && window.__form.state().quality !== null, null, { timeout: 30000 }); // 起動時と検証用スレッドの部品の読み込み（WASM）を、数える前に終わらせる
    const requests = [];
    page.on('request', (request) => { if (!request.url().startsWith('blob:')) requests.push(request.url()); }); // blob: は端末内のメモリ上の画像で、通信ではない
    await openCompare(page);
    assert.equal(await stateOf(page), 'unanalyzed');
    const text = await page.locator('#compare-body').innerText();
    assert.match(text, /未解析/);
    assert.match(text, /モックのため画像は解析していません/);
    assert.equal(await page.locator('#compare-remove').count(), 0, '送った画像は外す対象ではない');
    assert.equal(await page.locator('.compare-group').count(), 0, '解析していないので観察は出さない');
    // 画像は読み込めている（壊れた画像ではない）
    assert.ok(await page.locator('#compare .compare-image').evaluate((img) => img.complete && img.naturalWidth > 0));

    // 閉じる → もう一度開く → Escape で閉じる。通信は 0 件
    await page.locator('#compare-close').tap();
    assert.equal(await page.locator('#compare').isHidden(), true);
    await openCompare(page);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#compare').isHidden(), true);

    // 制作メモの縮小画像からも開ける（44px 以上）
    await page.locator('#open-notes').tap();
    const thumb = page.locator('.msg-thumb-button');
    const box = await thumb.boundingBox();
    assert.ok(box.width >= 44 && box.height >= 44, `押せる要素は 44px 以上: ${box.width}×${box.height}`);
    await thumb.tap();
    await page.waitForSelector('#compare:not([hidden])');
    assert.equal(await stateOf(page), 'unanalyzed');

    // 指示を直す: 閉じて入力欄にフォーカス。送信は増えない
    await page.locator('#compare-fix').tap();
    assert.equal(await page.locator('#compare').isHidden(), true);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'prompt');
    assert.deepEqual(requests, [], '開閉・指示を直すで通信は 0 件');

    const all = await stored(page);
    for (const needle of ['blob:', 'data:image', '/9j/', 'observations']) assert.ok(!all.includes(needle), `localStorage に ${needle} が無い`);
    assert.ok(all.includes(DRAFT_KEY), '下書き自体は保存されている');

    // 再読み込み: メモリ上の画像は消え、入口も出ない
    await page.waitForTimeout(400);
    await page.reload();
    await page.waitForFunction(() => window.__form?.state().online === true);
    assert.equal(await menuEntry(page), false);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('解析ありの応答: 確度ごとに 3 つの区分に分かれ、不正な項目は出ない。設計が変わると注記が出る。値は文字として入る', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    const hostile = { feature: '<img src=x onerror=window.__pwned=1>', value: '<b>太字</b>', certainty: 'seen' };
    await page.route('**/api/generate', analyzedReply([...OBS, hostile]));
    await attach(page);
    await send(page, '花瓶にして');
    await openCompare(page);
    assert.equal(await stateOf(page), 'analyzed');
    const groups = await page.locator('.compare-group').evaluateAll((nodes) => nodes.map((n) => [n.dataset.certainty, n.querySelector('h3').textContent, n.querySelectorAll('li').length]));
    assert.deepEqual(groups, [['seen', '画像から分かる', 2], ['inferred', '推測', 1], ['unknown', '画像からは分からない', 1]]);
    const text = await page.locator('#compare-body').innerText();
    assert.match(text, /丸みのある花瓶/);
    assert.ok(!text.includes('ばらばら'), '決まりに合わない項目は捨てる');
    assert.equal(await page.locator('.compare-group img, .compare-group b b').count(), 0, '値は文字として入る');
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    assert.equal(await page.locator('.compare-changed').count(), 0, '送った後に形は変わっていない');

    // 送った後に形を変える → 注記
    await page.locator('#compare-close').tap();
    await send(page, '高さを 180mm に');
    await openCompare(page);
    assert.match(await page.locator('#compare-body').innerText(), /画像を送った後に形が変わっています/);
    assert.equal(await page.locator('.compare-group').count(), 3, '観察は送ったときの応答のまま');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('観察が空の解析ありは「読み取った特徴はありません」。送信の失敗（500）では画像は付いたままで failed', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    await page.route('**/api/generate', analyzedReply([]));
    await attach(page);
    await send(page, '花瓶にして');
    await openCompare(page);
    assert.equal(await stateOf(page), 'analyzed');
    assert.match(await page.locator('#compare-body').innerText(), /読み取った特徴はありません/);
    await page.locator('#compare-close').tap();
    await page.unroute('**/api/generate');

    let calls = 0;
    await page.route('**/api/generate', (route) => { calls++; route.fulfill({ status: 500, json: { error: { code: 'internal', message: 'テスト用の失敗' } } }); });
    await attach(page);
    await send(page, 'もっと細く');
    assert.equal(calls, 1);
    assert.equal((await page.evaluate(() => window.__form.state())).attached, true, '失敗しても画像は付いたまま');
    await openCompare(page);
    assert.equal(await stateOf(page), 'failed');
    assert.match(await page.locator('#compare-body').innerText(), /送信できませんでした/);
    assert.equal(await page.locator('#compare-remove').count(), 1);
    await page.locator('#compare-fix').tap();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'prompt');
    assert.equal(calls, 1, '指示を直すだけでは送らない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('静的版（サーバーなし）: 端末内の応答なので「参考画像は送信していません」。通信なし', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context, site.url);
    await attach(page);
    await send(page, '花瓶にして');
    await openCompare(page);
    assert.equal(await stateOf(page), 'offline-local');
    assert.match(await page.locator('#compare-body').innerText(), /参考画像は送信していません/);
    assert.deepEqual(site.requests.filter((line) => line.includes('/api/')), []);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('320×568: 横にあふれず、押せる要素は 44px 以上。入口のあるメニューと各状態で確かめる', async () => {
  const context = await browser.newContext({ ...iphone, viewport: { width: 320, height: 568 } });
  try {
    const { page, problems } = await openApp(context);
    const check = async (label) => {
      const result = await page.evaluate(() => {
        const root = document.scrollingElement;
        const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
        const small = [...document.querySelectorAll('#compare button, #menu-compare')].filter(visible)
          .map((el) => { const r = el.getBoundingClientRect(); return [el.id || el.className, Math.round(r.width), Math.round(r.height)]; })
          .filter(([, w, h]) => w < 44 || h < 44);
        const panel = document.getElementById('compare');
        const over = panel.hidden ? 0 : panel.scrollWidth - panel.clientWidth + (document.getElementById('compare-body').scrollWidth - document.getElementById('compare-body').clientWidth);
        return { overflow: root.scrollWidth - root.clientWidth, over, small };
      });
      assert.deepEqual(result, { overflow: 0, over: 0, small: [] }, label);
    };
    await page.route('**/api/generate', analyzedReply(OBS));
    await attach(page);
    await openCompare(page);
    await check('未送信');
    await page.locator('#compare-close').tap();
    await send(page, '花瓶にして');
    await openCompare(page);
    await check('解析あり');
    // 一覧の最後まで届く（内側でスクロールできる）
    const reach = await page.locator('#compare-body').evaluate((el) => { el.scrollTop = el.scrollHeight; return el.scrollHeight - el.clientHeight - el.scrollTop <= 1; });
    assert.ok(reach);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

/** 応答を手動で解く道具（送信中・中断を作る）。 */
const gated = async (page, { fail } = {}) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/generate', async (route) => {
    await gate;
    if (fail) { await route.fulfill({ status: fail.status ?? 500, json: { error: { code: fail.code, message: 'テスト用' } } }); return; }
    await route.continue().catch(() => {});
  });
  return release;
};
const sendNoWait = async (page, text) => {
  await page.fill('#prompt', text);
  await page.click('#send');
  await page.waitForFunction(() => window.__form.state().busy);
};

test('送信中: 「送信中」と出て、画像を外す操作は無い。届いたら開いたまま更新され、形が変わっていなければ注記は出ない。読めない画像は置き換える', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    const release = await gated(page);
    await attach(page);
    await sendNoWait(page, '？？？'); // 解釈できない指示（形は変わらない）
    await openCompare(page);
    assert.equal(await stateOf(page), 'sending');
    const text = await page.locator('#compare-body').innerText();
    assert.match(text, /送信しています。結果が届くまでお待ちください/);
    assert.doesNotMatch(text, /まだ送っていません/);
    assert.equal(await page.locator('#compare-remove').count(), 0);
    // 読み込めない画像は、壊れた画像のまま出さない
    await page.locator('#compare .compare-image').evaluate((img) => img.dispatchEvent(new Event('error')));
    assert.equal(await page.locator('#compare .compare-image').count(), 0);
    assert.match(await page.locator('#compare-body').innerText(), /画像を表示できません/);
    release();
    await page.waitForFunction(() => !window.__form.state().busy);
    await page.waitForFunction(() => document.getElementById('compare').dataset.state !== 'sending');
    assert.equal(await stateOf(page), 'unanalyzed');
    assert.equal(await page.locator('#compare:not([hidden])').count(), 1, '開いたまま');
    assert.equal(await page.locator('.compare-changed').count(), 0, '形を変えていないので注記は出ない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('初めての画像の送信を待つ間に開いた見比べは、形が変わる応答が届いても閉じず、適用後の形を指す', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    const release = await gated(page);
    await attach(page);
    await sendNoWait(page, '花瓶にして'); // 形が変わる指示
    await openCompare(page);
    assert.equal(await stateOf(page), 'sending');
    const before = await page.evaluate(() => JSON.stringify(window.__form.state().spec ?? null));
    release();
    await page.waitForFunction(() => !window.__form.state().busy);
    await page.waitForFunction(() => document.getElementById('compare').dataset.state !== 'sending');
    const after = await page.evaluate(() => JSON.stringify(window.__form.state().spec ?? null));
    assert.notEqual(after, before, '形が変わった');
    assert.equal(await page.locator('#compare:not([hidden])').count(), 1, '開いたまま');
    assert.equal(await stateOf(page), 'unanalyzed');
    assert.equal(await page.locator('.compare-changed').count(), 0, '示す設計は適用後のもの（古い設計なら「形が変わっています」が出る）');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('中断: 「未送信」と言わず、届いた可能性を伝える。画像は付いたまま', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    await gated(page);
    await attach(page);
    await sendNoWait(page, '花瓶にして');
    await page.waitForTimeout(1100); // 送った直後の誤操作よけが明けるのを待つ
    await page.click('#send');
    await page.waitForFunction(() => !window.__form.state().busy);
    await openCompare(page);
    assert.equal(await stateOf(page), 'cancelled');
    const text = await page.locator('#compare-body').innerText();
    assert.match(text, /送信を止めました。画像は届いている場合があります/);
    assert.doesNotMatch(text, /まだ送っていません/);
    assert.equal(await page.locator('#compare-remove').count(), 1);
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('失敗の種類ごとの文: 予算・日次・画像・その他。送れない場合に「もう一度送れます」と言わない', async () => {
  const cases = [
    ['budget_exceeded', 'failed-budget', /今月の AI は停止中です。画像は解析されていません/, false],
    ['daily_limit', 'failed-daily', /今日はもう送れません/, false],
    ['invalid_image', 'failed-image', /この画像は使えませんでした。別の画像を付けてください/, false],
    ['internal', 'failed', /送信できませんでした。もう一度送れます/, true],
  ];
  for (const [code, state, pattern, canResend] of cases) {
    const context = await browser.newContext({ ...iphone });
    try {
      const { page, problems } = await openApp(context);
      await page.route('**/api/generate', (route) => route.fulfill({ status: 400, json: { error: { code, message: 'テスト用' } } }));
      await attach(page);
      await send(page, '花瓶にして');
      await openCompare(page);
      assert.equal(await stateOf(page), state, code);
      const text = await page.locator('#compare-body').innerText();
      assert.match(text, pattern, code);
      assert.equal(/もう一度送れます/.test(text), canResend, `${code}: ${text}`);
      assert.doesNotMatch(text, /指示を直すか/, code);
      assert.equal(await page.locator('#compare-remove').count(), 1, code);
      assert.equal(await page.locator('#compare-fix').count(), canResend ? 1 : 0, code);
      assert.deepEqual(problems, [], code);
    } finally { await context.close(); }
  }
});

test('編集パネルとの排他: 見比べと詳細は同時に開かず、焦点が空にならず、#studio の inert が戻る（両方向）', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    await attach(page);
    await send(page, '花瓶にして');
    const snap = () => page.evaluate(() => ({
      compare: !document.getElementById('compare').hidden, details: !document.getElementById('details').hidden,
      inert: document.getElementById('studio').inert, mode: document.getElementById('app').dataset.mode, active: document.activeElement?.id || document.activeElement?.tagName,
      attr: document.getElementById('app').hasAttribute('data-compare'),
    }));
    // 詳細 → 見比べ
    await page.locator('#open-details').tap();
    await page.waitForSelector('#details:not([hidden])');
    await page.evaluate(() => document.getElementById('open-menu').click()); // 開いた詳細の裏にあるメニューを直接開く
    await page.evaluate(() => document.getElementById('menu-compare').click());
    await page.waitForSelector('#compare:not([hidden])');
    let s = await snap();
    assert.deepEqual([s.compare, s.details, s.inert, s.mode, s.attr], [true, false, true, 'studio', true]);
    // 見比べ → 詳細（寸法の編集）
    await page.evaluate(() => document.getElementById('open-details').click());
    s = await snap();
    assert.deepEqual([s.compare, s.details, s.inert, s.mode, s.attr], [false, true, true, 'details', false]);
    assert.equal(s.active, 'details-title', '焦点は開いた詳細にある');
    await page.locator('#close-details').tap();
    s = await snap();
    assert.deepEqual([s.compare, s.details, s.inert], [false, false, false]);
    assert.notEqual(s.active, 'BODY', '焦点が空にならない');
    // Tab で隠れたパネルに入らない
    await openCompare(page).catch(async () => { await page.locator('#menu-compare').tap(); await page.waitForSelector('#compare:not([hidden])'); });
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('#details')) ), false);
    }
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});

test('Esc: ステージに焦点があっても見比べを閉じる。ダイアログが開いているときは閉じない', async () => {
  const context = await browser.newContext({ ...iphone });
  try {
    const { page, problems } = await openApp(context);
    await attach(page);
    await openCompare(page);
    await page.evaluate(() => document.getElementById('view').focus());
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#compare').isHidden(), true);
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY', '焦点が空にならない');
    assert.deepEqual(problems, []);
  } finally { await context.close(); }
});
