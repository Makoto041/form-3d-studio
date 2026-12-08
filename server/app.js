// HTTP アプリ本体。node:http だけで動く小さなルーターで、依存はすべて引数で受け取る
// （テストでは :memory: の DB と偽プロバイダーを渡して、同じコードをそのまま検証できる）。
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AppError } from './errors.js';
import { costUsd } from './budget.js';
import { NAME_MAX, PROMPT_MAX, buildMesh, normalizeSpec, validateSpec } from '../shared/spec.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { toGlb, toStl } from '../shared/geometry/export.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC_ROOTS = [['/shared/', path.join(ROOT, 'shared')], ['/', path.join(ROOT, 'web')]];
const MAX_BODY = 64 * 1024;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
const SOURCES = ['ai', 'manual', 'restore'];
const ID = '([0-9a-f-]{36})';

async function listFiles(dir, prefix) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(full, `${prefix}${entry.name}/`));
    else out.push([`${prefix}${entry.name}`, full]);
  }
  return out;
}

/** Service Worker を生成する。配信ファイルの内容ハッシュをキャッシュ名にするので、更新時に古いキャッシュが残らない。 */
async function buildServiceWorker() {
  const files = [];
  for (const [prefix, dir] of STATIC_ROOTS) files.push(...await listFiles(dir, prefix));
  files.sort((a, b) => a[0].localeCompare(b[0]));
  const hash = createHash('sha256');
  for (const [url, full] of files) hash.update(url).update(await fs.readFile(full));
  const assets = ['/', ...files.map(([url]) => url).filter((url) => url !== '/index.html')];
  return `// 生成ファイル（server/app.js）。アプリ本体はネットワーク優先、失敗時のみキャッシュを使う。
const CACHE = 'form-studio-${hash.digest('hex').slice(0, 16)}';
const ASSETS = ${JSON.stringify(assets)};
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key.startsWith('form-studio-') && key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // API は常にネットワークへ。作品データや AI 応答をキャッシュしない。
  if (event.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const cached = async () => (await caches.match(event.request, { ignoreSearch: true })) || (event.request.mode === 'navigate' && await caches.match('/')) || null;
  event.respondWith(fetch(event.request).then(async (response) => {
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE).then((cache) => cache.put(event.request, copy));
    }
    // サーバー停止中に中継プロキシが返す 5xx でも、キャッシュがあればアプリを起動できるようにする。
    return (response.status >= 500 && await cached()) || response;
  }).catch(async () => (await cached()) || Response.error()));
});
`;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function sendJson(res, status, data) {
  send(res, status, JSON.stringify(data), { 'Content-Type': TYPES['.json'] });
}

async function readJson(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
    throw new AppError(415, 'unsupported_media_type', 'Content-Type は application/json である必要があります。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new AppError(413, 'payload_too_large', 'リクエストが大きすぎます。');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object');
    return data;
  } catch {
    throw new AppError(400, 'invalid_json', 'JSON を解釈できませんでした。');
  }
}

function onlyKeys(body, keys) {
  for (const key of Object.keys(body)) {
    if (!keys.includes(key)) throw new AppError(400, 'invalid_request', `未知の項目です: ${key}`);
  }
}

function requireSpec(input) {
  const result = validateSpec(input);
  if (!result.ok) {
    throw new AppError(400, 'invalid_spec', '設計データが不正です: ' + result.errors.map((e) => `${e.path} ${e.message}`).join(' '), { errors: result.errors });
  }
  return result.spec;
}

function optionalText(value, name, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max) throw new AppError(400, 'invalid_request', `${name} は ${max} 文字以内の文字列です。`);
  return value;
}

function versionInput(body) {
  onlyKeys(body, ['spec', 'source', 'prompt', 'reply']);
  if (!SOURCES.includes(body.source)) throw new AppError(400, 'invalid_request', `source は ${SOURCES.join(' / ')} のいずれかです。`);
  const spec = requireSpec(body.spec);
  if (!inspectMesh(buildMesh(spec, 'preview')).valid) throw new AppError(400, 'invalid_spec', 'この設計からは正しいメッシュを生成できません。');
  return { spec, source: body.source, prompt: optionalText(body.prompt, 'prompt', PROMPT_MAX), reply: optionalText(body.reply, 'reply', 2000) };
}

/**
 * @param {{config: object, works: import('./db.js').WorkStore, budget: import('./budget.js').Budget,
 *          provider: object, providerReason: string, log?: (entry: object) => void}} deps
 */
export async function createApp({ config, works, budget, provider, providerReason, log = () => {} }) {
  const serviceWorker = await buildServiceWorker();
  const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]', ...config.allowedHosts]);
  let generating = false;

  function checkHost(req) {
    if (allowedHosts.has('*')) return;
    const host = (req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    // DNS リバインディング対策。許可していないホスト名での到達は拒否する。
    if (!allowedHosts.has(host)) throw new AppError(421, 'host_not_allowed', 'このホスト名でのアクセスは許可されていません（FORM_ALLOWED_HOSTS を確認）。');
  }

  function checkSameOrigin(req) {
    // 他サイトのページからの書き込み（CSRF）を拒否する。
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') throw new AppError(403, 'cross_site', '他のサイトからの操作は許可されていません。');
    const origin = req.headers.origin;
    if (origin) {
      let url = null;
      try { url = new URL(origin); } catch { /* 不正な Origin は拒否 */ }
      // Host と一致するか、許可済みホスト名であること（中継プロキシが Host を書き換える構成に備える）。
      const ok = url && (url.host === req.headers.host || allowedHosts.has(url.hostname.toLowerCase()) || allowedHosts.has('*'));
      if (!ok) throw new AppError(403, 'cross_site', '他のサイトからの操作は許可されていません。');
    }
  }

  async function generate(body) {
    onlyKeys(body, ['prompt', 'spec']);
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > PROMPT_MAX) {
      throw new AppError(400, 'invalid_request', `指示は 1〜${PROMPT_MAX} 文字で入力してください。`);
    }
    const current = body.spec === undefined || body.spec === null ? null : requireSpec(body.spec);
    if (generating) throw new AppError(429, 'busy', '前の生成が終わっていません。少し待ってください。');
    generating = true;
    try {
      const worstCase = provider.billable ? provider.worstCaseUsd(current) : 0;
      const price = provider.billable ? config.ai.price : null;
      const base = { provider: provider.name, model: provider.model };
      // 課金される呼び出しは、送信する前に最大コストを予約として書き込む（上限の確認と同じトランザクション）。
      // 応答を待つ間にプロセスが止まっても、予約は最大コストのまま残り、再起動後の上限判定に効く。
      const reservation = provider.billable ? budget.reserve({ ...base, worstCaseUsd: worstCase }) : null;
      const settle = (entry) => (reservation === null ? budget.record({ ...base, ...entry }) : budget.settle(reservation, entry));
      let result;
      try {
        result = await provider.generate({ prompt: body.prompt.trim(), spec: current });
      } catch (error) {
        const extra = error instanceof AppError ? error.extra : {};
        if (extra.usage) settle({ ...extra.usage, costUsd: costUsd(extra.usage, price), status: error.code });
        // 利用量が不明な失敗は、最大コストを使ったものとして記録する（過小計上しない）。
        else if (provider.billable && extra.billed !== 'none') settle({ costUsd: worstCase, estimated: true, status: error.code || 'error' });
        else settle({ status: error.code || 'error' });
        throw error instanceof AppError ? error : new AppError(500, 'generate_failed', '生成に失敗しました。もう一度試してください。');
      }
      const cost = costUsd(result.usage, price);
      settle({ ...result.usage, costUsd: cost, status: 'ok' });

      // プロバイダーの出力は信頼しない。構造を厳格に検証し、実際にメッシュが成立することまで確認する。
      const normalized = normalizeSpec(result.spec);
      if (!normalized.ok || typeof result.reply !== 'string') {
        throw new AppError(502, 'ai_invalid_output', 'AI の出力が仕様に合いませんでした。現在の形は変更していません。');
      }
      if (!inspectMesh(buildMesh(normalized.spec, 'preview')).valid) {
        throw new AppError(502, 'ai_invalid_output', 'AI の出力からは正しいメッシュを生成できませんでした。現在の形は変更していません。');
      }
      const changed = JSON.stringify(normalized.spec) !== JSON.stringify(current);
      return {
        reply: [result.reply, ...normalized.notes].join('\n'),
        spec: normalized.spec,
        changed,
        provider: provider.name,
        model: provider.model,
        usage: { ...result.usage, costUsd: cost },
        budget: budget.status(),
      };
    } finally {
      generating = false;
    }
  }

  function requireWork(work) {
    if (!work) throw new AppError(404, 'not_found', '作品が見つかりません。');
    return work;
  }

  function modelFile(id, ext, versionId) {
    requireWork(works.get(id));
    const version = works.getVersion(id, versionId);
    if (!version) throw new AppError(404, 'not_found', '指定の版が見つかりません。');
    const spec = requireSpec(version.spec);
    const mesh = buildMesh(spec, 'export');
    if (!inspectMesh(mesh).valid) throw new AppError(500, 'invalid_mesh', 'メッシュの基本検証に失敗したため、出力を中止しました。');
    const data = ext === 'stl' ? toStl(mesh) : toGlb(mesh, { color: spec.color, name: spec.name });
    const filename = `${spec.name}-v${version.seq}.${ext}`;
    return {
      data: Buffer.from(data),
      headers: {
        'Content-Type': ext === 'stl' ? 'model/stl' : 'model/gltf-binary',
        'Content-Disposition': `attachment; filename="form-model.${ext}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      },
    };
  }

  async function api(req, res, url) {
    const { pathname } = url;
    const method = req.method;
    let m;
    if (method !== 'GET' && method !== 'HEAD') checkSameOrigin(req);

    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        provider: { name: provider.name, model: provider.model, billable: provider.billable, reason: providerReason },
        budget: budget.status(),
        printer: config.printer,
        limits: { promptMax: PROMPT_MAX, nameMax: NAME_MAX },
      });
    }
    if (pathname === '/api/generate' && method === 'POST') return sendJson(res, 200, await generate(await readJson(req)));
    if (pathname === '/api/works' && method === 'GET') return sendJson(res, 200, { works: works.list() });
    if (pathname === '/api/works' && method === 'POST') return sendJson(res, 201, { work: works.create(versionInput(await readJson(req))) });

    if ((m = new RegExp(`^/api/works/${ID}$`).exec(pathname))) {
      if (method === 'GET') return sendJson(res, 200, { work: requireWork(works.get(m[1])) });
      if (method === 'DELETE') {
        if (!works.delete(m[1])) throw new AppError(404, 'not_found', '作品が見つかりません。');
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'PATCH') {
        const body = await readJson(req);
        onlyKeys(body, ['name']);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name || name.length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) throw new AppError(400, 'invalid_request', `名前は 1〜${NAME_MAX} 文字で入力してください。`);
        return sendJson(res, 200, { work: requireWork(works.rename(m[1], name)) });
      }
    }
    if ((m = new RegExp(`^/api/works/${ID}/versions$`).exec(pathname)) && method === 'POST') {
      return sendJson(res, 201, { work: requireWork(works.addVersion(m[1], versionInput(await readJson(req)))) });
    }
    if ((m = new RegExp(`^/api/works/${ID}/model\\.(stl|glb)$`).exec(pathname)) && method === 'GET') {
      const version = url.searchParams.get('version');
      if (version !== null && !new RegExp(`^${ID}$`).test(version)) throw new AppError(400, 'invalid_request', 'version の形式が不正です。');
      const file = modelFile(m[1], m[2], version);
      return send(res, 200, file.data, file.headers);
    }
    throw new AppError(404, 'not_found', 'API が見つかりません。');
  }

  async function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new AppError(405, 'method_not_allowed', '許可されていないメソッドです。');
    if (url.pathname === '/sw.js') {
      return send(res, 200, serviceWorker, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' });
    }
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { throw new AppError(400, 'bad_path', 'パスが不正です。'); }
    if (pathname.endsWith('/')) pathname += 'index.html';
    for (const [prefix, dir] of STATIC_ROOTS) {
      if (!pathname.startsWith(prefix)) continue;
      const full = path.resolve(dir, pathname.slice(prefix.length));
      const inside = full.startsWith(dir + path.sep);
      const hidden = pathname.split('/').some((part) => part.startsWith('.'));
      const type = TYPES[path.extname(full)];
      if (!inside || hidden || !type) break;
      let data;
      try { data = await fs.readFile(full); } catch { break; }
      return send(res, 200, req.method === 'HEAD' ? '' : data, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    }
    throw new AppError(404, 'not_found', 'ページが見つかりません。');
  }

  return async function handler(req, res) {
    const started = performance.now();
    let pathname = '';
    try {
      checkHost(req);
      const url = new URL(req.url, 'http://localhost');
      pathname = url.pathname;
      if (pathname.startsWith('/api/')) await api(req, res, url);
      else await serveStatic(req, res, url);
    } catch (error) {
      const known = error instanceof AppError;
      if (!known) log({ level: 'error', message: String(error?.stack || error) });
      if (!res.headersSent) {
        sendJson(res, known ? error.status : 500, { error: { code: known ? error.code : 'internal', message: known ? error.message : 'サーバー内部でエラーが発生しました。' } });
      } else res.end();
    } finally {
      // 本文・ヘッダー・クエリは記録しない（指示文や秘密情報をログへ出さないため）。
      if (pathname.startsWith('/api/')) log({ level: 'info', method: req.method, path: pathname, status: res.statusCode, ms: Math.round(performance.now() - started) });
    }
  };
}

// 静的な配信物（scripts/build-static.js）と vercel.json の検査（test/static-site.test.js）が、サーバーと同じものを使うための公開。
export { SECURITY_HEADERS, buildServiceWorker };
