// 生成プロバイダーの出力の「申告」（メタデータ）の契約。純関数と凍結した語彙だけ（I/O・副作用なし）。
//
// 方針（PM 条件つき承認 FORM-P65-CONTRACT-01 に従う）:
//   - プロバイダーが返す申告は信用しない。ここでは申告の形を検査して正規化するだけで、合否は実測値（受信量・形式・面数など）で決める。
//     申告と実測は別の欄に分け、突き合わせは compareDeclaredToMeasured が行う。
//   - 知らない項目・型違い・範囲外は契約違反として全体を拒否する。URL・パス・スクリプト・後処理の指示を持たせる場所は無い。
//   - モデル名・版・seed・費用・ライセンスが不明なときは推測で補わず、null / 'unknown' で表す。単位・上方向・寸法は常に未指定（null）。
//   - サーバー由来の来歴（方式・所要時間・入力の要約のハッシュ・由来区分）は、プロバイダーの申告とは別に validateProvenance で検査する。
//   - エラーの返り値には、入力の値（指示文・画像・申告の文字列・未知のキー名）を含めない。
//   - 契約の版が自分より新しいときは読まない（fail closed）。保存データには触れない。

import { MESH_LIMITS } from '../mesh/formats.js';

export const CONTRACT_VERSION = 1;
/** この実装が読める版。未知の版（新しい版・不正な値）は拒否する。 */
export const SUPPORTED_CONTRACT_VERSIONS = Object.freeze([1]);

/** 失敗の分類。どの分類でも、生成・課金の自動再試行はしない。 */
export const FAILURE_KINDS = Object.freeze([
  'provider_transient', // プロバイダー側の一時的な障害
  'provider_refused', // プロバイダーが依頼を拒否した
  'contract_violation', // 応答が契約に反する（形・未知項目・32MiB 超など）
  'validation_rejected', // 受け取ったバイト列を既存の検査が拒否した
  'intake_unavailable', // 取込側が混雑している
]);
/** 再試行の方針。取込側の混雑のときだけ、受領済みの同一バイト列の検証を再実行してよい。生成・課金の再試行は常に禁止。 */
export const FAILURE_POLICY = Object.freeze(Object.fromEntries(FAILURE_KINDS.map((kind) => [kind, Object.freeze({ retryGeneration: false, retryValidationOfReceivedBytes: kind === 'intake_unavailable' })])));

export const FORMATS = Object.freeze(['glb', 'stl', 'obj']);
export const LICENSE_KINDS = Object.freeze(['unknown', 'personal_use', 'commercial_ok', 'restricted']);
export const CURRENCIES = Object.freeze(['USD', 'JPY']);
/** unknown = 費用が分からない / estimated = 見積もり（未確定） / final = 確定 */
export const COST_STATUSES = Object.freeze(['unknown', 'estimated', 'final']);
/** サーバーが決める由来区分と方式（プロバイダーは決められない）。 */
export const ORIGINS = Object.freeze(['mock', 'local', 'provider']);
export const METHODS = Object.freeze(['design', 'mesh']);

export const LIMITS = Object.freeze({
  textMax: 80, // モデル名・版
  idempotencyKeyMax: 64,
  seedMax: Number.MAX_SAFE_INTEGER,
  amountMinorMax: 100_000_000, // 最小単位（セント・円）での金額の上限
  durationMsMax: 24 * 60 * 60 * 1000,
  triangleClaimMax: MESH_LIMITS.maxTriangles * 1000, // 申告の面数の妥当な上限（実測の上限そのものは MESH_LIMITS）
  maxBytes: MESH_LIMITS.maxBytes, // 既存の定数を参照する（新しい数値を作らない）
  maxTriangles: MESH_LIMITS.maxTriangles,
});

const DECLARATION_KEYS = Object.freeze(['contract', 'format', 'model', 'seed', 'billing', 'license', 'frame', 'claimed']);
const MODEL_KEYS = Object.freeze(['name', 'version']);
const BILLING_KEYS = Object.freeze(['charged', 'cost', 'idempotencyKey']);
const COST_KEYS = Object.freeze(['status', 'amountMinor', 'currency']);
const FRAME_KEYS = Object.freeze(['units', 'up']);
const CLAIMED_KEYS = Object.freeze(['bytes', 'triangles', 'vertices']);
const PROVENANCE_KEYS = Object.freeze(['method', 'origin', 'durationMs', 'inputDigest']);

// ---- 内部の道具

const CONTROL = /[\u0000-\u001f\u007f]/;
const violation = (code) => Object.freeze({ ok: false, failure: 'contract_violation', code });

/** 既存の値を触らずに読める、素の（または原型なしの）オブジェクトか。配列・クラス・Proxy 的な物は拒否。 */
function isPlain(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 許可したキーだけを持つか（__proto__ などの自前のキーも「未知」になる）。アクセサ（getter）は拒否。 */
function shapeProblem(value, allowed, required = allowed) {
  if (!isPlain(value)) return 'type';
  const names = Reflect.ownKeys(value);
  for (const name of names) {
    if (typeof name !== 'string' || !allowed.includes(name)) return 'unknown_key';
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (!descriptor || !('value' in descriptor)) return 'accessor';
  }
  for (const key of required) if (!names.includes(key)) return 'missing_key';
  return null;
}

const isInt = (value, min, max) => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const isText = (value) => typeof value === 'string' && value.length >= 1 && value.length <= LIMITS.textMax && value.trim() === value && !CONTROL.test(value);

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

// ---- 失敗

/** 失敗の分類と理由のコードだけを持つ結果（値は含めない）。 */
export function failure(kind, code) {
  if (!FAILURE_KINDS.includes(kind)) throw new RangeError('unknown failure kind');
  return Object.freeze({ ok: false, failure: kind, code: String(code).slice(0, 64) });
}

/**
 * プロバイダーの応答のバイト数の判定。上限を超える応答は契約違反（利用者入力の検証拒否とは区別する）。
 * 受信中に、受け取った累計でこの関数を呼び、超えたら全量を確保せずに打ち切る。
 */
export function classifyResponseSize(byteLength) {
  if (!isInt(byteLength, 0, Number.MAX_SAFE_INTEGER)) return violation('bad_size');
  if (byteLength > MESH_LIMITS.maxBytes) return violation('response_too_large');
  return Object.freeze({ ok: true });
}

// ---- 金額（整数の最小単位と通貨を分ける。未確定を確定と区別する）

/** 不明な費用。金額・通貨は推測で補わない。 */
export const UNKNOWN_COST = deepFreeze({ status: 'unknown', amountMinor: null, currency: null });

function normalizeCost(cost) {
  if (shapeProblem(cost, COST_KEYS)) return null;
  if (!COST_STATUSES.includes(cost.status)) return null;
  if (cost.status === 'unknown') return cost.amountMinor === null && cost.currency === null ? UNKNOWN_COST : null;
  if (!isInt(cost.amountMinor, 0, LIMITS.amountMinorMax) || !CURRENCIES.includes(cost.currency)) return null;
  return { status: cost.status, amountMinor: cost.amountMinor, currency: cost.currency };
}

/** 費用が確定しているか（見積もり・不明は false）。 */
export const isCostFinal = (cost) => cost?.status === 'final';

// ---- プロバイダーの申告

/**
 * プロバイダーの申告を検証して正規化する。申告は信用せず、結果には「申告」であることを示す
 * `declared: true` を付ける。合否の判断には使わない（compareDeclaredToMeasured と実測で決める）。
 * @returns {{ok: true, declaration: object} | {ok: false, failure: 'contract_violation', code: string}}
 */
export function normalizeDeclaration(input) {
  if (!isPlain(input)) return violation('declaration_type');
  // 版は最初に見る。新しい版・不正な版は、他の項目（新しい版で増えた項目を含む）を解釈せずに拒否する（fail closed）。
  const versionDescriptor = Object.getOwnPropertyDescriptor(input, 'contract');
  if (!versionDescriptor || !('value' in versionDescriptor) || !isInt(versionDescriptor.value, 1, Number.MAX_SAFE_INTEGER)) return violation('bad_contract_version');
  if (!SUPPORTED_CONTRACT_VERSIONS.includes(versionDescriptor.value)) return violation('unsupported_contract_version');
  const top = shapeProblem(input, DECLARATION_KEYS);
  if (top) return violation(`declaration_${top}`);
  if (!FORMATS.includes(input.format)) return violation('bad_format');

  if (shapeProblem(input.model, MODEL_KEYS)) return violation('bad_model');
  for (const key of MODEL_KEYS) if (input.model[key] !== null && !isText(input.model[key])) return violation('bad_model');

  if (input.seed !== null && !isInt(input.seed, 0, LIMITS.seedMax)) return violation('bad_seed');
  if (!LICENSE_KINDS.includes(input.license)) return violation('bad_license');

  if (shapeProblem(input.billing, BILLING_KEYS)) return violation('bad_billing');
  const { charged, idempotencyKey } = input.billing;
  if (charged !== null && typeof charged !== 'boolean') return violation('bad_billing');
  if (idempotencyKey !== null && !(typeof idempotencyKey === 'string' && idempotencyKey.length >= 1 && idempotencyKey.length <= LIMITS.idempotencyKeyMax && /^[A-Za-z0-9_-]+$/.test(idempotencyKey))) return violation('bad_billing');
  const cost = normalizeCost(input.billing.cost);
  if (!cost) return violation('bad_cost');
  if (charged === false && cost.status !== 'unknown' && cost.amountMinor !== 0) return violation('bad_cost');

  // 単位と上方向は、プロバイダーからは決められない（常に未指定）。値が入っていたら契約違反。
  if (shapeProblem(input.frame, FRAME_KEYS) || input.frame.units !== null || input.frame.up !== null) return violation('bad_frame');

  if (shapeProblem(input.claimed, CLAIMED_KEYS)) return violation('bad_claimed');
  const claimed = {};
  for (const key of CLAIMED_KEYS) {
    const value = input.claimed[key];
    if (value !== null && !isInt(value, 0, key === 'bytes' ? Number.MAX_SAFE_INTEGER : LIMITS.triangleClaimMax)) return violation('bad_claimed');
    claimed[key] = value;
  }

  return deepFreeze({
    ok: true,
    declaration: {
      declared: true, // プロバイダーの申告であり、実測ではない
      contract: input.contract,
      format: input.format,
      model: { name: input.model.name, version: input.model.version },
      seed: input.seed,
      billing: { charged, cost, idempotencyKey },
      license: input.license,
      frame: { units: null, up: null },
      dimensionsMm: null, // 物理寸法は未指定
      claimed,
    },
  });
}

/**
 * 申告と実測の突き合わせ。実測値（サーバーが受信・読み取りで得た値）が事実で、申告は参考。
 * 食い違いは理由のコードで返す（値は含めない）。申告が null の項目は比較しない。
 * @param {object} declaration normalizeDeclaration の結果の declaration
 * @param {{format: string, bytes: number, triangles: number, vertices: number}} measured
 */
export function compareDeclaredToMeasured(declaration, measured) {
  if (!declaration || declaration.declared !== true || !isPlain(declaration.claimed)) return violation('bad_declaration');
  if (shapeProblem(measured, ['format', 'bytes', 'triangles', 'vertices'])) return violation('bad_measured');
  if (!FORMATS.includes(measured.format) || !isInt(measured.bytes, 0, Number.MAX_SAFE_INTEGER) || !isInt(measured.triangles, 0, Number.MAX_SAFE_INTEGER) || !isInt(measured.vertices, 0, Number.MAX_SAFE_INTEGER)) return violation('bad_measured');
  const mismatches = [];
  if (declaration.format !== measured.format) mismatches.push('format');
  for (const key of CLAIMED_KEYS) if (declaration.claimed[key] !== null && declaration.claimed[key] !== measured[key]) mismatches.push(key);
  return deepFreeze({
    ok: true,
    matches: mismatches.length === 0,
    mismatches,
    // 以降の判定（表示上限・検査門）に使うのは実測だけ。
    measured: { format: measured.format, bytes: measured.bytes, triangles: measured.triangles, vertices: measured.vertices },
  });
}

// ---- サーバー由来の来歴（プロバイダー申告とは別。プロバイダーの値では上書きできない）

/** @returns {{ok: true, provenance: object} | {ok: false, failure: 'contract_violation', code: string}} */
export function validateProvenance(input) {
  if (shapeProblem(input, PROVENANCE_KEYS)) return violation('bad_provenance');
  if (!METHODS.includes(input.method) || !ORIGINS.includes(input.origin)) return violation('bad_provenance');
  if (input.durationMs !== null && !isInt(input.durationMs, 0, LIMITS.durationMsMax)) return violation('bad_provenance');
  // 入力（指示文・画像）そのものは持たず、要約のハッシュ（SHA-256 の 16 進 64 文字）だけを持つ。
  if (input.inputDigest !== null && !(typeof input.inputDigest === 'string' && /^[0-9a-f]{64}$/.test(input.inputDigest))) return violation('bad_provenance');
  return deepFreeze({ ok: true, provenance: { method: input.method, origin: input.origin, durationMs: input.durationMs, inputDigest: input.inputDigest } });
}
