// 承認済みで結果を受け取れていない有料（模擬）の実行を、このタブの sessionStorage に 1 件だけ覚える（再読み込み・戻る→進むのあとで「結果を受け取り直す」を出すため）。
//  - 入れるのは照合に要る最小限だけ: 指示の本文・方式・冪等キー・見積もりの id / 方式 / 上限額（と表示用の方式名）・書いた時刻。秘密・応答・形のデータは入れない。
//  - 読んだ内容は不信入力として検証する（形が違えば捨てる）。別の値を入れられても、サーバーが見積もり id・方式・指示・上限額を照合するので、承認していない金額・方式では実行されない。
//  - sessionStorage が使えない環境（取得そのものが例外になる Safari の設定など）でも画面を止めない。保存はできない（false）だけ。web/js/api.js の deviceStorage と同じ作法。
import { PROMPT_MAX } from '../../shared/spec.js';

export const PENDING_KEY = 'form.gen.pendingApproval';
export const NO_STORE_TEXT = 'この画面を閉じたり再読み込みしたりすると、結果を受け取れないことがあります。';

const QUOTE_ID = /^qt_[A-Za-z0-9_-]{43}$/;
const KEY = /^[A-Za-z0-9_-]{8,64}$/; // server/gen/jobs.js の冪等キーの規則
const TOP = ['v', 'prompt', 'providerId', 'key', 'quote', 'savedAt'];
const QUOTE = ['id', 'providerId', 'maxUsd', 'label'];
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** window.sessionStorage の取得そのものが例外になる環境でも、読み込みを止めない（読み書きのたびに同じ理由で失敗する保存領域を返す）。 */
export function pendingStorage(win = window) {
  try {
    return win.sessionStorage;
  } catch (cause) {
    const fail = () => { throw cause; };
    return { getItem: fail, setItem: fail, removeItem: fail };
  }
}

/** 保存する文字列（受け取り直しに要る項目だけ）。flow が承認済みの形でなければ null。 */
export function serializePending(flow, now = Date.now()) {
  const q = flow?.quote;
  if (!isObject(q) || typeof flow.key !== 'string') return null;
  const record = { v: 1, prompt: flow.prompt, providerId: flow.providerId, key: flow.key, quote: { id: q.id, providerId: q.providerId, maxUsd: q.maxUsd, label: q.label }, savedAt: now };
  return parsePending(JSON.stringify(record)) ? JSON.stringify(record) : null;
}

/**
 * 保存された文字列を確かめる。形・型・範囲が決まりどおりのときだけ、画面が使う形を返す。違えば null（捨てる）。
 * @returns {{prompt: string, providerId: string, key: string, quote: {id: string, providerId: string, maxUsd: number, label: string}, savedAt: number} | null}
 */
export function parsePending(raw) {
  if (typeof raw !== 'string' || raw.length > 20_000) return null;
  let value;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!isObject(value) || !exactKeys(value, TOP) || value.v !== 1) return null;
  const { prompt, providerId, key, quote, savedAt } = value;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt !== prompt.trim() || prompt.length > PROMPT_MAX) return null;
  if (typeof providerId !== 'string' || !providerId || providerId.length > 100) return null;
  if (typeof key !== 'string' || !KEY.test(key)) return null;
  if (!Number.isSafeInteger(savedAt) || savedAt < 0) return null;
  if (!isObject(quote) || !exactKeys(quote, QUOTE)) return null;
  if (typeof quote.id !== 'string' || !QUOTE_ID.test(quote.id) || quote.providerId !== providerId) return null;
  if (typeof quote.maxUsd !== 'number' || !Number.isFinite(quote.maxUsd) || quote.maxUsd <= 0 || quote.maxUsd > 1e6) return null;
  if (typeof quote.label !== 'string' || !quote.label.trim() || quote.label.length > 100) return null;
  return { prompt, providerId, key, quote: { id: quote.id, providerId: quote.providerId, maxUsd: quote.maxUsd, label: quote.label }, savedAt };
}

/** 書く。できたか（使えない環境・容量超過は false。画面は止めない）。 */
export function savePending(storage, flow, now = Date.now()) {
  try {
    const text = serializePending(flow, now);
    if (text === null) return false;
    storage.setItem(PENDING_KEY, text);
    return true;
  } catch { return false; }
}

/** 読む。無い・壊れている・読めないときは null（壊れたものは消す）。 */
export function loadPending(storage) {
  let raw;
  try { raw = storage.getItem(PENDING_KEY); } catch { return null; }
  if (raw === null || raw === undefined) return null;
  const record = parsePending(raw);
  if (!record) clearPending(storage);
  return record;
}

export function clearPending(storage) {
  try { storage.removeItem(PENDING_KEY); } catch { /* 使えない環境では、消すものも無い */ }
}
