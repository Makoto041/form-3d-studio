// AI 利用量の計測と停止。実 API を呼ぶ前に必ず reserve() で最大コストを書き込み、呼んだ後に settle() で実費へ直す。
// 判定は「記録済みの支出（未精算の予約を含む）+ これから起こり得る最大支出」で行うので、上限を超える呼び出しは始まらない。
// 予約は呼び出しの前に SQLite へ書くため、応答を待つ間にプロセスが止まっても、その呼び出しは最大コストで計上されたまま残る
// （過小計上して次の有料呼び出しを通すことがない）。
import { AppError } from './errors.js';

const count = (v) => Number.isSafeInteger(v) && v >= 0;

/** 費用（USD）。単価が無ければ 0。利用量が読めない（無い・負・非数・非整数）ときは null（呼び出し側が最大額で扱う）。 */
export function costUsd(usage, price) {
  if (!price) return 0;
  if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens)) return null;
  const cost = (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1e6;
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/** 帳簿の表。表の名前は SQL に埋め込むので、許可した 2 つからしか選べない（利用者・AI の入力は通さない）。 */
export const LEDGER_TABLES = Object.freeze({ real: 'usage', simulated: 'sim_usage' });

export class Budget {
  // 表の名前・帳簿の種類は外から書き換えられない（私的フィールド）。書き換えられると、模擬の帳簿が実際の usage を指す・その逆が起こり得る。
  #table;
  #db;
  #now;
  #ai;

  /**
   * @param {{table?: 'usage'|'sim_usage'}} [options] table: 帳簿の表。既定は実際の AI 予算の usage。
   *   sim_usage は「模擬の有料方式」専用の帳簿（実際の支出ではない。実予算・実の日次回数・停止の判定には一切入らない）。
   *   模擬の帳簿は、上限の値が不正（負・NaN・無限）、または行が読めない形（費用が負・数でない、日時が ISO 形式でない）なら、使わずに止める（fail closed）。
   */
  constructor(db, ai, now = () => new Date(), { table = LEDGER_TABLES.real } = {}) {
    if (table !== LEDGER_TABLES.real && table !== LEDGER_TABLES.simulated) throw new TypeError(`帳簿の表が不正です: ${String(table)}`);
    this.#db = db;
    this.#now = now;
    this.#table = table;
    // 模擬の帳簿の上限は、作ったときの値を凍結して持つ（後から上限を書き換えて通すことはできない）。実際の予算の ai は、従来どおり設定の参照。
    this.#ai = table === LEDGER_TABLES.simulated && ai !== null && typeof ai === 'object' ? Object.freeze({ ...ai }) : ai;
    if (this.simulated) this.#assertLimits();
  }

  get ai() { return this.#ai; }

  get table() { return this.#table; }

  get simulated() { return this.#table === LEDGER_TABLES.simulated; }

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

  /** @param {number} worstCaseUsd この呼び出しで発生し得る最大コスト（再試行ぶんを含む） */
  check(worstCaseUsd) {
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
      const { lastInsertRowid } = this.#db.prepare(`INSERT INTO ${this.#table} (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES (?, ?, ?, 0, 0, ?, 1, ?)`)
        .run(this.#now().toISOString(), provider, model, worstCaseUsd, 'reserved');
      // 予約と同じトランザクションで行う書き込み（例: 生成ジョブの行）。例外なら予約も残さない。
      if (within !== undefined) {
        const returned = within(Number(lastInsertRowid));
        if (returned !== null && (typeof returned === 'object' || typeof returned === 'function') && typeof returned.then === 'function') throw new AppError(500, 'ledger_invalid', 'within は Promise を返せません（同期の書き込みだけ）。');
      }
      this.#db.exec('COMMIT');
      return Number(lastInsertRowid);
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * 予約を実際の結果で置き換える。呼ばれなかった予約（プロセスの停止など）は最大コストのまま残る。
   * 費用が負・非数のとき、またはトークン数が不正なときは、DB に入れず予約の額を残して estimated にする（過小計上・負の費用を作らない）。
   */
  settle(id, { inputTokens = 0, outputTokens = 0, costUsd: cost = 0, estimated = false, status }) {
    const valid = count(inputTokens) && count(outputTokens) && typeof cost === 'number' && Number.isFinite(cost) && cost >= 0;
    if (!valid) {
      this.#db.prepare(`UPDATE ${this.#table} SET estimated = 1, status = ? WHERE id = ?`).run(status, id);
      return;
    }
    this.#db.prepare(`UPDATE ${this.#table} SET input_tokens = ?, output_tokens = ?, cost_usd = ?, estimated = ?, status = ? WHERE id = ?`)
      .run(inputTokens, outputTokens, cost, estimated ? 1 : 0, status, id);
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
