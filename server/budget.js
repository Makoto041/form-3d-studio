// AI 利用量の計測と停止。実 API を呼ぶ前に必ず reserve() で最大コストを書き込み、呼んだ後に settle() で実費へ直す。
// 判定は「記録済みの支出（未精算の予約を含む）+ これから起こり得る最大支出」で行うので、上限を超える呼び出しは始まらない。
// 予約は呼び出しの前に SQLite へ書くため、応答を待つ間にプロセスが止まっても、その呼び出しは最大コストで計上されたまま残る
// （過小計上して次の有料呼び出しを通すことがない）。
import { AppError } from './errors.js';

export function costUsd(usage, price) {
  if (!price) return 0;
  return (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1e6;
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
    return this.#db.prepare('SELECT ledger, overrun_id AS overrunId, at FROM ledger_halts WHERE ledger = ?').get(this.#table) ?? null;
  }

  /** @param {number} worstCaseUsd この呼び出しで発生し得る最大コスト（再試行ぶんを含む） */
  check(worstCaseUsd) {
    // 停止中は、日次・月の余裕に関係なく有料の予約・見積もりを拒否する（reserve もこの check を通る）。
    if (this.halted()) {
      throw new AppError(402, 'budget_halted', '実費が予約額を超えたため、有料の AI 生成を停止しています（自動では解除されません）。寸法スライダーでの編集は引き続き使えます。');
    }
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
   * 実費は決して切り詰めない（予約額・承認額・上限を超えていても、そのまま書く）。実費が予約額を超えたら（わずかでも）、
   * 精算の書き込みと同じトランザクションで、超過の記録と永続的な停止の印を書く（どちらかが失敗すれば全部戻る）。
   * 実費が数でない・負なら、実費は不明として、予約額のまま（推定）で残す（過小に書かない）。
   * @param {{ref?: string|null}} entry ref: 超過の記録に残すジョブの ID など（任意）
   */
  settle(id, { inputTokens = 0, outputTokens = 0, costUsd: cost = 0, estimated = false, status, ref = null }) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#db.prepare(`SELECT provider, cost_usd, status FROM ${this.#table} WHERE id = ?`).get(id);
      if (!row) throw new AppError(500, 'ledger_invalid', '精算する予約が見つかりません。');
      const reserved = row.status === 'reserved' ? row.cost_usd : null;
      let actual = cost;
      let isEstimate = estimated;
      if (typeof actual !== 'number' || !Number.isFinite(actual) || actual < 0) {
        actual = row.cost_usd; // 不明な実費は、いま記録されている額（予約額）のまま残す
        isEstimate = true;
      }
      this.#db.prepare(`UPDATE ${this.#table} SET input_tokens = ?, output_tokens = ?, cost_usd = ?, estimated = ?, status = ? WHERE id = ?`)
        .run(inputTokens, outputTokens, actual, isEstimate ? 1 : 0, status, id);
      if (reserved !== null && actual > reserved) {
        const at = this.#now().toISOString();
        const { lastInsertRowid } = this.#db.prepare('INSERT INTO ledger_overruns (ledger, usage_id, ref, provider, reserved_usd, actual_usd, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(this.#table, id, ref, row.provider, reserved, actual, at);
        this.#db.prepare('INSERT OR IGNORE INTO ledger_halts (ledger, overrun_id, at) VALUES (?, ?, ?)').run(this.#table, Number(lastInsertRowid), at);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 精算した行のモデル名を直す（この帳簿の表の行だけ）。 */
  setModel(id, model) {
    this.#db.prepare(`UPDATE ${this.#table} SET model = ? WHERE id = ?`).run(model, id);
  }

  /** 予約を伴わない記録（課金されないモックの利用）。 */
  record({ provider, model, inputTokens = 0, outputTokens = 0, costUsd: cost = 0, estimated = false, status }) {
    this.#db.prepare(`INSERT INTO ${this.#table} (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(this.#now().toISOString(), provider, model, inputTokens, outputTokens, cost, estimated ? 1 : 0, status);
  }
}
