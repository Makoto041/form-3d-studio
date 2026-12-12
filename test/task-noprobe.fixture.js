// 試験専用: 最初に起動された子だけが起動の知らせ（ready）を出さず、固まる入口。2 体目以降は普通に動く。
// 「起動を確かめられなかったら件を実行せず拒否し、次の割り当てでは新しい子で確かめ直す」ことを確かめるための入口。
// 状態は親（プールを持つ試験）の pid で決まる印のファイルに持つ（子の環境変数は空なので）。
import { existsSync, writeFileSync } from 'node:fs';
import { serveTasks } from '../server/tasks/serve.js';

// 印の場所は試験と同じ規則（/tmp 固定）。子の環境変数は空で tmpdir() が親と異なりうるため、tmpdir() は使わない。
const mark = `/tmp/form-task-noready-${process.ppid}`;
if (!existsSync(mark)) {
  writeFileSync(mark, '1');
  setInterval(() => {}, 1 << 30); // ready を出さずに生き続ける
} else {
  serveTasks((name) => (name === 'echo' ? (input) => input : null));
}
