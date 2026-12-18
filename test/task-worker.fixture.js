// 試験専用の子プロセスの入口。製品の一覧（shared/tasks.js）には入れない危険なタスクを持つ。
import { getHeapStatistics } from 'node:v8';
import { writeFileSync } from 'node:fs';
import { serveTasks } from '../server/tasks/serve.js';

let kept = null; // holdThrow が保持する Buffer
let tally = 0; // この子が実行した tally の件数（断られた件が子へ届いていないことを確かめる）
const TASKS = {
  echo: (input) => input,
  tally: () => (tally += 1),
  sum: (input) => {
    const n = input?.n;
    if (!Number.isInteger(n) || n < 0 || n > 1e9) throw new TypeError('invalid input');
    let total = 0;
    for (let i = 0; i <= n; i++) total += i;
    return total;
  },
  env: () => Object.keys(process.env).sort(),
  heapLimit: () => getHeapStatistics().heap_size_limit,
  spin: () => { for (;;); },
  throws: (input) => { throw new Error(`secret ${JSON.stringify(input)}`); },
  exit: () => process.exit(3),
  abort: () => process.abort(), // SIGABRT だが、ヒープ超過ではない（標準エラーに理由が出ない）
  selfkill: () => process.kill(process.pid, 'SIGKILL'), // コンテナの OOM kill 相当
  dieLater: () => { const end = Date.now() + 60; while (Date.now() < end); process.kill(process.pid, 'SIGKILL'); }, // 少し動いてから自分を SIGKILL（親のポーリングが 1 回入ったあとに死ぬ）
  alloc: () => {
    const keep = [];
    for (;;) keep.push(new Array(1e6).fill(Math.random()));
  },
  // 小さな合成の負荷（RSS の監視の試験用）: ヒープ外の Buffer を mb だけ確保して全ページに触れ、ms だけ保持してから返す。
  hold: (input) => {
    if (!Number.isInteger(input?.mb) || input.mb < 0 || input.mb > 256) throw new TypeError('invalid input');
    const buf = Buffer.alloc(input.mb * 1048576, 1);
    const end = Date.now() + input.ms;
    while (Date.now() < end);
    return buf.length;
  },
  // 失敗の後始末の試験用: ヒープ外の Buffer を確保してモジュールに保持したまま、例外で終わる（子は上限を超えたまま待機に戻る）。
  holdThrow: (input) => {
    if (!Number.isInteger(input?.mb) || input.mb < 0 || input.mb > 256) throw new TypeError('invalid input');
    kept = Buffer.alloc(input.mb * 1048576, 1);
    throw new Error('after hold');
  },
  touch: (input) => { writeFileSync(input.path, 'x'); return 1; }, // 件が子に届いたことの印（届いてはならない件の確認用）
  pid: () => process.pid,
  bytes: (input) => input.buf.byteLength,
  slow: (input) => {
    const end = Date.now() + input.ms;
    while (Date.now() < end);
    return input.tag;
  },
};
serveTasks((name) => (Object.hasOwn(TASKS, name) ? TASKS[name] : null));
