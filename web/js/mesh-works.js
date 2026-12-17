// 作品一覧の「メッシュ」の節（C-2b）。GET /api/gen/mesh-works の応答を厳格に読み、行を描く。読むだけ（書き込みの経路は持たない）。
// サーバーから来た文字列は textContent だけで描く（innerHTML は使わない）。id は UUID の形だけ通す。
// 小さな絵は描かない（実メッシュを偽らない）。中立の枠に線のアイコンを置く。画面の文言に「確定」「下書き」「token」は使わない。
import { ApiError } from './api-error.js';
import { icon } from './icons.js';
import { CONFLICT_TEXT, OPERATIONS_MAX, TASK_TEXT, operationLabel, readOperation, sizedDimensions } from './mesh-ops.js';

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
 * 版の確認結果とプリンターの要約（再保存の照合用。読めなければ null で、版そのものは壊れ扱いにしない）。
 * サーバーの 409 の案内（offer.saved / current）と同じ項目: level・dimensions・warnings・unverified・selfIntersection（check.selfIntersection.status か null）・printer（name・build）。
 */
function contentOf(v) {
  const c = v.check;
  const p = v.printer;
  const list = (a) => Array.isArray(a) && a.length <= 64 && a.every((t) => typeof t === 'string');
  if (!isObject(c) || !isObject(p) || !['ok', 'warn'].includes(c.level) || !list(c.warnings) || !list(c.unverified) || !Array.isArray(c.dimensions) || c.dimensions.length !== 3 || !c.dimensions.every(isDim)) return null;
  if (!isText(p.name, 80) || !Array.isArray(p.build) || p.build.length !== 3 || !p.build.every(isDim)) return null;
  const si = c.selfIntersection;
  if (!(si === null || (isObject(si) && ['clear', 'limited'].includes(si.status)))) return null; // 無い（undefined）・形が違うときは照合に使えない
  return { level: c.level, dimensions: [...c.dimensions], warnings: [...c.warnings], unverified: [...c.unverified], selfIntersection: si === null ? null : si.status, printer: { name: p.name, build: [...p.build] } };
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
    out.push(ok ? { seq: v.seq, broken: false, savedAt: v.savedAt, token: v.token, name: v.name, operations: ops, provider: v.source.provider, dimensions: [...dims], content: contentOf(v) } : { seq: v.seq, broken: true });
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
    // 直前の版（seq - 1）と token が同じ版は、確認結果を更新（保存した値からの表示。写しの形式は変えない）
    const before = work.versions.find((w) => !w.broken && w.seq === v.seq - 1);
    return { seq: v.seq, broken: false, head, rewritten: Boolean(before && before.token === v.token), current: same(v), token: v.token, operations: v.operations, summary: opsSummary(v.operations), meta: [formatDate(v.savedAt), sizedDimensions(v.dimensions), origin].join(' ・ ') };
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
  if (work?.broken === true) return typeof work.name === 'string' ? { kind: 'unknown', title: short(work.name), warning: null, subtitle: `作品: ${short(work.name)}` } : null; // 最新の版を読めない作品: 名前だけ（版の番号は言わない）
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

// ---------------------------------------------------------------- 作品に保存（C-3）。純粋な関数だけ（通信・描画は mesh-ops.js）

export const SAVE_TEXT_SET = Object.freeze({
  title: '作品に保存',
  checking: '保存先を確かめています…',
  checkFailed: '保存先を確かめられませんでした。',
  recheck: 'もう一度確かめる',
  notExportable: 'この形は作品に保存できません。書き出せない理由は「問題・注意」にあります。',
  stale: '形の表示を更新できていないため、保存できません。',
  needConfirm: '作品に保存する前に、もう一度確かめてください。',
  fresh: '新しい作品として作品一覧に入ります。',
  freshLabel: '新しい作品として保存',
  saving: '保存しています…',
  notSaved: '作品には保存していません。',
  again: 'もう一度押すと保存できます。',
  closedWhileSaving: '保存の途中で閉じました。保存できたかは分かりません。もう一度開いて保存を押しても、版は重複しません。',
  leftUnsure: '保存できたかは分かりません。もう一度開いて保存を押しても、版は重複しません。',
  leftUnsureRestate: '再保存は、保存できたか分かりません。この形を開くと、確かめる操作ができます。', // 開き直しただけでは何も送らない・約束しない（開くと、確かめるボタンが出る）
  leftUnread: '作品に保存されているかは確かめていません。', // 保存先の読み込みに失敗したまま戻る（保存していないと言い切らない）
  conflictNotChecked: '最新を確かめられませんでした。作品には保存していません。「もう一度確かめる」で確かめてください。',
  historyExplain: '戻すと、いまの形がその版と同じになります。この操作では版は増えず、保存した版も消えません。',
  historyExplainSave: '戻した形を作品に残すには、上の「作品に保存」で新しい版として保存します。',
  unknownOutcome: '通信が途切れたため、保存できたか分かりません。',
  cutLead: '通信が途切れましたが、', // 読み直して事実（保存されていた・別の保存が先）が分かったときの前置き。「分かりません」と言った直後に言い切らない
  timeoutLead: 'サーバーの応答が時間内に届きませんでしたが、',
  cutCheckFailed: '通信が途切れたため、保存できたかを確かめられませんでした。', // 読み直しにも失敗したときの 1 文
  timeoutCheckFailed: 'サーバーの応答が時間内に届かなかったため、保存できたかを確かめられませんでした。',
  verifyFailed: '保存できたかを確かめられませんでした。',
  notYet: 'いまのところ作品には見当たりません（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。',
  serverReplied: 'サーバーがエラーを返しました。',
  notThereOther: '別の保存が先に入っていて、この保存は反映されていません。もう一度押せます。', // 最新の資産が自分の形のまま（押し直しが成立する）ときだけ
  notThereOtherUnchecked: '別の画面の保存が先に入っていて、この保存は反映されていません。最新を確かめられませんでした。「もう一度確かめる」で確かめてください。',
  replacedByOther: '別の画面の保存が先に入っていて、この保存は反映されていません。最新の内容を表示しました。',
  latestShown: '最新の内容を表示しました。',
  latestUnchecked: '最新を確かめられませんでした。「もう一度確かめる」で確かめてください。',
  unclear: '読み直しましたが、この保存が反映されたかは識別できません。作品の履歴で確かめてください。',
  serverButSaved: '応答はエラーでしたが、読み直したところ、',
});

const saveLabel = (seq) => `v${seq} として保存`;
const savedAs = (name, seq) => `「${short(name)}」を v${seq} として作品に保存しました。`;
const alreadyAs = (seq) => `すでに v${seq} として保存されています。`;

/**
 * 保存の欄の状態を、書き出しの文（ドック・ステージ・パネルの 1 行）に使う 5 つに分ける。
 *  - offer: 保存のボタンが出ている（作品に保存・書き出しができる） / saved: 最新の版と同じ形（seq つき） / unverified: 最新の版と同じ形だが、再保存による版かどうか確かめていない（seq つき。「保存済み」と言わない） / foreign: 最新の版と同じ加工だが、この再保存の版だとは確かめられなかった（seq つき。「保存済み」と言わない） / other: それ以外（確認中・確認失敗・過去の版と同じ形・確かめていない形など）
 * token は画面が確かめた版の識別子（文字列でなければ other）。resolve: 'resolving' | 'failed' | null
 */
export function saveStanding({ sizing, stale = false, work, resolve = null, token, differs = false, unverified = false, foreign = false }) {
  const other = { kind: 'other' };
  if (!sizing?.sized || !sizing.exportable || stale || typeof token !== 'string') return other;
  const ctx = workContext(work, resolve);
  const view = { version: { state: sizing.confirmed === true ? 'confirmed' : 'draft', token } };
  const sv = saveView({ view, sizing, stale, work: ctx, differs });
  if (sv.hidden) return other;
  if (sv.button?.action === 'save') return { kind: 'offer' };
  if (ctx.status === 'work' && sv.button === null && token === ctx.token && foreign) return { kind: 'foreign', seq: ctx.seq }; // 「確かめる」で、この再保存の版だとは確かめられなかった版（同じ加工。「保存済み」とは言わない）
  if (ctx.status === 'work' && sv.button === null && token === ctx.token && !differs) return unverified ? { kind: 'unverified', seq: ctx.seq } : { kind: 'saved', seq: ctx.seq }; // unverified: 再保存の版かどうか確かめていない（「保存済み」と言わない）
  return other;
}

/**
 * 作品の文脈（パネルが持つ shown.work と、解決の状態）から、保存先の見え方を決める。
 *  - work: shown.work。{ id, name, seq, token, versions } = 作品あり（seq は最新の版の番号） / { id: null } = 作品なし（新しい作品になる） / undefined = まだ解決していない
 *  - resolve: 'resolving' | 'failed' | null。解決に失敗したら保存を出さない（fail closed。workId: null に倒さない）
 * 作品の形が読めない（id・名前・版・token のどれかが違う）ときも 'failed'。
 */
export function workContext(work, resolve = null) {
  if (resolve === 'failed') return { status: 'failed' };
  if (work === undefined || work === null) return { status: resolve === 'resolving' ? 'resolving' : 'failed' };
  if (!isObject(work)) return { status: 'failed' };
  if (work.broken === true) return { status: 'broken' }; // 最新の版を読めない作品（版を足せない。保存のボタンも「もう一度確かめる」も出さない）
  if (work.id === null) return { status: 'none' };
  if (!isUuid(work.id) || !isText(work.name, NAME_LIMIT) || !isSeq(work.seq) || typeof work.token !== 'string' || !HEX64.test(work.token)) return { status: 'failed' };
  return { status: 'work', id: work.id, name: work.name, seq: work.seq, token: work.token, versions: Array.isArray(work.versions) ? work.versions : [] };
}

/** 409 のあと、最新の版と token は同じだが中身が違うときの欄の本文。differs は違いの種類の一覧（check / printer / shape）か true（種類が分からない） */
function differsSavedText(name, seq, differs) {
  if (differs === 'foreign') return `作品の v${seq} と同じ加工です（v${seq} に記録された確認結果・プリンターが、いまと同じかは確かめられていません）。`; // 「確かめる」で、この再保存の版だとは確かめられなかった版（作品名は出さない。違うとも言わない）
  const kinds = Array.isArray(differs) ? DIFF_ORDER.filter((k) => differs.includes(k)).map((k) => KIND_LABEL[k]).join('・') : '';
  if (!kinds) return `作品「${short(name)}」の v${seq} と同じ加工です（中身は保存したときと違います）。`; // 違いの種類が分からないとき
  const form = differs.includes('shape') ? '同じ加工' : '同じ形';
  return `作品「${short(name)}」の v${seq} と${form}です（保存したときの${kinds}はいまと違います）。`;
}

/**
 * 「作品に保存」の欄の見え方。表の 1 行を返す（本文・札・ボタン・送る内容）。
 *  - view: 資産の読み取り結果（readAssetView）。sizing: sizingOf(view)。stale: 形の表示が古い。saving: 保存中
 *  - 戻り値: { hidden } | { hidden: false, text, kind: 'info'|'warn', button: null | { action: 'save'|'recheck', label, disabled }, send: null | { token, workId, baseSeq? } }
 * 保存のボタン（action: 'save'）を出すのは、大きさが決まり・書き出せ・表示が最新で・確定版で・保存先が解決していて・いまの形が最新の版と違うときだけ。
 * 送る token は、画面が確かめた版（view.version.token）。
 */
export function saveView({ view, sizing, stale = false, work, saving = false, differs = false }) {
  const T = SAVE_TEXT_SET;
  const text = (t, kind = 'info', button = null, send = null) => ({ hidden: false, text: t, kind, button, send });
  const recheck = { action: 'recheck', label: T.recheck, disabled: false };
  if (!view || !sizing?.sized) return { hidden: true };
  if (!sizing.exportable) return text(T.notExportable, 'warn');
  if (stale) return text(T.stale, 'warn', recheck);
  const ctx = work && typeof work.status === 'string' ? work : workContext(work);
  if (ctx.status === 'resolving') return text(T.checking);
  if (ctx.status === 'broken') return text(BROKEN_HEAD_TEXT, 'warn');
  if (ctx.status === 'failed') return text(T.checkFailed, 'warn', recheck);
  if (view.version.state !== 'confirmed') return text(T.needConfirm, 'warn', recheck);
  const token = view.version.token;
  let text0;
  let label;
  let send;
  if (ctx.status === 'none') {
    text0 = T.fresh; label = T.freshLabel; send = { token, workId: null };
  } else {
    // differs: 409 で、最新の版は同じ加工だが中身が保存したときと違うと分かっている間は、「同じ形」と言わない
    // differs が違いの種類の一覧（check / printer / shape）なら、種類を言う（形のデータが違うときだけ「同じ加工」。プリンターや検査の違いは形が同じ）
    if (token === ctx.token) return text(differs ? differsSavedText(ctx.name, ctx.seq, differs) : `作品「${short(ctx.name)}」の v${ctx.seq} と同じ形です。`);
    const past = Math.max(0, ...ctx.versions.filter((v) => v && !v.broken && v.token === token && Number.isSafeInteger(v.seq) && v.seq !== ctx.seq).map((v) => v.seq));
    text0 = past > 0 ? `v${past} と同じ形です。保存すると v${ctx.seq + 1} として残ります。` : `「${short(ctx.name)}」に v${ctx.seq + 1} として残します（いまは v${ctx.seq}）。`;
    label = saveLabel(ctx.seq + 1);
    send = { token, workId: ctx.id, baseSeq: ctx.seq };
  }
  if (saving) return text(T.saving, 'info', { action: 'save', label, disabled: true }, send);
  return text(text0, 'info', { action: 'save', label, disabled: false }, send);
}

/**
 * 保存の応答（201 / 200）を読む。形が違えば null（画面は「保存した」と言わない）。
 * 受けるのは { work, version, created }（version は asset を含んでもよい。必要な項目だけ読む）。
 */
export function readSaved(raw) {
  if (!isObject(raw) || Object.keys(raw).length !== 3 || !isObject(raw.work) || !isObject(raw.version) || typeof raw.created !== 'boolean') return null;
  const { work, version } = raw;
  if (!isUuid(work.id) || !isText(work.name, NAME_LIMIT) || !isSeq(work.versionCount) || !isSeq(version.seq) || version.seq > work.versionCount) return null;
  if (typeof version.token !== 'string' || !HEX64.test(version.token) || !isUuid(version.assetId)) return null;
  return { workId: work.id, name: work.name, seq: version.seq, token: version.token, assetId: version.assetId, versionCount: work.versionCount, created: raw.created };
}

/**
 * 作品 1 件の応答を、パネルが持つ形（shown.work）にする。読めない・別の作品・最新の版の資産が違う（assetId を渡したとき）なら例外（呼び出し側は fail closed）。
 * headId は最新の版の id（再保存の案内を、サーバーが言う版と照合するため。UUID でなければ null）。
 */
export function workFromRaw(raw, id, assetId) {
  const work = readMeshWork(raw, id);
  const versions = work ? readMeshVersions(raw, id) : null;
  if (!work || !work.head.mock || versions === null || (assetId && work.head.assetId !== assetId)) throw new ApiError('invalid_response', '作品の応答の形が想定と違います。');
  const headId = raw.work.versions.find((v) => v.seq === work.head.seq)?.id;
  const ids = Object.fromEntries(raw.work.versions.filter((v) => isUuid(v.id)).map((v) => [v.seq, v.id])); // 版の番号 → id（再保存の印の照合で、基にした版 N が同じ版かを確かめる）
  return { id: work.id, name: work.name, seq: work.head.seq, token: work.head.token, headId: isUuid(headId) ? headId : null, ids, versionCount: work.versionCount, versions };
}

/** 作品 1 件を読んで、パネルが持つ形（shown.work）にする（workFromRaw と同じ。読めなければ例外）。 */
export async function loadWorkById(api, id, assetId, signal) {
  return workFromRaw(await api.genMeshWork(id, signal), id, assetId);
}

/** 資産の保存先を探す: その資産の作品があれば読んだ作品、無ければ { id: null }。複数・読めない行・通信の失敗は例外（どれも保存先を決めない）。 */
export async function findWorkFor(api, assetId, signal) {
  const list = readMeshWorkList(await api.genMeshWorks({ asset: assetId, limit: 1 }, signal));
  if (list === null || list.rows.length > 1 || list.more || (list.rows.length === 1 && list.rows[0].broken)) throw new ApiError('invalid_response', '作品一覧の応答の形が想定と違います。');
  if (list.rows.length === 0) return { id: null };
  return loadWorkById(api, list.rows[0].id, assetId, signal);
}

/** 保存の結果の文（201 は「…として作品に保存しました」、200 の再送は「すでに…として保存されています」）。 */
export const savedText = (saved) => (saved.created ? savedAs(saved.name, saved.seq) : alreadyAs(saved.seq));

/**
 * 応答を失ったあとに作品を読み直して、版の履歴の token が送った token と同じだったときの文。
 * 別の要求が同じ加工の版を保存した場合と区別できず、形のデータ・確認結果・設定が同じかも確かめていない: 履歴にある事実だけを言う（この要求の実行は言わない）。
 */
export const verifiedText = (seq) => `同じ加工の版が作品の v${seq} として保存済みです。v${seq} の形のデータ・確認結果・プリンターの設定がいまと同じかは確かめていません。`;

/** 保存先の作品の最新の版が、保存したときと同じ形なのに確認結果だけ違う（409 version_mismatch のあとの読み直し）。新しい版は作っていない。 */
export const mismatchSavedText = (seq) => `この形は v${seq} として保存済みです。ただし、保存したときの確認結果といまの確認結果が違うため、新しい版にはしていません。v${seq} はそのまま残っています。`;
/** 最新の版は同じ加工の版だが、中身（形の計算結果を含むかもしれない）が違う。「同じ形」とも理由とも言わない。 */
export const mismatchOpsText = (seq) => `v${seq} は同じ加工の版ですが、中身が違うため新しい版にはしていません。v${seq} は残っています。`;
/** 最新の版を読めない作品には版を足さない（保存できたかどうかは言わない）。 */
export const BROKEN_HEAD_TEXT = 'この作品の最新の版を読めないため、版を足せません。修復には手作業が要ります。';

/**
 * 作品の応答（GET /mesh-works/:id）の最新の版（seq が最大）の状態: 'ok'（読める）/ 'broken'（読めない版と印がある）/ 'invalid'（応答の形が違う・別の作品）。
 * 版の中身の検証は readMeshWork / workFromRaw が行う。ここは「最新の版が壊れている」と分かるかだけ。
 */
export function headState(raw, expectedId) {
  if (!isObject(raw) || !isObject(raw.work)) return 'invalid';
  const w = raw.work;
  if (!isUuid(w.id) || w.id !== expectedId || !Array.isArray(w.versions) || w.versions.length === 0 || w.versions.length > VERSIONS_MAX) return 'invalid';
  let head = null;
  for (const v of w.versions) {
    if (!isObject(v) || !isSeq(v.seq)) return 'invalid';
    if (head === null || v.seq > head.seq) head = v;
  }
  return head.broken === true ? 'broken' : 'ok';
}

/**
 * 409 version_mismatch のあとの読み直しの結果から、出す文を決める。
 *  - broken: 最新の版を読めない（版を足せない。保存できたかどうかは言わない）
 *  - same: 最新の版の token がいまの token と同じで、違いが検査・プリンターだけと分かる（この形は保存済み。新しい版にはしていない）
 *  - ops: token は同じだが、違いに形の計算結果を含む・違いが分からない（「保存済み」「同じ形」と言わない）
 *  - other: それ以外（従来の文: saveFailure の version_mismatch）。text は null
 * token は、読み直した資産のいまの token（読めていなければ null → other）。
 */
export function mismatchNote({ work, token, broken = false, differs = null }) {
  if (broken) return { kind: 'broken', text: BROKEN_HEAD_TEXT };
  if (isObject(work) && isSeq(work.seq) && typeof work.token === 'string' && HEX64.test(work.token) && typeof token === 'string' && token === work.token) {
    // 形の計算結果（shape）の違いを含む・違いが分からない（案内が読めていない）ときは、「同じ形」「確認結果の違い」と言わない（理由を断定しない）
    const known = Array.isArray(differs) && differs.length > 0 && !differs.includes('shape');
    return known ? { kind: 'same', text: mismatchSavedText(work.seq) } : { kind: 'ops', text: mismatchOpsText(work.seq) };
  }
  return { kind: 'other', text: null };
}

/**
 * 保存の失敗の区分（サーバーの文は出さず、決まった文にする）。どれも成功とは言わない。
 *  conflict（409。token・baseSeq が古い）/ work_exists / asset_mismatch / not_confirmed（422）/ not_exportable（422。理由は資産の GET から）/ not_found（404）
 *  unknown（通信断・時間切れ・応答の形が違う。保存できたか分からない → 作品を読み直して確かめる）/ task（タスクの失敗。保存していない）/ cancelled / failed（それ以外。サーバーの文は出さない）
 */
export function saveFailure(error) {
  const T = SAVE_TEXT_SET;
  const code = error instanceof Error && typeof error.code === 'string' ? error.code : 'unknown_error';
  const status = error?.status;
  if (code === 'cancelled') return { kind: 'cancelled', text: '' };
  if (code === 'work_exists' && status === 409) return { kind: 'work_exists', text: `この形の作品がすでにあります。${T.notSaved}` };
  if (code === 'asset_mismatch' && status === 409) return { kind: 'asset_mismatch', text: `保存先を確かめ直しました。${T.notSaved}` };
  if (code === 'conflict' && status === 409) return { kind: 'conflict', text: `${CONFLICT_TEXT}${T.notSaved}` };
  if (code === 'not_confirmed' && status === 422) return { kind: 'not_confirmed', text: `書き出せることを確かめ直してから保存してください。${T.notSaved}` };
  if (code === 'not_exportable' && status === 422) return { kind: 'not_exportable', text: T.notSaved };
  if (code === 'not_found' && status === 404) return { kind: 'not_found', text: `保存先の作品か形が見つかりません。${T.notSaved}` };
  if (code === 'version_mismatch' && status === 409) return { kind: 'version_mismatch', text: `保存済みの版と、いまの形の確認結果が一致しません。${T.notSaved}作品を開き直して確かめてください。` };
  if (code === 'restate_stale' && status === 409) return { kind: 'restate_stale', text: `確かめたあとに状態が変わりました。${T.notSaved}` };
  if (code === 'asset_broken' && status === 500) return { kind: 'asset_broken', text: `この形の元のデータが不正なため、保存できません。${T.notSaved}設計に戻って作り直してください。` };
  if (code === 'version_broken' && status === 500) return { kind: 'server', text: '作品の保存済みの版を読めませんでした。' }; // 書いた後に読み直して失敗し得る: 作品を読み直して事実を言う
  if (Object.hasOwn(TASK_TEXT, code)) return { kind: 'task', text: `${TASK_TEXT[code]}${T.notSaved}` };
  if (code === 'invalid_response') return { kind: 'unknown', text: T.unknownOutcome };
  if (code === 'offline') return { kind: 'unknown', text: T.unknownOutcome, cut: true }; // cut: 要求がサーバーに届いて処理が続いている場合がある（読み直しで「ない」と言い切らない）
  if (code === 'timeout') return { kind: 'unknown', text: 'サーバーの応答が時間内に届かなかったため、保存できたか分かりません。', cut: true };
  if (code !== 'version_broken' && status >= 502 && status <= 504) return { kind: 'unknown', text: T.unknownOutcome, cut: true }; // 中継（プロキシ）の 502〜504 は JSON の本文つきでも、サーバーで処理が続いている場合がある（既知の「書かない」エラーは上で返している）
  if (Number.isInteger(status) && status >= 500) return { kind: 'server', text: T.serverReplied }; // 「保存できませんでした」とは言わない。書いた後に 500 になり得る: 作品を読み直して事実を言う
  return { kind: 'failed', text: '作品に保存できませんでした。' };
}

/**
 * 保存の要求の結果を、読み直した作品の版の履歴で照合する。要求は { token, workId, baseSeq? }。成立したなら、版 seq = baseSeq + 1（新規は 1）が同じ token で履歴にある。
 *  - saved（seq つき）: その版が送った token と一致する / other: その番号に別の token の版がある（先に別の保存が入った。送った baseSeq では成立しない） /
 *  - absent: 最新の版がまだその番号に届いていない（遅れて反映される可能性は、呼び出し側が通信断かで判断する）/ unknown: 履歴の範囲が足りない・読めない版などで、識別できない
 * 最新の版の token だけでは判断しない（別の画面が足した版に隠れる・同じ token が過去の版にもある）。ただし、番号が baseSeq + 1 以降で最新の版の token が送った token と同じなら、サーバーの冪等の判定で成立している（saved。seq は最新の版）。
 */
export function saveOutcome(send, work) {
  const unknown = { kind: 'unknown' };
  if (!send || typeof send.token !== 'string' || !work) return unknown;
  const want = send.workId === null ? 1 : send.baseSeq + 1;
  if (!Number.isSafeInteger(want) || want < 1) return unknown;
  if (work.id === null) return send.workId === null ? { kind: 'absent' } : unknown;
  if (send.workId !== null && work.id !== send.workId) return unknown;
  const hit = Array.isArray(work.versions) ? work.versions.find((v) => v && v.seq === want) : undefined;
  if (hit && !hit.broken && hit.token === send.token) return { kind: 'saved', seq: want };
  // サーバーの冪等の判定と同じ条件: 作品の最新の版の token が送った token と同じなら、要求は 200（created: false）で成立している（別の画面が同じ形に戻して足した場合）
  if (Number.isSafeInteger(work.seq) && work.seq >= want && work.token === send.token) return { kind: 'saved', seq: work.seq };
  if (hit) return hit.broken ? unknown : { kind: 'other' };
  return Number.isSafeInteger(work.seq) && work.seq < want ? { kind: 'absent' } : unknown;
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

// ---------------------------------------------------------------- 明示の再保存（restate）。純粋な関数だけ（通信・描画は mesh-ops.js）
// 409 version_mismatch の error.details.restate を、項目と型が完全に一致するときだけ読む。未知の値・余分な項目は画面に出さない（null）。

const DIFF_ORDER = ['check', 'printer', 'shape'];
const CHECK_FIELDS = ['level', 'warnings', 'unverified', 'dimensions', 'triangles', 'vertices', 'volumeMm3', 'meanThicknessMm', 'selfIntersection'];
const SHOWN_FIELDS = ['level', 'dimensions', 'unverified']; // 要約の行に出す項目。それ以外の違いは項目名で示す
const KIND_LABEL = { check: '検査の結果', printer: 'プリンターの設定', shape: '形のデータ' };
const FIELD_LABEL = { level: '判定', warnings: '注意の項目', unverified: '未検証の事項', dimensions: '寸法', triangles: '面の数', vertices: '頂点の数', volumeMm3: '体積', meanThicknessMm: '平均の肉厚', selfIntersection: '自己交差の検査' };
const exactKeys = (v, keys) => isObject(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const triple = (v) => Array.isArray(v) && v.length === 3 && v.every(isDim);
const textList = (v) => Array.isArray(v) && v.length <= 16 && v.every((t) => isText(t, 200));
const subsetOf = (v, allowed) => Array.isArray(v) && new Set(v).size === v.length && v.every((x) => allowed.includes(x));

/** 要約（保存したとき・いま）を読む。形が違えば null。 */
function readRestateSummary(v) {
  if (!exactKeys(v, ['level', 'dimensions', 'warnings', 'unverified', 'selfIntersection', 'printer'])) return null;
  if (!['ok', 'warn'].includes(v.level) || !triple(v.dimensions) || !textList(v.warnings) || !textList(v.unverified)) return null;
  if (!(v.selfIntersection === null || isText(v.selfIntersection, 40))) return null;
  const p = v.printer;
  if (!exactKeys(p, ['name', 'build']) || !isText(p.name, 80) || !triple(p.build)) return null;
  return { level: v.level, dimensions: [...v.dimensions], warnings: [...v.warnings], unverified: [...v.unverified], selfIntersection: v.selfIntersection, printer: { name: p.name, build: [...p.build] } };
}

/**
 * 409 の error.details を、再保存の案内の元（offer）として読む。形が一つでも違えば null（案内を出さない）。
 * 受けるのは { restate: { workId, versionId, seq, savedAt, differs, checkFields, saved, current, key } } だけ。
 * differs は shape / check / printer の重複のない部分集合（1 個以上）、checkFields は既知の項目名（check を含むときだけ 1 個以上）、key は 64 桁の 16 進。
 */
export function readRestateOffer(details) {
  if (!exactKeys(details, ['restate'])) return null;
  const r = details.restate;
  if (!exactKeys(r, ['workId', 'versionId', 'seq', 'savedAt', 'differs', 'checkFields', 'saved', 'current', 'key'])) return null;
  if (!isUuid(r.workId) || !isUuid(r.versionId) || !isSeq(r.seq) || !isDate(r.savedAt) || typeof r.key !== 'string' || !HEX64.test(r.key)) return null;
  if (!subsetOf(r.differs, DIFF_ORDER) || r.differs.length < 1 || !subsetOf(r.checkFields, CHECK_FIELDS)) return null;
  if (r.differs.includes('check') !== (r.checkFields.length > 0)) return null;
  const saved = readRestateSummary(r.saved);
  const current = readRestateSummary(r.current);
  if (!saved || !current) return null;
  return { workId: r.workId, versionId: r.versionId, seq: r.seq, savedAt: r.savedAt, differs: DIFF_ORDER.filter((k) => r.differs.includes(k)), checkFields: CHECK_FIELDS.filter((k) => r.checkFields.includes(k)), saved, current, key: r.key };
}

/** 要約の行（判定・寸法・プリンター・未検証）。保存したときといまを同じ行で比べる。raw は比べる値（表示で省く前の値） */
const FOLD = 40;
const foldList = (list) => { const full = list.join('・'); return list.length > 1 && full.length > FOLD ? `${list[0]} ほか ${list.length - 1} 件` : full; };
const summaryRows = (s) => [
  { label: '判定', raw: s.level, text: s.level === 'ok' ? '問題なし' : '注意あり' },
  { label: '寸法', raw: s.dimensions.join(','), text: sizedDimensions(s.dimensions) },
  { label: 'プリンター', raw: `${s.printer.name}|${s.printer.build.join(',')}`, text: `${s.printer.name}（${sizedDimensions(s.printer.build)}）` },
  { label: '未検証', raw: s.unverified.join('\n'), text: s.unverified.length ? foldList(s.unverified) : 'なし' },
];
const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

const CUT_LEAD = '通信が途切れました。';
export const RESTATE_TEXT = Object.freeze({
  go: (seq) => `いまの確認結果で v${seq} として保存`,
  cancel: 'やめる',
  recheck: 'もう一度確かめる',
  savedTitle: '保存したとき',
  nowTitle: 'いま',
  shapeFirst: '先に「もう一度確かめる」で、いまの形を表示し直してください。',
  sending: '保存しています…',
  verified: (seq, shape = true) => (shape ? `いまの形を表示し直しました。v${seq} として保存できます。` : `いまの確認結果を読み直しました。v${seq} として保存できます。`),
  offered: (seq, locked) => (locked ? '下の案内で内容を確かめてください。' : `下の案内から v${seq} として保存できます。`),
  shapeOnly: '数値は同じですが、形のデータが保存したときと一致しません。',
  recheckFirst: '「もう一度確かめる」を押してから保存できます。',
  staleFirst: '確認結果が変わったため保存していません。「もう一度確かめる」を押してから保存できます。',
  staleShapeFirst: '確認結果が変わったため保存していません。先に「もう一度確かめる」で、いまの形を表示し直してください。',
  pressAgain: 'もう一度押すと保存します。',
  dropped: (seq) => `新しい版にはしていません。v${seq} のまま使えます。`,
  noOffer: '書き出しはできます。',
  verify: 'この再保存の版か確かめる',
  verifying: '確かめています…',
  verifyUnsure: 'この再保存の版か確かめられませんでした。もう一度押せます。',
  verifyUnsureAgain: 'この再保存の版か確かめられませんでした。通信が戻ってから押してください。閉じても、この形を開けばもう一度確かめられます。', // 2 回目以降
  verifyHint: '下の「この再保存の版か確かめる」で確かめられます。', // 通信断のあとの結果の文の末尾
  resendUnsure: (seq) => `v${seq} として保存できたか分かりません。通信が戻ってから、もう一度押せます。`,
  resendStale: '確認結果が変わったため、同じ内容では保存できません。',
  resendStaleSave: (label) => `「${label}」からやり直せます。`, // 通常の保存のボタンが実際に出ているときだけ。label は実際のボタンの文言
  keepNow: (label) => `いまの確認結果で残すには、「${label}」を押してください。`, // 同上。label は実際のボタンの文言（saveView の button.label）
  leftNotIn: (seq) => `再保存は、いまのところ作品に入っていません（v${seq} のまま）。この形を開くと、もう一度再保存できます。`,
  leftUnread: '再保存は、保存できたか分かりません。この形を開くと、確かめ直せます。',
  leftNone: '再保存は、保存できたか分かりません。この形を開き、「版の履歴」で確かめてください。', // 開いても操作を出せない状態（最新が v(N+2) 以降など）では、操作を約束しない
  pendingParts: (seq, cut = false) => [...(cut ? [CUT_LEAD] : []), `前回の再保存（v${seq} として保存）は、`, 'いまのところ', '作品に入っていません。', `v${seq - 1} は残っています。`], // cut: 通信断の直後の 1 回だけ
  resendUnread: (seq) => `前回の再保存（v${seq}）が作品に入ったかは、まだ分かりません。v${seq - 1} は残っています。`, // 再送の通信断のあと、作品を読み直せなかった
  verifyLabel: '再保存の版の確認',
  resendLabel: '前回の再保存の送り直し',
  verifyClosed: '確かめている途中で閉じました。結果は分かりません。この形を開くと、もう一度確かめられます。',
  resendClosed: '保存している途中で閉じました。保存できたかは分かりません。この形を開くと、確かめ直せます。', // 再送（保存）の送信中に閉じた
  otherSaveAt: (seq) => `作品の v${seq} は、この再保存の版ではありません（別の保存が先に入っています）。v${seq - 1} は残っています。`, // 読み直した作品の v(N+1) の token が違う（最新は N+2 以降のこともある）
  // 句ごとに分けて持つ（画面は句の途中で折り返さない。320 幅で「…いませ／ん。」と割れない）。つなぐと 1 つの文
  unverifiedParts: (seq, cut = false) => [...(cut ? [CUT_LEAD] : []), `作品の最新は v${seq} です。`, 'ただし、', 'この再保存による', '版かどうかは', '確かめられていません。', `v${seq - 1} は残っています。`],
  unverifiedNote: (seq) => RESTATE_TEXT.unverifiedParts(seq).join(''),
  foreignNote: (seq) => `作品の最新は v${seq} ですが、この再保存の版かは確かめられませんでした。v${seq} と同じ加工で、このまま書き出せます。v${seq - 1} は残っています。`,
  otherSaveNote: (seq) => `作品の最新は v${seq} ですが、この再保存の版ではありません（別の保存が先に入っています）。v${seq - 1} は残っています。`, // 読み直した作品の版の token が違う（別の形の保存が入っている）決定的な証拠があるときだけ
  movedNote: (seq) => `確かめる前に、作品または形が別の画面で変わりました。v${seq} がこの再保存の版かは確かめられません。v${seq - 1} は残っています。`,
  movedResendAdvanced: (seq, latest) => `送る前に、作品または形が別の画面で変わりました。作品の最新は v${latest} です。この再保存の版かは確かめられません。v${seq} は残っています。`, // 再送の 409 で、読み直した作品が v(N) のままではない（進んでいる）。409 は「送る前に変わった」の証拠
  resendAdvanced: (seq, latest) => `作品の最新は v${latest} です。この再保存の版かは確かめられません。v${seq} は残っています。`, // 再送が通信断・5xx で終わり、読み直した作品が進んでいた。いつ変わったかの証拠はないので、理由は言わない
  // foreign のあと、利用者が明示で押す「いまの確認結果と同じか確かめる」（通常の保存を 1 回送る。同じなら 200 created:false で何も増えない／違えば 409 の違いの案内）
  sameCheck: 'いまの確認結果と同じか確かめる',
  sameCheckLabel: '記録された内容の確認',
  sameCheckHint: (seq) => `v${seq} の記録と、いまの確認結果を照らし合わせます。押しただけでは版は増えません。`,
  sameChecking: '確かめています…',
  sameFound: (seq) => `v${seq} に記録された内容は、いまの確認結果と同じでした。新しい版は作っていません。`, // 200 created:false で、応答の版が v(N+1) の id・番号・token・作品・資産と合うときだけ
  sameMoved: (seq) => `作品または形が、別の画面で変わりました。v${seq} がいまの確認結果と同じかは確かめられていません。`, // 409 conflict: 資産の token の変化・組み立て中の資産の変化・最新が進んだ、のどれか（どれも変化。押す前か後かは言わない）
  sameUnsure: '同じかは確かめられていません。', // 通信断・時間切れ・5xx・応答が証拠にならない: あとに、読み直せた事実だけを足す
  sameLatest: (seq, same) => (same ? `作品の最新は v${seq} のままです。` : `作品の最新は v${seq} です。`), // same: 読み直した最新の版の id が v(N+1) と同じ
  sameUnread: '作品を読み直せませんでした。',
  sameCut: '通信が途切れました。',
  sameTimeout: 'サーバーの応答が時間内に届きませんでした。',
  sameOdd: '応答が想定と違いました。', // 2xx だが、v(N+1) について同じ内容と言える応答ではない
  sameClosed: '確かめている途中で閉じました。結果は分かりません。この形を開いて、作品の状態を確かめてください。', // 開けば作品を読み直す（出る操作は約束しない: 作品が進む・形が変わるとボタンは出ない）
  sameLeft: '「いまの確認結果と同じか」の確認は途中でした。結果は分かりません。', // 確かめている途中で設計に戻った
  movedResend: (seq) => `送る前に、作品または形が別の画面で変わったため、この再保存は行われませんでした。v${seq} は残っています。`,
});

/** 案内が置き換わったとき（restate_stale）に、何が変わったかを言う。変わった項目は、前の案内と新しい案内の、保存したとき・いまの要約の行で比べる。 */
export function staleNotice(prev, next, verified = false) {
  const changed = [];
  if (prev && next) {
    const rows = (o) => [summaryRows(o.saved), summaryRows(o.current)];
    const [ps, pc] = rows(prev);
    const [ns, nc] = rows(next);
    ps.forEach((row, i) => { if (row.raw !== ns[i].raw || pc[i].raw !== nc[i].raw) changed.push(row.label); });
    if (!sameList(prev.differs, next.differs) && changed.length === 0) changed.push('違いの種類');
  }
  return `確認結果が変わりました${changed.length ? `（変わった項目: ${changed.join('・')}）` : ''}。${verified ? '内容を確かめてから保存してください。' : ''}`;
}

/**
 * 再保存の案内の見え方。出さない条件が 1 つでもあれば { show: false }（案内を出さない）:
 *  - offer が読めていない / 表示中の作品（work: shown.work）が offer の作品・最新の版（seq・id）と違う / いまの形（token）が最新の版の形と違う
 *  - 確定版でない / 表示が古い / 書き出せない
 *  - 案内の「いま」の要約（判定・寸法・未検証の事項）が、画面が読んだ確認結果（now）と違う（安全側）
 * 出すとき: 文、違う行（保存時・いま）と同じ行のまとめ、ほかの違いの項目名、ボタン（有効／無効と理由）、確かめ直し、やめる。
 * 形の計算結果（shape）の違いを含む・または restate_stale で置き換わった案内（requireRecheck）は、利用者が「もう一度確かめる」で今の形を表示し直す（verified）までボタンを無効にする。
 */
export function restateView({ offer, work, token, now = null, confirmed = false, stale = false, exportable = true, verified = false, sending = false, requireRecheck = false, notice = null }) {
  const hide = { show: false };
  if (!isObject(offer) || !isObject(work) || confirmed !== true || stale !== false || exportable !== true) return hide;
  if (!isSeq(offer.seq) || !isUuid(offer.workId) || !isUuid(offer.versionId) || !Array.isArray(offer.differs) || offer.differs.length === 0) return hide;
  if (work.id !== offer.workId || work.seq !== offer.seq || work.headId !== offer.versionId) return hide;
  if (typeof token !== 'string' || !HEX64.test(token) || work.token !== token) return hide;
  // 「いま」の要約は、画面が読んだ確認結果と同じでなければ出さない
  const cur = offer.current;
  if (!isObject(now) || !isObject(cur) || now.level !== cur.level || !sameList(now.dimensions, cur.dimensions) || !sameList(now.unverified, cur.unverified)) return hide;
  const shape = offer.differs.includes('shape');
  const kinds = DIFF_ORDER.filter((k) => offer.differs.includes(k)).map((k) => KIND_LABEL[k]).join('・');
  const others = (Array.isArray(offer.checkFields) ? offer.checkFields : []).filter((f) => !SHOWN_FIELDS.includes(f) && Object.hasOwn(FIELD_LABEL, f)).map((f) => FIELD_LABEL[f]);
  const a = summaryRows(offer.saved);
  const b = summaryRows(offer.current);
  const rows = a.map((row, i) => ({ label: row.label, saved: row.text, now: b[i].text, differs: row.raw !== b[i].raw })).filter((r) => r.differs).map(({ label, saved, now }) => ({ label, saved, now }));
  const same = a.filter((row, i) => row.raw === b[i].raw).map((row) => row.label);
  const locked = (shape || requireRecheck === true) && !verified;
  const shapeOnly = shape && rows.length === 0 && others.length === 0;
  return {
    show: true,
    shape,
    notice,
    text: shapeOnly ? `v${offer.seq} は同じ加工の版です。${RESTATE_TEXT.shapeOnly}v${offer.seq} は残ります。` : shape ? `v${offer.seq} は同じ加工の版ですが、保存したときの${kinds}がいまと違います。v${offer.seq} は残ります。` : `v${offer.seq} と同じ形ですが、保存したときの${kinds}がいまと違います。v${offer.seq} は残ります。`,
    titles: { saved: RESTATE_TEXT.savedTitle, now: RESTATE_TEXT.nowTitle },
    rows,
    sameText: same.length && rows.length ? `ほかは同じ: ${same.join('・')}` : null,
    explain: null,
    others: others.length ? `ほかにも違う項目: ${others.join('・')}` : null,
    needsRecheck: locked && !sending,
    hint: sending ? RESTATE_TEXT.sending : locked ? (requireRecheck === true ? (shape ? RESTATE_TEXT.staleShapeFirst : RESTATE_TEXT.staleFirst) : shape ? RESTATE_TEXT.shapeFirst : RESTATE_TEXT.recheckFirst) : (shape || requireRecheck === true) && verified ? RESTATE_TEXT.verified(offer.seq + 1, shape) : null,
    recheck: { label: RESTATE_TEXT.recheck, show: locked && !sending },
    button: { label: RESTATE_TEXT.go(offer.seq + 1), disabled: sending || locked },
    cancel: { label: RESTATE_TEXT.cancel, disabled: sending },
  };
}

/** 再保存の応答（201 / 200）の文。応答の作品と版の番号が、案内の作品と offer.seq + 1 でなければ null（「保存した」と言わない）。 */
export function restateSavedText(offer, saved) {
  if (!offer || !saved || saved.workId !== offer.workId || saved.seq !== offer.seq + 1) return null;
  return saved.created ? `v${saved.seq} として保存しました（v${offer.seq} は残っています）。` : alreadyAs(saved.seq);
}

const sameContent = (a, b) => isObject(a) && isObject(b) && a.level === b.level && sameList(a.dimensions, b.dimensions) && sameList(a.warnings, b.warnings) && sameList(a.unverified, b.unverified) && a.selfIntersection === b.selfIntersection
  && isObject(a.printer) && isObject(b.printer) && a.printer.name === b.printer.name && sameList(a.printer.build, b.printer.build);

/**
 * 読み直した v(N+1) の中身（確認結果とプリンターの要約）が、この再保存で積むはずの内容（current）と一致し、v(N) の内容（saved）と違うときだけ true。
 * 違いが形のデータ（shape）だけのときは、要約では他の保存と区別できないので false（この場合は、利用者の明示の操作で、同じ要求の冪等の応答を取りに行く）。
 * 比べる項目: level・dimensions・warnings・unverified・selfIntersection（status）・printer（name・build）。saved / current が無いときは成立としない。
 */
export function contentMatches(offer, version) {
  if (!isObject(offer) || !isObject(offer.saved) || !isObject(offer.current) || !isObject(version) || version.broken || !isObject(version.content)) return false;
  return sameContent(version.content, offer.current) && !sameContent(offer.current, offer.saved);
}

/**
 * 再保存の通信断・時間切れ・5xx のあと、作品を読み直した結果の事実の文。再保存では版 N と N+1 が同じ token を持つので、token の一致では言わない。
 * 最新の版の seq と id（案内の版の id と同じか）だけで言う。token は「成立した」の証明には使わず、「別の保存が先に入った」の証拠（不一致）にだけ使う。
 *  - work: 読み直した作品（workFromRaw の形）/ broken: 最新の版を読めない / cut: 要求がサーバーに届いて処理が続いている場合がある
 */
export function restateReread({ offer, work, token = null, broken = false, cut = false }) {
  if (broken) return { kind: 'broken', text: BROKEN_HEAD_TEXT };
  if (!offer || !isObject(work) || work.id !== offer.workId || !isSeq(work.seq)) return { kind: 'unknown', text: '作品の状態を確かめられませんでした。' };
  const n = offer.seq;
  if (work.seq === n && work.headId === offer.versionId) return { kind: 'unchanged', text: cut ? `いまのところ v${n} のままです（サーバーで処理が続いている場合があります）。もう一度押しても版は重複しません。` : `v${n} のままです。もう一度押せます。` };
  if (work.seq === n + 1 && work.headId !== offer.versionId) {
    if (typeof token !== 'string') return { kind: 'other', text: `作品の最新は v${work.seq} です。` };
    if (work.token === token) {
      // 同じ token の版は、別の端末が積んだ別の内容の v(N+1) かもしれない。版の確認結果・プリンターが、この再保存で積むはずの内容（offer.current）と一致し、v(N)（offer.saved）とは違う（照合に足る）ときだけ「added」
      if (contentMatches(offer, Array.isArray(work.versions) ? work.versions.find((v) => v && v.seq === n + 1) : null)) return { kind: 'added', text: `作品には v${n + 1} があります（v${n} は残っています）。` };
      return { kind: 'unverified', text: RESTATE_TEXT.unverifiedNote(n + 1) };
    }
    return { kind: 'foreign', text: RESTATE_TEXT.otherSaveNote(n + 1) }; // token の不一致は「自分の版ではない」の決定的な証拠
  }
  return { kind: 'other', text: `作品の最新は v${work.seq} です。` };
}

/**
 * 再保存の通信断のあとの未確定の印（{ workId, seq, versionId, token, content, prev, key }）を、読み直した作品で照合する。外してよいのは、確かめられたときだけ。
 *  - established: v(seq+1) があり、基にした版（seq）の id が同じで、v(seq+1) の token が送った token と同じ / foreign: 同じ位置に別の token の版がある（別の保存が先に入った。成立しない）/ unknown: それ以外（印を残す）
 * mark.content / mark.prev が無い（オブジェクトでない）印は、token が同じでも established にしない（unknown）。
 * token が同じでも、v(seq+1) の中身が mark.content（この再保存で積むはずの確認結果・プリンター）と一致し、mark.prev（v(seq) の中身）と違うのでなければ established にしない（別の端末が同じ token で積んだ版と区別できない）→ unknown（印を残す）。
 * v(seq) だけが同じ token でも、成立の証明にはしない（再保存では版 N と N+1 が同じ token を持つ）。
 */
export function restateMarkOutcome(mark, work) {
  if (!isObject(mark) || typeof mark.token !== 'string' || !isObject(work) || work.id !== mark.workId || !isSeq(work.seq) || work.seq < mark.seq + 1) return 'unknown';
  if (!isObject(work.ids) || work.ids[mark.seq] !== mark.versionId || work.headId === mark.versionId) return 'unknown';
  // 自分の再保存が書いた版は seq = N+1。あとに別の版（N+2 …）が足されていても、N+1 の版で照合する（履歴に無ければ unknown）
  const mine = Array.isArray(work.versions) ? work.versions.find((v) => v && v.seq === mark.seq + 1) : null;
  if (!mine || mine.broken || typeof mine.token !== 'string') return 'unknown';
  if (mine.token !== mark.token) return 'foreign';
  if (!isObject(mark.content) || !isObject(mark.prev)) return 'unknown'; // 照合の材料が無い印は成立としない
  return isObject(mine.content) && sameContent(mine.content, mark.content) && !sameContent(mark.content, mark.prev) ? 'established' : 'unknown';
}

/**
 * 印を「この再保存の版か確かめる」操作の対象にできるか。作品の最新が v(seq+1)（読み直した作品）で、同じ token・基にした版が同じなのに、中身の要約では成立を証明できない（restateMarkOutcome が unknown）、
 * かつ印が同じ要求を再現するキー（key。64 桁の 16 進）を持つときだけ true。
 * 最新が v(seq+2) 以降のときは false（サーバーの冪等の応答は「最新が v(seq+1)」のときだけ 200 を返す。それ以外の 409 は「この再保存の版ではない」の証拠にならない）。
 * 対象になるときは、サーバーに v(seq+1) を書く経路が無い（最新が baseSeq と同じときだけ書く。最新が seq+1 以降なら 200 か 409 だけ）。
 */
export function restateVerifiable(mark, work) {
  if (!isObject(mark) || typeof mark.key !== 'string' || !HEX64.test(mark.key) || !isObject(work) || !isSeq(mark.seq) || work.seq !== mark.seq + 1 || work.token !== mark.token) return false;
  return restateMarkOutcome(mark, work) === 'unknown';
}

/**
 * 印を「いまの確認結果で v(seq+1) として保存」（再送）の対象にできるか。再保存の要求が作品に届いておらず、作品の最新がまだ v(seq)（同じ版 id・同じ token）のときだけ true。
 * 送る要求は印のキーで作る（同じ要求の冪等の再送。サーバーは最新が v(seq) のときだけ書く）。キー（64 桁の 16 進）が無い印は対象にしない。
 */
export function restatePending(mark, work) {
  if (!isObject(mark) || typeof mark.key !== 'string' || !HEX64.test(mark.key) || !isObject(work) || !isSeq(mark.seq) || typeof mark.token !== 'string') return false;
  return work.id === mark.workId && work.seq === mark.seq && typeof mark.versionId === 'string' && work.headId === mark.versionId && work.token === mark.token;
}

/**
 * foreign（「この再保存の版かは確かめられなかった」と分かった v(N+1)）のあとの「いまの確認結果と同じか確かめる」で送る要求。再保存ではない通常の保存（restate なし）。
 * 同じ token の最新の版は、同じ中身なら 200 created:false、違えば 409 version_mismatch（違いの案内つき）。サーバーはどちらでも何も書かない（ただし最新が v(N+1) でなくなっていれば、その版について答える。下の foreignCheckResult が版の id・番号で弾く）。
 */
export const foreignCheckSend = (f, token) => ({ token, workId: f.workId, baseSeq: f.seq });

/**
 * 設計に戻る通知で、どの話を先に言うか（純粋）。「保存できたか分からない」（unsure）→「保存先を読めていない」（unread）→「同じか確かめている途中だった」（same）→ 通常（plain）。
 * 確かめる操作は版を作らないので、保存の不確かさ（より重い）を隠さない。
 */
export const leaveNoticeKind = ({ unsure = null, unread = false, checkingSame = false } = {}) => (unsure ? 'unsure' : unread ? 'unread' : checkingSame ? 'same' : 'plain');

/**
 * 「いまの確認結果と同じか確かめる」の対象にしてよいか（純粋）。foreign の印（f）があり、作品の最新の版の token が、いまの形の token と同じときだけ f を返す（無ければ null）。
 * token が違うと、サーバーは通常の保存として版を足しうるので、この要求は出さない（通常の保存のボタンの側に任せる）。
 */
export const foreignCheckTarget = (f, work, token) => (isObject(f) && f.foreign === true && isObject(work) && typeof token === 'string' && work.token === token ? f : null);

/**
 * foreignCheckSend の 2xx 応答の読み方。「v(N+1) に記録された内容がいまと同じ」と言える（same）のは、200 で created:false、かつ応答の作品・資産・token・版の番号・版の id が、
 * foreign と分かった v(N+1)（f: { workId, seq, versionId, token }）と一致するときだけ。それ以外の 2xx（別の版についての 200・201・形の違い）は証拠にならない（unsure）。
 * 「この再保存の版だった」とは言わない（同じ内容だと分かっただけ）。
 */
export function foreignCheckResult(f, raw, assetId = null) {
  const unsure = { kind: 'unsure' };
  const saved = readSaved(raw);
  const versionId = isObject(raw) && isObject(raw.version) && isUuid(raw.version.id) ? raw.version.id : null;
  if (!isObject(f) || !saved || saved.created !== false || versionId === null || versionId !== f.versionId) return unsure;
  if (saved.workId !== f.workId || saved.seq !== f.seq || saved.token !== f.token || (assetId !== null && saved.assetId !== assetId)) return unsure;
  return { kind: 'same', text: RESTATE_TEXT.sameFound(f.seq) };
}

/** 「確かめる」「再送」で送る要求（失われた要求と同じ内容: 同じ restate キー・baseSeq・workId・token）。 */
export const restateVerifySend = (mark) => ({ token: mark.token, workId: mark.workId, baseSeq: mark.seq, restate: mark.key });

/**
 * 「この再保存の版か確かめる」（resend: false）と「いまの確認結果で保存」（resend: true。作品が v(seq) のまま）の応答の扱い（純粋）。応答（raw）か失敗（error）のどちらか。assetId: 送った資産。
 *  - established: 200 created:false で、作品・資産・token・seq（= seq + 1）が合う。同じ要求の冪等の応答なので、この再保存で書かれた版と分かる
 *  - created: 201 created:true。確かめる操作ではサーバーの性質上は起きない（新しい版が書かれた事実は言う）。再送では正常（保存した）
 *  - conflict: 409 conflict。サーバーは (a) 資産の token が変わった (b) 組み立て中に資産が変わった (c) 最新が v(seq+2) 以降 (d) 最新は v(seq+1) だが内容かキーが合わない のどれでも同じ 409 を返す。
 *    reread（読み直した { work, token（資産の token）, headId（ボタンを出したときに読んだ v(seq+1) の id） }）が無ければ { kind: 'conflict' }（呼び出し側が作品と資産を読み直す）。reread が null（読み直しに失敗）なら unsure。
 *    確かめる操作で、作品の最新が v(seq+1) のまま・その版の id が同じ・資産の token が印のままの 3 つがすべて成り立つときだけ foreign（それ以外は moved。事実だけ言う）。
 *    foreign は「この再保存の版だとは確かめられなかった」であって、違うとは言えない（(d) は自分の版でも、設定・検査結果の変化で起きる。サーバーが拒否の理由を区別しない）。再送では foreign にならず moved。
 *    再送の moved: 読み直した作品が v(seq) のまま（同じ版 id）のときだけ「行われませんでした」。進んでいれば、最新の版の番号と「この再保存の版かは確かめられません」だけを言う（keepMark: 印を外さない）。
 *  - stale: 再送で 409 restate_stale / version_mismatch（確認結果がその後変わって、キーが古い）。確かめる操作ではこれらは届かないはず（前提が崩れた印）なので unsure
 *  - unsure: 通信断・時間切れ・5xx・不正な応答・作品や seq が合わない 2xx・そのほかの失敗（印を残す）
 */
export function restateVerifyResult(mark, { raw = null, error = null, assetId = null, again = false, resend = false, reread } = {}) {
  const unsure = { kind: 'unsure', text: resend ? RESTATE_TEXT.resendUnsure(isSeq(mark?.seq) ? mark.seq + 1 : 0) : again ? RESTATE_TEXT.verifyUnsureAgain : RESTATE_TEXT.verifyUnsure };
  if (!isObject(mark) || !isSeq(mark.seq)) return unsure;
  if (error) {
    const failed = saveFailure(error);
    if (failed.kind === 'conflict') {
      if (reread === undefined) return { kind: 'conflict' };
      if (!isObject(reread) || !isObject(reread.work)) return unsure; // 読み直しに失敗: 印とボタンを残す
      const w = reread.work;
      const sameLatest = !resend && w.id === mark.workId && w.seq === mark.seq + 1 && typeof reread.headId === 'string' && w.headId === reread.headId && reread.token === mark.token;
      if (sameLatest) return { kind: 'foreign', text: RESTATE_TEXT.foreignNote(mark.seq + 1), versionId: reread.headId };
      if (resend) {
        // 「行われませんでした」と言えるのは、読み直した作品がまだ v(N) のままのときだけ。進んでいれば、その版が自分のものかは言えない（版は追記のみなので、v(N) が残ることは言える）
        const still = w.id === mark.workId && w.seq === mark.seq && typeof mark.versionId === 'string' && w.headId === mark.versionId;
        if (still) return { kind: 'moved', text: RESTATE_TEXT.movedResend(mark.seq) };
        return { kind: 'moved', text: RESTATE_TEXT.movedResendAdvanced(mark.seq, isSeq(w.seq) ? w.seq : mark.seq + 1), keepMark: true };
      }
      return { kind: 'moved', text: RESTATE_TEXT.movedNote(mark.seq + 1) };
    }
    if (resend && (failed.kind === 'restate_stale' || failed.kind === 'version_mismatch')) return { kind: 'stale', text: RESTATE_TEXT.resendStale };
    return unsure; // 確かめる操作で restate_stale / version_mismatch が届くのは前提が崩れた印: 「この再保存の版ではない」とは言わない
  }
  const saved = readSaved(raw);
  if (!saved || saved.token !== mark.token || saved.workId !== mark.workId || saved.seq !== mark.seq + 1 || (assetId !== null && saved.assetId !== assetId)) return unsure;
  const text = restateSavedText({ workId: mark.workId, seq: mark.seq }, saved);
  if (text === null) return unsure;
  return { kind: saved.created ? 'created' : 'established', text };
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
