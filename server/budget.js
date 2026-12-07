// AI 利用量の計測と停止。実 API を呼ぶ前に必ず check() を通し、呼んだ後は必ず record() する。
// 判定は「記録済みの支出 + これから起こり得る最大支出」で行うので、上限を超える呼び出しは始まらない。
import { AppError } from './errors.js';

export function costUsd(usage, price) {
  if (!price) return 0;
  return (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1e6;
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

  record({ provider, model, inputTokens = 0, outputTokens = 0, costUsd: cost = 0, estimated = false, status }) {
    this.db.prepare('INSERT INTO usage (at, provider, model, input_tokens, output_tokens, cost_usd, estimated, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(this.now().toISOString(), provider, model, inputTokens, outputTokens, cost, estimated ? 1 : 0, status);
  }
}
