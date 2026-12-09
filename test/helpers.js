// テスト用: メモリ上の DB と任意のプロバイダーでアプリを起動する。鍵・外部通信は一切使わない。
import http from 'node:http';
import { loadConfig } from '../server/config.js';
import { openDb, WorkStore } from '../server/db.js';
import { Budget } from '../server/budget.js';
import { createApp } from '../server/app.js';
import { createMockProvider } from '../server/providers/mock.js';
import { createGenProviders } from '../server/gen/registry.js';
import { GenJobs } from '../server/gen/jobs.js';
import { createGenApi } from '../server/gen/api.js';

export async function startTestApp({ env = {}, provider = createMockProvider(), genProviders = [], now, selfIntersect } = {}) {
  const config = loadConfig(env);
  const db = openDb(':memory:');
  const budget = new Budget(db, config.ai, now);
  const logs = [];
  // genProviders: 追加の生成方式（有料の方式の規則を確かめるための偽物。実際の通信はしない）。
  // selfIntersect: 自己交差の検査を差し替える（小さな上限を注入するため。省略すれば製品と同じ既定）。
  const jobs = new GenJobs({ db, budget, gen: config.gen, printer: config.printer, providers: createGenProviders(config.gen, genProviders), now, ...(selfIntersect ? { selfIntersect } : {}) });
  const handler = await createApp({ config, works: new WorkStore(db, now), budget, provider, providerReason: 'test', genApi: createGenApi({ jobs }), log: (entry) => logs.push(entry) });
  const server = http.createServer(handler);
  // テスト中に同期の重い計算（形状カーネル）を挟むと、既定の 5 秒で閉じられた接続を fetch が再利用して ECONNRESET になる。待機中の接続を閉じない。
  server.keepAliveTimeout = 0;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const call = async (method, path, body, headers = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const type = response.headers.get('content-type') || '';
    const data = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, data };
  };
  /** fetch はパスを正規化するので、生のパスや Host を送る検証には http.request を使う。 */
  const raw = (path, headers = {}) => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject).end();
  });
  return {
    base, port, config, db, budget, jobs, logs, call, raw,
    close: () => new Promise((resolve) => { server.close(() => { db.close(); resolve(); }); server.closeAllConnections(); }),
  };
}
