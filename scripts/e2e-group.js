// 通しテスト（e2e）を 2 つの組に分けて走らせる。CI は組ごとに別のジョブで実行する（1 つのジョブでは 10 分の上限に収まらないため）。
// 組は、ファイルの数ではなく所要時間が近くなるように分けてある（main の CI の実測: flow 168 秒 / gen-ops 98 / gen 97 / model 64 / compare 37 / static 34）。
// e2e/ にテストのファイルを足したら、ここのどちらかの組に入れる。入れ忘れは test/e2e-groups.test.js が落として知らせる。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const GROUPS = Object.freeze({
  a: Object.freeze(['e2e/flow.test.js', 'e2e/compare.test.js', 'e2e/static.test.js']),
  b: Object.freeze(['e2e/gen-ops.test.js', 'e2e/gen.test.js', 'e2e/model.test.js']),
});

function main(argv) {
  const name = argv[0];
  const files = Object.hasOwn(GROUPS, name) ? GROUPS[name] : null;
  if (argv.length !== 1 || !files || files.length === 0) {
    console.error(`使い方: node scripts/e2e-group.js <${Object.keys(GROUPS).join('|')}>`);
    return 1;
  }
  const root = fileURLToPath(new URL('..', import.meta.url));
  // npm run e2e と同じ指定。違いは対象のファイルだけ
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', '--test-reporter=spec', ...files], { cwd: root, stdio: 'inherit' });
  // 子が信号で終わった・起動できなかったときも、成功にしない
  return run.status === 0 ? 0 : (run.status ?? 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
