// 設計データの共通窓口。旧形式（version 1: 固定パラメータの 3 形状）と設計モデル（version 2）を
// 同じ呼び出しで扱えるようにする。画面とサーバーは、できるだけここだけを使う。
import { inspectMesh } from './geometry/inspect.js';
import { assembledMesh, buildModel, needsKernel, placedMesh, plateMesh } from './model/build.js';
import { describeModel, kindOf, modelKindLabel } from './model/describe.js';
import { modelReport } from './model/report.js';
import { MODEL_VERSION } from './model/schema.js';
import { checkModel, normalizeModel, validateModel } from './model/validate.js';
import { qualityReport } from './quality.js';
import { SHAPES } from './shapes/index.js';
import { buildMesh, describeSpec, normalizeSpec, validateSpec } from './spec.js';

export const isModel = (spec) => spec !== null && typeof spec === 'object' && spec.version === MODEL_VERSION;

export const validateDesign = (input) => (isModel(input) ? validateModel(input) : validateSpec(input));
export const normalizeDesign = (input) => (isModel(input) ? normalizeModel(input) : normalizeSpec(input));
export const describeDesign = (spec) => (isModel(spec) ? describeModel(spec) : describeSpec(spec));
export const kindLabel = (spec) => (isModel(spec) ? modelKindLabel(spec) : SHAPES[spec.type]?.label ?? spec.type);
/** 種類の識別子（version 1 は形状の種類、version 2 は形から判定した種類）。 */
export const designKind = (spec) => (isModel(spec) ? kindOf(spec) : spec.type);
/** この設計のメッシュ生成に形状カーネル（WASM）が要るか。要る場合は先に loadKernel() を待つ。 */
export const designNeedsKernel = (spec, { measure = false } = {}) => isModel(spec) && (measure || needsKernel(spec));

/**
 * 形として成立しない理由（成立するなら null）。
 * thorough = 保存・生成の入口用。表示用に加えて、実際に書き出す解像度でも組み立てて検査する（そのぶん遅い）。
 */
export function checkDesign(spec, { thorough = false } = {}) {
  if (isModel(spec)) return checkModel(spec, { thorough });
  for (const quality of thorough ? ['preview', 'export'] : ['preview']) {
    if (!inspectMesh(buildMesh(spec, quality)).valid) return 'この設計からは正しいメッシュを生成できません。';
  }
  return null;
}

/**
 * @returns {{display: object, plate: object, parts: {id: string, label: string, mesh: object}[], built: object|null}}
 *   display = 画面・GLB 用（組み立てた姿勢）、plate = 造形用（部品を並べた姿勢）、parts = プレート上の部品ごとのメッシュ
 */
export function buildDesign(spec, quality = 'export', { measure = false } = {}) {
  if (!isModel(spec)) {
    const mesh = buildMesh(spec, quality);
    return { display: mesh, plate: mesh, parts: [{ id: 'body', label: SHAPES[spec.type].label, mesh }], built: null };
  }
  const built = buildModel(spec, { quality, measure });
  const single = built.parts.length === 1;
  return {
    display: single ? built.parts[0].mesh : assembledMesh(built),
    plate: single ? built.parts[0].mesh : plateMesh(built),
    parts: built.parts.map((part) => ({ id: part.id, label: part.label, mesh: single ? part.mesh : placedMesh(part, 'plate') })),
    built,
  };
}

/** 品質レポート。version 2 はカーネルでの実測を含む（先に loadKernel() が必要）。 */
export function reportDesign(spec, printer, design = null) {
  if (!isModel(spec)) return qualityReport(spec, design?.plate ?? buildMesh(spec, 'export'), printer);
  return modelReport(spec, printer, design?.built?.parts.every((part) => part.metrics) ? design.built : undefined);
}
