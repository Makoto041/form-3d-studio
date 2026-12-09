// 別スレッド（server/tasks/）で実行してよい処理の固定の一覧。名前 → 純粋な関数。
// 任意のコード・モジュールのパスは受け付けない。名前はこの一覧との照合だけで解決する。
// ブラウザでも読めるよう、Node の API は使わない。入力・出力は構造化複製できるデータだけ。
import { checkMesh } from './mesh/check.js';

const TASKS = Object.freeze({
  // 往復の確認用。入力をそのまま返す。
  echo: (input) => input,
  // 数える処理の例（試験用）。0 から n までの和。
  sum: (input) => {
    const n = input?.n;
    if (!Number.isInteger(n) || n < 0 || n > 1e9) throw new TypeError('invalid input');
    let total = 0;
    for (let i = 0; i <= n; i++) total += i;
    return total;
  },
  // 既存の純粋な関数を包んだ例: メッシュの検査。入力は { mesh: {v, f} }。
  'mesh.check': (input) => checkMesh(input.mesh),
});

const NAMES = Object.freeze(Object.keys(TASKS));

export const taskNames = () => NAMES;

/** 一覧にある名前だけを関数に解決する（継承されたプロパティ名は拒否）。無ければ null。 */
export function findTask(name) {
  return typeof name === 'string' && Object.hasOwn(TASKS, name) ? TASKS[name] : null;
}
