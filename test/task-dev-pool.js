// 試験専用。製品の createTaskPool を、子のメモリを読めない開発機（/proc の無い macOS など）でも試験が動くよう、
// rssUnmeasured: 'allow-dev' を既定にして呼ぶ。読める環境では監視は通常どおり効く（解除は「読めないとき」だけ）。
import { createTaskPool } from '../server/tasks/pool.js';

export const createDevTaskPool = (options = {}) => createTaskPool({ rssUnmeasured: 'allow-dev', onEvent: () => {}, ...options });
