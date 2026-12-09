// プレビュー版の配信物（npm run build:static）を、静的ホスティングと同じ条件で手元に配信する。
//   npm run preview:static   →  http://127.0.0.1:8788
// ファイルをそのまま返すだけで、API は無い（/api/... は 404）。vercel.json の headers を同じように付けるので、
// Vercel に置いたときの CSP で動くことを手元と通しテスト（e2e/static.test.js）で確かめられる。Vercel そのものの再現ではない。
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.wasm': 'application/wasm',
};

/** vercel.json の headers のうち、パスに当てはまるものをまとめる（source はパス全体に一致する正規表現として扱う）。 */
export function headersFor(config, pathname) {
  const out = {};
  for (const rule of config.headers ?? []) {
    if (!new RegExp(`^${rule.source}$`).test(pathname)) continue;
    for (const { key, value } of rule.headers) out[key] = value;
  }
  return out;
}

export async function startStaticServer({ dir = path.join(root, 'dist/site'), port = 0, host = '127.0.0.1' } = {}) {
  const site = path.resolve(dir);
  const config = JSON.parse(await fs.readFile(path.join(root, 'vercel.json'), 'utf8'));
  await fs.access(path.join(site, 'index.html')); // 先に npm run build:static が必要
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push(`${req.method} ${url.pathname}`);
    const headers = headersFor(config, url.pathname);
    const notFound = () => { res.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404: NOT_FOUND'); };
    if (req.method !== 'GET' && req.method !== 'HEAD') return notFound();
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return notFound(); }
    if (pathname.endsWith('/')) pathname += 'index.html';
    const full = path.resolve(site, `.${pathname}`);
    const type = TYPES[path.extname(full)];
    if (!full.startsWith(site + path.sep) || pathname.split('/').some((part) => part.startsWith('.')) || !type) return notFound();
    let data;
    try { data = await fs.readFile(full); } catch { return notFound(); }
    res.writeHead(200, { 'Cache-Control': 'public, max-age=0, must-revalidate', ...headers, 'Content-Type': type });
    res.end(req.method === 'HEAD' ? '' : data);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const running = await startStaticServer({ port: Number(process.env.PORT) || 8788 });
  console.log(`プレビュー版（サーバーなし・モック応答・この端末に保存）: ${running.url}`);
}
