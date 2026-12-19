// タスクのプール（server/tasks/pool.js）を HTTP の経路から呼ぶときの、エラーの対応。
// プールのエラー（AppError。code は task_*）を、利用者向けの固定の日本語の文に直した AppError にする。
// 入力の中身・例外の文・パスは出さない（固定の文だけ）。
import { AppError } from '../errors.js';

const BUSY = '処理が混み合っています。しばらくしてからやり直してください。';
const TABLE = {
  task_busy: [503, BUSY],
  task_timeout: [504, '処理が時間内に終わらなかったため、中止しました。形を簡単にするか、操作を減らしてからやり直してください。'],
  task_out_of_memory: [500, 'この形は大きすぎるため、この操作を処理できませんでした。面の数を減らすか、操作を減らしてください。'],
  task_unlimited: [503, '形の処理を安全に実行できないため、実行しませんでした。'],
  task_closed: [503, '処理の受付を終了しています。'],
  task_crashed: [500, '形の処理が異常終了しました。'],
  task_cancelled: [409, '生成は取り消されました。'], // 499 は標準外。4xx（利用者側の操作の結果）で、画面が自動で再送しない種類として 409 を使う。
};
const FAILED = [500, '形の処理に失敗しました。'];

/** プールのエラーを HTTP のエラーにする。プールのエラーでないもの（想定外の例外）はそのまま返す。 */
export function taskHttpError(error) {
  if (!(error instanceof AppError) || typeof error.code !== 'string' || (!error.code.startsWith('task_') && error.code !== 'unknown_task')) return error;
  const known = TABLE[error.code];
  if (known) return new AppError(known[0], error.code, known[1]);
  return new AppError(FAILED[0], 'task_failed', FAILED[1]); // task_failed・unknown_task・task_bad_input
}

/** プールでタスクを実行する。失敗は taskHttpError で包んで投げる。 */
export async function runTask(tasks, name, input) {
  try {
    return await tasks.run(name, input);
  } catch (error) {
    throw taskHttpError(error);
  }
}
