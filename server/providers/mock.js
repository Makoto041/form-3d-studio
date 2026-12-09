// モックプロバイダー: 外部通信も課金もない決定論的な解釈器を、実 API と同じ契約で包む。
import { MOCK_IMAGE_NOTE, respond } from '../../shared/assistant.js';

export { MOCK_IMAGE_NOTE };

export function createMockProvider() {
  return {
    name: 'mock',
    model: 'mock-rules-v2',
    billable: false,
    vision: false,
    worstCaseUsd: () => 0,
    async generate({ prompt, spec, image = null }) {
      const result = respond(prompt, spec);
      return {
        reply: image ? `${result.reply}\n${MOCK_IMAGE_NOTE}` : result.reply,
        spec: result.spec,
        created: result.changed && result.plan ? result.plan.start !== 'current' : undefined,
        changes: result.changes ?? [],
        image: image ? { received: true, analyzed: false, observations: [] } : null,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  };
}
