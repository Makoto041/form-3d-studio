import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GROUPS } from '../scripts/e2e-group.js';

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
  assert.match(ci, /run: node scripts\/e2e-group\.js \$\{\{ matrix\.group \}\}/);
});

test('通しテストの組分け: 知らない組・引数なし・余分な引数は、何も走らせずに失敗で終わる', () => {
  for (const args of [[], ['c'], ['a', 'b'], ['__proto__'], ['constructor']]) {
    const r = spawnSync(process.execPath, ['scripts/e2e-group.js', ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 1, JSON.stringify(args));
    assert.match(r.stderr, /使い方/);
    assert.equal(r.stdout, '');
  }
});
