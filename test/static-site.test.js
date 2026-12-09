// プレビュー版の配信物（npm run build:static）と Vercel の設定。実際の Vercel へのデプロイは確かめていない。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SECURITY_HEADERS, buildServiceWorker } from '../server/app.js';
import { headersFor, startStaticServer } from '../scripts/serve-static.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFile(path.join(root, file), 'utf8');

async function walk(dir, prefix = '') {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(...await walk(path.join(dir, entry.name), `${prefix}${entry.name}/`));
    else out.push(`${prefix}${entry.name}`);
  }
  return out.sort();
}

async function buildSite(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'form-site-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'site');
  // 依存のインストールも環境変数も無しで作れる（Vercel のビルドと同じ条件）
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'scripts/build-static.js'), out], { env: { PATH: process.env.PATH }, stdio: 'pipe' });
  return out;
}

test('サーバー版の既定は server のまま（プレビュー版への切り替えは配信物の中だけ）', async () => {
  const config = await import('../web/js/config.js');
  assert.equal(config.BACKEND, 'server');
  // 切り替えは BACKEND だけで決まり、通信の失敗では切り替えない
  const api = await read('web/js/api.js');
  assert.match(api, /export const api = BACKEND === 'local' \? createLocal\(\) : server;/);
  assert.equal((api.match(/createLocal\(\)/g) || []).length, 2); // 定義と、上の 1 か所だけ
});

test('プレビュー版の配信物: サーバーと同じ URL 構成で、違いは BACKEND だけ。サーバーのコードや設定を含まない', async (t) => {
  const out = await buildSite(t);
  const files = await walk(out);
  const web = await walk(path.join(root, 'web'));
  const shared = (await walk(path.join(root, 'shared'))).map((file) => `shared/${file}`);
  assert.deepEqual(files, [...web, ...shared, 'sw.js'].sort());
  for (const file of files) {
    if (file === 'sw.js' || file === 'js/config.js') continue;
    const source = file.startsWith('shared/') ? path.join(root, file) : path.join(root, 'web', file);
    assert.ok((await fs.readFile(path.join(out, file))).equals(await fs.readFile(source)), `${file} が元と違う`);
  }
  const config = await fs.readFile(path.join(out, 'js/config.js'), 'utf8');
  assert.match(config, /^export const BACKEND = 'local';/m);
  assert.doesNotMatch(config, /^export const BACKEND = 'server';/m);
  // サーバー側のコード・設定・鍵の名前は配信物に無い
  assert.ok(!files.some((file) => /^(server|test|e2e|scripts|docs|node_modules)\//.test(file) || /\.env|package\.json|compose|Dockerfile|\.sqlite/.test(file)));
  for (const file of files.filter((name) => /\.(js|html|json|webmanifest)$/.test(name))) {
    const text = await fs.readFile(path.join(out, file), 'utf8');
    assert.doesNotMatch(text, /ANTHROPIC_API_KEY|sk-ant-/, `${file} に鍵に関する文字列がある`);
  }

  // 配信物の中の import（相対・絶対パス）と HTML の参照が、すべて配信物の中のファイルに解決する（web/ と shared/ の新しいモジュールの入れ忘れを検出）
  const present = new Set(files.map((file) => `/${file}`));
  for (const file of files.filter((name) => /\.(js|html)$/.test(name))) {
    const text = await fs.readFile(path.join(out, file), 'utf8');
    const refs = file.endsWith('.html') ? [...text.matchAll(/(?:src|href)="(\/[^"]+)"/g)] : [...text.matchAll(/(?:from\s+|import\s*\(?\s*)['"]((?:\.{1,2})?\/[^'"]+)['"]/g)];
    for (const [, ref] of refs) {
      const target = ref.startsWith('/') ? ref : path.posix.normalize(path.posix.join(path.posix.dirname(`/${file}`), ref));
      assert.ok(present.has(target), `${file} の参照 ${ref} が配信物に無い`);
    }
  }

  // Service Worker: サーバーと同じ一覧をキャッシュし、キャッシュ名だけプレビュー版用
  const worker = await fs.readFile(path.join(out, 'sw.js'), 'utf8');
  const expectedWorker = await buildServiceWorker();
  assert.match(worker, /const CACHE = 'form-studio-[0-9a-f]{16}-preview';/);
  assert.equal(worker.replace("-preview';", "';"), expectedWorker);
  const assets = JSON.parse(/const ASSETS = (\[.*\]);/.exec(worker)[1]);
  // 事前キャッシュに入れるのは配信できる種類だけ（サーバーと同じ規則）。形状カーネルの WASM は含む。ライセンス文書（LICENSE・README.md）は配信物には置くが、キャッシュはしない。
  const served = (file) => /\.(html|js|css|json|webmanifest|png|svg|ico|wasm)$/.test(file);
  assert.deepEqual(assets.filter((url) => url !== '/').map((url) => url.slice(1)).sort(), files.filter((file) => file !== 'sw.js' && file !== 'index.html' && served(file)));
  assert.ok(assets.includes('/shared/vendor/manifold/manifold.wasm') && assets.includes('/shared/model/plan.js'));
  assert.ok(files.includes('shared/vendor/manifold/LICENSE'));

  // 作り直しても同じ内容になる（時刻や乱数を含まない）
  const again = await buildSite(t);
  for (const file of files) assert.ok((await fs.readFile(path.join(out, file))).equals(await fs.readFile(path.join(again, file))), `${file} が作るたびに変わる`);
});

test('プレビュー版の配信物: リポジトリや配信元を出力先にはできない', () => {
  const run = (target) => execFileSync(process.execPath, [path.join(root, 'scripts/build-static.js'), target], { stdio: 'pipe' });
  for (const target of [root, path.dirname(root), path.join(root, 'web'), path.join(root, 'shared/site')]) assert.throws(() => run(target), /出力先が不正/);
});

test('vercel.json: 静的な配信だけ（関数・鍵・デプロイ先の秘密なし）で、検索除けとサーバーと同じ保護ヘッダーを付ける', async () => {
  const config = JSON.parse(await read('vercel.json'));
  const scripts = JSON.parse(await read('package.json')).scripts;
  // 依存のインストールをせず、静的な配信物を作るだけ
  assert.equal(config.framework, null);
  assert.equal(config.installCommand, '');
  assert.equal(config.buildCommand, 'npm run build:static');
  assert.ok(scripts['build:static'].includes('scripts/build-static.js'));
  assert.equal(config.outputDirectory, 'dist/site');
  // main へのマージでは自動でデプロイしない（本番の更新を止め、使うのは PR のプレビューだけ）。
  // 最初のデプロイは Vercel の規則で必ず本番になるので、公開を防ぐのは ignoreCommand（FORM_PREVIEW_PROTECTED=1 までスキップ）と Deployment Protection（docs/deploy.md 5 章）
  // PM 連携のロック専用ブランチ（vercel.json を 1 つだけ持つコミットだけ）もデプロイしない。名前は scripts/pm-bridge.config.json と同じであること。
  const bridge = JSON.parse(await fs.readFile(path.join(root, 'scripts/pm-bridge.config.json'), 'utf8'));
  assert.equal(bridge.lock.branch, 'claude/pm-bridge-lock');
  assert.deepEqual(config.git, { deploymentEnabled: { main: false, [bridge.lock.branch]: false } });
  // CI も、ロックのブランチへの push では動かない（push は main だけ。ロックのブランチは PR を作らない）
  const ci = await fs.readFile(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /on:\n  push:\n    branches: \[main\]\n  pull_request:/);
  // 関数・定期実行・書き換え・環境変数など、静的な配信以外の設定は置かない
  assert.deepEqual(Object.keys(config).sort(), ['$schema', 'buildCommand', 'cleanUrls', 'framework', 'git', 'headers', 'ignoreCommand', 'installCommand', 'outputDirectory', 'trailingSlash']);
  assert.doesNotMatch(JSON.stringify(config), /token|secret|api[_-]?key|ANTHROPIC/i);

  const all = headersFor(config, '/js/main.js');
  assert.equal(all['X-Robots-Tag'], 'noindex, nofollow');
  // サーバーが付ける保護ヘッダーと同じ値（サーバー側を変えたら、ここで気づく）
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) assert.equal(all[key], value, key);
  assert.deepEqual(headersFor(config, '/'), all);
  assert.match(headersFor(config, '/sw.js')['Cache-Control'], /max-age=0/);
});

test('プレビュー版の配信: ファイルだけを返し、API は無い（/api/... は 404）', async (t) => {
  const out = await buildSite(t);
  const site = await startStaticServer({ dir: out });
  t.after(() => site.close());
  const get = (url, init) => fetch(site.url + url, init);
  const index = await get('/');
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /text\/html/);
  assert.equal(index.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(index.headers.get('content-security-policy'), SECURITY_HEADERS['Content-Security-Policy']);
  assert.equal((await get('/shared/spec.js')).status, 200);
  assert.match((await get('/sw.js')).headers.get('content-type'), /javascript/);
  for (const url of ['/api/health', '/api/works', '/api/generate', '/server/app.js', '/package.json', '/.env', '/js/../../package.json']) {
    assert.equal((await get(url)).status, 404, url);
  }
  assert.equal((await get('/api/works', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 404);
});

test('.vercelignore: 除外したあとに残るファイルだけで、同じ配信物が作れる', async (t) => {
  // 書式は .gitignore と同様（https://vercel.com/docs/deployments/vercel-ignore）。ここでは使っている形（/名前 と ドットファイル名）だけを解釈する。
  const patterns = (await read('.vercelignore')).split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  for (const pattern of patterns) assert.match(pattern, /^(\/[\w.-]+|\.env(\.\*)?)$/, `このテストが解釈できない書き方: ${pattern}`);
  const ignored = (name) => patterns.some((pattern) => (pattern === '.env.*' ? name.startsWith('.env.') : name === pattern.replace(/^\//, '')));
  for (const needed of ['web', 'shared', 'server', 'scripts', 'package.json', 'vercel.json']) assert.equal(ignored(needed), false, `${needed} はビルドに要る`);
  for (const dropped of ['test', 'e2e', 'docs', 'data', 'dist', 'node_modules', '.env', '.env.local']) assert.equal(ignored(dropped), true, `${dropped} は除外する`);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'form-ignore-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const copy = path.join(dir, 'repo');
  await fs.mkdir(copy);
  for (const entry of await fs.readdir(root)) {
    if (entry === '.git' || ignored(entry)) continue;
    await fs.cp(path.join(root, entry), path.join(copy, entry), { recursive: true });
  }
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(copy, 'scripts/build-static.js')], { cwd: copy, env: { PATH: process.env.PATH }, stdio: 'pipe' });
  const expected = await buildSite(t);
  const files = await walk(expected);
  assert.deepEqual(await walk(path.join(copy, 'dist/site')), files);
  for (const file of files) {
    assert.ok((await fs.readFile(path.join(copy, 'dist/site', file))).equals(await fs.readFile(path.join(expected, file))), `${file} が違う`);
  }
});
