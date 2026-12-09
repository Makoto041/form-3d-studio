// Vercel の Ignored Build Step。実際の Vercel 上の動作は確かめていない。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'vercel-ignore.js');

function run(value) {
  const env = { ...process.env };
  delete env.FORM_PREVIEW_PROTECTED;
  if (value !== undefined) env.FORM_PREVIEW_PROTECTED = value;
  return spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
}

test('vercel-ignore: 変数なしはスキップ（0）で理由を 1 行出す', () => {
  const r = run();
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim().split('\n').length, 1);
});

test('vercel-ignore: 1 のときだけビルド続行（1）', () => {
  assert.equal(run('1').status, 1);
});

test('vercel-ignore: 1 以外の値はスキップ（0）', () => {
  for (const v of ['', '0', 'true', 'yes', ' 1', '11']) assert.equal(run(v).status, 0, `値 "${v}"`);
});

test('vercel.json: ignoreCommand がスクリプトを指し、main は無効のまま', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  assert.equal(cfg.ignoreCommand, 'node scripts/vercel-ignore.js');
  assert.equal(cfg.git.deploymentEnabled.main, false);
});
