// 通しテスト（e2e）を 2 つの組に分けて走らせる。CI は組ごとに別のジョブで実行する（1 つのジョブでは 10 分の上限に収まらないため）。
// 組は、ファイルの数ではなく所要時間が近くなるように分けてある。node --test（22 系で確認）は、引数の順ではなくパスの昇順にファイルへ取りかかり、
// 4 コアのランナーでは同時に 3 本まで走らせる。だから組の中の並べ順は所要に効かない（下の並びは読みやすさのためだけ）。
// 実測（2026-12-16、CI の 1 回の実行。同時に走らせたときのファイル別の合計秒）:
//   gen-ops 345 / gen-mesh-save 317 / flow 296 / gen-ops-conflict 217 / gen-mesh-works 197 / gen 146 / model 80 / save-race-server 76 /
//   gen-restore-conflict 75 / save-race 66 / gen-assets-list 57 / compare 54 / open-race 37 / static 36 / discard-race 28
// gen-mesh-restate（再保存。77 件）は CI での実測がまだなく、手元の所要の比から約 380 秒と見積もった（推定）。
// gen-accept（Phase 6 の受入の通し 1 本。2 件）は CI での実測がまだなく、手元（4 コア・単独）で約 7 秒（3 回とも 6.7〜7.0 秒。CPU を 2 本占有しても 7.3〜7.8 秒）。
// 同時に 3 本走る CI では 2 倍ほどと見て約 15 秒と見積もり、軽い a に入れた（推定）。これで全体は 17 ファイル。
// 「昇順に 3 本ずつ」で積むと、下の分け方の見込みは a 約 410 秒 / b 約 415 秒。全ファイルの合計は約 2415 秒で、2 組・同時 3 本では
// 1 組あたり約 400 秒が下限（これより良い分け方はない）。再保存を足す前は約 340〜360 秒だった。
// 見込みは 1 回の実測からの推定で、所要は日によって 1.4 倍ほど動く（遅い回は a 約 560 秒 / b 約 580 秒）。ジョブの上限は 600 秒で、
// 準備（通常 20〜40 秒）を含めると、遅いランナーを引いた回は上限を超え得る。組を増やせば余裕は戻るが、必須チェックの名前の変更が要るため本人の判断（Issue #13）。
// 準備のやり直し（scripts/ci-browser-deps.sh。1 回目が時間切れなら約 2 分が加わる。準備全体の上限は約 7 分 10 秒、内訳はスクリプトの冒頭）は、この見込みに含まない。
// やり直しが入ると、遅い日でなくても上限に近づき、届き得る。
// e2e/ にテストのファイルを足したら、ここのどちらかの組に入れる。入れ忘れは test/e2e-groups.test.js が落として知らせる。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GROUPS = Object.freeze({
  a: Object.freeze(['e2e/gen-ops.test.js', 'e2e/gen-mesh-save.test.js', 'e2e/gen-mesh-works.test.js', 'e2e/model.test.js', 'e2e/save-race-server.test.js', 'e2e/gen-restore-conflict.test.js', 'e2e/gen-assets-list.test.js', 'e2e/compare.test.js', 'e2e/gen-accept.test.js']),
  b: Object.freeze(['e2e/gen-mesh-restate.test.js', 'e2e/flow.test.js', 'e2e/gen-ops-conflict.test.js', 'e2e/gen.test.js', 'e2e/save-race.test.js', 'e2e/open-race.test.js', 'e2e/static.test.js', 'e2e/discard-race.test.js']),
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
