// 試験専用の子プロセスの入口。製品のタスクの一覧（shared/tasks.js）をそのまま出し、自己交差の検査（mesh.selfIntersections）だけ、
// 入力に fault の印があれば実際の失敗（ヒープ超過・異常終了・例外・長い処理）を起こす。印が無ければ製品のタスクを呼ぶ。
// 製品の入口（server/tasks/worker.js）と同じく、形状カーネルを読み込んでから ready を送る。製品のコードはこのファイルを import しない。
import { loadKernel } from '../shared/kernel.js';
import { findTask } from '../shared/tasks.js';
import { serveTasks } from '../server/tasks/serve.js';

const FAULTS = {
  alloc: () => {
    const keep = [];
    for (;;) keep.push(new Array(1e6).fill(Math.random()));
  },
  selfkill: () => process.kill(process.pid, 'SIGKILL'),
  throws: () => { throw new Error('secret /home/fixture boom'); },
  sleep: (input) => {
    const end = Date.now() + input.ms;
    while (Date.now() < end);
    return null;
  },
};

serveTasks((name) => {
  const product = findTask(name);
  if (name !== 'mesh.selfIntersections') return product;
  return (input) => (input !== null && typeof input === 'object' && Object.hasOwn(FAULTS, input.fault) ? FAULTS[input.fault](input) : product(input));
}, { prepare: loadKernel });
