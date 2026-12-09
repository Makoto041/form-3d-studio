// 画面本体。状態 (state) を 1 か所に持ち、変更のたびに必要な部分を描き直す。
// state.spec は常に検証済みの設計だけを保持する（不正な値は入口で弾く）。
//
// 画面の構成（DESIGN.md v2 と docs/design-reference.html）:
//   既定の画面 … ヘッダー / キャンバス（実メッシュに作品名・版・寸法を重ねる） / 下部ドック（最新のメモ・入力欄）。
//   詳細シート … 形・寸法・素材と色・検証・履歴。キャンバスを見たまま調整する。
//   制作メモ … 会話の全文。既定の画面には最新の 1 件だけを出す。
//   保存・書き出し … 保存と STL / GLB を 1 つのシートにまとめる。
//   メニュー … 元に戻す・やり直す・視点・技術表示・名前の変更・新しい作品。
//   コレクション … 保存した作品の一覧（独立した画面）。
import { api, ApiError } from './api.js';
import { createViewer } from './viewer.js';
import { deliverFile, safeFileName } from './deliver.js';
import { hydrateIcons, icon } from './icons.js';
import { SHAPES, SHAPE_TYPES } from '/shared/shapes/index.js';
import { COLORS, MATERIALS, NAME_MAX, buildMesh, defaultSpec, describeSpec, snap, validateSpec } from '/shared/spec.js';
import { DEFAULT_PRINTER, qualityReport } from '/shared/quality.js';
import { toGlb, toStl } from '/shared/geometry/export.js';
import { interpret } from '/shared/interpret.js';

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
  // プレビュー版（サーバーなし）: 作品がこの端末だけに保存されることを、状態の行に出し続ける。
  if (state.online && state.health?.storage === 'device') {
    ai.textContent = '端末内モック'; // 幅 320px でも後ろの保存状態（未保存の変更 など）が切れない長さにする
    detail.textContent = state.health.notice;
  }
  ai.title = detail.textContent;
  $('ai-inline').textContent = ai.textContent;
}

// 寸法の値は数字を主役にし、単位は小さく添える（キャンバスの「Ø 208 × H 190 mm」と同じ書き方）。
function showValue(field, value) {
  $(`o-${field.key}`).replaceChildren(String(value), field.unit ? h('small', {}, field.unit) : '');
}

function renderViewer() {
  if (!viewer?.available) return;
  viewer.setMesh(buildMesh(state.spec, 'preview'), state.spec.color);
}

function renderControls() {
  const shape = SHAPES[state.spec.type];
  if (state.controlsType !== state.spec.type) {
    state.controlsType = state.spec.type;
    $('type-switch').replaceChildren(...SHAPE_TYPES.map((type) => h('button', {
      type: 'button', 'data-type': type, onclick: () => switchType(type),
    }, SHAPES[type].label)));
    $('preset-row').hidden = !shape.presets.length;
    $('presets').replaceChildren(...shape.presets.map((preset) => h('button', {
      type: 'button', 'data-preset': preset.id,
      onclick: () => !presetActive(preset) && applySpec({ ...state.spec, params: { ...state.spec.params, ...preset.params } }),
    }, preset.label)));
    $('controls').replaceChildren(...shape.fields.map((field) => {
      const input = h('input', { type: 'range', id: `p-${field.key}`, min: field.min, max: field.max, step: field.step });
      let editing = false;
      input.addEventListener('input', () => {
        const value = snap(Number(input.value), field);
        const candidate = validateSpec({ ...state.spec, params: { ...state.spec.params, [field.key]: value } });
        showValue(field, value);
        if (!candidate.ok) {
          // 成立しない組み合わせは適用しない。直前の有効な形を表示したまま理由を示す。
          $('dims-error').textContent = candidate.errors.map((e) => e.message).join(' ') + '（この値は適用していません）';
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
      });
      input.addEventListener('change', () => {
        editing = false;
        $('dims-error').hidden = true;
        renderControls(); // 適用されなかった値はスライダーを有効な値へ戻す
      });
      return h('label', { class: 'control' }, field.label, h('output', { id: `o-${field.key}`, for: `p-${field.key}` }), input);
    }));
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
  note.textContent = text;
  note.setAttribute('aria-label', `検証: ${text}。内容を確認`);
  $('tab-quality').textContent = issues.length ? `検証（${issues.length}）` : '検証';

  const title = { ok: '基本検証 OK', warn: '基本検証 OK（注意あり）', error: '問題があります' }[report.level];
  const m = report.metrics;
  const metric = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value));
  const mark = (level) => h('span', { class: `mark ${level}`, 'aria-label': LEVEL_WORD[level], role: 'img' }, LEVEL_MARK[level]);
  $('quality').replaceChildren(
    h('div', { class: 'verdict', id: 'verdict', 'data-level': report.level },
      mark(report.level),
      h('div', {}, h('b', {}, title), h('p', { class: 'fine' }, report.disclaimer))),
    h('dl', { class: 'metrics' },
      metric('外寸', `${m.dimensions.join(' × ')} mm`),
      metric(`重さの目安（${MATERIALS[state.spec.material].label}・壁を 100% 充填）`, `約 ${m.weightG} g`),
      metric('材料体積', `${m.volumeCm3} cm³`),
      metric('三角形数（書き出し時）', m.triangles.toLocaleString('ja-JP'))),
    h('h3', {}, '検査した項目'),
    h('ul', { class: 'checks' }, ...report.checks.map((c) => h('li', { 'data-level': c.level },
      mark(c.level),
      h('div', {}, h('b', {}, c.label), h('span', {}, c.detail))))),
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
        h('p', {}, version.prompt ? `「${version.prompt}」→ ` : '', describeSpec(version.spec)),
        h('div', { class: 'version-actions' },
          !same && h('button', { type: 'button', class: 'link', onclick: () => restoreVersion(version) }, 'この版に戻す'),
          h('a', { class: 'link', href: api.modelUrl(state.work.id, version.id, 'stl'), download: '', 'aria-label': `v${version.seq} の STL` }, 'STL'),
          h('a', { class: 'link', href: api.modelUrl(state.work.id, version.id, 'glb'), download: '', 'aria-label': `v${version.seq} の GLB` }, 'GLB')));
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

async function sendPrompt(text) {
  const prompt = text.trim();
  if (!prompt || state.busy) return;
  state.busy = true;
  syncSend();
  state.messages = state.messages.filter((m) => m.retry !== prompt);
  addMessage('user', prompt);
  // 返答は「送信した時点の作品と設計」に対するもの。待つ間に作品を開き直したり設計を変えたりした場合は適用しない。
  const basis = { work: state.work, spec: state.spec };
  state.messages.push({ role: 'pending', text: '考えています…' });
  renderMessages();

  let result = null;
  let failure = null;
  try {
    result = await api.generate(prompt, basis.spec);
    reachable();
  } catch (error) {
    if (error instanceof ApiError && error.code === 'offline') {
      // サーバーに届かないときは、端末内の同じ決定論的ルールで処理して作業を止めない。
      state.online = false;
      const local = interpret(prompt, basis.spec);
      result = { ...local, reply: `${local.reply}\n（サーバーに接続できないため、端末内の簡易解釈で処理しました）` };
    } else {
      failure = error instanceof ApiError ? error.message : '生成に失敗しました。';
    }
  }
  state.messages = state.messages.filter((m) => m.role !== 'pending');
  state.busy = false;
  syncSend();

  if (failure) {
    addMessage('error', failure, { retry: prompt });
    return;
  }
  if (result.budget && state.health) state.health.budget = result.budget;
  if (state.work !== basis.work || state.spec !== basis.spec) {
    // 別の作品や、編集後の設計へ古い返答を重ねない（別の作品の版として保存されるのを防ぐ）。
    addMessage('system', '返答を待つ間に作品または設計が変わったため、この返答は適用していません。', { retry: prompt });
    renderHeader();
    return;
  }
  const applied = result.changed && applySpec(result.spec, { source: 'ai', prompt, reply: result.reply });
  addMessage('assistant', result.reply, applied ? { rev: revision } : {});
  renderHeader();
}

// ---------------------------------------------------------------- 保存・書き出し

function renderOutput(message = null) {
  const dirty = !state.work.id || isDirty();
  $('output-status').textContent = message
    || (!state.work.id ? 'まだ保存していません。保存すると版の履歴が残ります。'
      : dirty ? `v${state.work.versions[0]?.seq ?? ''} の保存後に変更があります。`
        : `v${state.work.versions[0]?.seq ?? ''} として保存済みです。`);
  // 塗りのボタンは「いま必要な操作」のときだけ出す。保存済みなら書き出しの 2 行だけが残る。
  $('save').hidden = !dirty;
  const report = currentReport();
  const { text } = issueSummary(report);
  $('export-stl').disabled = $('export-glb').disabled = !report.exportable;
  $('output-quality').textContent = !report.exportable ? '問題が見つかったため、書き出せません。'
    : report.level === 'ok' ? '基本検証 OK。' : `基本検証 OK（${text}）。`;
}

function openOutput() {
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
    renderOutput(`「${work.name}」を v${work.versions[0].seq} として保存しました。`);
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
    const mesh = buildMesh(spec, 'export');
    const report = qualityReport(spec, mesh, printer());
    if (!report.exportable) {
      $('output').close();
      openDetails('quality');
      toast('問題が見つかったため、書き出しを中止しました。検証の内容を確認してください。', 'error');
      return;
    }
    const title = displayTitle(spec);
    const data = kind === 'stl' ? toStl(mesh) : toGlb(mesh, { color: spec.color, name: title });
    const filename = safeFileName(title, kind);
    const outcome = await deliverFile(filename, data, kind === 'stl' ? 'model/stl' : 'model/gltf-binary');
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
    $('work-list').replaceChildren(...(works.length ? works.map((work) => h('div', { class: work.id === state.work.id ? 'work current' : 'work' },
      h('button', { type: 'button', class: 'open', onclick: () => openWork(work.id) },
        h('span', { class: 'label' }, String(order.indexOf(work.id) + 1).padStart(3, '0')),
        h('span', {},
          h('b', { class: 'work-title' }, work.name),
          h('small', {}, [SHAPES[work.type]?.label ?? work.type, `${work.versionCount} 版`, formatDate(work.updatedAt), work.id === state.work.id && '編集中'].filter(Boolean).join(' · '))),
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
    const result = validateSpec(latest.spec);
    if (!result.ok) throw new ApiError('invalid_spec', '保存データが不正なため開けません。');
    Object.assign(state, {
      spec: result.spec, work: { id: work.id, versions: work.versions, savedJson: JSON.stringify(result.spec) },
      pendingAi: null, lastSource: 'manual', undo: [], redo: [],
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
  const spec = { ...defaultSpec(state.spec.type), material: state.spec.material, color: state.spec.color };
  Object.assign(state, {
    spec, work: emptyWork(spec), pendingAi: null, lastSource: 'manual', undo: [], redo: [],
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
  if (restored && hasUnsavedWork()) toast('前回の下書きを復元しました。');

  // テスト・診断用の読み取り専用フック。
  window.__form = {
    state: () => ({
      spec: structuredClone(state.spec), workId: state.work.id, dirty: isDirty(), versions: state.work.versions.length,
      online: state.online, busy: state.busy, mode: state.mode, tab: state.tab, technical: state.technical,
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
