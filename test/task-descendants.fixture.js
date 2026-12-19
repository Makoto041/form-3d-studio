// 試験専用の子プロセスの入口: 長生きの孫（子の子孫。60 秒で自分で終わる。後始末の漏れが残り続けないように）を起こす。孫は子と同じプロセスグループに入る（detached にしない）。
// 子が死んでも孫は残る（グループ停止がなければ）。孫の pid は input.path のファイルに書いて知らせる。
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { serveTasks } from '../server/tasks/serve.js';

function grandchild(path) {
  const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)'], { stdio: 'ignore' });
  writeFileSync(path, String(g.pid));
  return g.pid;
}

const TASKS = {
  echo: (input) => input,
  grandchild: (input) => grandchild(input.path), // 孫を起こして、すぐ返す（子は使い回される）
  grandchildthrow: (input) => { grandchild(input.path); throw new Error('x'); }, // 孫を起こして、例外で終わる（task_failed。子は生きている）
  pid: () => process.pid, // 孫なし。子の pid を返す
  hang: (input) => { grandchild(input.path); for (;;); }, // 孫を起こして、止まらない（時間切れ・取り消し・close で止める）
  crash: (input) => { grandchild(input.path); process.exit(3); }, // 孫を起こして、子が自分で異常終了する
};
serveTasks((name) => (Object.hasOwn(TASKS, name) ? TASKS[name] : null));
