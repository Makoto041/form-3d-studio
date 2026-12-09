// 設計モデル（version 2）の語彙。ここが「何を指定できるか」の単一の情報源で、
// 入力検証・画面のスライダー・AI 向けスキーマ・変更操作の対象パスは、すべてこの定義から作る。
//
// モデルは部品の配列。部品 1 つは次の層の組み合わせで決まる（どの層も独立に差し替えられる）。
//   form     … 器の骨格。断面（楕円〜角丸四角・ゆらぎ）× 高さ方向の輪郭曲線 × ひねり・傾き
//   surface  … 表面の模様（リブ・フルート・フィン・波・ファセット・ダイヤ）
//   features … 位相を変える加工（排水穴・仕切り・持ち手の切り欠き）
//   fit      … 他の部品に合わせて輪郭を決める関係（受け皿など）。クリアランスを保って再生成される
//
// 任意の CSG 木ではなく層の組み合わせにしているのは、(1) 各値に上下限を持たせて検証できる、
// (2) スライダーで直接いじれる、(3) AI が「どの値を変えたか」を構造化して返せる、ため。

export const MODEL_VERSION = 2;
export const MAX_PARTS = 3;
export const PROFILE_MIN_POINTS = 2;
export const PROFILE_MAX_POINTS = 6;

const num = (key, label, min, max, step, unit = '', extra = {}) => ({ key, label, min, max, step, unit, ...extra });
const choice = (key, label, options) => ({ key, label, options });

export const FORM_FIELDS = [
  num('width', '幅', 40, 250, 1, 'mm'),
  num('depth', '奥行き', 40, 250, 1, 'mm'),
  num('height', '高さ', 10, 250, 1, 'mm'),
  num('wall', '肉厚', 1.2, 6, 0.2, 'mm'),
  num('base', '底厚', 1.2, 8, 0.2, 'mm'),
  num('squareness', '角ばり（底）', 0, 1, 0.05),
  num('squarenessTop', '角ばり（口）', 0, 1, 0.05),
  num('organic', 'ゆらぎ', 0, 0.3, 0.01),
  num('seed', 'ゆらぎの型', 1, 99, 1, '', { integer: true }),
  num('twist', 'ひねり', -180, 180, 1, '°'),
  num('leanX', '傾き（左右）', -40, 40, 1, 'mm'),
  num('leanY', '傾き（前後）', -40, 40, 1, 'mm'),
  num('chamfer', '底の面取り', 0, 8, 0.5, 'mm'),
  choice('inner', '内側', [
    { id: 'follow', label: '外側に沿う' },
    { id: 'smooth', label: 'なめらか' },
  ]),
];

export const PROFILE_FIELDS = [
  num('at', '位置', 0, 1, 0.01),
  num('scale', '太さ', 0.3, 1.3, 0.01),
];

export const SURFACE_KINDS = [
  { id: 'none', label: 'なし', description: '模様なし。' },
  { id: 'ribs', label: 'リブ', description: 'なめらかな縦の畝。ひねるとスパイラルになる。' },
  { id: 'flutes', label: 'フルート', description: '稜線の立った縦溝（柱の溝彫り）。' },
  { id: 'fins', label: 'フィン', description: '間隔をあけた平たい縦リブ。建築的な印象。' },
  { id: 'waves', label: '波', description: '高さ方向に重なる水平の波。' },
  { id: 'facets', label: 'ファセット', description: '平面で面取りした多角形。' },
  { id: 'diamond', label: 'ダイヤ', description: '交差するらせん溝による菱形のキルト模様。' },
];

export const SURFACE_FADES = [
  { id: 'none', label: '全体' },
  { id: 'ends', label: '上下でなだらかに消える' },
  { id: 'top', label: '口元で消える' },
  { id: 'bottom', label: '底で消える' },
];

export const SURFACE_FIELDS = [
  choice('kind', '模様', SURFACE_KINDS),
  num('count', '数', 2, 80, 1, '', { integer: true }),
  num('depth', '深さ', 0, 8, 0.2, 'mm'),
  num('twist', '模様のひねり', -360, 360, 1, '°'),
  choice('fade', '消え方', SURFACE_FADES),
];

export const FEATURES = {
  drain: {
    label: '排水穴',
    description: '底を貫通する丸穴。1 個なら中央、複数なら中央と周囲に並べる。',
    fields: [
      num('count', '穴の数', 1, 9, 1, '', { integer: true }),
      num('diameter', '穴の直径', 3, 20, 0.5, 'mm'),
      num('spread', '穴の広がり', 0.2, 0.8, 0.05),
    ],
    defaults: { count: 5, diameter: 8, spread: 0.5 },
  },
  dividers: {
    label: '仕切り',
    description: '内側を格子状に区切る壁。列は幅方向、行は奥行き方向の区画数。',
    fields: [
      num('columns', '列', 1, 6, 1, '', { integer: true }),
      num('rows', '行', 1, 4, 1, '', { integer: true }),
      num('thickness', '仕切りの厚さ', 1.2, 4, 0.2, 'mm'),
      num('height', '仕切りの高さ', 0.3, 1, 0.05),
    ],
    defaults: { columns: 3, rows: 1, thickness: 1.6, height: 0.8 },
  },
  grips: {
    label: '持ち手',
    description: '左右の縁に入れる U 字の切り欠き。サポートなしで造形できる。',
    fields: [
      num('width', '切り欠きの幅', 15, 60, 1, 'mm'),
      num('depth', '切り欠きの深さ', 4, 30, 1, 'mm'),
    ],
    defaults: { width: 28, depth: 9 },
  },
};
export const FEATURE_KINDS = Object.keys(FEATURES);

export const FIT_FIELDS = [
  num('clearance', 'すき間', 0.3, 5, 0.1, 'mm'),
];

export const ROLES = [
  { id: 'body', label: '本体' },
  { id: 'saucer', label: '受け皿' },
];

export const DEFAULT_SURFACE = Object.freeze({ kind: 'none', count: 24, depth: 2, twist: 0, fade: 'ends' });

export const DEFAULT_FORM = Object.freeze({
  width: 160, depth: 160, height: 150, wall: 2.4, base: 3,
  squareness: 0, squarenessTop: 0, organic: 0, seed: 1,
  twist: 0, leanX: 0, leanY: 0, chamfer: 1, inner: 'follow',
});

export const DEFAULT_SAUCER_FORM = Object.freeze({ ...DEFAULT_FORM, height: 16, wall: 2, base: 2, chamfer: 0.5 });

/** 既定の部品。受け皿は本体に合わせる関係（fit）を持つ。 */
export function defaultPart(role = 'body', id = role) {
  if (role === 'saucer') {
    return {
      id, role, form: { ...DEFAULT_SAUCER_FORM }, profile: [{ at: 0, scale: 1 }, { at: 1, scale: 1.06 }],
      surface: { ...DEFAULT_SURFACE }, features: {}, fit: { to: 'body', clearance: 1.5 },
    };
  }
  return {
    id, role, form: { ...DEFAULT_FORM }, profile: [{ at: 0, scale: 0.88 }, { at: 1, scale: 1 }],
    surface: { ...DEFAULT_SURFACE }, features: {},
  };
}

/** 画面や変更操作で使う「項目の住所」。例: body.form.height / body.profile.1.scale / body.features.drain.count */
export function fieldAt(model, path) {
  const segments = String(path).split('.');
  if (segments.length < 3 || segments.length > 4) return null;
  const [partId, group, a, b] = segments;
  const part = model.parts.find((candidate) => candidate.id === partId);
  if (!part) return null;
  const find = (fields, key) => fields.find((field) => field.key === key) ?? null;
  if (group === 'form' && b === undefined) return find(FORM_FIELDS, a);
  if (group === 'surface' && b === undefined) return find(SURFACE_FIELDS, a);
  if (group === 'fit' && b === undefined && part.fit) return find(FIT_FIELDS, a);
  if (group === 'profile' && /^\d+$/.test(a ?? '') && Number(a) < part.profile.length) return find(PROFILE_FIELDS, b);
  if (group === 'features' && Object.hasOwn(FEATURES, a) && Object.hasOwn(part.features, a)) return find(FEATURES[a].fields, b);
  return null;
}

export function getAt(model, path) {
  const [partId, ...keys] = path.split('.');
  let value = model.parts.find((candidate) => candidate.id === partId);
  for (const key of keys) value = value?.[key];
  return value;
}

/** 値を 1 つ差し替えた新しいモデルを返す（元のモデルは変更しない）。 */
export function setAt(model, path, value) {
  const next = structuredClone(model);
  const [partId, ...keys] = path.split('.');
  let target = next.parts.find((candidate) => candidate.id === partId);
  for (const key of keys.slice(0, -1)) target = target?.[key];
  if (target === undefined || target === null) throw new Error(`存在しない項目です: ${path}`);
  target[keys.at(-1)] = value;
  return next;
}

export const isChoice = (field) => Array.isArray(field.options);
