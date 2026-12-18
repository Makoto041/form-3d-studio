// 方式（provider id）ごとの占有の状態機械。純粋なモジュールで、製品（jobs.js など）には結線していない。
// 目的: 時間切れ・取消のあとも、ランナーの終了が確認されるまで方式の占有を保ち、再並行実行を防ぐ（fail closed）。
// 設計と結線の論点は docs/phase7b-local-gen.md 8 章。
//
// 状態: free → running（1 件だけ）→ 正常終了・失敗で free
//       running → stopping（時間切れ・取消の要求。終了の確認まで占有を保つ）→ 終了の確認で free
//       stopping → stuck（確認が期限内に取れない。後続を拒否し続ける。自動では free に戻さない）
//       stuck → free は recover（証拠つきの明示の操作）だけ。
// 時計は注入する（now() はミリ秒）。タイマーは持たず、操作のたびに期限を評価する（遅延評価）。乱数なし・外部通信なし・永続化なし。
// 例外は投げない（設定の誤りで createOccupancy が投げる場合を除く）。結果は { ok, code?, state } で返す。

export const OCCUPANCY_STATES = Object.freeze(['free', 'running', 'stopping', 'stuck']);
export const OCCUPANCY_CODES = Object.freeze(['busy', 'stopping', 'stuck', 'unknown_job', 'not_stopping', 'not_stuck', 'bad_input', 'limit']);
export const EVIDENCE_KINDS = Object.freeze(['exit', 'settled', 'resource_released']);
export const OUTCOMES = Object.freeze(['succeeded', 'failed']);
export const SNAPSHOT_VERSION = 1;

export const DEFAULT_LIMITS = Object.freeze({
  stopConfirmMs: 30_000, // stopping になってから、終了の確認を待つ最大の時間
  historyMax: 50, // 方式ごとの履歴の輪の大きさ
  maxProviders: 64, // 記録する方式の数の上限
});

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TEXT_MAX = 200;
const WHO_MAX = 64;
const EVENTS = ['acquired', 'released', 'stop_requested', 'stopped', 'stuck', 'recovered', 'restored_stuck'];

const isInt = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const isText = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);
const plain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const onlyKeys = (o, allowed) => Object.keys(o).every((k) => allowed.includes(k));

export function createOccupancy({ now, limits = {} } = {}) {
  if (typeof now !== 'function') throw new Error('now（時計の関数）が必要です。');
  if (!plain(limits) || !onlyKeys(limits, Object.keys(DEFAULT_LIMITS))) throw new Error('limits に未知のキーがあります。');
  const cfg = { ...DEFAULT_LIMITS, ...limits };
  if (!isInt(cfg.stopConfirmMs, 1, 86_400_000) || !isInt(cfg.historyMax, 1, 1000) || !isInt(cfg.maxProviders, 1, 1000)) throw new Error('limits の値が範囲外です。');

  /** @type {Map<string, {state:string, jobId:string|null, since:number, stopDeadline:number|null, stuckReason:string|null, history:object[]}>} */
  const records = new Map();

  const reply = (ok, code, st) => Object.freeze({ ok, ...(ok ? {} : { code }), state: st });
  const view = (rec) => Object.freeze(rec
    ? { state: rec.state, jobId: rec.jobId, since: rec.since, stopDeadline: rec.stopDeadline, stuckReason: rec.stuckReason }
    : { state: 'free', jobId: null, since: null, stopDeadline: null, stuckReason: null });
  const read = () => { // 不正な時計は null（呼び出し側が bad_input にする）。
    let t;
    try { t = now(); } catch { return null; }
    return Number.isFinite(t) ? t : null;
  };
  const log = (rec, at, event, jobId, extra = {}) => {
    rec.history.push({ at, event, jobId, ...extra });
    while (rec.history.length > cfg.historyMax) rec.history.shift(); // 輪（古いものから捨てる）
  };
  // 期限の評価。stopping が期限を過ぎていれば stuck にする（時計が戻っても進めない）。
  const settle = (rec, at) => {
    if (rec.state === 'stopping' && at >= rec.stopDeadline) {
      rec.state = 'stuck'; rec.stuckReason = 'confirm_timeout'; rec.stopDeadline = null; rec.since = at;
      log(rec, at, 'stuck', rec.jobId, { reason: 'confirm_timeout' });
    }
  };
  const toFree = (rec, at) => { rec.state = 'free'; rec.jobId = null; rec.since = at; rec.stopDeadline = null; rec.stuckReason = null; };

  // 共通の前処理: 入力・時計の検査、記録の取得、期限の評価。拒否のときは { fail } を返す。
  const prepare = (providerId, jobId, { create = false } = {}) => {
    if (typeof providerId !== 'string' || !PROVIDER_ID.test(providerId)) return { fail: reply(false, 'bad_input', view(null)) };
    if (jobId !== undefined && (typeof jobId !== 'string' || !JOB_ID.test(jobId))) return { fail: reply(false, 'bad_input', view(records.get(providerId))) };
    const at = read();
    if (at === null) return { fail: reply(false, 'bad_input', view(records.get(providerId))) };
    let rec = records.get(providerId);
    if (!rec) {
      if (!create) return { at, rec: null };
      if (records.size >= cfg.maxProviders) return { fail: reply(false, 'limit', view(null)) };
      rec = { state: 'free', jobId: null, since: at, stopDeadline: null, stuckReason: null, history: [] };
      records.set(providerId, rec);
    }
    settle(rec, at);
    return { at, rec };
  };
  const mismatch = (rec, jobId) => !rec || rec.state === 'free' || rec.jobId !== jobId;

  const api = {
    /** 占有を取る。free のときだけ成功（running になる）。 */
    acquire(providerId, jobId) {
      if (typeof jobId !== 'string') return reply(false, 'bad_input', view(null));
      const p = prepare(providerId, jobId, { create: true });
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (rec.state === 'running') return reply(false, 'busy', view(rec));
      if (rec.state === 'stopping') return reply(false, 'stopping', view(rec));
      if (rec.state === 'stuck') return reply(false, 'stuck', view(rec));
      rec.state = 'running'; rec.jobId = jobId; rec.since = at;
      log(rec, at, 'acquired', jobId);
      return reply(true, null, view(rec));
    },

    /**
     * ランナーが決着した（正常終了・失敗）ときに返す。running なら free。
     * stopping 中の同じジョブの release は「Promise が決着した = 終了の確認」として free にする（late settle）。
     * stuck では解放しない（復旧は recover だけ）。
     */
    release(providerId, jobId, outcome) {
      if (typeof jobId !== 'string' || !OUTCOMES.includes(outcome)) return reply(false, 'bad_input', view(null));
      const p = prepare(providerId, jobId);
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (mismatch(rec, jobId)) return reply(false, 'unknown_job', view(rec));
      if (rec.state === 'stuck') return reply(false, 'stuck', view(rec));
      const wasStopping = rec.state === 'stopping';
      log(rec, at, wasStopping ? 'stopped' : 'released', jobId, wasStopping ? { evidence: 'settled', outcome } : { outcome });
      toFree(rec, at);
      return reply(true, null, view(rec));
    },

    /** 時間切れ・取消の要求。running → stopping（占有は保つ）。同じジョブへの再要求は冪等。 */
    markTimedOut(providerId, jobId, { reason = 'timeout' } = {}) {
      if (typeof jobId !== 'string' || (reason !== 'timeout' && reason !== 'cancel')) return reply(false, 'bad_input', view(null));
      const p = prepare(providerId, jobId);
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (mismatch(rec, jobId)) return reply(false, 'unknown_job', view(rec));
      if (rec.state === 'stuck') return reply(false, 'stuck', view(rec));
      if (rec.state === 'stopping') return reply(true, null, view(rec));
      rec.state = 'stopping'; rec.since = at; rec.stopDeadline = at + cfg.stopConfirmMs;
      log(rec, at, 'stop_requested', jobId, { reason });
      return reply(true, null, view(rec));
    },

    /** 終了の確認（子プロセスの exit・Promise の決着・資源の解放）。stopping → free。 */
    confirmStopped(providerId, jobId, evidence) {
      if (typeof jobId !== 'string' || !plain(evidence) || !onlyKeys(evidence, ['kind', 'detail']) || !EVIDENCE_KINDS.includes(evidence.kind)
        || (evidence.detail !== undefined && !isText(evidence.detail, TEXT_MAX))) return reply(false, 'bad_input', view(null));
      const p = prepare(providerId, jobId);
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (mismatch(rec, jobId)) return reply(false, 'unknown_job', view(rec));
      if (rec.state === 'running') return reply(false, 'not_stopping', view(rec));
      if (rec.state === 'stuck') return reply(false, 'stuck', view(rec));
      log(rec, at, 'stopped', jobId, { evidence: evidence.kind, ...(evidence.detail ? { detail: evidence.detail } : {}) });
      toFree(rec, at);
      return reply(true, null, view(rec));
    },

    /** stuck からの明示の復旧。誰が・いつ・何を根拠に、を履歴に残す。 */
    recover(providerId, info) {
      if (!plain(info) || !onlyKeys(info, ['confirmedBy', 'basis']) || !isText(info.confirmedBy, WHO_MAX) || !isText(info.basis, TEXT_MAX)) return reply(false, 'bad_input', view(null));
      const p = prepare(providerId);
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (!rec || rec.state !== 'stuck') return reply(false, 'not_stuck', view(rec));
      const jobId = rec.jobId;
      log(rec, at, 'recovered', jobId, { confirmedBy: info.confirmedBy, basis: info.basis });
      toFree(rec, at);
      return reply(true, null, view(rec));
    },

    /** 現在の状態（期限を評価する）。未知の方式は free（記録は増やさない）。 */
    state(providerId) {
      if (typeof providerId !== 'string' || !PROVIDER_ID.test(providerId)) return view(null);
      const at = read();
      const rec = records.get(providerId);
      if (rec && at !== null) settle(rec, at);
      return view(rec);
    },

    /** 履歴（輪。古い順のコピー）。 */
    history(providerId) {
      const rec = typeof providerId === 'string' ? records.get(providerId) : null;
      return rec ? rec.history.map((h) => ({ ...h })) : [];
    },

    /** 保存用の写し（JSON にできる普通のオブジェクト）。保存先は呼び出し側が決める。free で履歴の無い方式は含めない。 */
    snapshot() {
      const at = read();
      const providers = {};
      for (const [id, rec] of records) {
        if (at !== null) settle(rec, at);
        providers[id] = { state: rec.state, jobId: rec.jobId, since: rec.since, stopDeadline: rec.stopDeadline, stuckReason: rec.stuckReason, history: rec.history.map((h) => ({ ...h })) };
      }
      return { version: SNAPSHOT_VERSION, providers };
    },

    /**
     * 写しから復元する（再起動を想定）。全体を置き換える。検証に失敗したら何も変えない。
     * running / stopping だったものは、終了を確認できないので stuck として復元する（fail closed）。
     */
    restore(snap) {
      const at = read();
      if (at === null) return { ok: false, code: 'bad_input' };
      const next = parseSnapshot(snap, cfg);
      if (!next) return { ok: false, code: 'bad_input' };
      if (next.size > cfg.maxProviders) return { ok: false, code: 'limit' };
      for (const rec of next.values()) {
        if (rec.state === 'running' || rec.state === 'stopping') {
          const from = rec.state;
          rec.state = 'stuck'; rec.stuckReason = 'restart'; rec.stopDeadline = null; rec.since = at;
          log(rec, at, 'restored_stuck', rec.jobId, { from });
        }
      }
      records.clear();
      for (const [id, rec] of next) records.set(id, rec);
      return { ok: true };
    },

    /** 記録している方式の数（資源の確認用）。 */
    size() { return records.size; },
  };
  return Object.freeze(api);
}

// 写しの厳格な検査。未知のキー・型違い・範囲外・不整合があれば null。
function parseSnapshot(snap, cfg) {
  if (!plain(snap) || !onlyKeys(snap, ['version', 'providers']) || snap.version !== SNAPSHOT_VERSION || !plain(snap.providers)) return null;
  const out = new Map();
  for (const [id, r] of Object.entries(snap.providers)) {
    if (!PROVIDER_ID.test(id) || !plain(r) || !onlyKeys(r, ['state', 'jobId', 'since', 'stopDeadline', 'stuckReason', 'history'])) return null;
    if (!OCCUPANCY_STATES.includes(r.state) || !Number.isFinite(r.since)) return null;
    const held = r.state !== 'free';
    if (held !== (typeof r.jobId === 'string') || (typeof r.jobId === 'string' && !JOB_ID.test(r.jobId)) || (!held && r.jobId !== null)) return null;
    if (r.state === 'stopping' ? !Number.isFinite(r.stopDeadline) : r.stopDeadline !== null) return null;
    if (r.state === 'stuck' ? !['confirm_timeout', 'restart'].includes(r.stuckReason) : r.stuckReason !== null) return null;
    if (!Array.isArray(r.history) || r.history.length > cfg.historyMax) return null;
    const history = [];
    for (const h of r.history) {
      if (!plain(h) || !onlyKeys(h, ['at', 'event', 'jobId', 'reason', 'outcome', 'evidence', 'detail', 'confirmedBy', 'basis', 'from'])) return null;
      if (!Number.isFinite(h.at) || !EVENTS.includes(h.event) || !(h.jobId === null || (typeof h.jobId === 'string' && JOB_ID.test(h.jobId)))) return null;
      for (const k of ['reason', 'outcome', 'evidence', 'from']) if (h[k] !== undefined && !isText(h[k], 32)) return null;
      for (const k of ['detail', 'basis']) if (h[k] !== undefined && !isText(h[k], TEXT_MAX)) return null;
      if (h.confirmedBy !== undefined && !isText(h.confirmedBy, WHO_MAX)) return null;
      history.push({ ...h });
    }
    out.set(id, { state: r.state, jobId: r.jobId, since: r.since, stopDeadline: r.stopDeadline, stuckReason: r.stuckReason, history });
  }
  return out;
}
