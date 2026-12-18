// テスト用: メモリ上の DB と任意のプロバイダーでアプリを起動する。鍵・外部通信は一切使わない。
import http from 'node:http';
import { createHash } from 'node:crypto';
import { loadConfig } from '../server/config.js';
import { openDb, WorkStore } from '../server/db.js';
import { Budget, LEDGER_TABLES } from '../server/budget.js';
import { createApp } from '../server/app.js';
import { createMockProvider } from '../server/providers/mock.js';
import { createGenProviders } from '../server/gen/registry.js';
import { GenJobs } from '../server/gen/jobs.js';
import { createGenApi } from '../server/gen/api.js';
import { assetToken } from '../server/gen/token.js';
import { AppError } from '../server/errors.js';
import { findTask } from '../shared/tasks.js';
import { unpackMesh } from '../shared/mesh/pack.js';
import { packedMeshDigest } from '../shared/mesh/digest.js';

/**
 * 試験専用: タスクのプールの代わりに、同じプロセスで shared/tasks.js の一覧を実行する（jobs.js の子プロセスの経路のコードを通す）。
 * GenJobs はプールを必須とし、同じプロセスで実行する経路を持たない。この代役は test/ の中だけにあり、製品のコードからは参照しない
 * （test/gen-fail-closed.test.js がソースを走査して確かめる）。
 * selfIntersect を渡すと、自己交差の検査（mesh.selfIntersections）だけを差し替える（小さな上限・例外の注入。製品のコードに継ぎ目は置かない）。
 * 差し替えた結果にも、製品のタスクと同じく検査した形の指紋（shape）を付ける（selfIntersect が shape を返せば、そちらを使う）。
 * 例外はプールと同じ task_failed（500。例外の文は出さない）にする。入力と結果は構造化複製する（子プロセスと同じく参照を共有しない）。
 * calls に呼ばれたタスクの名前を順に残す。
 */
export function inlineTasks({ selfIntersect } = {}) {
  const calls = [];
  return {
    calls,
    async run(name, input) {
      calls.push(name);
      const copy = structuredClone(input);
      try {
        if (name === 'mesh.selfIntersections' && selfIntersect) return structuredClone({ shape: packedMeshDigest(copy.mesh), ...selfIntersect(unpackMesh(copy.mesh)) });
        const task = findTask(name);
        if (!task) throw new AppError(400, 'unknown_task', '未対応のタスクです。');
        return structuredClone(task(copy));
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(500, 'task_failed', 'タスクの実行に失敗しました。');
      }
    },
    close: async () => {},
  };
}

/**
 * tasks: タスクのプール（または試験の代役）。省くと、同じプロセスの代役 inlineTasks を使う。
 * selfIntersect: 自己交差の検査を差し替える（tasks を省いたときだけ。inlineTasks に渡す）。
 */
export async function startTestApp({ env = {}, provider = createMockProvider(), genProviders = [], tasks = null, selfIntersect, now, dbFile = ':memory:', settleRetry } = {}) {
  if (selfIntersect && tasks) throw new Error('selfIntersect は tasks と同時に使えません。');
  if (!tasks) tasks = inlineTasks({ selfIntersect });
  const config = loadConfig(env);
  const db = openDb(dbFile);
  const budget = new Budget(db, config.ai, now, settleRetry ? { settleRetry } : undefined);
  const simBudget = new Budget(db, { monthlyBudgetUsd: config.gen.simMonthlyBudgetUsd, dailyRequestLimit: config.gen.simDailyLimit }, now, { table: LEDGER_TABLES.simulated, ...(settleRetry ? { settleRetry } : {}) });
  const logs = [];
  // genProviders: 追加の生成方式（有料の方式の規則を確かめるための偽物。実際の通信はしない）。
  const jobs = new GenJobs({ db, budget, simBudget, gen: config.gen, printer: config.printer, providers: createGenProviders(config.gen, genProviders), tasks, now });
  const handler = await createApp({ config, works: new WorkStore(db, now), budget, provider, providerReason: 'test', genApi: createGenApi({ jobs }), log: (entry) => logs.push(entry) });
  const server = http.createServer(handler);
  // テスト中に同期の重い計算（形状カーネル）を挟むと、既定の 5 秒で閉じられた接続を fetch が再利用して ECONNRESET になる。待機中の接続を閉じない。
  server.keepAliveTimeout = 0;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // PUT .../operations は baseToken が必須。試験の本文に baseToken のキーが無ければ、その時点の DB の行から版の識別子を足す
  // （GET は組み立てなどの副作用があるので使わない）。古い画面（token なし）を試すときは `baseToken: undefined` と明示する
  // （キーがあれば足さない。JSON では落ちる）。行が無い id はそのまま送る。
  const withBase = (method, path, body) => {
    const m = method === 'PUT' && body !== null && typeof body === 'object' && !Object.hasOwn(body, 'baseToken') ? /^\/api\/gen\/assets\/([^/]+)\/operations$/.exec(path) : null;
    const row = m && db.prepare('SELECT doc_json FROM mesh_assets WHERE id = ?').get(m[1]);
    return row ? { ...body, baseToken: assetToken(JSON.parse(row.doc_json)) } : body;
  };
  const call = async (method, path, rawBody, headers = {}) => {
    const body = withBase(method, path, rawBody);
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
    base, port, config, db, budget, simBudget, jobs, logs, call, raw,
    close: () => new Promise((resolve) => { server.close(() => { db.close(); resolve(); }); server.closeAllConnections(); }),
  };
}

/** 参考画像の内容の SHA-256（見積もりの発行に渡す識別。画像なしは null）。サーバーの jobs.js と同じ計算。 */
export const imageSha256Of = (image) => (image ? createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex') : null);

/**
 * 試験用: 有料の方式の見積もりを発行し、その承認（{ quoteId, providerId, maxUsd }）を返す。発行できなければ、発行の応答（{ status, data: { error } }）を返す。
 * 返り値: { ok: true, quote, approval } か { ok: false, response }。
 */
export async function approve(app, { prompt = '猫の置物', providerId, image = null }) {
  const response = await app.call('POST', '/api/gen/quotes', { prompt, providerId, imageSha256: imageSha256Of(image) });
  if (response.status !== 201) return { ok: false, response };
  const { quote } = response.data;
  return { ok: true, quote, approval: { quoteId: quote.id, providerId, maxUsd: quote.maxUsd } };
}

/**
 * 試験用: 見積もりを発行して、その承認つきで POST /api/gen/jobs を呼ぶ（有料の方式の通常の経路）。見積もりが発行できなければ、その応答を返す。
 * overrides: 本文の上書き（approval など）。
 */
export async function runPaid(app, { prompt = '猫の置物', providerId, idempotencyKey, image = null, overrides = {} }) {
  const approved = await approve(app, { prompt, providerId, image });
  if (!approved.ok) return approved.response;
  return app.call('POST', '/api/gen/jobs', { prompt, providerId, idempotencyKey, approval: approved.approval, ...(image ? { image } : {}), ...overrides });
}
