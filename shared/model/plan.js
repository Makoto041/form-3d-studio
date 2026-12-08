// プラン: AI（モック・実 API とも）が返す「設計意図 + 出発点 + 変更操作」。
// 設計そのものは返させない。適用・丸め・差分の算出は、すべてここ（決定論的なコード）で行う。
import { applyChanges, diffModels, CHANGE_OPS } from './edit.js';
import { ARCHETYPES, getArchetype } from './samples.js';
import { MODEL_VERSION } from './schema.js';
import { upgradeSpec } from './upgrade.js';
import { normalizeModel } from './validate.js';

export const PLAN_LIMITS = { summary: 200, assumptions: 6, assumption: 160, changes: 40, observations: 8 };
const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = (value, max) => typeof value === 'string' && value.length <= max;

/** 構造だけを厳格に確かめる（値の範囲や項目の存在は、適用時に確かめる）。 */
export function validatePlan(plan) {
  if (!isPlainObject(plan)) return 'プランはオブジェクトです。';
  if (plan.start !== 'current' && !getArchetype(plan.start)) return `start は current か ${ARCHETYPES.map((a) => a.id).join(' / ')} のいずれかです。`;
  if (!Array.isArray(plan.changes) || plan.changes.length > PLAN_LIMITS.changes) return `changes は ${PLAN_LIMITS.changes} 件以内の配列です。`;
  for (const change of plan.changes) {
    if (!isPlainObject(change) || !CHANGE_OPS.includes(change.op)) return '未知の変更操作が含まれています。';
  }
  if (!isPlainObject(plan.intent) || !text(plan.intent.summary, PLAN_LIMITS.summary)) return 'intent.summary が必要です。';
  const assumptions = plan.intent.assumptions ?? [];
  if (!Array.isArray(assumptions) || assumptions.length > PLAN_LIMITS.assumptions || !assumptions.every((a) => text(a, PLAN_LIMITS.assumption))) return 'intent.assumptions の形式が不正です。';
  return null;
}

/**
 * プランを現在の設計に適用する。
 * @param {object|null} current 現在の設計（version 1 でも 2 でもよい）
 * @returns {{ok: true, spec: object, created: boolean, converted: boolean, changes: object[], notes: string[]}
 *          | {ok: false, message: string}}
 */
export function applyPlan(current, plan) {
  const problem = validatePlan(plan);
  if (problem) return { ok: false, message: problem };
  const created = plan.start !== 'current';
  if (!created && !current) return { ok: false, message: '変更する対象の設計がありません。' };
  // 変更のないプランは、今の設計をそのまま返す。旧形式を新形式へ変換すると値の範囲が違い（受け皿の高さ 8〜9mm など）、
  // 頼まれていない変更が起きるため。変換は、実際に何かを変える指示のときだけ行う。
  if (!created && plan.changes.length === 0) return { ok: true, spec: current, created: false, converted: false, changes: [], notes: [] };
  const converted = !created && current.version !== MODEL_VERSION;
  let base;
  if (created) {
    base = structuredClone(getArchetype(plan.start).model);
    if (current) { base.material = current.material; base.color = current.color; }
  } else base = upgradeSpec(current);

  let applied;
  try { applied = applyChanges(base, plan.changes); } catch (error) { return { ok: false, message: error.message }; }
  const normalized = normalizeModel(applied.model);
  if (!normalized.ok) return { ok: false, message: normalized.errors.map((e) => `${e.path} ${e.message}`).join(' ') };
  return {
    ok: true,
    spec: normalized.spec,
    created,
    converted,
    changes: created ? [] : diffModels(base, normalized.spec),
    notes: [...applied.notes, ...normalized.notes],
  };
}
