// 作品一覧の「メッシュ」の節（C-2b）。GET /api/gen/mesh-works の応答を厳格に読み、行を描く。読むだけ（書き込みの経路は持たない）。
// サーバーから来た文字列は textContent だけで描く（innerHTML は使わない）。id は UUID の形だけ通す。
// 小さな絵は描かない（実メッシュを偽らない）。中立の枠に線のアイコンを置く。画面の文言に「確定」「下書き」「token」は使わない。
import { icon } from './icons.js';
import { OPERATIONS_MAX, operationLabel, readOperation, sizedDimensions } from './mesh-ops.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LIST_MAX = 100;
export const VERSIONS_MAX = 100;
export const NAME_LIMIT = 200;
export const TEXT = Object.freeze({
  label: '模擬',
  failed: 'メッシュの作品を読み込めませんでした。',
  retry: 'もう一度読み込む',
  brokenName: '読み込めない項目',
  brokenNote: 'データが壊れているため開けません',
  notShown: '表示できない形式です',
  opening: '開いています…',
  openFailed: '開けませんでした。',
  notFound: '作品が見つかりません。',
  offline: 'サーバーに接続できません。',
  timeout: 'サーバーの応答がタイムアウトしました。',
  notLoaded: '作品を読み込めませんでした。',
  badData: '作品のデータが想定と違います。',
  moreNote: (n) => `新しい ${n} 件を表示しています。それより古いものはここには出ません。`,
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isDate = (v) => isText(v, 40) && !Number.isNaN(Date.parse(v));
const isSeq = (v) => Number.isSafeInteger(v) && v >= 1;
const isUuid = (v) => typeof v === 'string' && UUID.test(v);
const HEX64 = /^[0-9a-f]{64}$/;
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
  if (head.broken === true || typeof head.token !== 'string' || !HEX64.test(head.token) || !isUuid(head.assetId) || !isObject(head.source) || typeof head.source.mock !== 'boolean') return null;
  return { id: w.id, name: w.name, versionCount: w.versionCount, head: { seq: head.seq, assetId: head.assetId, token: head.token, mock: head.source.mock } };
}

/**
 * 作品 1 件の応答から、版の履歴の元になる一覧を読む（seq の降順）。readMeshWork が通る応答だけ（同じ関門）。
 * 版ごとに検証し、読めない版・模擬でない版・最新の版と資産が違う版（戻す先の資産が別）・操作の一覧が不正な版は { seq, broken: true }（選べない行。ほかの版は生かす）。seq が重複していれば null。
 * 戻すときに送る operations は、画面が知っている操作だけに正規化したもの。
 */
export function readMeshVersions(raw, expectedId) {
  const work = readMeshWork(raw, expectedId);
  if (work === null) return null;
  const seen = new Set();
  const out = [];
  for (const v of raw.work.versions) {
    if (seen.has(v.seq)) return null;
    seen.add(v.seq);
    const ops = isObject(v) && Array.isArray(v.operations) && v.operations.length <= OPERATIONS_MAX ? v.operations.map(readOperation) : null;
    const dims = isObject(v.check) ? v.check.dimensions : null;
    const ok = v.broken !== true && v.assetId === work.head.assetId && ops !== null && ops.every((op) => op !== null) && isDate(v.savedAt) && typeof v.token === 'string' && HEX64.test(v.token) && isText(v.name, NAME_LIMIT)
      && isObject(v.source) && v.source.mock === true && isText(v.source.provider, 80) && Array.isArray(dims) && dims.length === 3 && dims.every(isDim);
    out.push(ok ? { seq: v.seq, broken: false, savedAt: v.savedAt, token: v.token, name: v.name, operations: ops, provider: v.source.provider, dimensions: [...dims] } : { seq: v.seq, broken: true });
  }
  return out.sort((a, b) => b.seq - a.seq);
}

/** 操作の要約: 先頭の操作と「ほか n 件」。無ければ元の形のまま。 */
export const opsSummary = (operations) => (operations.length === 0 ? '操作なし（元の形のまま）' : `${operationLabel(operations[0])}${operations.length > 1 ? ` ほか ${operations.length - 1} 件` : ''}`);

const formatDate = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** 行の小さな文の部分: 「最新 v3」「100 × 80 × 60 mm」「12/12 10:30」。寸法の丸めは既存の画面（開いたあとの表示）と同じ関数。 */
const metaParts = (row) => [`最新 v${row.head.seq}`, sizedDimensions(row.head.dimensions), formatDate(row.updatedAt)];
export const rowMeta = (row) => metaParts(row).join(' ・ ');

/**
 * 版の履歴の表示用（パネルが使う）。work は開いたときの作品の情報（versions は readMeshVersions の結果）、token・name は資産のいまの値。
 *  - current: 版の token がいまの token と同じ（戻す必要がない）。名前は見ない
 *  - exportSeq: 書き出しのファイル名に付ける版の番号。token と名前の両方が一致する版のうち最も新しいもの。無ければ null（版の名前はつけない）
 * 履歴が無ければ null。
 */
export function historyView(work, token, name) {
  if (!work || !Array.isArray(work.versions) || work.versions.length === 0) return null;
  const same = (v) => typeof token === 'string' && v.token === token;
  const rows = work.versions.map((v) => {
    const head = v.seq === work.seq;
    if (v.broken) return { seq: v.seq, broken: true, head };
    // 模擬の識別子（mock-creative など）は内部の名前なので、ラベルと重ねて出さない。模擬でない名前のときだけ添える
    const origin = /^mock(-|$)/.test(v.provider) ? TEXT.label : `${TEXT.label} ・ ${v.provider}`;
    return { seq: v.seq, broken: false, head, current: same(v), token: v.token, operations: v.operations, summary: opsSummary(v.operations), meta: [formatDate(v.savedAt), sizedDimensions(v.dimensions), origin].join(' ・ ') };
  });
  const hit = work.versions.filter((v) => !v.broken && same(v) && typeof name === 'string' && v.name === name).map((v) => v.seq);
  const count = Number.isSafeInteger(work.versionCount) ? work.versionCount : rows.length;
  const mismatch = typeof token === 'string' && rows.length > 0 && !rows.some((r) => r.current);
  const notes = [...(count > rows.length ? [`新しい ${rows.length} 件を表示しています。`] : []), ...(mismatch ? ['いまの形はどの版とも違います。'] : [])];
  return {
    title: `版の履歴（${count} 件）`,
    note: notes.length ? notes.join('') : null,
    rows,
    exportSeq: hit.length ? Math.max(...hit) : null,
  };
}

const NAME_SHORT = 20;
const short = (name) => { const chars = Array.from(String(name).replace(/\s+/g, ' ').trim()); return `${chars.slice(0, NAME_SHORT).join('')}${chars.length > NAME_SHORT ? '…' : ''}`; };

/**
 * 開いた作品と、いま見えている形の関係。token は、開いたあとに資産から読んだ版の識別子（読めていなければ null）。
 *  - same: 作品の最新の版と同じ形。「名前 ・ v2」
 *  - past: 最新ではない保存済みの版と同じ形（戻したあと）。「vN と同じ形（最新は vM）」
 *  - changed: どの版とも違う（作品に入っていない変更がある）。版の番号だけを出さない
 *  - unknown: まだ確かめていない。版の番号は出さない（fail closed）
 * work が無ければ null。名前は長ければ省略（描くときは textContent だけ）。
 */
export function workNote(work, token) {
  if (!work || typeof work.name !== 'string' || !Number.isInteger(work.seq)) return null;
  const name = short(work.name);
  const known = typeof token === 'string' && typeof work.token === 'string';
  // 最新ではないが、保存済みの過去の版のどれかと同じ形（戻したあと）: 注意ではなく「vN と同じ形」。複数あれば最も新しい版
  const past = known && token !== work.token && Array.isArray(work.versions)
    ? Math.max(0, ...work.versions.filter((v) => v && !v.broken && v.token === token && Number.isInteger(v.seq)).map((v) => v.seq)) : 0;
  const kind = !known ? 'unknown' : token === work.token ? 'same' : past > 0 ? 'past' : 'changed';
  const changed = `v${work.seq} のあとに、作品に入っていない変更があります。`;
  const pastText = `v${past} と同じ形（最新は v${work.seq}）`;
  return {
    kind,
    title: kind === 'same' ? `${name} ・ v${work.seq}` : kind === 'past' ? `${name} ・ ${pastText}` : name,
    warning: kind === 'changed' ? changed : null,
    subtitle: kind === 'same' ? `作品: ${name} ・ v${work.seq}` : kind === 'past' ? `作品: ${name} ・ ${pastText}` : kind === 'changed' ? `作品: ${name} ・ ${changed}` : `作品: ${name}`,
  };
}

/** 結果の表示から設計に戻るときの文。作品から開いた形は「保存していない」とは言わない（同じなら戻っただけ、違えば最新の版のあとの変更だけを伝える）。 */
export function leaveText(work, token) {
  const note = workNote(work, token);
  if (note === null) return '設計に戻りました。模擬の形は作品に保存していません。';
  if (note.kind === 'changed') return `設計に戻りました。v${work.seq} のあとの変更は作品に入っていません。`;
  return '設計に戻りました。';
}

/** 開けなかった理由の固定の文。サーバーの文は出さない（code と status から、端末の側の固定の文を選ぶ）。 */
export function openFailureText(error, name) {
  const code = error?.code;
  const status = error?.status;
  const reason = code === 'offline' ? TEXT.offline : code === 'timeout' ? TEXT.timeout : status === 404 ? TEXT.notFound : TEXT.notLoaded;
  return `「${short(name)}」を開けませんでした。${reason}`;
}

/** 作品のデータが想定と違う（読めない・模擬でない）ときの文。 */
export const badDataText = (name) => `「${short(name)}」を開けませんでした。${TEXT.badData}`;

/**
 * 資産を開き直す処理（gen.openAsset）の失敗に、作品名を前置きする。端末の側で作った文（fromServer が真でない）だけを使い、サーバーの文は固定の文に置き換える。
 * 文が空（取り消された・古い）なら、何も出さない（null）。
 */
export function assetFailureText(result, name) {
  if (!result || typeof result.message !== 'string' || result.message === '') return null;
  return `「${short(name)}」を開けませんでした。${result.fromServer === true ? TEXT.notLoaded : result.message}`;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : value);
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== ''));
  return node;
}

/** 小さな文の中身。区切りの「・」が行末に残らないよう、各部分は途中で折り返さない。openable でない行は、末尾に理由を足す。 */
function metaNodes(row, openable) {
  const parts = metaParts(row).map((t) => el('span', { class: 'seg' }, t));
  const nodes = parts.flatMap((node, i) => (i ? [' ・ ', node] : [node]));
  if (!openable) nodes.push(' ・ ', el('span', { class: 'seg' }, TEXT.notShown));
  return nodes;
}

/**
 * 行の描画。押せるのは、壊れていない模擬の行だけ。番号・削除の操作・小さな絵は置かない。
 * @param {Array} rows readMeshWorkList の rows
 * @param {(id: string, name: string) => Promise<{ok: boolean, message?: string}>} onOpen 行を押した（名前は、開けなかった文に前置きする）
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
      if (id !== null && mine) { li.setAttribute('aria-busy', 'true'); small.replaceChildren(TEXT.opening); } else { li.removeAttribute('aria-busy'); small.replaceChildren(...metaNodes(rowById.get(li.dataset.id), true)); }
    }
  };
  async function pick(id, name) {
    if (picking) return;
    picking = true;
    status.hidden = true;
    setBusy(id);
    try {
      const result = await onOpen(id, name);
      if (result && result.ok === false && result.message) { status.textContent = result.message; status.hidden = false; }
    } catch { status.textContent = TEXT.openFailed; status.hidden = false; } finally {
      picking = false;
      setBusy(null);
    }
  }
  const rowById = new Map(rows.filter((r) => !r.broken).map((r) => [r.id, r]));
  const list = el('ul', { class: 'asset-list mesh-rows', role: 'list', 'aria-labelledby': 'mesh-works-label' }, ...rows.map((row) => {
    if (row.broken) return el('li', { class: 'asset-row broken mesh-row' }, el('span', { class: 'asset-text' }, el('b', { class: 'work-title' }, TEXT.brokenName), el('small', {}, TEXT.brokenNote)));
    const text = el('span', { class: 'asset-text' }, row.head.mock ? el('span', { class: 'label' }, TEXT.label) : '', el('b', { class: 'work-title' }, row.name), el('small', {}, ...metaNodes(row, row.head.mock)));
    const frame = el('span', { class: 'mesh-frame', 'aria-hidden': 'true' }, icon('cube'));
    if (!row.head.mock) return el('li', { class: 'asset-row broken mesh-row' }, el('span', { class: 'mesh-body' }, frame, text));
    const button = el('button', { type: 'button', class: 'open', 'aria-label': `${row.name}。${TEXT.label}。${rowMeta(row)}` }, frame, text, el('span', { class: 'asset-go', 'aria-hidden': 'true' }, icon('chevron')));
    button.addEventListener('click', () => pick(row.id, row.name));
    return el('li', { class: 'asset-row mesh-row', 'data-id': row.id }, button);
  }));
  return list;
}
