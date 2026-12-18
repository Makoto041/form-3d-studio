// 通しテスト（e2e）を 3 つの組に分けて走らせる。CI は組ごとに別のジョブで実行する（1 つのジョブでは 10 分の上限に収まらないため）。
// 組は、ファイルの数ではなく所要時間が近くなるように分けてある。node --test（22 系で確認）は、引数の順ではなくパスの昇順にファイルへ取りかかり、
// 4 コアのランナーでは同時に 3 本まで走らせる。だから組の中の並べ順は所要に効かない（下の並びは読みやすさのためだけ）。
// 実測（2026-12-16、CI の 1 回の実行。同時に走らせたときのファイル別の合計秒）:
//   gen-ops 345 / gen-mesh-save 317 / flow 296 / gen-ops-conflict 217 / gen-mesh-works 197 / gen 146 / model 80 / save-race-server 76 /
//   gen-restore-conflict 75 / save-race 66 / gen-assets-list 57 / compare 54 / open-race 37 / static 36 / discard-race 28
// gen-mesh-restate（再保存。91 件）は 1 本で CI の実測 約 441 秒を占める（下限。これより短い組はできない）。
// 2026-12-18 の CI の実測（成功した main の実行。ログにファイル名はないため、試験名をファイルの中身と照らして、ファイルごとに試験の所要を足した。
// 件数は組ごとの合計と一致。同時に走らせたときの秒）: restate 441 / save 371 / approval 340 / ops 234 / flow 221 / works 182 / ops-conflict 145 / gen 108 /
//   model 78 / restore-conflict 71 / save-race 62 / save-race-server 60 / compare 51 / static 39 / assets-list 35 / open-race 29 / discard-race 25 / accept 12（合計 約 2507 秒、482 件）。
// 組の見込み（同時 3 本で長い順に積んだ、実測から推定した所要）: a 約 281 秒（151 件）/ b 約 441 秒（146 件。restate が決める）/ c 約 371 秒（185 件）。
// 作業量の合計は 834 / 835 / 835 秒にそろえた。2 組のときの実測は a 442 秒 / b 456 秒（試験の合計）で、遅い回は 1.2〜1.57 倍（10 分上限で取り消された回がある）。
// 組の増減には必須チェックの名前の変更（ブランチ保護）が要るため本人の判断（Issue #13）。承認済みの変更 FORM-CI-3GROUPS-01。
// 準備のやり直し（scripts/ci-browser-deps.sh。準備全体の上限は約 7 分 10 秒、内訳はスクリプトの冒頭）は、この見込みに含まない。
// e2e/ にテストのファイルを足したら、ここのどれかの組に入れる。入れ忘れは test/e2e-groups.test.js が落として知らせる。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GROUPS = Object.freeze({
  a: Object.freeze(['e2e/flow.test.js', 'e2e/gen-mesh-works.test.js', 'e2e/gen-ops-conflict.test.js', 'e2e/model.test.js', 'e2e/save-race.test.js', 'e2e/save-race-server.test.js', 'e2e/compare.test.js', 'e2e/gen-assets-list.test.js']),
  b: Object.freeze(['e2e/gen-mesh-restate.test.js', 'e2e/gen-approval.test.js', 'e2e/open-race.test.js', 'e2e/discard-race.test.js']),
  c: Object.freeze(['e2e/gen-mesh-save.test.js', 'e2e/gen-ops.test.js', 'e2e/gen.test.js', 'e2e/gen-restore-conflict.test.js', 'e2e/static.test.js', 'e2e/gen-accept.test.js']),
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
