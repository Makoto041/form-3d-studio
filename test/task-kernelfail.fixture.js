// 試験専用: 準備（製品では形状カーネルの読み込み）が失敗する入口。ready を送らずに終了するはず（親は task_crashed）。
import { findTask } from '../shared/tasks.js';
import { serveTasks } from '../server/tasks/serve.js';

serveTasks(findTask, { prepare: () => Promise.reject(new Error('kernel load failed')) });
