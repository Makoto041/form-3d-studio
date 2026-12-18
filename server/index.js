// サーバーの起動。設定 → DB → プロバイダー → HTTP の順に組み立てる。
import http from 'node:http';
import path from 'node:path';
import { loadConfig } from './config.js';
import { openDb, WorkStore } from './db.js';
import { Budget, LEDGER_TABLES } from './budget.js';
import { createProvider } from './providers/index.js';
import { createApp } from './app.js';
import { createGenProviders } from './gen/registry.js';
import { GenJobs } from './gen/jobs.js';
import { createGenApi } from './gen/api.js';
import { createTaskPool } from './tasks/pool.js';

export async function startServer(env = process.env, { log = (entry) => console.log(JSON.stringify(entry)) } = {}) {
  const config = loadConfig(env);
  const db = openDb(env.FORM_DB_FILE || path.join(config.dataDir, 'form-studio.sqlite'));
  const { provider, use, reason } = await createProvider(config.ai);
  const budget = new Budget(db, config.ai);
  // 模擬の有料方式専用の帳簿（実際の予算とは別の表。金額は仮想）。
  const simBudget = new Budget(db, { monthlyBudgetUsd: config.gen.simMonthlyBudgetUsd, dailyRequestLimit: config.gen.simDailyLimit }, undefined, { table: LEDGER_TABLES.simulated });
  // 重い形状処理（自由造形の取り込み・組み立て・書き出し）は、子プロセスのプールで行う（製品の起動は必ずプールを渡す）。子は最初の件で起動する。
  const tasks = createTaskPool(config.tasks);
  const jobs = new GenJobs({ db, budget, simBudget, gen: config.gen, printer: config.printer, providers: createGenProviders(config.gen), tasks });
  const handler = await createApp({ config, works: new WorkStore(db), budget, provider, providerReason: reason, genApi: createGenApi({ jobs }), log });
  const server = http.createServer(handler);
  server.requestTimeout = Math.max(120000, config.ai.timeoutMs * (config.ai.maxRetries + 1) + 30000, config.gen.timeoutMs + 30000);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  const { port } = server.address();
  log({ level: 'info', message: `FORM / 3D Studio: http://${config.host}:${port}`, provider: use, reason });
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      server.close(() => { tasks.close().then(() => { db.close(); resolve(); }); });
      server.closeAllConnections();
    }),
  };
}

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) {
  const running = await startServer();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => running.close().then(() => process.exit(0)));
}
