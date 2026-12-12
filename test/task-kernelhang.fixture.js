// 試験専用: 準備（製品では形状カーネルの読み込み）が終わらない入口。ready は来ず、親の起動タイムアウトで task_unlimited になるはず。
import { findTask } from '../shared/tasks.js';
import { serveTasks } from '../server/tasks/serve.js';

serveTasks(findTask, { prepare: () => new Promise(() => {}) });
