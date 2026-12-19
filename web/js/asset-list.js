// 生成したメッシュの一覧（B-2）。読むだけの GET /api/gen/assets を表示し、行を押したら onOpen(id) に任せる
// （開き直しは既存の流れ: gen.js の openAsset → 結果の表示 → 「大きさ・加工」パネルが ?recheck=1 で確かめる）。
// サーバーから来た文字列は textContent だけで描く（innerHTML は使わない）。id は UUID の形だけ通す。
// 画面の文言に「下書き」「確定」「token」は使わない（Issue #41 の文言方針）。「作品に保存」は、保存の入口ができたので使ってよい。
import { icon } from './icons.js';

export const ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LIST_LIMIT = 50;
export const TEXT = Object.freeze({
  entry: '生成したメッシュ',
  empty: '生成したメッシュはまだありません。',
  emptyHint: '作りたい形を指示して「生成方式の提案」から作ると、ここに並びます。',
  failed: '一覧を読み込めませんでした。',
  retry: 'もう一度読み込む',
  brokenName: '読み込めない項目',
  brokenNote: 'データが壊れているため開けません',
  more: `新しい ${LIST_LIMIT} 件を表示しています。それより古いものはここには出ません。`,
  mockNote: '生成した模擬の形をすべて並べます。作品に保存したものは、作品一覧の「Mesh」にも並びます。',
  notShown: '表示できない形式です',
  opening: '開いています…',
});

const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isDate = (v) => isText(v, 40) && !Number.isNaN(Date.parse(v));

/**
 * 一覧の応答を確かめる。応答全体の形（配列でない・件数超過・more が真偽値でない）が違えば null（画面は「読み込めませんでした」）。
 * 行ごとの形が違えば、その行だけ broken（id が UUID でなければ id は null。どちらも押せない）。
 */
export function readAssetList(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.assets) || typeof raw.more !== 'boolean' || raw.assets.length > 100) return null;
  const rows = raw.assets.map((row) => {
    const id = row && typeof row === 'object' && typeof row.id === 'string' && ASSET_ID.test(row.id) ? row.id : null;
    if (id === null || row.broken === true) return { id, broken: true };
    if (!isText(row.name, 200) || typeof row.mock !== 'boolean' || !isDate(row.updatedAt) || !Number.isInteger(row.triangles) || row.triangles < 0) return { id, broken: true };
    return { id, broken: false, name: row.name, mock: row.mock, updatedAt: row.updatedAt, triangles: row.triangles };
  });
  return { rows, more: raw.more };
}

const formatDate = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : value);
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== ''));
  return node;
}

/**
 * @param {object} deps
 * @param {{genAssets?: Function}} deps.api
 * @param {(id: string) => Promise<{ok: boolean, message?: string}>} deps.onOpen 行を押した（開けるのは、模擬の形で壊れていない行だけ）
 * @param {() => void} [deps.onClose] 一覧を閉じた（進行中の開き直しを捨てるため）
 */
export function createAssetList({ api, onOpen, onClose = () => {} }) {
  const root = document.getElementById('assets');
  const body = document.getElementById('assets-body');
  const status = document.getElementById('assets-status');
  let token = 0;
  let picking = false;

  const setBusy = (id) => {
    for (const li of body.querySelectorAll('.asset-row')) {
      const button = li.querySelector('button.open');
      if (!button) continue;
      const mine = li.dataset.id === id;
      button.disabled = id !== null && !mine;
      if (mine) { li.setAttribute('aria-busy', 'true'); button.querySelector('small').textContent = TEXT.opening; } else li.removeAttribute('aria-busy');
    }
  };

  /** 行を押した: 開いている間は、その行に「開いています…」を出し、ほかの行は押せなくする。開けなければ、見出しの下に理由を出す。 */
  async function pick(id) {
    if (picking) return;
    picking = true;
    status.hidden = true;
    setBusy(id);
    try {
      const result = await onOpen(id);
      if (result && result.ok === false && result.message) { status.textContent = result.message; status.hidden = false; }
    } catch { status.textContent = '開けませんでした。'; status.hidden = false; } finally {
      picking = false;
      for (const li of body.querySelectorAll('.asset-row')) { li.removeAttribute('aria-busy'); const b = li.querySelector('button.open'); if (b) { b.disabled = false; b.querySelector('small').textContent = li.dataset.meta; } }
    }
  }

  function paintRows({ rows, more }) {
    if (!rows.length) {
      body.replaceChildren(el('div', { class: 'empty-state' }, el('p', {}, TEXT.empty), el('p', { class: 'fine' }, TEXT.emptyHint)));
      return;
    }
    const list = el('ul', { class: 'asset-list' }, ...rows.map((row) => {
      if (row.broken) return el('li', { class: 'asset-row broken' }, el('span', { class: 'asset-text' }, el('b', { class: 'work-title' }, TEXT.brokenName), el('small', {}, TEXT.brokenNote)));
      const openable = row.mock; // 結果の画面は模擬の形だけを見せる（gen.js と同じ条件）
      const meta = [`更新 ${formatDate(row.updatedAt)}`, `三角形 ${row.triangles.toLocaleString('en-US')}`, openable ? null : TEXT.notShown].filter(Boolean).join(' ・ ');
      const text = el('span', { class: 'asset-text' }, el('b', { class: 'work-title' }, row.name), el('small', {}, meta));
      if (!openable) return el('li', { class: 'asset-row broken' }, text);
      const button = el('button', { type: 'button', class: 'open' }, text, el('span', { class: 'asset-go', 'aria-hidden': 'true' }, icon('chevron')));
      button.addEventListener('click', () => pick(row.id));
      const li = el('li', { class: 'asset-row', 'data-id': row.id, 'data-meta': meta }, button);
      return li;
    }));
    body.replaceChildren(el('p', { class: 'fine asset-note' }, TEXT.mockNote), list, more ? el('p', { class: 'fine asset-more' }, TEXT.more) : '');
  }

  async function load() {
    const mine = ++token;
    body.replaceChildren(el('p', { class: 'asset-loading' }, '読み込み中…'));
    try {
      const list = readAssetList(await api.genAssets(LIST_LIMIT));
      if (mine !== token) return;
      if (!list) throw new Error('invalid');
      paintRows(list);
    } catch {
      if (mine !== token) return;
      const retry = el('button', { type: 'button', class: 'link', id: 'assets-retry' }, TEXT.retry);
      retry.addEventListener('click', load);
      body.replaceChildren(el('div', { class: 'empty-state', role: 'alert' }, el('p', {}, TEXT.failed), retry));
    }
  }

  function open() {
    status.hidden = true;
    if (!root.open) root.showModal();
    return load();
  }
  function close() { if (root.open) root.close(); }
  // 閉じ方によらず（閉じるボタン・Esc・開けたあと）、進行中の一覧の読み込みと開き直しを捨てる
  root.addEventListener('close', () => { if (root.open) return; token += 1; onClose(); }); // close は遅れて届く: すぐ開き直していたら何もしない
  document.getElementById('close-assets').addEventListener('click', close);
  return { open, close };
}
