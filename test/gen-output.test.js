// 生成プロバイダーの出力契約（shared/gen/output.js）。申告は信用せず、未知・不正は契約違反として拒否する。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTRACT_VERSION, CURRENCIES, FAILURE_KINDS, FAILURE_POLICY, FORMATS, LICENSE_KINDS, LIMITS, UNKNOWN_COST,
  classifyResponseSize, compareDeclaredToMeasured, failure, isCostFinal, normalizeDeclaration, validateProvenance,
} from '../shared/gen/output.js';
import { MESH_LIMITS } from '../shared/mesh/formats.js';

const valid = () => ({
  contract: 1, format: 'glb', model: { name: 'mock-model', version: '1.2' }, seed: 42,
  billing: { charged: true, cost: { status: 'final', amountMinor: 50, currency: 'USD' }, idempotencyKey: 'job-1_a' },
  license: 'personal_use', frame: { units: null, up: null }, claimed: { bytes: 1000, triangles: 200, vertices: 102 },
});
const unknownDecl = () => ({
  contract: 1, format: 'stl', model: { name: null, version: null }, seed: null,
  billing: { charged: null, cost: { status: 'unknown', amountMinor: null, currency: null }, idempotencyKey: null },
  license: 'unknown', frame: { units: null, up: null }, claimed: { bytes: null, triangles: null, vertices: null },
});
const reject = (input, code) => {
  const result = normalizeDeclaration(input);
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'contract_violation');
  if (code) assert.equal(result.code, code);
  return result;
};

test('正常な申告を正規化し、申告であることと物理寸法が未指定であることを示す', () => {
  const result = normalizeDeclaration(valid());
  assert.equal(result.ok, true);
  const d = result.declaration;
  assert.equal(d.declared, true);
  assert.deepEqual(d.frame, { units: null, up: null });
  assert.equal(d.dimensionsMm, null);
  assert.equal(d.model.name, 'mock-model');
  assert.equal(d.billing.cost.amountMinor, 50);
  assert.equal(isCostFinal(d.billing.cost), true);
  assert.equal(CONTRACT_VERSION, 1);
});

test('不明な値は推測で補わず、null / unknown のまま保たれる', () => {
  const d = normalizeDeclaration(unknownDecl()).declaration;
  assert.deepEqual([d.model.name, d.model.version, d.seed, d.billing.charged, d.billing.idempotencyKey], [null, null, null, null, null]);
  assert.deepEqual(d.billing.cost, UNKNOWN_COST);
  assert.equal(d.license, 'unknown');
  assert.deepEqual(d.claimed, { bytes: null, triangles: null, vertices: null });
  assert.equal(isCostFinal(d.billing.cost), false);
});

test('必須項目の欠落は拒否（既定値で補わない）', () => {
  for (const key of Object.keys(valid())) {
    const input = valid();
    delete input[key];
    reject(input, key === 'contract' ? 'bad_contract_version' : 'declaration_missing_key');
  }
  const noSeed = valid(); delete noSeed.model.name; reject(noSeed, 'bad_model');
});

test('未知の項目は、どの階層でも契約違反（URL・スクリプト・後処理の入口を持たない）', () => {
  for (const extra of ['url', 'path', 'script', 'postProcess', 'uri']) {
    reject({ ...valid(), [extra]: 'x' }, 'declaration_unknown_key');
  }
  const nested = [['model', 'bad_model'], ['billing', 'bad_billing'], ['frame', 'bad_frame'], ['claimed', 'bad_claimed']];
  for (const [key, code] of nested) {
    const input = valid();
    input[key] = { ...input[key], url: 'https://example.invalid/x' };
    reject(input, code);
  }
  const cost = valid(); cost.billing.cost.extra = 1; reject(cost, 'bad_cost');
});

test('型違いの入力全体を拒否する', () => {
  for (const input of [null, undefined, 1, 'x', [], [valid()], () => 1, new Map(), new (class A {})()]) reject(input);
  const accessor = valid();
  Object.defineProperty(accessor, 'format', { get: () => 'glb', enumerable: true });
  reject(accessor, 'declaration_accessor');
  const withSymbol = { ...valid(), [Symbol('s')]: 1 };
  reject(withSymbol, 'declaration_unknown_key');
  const badAccessorVersion = valid();
  Object.defineProperty(badAccessorVersion, 'contract', { get: () => 1, enumerable: true });
  reject(badAccessorVersion, 'bad_contract_version');
});

test('列挙値・seed・文字列・面数の境界', () => {
  const mutate = (fn) => { const d = valid(); fn(d); return d; };
  reject(mutate((d) => { d.format = 'fbx'; }), 'bad_format');
  reject(mutate((d) => { d.license = 'public'; }), 'bad_license');
  for (const seed of [-1, 1.5, NaN, Infinity, '1', Number.MAX_SAFE_INTEGER + 1]) reject(mutate((d) => { d.seed = seed; }), 'bad_seed');
  assert.equal(normalizeDeclaration(mutate((d) => { d.seed = 0; })).ok, true);
  assert.equal(normalizeDeclaration(mutate((d) => { d.seed = Number.MAX_SAFE_INTEGER; })).ok, true);
  assert.equal(normalizeDeclaration(mutate((d) => { d.model.name = 'a'.repeat(LIMITS.textMax); })).ok, true);
  for (const name of ['a'.repeat(LIMITS.textMax + 1), '', ' x', 'x\n', 'a\u0000b', 5]) reject(mutate((d) => { d.model.name = name; }), 'bad_model');
  assert.equal(normalizeDeclaration(mutate((d) => { d.claimed.triangles = 0; })).ok, true);
  assert.equal(normalizeDeclaration(mutate((d) => { d.claimed.triangles = LIMITS.triangleClaimMax; })).ok, true);
  for (const value of [-1, 1.2, LIMITS.triangleClaimMax + 1, '5']) reject(mutate((d) => { d.claimed.triangles = value; }), 'bad_claimed');
  for (const key of ['a b', 'a'.repeat(LIMITS.idempotencyKeyMax + 1), '', '日本語']) reject(mutate((d) => { d.billing.idempotencyKey = key; }), 'bad_billing');
  assert.equal(normalizeDeclaration(mutate((d) => { d.billing.idempotencyKey = 'a'.repeat(LIMITS.idempotencyKeyMax); })).ok, true);
  assert.deepEqual([...FORMATS], ['glb', 'stl', 'obj']);
  for (const license of LICENSE_KINDS) assert.equal(normalizeDeclaration({ ...valid(), license }).ok, true);
});

test('単位・上方向をプロバイダーが決めることはできない', () => {
  for (const frame of [{ units: 'mm', up: null }, { units: null, up: 'z' }, { units: null }, null]) reject({ ...valid(), frame }, 'bad_frame');
});

test('金額は整数の最小単位と通貨に分かれ、未確定と確定を区別する', () => {
  const withCost = (cost, charged = true) => ({ ...valid(), billing: { charged, cost, idempotencyKey: null } });
  const est = normalizeDeclaration(withCost({ status: 'estimated', amountMinor: 30, currency: 'JPY' })).declaration;
  assert.equal(isCostFinal(est.billing.cost), false);
  assert.equal(normalizeDeclaration(withCost({ status: 'final', amountMinor: LIMITS.amountMinorMax, currency: 'USD' })).ok, true);
  for (const cost of [
    { status: 'final', amountMinor: 0.5, currency: 'USD' }, { status: 'final', amountMinor: -1, currency: 'USD' },
    { status: 'final', amountMinor: LIMITS.amountMinorMax + 1, currency: 'USD' }, { status: 'final', amountMinor: 1, currency: 'EUR' },
    { status: 'final', amountMinor: 1, currency: null }, { status: 'final', amountMinor: null, currency: 'USD' },
    { status: 'unknown', amountMinor: 0, currency: null }, { status: 'unknown', amountMinor: null, currency: 'USD' },
    { status: 'paid', amountMinor: 1, currency: 'USD' }, { status: 'final', amountMinor: '5', currency: 'USD' }, 5,
  ]) reject(withCost(cost), 'bad_cost');
  // 課金なしと申告しながら、0 でない金額を確定・見積もりとして出すのは矛盾
  reject(withCost({ status: 'final', amountMinor: 1, currency: 'USD' }, false), 'bad_cost');
  assert.equal(normalizeDeclaration(withCost({ status: 'final', amountMinor: 0, currency: 'USD' }, false)).ok, true);
  assert.deepEqual([...CURRENCIES], ['USD', 'JPY']);
});

test('契約の版: 未知の新しい版・不正な版は fail closed', () => {
  reject({ ...valid(), contract: 2 }, 'unsupported_contract_version');
  reject({ ...valid(), contract: Number.MAX_SAFE_INTEGER }, 'unsupported_contract_version');
  for (const contract of [0, -1, 1.5, '1', null, NaN]) reject({ ...valid(), contract }, 'bad_contract_version');
  const noVersion = valid(); delete noVersion.contract; reject(noVersion, 'bad_contract_version');
  // 新しい版は、他の項目が不正でも版の理由で拒否される（中身を解釈しない）
  reject({ contract: 2, whatever: true }, 'unsupported_contract_version');
  reject({ whatever: true }, 'bad_contract_version');
});

test('申告と実測の食い違いを検出し、実測が事実として返る', () => {
  const d = normalizeDeclaration(valid()).declaration;
  const same = compareDeclaredToMeasured(d, { format: 'glb', bytes: 1000, triangles: 200, vertices: 102 });
  assert.equal(same.matches, true);
  const diff = compareDeclaredToMeasured(d, { format: 'stl', bytes: 1001, triangles: 400_000, vertices: 102 });
  assert.deepEqual([...diff.mismatches], ['format', 'bytes', 'triangles']);
  assert.equal(diff.matches, false);
  assert.equal(diff.measured.triangles, 400_000);
  // 申告が不明（null）の項目は比較しない
  const unknown = normalizeDeclaration(unknownDecl()).declaration;
  assert.equal(compareDeclaredToMeasured(unknown, { format: 'glb', bytes: 5, triangles: 1, vertices: 3 }).mismatches.includes('bytes'), false);
  // 申告そのものを書き換えた偽物・実測の形違いは拒否
  assert.equal(compareDeclaredToMeasured({ claimed: {} }, { format: 'glb', bytes: 1, triangles: 1, vertices: 3 }).code, 'bad_declaration');
  for (const m of [null, { format: 'glb', bytes: 1, triangles: 1 }, { format: 'x', bytes: 1, triangles: 1, vertices: 1 }, { format: 'glb', bytes: -1, triangles: 1, vertices: 1 }, { format: 'glb', bytes: 1, triangles: 1, vertices: 1, extra: 1 }]) {
    assert.equal(compareDeclaredToMeasured(d, m).ok, false);
  }
});

test('受信量: 既存の上限（32MiB）を超える応答は契約違反。上限ちょうどは通す', () => {
  assert.equal(LIMITS.maxBytes, MESH_LIMITS.maxBytes);
  assert.equal(MESH_LIMITS.maxBytes, 32 * 1024 * 1024);
  assert.equal(classifyResponseSize(0).ok, true);
  assert.equal(classifyResponseSize(MESH_LIMITS.maxBytes).ok, true);
  const over = classifyResponseSize(MESH_LIMITS.maxBytes + 1);
  assert.deepEqual([over.ok, over.failure, over.code], [false, 'contract_violation', 'response_too_large']);
  assert.notEqual(over.failure, 'validation_rejected');
  for (const bad of [-1, 1.5, NaN, Infinity, '5', null, undefined]) assert.equal(classifyResponseSize(bad).code, 'bad_size');
});

test('失敗の分類は閉じた語彙で、自動の生成・課金の再試行は常に禁止', () => {
  assert.deepEqual([...FAILURE_KINDS], ['provider_transient', 'provider_refused', 'contract_violation', 'validation_rejected', 'intake_unavailable']);
  for (const kind of FAILURE_KINDS) {
    assert.equal(FAILURE_POLICY[kind].retryGeneration, false);
    assert.equal(FAILURE_POLICY[kind].retryValidationOfReceivedBytes, kind === 'intake_unavailable');
    assert.equal(failure(kind, 'x').failure, kind);
  }
  assert.throws(() => failure('other', 'x'), RangeError);
  assert.equal(failure('provider_refused', 'a'.repeat(500)).code.length, 64);
});

test('サーバー由来の来歴の検証（申告とは別。指示文や画像は持たない）', () => {
  const ok = { method: 'mesh', origin: 'mock', durationMs: 120, inputDigest: 'a'.repeat(64) };
  assert.equal(validateProvenance(ok).ok, true);
  assert.equal(validateProvenance({ method: 'design', origin: 'local', durationMs: null, inputDigest: null }).ok, true);
  for (const bad of [
    { ...ok, prompt: '秘密の指示文' }, { ...ok, method: 'x' }, { ...ok, origin: 'x' }, { ...ok, durationMs: -1 },
    { ...ok, durationMs: LIMITS.durationMsMax + 1 }, { ...ok, inputDigest: 'A'.repeat(64) }, { ...ok, inputDigest: 'a'.repeat(63) }, { method: 'mesh' }, null,
  ]) assert.equal(validateProvenance(bad).failure, 'contract_violation');
});

test('プロトタイプ汚染・巨大文字列・深い入れ子への耐性', () => {
  const polluted = JSON.parse('{"__proto__":{"polluted":true},"contract":1}');
  reject(polluted, 'declaration_unknown_key');
  reject(JSON.parse(JSON.stringify(valid()).replace('"model":{', '"model":{"__proto__":{"x":1},')), 'bad_model');
  reject({ ...valid(), constructor: { prototype: { x: 1 } } }, 'declaration_unknown_key');
  const viaCtor = valid(); viaCtor.billing = { ...viaCtor.billing, constructor: 1 }; reject(viaCtor, 'bad_billing');
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'x'), false);
  // 巨大な文字列は上限で拒否し、結果に載せない
  const huge = 'x'.repeat(10_000_000);
  const hugeResult = reject({ ...valid(), model: { name: huge, version: null } }, 'bad_model');
  assert.ok(JSON.stringify(hugeResult).length < 200);
  assert.ok(JSON.stringify(reject({ ...valid(), [huge.slice(0, 100000)]: 1 })).length < 200);
  // 深い入れ子でも、固定の深さまでしか見ずスタックを使い切らない
  let deep = {};
  for (let i = 0; i < 100_000; i++) deep = { a: deep };
  reject({ ...valid(), claimed: deep }, 'bad_claimed');
  reject({ ...valid(), model: { name: deep, version: null } }, 'bad_model');
});

test('エラー結果に入力の値（秘密・未知のキー名）を含めない', () => {
  const secret = 'sk-SECRET-指示文-12345';
  const results = [
    normalizeDeclaration({ ...valid(), [secret]: secret }),
    normalizeDeclaration({ ...valid(), model: { name: secret + '\n', version: null } }),
    normalizeDeclaration({ ...valid(), license: secret }),
    normalizeDeclaration({ ...valid(), billing: { charged: true, cost: { status: secret, amountMinor: 1, currency: 'USD' }, idempotencyKey: null } }),
    validateProvenance({ method: secret, origin: 'mock', durationMs: null, inputDigest: null }),
  ];
  for (const result of results) {
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes('SECRET'), false);
    assert.equal(JSON.stringify(result).includes('指示文'), false);
  }
});

test('入力を書き換えず、返り値は深く凍結される', () => {
  const input = valid();
  const snapshot = JSON.stringify(input);
  const result = normalizeDeclaration(input);
  assert.equal(JSON.stringify(input), snapshot);
  assert.equal(Object.isFrozen(input), false);
  // 返り値は入力と参照を共有しない
  input.model.name = 'changed';
  assert.equal(result.declaration.model.name, 'mock-model');
  for (const value of [result, result.declaration, result.declaration.model, result.declaration.billing, result.declaration.billing.cost, result.declaration.frame, result.declaration.claimed]) assert.equal(Object.isFrozen(value), true);
  assert.throws(() => { 'use strict'; result.declaration.seed = 1; }, TypeError);
  const cmp = compareDeclaredToMeasured(result.declaration, { format: 'glb', bytes: 1, triangles: 1, vertices: 3 });
  assert.equal(Object.isFrozen(cmp.mismatches) && Object.isFrozen(cmp.measured), true);
  assert.equal(Object.isFrozen(UNKNOWN_COST), true);
  assert.equal(Object.isFrozen(classifyResponseSize(1)), true);
  assert.equal(Object.isFrozen(FAILURE_KINDS) && Object.isFrozen(FAILURE_POLICY.provider_refused) && Object.isFrozen(LIMITS), true);
  assert.equal(Object.isFrozen(failure('provider_refused', 'x')), true);
});
