// 試験専用: 準備（prepare）に時間がかかる子の入口。ready の前に件を直接送る試験（task-pool.test.js）が使う。
import { serveTasks } from '../server/tasks/serve.js';

serveTasks((name) => (name === 'echo' ? (input) => input : null), { prepare: () => new Promise((resolve) => setTimeout(resolve, 500)) });
