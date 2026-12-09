// 設計モデルを短い文で言い表す（履歴・返答・一覧で使う）。
import { FEATURES, FEATURE_KINDS, ROLES, SURFACE_KINDS } from './schema.js';

export const mainPart = (model) => model.parts.find((part) => !part.fit) ?? model.parts[0];

export function describeModel(model) {
  const body = mainPart(model);
  const { form, surface } = body;
  const size = form.width === form.depth ? `直径${form.width}mm × 高さ${form.height}mm` : `幅${form.width} × 奥行き${form.depth} × 高さ${form.height}mm`;
  const traits = [];
  if (surface.kind !== 'none' && surface.depth > 0) traits.push(`${SURFACE_KINDS.find((kind) => kind.id === surface.kind).label}${surface.kind === 'waves' ? '' : ` ${surface.count}`}`);
  if (form.organic > 0) traits.push('ゆらぎのある断面');
  if (form.leanX || form.leanY) traits.push('傾き');
  for (const kind of FEATURE_KINDS) if (body.features[kind]) traits.push(FEATURES[kind].label);
  for (const part of model.parts) if (part !== body) traits.push(`${ROLES.find((role) => role.id === part.role)?.label ?? part.id}つき`);
  return `${model.name}（${size}、肉厚${form.wall}mm${traits.length ? `、${traits.join('・')}` : ''}）`;
}

/** いまの設計が何に近いか（字幕の種類名と、新しく作り直すべきかの判断に使う）。 */
export function kindOf(model) {
  const body = mainPart(model);
  if (model.parts.length > 1) return 'pot-set';
  if (body.features.dividers) return 'organizer';
  if (body.form.height < 0.4 * Math.min(body.form.width, body.form.depth)) return 'tray';
  if (body.features.drain) return 'pot';
  if (body.form.height > 1.4 * Math.max(body.form.width, body.form.depth)) return 'vase';
  return 'planter';
}

const KIND_LABELS = { planter: '鉢カバー', pot: '植木鉢', vase: '花瓶', tray: 'トレー', organizer: 'デスク収納', 'pot-set': '鉢と受け皿' };
/** 一覧や字幕に出す種類名。 */
export const modelKindLabel = (model) => KIND_LABELS[kindOf(model)];
