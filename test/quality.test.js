import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PRINTER, UNVERIFIED, qualityReport } from '../shared/quality.js';
import { buildMesh, defaultSpec } from '../shared/spec.js';
import { SHAPE_TYPES } from '../shared/shapes/index.js';

const report = (spec, printer) => qualityReport(spec, buildMesh(spec, 'preview'), printer);
const check = (r, id) => r.checks.find((c) => c.id === id);

test('品質レポート: 既定の設計は出力可能で、未検証事項を必ず明示する', () => {
  for (const type of SHAPE_TYPES) {
    const r = report(defaultSpec(type));
    assert.equal(r.exportable, true, type);
    assert.notEqual(r.level, 'error');
    assert.deepEqual(r.unverified, [...UNVERIFIED]);
    assert.ok(r.unverified.some((text) => text.includes('自己交差')));
    assert.ok(r.unverified.some((text) => text.includes('最小肉厚')));
    assert.match(r.disclaimer, /保証しません/);
    assert.ok(r.metrics.weightG > 0 && r.metrics.volumeCm3 > 0);
  }
});

test('品質レポート: 造形範囲を超えると出力不可になる', () => {
  const r = report(defaultSpec('planter'), { ...DEFAULT_PRINTER, build: [180, 180, 180] });
  assert.equal(check(r, 'build').level, 'error');
  assert.equal(r.exportable, false);
  assert.equal(r.level, 'error');
});

test('品質レポート: 深いねじれ模様は実効肉厚の注意になる', () => {
  const spec = defaultSpec('planter');
  spec.params = { ...spec.params, ribs: 48, depth: 8, twist: 60 };
  const r = report(spec);
  assert.equal(check(r, 'effective-wall').level, 'warn');
  assert.ok(r.metrics.estimatedMinWall < spec.params.wall);
  assert.equal(r.level, 'warn');
  assert.equal(r.exportable, true); // 注意は出力を止めない（判断は利用者とスライサーに委ねる）
});

test('品質レポート: 素材の目安より薄い肉厚は注意、重さは素材の密度に比例する', () => {
  const tpu = { ...defaultSpec('tray'), material: 'TPU' };
  tpu.params = { ...tpu.params, wall: 1.2 };
  assert.equal(check(report(tpu), 'wall').level, 'warn');
  const pla = report(defaultSpec('saucer'));
  const abs = report({ ...defaultSpec('saucer'), material: 'ABS' });
  assert.ok(abs.metrics.weightG < pla.metrics.weightG);
});

test('品質レポート: 壊れたメッシュは出力不可', () => {
  const spec = defaultSpec('saucer');
  const mesh = buildMesh(spec, 'preview');
  const r = qualityReport(spec, { v: mesh.v, f: mesh.f.slice(2) });
  assert.equal(check(r, 'closed').level, 'error');
  assert.equal(r.exportable, false);
});
