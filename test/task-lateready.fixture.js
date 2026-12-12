// 試験専用: message の listener を先に付け、起動の知らせ（ready）を遅らせて送る入口。
// ready の前に件が送られてきたら 'early' を返す（親が ready 前に送る退行を、試験が検出するため）。ready のあとは普通に動く。
import { serveTasks } from '../server/tasks/serve.js';

let started = false;
process.on('message', (msg) => {
  if (!started && msg?.id !== undefined) process.send({ id: msg.id, ok: true, result: 'early' });
});
setTimeout(() => {
  started = true;
  serveTasks((name) => (name === 'echo' ? () => 'ok' : null));
}, 600);
