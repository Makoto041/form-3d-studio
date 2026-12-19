// 方式（provider id）ごとの占有の状態機械。純粋なモジュールで、製品（jobs.js など）には結線していない。
// 目的: 時間切れ・取消のあとも、ランナーの終了が確認されるまで方式の占有を保ち、再並行実行を防ぐ（fail closed）。
// 設計と結線の論点は docs/phase7b-local-gen.md 8 章。
//
// 状態: free → running（1 件だけ）→ 正常終了・失敗の決着: settlesAfterExit を宣言した方式は free、宣言の無い方式（既定）は stopping（終了待ち）
//       running → stopping（時間切れ・取消の要求。終了の確認まで占有を保つ）→ 終了の確認で free
//       stopping → stuck（確認が期限内に取れない。後続を拒否し続ける。自動では free に戻さない）
//       stuck → free は recover（証拠つきの明示の操作）だけ。
// 時計は注入する（now() はミリ秒）。タイマーは持たず、操作のたびに期限を評価する（遅延評価）。乱数なし・外部通信なし・永続化なし。
// 例外は投げない（設定の誤りで createOccupancy が投げる場合を除く。入力の getter が投げた例外も bad_input にする）。
// 結果は { ok, code?, state }（acquire の成功には lease も付く）で返す。
//
// 設計の要点（独立レビューの指摘を受けた規則）:
// - 「Promise の決着 = ランナーの終了」とは限らない。中止の信号で Promise を先に拒否し、プロセスの終了が後から来る形
//   （server/tasks/pool.js の discard は reject してから kill し、close を待たない）では、決着の時点でランナーはまだ動いている。
//   そこで stopping 中の release では free にしない（状態は stopping のまま、拒否コード stopping を返す。期限は延ばさない。履歴に
//   settled_unconfirmed を残す）。free にするのは confirmStopped の証拠（exit / resource_released）だけ。
//   証拠 settled（Promise の決着）は、方式が acquire のときに settlesAfterExit: true を宣言した（= 決着が終了の後にしか来ない
//   と保証する同一プロセス内の呼び出しなどの）ときだけ受け付ける。既定は false（受け付けない）。
// - 取得ごとの lease（1 から増える番号）で、遅れて届いた release / markTimedOut / confirmStopped が、同じ jobId を使い直した
//   後のジョブに効かないようにする。
// - 拒否の応答は、呼び出したジョブが占有していないとき、占有中のジョブの ID を含めない（独立 QA の P3）。
// - requireRestore: true で作ると、restore が成功するまで acquire を拒否する（復元の失敗・呼び忘れで、stuck を知らずに受け付けない）。
// - running の取り残しは abandon（→ stuck）→ recover の 2 段で解く。どちらも人の操作で、証跡を残す。
// - restore は記録が空のときだけ（起動時に 1 回）。動いている記録や stuck を、空の写しで消せない。

export const OCCUPANCY_STATES = Object.freeze(['free', 'running', 'stopping', 'stuck']);
export const OCCUPANCY_CODES = Object.freeze(['busy', 'stopping', 'stuck', 'unknown_job', 'not_stopping', 'not_stuck', 'not_held', 'not_empty', 'not_restored', 'started', 'bad_input', 'limit']);
// not_started: ランナーを起動する前に失敗した（予約の拒否・DB の失敗など）という呼び出し側の申告。起動していないので終了を待つものが無い。
export const EVIDENCE_KINDS = Object.freeze(['exit', 'settled', 'resource_released', 'not_started']);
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
const EVENTS = ['acquired', 'released', 'stop_requested', 'settled_unconfirmed', 'stopped', 'stuck', 'recovered', 'restored_stuck', 'abandoned'];

const isInt = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const isText = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);
const plain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const onlyKeys = (o, allowed) => Object.keys(o).every((k) => allowed.includes(k));
// 入力のオブジェクトの写しを取る（各キーを 1 回だけ読む。検査と使用の間に getter で値を変えられない）。普通のオブジェクトで未知のキーが無ければ写し、違えば null。
const take = (o, keys) => {
  if (!plain(o) || !onlyKeys(o, keys)) return null;
  const out = {};
  for (const k of keys) out[k] = o[k];
  return out;
};
const isLease = (n) => Number.isSafeInteger(n) && n >= 1;

export function createOccupancy({ now, limits = {}, requireRestore = false } = {}) {
  if (typeof now !== 'function') throw new Error('now（時計の関数）が必要です。');
  if (typeof requireRestore !== 'boolean') throw new Error('requireRestore は真偽値です。');
  if (!plain(limits) || !onlyKeys(limits, Object.keys(DEFAULT_LIMITS))) throw new Error('limits に未知のキーがあります。');
  const cfg = { ...DEFAULT_LIMITS, ...limits };
  if (!isInt(cfg.stopConfirmMs, 1, 86_400_000) || !isInt(cfg.historyMax, 1, 1000) || !isInt(cfg.maxProviders, 1, 1000)) throw new Error('limits の値が範囲外です。');

  /** @type {Map<string, {state:string, jobId:string|null, lease:number|null, settlesAfterExit:boolean, since:number, stopDeadline:number|null, stuckReason:string|null, history:object[]}>} */
  const records = new Map();
  let nextLease = 1;
  // requireRestore: true のとき、restore が成功するまで acquire を拒否する（not_restored）。復元を呼び忘れた・失敗を無視した起動で、
  // 前回の stuck を知らないまま受け付けないため（fail closed）。記録が無い初回の起動は、空の写しを restore して始める。
  let restored = !requireRestore;

  const reply = (ok, code, st, extra = {}) => Object.freeze({ ok, ...(ok ? {} : { code }), state: st, ...extra });
  const view = (rec) => Object.freeze(rec
    ? { state: rec.state, jobId: rec.jobId, since: rec.since, stopDeadline: rec.stopDeadline, stuckReason: rec.stuckReason }
    : { state: 'free', jobId: null, since: null, stopDeadline: null, stuckReason: null });
  // 拒否の応答に添える状態。呼び出したジョブが占有していないときは、占有中のジョブの ID を伏せる（別のジョブの ID を、拒否された側に渡さない）。
  // 占有中のジョブを知る必要がある操作者は state() を使う。
  const seen = (rec, jobId) => (rec && rec.jobId !== null && rec.jobId !== jobId ? Object.freeze({ ...view(rec), jobId: null }) : view(rec));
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
  const toFree = (rec, at) => { rec.state = 'free'; rec.jobId = null; rec.lease = null; rec.settlesAfterExit = false; rec.started = false; rec.since = at; rec.stopDeadline = null; rec.stuckReason = null; };

  // 共通の前処理: 入力・時計の検査、記録の取得、期限の評価。拒否のときは { fail } を返す。
  const prepare = (providerId, jobId, opts = {}) => {
    const { create = false, lease } = opts;
    if (typeof providerId !== 'string' || !PROVIDER_ID.test(providerId)) return { fail: reply(false, 'bad_input', view(null)) };
    if (jobId !== undefined && (typeof jobId !== 'string' || !JOB_ID.test(jobId))) return { fail: reply(false, 'bad_input', seen(records.get(providerId), jobId)) };
    if ('lease' in opts && !isLease(lease)) return { fail: reply(false, 'bad_input', seen(records.get(providerId), jobId)) };
    const at = read();
    if (at === null) return { fail: reply(false, 'bad_input', seen(records.get(providerId), jobId)) };
    let rec = records.get(providerId);
    if (!rec) {
      if (!create) return { at, rec: null };
      if (records.size >= cfg.maxProviders) return { fail: reply(false, 'limit', view(null)) };
      rec = { state: 'free', jobId: null, lease: null, settlesAfterExit: false, started: false, since: at, stopDeadline: null, stuckReason: null, history: [] };
      records.set(providerId, rec);
    }
    settle(rec, at);
    return { at, rec };
  };
  // そのジョブ（と lease）が占有しているものでなければ不一致。復元した stuck は lease を持たない（null）ので jobId だけで照合する（どの操作も stuck で拒否される）。
  const mismatch = (rec, jobId, lease) => !rec || rec.state === 'free' || rec.jobId !== jobId || (rec.lease !== null && rec.lease !== lease);

  const api = {
    /**
     * 占有を取る。free のときだけ成功（running になる）。成功には lease（取得ごとの番号）が付く。以後の操作に渡す。
     * opts.settlesAfterExit: true は「この方式では Promise の決着はランナーの終了より後にしか来ない」の宣言（既定 false）。
     */
    acquire(providerId, jobId, opts) {
      if (typeof jobId !== 'string') return reply(false, 'bad_input', view(null));
      const o = opts === undefined ? {} : take(opts, ['settlesAfterExit']);
      if (!o || (o.settlesAfterExit !== undefined && typeof o.settlesAfterExit !== 'boolean')) return reply(false, 'bad_input', view(null));
      if (!restored) return reply(false, 'not_restored', view(null));
      const p = prepare(providerId, jobId, { create: true });
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (rec.state === 'running') return reply(false, 'busy', seen(rec, jobId));
      if (rec.state === 'stopping') return reply(false, 'stopping', seen(rec, jobId));
      if (rec.state === 'stuck') return reply(false, 'stuck', seen(rec, jobId));
      rec.state = 'running'; rec.jobId = jobId; rec.lease = nextLease; nextLease += 1; rec.since = at;
      rec.settlesAfterExit = o.settlesAfterExit === true;
      rec.started = false;
      log(rec, at, 'acquired', jobId);
      return reply(true, null, view(rec), { lease: rec.lease });
    },


    /**
     * ランナーの Promise が決着した（正常終了・失敗）ときに返す。**free にするのは、方式が settlesAfterExit を宣言しているときだけ**
     * （running でも stopping でも「決着 = 終了の確認」として扱う）。宣言が無ければ、running でも free にせず stopping（決着済み・終了待ち）へ
     * 移し、拒否コード stopping を返す（ok: false は「まだ解放していない」で、呼び出しの誤りではない。履歴に settled_unconfirmed と outcome を
     * 残す。すでに stopping なら状態・期限はそのまま）。free にするのは confirmStopped（exit / resource_released）だけ。確認が期限内に
     * 来なければ stuck。markTimedOut と release のどちらが先に届いても、終了の確認の前に次の取得は通らない。
     * stuck では解放しない（復旧は recover だけ）。
     */
    release(providerId, jobId, lease, outcome) {
      if (typeof jobId !== 'string' || !OUTCOMES.includes(outcome)) return reply(false, 'bad_input', view(null));
      const p = prepare(providerId, jobId, { lease });
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (mismatch(rec, jobId, lease)) return reply(false, 'unknown_job', seen(rec, jobId));
      if (rec.state === 'stuck') return reply(false, 'stuck', view(rec));
      if (!rec.settlesAfterExit) {
        // 宣言の無い方式では、決着は終了の証拠にならない（running でも）。失敗・異常終了の検知・時間切れより先に届いた決着でも、
        // ランナーはまだ動いているかもしれない（pool.js の discard は拒否 → kill の順）。占有を保ったまま終了の確認を待つ。
        if (rec.state === 'running') { rec.state = 'stopping'; rec.since = at; rec.stopDeadline = at + cfg.stopConfirmMs; }
        log(rec, at, 'settled_unconfirmed', jobId, { outcome });
        return reply(false, 'stopping', view(rec));
      }
      const wasStopping = rec.state === 'stopping';
      log(rec, at, wasStopping ? 'stopped' : 'released', jobId, wasStopping ? { evidence: 'settled', outcome } : { outcome });
      toFree(rec, at);
      return reply(true, null, view(rec));
    },

    /** 時間切れ・取消の要求。running → stopping（占有は保つ）。同じジョブへの再要求は冪等。 */
    markTimedOut(providerId, jobId, lease, opts) {
      const o = opts === undefined ? {} : take(opts, ['reason']);
      const reason = o && o.reason === undefined ? 'timeout' : o?.reason;
      if (typeof jobId !== 'string' || !o || (reason !== 'timeout' && reason !== 'cancel')) return reply(false, 'bad_input', view(null));
      const p = prepare(providerId, jobId, { lease });
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (mismatch(rec, jobId, lease)) return reply(false, 'unknown_job', seen(rec, jobId));
      if (rec.state === 'stuck') return reply(false, 'stuck', view(rec));
      if (rec.state === 'stopping') return reply(true, null, view(rec));
      rec.state = 'stopping'; rec.since = at; rec.stopDeadline = at + cfg.stopConfirmMs;
      log(rec, at, 'stop_requested', jobId, { reason });
      return reply(true, null, view(rec));
    },

    /**
     * 終了の確認（子プロセスの exit・資源の解放。Promise の決着 settled は settlesAfterExit を宣言した方式だけ）。stopping → free。
     * running 中の exit / resource_released も free にする（終了が決着より先に届いた場合。後から届く release は unknown_job になる）。
     * 宣言の無い方式に settled を渡すと bad_input（状態は変えない）。
     */
    confirmStopped(providerId, jobId, lease, evidence) {
      const e = take(evidence, ['kind', 'detail']);
      if (typeof jobId !== 'string' || !e || !EVIDENCE_KINDS.includes(e.kind) || (e.detail !== undefined && !isText(e.detail, TEXT_MAX))) return reply(false, 'bad_input', view(null));
      const p = prepare(providerId, jobId, { lease });
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (mismatch(rec, jobId, lease)) return reply(false, 'unknown_job', seen(rec, jobId));
      if (rec.state === 'stuck') return reply(false, 'stuck', view(rec));
      if (e.kind === 'settled' && !rec.settlesAfterExit) return reply(false, 'bad_input', view(rec));
      // 起動を記録した（markStarted）あとは、not_started の申告を受け付けない（起動後の失敗を「起動していない」として解放しない）。
      if (e.kind === 'not_started' && rec.started) return reply(false, 'started', view(rec));
      // running 中でも、exit / resource_released は受け付ける（終了が決着より先に届く順序。終了したものを占有し続けない）。
      // settled は決着の届け先（release）で扱うので、running 中の確認としては受け付けない。
      if (rec.state === 'running' && e.kind === 'settled') return reply(false, 'not_stopping', view(rec));
      log(rec, at, 'stopped', jobId, { evidence: e.kind, ...(e.detail ? { detail: e.detail } : {}) });
      toFree(rec, at);
      return reply(true, null, view(rec));
    },

    /**
     * ランナー（子プロセスなど）へ件を渡した、という記録。これ以後、そのジョブの confirmStopped(not_started) は拒否する（started）。
     * 呼び出し側は、件を子へ送る直前（プールの dispatch の知らせ）に呼ぶ。呼ばなければ従来どおり（not_started の申告は呼び出し側の責任）。
     * running・stopping のどちらでも記録できる（時間切れのあとに dispatch の知らせが届く順序）。冪等。
     */
    markStarted(providerId, jobId, lease) {
      if (typeof jobId !== 'string') return reply(false, 'bad_input', view(null));
      const p = prepare(providerId, jobId, { lease });
      if (p.fail) return p.fail;
      const { rec } = p;
      if (mismatch(rec, jobId, lease)) return reply(false, 'unknown_job', seen(rec, jobId));
      if (rec.state === 'stuck') return reply(false, 'stuck', view(rec));
      rec.started = true;
      return reply(true, null, view(rec));
    },

    /** stuck からの明示の復旧。誰が・いつ・何を根拠に、を履歴に残す。 */
    recover(providerId, rawInfo) {
      const info = take(rawInfo, ['confirmedBy', 'basis']);
      if (!info || !isText(info.confirmedBy, WHO_MAX) || !isText(info.basis, TEXT_MAX)) return reply(false, 'bad_input', view(null));
      const p = prepare(providerId);
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (!rec || rec.state !== 'stuck') return reply(false, 'not_stuck', view(rec));
      const jobId = rec.jobId;
      log(rec, at, 'recovered', jobId, { confirmedBy: info.confirmedBy, basis: info.basis });
      toFree(rec, at);
      return reply(true, null, view(rec));
    },

    /**
     * 占有を持ったまま、操作する側（lease を持つ呼び出し）が居なくなったときの明示の操作（running の取り残し）。lease は要らない。
     * running / stopping → stuck（理由 abandoned）。**free にはしない**: ランナーが止まったことは確認できていないので、後続を拒否する側へ倒す。
     * そのあと、止まったことを人が確かめて recover する（stuck を解く経路は recover だけ、を保つ）。誰が・何を根拠に、を履歴に残す。
     */
    abandon(providerId, rawInfo) {
      const info = take(rawInfo, ['confirmedBy', 'basis']);
      if (!info || !isText(info.confirmedBy, WHO_MAX) || !isText(info.basis, TEXT_MAX)) return reply(false, 'bad_input', view(null));
      const p = prepare(providerId);
      if (p.fail) return p.fail;
      const { rec, at } = p;
      if (!rec || rec.state === 'free') return reply(false, 'not_held', view(rec));
      if (rec.state === 'stuck') return reply(false, 'stuck', view(rec));
      const from = rec.state;
      rec.state = 'stuck'; rec.stuckReason = 'abandoned'; rec.stopDeadline = null; rec.since = at;
      log(rec, at, 'abandoned', rec.jobId, { from, confirmedBy: info.confirmedBy, basis: info.basis });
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

    /** 保存用の写し（JSON にできる普通のオブジェクト）。保存先は呼び出し側が決める。記録のある方式はすべて含める（free も）。lease は含めない。 */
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
     * 写しから復元する（**起動時に 1 回だけ**。記録が空のときだけ許す。それ以外は not_empty で何も変えない）。検証に失敗したら何も変えない。
     * running / stopping だったものは、終了を確認できないので stuck として復元する（fail closed）。
     * 写しは先に JSON として 1 回だけ読み取った複製を検査する（getter で検査と使用の間に値を変えられない）。方式の数の上限は解析の前に確かめる。
     */
    restore(snap) {
      const at = read();
      if (at === null) return { ok: false, code: 'bad_input' };
      if (records.size > 0) return { ok: false, code: 'not_empty' };
      if (!plain(snap)) return { ok: false, code: 'bad_input' };
      const copy = JSON.parse(JSON.stringify(snap));
      if (plain(copy) && plain(copy.providers) && Object.keys(copy.providers).length > cfg.maxProviders) return { ok: false, code: 'limit' };
      const next = parseSnapshot(copy, cfg);
      if (!next) return { ok: false, code: 'bad_input' };
      for (const rec of next.values()) {
        if (rec.state === 'running' || rec.state === 'stopping') {
          const from = rec.state;
          rec.state = 'stuck'; rec.stuckReason = 'restart'; rec.stopDeadline = null; rec.since = at;
          log(rec, at, 'restored_stuck', rec.jobId, { from });
        }
      }
      for (const [id, rec] of next) records.set(id, rec);
      restored = true;
      return { ok: true };
    },

    /** 記録している方式の数（資源の確認用）。 */
    size() { return records.size; },
  };
  // 例外は外へ出さない（入力の getter・Proxy などが投げても bad_input）。検査を終えるまで状態は変えないので、例外のとき状態は変わっていない。
  const failed = { restore: () => ({ ok: false, code: 'bad_input' }) };
  for (const name of ['acquire', 'release', 'markTimedOut', 'markStarted', 'confirmStopped', 'recover', 'abandon', 'restore']) {
    const fn = api[name];
    api[name] = (...args) => { try { return fn(...args); } catch { return (failed[name] ?? (() => reply(false, 'bad_input', view(null))))(); } };
  }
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
    if (r.state === 'stuck' ? !['confirm_timeout', 'restart', 'abandoned'].includes(r.stuckReason) : r.stuckReason !== null) return null;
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
    out.set(id, { state: r.state, jobId: r.jobId, lease: null, settlesAfterExit: false, started: true, since: r.since, stopDeadline: r.stopDeadline, stuckReason: r.stuckReason, history });
  }
  return out;
}
