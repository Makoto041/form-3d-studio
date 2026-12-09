// プレビュー版（サーバーなし）の静的な配信物を作る。Vercel などの静的ホスティングにそのまま置ける。
//   npm run build:static -- [出力先]   既定は dist/site
// 中身はサーバーが配信するものと同じ URL 構成（/ = web/、/shared/ = shared/、/sw.js）で、違いは 1 点だけ:
// js/config.js を BACKEND = 'local' に置き換え、作品の保存と指示の解釈をブラウザの中で行う。
// 依存のインストールは不要。鍵・環境変数・外部通信を使わない。API（/api/...）は配信物に含まれない。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServiceWorker } from '../server/app.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(root, process.argv[2] || 'dist/site');
// 出力先は作り直す前に消すので、リポジトリそのもの・その親・配信元（web/ と shared/）の中は受け付けない。
const inside = (dir, parent) => dir === parent || dir.startsWith(parent + path.sep);
if (inside(root, out) || inside(out, path.join(root, 'web')) || inside(out, path.join(root, 'shared'))) throw new Error(`出力先が不正です: ${out}`);

const visible = (source) => !path.basename(source).startsWith('.');
await fs.rm(out, { recursive: true, force: true });
await fs.cp(path.join(root, 'web'), out, { recursive: true, filter: visible });
await fs.cp(path.join(root, 'shared'), path.join(out, 'shared'), { recursive: true, filter: visible });

// 置き換えるのは BACKEND の値だけ。元のファイルの形が変わっていたら、黙って進めずに止める。
const configFile = path.join(out, 'js/config.js');
const config = await fs.readFile(configFile, 'utf8');
const flag = "export const BACKEND = 'server';";
if (config.split(flag).length !== 2) throw new Error('web/js/config.js に BACKEND の定義が見つかりません（build-static.js と合わせてください）。');
await fs.writeFile(configFile, config.replace(flag, "export const BACKEND = 'local'; // npm run build:static が置き換えた（プレビュー版）"));

// Service Worker はサーバーと同じ生成器を使う（配信ファイルの一覧と内容ハッシュ）。キャッシュ名だけプレビュー版用に分ける。
const worker = (await buildServiceWorker()).replace(/const CACHE = '(form-studio-[0-9a-f]+)';/, "const CACHE = '$1-preview';");
if (!worker.includes("-preview';")) throw new Error('Service Worker のキャッシュ名を置き換えられませんでした。');
await fs.writeFile(path.join(out, 'sw.js'), worker);

async function count(dir) {
  let files = 0;
  let bytes = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { const inner = await count(full); files += inner.files; bytes += inner.bytes; } else { files += 1; bytes += (await fs.stat(full)).size; }
  }
  return { files, bytes };
}
const { files, bytes } = await count(out);
console.log(`プレビュー版の配信物を ${path.relative(root, out) || out} に作りました（${files} ファイル、${(bytes / 1024).toFixed(0)} KB。サーバーなし・モック応答・この端末に保存）。`);
