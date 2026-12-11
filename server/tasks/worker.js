// 子プロセスの入口（製品）。shared/tasks.js の固定の一覧だけを実行する。pool.js が child_process.fork で起動する。
// 形状カーネル（WASM）を読み込み終えてから ready を送る。未初期化のまま件を受けると、立体として受け取れるかの確認
// （shared/mesh/solid.js の acceptedAsSolid）が null を返して kernel_rejected の門が黙って外れるため。
// 読み込みに失敗した子は ready を送らずに終了する（親は task_crashed。件は実行されない）。
import { loadKernel } from '../../shared/kernel.js';
import { findTask } from '../../shared/tasks.js';
import { serveTasks } from './serve.js';

serveTasks(findTask, { prepare: loadKernel });
