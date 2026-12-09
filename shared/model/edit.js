// 設計モデルへの変更操作（プラン）。AI（モック・実 API とも）は設計全体を書き直さず、
// 「どこから始めるか」と「何を変えるか」だけを返し、適用はこの決定論的なコードが行う。
//   - 触れていない値は構造上そのまま残る（AI に「他は変えないで」と頼む必要がない）
//   - 何が変わったかは AI の自己申告ではなく、適用前後の差分から求める
//   - 出力トークンが設計全体の数分の一で済む
import { COLORS, MATERIALS, snap } from '../spec.js';
import {
  DEFAULT_SURFACE, FEATURES, FEATURE_KINDS, FIT_FIELDS, FORM_FIELDS, MAX_PARTS, PROFILE_FIELDS, ROLES, SURFACE_FIELDS,
  SURFACE_KINDS, defaultPart, fieldAt, getAt, isChoice,
} from './schema.js';

export const CHANGE_OPS = ['set', 'scale', 'profile', 'feature', 'part'];

/** 模様を「なし」から切り替えたときの初期値（なしの間は数・深さ・ひねりが意味を持たないため）。 */
export const SURFACE_PRESETS = {
  ribs: { count: 30, depth: 3, twist: 0, fade: 'ends' },
  flutes: { count: 24, depth: 2.4, twist: 0, fade: 'ends' },
  fins: { count: 16, depth: 3.6, twist: 0, fade: 'none' },
  waves: { count: 9, depth: 2, twist: 0, fade: 'ends' },
  facets: { count: 8, depth: 6, twist: 0, fade: 'none' },
  diamond: { count: 14, depth: 2.2, twist: 70, fade: 'ends' },
};

// 「大きさを変える」ときに一緒に伸縮する値。肉厚・底厚・すき間・仕切りの厚さは造形の都合で決まるので変えない。
const SCALED = [['form', 'width'], ['form', 'depth'], ['form', 'height'], ['form', 'leanX'], ['form', 'leanY'], ['surface', 'depth']];
const SCALED_FEATURES = { drain: ['diameter'], grips: ['width', 'depth'] };

const partOf = (model, id) => model.parts.find((part) => part.id === id) ?? null;
const mainPart = (model) => model.parts.find((part) => !part.fit) ?? model.parts[0];
const fieldList = { form: FORM_FIELDS, surface: SURFACE_FIELDS, fit: FIT_FIELDS };

function setField(target, field, value, notes) {
  if (isChoice(field)) {
    if (!field.options.some((option) => option.id === value)) throw new Error(`${field.label}に指定できない値です: ${value}`);
    target[field.key] = value;
    return;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${field.label}は数値で指定します。`);
  const snapped = snap(value, field);
  if (value < field.min || value > field.max) notes.push(`${field.label}は ${field.min}〜${field.max}${field.unit} の範囲のため、${snapped}${field.unit} にしました。`);
  target[field.key] = snapped;
}

function applyOne(model, change, notes) {
  if (change === null || typeof change !== 'object') throw new Error('変更操作はオブジェクトです。');
  switch (change.op) {
    case 'set': {
      if (typeof change.path !== 'string') throw new Error('set には path が必要です。');
      if (change.path === 'name') { if (typeof change.value !== 'string' || !change.value.trim()) throw new Error('名前は文字列です。'); model.name = change.value.trim(); return; }
      if (change.path === 'material') { if (!Object.hasOwn(MATERIALS, change.value)) throw new Error(`未知の素材です: ${change.value}`); model.material = change.value; return; }
      if (change.path === 'color') {
        const color = COLORS.find((candidate) => candidate.id === change.value || candidate.hex === change.value);
        if (!color) throw new Error(`未知の色です: ${change.value}`);
        model.color = color.hex;
        return;
      }
      const field = fieldAt(model, change.path);
      if (!field) throw new Error(`変更できない項目です: ${change.path}`);
      const keys = change.path.split('.');
      const part = partOf(model, keys[0]);
      let target = part;
      for (const key of keys.slice(1, -1)) target = target[key];
      const before = target[field.key];
      // 合わせる部品（受け皿）の輪郭は相手から決まり、幅・奥行きは形に使われない。値だけ書き換えると
      // 返答・設計データと実際の外寸が食い違うので、適用せずに理由を返す（scale と同じ扱い）。
      if (part.fit && keys[1] === 'form' && (field.key === 'width' || field.key === 'depth')) {
        const note = `${roleLabel(part)}の幅・奥行きは${roleLabel(partOf(model, part.fit.to))}の足元とすき間から決まるため、指定は適用していません。大きさを変えるには、${roleLabel(partOf(model, part.fit.to))}の寸法かすき間を変えてください。`;
        if (!notes.includes(note)) notes.push(note);
        return;
      }
      setField(target, field, change.value, notes);
      // 模様を「なし」から選んだときだけ、その模様らしい初期値を入れる（すでに模様があるなら数や深さは保つ）。
      if (keys[1] === 'surface' && field.key === 'kind' && before === 'none' && change.value !== 'none') Object.assign(part.surface, SURFACE_PRESETS[change.value]);
      return;
    }
    case 'scale': {
      const factor = change.factor;
      if (typeof factor !== 'number' || !(factor >= 0.2 && factor <= 5)) throw new Error('scale の factor は 0.2〜5 の数値です。');
      const targets = change.part ? [partOf(model, change.part)] : model.parts;
      for (const part of targets) {
        if (!part) throw new Error(`部品が見つかりません: ${change.part}`);
        for (const [group, key] of SCALED) {
          if (part.fit && group === 'form' && key !== 'height') continue; // 合わせる部品の輪郭は相手から決まる
          setField(part[group], fieldList[group].find((field) => field.key === key), part[group][key] * factor, notes);
        }
        for (const [kind, keys] of Object.entries(SCALED_FEATURES)) {
          if (!part.features[kind]) continue;
          for (const key of keys) setField(part.features[kind], FEATURES[kind].fields.find((field) => field.key === key), part.features[kind][key] * factor, notes);
        }
      }
      return;
    }
    case 'profile': {
      const part = partOf(model, change.part) ?? null;
      if (!part) throw new Error(`部品が見つかりません: ${change.part}`);
      if (!Array.isArray(change.points)) throw new Error('profile には points が必要です。');
      part.profile = change.points.map((point) => {
        const out = {};
        for (const field of PROFILE_FIELDS) setField(out, field, point?.[field.key], notes);
        return out;
      });
      return;
    }
    case 'feature': {
      const part = partOf(model, change.part);
      if (!part) throw new Error(`部品が見つかりません: ${change.part}`);
      if (!FEATURE_KINDS.includes(change.kind)) throw new Error(`未対応の加工です: ${change.kind}`);
      if (change.enabled === false) delete part.features[change.kind];
      else if (!part.features[change.kind]) part.features[change.kind] = { ...FEATURES[change.kind].defaults };
      return;
    }
    case 'part': {
      if (!ROLES.some((role) => role.id === change.role) || change.role === 'body') throw new Error('追加・削除できる部品は受け皿です。');
      const existing = model.parts.find((part) => part.role === change.role);
      if (change.enabled === false) { if (existing) model.parts = model.parts.filter((part) => part !== existing); return; }
      if (existing) return;
      if (model.parts.length >= MAX_PARTS) throw new Error(`部品は ${MAX_PARTS} 個までです。`);
      const added = defaultPart(change.role);
      added.fit.to = mainPart(model).id;
      model.parts.push(added);
      return;
    }
    default: throw new Error(`未知の変更操作です: ${change.op}`);
  }
}

/**
 * 変更操作を順に適用する。不正な操作が 1 つでもあれば例外（部分適用しない）。
 * @returns {{model: object, notes: string[]}}
 */
export function applyChanges(model, changes) {
  if (!Array.isArray(changes) || changes.length > 40) throw new Error('changes は 40 件以内の配列です。');
  const next = structuredClone(model);
  const notes = [];
  for (const change of changes) applyOne(next, change, notes);
  return { model: next, notes: [...new Set(notes)] };
}

const show = (field, value) => (isChoice(field) ? field.options.find((option) => option.id === value)?.label ?? value : `${value}${field.unit}`);
const roleLabel = (part) => ROLES.find((role) => role.id === part.role)?.label ?? part.id;
const partLabel = (model, part) => (model.parts.length > 1 ? `${ROLES.find((role) => role.id === part.role)?.label ?? part.id}の` : '');

/** 2 つのモデルの違いを、人が読める一覧にする（AI の申告ではなく実際の差分）。 */
export function diffModels(before, after) {
  const out = [];
  const push = (label, from, to) => out.push({ label, from, to, text: from === null ? `${label}を追加` : to === null ? `${label}を削除` : `${label} ${from} → ${to}` });
  if (before.name !== after.name) push('名前', `「${before.name}」`, `「${after.name}」`);
  if (before.material !== after.material) push('素材', MATERIALS[before.material].label, MATERIALS[after.material].label);
  if (before.color !== after.color) push('色', COLORS.find((c) => c.hex === before.color)?.label ?? before.color, COLORS.find((c) => c.hex === after.color)?.label ?? after.color);
  for (const part of after.parts) {
    const old = partOf(before, part.id);
    const prefix = partLabel(after, part);
    if (!old) { push(ROLES.find((role) => role.id === part.role)?.label ?? part.id, null, ''); continue; }
    // 模様が「なし」のあいだの数・深さ・ひねりは見た目に現れない。「なし」をまたぐ変更は 1 行にまとめる。
    const kindField = SURFACE_FIELDS.find((field) => field.key === 'kind');
    const appeared = old.surface.kind === 'none' && part.surface.kind !== 'none';
    if (appeared) {
      const details = SURFACE_FIELDS.filter((field) => !isChoice(field)).map((field) => `${field.label} ${show(field, part.surface[field.key])}`).join('・');
      push(`${prefix}模様`, show(kindField, 'none'), `${show(kindField, part.surface.kind)}（${details}）`);
    }
    for (const [group, fields] of [['form', FORM_FIELDS], ['surface', SURFACE_FIELDS]]) {
      for (const field of fields) {
        if (old[group][field.key] === part[group][field.key]) continue;
        if (group === 'surface' && (appeared || (field.key !== 'kind' && part.surface.kind === 'none'))) continue;
        push(prefix + field.label, show(field, old[group][field.key]), show(field, part[group][field.key]));
      }
    }
    if (JSON.stringify(old.profile) !== JSON.stringify(part.profile)) {
      const text = (profile) => profile.map((point) => `${Math.round(point.at * 100)}%:${point.scale}`).join(' ');
      push(`${prefix}輪郭（高さ:太さ）`, text(old.profile), text(part.profile));
    }
    for (const kind of FEATURE_KINDS) {
      const a = old.features[kind];
      const b = part.features[kind];
      if (!a && b) push(prefix + FEATURES[kind].label, null, '');
      else if (a && !b) push(prefix + FEATURES[kind].label, '', null);
      else if (a && b) for (const field of FEATURES[kind].fields) if (a[field.key] !== b[field.key]) push(prefix + field.label, show(field, a[field.key]), show(field, b[field.key]));
    }
    if (old.fit && part.fit) for (const field of FIT_FIELDS) if (old.fit[field.key] !== part.fit[field.key]) push(prefix + field.label, show(field, old.fit[field.key]), show(field, part.fit[field.key]));
  }
  for (const part of before.parts) if (!partOf(after, part.id)) push(ROLES.find((role) => role.id === part.role)?.label ?? part.id, '', null);
  return out;
}

export { DEFAULT_SURFACE, SURFACE_KINDS, getAt, mainPart };
