// 版の識別子（資産の内容の指紋）。jobs.js と mesh-works.js の両方が使うので、循環 import を避けて独立させる。
import { createHash } from 'node:crypto';

/**
 * 版の識別子（応答の version.token。POST confirm の本文に、そのまま入れて返す）。資産の内容（元のメッシュの sha256 と操作の一覧）の
 * SHA-256（hex 64 文字）。時刻には依存しない。同じ内容に戻れば（A → B → A）同じ識別子になる（利用者が確かめた内容と同じ版）。
 * 名前・色など操作の一覧以外は含めない（形を決めるものではなく、確定版の対象でもない）。
 */
export function assetToken(asset) {
  return createHash('sha256').update(`form-asset-token-v1\n${asset.original.sha256}\n${JSON.stringify(asset.operations)}`).digest('hex');
}
