// 子プロセスの入口（製品）。shared/tasks.js の固定の一覧だけを実行する。pool.js が child_process.fork で起動する。
import { findTask } from '../../shared/tasks.js';
import { serveTasks } from './serve.js';

serveTasks(findTask);
