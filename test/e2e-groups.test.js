import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GROUPS, SHARDS, NODE_ARGS } from '../scripts/e2e-group.js';

const root = fileURLToPath(new URL('..', import.meta.url));

test('通しテストの組分け: e2e/ のすべてのテストが、ちょうど 1 つの組に入っている（抜け・重複・存在しないファイルなし）', () => {
  const onDisk = readdirSync(new URL('../e2e/', import.meta.url)).filter((f) => f.endsWith('.test.js')).map((f) => `e2e/${f}`).sort();
  const grouped = Object.values(GROUPS).flat();
  assert.deepEqual([...grouped].sort(), onDisk);
  assert.equal(new Set(grouped).size, grouped.length);
  for (const files of Object.values(GROUPS)) assert.ok(files.length > 0);
});

test('通しテストの組分け: CI は定義されたすべての組を、組ごとのジョブで走らせる', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const m = ci.match(/^\s*group:\s*\[([^\]]*)\]\s*$/m);
  assert.ok(m, 'ci.yml に group の一覧がある');
  assert.deepEqual(m[1].split(',').map((s) => s.trim()).sort(), Object.keys(GROUPS).sort());
  // e2e のジョブの区間だけを見る（コメント行や別のジョブの同じ形の行で通らないように）
  const start = ci.search(/^  e2e:\s*$/m);
  assert.ok(start >= 0, 'ci.yml に e2e のジョブがある');
  const rest = ci.slice(start + 1);
  const end = rest.search(/^  \S/m);
  const job = (end < 0 ? rest : rest.slice(0, end)).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.match(job, /^\s+group:\s*\[/m, 'group の一覧は e2e のジョブの中にある');
  assert.equal(job.match(/^\s+- run: node scripts\/e2e-group\.js \$\{\{ matrix\.group \}\}\s*$/gm)?.length, 1, '組を走らせる行がちょうど 1 つ（余分な指定なし）');
  // 組を飛ばす・失敗を成功に見せる指定がない
  for (const key of ['continue-on-error', 'exclude', 'include', 'if']) assert.doesNotMatch(job, new RegExp(`^\\s*(- )?${key}:`, 'm'), key);
  assert.match(job, /^\s+fail-fast: false\s*$/m);
});

test('通しテストの組分け: 走らせ方の指定は npm run e2e と同じ（違いは対象のファイルだけ）', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts.e2e, `node ${NODE_ARGS.join(' ')} "e2e/*.test.js"`);
});

test('通しテストの組分け: 知らない組・引数なし・余分な引数は、何も走らせずに失敗で終わる', () => {
  for (const args of [[], ['d'], ['a', 'b'], ['__proto__'], ['constructor']]) {
    const r = spawnSync(process.execPath, ['scripts/e2e-group.js', ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 1, JSON.stringify(args));
    assert.match(r.stderr, /使い方/);
    assert.equal(r.stdout, '');
  }
});

test('通しテストの 4 分割（比較用）: SHARDS も GROUPS も e2e/ の全ファイルを欠落・重複なく覆い、集合が同一', () => {
  const onDisk = readdirSync(new URL('../e2e/', import.meta.url)).filter((f) => f.endsWith('.test.js')).map((f) => `e2e/${f}`).sort();
  const shards = Object.values(SHARDS).flat();
  const groups = Object.values(GROUPS).flat();
  assert.deepEqual([...shards].sort(), onDisk);
  assert.equal(new Set(shards).size, shards.length);
  assert.deepEqual([...shards].sort(), [...groups].sort());
  assert.deepEqual(Object.keys(SHARDS), ['s1', 's2', 's3', 's4']);
  for (const files of Object.values(SHARDS)) assert.ok(files.length > 0);
});

test('通しテストの 4 分割（比較用）: CI の e2e-shard ジョブは全分割を走らせ、必須の e2e ジョブ（a/b/c）は変わらない', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const m = ci.match(/^\s*shard:\s*\[([^\]]*)\]\s*$/m);
  assert.ok(m, 'ci.yml に shard の一覧がある');
  assert.deepEqual(m[1].split(',').map((s) => s.trim()).sort(), Object.keys(SHARDS).sort());
  const start = ci.search(/^  e2e-shard:\s*$/m);
  assert.ok(start >= 0);
  const rest = ci.slice(start + 1);
  const end = rest.search(/^  \S/m);
  const job = (end < 0 ? rest : rest.slice(0, end)).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.match(job, /^\s+- run: node scripts\/e2e-group\.js \$\{\{ matrix\.shard \}\}\s*$/m);
  assert.match(job, /^\s+timeout-minutes: 10\s*$/m);
  assert.match(job, /^\s+fail-fast: false\s*$/m);
  assert.doesNotMatch(job, /continue-on-error/);
});
