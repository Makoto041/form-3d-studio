import test from 'node:test';
import assert from 'node:assert/strict';
import { SHAPE_TYPES } from '../shared/shapes/index.js';
import { aiOutputSchema, defaultSpec, normalizeSpec, snap, specFromAiOutput, validateSpec } from '../shared/spec.js';

const base = () => defaultSpec('planter');
const paths = (result) => result.errors.map((e) => e.path);

test('validateSpec: 既定の設計は全形状で有効', () => {
  for (const type of SHAPE_TYPES) {
    const result = validateSpec(defaultSpec(type));
    assert.ok(result.ok, JSON.stringify(result.errors));
    assert.deepEqual(result.spec, defaultSpec(type));
  }
});

test('validateSpec: 未知のキー・型違い・範囲外・非整数を拒否し、値を補正しない', () => {
  assert.deepEqual(paths(validateSpec({ ...base(), extra: 1 })), ['extra']);
  assert.deepEqual(paths(validateSpec({ ...base(), params: { ...base().params, code: 'x' } })), ['params.code']);
  assert.deepEqual(paths(validateSpec({ ...base(), params: { ...base().params, diameter: '208' } })), ['params.diameter']);
  assert.deepEqual(paths(validateSpec({ ...base(), params: { ...base().params, diameter: 241 } })), ['params.diameter']);
  assert.deepEqual(paths(validateSpec({ ...base(), params: { ...base().params, height: NaN } })), ['params.height']);
  assert.deepEqual(paths(validateSpec({ ...base(), params: { ...base().params, ribs: 2.5 } })), ['params.ribs']);
  const missing = base();
  delete missing.params.wall;
  assert.deepEqual(paths(validateSpec(missing)), ['params.wall']);
});

test('validateSpec: version・type・name・material・color を検証する', () => {
  assert.deepEqual(paths(validateSpec({ ...base(), version: 2 })), ['version']);
  assert.ok(paths(validateSpec({ ...base(), type: 'teapot' })).includes('type'));
  assert.ok(paths(validateSpec({ ...base(), type: 'constructor' })).includes('type'));
  assert.deepEqual(paths(validateSpec({ ...base(), name: '' })), ['name']);
  assert.deepEqual(paths(validateSpec({ ...base(), name: 'x'.repeat(61) })), ['name']);
  assert.deepEqual(paths(validateSpec({ ...base(), name: 'a\nb' })), ['name']);
  assert.deepEqual(paths(validateSpec({ ...base(), material: 'WOOD' })), ['material']);
  assert.deepEqual(paths(validateSpec({ ...base(), material: 'toString' })), ['material']);
  assert.deepEqual(paths(validateSpec({ ...base(), color: 'red' })), ['color']);
  assert.deepEqual(paths(validateSpec({ ...base(), color: '#FFFFFF' })), ['color']);
});

test('validateSpec: オブジェクト以外・配列・クラスインスタンスを拒否する', () => {
  for (const input of [null, undefined, 'x', 1, [], new Map(), new (class Spec {})()]) assert.equal(validateSpec(input).ok, false);
  assert.equal(validateSpec({ ...base(), params: [] }).ok, false);
  assert.equal(validateSpec(JSON.parse('{"__proto__":{"polluted":true},"version":1}')).ok, false);
  assert.equal({}.polluted, undefined);
});

test('validateSpec: 範囲内でも成立しない組み合わせ（内側が狭すぎる）を拒否する', () => {
  const result = validateSpec({ ...base(), params: { ...base().params, diameter: 60, taper: 25, depth: 8, wall: 5 } });
  assert.equal(result.ok, false);
  assert.deepEqual(paths(result), ['params']);
  assert.equal(validateSpec({ ...defaultSpec('tray'), params: { ...defaultSpec('tray').params, height: 8, base: 8 } }).ok, false);
});

test('normalizeSpec: 数値は範囲内へ丸めて理由を notes に残し、構造の誤りは拒否する', () => {
  const result = normalizeSpec({ ...base(), color: '#AABBCC', params: { ...base().params, diameter: 500, wall: 2.449, ribs: 30.4 } });
  assert.ok(result.ok);
  assert.equal(result.spec.params.diameter, 240);
  assert.equal(result.spec.params.wall, 2.4);
  assert.equal(result.spec.params.ribs, 30);
  assert.equal(result.spec.color, '#aabbcc');
  assert.equal(result.notes.length, 1);
  assert.match(result.notes[0], /外径.*240mm/);
  assert.equal(normalizeSpec({ ...base(), params: { ...base().params, evil: 1 } }).ok, false);
  assert.equal(normalizeSpec({ ...base(), type: 'gun' }).ok, false);
  assert.equal(normalizeSpec('rm -rf /').ok, false);
});

test('snap: 刻みに合わせ、浮動小数の端数を残さない', () => {
  const wall = { min: 1.6, max: 5, step: 0.2 };
  assert.equal(snap(2.3000000001, wall), 2.4);
  assert.equal(snap(0, wall), 1.6);
  assert.equal(snap(99, wall), 5);
  assert.equal(snap(1.6 + 0.2 * 7, wall), 3);
});

test('aiOutputSchema: 構造化出力の制約（全オブジェクト additionalProperties:false、数値範囲キーワードなし）を満たす', () => {
  const schema = aiOutputSchema();
  const text = JSON.stringify(schema);
  for (const keyword of ['minimum', 'maximum', 'multipleOf', 'minLength', 'maxLength', 'pattern']) assert.ok(!text.includes(`"${keyword}"`), keyword);
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(schema);
  assert.deepEqual(schema.properties.design.anyOf.map((d) => d.properties.type.const), SHAPE_TYPES);
});

test('specFromAiOutput: AI 出力形式から仕様候補へ組み替え、検証を通る', () => {
  const tray = defaultSpec('tray');
  const candidate = specFromAiOutput({ reply: 'ok', name: 'ペン皿', material: 'PETG', color: '#34435e', design: { type: 'tray', params: tray.params } });
  const result = normalizeSpec(candidate);
  assert.ok(result.ok);
  assert.equal(result.spec.name, 'ペン皿');
  assert.equal(specFromAiOutput('text'), null);
  assert.equal(specFromAiOutput({ design: null }), null);
});
