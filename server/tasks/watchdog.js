// 子プロセスの見張り（worker_thread）。serve.js が起動する。親（fork した側）が変わったら、自分のプロセスを SIGKILL する。
// 親が close() を待たずに落ちたとき、無限ループ中の子（IPC の切断の知らせを処理できない）を残さないため。
import { workerData } from 'node:worker_threads';

const INTERVAL_MS = 500;
const parent = workerData?.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.kill(process.pid, 'SIGKILL');
}, INTERVAL_MS);
