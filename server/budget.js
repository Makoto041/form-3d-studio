// AI 利用量の計測と停止。実 API を呼ぶ前に必ず reserve() で最大コストを書き込み、呼んだ後に settle() で実費へ直す。
// 判定は「記録済みの支出（未精算の予約を含む）+ これから起こり得る最大支出」で行うので、上限を超える呼び出しは始まらない。
// 予約は呼び出しの前に SQLite へ書くため、応答を待つ間にプロセスが止まっても、その呼び出しは最大コストで計上されたまま残る
// （過小計上して次の有料呼び出しを通すことがない）。
import { randomBytes } from 'node:crypto';
import { AppError } from './errors.js';

const count = (v) => Number.isSafeInteger(v) && v >= 0;

/** 費用（USD）。単価が無ければ 0。利用量が読めない（無い・負・非数・非整数）ときは null（呼び出し側が最大額で扱う）。 */
export function costUsd(usage, price) {
  if (!price) return 0;
  if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens)) return null;
  const cost = (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1e6;
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/**
 * 精算（settle）の書き込みが、別の接続の書き込みで busy（database is locked/busy）のときの再試行。合計の待ち時間の上限と間隔（ミリ秒）。
 * 呼び出しは同期なので、待ちも同期（Atomics.wait）。busy 以外の失敗は再試行しない。上限を超えても取れなければ、未精算の印を立てて失敗にする。
 * 試験は Budget のコンストラクタの settleRetry で短くできる。
 */
export const SETTLE_RETRY_MAX_MS = 2000;
export const SETTLE_RETRY_INTERVAL_MS = 25;

const isBusy = (error) => !(error instanceof AppError) && /database is (locked|busy)/i.test(String(error?.message));
const sleepSync = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** 精算できなかったことを、呼び出し元（HTTP 応答になる）へ返す例外。SQLite の文などの内部の情報は含めない。 */
export function settleFailure({ job = false } = {}) {
  return new AppError(503, 'settle_failed', `費用の記録を確定できませんでした。帳簿の行は、予約した最大額のまま残っています。${job ? 'ジョブには、分かっている額を記録しました。' : ''}費用の記録は確定していません。しばらく有料の AI 生成は使えません。`);
}

/** 精算済みの行に、違う値で精算しようとした（精算の取り違え）。未精算の印は立てない（記録はすでに確定している）。 */
class SettledMismatch extends AppError {}

/** 帳簿の表。表の名前は SQL に埋め込むので、許可した 2 つからしか選べない（利用者・AI の入力は通さない）。 */
export const LEDGER_TABLES = Object.freeze({ real: 'usage', simulated: 'sim_usage' });

/**
 * このプロセスの予約の持ち主の印（暗号学的な乱数 16 バイト。プロセスの起動ごとに変わり、外からは変えられない）。予約の行（holder 列）に書く。
 * 生きている予約と残骸を区別するために使う: status が reserved で holder がこの値の行は、このプロセスがいま持っている予約（生存中）。
 * それ以外の reserved の行（前のプロセスの残骸・holder の無い旧版の行・別のプロセスの予約）は、生存中と確実には区別できないので、
 * 有料の予約・見積もりを拒否する根拠にする（fail closed）。同じプロセスの中の別の接続・別の Budget は同じ印を使う（互いを止めない）。
 * 前提: DB を使う実行主体は 1 つ（単一の実行主体。docs/architecture.md の排他の契約）。別のプロセスが同時に動くと、互いの予約を残骸と区別できず止まる。
 */
const PROCESS_HOLDER = randomBytes(16).toString('hex');

/** 停止の理由ごとの文（[実, 模擬]）。内部の名前（reason の値）は応答に出さない。 */
const HALT_WHY = Object.freeze({
  overrun: ['実費が予約額を超えたため、有料の AI 生成を停止しています', '模擬の費用（報告された額）が予約額を超えたため、模擬の有料方式を停止しています'],
  invalid_cost: ['プロバイダーが報告した費用を読めなかったため、有料の AI 生成を停止しています', 'プロバイダーが報告した模擬の費用を読めなかったため、模擬の有料方式を停止しています'],
  unsettled_reservation: ['前回までの実行で費用の記録が確定しないまま残った予約があるため、有料の AI 生成を停止しています', '前回までの実行で費用の記録が確定しないまま残った模擬の予約があるため、模擬の有料方式を停止しています'],
});
const HALT_WHY_UNKNOWN = ['費用の記録の確認のため、有料の AI 生成を停止しています', '費用の記録の確認のため、模擬の有料方式を停止しています'];

export class Budget {
  // 表の名前・帳簿の種類は外から書き換えられない（私的フィールド）。書き換えられると、模擬の帳簿が実際の usage を指す・その逆が起こり得る。
  #table;
  #db;
  #now;
  #ai;
  // 精算できなかったこと、または起動時の照合で状態を確かめられなかった（読めない・停止の印を書けない）ことの印（このプロセスの中で消えない。自動では消さない）。
  // 立っている間、check（reserve・見積もり）は budget_unsettled で拒否する。
  #unsettled = false;
  #unsettledReason = null;
  #retry;

  /**
   * @param {{table?: 'usage'|'sim_usage', settleRetry?: {maxMs?: number, intervalMs?: number}}} [options] table: 帳簿の表。既定は実際の AI 予算の usage。
   *   settleRetry: 精算が busy のときの再試行の上限（既定 SETTLE_RETRY_MAX_MS・SETTLE_RETRY_INTERVAL_MS。試験で短くする）。
   *   sim_usage は「模擬の有料方式」専用の帳簿（実際の支出ではない。実予算・実の日次回数・停止の判定には一切入らない）。
   *   模擬の帳簿は、上限の値が不正（負・NaN・無限）、または行が読めない形（費用が負・数でない、日時が ISO 形式でない）なら、使わずに止める（fail closed）。
   */
  constructor(db, ai, now = () => new Date(), { table = LEDGER_TABLES.real, settleRetry = {} } = {}) {
    if (table !== LEDGER_TABLES.real && table !== LEDGER_TABLES.simulated) throw new TypeError(`帳簿の表が不正です: ${String(table)}`);
    this.#db = db;
    this.#now = now;
    this.#table = table;
    const { maxMs = SETTLE_RETRY_MAX_MS, intervalMs = SETTLE_RETRY_INTERVAL_MS } = settleRetry ?? {};
    if (!Number.isFinite(maxMs) || maxMs < 0 || !Number.isFinite(intervalMs) || intervalMs < 0) throw new TypeError('settleRetry が不正です。');
    this.#retry = { maxMs, intervalMs };
    // 模擬の帳簿の上限は、作ったときの値を凍結して持つ（後から上限を書き換えて通すことはできない）。実際の予算の ai は、従来どおり設定の参照。
    this.#ai = table === LEDGER_TABLES.simulated && ai !== null && typeof ai === 'object' ? Object.freeze({ ...ai }) : ai;
    if (this.simulated) this.#assertLimits();
    this.#reconcile();
  }

  /**
   * 起動時の照合（Budget を作るたび。製品ではプロセスの起動時に帳簿ごとに 1 回）。この帳簿に、生存中と区別できない reserved の行（残骸）があれば、
   * 永続的な停止の印（reason 'unsettled_reservation'）を書く。読めない・書けないときは、未精算の印を立てる（このプロセスは有料を拒否する）。
   * 停止の印が書けなくても、check は残骸の行そのものを見て拒否する（停止の印の書き込みだけには依存しない）。
   * 例外は投げない（起動は止めない。無料の経路・寸法編集は使えるまま）。
   */
  #reconcile() {
    let stale;
    try {
      stale = this.#staleReservations();
    } catch {
      this.#unsettled = true; // DB が読めない・状態が不明: 有料を拒否する
      return;
    }
    if (stale === 0) return;
    try {
      this.withBusyRetry(() => this.#db.exec('BEGIN IMMEDIATE'));
      try {
        // 書き込みの権利を取ってから数え直す（読んでから書くまでの間の変化を、書く根拠に入れない）。
        if (this.#staleReservations() > 0) {
          this.#db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES (?, NULL, 'unsettled_reservation', ?) ON CONFLICT(ledger) DO NOTHING").run(this.#table, this.#now().toISOString());
        }
        this.#db.exec('COMMIT');
      } catch (error) {
        try { this.#db.exec('ROLLBACK'); } catch { /* 元の例外を隠さない */ }
        throw error;
      }
    } catch {
      this.#unsettled = true; // 停止の印を書けなかった: このプロセスでは印で拒否し、再起動後も残骸の行の観測で拒否する
    }
  }

  /** 生存中と区別できない reserved の行の数（このプロセスの印を持たない予約。holder が NULL の旧版の行を含む）。読めなければ例外。 */
  #staleReservations() {
    return this.#db.prepare(`SELECT COUNT(*) AS n FROM ${this.#table} WHERE status = 'reserved' AND (holder IS NULL OR holder != ?)`).get(PROCESS_HOLDER).n;
  }

  #unsettledError() {
    return new AppError(402, 'budget_unsettled', this.simulated
      ? '模擬の費用の記録を確定できなかったため、模擬の有料方式を止めています。再起動しても解消しない場合があります。寸法スライダーでの編集は引き続き使えます。'
      : '費用の記録を確定できなかったため、有料の AI 生成を止めています。再起動しても解消しない場合があります。寸法スライダーでの編集は引き続き使えます。');
  }

  get ai() { return this.#ai; }

  get table() { return this.#table; }

  get simulated() { return this.#table === LEDGER_TABLES.simulated; }

  /** 精算できなかった印が立っているか（このプロセスの中だけ。再起動で消える。docs/architecture.md の限界）。 */
  get unsettled() { return this.#unsettled; }

  /** 未精算の印の理由（印が立っていなければ null。内部の記録用で、利用者への応答には出さない）。 */
  get unsettledReason() { return this.#unsettledReason; }

  /**
   * 未精算の印を立てる（公開の口。精算の失敗・ジョブの記録と帳簿の照合の不一致で使う）。自動では消えない。立っている間、check（予約・見積もり）は 402 budget_unsettled で拒否する。
   * 理由は最初に立てたものを残す（上書きしない）。reason は短い固定の文字列（表示しない）。
   */
  markUnsettled(reason = 'unspecified') {
    this.#unsettled = true;
    this.#unsettledReason ??= String(reason).slice(0, 80);
  }

  /** この帳簿が、渡された DB の接続に書くものか（配線の取り違えを構築時に見つけるための照合。値は返さない）。 */
  usesDb(db) { return this.#db === db; }

  #assertLimits() {
    const { monthlyBudgetUsd: m, dailyRequestLimit: d } = this.ai ?? {};
    if (!Number.isFinite(m) || m < 0 || !Number.isInteger(d) || d < 0) throw new AppError(500, 'ledger_invalid', '模擬の帳簿の上限の設定が不正なため、使えません。');
  }

  /** 模擬の帳簿だけ: 行が読めない形なら止める（合計から漏れて上限を超えて通ることがないように）。 */
  #assertRows() {
    const bad = this.#db.prepare(`SELECT COUNT(*) AS n FROM ${this.#table} WHERE typeof(cost_usd) NOT IN ('real', 'integer') OR cost_usd < 0 OR cost_usd != cost_usd OR typeof(at) != 'text' OR at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'`).get().n;
    if (bad > 0) throw new AppError(500, 'ledger_invalid', '模擬の帳簿に読めない行があるため、使えません。');
  }

  status() {
    if (this.simulated) { this.#assertLimits(); this.#assertRows(); }
    const now = this.#now();
    const month = now.toISOString().slice(0, 7);
    const day = now.toISOString().slice(0, 10);
    const spent = this.#db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS total FROM ${this.#table} WHERE provider != 'mock' AND substr(at, 1, 7) = ?`).get(month).total;
    const today = this.#db.prepare(`SELECT COUNT(*) AS n FROM ${this.#table} WHERE provider != 'mock' AND substr(at, 1, 10) = ?`).get(day).n;
    return {
      month,
      monthlyBudgetUsd: this.ai.monthlyBudgetUsd,
      spentUsd: Number(spent.toFixed(6)),
      remainingUsd: Number(Math.max(0, this.ai.monthlyBudgetUsd - spent).toFixed(6)),
      requestsToday: today,
      dailyRequestLimit: this.ai.dailyRequestLimit,
    };
  }

  /** この方式が今月使った額（未精算の予約を含む）。方式ごとの上限の判定に使う。 */
  providerSpentUsd(provider) {
    const month = this.#now().toISOString().slice(0, 7);
    return this.#db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS total FROM ${this.#table} WHERE provider = ? AND substr(at, 1, 7) = ?`).get(provider, month).total;
  }

  /**
   * この帳簿の永続的な停止の印（実費が予約額を超えたときに settle が立てる。自動では解除しない）。無ければ null。
   * 読めない（表が無い・DB の異常）ときは例外のまま（呼び出し側は止める。fail closed）。
   */
  halted() {
    return this.#db.prepare('SELECT ledger, overrun_id AS overrunId, reason, at FROM ledger_halts WHERE ledger = ?').get(this.#table) ?? null;
  }

  /**
   * 拒否の順: 未精算の印 → 永続的な停止の印 → 生存中と区別できない予約の観測 → 日次の回数 → 月の予算。
   * @param {number} worstCaseUsd この呼び出しで発生し得る最大コスト（再試行ぶんを含む）
   */
  check(worstCaseUsd) {
    // 停止中は、日次・月の余裕に関係なく有料の予約・見積もりを拒否する（reserve もこの check を通る）。
    if (this.#unsettled) throw this.#unsettledError();
    const halt = this.halted();
    if (halt) {
      const why = (Object.hasOwn(HALT_WHY, halt.reason) ? HALT_WHY[halt.reason] : HALT_WHY_UNKNOWN)[this.simulated ? 1 : 0];
      throw new AppError(402, 'budget_halted', `${why}（自動では解除されません）。寸法スライダーでの編集は引き続き使えます。`);
    }
    // 停止の印が無くても、生存中と区別できない予約（残骸・別のプロセスの予約）が見えたら拒否する（停止の印の書き込みが失敗した場合・起動後に現れた場合）。
    if (this.#staleReservations() > 0) throw this.#unsettledError();
    const s = this.status();
    if (s.requestsToday >= s.dailyRequestLimit) {
      throw new AppError(429, 'daily_limit', `本日の AI 呼び出し上限（${s.dailyRequestLimit} 回）に達しました。寸法スライダーでの編集は引き続き使えます。`);
    }
    if (s.spentUsd + worstCaseUsd > s.monthlyBudgetUsd) {
      throw new AppError(402, 'budget_exceeded', `今月の AI 予算（$${s.monthlyBudgetUsd}）の上限に達するため、AI 生成を停止しました。寸法スライダーでの編集は引き続き使えます。`);
    }
  }

  /**
   * 実 API を呼ぶ前の予約。上限の確認と、最大コストの書き込みを 1 つのトランザクションで行う。
   * @returns {number} 予約の ID（settle に渡す）
   */
  reserve({ provider, model, worstCaseUsd, providerCapUsd, within }) {
    // 予約は有料の方式だけが使う。'mock' は実の集計から除く名前（status の provider != 'mock'）なので、予約に使うと数えられない。
    if (provider === 'mock') throw new AppError(500, 'ledger_invalid', "provider 'mock' では予約できません（予約は有料の方式だけが使います）。");
    // 最大コストが数でない・負なら、上限の比較（NaN は常に偽）をすり抜けて通ってしまうので、書き込む前に止める。
    if (typeof worstCaseUsd !== 'number' || !Number.isFinite(worstCaseUsd) || worstCaseUsd < 0) throw new AppError(500, 'ledger_invalid', '予約する最大コストが不正です。');
    // within は同期の関数だけ。非同期（待つ関数・Promise を返すもの）は、トランザクションの外で書き込みが続くので受け付けない。
    if (within !== undefined && (typeof within !== 'function' || /^\[object (Async|AsyncGenerator|Generator)Function\]$/.test(Object.prototype.toString.call(within)))) throw new AppError(500, 'ledger_invalid', 'within は同期の関数だけです。');
    if (providerCapUsd !== undefined && (typeof providerCapUsd !== 'number' || Number.isNaN(providerCapUsd) || providerCapUsd < 0)) throw new AppError(500, 'ledger_invalid', '方式ごとの上限が不正です。');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.check(worstCaseUsd);
      // 方式ごとの上限（指定されたときだけ）。全体の予算に余裕があっても、1 つの有料の方式が使いすぎないようにする。
      if (providerCapUsd !== undefined && this.providerSpentUsd(provider) + worstCaseUsd > providerCapUsd) {
        throw new AppError(402, 'provider_cap_exceeded', `この生成方式の今月の上限（$${providerCapUsd}）に達するため、実行しませんでした。`);
      }
      // holder: このプロセスの印（生存中の予約の目印。起動時の照合・check が残骸と区別する）
      const { lastInsertRowid } = this.#db.prepare(`INSERT INTO ${this.#table} (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status, holder) VALUES (?, ?, ?, 0, 0, ?, 1, ?, ?)`)
        .run(this.#now().toISOString(), provider, model, worstCaseUsd, 'reserved', PROCESS_HOLDER);
      // 予約と同じトランザクションで行う書き込み（例: 生成ジョブの行）。例外なら予約も残さない。
      if (within !== undefined) {
        const returned = within(Number(lastInsertRowid));
        if (returned !== null && (typeof returned === 'object' || typeof returned === 'function') && typeof returned.then === 'function') throw new AppError(500, 'ledger_invalid', 'within は Promise を返せません（同期の書き込みだけ）。');
      }
      this.#db.exec('COMMIT');
      return Number(lastInsertRowid);
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch { /* 元の例外を隠さない */ }
      throw error;
    }
  }

  /**
   * 予約を実際の結果で置き換える。呼ばれなかった予約（プロセスの停止など）は最大コストのまま残る。
   * 実費は決して切り詰めない（予約額・承認額・上限を超えていても、そのまま書く）。実費が予約額を超えたら（わずかでも）、
   * 精算の書き込みと同じトランザクションで、超過の記録と永続的な停止の印を書く（どちらかが失敗すれば全部戻る）。
   * 実費が数でない・負・NaN・無限（報告が読めない）なら、予約額のまま（推定）で記録し、同じトランザクションで帳簿を永続的に止める（reason 'invalid_cost'。超過の記録は書かない）。
   * 費用は読めるがトークン数だけが読めないときは、トークン数を 0・推定の印にして、費用は捨てず予約額との大きいほうを記録する（実費 > 予約額なら超過の記録と 'overrun' の停止。以下なら 'invalid_cost' の停止）。
   * entry.model があれば、同じ UPDATE（同じトランザクション）でモデル名も書く（精算の直後の別書き込みが失敗して成功した生成が失われるのを避ける）。
   * 「報告なし」は呼び出し側が予約額・estimated: true で渡す（止めない）。
   * 精算の書き込みが busy なら、上限つきで短く再試行する。それでも失敗したら、未精算の印（unsettled）を立てて元の例外を投げる（check が budget_unsettled で拒否する）。
   * 精算済みの行への再精算は、同じ値なら何もしない・違う値なら 500 ledger_invalid。
   * このプロセスの印を持たない予約（前のプロセスの残骸・旧版の行・別のプロセスの予約）は精算しない（500 ledger_invalid。書き換えない）。
   * 残骸の実費は分からないので予約額のまま残し（真の実費とは断定しない）、あとからの報告で減らさない。照合と解除は本人の復旧の手順（未実装）。
   * @param {{ref?: string|null}} entry ref: 超過の記録に残すジョブの ID など（任意）
   * @param {{within?: () => void}} [options] within: 精算の BEGIN IMMEDIATE の直後（書く前）に実行する同期の検査。例外なら何も書かずに戻し、未精算の印を立てて投げる（照合と精算の間の書き換えを防ぐ）。
   */
  settle(id, entry, { within } = {}) {
    try {
      this.#settle(id, entry, within);
    } catch (error) {
      // 精算できなかった（予約は予約額のまま残る）。以後、このプロセスは有料の予約・見積もりを拒否する。精算済みの行への取り違えは、記録が確定しているので印を立てない。
      if (!(error instanceof SettledMismatch)) this.markUnsettled(error instanceof AppError && error.code === 'ledger_invalid' ? 'ledger_invalid' : 'settle_failed');
      throw error;
    }
  }

  /**
   * fn（同期）を実行し、別の接続の書き込みで busy のときだけ、settleRetry の上限まで短く再試行する。busy 以外の失敗は再試行せず、そのまま投げる。
   * 精算の失敗でジョブを閉じる書き込み（server/gen/jobs.js）にも使う。fn は何度実行されても同じ結果になる書き込みだけ（1 文の UPDATE など）。
   */
  withBusyRetry(fn) {
    const start = Date.now();
    for (;;) {
      try { return fn(); } catch (error) {
        const elapsed = Date.now() - start;
        if (!isBusy(error) || elapsed >= this.#retry.maxMs) throw error;
        sleepSync(Math.min(this.#retry.intervalMs, Math.max(1, this.#retry.maxMs - elapsed)));
      }
    }
  }

  #settle(id, { inputTokens = 0, outputTokens = 0, costUsd: cost = 0, estimated = false, status, ref = null, model = null }, within) {
    this.withBusyRetry(() => this.#db.exec('BEGIN IMMEDIATE'));
    try {
      if (within !== undefined) {
        if (typeof within !== 'function') throw new AppError(500, 'ledger_invalid', 'within は関数だけです。');
        const returned = within();
        if (returned !== null && returned !== undefined && (typeof returned === 'object' || typeof returned === 'function') && typeof returned.then === 'function') throw new AppError(500, 'ledger_invalid', 'within は Promise を返せません（同期の検査だけ）。');
      }
      const row = this.#db.prepare(`SELECT provider, cost_usd, status, input_tokens, output_tokens, estimated, holder FROM ${this.#table} WHERE id = ?`).get(id);
      if (!row) throw new AppError(500, 'ledger_invalid', '精算する予約が見つかりません。');
      if (row.status === 'reserved' && row.holder !== PROCESS_HOLDER) throw new AppError(500, 'ledger_invalid', 'このプロセスが持っていない予約は精算できません（予約額のまま残します）。');
      const reserved = row.status === 'reserved' ? row.cost_usd : null;
      let actual = cost;
      let isEstimate = estimated;
      // 報告された費用が読めない（数でない・NaN・負・無限）: 予約額のまま推定で記録し、この帳簿を止める（下で停止の印を書く）。
      const badCost = typeof actual !== 'number' || !Number.isFinite(actual) || actual < 0;
      // 費用は読めるがトークン数だけが読めない: 報告された費用は捨てない（実費は切り詰めない）。予約額との大きいほうを記録し、トークン数は 0 にする。
      // 実費が予約額を超えるなら、超過の記録と停止（overrun）を残す。超えないときは invalid_cost で止める。
      const badTokens = !count(inputTokens) || !count(outputTokens);
      const invalidCost = badCost || badTokens;
      if (invalidCost) {
        inputTokens = 0; outputTokens = 0; // 読めない数は DB に入れない
        actual = badCost ? row.cost_usd : Math.max(actual, row.cost_usd); // 不明な実費は、いま記録されている額（予約額）のまま残す
        isEstimate = true;
      }
      if (reserved === null) {
        // 精算済みの行: 同じ値なら何もしない（冪等）。違う値は取り違えとして拒否する（書き換えない）。
        // 比べるのは補正後の値（トークン数が不正なら記録額との大きいほう）。記録より小さい費用での再精算は同じとみなされ、何もしない（過少には記録しない）。記録より大きい費用など、補正後も違うときだけ ledger_invalid。
        const same = row.input_tokens === inputTokens && row.output_tokens === outputTokens && row.cost_usd === actual && row.estimated === (isEstimate ? 1 : 0) && row.status === status;
        if (!same) throw new SettledMismatch(500, 'ledger_invalid', '精算済みの記録を、違う値で精算することはできません。');
        this.#db.exec('COMMIT');
        return;
      }
      this.#db.prepare(`UPDATE ${this.#table} SET input_tokens = ?, output_tokens = ?, cost_usd = ?, estimated = ?, status = ?, model = COALESCE(?, model) WHERE id = ?`)
        .run(inputTokens, outputTokens, actual, isEstimate ? 1 : 0, status, typeof model === 'string' && model ? model : null, id);
      const at = this.#now().toISOString();
      if (invalidCost && !(actual > reserved)) {
        this.#db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES (?, NULL, 'invalid_cost', ?) ON CONFLICT(ledger) DO NOTHING").run(this.#table, at);
      } else if (actual > reserved) {
        const { lastInsertRowid } = this.#db.prepare('INSERT INTO ledger_overruns (ledger, usage_id, ref, provider, reserved_usd, actual_usd, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(this.#table, id, ref, row.provider, reserved, actual, at);
        this.#db.prepare("INSERT INTO ledger_halts (ledger, overrun_id, reason, at) VALUES (?, ?, 'overrun', ?) ON CONFLICT(ledger) DO NOTHING").run(this.#table, Number(lastInsertRowid), at);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch { /* 元の例外を隠さない */ }
      throw error;
    }
  }

  /** 精算した行のモデル名を直す（この帳簿の表の行だけ）。 */
  setModel(id, model) {
    this.#db.prepare(`UPDATE ${this.#table} SET model = ? WHERE id = ?`).run(model, id);
  }

  /** 予約を伴わない記録（課金されないモックの利用）。 */
  record({ provider, model, inputTokens = 0, outputTokens = 0, costUsd: cost = 0, estimated = false, status }) {
    if (!count(inputTokens) || !count(outputTokens) || !Number.isFinite(cost) || cost < 0) { inputTokens = 0; outputTokens = 0; cost = 0; estimated = true; }
    this.#db.prepare(`INSERT INTO ${this.#table} (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(this.#now().toISOString(), provider, model, inputTokens, outputTokens, cost, estimated ? 1 : 0, status);
  }
}
