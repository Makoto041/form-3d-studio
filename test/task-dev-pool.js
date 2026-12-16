// 試験専用。製品の子プロセス（server/tasks/worker.js）を、子のメモリを読めない開発機（/proc の無い macOS など）でも試験が動くよう、
// 製品に無い解除（rssUnmeasured: 'allow-dev'）つきで起こす。解除は createTaskPoolForTest からだけ届く。製品（server・shared・web・scripts）には解除への経路が無い。
// 読める環境では監視は通常どおり効く（解除は「読めないとき」だけ）。
import { createTaskPoolForTest } from '../server/tasks/pool.js';

const PRODUCT_WORKER = new URL('../server/tasks/worker.js', import.meta.url);

export const createDevTaskPool = (options = {}) => createTaskPoolForTest({ workerFile: PRODUCT_WORKER, rssUnmeasured: 'allow-dev', onEvent: () => {}, ...options });
