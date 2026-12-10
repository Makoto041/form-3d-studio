// 試験専用のワーカー入口。製品の一覧（shared/tasks.js）には入れない危険なタスクを持つ。
import { parentPort } from 'node:worker_threads';
import { getHeapStatistics } from 'node:v8';
import { serveTasks } from '../server/tasks/serve.js';

const TASKS = {
  echo: (input) => input,
  sum: (input) => {
    const n = input?.n;
    if (!Number.isInteger(n) || n < 0 || n > 1e9) throw new TypeError('invalid input');
    let total = 0;
    for (let i = 0; i <= n; i++) total += i;
    return total;
  },
  heapLimit: () => getHeapStatistics().heap_size_limit,
  spin: () => { for (;;); },
  throws: (input) => { throw new Error(`secret ${JSON.stringify(input)}`); },
  exit: () => process.exit(3),
  alloc: () => {
    const keep = [];
    for (;;) keep.push(new Array(1e6).fill(Math.random()));
  },
  bytes: (input) => input.buf.byteLength,
  slow: (input) => {
    const end = Date.now() + input.ms;
    while (Date.now() < end);
    return input.tag;
  },
};
serveTasks(parentPort, (name) => (Object.hasOwn(TASKS, name) ? TASKS[name] : null));
