// 作品一覧の「メッシュ」の節（C-2b）。GET /api/gen/mesh-works の応答を厳格に読み、行を描く。読むだけ（書き込みの経路は持たない）。
// サーバーから来た文字列は textContent だけで描く（innerHTML は使わない）。id は UUID の形だけ通す。
// 小さな絵は描かない（実メッシュを偽らない）。中立の枠に線のアイコンを置く。画面の文言に「確定」「下書き」「token」は使わない。
import { icon } from './icons.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LIST_MAX = 100;
export const VERSIONS_MAX = 100;
export const NAME_LIMIT = 200;
export const TEXT = Object.freeze({
  label: 'メッシュ ・ 模擬',
  failed: 'メッシュの作品を読み込めませんでした。',
  retry: 'もう一度読み込む',
  brokenName: '読み込めない項目',
  brokenNote: 'データが壊れているため開けません',
  notShown: '表示できない形式です',
  opening: '開いています…',
  openFailed: '開けませんでした。',
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isDate = (v) => isText(v, 40) && !Number.isNaN(Date.parse(v));
const isSeq = (v) => Number.isSafeInteger(v) && v >= 1;
const isUuid = (v) => typeof v === 'string' && UUID.test(v);
const isDim = (v) => Number.isFinite(v) && v >= 0 && v <= 1e6;

/**
 * 一覧の応答を読む。全体の形が違えば null（画面は「読み込めませんでした」）。
 * 行ごとに検証し、形が違う行（name が文字列でない・head が違う・id が UUID でない）はその行だけ broken（id が UUID でなければ id は null）。未知のキーは無視する。
 */
export function readMeshWorkList(raw) {
  if (!isObject(raw) || !Array.isArray(raw.works) || typeof raw.more !== 'boolean' || raw.works.length > LIST_MAX) return null;
  const rows = raw.works.map((row) => {
    const id = isObject(row) && isUuid(row.id) ? row.id : null;
    if (id === null || row.broken === true) return { id, broken: true };
    const head = row.head;
    if (!isText(row.name, NAME_LIMIT) || !isDate(row.createdAt) || !isDate(row.updatedAt) || !isSeq(row.versionCount) || !isObject(head)) return { id, broken: true };
    if (!isSeq(head.seq) || !isUuid(head.assetId) || typeof head.mock !== 'boolean' || !Array.isArray(head.dimensions) || head.dimensions.length !== 3 || !head.dimensions.every(isDim)) return { id, broken: true };
    return { id, broken: false, name: row.name, updatedAt: row.updatedAt, versionCount: row.versionCount, head: { seq: head.seq, assetId: head.assetId, mock: head.mock, dimensions: [...head.dimensions] } };
  });
  return { rows, more: raw.more };
}

/**
 * 作品 1 件の応答を読む（開くために要るものだけ: 最新の版の seq・assetId・模擬か）。expectedId と違う作品・最新の版が読めない・形が違えば null。
 * versions の並びは信用せず、seq が最大の版を最新とする。
 */
export function readMeshWork(raw, expectedId) {
  if (!isObject(raw) || !isObject(raw.work)) return null;
  const w = raw.work;
  if (!isUuid(w.id) || w.id !== expectedId || !isText(w.name, NAME_LIMIT) || !isSeq(w.versionCount) || !Array.isArray(w.versions) || w.versions.length === 0 || w.versions.length > VERSIONS_MAX) return null;
  let head = null;
  for (const v of w.versions) {
    if (!isObject(v) || !isSeq(v.seq)) return null;
    if (head === null || v.seq > head.seq) head = v;
  }
  if (head.broken === true || !isUuid(head.assetId) || !isObject(head.source) || typeof head.source.mock !== 'boolean') return null;
  return { id: w.id, name: w.name, versionCount: w.versionCount, head: { seq: head.seq, assetId: head.assetId, mock: head.source.mock } };
}

const formatDate = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const mm = (n) => String(Math.round(n * 10) / 10);

/** 行の小さな文: 「最新 v3 ・ 100 × 80 × 60 mm ・ 12/12 10:30」 */
export function rowMeta(row) {
  return [`最新 v${row.head.seq}`, `${row.head.dimensions.map(mm).join(' × ')} mm`, formatDate(row.updatedAt)].join(' ・ ');
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : value);
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== ''));
  return node;
}

/**
 * 行の描画。押せるのは、壊れていない模擬の行だけ。番号・削除の操作・小さな絵は置かない。
 * @param {Array} rows readMeshWorkList の rows
 * @param {(id: string) => Promise<{ok: boolean, message?: string}>} onOpen 行を押した
 * @param {HTMLElement} status 開けなかった理由を出す場所
 */
export function renderMeshWorkRows(rows, onOpen, status) {
  let picking = false;
  const items = () => [...list.querySelectorAll('.asset-row[data-id]')];
  const setBusy = (id) => {
    for (const li of items()) {
      const button = li.querySelector('button.open');
      const mine = li.dataset.id === id;
      button.disabled = id !== null && !mine;
      const small = button.querySelector('small');
      if (id !== null && mine) { li.setAttribute('aria-busy', 'true'); small.textContent = TEXT.opening; } else { li.removeAttribute('aria-busy'); small.textContent = li.dataset.meta; }
    }
  };
  async function pick(id) {
    if (picking) return;
    picking = true;
    status.hidden = true;
    setBusy(id);
    try {
      const result = await onOpen(id);
      if (result && result.ok === false && result.message) { status.textContent = result.message; status.hidden = false; }
    } catch { status.textContent = TEXT.openFailed; status.hidden = false; } finally {
      picking = false;
      setBusy(null);
    }
  }
  const list = el('ul', { class: 'asset-list mesh-rows' }, ...rows.map((row) => {
    if (row.broken) return el('li', { class: 'asset-row broken mesh-row' }, el('span', { class: 'asset-text' }, el('b', { class: 'work-title' }, TEXT.brokenName), el('small', {}, TEXT.brokenNote)));
    const meta = rowMeta(row);
    const text = el('span', { class: 'asset-text' }, el('span', { class: 'label' }, TEXT.label), el('b', { class: 'work-title' }, row.name), el('small', {}, row.head.mock ? meta : `${meta} ・ ${TEXT.notShown}`));
    const frame = el('span', { class: 'mesh-frame', 'aria-hidden': 'true' }, icon('cube'));
    if (!row.head.mock) return el('li', { class: 'asset-row broken mesh-row' }, el('span', { class: 'mesh-body' }, frame, text));
    const button = el('button', { type: 'button', class: 'open' }, frame, text, el('span', { class: 'asset-go', 'aria-hidden': 'true' }, icon('chevron')));
    button.addEventListener('click', () => pick(row.id));
    return el('li', { class: 'asset-row mesh-row', 'data-id': row.id, 'data-meta': meta }, button);
  }));
  return list;
}
