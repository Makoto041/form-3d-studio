// 通しテスト（e2e）を 2 つの組に分けて走らせる。CI は組ごとに別のジョブで実行する（1 つのジョブでは 10 分の上限に収まらないため）。
// 組は、ファイルの数ではなく所要時間が近くなるように分けてある。node --test（22 系で確認）は、引数の順ではなくパスの昇順にファイルへ取りかかり、
// 4 コアのランナーでは同時に 3 本まで走らせる。だから組の中の並べ順は所要に効かない（下の並びは読みやすさのためだけ）。
// 実測（2026-12-16、CI の 1 回の実行。同時に走らせたときのファイル別の合計秒）:
//   gen-ops 345 / gen-mesh-save 317 / flow 296 / gen-ops-conflict 217 / gen-mesh-works 197 / gen 146 / model 80 / save-race-server 76 /
//   gen-restore-conflict 75 / save-race 66 / gen-assets-list 57 / compare 54 / open-race 37 / static 36 / discard-race 28
// gen-mesh-restate（再保存。77 件）は CI での実測がまだなく、手元の所要の比から約 380 秒と見積もった（推定）。
// 「昇順に 3 本ずつ」で積むと、費用承認を足す前の分け方（main の d918922 まで）の見込みは a 約 400 秒 / b 約 415 秒だった。全ファイルの合計は約 2400 秒で、2 組・同時 3 本では
// 1 組あたり約 400 秒が下限（これより良い分け方はない）。再保存を足す前は約 340〜360 秒だった。
// 2026-12-17 に、このブランチ（費用承認 gen-approval を含む）で各ファイルを 1 本ずつ単独で走らせた秒（手元 1 回）:
//   gen-mesh-restate 326 / gen-mesh-save 303 / gen-approval 179 / gen-ops 179 / gen-mesh-works 161 / flow 140 / gen-ops-conflict 109 / gen 87 /
//   gen-restore-conflict 58 / model 58 / save-race-server 46 / compare 38 / save-race 37 / static 28 / open-race 24 / gen-assets-list 22 / discard-race 17（合計 1812）
// 単独の秒の合計を半分（約 906）ずつにしたのが下の分け方（a 906 秒・236 件 / b 906 秒・233 件）。同時に走らせたときの CI の秒とは比が違うので、CI で確かめて直す。
// 2026-12-18 に未確定の承認の是正で gen-approval が 29 → 31 件になり、単独で 210 秒（手元 1 回）だった。b は約 937 秒・235 件の見込み（推定。組は変えていない）。
// 2026-12-18 に押し間違いの防ぎ・承認した指示の表示・照合の分類の試験（26〜30）を足し、gen-approval は 36 件になった。単独で 238 秒（手元 1 回。画像を撮る設定〔2 倍の解像度〕のとき。撮らない設定は未計測）。b は約 965 秒・240 件の見込みになるため、static（28 秒）を a へ移して a 約 934 秒 / b 約 937 秒にそろえた（推定。件数・試験の中身は変えていない）。
// 2026-12-18 に猶予の見た目・320×568 の主操作の位置の試験（31）を足し、gen-approval は 37 件になった（単独で 231 秒、手元 1 回。画像を撮らない設定。a・b の組は変えていない）。
// 2026-12-18 に、提案の取得中に照合を押したあとの「提案に戻る」の試験（32。no_job と通信断の 2 通り）を足し、gen-approval は 38 件になった（組は変えていない。所要は未計測）。
// 2026-12-18 に、未確定を照合せずに「提案に戻る」・手放す試験（33）を足し、gen-approval は 39 件になった（単独で 231〜248 秒、手元 2 回。組は変えていない）。
// 2026-12-18 に、成立後に組み立てが 1 度失敗して記憶されたときの「結果を受け取り直す」（照合 + 明示の再検査。試験 24b）を足し、gen-approval は 40 件になった（単独で 240 秒、手元 1 回。組は変えていない）。
// gen-accept（Phase 6 の受入の通し 1 本。2 件）は CI での実測がまだなく、手元（4 コア・単独）で約 7 秒。同時に 3 本走る CI では 2 倍ほどと見て約 15 秒と見積もり、a に入れた（推定。a は 245 件になる）。
// gen-provenance（来歴の再表示。4 件）は CI での実測がまだなく、手元で単独 69 秒（実測、1 回）。a に入れた。
// 見込みは 1 回の実測からの推定で、所要は日によって 1.4 倍ほど動く（遅い回は a 約 560 秒 / b 約 580 秒）。ジョブの上限は 600 秒で、
// 準備（通常 20〜40 秒）を含めると、遅いランナーを引いた回は上限を超え得る。組を増やせば余裕は戻るが、必須チェックの名前の変更が要るため本人の判断（Issue #13）。
// 準備のやり直し（scripts/ci-browser-deps.sh。1 回目が時間切れなら約 2 分が加わる。準備全体の上限は約 7 分 10 秒、内訳はスクリプトの冒頭）は、この見込みに含まない。
// やり直しが入ると、遅い日でなくても上限に近づき、届き得る。
// e2e/ にテストのファイルを足したら、ここのどちらかの組に入れる。入れ忘れは test/e2e-groups.test.js が落として知らせる。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GROUPS = Object.freeze({
  a: Object.freeze(['e2e/gen-mesh-restate.test.js', 'e2e/gen-mesh-save.test.js', 'e2e/gen-mesh-works.test.js', 'e2e/gen-restore-conflict.test.js', 'e2e/model.test.js', 'e2e/static.test.js', 'e2e/gen-accept.test.js', 'e2e/gen-provenance.test.js']),
  b: Object.freeze(['e2e/gen-ops.test.js', 'e2e/gen-approval.test.js', 'e2e/flow.test.js', 'e2e/gen-ops-conflict.test.js', 'e2e/gen.test.js', 'e2e/save-race-server.test.js', 'e2e/compare.test.js', 'e2e/save-race.test.js', 'e2e/open-race.test.js', 'e2e/gen-assets-list.test.js', 'e2e/discard-race.test.js']),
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
