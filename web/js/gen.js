// 生成方式の提案と、模擬の形の生成・結果プレビュー（Issue #19）。
//  - 提案（PR-A）: GET /api/gen/providers と POST /api/gen/plan だけ。承認（approval）も方式の指定（preference）も送らない。
//  - 生成（PR-B）: POST /api/gen/jobs（{prompt, providerId, idempotencyKey} だけ。画像・approval は送らない）と、表示専用の GET /api/gen/assets/:id/preview。
//    費用がかからず形を返す方式（canRun）だけ起動する。有料の方式・精密設計は画面から起動しない。
//  - 有料の方式の承認（D3）: 模擬の有料方式（paid && mock && available && 外部送信なし）だけ、利用者が「費用を確かめる」を押したときに POST /api/gen/quotes で見積もりを取り、
//    承認のカードで金額・残額・期限を見せ、明示の承認で POST /api/gen/jobs（approval: {quoteId, providerId, maxUsd}）を 1 回送る。自動の実行・自動の再試行・有料へのフォールバックはしない。
//  - 設計（state.spec）・下書き・版・書き出しには触れない。結果は保存しない（state.gen は再読み込みで消える）。
//  - 上半分は画面から切り離した純粋な関数（test/gen-view.test.js で確かめる）。下半分がシートの描画。
//  - サーバー由来の文字列（label・reasons・message など）は、すべて textContent で入れる。
import { ApiError } from './api-error.js';
import { classifyIntent } from '../../shared/gen/intent.js';
import { TIERS } from '../../shared/gen/providers.js';
import { NO_STORE_TEXT, clearPending, loadPending, pendingStorage, savePending } from './gen-approval-store.js';

export const GEN_STATIC_NOTE = '生成方式の提案と自由造形の模擬は、サーバー版だけの機能です。';
const NOT_FOUND_TEXT = 'このサーバーでは生成方式の提案を使えません。';
const RUN_NOT_FOUND_TEXT = 'このサーバーでは模擬の形を作れません。'; // jobs・preview の 404（plan の 404 は上の文）
const OFFLINE_TEXT = 'サーバーに接続できないため、方式を確かめられません。';
const DESC = {
  precision: '寸法を数値どおりに作る、いつもの作り方です。',
  mock: '決まった形を返す模擬の方式です。指示の内容は形に反映されません。',
  creative: '自由な形を作ります。大きさ（mm）は決まっていません。',
};
const NEXT_TEXT = 'いまは精密設計で作れます。寸法や形を言葉で指定してください（例: 直径120mmの鉢）。';
// 金額の表示。利用者が負担する側（上限・見積もり・費用）は 1 セント単位で切り上げ、残りは切り捨てる（多く見せない）。
// 1e-6 ドル単位に丸めてから切り上げ・切り捨てるので、浮動小数の誤差（0.4 が 0.41 になる等）は出ない。
const cents = (value) => Math.round(value * 1e6) / 1e4;
export const usdUp = (value) => `$${(Math.ceil(cents(value)) / 100).toFixed(2)}`;
export const usdDown = (value) => `$${(Math.floor(cents(value)) / 100).toFixed(2)}`;

// ---------------------------------------------------------------- 純粋な関数

/**
 * 文脈リンク「方式を見る」を出すか。最新のメモが「変更なし」で、その指示が自由造形のとき（端末内の classifyIntent。通信しない）。
 * オフライン・サーバーなしの版では出さない。
 */
export function genLinkOffered({ message, online, device }) {
  if (!online || device) return false;
  if (message?.kind !== 'unchanged' || typeof message.prompt !== 'string' || !message.prompt.trim()) return false;
  return classifyIntent(message.prompt).need === 'freeform';
}

/**
 * シートで評価する指示。文脈リンクから開いたときは、その指示（出所「直前の指示」）。
 * メニューからは、入力欄に文字があればそれ（「入力欄の指示」。参考画像が添付されていれば hasImage）、無ければ直前の利用者の指示。どちらも無ければ null。
 */
export function pickTarget({ from, prompt = '', input = '', hasAttachment = false, lastUser = '' }) {
  const clean = (text) => String(text ?? '').trim();
  if (from === 'note') return clean(prompt) ? { prompt: clean(prompt), source: '直前の指示', hasImage: false } : null;
  if (clean(input)) return { prompt: clean(input), source: '入力欄の指示', hasImage: hasAttachment === true };
  if (clean(lastUser)) return { prompt: clean(lastUser), source: '直前の指示', hasImage: false };
  return null;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string';

/** /api/gen/plan の応答を、画面が使う形だけ確かめる。形が違えば null（信用しない）。 */
export function readPlan(raw) {
  if (!isObject(raw) || !isObject(raw.route) || !isObject(raw.route.decision) || !Array.isArray(raw.route.reasons) || !Array.isArray(raw.route.offers) || !Array.isArray(raw.providers)) return null;
  const { decision } = raw.route;
  if (!isText(decision.label) || !isText(decision.providerId) || !isText(decision.tier) || !isText(decision.output) || typeof decision.paid !== 'boolean' || typeof decision.mock !== 'boolean') return null;
  if (!isText(raw.route.wanted) || !Object.hasOwn(TIERS, raw.route.wanted) || !Object.hasOwn(TIERS, decision.tier) || typeof raw.route.degraded !== 'boolean') return null;
  if (!raw.route.reasons.every(isText)) return null;
  for (const offer of raw.route.offers) {
    if (!isObject(offer) || !isText(offer.label) || typeof offer.sendsDataOut !== 'boolean') return null;
    if (offer.estimatedUsd !== null && typeof offer.estimatedUsd !== 'number') return null;
    if (offer.blocked !== null && offer.blocked !== undefined && !(isObject(offer.blocked) && isText(offer.blocked.message))) return null;
  }
  for (const provider of raw.providers) {
    if (!isObject(provider) || (provider.unavailableReason !== null && provider.unavailableReason !== undefined && !isText(provider.unavailableReason)) || !isText(provider.id) || !isText(provider.label) || typeof provider.available !== 'boolean' || typeof provider.paid !== 'boolean' || typeof provider.mock !== 'boolean') return null;
  }
  return raw;
}

/** 要求の番号。最新の要求だけを通し、閉じた後・指示が変わった後に届いた古い応答を捨てるために使う。 */
export function latestOnly() {
  let current = 0;
  return {
    begin: () => ++current, // 新しい要求の番号（それまでの番号は古くなる）
    invalidate: () => { current++; }, // 進行中の要求をすべて古くする
    isLatest: (id) => id === current,
  };
}

/** 提案の結果から、画面に出す内容を決める。data-state・費用の行を出すか・各一覧の中身。 */
export function planView(plan) {
  const { route } = plan;
  const { decision } = route;
  const precision = decision.tier === 'precision';
  const provider = plan.providers.find((p) => p.id === decision.providerId);
  const state = route.degraded ? 'degraded' : precision ? 'precision' : decision.mock ? 'mock' : 'creative';
  // 費用の行は値から作る（固定の文言にしない）。形を返す方式（mesh）で、費用がかからず、外部へ送らないときだけ。
  // 精密設計の実体（/api/generate）は、実 API を有効にすると費用がかかり外部へ送るため、出さない。
  const cost = decision.output === 'mesh' && decision.paid === false && provider?.sendsDataOut === false ? '費用はかかりません。外部へは送りません。' : null;
  const asks = quoteOffers(plan);
  const askable = new Set(asks.map((a) => a.providerId));
  return {
    state,
    method: decision.label,
    mock: decision.mock,
    desc: precision ? DESC.precision : decision.mock ? DESC.mock : DESC.creative,
    degraded: route.degraded ? `${TIERS[route.wanted].label}の代わりに、この方式を提案します。` : null,
    reasons: route.reasons.slice(),
    cost,
    offers: route.offers.map((offer) => ({
      label: offer.label,
      sendsDataOut: offer.sendsDataOut,
      estimate: typeof offer.estimatedUsd === 'number' ? `見積もり ${usdUp(offer.estimatedUsd)}` : '見積もり不明',
      note: offer.blocked ? `利用不可: ${offer.blocked.message}` : '毎回の承認が必要なため、この画面からは使えません。',
    })),
    asks,
    methods: plan.providers.map((p) => ({
      label: p.label,
      ask: askable.has(p.id),
      status: askable.has(p.id) ? '有料（模擬）・費用を確かめてから使えます' : p.paid ? '有料・この画面からは使えません' : !p.available ? `利用不可: ${p.unavailableReason ?? '設定されていません。'}` : p.mock ? '使える・模擬' : '使える',
    })),
    foot: plan.intentBy === 'mock-rules' ? '方式の判定は、決まった規則による模擬です（AI は使っていません）。' : null,
    // 模擬（降格して模擬に決まった場合を含む）と、降格して精密設計に倒れた場合は、次にできることを 1 行で示す。
    next: decision.mock || (route.degraded && precision) ? NEXT_TEXT : null,
    // 精密設計に決まったときは入力欄へ戻れる（指示は入れるだけで、自動では送らない）。模擬は入力欄へフォーカスするだけ。
    action: precision ? { kind: 'input', label: '入力欄へ戻る' } : decision.mock ? { kind: 'focus', label: '入力欄へ' } : null,
  };
}

/**
 * plan の通信が失敗したときの状態。
 *  - 通信の失敗・時間切れ → offline（もう一度試す） / 404 → unavailable
 *  - 応答の形が違う・要求が不正 → failed（同じ指示では直らないので、再試行は出さない）
 *  - それ以外（5xx・busy など一時的と見なせるもの）→ failed-retry（もう一度試す）
 */
export function failureView(error) {
  const code = error instanceof ApiError ? error.code : 'unknown';
  const message = error instanceof ApiError ? error.message : '';
  if (code === 'offline' || code === 'timeout') return { state: 'offline', badge: '接続なし', text: OFFLINE_TEXT, action: { kind: 'retry', label: 'もう一度試す' } };
  if (code === 'not_found') return { state: 'unavailable', badge: '利用不可', text: NOT_FOUND_TEXT, action: null };
  const head = `方式を確かめられませんでした。${message}`.trim();
  if (code === 'invalid_response' || code === 'invalid_request') return { state: 'failed', badge: '失敗', solid: true, text: `${head}\n入力欄の指示を変えて、もう一度開いてください。`, action: null };
  return { state: 'failed-retry', badge: '失敗', solid: true, text: head, action: { kind: 'retry', label: 'もう一度試す' } };
}

// ---------------------------------------------------------------- 模擬の形の生成と結果（PR-B の純粋な関数）

/** 生成を送ってよいか。費用がかからず（paid === false）、模擬（mock === true）で、形（mesh）を返す方式だけ。有料・精密設計・模擬でない方式は画面から起動しない。 */
export function canRun(decision) {
  return isObject(decision) && decision.paid === false && decision.mock === true && decision.output === 'mesh' && isText(decision.providerId) && decision.providerId !== '';
}

/** /api/gen/jobs に送る本体。この 3 項目だけ（参考画像 image・承認 approval・方式の指定 preference は、どんな入力でも載せない）。 */
export function jobRequest({ prompt, providerId, idempotencyKey }) {
  return { prompt, providerId, idempotencyKey };
}

/** 冪等キー（サーバーの規則: 8〜64 文字の英数字・ハイフン・下線）。 */
export function newKey(random = (bytes) => crypto.getRandomValues(bytes)) {
  const bytes = random(new Uint8Array(16));
  return `g-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

// 失敗の分け方（ApiError.code と job.error.code）。
//  same: 同じ冪等キーで再試行してよい / new: 同じキーでは前回の失敗が返るので新しいキー / none: 再試行させない / unavailable: 利用不可
//  requote: 承認が使えない（新しい見積もりだけ取る。自動では実行しない） / stop: 予算・上限・回数で停止（再試行しない） / wait: 時間を置く / precision: 精密設計へ
const SAME_KEY = new Set(['offline', 'timeout', 'busy', 'busy_db', 'running']); // running: 同じキーの依頼がまだ処理中（同じキーで待てば結果が返る）
const NEW_KEY = new Set(['gen_timeout', 'gen_failed', 'interrupted']);
const NO_RETRY = new Set(['invalid_output', 'invalid_request', 'unknown_provider', 'idempotency_conflict', 'invalid_response', 'invalid_preview', 'preview_too_large', 'asset_broken', 'not_paid']);
const REQUOTE = new Set(['quote_invalid', 'quote_expired', 'quote_used', 'quote_mismatch', 'over_approved']);
const STOP = new Set(['over_budget', 'over_provider_cap', 'cost_unknown', 'daily_limit', 'budget_exceeded', 'provider_cap_exceeded']);
const UNAVAILABLE = new Set(['provider_unavailable', 'approval_required', 'not_found']);

/**
 * @param {string} code
 * @param {{fromJob?: boolean, paid?: boolean}} [origin] fromJob: 失敗した job（job.status === 'failed'）の code。同じキーでは前回の失敗が返るので、知らない code は新しいキー。
 *   paid: 費用の承認を伴う要求。知らない code を「同じキーで再試行」に倒さない（課金の経路を繰り返さない）
 * @returns {'same' | 'new' | 'none' | 'unavailable' | 'requote' | 'stop' | 'wait' | 'precision'} 知らない code は、HTTP エラー由来なら 'same'（同じキーなら、サーバーに届いていても結果をそのまま返すだけで、二重には作らない）、失敗した job 由来なら 'new'。
 *   paid のときは、HTTP エラー由来なら 'none'、job 由来なら 'new'。
 *   paid && fromJob は SAME_KEY の code（timeout・busy・running など）でも 'new'（同じ承認では受け取れない。HTTP 由来の SAME_KEY は従来どおり 'same'）
 */
export function retryKind(code, { fromJob = false, paid = false } = {}) {
  if (typeof code === 'string') {
    if (SAME_KEY.has(code)) return paid && fromJob ? 'new' : 'same'; // 承認つきで job 由来の失敗は、同じ承認では受け取れない（記録された費用を見せて見積もり直す）。HTTP 由来は届いたか不明なので同じ承認で受け取り直す
    if (NEW_KEY.has(code)) return 'new';
    if (NO_RETRY.has(code)) return 'none';
    if (REQUOTE.has(code)) return 'requote';
    if (STOP.has(code)) return 'stop';
    if (code === 'too_many_quotes') return 'wait';
    if (code === 'not_needed') return 'precision';
    if (UNAVAILABLE.has(code) || code.startsWith('over_')) return 'unavailable';
  }
  if (paid) return fromJob ? 'new' : 'none';
  return fromJob ? 'new' : 'same';
}

/** 失敗のあとに、次の試行で使う冪等キー。同じキーで再試行できる失敗だけ引き継ぎ、それ以外は null（次は新しいキーを作る）。 */
export function keyAfterFailure(code, key, origin) {
  return retryKind(code, origin) === 'same' ? key : null;
}

const RUNNING_TEXT = 'まだ作っています。少し待ってから、もう一度押してください。';
const BUSY_TEXT = '前の生成が終わっていません。少し待ってから、もう一度押してください。';
const REDO_TEXT = '方式の提案からやり直してください。';

/** 生成（jobs・preview）の失敗の表示。retry: 再試行のキー（'same' | 'new'）。無ければ再試行のボタンを出さない。 */
export function runFailureView(code, message = '', origin) {
  const kind = retryKind(code, origin);
  const detail = String(message ?? '').trim();
  if (kind !== 'same' && kind !== 'new' && kind !== 'none') return { state: 'unavailable', badge: '利用不可', solid: false, text: code === 'not_found' ? RUN_NOT_FOUND_TEXT : `この方式は使えません。${detail}`.trim(), retry: null };
  if (kind === 'none') return { state: 'failed', badge: '失敗', solid: true, text: `形を作れませんでした。${detail}\n${REDO_TEXT}`, retry: null };
  const text = code === 'busy' ? BUSY_TEXT : code === 'running' ? RUNNING_TEXT : code === 'offline' ? 'サーバーに接続できないため、形を作れませんでした。' : code === 'timeout' ? 'サーバーの応答が時間内に届きませんでした。' : `形を作れませんでした。${detail}`.trim();
  return { state: 'failed-retry', badge: '失敗', solid: true, text, retry: kind };
}

// ---------------------------------------------------------------- 有料の方式の承認（D3。模擬の有料方式だけ）

const QUOTE_ID = /^qt_[A-Za-z0-9_-]{43}$/;
const QUOTE_KEYS = ['id', 'providerId', 'label', 'estimatedUsd', 'maxUsd', 'simulated', 'sendsDataOut', 'expiresAt', 'ledger'];
const LEDGER_KEYS = ['kind', 'monthRemainingUsd', 'providerRemainingUsd', 'requestsToday', 'dailyLimit'];
const money = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e6;
const count = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * 「費用を確かめる」を出す行。提案の有料の方式のうち、模擬（mock && paid && available）で外部へ送らず、使えない理由が無く、見積もり額が数のものだけ。
 * 模擬でない有料の行・使えない行は出さない（押せないまま）。画面は 1 つずつ、利用者が押したときだけ見積もりを取る。
 * @returns {Array<{index: number, providerId: string, label: string}>} index は route.offers の位置
 */
export function quoteOffers(plan) {
  if (!isObject(plan) || !isObject(plan.route) || !Array.isArray(plan.route.offers) || !Array.isArray(plan.providers)) return [];
  const asks = [];
  plan.route.offers.forEach((offer, index) => {
    if (!isObject(offer) || !isText(offer.providerId) || !isText(offer.label) || offer.sendsDataOut !== false) return;
    if (offer.blocked !== null && offer.blocked !== undefined) return;
    if (typeof offer.estimatedUsd !== 'number' || !Number.isFinite(offer.estimatedUsd) || offer.estimatedUsd <= 0) return;
    const provider = plan.providers.find((p) => p.id === offer.providerId);
    if (provider?.mock === true && provider.paid === true && provider.available === true && provider.sendsDataOut === false) asks.push({ index, providerId: offer.providerId, label: offer.label });
  });
  return asks;
}

/**
 * POST /api/gen/quotes の応答を確かめる。形が違えば null（承認のカードを出さない）。
 * この画面が扱うのは模擬の見積もりだけ（simulated: true・外部送信なし・帳簿は simulated）。上限額は見積もり額に固定（maxUsd === estimatedUsd）。
 * @param {string} [providerId] 要求した方式。違う方式の見積もりは受け取らない
 */
export function readQuote(raw, providerId = null) {
  if (!isObject(raw) || Object.keys(raw).length !== 1 || !isObject(raw.quote)) return null;
  const q = raw.quote;
  if (!onlyKeys(q, QUOTE_KEYS) || !QUOTE_KEYS.every((key) => Object.hasOwn(q, key))) return null;
  if (!isText(q.id) || !QUOTE_ID.test(q.id) || !isText(q.providerId) || !q.providerId || (providerId !== null && q.providerId !== providerId)) return null;
  if (!isText(q.label) || !q.label.trim() || q.label.length > 100) return null;
  if (!money(q.estimatedUsd) || q.estimatedUsd <= 0 || q.maxUsd !== q.estimatedUsd) return null;
  if (q.simulated !== true || q.sendsDataOut !== false) return null;
  if (!isText(q.expiresAt) || q.expiresAt.length > 40 || !Number.isFinite(Date.parse(q.expiresAt))) return null;
  const l = q.ledger;
  if (!isObject(l) || !onlyKeys(l, LEDGER_KEYS) || !LEDGER_KEYS.every((key) => Object.hasOwn(l, key)) || l.kind !== 'simulated') return null;
  if (!money(l.monthRemainingUsd) || !money(l.providerRemainingUsd) || !count(l.requestsToday) || !count(l.dailyLimit)) return null;
  return { id: q.id, providerId: q.providerId, label: q.label, estimatedUsd: q.estimatedUsd, maxUsd: q.maxUsd, simulated: true, sendsDataOut: false, expiresAt: q.expiresAt, ledger: { kind: 'simulated', monthRemainingUsd: l.monthRemainingUsd, providerRemainingUsd: l.providerRemainingUsd, requestsToday: l.requestsToday, dailyLimit: l.dailyLimit } };
}

/** 期限を過ぎたか（端末の時計での目安。送れるかの最終判断はサーバー）。読めない期限は過ぎたものとして扱う。 */
export function quoteExpired(expiresAt, now = Date.now()) {
  return !(Date.parse(expiresAt) > now);
}

/** 期限の言い方（端末の時計での目安）。 */
export function expiryText(expiresAt, now = Date.now()) {
  if (quoteExpired(expiresAt, now)) return '期限切れ';
  const left = Date.parse(expiresAt) - now;
  return left < 60_000 ? 'あと 1 分未満' : `あと約 ${Math.ceil(left / 60_000)} 分`;
}

export const QUOTE_SIM_LINE = '模擬の金額です。実際には支払いません。';
export const QUOTE_NOTE = '模擬の実行です。実際の課金・外部送信はありません。費用は模擬の記録として、AI の月間予算とは別に数えます。失敗しても、課金なしと分かる場合を除き最大額を記録します。承認はこの 1 回だけ有効です。';
export const QUOTE_FREE_HINT = '無料の模擬の形と精密設計は、そのまま使えます。';
export const STOP_TEXT = '上限に達したため、いまは有料の方式を使えません。';
export const UNRECEIVED_TEXT = '承認した実行の結果をまだ受け取っていません。';
export const REQUOTE_LABEL = '見積もり直す';
export const RECEIVE_LABEL = '結果を受け取り直す';
export const NOT_RUN_TEXT = '実行されていません。同じ承認でもう一度実行できます。';
export const RERUN_LABEL = 'もう一度実行する';
export const RERUN_COST_TEXT = (limitUsd) => `押すと、${usdUp(limitUsd)} までの費用が模擬で記録されます。`;
// サーバーが「実行していない」と確定させて返す code（busy: ジョブを書く前の 429 / busy_db: 予約ごと巻き戻る 503）。届いたか分からない offline・timeout・running とは分ける。
const NOT_STARTED = new Set(['busy', 'busy_db']);

/**
 * 承認のカードの内容。
 * approved: 承認したあと。残額・回数・期限は承認の時点の値で古くなるので出さず、「承認済み」を示す。
 * 承認の前は、期限を過ぎたら（端末の時計の目安）主ボタンを承認ではなく「見積もり直す」にする（最終の判定はサーバー）。
 */
export function quoteView(quote, now = Date.now(), { approved = false } = {}) {
  const { ledger } = quote;
  const expired = !approved && quoteExpired(quote.expiresAt, now);
  const limit = { label: '上限', value: `${usdUp(quote.maxUsd)}（見積もりどおり・固定）` };
  return {
    title: '費用の承認',
    badge: '模擬',
    sim: QUOTE_SIM_LINE,
    method: quote.label,
    approved,
    expired,
    rows: approved ? [limit, { label: '状態', value: '承認済み' }] : [
      limit,
      { label: '模擬の予算の残り（今月）', value: usdDown(ledger.monthRemainingUsd) },
      { label: 'この方式の残り（今月・模擬）', value: usdDown(ledger.providerRemainingUsd) },
      { label: '本日の残り回数', value: `あと ${Math.max(0, ledger.dailyLimit - ledger.requestsToday)} 回` },
      { label: '期限', value: expiryText(quote.expiresAt, now) },
    ],
    note: approved ? null : QUOTE_NOTE, // 承認したあとは出さない（承認の前に読んだ文。受け取り直しのボタンを画面の外へ押し出さない）
    run: expired ? REQUOTE_LABEL : `${usdUp(quote.maxUsd)} までで模擬実行`,
  };
}

/** 承認つきで /api/gen/jobs に送る本体。4 項目だけ（承認は見積もりの ID・方式・上限額の 3 項目だけ。画像・方式の指定は載せない）。 */
export function paidJobRequest({ prompt, providerId, idempotencyKey, quote }) {
  return { prompt, providerId, idempotencyKey, approval: { quoteId: quote.id, providerId: quote.providerId, maxUsd: quote.maxUsd } };
}

/** jobs の応答の費用（模擬の job だけ）。無い・形が違えば null。 */
export function readJobCost(raw) {
  const job = isObject(raw) ? raw.job : null;
  if (!isObject(job) || job.mock !== true || !money(job.costUsd)) return null;
  return { usd: job.costUsd, estimated: job.costEstimated === true };
}

const costText = (cost) => `費用（模擬）: ${usdUp(cost.usd)}（${cost.estimated ? '見積もり額で記録' : '報告された額で記録'}）`;

/** 結果の画面の 1 行。承認つきの実行の結果（応答に記録額があるとき）だけ。無料の形・一覧から開いた形では null。 */
export function resultCostLine(job) {
  return job?.cost ? `模擬の費用 ${usdUp(job.cost.usd)} を記録しました。指示は形に反映されません。` : null;
}

/** 承認した実行の結果を受け取れていない（シートを閉じた・開き直した）。失敗とは言わず、同じ承認で受け取り直せる。 */
export function unreceivedView() {
  return { state: 'unreceived', badge: '未受信', solid: false, text: `${UNRECEIVED_TEXT}\n同じ承認で受け取り直せます（二重には実行・記録されません）。`, run: { kind: 'approve', label: RECEIVE_LABEL }, stop: false, stopLine: null };
}

/**
 * 承認つきの要求（見積もりの取得・実行）の失敗の表示。
 * run: 押せる操作（kind 'approve' = 同じ承認・同じ冪等キーで結果を受け取り直す / 'quote' = 新しい見積もりだけ取る。どちらも利用者が押したときだけ）。無ければ出さない。
 * stopLine: 停止（上限・回数）のとき、入口の行に出す短い文。
 * 知らない code は、同じキーでの再試行にしない（HTTP 由来は再試行なし、失敗した job 由来は見積もり直す）。
 */
export function paidFailureView(code, message = '', { fromJob = false, cost = null, step = 'job', limitUsd = null } = {}) {
  const kind = retryKind(code, { fromJob, paid: true });
  // サーバーの文は 1 行にして（改行・制御文字は空白）200 字で切る（切ったら「…」）。
  const oneLine = String(message ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u061c\u180e]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  const detail = [...oneLine].length > 200 ? `${[...oneLine].slice(0, 200).join('')}…` : oneLine;
  const recorded = cost ? `記録された費用（模擬）: ${usdUp(cost.usd)}。` : '';
  const quoting = step === 'quote';
  const failed = (text, run = null) => ({ state: 'failed', badge: '失敗', solid: true, text, run, stop: false, stopLine: null });
  if (kind === 'same') {
    if (quoting) {
      const text = code === 'offline' ? 'サーバーに接続できないため、費用を確かめられませんでした。' : code === 'timeout' ? 'サーバーの応答が時間内に届かず、費用を確かめられませんでした。' : code === 'busy_db' ? 'サーバーが混み合っているため、費用を確かめられませんでした。' : 'いまは費用を確かめられません。';
      return { ...failed(text, { kind: 'quote', label: REQUOTE_LABEL }), state: 'failed-retry' };
    }
    if (NOT_STARTED.has(code)) return { ...failed(typeof limitUsd === 'number' && money(limitUsd) ? `${NOT_RUN_TEXT}\n${RERUN_COST_TEXT(limitUsd)}` : NOT_RUN_TEXT, { kind: 'approve', label: RERUN_LABEL }), state: 'failed-retry', badge: '未実行', solid: false }; // 同じ承認・同じ冪等キーのまま。自動では送らない
    const text = code === 'offline' ? 'サーバーに接続できないため、結果を確かめられませんでした。' : code === 'timeout' ? 'サーバーの応答が時間内に届きませんでした。' : 'まだ処理中です。';
    return { ...failed(`${text}\n同じ承認で受け取り直せます（二重には実行・記録されません）。`, { kind: 'approve', label: RECEIVE_LABEL }), state: 'failed-retry', badge: '未受信', solid: false }; // 結果が分からないだけ（開き直したときと同じ札）。サーバーが失敗と答えたときだけ「失敗」
  }
  // 見積もり・承認の確認で止まった（サーバーは費用の予約・ジョブの記録より前に判定する）ので、この要求では記録されていない（server/gen/jobs.js の #checkQuote → 予約）。
  // quote_used だけは、その見積もりを使った別の実行が記録されているので、この一文は足さない。失敗したジョブ（fromJob）が同じ code を返した場合も、ジョブは記録されているので足さない。
  if (kind === 'requote') return failed(`承認が使えなくなりました。${detail}${step === 'job' && !fromJob && code !== 'quote_used' ? '\n費用は記録されていません。' : ''}`.trim(), { kind: 'quote', label: REQUOTE_LABEL });
  if (kind === 'stop') return { state: 'unavailable-stop', badge: '停止', solid: true, text: `${detail || STOP_TEXT}\n${QUOTE_FREE_HINT}`, run: null, stop: true, stopLine: `${STOP_TEXT}${detail}` };
  if (kind === 'wait') return failed('使っていない見積もりが多すぎます。しばらく時間を置いてから、見積もり直してください。');
  if (kind === 'precision') return failed('寸法や機能で決まる依頼なので、有料の方式は使いません。精密設計で作れます。入力欄で寸法を指定してください。');
  if (kind === 'unavailable') return { state: 'unavailable', badge: '利用不可', solid: false, text: `この方式は使えません。${detail}`.trim(), run: null, stop: false, stopLine: null };
  if (kind === 'new') return failed(`${detail || (quoting ? '費用を確かめられませんでした。' : '生成に失敗しました。')}\n${recorded}${quoting ? '' : '同じ承認では再試行できません。'}`.trim(), { kind: 'quote', label: REQUOTE_LABEL });
  return failed(`${detail || (quoting ? '費用を確かめられませんでした。' : '結果を確かめられませんでした。')}\n方式の提案からやり直してください。`);
}

/** #gen-run の文字。待機中は経過が 3 秒を過ぎたら「（n 秒）」を足す。 */
export function runLabel({ running = false, seconds = 0, failed = false, shown = false }) {
  if (running) return `模擬の形を作っています…${seconds >= 3 ? `（${Math.floor(seconds)} 秒）` : ''}`;
  if (failed) return 'もう一度';
  return shown ? 'もう一度表示' : '模擬の形を表示';
}

/** 「待つのをやめる」を出す経過秒（10 秒を過ぎたら）。 */
export const CANCEL_AFTER_SECONDS = 10;

/** jobs の応答を確かめる。形が違えば null。成功は assetId（URL に入れるので UUID の形だけ通す）と、詳細に使う任意の項目を返す。 */
export function readJob(raw) {
  if (!isObject(raw) || !isObject(raw.job)) return null;
  const { job } = raw;
  if (job.status === 'running') return { status: 'running' }; // 同じキーの依頼がまだ処理中（サーバーの冪等の経路）
  if (job.status === 'failed') {
    if (!isObject(job.error) || !isText(job.error.code) || !isText(job.error.message)) return null;
    return { status: 'failed', error: { code: job.error.code, message: job.error.message } };
  }
  if (job.status !== 'succeeded' || !isText(job.assetId) || !/^[0-9a-f-]{36}$/.test(job.assetId)) return null;
  if (job.note !== null && job.note !== undefined && !isText(job.note)) return null;
  // 詳細に使う項目は任意（足りなければ、その行を出さない）。ここでは表示用の文字と数だけを拾う。
  const report = isObject(raw.asset) && isObject(raw.asset.report) ? raw.asset.report : null;
  const components = Number.isInteger(report?.metrics?.components) ? report.metrics.components : null;
  // 加工の画面（mesh-ops.js）が「別の画面で変更されたか」を見るための基準。足りなければ null（比べない）。
  const updatedAt = isObject(raw.asset) && isText(raw.asset.updatedAt) && raw.asset.updatedAt.length <= 40 ? raw.asset.updatedAt : null;
  // 版の識別子（応答の version.token）。書き出しの直前に、表示済みの版と読み直した版を比べる基準。足りなければ null（比べない）。
  const token = isObject(raw.asset) && isObject(raw.asset.version) && typeof raw.asset.version.token === 'string' && /^[0-9a-f]{64}$/.test(raw.asset.version.token) ? raw.asset.version.token : null;
  return { status: 'succeeded', assetId: job.assetId, note: job.note ?? null, components, updatedAt, token };
}

/** 表示専用のメッシュの上限（server/gen/api.js の PREVIEW_MAX_* と同じ。応答側が守るが、画面側でも確かめる）。 */
export const PREVIEW_LIMITS = { triangles: 150_000, vertices: 450_000, coordinate: 1e6 };
const PREVIEW_KEYS = ['id', 'displayOnly', 'token', 'exportable', 'sized', 'unit', 'name', 'color', 'mock', 'mesh', 'counts', 'report'];
const onlyKeys = (value, keys) => Object.keys(value).every((key) => keys.includes(key));
const isTextList = (value) => Array.isArray(value) && value.every(isText);

/**
 * /api/gen/assets/:id/preview の応答を、viewer.setMesh に渡す前に確かめる（AI・外部から来たデータは信用しない）。
 * 頂点は有限な数 3 つ、面は範囲内の整数の添字 3 つ。件数は counts と一致し、上限以内。displayOnly が true でなければ描かない。
 * @returns {{ok: true, preview: object} | {ok: false, reason: string}}
 */
export function validatePreview(raw) {
  const bad = (reason) => ({ ok: false, reason });
  if (!isObject(raw)) return bad('応答が object ではありません');
  if (!onlyKeys(raw, PREVIEW_KEYS)) return bad('未知の項目があります');
  if (raw.displayOnly !== true) return bad('表示専用の応答ではありません');
  if (!isText(raw.id) || !/^[0-9a-f-]{36}$/.test(raw.id)) return bad('id が不正です');
  if (typeof raw.exportable !== 'boolean' || typeof raw.sized !== 'boolean' || typeof raw.mock !== 'boolean') return bad('真偽値の項目が不正です');
  if (raw.unit !== null && raw.unit !== 'mm') return bad('unit が不正です');
  if ((raw.unit === 'mm') !== raw.sized) return bad('sized と unit が食い違っています');
  if (!isText(raw.name) || !isText(raw.color) || !/^#[0-9a-fA-F]{6}$/.test(raw.color)) return bad('名前または色が不正です');
  if (!isObject(raw.report) || !onlyKeys(raw.report, ['level', 'blocking', 'unverified']) || !isText(raw.report.level) || !isTextList(raw.report.blocking) || !isTextList(raw.report.unverified)) return bad('report が不正です');
  const { mesh, counts } = raw;
  if (!isObject(mesh) || !onlyKeys(mesh, ['v', 'f']) || !Array.isArray(mesh.v) || !Array.isArray(mesh.f)) return bad('mesh が不正です');
  if (!isObject(counts) || !onlyKeys(counts, ['triangles', 'vertices'])) return bad('counts が不正です');
  const { v, f } = mesh;
  if (!v.length || !f.length) return bad('形が空です');
  if (v.length > PREVIEW_LIMITS.vertices || f.length > PREVIEW_LIMITS.triangles) return bad('件数が上限を超えています');
  if (counts.triangles !== f.length || counts.vertices !== v.length) return bad('counts と実際の件数が違います');
  const limit = PREVIEW_LIMITS.coordinate;
  for (const point of v) {
    if (!Array.isArray(point) || point.length !== 3) return bad('頂点が 3 つの数ではありません');
    for (const x of point) if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > limit) return bad('頂点に有限でない数・範囲外の数があります');
  }
  for (const face of f) {
    if (!Array.isArray(face) || face.length !== 3) return bad('面が 3 つの添字ではありません');
    for (const i of face) if (!Number.isInteger(i) || i < 0 || i >= v.length) return bad('面の添字が範囲外です');
  }
  // token: このメッシュを組み立てた版（欠落・形式違いは null。呼び出し側が「確かめられない」として扱う）
  const token = typeof raw.token === 'string' && /^[0-9a-f]{64}$/.test(raw.token) ? raw.token : null;
  return { ok: true, preview: { id: raw.id, token, name: raw.name, color: raw.color, mock: raw.mock, sized: raw.sized, unit: raw.unit, exportable: raw.exportable, mesh: { v, f }, counts: { triangles: f.length, vertices: v.length }, report: { level: raw.report.level, blocking: raw.report.blocking.slice(), unverified: raw.report.unverified.slice() } } };
}

/** ステージの副題。指示の先頭 24 字（切ったときだけ省略記号）。 */
export function stageSubtitle(prompt, name = '', workText = null, preferWork = false) {
  // 作品から開いた形（指示が無い）と、指示から作った形を作品に保存したあと（preferWork）は、作品名と版を出す（開いたあとの資産の状態と照らして、main.js が作る）
  if ((preferWork || !String(prompt ?? '').trim()) && typeof workText === 'string' && workText) return workText;
  if (!String(prompt ?? '').trim()) { // 一覧から開き直した形: 指示は無い。どの形かを名前で示す（長ければ省略）
    const chars = Array.from(String(name ?? '').replace(/\s+/g, ' ').trim());
    return chars.length ? `生成したメッシュ: ${chars.slice(0, 20).join('')}${chars.length > 20 ? '…' : ''}` : STAGE_SUBTITLE_SHORT;
  } // 一覧から開き直した形は、指示を持たない
  const chars = Array.from(String(prompt ?? '').replace(/\s+/g, ' ').trim());
  return `指示: ${chars.slice(0, 24).join('')}${chars.length > 24 ? '…' : ''}・内容は形に反映されていません`;
}

/** 背の低い画面（肝心の部分が切れる幅）で使う短い副題。 */
export const STAGE_SUBTITLE_SHORT = '指示は形に反映されていません';

/** ステージの寸法の行。大きさ未指定の形に mm を出さない（座標から寸法を計算しない）。 */
export function sizeLine(preview) {
  return preview.sized ? '大きさ指定済み（mm）' : '大きさ未指定（単位なし）';
}

/** 大きさ（mm）が決まっていない形の、保存・書き出しの文（次の操作つき。大きさを決めても書き出せない形はあるので「場合があります」）。パネルとドックで共通。 */
export const UNSIZED_TEXT = '大きさ（mm）を決めると、作品への保存と、書き出しができる場合があります';

/** ドックの状態の行。保存・書き出しできないことを文字で伝える（押せない灰色のボタンは置かない）。 */
export function dockStatusParts(preview) {
  return [preview.sized ? (preview.exportable ? '「大きさ・加工」で、作品への保存と書き出しを確かめられます' : 'この形は保存・書き出しできません') : UNSIZED_TEXT];
}
export function dockStatus(preview) {
  return dockStatusParts(preview).join(' · ');
}

// 書き出せない理由（report.blocking のコード）の、この画面での言い方。サーバーの文はそのまま出さない（この画面でできない操作の指示が混ざるため）。
const BLOCKING_TEXT = {
  unsized: '大きさ（mm）が決まっていません',
  build: '造形範囲に収まりません',
  thin: '平均の厚みの目安が薄すぎます',
  kernel_rejected: '形状カーネルが立体として受け取れません',
  precision: '書き出すファイルの精度で形が変わります',
  open: '穴または開いた縁があります',
  non_manifold: '3 つ以上の面が共有する辺があります',
  orientation: '面の向きがそろっていません',
  inverted: '面が裏返っています',
  degenerate: '面積ゼロの面があります',
  no_volume: '体積がありません',
  inverted_shells: '一部の塊の面が裏返っています',
  flat_shells: '体積の無い塊があります',
  shells_unresolved: '塊どうしの内外の関係を確かめられません',
  not_solid: '立体として成立していません',
  self_intersection: '面どうしが交差・接触しています',
  self_intersection_unchecked: '自己交差を検査できませんでした',
};
const BLOCKING_OTHER = '書き出せない理由があります';
export function blockingText(codes) {
  return [...new Set(codes.map((code) => (Object.hasOwn(BLOCKING_TEXT, code) ? BLOCKING_TEXT[code] : BLOCKING_OTHER)))].join('・');
}

/** 詳細（#gen の result の状態）に出す行。 */
export function resultDetail({ method, note, preview, job, sizing = null, stale = false }) {
  // 大きさ・書き出せるかは、サーバーの最新の状態（sizing）を優先する。表示が古い（stale）ときは、書き出せるとは言わない
  const sized = sizing ? sizing.sized : preview.sized;
  const exportable = sizing ? sizing.exportable : preview.exportable;
  const codes = sizing ? sizing.blocking : preview.report.blocking;
  const blocked = codes.length ? `（${blockingText(codes)}）` : '';
  return [
    `方式: ${method}`,
    note ? `メモ: ${note}` : null,
    `大きさ: ${sized ? '指定済み（mm）' : '未指定（単位なし）'}`,
    `書き出し: ${stale ? 'できません（形の表示を更新できていません）' : exportable ? (sized ? (sizing?.confirmed === true ? '「大きさ・加工」から作品への保存と STL / GLB の書き出しができます' : '「大きさ・加工」から STL / GLB を書き出せます') : 'この画面からは行いません') : `できません${blocked}`}`,
    preview.report.unverified.length ? `未検証: ${preview.report.unverified.join('・')}` : null,
    job?.cost ? costText(job.cost) : null,
    `三角形 ${preview.counts.triangles.toLocaleString('en-US')} 個${Number.isInteger(job?.components) ? ` · 部品 ${job.components} 個` : ''}`,
    '検査は基本的なもので、印刷できることを保証しません。',
  ].filter(Boolean);
}

// ---------------------------------------------------------------- シートの描画

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : value);
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== ''));
  return node;
}

const BUSY_AI_TEXT = 'AI の返答を待っています。終わってから表示できます。';
const CANCEL_NOTE = 'サーバー側の処理は止まりません。もう一度押すと、続きの結果を受け取ります。';

/**
 * @param {object} deps
 * @param {{genPlan?: Function, genJob?: Function, genPreview?: Function}} deps.api
 * @param {() => boolean} deps.isDevice サーバーの無い版（端末内モック）か
 * @param {(text: string) => void} deps.toInput 入力欄へ戻る（text があり入力欄が空のときだけ指示を入れ、フォーカスする。送らない）
 * @param {() => boolean} deps.isBusy AI の返答を待っているか（待っている間は生成を始めない）
 * @param {(shown: object) => void} deps.showResult 結果の表示へ入る（設計には触れず、ステージとドックだけを切り替える）
 * @param {() => void} deps.back 設計に戻る
 * @param {{getItem: Function, setItem: Function, removeItem: Function}} [deps.storage] 承認済みで未受信の実行を 1 件だけ覚える場所（既定は sessionStorage。使えない環境でも例外にしない）
 */
export function createGenSheet({ api, isDevice, toInput, isBusy = () => false, showResult = () => {}, back = () => {}, storage = pendingStorage() }) {
  const root = $('gen');
  const requests = latestOnly(); // 閉じた後・指示が変わった後に届いた古い応答を捨てる
  let abort = null;
  let target = null;
  let action = null;
  let fromNote = false; // 文脈リンクから開いた（その指示はすでに入力欄に送られて「変更なし」になっている）
  let openedBy = null; // 'note' | 'menu'（設計に戻るとき、フォーカスを返す先）
  // 提案と生成の状態。保存しない（再読み込みで消える）。設計（state.spec）には触れない。
  let plan = null;
  let view = null;
  let attempt = null; // { prompt, providerId, key }: 同じ指示・方式の間だけ冪等キーを引き継ぐ
  let shown = null; // 直近に表示した結果 { prompt, providerId, source, method, note, preview, job, opener }
  let openingId = null; // 一覧から開き直している要求の番号
  let phase = 'idle'; // 'idle' | 'running'
  let lastFailure = null;
  let settled = null; // 再試行なしの失敗（{ prompt, providerId, failure }）。同じ指示・同じ方式の間は、開き直しても同じ失敗を見せる（指示か方式が変われば解く）
  let idleNote = false;
  let lastBusy = false;
  let startedAt = 0;
  let timer = 0;
  // 費用の承認の流れ（模擬の有料方式だけ。保存しない）。phase: 'quoting'（見積もりを取っている）| 'card'（承認の待ち。既定は未承認）| 'running'（承認して実行中）| 'failed'（失敗。failure.run があればその操作だけ出す）
  // key: 承認のボタンを押した時点で作る冪等キー。同じ承認の再送（通信断など）の間だけ引き継ぎ、新しい見積もりを取るときは捨てる。
  let held = null; // 「提案に戻る」で画面から外した、受け取り直せる承認済みの実行（flow と同じ形）。同じ指示で開き直したときだけ flow に戻す。別の見積もり・指示では捨てる
  let flow = null; // { prompt, providerId, label, quote, key, phase, failure, source, approved }（approved: 承認のボタンを押した。以後は承認時の残額・期限を見せない）
  let pendingSaved = true; // 承認のボタンを押した時点で、未受信の承認を sessionStorage に書けたか（書けなければ、実行中のカードに注意を 1 行出す）
  let stopped = null; // { plan, line }: 上限・回数で停止した。同じ plan のあいだは入口を出さない（plan を取り直せばサーバーの判定に従う）
  let cardTimer = 0; // 承認のカードの期限の表示を描き直すタイマー（表示だけ。通信はしない）
  let expiryKey = ''; // いまカードに出している期限の表示（変わったときだけ描き直す）
  let expiredShown = false; // いまカードの主ボタンが「見積もり直す」か

  const elapsed = () => (Date.now() - startedAt) / 1000;

  function setAction(next) {
    action = next;
    const button = $('gen-alt');
    button.hidden = !next;
    button.textContent = next?.label ?? '';
  }

  function paint({ state, view: shownView = null, notice = null, run = null, detail = null, card = null, action: next }) {
    const active = document.activeElement;
    root.dataset.state = state;
    const t = target;
    $('gen-target').hidden = !(t && t.prompt);
    if (t && t.prompt) {
      const quoted = el('b', { title: t.prompt }, `「${t.prompt}」`);
      $('gen-target').replaceChildren(quoted, el('span', {}, t.source), t.hasImage ? el('span', {}, '参考画像は送りません') : '');
    }
    const decision = $('gen-decision');
    const loading = state === 'loading';
    if (loading || state === 'running' || state === 'paid-running' || state === 'quoting') decision.setAttribute('aria-busy', 'true'); else decision.removeAttribute('aria-busy');
    decision.hidden = !(loading || shownView);
    $('gen-next').hidden = !shownView?.next;
    $('gen-next').textContent = shownView?.next ?? '';
    $('gen-degraded').hidden = !shownView?.degraded;
    $('gen-degraded').textContent = shownView?.degraded ?? '';
    $('gen-method').hidden = !shownView;
    $('gen-method-name').textContent = shownView?.method ?? '';
    $('gen-method-mock').hidden = !shownView?.mock;
    $('gen-desc').textContent = loading ? '方式を確かめています…' : shownView?.desc ?? '';
    $('gen-reasons-box').hidden = !shownView?.reasons.length;
    $('gen-reasons').replaceChildren(...(shownView?.reasons ?? []).map((reason) => el('li', {}, reason)));
    $('gen-cost').hidden = !shownView?.cost;
    $('gen-cost').textContent = shownView?.cost ?? '';
    $('gen-offers').hidden = !shownView?.offers.length;
    // 「費用を確かめる」は、模擬の有料方式の行にだけ（AI の返答待ちの間は出さない）。押したときだけ見積もりを取る。
    // 上限・回数で停止したあと（同じ plan のあいだ）は、入口の代わりに短い文を出す（同じ要求を繰り返させない）。
    const halted = stopped !== null && stopped.plan === plan;
    const asks = lastBusy || halted ? [] : shownView?.asks ?? [];
    $('gen-offer-list').replaceChildren(...(shownView?.offers ?? []).map((offer, index) => {
      const ask = asks.find((a) => a.index === index);
      const stoppedRow = halted && shownView.asks.some((a) => a.index === index);
      // 模擬の方式の札は、予算で使えなくなった行（提案の時点で利用不可・停止のあと）にも残す（入口の行と見分けがつかなくならないように）
      const mockRow = plan.providers.find((p) => p.id === plan.route.offers[index]?.providerId)?.mock === true;
      return el('li', {},
        el('p', {}, el('b', {}, offer.label), el('span', { class: 'badge' }, '有料'), ask || stoppedRow || mockRow ? el('span', { class: 'badge mock' }, '模擬') : '', offer.sendsDataOut ? el('span', {}, '外部へ送信') : '', el('span', {}, offer.estimate)),
        el('p', { class: 'fine' }, ask ? '模擬の実行です。見積もりを取るだけでは、何も実行・記録されません。' : stoppedRow ? stopped.line : offer.note),
        ask ? el('button', { class: 'gen-ask', type: 'button', 'data-provider': ask.providerId }, '費用を確かめる') : null);
    }));
    $('gen-methods').hidden = !shownView?.methods.length;
    $('gen-method-list').replaceChildren(...(shownView?.methods ?? []).map((m) => el('li', {}, el('b', {}, m.label), el('span', {}, halted && m.ask ? '有料（模擬）・いまは使えません' : m.status))));
    $('gen-quote').hidden = !card;
    if (card) {
      $('gen-quote-heading').textContent = card.title;
      $('gen-quote-sim').textContent = card.sim;
      $('gen-quote-method').textContent = card.method;
      $('gen-quote-list').replaceChildren(...card.rows.map((row) => el('li', {}, el('p', {}, el('b', {}, row.label), el('span', {}, row.value)))));
      $('gen-quote-note').hidden = !card.note;
      $('gen-quote-note').textContent = card.note ?? '';
    }
    $('gen-detail-box').hidden = !detail;
    $('gen-detail-list').replaceChildren(...(detail ?? []).map((line) => el('li', {}, line)));
    const status = $('gen-status');
    status.hidden = !notice;
    status.setAttribute('role', /^(failed|offline|unavailable)/.test(state) ? 'alert' : 'status');
    status.replaceChildren(...(notice ? [notice.badge ? el('span', { class: notice.solid ? 'badge solid' : 'badge' }, notice.badge) : '', notice.text].filter(Boolean) : []));
    const button = $('gen-run');
    button.hidden = !run;
    button.textContent = run?.label ?? '';
    if (run?.disabled) button.setAttribute('aria-disabled', 'true'); else button.removeAttribute('aria-disabled'); // disabled にはしない（フォーカスを失わないため）
    $('gen-cancel').hidden = !run?.cancel;
    $('gen-foot').hidden = !shownView?.foot;
    $('gen-foot').textContent = shownView?.foot ?? '';
    setAction(next !== undefined ? next : notice?.action ?? shownView?.action ?? null);
    // 押していた要素が消えたら、フォーカスが body に落ちないよう、読み上げる通知（無ければ見出し）へ移す。消えなかったときは何もしない。
    if (root.open && active && active !== document.body && root.contains(active) && !active.getClientRects().length) {
      ($('gen-status').hidden ? $('gen-title') : $('gen-status')).focus({ preventScroll: true });
    }
  }

  /** 提案・待機・失敗・利用不可・AI 待ちを、いまの記憶から描き直す。 */
  function show() {
    if (!plan || !view) return;
    lastBusy = isBusy();
    if (flow) { paintFlow(); return; }
    stopCardTimer();
    const decision = plan.route.decision;
    const runnable = canRun(decision);
    if (phase === 'running') {
      const seconds = elapsed();
      paint({ state: 'running', view, run: { label: runLabel({ running: true, seconds }), disabled: true, cancel: seconds >= CANCEL_AFTER_SECONDS }, action: null });
      return;
    }
    if (settled && (settled.prompt !== target?.prompt || settled.providerId !== decision.providerId)) settled = null; // 指示か方式が変わったら解く
    if (!lastFailure && runnable && settled) lastFailure = settled.failure;
    const retryable = runnable && (!lastFailure || lastFailure.retry);
    if (retryable && lastBusy) {
      paint({ state: 'busy-ai', view, notice: { badge: null, text: BUSY_AI_TEXT }, action: null });
    } else if (lastFailure) {
      // 再試行のない失敗（failed）は、押せるものが無いまま残さない。静かな「閉じる」を出す。
      paint({ state: lastFailure.state, view, notice: lastFailure, run: lastFailure.retry ? { label: runLabel({ failed: true }) } : null, action: lastFailure.state === 'failed' ? { kind: 'close', label: '閉じる' } : null });
    } else if (runnable) {
      const done = shown?.prompt === target.prompt && shown?.providerId === decision.providerId;
      paint({ state: view.state, view, notice: idleNote ? { badge: null, text: CANCEL_NOTE } : null, run: { label: runLabel({ shown: done }) }, action: null });
    } else {
      paint({ state: view.state, view });
    }
  }

  /** 見積もり中・停止・見積もりの失敗では、押していたボタンが消える。読み上げの通知へフォーカスを移す（body に落とさない）。 */
  function focusStatus() {
    if (root.open && !$('gen-status').hidden) $('gen-status').focus({ preventScroll: true });
  }

  const cardKey = (card) => `${card.expired}|${card.rows.at(-1).value}`;

  /** 費用の承認の流れを描く。承認のカード（card）は見積もりがあるあいだ出し続ける（実行中・失敗のときも、何を承認したかが見える）。 */
  function paintFlow({ focus = true } = {}) {
    drawFlow(focus);
    syncCardTimer();
  }

  function drawFlow(focus) {
    const card = flow.quote ? quoteView(flow.quote, Date.now(), { approved: flow.approved === true }) : null;
    expiredShown = false;
    if (flow.phase === 'quoting') { paint({ state: 'quoting', notice: { badge: null, text: '費用を確かめています…（見積もりを取るだけで、実行・記録はしません）' }, action: null }); focusStatus(); return; }
    if (flow.phase === 'running') { paint({ state: 'paid-running', card, notice: pendingSaved ? null : { badge: null, text: NO_STORE_TEXT }, run: { label: '模擬で実行しています…', disabled: true }, action: null }); return; }
    if (lastBusy && flow.quote && (flow.phase === 'card' || flow.failure?.run?.kind === 'approve')) { // AI の返答を待っている間は、承認を押させない（押せない灰色のボタンは置かず、理由を言う）
      paint({ state: 'busy-ai', card, notice: { badge: null, text: BUSY_AI_TEXT }, action: { kind: 'flow-back', label: 'やめる' } });
      return;
    }
    if (flow.phase === 'failed') {
      const f = flow.failure;
      paint({ state: f.state, card: f.run?.kind === 'approve' ? card : null, notice: f, run: f.run ? { label: f.run.label } : null, action: { kind: 'flow-back', label: '提案に戻る' } });
      return;
    }
    expiredShown = card.expired;
    expiryKey = cardKey(card);
    paint({ state: 'quote', card, run: { label: card.run }, action: { kind: 'flow-back', label: 'やめる' } });
    if (focus) $('gen-quote-title').focus({ preventScroll: true });
  }

  const CARD_TICK_MS = 15_000;
  function stopCardTimer() {
    clearInterval(cardTimer);
    cardTimer = 0;
  }
  /** 承認の前のカードを出しているあいだだけ、期限の表示を描き直す（表示の更新だけ。通信はしない）。 */
  function syncCardTimer() {
    if (!(root.open && flow?.phase === 'card' && flow.quote && !flow.approved)) { stopCardTimer(); return; }
    if (cardTimer) return;
    cardTimer = setInterval(() => {
      if (!(root.open && flow?.phase === 'card' && flow.quote && !flow.approved)) { stopCardTimer(); return; }
      if (cardKey(quoteView(flow.quote, Date.now())) !== expiryKey) paintFlow({ focus: false });
    }, CARD_TICK_MS);
  }

  /** 費用の承認の流れを捨てて、提案に戻る（見積もりは捨てる。何も送らない）。 */
  function leaveFlow() {
    if (flow?.phase === 'quoting' || flow?.phase === 'running') requests.invalidate(); // 進行中の応答は捨てる
    abort?.abort();
    stopTimer();
    stopCardTimer();
    // 結果を受け取れていない承認済みの実行は、閉じたときと同じ扱いで残す（同じ指示で開き直すと「結果を受け取り直す」が出る）。自動では何も送らない。
    held = flow?.phase === 'failed' && flow.failure?.run?.kind === 'approve' && flow.quote && flow.key ? flow : null;
    flow = null;
    show();
  }

  /** 停止（上限・回数）を覚える。同じ plan のあいだは入口を出さない。 */
  function noteStop(failure) {
    if (failure.stop) stopped = { plan, line: failure.stopLine };
  }

  /** 利用者が「費用を確かめる」「見積もり直す」を押したとき: 見積もりだけを取る（実行しない・自動では進めない）。 */
  async function askQuote(providerId, label) {
    if (flow?.phase === 'quoting' || flow?.phase === 'running' || phase === 'running' || !plan || !view || !target || typeof api.genQuote !== 'function' || isBusy()) return;
    if (!view.asks.some((a) => a.providerId === providerId) || (stopped !== null && stopped.plan === plan)) return;
    const { prompt, source } = target;
    held = null; // 新しい見積もりを取るなら、前の承認は手放す（覚えていた未受信の承認も）
    clearPending(storage);
    flow = { prompt, providerId, label: label ?? providerId, quote: null, key: null, phase: 'quoting', failure: null, source, approved: false };
    const id = requests.begin();
    abort?.abort();
    abort = new AbortController();
    paintFlow();
    try {
      const quote = readQuote(await api.genQuote({ prompt, providerId }, abort.signal), providerId);
      if (!requests.isLatest(id)) return;
      if (!quote) throw new ApiError('invalid_response', '応答の形が想定と違うため、承認のカードを出せません。');
      flow = { ...flow, quote, phase: 'card' };
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return;
      if (!(error instanceof ApiError)) console.error(error);
      const failure = paidFailureView(error instanceof ApiError ? error.code : 'unknown', error instanceof ApiError ? error.message : '', { step: 'quote' });
      noteStop(failure);
      flow = { ...flow, quote: null, phase: 'failed', failure };
      paintFlow();
      focusStatus();
      return;
    }
    paintFlow();
  }

  /** 利用者が承認のボタンを押したとき: 冪等キーをこの時点で作り、承認つきの要求を 1 回送る（二重タップ・再送でも同じキー）。 */
  async function approve() {
    const ready = flow && flow.quote && (flow.phase === 'card' || (flow.phase === 'failed' && flow.failure?.run?.kind === 'approve'));
    if (!ready || isBusy() || typeof api.genPaidJob !== 'function' || typeof api.genPreview !== 'function') return;
    const current = flow;
    current.phase = 'running'; // await の前に切り替える（押し直しは、ここで止まる）
    current.approved = true; // 以後、カードに承認時の残額・回数・期限は出さない（古い値を今の値のように見せない）
    if (!current.key) current.key = newKey();
    pendingSaved = savePending(storage, current); // 送る直前に覚える。応答を受け取る前に再読み込みされても、同じ指示で開けば同じ承認・同じキーで受け取り直せる
    const id = requests.begin();
    abort?.abort();
    abort = new AbortController();
    paintFlow();
    let fromJob = false;
    let cost = null;
    try {
      const raw = await api.genPaidJob(paidJobRequest({ prompt: current.prompt, providerId: current.providerId, idempotencyKey: current.key, quote: current.quote }), abort.signal);
      if (!requests.isLatest(id)) return;
      cost = readJobCost(raw);
      const job = readJob(raw);
      if (!job) throw new ApiError('invalid_response', '応答の形が想定と違います。');
      if (job.status === 'running') throw new ApiError('running', RUNNING_TEXT);
      if (job.status === 'failed') { fromJob = true; throw new ApiError(job.error.code, job.error.message); }
      const checked = validatePreview(await api.genPreview(job.assetId, abort.signal));
      if (!requests.isLatest(id)) return;
      if (!checked.ok) throw new ApiError('invalid_preview', `形のデータが想定と違うため、表示しません。（${checked.reason}）`);
      if (checked.preview.id !== job.assetId || checked.preview.mock !== true) throw new ApiError('invalid_preview', '形のデータが想定と違うため、表示しません。（模擬の形ではありません）');
      shown = { prompt: current.prompt, providerId: current.providerId, source: current.source, method: current.label, note: job.note, preview: checked.preview, job: { ...job, cost }, opener: openedBy };
      flow = null; // 承認は 1 回だけ有効。使い終わった見積もり・キーは持たない
      clearPending(storage);
      root.close();
      showResult(shown);
      return;
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return;
      if (!(error instanceof ApiError)) console.error(error);
      const code = error instanceof ApiError ? error.code : 'unknown';
      const failure = paidFailureView(code, error instanceof ApiError ? error.message : '', { fromJob, cost, step: 'job', limitUsd: current.quote?.maxUsd ?? null });
      // 同じ承認でやり直せる失敗だけ、見積もりと冪等キーを引き継ぐ。それ以外は捨てる（次は新しい見積もり・新しいキー）。
      if (failure.run?.kind !== 'approve') { current.key = null; current.quote = null; clearPending(storage); } // 決着した（同じ承認では受け取れない）: 覚えていた承認も消す
      noteStop(failure);
      flow = { ...current, phase: 'failed', failure };
      paintFlow();
      if (failure.stop) focusStatus();
      return;
    }
  }

  /** #gen-run: 費用の承認の流れの中では、承認 / 見積もり直し / 結果の受け取り直しだけ。 */
  function flowRun() {
    if (flow.phase === 'card') {
      if (quoteExpired(flow.quote.expiresAt)) { // 表示が遅れていたとき（描き直しの間隔のあいだ）: 承認は送らず、表示を直す。押したあとの操作は表示と食い違わせない
        if (expiredShown) askQuote(flow.providerId, flow.label); else paintFlow({ focus: false });
        return;
      }
      approve();
      return;
    }
    if (flow.phase !== 'failed' || !flow.failure?.run) return;
    if (flow.failure.run.kind === 'approve') approve(); else askQuote(flow.providerId, flow.label);
  }

  function stopTimer() {
    clearInterval(timer);
    timer = 0;
  }

  async function load() {
    const id = requests.begin();
    abort?.abort();
    abort = new AbortController();
    plan = null;
    view = null;
    paint({ state: 'loading' });
    try {
      const next = readPlan(await api.genPlan({ prompt: target.prompt, hasImage: target.hasImage }, abort.signal));
      if (!requests.isLatest(id)) return;
      if (!next) throw new ApiError('invalid_response', '応答の形が想定と違います。');
      plan = next;
      view = planView(next);
      show();
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return;
      const failure = failureView(error);
      paint({ state: failure.state, notice: failure });
    }
  }

  /** 模擬の形を作って表示する。送るのは費用がかからず形を返す方式（canRun）だけ。 */
  async function run() {
    if (phase === 'running' || !plan || !view || !target) return;
    const { decision } = plan.route;
    if (!canRun(decision) || isBusy() || typeof api.genJob !== 'function' || typeof api.genPreview !== 'function') return;
    const { prompt } = target;
    if (shown?.prompt === prompt && shown?.providerId === decision.providerId) { // 同じキーなので、作り直さずに表示する
      shown.opener = openedBy; // 今回開いた要素へ戻す
      root.close();
      showResult(shown);
      return;
    }
    if (attempt?.prompt !== prompt || attempt?.providerId !== decision.providerId) attempt = { prompt, providerId: decision.providerId, key: newKey() };
    else if (!attempt.key) attempt.key = newKey();
    const id = requests.begin();
    abort?.abort();
    abort = new AbortController();
    phase = 'running';
    lastFailure = null;
    idleNote = false;
    startedAt = Date.now();
    stopTimer();
    timer = setInterval(() => {
      if (phase !== 'running') return;
      const seconds = elapsed();
      $('gen-run').textContent = runLabel({ running: true, seconds });
      if (seconds >= CANCEL_AFTER_SECONDS && $('gen-cancel').hidden) show();
    }, 1000);
    show();
    let fromJob = false; // 失敗した job 由来の code か（HTTP エラー由来と、知らない code の扱いが違う）
    try {
      const job = readJob(await api.genJob(jobRequest({ prompt, providerId: decision.providerId, idempotencyKey: attempt.key }), abort.signal));
      if (!requests.isLatest(id)) return;
      if (!job) throw new ApiError('invalid_response', '応答の形が想定と違います。');
      if (job.status === 'running') throw new ApiError('running', RUNNING_TEXT); // 同じキーの依頼がまだ処理中: 同じキーで待つ
      if (job.status === 'failed') { fromJob = true; throw new ApiError(job.error.code, job.error.message); }
      const checked = validatePreview(await api.genPreview(job.assetId, abort.signal));
      if (!requests.isLatest(id)) return;
      // 渡す前に形を確かめる。おかしければ描かず、失敗として表示する。
      if (!checked.ok) throw new ApiError('invalid_preview', `形のデータが想定と違うため、表示しません。（${checked.reason}）`);
      if (checked.preview.id !== job.assetId || checked.preview.mock !== true) throw new ApiError('invalid_preview', '形のデータが想定と違うため、表示しません。（模擬の形ではありません）');
      stopTimer();
      phase = 'idle';
      clearPending(storage);
      held = null; // 無料の生成に成功したら、退避していた古い承認は残さない（同じ指示で開き直しても「結果を受け取り直す」を出さない）
      // 表示するメッシュの版が、生成の応答の版と同じと確かめられなければ、表示は「古い」扱い（書き出しは止まる。パネルの「もう一度確かめる」で読み直す）
      const verified = checked.preview.token !== null && checked.preview.token === job.token;
      shown = { prompt, providerId: decision.providerId, source: target.source, method: view.method, note: job.note, preview: checked.preview, job, opener: openedBy, ...(verified ? {} : { previewStale: true }) };
      root.close();
      showResult(shown);
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return;
      if (!(error instanceof ApiError)) console.error(error);
      const code = error instanceof ApiError ? error.code : 'unknown';
      stopTimer();
      phase = 'idle';
      const origin = { fromJob };
      attempt.key = keyAfterFailure(code, attempt.key, origin);
      lastFailure = runFailureView(code, error instanceof ApiError ? error.message : '', origin);
      settled = lastFailure.state === 'failed' ? { prompt, providerId: decision.providerId, failure: lastFailure } : null;
      show();
    }
  }

  /**
   * 一覧から資産を開き直す（結果の表示へ入る。そのあと main.js が「大きさ・加工」を開き、再検査と確定の既存の流れに乗せる）。
   * 書き込みはしない（表示用の GET だけ）。id は UUID の形だけ通す。返すのは { ok } か { ok: false, message }。
   * isCurrent: 呼び出し元がまだ最新の操作か。各 await の後と結果を出す直前に確かめ、古ければ何も出さずに取り消し扱い（message が空）で戻る。
   */
  async function openAsset(assetId, { work = null, isCurrent = () => true } = {}) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(assetId)) || typeof api.genPreview !== 'function' || typeof api.genAsset !== 'function') return { ok: false, message: '開けません' };
    if (isBusy()) return { ok: false, message: BUSY_AI_TEXT };
    const id = requests.begin();
    openingId = id;
    abort?.abort();
    abort = new AbortController();
    try {
      // 行を押す = 利用者の明示的な操作。サーバーが覚えている前回の組み立ての失敗（一時的な障害など）をやり直させてから preview を読む。
      // 表示用の GET だけ（確定の POST は「大きさ・加工」の側）。
      const read = await api.genAsset(assetId, abort.signal, { recheck: true });
      if (!requests.isLatest(id) || !isCurrent()) return { ok: false, message: '' };
      if (read?.asset?.id !== assetId) return { ok: false, message: '形のデータが想定と違うため、開けません。' };
      const checked = validatePreview(await api.genPreview(assetId, abort.signal));
      if (!requests.isLatest(id) || !isCurrent()) return { ok: false, message: '' };
      if (!checked.ok || checked.preview.id !== assetId || checked.preview.mock !== true) return { ok: false, message: '形のデータが想定と違うため、開けません。' };
      shown = { prompt: '', providerId: null, source: null, method: '生成したメッシュ', note: null, preview: checked.preview, job: null, opener: null, work };
      showResult(shown);
      return { ok: true };
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return { ok: false, message: '' };
      return { ok: false, message: error instanceof ApiError ? error.message : '開けませんでした。', fromServer: error instanceof ApiError && error.status > 0 };
    } finally { if (openingId === id) openingId = null; }
  }

  /** 一覧を閉じたとき: 進行中の開き直し（preview の取得）を捨てる。遅れて届いても結果の画面には入らない。 */
  function cancelOpen() {
    if (openingId === null || !requests.isLatest(openingId)) return; // 開き直しの最中だけ（生成の待ちには触れない）
    requests.invalidate();
    abort?.abort();
  }

  /** 待つのをやめる。サーバー側の処理は止まらない（同じキーで再試行すれば、結果をそのまま返す）。 */
  function giveUp() {
    if (phase !== 'running') return;
    requests.invalidate();
    abort?.abort();
    stopTimer();
    phase = 'idle';
    idleNote = true;
    show();
  }

  function open(source) {
    if (isDevice() || typeof api.genPlan !== 'function') return;
    requests.invalidate(); // 前の指示への応答は捨てる
    abort?.abort();
    stopTimer();
    phase = 'idle';
    lastFailure = null;
    idleNote = false;
    $('gen-methods').open = false;
    if (source?.from === 'result') { // プレビューの「詳細」
      if (!shown) return;
      target = { prompt: shown.prompt, source: shown.source, hasImage: false };
      fromNote = false;
      paint({ state: 'result', view: { method: shown.method, mock: true, desc: '', reasons: [], cost: null, offers: [], methods: [], foot: null, next: null, degraded: null }, detail: resultDetail({ method: shown.method, note: shown.note, preview: shown.preview, job: shown.job, sizing: shown.sizing ?? null, stale: shown.previewStale === true }), action: { kind: 'back', label: '設計に戻る' } });
      if (!root.open) root.showModal();
      $('gen-title').focus({ preventScroll: true });
      return;
    }
    openedBy = source?.from === 'note' ? 'note' : 'menu';
    target = pickTarget(source);
    // 承認済みで結果を受け取れていない実行（同じ承認・同じ冪等キーで受け取り直せる）だけ、同じ指示で開き直したときに残す。それ以外は捨てる。
    if (!flow) flow = held;
    held = null;
    if (flow && target && flow.failure?.run?.kind === 'approve' && target.prompt !== flow.prompt) clearPending(storage); // 別の指示で開いた: 承認は流用せず、覚えも消す
    if (flow && !(flow.phase === 'failed' && flow.failure?.run?.kind === 'approve' && flow.quote && target?.prompt === flow.prompt)) flow = null;
    // 再読み込み・戻る→進むのあと: 覚えていた未受信の承認が、同じ指示のものなら「結果を受け取り直す」の状態に戻す。別の指示では使わず、消す（元の指示のカードを別の指示の画面に出さない。メモリ上の承認と同じ扱い）。
    if (!flow && target) {
      const saved = loadPending(storage);
      if (saved && saved.prompt === target.prompt) flow = { prompt: saved.prompt, providerId: saved.providerId, label: saved.quote.label, quote: saved.quote, key: saved.key, phase: 'failed', failure: unreceivedView(), source: target.source, approved: true };
      else if (saved) clearPending(storage);
    }
    plan = null;
    view = null;
    stopped = null;
    stopCardTimer();
    fromNote = source?.from === 'note';
    if (target) {
      paint({ state: 'loading' });
    } else {
      paint({ state: 'empty', notice: { badge: null, text: '作りたいものを入力欄に書いてから開いてください。', action: { kind: 'input', label: '入力欄へ' } } });
    }
    if (!root.open) root.showModal();
    $('gen-title').focus({ preventScroll: true });
    if (target) load();
  }

  $('close-gen').addEventListener('click', () => root.close());
  root.addEventListener('close', () => {
    requests.invalidate(); abort?.abort(); stopTimer(); stopCardTimer(); phase = 'idle';
    if (flow?.phase === 'quoting') flow = null; // 見積もりの取得は捨てる（何も記録されていない）
    else if (flow?.phase === 'running') flow = { ...flow, phase: 'failed', failure: unreceivedView() }; // 承認済みの実行は、同じ承認・同じキーで受け取り直せるよう残す（結果は未受信。失敗とは言わない）
  });
  $('gen-run').addEventListener('click', () => { if ($('gen-run').getAttribute('aria-disabled') !== 'true') { if (flow) flowRun(); else run(); } });
  $('gen-offer-list').addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('.gen-ask') : null;
    if (!button) return;
    const ask = view?.asks.find((a) => a.providerId === button.dataset.provider);
    if (ask) askQuote(ask.providerId, ask.label);
  });
  $('gen-cancel').addEventListener('click', giveUp);
  $('gen-alt').addEventListener('click', () => {
    if (action?.kind === 'retry') { load(); return; }
    if (action?.kind === 'close') { root.close(); return; }
    if (action?.kind === 'flow-back') { leaveFlow(); return; }
    if (action?.kind === 'back') { root.close(); back(); return; }
    if (action?.kind !== 'input' && action?.kind !== 'focus') return;
    // 文脈リンクから開いたときは、その指示がすでに「変更なし」になっているので入力欄には入れず、フォーカスだけ移す。
    const text = action.kind === 'input' && !fromNote ? target?.prompt ?? '' : '';
    root.close();
    toInput(text);
  });
  $('gen-detail').addEventListener('click', () => open({ from: 'result' }));

  return {
    open,
    openAsset,
    cancelOpen,
    /** AI の返答待ちが変わったとき（開いている間だけ描き直す）。 */
    refresh() {
      if (root.open && phase === 'idle' && root.dataset.state !== 'result' && isBusy() !== lastBusy) show();
    },
    /** テスト・診断用（保存はしない）。 */
    snapshot: () => ({ phase, hasResult: shown !== null, openedBy }),
  };
}
