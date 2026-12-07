// ビルド検査。このアプリはバンドル工程を持たず、web/ と shared/ をそのまま配信する。
// 代わりにここで「配信物が壊れていないこと」を確かめ、サンプルの出力ファイルを dist/ に作る。
//  1. すべての JS の構文チェック
//  2. ブラウザ向けモジュールの import がすべて実在するファイルを指すこと
//  3. HTML・マニフェストが参照するファイルが実在すること
//  4. 各形状のサンプル STL / GLB / 検証レポートの生成
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SHAPE_TYPES } from '../shared/shapes/index.js';
import { buildMesh, defaultSpec } from '../shared/spec.js';
import { qualityReport } from '../shared/quality.js';
import { toGlb, toStl } from '../shared/geometry/export.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = (file) => path.relative(root, file);

async function walk(dir) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full));
    else out.push(full);
  }
  return out;
}
const exists = (file) => fs.access(file).then(() => true, () => false);
const problems = [];

// 1. 構文チェック
const scripts = [];
for (const dir of ['server', 'shared', 'web', 'scripts', 'test', 'e2e']) {
  scripts.push(...(await walk(path.join(root, dir))).filter((file) => file.endsWith('.js')));
}
for (const file of scripts) {
  try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); } catch (error) { problems.push(`構文エラー: ${rel(file)}\n${error.stderr}`); }
}

// 2. ブラウザ向けモジュールの import 解決（/shared/... は shared/ へ、相対パスはそのまま）
const browserModules = scripts.filter((file) => file.startsWith(path.join(root, 'web')) || file.startsWith(path.join(root, 'shared')));
for (const file of browserModules) {
  const source = await fs.readFile(file, 'utf8');
  for (const [, specifier] of source.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
    let target;
    if (specifier.startsWith('/shared/')) target = path.join(root, specifier);
    else if (specifier.startsWith('/')) target = path.join(root, 'web', specifier);
    else if (specifier.startsWith('.')) target = path.resolve(path.dirname(file), specifier);
    else { problems.push(`ブラウザで解決できない import: ${rel(file)} -> ${specifier}`); continue; }
    if (!(await exists(target))) problems.push(`import 先がない: ${rel(file)} -> ${specifier}`);
  }
}

// 3. HTML・マニフェストの参照
const html = await fs.readFile(path.join(root, 'web/index.html'), 'utf8');
for (const [, url] of html.matchAll(/(?:href|src)="(\/[^"]*)"/g)) {
  if (!(await exists(path.join(root, 'web', url)))) problems.push(`index.html の参照先がない: ${url}`);
}
const manifest = JSON.parse(await fs.readFile(path.join(root, 'web/manifest.webmanifest'), 'utf8'));
for (const icon of manifest.icons) {
  if (!(await exists(path.join(root, 'web', icon.src)))) problems.push(`マニフェストのアイコンがない: ${icon.src}`);
}

// 4. サンプル出力
const out = path.join(root, 'dist/samples');
await fs.rm(path.join(root, 'dist'), { recursive: true, force: true });
await fs.mkdir(out, { recursive: true });
for (const type of SHAPE_TYPES) {
  const spec = defaultSpec(type);
  const mesh = buildMesh(spec, 'export');
  const report = qualityReport(spec, mesh);
  if (!report.exportable) problems.push(`${type}: 既定の設計が基本検証を通らない`);
  await fs.writeFile(path.join(out, `${type}.stl`), Buffer.from(toStl(mesh)));
  await fs.writeFile(path.join(out, `${type}.glb`), Buffer.from(toGlb(mesh, { color: spec.color, name: spec.name })));
  await fs.writeFile(path.join(out, `${type}.report.json`), JSON.stringify({ spec, report }, null, 2));
  console.log(`${type}: ${report.metrics.triangles} 面 / ${report.metrics.dimensions.join(' × ')} mm / 検証 ${report.level}`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`OK: JS ${scripts.length} 件の構文、ブラウザ向け import、配信ファイルの参照を確認し、dist/samples を生成しました。`);
