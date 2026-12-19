// 画面本体。状態 (state) を 1 か所に持ち、変更のたびに必要な部分を描き直す。
// state.spec は常に検証済みの設計だけを保持する（不正な値は入口で弾く）。
//
// 画面の構成（DESIGN.md。構成は v2、色と操作の是正は v3）:
//   既定の画面 … ヘッダー / キャンバス（実メッシュに作品名・版・寸法を重ねる） / 下部ドック（最新のメモ・入力欄）。
//   編集シート … 形・寸法（スライダーと数値入力）・素材と色・検証・履歴。キャンバスを見たまま調整する。
//                 新しい設計モデル（version 2）の細かな項目は、ここで折りたたんで段階的に見せる。
//   制作メモ … 会話の全文と、指示ごとの変更点（変更前 → 変更後）。既定の画面には最新の 1 件だけを出す。
//   保存・書き出し … 入口は 1 つ。中では「版として保存」と「ファイルに書き出す」を分けて示す（STL / 3MF / GLB）。
//   メニュー … 元に戻す・やり直す・視点・全画面・技術表示・名前の変更・新しい作品。
//   作品一覧 … 保存した作品とサンプルの一覧（独立した画面）。実メッシュの縮小表示つき。
import { api, ApiError } from './api.js';
import { createViewer } from './viewer.js';
import { deliverFile, exportVersion, safeFileName } from './deliver.js';
import { aiStopBlocks, makeAiStop } from './ai-stop.js';
import { hydrateIcons, icon } from './icons.js';
import { readReferenceImage } from './attach.js';
import { SHAPES, SHAPE_TYPES } from '/shared/shapes/index.js';
import { COLORS, MATERIALS, NAME_MAX, defaultSpec, snap, validateSpec } from '/shared/spec.js';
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
import { numberEntry } from './numeric.js';
import { changeText, describeChanges } from './changes.js';
import { createCompare, makeImageResult } from './compare.js';
import { STALE_DIMS_TEXT, createMeshOps, dockParts, sizeText as sizingText, stageLabel } from './mesh-ops.js';
import { createAssetList } from './asset-list.js';
import { TEXT as MESH_WORKS_TEXT, SAVE_TEXT_SET, saveOutcome, assetFailureText, badDataText, findWorkFor, BROKEN_HEAD_TEXT, headState, historyView, leaveText, loadWorkById, mismatchNote, openFailureText, readRestateOffer, readMeshVersions, readMeshWork, readMeshWorkList, readSaved, renderMeshWorkRows, RESTATE_TEXT, restateReread, staleNotice, restateMarkOutcome, restateSavedText, restatePending, restateVerifiable, restateVerifyResult, restateVerifySend, leaveNoticeKind, foreignCheckTarget, foreignCheckSend, foreignCheckResult, restateView, saveFailure, saveStanding, saveView, savedText, verifiedText, workContext, workFromRaw, workNote } from './mesh-works.js';
import { GEN_STATIC_NOTE, STAGE_SUBTITLE_SHORT, createGenSheet, dockStatusParts, genLinkOffered, resultCostLine, sizeLine, stageSubtitle } from './gen.js';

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
const PROMPT_PLACEHOLDER = '形や寸法を伝える…'; // index.html の placeholder と同じ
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
// 画像つきの要求が予算で止まったときは、画像を外した要求なら通る場合がある（判定はサーバー）。回復の道を案内に添える。
const IMAGE_BUDGET_HINT = '参考画像を外すと、文章だけの指示は送れる場合があります。';
const NEXT_STEP_IMAGE_BUDGET = `次にできること: ${STILL_USABLE}${IMAGE_BUDGET_HINT}（画像を付けたまま送っても結果は変わりません）`;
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
let savingWork = null; // いま保存の応答を待っている作品の入れ物（state.saving が真の間だけ）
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
  partId: 'body', // 詳細シートで編集している部品（複数部品の作品のとき）
  openGroups: new Set(), // 詳細シートで開いている項目のまとまり
  attachment: null, // 次の指示に添える参考画像 { mediaType, data, url }。端末内で縮小済み。保存はしない
  kernel: 'loading', // 形状カーネル（WASM）の状態: 'loading' | 'ready' | 'failed'
};

/** いま要求を出すと止められるか（画像つきの予算停止は、画像を外した要求ならサーバーに任せる）。 */
const aiBlocked = () => aiStopBlocks(state.aiStop, Boolean(state.attachment));
/** 止まっている理由の文。画像つきの予算停止では、画像を外せば送れる場合があることを添える。 */
const aiStopText = () => `${AI_STOP[state.aiStop.code][1]}${state.aiStop.code === 'budget_exceeded' && state.aiStop.image ? ` ${IMAGE_BUDGET_HINT}` : ''}`;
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

/** 検証が実測した外寸（幅 × 奥行き × 高さ）。軸の記号と単位を必ず付ける。 */
const boundsText = (dimensions) => `W ${dimensions[0]} × D ${dimensions[1]} × H ${dimensions[2]} mm`;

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
function toast(text, kind = 'info', { alert = false } = {}) {
  const el = $('toast');
  // モーダルは最前面レイヤーに描かれるため、開いているときはその中へ移して隠れないようにする。
  const open = [...document.querySelectorAll('dialog[open]')].pop();
  (open || document.body).append(el);
  el.replaceChildren(...(kind === 'info' ? [text] : [badge(kind), text]));
  el.className = kind === 'info' ? 'toast' : `toast ${kind}`;
  el.setAttribute('role', kind === 'error' || alert ? 'alert' : 'status');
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
  // 保存済み（id あり）、または最初の保存の応答を待っている下書き（いま保存中の入れ物そのもの）のときに分ける。
  // 保存中でも別の下書きへ替わっていれば（savingWork と違う）、分けない。
  const waitingFirstSave = state.saving && state.work === savingWork;
  if ((fresh || typeChanged) && (state.work.id || waitingFirstSave)) {
    const original = displayTitle(state.spec);
    // 最初の保存の応答待ち（id なし）の元の作品は、まだどこにも保存されていない。「保存済み」と書かないよう forkedFrom を付けない。
    const unsaved = waitingFirstSave && !savingWork.id;
    state.work = emptyWork(null, unsaved ? null : original);
    addMessage('system', unsaved
      ? `形が変わったので、新しい作品として始めました（元の「${original}」は保存の応答を待っています）。`
      : `形が変わったので、新しい作品として始めました（元の「${original}」は保存済みのままです）。`);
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
let meshOps = null; // 模擬の形の大きさ・加工のパネル（mesh-ops.js。設計の状態には触れない）
let assetList = null; // 生成したメッシュの一覧（asset-list.js。読むだけ）
let gen = null; // 生成方式の提案のシート（gen.js。設計の状態には触れない）
let compare = null; // 参考画像と形の見比べ（compare.js。メモリ上の画像と観察だけを読む）
let compareHold = false; // 送信の応答を適用している間だけ、見比べの更新を保留する（添付を外してから画像の結果を持つまでの途中で閉じない）

function render() {
  renderHeader();
  renderViewer();
  renderControls();
  renderMaterial();
  renderHistory();
  renderMessages();
  if (!compareHold) compare?.refresh();
  scheduleQuality();
  saveDraft();
}

/** サーバーの無い版（端末内モック）か。 */
const isDeviceStorage = () => state.health?.storage === 'device';

function saveStateText() {
  if (saveUnsure()) return '保存の結果を未確認'; // 書かれている場合があるので、未保存とは言い切らない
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
  // 版の表示は状態込み: 下書き / 保存済みの版 / 保存済みの版から変更あり / 保存の結果を未確認（書かれている場合があるので言い切らない）。
  const changed = Boolean(seq) && isDirty();
  const unsure = saveUnsure();
  $('version-mark').textContent = unsure ? (seq ? `V.${String(seq).padStart(2, '0')} ・ 未確認` : '未確認') : !seq ? 'Draft' : `V.${String(seq).padStart(2, '0')}${changed ? ' ・ 変更あり' : ''}`;
  $('version-mark').setAttribute('aria-label', unsure ? (seq ? `保存済みの版 ${seq}。その後の保存の結果を未確認` : '保存の結果を未確認') : !seq ? '未保存の下書き' : changed ? `保存済みの版 ${seq} から変更あり（未保存）` : `保存済みの版 ${seq}`);
  $('work-name').textContent = title;
  $('work-name').toggleAttribute('data-dot', wantsDot(title));
  $('work-name').setAttribute('aria-label', `${title}。作品名を変更`);
  fitTitle();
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
    detail.textContent = `${state.health.notice} ${GEN_STATIC_NOTE}`;
  }
  gen?.refresh(); // AI の返答待ちが変わったら、シートの「模擬の形を表示」を出し入れする
  $('menu-gen').hidden = !state.health || isDeviceStorage(); // 生成方式の提案はサーバー版だけ（灰色の押せないボタンは置かない）
  // 上限で止まっている間は、文を打っても手で寸法を変えても、状態の行から停止が分かるようにする。
  if (aiBlocked()) {
    ai.textContent += ' · AI 停止中';
    detail.textContent = `${aiStopText()} ${detail.textContent}`;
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
// 値そのものがボタンで、押すと数値を直接入力できる。ui は表示上の項目（key = 部品の id）。
function showValue(ui, value) {
  const unit = ui.unit ?? '';
  $(`o-${ui.key}`).replaceChildren(String(value), unit ? h('small', {}, unit) : '');
  $(`o-${ui.key}`).setAttribute('aria-label', `${ui.label} ${value}${unit}。押して数値を入力`);
  $(`p-${ui.key}`).setAttribute('aria-valuetext', `${value}${unit}`);
}

/** 寸法の入力が通らなかった理由を、その項目のすぐ下に出す（null で消す）。 */
function reportDims(ui, message) {
  const notice = $('dims-error');
  if (!message) { notice.hidden = true; return; }
  notice.replaceChildren(badge('caution'), message);
  $(`p-${ui.key}`).after(notice);
  notice.hidden = false;
  notice.scrollIntoView({ block: 'nearest' });
}

let viewerType = null;
function renderViewer({ clearMissing = false } = {}) {
  if (genShown) return; // 模擬の形を見ている間は、設計のメッシュで上書きしない（戻るときに描き直す）
  const built = previewOf(state.spec);
  // 形状カーネルを待つ間・読み込めなかったときは、理由をキャンバスに出す（古い形を黙って見せ続けない）。
  const note = $('stage-note');
  note.hidden = Boolean(built.design);
  note.textContent = built.waiting ? '形を準備しています…' : built.problem ?? '';
  if (!viewer?.available) return;
  $('view').classList.toggle('stale', !built.design);
  if (!built.design) {
    if (clearMissing) viewer.clearMesh(); // 設計の形がまだ無いなら、直前まで見ていた模擬の形を残さない
    return;
  }
  viewer.setMesh(built.design.display, state.spec.color);
  // 形の種類が変わったら視点を既定に戻す（拡大したままだと、新しい形の全体が見えない）。
  const kind = isModel(state.spec) ? 'model' : state.spec.type;
  if (viewerType !== null && viewerType !== kind) viewer.resetView();
  viewerType = kind;
}

/**
 * スライダー 1 本（値の表示を押すと数値を直接入力できる）。read は「設計からこの値を読む」、
 * write は「いまの設計の、この値だけを差し替えた候補」を返す。成立しない値は適用せず、直前の有効な形を表示したまま理由を示す。
 * coalesce: 形の生成が重い設計では、1 フレームに 1 回だけ作り直す（指の動きに描画が追いつくように）。
 * view: 表示上の単位の換算（百分率など）。
 */
function slider(id, field, label, read, write, { coalesce = false, view = null } = {}) {
  const scale = view?.scale ?? 1;
  const toUi = (value) => Number((value * scale).toFixed(6));
  const fromUi = (value) => Number((value / scale).toFixed(6));
  const ui = { ...field, key: id, label, min: toUi(field.min), max: toUi(field.max), step: toUi(field.step), unit: view ? view.unit : field.unit };
  const input = h('input', { type: 'range', id: `p-${id}`, min: field.min, max: field.max, step: field.step });
  let editing = false;
  let frame = 0;
  let rejected = null; // 適用されなかった値と理由（指を離したあとも理由を残すため）
  // タッチでは、つまみを掴んだときだけ値を変える。軌道の上から始めた操作（一覧のスクロールなど）で値を飛ばさない。
  let gesture = null; // { ignore, before }
  const unitOf = (value) => `${toUi(value)}${ui.unit ?? ''}`;
  input.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'touch') { gesture = null; return; }
    const box = input.getBoundingClientRect();
    const ratio = (read(state.spec) - field.min) / (field.max - field.min);
    const thumb = box.left + 12 + ratio * (box.width - 24);
    gesture = { ignore: Math.abs(event.clientX - thumb) > 28, before: null };
  });
  // スクロールに切り替わったら、その操作で変わった値を取り消す（履歴にも残さない）。
  input.addEventListener('pointercancel', () => {
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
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
  const apply = () => {
    frame = 0;
    const value = snap(Number(input.value), field);
    const candidate = admit(write(state.spec, value));
    // 数値の表示は、適用されている値だけを出す（キャンバス・設計と食い違わせない）。
    showValue(ui, toUi(candidate.ok ? value : read(state.spec)));
    if (!candidate.ok) {
      // 成立しない組み合わせは適用しない。直前の有効な形を表示したまま理由を示す。
      rejected = { value, reason: candidate.message };
      reportDims(ui, `${rejected.reason}（この値は適用していません）`);
      return;
    }
    rejected = null;
    reportDims(ui, null);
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
  };
  input.addEventListener('input', () => {
    if (gesture?.ignore) return; // 値は変えない。指を離したとき（change）につまみを元の位置へ戻す
    if (!coalesce) { apply(); return; }
    frame ||= requestAnimationFrame(apply);
  });
  input.addEventListener('change', () => {
    if (frame) { cancelAnimationFrame(frame); apply(); }
    editing = false;
    gesture = null;
    renderNote();
    // 適用されなかった値はスライダーを有効な値へ戻す。戻した理由は、次に値を変えるまで残す。
    if (rejected) reportDims(ui, `${rejected.reason}（${unitOf(rejected.value)} は適用せず、${unitOf(read(state.spec))} に戻しました）`);
    rejected = null;
    renderControls();
  });
  /** 数値入力で確定した値を適用する。形として成立しなければ理由を返し、設計は変えない。 */
  const commitEntry = (entered) => {
    const value = snap(fromUi(entered), field);
    const candidate = admit(write(state.spec, value));
    if (!candidate.ok) return `${candidate.message}（${entered}${ui.unit ?? ''} は適用せず、元の値に戻しました）`;
    if (read(candidate.spec) === read(state.spec)) return null;
    pushUndo(); // 入力 1 回が、元に戻せる 1 手
    state.spec = candidate.spec;
    state.lastSource = 'manual';
    state.lastAction = 'manual';
    render();
    return null;
  };
  const value = h('button', { type: 'button', class: 'value', id: `o-${id}` });
  numberEntry(value, { field: ui, read: () => toUi(read(state.spec)), commit: commitEntry, report: (message) => reportDims(ui, message) });
  // 設計の値を、つまみと数字の表示へ反映する
  sliderViews.push(() => {
    const current = read(state.spec);
    input.value = current;
    showValue(ui, toUi(current));
  });
  return h('div', { class: 'control' }, h('label', { for: `p-${id}` }, label), value, input);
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

// 操作部品の反映: 設計の値をスライダーへ戻す関数の一覧と、押された状態を反映する選択肢（作り直すたびに空にする）。
let sliderViews = [];
let modelChoices = [];

function renderControls() {
  const model = isModel(state.spec);
  const signature = controlsSignature(state.spec);
  if (state.controlsType !== signature) {
    state.controlsType = signature;
    $('type-row').hidden = model;
    $('controls').hidden = model;
    $('model-controls').hidden = !model;
    $('controls').before($('dims-error')); // 項目の下へ移してある通知を、作り直しで失わない
    $('dims-error').hidden = true;
    sliderViews = [];
    if (model) buildModelControls(); else buildShapeControls();
  }
  renderPressed();
  for (const view of sliderViews) view();
}

/** 旧形式（鉢カバー・トレー・受け皿）の操作: 形の切り替え、模様のプリセット、寸法のスライダー。 */
function buildShapeControls() {
  const shape = SHAPES[state.spec.type];
  $('model-controls').replaceChildren();
  $('type-switch').replaceChildren(...SHAPE_TYPES.map((type) => h('button', {
    type: 'button', 'data-type': type, onclick: () => switchType(type),
  }, SHAPES[type].label)));
  $('preset-row').hidden = !shape.presets.length;
  $('preset-label').textContent = state.spec.type === 'planter' ? '模様' : 'サイズ';
  $('presets').replaceChildren(...shape.presets.map((preset) => h('button', {
    type: 'button', 'data-preset': preset.id,
    onclick: () => !presetActive(preset) && applySpec({ ...state.spec, params: { ...state.spec.params, ...preset.params } }),
  }, preset.label)));
  $('controls').replaceChildren(...shape.fields.map((field) => slider(field.key, field, field.label,
    (spec) => spec.params[field.key], (spec, value) => ({ ...spec, params: { ...spec.params, [field.key]: value } }))));
}

/** 変更操作（shared/model/edit.js）を 1 回の編集として適用する。成立しなければ理由を出して何も変えない。 */
function editModel(changes) {
  let next;
  try { next = applyChanges(state.spec, changes).model; } catch (error) { toast(error.message, 'error'); return; }
  applySpec(next);
}

const percent = { scale: 100, unit: '%' }; // 0〜1 の値を百分率で見せる

/**
 * 新しい設計モデルの操作。よく触る項目（模様・幅・奥行き・高さ）だけを最初に出し、
 * 輪郭・断面・厚み・加工は折りたたんでおく（開いた状態は作り直しても保つ）。
 */
function buildModelControls() {
  const spec = state.spec;
  const part = activePart(spec);
  const base = part.id;
  modelChoices = [];
  $('preset-row').hidden = true;
  $('controls').replaceChildren();

  const S = (path, label = null, view = null) => {
    const field = fieldAt(spec, path);
    const id = path.replaceAll('.', '-');
    return slider(id, field, label ?? field.label, (current) => getAt(current, path), (current, value) => setAt(current, path, value), { coalesce: true, view });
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
  note.replaceChildren(h('span', { class: 'note-pill' }, text));
  note.dataset.level = report.level; // 問題（書き出せない）は塗り、注意は下線。形で重さを分ける
  note.setAttribute('aria-label', `検証: ${text}。内容を確認`);
  $('tab-quality').textContent = issues.length ? `検証（${issues.length}）` : '検証';

  const title = { ok: '基本検証 OK', warn: '基本検証 OK（注意あり）', error: '問題があります' }[report.level];
  const m = report.metrics;
  const metric = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value));
  const mark = (level) => h('span', { class: `mark ${level}`, 'aria-label': LEVEL_WORD[level], role: 'img' }, LEVEL_MARK[level]);
  // 根拠の種類: 実測 = 書き出すメッシュそのものを測った値 / 推定 = 仮定を置いて計算した値。
  const basis = (check) => check.basis && h('small', { class: 'basis' }, check.basis === 'measured' ? '実測' : '推定');
  const estimated = Boolean(report.estimates?.length);
  const checkList = (checks) => h('ul', { class: 'checks' }, ...checks.map((c) => h('li', { 'data-level': c.level, 'data-check': c.id },
    mark(c.level),
    h('div', {}, h('b', {}, c.label, basis(c)), h('span', {}, c.detail)))));
  const passed = report.checks.filter((c) => c.level === 'ok');
  $('quality').replaceChildren(
    h('div', { class: 'verdict', id: 'verdict', 'data-level': report.level },
      mark(report.level),
      h('div', {}, h('b', {}, title), h('p', { class: 'fine' }, report.disclaimer))),
    // 確認が必要な項目（問題・注意）を判定のすぐ下に置く。問題のなかった項目は、その下にまとめる。
    issues.length ? h('h3', {}, `確認が必要な項目（${issues.length} 件）`) : '',
    issues.length ? checkList([...issues].sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1))) : '',
    m ? h('dl', { class: 'metrics' },
      metric(estimated ? '外寸（実測）' : '外寸', boundsText(m.dimensions)),
      m.minWall != null && metric('最小肉厚（実測・標本）', `${m.minWall} mm`),
      metric(estimated ? '重さの上限（推定）' : `重さの目安（${MATERIALS[state.spec.material].label}・壁を 100% 充填）`, `約 ${m.weightG} g`),
      metric(estimated ? '材料体積（実測）' : '材料体積', `${m.volumeCm3} cm³`),
      metric('三角形数（書き出し時）', m.triangles.toLocaleString('ja-JP'))) : '',
    ...(report.estimates ?? []).map((line) => h('p', { class: 'fine estimate' }, line)),
    h('h3', {}, `問題のなかった項目（${passed.length} 件）`),
    checkList(passed),
    report.unverified.length ? h('h3', {}, '検査していない項目') : '',
    report.unverified.length ? h('ul', { class: 'unverified' }, ...report.unverified.map((item) => h('li', {}, item))) : '',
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
    message.thumb && (compare?.wrapThumb(message, h('img', { class: 'msg-thumb', src: message.thumb, alt: '添付した参考画像' }), () => $('notes').close()) ?? h('img', { class: 'msg-thumb', src: message.thumb, alt: '添付した参考画像' })),
    message.changes?.length > 0 && changeList(message.changes),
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
  const drift = state.spec !== noteBase && latest?.role !== 'pending' ? describeChanges(noteBase, state.spec, isAutoNamed) : [];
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
      else if (latest === state.messages.at(-1) && genLinkOffered({ message: latest, online: state.online === true, device: isDeviceStorage() })) action = ['方式を見る', () => gen?.open({ from: 'note', prompt: latest.prompt }), 'この指示に合う生成方式を見る'];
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
  // 見比べとは同時に開かない。見比べの中にあった焦点は、閉じた後の戻り先にしない（「編集」へ戻す）。
  const active = document.activeElement;
  compare?.close({ focus: false });
  if (state.mode !== 'details') detailsOpener = $('compare').contains(active) ? null : active;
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
    if (state.health.storageWarning) toast(state.health.storageWarning, 'error'); // プレビュー版で保存領域が使えないとき
    state.quality = null; // 造形範囲が変わり得るので検証をやり直す
    scheduleQuality();
  } catch {
    state.online = false;
  }
  renderHeader();
  renderNote(); // 文脈リンク（方式を見る）は、接続の状態に合わせる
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
  const stopShown = aiBlocked();
  if (stopShown !== stopRendered) { stopRendered = stopShown; renderHeader(); }
  send.disabled = !state.busy && (!prompt.value.trim() || stopShown);
  prompt.placeholder = stopShown ? AI_STOP[state.aiStop.code][0] : PROMPT_PLACEHOLDER;
}

const STOP_GRACE_MS = 1000;
let stopArmedAt = 0;
let stopRendered = false; // 状態の行に「停止中」を出しているか
let sendingAttachment = null; // いま送っている添付（見比べの「送信中」の判定。送り終えたら外す）
let pendingRequest = null; // 返答待ちの指示を止めるための AbortController
const stopPending = () => pendingRequest?.abort();

/** 上限で止まっている場合に、解除されたかをサーバーに確かめる（入力欄に触れたとき・画面に戻ったとき）。 */
async function recheckAiStop() {
  if (!state.aiStop || !(await checkHealth())) return;
  if (!aiStillStopped(state.health?.budget)) state.aiStop = null;
  syncSend();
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
  syncSend();
}

async function attachFile(file) {
  if (!file) return;
  try {
    const image = await readReferenceImage(file);
    clearAttachment();
    state.attachment = image;
    renderAttachment();
    syncSend();
    const vision = state.health?.provider.vision === true;
    toast(vision ? '参考画像を添えました。指示と一緒に送ります。' : '参考画像を添えました。\nいまはモック応答のため、画像は解析されません（文章の指示だけを反映します）。');
  } catch (error) {
    toast(error.message || 'この画像は読み込めませんでした。', 'error');
  }
}

// どの終わり方（成功・形が変わらない・適用されない・失敗・オフライン・中断）でも、開いている見比べの表示を更新する。
let sendBasis = null; // 返答待ちの要求が基準にしている { work, spec }（保存が自動の名前を置き換えたとき追従させる）
async function sendPrompt(text) {
  try { return await sendPromptInner(text); } finally { compareHold = false; compare?.refresh(); }
}

async function sendPromptInner(text) {
  const prompt = text.trim();
  if (!prompt || state.busy) return;
  if (aiBlocked()) {
    // 止まっている間は要求を出さず、止まっていることと、いまできることを返す。
    toast(aiStopText());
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
  const attachment = state.attachment;
  sendingAttachment = attachment;
  addMessage('user', prompt, attachment ? { thumb: attachment.url } : {});
  const userMessage = state.messages.at(-1);
  let usedLocal = false; // サーバーに届かず、端末内で処理した（画像は送っていない）
  // 返答は「送信した時点の作品と設計」に対するもの。待つ間に作品を開き直したり設計を変えたりした場合は適用しない。
  const basis = { work: state.work, spec: state.spec };
  sendBasis = basis;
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
    result = await api.generate(prompt, basis.spec, pendingRequest.signal, attachment ? { mediaType: attachment.mediaType, data: attachment.data } : null);
    reachable();
  } catch (error) {
    if (error instanceof ApiError && error.code === 'cancelled') {
      cancelled = true;
    } else if (error instanceof ApiError && error.code === 'offline') {
      // サーバーに届かないときは、端末内の同じ決定論的ルールで処理して作業を止めない。
      state.online = false;
      usedLocal = true;
      try {
        const local = respond(prompt, basis.spec);
        const notes = ['（サーバーに接続できないため、端末内の簡易解釈で処理しました）', attachment && '参考画像は送信していません。'].filter(Boolean);
        result = { ...local, created: local.changed && local.plan ? local.plan.start !== 'current' : false, reply: `${local.reply}\n${notes.join('')}` };
      } catch {
        failure = { code: 'local', text: state.kernel === 'ready' ? '端末内での解釈に失敗しました。' : 'サーバーに接続できず、端末内の処理に必要な部品もまだ読み込めていません。接続を確認して、もう一度試してください。' };
      }
    } else {
      failure = error instanceof ApiError ? { code: error.code, text: error.message } : { code: 'unknown', text: '生成に失敗しました。' };
    }
  }
  clearInterval(timer);
  if (sendBasis === basis) sendBasis = null;
  sendingAttachment = null;
  const released = Boolean(attachment) && state.attachment !== attachment; // 待つ間に外された（URL は解放済み）。見比べには残さない
  pendingRequest = null;
  $('note').removeAttribute('aria-busy');
  state.messages = state.messages.filter((m) => m.role !== 'pending');
  state.busy = false;
  syncSend();
  gen?.refresh(); // 返答が成功・失敗・中断のどれで終わっても、開いている生成シートの「AI の返答を待っています」を解く

  if (cancelled) {
    // 止めた指示は適用しない。実 API のときは、送信済みの処理がサーバー側で進むことがあるので、そのことも伝える。
    const billed = state.health?.provider?.billable ? '\n送信済みの処理はサーバー側で最後まで進み、利用量に数えられる場合があります。' : '';
    if (attachment && !released) userMessage.imageResult = { cancelled: true }; // 届いた可能性があるので「未送信」とは言わない
    addMessage('system', `止めました。この指示は適用していません（形は変わっていません）。${billed}`, { retry: prompt, kind: 'unapplied' });
    return;
  }
  if (failure) {
    if (attachment && !released) userMessage.imageResult = { failed: true, code: failure.code }; // 画像は付いたまま（見比べ画面の「送信できませんでした」）
    if (AI_STOP[failure.code]) {
      state.aiStop = makeAiStop(failure.code, state.health?.budget, attachment);
      syncSend();
    }
    // 「もう一度試す」は、もう一度送れば通る見込みのあるときだけ。上限や設定による停止では、次にできることを示す。
    const next = failure.code === 'budget_exceeded' && attachment ? NEXT_STEP_IMAGE_BUDGET : NEXT_STEP[failure.code];
    addMessage('error', next ? `${failure.text}\n${next}` : failure.text, RETRYABLE.has(failure.code) ? { retry: prompt } : {});
    return;
  }
  state.aiStop = null; // 通ったので、止まっていた理由（画像つきの予算停止）は解けている
  // 送った画像は 1 回かぎり。会話の縮小画像は残すので、URL は解放しない。
  compareHold = true; // 添付を外してから keepImage までの描き直しでは、見比べを更新しない（終わりに sendPrompt が更新する）
  if (attachment && state.attachment === attachment) clearAttachment({ keepUrl: true });
  if (result.budget && state.health) state.health.budget = result.budget;
  // 見比べ用に、画像の応答と、そのときの設計（参照だけ）を会話の 1 件にメモリ上で持つ。下書きには入れない。
  const keepImage = (spec) => { if (attachment && !released) userMessage.imageResult = makeImageResult(result.image, { local: usedLocal || isDeviceStorage(), spec }) ?? undefined; };
  if (state.work !== basis.work || state.spec !== basis.spec) {
    // 別の作品や、編集後の設計へ古い返答を重ねない（別の作品の版として保存されるのを防ぐ）。
    keepImage(basis.spec); // 画像を送った時点の設計（いまの設計とは違う）
    addMessage('system', '返答を待つ間に作品または設計が変わったため、この返答は適用していません。', { retry: prompt, kind: 'unapplied' });
    renderHeader();
    return;
  }
  const applied = result.changed && applySpec(result.spec, { source: 'ai', prompt, reply: result.reply.slice(0, 2000), fresh: result.created === true });
  if (applied && result.created) state.partId = 'body';
  keepImage(state.spec);
  // 変更点は AI の申告ではなく、適用前後の設計の差分から作る。
  // 形が変わらなかった返答（解釈できなかった・すでにその値）は、札で成功と見分けられるようにする。
  // 実際の AI が画像から読み取った特徴は、確度（分かる・推測・分からない）を付けて見せる。
  const seen = (result.image?.observations ?? []).map((o) => `・${o.feature}: ${o.value}（${CERTAINTY_LABEL[o.certainty] ?? o.certainty}）`);
  const reply = seen.length ? `${result.reply}\n画像から読み取った特徴:\n${seen.join('\n')}` : result.reply;
  addMessage('assistant', reply, applied ? { rev: revision, changes: describeChanges(basis.spec, state.spec, isAutoNamed) } : { kind: 'unchanged', prompt });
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
  // 保存済みの内容と同じで、未確認の試行だけが残るとき: 保存済みの版と、その後の未確認を並べて言う
  if (saveUnsure() && state.work.id && seq && !isDirty()) return `v${seq}（保存済み） ・ その後の保存を未確認`;
  if (saveUnsure()) return '保存の結果を未確認';
  if (!state.work.id) return '下書き（未保存）';
  if (isDirty()) return seq ? `v${seq} から変更あり（未保存）` : '未保存の変更あり';
  return seq ? `v${seq}（保存済み）` : '保存済み';
}
// repeat: 同じ文でも読み上げが起きるよう、文の要素を新しく作って入れ替える
const noteNodes = (note) => (note.kind ? [badge(note.kind), note.text] : [note.repeat ? h('span', {}, note.text) : note.text]);

function renderOutput() {
  // 結果を確かめていない保存があるあいだは、未保存とも版の番号とも言い切らない（サーバーには書かれている場合がある）
  const unsure = saveUnsure();
  const dirty = !state.work.id || isDirty() || unsure;
  const seq = latestSeq();
  const busy = state.saving || Boolean(state.exporting);
  // 対象: 作品名 / いまの状態 / 寸法。保存も書き出しも、ここに出ている形に対して行う。
  $('output-target').replaceChildren(h('b', {}, `「${displayTitle(state.spec)}」`), h('span', {}, versionText()), h('span', {}, sizeText(state.spec)));

  const status = $('output-status');
  status.replaceChildren(...(saveNote ? noteNodes(saveNote)
    : [unsure ? '前回の保存の結果はまだ確かめていません。保存を押すと、先に確かめます。'
      : !state.work.id ? 'まだ保存していません。保存すると、この形が最初の版（v1）として履歴に残ります。'
        : !dirty ? `いまの形は${seq ? ` v${seq} として` : ''}保存済みです。`
          : seq ? `保存すると、いまの形が v${seq + 1} として履歴に残ります（v${seq} も残ります）。` : '保存すると、いまの形が新しい版として履歴に残ります。']));
  status.setAttribute('role', saveNote?.kind === 'error' || saveNote?.alert ? 'alert' : 'status');
  // 塗りのボタンは「いま必要な操作」のときだけ出す。保存済みなら書き出しの 2 行だけが残る。
  const save = $('save');
  save.hidden = !dirty;
  save.disabled = busy;
  save.textContent = state.saving ? '保存中…' : unsure ? '確かめて保存' : !state.work.id ? '最初の版（v1）として保存' : seq ? `v${seq + 1} として保存` : '新しい版として保存';

  const report = currentReport();
  const { text } = report ? issueSummary(report) : { text: '' };
  // 検証の結果が出るまでは書き出せない（検証していない形を出さない）。結果が届くと renderQuality から描き直される。
  for (const [kind, name] of [['stl', 'STL'], ['3mf', '3MF'], ['glb', 'GLB']]) {
    const button = $(`export-${kind}`);
    const running = state.exporting === kind;
    button.disabled = busy || !report?.exportable;
    button.setAttribute('aria-busy', String(running));
    button.querySelector('b').textContent = running ? `${name} を書き出し中…` : `${name} を書き出す`;
  }
  $('export-stl-note').textContent = isModel(state.spec) && state.spec.parts.length > 1 ? '印刷用。部品を並べた 1 ファイル、単位 mm（色なし）' : '印刷用。単位 mm。色は含みません';
  // 判定の言葉は検証タブ・キャンバスと同じ 3 段階。「OK」と言うのは問題が無いときだけ。
  $('output-quality').replaceChildren(...(!report ? [state.kernel === 'failed' ? KERNEL_FAILED : '検証しています…']
    : !report.exportable ? [badge('error'), '問題が見つかったため、書き出せません。']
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

// 保存の応答が失われた（通信断・時間切れ・500/502 など）とき、サーバーに書かれたかどうかは分からない。
// 成功とも失敗とも言い切らず、作品を読み直して、送った内容と同じ版があれば「保存された」と確定する（自動の再送はしない）。
const saveOutcomeUnknown = (error) => error instanceof ApiError && (error.code === 'offline' || error.code === 'timeout' || error.status >= 500);
let lastSettled = null; // 直前に「送らずに済んだ」と伝えた { work, text }。同じ文を続けて出すときは、押した反応が分かるように前置きを付ける
let unsureSave = null; // 結果が分からないままの保存 { work, workId, isNew, tries: [{ versionId, spec, json }] }。作品の入れ物（work）が替われば無効（再読み込みでは消える）
/** いまの作品に、結果を確かめていない保存があるか（あいだは「未保存」「v◯ として保存」と言い切らない）。 */
function saveUnsure() { return unsureSave !== null && unsureSave.work === state.work; }
/** トーストに入れる作品名は 16 文字で切る（狭い画面でトーストが 3D の表示をふさがないように）。 */
function toastName(name) { const chars = [...name]; return chars.length > 16 ? `${chars.slice(0, 16).join('')}…` : name; }
/** 自分が決めた版の id で読み直す。{ work, hit }（書かれていた）/ { absent }（作品が無い、または自分の版が無い）/ { unknown, error }（読み直せなかった） */
async function lookupSaved(workId, tries) {
  try {
    const { work } = await api.getWork(workId);
    const hit = [...tries].reverse().find((t) => work.versions.some((v) => v.id === t.versionId));
    return hit ? { work, hit, responded: true } : { absent: true, current: work, responded: true }; // current: 作品はあるが、自分の版は無かった
  } catch (error) {
    // responded: サーバーから HTTP の応答があった（作品・404・500 などアプリの応答）。中継の 502〜504 と応答なし（通信断・時間切れ）は含めない
    const responded = error instanceof ApiError && error.status > 0 && ![502, 503, 504].includes(error.status);
    return error instanceof ApiError && error.code === 'not_found' ? { absent: true, responded } : { unknown: true, error, responded };
  }
}
/** 読み直した作品の最新の版（先頭）の内容。「作品を開く」と同じ直列化（検証を通した設計の JSON）。検証できなければ null（＝変更ありとして扱う）。 */
function latestJsonOf(work) {
  try {
    const result = validateDesign(work.versions[0]?.spec);
    return result.ok ? JSON.stringify(result.spec) : null;
  } catch { return null; }
}
/** 読み直した一覧の先頭が自分の版でないとき、そのあとに足された版（別の画面での保存）。自分の版が一覧に無い・先頭なら null。 */
const newerThan = (work, versionId) => (work.versions[0] && work.versions[0].id !== versionId && work.versions.some((v) => v.id === versionId) ? work.versions[0] : null);
/** 別の画面が足した版（配列）を言う。1 件: v3／2〜3 件: v3・v4／4 件以上: 連続なら v3〜v6 の 4 件、連続しなければ v3 ほか 3 件。 */
const newerSentence = (versions) => {
  const seqs = versions.map((v) => v.seq).sort((a, b) => a - b);
  const tail = 'が保存されています（別の画面での保存）。';
  if (seqs.length <= 3) return `そのあとに ${seqs.map((n) => `v${n}`).join('・')} ${tail}`;
  const consecutive = seqs.every((n, i) => i === 0 || n === seqs[i - 1] + 1);
  return consecutive ? `そのあとに v${seqs[0]}〜v${seqs.at(-1)} の ${seqs.length} 件${tail}` : `そのあとに v${seqs[0]} ほか ${seqs.length - 1} 件${tail}`;
};
/** 自分の版（versionId）より後に足された、自分の試行ではない版。無ければ（先頭が自分の後の試行など）先頭の版だけを言う。 */
const foreignAfter = (work, versionId, tries, newest) => {
  const own = work.versions.find((v) => v.id === versionId);
  const list = own ? work.versions.filter((v) => v.seq > own.seq && !tries.some((t) => t.versionId === v.id)) : [];
  return list.length ? list : [newest];
};
const unsureText = (error) => `${error.code === 'conflict_unverified' ? '' : `${error.message}\n`}保存の結果を確認できませんでした。下書きはこの端末に残っています。もう一度保存を押すと、保存されていたかを確かめてから保存します。`;

async function save() {
  if (state.saving || state.exporting) return; // 二重の保存・書き出し中の保存を防ぐ
  if (state.work.id && !isDirty() && !saveUnsure()) { renderOutput(); return; }
  state.saving = true;
  savingWork = state.work;
  saveNote = null;
  renderOutput();
  // 保存を始めた時点の設計・作品・AI の記録。待つ間にシートを閉じて編集・別の作品を開いても、応答は「保存した内容」としてだけ扱う。
  const startSpec = state.spec;
  const startWork = state.work;
  const startPending = state.pendingAi;
  let focusSave = false; // 結果不明のとき、保存ボタンへフォーカスを戻す
  try {
    // 名前を付けていない作品は、いま見出しに出ている呼び名で保存する（履歴には積まない）。
    const spec = isAutoNamed(state.spec) ? { ...state.spec, name: displayTitle(state.spec) } : state.spec;
    let work = null;
    const version = { spec, source: state.pendingAi ? 'ai' : state.lastSource, prompt: state.pendingAi?.prompt ?? null, reply: state.pendingAi?.reply ?? null };
    const json = JSON.stringify(spec);
    // 保存の試行ごとに、版の id（新規は作品の id も）をこちらで決めて送る。サーバーは同じ id を二重に書かず（409）、読み直しで自分のものか厳密に確かめられる。
    const earlier = unsureSave && unsureSave.work === startWork ? unsureSave : null;
    const isNew = earlier ? earlier.isNew : !state.work.id;
    const workId = earlier ? earlier.workId : (state.work.id ?? globalThis.crypto.randomUUID());
    const tries = earlier ? earlier.tries : [];
    let saved = { json, sent: true }; // 画面に「保存した内容」として反映する版（前の試行が書かれていたときは、その内容）
    let ownId = null; // 画面に反映する「自分の版」の id（版の番号は、読み直した一覧のなかからこの id で探す。先頭の版の番号を使わない）
    let recovered = false; // 応答ではなく、読み直しで書かれていたと確かめた
    const adopt = (found) => {
      unsureSave = null;
      ownId = found.hit.versionId;
      recovered = true;
      saved = found.hit.json === json ? { json, sent: true } : { json: found.hit.json, sent: false };
      return found.work;
    };
    // 前の試行だけが書かれていたと分かった: その版を作品の状態（id・版の一覧・保存済みの内容）へ反映する。今回の内容の保存は、これだけでは確定しない
    const reflect = (found) => {
      // 先頭が見つかった版でなければ（別の画面が足している）、保存済みの内容は先頭の版のもの
      Object.assign(startWork, { id: found.work.id, versions: found.work.versions, savedJson: newerThan(found.work, found.hit.versionId) ? latestJsonOf(found.work) : found.hit.json });
      if (state.catalog && !state.catalog.some((entry) => entry.id === found.work.id)) state.catalog.push({ id: found.work.id, createdAt: found.work.createdAt });
    };
    // 前回の結果が分からないままなら、送り直す前に自分の id で読み直す（書かれていたら採用し、二重に保存しない）
    let adoptedEarlier = false;
    let confirmed = null; // 書かれていたと確かめた試行（同じ id では送り直さない）
    let earlierSeq = null; // 前の試行が届いていたときの、その版の番号（結果の文に添える）
    let earlierWord = '前回の保存'; // 見つかったのが直前の試行でなければ「以前の保存」（直前の試行は確かめられていない）
    let laterLeft = false; // 見つかった試行より後に、まだ確かめられていない試行が残る
    let settled = null; // 読み直しで確かめた結果、送らずに済んだときの文
    if (earlier) {
      const found = await lookupSaved(workId, tries);
      if (found.work) {
        // 見つかった試行より後の試行は、まだ確かめられていない（覚えたまま。遅れて書かれていれば、次の読み直しで見つかる）
        const later = tries.slice(tries.indexOf(found.hit) + 1);
        if (!later.length && found.hit.json === json) work = adopt(found);
        else {
          reflect(found);
          if (!later.length) unsureSave = null;
          confirmed = found.hit;
          adoptedEarlier = true;
          laterLeft = later.length > 0;
          earlierWord = laterLeft ? '以前の保存' : '前回の保存';
          earlierSeq = found.work.versions.find((v) => v.id === found.hit.versionId)?.seq ?? null;
          // いまの形が、届いていた版と同じ: 送らない（同じ内容の版を増やさない）。後の試行が残れば、覚えたまま
          const newer = newerThan(found.work, found.hit.versionId);
          const laterNote = laterLeft ? '\nこの画面でのその後の保存の結果は、まだ確かめていません。' : '';
          if (!newer) {
            if (json === found.hit.json) settled = `${earlierWord}（v${earlierSeq}）は届いていました。いまの形は v${earlierSeq} として保存済みです。${laterNote}`;
          } else if (json === startWork.savedJson) {
            // 届いていた版のあとに、別の画面が版を足している。いまの形は最新の版と同じ（送らない）
            settled = `${earlierWord}（v${earlierSeq}）は届いていました。${newerSentence(foreignAfter(found.work, found.hit.versionId, tries, newer))}いまの形は v${newer.seq} と同じ内容です。${laterNote}`;
          }
          // 届いていた版と同じ形で、後の試行が未確認のまま残るとき（または先頭が他人の版のとき）も、止めずに通常どおり送る。
          // （後の試行が無ければ、上の adopt で採用済み。利用者が押した保存の実行であり、自動の再送ではない）
        }
      } else if (found.absent && found.current && startWork.id && json === startWork.savedJson) {
        // どの試行も届いていなかった（読み直しは通じた）。いまの形は保存済みの版と同じなので、送らない
        unsureSave = null;
        settled = `いまの形は${startWork.versions[0]?.seq ? ` v${startWork.versions[0].seq} として` : ''}保存済みです。${tries.length > 1 ? '読み直した時点では、確かめていなかった保存はどれも届いていません。' : '読み直した時点では、前回の保存は届いていません。'}`;
      }
    }
    if (settled !== null) {
      const repeat = lastSettled?.work === startWork && lastSettled.text === settled;
      lastSettled = { work: startWork, text: settled };
      if (state.work === startWork) { saveNote = { text: repeat ? `読み直しました。${settled.replace('読み直した時点では、', '')}` : settled, repeat }; exportNote = null; }
      if (saveUnsure()) focusSave = true; // 未確認の試行が残るなら、次の操作（確かめて保存）の保存ボタンへ戻す
      reachable();
      render();
      return;
    }
    lastSettled = null;
    if (!work) {
      // 同じ内容なら同じ id のまま送り直す（遅れて書かれていれば 409 になり、読み直して採用する）。内容が変わっていれば新しい版の id。
      let attempt = tries.at(-1)?.json === json && tries.at(-1) !== confirmed ? tries.at(-1) : null;
      if (!attempt) { attempt = { versionId: globalThis.crypto.randomUUID(), spec, json }; tries.push(attempt); }
      const asNew = isNew && !adoptedEarlier;
      const target = adoptedEarlier ? startWork.id : workId;
      try {
        ({ work } = asNew ? await api.createWork({ ...version, id: workId, versionId: attempt.versionId }) : await api.addVersion(target, { ...version, versionId: attempt.versionId }));
        unsureSave = null;
        ownId = attempt.versionId;
        saved = { json, sent: true }; // 前の試行を採用していても、今回の内容が保存済み（画面に反映する版は今回のもの）
      } catch (error) {
        const conflict = error instanceof ApiError && error.code === 'already_exists';
        if (!conflict && !saveOutcomeUnknown(error)) throw error;
        const found = await lookupSaved(target, tries);
        // 成功として採用するのは、今回の試行が見つかったときだけ。409 は今回の試行が確実に拒まれているので、見つかった前の試行を採用してよい
        if (found.work && (found.hit === attempt || conflict)) work = adopt(found);
        else if (found.work) {
          // 前の試行だけが書かれていた: 前の版は反映し、今回の試行は結果不明のまま覚える（あとから遅れて書かれうる。忘れると二重になる）
          reflect(found);
          unsureSave = { work: startWork, workId: found.work.id, isNew: false, tries };
          const seqFound = found.work.versions.find((v) => v.id === found.hit.versionId)?.seq;
          const newerFound = newerThan(found.work, found.hit.versionId);
          throw Object.assign(error, { unsure: true, responded: true, reflected: `以前の保存（v${seqFound}）は届いていました。${newerFound ? newerSentence(foreignAfter(found.work, found.hit.versionId, tries, newerFound)) : ''}` });
        }
        else if (conflict) {
          // 自分のものと確かめられない 409（理論上のみ）。採用せず、結果不明として扱う（サーバーの内部寄りの文は出さない）
          unsureSave = { work: startWork, workId: target, isNew: asNew, tries };
          throw Object.assign(new ApiError('conflict_unverified', error.message, error.status), { unsure: true, responded: found.responded === true });
        }
        else {
          unsureSave = { work: startWork, workId: target, isNew: asNew, tries };
          throw Object.assign(error, { unsure: true, responded: found.responded === true });
        }
      }
    }
    // 保存した版の情報は、保存を始めた作品の入れ物（履歴のスナップショットも共有する）へ書く。savedJson は保存した内容。
    // 自分の版の番号は、一覧の先頭ではなく、自分の版の id で探す（読み直しまでに別の画面が版を足していると、先頭は他人の版）。
    // 先頭が自分の版でないときは、保存済みの内容を先頭の版のものにする（内容が違えば「変更あり」になり、書き出しも「保存していない形」になる）。
    const own = ownId ? work.versions.find((v) => v.id === ownId) : null;
    const newer = own ? newerThan(work, ownId) : null;
    const seqSaved = own?.seq ?? work.versions[0].seq;
    const savedJson = newer ? latestJsonOf(work) : saved.json;
    const newerDiffers = Boolean(newer) && savedJson !== saved.json; // 先頭の版は、いまの形（保存した内容）と違う
    Object.assign(startWork, { id: work.id, versions: work.versions, savedJson });
    if (state.catalog && !state.catalog.some((entry) => entry.id === work.id)) state.catalog.push({ id: work.id, createdAt: work.createdAt });
    const edited = state.spec !== startSpec;
    // 前の試行が届いていたと分かってから今回を保存したときは、版の番号が予告より進んだ理由を添える
    // 届いていた前の試行（earlierSeq）と今回の版のあいだに、自分の試行でない版（別の画面の保存）があれば、そのことを添える（番号の差ではなく、試行の版 id で判定する）
    const foreign = earlierSeq && saved.sent ? work.versions.filter((v) => v.seq > earlierSeq && v.seq < seqSaved && !tries.some((t) => t.versionId === v.id)) : [];
    let message = earlierSeq && saved.sent ? `${earlierWord}（v${earlierSeq}）は届いていました。${foreign.length ? newerSentence(foreign) : ''}いまの形を v${seqSaved} として保存しました。` : (recovered ? `「${work.name}」は v${seqSaved} として保存されていました。` : `「${work.name}」を v${seqSaved} として保存しました。`);
    const newerList = newer ? foreignAfter(work, ownId, tries, newer) : [];
    if (newer && !newerDiffers) message = `${message}${newerSentence(newerList)}いまの形は v${newer.seq} と同じ内容です。`;
    if (newerDiffers) message = `${saved.sent ? `いまの形は v${seqSaved} として${recovered ? '保存されていました' : '保存しました'}。` : `前回の保存（v${seqSaved}）は届いていました。`}${newerSentence(newerList)}いまの形は最新の版（v${newer.seq}）とは違います。`;
    if (state.work === startWork) {
      // 同じ作品のまま。待つ間に設計が変わっていれば、いまの設計は書き戻さず、未保存（dirty）のまま残す。
      if (state.spec === startSpec && saved.sent) {
        state.spec = spec; // 自動の名前を呼び名で置いた分だけ。変わっていないときだけ反映する
        // 返答待ちの基準も同じ置き換えに追従させる（名前だけの見かけの変更で、有効な返答を捨てない。実際の編集・作品の切り替えは従来どおり捨てる）
        if (sendBasis && sendBasis.work === startWork && sendBasis.spec === startSpec) sendBasis.spec = spec;
        state.lastSource = 'manual';
      }
      if (state.pendingAi === startPending && saved.sent) state.pendingAi = null; // 待つ間に新しく適用された AI の記録は残す
      saveNote = { text: newerDiffers ? (edited ? `${message}\nその後の編集は、まだ保存していません。` : message) : !isDirty() ? message : `${message}\nその後の編集は、まだ保存していません。` };
      exportNote = null; // 保存前に書き出した結果（「保存していない形」）を、保存済みの表示と並べない
    } else {
      // 別の作品に替わった・新しく始めた: 画面の設計・会話・状態には何も書かない（保存はサーバーで済んでいる）。
      // 同じ作品を開き直していたときだけ、いまの入れ物の版の一覧と savedJson（最新の版の内容）を新しくする（設計には触れない。内容が違えば「変更あり」になる）。
      if (work.id === state.work.id) Object.assign(state.work, { versions: work.versions, savedJson });
      const named = `「${toastName(work.name)}」`;
      const head = !saved.sent ? `${named}: 前回の保存（v${seqSaved}）は届いていました。`
        : earlierSeq ? `${named}: ${earlierWord}（v${earlierSeq}）は届いていました。いまの形を v${seqSaved} として保存しました。`
          : recovered ? `${named}は v${seqSaved} として保存されていました。` : `${named}を v${seqSaved} として保存しました。`;
      toast(`${head}${newerDiffers ? newerSentence(newerList) : ''}`);
    }
    reachable();
    render();
  } catch (error) {
    const sameWork = state.work === startWork;
    const lostPrevious = () => toast('前の作品を保存できませんでした。', 'error');
    if (error instanceof ApiError && error.code === 'not_found') {
      // サーバー側で作品が消えている場合は、新規作品として保存し直せるようにする。
      if (unsureSave?.work === startWork) unsureSave = null;
      Object.assign(startWork, emptyWork()); // 履歴のスナップショットにも「作品が消えた」ことを反映する
      if (sameWork) saveNote = { kind: 'error', text: '保存先の作品が見つかりません。下の保存ボタンをもう一度押すと、新しい作品として保存します。' };
      else lostPrevious();
      render();
    } else if (error?.unsure) {
      // 書かれたかどうか分からない: 失敗とも成功とも言わない。下書きは残し、送り直す前に読み直して確かめる
      // 前の版を反映した = 読み直しは通じている。中継の応答（502 など、HTTP の状態がある）ならオフラインとは言わない。今回の送信自体の通信断は従来どおり
      const answered = error.responded === true || Boolean(error.reflected && error.status); // 読み直しにサーバーから応答があった（作品・404・500 など）なら、接続できないとは言わない
      if (answered) reachable();
      else if (error.code === 'offline') { state.online = false; renderHeader(); }
      const relayed = answered && error.code === 'offline'; // 読み直しは通じたので「接続できません」とは言わない（500 の文はそのまま）
      const head = error.reflected ? `${error.reflected}\n` : '';
      // 札は「注意」（操作の結果不明と同じ種類）。結果が分からないことは急ぎで伝えたいので、読み上げは alert のまま
      if (sameWork) { saveNote = { kind: 'caution', alert: true, text: `${head}${unsureText(relayed ? { code: error.code, message: '今回の保存の応答が途中で途切れました。' } : error)}` }; focusSave = true; }
      else toast(`「${toastName(displayTitle(startSpec))}」の保存の結果を確認できませんでした。「作品一覧」で確かめてください。`, 'caution', { alert: true });
      render(); // 見出しの版・保存の状態を「未確認」に（前の版を反映したときは、版の一覧・保存済みの内容も変わっている）
    } else if (error instanceof ApiError && error.code === 'offline') {
      state.online = false;
      if (sameWork) saveNote = { kind: 'error', text: 'サーバーに接続できないため、保存できませんでした。\n編集内容はこの端末に下書きとして残っています。接続後にもう一度保存してください。' };
      else lostPrevious();
      renderHeader();
    } else if (sameWork) {
      saveNote = { kind: 'error', text: `${error.message || '保存に失敗しました。'}\n編集内容はこの端末に下書きとして残っています。` };
    } else {
      lostPrevious();
    }
  } finally {
    state.saving = false;
    savingWork = null;
    const active = document.activeElement;
    const keptFocus = !active || active === document.body || active === $('save'); // 利用者がほかへ動かしていたら動かさない
    renderOutput();
    // 保存ボタンが消えたときは、フォーカスをシート内に残す。結果不明のときは、次の操作（確かめて保存）の保存ボタンへ戻す。
    // 保存中の無効化でフォーカスが body に落ちたときも、保存ボタン（見えなければ閉じる）へ戻す。
    if ($('output').open && $('save').hidden) $('close-output').focus({ preventScroll: true });
    else if ($('output').open && (focusSave || keptFocus)) $('save').focus({ preventScroll: true });
  }
}

async function exportModel(kind) {
  if (state.saving || state.exporting) return; // 二重の書き出しを防ぐ
  state.exporting = kind;
  exportNote = null;
  renderOutput();
  // 書き出すのは、押した時点で表示している設計（state.spec）そのもの。
  // 版の番号・保存済みかどうか・作品も同じ瞬間に確定し、待ちのあとは state.work を読み直さない
  // （待つ間にシートを閉じて別の作品を開いても、別の作品の版番号やメモを付けない）。
  const spec = state.spec;
  const work = state.work;
  const version = exportVersion({ id: work.id, dirty: isDirty(), seq: latestSeq() });
  const unsure = saveUnsure(); // 押した時点で、結果を確かめていない保存があるか（「保存していない形」と言い切らない）
  // 別の作品の画面には結果を出さない。同じ作品を開き直した場合（作品の入れ物は新しくなる）は、同じ作品なので出す。
  const setNote = (note) => { if (state.work === work || (work.id && state.work.id === work.id)) exportNote = note; };
  try {
    await new Promise((resolve) => setTimeout(resolve, 30)); // 「書き出し中」を先に描画させる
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
      state.exporting = null;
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
    // ファイル名に、どの版の形か（保存していない形なら draft）を入れる。あとからファイルだけ見ても分かるように。
    const { saved, seq, suffix } = version;
    const filename = safeFileName(title, kind, suffix);
    const outcome = await deliverFile(filename, data, EXPORT_TYPES[kind]);
    if (outcome === 'cancelled') {
      setNote({ text: '書き出しをキャンセルしました。ファイルは渡していません。' });
      return;
    }
    // 何を書き出したかを、ファイル名・寸法・面の数・どの版の形かで示す（印刷できるとは言わない）。
    const origin = saved ? `v${seq} と同じ形` : unsure ? '保存されたかを確かめていない形' : '保存していない形（下書き）';
    const { text: issues } = issueSummary(report);
    setNote({
      // 書き出しは成功しているので「エラー」とは言わない。検証に問題が残っていることは、札と文で示す。
      kind: { error: 'issue', warn: 'caution' }[report.level] ?? null,
      text: `${filename} を${report.level === 'error' ? `、検証の${issues}のまま` : ''}書き出しました。\n${sizeText(spec)} ・ ${report.metrics.triangles.toLocaleString('ja-JP')} 面 ・ ${origin}\n${issues ? `検証: ${issues}。` : ''}印刷前に Bambu Studio で確認してください。`,
    });
  } catch (error) {
    console.error(error);
    setNote({ kind: 'error', text: '書き出しに失敗しました。ファイルは作られていません。もう一度試せます。' });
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
  // 確認の間に、先に送っていた AI の返答の適用などで設計が変わったら、利用者が見ていない変更まで捨てないよう、破棄しない。
  const { spec, work } = state;
  const message = saveUnsure() ? '保存の結果を確かめていない変更があります。\n破棄すると、この画面の形は元に戻せません（保存されていた場合は、作品一覧に残っています）。' : '保存していない変更があります。\n破棄すると、いまの形は元に戻せません。';
  if (!(await confirmDialog(message, '変更を破棄する'))) return false;
  // 確認の間に保存が終わり失うものが無くなったなら、そのまま進む（保存の応答で state.spec が同じ中身の別オブジェクトになるため）。
  if ((state.spec === spec && state.work === work) || !hasUnsavedWork()) return true;
  toast('確認の間に変更が入ったため、まだ何もしていません。もう一度操作してください。');
  return false;
}

// 作品一覧の縮小表示。保存してある最新の版の設計から実メッシュを作り、画面と同じビューアで描く（絵や写真は使わない）。
// 見える位置に来た行だけ読み込み、作品の更新時刻ごとに覚えておく。
const thumbs = new Map(); // `${id}:${updatedAt}` → data URL | null（描けなかった）
let thumbViewer;
let thumbQueue = Promise.resolve();

/** 設計から縮小表示を 1 枚描く（作品も、サンプルも同じ部品）。key が同じなら描き直さない。 */
function drawThumb(key, getSpec) {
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
        const result = validateDesign(await getSpec());
        if (result.ok) {
          if (designNeedsKernel(result.spec)) await loadKernel();
          thumbViewer.setMesh(buildDesign(result.spec, 'preview').display, result.spec.color);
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
function watchThumb(frame, key, getSpec) {
  thumbObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      thumbObserver.unobserve(entry.target);
      entry.target.load();
    }
  }, { root: $('collection'), rootMargin: '120px' });
  frame.load = async () => {
    const url = await drawThumb(key, getSpec);
    if (url && frame.isConnected) frame.replaceChildren(h('img', { src: url, alt: '', width: 64, height: 64, decoding: 'async' }));
  };
  thumbObserver.observe(frame);
}

const workKind = (work) => work.kind ?? SHAPES[work.type]?.label ?? work.type;
let actionWork = null; // 「この作品の操作」シートが指している作品

function openWorkActions(work, number) {
  dropMeshOpen(); // 作品の行から開く途中の操作は、別の操作（削除など）を始めたら捨てる
  actionWork = work;
  $('work-actions-meta').textContent = `No. ${number} ・ ${workKind(work)} ・ ${work.versionCount} 版`;
  $('work-actions-title').textContent = work.name;
  $('work-actions').showModal();
}

/** サンプル作品の一覧。設計データから毎回作るので、通信がなくても開ける（保存するまではコレクションに入らない）。 */
function sampleThumb(sample) {
  const frame = h('span', { class: 'thumb', 'aria-hidden': 'true' });
  watchThumb(frame, `sample:${sample.id}`, () => sample.model);
  return frame;
}

function renderSamples() {
  $('sample-list').replaceChildren(...SAMPLES.map((sample) => h('div', { class: 'sample' },
    h('button', { type: 'button', class: 'open', 'data-sample': sample.id, onclick: () => openSample(sample) },
      sampleThumb(sample),
      h('span', { class: 'work-text' }, h('b', { class: 'work-title' }, sample.title), h('small', {}, sample.summary))))));
}

async function openSample(sample) {
  dropMeshOpen(); // 作品の行から開く途中の操作を、先に捨てる（確認でやめても、取り消したままにする）
  if (!(await confirmDiscard())) return;
  const spec = structuredClone(sample.model);
  Object.assign(state, {
    spec, work: emptyWork(spec), pendingAi: null, lastSource: 'manual', lastAction: null, undo: [], redo: [], partId: 'body',
    messages: [{ role: 'system', text: `サンプル「${sample.title}」を開きました。${sample.summary}` }],
  });
  noteBase = state.spec;
  shapeMemory.clear();
  $('collection').close();
  closeDetails();
  render();
}

async function openCollection() {
  const dialog = $('collection');
  renderSamples();
  $('design-works-label').hidden = true;
  $('open-assets').hidden = !assetListOffered();
  $('work-list').replaceChildren(h('p', {}, '読み込み中…'));
  if (!dialog.open) dialog.showModal();
  // メッシュの作品は設計の作品と並行に読み、独立に描く（どちらの失敗も、もう片方を止めない）
  const mesh = { count: 0, emptyText: null };
  loadMeshWorks().then((count) => { mesh.count = count; syncEmptyText(); });
  const syncEmptyText = () => { if (mesh.emptyText?.isConnected && mesh.count > 0) mesh.emptyText.textContent = '設計した作品はまだありません。'; };
  try {
    const { works } = await api.listWorks();
    reachable();
    state.catalog = works.map(({ id, createdAt }) => ({ id, createdAt }));
    // 通し番号は保存した順（メイン画面の OBJECT / 001 と同じ番号）。並びはサーバーが返す更新順のまま。
    const order = [...works].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1)).map((work) => work.id);
    $('design-works-label').textContent = `Design · ${works.length}`;
    $('design-works-label').hidden = !works.length;
    $('new-work').hidden = !works.length; // 空のときは、下の「作品をつくる」1 つだけを見せる
    // まだ保存していない編集中の形は、一覧の前に 1 行で示す（一覧に無い理由が分かるように）。
    const draft = !state.work.id && hasUnsavedWork()
      ? h('button', { type: 'button', class: 'draft-row', onclick: () => { dropMeshOpen(); dialog.close(); } },
        h('span', { class: 'label' }, saveUnsure() ? '編集中 ・ 保存の結果を未確認' : '編集中 ・ 未保存の下書き'),
        h('span', {}, `${displayTitle(state.spec)} ・ ${sizeText(state.spec)}`),
        // 端末が決めた作品の id と完全に一致する作品があるときだけ（名前や内容では照合しない）
        // 番号は一覧の No.（id で照合した作品のもの）。位置（「下の」）では指さない
        ...(saveUnsure() && works.some((work) => work.id === unsureSave.workId)
          ? [h('span', { class: 'fine' }, `この画面での保存が${order.includes(unsureSave.workId) ? ` No. ${String(order.indexOf(unsureSave.workId) + 1).padStart(3, '0')} として` : '一覧の作品として'}保存されていた可能性があります。「確かめて保存」で確かめられます。`)] : []))
      : '';
    if (!works.length) {
      $('work-list').replaceChildren(draft, h('div', { class: 'empty-state' },
        (mesh.emptyText = h('p', {}, '保存した作品はまだありません。')),
        h('p', { class: 'fine' }, '形をつくって「保存・書き出し」から保存すると、ここに並びます。'),
        h('button', { type: 'button', class: 'primary', id: 'empty-create', onclick: () => { dropMeshOpen(); dialog.close(); $('prompt').focus(); } }, '作品をつくる')));
    } else {
      $('work-list').replaceChildren(draft, ...works.map((work) => {
        const number = String(order.indexOf(work.id) + 1).padStart(3, '0');
        const current = work.id === state.work.id;
        const frame = h('span', { class: 'thumb', 'aria-hidden': 'true' });
        watchThumb(frame, `${work.id}:${work.updatedAt}`, async () => (await api.getWork(work.id)).work.versions[0].spec);
        return h('div', { class: current ? 'work current' : 'work' },
          h('button', { type: 'button', class: 'open', onclick: () => openWork(work.id) },
            frame,
            h('span', { class: 'work-text' },
              h('span', { class: 'label' }, `No. ${number}${current ? ' ・ 編集中' : ''}${unsureSave !== null && unsureSave.workId === work.id ? ' ・ この画面での保存を未確認' : ''}`),
              h('b', { class: 'work-title', 'data-dot': wantsDot(work.name) || null }, work.name),
              h('small', {}, [workKind(work), `最新 v${work.versionCount}`, formatDate(work.updatedAt)].join(' ・ ')))),
          // 削除は行に直接置かず、この作品の操作の中に入れる（誤って押さない・確認を挟む）。
          h('button', { type: 'button', class: 'icon-button more', 'aria-label': `${work.name} の操作`, 'aria-haspopup': 'dialog', onclick: () => openWorkActions(work, number) }, icon('more')));
      }));
    }
    syncEmptyText();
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

/** メッシュの作品を使える版か（サーバー版で、読み取りの API がある）。 */
const meshWorksOffered = () => typeof api.genMeshWorks === 'function' && !isDeviceStorage();
let meshLoad = 0;

/** 作品一覧の「メッシュ」の節を読んで描く。0 件なら節ごと隠す。失敗は節の中だけに出す。戻り値は描いた行数（読み込みの失敗・古い呼び出しは 0）。 */
async function loadMeshWorks({ focus = false } = {}) {
  const label = $('mesh-works-label');
  const list = $('mesh-work-list');
  const status = $('mesh-works-status');
  const mine = ++meshLoad;
  dropMeshOpen(); // 行を描き直すと「開いています…」の印と二重押しの守りが外れるので、途中の操作は捨てる
  status.hidden = true;
  const hide = () => { label.hidden = true; list.hidden = true; list.replaceChildren(); };
  if (!meshWorksOffered()) { hide(); return 0; }
  // 読み込み中は、節の見出しと 1 行だけを出す（設計の側の「読み込み中…」と同じ表し方）。届いたら中身に置き換える
  label.textContent = 'Mesh';
  list.replaceChildren(h('p', { class: 'fine' }, '読み込み中…'));
  label.hidden = false;
  list.hidden = false;
  try {
    const parsed = readMeshWorkList(await api.genMeshWorks({ limit: 50 }));
    if (mine !== meshLoad) return 0;
    if (!parsed) throw new Error('invalid');
    if (!parsed.rows.length) { hide(); return 0; }
    label.textContent = `Mesh · ${parsed.rows.length}${parsed.more ? '+' : ''}`;
    list.replaceChildren(renderMeshWorkRows(parsed.rows, openMeshWork, status), ...(parsed.more ? [h('p', { class: 'fine asset-more' }, MESH_WORKS_TEXT.moreNote(parsed.rows.length))] : []));
    label.hidden = false;
    list.hidden = false;
    if (focus) list.querySelector('button.open')?.focus();
    return parsed.rows.length;
  } catch {
    if (mine !== meshLoad) return 0;
    label.textContent = 'Mesh';
    list.replaceChildren(h('div', { class: 'empty-state', role: 'alert' },
      h('p', {}, MESH_WORKS_TEXT.failed),
      h('button', { type: 'button', class: 'link', id: 'mesh-works-retry', onclick: () => loadMeshWorks({ focus: true }) }, MESH_WORKS_TEXT.retry)));
    if (focus) $('mesh-works-retry').focus();
    label.hidden = false;
    list.hidden = false;
    return 0;
  }
}

/** 作品の行から開く操作の世代と中断（一覧を閉じる・別の資産を開く・次の操作で、前の操作を捨てる）。 */
let meshOpenGen = 0;
let meshOpenAbort = null;
function dropMeshOpen() {
  meshOpenGen += 1;
  meshOpenAbort?.abort();
  meshOpenAbort = null;
  gen?.cancelOpen(); // 資産の開き直し（preview の取得）の途中も捨てる（開き直しの最中でなければ何もしない）
}

/** メッシュの作品の行から開く: 作品の GET → 最新の版の資産 → 既存の開き直し → 「大きさ・加工」（再検査・確定は既存の流れ。ここでは何も書かない）。 */
async function openMeshWork(id, name = '') {
  dropMeshOpen();
  const mine = meshOpenGen;
  const abort = new AbortController();
  meshOpenAbort = abort;
  // 自分が最新の操作で、一覧がまだ開いているときだけ、結果を画面に出す（違えば何も出さずに終える）
  const stale = () => mine !== meshOpenGen || !$('collection').open;
  const dropped = { ok: false, message: '' };
  let work;
  let versions = null;
  try { const raw = await api.genMeshWork(id, abort.signal); work = readMeshWork(raw, id); versions = work ? readMeshVersions(raw, id) : null; } catch (error) { return stale() ? dropped : { ok: false, message: openFailureText(error, name) }; }
  if (stale()) return dropped;
  if (!work || !work.head.mock) return { ok: false, message: badDataText(name) };
  const result = await gen.openAsset(work.head.assetId, { isCurrent: () => !stale(), work: { id: work.id, name: work.name, seq: work.head.seq, token: work.head.token, versionCount: work.versionCount, versions } });
  if (stale()) return dropped;
  if (!result.ok) { const text = assetFailureText(result, work.name); return text ? { ok: false, message: text } : result; }
  if ($('collection').open) $('collection').close();
  $('gen-ops').click();
  return result;
}

async function openWork(id) {
  dropMeshOpen(); // 作品の行から開く途中の操作を、先に捨てる（メッシュの作品と同じ世代で扱う）
  const mine = meshOpenGen;
  const abort = new AbortController();
  meshOpenAbort = abort;
  // 自分が最新の操作で、一覧がまだ開いているときだけ、結果を画面に出す（違えば何も出さずに終える）
  const stale = () => mine !== meshOpenGen || !$('collection').open;
  if (!(await confirmDiscard())) return;
  if (stale()) return; // 確認の間に別の操作を始めた・一覧を閉じたなら、確認の答えは古い
  const guardSpec = state.spec; // 確認を通った時点の設計。待つ間に変わった（先に送っていた AI の返答の適用など）なら、確認なしでは置き換えない
  const guardWork = state.work;
  let committed = false; // 作品を画面に反映し始めたか（その後の失敗は、古い操作として黙らせない）
  try {
    const { work } = await api.getWork(id, abort.signal);
    if (stale()) return; // 待つ間に編集・別の作品を開いた・一覧を閉じたなら、届いた作品で上書きしない
    if (state.spec !== guardSpec || state.work !== guardWork) { toast('開く間に設計が変わったため、開くのをやめました。もう一度選んでください。'); return; }
    const latest = work.versions[0];
    const result = validateDesign(latest.spec);
    if (!result.ok) throw new ApiError('invalid_spec', '保存データが不正なため開けません。');
    committed = true;
    Object.assign(state, {
      spec: result.spec, work: { id: work.id, versions: work.versions, savedJson: JSON.stringify(result.spec) },
      pendingAi: null, lastSource: 'manual', undo: [], redo: [], partId: 'body',
      messages: [{ role: 'system', text: `「${work.name}」(v${latest.seq}) を開きました。` }],
      lastAction: null,
    });
    noteBase = state.spec;
    shapeMemory.clear();
    $('collection').close();
    closeDetails();
    render();
  } catch (error) {
    if (!committed && stale()) return;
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
  dropMeshOpen(); // 作品の行から開く途中の操作を、先に捨てる
  if (!(await confirmDiscard())) return;
  const spec = { ...defaultSpec(isModel(state.spec) ? 'planter' : state.spec.type), material: state.spec.material, color: state.spec.color };
  Object.assign(state, {
    spec, work: emptyWork(spec), pendingAi: null, lastSource: 'manual', lastAction: null, undo: [], redo: [], partId: 'body',
    messages: [],
  });
  noteBase = state.spec;
  shapeMemory.clear();
  if ($('collection').open) $('collection').close();
  closeDetails();
  render();
}

/** 生成したメッシュの一覧の入口が使える版か（サーバー版で、一覧の API がある）。 */
const assetListOffered = () => typeof api.genAssets === 'function' && typeof api.genPreview === 'function' && !isDeviceStorage();

/** 一覧の行から、生成したメッシュを開き直す。結果の表示に入り、既存の「大きさ・加工」を開く（再検査 ?recheck=1 と確定は、そのパネルの既存の流れ）。 */
async function openGeneratedAsset(id) {
  dropMeshOpen(); // 作品の遅い応答が、あとから開いた資産を上書きしない
  const result = await gen.openAsset(id);
  if (!result.ok) return result;
  assetList.close();
  if ($('collection').open) $('collection').close();
  $('gen-ops').click();
  return result;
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

// 模擬の形の結果の表示（Issue #19）。設計（state.spec）・下書き・履歴・版・書き出しには触れず、ステージとドックの見せ方だけを切り替える。
// 入る前の視点と技術表示を覚え、戻るときに設計のメッシュを描き直して元へ戻す。結果は保存しない。
let genShown = null; // { view, labels, opener, shown, drawn }
function enterGenResult(shown) {
  if (genShown) {
    if (genShown.shown === shown) return;
    leaveGenResult({ quiet: true }); // 一覧から別の形を開き直すとき: いまの結果の表示を静かに閉じて入り直す
  }
  closeDetails();
  const { preview } = shown;
  genShown = {
    view: viewer?.getView?.() ?? null,
    labels: { stage: $('stage').getAttribute('aria-label'), view: $('view').getAttribute('aria-label') },
    opener: shown.opener,
    shown, // gen.js が持つ結果。大きさ・加工のパネルが preview・sizing・updatedAt を更新する
    drawn: null,
  };
  // ドックの高さは CSS が設計のドックと同じ規則でそろえる（向き・高さが変わっても追従する）
  paintGenSubtitle();
  paintGenText();
  $('gen-dock').hidden = false;
  $('app').dataset.gen = 'result';
  $('view').setAttribute('aria-label', `模擬の形です。${genShown.labels.view}`);
  const note = $('stage-note');
  if (viewer?.available) {
    note.hidden = true;
    $('view').classList.remove('stale');
    viewer.resetView();
    paintGenMesh();
  } else {
    $('webgl-fallback').hidden = true; // 「寸法の編集と書き出しは使えます」は、結果の表示中は当てはまらない（下の文に置き換える）
    note.textContent = 'この端末では 3D 表示が使えないため、模擬の形は表示できません。';
    note.hidden = false;
  }
  $('view').focus({ preventScroll: true });
  if (shown.seen) meshOps?.syncOnShow(); // 同じ結果を見せ直すたびに、サーバーの一覧を確かめる（初回は、いま作ったばかりなので確かめない）
  shown.seen = true;
}

/** 寸法の行とドックの状態の行。大きさは、サーバーの検査結果（report.metrics.dimensions）から出す。座標からは計算しない。 */
function paintGenText() {
  const { shown } = genShown;
  const sizing = shown.sizing ?? null;
  const stale = shown.previewStale === true; // サーバーの状態に合う形を取り直せていない: 古い mm の寸法は、確定した値のようには出さない
  const save = meshOps?.saveStanding() ?? { kind: 'other' }; // 保存の欄の状態（保存できる・保存済み・それ以外）に合う文を出す
  $('stage').setAttribute('aria-label', stageLabel(sizing, { stale, save }));
  const costLine = resultCostLine(shown.job); // 承認つきの実行の結果のときだけ、記録された模擬の費用を 1 行
  $('gen-note-cost').hidden = !costLine;
  $('gen-note-text').hidden = Boolean(costLine); // 記録額があるときは 1 文に（この注記の欄は 2 行まで。方式の説明は副題にもある）
  $('gen-note-cost').textContent = costLine ?? '';
  // 記録額の文は「模擬の費用…」で始まるので、札の「模擬」は読み上げから外す（「模擬 模擬の費用」と 2 度読まない。見た目は変えない）
  const noteBadge = $('gen-note').querySelector('.badge');
  if (costLine) noteBadge?.setAttribute('aria-hidden', 'true'); else noteBadge?.removeAttribute('aria-hidden');
  $('gen-dims-text').textContent = stale ? STALE_DIMS_TEXT : sizing?.sized ? sizingText(sizing) : sizeLine(shown.preview);
  const parts = dockParts(sizing, { stale, save }) ?? dockStatusParts(shown.preview);
  // 部分は語の途中で折り返さない。文が 2 つ以上ある部分（「作品に保存・STL / GLB の書き出しができます」）は、文の切れ目（。と、）では折り返してよい
  $('gen-dock-status').replaceChildren(h('span', {}, ...parts.flatMap((text, i) => [i ? ' · ' : '', ...text.split(/(?<=[。、・])/).map((sentence) => h('span', { class: 'part' }, sentence))]).filter(Boolean)));
}

/** ステージの形。変わったときだけ描き直す（視点は保つ）。方眼は mm の目盛りなので、大きさ未指定の形とは並べない（state.technical は変えない）。 */
function paintGenMesh() {
  if (!genShown || !viewer?.available) return;
  const { shown } = genShown;
  if (genShown.drawn !== shown.preview) {
    genShown.drawn = shown.preview;
    viewer.setMesh(shown.preview.mesh, shown.preview.color);
  }
  viewer.setTechnical(shown.sizing?.sized && !shown.previewStale ? state.technical : false);
}

/** 副題。作品から開いた形は、作品名と版（資産のいまの版が作品の最新の版と同じときだけ版の番号。違えば変更があることを言う）。 */
function paintGenSubtitle() {
  const { shown } = genShown;
  const note = workNote(shown.work, shown.token ?? null);
  const workText = note?.subtitle ?? null;
  const saved = ['same', 'past'].includes(note?.kind); // 保存済みの形は、指示から作った形でも作品と版を出す
  $('gen-subtitle').replaceChildren(h('span', { class: 'sub-long' }, stageSubtitle(shown.prompt, shown.preview?.name, workText, saved)), h('span', { class: 'sub-short' }, shown.prompt && !saved ? STAGE_SUBTITLE_SHORT : stageSubtitle(shown.prompt, shown.preview?.name, workText, saved)));
}

function repaintGenResult() {
  if (!genShown) return;
  paintGenSubtitle();
  paintGenText();
  paintGenMesh();
}

/** 再保存の印があるまま設計に戻るときの文。開くと実際に出る操作だけを言う（verify: 確かめる / pending: 作品が v(N) のまま・もう一度再保存 / unread: 読み直す / none: 約束しない）。 */
function leftRestateText(kind, work) {
  if (kind === 'verify') return SAVE_TEXT_SET.leftUnsureRestate;
  if (kind === 'pending') return RESTATE_TEXT.leftNotIn(work.seq);
  return kind === 'unread' ? RESTATE_TEXT.leftUnread : RESTATE_TEXT.leftNone;
}

function leaveGenResult({ quiet = false } = {}) {
  if (!genShown) return;
  const restateUnsure = meshOps?.saveUnsureRestate?.() ?? null; // 表示中の資産の最後の未確定の印が再保存か（どの保存の話かを通知で言う）
  const unread = meshOps?.saveTargetUnread?.() ?? false; // 保存先の読み込みに失敗したまま
  const checkingSame = meshOps?.sameChecking?.() ?? false; // 「いまの確認結果と同じか確かめる」の途中で離れた（版は作らない要求。結果は分からない）
  const lost = quiet ? '' : meshOps?.takeLost?.() ?? ''; // quiet（通知を出さない）では取り出さない（次に見える機会まで残す）
  const unsure = meshOps?.saveUnsure() ?? null; // 保存の途中で離れた: 保存できたか分からない（「保存していません」と言い切らない）
  meshOps?.close({ force: true });
  if (!quiet) meshOps?.sameForget?.(); // 「確かめている途中」は設計に戻る通知で 1 回伝えたら忘れる（同じ結果を見せ直して戻っても繰り返さない）
  const { view, labels, opener, shown } = genShown;
  genShown = null;
  delete $('app').dataset.gen;
  $('gen-dock').hidden = true;
  $('stage').setAttribute('aria-label', labels.stage);
  $('view').setAttribute('aria-label', labels.view);
  viewer?.setTechnical(state.technical);
  if (!viewer?.available) $('webgl-fallback').hidden = false;
  renderViewer({ clearMissing: true }); // 設計のメッシュを描き直す（設計の形が無ければ、模擬の形を消す）
  renderHeader();
  if (view) viewer?.setView?.(view);
  // 結果が分からない・保存先を読めていないときは、保存していないと言い切らない（注意の札つきで、長めに出す）
  if (!quiet) {
    const head = '設計に戻りました。';
    // 再保存の印の注意があっても、未保存の変更の通知（最新の版のあとの変更）を隠さない
    const changed = shown?.work && workNote(shown.work, shown?.token ?? null)?.kind === 'changed' ? `v${shown.work.seq} のあとの変更は作品に入っていません。` : '';
    const leaveKind = leaveNoticeKind({ unsure, unread, checkingSame }); // 保存の不確かさ → 保存先を読めていない → 確かめている途中 → 通常
    let text = leaveKind === 'unsure' ? `${head}${unsure === 'unsure' ? (restateUnsure ? `${leftRestateText(restateUnsure, shown?.work)}${changed}` : SAVE_TEXT_SET.leftUnsure) : SAVE_TEXT_SET.closedWhileSaving}` : leaveKind === 'unread' ? `${head}${SAVE_TEXT_SET.leftUnread}` : leaveKind === 'same' ? `${head}${RESTATE_TEXT.sameLeft}${changed}` : leaveText(shown?.work, shown?.token ?? null);
    if (lost) text = `${head}${lost}${text.slice(head.length)}`;
    toast(text, unsure || unread || lost || checkingSame ? 'caution' : 'info');
  };
  const target = { note: $('note-action'), menu: $('open-menu') }[opener];
  (target?.isConnected && target.offsetParent ? target : $('prompt')).focus({ preventScroll: true });
}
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
  $('quality-note').addEventListener('click', () => {
    // 全画面の間は編集シートが隠れるので、全画面を抜けてから開く（視点は入る前の状態へ戻る）。
    if (state.preview) setPreview(false);
    openDetails('quality');
  });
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
  // 模擬の形の結果: Esc で設計に戻る（全画面表示中は、先に全画面だけを閉じる）
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && genShown && !state.preview && !e.defaultPrevented && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      if (meshOps?.isOpen()) meshOps.close(); // 大きさ・加工のパネルが開いていれば、まずそれだけを閉じる
      else leaveGenResult();
    }
  });
  $('gen-back').addEventListener('click', leaveGenResult);
  fromMenu('undo', undo);
  fromMenu('redo', redo);
  fromMenu('menu-reset-view', () => viewer?.resetView());
  fromMenu('toggle-technical', () => { setTechnical(!state.technical); savePrefs(); });
  fromMenu('menu-gen', () => gen?.open({ from: 'menu', input: $('prompt').value, hasAttachment: Boolean(state.attachment), lastUser: state.messages.findLast((m) => m.role === 'user')?.text ?? '' }));
  fromMenu('menu-compare', () => compare?.open());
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
  // 閉じ方によらず（閉じるボタン・Esc・別の作品を開く）、作品の行から開く途中の操作を捨てる
  $('collection').addEventListener('close', dropMeshOpen);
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
    if (aiBlocked()) { toast(aiStopText()); return; }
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
  window.addEventListener('resize', () => { fitTitle(); syncNoteMore(); });
  window.addEventListener('online', checkHealth);
  window.addEventListener('offline', () => { if (state.health?.storage === 'device') return; state.online = false; renderHeader(); renderNote(); }); // プレビュー版は通信を使わない
  window.addEventListener('form-notice', (event) => toast(event.detail.text, event.detail.kind));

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
  compare = createCompare({
    getMessages: () => state.messages, getAttachment: () => state.attachment, getSpec: () => state.spec,
    isBusy: () => state.busy && Boolean(state.attachment) && state.attachment === sendingAttachment,
    closeDetails,
    onFix: () => $('prompt').focus(),
    onRemove: () => { clearAttachment(); toast('参考画像を外しました。'); },
  });
  gen = createGenSheet({
    api,
    isDevice: isDeviceStorage,
    isBusy: () => state.busy,
    showResult: enterGenResult,
    back: leaveGenResult,
    // 指示は入力欄に入れるだけで、自動では送らない。入力欄に下書きがあるときは上書きしない。
    toInput: (text) => {
      const field = $('prompt');
      if (text && !field.value.trim()) { field.value = text; field.dispatchEvent(new Event('input')); }
      field.focus();
    },
  });
  meshOps = createMeshOps({
    api,
    getShown: () => genShown?.shown ?? null,
    onShown: repaintGenResult,
    workNote: (shown) => workNote(shown?.work, shown?.token ?? null),
    history: (shown, token, name) => historyView(shown?.work, token, name),
    works: { view: saveView, standing: saveStanding, context: workContext, readSaved, failure: saveFailure, outcome: saveOutcome, findFor: findWorkFor, loadById: loadWorkById, savedText, verifiedText, SAVE_TEXT_SET, BROKEN_HEAD_TEXT, headState, mismatchNote, workFromRaw, readRestateOffer, restateView, restateSavedText, restateReread, restateMarkOutcome, restatePending, restateVerifiable, restateVerifyResult, restateVerifySend, leaveNoticeKind, foreignCheckTarget, foreignCheckSend, foreignCheckResult, RESTATE_TEXT, staleNotice },
    notify: (text, kind) => toast(text, kind),
    confirm: confirmDialog,
    reopenable: () => assetListOffered(),
    onOpen: () => { $('gen-dock').hidden = true; $('app').dataset.ops = 'open'; },
    onClose: () => { $('gen-dock').hidden = !genShown; delete $('app').dataset.ops; },
  });
  assetList = createAssetList({ api, onOpen: openGeneratedAsset, onClose: () => gen.cancelOpen() });
  $('open-assets').addEventListener('click', () => { dropMeshOpen(); assetList.open(); }); // 生成物の一覧を開くのも別の操作。開く途中の作品は捨てる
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
  offerGestureHint();

  // テスト・診断用の読み取り専用フック。
  window.__form = {
    state: () => ({
      spec: structuredClone(state.spec), workId: state.work.id, dirty: isDirty(), versions: state.work.versions.length,
      online: state.online, busy: state.busy, mode: state.mode, tab: state.tab, technical: state.technical, preview: state.preview,
      kernel: state.kernel, partId: state.partId, attached: Boolean(state.attachment), undoCount: state.undo.length, redoCount: state.redo.length, gen: gen?.snapshot() ?? null, genResult: Boolean(genShown), ops: meshOps?.snapshot() ?? null,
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
