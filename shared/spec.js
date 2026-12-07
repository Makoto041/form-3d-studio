// 設計仕様 (DesignSpec) の定義と厳格な検証。
// AI（モック・実 API とも）はこの JSON だけを返し、形状生成は常にローカルの決定論的な
// エンジンが行う。AI の出力をコードとして実行する経路は存在しない。
import { SHAPES, SHAPE_TYPES, getShape } from './shapes/index.js';

export const SPEC_VERSION = 1;
export const NAME_MAX = 60;
export const PROMPT_MAX = 500;

// density は g/cm³、minWall は推奨最小肉厚 (mm) の目安。いずれも一般的な値で、
// フィラメントやスライサー設定によって変わる。
export const MATERIALS = Object.freeze({
  PLA: { label: 'PLA', density: 1.24, minWall: 1.2, note: '扱いやすい標準素材。高温・屋外には不向き。' },
  PETG: { label: 'PETG', density: 1.27, minWall: 1.2, note: '耐水・耐候性が比較的高く、鉢まわりに向く。' },
  ABS: { label: 'ABS', density: 1.04, minWall: 1.2, note: '耐熱性が高いが反りやすい。換気が必要。' },
  ASA: { label: 'ASA', density: 1.07, minWall: 1.2, note: '耐候性が高く屋外向き。反りに注意。' },
  TPU: { label: 'TPU', density: 1.21, minWall: 1.6, note: '柔らかい素材。薄い壁は自立しにくい。' },
});
export const MATERIAL_IDS = Object.freeze(Object.keys(MATERIALS));

export const COLORS = Object.freeze([
  // 既定色。色みの少ない石のような灰色（つや消しの試作品を想定）。
  { id: 'stone', label: 'ストーン', hex: '#b9b4a8', words: ['ストーン', 'stone'] },
  { id: 'ivory', label: 'アイボリー', hex: '#d4c7ab', words: ['アイボリー', 'ivory', '生成り', 'クリーム'] },
  { id: 'white', label: 'ホワイト', hex: '#f1f0ec', words: ['ホワイト', 'white', '白'] },
  { id: 'charcoal', label: 'チャコール', hex: '#3a3b39', words: ['チャコール', 'charcoal', '黒', 'ブラック', 'black'] },
  { id: 'gray', label: 'グレー', hex: '#8e8f8b', words: ['グレー', 'グレイ', 'gray', 'grey', '灰'] },
  { id: 'sage', label: 'セージ', hex: '#788a6e', words: ['セージ', 'sage', '緑', 'グリーン', 'green'] },
  { id: 'terracotta', label: 'テラコッタ', hex: '#b9694a', words: ['テラコッタ', 'terracotta', 'オレンジ', 'orange', '素焼き'] },
  { id: 'navy', label: 'ネイビー', hex: '#34435e', words: ['ネイビー', 'navy', '紺', '青', 'ブルー', 'blue'] },
  { id: 'sand', label: 'サンド', hex: '#c2a983', words: ['サンド', 'sand', 'ベージュ', 'beige', '茶', 'ブラウン', 'brown'] },
  { id: 'rose', label: 'ローズ', hex: '#c48a8a', words: ['ローズ', 'rose', 'ピンク', 'pink', '赤', 'レッド', 'red'] },
  { id: 'mustard', label: 'マスタード', hex: '#c9a441', words: ['マスタード', 'mustard', '黄', 'イエロー', 'yellow'] },
]);

const HEX = /^#[0-9a-f]{6}$/;
const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
  && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);

export function defaultSpec(type = 'planter') {
  const shape = getShape(type);
  if (!shape) throw new Error('unknown shape type');
  return { version: SPEC_VERSION, type, name: shape.label, material: 'PLA', color: COLORS[0].hex, params: { ...shape.defaults } };
}

/** ステップに合わせて丸める（浮動小数の端数を残さない）。 */
export function snap(value, field) {
  const snapped = Math.round((value - field.min) / field.step) * field.step + field.min;
  const digits = (String(field.step).split('.')[1] || '').length;
  return Number(Math.min(field.max, Math.max(field.min, snapped)).toFixed(digits));
}

/**
 * 厳格な検証。未知のキー・型違い・範囲外をすべてエラーにし、値は一切補正しない。
 * 保存・エクスポートなど「信頼境界を越えて入ってきたデータ」に使う。
 * @returns {{ok: true, spec: object} | {ok: false, errors: {path: string, message: string}[]}}
 */
export function validateSpec(input) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (!isPlainObject(input)) return { ok: false, errors: [{ path: '', message: '仕様はオブジェクトである必要があります。' }] };

  const allowed = ['version', 'type', 'name', 'material', 'color', 'params'];
  for (const key of Object.keys(input)) if (!allowed.includes(key)) err(key, '未知の項目です。');
  if (input.version !== SPEC_VERSION) err('version', `version は ${SPEC_VERSION} である必要があります。`);
  const shape = typeof input.type === 'string' ? getShape(input.type) : null;
  if (!shape) err('type', `type は ${SHAPE_TYPES.join(' / ')} のいずれかです。`);
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(input.name)) {
    err('name', `name は 1〜${NAME_MAX} 文字の文字列です。`);
  }
  if (typeof input.material !== 'string' || !Object.hasOwn(MATERIALS, input.material)) err('material', `material は ${MATERIAL_IDS.join(' / ')} のいずれかです。`);
  if (typeof input.color !== 'string' || !HEX.test(input.color)) err('color', 'color は #rrggbb 形式（小文字）です。');

  const params = {};
  if (!isPlainObject(input.params)) err('params', 'params はオブジェクトである必要があります。');
  else if (shape) {
    const known = new Set(shape.fields.map((f) => f.key));
    for (const key of Object.keys(input.params)) if (!known.has(key)) err(`params.${key}`, '未知のパラメータです。');
    for (const field of shape.fields) {
      const value = input.params[field.key];
      const path = `params.${field.key}`;
      if (typeof value !== 'number' || !Number.isFinite(value)) err(path, `${field.label}は数値である必要があります。`);
      else if (value < field.min || value > field.max) err(path, `${field.label}は ${field.min}〜${field.max}${field.unit} の範囲です。`);
      else if (field.integer && !Number.isInteger(value)) err(path, `${field.label}は整数である必要があります。`);
      else params[field.key] = value;
    }
    if (!errors.length) {
      const problem = shape.constraint(params);
      if (problem) err('params', problem);
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, spec: { version: SPEC_VERSION, type: input.type, name: input.name.trim(), material: input.material, color: input.color, params } };
}

/**
 * AI の出力や自然言語解釈の結果を、安全な仕様へ正規化する。
 * 構造（キー・型・列挙値）は厳格に検証し、数値だけは範囲内へ丸めて notes に記録する。
 * 「直径 500mm」のような指示を黙って失敗させず、調整したことを利用者へ伝えるため。
 * @returns {{ok: true, spec: object, notes: string[]} | {ok: false, errors: {path: string, message: string}[]}}
 */
export function normalizeSpec(input) {
  if (!isPlainObject(input) || !isPlainObject(input.params)) return validateSpec(input);
  const shape = typeof input.type === 'string' ? getShape(input.type) : null;
  if (!shape) return validateSpec(input);

  const notes = [];
  const params = { ...input.params };
  for (const field of shape.fields) {
    const value = params[field.key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue; // validateSpec がエラーにする
    const fixed = snap(value, field);
    if (value < field.min || value > field.max) {
      notes.push(`${field.label}は ${field.min}〜${field.max}${field.unit} の範囲のため、${fixed}${field.unit} に調整しました。`);
    }
    params[field.key] = fixed;
  }
  const result = validateSpec({
    ...input,
    version: input.version ?? SPEC_VERSION,
    name: typeof input.name === 'string' ? input.name.trim().slice(0, NAME_MAX) : input.name,
    color: typeof input.color === 'string' ? input.color.toLowerCase() : input.color,
    params,
  });
  return result.ok ? { ...result, notes } : result;
}

export function buildMesh(spec, quality = 'export') {
  return SHAPES[spec.type].build(spec.params, quality);
}

export function describeSpec(spec) {
  const shape = SHAPES[spec.type];
  return `${shape.label}（${shape.summary(spec.params)}）`;
}

/**
 * AI に渡す出力 JSON スキーマ。形状定義から生成するので、UI・検証と必ず一致する。
 * 構造化出力は数値範囲 (minimum/maximum) を扱えないため、範囲は説明文に書き、
 * 受信後に normalizeSpec で検証する。
 */
export function aiOutputSchema() {
  const designs = SHAPE_TYPES.map((type) => {
    const shape = SHAPES[type];
    const properties = {};
    for (const f of shape.fields) {
      properties[f.key] = {
        type: f.integer ? 'integer' : 'number',
        description: `${f.label} (${f.min}〜${f.max}${f.unit}、刻み ${f.step})`,
      };
    }
    return {
      type: 'object',
      description: shape.description,
      properties: {
        type: { type: 'string', const: type },
        params: { type: 'object', properties, required: shape.fields.map((f) => f.key), additionalProperties: false },
      },
      required: ['type', 'params'],
      additionalProperties: false,
    };
  });
  return {
    type: 'object',
    properties: {
      reply: { type: 'string', description: '利用者への短い日本語の返答（何をどう変えたか）。' },
      name: { type: 'string', description: `作品名（${NAME_MAX} 文字以内）。` },
      material: { type: 'string', enum: [...MATERIAL_IDS] },
      color: { type: 'string', description: '表示色。#rrggbb 形式。' },
      design: { anyOf: designs },
    },
    required: ['reply', 'name', 'material', 'color', 'design'],
    additionalProperties: false,
  };
}

/** aiOutputSchema 形式の出力を DesignSpec 候補へ組み替える（検証は normalizeSpec が行う）。 */
export function specFromAiOutput(output) {
  if (!isPlainObject(output) || !isPlainObject(output.design)) return null;
  return { version: SPEC_VERSION, type: output.design.type, name: output.name, material: output.material, color: output.color, params: output.design.params };
}
