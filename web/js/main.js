// 画面本体。状態 (state) を 1 か所に持ち、変更のたびに必要な部分を描き直す。
// state.spec は常に検証済みの設計だけを保持する（不正な値は入口で弾く）。
import { api, ApiError } from './api.js';
import { createViewer } from './viewer.js';
import { deliverFile, safeFileName } from './deliver.js';
import { SHAPES, SHAPE_TYPES } from '/shared/shapes/index.js';
import { COLORS, MATERIALS, NAME_MAX, buildMesh, defaultSpec, describeSpec, snap, validateSpec } from '/shared/spec.js';
import { DEFAULT_PRINTER, qualityReport } from '/shared/quality.js';
import { toGlb, toStl } from '/shared/geometry/export.js';
import { interpret } from '/shared/interpret.js';

const DRAFT_KEY = 'form-studio-draft-v2';
const HISTORY_LIMIT = 50;
const SUGGESTIONS = ['鉢カバーを作って', 'もう少し高く', '直径を10mm大きく', 'シンプルにして', 'この鉢に合う受け皿', 'トレーを作って', '色をセージに'];
const SOURCE_LABEL = { ai: 'AI', manual: '手動', restore: '復元' };
const LEVEL_MARK = { ok: '✓', warn: '!', error: '×' };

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

/** savedJson は最後に保存した設計（JSON 文字列）。現在の設計と違えば「未保存」。 */
function emptyWork() {
  return { id: null, versions: [], savedJson: null };
}

const state = {
  spec: defaultSpec('planter'),
  // 編集中の作品。履歴のスナップショットはこのオブジェクトを参照で共有するので、
  // 保存で id や版が増えても「元に戻す」で保存前の状態（未保存扱い）へ巻き戻らない。
  work: emptyWork(),
  pendingAi: null, // 最後の保存以降に AI が行った変更（保存時に版へ記録する）
  lastSource: 'manual',
  messages: [],
  undo: [],
  redo: [],
  tab: 'chat',
  busy: false,
  online: null,
  health: null,
  controlsType: null,
};

const isDirty = () => JSON.stringify(state.spec) !== state.work.savedJson;
const printer = () => state.health?.printer || DEFAULT_PRINTER;
const formatDate = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

// ---------------------------------------------------------------- 通知・確認

let toastTimer = 0;
function toast(text, kind = 'info') {
  const el = $('toast');
  el.textContent = text;
  el.className = kind === 'error' ? 'toast error' : 'toast';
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

function pushUndo() {
  state.undo.push(snapshot());
  if (state.undo.length > HISTORY_LIMIT) state.undo.shift();
  state.redo = [];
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
    addMessage('system', '形状が変わったので、新しい作品として開始しました（元の作品は保存済みのままです）。');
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
  to.push(snapshot());
  Object.assign(state, previous);
  render();
}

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
      spec: state.spec, workId: state.work.id, savedJson: state.work.savedJson, pendingAi: state.pendingAi,
      lastSource: state.lastSource, messages: state.messages.filter((m) => m.role !== 'pending').slice(-40),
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

// ---------------------------------------------------------------- 描画

let viewer = null;
let qualityTimer = 0;

function render() {
  renderHeader();
  renderViewer();
  renderControls();
  renderMaterial();
  renderHistory();
  scheduleQuality();
  saveDraft();
}

function renderHeader() {
  $('work-name').textContent = state.spec.name;
  const p = state.spec.params;
  const size = state.spec.type === 'tray' ? `${p.width} × ${p.depth} × ${p.height} mm` : `Ø${p.diameter} × ${p.height} mm`;
  $('dims-chip').textContent = `${SHAPES[state.spec.type].label} ${size}`;
  const save = $('save-chip');
  if (!state.work.id) { save.textContent = '未保存の新規作品'; save.className = 'chip warn'; }
  else if (isDirty()) { save.textContent = '未保存の変更あり'; save.className = 'chip warn'; }
  else { save.textContent = `保存済み v${state.work.versions[0]?.seq ?? ''}`; save.className = 'chip accent'; }
  $('undo').disabled = !state.undo.length;
  $('redo').disabled = !state.redo.length;

  const chip = $('provider-chip');
  if (state.online === null) { chip.textContent = '接続中'; chip.className = 'chip'; }
  else if (!state.online || !state.health) { chip.textContent = 'オフライン'; chip.className = 'chip warn'; chip.title = 'サーバーに接続できません。編集と STL 出力は使えます。'; }
  else {
    const provider = state.health.provider;
    chip.textContent = provider.billable ? `AI: ${provider.model}` : 'AI: モック';
    chip.className = 'chip';
    chip.title = provider.reason;
  }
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
    $('presets').replaceChildren(...shape.presets.map((preset) => h('button', {
      type: 'button', onclick: () => applySpec({ ...state.spec, params: { ...state.spec.params, ...preset.params } }),
    }, preset.label)));
    $('controls').replaceChildren(...shape.fields.map((field) => {
      const input = h('input', { type: 'range', id: `p-${field.key}`, min: field.min, max: field.max, step: field.step, 'aria-label': field.label });
      let editing = false;
      input.addEventListener('input', () => {
        const value = snap(Number(input.value), field);
        const candidate = validateSpec({ ...state.spec, params: { ...state.spec.params, [field.key]: value } });
        $(`o-${field.key}`).textContent = `${value}${field.unit}`;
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
        scheduleQuality();
        saveDraft();
      });
      input.addEventListener('change', () => {
        editing = false;
        $('dims-error').hidden = true;
        renderControls(); // 適用されなかった値はスライダーを有効な値へ戻す
      });
      return h('label', {}, field.label, h('output', { id: `o-${field.key}`, for: `p-${field.key}` }), input);
    }));
  }
  for (const button of $('type-switch').children) button.setAttribute('aria-pressed', String(button.dataset.type === state.spec.type));
  for (const field of shape.fields) {
    $(`p-${field.key}`).value = state.spec.params[field.key];
    $(`o-${field.key}`).textContent = `${state.spec.params[field.key]}${field.unit}`;
  }
}

function switchType(type) {
  if (type === state.spec.type) return;
  applySpec({ ...defaultSpec(type), material: state.spec.material, color: state.spec.color });
}

function renderMaterial() {
  $('materials').replaceChildren(...Object.entries(MATERIALS).map(([id, material]) => h('button', {
    type: 'button', role: 'radio', 'aria-checked': String(state.spec.material === id),
    onclick: () => state.spec.material !== id && applySpec({ ...state.spec, material: id }),
  }, h('b', {}, material.label), h('small', {}, material.note))));
  $('swatches').replaceChildren(...COLORS.map((color) => h('button', {
    type: 'button', class: 'swatch', role: 'radio', 'aria-checked': String(state.spec.color === color.hex), 'aria-label': color.label,
    onclick: () => state.spec.color !== color.hex && applySpec({ ...state.spec, color: color.hex }),
  }, h('i', { bg: color.hex }), color.label)));
}

function scheduleQuality() {
  clearTimeout(qualityTimer);
  if (state.tab !== 'quality') return;
  // 高精細メッシュの検査はやや重いので、操作が落ち着いてから実行する。
  qualityTimer = setTimeout(renderQuality, 250);
}

function renderQuality() {
  const report = qualityReport(state.spec, buildMesh(state.spec, 'export'), printer());
  const title = { ok: '基本検証 OK', warn: '基本検証 OK（注意あり）', error: '問題があります' }[report.level];
  const m = report.metrics;
  const metric = (label, value) => h('div', { class: 'metric' }, h('span', {}, label), h('b', {}, value));
  $('quality').replaceChildren(
    h('div', { class: 'verdict', id: 'verdict', 'data-level': report.level },
      h('span', { class: `badge ${report.level}` }, LEVEL_MARK[report.level]),
      h('div', {}, h('b', {}, title), h('div', { class: 'muted small' }, report.disclaimer))),
    h('div', { class: 'metrics' },
      metric('外寸', `${m.dimensions.join(' × ')} mm`),
      metric(`重さの目安（${MATERIALS[state.spec.material].label}・壁を100%充填）`, `約 ${m.weightG} g`),
      metric('材料体積', `${m.volumeCm3} cm³`),
      metric('三角形数（出力時）', m.triangles.toLocaleString('ja-JP'))),
    h('h2', {}, '検査した項目'),
    h('ul', { class: 'checks' }, ...report.checks.map((c) => h('li', {},
      h('span', { class: `badge ${c.level}` }, LEVEL_MARK[c.level]),
      h('div', {}, h('b', {}, c.label), h('span', {}, c.detail))))),
    h('h2', {}, '検査していない項目'),
    h('ul', { class: 'unverified' }, ...report.unverified.map((text) => h('li', {}, text))),
  );
}

function renderHistory() {
  const root = $('history');
  if (!state.work.id) {
    root.replaceChildren(h('p', { class: 'muted' }, 'まだ保存されていません。「保存」を押すと、ここに版の履歴が残ります。'));
    return;
  }
  const currentJson = JSON.stringify(state.spec);
  root.replaceChildren(
    h('p', { class: 'muted small' }, `保存した版は ${state.work.versions.length} 件です。過去の版へ戻しても、履歴は消えません。`),
    ...state.work.versions.map((version) => {
      const same = JSON.stringify(version.spec) === currentJson;
      return h('article', { class: same ? 'version current' : 'version' },
        h('header', {}, h('b', {}, `v${version.seq}`), h('span', { class: 'chip' }, SOURCE_LABEL[version.source]), h('span', { class: 'muted small' }, formatDate(version.createdAt)), same && h('span', { class: 'chip accent' }, '表示中')),
        h('p', {}, version.prompt ? `「${version.prompt}」→ ` : '', describeSpec(version.spec)),
        h('div', { class: 'row' },
          !same && h('button', { type: 'button', onclick: () => restoreVersion(version) }, 'この版に戻す'),
          h('a', { class: 'button', href: api.modelUrl(state.work.id, version.id, 'stl'), download: '' }, 'STL'),
          h('a', { class: 'button', href: api.modelUrl(state.work.id, version.id, 'glb'), download: '' }, 'GLB')));
    }),
  );
}

function restoreVersion(version) {
  // 名前は現在のものを保ち、形と素材・色だけを戻す。
  if (applySpec({ ...version.spec, name: state.spec.name }, { source: 'restore' })) {
    toast(`v${version.seq} の形に戻しました。「保存」で新しい版として残ります。`);
  }
}

function renderMessages() {
  const root = $('messages');
  const items = state.messages.length ? state.messages : [{ role: 'system', text: '作りたいものを言葉で指示してください。寸法タブでの直接編集もできます。' }];
  root.replaceChildren(...items.map((message) => h('div', { class: `msg ${message.role}` }, message.text,
    message.retry && h('button', { type: 'button', onclick: () => sendPrompt(message.retry) }, 'もう一度試す'))));
  root.scrollTop = root.scrollHeight;
}

function setTab(tab) {
  state.tab = tab;
  for (const button of document.querySelectorAll('.tabs [role=tab]')) {
    const selected = button.dataset.tab === tab;
    button.setAttribute('aria-selected', String(selected));
    $(`panel-${button.dataset.tab}`).hidden = !selected;
  }
  if (tab === 'quality') renderQuality();
  if (tab === 'chat') renderMessages();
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
  } catch {
    state.online = false;
  }
  renderHeader();
  return state.online;
}

async function sendPrompt(text) {
  const prompt = text.trim();
  if (!prompt || state.busy) return;
  state.busy = true;
  $('send').disabled = true;
  state.messages = state.messages.filter((m) => !(m.role === 'error' && m.retry === prompt));
  addMessage('user', prompt);
  state.messages.push({ role: 'pending', text: '考えています…' });
  renderMessages();

  let result = null;
  let failure = null;
  try {
    result = await api.generate(prompt, state.spec);
    reachable();
  } catch (error) {
    if (error instanceof ApiError && error.code === 'offline') {
      // サーバーに届かないときは、端末内の同じ決定論的ルールで処理して作業を止めない。
      state.online = false;
      const local = interpret(prompt, state.spec);
      result = { ...local, reply: `${local.reply}\n（サーバーに接続できないため、端末内の簡易解釈で処理しました）` };
    } else {
      failure = error instanceof ApiError ? error.message : '生成に失敗しました。';
    }
  }
  state.messages = state.messages.filter((m) => m.role !== 'pending');
  state.busy = false;
  $('send').disabled = false;

  if (failure) {
    addMessage('error', failure, { retry: prompt });
    return;
  }
  if (result.budget && state.health) state.health.budget = result.budget;
  if (result.changed) applySpec(result.spec, { source: 'ai', prompt, reply: result.reply });
  addMessage('assistant', result.reply);
  renderHeader();
}

async function save() {
  if (state.work.id && !isDirty()) { toast('保存済みです（変更はありません）。'); return; }
  const button = $('save');
  button.disabled = true;
  try {
    const version = { spec: state.spec, source: state.pendingAi ? 'ai' : state.lastSource, prompt: state.pendingAi?.prompt ?? null, reply: state.pendingAi?.reply ?? null };
    const { work } = state.work.id ? await api.addVersion(state.work.id, version) : await api.createWork(version);
    Object.assign(state.work, { id: work.id, versions: work.versions, savedJson: JSON.stringify(state.spec) });
    state.pendingAi = null;
    state.lastSource = 'manual';
    reachable();
    render();
    toast(`「${work.name}」を v${work.versions[0].seq} として保存しました。`);
  } catch (error) {
    if (error instanceof ApiError && error.code === 'not_found') {
      // サーバー側で作品が消えている場合は、新規作品として保存し直せるようにする。
      Object.assign(state.work, emptyWork()); // 履歴のスナップショットにも「作品が消えた」ことを反映する
      render();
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
    const mesh = buildMesh(state.spec, 'export');
    const report = qualityReport(state.spec, mesh, printer());
    if (!report.exportable) {
      setTab('quality');
      toast('基本検証で問題が見つかったため、出力を中止しました。検証タブを確認してください。', 'error');
      return;
    }
    const data = kind === 'stl' ? toStl(mesh) : toGlb(mesh, { color: state.spec.color, name: state.spec.name });
    const filename = safeFileName(state.spec.name, kind);
    const outcome = await deliverFile(filename, data, kind === 'stl' ? 'model/stl' : 'model/gltf-binary');
    if (outcome === 'cancelled') return;
    const caution = report.level === 'warn' ? '注意項目があります（検証タブ）。' : '';
    toast(`${filename} を出力しました（${report.metrics.triangles.toLocaleString('ja-JP')} 面）。${caution}\n印刷前に Bambu Studio で確認してください。`);
  } catch (error) {
    console.error(error);
    toast('出力に失敗しました。', 'error');
  } finally {
    button.disabled = false;
  }
}

// ---------------------------------------------------------------- 作品一覧

async function confirmDiscard() {
  if (!isDirty() || (!state.work.id && !state.undo.length)) return true;
  return confirmDialog('保存していない変更があります。破棄して続けますか？', '破棄する');
}

async function openLibrary() {
  const dialog = $('library');
  $('work-list').replaceChildren(h('p', { class: 'muted' }, '読み込み中…'));
  dialog.showModal();
  try {
    const { works } = await api.listWorks();
    reachable();
    $('work-list').replaceChildren(...(works.length ? works.map((work) => h('div', { class: work.id === state.work.id ? 'work current' : 'work' },
      h('i', { bg: work.color }),
      h('button', { type: 'button', class: 'open', onclick: () => openWork(work.id) },
        h('b', {}, work.name),
        h('span', {}, `${SHAPES[work.type]?.label ?? work.type}・${work.versionCount} 版・${formatDate(work.updatedAt)}`)),
      h('button', { type: 'button', class: 'delete', 'aria-label': `${work.name} を削除`, onclick: () => deleteWork(work) }, '削除'),
    )) : [h('p', { class: 'muted' }, '保存した作品はまだありません。')]));
  } catch (error) {
    const offline = error instanceof ApiError && error.code === 'offline';
    if (offline) state.online = false;
    $('work-list').replaceChildren(h('p', { class: 'notice error' }, offline ? 'サーバーに接続できないため、作品一覧を表示できません。' : error.message));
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
    $('library').close();
    render();
    renderMessages();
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
    await openLibrary();
  } catch (error) {
    toast(error.message || '削除に失敗しました。', 'error');
  }
}

async function newWork() {
  if (!(await confirmDiscard())) return;
  Object.assign(state, {
    spec: { ...defaultSpec(state.spec.type), material: state.spec.material, color: state.spec.color },
    work: emptyWork(), pendingAi: null, lastSource: 'manual', undo: [], redo: [],
    messages: [{ role: 'system', text: '新しい作品を始めました。' }],
  });
  $('library').close();
  render();
  renderMessages();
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

function bind() {
  for (const button of document.querySelectorAll('.tabs [role=tab]')) button.addEventListener('click', () => setTab(button.dataset.tab));
  $('undo').addEventListener('click', () => restoreSnapshot(state.undo, state.redo));
  $('redo').addEventListener('click', () => restoreSnapshot(state.redo, state.undo));
  $('reset-view').addEventListener('click', () => viewer?.resetView());
  $('save').addEventListener('click', save);
  $('export-stl').addEventListener('click', () => exportModel('stl'));
  $('export-glb').addEventListener('click', () => exportModel('glb'));
  $('open-library').addEventListener('click', openLibrary);
  $('close-library').addEventListener('click', () => $('library').close());
  $('new-work').addEventListener('click', newWork);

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
  });
  $('suggestions').replaceChildren(...SUGGESTIONS.map((text) => h('button', { type: 'button', onclick: () => sendPrompt(text) }, text)));

  $('work-name').addEventListener('click', () => {
    $('rename-input').value = state.spec.name;
    $('rename').showModal();
    $('rename-input').select();
  });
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
  window.addEventListener('offline', () => { state.online = false; renderHeader(); });
  // ソフトウェアキーボードが出ている間は、見えている高さに画面を合わせて入力欄を隠さない。
  if (window.visualViewport) {
    const fit = () => {
      const keyboard = window.innerHeight - visualViewport.height > 120;
      $('app').style.height = keyboard ? `${visualViewport.height}px` : '';
      if (keyboard) window.scrollTo(0, 0);
    };
    visualViewport.addEventListener('resize', fit);
  }
}

async function start() {
  viewer = createViewer($('view'), { onUnavailable: () => { $('webgl-fallback').hidden = false; $('view').hidden = true; } });
  bind();
  const restored = loadDraft();
  setTab('chat');
  render();
  renderMessages();
  if (restored && isDirty()) toast('前回の下書きを復元しました。');

  // テスト・診断用の読み取り専用フック。
  window.__form = {
    state: () => ({ spec: structuredClone(state.spec), workId: state.work.id, dirty: isDirty(), versions: state.work.versions.length, online: state.online, busy: state.busy }),
    probe: () => viewer?.probe() ?? null,
  };

  if (await checkHealth()) await reconnectWork();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
}

start();
