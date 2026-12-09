// 画面本体。状態 (state) を 1 か所に持ち、変更のたびに必要な部分を描き直す。
// state.spec は常に検証済みの設計だけを保持する（不正な値は入口で弾く）。
//
// 画面の構成（DESIGN.md v2 と docs/design-reference.html）:
//   既定の画面 … ヘッダー / キャンバス（実メッシュに作品名・版・寸法を重ねる） / 下部ドック（最新のメモ・入力欄）。
//   詳細シート … 形・寸法・素材と色・検証・履歴。キャンバスを見たまま調整する。
//                 新しい設計モデル（version 2）の細かな項目は、ここで折りたたんで段階的に見せる。
//   制作メモ … 会話の全文。既定の画面には最新の 1 件だけを出す。
//   保存・書き出し … 保存と STL / GLB を 1 つのシートにまとめる。
//   メニュー … 元に戻す・やり直す・視点・技術表示・名前の変更・新しい作品。
//   コレクション … 保存した作品の一覧（独立した画面）。
import { api, ApiError } from './api.js';
import { createViewer } from './viewer.js';
import { deliverFile, safeFileName } from './deliver.js';
import { hydrateIcons, icon } from './icons.js';
import { readReferenceImage } from './attach.js';
import { SHAPES, SHAPE_TYPES } from '/shared/shapes/index.js';
import { COLORS, MATERIALS, NAME_MAX, defaultSpec, snap } from '/shared/spec.js';
import { DEFAULT_PRINTER } from '/shared/quality.js';
import { toGlb, toStl } from '/shared/geometry/export.js';
import { to3mf } from '/shared/geometry/threemf.js';
import { buildDesign, describeDesign, designKind, designNeedsKernel, isModel, kindLabel, reportDesign, validateDesign } from '/shared/design.js';
import { kernelReady, loadKernel } from '/shared/kernel.js';
import { respond } from '/shared/assistant.js';
import { ModelError } from '/shared/model/build.js';
import { applyChanges } from '/shared/model/edit.js';
import { ARCHETYPES, SAMPLES } from '/shared/model/samples.js';
import { FEATURES, FEATURE_KINDS, ROLES, SURFACE_FIELDS, SURFACE_KINDS, fieldAt, getAt, isChoice, setAt } from '/shared/model/schema.js';

const DRAFT_KEY = 'form-studio-draft-v2';
const PREFS_KEY = 'form-studio-prefs-v1';
const HISTORY_LIMIT = 50;
// 会話がまだ無いときに「制作メモ」の中で見せる例（常設の候補チップは置かない）。
const EXAMPLES = ['陶器のような高級感のある 6 号鉢カバー', '仕切りのあるデスク収納', '左右非対称の有機的な花瓶'];
const TABS = ['dims', 'material', 'quality', 'history'];
const SOURCE_LABEL = { ai: 'AI', manual: '手動', restore: '復元' };
const LEVEL_MARK = { ok: '✓', warn: '!', error: '×' };
const LEVEL_WORD = { ok: 'OK', warn: '注意', error: '問題' };
const EMPTY_NOTE = '言葉で伝えると、形が変わります。\n次はどんな形にしましょうか。';
// 名前を付けていない作品の見出しに使う英字の呼び名（模様のプリセット → 形の種類の順に当てはめる）。
const STYLE_TITLE = { spiral: 'Spiral', flute: 'Flute', plain: 'Plain' };
const KIND_TITLE = { planter: 'Planter', tray: 'Tray', saucer: 'Saucer', pot: 'Pot', vase: 'Vase', organizer: 'Organizer', 'pot-set': 'Pot set' };
const EXPORT_TYPES = { stl: 'model/stl', glb: 'model/gltf-binary', '3mf': 'model/3mf' };
const KERNEL_FAILED = '形を作る部品（形状カーネル）を読み込めませんでした。通信状況を確認して、ページを読み込み直してください。';
const CERTAINTY_LABEL = { seen: '画像から分かる', inferred: '推測', unknown: '画像からは分からない' };

const $ = (id) => document.getElementById(id);

/** DOM を組み立てる小さなヘルパー。文字列は必ずテキストとして入れる（innerHTML は使わない）。 */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'bg') el.style.background = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

/**
 * savedJson は最後に保存した設計（JSON 文字列）。現在の設計と違えば「未保存」。
 * startJson は、まだ保存していない作品を「始めた時点」の設計。これと同じ間だけ、失う内容が無いとみなす
 * （分からないときは null = 失う内容があるものとして扱う）。
 */
function emptyWork(startSpec = null) {
  return { id: null, versions: [], savedJson: null, startJson: startSpec ? JSON.stringify(startSpec) : null };
}

const initialSpec = defaultSpec('planter');
const state = {
  spec: initialSpec,
  // 編集中の作品。履歴のスナップショットはこのオブジェクトを参照で共有するので、
  // 保存で id や版が増えても「元に戻す」で保存前の状態（未保存扱い）へ巻き戻らない。
  work: emptyWork(initialSpec),
  pendingAi: null, // 最後の保存以降に AI が行った変更（保存時に版へ記録する）
  lastSource: 'manual',
  messages: [],
  undo: [],
  redo: [],
  mode: 'studio', // 'studio'（会話） | 'details'（詳細シート）
  tab: 'dims',
  quality: null, // { json, report }: json の設計に対する検証結果
  technical: false,
  busy: false,
  online: null,
  health: null,
  catalog: null, // 保存済み作品の [{ id, createdAt }]。作品の通し番号（OBJECT / 001）に使う。未取得なら null
  controlsType: null,
  partId: 'body', // 詳細シートで編集している部品（複数部品の作品のとき）
  openGroups: new Set(), // 詳細シートで開いている項目のまとまり
  attachment: null, // 次の指示に添える参考画像 { mediaType, data, url }。端末内で縮小済み。保存はしない
  kernel: 'loading', // 形状カーネル（WASM）の状態: 'loading' | 'ready' | 'failed'
};

const isDirty = () => JSON.stringify(state.spec) !== state.work.savedJson;
/**
 * 破棄すると失われる内容があるか。保存済みの作品は最後の保存との差、未保存の作品は始めた時点の設計との差で決める。
 * 「元に戻す」の履歴の有無では決めない（再読み込みで復元した下書きは履歴を持たないが、内容はある）。
 */
const hasUnsavedWork = () => (state.work.id ? isDirty() : JSON.stringify(state.spec) !== state.work.startJson);
const printer = () => state.health?.printer || DEFAULT_PRINTER;
const formatDate = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

// ---------------------------------------------------------------- 形の生成（表示用）

/** 形だけを表す鍵（名前・色・素材が変わっても、メッシュは作り直さない）。 */
const geometryKey = (spec) => JSON.stringify(isModel(spec) ? spec.parts : [spec.type, spec.params]);
const previews = new Map();

/**
 * 表示用のメッシュ（同じ形なら使い回す）。
 * @returns {{design: object, size: number[]} | {problem: string} | {waiting: true}}
 *   problem = 形として成立しない理由 / waiting = 形状カーネルの読み込み待ち
 */
function previewOf(spec) {
  if (designNeedsKernel(spec) && !kernelReady()) return state.kernel === 'failed' ? { problem: KERNEL_FAILED } : { waiting: true };
  const key = geometryKey(spec);
  if (previews.has(key)) return previews.get(key);
  let result;
  try {
    const design = buildDesign(spec, 'preview');
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const p of design.display.v) for (let i = 0; i < 3; i++) { if (p[i] < min[i]) min[i] = p[i]; if (p[i] > max[i]) max[i] = p[i]; }
    result = { design, size: max.map((x, i) => x - min[i]) };
  } catch (error) {
    if (!(error instanceof ModelError)) console.error(error);
    result = { problem: error instanceof ModelError ? error.message : 'この設計からは形を作れませんでした。' };
  }
  if (previews.size >= 4) previews.delete(previews.keys().next().value);
  previews.set(key, result);
  return result;
}

/**
 * 設計の候補を受け入れてよいか。値の範囲（厳格な検証）に加えて、実際に形が成立するかまで確かめる。
 * @returns {{ok: true, spec: object} | {ok: false, message: string, invalid?: boolean}}
 */
function admit(candidate) {
  const result = validateDesign(candidate);
  if (!result.ok) return { ok: false, invalid: true, message: result.errors.map((e) => e.message).join(' ') };
  const built = previewOf(result.spec);
  if (built.problem) return { ok: false, message: built.problem };
  return { ok: true, spec: result.spec };
}

/** キャンバスに出す寸法。新しい設計モデルは、実際に作ったメッシュの外寸（組み立てた姿）を出す。 */
function sizeText(spec) {
  if (!isModel(spec)) {
    const p = spec.params;
    return spec.type === 'tray' ? `W ${p.width} × D ${p.depth} × H ${p.height} mm` : `Ø ${p.diameter} × H ${p.height} mm`;
  }
  const built = previewOf(spec);
  const main = spec.parts.find((part) => !part.fit) ?? spec.parts[0];
  const [w, d, height] = (built.size ?? [main.form.width, main.form.depth, main.form.height]).map((x) => Math.round(x));
  return Math.abs(w - d) <= 1 ? `Ø ${w} × H ${height} mm` : `W ${w} × D ${d} × H ${height} mm`;
}

const presetActive = (preset, spec = state.spec) => Object.entries(preset.params).every(([key, value]) => spec.params[key] === value);

// 自動で付く名前: 形の種類名・原型の名前・下の英字の呼び名。模様の呼び名（Spiral など）は旧形式だけで自動扱いにする
// （新しい設計モデルでは「Spiral」はサンプル作品の名前で、種類名に置き換えてはいけない）。
const KIND_NAMES = [...SHAPE_TYPES.map((type) => SHAPES[type].label), ...ARCHETYPES.map((archetype) => archetype.model.name), ...Object.values(KIND_TITLE)];
const AUTO_NAMES = { shape: new Set([...KIND_NAMES, ...Object.values(STYLE_TITLE)]), model: new Set(KIND_NAMES) };
/** 自分で名前を付けていない作品か。 */
const isAutoNamed = (spec) => AUTO_NAMES[isModel(spec) ? 'model' : 'shape'].has(spec.name);

/**
 * 作品の見出し。名前を付けた作品はその名前。付けていない間は、下の行（形の種類）と重複しないよう、
 * いまの模様や形の呼び名を出す。保存・書き出しのときは、この見出しがそのまま作品名・ファイル名になる
 * （画面で見ている名前と、コレクションやファイルの名前を食い違わせない）。
 */
function displayTitle(spec) {
  if (!isAutoNamed(spec)) return spec.name;
  if (isModel(spec)) return KIND_TITLE[designKind(spec)] ?? spec.name;
  const preset = SHAPES[spec.type].presets.find((candidate) => STYLE_TITLE[candidate.id] && presetActive(candidate, spec));
  return STYLE_TITLE[preset?.id] ?? KIND_TITLE[spec.type] ?? spec.name;
}

/** 作品の通し番号（保存した順）。未保存の作品は、保存したときに付く番号。一覧が未取得なら null。 */
function objectNumber() {
  if (!state.catalog) return null;
  const mine = state.catalog.find((work) => work.id === state.work.id);
  if (!mine) return state.work.id ? null : state.catalog.length + 1;
  return 1 + state.catalog.filter((work) => work.createdAt < mine.createdAt || (work.createdAt === mine.createdAt && work.id < mine.id)).length;
}

// ---------------------------------------------------------------- 通知・確認

let toastTimer = 0;
function toast(text, kind = 'info') {
  const el = $('toast');
  // モーダルは最前面レイヤーに描かれるため、開いているときはその中へ移して隠れないようにする。
  const open = [...document.querySelectorAll('dialog[open]')].pop();
  (open || document.body).append(el);
  el.textContent = text;
  el.className = kind === 'error' ? 'toast error' : 'toast';
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'error' ? 6000 : 3500);
}

function confirmDialog(text, okLabel = 'OK') {
  const dialog = $('confirm');
  $('confirm-text').textContent = text;
  $('confirm-ok').textContent = okLabel;
  return new Promise((resolve) => {
    const finish = (value) => {
      $('confirm-ok').onclick = $('confirm-cancel').onclick = dialog.oncancel = null;
      dialog.close();
      resolve(value);
    };
    $('confirm-ok').onclick = () => finish(true);
    $('confirm-cancel').onclick = () => finish(false);
    dialog.oncancel = (e) => { e.preventDefault(); finish(false); };
    dialog.showModal();
  });
}

// ---------------------------------------------------------------- 状態の変更

const snapshot = () => ({
  spec: state.spec, work: state.work,
  pendingAi: state.pendingAi, lastSource: state.lastSource,
});

// 変更 1 回ごとの通し番号。会話内の「元に戻す」が、どの変更を指すかの照合に使う。
let revision = 0;
const topRev = (stack) => stack[stack.length - 1]?.rev;

function pushUndo() {
  state.undo.push({ ...snapshot(), rev: ++revision });
  if (state.undo.length > HISTORY_LIMIT) state.undo.shift();
  state.redo = [];
  renderMessages(); // 会話内の「元に戻す」は直前の変更にだけ出す
}

/**
 * 設計を置き換える唯一の入口。別の種類のものへ作り直す場合（fresh、または旧形式どうしで形状の種類が違う場合）は
 * 別の作品として扱い、保存済みの作品を別の形で上書きしないようにする。
 * 旧形式の作品を新しい設計モデルへ変換して編集を続ける場合は、同じ作品のまま（変換前の版は履歴に残る）。
 */
function applySpec(spec, { source = 'manual', prompt = null, reply = null, history = true, fresh = false } = {}) {
  const result = admit(spec);
  if (!result.ok) {
    toast(result.invalid ? '設計データが不正なため適用できません。' : `この形は成立しないため適用できません。${result.message}`, 'error');
    return false;
  }
  if (history) pushUndo();
  const typeChanged = !isModel(result.spec) && !isModel(state.spec) && result.spec.type !== state.spec.type;
  if ((fresh || typeChanged) && state.work.id) {
    state.work = emptyWork();
    addMessage('system', '形が変わったので、新しい作品として始めました（元の作品は保存済みのままです）。');
  }
  state.spec = result.spec;
  state.lastSource = source;
  if (source === 'ai') state.pendingAi = { prompt, reply };
  render();
  return true;
}

function restoreSnapshot(from, to) {
  const previous = from.pop();
  if (!previous) return;
  const { rev, ...rest } = previous;
  to.push({ ...snapshot(), rev });
  Object.assign(state, rest);
  render();
}
const undo = () => restoreSnapshot(state.undo, state.redo);
const redo = () => restoreSnapshot(state.redo, state.undo);

function addMessage(role, text, extra = {}) {
  state.messages.push({ role, text, ...extra });
  if (state.messages.length > 60) state.messages.splice(0, state.messages.length - 60);
  renderMessages();
  saveDraft();
}

// ---------------------------------------------------------------- 下書き（端末内の自動保存）

let draftTimer = 0;
function writeDraft() {
  clearTimeout(draftTimer);
  draftTimer = 0;
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      spec: state.spec, workId: state.work.id, savedJson: state.work.savedJson, startJson: state.work.startJson, pendingAi: state.pendingAi,
      lastSource: state.lastSource,
      messages: state.messages.filter((m) => m.role !== 'pending').slice(-40).map((m) => ({ role: m.role, text: m.text })),
    }));
  } catch { /* 保存できない環境（プライベートブラウズ等）では下書きなしで動かす */ }
}
function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(writeDraft, 300);
}

function loadDraft() {
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
    if (!draft) return false;
    const result = validateDesign(draft.spec);
    if (!result.ok) return false;
    state.spec = result.spec;
    state.work = emptyWork();
    state.work.id = typeof draft.workId === 'string' ? draft.workId : null;
    state.work.savedJson = state.work.id && typeof draft.savedJson === 'string' ? draft.savedJson : null;
    state.work.startJson = !state.work.id && typeof draft.startJson === 'string' ? draft.startJson : null;
    state.pendingAi = draft.pendingAi && typeof draft.pendingAi === 'object' ? draft.pendingAi : null;
    state.lastSource = ['ai', 'manual', 'restore'].includes(draft.lastSource) ? draft.lastSource : 'manual';
    state.messages = Array.isArray(draft.messages)
      ? draft.messages.filter((m) => m && typeof m.text === 'string' && ['user', 'assistant', 'system', 'error'].includes(m.role)).map((m) => ({ role: m.role, text: m.text }))
      : [];
    return true;
  } catch {
    return false;
  }
}

function loadPrefs() {
  try { state.technical = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}').technical === true; } catch { /* 既定のまま */ }
}
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ technical: state.technical })); } catch { /* 保存できなくても動作は続ける */ }
}

// ---------------------------------------------------------------- 描画

let viewer = null;
let qualityTimer = 0;

function render() {
  renderHeader();
  renderViewer();
  renderControls();
  renderMaterial();
  renderHistory();
  renderMessages();
  scheduleQuality();
  saveDraft();
}

function saveStateText() {
  if (!state.work.id) return '未保存';
  if (isDirty()) return '未保存の変更';
  return '保存済み';
}

function renderHeader() {
  const { spec } = state;
  // キャンバスに重ねる文字はすべて実データから作る。
  const number = objectNumber();
  const seq = state.work.id ? state.work.versions[0]?.seq : null;
  const title = displayTitle(spec);
  const color = COLORS.find((candidate) => candidate.hex === spec.color);
  $('object-mark').textContent = number ? `Object / ${String(number).padStart(3, '0')}` : 'Object';
  $('version-mark').textContent = seq ? `V.${String(seq).padStart(2, '0')}` : 'Draft';
  $('version-mark').setAttribute('aria-label', seq ? `保存した版 ${seq}` : '未保存の下書き');
  $('work-name').textContent = title;
  $('work-name').setAttribute('aria-label', `${title}。作品名を変更`);
  $('subtitle').textContent = `${kindLabel(spec)} • ${MATERIALS[spec.material].label}${color ? ` ${color.label}` : ''}`;
  $('spec-line').textContent = sizeText(spec);
  $('save-state').textContent = saveStateText();
  $('undo').disabled = !state.undo.length;
  $('redo').disabled = !state.redo.length;

  // AI の状態はドックの隅に小さな文字で出す。モックであることは常に明示する。
  const ai = $('ai-state');
  const detail = $('ai-detail');
  if (state.online === null) {
    ai.textContent = '接続中';
    detail.textContent = 'サーバーへの接続を確認しています。';
  } else if (!state.online || !state.health) {
    ai.textContent = 'オフライン';
    detail.textContent = 'サーバーに接続できません。編集と書き出しは使えます。指示は端末内の簡易解釈で処理し、保存は接続後に行えます。';
  } else {
    const { provider, budget } = state.health;
    ai.textContent = provider.billable ? '実API' : 'モック応答';
    detail.textContent = provider.billable
      ? `AI: ${provider.model}（実 API）。今月の利用は $${budget.spentUsd.toFixed(2)} / $${budget.monthlyBudgetUsd} です。`
      : 'AI: モック応答。実際の AI は呼ばず、決まった規則で指示を解釈します。';
  }
  // プレビュー版（サーバーなし）: 作品がこの端末だけに保存されることを、状態の行に出し続ける。
  if (state.online && state.health?.storage === 'device') {
    ai.textContent = '端末内モック'; // 幅 320px でも後ろの保存状態（未保存の変更 など）が切れない長さにする
    detail.textContent = state.health.notice;
  }
  ai.title = detail.textContent;
  $('ai-inline').textContent = ai.textContent;
}

// 寸法の値は数字を主役にし、単位は小さく添える（キャンバスの「Ø 208 × H 190 mm」と同じ書き方）。
function showValue(id, field, value, show = null) {
  const [text, unit] = show ? show(value) : [String(value), field.unit];
  $(`o-${id}`).replaceChildren(text, unit ? h('small', {}, unit) : '');
}

function renderViewer() {
  const built = previewOf(state.spec);
  // 形状カーネルを待つ間・読み込めなかったときは、理由をキャンバスに出す（古い形を黙って見せ続けない）。
  const note = $('stage-note');
  note.hidden = Boolean(built.design);
  note.textContent = built.waiting ? '形を準備しています…' : built.problem ?? '';
  if (!viewer?.available) return;
  $('view').classList.toggle('stale', !built.design);
  if (built.design) viewer.setMesh(built.design.display, state.spec.color);
}

/**
 * スライダー 1 本。write は「いまの設計の、この値だけを差し替えた候補」を返す。
 * 成立しない値は適用せず、直前の有効な形を表示したまま理由を示す。
 * coalesce: 形の生成が重い設計では、1 フレームに 1 回だけ作り直す（指の動きに描画が追いつくように）。
 */
function slider(id, field, label, write, { coalesce = false, show = null } = {}) {
  const input = h('input', { type: 'range', id: `p-${id}`, min: field.min, max: field.max, step: field.step });
  let editing = false;
  let frame = 0;
  const commit = () => {
    frame = 0;
    const value = snap(Number(input.value), field);
    const candidate = admit(write(state.spec, value));
    showValue(id, field, value, show);
    if (!candidate.ok) {
      $('dims-error').textContent = `${candidate.message}（この値は適用していません）`;
      $('dims-error').hidden = false;
      return;
    }
    $('dims-error').hidden = true;
    if (!editing) { pushUndo(); editing = true; } // ドラッグ 1 回を 1 つの履歴にまとめる
    state.spec = candidate.spec;
    state.lastSource = 'manual';
    renderHeader();
    renderViewer();
    renderPressed();
    scheduleQuality();
    saveDraft();
  };
  input.addEventListener('input', () => {
    if (!coalesce) { commit(); return; }
    showValue(id, field, snap(Number(input.value), field), show);
    frame ||= requestAnimationFrame(commit);
  });
  input.addEventListener('change', () => {
    if (frame) { cancelAnimationFrame(frame); commit(); }
    editing = false;
    $('dims-error').hidden = true;
    renderControls(); // 適用されなかった値はスライダーを有効な値へ戻す
  });
  return h('label', { class: 'control' }, label, h('output', { id: `o-${id}`, for: `p-${id}` }), input);
}

/** 選択肢の行（形・模様・内側など）。押された状態は renderPressed が設計から反映する。 */
function choiceRow(label, id, options, onPick) {
  const labelId = `${id}-label`;
  return h('div', { class: 'choice-row' },
    h('span', { class: 'choice-label', id: labelId }, label),
    h('div', { class: 'choices', id, role: 'group', 'aria-labelledby': labelId },
      ...options.map((option) => h('button', { type: 'button', 'data-value': option.id, onclick: () => onPick(option.id) }, option.label))));
}

const activePart = (spec = state.spec) => spec.parts.find((part) => part.id === state.partId) ?? spec.parts[0];

/** 詳細シートの作り直しが必要になる「構成」の鍵。値だけの変化では作り直さない（操作中のスライダーを保つ）。 */
function controlsSignature(spec) {
  if (!isModel(spec)) return `v1|${spec.type}`;
  const part = activePart(spec);
  return ['v2', part.id, spec.parts.map((p) => p.id).join('+'), part.profile.length, part.surface.kind === 'none', Object.keys(part.features).join('+')].join('|');
}

// 新しい設計モデルの操作部品: 値を戻すための対応表（スライダー）と、押された状態を反映する選択肢。
let modelSliders = [];
let modelChoices = [];

function renderControls() {
  const model = isModel(state.spec);
  const signature = controlsSignature(state.spec);
  if (state.controlsType !== signature) {
    state.controlsType = signature;
    $('type-row').hidden = model;
    $('controls').hidden = model;
    $('model-controls').hidden = !model;
    if (model) buildModelControls(); else buildShapeControls();
  }
  renderPressed();
  if (model) {
    for (const { id, path, field, show } of modelSliders) {
      const value = getAt(state.spec, path);
      $(`p-${id}`).value = value;
      showValue(id, field, value, show);
    }
  } else {
    for (const field of SHAPES[state.spec.type].fields) {
      $(`p-${field.key}`).value = state.spec.params[field.key];
      showValue(field.key, field, state.spec.params[field.key]);
    }
  }
}

/** 旧形式（鉢カバー・トレー・受け皿）の操作: 形の切り替え、模様のプリセット、寸法のスライダー。 */
function buildShapeControls() {
  const shape = SHAPES[state.spec.type];
  $('model-controls').replaceChildren();
  $('type-switch').replaceChildren(...SHAPE_TYPES.map((type) => h('button', {
    type: 'button', 'data-type': type, onclick: () => switchType(type),
  }, SHAPES[type].label)));
  $('preset-row').hidden = !shape.presets.length;
  $('presets').replaceChildren(...shape.presets.map((preset) => h('button', {
    type: 'button', 'data-preset': preset.id,
    onclick: () => !presetActive(preset) && applySpec({ ...state.spec, params: { ...state.spec.params, ...preset.params } }),
  }, preset.label)));
  $('controls').replaceChildren(...shape.fields.map((field) => slider(field.key, field, field.label,
    (spec, value) => ({ ...spec, params: { ...spec.params, [field.key]: value } }))));
}

/** 変更操作（shared/model/edit.js）を 1 回の編集として適用する。成立しなければ理由を出して何も変えない。 */
function editModel(changes) {
  let next;
  try { next = applyChanges(state.spec, changes).model; } catch (error) { toast(error.message, 'error'); return; }
  applySpec(next);
}

const percent = (value) => [String(Math.round(value * 100)), '%'];

/**
 * 新しい設計モデルの操作。よく触る項目（模様・幅・奥行き・高さ）だけを最初に出し、
 * 輪郭・断面・厚み・加工は折りたたんでおく（開いた状態は作り直しても保つ）。
 */
function buildModelControls() {
  const spec = state.spec;
  const part = activePart(spec);
  const base = part.id;
  modelSliders = [];
  modelChoices = [];
  $('preset-row').hidden = true;
  $('controls').replaceChildren();

  const S = (path, label = null, show = null) => {
    const field = fieldAt(spec, path);
    const id = path.replaceAll('.', '-');
    modelSliders.push({ id, path, field, show });
    return slider(id, field, label ?? field.label, (current, value) => setAt(current, path, value), { coalesce: true, show });
  };
  const C = (path, label, options = fieldAt(spec, path).options) => {
    const id = `c-${path.replaceAll('.', '-')}`;
    modelChoices.push({ id, path });
    return choiceRow(label, id, options, (value) => getAt(state.spec, path) !== value && editModel([{ op: 'set', path, value }]));
  };
  const group = (id, title, hint, ...children) => {
    const el = h('details', { class: 'group', id: `group-${id}` }, h('summary', {}, h('span', {}, title), hint && h('small', {}, hint)), ...children);
    el.open = state.openGroups.has(id);
    el.addEventListener('toggle', () => { if (el.open) state.openGroups.add(id); else state.openGroups.delete(id); });
    return el;
  };
  const sliders = (...children) => h('div', { class: 'controls' }, ...children);
  const profile = () => {
    const last = part.profile.length - 1;
    // 上（口元）から下（足元）の順に並べる。太さは幅・奥行きに対する割合。
    return part.profile.map((point, i) => S(`${base}.profile.${i}.scale`, i === last ? '口元の太さ' : i === 0 ? '足元の太さ' : `高さ ${Math.round(point.at * 100)}% の太さ`, percent)).reverse();
  };

  const nodes = [];
  if (spec.parts.length > 1) {
    nodes.push(choiceRow('部品', 'part-switch', spec.parts.map((p) => ({ id: p.id, label: ROLES.find((role) => role.id === p.role)?.label ?? p.id })), (id) => {
      if (id === state.partId) return;
      state.partId = id;
      renderControls();
    }));
  }

  if (part.fit) {
    // 合わせる部品（受け皿）: 輪郭は相手の足元から決まるので、幅・奥行き・模様は持たない。
    nodes.push(
      sliders(S(`${base}.form.height`), S(`${base}.fit.clearance`), S(`${base}.form.wall`), S(`${base}.form.base`)),
      group('profile', '縁の開き', null, sliders(...profile())),
      h('p', { class: 'fine' }, '受け皿の輪郭は、本体の足元から自動で決まります（すき間は面に垂直な距離）。'),
      h('button', { type: 'button', class: 'link', id: 'remove-part', onclick: () => { state.partId = 'body'; editModel([{ op: 'part', role: part.role, enabled: false }]); } }, '受け皿を外す'),
    );
  } else {
    const patterned = part.surface.kind !== 'none';
    const active = FEATURE_KINDS.filter((kind) => part.features[kind]).map((kind) => FEATURES[kind].label);
    const saucer = spec.parts.find((p) => p.role === 'saucer');
    if (saucer) active.push('受け皿');
    const toggle = (id, label, on, onclick) => h('button', { type: 'button', class: 'toggle', id, role: 'switch', 'aria-checked': String(on), onclick },
      h('span', {}, label), h('span', { class: 'row-state' }, on ? 'あり' : 'なし'));
    nodes.push(
      C(`${base}.surface.kind`, '模様', SURFACE_KINDS),
      sliders(S(`${base}.form.width`), S(`${base}.form.depth`), S(`${base}.form.height`)),
      group('profile', '輪郭', `${part.profile.length} 点`, sliders(...profile()),
        h('p', { class: 'fine' }, '太さは相対値です。いちばん太い位置が、上の幅・奥行きの寸法になります。')),
      patterned && group('pattern', '模様の細部', null,
        sliders(S(`${base}.surface.count`), S(`${base}.surface.depth`), S(`${base}.surface.twist`)),
        C(`${base}.surface.fade`, '消え方', SURFACE_FIELDS.find((field) => field.key === 'fade').options)),
      group('section', '断面', null, sliders(
        S(`${base}.form.squareness`, null, percent), S(`${base}.form.squarenessTop`, null, percent),
        S(`${base}.form.organic`, null, percent), S(`${base}.form.seed`),
        S(`${base}.form.twist`), S(`${base}.form.leanX`), S(`${base}.form.leanY`)),
        h('p', { class: 'fine' }, 'ひねりや傾きを加えると、占める範囲は幅・奥行きより広がることがあります（キャンバスの寸法は実測です）。')),
      group('wall', '厚みと底', null,
        sliders(S(`${base}.form.wall`), S(`${base}.form.base`), S(`${base}.form.chamfer`)),
        C(`${base}.form.inner`, '内側')),
      group('features', '加工', active.length ? active.join('・') : 'なし',
        ...FEATURE_KINDS.flatMap((kind) => {
          const on = Boolean(part.features[kind]);
          return [
            toggle(`feature-${kind}`, FEATURES[kind].label, on, () => editModel([{ op: 'feature', part: base, kind, enabled: !on }])),
            on && sliders(...FEATURES[kind].fields.map((field) => S(`${base}.features.${kind}.${field.key}`, null, field.max <= 1 ? percent : null))),
          ];
        }),
        toggle('feature-saucer', '受け皿（別部品）', Boolean(saucer), () => editModel([{ op: 'part', role: 'saucer', enabled: !saucer }])),
        h('p', { class: 'fine' }, '蓋・ねじ・文字の刻印・輪になった取っ手・側面の透かしには未対応です。')),
    );
  }
  $('model-controls').replaceChildren(...nodes.filter(Boolean));
}

/** 横に流れる選択肢の列で、選ばれている項目が隠れていたら見える位置まで列だけを送る（シート全体は動かさない）。 */
function revealPressed(row) {
  const pressed = row.querySelector('[aria-pressed="true"]');
  if (!pressed || row.scrollWidth <= row.clientWidth) return;
  const left = pressed.offsetLeft - row.offsetLeft;
  const edge = 28; // 端のぼかしに隠れない余白
  if (left < row.scrollLeft + edge) row.scrollLeft = Math.max(0, left - edge);
  else if (left + pressed.offsetWidth > row.scrollLeft + row.clientWidth - edge) row.scrollLeft = left + pressed.offsetWidth - row.clientWidth + edge;
}

function renderPressed() {
  if (isModel(state.spec)) {
    for (const { id, path } of modelChoices) {
      const value = getAt(state.spec, path);
      for (const button of $(id).children) button.setAttribute('aria-pressed', String(button.dataset.value === value));
      revealPressed($(id));
    }
    const parts = $('part-switch');
    if (parts) for (const button of parts.children) button.setAttribute('aria-pressed', String(button.dataset.value === activePart().id));
    return;
  }
  const shape = SHAPES[state.spec.type];
  for (const button of $('type-switch').children) button.setAttribute('aria-pressed', String(button.dataset.type === state.spec.type));
  for (const button of $('presets').children) {
    button.setAttribute('aria-pressed', String(presetActive(shape.presets.find((preset) => preset.id === button.dataset.preset))));
  }
}

function switchType(type) {
  if (type === state.spec.type) return;
  applySpec({ ...defaultSpec(type), material: state.spec.material, color: state.spec.color });
}

function renderMaterial() {
  $('materials').replaceChildren(...Object.entries(MATERIALS).map(([id, material]) => {
    const checked = state.spec.material === id;
    return h('button', {
      type: 'button', role: 'radio', 'aria-checked': String(checked), 'aria-label': material.label,
      onclick: () => !checked && applySpec({ ...state.spec, material: id }),
    }, h('span', {}, h('b', {}, material.label), h('small', {}, material.note)), checked && icon('check'));
  }));
  $('swatches').replaceChildren(...COLORS.map((color) => h('button', {
    type: 'button', class: 'swatch', role: 'radio', 'aria-checked': String(state.spec.color === color.hex), 'aria-label': color.label,
    onclick: () => state.spec.color !== color.hex && applySpec({ ...state.spec, color: color.hex }),
  }, h('i', { bg: color.hex }), color.label)));
}

// ---------------------------------------------------------------- 検証

/**
 * いまの設計に対する検証結果（まだ無ければ null）。書き出しと同じ高精細メッシュで調べ、設計が変わるまで使い回す。
 * 旧形式はその場で計算する。新しい設計モデルは肉厚やすき間の実測に時間がかかるので、別スレッド（Worker）に任せ、
 * 結果が届いたら描き直す（スライダーや回転を止めない）。
 */
function currentReport() {
  const json = JSON.stringify(state.spec);
  if (state.quality?.json === json) return state.quality.report;
  if (isModel(state.spec)) { requestReport(state.spec, json); return null; }
  state.quality = { json, report: reportDesign(state.spec, printer()) };
  return state.quality.report;
}

let reportWorker = null;
let reportWorkerBroken = false;
let reportPending = null; // 計算を頼んである内容（設計とプリンター設定の組）
/** 検証の依頼を区別する鍵。設計が同じでも、プリンター設定（造形範囲・ノズル）が変われば結果は変わる。 */
const reportKey = (json) => `${JSON.stringify(printer())}\n${json}`;

/** 検証用の形を作れなかったときの結果。書き出しはできない。 */
const failedReport = (message) => ({
  level: 'error', exportable: false, metrics: null, estimates: [], unverified: [],
  checks: [{ id: 'build', level: 'error', basis: 'measured', label: '形の生成', detail: message }],
  disclaimer: '検証を完了できなかったため、書き出しを止めています。',
});

function finishReport(json, report, key) {
  if (reportPending === key) reportPending = null;
  // 待つ間に設計かプリンター設定が変わった: いまの内容で取り直す（古い設定での結果を表示しない）
  if (JSON.stringify(state.spec) !== json || key !== reportKey(json)) { scheduleQuality(); return; }
  state.quality = { json, report };
  renderQuality();
}

function measureHere(spec) {
  try {
    return reportDesign(spec, printer(), buildDesign(spec, 'export', { measure: true }));
  } catch (error) {
    if (!(error instanceof ModelError)) console.error(error);
    return failedReport(error instanceof ModelError ? error.message : '検証用の形を作れませんでした。');
  }
}

function requestReport(spec, json) {
  const key = reportKey(json);
  if (reportPending === key) return;
  if (!reportWorkerBroken && typeof Worker === 'function') {
    try {
      if (!reportWorker) {
        reportWorker = new Worker('/js/quality-worker.js', { type: 'module' });
        reportWorker.onmessage = ({ data }) => finishReport(data.json, data.report ?? failedReport(data.error), data.key);
        reportWorker.onerror = () => {
          // モジュール形式の Worker を使えない環境では、この画面のスレッドで計算する。
          reportWorkerBroken = true;
          reportWorker = null;
          reportPending = null;
          scheduleQuality();
        };
      }
      reportPending = key;
      reportWorker.postMessage({ json, key, spec, printer: printer() });
      return;
    } catch {
      reportWorkerBroken = true;
    }
  }
  if (state.kernel !== 'ready') return; // 形状カーネルの準備ができたら、描き直しのときにもう一度呼ばれる
  reportPending = key;
  setTimeout(() => finishReport(json, measureHere(spec), key), 0);
}

function scheduleQuality() {
  clearTimeout(qualityTimer);
  // 高精細メッシュの検査はやや重いので、操作が落ち着いてから実行する。
  qualityTimer = setTimeout(renderQuality, 350);
}

function issueSummary(report) {
  const issues = report.checks.filter((c) => c.level !== 'ok');
  return { issues, text: issues.length ? `${LEVEL_WORD[report.level]} ${issues.length} 件` : '' };
}

function renderQuality() {
  clearTimeout(qualityTimer);
  const report = currentReport();
  if (!report) {
    // 実測の結果を待つ間。寸法の横の注意表示は前の結果のまま残し、届いたら置き換える。
    $('quality').replaceChildren(h('p', { class: 'fine', id: 'quality-pending', role: 'status' }, state.kernel === 'failed' ? KERNEL_FAILED : '検証しています…（肉厚やすき間を実測中）'));
    if ($('output').open) renderOutput();
    return;
  }
  const { issues, text } = issueSummary(report);

  // 既定の画面には、注意や問題があるときだけ寸法の横に出す（重大な結果を詳細の奥に埋もれさせない）。
  const note = $('quality-note');
  note.hidden = !issues.length;
  note.textContent = text;
  note.setAttribute('aria-label', `検証: ${text}。内容を確認`);
  $('tab-quality').textContent = issues.length ? `検証（${issues.length}）` : '検証';

  const title = { ok: '基本検証 OK', warn: '基本検証 OK（注意あり）', error: '問題があります' }[report.level];
  const m = report.metrics;
  const metric = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value));
  const mark = (level) => h('span', { class: `mark ${level}`, 'aria-label': LEVEL_WORD[level], role: 'img' }, LEVEL_MARK[level]);
  // 根拠の種類: 実測 = 書き出すメッシュそのものを測った値 / 推定 = 仮定を置いて計算した値。
  const basis = (check) => check.basis && h('small', { class: 'basis' }, check.basis === 'measured' ? '実測' : '推定');
  const estimated = Boolean(report.estimates?.length);
  $('quality').replaceChildren(
    h('div', { class: 'verdict', id: 'verdict', 'data-level': report.level },
      mark(report.level),
      h('div', {}, h('b', {}, title), h('p', { class: 'fine' }, report.disclaimer))),
    m && h('dl', { class: 'metrics' },
      metric(estimated ? '外寸（実測）' : '外寸', `${m.dimensions.join(' × ')} mm`),
      m.minWall != null && metric('最小肉厚（実測・標本）', `${m.minWall} mm`),
      metric(estimated ? '重さの上限（推定）' : `重さの目安（${MATERIALS[state.spec.material].label}・壁を 100% 充填）`, `約 ${m.weightG} g`),
      metric(estimated ? '材料体積（実測）' : '材料体積', `${m.volumeCm3} cm³`),
      metric('三角形数（書き出し時）', m.triangles.toLocaleString('ja-JP'))),
    ...(report.estimates ?? []).map((line) => h('p', { class: 'fine estimate' }, line)),
    h('h3', {}, '検査した項目'),
    h('ul', { class: 'checks' }, ...report.checks.map((c) => h('li', { 'data-level': c.level, 'data-check': c.id },
      mark(c.level),
      h('div', {}, h('b', {}, c.label, basis(c)), h('span', {}, c.detail))))),
    report.unverified.length ? h('h3', {}, '検査していない項目') : null,
    report.unverified.length ? h('ul', { class: 'unverified' }, ...report.unverified.map((item) => h('li', {}, item))) : null,
  );
  if ($('output').open) renderOutput();
}

// ---------------------------------------------------------------- 履歴

function renderHistory() {
  const root = $('history');
  if (!state.work.id) {
    root.replaceChildren(h('p', { class: 'fine' }, 'まだ保存されていません。「保存・書き出し」から保存すると、ここに版の履歴が残ります。'));
    return;
  }
  const currentJson = JSON.stringify(state.spec);
  root.replaceChildren(
    h('p', { class: 'fine' }, `保存した版は ${state.work.versions.length} 件です。過去の版へ戻しても、履歴は消えません。`),
    ...state.work.versions.map((version) => {
      const same = JSON.stringify(version.spec) === currentJson;
      // 今の形式で読めない版（形式を変えたあとの古い版）は、例外にせず読めない旨だけを出す。戻す・書き出しは出さない。
      let summary = null;
      try { summary = describeDesign(version.spec); } catch { summary = null; }
      if (summary === null) {
        return h('article', { class: 'version' },
          h('header', {}, h('b', {}, `v${version.seq}`),
            h('span', {}, [SOURCE_LABEL[version.source], formatDate(version.createdAt)].filter(Boolean).join(' · '))),
          h('p', { class: 'fine' }, 'この版は今の形式では読めません'));
      }
      return h('article', { class: same ? 'version current' : 'version' },
        h('header', {}, h('b', {}, `v${version.seq}`),
          h('span', {}, [SOURCE_LABEL[version.source], formatDate(version.createdAt), same && '表示中'].filter(Boolean).join(' · '))),
        h('p', {}, version.prompt ? `「${version.prompt}」→ ` : '', summary),
        h('div', { class: 'version-actions' },
          !same && h('button', { type: 'button', class: 'link', onclick: () => restoreVersion(version) }, 'この版に戻す'),
          h('a', { class: 'link', href: api.modelUrl(state.work.id, version.id, 'stl'), download: '', 'aria-label': `v${version.seq} の STL` }, 'STL'),
          h('a', { class: 'link', href: api.modelUrl(state.work.id, version.id, 'glb'), download: '', 'aria-label': `v${version.seq} の GLB` }, 'GLB'),
          h('a', { class: 'link', href: api.modelUrl(state.work.id, version.id, '3mf'), download: '', 'aria-label': `v${version.seq} の 3MF` }, '3MF')));
    }),
  );
}

function restoreVersion(version) {
  // 名前は現在のものを保ち、形と素材・色だけを戻す。
  if (applySpec({ ...version.spec, name: state.spec.name }, { source: 'restore' })) {
    toast(`v${version.seq} の形に戻しました。保存すると新しい版として残ります。`);
  }
}

// ---------------------------------------------------------------- 会話

function renderMessages() {
  renderNote();
  const root = $('messages');
  if (!state.messages.length) {
    // 最初だけ、何を言えばよいかの例を見せる。会話が始まれば消える。
    root.replaceChildren(h('div', { class: 'empty' },
      h('p', {}, 'まだメモはありません。たとえば、こんな指示から。'),
      ...EXAMPLES.map((text) => h('button', { type: 'button', class: 'link', onclick: () => { $('notes').close(); sendPrompt(text); } }, text))));
    return;
  }
  root.replaceChildren(...state.messages.map((message) => h('div', { class: `msg ${message.role}` },
    message.role === 'error' && h('span', { class: 'msg-label' }, 'エラー'),
    message.thumb && h('img', { class: 'msg-thumb', src: message.thumb, alt: '添付した参考画像' }),
    message.text,
    message.retry && h('button', { type: 'button', class: 'link', onclick: () => sendPrompt(message.retry) }, 'もう一度試す'))));
  if ($('notes').open) $('notes').scrollTop = $('notes').scrollHeight;
}

/**
 * ドックに出す最新のメモ（自分の発言を除いた最後の 1 件）と、それに対する操作 1 つ。
 * 操作は必要なときだけ出す: 失敗 → もう一度試す / 直前の AI の変更 → 元に戻す・やり直す。
 */
function renderNote() {
  const note = $('note');
  const latest = state.messages.findLast((message) => message.role !== 'user');
  let action = null;
  if (!latest) {
    note.className = 'note-text';
    note.textContent = EMPTY_NOTE;
  } else {
    note.className = `note-text ${latest.role}`;
    // 2 行に収めるため、改行（補足の行）は空白でつなぐ。行ごとの全文は「制作メモ」で読める。
    note.replaceChildren(...[latest.role === 'error' && h('b', {}, 'エラー'), latest.text.replace(/\s*\n+\s*/g, ' ')].filter(Boolean));
    const marked = latest === state.messages.at(-1) && latest.rev !== undefined;
    if (latest.retry) action = ['もう一度試す', () => sendPrompt(latest.retry)];
    else if (marked && topRev(state.undo) === latest.rev) action = ['元に戻す', undo];
    else if (marked && topRev(state.redo) === latest.rev) action = ['やり直す', redo];
  }
  const button = $('note-action');
  button.hidden = !action;
  button.textContent = action?.[0] ?? '';
  button.onclick = action?.[1] ?? null;
}

function openNotes() {
  const dialog = $('notes');
  dialog.showModal();
  dialog.scrollTop = dialog.scrollHeight; // 最新のメモが見える位置から始める
}

// ---------------------------------------------------------------- 詳細シート

let detailsOpener = null;

function setTab(tab, { focus = false } = {}) {
  state.tab = tab;
  for (const button of document.querySelectorAll('.section-tabs [role=tab]')) {
    const selected = button.dataset.tab === tab;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    $(`panel-${button.dataset.tab}`).hidden = !selected;
    if (selected && focus) button.focus();
  }
  document.querySelector('.details-body').scrollTop = 0;
  if (tab === 'quality') renderQuality();
}

function openDetails(tab = state.tab) {
  if (state.mode !== 'details') detailsOpener = document.activeElement;
  state.mode = 'details';
  $('app').dataset.mode = 'details';
  $('details').hidden = false;
  $('studio').inert = true; // 覆われている会話側へフォーカスや読み上げが入らないようにする
  $('open-details').setAttribute('aria-expanded', 'true');
  setTab(tab);
  $('details-title').focus({ preventScroll: true });
}

function closeDetails() {
  if (state.mode !== 'details') return;
  state.mode = 'studio';
  $('app').dataset.mode = 'studio';
  $('details').hidden = true;
  $('studio').inert = false;
  $('open-details').setAttribute('aria-expanded', 'false');
  renderMessages();
  (detailsOpener?.isConnected ? detailsOpener : $('open-details')).focus({ preventScroll: true });
  detailsOpener = null;
}

// ---------------------------------------------------------------- サーバー連携

/** API が成功したときに呼ぶ。オフライン表示だった場合は、サーバー情報を取り直す。 */
function reachable() {
  if (!state.online || !state.health) checkHealth();
}

async function checkHealth() {
  try {
    state.health = await api.health();
    state.online = true;
    viewer?.setPlate?.(state.health.printer.build);
    if (state.health.storageWarning) toast(state.health.storageWarning, 'error'); // プレビュー版で保存領域が使えないとき
    state.quality = null; // 造形範囲が変わり得るので検証をやり直す
    scheduleQuality();
  } catch {
    state.online = false;
  }
  renderHeader();
  return state.online;
}

function syncSend() {
  $('send').disabled = state.busy || !$('prompt').value.trim();
}

/** 参考画像の添付状態を、入力欄のボタンに反映する（添付中は縮小画像を見せ、もう一度押すと外す）。 */
function renderAttachment() {
  const button = $('attach');
  const attached = Boolean(state.attachment);
  button.classList.toggle('attached', attached);
  button.setAttribute('aria-label', attached ? '参考画像を外す' : '参考画像を添付');
  button.replaceChildren(attached ? h('img', { src: state.attachment.url, alt: '' }) : icon('image'));
}

function clearAttachment({ keepUrl = false } = {}) {
  if (state.attachment && !keepUrl) URL.revokeObjectURL(state.attachment.url);
  state.attachment = null;
  $('attach-input').value = '';
  renderAttachment();
}

async function attachFile(file) {
  if (!file) return;
  try {
    const image = await readReferenceImage(file);
    clearAttachment();
    state.attachment = image;
    renderAttachment();
    const vision = state.health?.provider.vision === true;
    toast(vision ? '参考画像を添えました。指示と一緒に送ります。' : '参考画像を添えました。\nいまはモック応答のため、画像は解析されません（文章の指示だけを反映します）。');
  } catch (error) {
    toast(error.message || 'この画像は読み込めませんでした。', 'error');
  }
}

async function sendPrompt(text) {
  const prompt = text.trim();
  if (!prompt || state.busy) return;
  state.busy = true;
  syncSend();
  state.messages = state.messages.filter((m) => m.retry !== prompt);
  const attachment = state.attachment;
  addMessage('user', prompt, attachment ? { thumb: attachment.url } : {});
  // 返答は「送信した時点の作品と設計」に対するもの。待つ間に作品を開き直したり設計を変えたりした場合は適用しない。
  const basis = { work: state.work, spec: state.spec };
  state.messages.push({ role: 'pending', text: '考えています…' });
  renderMessages();

  let result = null;
  let failure = null;
  try {
    result = await api.generate(prompt, basis.spec, attachment ? { mediaType: attachment.mediaType, data: attachment.data } : null);
    reachable();
  } catch (error) {
    if (error instanceof ApiError && error.code === 'offline') {
      // サーバーに届かないときは、端末内の同じ決定論的ルールで処理して作業を止めない。
      state.online = false;
      try {
        const local = respond(prompt, basis.spec);
        const notes = ['（サーバーに接続できないため、端末内の簡易解釈で処理しました）', attachment && '参考画像は送信していません。'].filter(Boolean);
        result = { ...local, created: local.changed && local.plan ? local.plan.start !== 'current' : false, reply: `${local.reply}\n${notes.join('')}` };
      } catch {
        failure = state.kernel === 'ready' ? '端末内での解釈に失敗しました。' : 'サーバーに接続できず、端末内の処理に必要な部品もまだ読み込めていません。接続を確認して、もう一度試してください。';
      }
    } else {
      failure = error instanceof ApiError ? error.message : '生成に失敗しました。';
    }
  }
  state.messages = state.messages.filter((m) => m.role !== 'pending');
  state.busy = false;
  syncSend();

  if (failure) {
    addMessage('error', failure, { retry: prompt }); // 添付は残す（もう一度試すときに一緒に送る）
    return;
  }
  // 送った画像は 1 回かぎり。会話の縮小画像は残すので、URL は解放しない。
  if (attachment && state.attachment === attachment) clearAttachment({ keepUrl: true });
  if (result.budget && state.health) state.health.budget = result.budget;
  if (state.work !== basis.work || state.spec !== basis.spec) {
    // 別の作品や、編集後の設計へ古い返答を重ねない（別の作品の版として保存されるのを防ぐ）。
    addMessage('system', '返答を待つ間に作品または設計が変わったため、この返答は適用していません。', { retry: prompt });
    renderHeader();
    return;
  }
  // 実際の AI が画像から読み取った特徴は、確度（分かる・推測・分からない）を付けて見せる。
  const seen = (result.image?.observations ?? []).map((o) => `・${o.feature}: ${o.value}（${CERTAINTY_LABEL[o.certainty] ?? o.certainty}）`);
  const reply = seen.length ? `${result.reply}\n画像から読み取った特徴:\n${seen.join('\n')}` : result.reply;
  const applied = result.changed && applySpec(result.spec, { source: 'ai', prompt, reply: result.reply.slice(0, 2000), fresh: result.created === true });
  if (applied && result.created) state.partId = 'body';
  addMessage('assistant', reply, applied ? { rev: revision } : {});
  renderHeader();
}

// ---------------------------------------------------------------- 保存・書き出し

// 保存した直後の知らせ。検証の結果が後から届いてシートを描き直しても、同じ版を開いている間は消さない。
let savedNotice = null; // { key: '作品 id:版', text }

function renderOutput(message = null) {
  const dirty = !state.work.id || isDirty();
  const notice = !dirty && savedNotice?.key === `${state.work.id}:${state.work.versions[0]?.seq}` ? savedNotice.text : null;
  $('output-status').textContent = message || notice
    || (!state.work.id ? 'まだ保存していません。保存すると版の履歴が残ります。'
      : dirty ? `v${state.work.versions[0]?.seq ?? ''} の保存後に変更があります。`
        : `v${state.work.versions[0]?.seq ?? ''} として保存済みです。`);
  // 塗りのボタンは「いま必要な操作」のときだけ出す。保存済みなら書き出しの 2 行だけが残る。
  $('save').hidden = !dirty;
  const report = currentReport();
  // 検証の結果が出るまでは書き出せない（検証していない形を出さない）。結果が届くと renderQuality から描き直される。
  for (const kind of Object.keys(EXPORT_TYPES)) $(`export-${kind}`).disabled = !report?.exportable;
  $('export-stl-note').textContent = isModel(state.spec) && state.spec.parts.length > 1 ? '印刷用。部品を並べた 1 ファイル（色なし）' : '印刷用。色は含みません';
  $('output-quality').textContent = !report ? (state.kernel === 'failed' ? KERNEL_FAILED : '検証しています…')
    : !report.exportable ? '問題が見つかったため、書き出せません。'
      : report.level === 'ok' ? '基本検証 OK。' : `基本検証 OK（${issueSummary(report).text}）。`;
}

function openOutput() {
  savedNotice = null; // 開き直したときは、いまの状態だけを示す
  renderOutput();
  $('output').showModal();
}

async function save() {
  if (state.work.id && !isDirty()) { renderOutput(); return; }
  const button = $('save');
  button.disabled = true;
  try {
    // 名前を付けていない作品は、いま見出しに出ている呼び名で保存する（履歴には積まない）。
    const spec = isAutoNamed(state.spec) ? { ...state.spec, name: displayTitle(state.spec) } : state.spec;
    const version = { spec, source: state.pendingAi ? 'ai' : state.lastSource, prompt: state.pendingAi?.prompt ?? null, reply: state.pendingAi?.reply ?? null };
    const { work } = state.work.id ? await api.addVersion(state.work.id, version) : await api.createWork(version);
    state.spec = spec;
    Object.assign(state.work, { id: work.id, versions: work.versions, savedJson: JSON.stringify(spec) });
    if (state.catalog && !state.catalog.some((entry) => entry.id === work.id)) state.catalog.push({ id: work.id, createdAt: work.createdAt });
    state.pendingAi = null;
    state.lastSource = 'manual';
    reachable();
    render();
    savedNotice = { key: `${work.id}:${work.versions[0].seq}`, text: `「${work.name}」を v${work.versions[0].seq} として保存しました。` };
    renderOutput();
    $('close-output').focus({ preventScroll: true }); // 保存ボタンが消えるので、フォーカスをシート内に残す
  } catch (error) {
    if (error instanceof ApiError && error.code === 'not_found') {
      // サーバー側で作品が消えている場合は、新規作品として保存し直せるようにする。
      Object.assign(state.work, emptyWork()); // 履歴のスナップショットにも「作品が消えた」ことを反映する
      render();
      renderOutput();
      toast('保存先の作品が見つかりません。もう一度「保存」を押すと新しい作品として保存します。', 'error');
    } else if (error instanceof ApiError && error.code === 'offline') {
      state.online = false;
      renderHeader();
      toast('サーバーに接続できないため保存できません。\n編集内容はこの端末に下書きとして残っています。接続後にもう一度保存してください。', 'error');
    } else {
      toast(error.message || '保存に失敗しました。', 'error');
    }
  } finally {
    button.disabled = false;
  }
}

async function exportModel(kind) {
  const button = $(`export-${kind}`);
  button.disabled = true;
  try {
    await new Promise((resolve) => setTimeout(resolve, 0)); // ボタンの無効化を先に描画させる
    // 書き出すのは、押した時点で表示している検証済みの設計（state.spec）そのもの。
    const spec = state.spec;
    let design;
    let report;
    try {
      // 出力するメッシュそのものを、この場で作って検証する（表示用の形や、前に計算した結果を流用しない）。
      design = buildDesign(spec, 'export', { measure: isModel(spec) });
      report = reportDesign(spec, printer(), design);
    } catch (error) {
      if (!(error instanceof ModelError)) console.error(error);
      toast(error instanceof ModelError ? `この形は書き出せません。${error.message}` : kernelReady() ? '書き出し用の形を作れませんでした。'
        : state.kernel === 'failed' ? KERNEL_FAILED : '形を作る部品の読み込みが終わっていません。少し待ってから、もう一度試してください。', 'error');
      return;
    }
    state.quality = { json: JSON.stringify(spec), report };
    if (!report.exportable) {
      $('output').close();
      openDetails('quality');
      toast('問題が見つかったため、書き出しを中止しました。検証の内容を確認してください。', 'error');
      return;
    }
    const title = displayTitle(spec);
    // STL と 3MF は造形用（部品を並べた姿勢）、GLB は表示用（組み立てた姿勢）。3MF は部品ごとに別の物体として書く。
    const data = kind === 'stl' ? toStl(design.plate)
      : kind === 'glb' ? toGlb(design.display, { color: spec.color, name: title })
        : await to3mf(design.parts.map((part) => ({ name: part.label, mesh: part.mesh })), { title });
    const filename = safeFileName(title, kind);
    const outcome = await deliverFile(filename, data, EXPORT_TYPES[kind]);
    if (outcome === 'cancelled') return;
    $('output').close();
    const caution = report.level === 'warn' ? '検証に注意項目があります。' : '';
    toast(`${filename} を書き出しました（${report.metrics.triangles.toLocaleString('ja-JP')} 面）。${caution}\n印刷前に Bambu Studio で確認してください。`);
  } catch (error) {
    console.error(error);
    toast('書き出しに失敗しました。', 'error');
  } finally {
    if ($('output').open) renderOutput(); else button.disabled = false;
  }
}

// ---------------------------------------------------------------- コレクション

async function confirmDiscard() {
  if (!hasUnsavedWork()) return true;
  return confirmDialog('保存していない変更があります。破棄して続けますか？', '破棄する');
}

/** サンプル作品の一覧。設計データから毎回作るので、通信がなくても開ける（保存するまではコレクションに入らない）。 */
function renderSamples() {
  $('sample-list').replaceChildren(...SAMPLES.map((sample) => h('div', { class: 'sample' },
    h('button', { type: 'button', class: 'open', 'data-sample': sample.id, onclick: () => openSample(sample) },
      h('span', { class: 'label' }, ''),
      h('span', {}, h('b', { class: 'work-title' }, sample.title), h('small', {}, sample.summary)),
      h('i', { bg: sample.model.color })))));
}

async function openSample(sample) {
  if (!(await confirmDiscard())) return;
  const spec = structuredClone(sample.model);
  Object.assign(state, {
    spec, work: emptyWork(spec), pendingAi: null, lastSource: 'manual', undo: [], redo: [], partId: 'body',
    messages: [{ role: 'system', text: `サンプル「${sample.title}」を開きました。${sample.summary}` }],
  });
  $('collection').close();
  closeDetails();
  render();
}

async function openCollection() {
  const dialog = $('collection');
  renderSamples();
  $('collection-count').textContent = '';
  $('work-list').replaceChildren(h('p', {}, '読み込み中…'));
  if (!dialog.open) dialog.showModal();
  try {
    const { works } = await api.listWorks();
    reachable();
    state.catalog = works.map(({ id, createdAt }) => ({ id, createdAt }));
    // 通し番号は保存した順（メイン画面の OBJECT / 001 と同じ番号）。並びはサーバーが返す更新順のまま。
    const order = [...works].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1)).map((work) => work.id);
    $('collection-count').textContent = works.length ? `${works.length} 点` : '';
    $('work-list').replaceChildren(...(works.length ? works.map((work) => h('div', { class: work.id === state.work.id ? 'work current' : 'work' },
      h('button', { type: 'button', class: 'open', onclick: () => openWork(work.id) },
        h('span', { class: 'label' }, String(order.indexOf(work.id) + 1).padStart(3, '0')),
        h('span', {},
          h('b', { class: 'work-title' }, work.name),
          h('small', {}, [work.kind ?? SHAPES[work.type]?.label ?? work.type, `${work.versionCount} 版`, formatDate(work.updatedAt), work.id === state.work.id && '編集中'].filter(Boolean).join(' · '))),
        h('i', { bg: work.color })),
      h('button', { type: 'button', class: 'icon-button delete', 'aria-label': `${work.name} を削除`, onclick: () => deleteWork(work) }, icon('trash')),
    )) : [h('p', {}, '保存した作品はまだありません。')]));
  } catch (error) {
    const offline = error instanceof ApiError && error.code === 'offline';
    if (offline) state.online = false;
    $('work-list').replaceChildren(h('p', { role: 'alert' }, offline ? 'サーバーに接続できないため、コレクションを表示できません。' : error.message));
  }
  renderHeader();
}

async function openWork(id) {
  if (!(await confirmDiscard())) return;
  try {
    const { work } = await api.getWork(id);
    const latest = work.versions[0];
    const result = validateDesign(latest.spec);
    if (!result.ok) throw new ApiError('invalid_spec', '保存データが不正なため開けません。');
    Object.assign(state, {
      spec: result.spec, work: { id: work.id, versions: work.versions, savedJson: JSON.stringify(result.spec) },
      pendingAi: null, lastSource: 'manual', undo: [], redo: [], partId: 'body',
      messages: [{ role: 'system', text: `「${work.name}」(v${latest.seq}) を開きました。` }],
    });
    $('collection').close();
    closeDetails();
    render();
  } catch (error) {
    toast(error.message || '作品を開けませんでした。', 'error');
  }
}

async function deleteWork(work) {
  if (!(await confirmDialog(`「${work.name}」を削除しますか？\n保存した版（${work.versionCount} 件）もすべて消えます。この操作は取り消せません。`, '削除する'))) return;
  try {
    await api.deleteWork(work.id);
    if (work.id === state.work.id) {
      Object.assign(state.work, emptyWork()); // 履歴のスナップショットにも「作品が消えた」ことを反映する
      render();
    }
    await openCollection();
  } catch (error) {
    toast(error.message || '削除に失敗しました。', 'error');
  }
}

async function newWork() {
  if (!(await confirmDiscard())) return;
  const spec = { ...defaultSpec(isModel(state.spec) ? 'planter' : state.spec.type), material: state.spec.material, color: state.spec.color };
  Object.assign(state, {
    spec, work: emptyWork(spec), pendingAi: null, lastSource: 'manual', undo: [], redo: [], partId: 'body',
    messages: [],
  });
  if ($('collection').open) $('collection').close();
  closeDetails();
  render();
}

/** 作品の通し番号のために、保存済み作品の一覧を読み込む。失敗しても番号を出さないだけで、ほかは動く。 */
async function loadCatalog() {
  try {
    const { works } = await api.listWorks();
    state.catalog = works.map(({ id, createdAt }) => ({ id, createdAt }));
  } catch {
    state.catalog = null;
  }
  renderHeader();
}

/** 下書きが指す作品の版一覧を読み込む。作品が消えていたら未保存の新規作品として扱う。 */
async function reconnectWork() {
  if (!state.work.id) return;
  try {
    const { work } = await api.getWork(state.work.id);
    state.work.versions = work.versions;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'not_found') {
      Object.assign(state.work, emptyWork()); // 履歴のスナップショットにも「作品が消えた」ことを反映する
    }
  }
  render();
}

// ---------------------------------------------------------------- 起動

function openRename() {
  $('rename-input').value = displayTitle(state.spec);
  $('rename').showModal();
  $('rename-input').select();
}

function setTechnical(on) {
  state.technical = on;
  viewer?.setTechnical(on);
  const button = $('toggle-technical');
  button.setAttribute('aria-pressed', String(on));
  $('technical-state').textContent = on ? 'オン' : 'オフ';
}

function bind() {
  hydrateIcons();

  // 詳細シート
  $('open-details').addEventListener('click', () => openDetails());
  $('close-details').addEventListener('click', closeDetails);
  $('quality-note').addEventListener('click', () => openDetails('quality'));
  $('details').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); closeDetails(); } });
  for (const button of document.querySelectorAll('.section-tabs [role=tab]')) {
    button.addEventListener('click', () => setTab(button.dataset.tab));
    button.addEventListener('keydown', (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      setTab(TABS[(TABS.indexOf(state.tab) + step + TABS.length) % TABS.length], { focus: true });
    });
  }

  // 制作メモ
  $('open-notes').addEventListener('click', openNotes);
  $('close-notes').addEventListener('click', () => $('notes').close());

  // 保存・書き出し
  $('open-output').addEventListener('click', openOutput);
  $('close-output').addEventListener('click', () => $('output').close());
  $('save').addEventListener('click', save);
  $('export-stl').addEventListener('click', () => exportModel('stl'));
  $('export-glb').addEventListener('click', () => exportModel('glb'));
  $('export-3mf').addEventListener('click', () => exportModel('3mf'));
  $('output-quality-open').addEventListener('click', () => { $('output').close(); openDetails('quality'); });

  // メニュー: 選んだら閉じてから実行する
  const menu = $('menu');
  const fromMenu = (id, action) => $(id).addEventListener('click', () => { menu.close(); action(); });
  $('open-menu').addEventListener('click', () => menu.showModal());
  fromMenu('undo', undo);
  fromMenu('redo', redo);
  fromMenu('menu-reset-view', () => viewer?.resetView());
  fromMenu('toggle-technical', () => { setTechnical(!state.technical); savePrefs(); });
  fromMenu('menu-rename', openRename);
  fromMenu('menu-new', newWork);
  $('reset-view').addEventListener('click', () => viewer?.resetView());

  // シートは外側（背景）を押しても閉じられる
  for (const dialog of document.querySelectorAll('dialog.sheet')) {
    dialog.addEventListener('click', (e) => {
      if (e.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dialog.close();
    });
  }

  // コレクション
  $('open-collection').addEventListener('click', openCollection);
  $('close-collection').addEventListener('click', () => $('collection').close());
  $('new-work').addEventListener('click', newWork);

  // 入力欄
  const prompt = $('prompt');
  const submit = () => {
    const text = prompt.value;
    if (!text.trim() || state.busy) return;
    prompt.value = '';
    prompt.style.height = '';
    sendPrompt(text);
  };
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  prompt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } // 変換確定の Enter では送らない
  });
  prompt.addEventListener('input', () => {
    prompt.style.height = '';
    prompt.style.height = `${Math.min(prompt.scrollHeight, 120)}px`;
    syncSend();
  });

  // 参考画像: 押すと写真を選ぶ。添付中にもう一度押すと外す。
  $('attach').addEventListener('click', () => {
    if (state.attachment) { clearAttachment(); toast('参考画像を外しました。'); } else $('attach-input').click();
  });
  $('attach-input').addEventListener('change', (e) => attachFile(e.target.files?.[0]));
  renderAttachment();

  // 作品名の変更
  $('work-name').addEventListener('click', openRename);
  $('rename-cancel').addEventListener('click', () => $('rename').close());
  $('rename-form').addEventListener('submit', (e) => {
    e.preventDefault();
    // 文字数で切るとき、絵文字など 2 単位で 1 文字になる字を半分に割らない。
    const name = $('rename-input').value.trim().slice(0, NAME_MAX).replace(/[\uD800-\uDBFF]$/, '');
    if (name && name !== state.spec.name) applySpec({ ...state.spec, name });
    $('rename').close();
  });

  // アプリを閉じる・切り替える瞬間に、待機中の下書きを確実に書き出す。
  const flush = () => { if (draftTimer) writeDraft(); };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  window.addEventListener('online', checkHealth);
  window.addEventListener('offline', () => { if (state.health?.storage === 'device') return; state.online = false; renderHeader(); }); // プレビュー版は通信を使わない
  window.addEventListener('form-notice', (event) => toast(event.detail.text, event.detail.kind));

  // ソフトウェアキーボードが出ている間は、見えている高さに画面を合わせる。
  // キャンバスを縮めて最新のメモと入力欄を残し、設計（state）には触れない。
  if (window.visualViewport) {
    const fit = () => {
      const app = $('app');
      const keyboard = window.innerHeight - visualViewport.height > 120;
      app.classList.toggle('keyboard', keyboard);
      app.classList.toggle('tight', keyboard && visualViewport.height < 430);
      if (keyboard) {
        app.style.setProperty('--app-h', `${visualViewport.height}px`);
        window.scrollTo(0, 0);
      } else {
        app.style.removeProperty('--app-h');
      }
    };
    visualViewport.addEventListener('resize', fit);
    visualViewport.addEventListener('scroll', () => { if ($('app').classList.contains('keyboard')) window.scrollTo(0, 0); });
  }
}

async function start() {
  viewer = createViewer($('view'), {
    onUnavailable: () => { $('webgl-fallback').hidden = false; $('view').hidden = true; },
  });
  bind();
  loadPrefs();
  setTechnical(state.technical);
  const restored = loadDraft();
  setTab('dims');
  render();
  // 形状カーネル（穴・仕切り・実測に使う WASM）は裏で読み込む。加工のない形は、待たずに表示・編集できる。
  loadKernel().then(() => {
    state.kernel = 'ready';
    render();
  }, (error) => {
    console.error(error);
    state.kernel = 'failed';
    render();
    if (designNeedsKernel(state.spec)) toast(KERNEL_FAILED, 'error');
  });
  if (restored && hasUnsavedWork()) toast('前回の下書きを復元しました。');

  // テスト・診断用の読み取り専用フック。
  window.__form = {
    state: () => ({
      spec: structuredClone(state.spec), workId: state.work.id, dirty: isDirty(), versions: state.work.versions.length,
      online: state.online, busy: state.busy, mode: state.mode, tab: state.tab, technical: state.technical,
      kernel: state.kernel, partId: state.partId, attached: Boolean(state.attachment),
      quality: state.quality?.json === JSON.stringify(state.spec) ? state.quality.report.level : null,
    }),
    probe: () => viewer?.probe() ?? null,
  };

  if (await checkHealth()) {
    await reconnectWork();
    await loadCatalog();
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
}

start();
