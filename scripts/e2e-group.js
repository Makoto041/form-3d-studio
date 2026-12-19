// 通しテスト（e2e）を 3 つの組に分けて走らせる。CI は組ごとに別のジョブで実行する（1 つのジョブでは 10 分の上限に収まらないため）。
// 組は、ファイルの数ではなく所要時間が近くなるように分けてある。node --test（22 系で確認）は、引数の順ではなくパスの昇順にファイルへ取りかかり、
// 4 コアのランナーでは同時に 3 本まで走らせる。だから組の中の並べ順は所要に効かない（下の並びは読みやすさのためだけ）。
// 実測（2026-12-16、CI の 1 回の実行。同時に走らせたときのファイル別の合計秒）:
//   gen-ops 345 / gen-mesh-save 317 / flow 296 / gen-ops-conflict 217 / gen-mesh-works 197 / gen 146 / model 80 / save-race-server 76 /
//   gen-restore-conflict 75 / save-race 66 / gen-assets-list 57 / compare 54 / open-race 37 / static 36 / discard-race 28
// 2026-12-18 の CI の実測（成功した main の実行。ログにファイル名はないため、試験名をファイルの中身と照らして、ファイルごとに試験の所要を足した。
// 件数は組ごとの合計と一致。同時に走らせたときの秒）: gen-mesh-restate 441（91 件）/ gen-mesh-save 371（74 件）/ approval 340 / ops 234 / flow 221 / works 182 /
//   ops-conflict 145 / gen 108 / model 78 / restore-conflict 71 / save-race 62 / save-race-server 60 / compare 51 / static 39 / assets-list 35 / open-race 29 / discard-race 25 / accept 12（合計 約 2507 秒、482 件）。
// 1 つのファイルの中の試験は直列に走るので、1 本で 355 秒（遅い回の 1.6 倍 + 30 秒が 10 分上限に収まる目安）に近いか超えるファイルがあると、どう配っても組の所要は下がらない。
// そこで gen-mesh-restate・gen-mesh-save・gen-approval を、所要がほぼ半々になる位置で 2 つずつに分けた（試験の中身は同じ。移しただけ。共通の補助は gen-mesh-save-helpers.js・gen-approval-helpers.js）。
// 分けたあとの所要（同じ実測から）: restate 216（42 件）/ restate-2 226（49 件）/ save 162（34 件）/ save-2 210（40 件）/ approval 170（21 件）/ approval-2 170（19 件）。
// 組の見込み（同時 3 本・パスの昇順に取りかかる想定で積んだ所要。通常時 → 遅い回の 1.6 倍 + 30 秒）:
//   a 267 秒 → 457 秒（123 件）/ b 270 秒 → 462 秒（192 件）/ c 307 秒 → 521 秒（167 件）。いずれも 10 分（600 秒）以内。
//   c が最大なのは、残りのファイルの所要（1 本 170〜234 秒）では 3 本の積み方に端数が出るため（簡易シミュレーションで探した最小。長い順に積んでも 307 秒）。
// 2 組のときの実測は a 442 秒 / b 456 秒（試験の合計）で、遅い回は 1.2〜1.57 倍（10 分上限で取り消された回がある）。
// 組の増減には必須チェックの名前の変更（ブランチ保護）が要るため本人の判断（Issue #13）。承認済みの変更 FORM-CI-3GROUPS-01。
// 準備のやり直し（scripts/ci-browser-deps.sh。準備全体の上限は約 7 分 10 秒、内訳はスクリプトの冒頭）は、この見込みに含まない。
// e2e/ にテストのファイルを足したら、ここのどれかの組に入れる。入れ忘れは test/e2e-groups.test.js が落として知らせる。
// gen-provenance（来歴の再表示。4 件）は CI での実測がまだなく、手元で単独 69 秒（実測、1 回）。3 組にした直後の CI の実測（1 回。試験の段の秒: a 266 / b 411 / c 377）で最小だった a に入れた（a は 127 件。足したあとの CI の所要は未計測）。
// gen-mesh-restate-3（foreign のあとの「同じか確かめる」。FS1〜FS19、21 本の実行。手元では未計測で、CI の実測はまだない）は、restate-2（226 秒・49 件）に足すと 1 本の上限の目安（355 秒）に近づくため別のファイルにし、見込みが最小の a に入れた（a は 267 秒の見込みで、足した分の所要は未計測）。
// 2026-12-19 の再配分（組の数・試験の件数・判定・時間上限は変えていない。ファイルを組の間で移しただけ）: 成功した CI の実行 8 本（24 ジョブ）のログから、
// ファイルごとの所要（同時 3 本のときの秒。中央値 / 最大）を取り直した: restate-2 286 / 384、ops 280 / 362、flow 267 / 308、restate 249 / 293、save-2 234 / 305、works 216 / 295、approval-2 205 / 226。
// restate-3 は実測 1 回（189 秒）。準備の固定費は中央値 28.5 秒（23〜58 秒）。ばらつきはジョブ単位の速さの差（係数 0.74〜1.33）で、特定のファイルが遅い回は見当たらない。
// 再配分前は a に長いファイルが偏り、restate-3 を足した回で a が 526 秒だった。再配分後の見込み（試験の段。中央値の重みで模擬）: a 352 / b 353 / c 354 秒。
// 実測で最悪の係数 1.33 と固定費 30〜56 秒を足すと、最大の組は約 500〜526 秒（上限 600 秒以内。再配分後の CI の実測はまだない）。
// 全体の重み（約 3140 秒）を 3 組・同時 3 本で割ると 349 秒で、これ以上は配り方では下がらない。試験をさらに足すときは 4 組目（必須チェックの追加＝本人の作業）を先に決める（Issue #13）。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GROUPS = Object.freeze({
  a: Object.freeze(['e2e/flow.test.js', 'e2e/gen-mesh-save-2.test.js', 'e2e/gen-mesh-restate-3.test.js', 'e2e/gen-ops-conflict.test.js', 'e2e/gen-restore-conflict.test.js', 'e2e/save-race.test.js', 'e2e/discard-race.test.js', 'e2e/gen-accept.test.js']),
  b: Object.freeze(['e2e/gen-mesh-restate.test.js', 'e2e/gen-approval-2.test.js', 'e2e/gen-approval.test.js', 'e2e/gen-mesh-save.test.js', 'e2e/save-race-server.test.js', 'e2e/compare.test.js', 'e2e/gen-assets-list.test.js', 'e2e/gen-provenance.test.js', 'e2e/open-race.test.js']),
  c: Object.freeze(['e2e/gen-ops.test.js', 'e2e/gen-mesh-restate-2.test.js', 'e2e/gen-mesh-works.test.js', 'e2e/gen.test.js', 'e2e/model.test.js', 'e2e/static.test.js']),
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
