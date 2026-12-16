// 通しテスト（e2e）を 2 つの組に分けて走らせる。CI は組ごとに別のジョブで実行する（1 つのジョブでは 10 分の上限に収まらないため）。
// 組は、ファイルの数ではなく所要時間が近くなるように分けてある（main の CI の実測: flow 168 秒 / gen-ops 98 / gen 97 / model 64 / compare 37 / static 34）。
// gen-mesh-save（通常の保存）と gen-mesh-restate（再保存）は、1 つのファイルでは約 330 秒（110 件）かかり組 a の所要時間を決めていたので分けた（分割後の手元の実測: a 249 秒・b 266 秒。restate は 45 件、save は 65 件）。restate を b に置いたのは、a に戻すと a が再び 400 秒近くになるため。
// e2e/ にテストのファイルを足したら、ここのどちらかの組に入れる。入れ忘れは test/e2e-groups.test.js が落として知らせる。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GROUPS = Object.freeze({
  a: Object.freeze(['e2e/flow.test.js', 'e2e/compare.test.js', 'e2e/static.test.js', 'e2e/gen-assets-list.test.js', 'e2e/gen-mesh-works.test.js', 'e2e/discard-race.test.js', 'e2e/gen-mesh-save.test.js', 'e2e/gen-approval.test.js']),
  b: Object.freeze(['e2e/gen-ops.test.js', 'e2e/gen-ops-conflict.test.js', 'e2e/gen-restore-conflict.test.js', 'e2e/gen.test.js', 'e2e/model.test.js', 'e2e/open-race.test.js', 'e2e/save-race.test.js', 'e2e/save-race-server.test.js', 'e2e/gen-mesh-restate.test.js']),
});

// npm run e2e（package.json）と同じ指定。食い違いは test/e2e-groups.test.js が落として知らせる
export const NODE_ARGS = Object.freeze(['--disable-warning=ExperimentalWarning', '--test', '--test-reporter=spec']);

function main(argv) {
  const name = argv[0];
  const files = Object.hasOwn(GROUPS, name) ? GROUPS[name] : null;
  if (argv.length !== 1 || !files || files.length === 0) {
    console.error(`使い方: node scripts/e2e-group.js <${Object.keys(GROUPS).join('|')}>`);
    return 1;
  }
  const root = fileURLToPath(new URL('..', import.meta.url));
  // 違いは対象のファイルだけ
  const run = spawnSync(process.execPath, [...NODE_ARGS, ...files], { cwd: root, stdio: 'inherit' });
  // 子が信号で終わった・起動できなかったときも、成功にしない
  return run.status === 0 ? 0 : (run.status ?? 1);
}

// 直接起動されたときだけ走らせる（テストからの import では走らせない）。リンク経由の起動でも見分けられるよう、実体のパスで比べる
const invoked = (() => { try { return realpathSync(process.argv[1]); } catch { return null; } })();
if (invoked === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
