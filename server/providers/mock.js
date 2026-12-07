// モックプロバイダー: 外部通信も課金もない決定論的な解釈器を、実 API と同じ契約で包む。
import { interpret } from '../../shared/interpret.js';

export function createMockProvider() {
  return {
    name: 'mock',
    model: 'mock-rules-v1',
    billable: false,
    worstCaseUsd: () => 0,
    async generate({ prompt, spec }) {
      const result = interpret(prompt, spec);
      return { reply: result.reply, spec: result.spec, usage: { inputTokens: 0, outputTokens: 0 } };
    },
  };
}
