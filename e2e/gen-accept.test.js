// Phase 6 の受入（CLAUDE.md「受入条件」）のうち、自由造形の通し 1 本を固定する。
// iPhone 14 相当の画面で: 指示 → 模擬の生成（無料）→ 実メッシュの回転 → 加工（長辺の指定）→ 作品として保存（v1）→
// 再修正して v2 → 版の履歴 2 件 → STL / GLB の書き出し（長さ・三角形数・外寸）→ ページを読み直して資産一覧から再表示 → 再書き出し。
// あわせて (b) canvas のドラッグで描画が実際に変わること、(c) 通しの間、ページと service worker から localhost（127.0.0.1）以外への HTTP(S) の request が 0 件であること。
// 鍵・実 API・外部通信なし（サーバーは一時ポート・メモリ上の DB。生成は模擬の mock-creative で費用は 0）。Chromium による模擬で、実機 Safari の確認ではない。
// 費用の承認の段（PR #78）はここには入れない。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
const VIEWPORT = { width: 390, height: 664 };

let server;
let browser;
let context;
let page;
const problems = [];
const requests = []; // 通しの間にページと service worker が出した HTTP(S) の request の URL（WebSocket・ブラウザ本体の通信・サーバー側からの通信は入らない）
before(async () => {
  server = await startServer({ FORM_PORT: '0', FORM_DB_FILE: ':memory:' }, { log: () => {} });
  browser = await chromium.launch();
  context = await browser.newContext({ ...iphone, viewport: VIEWPORT, screen: VIEWPORT, acceptDownloads: true });
  context.on('request', (request) => requests.push(request.url()));
  page = await context.newPage();
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.close();
});

/** 通信を伴わない URL（data: / blob: / about:）か、127.0.0.1・localhost へのものだけを「内側」とする。それ以外は外部。 */
function isInside(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (['data:', 'blob:', 'about:'].includes(u.protocol)) return true;
  return ['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol) && ['127.0.0.1', 'localhost'].includes(u.hostname);
}

const probe = () => page.evaluate(() => { const p = window.__form.probe(); return { checksum: p.checksum, coverage: p.coverage, triangles: p.triangles, view: p.view }; });
const ready = () => page.waitForSelector('#mesh-ops[data-state=ready]');
/** 加工の欄が確かめ終わるまで待つ（「確かめています」が消え、保存の欄が出る）。 */
const settled = () => page.waitForFunction(() => !document.getElementById('ops-work-box').hidden && !/確かめています/.test(document.getElementById('ops-work-text').innerText));
const resultText = () => page.locator('#ops-result').innerText();
const waitResult = (re) => page.waitForFunction((src) => new RegExp(src).test(document.getElementById('ops-result').innerText), re.source);
/** 描画が画面に出るまで（次の 2 フレーム）待つ。画面の写真を撮る前に使う。 */
const painted = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const byNumber = (a, b) => a - b;
const SHOWN_STEP = 0.06; // 画面の寸法は小数 1 桁に丸める（最大 0.05 mm の差）。float32 の誤差の分だけ広げた
const sizeOf = async () => (await page.locator('#ops-size').innerText()).replace(' mm', '').split(' × ').map(Number);

async function addScale(to) {
  const n = await page.locator('#ops-list li').count();
  await page.locator('#ops-kind').selectOption('scale');
  await page.locator('#ops-axis').selectOption('longest');
  await page.locator('#ops-to').fill(String(to));
  await page.locator('#ops-add-scale').tap();
  await page.waitForFunction((k) => document.querySelectorAll('#ops-list li').length === k + 1
    && document.getElementById('mesh-ops').dataset.state === 'ready' && !document.getElementById('mesh-ops').hasAttribute('aria-busy'), n);
}

async function exportFile(selector) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator(selector).tap()]);
  return fs.readFile(await download.path());
}

/** バイナリ STL を読む: 長さ = 84 + 50n を確かめ、三角形数と座標から外寸（mm）を返す。 */
function readStl(buf) {
  const n = buf.readUInt32LE(80);
  assert.equal(buf.length, 84 + 50 * n, `STL の長さ ${buf.length} と三角形数 ${n} が合わない`);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    for (let v = 0; v < 3; v++) {
      for (let a = 0; a < 3; a++) {
        const x = buf.readFloatLE(84 + i * 50 + 12 + v * 12 + a * 4);
        if (x < min[a]) min[a] = x;
        if (x > max[a]) max[a] = x;
      }
    }
  }
  return { triangles: n, extent: max.map((m, i) => m - min[i]) };
}

/** GLB を読む: magic・version・total length・BIN チャンクの型と長さを確かめ、メッシュの三角形数（非インデックス = 頂点数 ÷ 3）と、
 *  BIN の座標（m の float32）から求めた外寸（mm）を返す。外寸はアクセサの min / max に頼らず、実際の座標から数える。 */
function readGlb(buf) {
  assert.equal(buf.subarray(0, 4).toString('latin1'), 'glTF');
  assert.equal(buf.readUInt32LE(4), 2, 'version');
  assert.equal(buf.readUInt32LE(8), buf.length, 'total length が実際の長さと違う');
  const jsonLength = buf.readUInt32LE(12);
  assert.equal(buf.readUInt32LE(16), 0x4e4f534a, '最初のチャンクが JSON ではない');
  const gltf = JSON.parse(buf.subarray(20, 20 + jsonLength).toString('utf8'));
  assert.equal(gltf.meshes.length, 1);
  assert.equal(gltf.meshes[0].primitives.length, 1);
  const primitive = gltf.meshes[0].primitives[0];
  assert.equal(primitive.indices, undefined, '非インデックスのはず（面ごとに頂点を持つ）');
  const vertices = gltf.accessors[primitive.attributes.POSITION].count;
  assert.equal(vertices % 3, 0);
  const binStart = 20 + jsonLength;
  const binLength = buf.readUInt32LE(binStart);
  assert.equal(buf.readUInt32LE(binStart + 4), 0x004e4942, '2 つ目のチャンクが BIN ではない');
  assert.equal(binLength, buf.length - 20 - jsonLength - 8, 'BIN チャンクの長さが全体の長さと合わない');
  const accessor = gltf.accessors[primitive.attributes.POSITION];
  assert.equal(accessor.componentType, 5126, 'POSITION は float32');
  assert.equal(accessor.type, 'VEC3');
  const view = gltf.bufferViews[accessor.bufferView];
  const stride = view.byteStride ?? 12;
  const base = binStart + 8 + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  assert.ok(base + (vertices - 1) * stride + 12 <= buf.length, 'POSITION が BIN の外を指している');
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertices; i++) {
    for (let a = 0; a < 3; a++) {
      const x = buf.readFloatLE(base + i * stride + a * 4);
      if (x < min[a]) min[a] = x;
      if (x > max[a]) max[a] = x;
    }
  }
  return { triangles: vertices / 3, extent: max.map((m, i) => (m - min[i]) * 1000) };
}

/** PNG（8 bit・RGB / RGBA・非インターレース）を復号する。ページの CSP は data: URL の fetch を拒むので、画素の比較は Node 側で行う。 */
function decodePng(buf) {
  assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG');
  let off = 8;
  let w = 0;
  let h = 0;
  let colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      colorType = data[9];
      assert.ok(data[8] === 8 && data[12] === 0, 'PNG の形式が想定外');
    }
    if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  const bpp = { 2: 3, 6: 4 }[colorType];
  assert.ok(bpp, `PNG の color type ${colorType}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0;
      const b = y ? out[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * stride + x] = v & 255;
    }
  }
  return { w, h, bpp, data: out };
}

/** 2 枚の画像で、色が目に見えて違う画素の割合（0〜1）。 */
function pixelDiffRatio(bufA, bufB) {
  const A = decodePng(bufA);
  const B = decodePng(bufB);
  assert.deepEqual([A.w, A.h], [B.w, B.h], '画像の大きさが違う');
  let diff = 0;
  for (let i = 0; i < A.w * A.h; i++) {
    const j = i * A.bpp;
    if (Math.abs(A.data[j] - B.data[j]) + Math.abs(A.data[j + 1] - B.data[j + 1]) + Math.abs(A.data[j + 2] - B.data[j + 2]) > 24) diff++;
  }
  return diff / (A.w * A.h);
}

test('1. 指示 → 模擬の生成 → 回転 → 長辺 100 → v1 → 長辺 80 → v2 → 履歴 2 件 → STL・GLB → 読み直して資産一覧から再表示', async () => {
  await page.goto(server.url);
  await page.waitForFunction(() => window.__form?.state().online === true);

  // 1. 指示を送ると方式の提案が出る。無料の模擬の形を選ぶ
  await page.fill('#prompt', '猫の置物を作って');
  await page.click('#send');
  await page.waitForFunction(() => document.querySelectorAll('.msg.assistant').length > 0 && !window.__form.state().busy);
  await page.locator('#note-action').tap();
  await page.waitForSelector('#gen[data-state=mock]');
  assert.match(await page.locator('#gen').innerText(), /模擬/);

  // 2. 模擬の生成（費用 0）→ 実メッシュがステージに描かれる
  await page.locator('#gen-run').tap();
  await page.waitForSelector('#app[data-gen=result]');
  const first = await probe();
  assert.ok(first.triangles > 100, `三角形 ${first.triangles}`);
  assert.ok(first.coverage > 0.02, `描画面積 ${first.coverage}`);
  assert.equal(await page.locator('#gen-badge').innerText(), '模擬');

  // 3. (b) canvas のドラッグで回転する: 視点・描画の検算値・実際の画素が変わる
  const stage = page.locator('#view');
  const box = await stage.boundingBox();
  await painted();
  const before = await page.screenshot({ clip: box });
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx - 70, cy);
  await page.mouse.down();
  await page.mouse.move(cx - 20, cy + 6, { steps: 8 });
  await page.mouse.move(cx + 70, cy - 10, { steps: 12 });
  await page.mouse.up();
  await painted();
  const afterDrag = await page.screenshot({ clip: box });
  const rotated = await probe();
  assert.notDeepEqual(rotated.view, first.view, '視点が変わっていない');
  assert.ok(Math.abs(rotated.view.yaw - first.view.yaw) > 0.5, `yaw ${first.view.yaw} → ${rotated.view.yaw}`);
  assert.notEqual(rotated.checksum, first.checksum, '描画の検算値が同じ');
  assert.ok(rotated.coverage > 0.02, '回転後に形が消えた');
  assert.ok(!before.equals(afterDrag), '画面の画素が同一');
  const ratio = pixelDiffRatio(before, afterDrag);
  assert.ok(ratio > 0.01, `画素の差が小さい ${(ratio * 100).toFixed(2)}%`);

  // 4. 加工: 開始時は大きさ未指定。長辺 100 mm を指定すると寸法が出る
  await page.locator('#gen-ops').tap();
  await ready();
  assert.match(await page.locator('#ops-size').innerText(), /未指定/);
  await addScale(100);
  assert.equal(Math.max(...await sizeOf()), 100);
  const size1 = await page.locator('#ops-size').innerText();

  // 5. 作品として保存（v1）
  await settled();
  await page.locator('#ops-work-save').tap();
  await waitResult(/を v1 として作品に保存しました。/);
  const works = (await (await fetch(`${server.url}/api/gen/mesh-works?limit=50`)).json()).works;
  assert.equal(works.length, 1);

  // 6. もう一度修正（長辺 80 mm）して v2。作品は 1 つのまま、版が 2 つになる
  await addScale(80);
  assert.equal(Math.max(...await sizeOf()), 80);
  const size2 = await page.locator('#ops-size').innerText();
  assert.notEqual(size2, size1);
  await settled();
  assert.match(await page.locator('#ops-work-save').innerText(), /v2/);
  await page.locator('#ops-work-save').tap();
  await waitResult(/を v2 として作品に保存しました。/);
  const work = (await (await fetch(`${server.url}/api/gen/mesh-works/${works[0].id}`)).json()).work;
  assert.equal(work.versionCount, 2);
  assert.equal((await (await fetch(`${server.url}/api/gen/mesh-works?limit=50`)).json()).works.length, 1);

  // 7. 履歴は 2 件（見出しと行）
  assert.match(await page.locator('#ops-history-title').innerText(), /2 件/);
  await page.locator('#ops-history-title').tap();
  assert.equal(await page.locator('#ops-history-list .ops-version').count(), 2);

  // 8. STL: 長さ = 84 + 50n、外寸の長辺は 80 mm
  await page.locator('#ops-export-box').scrollIntoViewIfNeeded();
  const stlBuf = await exportFile('#ops-export-stl');
  await waitResult(/書き出しました/);
  const stl = readStl(stlBuf);
  assert.ok(stl.triangles > 100, `三角形 ${stl.triangles}`);
  assert.ok(Math.abs(Math.max(...stl.extent) - 80) < 0.05, `STL の長辺 ${stl.extent}`);
  // 長辺だけでなく 3 辺とも、画面の寸法（表示の丸めの幅以内）と合う
  const shown = (await sizeOf()).sort(byNumber);
  const stlSides = [...stl.extent].sort(byNumber);
  for (let a = 0; a < 3; a++) assert.ok(Math.abs(stlSides[a] - shown[a]) <= SHOWN_STEP, `STL の 3 辺 ${stlSides} と画面の寸法 ${shown} が合わない`);

  // 9. GLB: magic・version・total length・BIN チャンク、三角形数は STL と同じ、外寸（m → mm）も STL と同じ
  const glb = readGlb(await exportFile('#ops-export-glb'));
  await waitResult(/-mock\.glb を書き出しました/);
  assert.equal(glb.triangles, stl.triangles, 'GLB と STL の三角形数が違う');
  assert.ok(Math.abs(Math.max(...glb.extent) - 80) < 0.05, `GLB の長辺 ${glb.extent}`);
  const glbSides = [...glb.extent].sort(byNumber);
  for (let a = 0; a < 3; a++) assert.ok(Math.abs(glbSides[a] - stlSides[a]) < 0.05, `GLB の 3 辺 ${glbSides} と STL の 3 辺 ${stlSides} が合わない`);

  // 10. ページを読み直すと、作品一覧に作品（最新 v2）が残る
  await page.reload();
  await page.waitForFunction(() => window.__form?.state().online === true);
  await page.locator('#open-collection').tap();
  await page.waitForSelector('#mesh-work-list .mesh-row');
  assert.match(await page.locator('#mesh-work-list .mesh-row').first().innerText(), /最新 v2/);

  // 11. 資産一覧から再表示: 寸法・操作・保存済みの版・履歴が書き出し時と同じで、再書き出しの STL も同じ大きさ
  await page.locator('#open-assets').tap();
  await page.waitForSelector('#assets .asset-row button.open');
  await page.locator('#assets .asset-row button.open').first().tap();
  await ready();
  await settled();
  const reopened = await probe();
  assert.ok(reopened.triangles > 100 && reopened.coverage > 0.02, `再表示の描画 ${JSON.stringify(reopened)}`);
  assert.equal(await page.locator('#ops-size').innerText(), size2, '再表示の寸法が保存時と違う');
  assert.equal(await page.locator('#ops-list li').count(), 2);
  assert.match(await page.locator('#ops-work-text').innerText(), /v2 と同じ形/);
  assert.match(await page.locator('#ops-history-title').innerText(), /2 件/);
  const again = await exportFile('#ops-export-stl');
  const stl2 = readStl(again);
  assert.equal(stl2.triangles, stl.triangles);
  assert.equal(again.length, stlBuf.length);
  assert.ok(Math.abs(Math.max(...stl2.extent) - 80) < 0.05, `再書き出しの長辺 ${stl2.extent}`);
  assert.ok(again.equals(stlBuf), '再書き出しの STL が最初と同じ内容ではない');

  assert.deepEqual(problems, []);
});

test('2. (c) 通しの間、127.0.0.1（localhost）以外への request は 0 件', () => {
  assert.ok(requests.length > 20, `request が少なすぎる（${requests.length} 件）。通しが走っていない可能性`);
  assert.ok(requests.some((url) => url.startsWith(server.url)), '自分のサーバーへの request が見えない');
  assert.deepEqual(requests.filter((url) => !isInside(url)), []);
});
