import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GROUPS, SHARDS, NODE_ARGS } from '../scripts/e2e-group.js';

const root = fileURLToPath(new URL('..', import.meta.url));

test('通しテストの組分け（互換用の GROUPS）: e2e/ のすべてのテストが、ちょうど 1 つの組に入っている（抜け・重複・存在しないファイルなし）', () => {
  const onDisk = readdirSync(new URL('../e2e/', import.meta.url)).filter((f) => f.endsWith('.test.js')).map((f) => `e2e/${f}`).sort();
  const grouped = Object.values(GROUPS).flat();
  assert.deepEqual([...grouped].sort(), onDisk);
  assert.equal(new Set(grouped).size, grouped.length);
  for (const files of Object.values(GROUPS)) assert.ok(files.length > 0);
});

// ci.yml のジョブ 1 件の区間（コメント行は除く）を返す
function ciJob(id) {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const start = ci.search(new RegExp(`^  ${id}:\\s*$`, 'm'));
  assert.ok(start >= 0, `ci.yml に ${id} のジョブがある`);
  const rest = ci.slice(start + 1);
  const end = rest.search(/^  \S/m);
  return (end < 0 ? rest : rest.slice(0, end)).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
}

test('通しテストの集約（段階 2）: 必須の名前 e2e (a)・e2e (b)・e2e (c) の 3 つだけを出し、needs・if: always()・success 以外で失敗の判定を持つ', () => {
  const job = ciJob('e2e');
  // ジョブ名は matrix の展開で "e2e (a)" 等になる。キーが 1 つ（group）で値が a, b, c のとき、名前はこの 3 つだけ
  assert.match(job, /^\s+group:\s*\[a, b, c\]\s*$/m);
  assert.equal(job.match(/^\s+matrix:/gm)?.length, 1);
  assert.doesNotMatch(job, /^\s+name:/m, '名前を上書きしない（既定の e2e (<group>) になる）');
  assert.deepEqual(Object.keys(GROUPS), ['a', 'b', 'c']);
  assert.match(job, /^\s+needs: \[e2e-shard\]\s*$/m);
  assert.match(job, /^\s+if: always\(\)\s*$/m);
  assert.match(job, /^\s+RESULT: \$\{\{ needs\.e2e-shard\.result \}\}\s*$/m);
  assert.match(job, /^\s+fail-fast: false\s*$/m);
  // 軽い: checkout も npm もテストの実行もしない。時間の上限は短い
  assert.doesNotMatch(job, /checkout|setup-node|npm |e2e-group|ci-browser-deps/);
  const t = job.match(/^\s+timeout-minutes: (\d+)\s*$/m);
  assert.ok(t && Number(t[1]) <= 2);
  // 失敗を成功に見せる指定がない
  for (const key of ['continue-on-error', 'exclude', 'include']) assert.doesNotMatch(job, new RegExp(`^\\s*(- )?${key}:`, 'm'), key);
  assert.equal(job.match(/^\s+- run:/gm)?.length, 1, '手順は判定の 1 行だけ');
});

// ci.yml の判定の行（- run: '...'）を取り出す
function judgeLine() {
  const m = ciJob('e2e').match(/^\s+- run: '(.*)'\s*$/m);
  assert.ok(m, '判定の行がある');
  return m[1];
}

test('通しテストの集約（段階 2）: ci.yml の判定の行は、success だけを成功にし、failure・cancelled・skipped・空は失敗にする', () => {
  const line = judgeLine();
  for (const [result, code] of [['success', 0], ['failure', 1], ['cancelled', 1], ['skipped', 1], ['', 1]]) {
    const r = spawnSync('sh', ['-c', line], { env: { PATH: process.env.PATH, RESULT: result }, encoding: 'utf8' });
    assert.equal(r.status, code, `RESULT=${JSON.stringify(result)}`);
  }
  // RESULT が未設定でも成功にならない
  assert.notEqual(spawnSync('sh', ['-c', line], { env: { PATH: process.env.PATH } }).status, 0);
});

test('通しテストの組分け: GROUPS は互換用に残り、手元の node scripts/e2e-group.js a|b|c が受け付ける（CI の実体は SHARDS）', () => {
  const groups = Object.values(GROUPS).flat();
  assert.deepEqual([...groups].sort(), [...Object.values(SHARDS).flat()].sort());
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(ci, /e2e-group\.js \$\{\{ matrix\.group/, 'CI は GROUPS を走らせない');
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

test('通しテストの 4 分割（CI の実体）: SHARDS も GROUPS も e2e/ の全ファイルを欠落・重複なく覆い、集合が同一', () => {
  const onDisk = readdirSync(new URL('../e2e/', import.meta.url)).filter((f) => f.endsWith('.test.js')).map((f) => `e2e/${f}`).sort();
  const shards = Object.values(SHARDS).flat();
  const groups = Object.values(GROUPS).flat();
  assert.deepEqual([...shards].sort(), onDisk);
  assert.equal(new Set(shards).size, shards.length);
  assert.deepEqual([...shards].sort(), [...groups].sort());
  assert.deepEqual(Object.keys(SHARDS), ['s1', 's2', 's3', 's4']);
  for (const files of Object.values(SHARDS)) assert.ok(files.length > 0);
});

test('通しテストの 4 分割（CI の実体）: e2e-shard ジョブは全分割を走らせ、失敗を隠さず、10 分の上限を持つ', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const m = ci.match(/^\s*shard:\s*\[([^\]]*)\]\s*$/m);
  assert.ok(m, 'ci.yml に shard の一覧がある');
  assert.deepEqual(m[1].split(',').map((s) => s.trim()).sort(), Object.keys(SHARDS).sort());
  const job = ciJob('e2e-shard');
  assert.equal(job.match(/^\s+- run: node scripts\/e2e-group\.js \$\{\{ matrix\.shard \}\}\s*$/gm)?.length, 1, '分割を走らせる行がちょうど 1 つ');
  assert.match(job, /^\s+timeout-minutes: 10\s*$/m);
  assert.match(job, /^\s+fail-fast: false\s*$/m);
  for (const key of ['continue-on-error', 'exclude', 'include', 'if']) assert.doesNotMatch(job, new RegExp(`^\\s*(- )?${key}:`, 'm'), key);
  // 必須の名前と衝突しない
  assert.doesNotMatch(job, /^\s+name:/m);
});
