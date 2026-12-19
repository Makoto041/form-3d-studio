// 鍵なしの既定の構成（製品の起動 startServer・一時ポート・一時 DB）で、模擬の生成 → 見積 → 承認 → 模擬実行 → 保存 → 書き出しを通す間、
// localhost 以外への接続（net / tls / http(s) / fetch / DNS）が 1 件も起きないことを固定する（CI が実 API・外部へ出ない保証）。
// 計測は、同じプロセスの node の入口を包む（外向きは記録して止める。実際には外へ出ない）。包みが効くことは自己検査で確かめる。
// 範囲: このプロセスの入口だけ。形状処理の子プロセス（env 空で起動）の通信は見ていない。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { startServer } from '../server/index.js';

const LOCAL = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const attempts = [];
const outward = (kind, host) => {
  const h = String(host ?? 'localhost').toLowerCase();
  if (LOCAL.has(h)) return false;
  attempts.push(`${kind}:${h}`);
  return true;
};
const blocked = (what) => Object.assign(new Error(`blocked ${what}`), { code: 'ENETUNREACH' });
const hostOf = (input) => { try { return new URL(typeof input === 'string' || input instanceof URL ? input : input.url).hostname; } catch { return String(input?.hostname ?? input?.host ?? 'localhost'); } };

function install() {
  const restore = [];
  const patch = (obj, key, make) => { const original = obj[key]; obj[key] = make(original); restore.push(() => { obj[key] = original; }); };
  patch(net.Socket.prototype, 'connect', (original) => function connect(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0]; // net.connect は正規化した [options, callback] を渡す
    const options = first !== null && typeof first === 'object' ? first : null;
    const unix = options ? Boolean(options.path) : typeof first === 'string' && !/^\d+$/.test(first);
    const host = options ? options.host : typeof args[1] === 'string' ? args[1] : undefined;
    if (!unix && outward('net', host)) { process.nextTick(() => this.destroy(blocked(host))); return this; }
    return original.apply(this, args);
  });
  patch(tls, 'connect', () => (options = {}) => { outward('tls', options.host ?? options.servername); throw blocked('tls'); });
  for (const mod of [http, https]) for (const key of ['request', 'get']) patch(mod, key, () => (...args) => { outward(mod === http ? 'http' : 'https', hostOf(args[0])); throw blocked(key); });
  patch(globalThis, 'fetch', (original) => (input, init) => (outward('fetch', hostOf(input)) ? Promise.reject(blocked('fetch')) : original(input, init)));
  for (const key of ['lookup', 'resolve', 'resolve4', 'resolve6']) {
    patch(dns, key, (original) => (host, ...rest) => {
      if (!outward('dns', host)) return original(host, ...rest);
      const callback = rest.find((r) => typeof r === 'function');
      process.nextTick(() => callback?.(blocked(host)));
      return undefined;
    });
    patch(dns.promises, key, (original) => (host, ...rest) => (outward('dns', host) ? Promise.reject(blocked(host)) : original(host, ...rest)));
  }
  return () => restore.reverse().forEach((fn) => fn());
}

test('計測の自己検査: 外向きの試み（net・tls・http・https・fetch・DNS）を 1 件ずつ検出し、実際には外へ出ない。localhost は数えない', async () => {
  const uninstall = install();
  try {
    attempts.length = 0;
    const sock = net.connect(80, 'egress-check.invalid');
    await new Promise((resolve) => sock.once('error', resolve));
    assert.throws(() => tls.connect({ host: 'tls-check.invalid', port: 443 }));
    assert.throws(() => http.get('http://http-check.invalid/'));
    assert.throws(() => https.request('https://https-check.invalid/'));
    await assert.rejects(fetch('https://fetch-check.invalid/'));
    await assert.rejects(dns.promises.lookup('dns-check.invalid'));
    assert.deepEqual(attempts, ['net:egress-check.invalid', 'tls:tls-check.invalid', 'http:http-check.invalid', 'https:https-check.invalid', 'fetch:fetch-check.invalid', 'dns:dns-check.invalid']);
    attempts.length = 0;
    await assert.rejects(fetch('http://127.0.0.1:1/'), '閉じたローカルのポートは普通の接続失敗（検出はしない）');
    assert.deepEqual(attempts, []);
  } finally { uninstall(); attempts.length = 0; }
});

test('鍵なしの既定の構成: 指示 → 保存 → STL、自由造形 → 見積 → 承認 → 模擬実行 → 確定 → 保存 → 書き出しの間、localhost 以外への通信が 0 件', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'form-no-egress-'));
  const uninstall = install();
  attempts.length = 0;
  let running;
  try {
    // 鍵・実 API の設定は渡さない（模擬の有料方式だけ有効にする）。環境変数は渡した分だけが設定になる。
    running = await startServer({ FORM_PORT: '0', FORM_DB_FILE: path.join(dir, 'db.sqlite'), FORM_DATA_DIR: dir, FORM_GEN_ULTRA: 'mock' }, { log: () => {} });
    const call = async (method, p, body) => {
      const r = await fetch(running.url + p, { method, headers: { Origin: running.url, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const buf = Buffer.from(await r.arrayBuffer());
      return { status: r.status, buf, data: (r.headers.get('content-type') || '').includes('json') ? JSON.parse(buf.toString('utf8')) : null };
    };
    const health = await call('GET', '/api/health');
    assert.deepEqual([health.status, health.data.provider.name, health.data.provider.billable], [200, 'mock', false]);

    // 精密設計: 指示 → 模擬の解釈 → 保存 → STL
    const gen = await call('POST', '/api/generate', { prompt: '直径15cmの鉢が入る鉢カバー、色はセージ' });
    assert.equal(gen.status, 200);
    const work = await call('POST', '/api/works', { spec: gen.data.spec, source: 'ai', prompt: 'x', reply: gen.data.reply });
    assert.equal(work.status, 201);
    const stl = await call('GET', `/api/works/${work.data.work.id}/model.stl`);
    assert.equal(stl.status, 200);

    // 自由造形: 見積 → 承認 → 模擬実行 → 確定 → 保存 → 書き出し
    const quote = (await call('POST', '/api/gen/quotes', { prompt: '猫の置物', providerId: 'mock-ultra' })).data.quote;
    const job = await call('POST', '/api/gen/jobs', { prompt: '猫の置物', providerId: 'mock-ultra', idempotencyKey: 'no-egress-key-0001', approval: { quoteId: quote.id, providerId: 'mock-ultra', maxUsd: quote.maxUsd } });
    assert.deepEqual([job.status, job.data.job.status, job.data.job.mock], [201, 'succeeded', true]);
    const id = job.data.job.assetId;
    const sized = await call('PUT', `/api/gen/assets/${id}/operations`, { operations: [{ op: 'scale', axis: 'longest', to: 90 }], baseToken: job.data.asset.version.token });
    assert.equal(sized.status, 200, JSON.stringify(sized.data).slice(0, 300));
    const token = sized.data.asset.version.token;
    assert.equal((await call('POST', `/api/gen/assets/${id}/confirm`, { token })).status, 200);
    assert.equal((await call('POST', `/api/gen/assets/${id}/save`, { token, workId: null })).status, 201);
    for (const ext of ['stl', 'glb']) assert.equal((await call('GET', `/api/gen/assets/${id}/model.${ext}?token=${token}`)).status, 200, ext);
  } finally {
    const seen = [...attempts];
    uninstall();
    attempts.length = 0;
    await running?.close();
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(seen, [], `外向きの通信の試み: ${seen.join(', ')}`);
  }
});
