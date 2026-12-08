// モックプロバイダー: 外部通信も課金もない決定論的な解釈器を、実 API と同じ契約で包む。
import { respond } from '../../shared/assistant.js';

/** 参考画像を受け取ったときに必ず添える文言。モックは画像を解析しない（解析したかのように振る舞わない）。 */
export const MOCK_IMAGE_NOTE = '参考画像は受け取りましたが、モック応答では画像を解析していません（文章の指示だけを反映しました）。画像の読み取りは実際の AI を接続したときの機能で、実 API での動作は未検証です。';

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
