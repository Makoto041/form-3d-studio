// HTTP アプリ本体。node:http だけで動く小さなルーターで、依存はすべて引数で受け取る
// （テストでは :memory: の DB と偽プロバイダーを渡して、同じコードをそのまま検証できる）。
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AppError } from './errors.js';
import { costUsd, settleFailure } from './budget.js';
import { readImage } from './image.js';
import { NAME_MAX, PROMPT_MAX } from '../shared/spec.js';
import { composeReply } from '../shared/assistant.js';
import { buildDesign, checkDesign, isModel, normalizeDesign, reportDesign, validateDesign } from '../shared/design.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { toGlb, toStl } from '../shared/geometry/export.js';
import { to3mf } from '../shared/geometry/threemf.js';
import { loadKernel } from '../shared/kernel.js';
import { applyPlan } from '../shared/model/plan.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC_ROOTS = [['/shared/', path.join(ROOT, 'shared')], ['/', path.join(ROOT, 'web')]];
const MAX_BODY = 64 * 1024;
const MAX_BODY_WITH_IMAGE = 1_800_000; // 参考画像（base64）を含む生成リクエストの上限
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.wasm': 'application/wasm',
};
// script-src の 'wasm-unsafe-eval' は、同梱した形状カーネル（WebAssembly）のコンパイルだけを許可する。eval や外部スクリプトは許可しない。
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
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
  // 配信しない種類のファイル（ライセンス文書など）を事前キャッシュに入れると、1 件の 404 で全体の登録が失敗する。
  for (let i = files.length - 1; i >= 0; i--) if (!TYPES[path.extname(files[i][1])]) files.splice(i, 1);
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

async function readJson(req, limit = MAX_BODY) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
    throw new AppError(415, 'unsupported_media_type', 'Content-Type は application/json である必要があります。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new AppError(413, 'payload_too_large', 'リクエストが大きすぎます。');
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
  const result = validateDesign(input);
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

// クライアントが決める id（任意）。crypto.randomUUID() の形（小文字 16 進 8-4-4-4-12）だけを受ける。
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function optionalId(value, name) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw new AppError(400, 'invalid_request', `${name} は UUID の形式で指定してください。`);
  return value;
}

function versionInput(body, { newWork = false } = {}) {
  onlyKeys(body, newWork ? ['spec', 'source', 'prompt', 'reply', 'id', 'versionId'] : ['spec', 'source', 'prompt', 'reply', 'versionId']);
  const ids = { id: newWork ? optionalId(body.id, 'id') : undefined, versionId: optionalId(body.versionId, 'versionId') };
  if (!SOURCES.includes(body.source)) throw new AppError(400, 'invalid_request', `source は ${SOURCES.join(' / ')} のいずれかです。`);
  const spec = requireSpec(body.spec);
  // 保存の入口では、実際に書き出す解像度でも組み立てて確かめる（表示では成立し、出力で破綻する設計を保存させない）。
  const problem = checkDesign(spec, { thorough: true });
  if (problem) throw new AppError(400, 'invalid_spec', problem);
  return { spec, source: body.source, prompt: optionalText(body.prompt, 'prompt', PROMPT_MAX), reply: optionalText(body.reply, 'reply', 2000), ...ids };
}

/**
 * @param {{config: object, works: import('./db.js').WorkStore, budget: import('./budget.js').Budget,
 *          provider: object, providerReason: string, genApi?: Function|null, log?: (entry: object) => void}} deps
 */
export async function createApp({ config, works, budget, provider, providerReason, genApi = null, log = () => {} }) {
  await loadKernel(); // 穴・仕切り・部品の実測に使う形状カーネル（同梱の WASM）。以降の形状処理は同期で呼べる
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
    onlyKeys(body, ['prompt', 'spec', 'image']);
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > PROMPT_MAX) {
      throw new AppError(400, 'invalid_request', `指示は 1〜${PROMPT_MAX} 文字で入力してください。`);
    }
    const current = body.spec === undefined || body.spec === null ? null : requireSpec(body.spec);
    const image = readImage(body.image);
    if (generating) throw new AppError(429, 'busy', '前の生成が終わっていません。少し待ってください。');
    generating = true;
    try {
      const worstCase = provider.billable ? provider.worstCaseUsd(current, image) : 0;
      const price = provider.billable ? config.ai.price : null;
      const base = { provider: provider.name, model: provider.model };
      // 課金される呼び出しは、送信する前に最大コストを予約として書き込む（上限の確認と同じトランザクション）。
      // 応答を待つ間にプロセスが止まっても、予約は最大コストのまま残り、再起動後の上限判定に効く。
      const reservation = provider.billable ? budget.reserve({ ...base, worstCaseUsd: worstCase }) : null;
      const settle = (entry) => {
        if (reservation === null) return budget.record({ ...base, ...entry });
        try {
          return budget.settle(reservation, entry);
        } catch {
          // 精算できなかった（未精算の印は Budget が立てる）。生の例外の文（SQLite の内部）は応答に出さない。
          throw settleFailure();
        }
      };
      let result;
      try {
        result = await provider.generate({ prompt: body.prompt.trim(), spec: current, image });
      } catch (error) {
        const extra = error instanceof AppError ? error.extra : {};
        const reported = extra.usage !== undefined && extra.usage !== null;
        const known = reported ? costUsd(extra.usage, price) : null;
        // 「報告はあるが読めない」（読めない usage、またはアダプタの usageInvalid）は、最大額・estimated で記録したうえで帳簿を止める。
        // 止めるには、読めない費用（NaN）をそのまま精算へ渡す。Budget.settle が予約額・推定・トークン 0 で記録し、invalid_cost の停止の印を同じトランザクションで書く。
        const broken = extra.usageInvalid === true || reported;
        // 再試行で失敗した前の試行のうち、課金されたか分からないものの推定額（アダプタが最大額で数える）。最終の試行の費用に足す。予約額で切らない（超えたら精算が超過として扱う）。
        // 値があるのに有限の 0 以上でないときは、読めない使用量と同じ扱い（NaN で精算 → invalid_cost で停止）。
        const priorBad = extra.priorUsd !== undefined && !(Number.isFinite(extra.priorUsd) && extra.priorUsd >= 0);
        const prior = priorBad ? 0 : (extra.priorUsd ?? 0);
        if (priorBad) settle({ costUsd: Number.NaN, estimated: true, status: error.code || 'error' });
        else if (known !== null) settle({ ...extra.usage, costUsd: known + prior, ...(prior > 0 ? { estimated: true } : {}), status: error.code });
        // 利用量が不明な失敗は、最大コストを使ったものとして記録する（過小計上しない）。「報告なし」だけなら止めない。
        else if (provider.billable && (broken || extra.billed !== 'none')) settle({ costUsd: broken ? Number.NaN : worstCase, estimated: true, status: error.code || 'error' });
        else if (prior > 0) settle({ costUsd: prior, estimated: true, status: error.code || 'error' });
        else settle({ status: error.code || 'error' });
        throw error instanceof AppError ? error : new AppError(500, 'generate_failed', '生成に失敗しました。もう一度試してください。');
      }
      // 成功でも利用量が読めないときは最大額を estimated で記録する。プランは後段で検証するので、結果は返す。
      const measured = costUsd(result.usage, price);
      // 再試行の前の試行で課金されたか分からないぶん（priorUsd）を足す。足したときは推定の印を付ける。
      const priorBad = result.priorUsd !== undefined && !(Number.isFinite(result.priorUsd) && result.priorUsd >= 0);
      const prior = priorBad ? 0 : (result.priorUsd ?? 0);
      const cost = measured === null ? worstCase : measured + prior;
      const usage = measured === null ? { costUsd: cost, estimated: true } : { ...result.usage, costUsd: cost };
      // 報告なし（usage が無い・null）は最大額・estimated で止めない。報告はあるが読めない（アダプタの usageInvalid、または読めない usage）は、同じ記録に加えて帳簿を止める（NaN を渡す。上の失敗の経路と同じ）。
      const broken = priorBad || measured === null && (result.usageInvalid === true || (result.usage !== undefined && result.usage !== null));
      if (broken) settle({ costUsd: Number.NaN, estimated: true, status: 'ok' });
      else if (measured === null) settle({ costUsd: cost, estimated: true, status: 'ok' });
      else settle({ ...result.usage, costUsd: cost, ...(prior > 0 ? { estimated: true } : {}), status: 'ok' });

      // プロバイダーの出力は信頼しない。構造を厳格に検証し、実際にメッシュが成立することまで確認する。
      const invalid = (detail) => new AppError(502, 'ai_invalid_output', `AI の出力が仕様に合いませんでした。現在の形は変更していません。${detail ? `（${detail}）` : ''}`);
      if (typeof result.reply !== 'string') throw invalid();
      let candidate = result.spec;
      let reply = result.reply;
      let created = result.created === true;
      let changes = Array.isArray(result.changes) ? result.changes : [];
      if (result.plan !== undefined) {
        // プラン方式（実 API）: 変更操作をここで現在の設計に適用する。触れていない値は構造上そのまま残る。
        const applied = applyPlan(current, result.plan);
        if (!applied.ok) throw invalid(applied.message);
        created = applied.created;
        changes = applied.changes;
        // 何も変わらなかったときは、変換前の設計（旧形式のままかもしれない）をそのまま返す。
        candidate = !applied.created && !applied.changes.length ? current : applied.spec;
        reply = composeReply({ applied, plan: result.plan, lead: result.reply });
      }
      let spec = current;
      let notes = [];
      if (candidate !== null && candidate !== undefined) {
        const normalized = normalizeDesign(candidate);
        if (!normalized.ok) throw invalid();
        const problem = checkDesign(normalized.spec, { thorough: true });
        if (problem) throw new AppError(502, 'ai_invalid_output', `AI の出力からは形を作れませんでした。現在の形は変更していません。（${problem}）`);
        spec = normalized.spec;
        notes = normalized.notes;
      }
      const changed = spec !== null && JSON.stringify(spec) !== JSON.stringify(current);
      return {
        reply: [reply, ...notes].join('\n'),
        spec,
        changed,
        created: changed && (created || current === null),
        changes: changes.map((change) => change.text).filter((text) => typeof text === 'string').slice(0, 60),
        image: result.image ?? null,
        provider: provider.name,
        model: provider.model,
        usage,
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

  const MODEL_TYPES = { stl: 'model/stl', glb: 'model/gltf-binary', '3mf': 'model/3mf' };

  async function modelFile(id, ext, versionId) {
    requireWork(works.get(id));
    const version = works.getVersion(id, versionId);
    if (!version) throw new AppError(404, 'not_found', '指定の版が見つかりません。');
    const spec = requireSpec(version.spec);
    let design;
    try { design = buildDesign(spec, 'export', { measure: true }); } catch { throw new AppError(500, 'invalid_mesh', 'この版からメッシュを生成できなかったため、出力を中止しました。'); }
    if (!design.parts.every((part) => inspectMesh(part.mesh).valid)) throw new AppError(500, 'invalid_mesh', 'メッシュの基本検証に失敗したため、出力を中止しました。');
    // 画面の品質レポートと同じ判定を、サーバーでも必ず通す（API を直接呼んでも、止めるべき設計は書き出せない）。
    const report = reportDesign(spec, config.printer, design);
    if (!report.exportable) {
      const blocking = report.blocking ?? [];
      throw new AppError(422, 'not_exportable', `品質レポートに「問題」があるため、出力を中止しました${blocking.length ? `（${blocking.join('、')}）` : ''}。設計を直してから書き出してください。`, { blocking });
    }
    // STL と 3MF は造形用（部品を並べた姿勢）、GLB は表示用（組み立てた姿勢）。
    const data = ext === 'stl' ? toStl(design.plate)
      : ext === 'glb' ? toGlb(design.display, { color: spec.color, name: spec.name })
        : await to3mf(design.parts.map((part) => ({ name: part.label, mesh: part.mesh })), { title: spec.name });
    // 名前に対になっていないサロゲートが紛れていても、ファイル名の符号化で落ちないようにする。
    const filename = `${spec.name}-v${version.seq}.${ext}`.toWellFormed();
    return {
      data: Buffer.from(data),
      headers: {
        'Content-Type': MODEL_TYPES[ext],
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
        provider: { name: provider.name, model: provider.model, billable: provider.billable, vision: provider.vision === true, reason: providerReason },
        budget: budget.status(),
        printer: config.printer,
        limits: { promptMax: PROMPT_MAX, nameMax: NAME_MAX },
      });
    }
    // 自由造形（外部で作られたメッシュ）の API は server/gen/ に分けてある。ここでは同一オリジンの確認と入出力だけを受け持つ。
    if (genApi && pathname.startsWith('/api/gen/')) {
      const out = await genApi({ method, pathname, searchParams: url.searchParams, readJson: (limit) => readJson(req, limit) });
      return out.data ? send(res, out.status, out.data, out.headers) : sendJson(res, out.status, out.json);
    }
    if (pathname === '/api/generate' && method === 'POST') return sendJson(res, 200, await generate(await readJson(req, MAX_BODY_WITH_IMAGE)));
    if (pathname === '/api/works' && method === 'GET') return sendJson(res, 200, { works: works.list() });
    if (pathname === '/api/works' && method === 'POST') return sendJson(res, 201, { work: works.create(versionInput(await readJson(req), { newWork: true })) });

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
    if ((m = new RegExp(`^/api/works/${ID}/model\\.(stl|glb|3mf)$`).exec(pathname)) && method === 'GET') {
      const version = url.searchParams.get('version');
      if (version !== null && !new RegExp(`^${ID}$`).test(version)) throw new AppError(400, 'invalid_request', 'version の形式が不正です。');
      const file = await modelFile(m[1], m[2], version);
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
        // 本文を読み切らずに断った接続は再利用させない（残りの本文が次のリクエストと混ざらないように閉じる）。
        if (known && error.status === 413) res.setHeader('Connection', 'close');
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
