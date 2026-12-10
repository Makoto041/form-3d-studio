// ワーカーの入口（製品）。shared/tasks.js の固定の一覧だけを実行する。
import { parentPort } from 'node:worker_threads';
import { findTask } from '../../shared/tasks.js';
import { serveTasks } from './serve.js';

serveTasks(parentPort, findTask);
