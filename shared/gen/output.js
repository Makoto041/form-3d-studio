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
//   - 入力は各階層で、自身のデータプロパティの値を一度だけ写し取り、検証した値と使う値を同じにする（検査と使用の間のすり替えを防ぐ）。
//     Proxy は見分けて拒否できない。読み取りを 1 回にすることで対処する。想定外の例外は固定のコードの契約違反にする。
//   - 重複課金を防ぐ冪等キーはサーバーが持つもので、プロバイダーの申告には含めない。サーバー由来の来歴への追加は結線の PR で設計する。
//   - 上限を超える金額などで申告全体が拒否されても、費用の記録を失わないことは結線の PR の責任（この PR では実装しない）。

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
/** ライセンスの語彙は法務・規約の確認（Issue #72）で決める暫定。値は申告で、確認済みを意味しない。 */
export const LICENSE_KINDS = Object.freeze(['unknown', 'personal_use', 'commercial_ok', 'restricted']);
export const CURRENCIES = Object.freeze(['USD']); // 既存の予算が USD だけで、ほかの通貨は為替の推測が要るため
/** unknown = 費用が分からない / estimated = 見積もり（未確定） / final = 確定 */
export const COST_STATUSES = Object.freeze(['unknown', 'estimated', 'final']);
/** サーバーが決める由来区分と方式（プロバイダーは決められない）。 */
export const ORIGINS = Object.freeze(['mock', 'local', 'provider']);
export const METHODS = Object.freeze(['design', 'mesh']);

export const LIMITS = Object.freeze({
  textMax: 80, // モデル名・版
  seedMax: Number.MAX_SAFE_INTEGER,
  amountMinorMax: 100_000_000, // 最小単位（セント・円）での金額の上限
  durationMsMax: 24 * 60 * 60 * 1000,
  triangleClaimMax: MESH_LIMITS.maxTriangles * 1000, // 申告の面数の妥当な上限（実測の上限そのものは MESH_LIMITS）
  maxBytes: MESH_LIMITS.maxBytes, // 既存の定数を参照する（新しい数値を作らない）
  maxTriangles: MESH_LIMITS.maxTriangles,
});

const DECLARATION_KEYS = Object.freeze(['contract', 'format', 'model', 'seed', 'billing', 'licenseClaim', 'frame', 'claimed']);
const MODEL_KEYS = Object.freeze(['name', 'version']);
const BILLING_KEYS = Object.freeze(['charged', 'cost']);
const COST_KEYS = Object.freeze(['status', 'amountMinor', 'currency']);
const FRAME_KEYS = Object.freeze(['units', 'up']);
const CLAIMED_KEYS = Object.freeze(['bytes', 'triangles', 'vertices']);
const PROVENANCE_KEYS = Object.freeze(['method', 'origin', 'durationMs', 'inputDigest']);

// ---- 内部の道具

const CONTROL = /[\u0000-\u001f\u007f]/;
const violation = (code) => Object.freeze({ ok: false, failure: 'contract_violation', code });

/** 素の（または原型なしの）オブジェクトか。配列・クラスは拒否。 */
function isPlain(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 自身のプロパティを一度だけ読んで写し取る（値は {v}、アクセサ・列挙不可・読めないものは null）。素のオブジェクトでなければ null。
 * 許可していないキー・アクセサ・非列挙のプロパティを見た時点で写すのをやめ、entries.problem に理由（'unknown_key' / 'accessor'）を残す
 * （未知のキーが大量にある入力で、最後まで写して時間を使わないため）。優先して見たい項目（priorityKey、版）は、やめる前に 1 回だけ写す。
 * 理由のコードの 'accessor' は、アクセサだけでなく非列挙のプロパティにも使う（名前は互換のため変えない）。
 */
function capture(value, allowed, priorityKey) {
  if (!isPlain(value)) return null;
  const entries = new Map();
  // Reflect.ownKeys は全キーを並べるので、未知のキーが大量にあると遅い。まず for...in で、許可していない列挙可能な自身のキーを最初の 1 個で見つけて止める。
  // （列挙順は自身のキーの順と同じ。複数の問題が重なる入力で理由のコードが変わりうるのは、この早期の拒否が先に働く場合だけ）
  for (const name in value) {
    if (Object.hasOwn(value, name) && !allowed.includes(name)) entries.problem = 'unknown_key';
    if (entries.problem) break;
  }
  for (const name of entries.problem ? [] : Reflect.ownKeys(value)) {
    if (typeof name !== 'string' || !allowed.includes(name)) { entries.problem = 'unknown_key'; break; }
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (descriptor && 'value' in descriptor && descriptor.enumerable) entries.set(name, { v: descriptor.value });
    else { entries.set(name, null); entries.problem = 'accessor'; break; }
  }
  if (entries.problem && priorityKey !== undefined && !entries.has(priorityKey)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, priorityKey);
    if (descriptor) entries.set(priorityKey, 'value' in descriptor && descriptor.enumerable ? { v: descriptor.value } : null);
  }
  return entries;
}

/** 写しを許可したキーで検査し、値だけの写し（原型なし）を返す。問題があれば { problem }。 */
function shape(entries, allowed, required = allowed) {
  if (!entries) return { problem: 'type' };
  if (entries.problem) return { problem: entries.problem };
  const data = Object.create(null);
  for (const [name, cell] of entries) data[name] = cell.v;
  for (const key of required) if (!entries.has(key)) return { problem: 'missing_key' };
  return { data };
}
const take = (value, allowed, required) => shape(capture(value, allowed), allowed, required);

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

/** 失敗の分類と理由のコードだけを持つ結果（値は含めない）。不正な分類・コードは固定の値に置き換える（例外にしない）。 */
export function failure(kind, code) {
  if (typeof kind !== 'string' || !FAILURE_KINDS.includes(kind)) return Object.freeze({ ok: false, failure: 'contract_violation', code: 'invalid_failure_kind' });
  if (typeof code !== 'string' || !/^[a-z0-9_]{1,64}$/.test(code)) return Object.freeze({ ok: false, failure: kind, code: 'invalid_failure_code' });
  return Object.freeze({ ok: false, failure: kind, code });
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

function normalizeCost(raw) {
  const { data: cost } = take(raw, COST_KEYS);
  if (!cost) return null;
  if (!COST_STATUSES.includes(cost.status)) return null;
  if (cost.status === 'unknown') return cost.amountMinor === null && cost.currency === null ? UNKNOWN_COST : null;
  if (!isInt(cost.amountMinor, 0, LIMITS.amountMinorMax) || !CURRENCIES.includes(cost.currency)) return null;
  return { status: cost.status, amountMinor: cost.amountMinor, currency: cost.currency };
}

/** 費用が確定しているか（見積もり・不明は false）。 */
export const isCostFinal = (cost) => cost?.status === 'final';

// ---- プロバイダーの申告

/**
 * normalizeDeclaration が返した申告だけを印で覚える（外から偽造できない）。
 * WeakSet なので、比較は正規化と同じプロセスの中で行う前提（IPC や保存を挟んだ申告は、同じ形でも拒否される）。
 */
const NORMALIZED = new WeakSet();

/**
 * プロバイダーの申告を検証して正規化する。申告は信用せず、結果には「申告」であることを示す
 * `declared: true` を付ける。合否の判断には使わない（compareDeclaredToMeasured と実測で決める）。
 * @returns {{ok: true, declaration: object} | {ok: false, failure: 'contract_violation', code: string}}
 */
export function normalizeDeclaration(input) {
  try {
    return normalizeInner(input);
  } catch {
    return violation('unreadable_input'); // 入力の中身や例外の文は含めない
  }
}

function normalizeInner(input) {
  const entries = capture(input, DECLARATION_KEYS, 'contract');
  if (!entries) return violation('declaration_type');
  // 版は最初に見る。新しい版・不正な版は、他の項目（新しい版で増えた項目を含む）を解釈せずに拒否する（fail closed）。
  const versionCell = entries.get('contract');
  if (!versionCell || !isInt(versionCell.v, 1, Number.MAX_SAFE_INTEGER)) return violation('bad_contract_version');
  if (!SUPPORTED_CONTRACT_VERSIONS.includes(versionCell.v)) return violation('unsupported_contract_version');
  const { data: top, problem } = shape(entries, DECLARATION_KEYS);
  if (problem) return violation(`declaration_${problem}`);
  if (!FORMATS.includes(top.format)) return violation('bad_format');

  const { data: model } = take(top.model, MODEL_KEYS);
  if (!model) return violation('bad_model');
  for (const key of MODEL_KEYS) if (model[key] !== null && !isText(model[key])) return violation('bad_model');

  if (top.seed !== null && !isInt(top.seed, 0, LIMITS.seedMax)) return violation('bad_seed');
  // ライセンスは申告であり、確認済みを意味しない。
  if (!LICENSE_KINDS.includes(top.licenseClaim)) return violation('bad_license');

  const { data: billing } = take(top.billing, BILLING_KEYS);
  if (!billing) return violation('bad_billing');
  const { charged } = billing;
  if (charged !== null && typeof charged !== 'boolean') return violation('bad_billing');
  const cost = normalizeCost(billing.cost);
  if (!cost) return violation('bad_cost');
  // 確定の費用は、課金の有無が分かっているときだけ。不明（null）と確定の組み合わせは拒否。
  if (cost.status === 'final' && charged === null) return violation('bad_cost');
  // 課金なしと申告しながら 0 でない金額は矛盾。課金ありの確定 0 は受け入れる（無料枠など）。
  if (charged === false && cost.status !== 'unknown' && cost.amountMinor !== 0) return violation('bad_cost');

  // 単位と上方向は、プロバイダーからは決められない（常に未指定）。値が入っていたら契約違反。
  const { data: frame } = take(top.frame, FRAME_KEYS);
  if (!frame || frame.units !== null || frame.up !== null) return violation('bad_frame');

  const { data: rawClaimed } = take(top.claimed, CLAIMED_KEYS);
  if (!rawClaimed) return violation('bad_claimed');
  const claimed = {};
  for (const key of CLAIMED_KEYS) {
    const value = rawClaimed[key];
    // bytes は 32MiB 超の申告を早めに拒否してよい（判定の本体は実測、という方針は変えない）。
    if (value !== null && !isInt(value, 0, key === 'bytes' ? LIMITS.maxBytes : LIMITS.triangleClaimMax)) return violation('bad_claimed');
    claimed[key] = value;
  }

  const result = deepFreeze({
    ok: true,
    declaration: {
      declared: true, // プロバイダーの申告であり、実測ではない
      contract: versionCell.v,
      format: top.format,
      model: { name: model.name, version: model.version },
      seed: top.seed,
      billing: { charged, cost },
      licenseClaim: top.licenseClaim,
      frame: { units: null, up: null },
      dimensionsMm: null, // 物理寸法は未指定
      claimed,
    },
  });
  NORMALIZED.add(result.declaration);
  return result;
}

/**
 * 申告と実測の突き合わせ。実測値（サーバーが受信・読み取りで得た値）が事実で、申告は参考。
 * 食い違いは理由のコードで返す（値は含めない）。申告が null の項目は比較しない。
 * 食い違いを契約違反として拒否するかは、この PR では決めない（一覧を返すだけ。扱いは結線の PR で決める）。
 * @param {object} declaration normalizeDeclaration の結果の declaration（それ以外は拒否）
 * @param {{format: string, bytes: number, triangles: number, vertices: number}} measured
 */
export function compareDeclaredToMeasured(declaration, measured) {
  try {
    if (!NORMALIZED.has(declaration)) return violation('bad_declaration');
    const { data: m } = take(measured, ['format', 'bytes', 'triangles', 'vertices']);
    if (!m) return violation('bad_measured');
    if (!FORMATS.includes(m.format) || !isInt(m.bytes, 0, Number.MAX_SAFE_INTEGER) || !isInt(m.triangles, 0, Number.MAX_SAFE_INTEGER) || !isInt(m.vertices, 0, Number.MAX_SAFE_INTEGER)) return violation('bad_measured');
    const mismatches = [];
    if (declaration.format !== m.format) mismatches.push('format');
    for (const key of CLAIMED_KEYS) if (declaration.claimed[key] !== null && declaration.claimed[key] !== m[key]) mismatches.push(key);
    return deepFreeze({
      ok: true,
      matches: mismatches.length === 0,
      mismatches,
      // 以降の判定（表示上限・検査門）に使うのは実測だけ。
      measured: { format: m.format, bytes: m.bytes, triangles: m.triangles, vertices: m.vertices },
    });
  } catch {
    return violation('unreadable_input');
  }
}

// ---- サーバー由来の来歴（プロバイダー申告とは別。プロバイダーの値では上書きできない）

/** @returns {{ok: true, provenance: object} | {ok: false, failure: 'contract_violation', code: string}} */
export function validateProvenance(input) {
  try {
    const { data } = take(input, PROVENANCE_KEYS);
    if (!data) return violation('bad_provenance');
    if (!METHODS.includes(data.method) || !ORIGINS.includes(data.origin)) return violation('bad_provenance');
    if (data.durationMs !== null && !isInt(data.durationMs, 0, LIMITS.durationMsMax)) return violation('bad_provenance');
    // 入力（指示文・画像）そのものは持たず、要約のハッシュ（SHA-256 の 16 進 64 文字）だけを持つ。
    if (data.inputDigest !== null && !(typeof data.inputDigest === 'string' && /^[0-9a-f]{64}$/.test(data.inputDigest))) return violation('bad_provenance');
    return deepFreeze({ ok: true, provenance: { method: data.method, origin: data.origin, durationMs: data.durationMs, inputDigest: data.inputDigest } });
  } catch {
    return violation('unreadable_input');
  }
}
