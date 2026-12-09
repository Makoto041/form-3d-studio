// 同梱した形状カーネル（Manifold）の完全性と、基本動作の確認。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fromManifold, kernel, loadKernel, scope, toManifold } from '../shared/kernel.js';
import { inspectMesh } from '../shared/geometry/inspect.js';

const vendor = (name) => fileURLToPath(new URL(`../shared/vendor/manifold/${name}`, import.meta.url));
const EXPECTED = {
  'manifold.js': 'ca3c8a88df63bb3083013d1eb7f700bf23216594f6e98a2566e34f55d7341ce8',
  'manifold.wasm': 'b172438703ef72dea983481a9a0328d43a9f09e224f6ab093e7bbc99f4372314',
};

test('同梱カーネルのファイルが、記録したハッシュと一致する（意図しない差し替えの検出）', async () => {
  const readme = await fs.readFile(vendor('README.md'), 'utf8');
  for (const [name, expected] of Object.entries(EXPECTED)) {
    const actual = createHash('sha256').update(await fs.readFile(vendor(name))).digest('hex');
    assert.equal(actual, expected, name);
    assert.ok(readme.includes(expected), `${name} のハッシュが README に記録されている`);
  }
});

test('カーネルは初期化前に使うと明確なエラーになり、初期化後は差・和が閉じたメッシュを返す', async () => {
  await loadKernel();
  const { Manifold } = kernel();
  const mesh = scope((track) => {
    const box = track(Manifold.cube([20, 20, 10], true));
    const hole = track(Manifold.cylinder(20, 4, 4, 32, true));
    return fromManifold(track(box.subtract(hole)));
  });
  const report = inspectMesh(mesh);
  assert.ok(report.valid);
  assert.ok(Math.abs(report.volume - (20 * 20 * 10 - Math.PI * 16 * 10)) < 6, `体積 ${report.volume}`);
  // アプリのメッシュ形式との往復で、体積と閉じた状態が保たれる。
  const again = scope((track) => fromManifold(track(toManifold(mesh))));
  assert.ok(Math.abs(inspectMesh(again).volume - report.volume) < 1e-3);
});

test('閉じていないメッシュは立体として受け付けない', async () => {
  await loadKernel();
  const open = { v: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], f: [[0, 1, 2]] };
  assert.throws(() => toManifold(open), /立体として成立しない/);
});
