// 設計モデル（version 2）の検証。v1 の spec.js と同じ 2 段構え:
//   validateModel  … 厳格。未知のキー・型違い・範囲外をすべて拒否し、値を補正しない（保存・出力の入口）
//   normalizeModel … 構造は厳格なまま、数値だけ範囲と刻みに丸めて notes に残す（AI・自然言語解釈の結果）
// どちらも「形として成立するか」までは見ない。それは実際に組み立てる checkModel が判定する。
import { COLORS, MATERIALS, MATERIAL_IDS, NAME_MAX, snap } from '../spec.js';
import { ModelError, buildModel } from './build.js';
import {
  FEATURES, FEATURE_KINDS, FIT_FIELDS, FORM_FIELDS, MAX_PARTS, MODEL_VERSION, PROFILE_FIELDS,
  PROFILE_MAX_POINTS, PROFILE_MIN_POINTS, ROLES, SURFACE_FIELDS, isChoice,
} from './schema.js';
import { inspectMesh } from '../geometry/inspect.js';

const HEX = /^#[0-9a-f]{6}$/;
const PART_ID = /^[a-z][a-z0-9-]{0,15}$/;
const PROFILE_GAP = 0.05;
const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
  && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);

function readFields(input, fields, path, ctx) {
  const out = {};
  if (!isPlainObject(input)) { ctx.err(path, 'オブジェクトである必要があります。'); return out; }
  const known = new Set(fields.map((field) => field.key));
  for (const key of Object.keys(input)) if (!known.has(key)) ctx.err(`${path}.${key}`, '未知の項目です。');
  for (const field of fields) {
    const value = input[field.key];
    const at = `${path}.${field.key}`;
    if (isChoice(field)) {
      if (typeof value !== 'string' || !field.options.some((option) => option.id === value)) ctx.err(at, `${field.label}は ${field.options.map((o) => o.id).join(' / ')} のいずれかです。`);
      else out[field.key] = value;
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) { ctx.err(at, `${field.label}は数値である必要があります。`); continue; }
    if (ctx.lenient) {
      const snapped = snap(value, field);
      if (snapped !== value && (value < field.min || value > field.max)) ctx.notes.push(`${field.label}を ${value}${field.unit} から ${snapped}${field.unit} に調整しました（範囲 ${field.min}〜${field.max}${field.unit}）。`);
      out[field.key] = snapped;
    } else if (value < field.min || value > field.max) ctx.err(at, `${field.label}は ${field.min}〜${field.max}${field.unit} の範囲です。`);
    else if (field.integer && !Number.isInteger(value)) ctx.err(at, `${field.label}は整数である必要があります。`);
    else out[field.key] = value;
  }
  return out;
}

function readProfile(input, path, ctx) {
  if (!Array.isArray(input) || input.length < PROFILE_MIN_POINTS || input.length > PROFILE_MAX_POINTS) {
    ctx.err(path, `輪郭の制御点は ${PROFILE_MIN_POINTS}〜${PROFILE_MAX_POINTS} 個です。`);
    return [];
  }
  const points = input.map((point, i) => readFields(point, PROFILE_FIELDS, `${path}.${i}`, ctx));
  if (points.some((point) => point.at === undefined || point.scale === undefined)) return points;
  if (ctx.lenient) {
    // 位置は並べ替えず、両端を 0 と 1 に固定して、間隔が詰まりすぎた点だけを後ろへ送る。
    points[0].at = 0;
    points.at(-1).at = 1;
    for (let i = 1; i < points.length - 1; i++) {
      const lo = points[i - 1].at + PROFILE_GAP;
      const hi = 1 - PROFILE_GAP * (points.length - 1 - i);
      points[i].at = Number(Math.min(hi, Math.max(lo, points[i].at)).toFixed(2));
    }
  } else {
    if (points[0].at !== 0 || points.at(-1).at !== 1) ctx.err(path, '輪郭の最初の点は位置 0、最後の点は位置 1 です。');
    for (let i = 1; i < points.length; i++) {
      if (points[i].at - points[i - 1].at < PROFILE_GAP - 1e-9) ctx.err(`${path}.${i}.at`, `輪郭の点は下から順に、${PROFILE_GAP} 以上あけて並べます。`);
    }
  }
  return points;
}

function readPart(input, path, ctx) {
  if (!isPlainObject(input)) { ctx.err(path, '部品はオブジェクトである必要があります。'); return null; }
  const allowed = ['id', 'role', 'form', 'profile', 'surface', 'features', 'fit'];
  for (const key of Object.keys(input)) if (!allowed.includes(key)) ctx.err(`${path}.${key}`, '未知の項目です。');
  if (typeof input.id !== 'string' || !PART_ID.test(input.id)) ctx.err(`${path}.id`, '部品の id は英小文字で始まる 16 文字以内の英数字です。');
  if (!ROLES.some((role) => role.id === input.role)) ctx.err(`${path}.role`, `role は ${ROLES.map((r) => r.id).join(' / ')} のいずれかです。`);
  const part = {
    id: input.id,
    role: input.role,
    form: readFields(input.form, FORM_FIELDS, `${path}.form`, ctx),
    profile: readProfile(input.profile, `${path}.profile`, ctx),
    surface: readFields(input.surface, SURFACE_FIELDS, `${path}.surface`, ctx),
    features: {},
  };
  if (!isPlainObject(input.features)) ctx.err(`${path}.features`, 'オブジェクトである必要があります。');
  else {
    for (const key of Object.keys(input.features)) if (!FEATURE_KINDS.includes(key)) ctx.err(`${path}.features.${key}`, '未知の加工です。');
    for (const kind of FEATURE_KINDS) {
      if (input.features[kind] !== undefined) part.features[kind] = readFields(input.features[kind], FEATURES[kind].fields, `${path}.features.${kind}`, ctx);
    }
  }
  if (input.fit !== undefined) {
    if (!isPlainObject(input.fit)) ctx.err(`${path}.fit`, 'オブジェクトである必要があります。');
    else {
      const { to, ...rest } = input.fit;
      part.fit = { to, ...readFields(rest, FIT_FIELDS, `${path}.fit`, ctx) };
      if (typeof to !== 'string' || !PART_ID.test(to)) ctx.err(`${path}.fit.to`, '合わせる相手の部品 id を指定します。');
    }
  }
  return part;
}

function read(input, lenient) {
  const errors = [];
  const notes = [];
  const ctx = { lenient, notes, err: (path, message) => errors.push({ path, message }) };
  if (!isPlainObject(input)) return { ok: false, errors: [{ path: '', message: '設計はオブジェクトである必要があります。' }] };
  const allowed = ['version', 'name', 'material', 'color', 'parts'];
  for (const key of Object.keys(input)) if (!allowed.includes(key)) ctx.err(key, '未知の項目です。');
  if (input.version !== MODEL_VERSION) ctx.err('version', `version は ${MODEL_VERSION} である必要があります。`);
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(input.name)) ctx.err('name', `name は 1〜${NAME_MAX} 文字の文字列です。`);
  if (typeof input.material !== 'string' || !Object.hasOwn(MATERIALS, input.material)) ctx.err('material', `material は ${MATERIAL_IDS.join(' / ')} のいずれかです。`);
  if (typeof input.color !== 'string' || !HEX.test(input.color)) ctx.err('color', 'color は #rrggbb 形式（小文字）です。');

  let parts = [];
  if (!Array.isArray(input.parts) || input.parts.length < 1 || input.parts.length > MAX_PARTS) ctx.err('parts', `部品は 1〜${MAX_PARTS} 個です。`);
  else {
    parts = input.parts.map((part, i) => readPart(part, `parts.${i}`, ctx));
    if (!errors.length) {
      const ids = parts.map((part) => part.id);
      if (new Set(ids).size !== ids.length) ctx.err('parts', '部品の id が重複しています。');
      parts.forEach((part, i) => {
        if (!part.fit) return;
        const target = parts.find((candidate) => candidate.id === part.fit.to);
        if (!target || target === part) ctx.err(`parts.${i}.fit.to`, '合わせる相手の部品が見つかりません。');
        else if (target.fit) ctx.err(`parts.${i}.fit.to`, '合わせる相手は、他の部品に合わせていない部品にしてください。');
      });
      if (parts.every((part) => part.fit)) ctx.err('parts', '基準になる部品が必要です。');
    }
  }
  if (errors.length) return { ok: false, errors };
  const spec = { version: MODEL_VERSION, name: input.name.trim(), material: input.material, color: input.color, parts };
  return lenient ? { ok: true, spec, notes } : { ok: true, spec };
}

/** @returns {{ok: true, spec: object} | {ok: false, errors: {path: string, message: string}[]}} */
export const validateModel = (input) => read(input, false);
/** @returns {{ok: true, spec: object, notes: string[]} | {ok: false, errors: {path: string, message: string}[]}} */
export const normalizeModel = (input) => read(input, true);

/**
 * 実際に（プレビュー解像度で）組み立てて、形として成立するかを確かめる。
 * 穴・仕切り・切り欠きを含むモデルではカーネルが必要（未初期化なら例外）。
 * @returns {string|null} 成立しない理由。成立するなら null
 */
export function checkModel(model, { thorough = false } = {}) {
  try {
    // 表示用と出力用では分割の細かさが違い、片方だけ成立しないことがある。
    // 保存・生成の入口（thorough）では、実際に書き出す解像度でも組み立てて検査する。
    for (const quality of thorough ? ['preview', 'export'] : ['preview']) {
      const result = buildModel(model, { quality });
      for (const part of result.parts) {
        if (inspectMesh(part.mesh).valid) continue;
        return quality === 'preview' ? `${part.label}から正しいメッシュを生成できませんでした。`
          : `${part.label}から、書き出し用の正しいメッシュを生成できませんでした。模様・加工の寸法を少し変えると解消することがあります。`;
      }
    }
    return null;
  } catch (error) {
    if (error instanceof ModelError) return error.message;
    // 入力の組み合わせによる計算の破綻（スタック・メモリ）は、設計の問題として返す。プログラムの誤りは隠さない。
    if (error instanceof RangeError) return 'この組み合わせは細かすぎて形を計算できません。模様の数やねじれを小さくしてください。';
    throw error;
  }
}

export const colorLabel = (hex) => COLORS.find((color) => color.hex === hex)?.label ?? null;
