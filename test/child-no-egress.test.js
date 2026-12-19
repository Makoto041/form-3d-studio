// 形状処理の子プロセス（server/tasks/worker.js が入口）と共有コード（shared/）が、外向きの通信・子の再起動の手段を持たないことを、ソースの走査で固定する。
// test/no-egress.test.js は親プロセスの中しか計測しない（子は env 空で起動し、別のプロセスなので計測が届かない）。その穴を、実行ではなく静的な走査で塞ぐ。
// 走査の対象:
//   (a) 子の入口 server/tasks/worker.js から import（静的・動的の文字列・new URL('./x.js', import.meta.url)）を再帰してたどった全ファイル
//   (b) shared/ の全ファイル（ブラウザとサーバーで共用。子が読み込む範囲を含む）。vendor は別枠（下記）
//   (c) server/tasks/ のうち親側の pool.js を除く全ファイル（pool.js は子を起こす側で、child_process を使うのが役目）
// 見るもの: node:net・tls・http・https・http2・dgram・dns・child_process・cluster、fetch(・WebSocket・XMLHttpRequest・EventSource・sendBeacon、
//   動的 import（引数が文字列でないもの）・require・createRequire・process.binding・process.dlopen、node: 以外の bare な import（npm パッケージ）。
// 同梱の Manifold（shared/vendor/manifold/manifold.js）は Emscripten の出力で、ブラウザ用の枝に fetch・XMLHttpRequest が含まれる（Node では ENVIRONMENT_IS_NODE の枝で fs から読む）。
//   同梱物はハッシュで固定されている（test/kernel.test.js）ので、ここでは「使う Node の組み込みモジュールが fs・module・path・url だけで、通信・子プロセスのモジュールは無い」ことだけを見る。
// 範囲外: 走査はソースの文字列で、実行時の振る舞い（eval・文字列の連結で作った名前など）の完全な証明ではない。eval / new Function も別途検出する。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ROOT = new URL('../', import.meta.url).pathname;
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const FORBIDDEN_MODULES = new Set(['net', 'tls', 'http', 'https', 'http2', 'dgram', 'dns', 'dns/promises', 'child_process', 'cluster']);
const FORBIDDEN_WORDS = [
  [/\bfetch\s*\(/, 'fetch('], [/\bWebSocket\b/, 'WebSocket'], [/\bXMLHttpRequest\b/, 'XMLHttpRequest'], [/\bEventSource\b/, 'EventSource'], [/\bsendBeacon\b/, 'sendBeacon'],
  [/\bprocess\s*\.\s*binding\b/, 'process.binding'], [/\bprocess\s*\.\s*dlopen\b/, 'process.dlopen'], [/\bcreateRequire\b/, 'createRequire'], [/(?<![\w$.])require\s*\(/, 'require('],
  [/(?<![\w$.])eval\s*\(/, 'eval('], [/\bnew\s+Function\b/, 'new Function'],
];

// コメントを除く（文字列の中の // は残す）。ブロックコメントと行コメントを、文字列・テンプレート・正規表現リテラルを避けて外す簡易の走査。
export function stripComments(src) {
  let out = '';
  for (let i = 0; i < src.length;) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 2; out += ' '; continue; }
    if (c === '/' && next === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
    if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { j += src[j] === '\\' ? 2 : 1; }
      out += src.slice(i, j + 1); i = j + 1; continue;
    }
    out += c; i += 1;
  }
  return out;
}

// ソース 1 つの違反と、たどる先（相対のファイル）を返す。
export function scanSource(rawSource) {
  const src = stripComments(rawSource);
  const violations = [];
  const edges = [];
  const builtins = new Set();
  const classify = (spec, how) => {
    if (spec.startsWith('.') || spec.startsWith('/')) { edges.push(spec); return; }
    const name = spec.startsWith('node:') ? spec.slice(5) : spec;
    if (!spec.startsWith('node:') && !/^(fs|path|url|module|v8|crypto|os|util|events|stream|buffer|assert|zlib|perf_hooks|worker_threads|timers|string_decoder)$/.test(spec) && !FORBIDDEN_MODULES.has(spec)) violations.push(`${how}: パッケージ ${spec}`);
    builtins.add(name);
    if (FORBIDDEN_MODULES.has(name)) violations.push(`${how}: ${spec}`);
  };
  for (const m of src.matchAll(/\bimport\s*(?:[\w$*{}\s,]+?\s*from\s*)?(['"])([^'"]+)\1/g)) classify(m[2], 'import');
  for (const m of src.matchAll(/\bexport\s*(?:[\w$*{}\s,]+?)\s*from\s*(['"])([^'"]+)\1/g)) classify(m[2], 'export from');
  for (const m of src.matchAll(/\bimport\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g)) classify(m[2], '動的 import');
  for (const m of src.matchAll(/\bimport\s*\(\s*(?!['"`])/g)) violations.push(`動的 import（引数が文字列でない）: ${src.slice(m.index, m.index + 30).replace(/\s+/g, ' ')}`);
  for (const m of src.matchAll(/\bimport\s*\(\s*`[^`]*\$\{/g)) violations.push(`動的 import（テンプレートで組み立て）: ${m[0]}`);
  for (const m of src.matchAll(/(?<![\w$.])require\s*\(\s*(['"])([^'"]+)\1/g)) { classify(m[2], 'require'); }
  for (const m of src.matchAll(/new\s+(?:Worker|URL)\s*\(\s*(['"])(\.[^'"]+\.m?js)\1\s*,\s*import\.meta\.url/g)) edges.push(m[2]); // 子の見張り（watchdog.js）など
  for (const [re, label] of FORBIDDEN_WORDS) if (re.test(src)) violations.push(label);
  return { violations: [...new Set(violations)], edges, builtins };
}

const posix = (p) => p.split(path.sep).join('/');
function closure(entry) {
  const seen = new Map(); // 相対パス → scanSource の結果
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    const result = scanSource(read(file));
    seen.set(file, result);
    for (const e of result.edges) {
      const target = posix(path.normalize(path.join(path.dirname(file), e)));
      assert.ok(!target.startsWith('..'), `${file} が範囲外の ${e} を読む`);
      queue.push(target);
    }
  }
  return seen;
}
const listJs = (dir) => readdirSync(path.join(ROOT, dir), { recursive: true }).map(posix).filter((f) => /\.m?js$/.test(f)).map((f) => `${dir}/${f}`);
const VENDOR = 'shared/vendor/manifold/manifold.js';

test('走査の自己検査: 禁止の語・モジュール・動的な読み込みを検出し、コメントや文字列中の無害な語は誤検出しない', () => {
  const bad = {
    'net の import': ['import net from \'node:net\';', 'import: node:net'],
    'tls の import（node: なし）': ['import tls from "tls";', 'import: tls'],
    'http の import': ['import { get } from \'node:http\';', 'import: node:http'],
    'https の import': ['import https from \'node:https\'', 'import: node:https'],
    'http2 の import': ['import h from \'node:http2\'', 'import: node:http2'],
    'dgram の import': ['import d from \'node:dgram\'', 'import: node:dgram'],
    'dns の import': ['import dns from \'node:dns\'', 'import: node:dns'],
    'dns/promises の動的 import': ['const d = await import(\'node:dns/promises\');', '動的 import: node:dns/promises'],
    'child_process の import': ['import { fork } from \'node:child_process\';', 'import: node:child_process'],
    'cluster の require': ['const c = require(\'node:cluster\');', 'require: node:cluster'],
    'export from': ['export { request } from \'node:https\';', 'export from: node:https'],
    'fetch': ['const r = await fetch(url);', 'fetch('],
    'WebSocket': ['const s = new WebSocket(u);', 'WebSocket'],
    'XMLHttpRequest': ['new XMLHttpRequest()', 'XMLHttpRequest'],
    '動的 import（変数）': ['const m = await import(name);', '動的 import（引数が文字列でない）: import(name);'],
    '動的 import（テンプレート）': ['await import(`node:${x}`)', '動的 import（テンプレートで組み立て）: import(`node:${'],
    'process.binding': ['process.binding(\'tcp_wrap\')', 'process.binding'],
    'createRequire': ['const r = createRequire(import.meta.url);', 'createRequire'],
    'eval': ['eval(code)', 'eval('],
    'new Function': ['new Function(\'return 1\')', 'new Function'],
    'npm パッケージ': ['import x from \'undici\';', 'import: パッケージ undici'],
  };
  for (const [label, [source, expected]] of Object.entries(bad)) {
    const { violations } = scanSource(source);
    assert.ok(violations.some((v) => v.startsWith(expected) || v === expected), `${label} を検出する（${JSON.stringify(violations)}）`);
  }
  const clean = [
    '// import net from \'node:net\'; fetch(x)\nconst a = 1;',
    '/* import http from "node:http"; new WebSocket(u) */\nexport const b = 2;',
    'const msg = "fetch の結果";\nconst url = \'http://example.com/a//b\'; // fetch(x)',
    'import { Worker } from \'node:worker_threads\';\nimport { readFileSync } from \'node:fs\';\nimport x from \'./x.js\';',
    'const prefetch = 1; const refetch = prefetch + 1; obj.fetched = 2; const evaluate = 3;',
  ];
  for (const source of clean) assert.deepEqual(scanSource(source).violations, [], source);
  // 相対 import と new URL(…, import.meta.url) はたどる先になる
  assert.deepEqual(scanSource('import a from \'./a.js\';\nexport * from "../b/c.js";\nconst w = new URL(\'./watchdog.js\', import.meta.url);\nawait import(\'./k/m.js\');').edges.sort(), ['../b/c.js', './a.js', './k/m.js', './watchdog.js']);
  // コメント除去が文字列の中の // と /* を壊さない
  assert.equal(stripComments('const u = "http://a/b"; // c\nconst v = \'/*x*/\';').trim(), 'const u = "http://a/b"; \nconst v = \'/*x*/\';');
});

test('子の入口 server/tasks/worker.js から import をたどった全ファイルに、通信・子プロセス・動的な読み込みが無い', () => {
  const files = closure('server/tasks/worker.js');
  const names = [...files.keys()];
  // 走査が実際に効いている: 一覧が空でなく、子が読む既知のファイルを含み、親側の pool.js は含まない
  assert.ok(names.length >= 15, `たどったファイル数 ${names.length}`);
  for (const known of ['server/tasks/worker.js', 'server/tasks/serve.js', 'server/tasks/watchdog.js', 'shared/tasks.js', 'shared/kernel.js', 'shared/mesh/pipeline.js', 'shared/mesh/intersect.js', 'shared/mesh/formats.js', VENDOR]) {
    assert.ok(names.includes(known), `${known} をたどっている（${names.join(', ')}）`);
  }
  assert.ok(!names.includes('server/tasks/pool.js'), '親側の pool.js は子の読み込み範囲に入らない');
  assert.ok(names.every((f) => f.startsWith('shared/') || f.startsWith('server/tasks/')), `子が読むのは shared/ と server/tasks/ だけ: ${names.filter((f) => !f.startsWith('shared/') && !f.startsWith('server/tasks/'))}`);
  const found = [];
  for (const [file, result] of files) {
    if (file === VENDOR) continue;
    for (const v of result.violations) found.push(`${file}: ${v}`);
  }
  assert.deepEqual(found, []);
});

test('shared/（vendor を除く全ファイル）と server/tasks/（親側の pool.js を除く）に、通信・子プロセス・動的な読み込みが無い', () => {
  const sharedFiles = listJs('shared').filter((f) => !f.startsWith('shared/vendor/'));
  const taskFiles = listJs('server/tasks').filter((f) => f !== 'server/tasks/pool.js');
  assert.ok(sharedFiles.length >= 30, `shared/ の走査対象 ${sharedFiles.length}`);
  assert.ok(sharedFiles.includes('shared/mesh/pipeline.js') && sharedFiles.includes('shared/tasks.js'));
  assert.ok(taskFiles.length >= 4 && taskFiles.includes('server/tasks/worker.js'), `server/tasks/ の走査対象 ${taskFiles}`);
  const found = [];
  for (const f of [...sharedFiles, ...taskFiles]) for (const v of scanSource(read(f)).violations) found.push(`${f}: ${v}`);
  assert.deepEqual(found, []);
  // 子を起こすのは親側の pool.js だけ。ほかの全ファイルは child_process を持たない（上の走査の裏返しとして、pool.js では実際に使われていることを確かめる）
  assert.ok(scanSource(read('server/tasks/pool.js')).violations.includes('import: node:child_process'), 'pool.js は child_process を使う（走査が効く）');
});

test('同梱の Manifold（vendor）が使う Node の組み込みモジュールは fs・module・path・url だけで、通信・子プロセスのモジュールを読まない', () => {
  const { violations, builtins } = scanSource(read(VENDOR));
  const modules = violations.filter((v) => /node:|: (net|tls|http|https|http2|dgram|dns|child_process|cluster)\b/.test(v) && !/パッケージ/.test(v));
  assert.deepEqual(modules, []);
  assert.deepEqual([...builtins].sort(), ['fs', 'module', 'path', 'url'], `vendor が読む組み込み ${[...builtins]}`);
  assert.ok(!/process\s*\.\s*binding|process\s*\.\s*dlopen/.test(stripComments(read(VENDOR))));
  // ブラウザ用の枝の fetch・XMLHttpRequest は Node（ENVIRONMENT_IS_NODE）では使われない前提。枝の目印が残っていることだけ確かめる
  assert.ok(read(VENDOR).includes('ENVIRONMENT_IS_NODE'));
});
