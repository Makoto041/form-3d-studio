// 模擬の形の「大きさ・向き」と取り消し（Issue #21 の 21-A）。
//  - 既存の API を呼ぶだけ: GET /api/gen/assets/:id と PUT /api/gen/assets/:id/operations（操作の一覧を丸ごと置き換える）。
//    表示専用の preview は、PUT が成功したときだけ取り直す。書き出し（model.stl|glb）・承認・画像は、この画面からは送らない。
//  - 足せる操作は scale（大きさ）と orient（向き）だけ。repair・flatten・drill・stretch は、一覧に入っていれば表示するだけで足さない。
//  - 設計（state.spec）・下書き・履歴・版には触れない。結果は保存しない（再読み込みで、この画面からは開けなくなる）。
//  - 寸法はサーバーの report.metrics.dimensions から出す（座標から計算しない）。
//  - 上半分は画面から切り離した純粋な関数（test/mesh-ops-view.test.js で確かめる）。下半分がパネルの描画。
//    サーバー由来の文字列は、すべて textContent で入れる（innerHTML を使わない）。
import { ApiError } from './api-error.js';
import { blockingText, latestOnly, validatePreview } from './gen.js';

// ---------------------------------------------------------------- 語彙（shared/mesh/asset.js と同じ。test で食い違いを確かめる）

export const OPERATIONS_MAX = 16;
export const SIZE_RANGE = Object.freeze({ min: 5, max: 1000 });
export const UPS = Object.freeze(['+x', '-x', '+y', '-y', '+z', '-z']);
const AXES = ['x', 'y', 'z'];
const SCALE_AXES = [...AXES, 'longest'];
const REPAIR_STEPS = ['clean', 'debris', 'orient', 'holes'];
const OPS = ['orient', 'scale', 'stretch', 'repair', 'flatten', 'drill'];
const MM_OPS = ['flatten', 'drill'];
const LIMITS = { text: 2000, id: 80, items: 50, dimension: 1e9, updatedAt: 40 };

export const AXIS_LABEL = Object.freeze({ longest: '長辺', x: '幅（x）', y: '奥行き（y）', z: '高さ（z）' });

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value, max = LIMITS.text) => typeof value === 'string' && value.length <= max;
const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
/** 未知のキーも欠けも許さない（own property だけを見るので、__proto__ のような名前の項目も拒否される）。 */
const exactKeys = (value, keys) => isObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const dimsOf = (value) => Array.isArray(value) && value.length === 3 && value.every((n) => isNum(n) && n >= 0 && n <= LIMITS.dimension);

// ---------------------------------------------------------------- 応答の確認（信用しない）

/** 操作 1 つを確かめて、画面が使う形（知っている項目だけ）にする。形が違えば null。 */
function readOperation(op) {
  if (!isObject(op) || !isText(op.op, 20)) return null;
  if (op.op === 'orient') return exactKeys(op, ['op', 'up']) && UPS.includes(op.up) ? { op: 'orient', up: op.up } : null;
  if (op.op === 'scale') return exactKeys(op, ['op', 'axis', 'to']) && SCALE_AXES.includes(op.axis) && isNum(op.to) && op.to >= SIZE_RANGE.min && op.to <= SIZE_RANGE.max ? { op: 'scale', axis: op.axis, to: op.to } : null;
  if (op.op === 'stretch') return exactKeys(op, ['op', 'factors']) && Array.isArray(op.factors) && op.factors.length === 3 && op.factors.every((n) => isNum(n) && n > 0 && n <= 100) ? { op: 'stretch', factors: op.factors.slice() } : null;
  if (op.op === 'repair') {
    if (!exactKeys(op, ['op', 'steps', 'holeEdges']) || !Array.isArray(op.steps) || !op.steps.length || op.steps.length > REPAIR_STEPS.length) return null;
    if (!op.steps.every((step) => REPAIR_STEPS.includes(step)) || new Set(op.steps).size !== op.steps.length || !Number.isInteger(op.holeEdges) || op.holeEdges < 3 || op.holeEdges > 5000) return null;
    return { op: 'repair', steps: op.steps.slice(), holeEdges: op.holeEdges };
  }
  if (op.op === 'flatten') return exactKeys(op, ['op', 'depth']) && isNum(op.depth) && op.depth >= 0.2 && op.depth <= 50 ? { op: 'flatten', depth: op.depth } : null;
  if (op.op === 'drill') {
    if (!exactKeys(op, ['op', 'axis', 'at', 'diameter']) || !AXES.includes(op.axis) || !Array.isArray(op.at) || op.at.length !== 2 || !op.at.every((n) => isNum(n) && Math.abs(n) <= 500)) return null;
    return isNum(op.diameter) && op.diameter >= 1 && op.diameter <= 100 ? { op: 'drill', axis: op.axis, at: op.at.slice(), diameter: op.diameter } : null;
  }
  return null; // 知らない op
}

// 「前 → 後」の行に添える、知っている項目だけ（数だけ拾う。知らない項目・数でない値は捨てる）。
const DETAIL_LABELS = Object.freeze({
  removedFaces: { label: '取り除いた面', unit: '個' },
  removedComponents: { label: '取り除いた破片', unit: '個' },
  flippedFaces: { label: '向きを直した面', unit: '個' },
  removedVolume: { label: '削った体積', unit: 'mm³' },
  throughHoles: { label: '貫通した穴', unit: '個' },
});

function readStep(step, op) {
  if (!isObject(step) || step.op !== op.op || !dimsOf(step.before) || !dimsOf(step.after)) return null;
  if (!Object.keys(step).every((key) => ['op', 'before', 'after', 'detail'].includes(key))) return null;
  const details = [];
  if (step.detail !== undefined) {
    if (!isObject(step.detail)) return null;
    for (const [key, spec] of Object.entries(DETAIL_LABELS)) {
      if (Object.hasOwn(step.detail, key) && isNum(step.detail[key]) && step.detail[key] >= 0) details.push({ key, label: spec.label, value: step.detail[key], unit: spec.unit });
    }
  }
  return { op: step.op, before: step.before.slice(), after: step.after.slice(), details };
}

/**
 * GET / PUT /api/gen/assets/... の応答（{asset: {id, asset, steps, report, updatedAt}}）を、画面が使う項目だけ確かめて取り出す。
 * 形が違う・id が食い違う・自己矛盾（大きさの有無と sized、問題の有無と exportable）があれば null。
 * @param {unknown} raw
 * @param {string} expectedId
 */
export function readAssetView(raw, expectedId) {
  if (!isObject(raw) || !exactKeys(raw, ['asset'])) return null;
  const doc = raw.asset;
  if (!exactKeys(doc, ['id', 'asset', 'steps', 'report', 'updatedAt']) || doc.id !== expectedId) return null;
  if (!isText(doc.updatedAt, LIMITS.updatedAt) || Number.isNaN(Date.parse(doc.updatedAt))) return null;
  const { asset, report } = doc;
  if (!isObject(asset) || !isText(asset.name, 200) || !isObject(asset.source) || asset.source.mock !== true || !Array.isArray(asset.operations) || asset.operations.length > OPERATIONS_MAX) return null;
  const operations = asset.operations.map(readOperation);
  if (operations.some((op) => op === null)) return null;
  if (!Array.isArray(doc.steps) || doc.steps.length !== operations.length) return null;
  const steps = doc.steps.map((step, i) => readStep(step, operations[i]));
  if (steps.some((step) => step === null)) return null;
  if (!isObject(report) || typeof report.sized !== 'boolean' || typeof report.exportable !== 'boolean') return null;
  if (!report.sized && report.exportable) return null; // 大きさ未指定なのに書き出せる、は矛盾
  if (!['ok', 'warn', 'error'].includes(report.level)) return null;
  if (!Array.isArray(report.blocking) || report.blocking.length > LIMITS.items || !report.blocking.every((code) => isText(code, LIMITS.id))) return null;
  if (!Array.isArray(report.issues) || report.issues.length > LIMITS.items) return null;
  const issues = [];
  for (const issue of report.issues) {
    if (!exactKeys(issue, ['id', 'level', 'text']) || !isText(issue.id, LIMITS.id) || !['error', 'warn'].includes(issue.level) || !isText(issue.text)) return null;
    issues.push({ id: issue.id, level: issue.level, text: issue.text });
  }
  if (!Array.isArray(report.unverified) || report.unverified.length > LIMITS.items || !report.unverified.every((text) => isText(text))) return null;
  if (!isObject(report.metrics) || !dimsOf(report.metrics.dimensions)) return null;
  if (report.sized !== operations.some((op) => op.op === 'scale')) return null; // 大きさの操作が無いのに「大きさ指定済み」とは言わせない
  if (report.exportable !== (report.blocking.length === 0)) return null;
  return {
    id: doc.id,
    name: asset.name,
    mock: true,
    updatedAt: doc.updatedAt,
    operations,
    steps,
    sized: report.sized,
    exportable: report.exportable,
    blocking: report.blocking.slice(),
    issues,
    unverified: report.unverified.slice(),
    dimensions: report.metrics.dimensions.slice(),
  };
}

// ---------------------------------------------------------------- 表示の文

const trim = (n, digits) => String(Number(n.toFixed(digits)));
export const dimensionsText = (dims, digits = 1) => dims.map((n) => trim(n, digits)).join(' × ');

/** 外寸の文。mm の数字か、単位のない数字か（大きさの操作より前は単位なし）。 */
export const sizedDimensions = (dims) => `${dimensionsText(dims, 1)} mm`;
export const unitlessDimensions = (dims) => `${dimensionsText(dims, 2)}（単位なし）`;

/** 大きさの行（ステージの寸法とパネルの状態）。単位が決まっていなければ数字を出さない。 */
export function sizeText(sizing) {
  return sizing?.sized ? sizedDimensions(sizing.dimensions) : '大きさ未指定（単位なし）';
}

/** サーバーの検査結果から、画面が持つ大きさの状態を作る。 */
export const sizingOf = (view) => ({ sized: view.sized, exportable: view.exportable, blocking: view.blocking.slice(), dimensions: view.dimensions.slice() });

export const SAVE_TEXT = 'この形は保存・書き出しできません';
export const STALE_TEXT = '形の表示を更新できませんでした';
export const STALE_DIMS_TEXT = '形の表示が古いままです';

/**
 * 保存・書き出しについての文（ドックの状態の行とパネルの状態で共通）。21-A には書き出しの入口が無いので、常に「できません」。
 * 21-C で書き出しの入口を足すときは、ここだけを変える。造形範囲の超過などの理由は、ここではなく「問題・注意」に出す。
 */
export function blockedText(sizing) {
  return sizing ? SAVE_TEXT : null;
}

/**
 * ドックの状態の行の各部分（各部分は語の途中で折り返さない）。stale: サーバーの状態に合う形を取り直せていない。
 * 未指定のときは null（gen.js の dockStatusParts に任せる）。書き出しのボタンは、この画面には出さない。
 */
export function dockParts(sizing, { stale = false } = {}) {
  if (stale) return [STALE_TEXT, SAVE_TEXT];
  if (!sizing?.sized) return null;
  return [blockedText(sizing)];
}

/** 「問題・注意」の行。書き出せない理由（blocking）が、サーバーの問題の一覧に無ければ「問題」として補う。 */
export function issueRows(view) {
  const rows = view.issues.map((issue) => ({ level: issue.level, text: issue.text }));
  const have = new Set(view.issues.map((issue) => issue.id));
  for (const code of view.blocking) if (!have.has(code)) rows.push({ level: 'error', text: blockingText([code]) });
  return rows;
}

export function operationLabel(op) {
  if (op.op === 'orient') return `向き: ${op.up} を上にする`;
  if (op.op === 'scale') return `大きさ: ${AXIS_LABEL[op.axis]}を ${op.to} mm に`;
  if (op.op === 'stretch') return `伸縮: ${op.factors.join(' × ')} 倍`;
  if (op.op === 'repair') return `修復（${op.steps.join('・')}）`;
  if (op.op === 'flatten') return `底面を ${op.depth} mm 平らにする`;
  return `穴あけ: ${op.axis} 向き・直径 ${op.diameter} mm`;
}

/** 操作の一覧の各行。最初の scale より前は「単位なし」、scale の後は mm（座標から計算せず、steps の外寸をそのまま使う）。 */
export function operationRows(view) {
  let sized = false;
  return view.operations.map((op, i) => {
    const before = sized;
    sized = sized || op.op === 'scale';
    const step = view.steps[i];
    return {
      number: i + 1,
      label: operationLabel(op),
      before: before ? sizedDimensions(step.before) : unitlessDimensions(step.before),
      after: sized ? sizedDimensions(step.after) : unitlessDimensions(step.after),
      details: step.details.map((d) => `${d.label} ${trim(d.value, 2)} ${d.unit}`),
    };
  });
}

export const LEVEL_BADGE = Object.freeze({ error: '問題', warn: '注意' });

// ---------------------------------------------------------------- 次の一覧（土台は、最後に確かめたサーバーの一覧）

const reject = (message) => ({ ok: false, message });
const clone = (operations) => operations.map((op) => structuredClone(op));

/** 大きさを合わせる操作を末尾に足した一覧。平坦化・穴あけの後には足せない（shared/mesh/asset.js の規則と同じ）。 */
export function withScale(operations, { axis, to }) {
  if (!SCALE_AXES.includes(axis)) return reject('大きさを合わせる向きが不正です。');
  if (!isNum(to) || to < SIZE_RANGE.min || to > SIZE_RANGE.max) return reject(`大きさは ${SIZE_RANGE.min}〜${SIZE_RANGE.max} mm で指定します。`);
  if (operations.length >= OPERATIONS_MAX) return reject(`操作は ${OPERATIONS_MAX} 件までです。`);
  if (operations.some((op) => MM_OPS.includes(op.op))) return reject('平坦化・穴あけのあとで大きさを変えることはできません。');
  return { ok: true, operations: [...clone(operations), { op: 'scale', axis, to: Math.round(to * 10) / 10 }] };
}

/** 向きの操作を末尾に足した一覧。 */
export function withOrient(operations, up) {
  if (!UPS.includes(up)) return reject('上にする向きが不正です。');
  if (operations.length >= OPERATIONS_MAX) return reject(`操作は ${OPERATIONS_MAX} 件までです。`);
  return { ok: true, operations: [...clone(operations), { op: 'orient', up }] };
}

/** 最後の操作を外した一覧（一覧の先頭部分）。途中の操作だけを外すことはしない。 */
export function withoutLast(operations) {
  return operations.length ? { ok: true, operations: clone(operations.slice(0, -1)) } : reject('取り消す操作がありません。');
}

/** 空の一覧（元の形に戻す）。 */
export function cleared(operations = []) {
  return operations.length ? { ok: true, operations: [] } : reject('元の形のままです。');
}

/** 大きさの入力欄の値を読む。数値でない・範囲外・小数点以下 2 桁以上は、要求を送らずに理由を返す。 */
export function readSizeEntry(text) {
  const range = `${SIZE_RANGE.min}〜${SIZE_RANGE.max} mm`;
  const raw = String(text ?? '');
  // 「5,000」を 5 mm と読む事故を防ぐ。小数点はピリオドだけ
  if (/[,，、]/.test(raw)) return { ok: false, message: '小数点は . で入力してください（「,」は使えません）。' };
  const cleaned = raw.replace(/[０-９．]/g, (c) => (c === '．' ? '.' : String.fromCharCode(c.charCodeAt(0) - 0xfee0))).trim().replace(/\s*(mm|ｍｍ)$/i, '');
  if (cleaned === '' || !/^\d{1,5}(\.\d{1,9})?$/.test(cleaned)) return { ok: false, message: `大きさは ${range} の数値で入力します。` };
  const value = Number(cleaned);
  if (value < SIZE_RANGE.min || value > SIZE_RANGE.max) return { ok: false, message: `大きさは ${range} で指定します（${cleaned} mm は範囲外です）。` };
  const rounded = Math.round(value * 10) / 10;
  if (Math.abs(rounded - value) > 1e-9) return { ok: false, message: '大きさは 0.1 mm 刻みで指定します。' };
  return { ok: true, value: rounded };
}

// ---------------------------------------------------------------- 状態の文

export const CONFLICT_TEXT = '別の画面で変更されています。最新の内容を表示しました。';
export const KEEP_TEXT = '作品には保存されません。再読み込みすると、この形と加工の内容は開けなくなります。';
export const UNDO_NOTE = '取り消すと、サーバーに残した操作の一覧も書き換わります。元のメッシュは変わりません。';
export const GUARANTEE_TEXT = '検査は印刷できることを保証しません。';
export const REJECTED_TEXT = 'この操作は適用できませんでした。一覧は変わっていません。';
export const NOOP_ORIENT_TEXT = '+z は、いまの向きのままです。変わらない操作は足しません。別の向きを選んでください。';
export const EMPTY_TEXT = '操作はありません（元の形のままです）。';
export const resetConfirmText = (count) => `${count} 件の操作を消して元の形に戻します。この操作は取り消せません。`;

/**
 * 通信・要求の失敗を、パネルの状態に分ける。サーバーの文は出さない（決まった文だけ）。
 *  400（invalid_request）→ rejected（一覧は前のまま） / 通信断・時間切れ → checking（GET し直して確かめる）
 *  404・それ以外（500 asset_broken など）→ unavailable
 */
export function failureState(error) {
  const code = error instanceof ApiError ? error.code : 'unknown';
  if (code === 'invalid_request') return { state: 'rejected', text: REJECTED_TEXT };
  if (code === 'offline' || code === 'timeout') return { state: 'checking', text: code === 'timeout' ? 'サーバーの応答が時間内に届きませんでした。' : 'サーバーに接続できませんでした。' };
  if (code === 'not_found') return { state: 'unavailable', text: 'この形はサーバーに見つかりません。', retry: false };
  if (code === 'invalid_preview' || code === 'preview_too_large') return { state: 'stale', text: `${STALE_TEXT}。` };
  if (code === 'invalid_response') return { state: 'unavailable', text: 'サーバーの応答の形が想定と違うため、表示しません。', retry: true };
  if (code === 'asset_broken') return { state: 'unavailable', text: '保存されている形のデータが不正なため、開けません。', retry: true };
  return { state: 'unavailable', text: 'この形を開けませんでした。', retry: true };
}

// ---------------------------------------------------------------- パネル

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : value);
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== ''));
  return node;
}

const PREVIEW_FAILED = '形の表示を更新できませんでした。';
const DONE = Object.freeze({
  scale: { label: '大きさ', done: '大きさを反映しました。' },
  orient: { label: '向き', done: '向きを反映しました。' },
  undo: { label: '取り消し', done: '取り消しを反映しました。' },
  reset: { label: '元の形に戻す操作', done: '元の形に戻しました。' },
});

/**
 * @param {object} deps
 * @param {{genAsset: Function, genSetOperations: Function, genPreview: Function}} deps.api
 * @param {() => object | null} deps.getShown 結果として表示中のもの（gen.js の shown。preview・job を持つ）。更新するときは preview・sizing・updatedAt・previewStale を書き換える
 * @param {(shown: object) => void} deps.onShown shown が更新されたとき（ステージ・寸法・ドックの状態の行を描き直す）
 * @param {(text: string) => void} [deps.notify] 画面の通知（トースト）
 * @param {(text: string, okLabel: string) => Promise<boolean>} [deps.confirm] 確認ダイアログ（既存の confirmDialog）。無ければ確認なしで進める
 * @param {() => void} [deps.onOpen]
 * @param {() => void} [deps.onClose]
 */
export function createMeshOps({ api, getShown, onShown, notify = () => {}, confirm = async () => true, onOpen = () => {}, onClose = () => {} }) {
  const root = $('mesh-ops');
  const requests = latestOnly(); // 古い応答（閉じた後・別の要求の後に届いたもの）を捨てる
  const sent = new WeakMap(); // shown → 最後に送った一覧（JSON）。照合で自分の変更を「別の画面での変更」と取り違えないため
  let abort = null;
  let state = 'loading'; // loading | ready | applying | rejected | checking | unavailable
  let confirmed = null; // 最後に確かめたサーバーの一覧（次の一覧の土台）
  let note = null; // { text, kind: 'info' | 'warn' | 'error' }
  let failure = null; // checking / unavailable の理由 { text, retry }
  let pending = false; // 通信中（「もう一度確かめる」を出さない）
  let expectedAfter = null; // 通信が切れた PUT の、送った一覧（確かめ直すときに、適用されたかを比べる）
  let open = false;
  let opener = null;

  const shownOf = () => getShown();
  const assetIdOf = (shown) => shown?.preview?.id ?? null;
  const baselineOf = (shown) => shown.updatedAt ?? shown.job?.updatedAt ?? null;
  const busy = () => state === 'applying' || state === 'loading' || state === 'checking';

  function begin() {
    const id = requests.begin();
    abort?.abort();
    abort = new AbortController();
    return id;
  }

  const setBusy = (node, on) => { if (on) node.setAttribute('aria-disabled', 'true'); else node.removeAttribute('aria-disabled'); };

  function render() {
    root.dataset.state = state;
    if (state === 'loading' || state === 'applying' || state === 'checking') root.setAttribute('aria-busy', 'true'); else root.removeAttribute('aria-busy');
    const view = confirmed;
    const sizing = view ? sizingOf(view) : null;
    const hadFocus = root.contains(document.activeElement);
    // 状態の行（読み上げない）と、結果の文（読み上げる: #ops-result だけが live 領域）
    const line = [];
    const result = [];
    if (state === 'loading') line.push(el('span', {}, '読み込んでいます…'));
    else if (state === 'applying') line.push(el('span', {}, '適用しています…'));
    else if (state === 'checking') result.push(el('span', { class: 'badge' }, '通信'), el('span', {}, `${failure?.text ?? ''} ${pending ? '実際の状態を確かめています…' : '実際の状態を確かめられませんでした。'}`.trim()));
    else if (state === 'unavailable') result.push(el('span', { class: 'badge solid' }, '開けません'), el('span', {}, failure?.text ?? ''));
    else if (view) line.push(el('b', { id: 'ops-size' }, sizeText(sizing)));
    if (state === 'rejected') result.push(el('span', { class: 'badge solid' }, '適用できません'), el('span', {}, note?.text ?? ''));
    else if (note && state === 'ready') result.push(...(note.kind === 'warn' ? [el('span', { class: 'badge' }, '注意')] : []), el('span', {}, note.text));
    $('ops-line').replaceChildren(...line);
    $('ops-result').replaceChildren(...result);
    $('ops-result').hidden = result.length === 0;
    const showSave = Boolean(view) && ['ready', 'applying', 'rejected'].includes(state);
    $('ops-save').hidden = !showSave;
    $('ops-save').textContent = showSave ? blockedText(sizing) : '';
    if (result.length || state === 'applying' || state === 'checking' || state === 'unavailable') $('mesh-ops').querySelector('.ops-body').scrollTop = 0; // 結果・理由は、押した操作の位置から見えなくならないよう、上（状態の行）に戻す
    $('ops-retry').hidden = pending || !((state === 'checking' || state === 'unavailable') && failure?.retry);
    setBusy($('close-ops'), state === 'applying'); // 本文を出さない状態（開けません）でも必ず戻す。残すと、タップでは閉じられなくなる
    const showBody = Boolean(view) && state !== 'unavailable' && state !== 'loading';
    for (const id of ['ops-list-box', 'ops-undo-box', 'ops-add-box', 'ops-issues-box', 'ops-unverified-box']) $(id).hidden = !showBody;
    if (showBody) renderBody(view);
    // 隠した欄の中にフォーカスがあった（取り消しを押した直後など）ときは、見出しへ戻す
    if (hadFocus && (document.activeElement === document.body || document.activeElement?.offsetParent === null)) $('ops-title').focus({ preventScroll: true });
  }

  function renderBody(view) {
    const rows = operationRows(view);
    $('ops-empty').hidden = rows.length > 0;
    $('ops-list').hidden = rows.length === 0;
    $('ops-list').replaceChildren(...rows.map((row) => el('li', {},
      el('b', {}, row.label),
      el('span', { class: 'ops-dims' }, el('span', {}, `前 ${row.before}`), el('span', {}, `後 ${row.after}`)),
      ...row.details.map((line) => el('span', { class: 'fine' }, line)))));
    $('ops-undo-box').hidden = rows.length === 0; // 操作が無ければ、取り消しの欄ごと隠す
    // 大きさ未指定のときは「操作を足す」を状態の行のすぐ下へ。指定済みなら一覧・取り消しの後ろへ（DOM の順＝見える順）
    const addBox = $('ops-add-box');
    const anchor = view.sized ? $('ops-issues-box') : $('ops-list-box');
    if (addBox.nextElementSibling !== anchor) {
      const active = document.activeElement;
      const hadFocus = addBox.contains(active);
      anchor.before(addBox);
      if (hadFocus) active.focus({ preventScroll: true });
    }
    const locked = busy();
    setBusy($('ops-undo'), locked || !view.operations.length);
    setBusy($('ops-reset'), locked || !view.operations.length);
    for (const id of ['ops-add-scale', 'ops-add-orient']) setBusy($(id), locked);
    const issues = issueRows(view);
    $('ops-issues').replaceChildren(...issues.map((issue) => el('li', {}, el('span', { class: issue.level === 'error' ? 'badge solid' : 'badge' }, LEVEL_BADGE[issue.level]), issue.text)));
    $('ops-issues-none').hidden = issues.length > 0;
    $('ops-issues').hidden = issues.length === 0;
    $('ops-unverified').textContent = view.unverified.length ? `未検証: ${view.unverified.join('・')}` : '';
    $('ops-unverified-box').hidden = view.unverified.length === 0;
  }

  async function fetchPreview(assetId, signal) {
    const checked = validatePreview(await api.genPreview(assetId, signal));
    if (!checked.ok) throw new ApiError('invalid_preview', `${PREVIEW_FAILED}（${checked.reason}）`);
    if (checked.preview.id !== assetId || checked.preview.mock !== true) throw new ApiError('invalid_preview', `${PREVIEW_FAILED}（模擬の形ではありません）`);
    return checked.preview;
  }

  /**
   * サーバーの状態（view）を、要求を出した時点の結果（captured）に取り込む。force: 自分の PUT が成功した直後（必ず preview を取り直す）。
   *  - 応答が届いたときに、表示中の結果が captured と違えば（別の生成結果に替わっていれば）、何も書かずに { stale: true } を返す。
   *  - 手元の基準（updatedAt）と食い違えば、preview を取り直す。自分が送った一覧と同じなら「別の画面での変更」とは言わない。
   *  - preview を取り直せなかったら、sizing・updatedAt はサーバーの新しい値にし、previewStale を立てて（ドックは mm を出さない）、エラーを投げ直す。
   */
  async function adopt(view, { captured, force = false, signal, isLatest }) {
    const live = () => Boolean(captured) && shownOf() === captured && assetIdOf(captured) === view.id;
    if (!live()) return { stale: true };
    confirmed = view;
    const baseline = baselineOf(captured);
    const changed = baseline !== null && baseline !== view.updatedAt;
    const own = sent.get(captured) === JSON.stringify(view.operations);
    const conflict = !force && changed && !own;
    const mismatch = captured.preview.sized !== view.sized;
    if (force || changed || mismatch || captured.previewStale) {
      let preview;
      try {
        preview = await fetchPreview(view.id, signal);
      } catch (error) {
        if (isLatest() && live()) {
          captured.previewStale = true;
          captured.sizing = sizingOf(view);
          captured.updatedAt = view.updatedAt;
          onShown(captured);
        }
        throw error;
      }
      if (!isLatest() || !live()) return { stale: true };
      captured.preview = preview;
      captured.previewStale = false;
    }
    captured.updatedAt = view.updatedAt;
    captured.sizing = sizingOf(view);
    sent.delete(captured);
    onShown(captured);
    return { conflict };
  }

  /** パネルを開いたとき・「もう一度確かめる」・通信断の後に、サーバーの実際の状態を読む。 */
  async function load() {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    if (!assetId) return;
    const id = begin();
    const signal = abort.signal;
    const expected = expectedAfter;
    pending = true;
    if (expected) { state = 'checking'; } else { state = 'loading'; note = null; failure = null; }
    render();
    try {
      const view = readAssetView(await api.genAsset(assetId, signal), assetId);
      if (!requests.isLatest(id)) return;
      if (!view) throw new ApiError('invalid_response', '応答の形が想定と違います。');
      const applied = Boolean(expected) && JSON.stringify(view.operations) === JSON.stringify(expected.operations);
      const result = await adopt(view, { captured, force: applied, signal, isLatest: () => requests.isLatest(id) });
      if (result.stale || !requests.isLatest(id)) return;
      state = 'ready';
      pending = false;
      failure = null;
      expectedAfter = null;
      if (expected) {
        // 通信が切れた後の確認: 送った一覧と同じなら適用されていた
        note = applied
          ? { text: `通信は途切れましたが、${expected.label}は適用されていました。`, kind: 'info' }
          : { text: `${expected.label}は適用されていませんでした。もう一度試せます。`, kind: 'warn' };
      } else {
        note = result.conflict ? { text: CONFLICT_TEXT, kind: 'warn' } : null;
      }
      if (result.conflict && !expected) notify(CONFLICT_TEXT);
      render();
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return;
      if (!(error instanceof ApiError)) console.error(error);
      pending = false;
      const next = failureState(error);
      if (next.state === 'stale') { state = 'ready'; expectedAfter = null; note = { text: `${PREVIEW_FAILED}画面の形は前のままです。`, kind: 'warn' }; render(); return; }
      state = next.state === 'checking' ? 'checking' : 'unavailable'; // GET は 400 を返さない。返ったら想定外（開けない扱い）
      failure = { text: next.text, retry: next.state === 'checking' || next.retry !== false };
      render();
    }
  }

  /** 次の一覧を PUT で置き換える。成功したら preview を取り直す。 */
  async function apply(next, { label, done }) {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    if (busy() || !assetId || !confirmed) return;
    const id = begin();
    const signal = abort.signal;
    state = 'applying';
    note = null;
    pending = true;
    sent.set(captured, JSON.stringify(next));
    render();
    let saved = false;
    try {
      const view = readAssetView(await api.genSetOperations(assetId, next, signal), assetId);
      if (!requests.isLatest(id)) return;
      if (!view) throw new ApiError('invalid_response', '応答の形が想定と違います。');
      saved = true; // サーバーには保存された。以降の失敗は「形の表示を更新できなかった」だけ
      const result = await adopt(view, { captured, force: true, signal, isLatest: () => requests.isLatest(id) });
      if (result.stale || !requests.isLatest(id)) return;
      state = 'ready';
      pending = false;
      failure = null;
      note = { text: done, kind: 'info' };
      render();
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return;
      if (!(error instanceof ApiError)) console.error(error);
      pending = false;
      const next2 = failureState(error);
      if (saved) {
        // 一覧は保存されたが、形を取り直せなかった（ステージは前の形のまま。ドックは mm を出さない）
        state = 'ready';
        note = { text: `${label}は保存されましたが、${PREVIEW_FAILED}画面の形は前のままです。`, kind: 'warn' };
        render();
        return;
      }
      if (next2.state === 'rejected') {
        state = 'rejected';
        note = { text: next2.text, kind: 'error' };
        render();
        return;
      }
      if (next2.state === 'checking') {
        // 届いたかどうか分からない。次の操作の前に、GET して実際の状態を確かめる
        failure = { text: next2.text, retry: true };
        expectedAfter = { operations: next, label };
        state = 'checking';
        load();
        return;
      }
      state = 'unavailable';
      failure = { text: next2.text, retry: next2.retry !== false };
      render();
    }
  }

  /** 入力欄の直下の理由。見える位置へ寄せる（パネルの本文は縦にスクロールする）。 */
  function showError(text, which = 'size') {
    const box = $(which === 'size' ? 'ops-error' : 'ops-orient-error');
    const field = which === 'size' ? $('ops-to') : $('ops-up');
    box.hidden = !text;
    box.textContent = text ?? '';
    if (text) { field.setAttribute('aria-invalid', 'true'); box.scrollIntoView({ block: 'nearest' }); } else field.removeAttribute('aria-invalid');
  }

  function addScale() {
    if (busy() || !confirmed) return;
    showError(null, 'orient');
    const entry = readSizeEntry($('ops-to').value);
    if (!entry.ok) { showError(entry.message); $('ops-to').focus({ preventScroll: true }); return; }
    const built = withScale(confirmed.operations, { axis: $('ops-axis').value, to: entry.value });
    if (!built.ok) { showError(built.message); return; }
    showError(null);
    apply(built.operations, DONE.scale);
  }

  function addOrient() {
    if (busy() || !confirmed) return;
    showError(null);
    const up = $('ops-up').value;
    if (up === '+z') { showError(NOOP_ORIENT_TEXT, 'orient'); return; } // 何も変えない操作は、一覧に増やさない
    const built = withOrient(confirmed.operations, up);
    if (!built.ok) { showError(built.message, 'orient'); return; }
    showError(null, 'orient');
    apply(built.operations, DONE.orient);
  }

  function undo(build, kind) {
    if (busy() || !confirmed) return;
    const built = build(confirmed.operations);
    if (!built.ok) { note = { text: built.message, kind: 'warn' }; render(); return; }
    showError(null);
    showError(null, 'orient');
    apply(built.operations, DONE[kind]);
  }

  /** 元の形に戻す: 操作が 2 件以上なら、消える件数を示して確認する。1 件なら確認しない。 */
  async function resetAll() {
    if (busy() || !confirmed) return;
    const count = confirmed.operations.length;
    if (count >= 2) {
      const ok = await confirm(resetConfirmText(count), '元の形に戻す');
      if (!ok || !open) return;
    }
    undo(cleared, 'reset');
  }

  function openPanel() {
    const shown = shownOf();
    if (open || !shown) return;
    open = true;
    opener = document.activeElement;
    confirmed = null;
    state = 'loading';
    note = null;
    failure = null;
    expectedAfter = null;
    showError(null);
    showError(null, 'orient');
    root.hidden = false;
    onOpen();
    render();
    $('ops-title').focus({ preventScroll: true });
    load();
  }

  /** 閉じる。force: 設計に戻るときなど、通信中でも閉じる。パネルが開いていなくても、進行中の要求（結果を見せ直したときの確認など）の応答は捨てる。 */
  function closePanel({ force = false } = {}) {
    if (force) { requests.invalidate(); abort?.abort(); }
    if (!open || (state === 'applying' && !force)) return false;
    open = false;
    requests.invalidate();
    abort?.abort();
    root.hidden = true;
    onClose();
    const target = opener;
    opener = null;
    if (!force) (target?.isConnected && target.offsetParent ? target : $('gen-ops')).focus({ preventScroll: true });
    return true;
  }

  /**
   * 結果をもう一度表示するたびに、asset を GET し直す。updatedAt が手元と違えば、別の画面で変更されたものとして最新を表示する。
   * 通信できなければ何もしない（表示は変えない。パネルを開けば、あらためて確かめる）。
   * 応答が届いたとき、表示中の結果が要求を出したときと違えば（別の生成結果に替わっていれば）、何も書かない。
   */
  async function syncOnShow() {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    if (!assetId || open) return;
    const id = begin();
    const signal = abort.signal;
    try {
      const view = readAssetView(await api.genAsset(assetId, signal), assetId);
      if (!view || !requests.isLatest(id)) return;
      const result = await adopt(view, { captured, signal, isLatest: () => requests.isLatest(id) });
      if (!result.stale && requests.isLatest(id) && result.conflict) notify(CONFLICT_TEXT);
    } catch (error) {
      if (!(error instanceof ApiError)) console.error(error);
    }
  }

  $('gen-ops').addEventListener('click', openPanel);
  $('close-ops').addEventListener('click', () => { if ($('close-ops').getAttribute('aria-disabled') !== 'true') closePanel(); });
  $('ops-add-scale').addEventListener('click', addScale);
  $('ops-add-orient').addEventListener('click', addOrient);
  $('ops-undo').addEventListener('click', () => { if ($('ops-undo').getAttribute('aria-disabled') !== 'true') undo(withoutLast, 'undo'); });
  $('ops-reset').addEventListener('click', () => { if ($('ops-reset').getAttribute('aria-disabled') !== 'true') resetAll(); });
  $('ops-retry').addEventListener('click', () => load());
  $('ops-to').addEventListener('input', () => showError(null));
  $('ops-up').addEventListener('change', () => showError(null, 'orient'));
  $('ops-to').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); addScale(); } });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); closePanel(); }
  });

  return {
    isOpen: () => open,
    close: closePanel,
    syncOnShow,
    /** テスト・診断用（保存はしない）。 */
    snapshot: () => ({ open, state, operations: confirmed ? confirmed.operations.length : null }),
  };
}
