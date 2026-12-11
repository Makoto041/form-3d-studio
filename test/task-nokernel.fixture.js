// 試験専用: 製品の一覧（shared/tasks.js）を、形状カーネルを読み込まずに出す入口。
// カーネルが未初期化のとき、組み立て・書き出しのタスクが実行されない（task_failed）ことを確かめるため。
import { findTask } from '../shared/tasks.js';
import { serveTasks } from '../server/tasks/serve.js';

serveTasks(findTask);
