// compose.yaml のアプリのサービス（studio）が init: true を持つことの固定。Docker は使わない（テキストの検査のみ）。
// init は孤児・ゾンビの回収だけで、孫プロセスの停止は保証しない（docs/deploy.md 7.6）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// services 直下の studio ブロック（インデント 2 の次のキーまで）を切り出す。
function studioBlock(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^  studio:\s*$/.test(l));
  assert.ok(start >= 0, 'services.studio が無い');
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\S/.test(l) || /^  \S/.test(l)) break;
    out.push(l);
  }
  return out;
}

test('compose.yaml: studio に init: true がある（PID 1 を init にして孤児・ゾンビを回収）', async () => {
  const block = studioBlock(await fs.readFile(path.join(root, 'compose.yaml'), 'utf8'));
  const inits = block.filter((l) => /^    init:/.test(l));
  assert.equal(inits.length, 1);
  assert.match(inits[0], /^    init:\s*true\s*(#.*)?$/);
});

test('compose.memlimit.example.yaml: studio の init: true は維持', async () => {
  const block = studioBlock(await fs.readFile(path.join(root, 'compose.memlimit.example.yaml'), 'utf8'));
  assert.ok(block.some((l) => /^    init:\s*true\s*(#.*)?$/.test(l)));
});

test('compose.memtest.example.yaml: init を無効化していない（追加分は init に触れない）', async () => {
  const block = studioBlock(await fs.readFile(path.join(root, 'compose.memtest.example.yaml'), 'utf8'));
  assert.ok(!block.some((l) => /^    init:/.test(l)));
});
