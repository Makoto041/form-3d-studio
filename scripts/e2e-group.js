// 通しテスト（e2e）を 2 つの組に分けて走らせる。CI は組ごとに別のジョブで実行する（1 つのジョブでは 10 分の上限に収まらないため）。
// 組は、ファイルの数ではなく所要時間が近くなるように分けてある。node --test はファイルを同時に 3 本前後まで走らせ（4 コアのランナーで、既定は CPU 数 - 1 のはず。未確認）、
// 引数の順に取りかかるので、各組は所要の長いファイルから並べて、最後に長いファイルが 1 本だけ残る形を避けている。
// 実測（2026-12-16、手元で 1 ファイルずつ単独で走らせた秒。CI の spec 出力のファイル別の合計とも相対比が合う）:
//   a: gen-mesh-save 451 / gen-mesh-works 247 / model 76 / gen-restore-conflict 65 / compare 64 / static 39 / discard-race 31 = 973 秒
//   b: gen-ops 243 / flow 241 / gen-ops-conflict 198 / gen 105 / save-race 56 / save-race-server 54 / gen-assets-list 48 / open-race 28 = 973 秒
// 再配分の前は a 1121 / b 825 秒（CI の実測の所要: a 5 分 48 秒〜8 分 15 秒 / b 4 分 42 秒〜6 分 42 秒）。所要は日によって 1.4 倍ほど動く（ランナーの速さ）。
// CI の所要は手元の合計 x 0.34〜0.49 ほど（同時に走るため）。再配分後の見込みは、a・b とも 330〜480 秒。ジョブの上限 600 秒に対し、準備（通常 25〜40 秒）を足して余裕は 80〜230 秒。
// 後続の gen-mesh-restate（約 45 件。gen-mesh-works と同程度で手元 250 秒前後）を足すと、足した組は +85〜120 秒（遅い日は 565 秒前後、余裕 30 秒台）。
// その時点で 2 組では足りなくなるので、足す PR で組を増やす（必須チェックの名前の変更が要るため、本人の判断）。
// e2e/ にテストのファイルを足したら、ここのどちらかの組に入れる。入れ忘れは test/e2e-groups.test.js が落として知らせる。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GROUPS = Object.freeze({
  a: Object.freeze(['e2e/gen-mesh-save.test.js', 'e2e/gen-mesh-works.test.js', 'e2e/model.test.js', 'e2e/gen-restore-conflict.test.js', 'e2e/compare.test.js', 'e2e/static.test.js', 'e2e/discard-race.test.js']),
  b: Object.freeze(['e2e/gen-ops.test.js', 'e2e/flow.test.js', 'e2e/gen-ops-conflict.test.js', 'e2e/gen.test.js', 'e2e/save-race.test.js', 'e2e/save-race-server.test.js', 'e2e/gen-assets-list.test.js', 'e2e/open-race.test.js']),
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
