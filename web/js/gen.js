// 生成方式の提案（Issue #19 PR-A）。「この指示をどの方式で作るか」を、費用も外部送信も無しで確かめるだけの画面。
//  - 読むのは GET /api/gen/providers と POST /api/gen/plan だけ。生成（/api/gen/jobs）は呼ばず、承認（approval）も方式の指定（preference）も送らない。
//  - 設計（state.spec）・下書き・版・書き出し・ビューアには触れない。
//  - 上半分は画面から切り離した純粋な関数（test/gen-view.test.js で確かめる）。下半分がシートの描画。
//  - サーバー由来の文字列（label・reasons・message など）は、すべて textContent で入れる。
import { ApiError } from './api-error.js';
import { classifyIntent } from '../../shared/gen/intent.js';
import { TIERS } from '../../shared/gen/providers.js';

export const GEN_STATIC_NOTE = '生成方式の提案と自由造形の模擬は、サーバー版だけの機能です。';
const NOT_FOUND_TEXT = 'このサーバーでは生成方式の提案を使えません。';
const OFFLINE_TEXT = 'サーバーに接続できないため、方式を確かめられません。';
const DESC = {
  precision: '寸法を数値どおりに作る、いつもの作り方です。',
  mock: '決まった形を返す模擬の方式です。指示の内容は形に反映されません。',
  creative: '自由な形を作ります。大きさ（mm）は決まっていません。',
};
const NEXT_TEXT = 'いまは精密設計で作れます。寸法や形を言葉で指定してください（例: 直径120mmの鉢）。';
const usd = (value) => `$${value.toFixed(2)}`;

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
      estimate: typeof offer.estimatedUsd === 'number' ? `見積もり ${usd(offer.estimatedUsd)}` : '見積もり不明',
      note: offer.blocked ? `利用不可: ${offer.blocked.message}` : '毎回の承認が必要なため、この画面からは使えません。',
    })),
    methods: plan.providers.map((p) => ({
      label: p.label,
      status: p.paid ? '有料・この画面からは使えません' : !p.available ? `利用不可: ${p.unavailableReason ?? '設定されていません。'}` : p.mock ? '使える・模擬' : '使える',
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

// ---------------------------------------------------------------- シートの描画

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : value);
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== ''));
  return node;
}

/**
 * @param {object} deps
 * @param {{genPlan?: Function}} deps.api
 * @param {() => boolean} deps.isDevice サーバーの無い版（端末内モック）か
 * @param {(text: string) => void} deps.toInput 入力欄へ戻る（text があり入力欄が空のときだけ指示を入れ、フォーカスする。送らない）
 */
export function createGenSheet({ api, isDevice, toInput }) {
  const root = $('gen');
  const requests = latestOnly(); // 閉じた後・指示が変わった後に届いた古い応答を捨てる
  let abort = null;
  let target = null;
  let action = null;
  let fromNote = false; // 文脈リンクから開いた（その指示はすでに入力欄に送られて「変更なし」になっている）

  function setAction(next) {
    action = next;
    const button = $('gen-alt');
    button.hidden = !next;
    button.textContent = next?.label ?? '';
  }

  function paint({ state, view = null, notice = null }) {
    root.dataset.state = state;
    const t = target;
    $('gen-target').hidden = !t;
    if (t) {
      const quoted = el('b', { title: t.prompt }, `「${t.prompt}」`);
      $('gen-target').replaceChildren(quoted, el('span', {}, t.source), t.hasImage ? el('span', {}, '参考画像は送りません') : '');
    }
    const decision = $('gen-decision');
    const loading = state === 'loading';
    if (loading) decision.setAttribute('aria-busy', 'true'); else decision.removeAttribute('aria-busy');
    decision.hidden = !(loading || view);
    $('gen-next').hidden = !view?.next;
    $('gen-next').textContent = view?.next ?? '';
    $('gen-degraded').hidden = !view?.degraded;
    $('gen-degraded').textContent = view?.degraded ?? '';
    $('gen-method').hidden = !view;
    $('gen-method-name').textContent = view?.method ?? '';
    $('gen-method-mock').hidden = !view?.mock;
    $('gen-desc').textContent = loading ? '方式を確かめています…' : view?.desc ?? '';
    $('gen-reasons-box').hidden = !view;
    $('gen-reasons').replaceChildren(...(view?.reasons ?? []).map((reason) => el('li', {}, reason)));
    $('gen-cost').hidden = !view?.cost;
    $('gen-cost').textContent = view?.cost ?? '';
    $('gen-offers').hidden = !view?.offers.length;
    $('gen-offer-list').replaceChildren(...(view?.offers ?? []).map((offer) => el('li', {},
      el('p', {}, el('b', {}, offer.label), el('span', { class: 'badge' }, '有料'), offer.sendsDataOut ? el('span', {}, '外部へ送信') : '', el('span', {}, offer.estimate)),
      el('p', { class: 'fine' }, offer.note))));
    $('gen-methods').hidden = !view;
    $('gen-method-list').replaceChildren(...(view?.methods ?? []).map((m) => el('li', {}, el('b', {}, m.label), el('span', {}, m.status))));
    const status = $('gen-status');
    status.hidden = !notice;
    status.setAttribute('role', /^(failed|offline|unavailable)/.test(state) ? 'alert' : 'status');
    status.replaceChildren(...(notice ? [notice.badge ? el('span', { class: notice.solid ? 'badge solid' : 'badge' }, notice.badge) : '', notice.text].filter(Boolean) : []));
    $('gen-foot').hidden = !view?.foot;
    $('gen-foot').textContent = view?.foot ?? '';
    setAction(notice?.action ?? view?.action ?? null);
  }

  async function load() {
    const id = requests.begin();
    abort?.abort();
    abort = new AbortController();
    paint({ state: 'loading' });
    try {
      const plan = readPlan(await api.genPlan({ prompt: target.prompt, hasImage: target.hasImage }, abort.signal));
      if (!requests.isLatest(id)) return;
      if (!plan) throw new ApiError('invalid_response', '応答の形が想定と違います。');
      const view = planView(plan);
      paint({ state: view.state, view });
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return;
      const failure = failureView(error);
      paint({ state: failure.state, notice: failure });
    }
  }

  function open(source) {
    if (isDevice() || typeof api.genPlan !== 'function') return;
    target = pickTarget(source);
    requests.invalidate(); // 前の指示への応答は捨てる
    abort?.abort();
    fromNote = source?.from === 'note';
    $('gen-methods').open = false;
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
  root.addEventListener('close', () => { requests.invalidate(); abort?.abort(); });
  $('gen-alt').addEventListener('click', () => {
    if (action?.kind === 'retry') { load(); return; }
    if (action?.kind !== 'input' && action?.kind !== 'focus') return;
    // 文脈リンクから開いたときは、その指示がすでに「変更なし」になっているので入力欄には入れず、フォーカスだけ移す。
    const text = action.kind === 'input' && !fromNote ? target?.prompt ?? '' : '';
    root.close();
    toInput(text);
  });

  return { open };
}
