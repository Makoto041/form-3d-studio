// 試験専用のワーカー入口。製品の一覧（shared/tasks.js）には入れない危険なタスクを持つ。
import { parentPort } from 'node:worker_threads';
import { serveTasks } from '../server/tasks/serve.js';

const TASKS = {
  echo: (input) => input,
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
