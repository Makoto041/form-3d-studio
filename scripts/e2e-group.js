// 通しテスト（e2e）を 2 つの組に分けて走らせる。CI は組ごとに別のジョブで実行する（1 つのジョブでは 10 分の上限に収まらないため）。
// 組は、ファイルの数ではなく所要時間が近くなるように分けてある。node --test（22 系で確認）は、引数の順ではなくパスの昇順にファイルへ取りかかり、
// 4 コアのランナーでは同時に 3 本まで走らせる。だから組の中の並べ順は所要に効かない（下の並びは読みやすさのためだけ）。
// 実測（2026-12-16、CI の 1 回の実行。同時に走らせたときのファイル別の合計秒）:
//   gen-ops 345 / gen-mesh-save 317 / flow 296 / gen-ops-conflict 217 / gen-mesh-works 197 / gen 146 / model 80 / save-race-server 76 /
//   gen-restore-conflict 75 / save-race 66 / gen-assets-list 57 / compare 54 / open-race 37 / static 36 / discard-race 28
// 「昇順に 3 本ずつ」で積むと、下の分け方の見込みは a 351 秒 / b 362 秒（gen-ops-conflict を b に置いた分け方の実測は a 318 / b 430）。
// 見込みは 1 回の実測からの推定で、所要は日によって 1.4 倍ほど動く。ジョブの上限は 600 秒（準備は通常 20〜40 秒）。
// この余裕は、準備のやり直し（scripts/ci-browser-deps.sh。上限の合計は約 7 分 10 秒。内訳はスクリプトの冒頭）を含まない。やり直しが入った遅い日は、上限に届き得る。
// 後続の gen-mesh-restate（約 45 件）を足すと 2 組では余裕が足りなくなる見込みなので、足す PR で組を増やす（必須チェックの名前の変更が要るため、本人の判断）。
// e2e/ にテストのファイルを足したら、ここのどちらかの組に入れる。入れ忘れは test/e2e-groups.test.js が落として知らせる。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GROUPS = Object.freeze({
  a: Object.freeze(['e2e/gen-mesh-save.test.js', 'e2e/gen-ops-conflict.test.js', 'e2e/gen-mesh-works.test.js', 'e2e/model.test.js', 'e2e/gen-restore-conflict.test.js', 'e2e/compare.test.js', 'e2e/static.test.js', 'e2e/discard-race.test.js']),
  b: Object.freeze(['e2e/gen-ops.test.js', 'e2e/flow.test.js', 'e2e/gen.test.js', 'e2e/save-race.test.js', 'e2e/save-race-server.test.js', 'e2e/gen-assets-list.test.js', 'e2e/open-race.test.js']),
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
