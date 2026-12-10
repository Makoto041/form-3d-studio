// 試験専用: 確認用のワーカー（old の上限を小さくして起動される側）だけが応答しない入口。
// 対象のワーカーは普通に起動を知らせる。プールは「確かめられない」として、件を実行せずに拒否するはず。
import { parentPort, resourceLimits } from 'node:worker_threads';
import { getHeapStatistics } from 'node:v8';

const PROBE_OLD_MB = 56; // 試験が old 64 で起動するときの、確認用のワーカーの old（64 - 8）
if (resourceLimits.maxOldGenerationSizeMb !== PROBE_OLD_MB) {
  parentPort.postMessage({ ready: true, heapLimit: getHeapStatistics().heap_size_limit });
  parentPort.on('message', (msg) => parentPort.postMessage({ id: msg.id, ok: true, result: 'ran' }));
} else {
  parentPort.on('message', () => {});
}
