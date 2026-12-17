// 通しテスト（e2e）を 3 つの組に分けて走らせる。CI は組ごとに別のジョブで実行する（1 つのジョブでは 10 分の上限に収まらないため）。
// 組は、ファイルの数ではなく所要時間が近くなるように分けてある。node --test（22 系で確認）は、引数の順ではなくパスの昇順にファイルへ取りかかり、
// 4 コアのランナーでは同時に 3 本まで走らせる。だから組の中の並べ順は所要に効かない（下の並びは読みやすさのためだけ）。
// 実測（2026-12-16、CI の 1 回の実行。同時に走らせたときのファイル別の合計秒）:
//   gen-ops 345 / gen-mesh-save 317 / flow 296 / gen-ops-conflict 217 / gen-mesh-works 197 / gen 146 / model 80 / save-race-server 76 /
//   gen-restore-conflict 75 / save-race 66 / gen-assets-list 57 / compare 54 / open-race 37 / static 36 / discard-race 28
// gen-mesh-restate（再保存。77 件）は CI での実測がなく、手元の所要の比から約 380 秒と見積もった（推定）。全ファイルの合計は約 2400 秒。
// 2 組では 1 組あたり約 400 秒が下限で、2026-12-17 に実行機が 1.2〜1.4 倍遅い回があり、全件合格でも 10 分上限（準備約 30 秒を含む）で取り消された
// （組 b 577 秒・562 秒、組 a 431 秒）。そこで 3 組にした。
// 「昇順に 3 本ずつ」で積んだ見込み（上の秒からの推定。再保存が 1 本で約 380 秒を占めるため、これより短い組はできない）:
//   a 約 345 秒（作業量の合計 803）/ b 約 296 秒（801）/ c 約 380 秒（803）。ファイル 16 本の全分け方を総当たりし、
//   見込みの最大が最小で、そのうえで作業量の合計が最も揃うものを選んだ。遅い回（1.4 倍）でも c は約 530 秒で、準備を足しても 600 秒に収まる見込み。
// 手元（CI とは別の環境）で各組を 1 回ずつ実行した実測: a 167 件 332 秒 / b 120 件 173 秒 / c 153 件 332 秒（計 440 件）。
// b が短いのは手元の実行機でのファイル別の比が CI と違うため。CI の実測は 3 組ではまだなく、上の見込みは推定のまま。組の増減には必須チェックの名前の変更（ブランチ保護）が要るため本人の判断（Issue #13）。
// e2e/ にテストのファイルを足したら、ここのどれかの組に入れる。入れ忘れは test/e2e-groups.test.js が落として知らせる。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GROUPS = Object.freeze({
  a: Object.freeze(['e2e/gen-ops.test.js', 'e2e/gen-mesh-save.test.js', 'e2e/gen-restore-conflict.test.js', 'e2e/save-race.test.js']),
  b: Object.freeze(['e2e/flow.test.js', 'e2e/gen-ops-conflict.test.js', 'e2e/gen-mesh-works.test.js', 'e2e/compare.test.js', 'e2e/open-race.test.js']),
  c: Object.freeze(['e2e/gen-mesh-restate.test.js', 'e2e/gen.test.js', 'e2e/model.test.js', 'e2e/save-race-server.test.js', 'e2e/gen-assets-list.test.js', 'e2e/static.test.js', 'e2e/discard-race.test.js']),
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
