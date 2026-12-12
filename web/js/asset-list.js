// 生成したメッシュの一覧（B-2）。読むだけの GET /api/gen/assets を表示し、行を押したら onOpen(id) に任せる
// （開き直しは既存の流れ: gen.js の openAsset → 結果の表示 → 「大きさ・加工」パネルが ?recheck=1 で確かめる）。
// サーバーから来た文字列は textContent だけで描く（innerHTML は使わない）。id は UUID の形だけ通す。
// 画面の文言に「保存」「下書き」「確定」は使わない（Issue #41 の文言方針）。

export const ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LIST_LIMIT = 50;
export const TEXT = Object.freeze({
  entry: '生成したメッシュ',
  empty: '生成したメッシュはまだありません。',
  emptyHint: '作りたい形を指示して「生成方式」から作ると、ここに並びます。',
  failed: '一覧を読み込めませんでした。',
  retry: 'もう一度読み込む',
  broken: '開けません',
  more: 'さらに古いものがあります。新しい順に表示しています。',
  mock: '模擬',
  notShown: 'この画面では開けません',
});

const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isDate = (v) => isText(v, 40) && !Number.isNaN(Date.parse(v));

/** 一覧の応答を確かめる。形が違えば null（行ごとに直さず、画面は「読み込めませんでした」にする）。 */
export function readAssetList(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.assets) || typeof raw.more !== 'boolean' || raw.assets.length > 100) return null;
  const rows = [];
  for (const row of raw.assets) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !ASSET_ID.test(row.id)) return null;
    if (row.broken === true) { rows.push({ id: row.id, broken: true }); continue; }
    if (!isText(row.name, 200) || typeof row.mock !== 'boolean' || !isDate(row.updatedAt) || !Number.isInteger(row.triangles) || row.triangles < 0) return null;
    rows.push({ id: row.id, broken: false, name: row.name, mock: row.mock, updatedAt: row.updatedAt, triangles: row.triangles });
  }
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
 */
export function createAssetList({ api, onOpen }) {
  const root = document.getElementById('assets');
  const body = document.getElementById('assets-body');
  const status = document.getElementById('assets-status');
  let token = 0;
  let picking = false;

  /** 行を押した: 開けなければ、一覧の下に理由を出す（開けたら onOpen が一覧を閉じる）。二重には押せない。 */
  async function pick(id) {
    if (picking) return;
    picking = true;
    status.hidden = true;
    try {
      const result = await onOpen(id);
      if (result && result.ok === false && result.message) { status.textContent = result.message; status.hidden = false; }
    } catch { status.textContent = '開けませんでした。'; status.hidden = false; } finally { picking = false; }
  }

  function paintRows({ rows, more }) {
    if (!rows.length) {
      body.replaceChildren(el('div', { class: 'empty-state' }, el('p', {}, TEXT.empty), el('p', { class: 'fine' }, TEXT.emptyHint)));
      return;
    }
    const list = el('ul', { class: 'asset-list' }, ...rows.map((row) => {
      if (row.broken) return el('li', { class: 'asset-row broken' }, el('span', { class: 'asset-text' }, el('b', { class: 'work-title' }, TEXT.broken)));
      const openable = row.mock; // 結果の画面は模擬の形だけを見せる（gen.js と同じ条件）
      const meta = [formatDate(row.updatedAt), `三角形 ${row.triangles.toLocaleString('en-US')}`, openable ? null : TEXT.notShown].filter(Boolean).join(' ・ ');
      const text = el('span', { class: 'asset-text' },
        el('b', { class: 'work-title' }, row.mock ? el('span', { class: 'badge mock' }, TEXT.mock) : null, row.name),
        el('small', {}, meta));
      if (!openable) return el('li', { class: 'asset-row broken' }, text);
      const button = el('button', { type: 'button', class: 'open' }, text);
      button.addEventListener('click', () => pick(row.id));
      return el('li', { class: 'asset-row' }, button);
    }));
    body.replaceChildren(list, more ? el('p', { class: 'fine asset-more' }, TEXT.more) : '');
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
  function close() { token += 1; if (root.open) root.close(); }
  document.getElementById('close-assets').addEventListener('click', close);
  return { open, close };
}
