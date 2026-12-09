// 画面本体。状態 (state) を 1 か所に持ち、変更のたびに必要な部分を描き直す。
// state.spec は常に検証済みの設計だけを保持する（不正な値は入口で弾く）。
//
// 画面の構成（DESIGN.md。構成は v2、色と操作の是正は v3）:
//   既定の画面 … ヘッダー / キャンバス（実メッシュに作品名・版・寸法を重ねる） / 下部ドック（最新のメモ・入力欄）。
//   編集シート … 形・寸法（スライダーと数値入力）・素材と色・検証・履歴。キャンバスを見たまま調整する。
//   制作メモ … 会話の全文と、指示ごとの変更点（変更前 → 変更後）。既定の画面には最新の 1 件だけを出す。
//   保存・書き出し … 入口は 1 つ。中では「版として保存」と「ファイルに書き出す」を分けて示す。
//   メニュー … 元に戻す・やり直す・視点・全画面・技術表示・名前の変更・新しい作品。
//   作品一覧 … 保存した作品の一覧（独立した画面）。実メッシュの縮小表示つき。
import { api, ApiError } from './api.js';
import { createViewer } from './viewer.js';
import { deliverFile, safeFileName } from './deliver.js';
import { hydrateIcons, icon } from './icons.js';
import { SHAPES, SHAPE_TYPES } from '/shared/shapes/index.js';
import { COLORS, MATERIALS, NAME_MAX, buildMesh, defaultSpec, snap, validateSpec } from '/shared/spec.js';
import { DEFAULT_PRINTER, qualityReport } from '/shared/quality.js';
import { toGlb, toStl } from '/shared/geometry/export.js';
import { interpret } from '/shared/interpret.js';
import { numberEntry } from './numeric.js';
import { changeText, describeChanges } from './changes.js';

const DRAFT_KEY = 'form-studio-draft-v2';
const PREFS_KEY = 'form-studio-prefs-v1';
const HISTORY_LIMIT = 50;
// 会話がまだ無いときに「制作メモ」の中で見せる例（常設の候補チップは置かない）。
const EXAMPLES = ['直径15cmの鉢が入る鉢カバー', 'この鉢に合う受け皿', '200×90×22 のペントレー'];
const TABS = ['dims', 'material', 'quality', 'history'];
const SOURCE_LABEL = { ai: 'AI', manual: '手動', restore: '復元' };
const LEVEL_MARK = { ok: '✓', warn: '!', error: '×' };
const LEVEL_WORD = { ok: 'OK', warn: '注意', error: '問題' };
const EMPTY_NOTE = '言葉で伝えると、形が変わります。\n次はどんな形にしましょうか。';
const PROMPT_PLACEHOLDER = '形や寸法を言葉で伝える…'; // index.html の placeholder と同じ
const GESTURE_HINT = 'ドラッグで回転 ・ ピンチで拡大';
// 状態の札。色ではなく文言と形で重さを分ける: 塗り = エラー / 枠 = 注意・未適用。
const BADGES = { error: ['エラー', 'badge solid'], caution: ['注意', 'badge'], unapplied: ['未適用', 'badge'], unchanged: ['変更なし', 'badge'], issue: ['問題あり', 'badge solid'] };
// 同じ指示をもう一度送れば通る見込みのある失敗だけ「もう一度試す」を出す。上限や設定が原因の停止では出さない。
const RETRYABLE = new Set(['timeout', 'http_error', 'busy', 'ai_rate_limited', 'ai_timeout', 'ai_error', 'ai_invalid_output', 'generate_failed', 'internal', 'unknown']);
const STILL_USABLE = '寸法・色・素材の編集、保存、書き出しはこのまま使えます。';
// 再試行しても結果が変わらない停止には、次にできることを添える。
const NEXT_STEP = {
  budget_exceeded: `次にできること: ${STILL_USABLE}AI への指示は、月が替わるか、サーバーの予算設定を見直すまで使えません（もう一度送っても結果は変わりません）。`,
  daily_limit: `次にできること: ${STILL_USABLE}AI への指示は、日付が変わると再び使えます（もう一度送っても結果は変わりません）。`,
  ai_auth: `次にできること: ${STILL_USABLE}AI への指示は、サーバーの設定を直すまで使えません。`,
  ai_bad_request: `次にできること: ${STILL_USABLE}AI への指示は、サーバーの設定を直すまで使えません。`,
  ai_refused: '次にできること: 指示の言い方を変えて送り直してください。現在の形は変わっていません。',
  ai_truncated: '次にできること: 指示を短く分けて送り直してください。現在の形は変わっていません。',
  invalid_request: '次にできること: 指示の内容を直して送り直してください。現在の形は変わっていません。',
};
// 上限で AI が止まっている間は、入力欄の案内文で止まっていることを示し、要求を出さない（同じ失敗を繰り返させない）。
const AI_STOP = {
  budget_exceeded: ['今月の AI は停止中', '今月の AI への指示は、予算の上限で止まっています。寸法・色・素材は「編集」から変えられます。'],
  daily_limit: ['今日の AI は停止中', '今日の AI への指示は、呼び出し回数の上限で止まっています。寸法・色・素材は「編集」から変えられます。'],
};
// 名前を付けていない作品の見出しに使う英字の呼び名（模様のプリセット → 形の種類の順に当てはめる）。
const STYLE_TITLE = { spiral: 'Spiral', flute: 'Flute', plain: 'Plain' };
const TYPE_TITLE = { planter: 'Planter', tray: 'Tray', saucer: 'Saucer' };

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
  el.append(...children.filter((c) => c !== null && c !== undefined && c !== false && c !== ''));
  return el;
}

const badge = (kind) => h('span', { class: BADGES[kind][1] }, BADGES[kind][0]);
/** 末尾の点（form. と同じ約束ごと）は、英数字で終わる名前にだけ付ける。日本語の名前や句読点で終わる名前には付けない。 */
const wantsDot = (text) => /[A-Za-z0-9]$/.test(text);

/**
 * savedJson は最後に保存した設計（JSON 文字列）。現在の設計と違えば「未保存」。
 * startJson は、まだ保存していない作品を「始めた時点」の設計。これと同じ間だけ、失う内容が無いとみなす
 * （分からないときは null = 失う内容があるものとして扱う）。
 */
function emptyWork(startSpec = null, forkedFrom = null) {
  // forkedFrom: 保存済みの作品から形を切り替えて分かれた下書きのとき、元の作品の名前
  return { id: null, versions: [], savedJson: null, startJson: startSpec ? JSON.stringify(startSpec) : null, forkedFrom };
}

const initialSpec = defaultSpec('planter');
const state = {
  spec: initialSpec,
  // 編集中の作品。履歴のスナップショットはこのオブジェクトを参照で共有するので、
  // 保存で id や版が増えても「元に戻す」で保存前の状態（未保存扱い）へ巻き戻らない。
  work: emptyWork(initialSpec),
  pendingAi: null, // 最後の保存以降に AI が行った変更（保存時に版へ記録する）
  lastSource: 'manual',
  lastAction: null, // 直前に形を変えた操作: 'ai' | 'manual' | 'restore' | 'undo' | 'redo'（最新のメモの言い方に使う）
  messages: [],
  undo: [],
  redo: [],
  mode: 'studio', // 'studio'（会話） | 'details'（詳細シート）
  tab: 'dims',
  quality: null, // { json, report }: json の設計に対する検証結果
  technical: false,
  hintSeen: false, // 回転・拡大の手がかりを、もう見せなくてよいか
  preview: false, // 全画面プレビュー
  busy: false,
  aiStop: null, // 上限で AI が止まっている間の { code, budget }（budget は止まった時点のサーバーの集計）
  saving: false,
  exporting: null, // 書き出し中の形式（'stl' | 'glb'）。二重の書き出しを防ぐ
  online: null,
  health: null,
  catalog: null, // 保存済み作品の [{ id, createdAt }]。作品の通し番号（OBJECT / 001）に使う。未取得なら null
  controlsType: null,
};

const isDirty = () => JSON.stringify(state.spec) !== state.work.savedJson;
/**
 * 破棄すると失われる内容があるか。保存済みの作品は最後の保存との差、未保存の作品は始めた時点の設計との差で決める。
 * 「元に戻す」の履歴の有無では決めない（再読み込みで復元した下書きは履歴を持たないが、内容はある）。
 */
const hasUnsavedWork = () => (state.work.id ? isDirty() : JSON.stringify(state.spec) !== state.work.startJson);
const printer = () => state.health?.printer || DEFAULT_PRINTER;
const formatDate = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function sizeText(spec) {
  const p = spec.params;
  return spec.type === 'tray' ? `W ${p.width} × D ${p.depth} × H ${p.height} mm` : `Ø ${p.diameter} × H ${p.height} mm`;
}

/** 検証が実測した外寸（幅 × 奥行き × 高さ）。軸の記号と単位を必ず付ける。 */
const boundsText = (dimensions) => `W ${dimensions[0]} × D ${dimensions[1]} × H ${dimensions[2]} mm`;

const presetActive = (preset, spec = state.spec) => Object.entries(preset.params).every(([key, value]) => spec.params[key] === value);

const AUTO_TITLES = new Set([...Object.values(STYLE_TITLE), ...Object.values(TYPE_TITLE)]);
/** 自分で名前を付けていない作品か（名前が形の種類名のまま、または下の自動の呼び名のまま）。 */
const isAutoNamed = (spec) => spec.name === SHAPES[spec.type].label || AUTO_TITLES.has(spec.name);

/**
 * 作品の見出し。名前を付けた作品はその名前。付けていない間は、下の行（形の種類）と重複しないよう、
 * いまの模様や形の呼び名を出す。保存・書き出しのときは、この見出しがそのまま作品名・ファイル名になる
 * （画面で見ている名前と、コレクションやファイルの名前を食い違わせない）。
 */
function displayTitle(spec) {
  if (!isAutoNamed(spec)) return spec.name;
  const preset = SHAPES[spec.type].presets.find((candidate) => STYLE_TITLE[candidate.id] && presetActive(candidate, spec));
  return STYLE_TITLE[preset?.id] ?? TYPE_TITLE[spec.type] ?? spec.name;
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
  el.replaceChildren(...(kind === 'info' ? [text] : [badge(kind), text]));
  el.className = kind === 'info' ? 'toast' : `toast ${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'info' ? 3500 : 7000);
}

/** 確認。実行ボタンには、何が起きるかを書く（「OK」のような中身のない文言は使わない）。 */
function confirmDialog(text, okLabel) {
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
 * 設計を置き換える唯一の入口。形状の種類が変わる場合は別の作品として扱い、
 * 保存済みの作品を別形状で上書きしないようにする。
 */
function applySpec(spec, { source = 'manual', prompt = null, reply = null, history = true } = {}) {
  const result = validateSpec(spec);
  if (!result.ok) {
    toast('設計データが不正なため適用できません。', 'error');
    return false;
  }
  if (history) pushUndo();
  if (result.spec.type !== state.spec.type && state.work.id) {
    const original = displayTitle(state.spec);
    state.work = emptyWork(null, original);
    addMessage('system', `形が変わったので、新しい作品として始めました（元の「${original}」は保存済みのままです）。`);
  }
  state.spec = result.spec;
  state.lastSource = source;
  state.lastAction = source;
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
  state.lastAction = from === state.undo ? 'undo' : 'redo';
  render();
}
const undo = () => restoreSnapshot(state.undo, state.redo);
const redo = () => restoreSnapshot(state.redo, state.undo);

// 最新のメモが書かれた時点の設計。これと今の設計が違えば、メモのあとに形が変わっている
// （手動の編集・取り消し・版の復元）。そのときは最新のメモの代わりに「いまの形との違い」を出す。
let noteBase = initialSpec;

function addMessage(role, text, extra = {}) {
  if (role !== 'user') noteBase = state.spec;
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
      messages: state.messages.filter((m) => m.role !== 'pending').slice(-40).map((m) => ({ role: m.role, text: m.text, kind: m.kind, changes: m.changes })),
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
    const result = validateSpec(draft.spec);
    if (!result.ok) return false;
    state.spec = result.spec;
    state.work = emptyWork();
    state.work.id = typeof draft.workId === 'string' ? draft.workId : null;
    state.work.savedJson = state.work.id && typeof draft.savedJson === 'string' ? draft.savedJson : null;
    state.work.startJson = !state.work.id && typeof draft.startJson === 'string' ? draft.startJson : null;
    state.pendingAi = draft.pendingAi && typeof draft.pendingAi === 'object' ? draft.pendingAi : null;
    state.lastSource = ['ai', 'manual', 'restore'].includes(draft.lastSource) ? draft.lastSource : 'manual';
    state.messages = Array.isArray(draft.messages)
      ? draft.messages.filter((m) => m && typeof m.text === 'string' && ['user', 'assistant', 'system', 'error'].includes(m.role)).map(cleanMessage)
      : [];
    noteBase = state.spec;
    return true;
  } catch {
    return false;
  }
}

/** 下書きから読み戻した会話の 1 件。変更点（表示用の文字列だけ）は形を確かめてから使う。 */
function cleanMessage(m) {
  const out = { role: m.role, text: m.text };
  if (Object.hasOwn(BADGES, m.kind)) out.kind = m.kind;
  const text = (value) => typeof value === 'string' && value.length <= 80;
  if (Array.isArray(m.changes) && m.changes.length <= 24 && m.changes.every((c) => c && text(c.label) && text(c.to) && (c.from === undefined || text(c.from)) && (c.unit === undefined || text(c.unit)))) {
    out.changes = m.changes.map((c) => ({ label: c.label, from: c.from, to: c.to, unit: c.unit }));
  }
  return out;
}

function loadPrefs() {
  try {
    const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    state.technical = prefs.technical === true;
    state.hintSeen = prefs.hintSeen === true;
  } catch { /* 既定のまま */ }
}
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ technical: state.technical, hintSeen: state.hintSeen })); } catch { /* 保存できなくても動作は続ける */ }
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
  // 版の表示は状態込み: 下書き / 保存した版 / 保存した版から変更あり。
  const changed = Boolean(seq) && isDirty();
  $('version-mark').textContent = !seq ? 'Draft' : `V.${String(seq).padStart(2, '0')}${changed ? ' ・ 変更あり' : ''}`;
  $('version-mark').setAttribute('aria-label', !seq ? '未保存の下書き' : changed ? `保存した版 ${seq} から変更あり（未保存）` : `保存した版 ${seq}`);
  $('work-name').textContent = title;
  $('work-name').toggleAttribute('data-dot', wantsDot(title));
  $('work-name').setAttribute('aria-label', `${title}。作品名を変更`);
  fitTitle();
  $('subtitle').textContent = `${SHAPES[spec.type].label} • ${MATERIALS[spec.material].label}${color ? ` ${color.label}` : ''}`;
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
  // 上限で止まっている間は、文を打っても手で寸法を変えても、状態の行から停止が分かるようにする。
  if (state.aiStop) {
    ai.textContent += ' · AI 停止中';
    detail.textContent = `${AI_STOP[state.aiStop.code][1]} ${detail.textContent}`;
  }
  ai.title = detail.textContent;
  $('ai-inline').textContent = ai.textContent;
}

/** 長い作品名（とくに日本語）は、切り詰める前に文字を段階的に小さくする。それでも収まらなければ省略記号。 */
function fitTitle() {
  const el = $('work-name');
  el.style.removeProperty('--title-scale');
  const base = parseFloat(getComputedStyle(el).fontSize);
  for (const scale of [0.86, 0.74, 0.64]) {
    // 字間を詰めているぶん、内容の幅は箱より 1〜2px 広く測れる。その差では縮めない。18px より小さくもしない。
    if (el.scrollWidth <= el.clientWidth + 3 || base * scale < 18) break;
    el.style.setProperty('--title-scale', scale);
  }
}

// 寸法の値は数字を主役にし、単位は小さく添える（キャンバスの「Ø 208 × H 190 mm」と同じ書き方）。
// 値そのものがボタンで、押すと数値を直接入力できる。
function showValue(field, value) {
  const unit = field.unit ?? '';
  $(`o-${field.key}`).replaceChildren(String(value), unit ? h('small', {}, unit) : '');
  $(`o-${field.key}`).setAttribute('aria-label', `${field.label} ${value}${unit}。押して数値を入力`);
  $(`p-${field.key}`).setAttribute('aria-valuetext', `${value}${unit}`);
}

/** 寸法の入力が通らなかった理由を、その項目のすぐ下に出す（null で消す）。 */
function reportDims(field, message) {
  const notice = $('dims-error');
  if (!message) { notice.hidden = true; return; }
  notice.replaceChildren(badge('caution'), message);
  $(`p-${field.key}`).after(notice);
  notice.hidden = false;
  notice.scrollIntoView({ block: 'nearest' });
}

/** 数値入力で確定した値を適用する。形として成立しなければ理由を返し、設計は変えない。 */
function commitValue(field, value) {
  const candidate = validateSpec({ ...state.spec, params: { ...state.spec.params, [field.key]: value } });
  if (!candidate.ok) return `${candidate.errors.map((e) => e.message).join(' ')}（${value}${field.unit ?? ''} は適用せず、元の値に戻しました）`;
  if (candidate.spec.params[field.key] === state.spec.params[field.key]) return null;
  pushUndo(); // 入力 1 回が、元に戻せる 1 手
  state.spec = candidate.spec;
  state.lastSource = 'manual';
  state.lastAction = 'manual';
  render();
  return null;
}

let viewerType = null;
function renderViewer() {
  if (!viewer?.available) return;
  viewer.setMesh(buildMesh(state.spec, 'preview'), state.spec.color);
  // 形の種類が変わったら視点を既定に戻す（拡大したままだと、新しい形の全体が見えない）。
  if (viewerType !== null && viewerType !== state.spec.type) viewer.resetView();
  viewerType = state.spec.type;
}

function renderControls() {
  const shape = SHAPES[state.spec.type];
  if (state.controlsType !== state.spec.type) {
    state.controlsType = state.spec.type;
    $('type-switch').replaceChildren(...SHAPE_TYPES.map((type) => h('button', {
      type: 'button', 'data-type': type, onclick: () => switchType(type),
    }, SHAPES[type].label)));
    $('preset-row').hidden = !shape.presets.length;
    $('preset-label').textContent = state.spec.type === 'planter' ? '模様' : 'サイズ';
    $('presets').replaceChildren(...shape.presets.map((preset) => h('button', {
      type: 'button', 'data-preset': preset.id,
      onclick: () => !presetActive(preset) && applySpec({ ...state.spec, params: { ...state.spec.params, ...preset.params } }),
    }, preset.label)));
    $('controls').before($('dims-error')); // 項目の下へ移してある通知を、作り直しで失わない
    $('controls').replaceChildren(...shape.fields.map((field) => {
      const input = h('input', { type: 'range', id: `p-${field.key}`, min: field.min, max: field.max, step: field.step });
      let editing = false;
      let rejected = null; // 適用されなかった値と理由（指を離したあとも理由を残すため）
      // タッチでは、つまみを掴んだときだけ値を変える。軌道の上から始めた操作（一覧のスクロールなど）で値を飛ばさない。
      let gesture = null; // { ignore, before }
      input.addEventListener('pointerdown', (event) => {
        if (event.pointerType !== 'touch') { gesture = null; return; }
        const box = input.getBoundingClientRect();
        const ratio = (state.spec.params[field.key] - field.min) / (field.max - field.min);
        const thumb = box.left + 12 + ratio * (box.width - 24);
        gesture = { ignore: Math.abs(event.clientX - thumb) > 28, before: null };
      });
      // スクロールに切り替わったら、その操作で変わった値を取り消す（履歴にも残さない）。
      input.addEventListener('pointercancel', () => {
        if (gesture?.before) {
          state.spec = gesture.before.spec;
          state.lastSource = gesture.before.lastSource;
          state.lastAction = gesture.before.lastAction;
          state.undo.pop();
          state.redo = gesture.before.redo; // pushUndo が空にした「やり直す」も、操作前に戻す
          render();
        }
        gesture = null;
        editing = false;
        renderControls();
      });
      input.addEventListener('input', () => {
        if (gesture?.ignore) return; // 値は変えない。指を離したとき（change）につまみを元の位置へ戻す
        const value = snap(Number(input.value), field);
        const candidate = validateSpec({ ...state.spec, params: { ...state.spec.params, [field.key]: value } });
        // 数値の表示は、適用されている値だけを出す（キャンバス・設計と食い違わせない）。
        showValue(field, candidate.ok ? value : state.spec.params[field.key]);
        if (!candidate.ok) {
          // 成立しない組み合わせは適用しない。直前の有効な形を表示したまま理由を示す。
          rejected = { value, reason: candidate.errors.map((e) => e.message).join(' ') };
          reportDims(field, `${rejected.reason}（この値は適用していません）`);
          return;
        }
        rejected = null;
        reportDims(field, null);
        if (!editing) { // ドラッグ 1 回を 1 つの履歴にまとめる
          if (gesture) gesture.before = { spec: state.spec, lastSource: state.lastSource, lastAction: state.lastAction, redo: state.redo };
          pushUndo();
          editing = true;
        }
        state.spec = candidate.spec;
        state.lastSource = 'manual';
        state.lastAction = 'manual';
        renderHeader();
        renderViewer();
        renderPressed();
        scheduleQuality();
        saveDraft();
      });
      input.addEventListener('change', () => {
        editing = false;
        gesture = null;
        renderNote();
        // 適用されなかった値はスライダーを有効な値へ戻す。戻した理由は、次に値を変えるまで残す。
        if (rejected) reportDims(field, `${rejected.reason}（${rejected.value}${field.unit ?? ''} は適用せず、${state.spec.params[field.key]}${field.unit ?? ''} に戻しました）`);
        rejected = null;
        renderControls();
      });
      const value = h('button', { type: 'button', class: 'value', id: `o-${field.key}` });
      numberEntry(value, {
        field,
        read: () => state.spec.params[field.key],
        commit: (entered) => commitValue(field, entered),
        report: (message) => reportDims(field, message),
      });
      return h('div', { class: 'control' }, h('label', { for: `p-${field.key}` }, field.label), value, input);
    }));
    $('dims-error').hidden = true;
  }
  renderPressed();
  for (const field of shape.fields) {
    $(`p-${field.key}`).value = state.spec.params[field.key];
    showValue(field, state.spec.params[field.key]);
  }
}

function renderPressed() {
  const shape = SHAPES[state.spec.type];
  for (const button of $('type-switch').children) button.setAttribute('aria-pressed', String(button.dataset.type === state.spec.type));
  for (const button of $('presets').children) {
    button.setAttribute('aria-pressed', String(presetActive(shape.presets.find((preset) => preset.id === button.dataset.preset))));
  }
}

// 形ごとに最後の寸法を覚えておき、試しに切り替えて戻ったときに復元する（この作品を編集している間だけ）。
const shapeMemory = new Map();

function switchType(type) {
  if (type === state.spec.type) return;
  shapeMemory.set(state.spec.type, state.spec.params);
  const remembered = shapeMemory.get(type);
  const base = { ...defaultSpec(type), material: state.spec.material, color: state.spec.color };
  const candidate = remembered ? validateSpec({ ...base, params: remembered }) : null;
  if (applySpec(candidate?.ok ? candidate.spec : base)) {
    toast(`${SHAPES[type].label}に切り替えました（寸法は${candidate?.ok ? '前回の値' : '初期値'}）。\nメニューの「元に戻す」で戻せます。`);
  }
}

/** 色・素材の選択肢（radiogroup）: Tab で止まるのは選択中の 1 つだけ。矢印キーで移動して選ぶ。 */
function radioKeys(group, select) {
  group.addEventListener('keydown', (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    const radios = [...group.querySelectorAll('[role=radio]')];
    const at = radios.indexOf(document.activeElement);
    if (at < 0) return;
    event.preventDefault();
    select((at + step + radios.length) % radios.length);
    group.querySelector('[aria-checked=true]')?.focus(); // 描き直したあとの、選択中の 1 つへ
  });
}

function renderMaterial() {
  $('materials').replaceChildren(...Object.entries(MATERIALS).map(([id, material]) => {
    const checked = state.spec.material === id;
    return h('button', {
      type: 'button', role: 'radio', 'aria-checked': String(checked), 'aria-label': material.label, tabindex: checked ? 0 : -1,
      onclick: () => !checked && applySpec({ ...state.spec, material: id }),
    }, h('span', {}, h('b', {}, material.label), h('small', {}, material.note)), checked && icon('check'));
  }));
  $('swatches').replaceChildren(...COLORS.map((color) => h('button', {
    type: 'button', class: 'swatch', role: 'radio', 'aria-checked': String(state.spec.color === color.hex), 'aria-label': color.label, tabindex: state.spec.color === color.hex ? 0 : -1,
    onclick: () => state.spec.color !== color.hex && applySpec({ ...state.spec, color: color.hex }),
  }, h('i', { bg: color.hex }), color.label)));
}

// ---------------------------------------------------------------- 検証

/** いまの設計に対する検証結果。書き出しと同じ高精細メッシュで調べ、設計が変わるまで使い回す。 */
function currentReport() {
  const json = JSON.stringify(state.spec);
  if (state.quality?.json !== json) {
    state.quality = { json, report: qualityReport(state.spec, buildMesh(state.spec, 'export'), printer()) };
  }
  return state.quality.report;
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
  const { issues, text } = issueSummary(report);

  // 既定の画面には、注意や問題があるときだけ寸法の横に出す（重大な結果を詳細の奥に埋もれさせない）。
  const note = $('quality-note');
  note.hidden = !issues.length;
  note.replaceChildren(h('span', { class: 'note-pill' }, text));
  note.dataset.level = report.level; // 問題（書き出せない）は塗り、注意は下線。形で重さを分ける
  note.setAttribute('aria-label', `検証: ${text}。内容を確認`);
  $('tab-quality').textContent = issues.length ? `検証（${issues.length}）` : '検証';

  const title = { ok: '基本検証 OK', warn: '基本検証 OK（注意あり）', error: '問題があります' }[report.level];
  const m = report.metrics;
  const metric = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value));
  const mark = (level) => h('span', { class: `mark ${level}`, 'aria-label': LEVEL_WORD[level], role: 'img' }, LEVEL_MARK[level]);
  const checkList = (checks) => h('ul', { class: 'checks' }, ...checks.map((c) => h('li', { 'data-level': c.level },
    mark(c.level),
    h('div', {}, h('b', {}, c.label), h('span', {}, c.detail)))));
  const passed = report.checks.filter((c) => c.level === 'ok');
  $('quality').replaceChildren(
    h('div', { class: 'verdict', id: 'verdict', 'data-level': report.level },
      mark(report.level),
      h('div', {}, h('b', {}, title), h('p', { class: 'fine' }, report.disclaimer))),
    // 確認が必要な項目（問題・注意）を判定のすぐ下に置く。問題のなかった項目は、その下にまとめる。
    issues.length ? h('h3', {}, `確認が必要な項目（${issues.length} 件）`) : '',
    issues.length ? checkList([...issues].sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1))) : '',
    h('dl', { class: 'metrics' },
      metric('外寸（実測）', boundsText(m.dimensions)),
      metric(`重さの目安（${MATERIALS[state.spec.material].label}・壁を 100% 充填）`, `約 ${m.weightG} g`),
      metric('材料体積', `${m.volumeCm3} cm³`),
      metric('三角形数（書き出し時）', m.triangles.toLocaleString('ja-JP'))),
    h('h3', {}, `問題のなかった項目（${passed.length} 件）`),
    checkList(passed),
    h('h3', {}, '検査していない項目'),
    h('ul', { class: 'unverified' }, ...report.unverified.map((item) => h('li', {}, item))),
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
      return h('article', { class: same ? 'version current' : 'version' },
        h('header', {}, h('b', {}, `v${version.seq}`),
          h('span', {}, [SOURCE_LABEL[version.source], formatDate(version.createdAt), same && '表示中'].filter(Boolean).join(' · '))),
        h('p', {}, version.prompt ? `「${version.prompt}」→ ` : '', `${SHAPES[version.spec.type].label} ・ ${sizeText(version.spec)}`),
        h('div', { class: 'version-actions' },
          !same && h('button', { type: 'button', class: 'link', onclick: () => restoreVersion(version) }, 'この版に戻す'),
          h('a', { class: 'link', href: api.modelUrl(state.work.id, version.id, 'stl'), download: '', 'aria-label': `v${version.seq} の STL` }, 'STL'),
          h('a', { class: 'link', href: api.modelUrl(state.work.id, version.id, 'glb'), download: '', 'aria-label': `v${version.seq} の GLB` }, 'GLB')));
    }),
  );
}

let restoredSeq = null; // 直前に戻した版（最新のメモの言い方に使う）

function restoreVersion(version) {
  // 名前は現在のものを保ち、形と素材・色だけを戻す。
  if (applySpec({ ...version.spec, name: state.spec.name }, { source: 'restore' })) {
    toast(`v${version.seq} の形に戻しました。保存すると新しい版として残ります。`);
    restoredSeq = version.seq;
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
  // 「もう一度試す」は最新のメモにだけ出す（古い失敗から、いまの形へ当時の指示を送らせない）。
  const last = state.messages.at(-1);
  root.replaceChildren(...state.messages.map((message) => h('div', { class: `msg ${message.role}` },
    message.role === 'error' && badge('error'),
    message.kind && message.role !== 'error' && badge(message.kind),
    message.changes?.length && changeList(message.changes),
    message.text,
    message.retry && message === last && h('button', { type: 'button', class: 'link', onclick: () => sendPrompt(message.retry) }, 'もう一度試す'))));
  if ($('notes').open) $('notes').scrollTop = $('notes').scrollHeight;
}

/** 変更点の 1 件。「項目  変更前 → 変更後 単位」。読み上げには 1 文で渡す。 */
function changeItem(change, tag = 'li') {
  return h(tag, { class: 'change', 'aria-label': changeText(change).replace(' → ', ' から ') },
    h('span', { class: 'change-label', 'aria-hidden': 'true' }, change.label),
    h('span', { class: 'change-value', 'aria-hidden': 'true' },
      change.from !== undefined && h('span', { class: 'change-from' }, `${change.from} → `),
      h('b', {}, change.to), change.unit && h('small', {}, change.unit)));
}
const changeList = (changes) => h('ul', { class: 'changes', 'aria-label': '変更点' }, ...changes.map((change) => changeItem(change)));

/**
 * ドックに出す最新のメモ（自分の発言を除いた最後の 1 件）と、それに対する操作 1 つ。
 * 操作は必要なときだけ出す: 失敗 → もう一度試す / 直前の AI の変更 → 元に戻す・やり直す。
 */
function renderNote() {
  const note = $('note');
  const latest = state.messages.findLast((message) => message.role !== 'user');
  let action = null;
  let shown = latest;
  // メモのあとに形が変わっていたら（手動の編集・取り消し・やり直し・版の復元）、古い「変更しました」を出し続けず、
  // いまの形との違いを出す。違いは設計の差分から作る。
  const drift = state.spec !== noteBase && latest?.role !== 'pending' ? describeChanges(noteBase, state.spec) : [];
  if (drift.length) {
    const text = {
      undo: '元に戻しました。', redo: 'やり直しました。',
      restore: `${restoredSeq ? `v${restoredSeq} の` : '保存した版の'}形に戻しました（保存すると新しい版になります）。`,
    }[state.lastAction] ?? (drift[0].label === '形' && state.work.forkedFrom && !state.work.id
      ? `新しい作品として始めました（元の「${state.work.forkedFrom}」は保存済みのまま）。`
      : '手動で変更しました。');
    shown = { role: 'system', text, changes: drift };
    if (state.lastAction === 'undo' && state.redo.length) action = ['やり直す', redo];
    else if (state.undo.length) action = ['元に戻す', undo];
  }
  if (!shown) {
    note.className = 'note-text';
    note.replaceChildren(h('span', { class: 'note-body' }, EMPTY_NOTE));
    action = ['例を見る', openNotes, '指示の例を見る']; // 何を言えばよいかの例は、制作メモの中にある（狭い画面で切れないよう、見える文字は短く）
  } else {
    // 変更があれば 1 行目に「何がどう変わったか」（実際の差分）、2 行目に返答。
    // 高さを保つため、改行（補足の行）は空白でつなぐ。切れた分は「続きを読む」から制作メモで読める。
    const changes = shown.changes ?? [];
    // 返答の 1 行目は変更の要約で、上の変更点と重なる。補足の行（範囲に合わせた調整・端末内で処理した旨）があれば、そちらを先に見せる。
    const lines = shown.text.split(/\s*\n+\s*/).filter(Boolean);
    const text = (changes.length && lines.length > 1 ? lines.slice(1) : lines).join(' ');
    note.className = `note-text ${shown.role}${changes.length ? ' has-changes' : ''}`;
    const body = h('span', { class: 'note-body' },
      shown.role === 'error' && badge('error'),
      shown.kind && shown.role !== 'error' && badge(shown.kind),
      text);
    // 変更点は幅に収まる件数だけ出し（値を途中で切らない）、残りは「ほか n 件」として全文へ送る。
    for (let count = Math.min(changes.length, 2); ; count--) {
      const list = changes.length ? h('span', { class: 'note-changes', 'data-more': changes.length > count || null },
        ...changes.slice(0, count).map((change) => changeItem(change, 'span')),
        changes.length > count && h('span', { class: 'change-rest' }, `ほか ${changes.length - count} 件`)) : '';
      note.replaceChildren(list, body);
      if (!list || count <= 1 || list.scrollWidth <= list.clientWidth + 1) break;
    }
    if (!drift.length) {
      const marked = latest === state.messages.at(-1) && latest.rev !== undefined;
      if (latest.retry && latest === state.messages.at(-1)) action = ['もう一度試す', () => sendPrompt(latest.retry)];
      else if (marked && topRev(state.undo) === latest.rev) action = ['元に戻す', undo];
      else if (marked && topRev(state.redo) === latest.rev) action = ['やり直す', redo];
    }
  }
  const button = $('note-action');
  button.hidden = !action;
  button.textContent = action?.[0] ?? '';
  button.onclick = action?.[1] ?? null;
  if (action?.[2]) button.setAttribute('aria-label', action[2]); else button.removeAttribute('aria-label');
  syncNoteMore(drift.length > 0);
}

/** 最新のメモが画面で切れているときだけ、全文への入口（続きを読む）を出す。 */
function syncNoteMore(derived = $('note-more').dataset.derived === 'true') {
  const more = $('note-more');
  more.dataset.derived = String(derived);
  const body = $('note').querySelector('.note-body');
  const list = $('note').querySelector('.note-changes');
  const clipped = body.scrollHeight > body.clientHeight + 1 || Boolean(list && (list.dataset.more !== undefined || list.scrollWidth > list.clientWidth + 1));
  // メモのあとの変更（会話に無い内容）は、切れていても送り先が無いので出さない。
  more.hidden = derived || !clipped || !state.messages.length;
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
  $('dims-error').hidden = true; // 前に開いたときの理由を持ち越さない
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
    state.quality = null; // 造形範囲が変わり得るので検証をやり直す
    scheduleQuality();
  } catch {
    state.online = false;
  }
  renderHeader();
  return state.online;
}

/** 止まった時点から、サーバーの集計（月・予算・回数）が変わっていなければ、まだ止まっている。 */
function aiStillStopped(budget) {
  const stop = state.aiStop;
  if (!stop) return false;
  if (!budget) return true; // 確かめられない間は、止まっているものとして扱う
  if (!stop.budget) return false;
  if (stop.code === 'daily_limit') return budget.requestsToday >= budget.dailyRequestLimit;
  return budget.month === stop.budget.month && budget.monthlyBudgetUsd === stop.budget.monthlyBudgetUsd && budget.spentUsd >= stop.budget.spentUsd;
}

function syncSend() {
  const send = $('send');
  const prompt = $('prompt');
  // 返答を待つ間は、送信ボタンが「止める」になる（待つのをやめて、この指示を取り消す）。
  // 送信の直後（STOP_GRACE_MS の間）は、二度押しで送ったばかりの指示を取り消さないよう、止める操作を受け付けない。
  const armed = state.busy && Date.now() >= stopArmedAt;
  const mode = !state.busy ? 'send' : armed ? 'stop' : 'sending';
  if (send.dataset.mode !== mode) {
    send.dataset.mode = mode;
    send.replaceChildren(icon(mode === 'send' ? 'send' : 'stop'));
    send.setAttribute('aria-label', mode === 'send' ? '送信' : mode === 'stop' ? '止める（この指示を取り消す）' : '送信しました（まもなく止められます）');
    if (mode === 'sending') setTimeout(syncSend, STOP_GRACE_MS + 20);
  }
  if (mode === 'sending') send.setAttribute('aria-disabled', 'true'); else send.removeAttribute('aria-disabled');
  const stopShown = Boolean(state.aiStop);
  if (stopShown !== stopRendered) { stopRendered = stopShown; renderHeader(); }
  send.disabled = !state.busy && (!prompt.value.trim() || Boolean(state.aiStop));
  prompt.placeholder = state.aiStop ? AI_STOP[state.aiStop.code][0] : PROMPT_PLACEHOLDER;
}

const STOP_GRACE_MS = 1000;
let stopArmedAt = 0;
let stopRendered = false; // 状態の行に「停止中」を出しているか
let pendingRequest = null; // 返答待ちの指示を止めるための AbortController
const stopPending = () => pendingRequest?.abort();

/** 上限で止まっている場合に、解除されたかをサーバーに確かめる（入力欄に触れたとき・画面に戻ったとき）。 */
async function recheckAiStop() {
  if (!state.aiStop || !(await checkHealth())) return;
  if (!aiStillStopped(state.health?.budget)) state.aiStop = null;
  syncSend();
}

async function sendPrompt(text) {
  const prompt = text.trim();
  if (!prompt || state.busy) return;
  if (state.aiStop) {
    // 止まっている間は要求を出さず、止まっていることと、いまできることを返す。
    toast(AI_STOP[state.aiStop.code][1]);
    return;
  }
  $('gesture-hint').hidden = true; // 返答の種類（成功・失敗・中断）を問わず、送った時点で手がかりを引っ込める
  state.busy = true;
  stopArmedAt = Date.now() + STOP_GRACE_MS;
  syncSend();
  // 再試行では、失敗の知らせと、その前の同じ発言を片付けてから送り直す（同じ発言を並べない）。
  const failed = state.messages.findIndex((m) => m.retry === prompt);
  if (failed >= 0) {
    const repeated = state.messages[failed - 1]?.role === 'user' && state.messages[failed - 1].text === prompt;
    state.messages.splice(repeated ? failed - 1 : failed, repeated ? 2 : 1);
  }
  addMessage('user', prompt);
  // 返答は「送信した時点の作品と設計」に対するもの。待つ間に作品を開き直したり設計を変えたりした場合は適用しない。
  const basis = { work: state.work, spec: state.spec };
  const pending = { role: 'pending', text: '考えています…' };
  state.messages.push(pending);
  renderMessages();
  // 待っている間は、経過した秒数を出す（止まって見えないように）。長引いたら、止められることも伝える。
  const started = Date.now();
  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - started) / 1000);
    pending.text = seconds >= 10 ? `まだ応答を待っています（${seconds} 秒）。送信ボタンの位置の「止める」で取り消せます。` : `考えています…（${seconds} 秒）`;
    renderNote();
    for (const el of document.querySelectorAll('#messages .msg.pending')) el.textContent = pending.text;
  }, 1000);
  $('note').setAttribute('aria-busy', 'true'); // 秒数の更新を読み上げ続けない
  pendingRequest = new AbortController();

  let result = null;
  let failure = null;
  let cancelled = false;
  try {
    result = await api.generate(prompt, basis.spec, pendingRequest.signal);
    reachable();
  } catch (error) {
    if (error instanceof ApiError && error.code === 'cancelled') {
      cancelled = true;
    } else if (error instanceof ApiError && error.code === 'offline') {
      // サーバーに届かないときは、端末内の同じ決定論的ルールで処理して作業を止めない。
      state.online = false;
      const local = interpret(prompt, basis.spec);
      result = { ...local, reply: `${local.reply}\n（サーバーに接続できないため、端末内の簡易解釈で処理しました）` };
    } else {
      failure = error instanceof ApiError ? { code: error.code, text: error.message } : { code: 'unknown', text: '生成に失敗しました。' };
    }
  }
  clearInterval(timer);
  pendingRequest = null;
  $('note').removeAttribute('aria-busy');
  state.messages = state.messages.filter((m) => m.role !== 'pending');
  state.busy = false;
  syncSend();

  if (cancelled) {
    // 止めた指示は適用しない。実 API のときは、送信済みの処理がサーバー側で進むことがあるので、そのことも伝える。
    const billed = state.health?.provider?.billable ? '\n送信済みの処理はサーバー側で最後まで進み、利用量に数えられる場合があります。' : '';
    addMessage('system', `止めました。この指示は適用していません（形は変わっていません）。${billed}`, { retry: prompt, kind: 'unapplied' });
    return;
  }
  if (failure) {
    if (AI_STOP[failure.code]) {
      state.aiStop = { code: failure.code, budget: state.health?.budget ?? null };
      syncSend();
    }
    // 「もう一度試す」は、もう一度送れば通る見込みのあるときだけ。上限や設定による停止では、次にできることを示す。
    const next = NEXT_STEP[failure.code];
    addMessage('error', next ? `${failure.text}\n${next}` : failure.text, RETRYABLE.has(failure.code) ? { retry: prompt } : {});
    return;
  }
  if (result.budget && state.health) state.health.budget = result.budget;
  if (state.work !== basis.work || state.spec !== basis.spec) {
    // 別の作品や、編集後の設計へ古い返答を重ねない（別の作品の版として保存されるのを防ぐ）。
    addMessage('system', '返答を待つ間に作品または設計が変わったため、この返答は適用していません。', { retry: prompt, kind: 'unapplied' });
    renderHeader();
    return;
  }
  const applied = result.changed && applySpec(result.spec, { source: 'ai', prompt, reply: result.reply });
  // 変更点は AI の申告ではなく、適用前後の設計の差分から作る。
  // 形が変わらなかった返答（解釈できなかった・すでにその値）は、札で成功と見分けられるようにする。
  addMessage('assistant', result.reply, applied ? { rev: revision, changes: describeChanges(basis.spec, state.spec) } : { kind: 'unchanged' });
  // 返答が届いたら、回転の手がかりは引っ込める（モデルの下端や検証の知らせに重ね続けない）。回すまでは、次の起動でまた出す。
  $('gesture-hint').hidden = true;
  renderHeader();
}

// ---------------------------------------------------------------- 保存・書き出し

// シートに出す操作の結果。保存と書き出しで別々に持ち、シートを開き直すまで残す（トーストのように消えない）。
let saveNote = null; // { kind?: 'error' | 'caution', text }
let exportNote = null;

const latestSeq = () => state.work.versions[0]?.seq ?? null;
/** いま表示している形が、どの版に当たるか（保存・書き出しの対象の説明に使う）。 */
function versionText() {
  const seq = latestSeq();
  if (!state.work.id) return '下書き（未保存）';
  if (isDirty()) return seq ? `v${seq} から変更あり（未保存）` : '未保存の変更あり';
  return seq ? `v${seq}（保存済み）` : '保存済み';
}
const noteNodes = (note) => (note.kind ? [badge(note.kind), note.text] : [note.text]);

function renderOutput() {
  const dirty = !state.work.id || isDirty();
  const seq = latestSeq();
  const busy = state.saving || Boolean(state.exporting);
  // 対象: 作品名 / いまの状態 / 寸法。保存も書き出しも、ここに出ている形に対して行う。
  $('output-target').replaceChildren(h('b', {}, `「${displayTitle(state.spec)}」`), h('span', {}, versionText()), h('span', {}, sizeText(state.spec)));

  const status = $('output-status');
  status.replaceChildren(...(saveNote ? noteNodes(saveNote)
    : [!state.work.id ? 'まだ保存していません。保存すると、この形が最初の版（v1）として履歴に残ります。'
      : !dirty ? `いまの形は${seq ? ` v${seq} として` : ''}保存済みです。`
        : seq ? `保存すると、いまの形が v${seq + 1} として履歴に残ります（v${seq} も残ります）。` : '保存すると、いまの形が新しい版として履歴に残ります。']));
  status.setAttribute('role', saveNote?.kind === 'error' ? 'alert' : 'status');
  // 塗りのボタンは「いま必要な操作」のときだけ出す。保存済みなら書き出しの 2 行だけが残る。
  const save = $('save');
  save.hidden = !dirty;
  save.disabled = busy;
  save.textContent = state.saving ? '保存中…' : !state.work.id ? '最初の版（v1）として保存' : seq ? `v${seq + 1} として保存` : '新しい版として保存';

  const report = currentReport();
  const { text } = issueSummary(report);
  for (const [kind, name] of [['stl', 'STL'], ['glb', 'GLB']]) {
    const button = $(`export-${kind}`);
    const running = state.exporting === kind;
    button.disabled = busy || !report.exportable;
    button.setAttribute('aria-busy', String(running));
    button.querySelector('b').textContent = running ? `${name} を書き出し中…` : `${name} を書き出す`;
  }
  // 判定の言葉は検証タブ・キャンバスと同じ 3 段階。「OK」と言うのは問題が無いときだけ。
  $('output-quality').replaceChildren(...(!report.exportable ? [badge('error'), '問題が見つかったため、書き出せません。']
    : report.level === 'error' ? [badge('error'), `${text}。書き出せますが、このままでは印刷に失敗する可能性があります。`]
      : report.level === 'warn' ? [badge('caution'), `基本検証 OK（${text}）。`] : ['基本検証 OK。']));
  const result = $('output-result');
  result.hidden = !exportNote;
  result.replaceChildren(...(exportNote ? noteNodes(exportNote) : []));
  result.setAttribute('role', exportNote?.kind === 'error' ? 'alert' : 'status');
}

function openOutput() {
  saveNote = exportNote = null;
  renderOutput();
  $('output').showModal();
}

async function save() {
  if (state.saving || state.exporting) return; // 二重の保存・書き出し中の保存を防ぐ
  if (state.work.id && !isDirty()) { renderOutput(); return; }
  state.saving = true;
  saveNote = null;
  renderOutput();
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
    saveNote = { text: `「${work.name}」を v${work.versions[0].seq} として保存しました。` };
    exportNote = null; // 保存前に書き出した結果（「保存していない形」）を、保存済みの表示と並べない
    reachable();
    render();
  } catch (error) {
    if (error instanceof ApiError && error.code === 'not_found') {
      // サーバー側で作品が消えている場合は、新規作品として保存し直せるようにする。
      Object.assign(state.work, emptyWork()); // 履歴のスナップショットにも「作品が消えた」ことを反映する
      saveNote = { kind: 'error', text: '保存先の作品が見つかりません。下の保存ボタンをもう一度押すと、新しい作品として保存します。' };
      render();
    } else if (error instanceof ApiError && error.code === 'offline') {
      state.online = false;
      saveNote = { kind: 'error', text: 'サーバーに接続できないため、保存できませんでした。\n編集内容はこの端末に下書きとして残っています。接続後にもう一度保存してください。' };
      renderHeader();
    } else {
      saveNote = { kind: 'error', text: `${error.message || '保存に失敗しました。'}\n編集内容はこの端末に下書きとして残っています。` };
    }
  } finally {
    state.saving = false;
    renderOutput();
    // 保存ボタンが消えたときは、フォーカスをシート内に残す。
    if ($('output').open && $('save').hidden) $('close-output').focus({ preventScroll: true });
  }
}

async function exportModel(kind) {
  if (state.saving || state.exporting) return; // 二重の書き出しを防ぐ
  state.exporting = kind;
  exportNote = null;
  renderOutput();
  try {
    await new Promise((resolve) => setTimeout(resolve, 30)); // 「書き出し中」を先に描画させる
    // 書き出すのは、押した時点で表示している検証済みの設計（state.spec）そのもの。
    const spec = state.spec;
    const mesh = buildMesh(spec, 'export');
    const report = qualityReport(spec, mesh, printer());
    if (!report.exportable) {
      state.exporting = null;
      $('output').close();
      openDetails('quality');
      toast('問題が見つかったため、書き出しを中止しました。検証の内容を確認してください。', 'error');
      return;
    }
    const title = displayTitle(spec);
    const data = kind === 'stl' ? toStl(mesh) : toGlb(mesh, { color: spec.color, name: title });
    // ファイル名に、どの版の形か（保存していない形なら draft）を入れる。あとからファイルだけ見ても分かるように。
    const seq = latestSeq();
    const saved = Boolean(state.work.id && !isDirty() && seq);
    const filename = safeFileName(`${title}-${saved ? `v${seq}` : 'draft'}`, kind);
    const outcome = await deliverFile(filename, data, kind === 'stl' ? 'model/stl' : 'model/gltf-binary');
    if (outcome === 'cancelled') {
      exportNote = { text: '書き出しをキャンセルしました。ファイルは渡していません。' };
      return;
    }
    // 何を書き出したかを、ファイル名・寸法・面の数・どの版の形かで示す（印刷できるとは言わない）。
    const origin = saved ? `v${seq} と同じ形` : '保存していない形（下書き）';
    const { text: issues } = issueSummary(report);
    exportNote = {
      // 書き出しは成功しているので「エラー」とは言わない。検証に問題が残っていることは、札と文で示す。
      kind: { error: 'issue', warn: 'caution' }[report.level] ?? null,
      text: `${filename} を${report.level === 'error' ? `、検証の${issues}のまま` : ''}書き出しました。\n${sizeText(spec)} ・ ${report.metrics.triangles.toLocaleString('ja-JP')} 面 ・ ${origin}\n${issues ? `検証: ${issues}。` : ''}印刷前に Bambu Studio で確認してください。`,
    };
  } catch (error) {
    console.error(error);
    exportNote = { kind: 'error', text: '書き出しに失敗しました。ファイルは作られていません。もう一度試せます。' };
  } finally {
    state.exporting = null;
    if ($('output').open) {
      renderOutput();
      $('output-result').scrollIntoView({ block: 'nearest' });
    }
  }
}

// ---------------------------------------------------------------- コレクション

async function confirmDiscard() {
  if (!hasUnsavedWork()) return true;
  return confirmDialog('保存していない変更があります。\n破棄すると、いまの形は元に戻せません。', '変更を破棄する');
}

// 作品一覧の縮小表示。保存してある最新の版の設計から実メッシュを作り、画面と同じビューアで描く（絵や写真は使わない）。
// 見える位置に来た行だけ読み込み、作品の更新時刻ごとに覚えておく。
const thumbs = new Map(); // `${id}:${updatedAt}` → data URL | null（描けなかった）
let thumbViewer;
let thumbQueue = Promise.resolve();

function drawThumb(work) {
  const key = `${work.id}:${work.updatedAt}`;
  if (thumbs.has(key)) return Promise.resolve(thumbs.get(key));
  const job = thumbQueue.then(async () => {
    if (thumbs.has(key)) return thumbs.get(key);
    let url = null;
    try {
      if (thumbViewer === undefined) {
        const canvas = h('canvas', { class: 'thumb-canvas', 'aria-hidden': 'true' });
        document.body.append(canvas);
        thumbViewer = createViewer(canvas);
        if (!thumbViewer.available) { canvas.remove(); thumbViewer = null; }
      }
      if (thumbViewer) {
        const { work: full } = await api.getWork(work.id);
        const result = validateSpec(full.versions[0].spec);
        if (result.ok) {
          thumbViewer.setMesh(buildMesh(result.spec, 'preview'), result.spec.color);
          url = thumbViewer.snapshot();
        }
      }
    } catch { /* 縮小表示が出せなくても、一覧は名前と情報で使える */ }
    thumbs.set(key, url);
    return url;
  });
  thumbQueue = job.catch(() => {});
  return job;
}

let thumbObserver = null;
function watchThumb(frame, work) {
  thumbObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      thumbObserver.unobserve(entry.target);
      entry.target.load();
    }
  }, { root: $('collection'), rootMargin: '120px' });
  frame.load = async () => {
    const url = await drawThumb(work);
    if (url && frame.isConnected) frame.replaceChildren(h('img', { src: url, alt: '', width: 64, height: 64, decoding: 'async' }));
  };
  thumbObserver.observe(frame);
}

let actionWork = null; // 「この作品の操作」シートが指している作品

function openWorkActions(work, number) {
  actionWork = work;
  $('work-actions-meta').textContent = `No. ${number} ・ ${SHAPES[work.type]?.label ?? work.type} ・ ${work.versionCount} 版`;
  $('work-actions-title').textContent = work.name;
  $('work-actions').showModal();
}

async function openCollection() {
  const dialog = $('collection');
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
    $('new-work').hidden = !works.length; // 空のときは、下の「作品をつくる」1 つだけを見せる
    // まだ保存していない編集中の形は、一覧の前に 1 行で示す（一覧に無い理由が分かるように）。
    const draft = !state.work.id && hasUnsavedWork()
      ? h('button', { type: 'button', class: 'draft-row', onclick: () => dialog.close() },
        h('span', { class: 'label' }, '編集中 ・ 未保存の下書き'),
        h('span', {}, `${displayTitle(state.spec)} ・ ${sizeText(state.spec)}`))
      : '';
    if (!works.length) {
      $('work-list').replaceChildren(draft, h('div', { class: 'empty-state' },
        h('p', {}, '保存した作品はまだありません。'),
        h('p', { class: 'fine' }, '形をつくって「保存・書き出し」から保存すると、ここに並びます。'),
        h('button', { type: 'button', class: 'primary', id: 'empty-create', onclick: () => { dialog.close(); $('prompt').focus(); } }, '作品をつくる')));
    } else {
      $('work-list').replaceChildren(draft, ...works.map((work) => {
        const number = String(order.indexOf(work.id) + 1).padStart(3, '0');
        const current = work.id === state.work.id;
        const frame = h('span', { class: 'thumb', 'aria-hidden': 'true' });
        watchThumb(frame, work);
        return h('div', { class: current ? 'work current' : 'work' },
          h('button', { type: 'button', class: 'open', onclick: () => openWork(work.id) },
            frame,
            h('span', { class: 'work-text' },
              h('span', { class: 'label' }, `No. ${number}${current ? ' ・ 編集中' : ''}`),
              h('b', { class: 'work-title', 'data-dot': wantsDot(work.name) || null }, work.name),
              h('small', {}, [SHAPES[work.type]?.label ?? work.type, `最新 v${work.versionCount}`, formatDate(work.updatedAt)].join(' ・ ')))),
          // 削除は行に直接置かず、この作品の操作の中に入れる（誤って押さない・確認を挟む）。
          h('button', { type: 'button', class: 'icon-button more', 'aria-label': `${work.name} の操作`, 'aria-haspopup': 'dialog', onclick: () => openWorkActions(work, number) }, icon('more')));
      }));
    }
  } catch (error) {
    const offline = error instanceof ApiError && error.code === 'offline';
    if (offline) state.online = false;
    $('work-list').replaceChildren(h('div', { class: 'empty-state', role: 'alert' },
      h('p', {}, badge('error'), offline ? 'サーバーに接続できないため、作品一覧を表示できません。' : error.message),
      h('p', { class: 'fine' }, 'いま編集中の形は、この端末に下書きとして残っています。'),
      h('button', { type: 'button', class: 'link', onclick: openCollection }, 'もう一度読み込む')));
  }
  renderHeader();
}

async function openWork(id) {
  if (!(await confirmDiscard())) return;
  try {
    const { work } = await api.getWork(id);
    const latest = work.versions[0];
    const result = validateSpec(latest.spec);
    if (!result.ok) throw new ApiError('invalid_spec', '保存データが不正なため開けません。');
    Object.assign(state, {
      spec: result.spec, work: { id: work.id, versions: work.versions, savedJson: JSON.stringify(result.spec) },
      pendingAi: null, lastSource: 'manual', undo: [], redo: [],
      messages: [{ role: 'system', text: `「${work.name}」(v${latest.seq}) を開きました。` }],
      lastAction: null,
    });
    noteBase = state.spec;
    shapeMemory.clear();
    $('collection').close();
    closeDetails();
    render();
  } catch (error) {
    toast(error.message || '作品を開けませんでした。', 'error');
  }
}

async function deleteWork(work) {
  if (!(await confirmDialog(`「${work.name}」を削除しますか？\n保存した版（${work.versionCount} 件）もすべて消えます。この操作は取り消せません。`, 'この作品を削除する'))) return;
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
  const spec = { ...defaultSpec(state.spec.type), material: state.spec.material, color: state.spec.color };
  Object.assign(state, {
    spec, work: emptyWork(spec), pendingAi: null, lastSource: 'manual', lastAction: null, undo: [], redo: [],
    messages: [],
  });
  noteBase = state.spec;
  shapeMemory.clear();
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

// 全画面プレビュー: ヘッダーとドックを畳み、キャンバスだけにする。設計にも視点にも触れず、閉じれば元の画面に戻る。
let previewOpener = null;
let previewView = null;
function setPreview(on) {
  if (state.preview === on) return;
  if (on) {
    closeDetails();
    previewOpener = document.activeElement;
    previewView = viewer?.getView?.() ?? null; // 全画面の中で拡大・回転しても、閉じたら入る前の視点に戻す
  } else if (previewView) {
    viewer?.setView?.(previewView);
    previewView = null;
  }
  state.preview = on;
  $('app').toggleAttribute('data-preview', on);
  $('close-preview').hidden = !on;
  $('studio').inert = on;
  if (on) $('close-preview').focus({ preventScroll: true });
  else (previewOpener?.isConnected && previewOpener.offsetParent ? previewOpener : $('open-preview')).focus({ preventScroll: true });
}

/** 初めてのときだけ、回転と拡大の手がかりを出す。一度でも動かせば消し、以後は出さない。 */
function offerGestureHint() {
  if (state.hintSeen || !viewer?.available) return;
  const hint = $('gesture-hint');
  hint.textContent = GESTURE_HINT;
  hint.hidden = false;
  const done = () => {
    hint.hidden = true;
    state.hintSeen = true;
    savePrefs();
    for (const type of ['pointermove', 'wheel', 'keydown']) $('view').removeEventListener(type, moved);
  };
  const moved = (event) => {
    if (event.type === 'keydown' ? event.key.startsWith('Arrow') : event.type === 'wheel' || event.buttons || event.pointerType === 'touch') done();
  };
  for (const type of ['pointermove', 'wheel', 'keydown']) $('view').addEventListener(type, moved, { passive: true });
}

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
  // 数値を入力したまま「完了」を押すと、その値が先に確定する。通らなかったときは閉じずに理由を見せる
  // （閉じてしまうと、入れたはずの値が理由も無く消えたように見える）。もう一度押せば閉じる。
  let entryAtPress = false;
  $('close-details').addEventListener('pointerdown', () => { entryAtPress = Boolean(document.querySelector('.value-input')); });
  $('close-details').addEventListener('click', () => {
    const rejected = entryAtPress && !$('dims-error').hidden;
    entryAtPress = false;
    if (rejected) { $('dims-error').scrollIntoView({ block: 'nearest' }); return; }
    closeDetails();
  });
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
  $('output-quality-open').addEventListener('click', () => { $('output').close(); openDetails('quality'); });
  $('note-more').addEventListener('click', openNotes);
  radioKeys($('swatches'), (index) => applySpec({ ...state.spec, color: COLORS[index].hex }));
  radioKeys($('materials'), (index) => applySpec({ ...state.spec, material: Object.keys(MATERIALS)[index] }));

  // メニュー: 選んだら閉じてから実行する
  const menu = $('menu');
  const fromMenu = (id, action) => $(id).addEventListener('click', () => { menu.close(); action(); });
  $('open-menu').addEventListener('click', () => menu.showModal());
  $('close-menu').addEventListener('click', () => menu.close());
  fromMenu('menu-preview', () => setPreview(true));
  $('open-preview').addEventListener('click', () => setPreview(true));
  $('close-preview').addEventListener('click', () => setPreview(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.preview && !document.querySelector('dialog[open]')) { e.preventDefault(); setPreview(false); }
  });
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
  const actions = $('work-actions');
  $('close-work-actions').addEventListener('click', () => actions.close());
  $('work-open').addEventListener('click', () => { actions.close(); openWork(actionWork.id); });
  $('work-delete').addEventListener('click', () => { actions.close(); deleteWork(actionWork); });

  // 入力欄
  const prompt = $('prompt');
  const submit = () => {
    const text = prompt.value;
    if (!text.trim() || state.busy) return;
    // 上限で止まっている間は、打った文を消さずに、止まっていることを伝える（要求は出さない）。
    if (state.aiStop) { toast(AI_STOP[state.aiStop.code][1]); return; }
    prompt.value = '';
    prompt.style.height = '';
    // 送信ボタンは無効になるので、キーボード操作のフォーカスは入力欄へ戻す（タッチではキーボードを出し直さない）。
    if (document.activeElement === $('send')) prompt.focus({ preventScroll: true });
    sendPrompt(text);
  };
  // 返答待ちの間、送信ボタンは「止める」。Enter では止めない（打ち間違いで取り消さないように）。
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); if (state.busy) { if (Date.now() >= stopArmedAt) stopPending(); } else submit(); });
  prompt.addEventListener('focus', recheckAiStop);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) recheckAiStop(); });
  prompt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } // 変換確定の Enter では送らない
  });
  prompt.addEventListener('input', () => {
    prompt.style.height = '';
    prompt.style.height = `${Math.min(prompt.scrollHeight, 120)}px`;
    syncSend();
  });

  // 作品名の変更
  $('work-name').addEventListener('click', openRename);
  $('rename-cancel').addEventListener('click', () => $('rename').close());
  $('rename-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('rename-input').value.trim().slice(0, NAME_MAX);
    if (name && name !== state.spec.name) applySpec({ ...state.spec, name });
    $('rename').close();
  });

  // アプリを閉じる・切り替える瞬間に、待機中の下書きを確実に書き出す。
  const flush = () => { if (draftTimer) writeDraft(); };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  window.addEventListener('resize', () => { fitTitle(); syncNoteMore(); });
  window.addEventListener('online', checkHealth);
  window.addEventListener('offline', () => { state.online = false; renderHeader(); });

  // 数値を入力している行（項目名・入力欄・範囲の説明・スライダー）を、詳細シートの見えている範囲へ送る。
  // キーボードが出て見える高さが変わったあとに呼ぶ（出る前の位置合わせだけでは、行がキーボードの下に残る）。
  const keepEntryVisible = () => requestAnimationFrame(() => {
    const input = document.activeElement;
    if (!input?.classList?.contains('value-input')) return;
    (input.closest('.control') ?? input).scrollIntoView({ block: 'nearest' });
    window.scrollTo(0, 0);
  });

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
      keepEntryVisible();
    };
    visualViewport.addEventListener('resize', fit);
    visualViewport.addEventListener('scroll', () => { if ($('app').classList.contains('keyboard')) window.scrollTo(0, 0); });
  }
}

async function start() {
  viewer = createViewer($('view'), {
    onUnavailable: () => { $('webgl-fallback').hidden = false; $('view').hidden = true; },
    // 拡大してモデルが重ねた文字の下に来る倍率では、文字に地を敷く（既定の倍率では敷かない）。
    onView: (view) => $('app').toggleAttribute('data-zoomed', view.zoom > 1.15),
  });
  bind();
  loadPrefs();
  setTechnical(state.technical);
  const restored = loadDraft();
  setTab('dims');
  render();
  if (restored && hasUnsavedWork()) toast('前回の下書きを復元しました。');
  offerGestureHint();

  // テスト・診断用の読み取り専用フック。
  window.__form = {
    state: () => ({
      spec: structuredClone(state.spec), workId: state.work.id, dirty: isDirty(), versions: state.work.versions.length,
      online: state.online, busy: state.busy, mode: state.mode, tab: state.tab, technical: state.technical, preview: state.preview,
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
