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

export class Budget {
  constructor(db, ai, now = () => new Date()) {
    this.db = db;
    this.ai = ai;
    this.now = now;
  }

  status() {
    const now = this.now();
    const month = now.toISOString().slice(0, 7);
    const day = now.toISOString().slice(0, 10);
    const spent = this.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage WHERE provider != 'mock' AND substr(at, 1, 7) = ?").get(month).total;
    const today = this.db.prepare("SELECT COUNT(*) AS n FROM usage WHERE provider != 'mock' AND substr(at, 1, 10) = ?").get(day).n;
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
    const month = this.now().toISOString().slice(0, 7);
    return this.db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage WHERE provider = ? AND substr(at, 1, 7) = ?').get(provider, month).total;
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
  reserve({ provider, model, worstCaseUsd, providerCapUsd }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.check(worstCaseUsd);
      // 方式ごとの上限（指定されたときだけ）。全体の予算に余裕があっても、1 つの有料の方式が使いすぎないようにする。
      if (providerCapUsd !== undefined && this.providerSpentUsd(provider) + worstCaseUsd > providerCapUsd) {
        throw new AppError(402, 'provider_cap_exceeded', `この生成方式の今月の上限（$${providerCapUsd}）に達するため、実行しませんでした。`);
      }
      const { lastInsertRowid } = this.db.prepare('INSERT INTO usage (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES (?, ?, ?, 0, 0, ?, 1, ?)')
        .run(this.now().toISOString(), provider, model, worstCaseUsd, 'reserved');
      this.db.exec('COMMIT');
      return Number(lastInsertRowid);
    } catch (error) {
      this.db.exec('ROLLBACK');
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
      this.db.prepare('UPDATE usage SET estimated = 1, status = ? WHERE id = ?').run(status, id);
      return;
    }
    this.db.prepare('UPDATE usage SET input_tokens = ?, output_tokens = ?, cost_usd = ?, estimated = ?, status = ? WHERE id = ?')
      .run(inputTokens, outputTokens, cost, estimated ? 1 : 0, status, id);
  }

  /** 予約を伴わない記録（課金されないモックの利用）。 */
  record({ provider, model, inputTokens = 0, outputTokens = 0, costUsd: cost = 0, estimated = false, status }) {
    if (!count(inputTokens) || !count(outputTokens) || !Number.isFinite(cost) || cost < 0) { inputTokens = 0; outputTokens = 0; cost = 0; estimated = true; }
    this.db.prepare('INSERT INTO usage (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(this.now().toISOString(), provider, model, inputTokens, outputTokens, cost, estimated ? 1 : 0, status);
  }
}
