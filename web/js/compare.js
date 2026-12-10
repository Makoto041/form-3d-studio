// 参考画像と形を見比べる画面（Issue #20-A）。メモリ上の情報だけを使う。
// - 画像: 添付中の縮小画像、または送信済みで会話に残してある縮小画像（blob URL）。新しく保存・送信・ログ出力はしない。
// - 観察: /api/generate の応答 image.observations。型と長さを確かめ、確度（seen / inferred / unknown）で分けるだけで、
//   画面の側で推測を作らない。画像と形が合っているかの判定もしない。
// 判定の関数は DOM に触れない（test/compare-view.test.js が確かめる）。

export const OBSERVATION_LIMITS = Object.freeze({ count: 8, feature: 60, value: 200 });
export const CERTAINTIES = Object.freeze(['seen', 'inferred', 'unknown']);
export const CERTAINTY_GROUPS = Object.freeze({ seen: '画像から分かる', inferred: '推測', unknown: '画像からは分からない' });

export const STATE_VIEW = Object.freeze({
  none: { badge: '画像なし', text: '比べる参考画像がありません。' },
  unsent: { badge: '未送信', text: 'まだ送っていません。指示と一緒に送ると、この画像が 1 回だけ送られます。' },
  sending: { badge: '送信中', text: '送信しています。結果が届くまでお待ちください。' },
  cancelled: { badge: '中断', text: '送信を止めました。画像は届いている場合があります。' },
  unanalyzed: { badge: '未解析', text: 'モックのため画像は解析していません。形は文章の指示だけから作りました。' },
  analyzed: { badge: '解析あり', text: '画像から読み取った特徴です。' },
  failed: { badge: '送信できませんでした', text: '送信できませんでした。もう一度送れます。画像は付いたままです。' },
  'failed-budget': { badge: '停止中', text: '今月の AI は停止中です。画像は解析されていません。' },
  'failed-daily': { badge: '上限', text: '今日はもう送れません。画像は解析されていません。' },
  'failed-image': { badge: '画像が使えません', text: 'この画像は使えませんでした。別の画像を付けてください。' },
  'offline-local': { badge: '端末内', text: '参考画像は送信していません。' },
});
export const IMAGE_BROKEN = '画像を表示できません。';
/** 失敗の種類（failure.code から決まった 4 区分）。budget: 月の予算 / daily: 日次の上限 / image: 画像の問題 / other: それ以外。 */
export function failureKind(code) {
  if (code === 'budget_exceeded') return 'budget';
  if (code === 'daily_limit') return 'daily';
  if (code === 'invalid_image' || code === 'image_too_large') return 'image';
  return 'other';
}
const FAILED_STATE = { budget: 'failed-budget', daily: 'failed-daily', image: 'failed-image', other: 'failed' };
export const CHANGED_NOTE = '画像を送った後に形が変わっています。';
export const NO_OBSERVATIONS = '読み取った特徴はありません。';

/** 観察の 1 件。型・長さ・確度が決まりどおりのものだけを通す（文字列は前後の空白を落とす）。 */
function cleanObservation(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  if (typeof o.feature !== 'string' || typeof o.value !== 'string' || !CERTAINTIES.includes(o.certainty)) return null;
  const feature = o.feature.trim();
  const value = o.value.trim();
  if (!feature || !value || feature.length > OBSERVATION_LIMITS.feature || value.length > OBSERVATION_LIMITS.value) return null;
  return { feature, value, certainty: o.certainty };
}

/** 応答の observations を表示できる形にする。配列でなければ空。おかしい項目は捨て、件数は上限まで。 */
export function cleanObservations(raw) {
  if (!Array.isArray(raw)) return [];
  const items = [];
  for (const o of raw.slice(0, 64)) {
    const item = cleanObservation(o);
    if (item) items.push(item);
    if (items.length >= OBSERVATION_LIMITS.count) break;
  }
  return items;
}

/** 確度ごとの振り分け（表示順は seen → inferred → unknown）。 */
export function groupObservations(items) {
  const groups = Object.fromEntries(CERTAINTIES.map((c) => [c, []]));
  for (const item of items) groups[item.certainty].push(item);
  return groups;
}

/**
 * 送信の結果を、会話の 1 件に持たせる形にする（メモリ上だけ。下書きには入れない）。
 * image は応答の image。local は端末内で処理した応答（サーバーを使わなかった）。
 * 応答に受け取りの記録（received === true）が無ければ null（画面の側で状態を作らない）。
 */
export function makeImageResult(image, { local = false, spec = null } = {}) {
  if (local) return { local: true, analyzed: false, observations: [], spec };
  if (!image || typeof image !== 'object' || image.received !== true) return null;
  return { analyzed: image.analyzed === true, observations: cleanObservations(image.observations), spec };
}

/** 設計が、画像を送った後に変わっているか（参照が同じなら同じ。違えば中身を比べる）。 */
export function designChanged(sent, current) {
  if (!sent || !current || sent === current) return false;
  return JSON.stringify(sent) !== JSON.stringify(current);
}

const fromMessage = (message) => {
  const result = message.imageResult;
  return {
    state: result.local ? 'offline-local' : result.analyzed ? 'analyzed' : 'unanalyzed',
    url: message.thumb,
    observations: result.analyzed ? cleanObservations(result.observations) : [],
    spec: result.spec,
    message,
  };
};
const sentOk = (m) => Boolean(m && m.thumb && m.imageResult && !m.imageResult.failed && !m.imageResult.cancelled);

/**
 * いま何を見せるか。優先順: 指定された送信済みの 1 件 → 添付中の画像（未送信 / 送信に失敗）→ 最新の送信済み。
 * 失敗・中断した送信は、その画像がまだ付いているときだけ扱う（外した画像の URL は解放済み）。
 * busy: その添付が送られている最中（送信中は「未送信」と言わず、外す操作も出さない）。
 */
export function resolveView(messages, attachment, preferred = null, busy = false) {
  if (preferred && messages.includes(preferred) && sentOk(preferred)) return fromMessage(preferred);
  if (attachment) {
    const mark = messages.findLast((m) => (m.imageResult?.failed || m.imageResult?.cancelled) && m.thumb === attachment.url);
    const state = busy ? 'sending' : !mark ? 'unsent' : mark.imageResult.cancelled ? 'cancelled' : FAILED_STATE[failureKind(mark.imageResult.code)];
    return { state, url: attachment.url, observations: [], spec: null, message: mark ?? null };
  }
  const latest = messages.findLast(sentOk);
  if (latest) return fromMessage(latest);
  return { state: 'none', url: null, observations: [], spec: null, message: null };
}

// ---------------------------------------------------------------- 画面

const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false && c !== ''));
  return node;
};

/**
 * @param {object} deps
 *   getMessages / getAttachment / getSpec / isBusy: 状態の読み取り（参照だけ。isBusy は表示中の添付が送られている最中か）
 *   closeDetails: 寸法の編集（#details）を閉じる（見比べと同時には開かない）
 *   onFix: 「指示を直す」で、入力欄へ戻す / onRemove: 「画像を外す」（添付の解除。URL の解放は呼び出し側）
 */
export function createCompare({ getMessages, getAttachment, getSpec, isBusy = () => false, closeDetails = () => {}, onFix, onRemove }) {
  const root = document.getElementById('compare');
  const app = document.getElementById('app');
  const studio = document.getElementById('studio');
  const menuEntry = document.getElementById('menu-compare');
  let isOpen = false;
  let preferred = null;
  let opener = null;

  const broken = new Set(); // 読み込めなかった画像の URL
  const view = () => resolveView(getMessages(), getAttachment(), preferred, isBusy());
  const available = () => view().state !== 'none';

  function syncEntry() {
    menuEntry.hidden = !available();
  }

  function render() {
    const body = root.querySelector('#compare-body');
    if (!isOpen) { body.replaceChildren(); return; }
    const current = view();
    const { state } = current;
    root.dataset.state = state;
    const text = STATE_VIEW[state];
    const nodes = [];
    if (current.url) {
      const url = current.url;
      nodes.push(broken.has(url)
        ? el('p', { class: 'compare-broken' }, IMAGE_BROKEN)
        : el('figure', { class: 'compare-figure' },
          el('img', { class: 'compare-image', src: url, alt: '参考画像（縮小したもの）', onerror: () => { broken.add(url); if (isOpen) render(); } })));
    }
    nodes.push(el('p', { class: 'compare-status', role: 'status' }, el('span', { class: 'badge' }, text.badge), text.text));
    if (current.spec && designChanged(current.spec, getSpec())) nodes.push(el('p', { class: 'compare-changed' }, CHANGED_NOTE));
    if (state === 'analyzed') {
      const groups = groupObservations(current.observations);
      const shown = CERTAINTIES.filter((c) => groups[c].length);
      if (!shown.length) nodes.push(el('p', { class: 'compare-empty' }, NO_OBSERVATIONS));
      for (const certainty of shown) {
        nodes.push(el('section', { class: 'compare-group', 'data-certainty': certainty },
          el('h3', {}, CERTAINTY_GROUPS[certainty]),
          el('ul', {}, ...groups[certainty].map((o) => el('li', {}, el('b', {}, o.feature), el('span', {}, o.value))))));
      }
    }
    const canRemove = ['unsent', 'cancelled', 'failed', 'failed-budget', 'failed-daily', 'failed-image'].includes(state);
    const canFix = !['sending', 'failed-budget', 'failed-daily', 'failed-image', 'none'].includes(state);
    nodes.push(el('div', { class: 'compare-actions' },
      canFix && el('button', { type: 'button', class: 'link', id: 'compare-fix', onclick: fix }, state === 'unsent' ? '指示を書く' : '指示を直す'),
      canRemove && el('button', { type: 'button', class: 'link', id: 'compare-remove', onclick: remove }, '画像を外す')));
    nodes.push(el('p', { class: 'fine' }, 'この画面は、画像と形が合っているかを判定しません。画像は保存せず、この画面を再読み込みすると消えます。'));
    body.replaceChildren(...nodes);
  }

  function open(message = null) {
    if (isOpen) return;
    preferred = message;
    if (!available()) return;
    closeDetails(); // 寸法の編集と同時には開かない（閉じると、その焦点の戻しが先に済む）
    opener = document.activeElement;
    isOpen = true;
    root.hidden = false;
    app.dataset.compare = '';
    studio.inert = true; // 覆われている会話側へフォーカスや読み上げが入らないようにする
    render();
    document.getElementById('compare-title').focus({ preventScroll: true });
  }

  function close({ focus = true } = {}) {
    if (!isOpen) return;
    isOpen = false;
    preferred = null;
    render(); // 先に画像の要素を外す（URL の解放は、その後に呼び出し側が行う）
    root.hidden = true;
    delete app.dataset.compare;
    studio.inert = false;
    if (focus) (opener?.isConnected && opener.offsetParent ? opener : document.getElementById('open-menu')).focus({ preventScroll: true });
    opener = null;
  }

  function fix() {
    close({ focus: false });
    onFix();
  }

  function remove() {
    // 表示から画像を外してから、添付を解除する（解除は URL を解放する）
    const img = root.querySelector('.compare-image');
    if (img) img.remove();
    close({ focus: false });
    onRemove();
    document.getElementById('open-menu').focus({ preventScroll: true });
  }

  /** 状態が変わったとき（描き直し・添付の変更）。開いていれば中身を更新し、画像が無くなっていれば閉じる。 */
  function refresh() {
    syncEntry();
    if (!isOpen) return;
    if (!available()) { close(); return; }
    render();
  }

  /** 制作メモの縮小画像を、比較を開く 44px 以上のボタンにする（比較できる結果があるときだけ）。 */
  function wrapThumb(message, img, beforeOpen = () => {}) {
    if (!sentOk(message)) return img;
    return el('button', { type: 'button', class: 'msg-thumb-button', 'aria-label': '参考画像と比べる', onclick: () => { beforeOpen(); open(message); } }, img, el('span', { class: 'msg-thumb-label', 'aria-hidden': 'true' }, '比べる'));
  }

  document.getElementById('compare-close').addEventListener('click', () => close());
  document.getElementById('open-menu').addEventListener('click', syncEntry);
  // ステージ（#view）などに焦点があっても Esc で閉じる。ダイアログが開いているとき・他の処理が受けたときは何もしない。
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen && !e.defaultPrevented && !document.querySelector('dialog[open]')) { e.preventDefault(); close(); }
  });
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } });
  // 模擬の形の結果・全画面の間は出さない（メニューも隠れるが、開いたまま入った場合に備える）
  new MutationObserver(() => { if (app.dataset.gen || app.hasAttribute('data-preview')) close({ focus: false }); })
    .observe(app, { attributes: true, attributeFilter: ['data-gen', 'data-preview'] });
  syncEntry();

  return { open, close, refresh, available, wrapThumb, isOpen: () => isOpen };
}
