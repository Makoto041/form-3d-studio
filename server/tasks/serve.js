// 子プロセス側の共通処理。{id, task, input} を IPC で受け、lookup(task) の関数を呼んで {id, ok, ...} を返す。
// 一覧（lookup）は呼び出し側が渡す。製品は shared/tasks.js、試験は test/ のものを使う。
// エラーの message に入力の中身は入れない（固定の文言）。
import { getHeapStatistics } from 'node:v8';
import { Worker } from 'node:worker_threads';

const WATCHDOG = new URL('./watchdog.js', import.meta.url);
// 子の終了は自分への SIGKILL で行う（process.exit は使わない）。process.exit() は終了処理（見張りの thread の停止など）の途中で
// 止まることがあり、親のいない子が残った（数字と条件は docs/architecture.md の「子の寿命」）。
// 子には書き出すもの（ファイル・標準出力）が無いので、終了処理を省いても失うものは無い。
// IPC の送信の失敗と process の 'error'（親が消えたあとの EPIPE など）も die に流す。流さないと未捕捉の例外になり、Node の通常の終了処理（exit code 1）で終わる。
const die = () => process.kill(process.pid, 'SIGKILL');
const onSent = (err) => { if (err) die(); };

export function serveTasks(lookup) {
  if (typeof process.send !== 'function') throw new Error('child_process.fork の子としてだけ起動できます。');
  // 親が落ちる・close するなど IPC が切れたら終了する（子を残さない）。
  process.on('disconnect', die);
  process.on('error', die);
  process.on('message', (msg) => {
    const id = msg?.id;
    try {
      const fn = typeof msg?.task === 'string' ? lookup(msg.task) : null;
      if (!fn) {
        process.send({ id, ok: false, error: { code: 'unknown_task', message: '未対応のタスクです。' } }, onSent);
        return;
      }
      const result = fn(msg.input);
      process.send({ id, ok: true, result }, onSent);
    } catch {
      process.send({ id, ok: false, error: { code: 'task_failed', message: 'タスクの実行に失敗しました。' } }, onSent);
    }
  });
  // 親の消失の見張り（worker_thread）。立ち上がって（'online'）から ready を送る。立たなければ ready は来ず、親の起動タイムアウトで task_unlimited になる（fail closed）。
  // 見張りの thread は別の isolate なので、この子の heap_size_limit は変わらない。unref なので子の終了は妨げない。
  const watchdog = new Worker(WATCHDOG, { workerData: { ppid: process.ppid } });
  watchdog.unref();
  watchdog.on('error', die);
  watchdog.once('online', () => {
    // 親はこの heap_size_limit で、ヒープ上限が効いているかを確かめてから件を送る。
    process.send({ ready: true, heapLimit: getHeapStatistics().heap_size_limit }, onSent);
  });
}
