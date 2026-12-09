// ワーカー側の共通処理。{id, task, input} を受け、lookup(task) の関数を呼んで {id, ok, ...} を返す。
// 一覧（lookup）は呼び出し側が渡す。製品は shared/tasks.js、試験は test/ のものを使う。
// エラーの message に入力の中身は入れない（固定の文言）。
import { getHeapStatistics } from 'node:v8';

export function serveTasks(port, lookup) {
  // 起動を親に知らせる。親はこの heap_size_limit で、ヒープ上限が効いているかを確かめてから件を送る。
  port.postMessage({ ready: true, heapLimit: getHeapStatistics().heap_size_limit });
  port.on('message', (msg) => {
    const id = msg?.id;
    try {
      const fn = typeof msg?.task === 'string' ? lookup(msg.task) : null;
      if (!fn) {
        port.postMessage({ id, ok: false, error: { code: 'unknown_task', message: '未対応のタスクです。' } });
        return;
      }
      const result = fn(msg.input);
      port.postMessage({ id, ok: true, result });
    } catch {
      port.postMessage({ id, ok: false, error: { code: 'task_failed', message: 'タスクの実行に失敗しました。' } });
    }
  });
}
