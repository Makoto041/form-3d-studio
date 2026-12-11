// 子プロセス側の共通処理。{id, task, input} を IPC で受け、lookup(task) の関数を呼んで {id, ok, ...} を返す。
// 一覧（lookup）は呼び出し側が渡す。製品は shared/tasks.js、試験は test/ のものを使う。
// エラーの message に入力の中身は入れない（固定の文言）。
import { getHeapStatistics } from 'node:v8';
import { Worker } from 'node:worker_threads';

const WATCHDOG = new URL('./watchdog.js', import.meta.url);
const FAILED = { code: 'task_failed', message: 'タスクの実行に失敗しました。' };
// 子の終了は自分への SIGKILL で行う（process.exit は使わない）。process.exit() は終了処理（見張りの thread の停止など）の途中で
// 止まることがあり、親のいない子が残った（数字と条件は docs/architecture.md の「子の寿命」）。
// 子には書き出すもの（ファイル・標準出力）が無いので、終了処理を省いても失うものは無い。
// IPC の送信の失敗と process の 'error'（親が消えたあとの EPIPE など）も die に流す。流さないと未捕捉の例外になり、Node の通常の終了処理（exit code 1）で終わる。
const die = () => process.kill(process.pid, 'SIGKILL');
const onSent = (err) => { if (err) die(); };

/**
 * @param {(name: string) => Function | null} lookup タスクの名前 → 関数（同期）
 * @param {{prepare?: () => Promise<unknown>}} [options] prepare は ready の前に済ませる準備（製品は形状カーネルの読み込み）。
 *   失敗したら ready を送らずに終了する（自分への SIGKILL。親は task_crashed）。終わらなければ ready は来ず、親の起動タイムアウトで task_unlimited。
 */
export function serveTasks(lookup, { prepare } = {}) {
  if (typeof process.send !== 'function') throw new Error('child_process.fork の子としてだけ起動できます。');
  let ready = false;
  // 親が落ちる・close するなど IPC が切れたら終了する（子を残さない）。
  process.on('disconnect', die);
  process.on('error', die);
  process.on('message', (msg) => {
    const id = msg?.id;
    // ready の前（準備が済む前）の件は実行しない。親は ready の後にだけ送るので、届くのは取り決めに反する場合だけ。
    if (!ready) {
      process.send({ id, ok: false, error: FAILED }, onSent);
      return;
    }
    try {
      const fn = typeof msg?.task === 'string' ? lookup(msg.task) : null;
      if (!fn) {
        process.send({ id, ok: false, error: { code: 'unknown_task', message: '未対応のタスクです。' } }, onSent);
        return;
      }
      const result = fn(msg.input);
      process.send({ id, ok: true, result }, onSent);
    } catch {
      process.send({ id, ok: false, error: FAILED }, onSent);
    }
  });
  // 親の消失の見張り（worker_thread）。立ち上がって（'online'）から ready を送る。立たなければ ready は来ず、親の起動タイムアウトで task_unlimited になる（fail closed）。
  // 見張りの thread は別の isolate なので、この子の heap_size_limit は変わらない。unref なので子の終了は妨げない。
  const watchdog = new Worker(WATCHDOG, { workerData: { ppid: process.ppid } });
  watchdog.unref();
  watchdog.on('error', die);
  const online = new Promise((resolve) => { watchdog.once('online', resolve); });
  const prepared = typeof prepare === 'function' ? Promise.resolve().then(prepare) : Promise.resolve();
  Promise.all([online, prepared]).then(() => {
    ready = true;
    // 親はこの heap_size_limit で、ヒープ上限が効いているかを確かめてから件を送る。
    process.send({ ready: true, heapLimit: getHeapStatistics().heap_size_limit }, onSent);
  }, die); // 準備（カーネルの読み込みなど）に失敗した子は、件を受けずに終了する。理由は出さない（親は task_crashed）
}
