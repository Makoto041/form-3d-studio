# Phase 6（モック段階）受入メモ

対象: main a5162ce（作成時は 0f1a25f。その後 #89 の統合を取り込み）＋ `claude/p6-gate-synthetic`（`test/p6-gate-synthetic.test.js`）＋ `claude/p6-egress-limits-tests`（`test/no-egress.test.js`、`test/gen-tasks-http.test.js` の取り込み上限の境界）。作成日 2026-12-19。
**このメモは PM の合否判定の材料で、受入済みの宣言ではない。** 判定: ○=証跡あり／△=一部／環境待ち。件数・CI の結果はこの文書に転記しない（PR・CI を参照）。ROADMAP.md 30 行目の要求を 19 項目に分けた。

| # | 項目 | 判定 | 証跡（ファイル・節） | 未検証・残り |
|---|---|---|---|---|
| 1 | #6→#8 の統合 | ○ | git 履歴（#6 → #8 → main 取り込み）、PROJECT_STATUS（B2-2・A2 の統合）、`test/gen-fail-closed.test.js`（プール必須・製品の起動で子が動く） | 順序の一覧は履歴から読む。順序そのものの試験は無い |
| 2 | モックの生成 | ○ | `e2e/gen-accept.test.js`、`test/server-gen.test.js`、`test/gen-tasks-http.test.js`（実際の子で生成→書き出し） | 実 API・実 iPhone は範囲外 |
| 3 | 編集（外部メッシュの決定論的操作） | ○ | `test/mesh-ops.test.js`、`test/task-mesh.test.js`、`e2e/gen-ops.test.js`、`test/gen-put-base.test.js`、`e2e/gen-ops-conflict.test.js` | 面 40 万の重い操作は old 256MB で `task_out_of_memory`（本人判断待ち）。実生成モデルでは未測定 |
| 4 | STL/GLB 出力 | ○ | `e2e/gen-accept.test.js`（STL の長さ・三角形数・外寸、GLB の構造、再書き出しが同一バイト）、`test/mesh.test.js`、`test/gen-export-token.test.js`、`test/task-mesh.test.js` | 共有シート・Bambu Studio で開く確認は環境待ち |
| 5 | 資産一覧・再表示 | ○ | `test/gen-assets-list.test.js`、`e2e/gen-assets-list.test.js`、`e2e/gen-accept.test.js` | 削除・名前変更・ページ送りは無い。実 iPhone 未 |
| 6 | 確定版の作品/版保存と再編集 | ○ | `test/gen-confirm.test.js`、`test/gen-fail-closed.test.js`、`test/mesh-works-save.test.js`、`test/mesh-works-history.test.js`、`e2e/gen-mesh-save.test.js`、`e2e/gen-mesh-works.test.js` | 複数端末・複数プロセスの同時操作は未検証。DB 破損時の既知の制約は PROJECT_STATUS に明記 |
| 7 | 来歴表示 | ○ | `test/gen-provenance-view.test.js`、`e2e/gen-provenance.test.js` | メモ・モデル名・実費・ライセンスの表示は未実装 |
| 8 | 見積→明示承認→模擬実行 | ○ | `test/gen-quotes.test.js`、`test/gen-approval-store.test.js`、`test/gen-quote-view.test.js`、`test/sim-ledger.test.js`、`e2e/gen-approval.test.js`、`e2e/gen-approval-2.test.js`、`test/gen-job-lookup.test.js` | 通しの `e2e/gen-accept.test.js` に承認の段は無い（承認は上の別ファイルで担保） |
| 9 | 予算制御 | ○ | `test/gen-quotes.test.js`、`test/sim-ledger.test.js`、`test/provider.test.js`、`test/server.test.js` | 実 API の課金の実測は環境待ち。月 $20 の運用は未 |
| 10 | 異常入力 | ○ | `test/mesh.test.js`、`test/intake-corpus.test.js`、`test/intake-truncation.test.js`、`test/server-gen.test.js`（面・頂点の境界）、`test/gen-tasks-http.test.js`（取り込み上限の境界。HTTP・実際の子） | 「32MiB+1」は子に送る前に親で断られる（P3-5）。32MiB ちょうどは空白で埋めた軽いデータ。計算量の増幅は項目 17 の P2-1・P2-2 |
| 11 | 自己交差 | ○ | `test/mesh-intersect.test.js`、`test/mesh-self-intersect-report.test.js`、`test/server-gen-intersect.test.js`、`test/gen-self-intersect-tasks.test.js` | 設計モデルには未適用（本人の決定）。実生成モデルでの割合・40 万面の時間とメモリは未測定 |
| 12 | 隔離資源上限（ヒープ・時間・同時数） | ○（ヒープ外は補助監視まで） | `server/config.js`、`test/task-pool.test.js`、`test/task-rss.test.js`、`test/task-procmem.test.js`、`test/gen-tasks-http.test.js`、`docs/architecture.md` | OS による強制は環境待ち（項目 15・18）。同時数の既定は子 1・待ち行列 16 |
| 13 | 回帰テスト | ○ | `.github/workflows/ci.yml`、`test/e2e-groups.test.js`、`qa/issue62/` | main の最終件数は CI のログを参照（ここには転記しない） |
| 14 | 実 API・実課金なし | ○ | `test/no-egress.test.js`（鍵なしの起動と模擬の生成〜書き出しで、localhost 以外への接続 0 件。親の入口を計測）、`test/provider.test.js`、`test/server.test.js`、`test/static-site.test.js`、`ci.yml`（シークレット参照なし） | **子プロセス・worker_thread の中の通信は未計測**（試験の冒頭に明記。子に通信を足す変異は検出されなかった。P3-2） |
| 15 | OS 強制メモリ上限の設計 | △ | `docs/deploy.md` 7.1〜7.3、`compose.memlimit.example.yaml`、`compose.memtest.example.yaml`、`docs/architecture.md`（段階①〜③） | 実環境の手順 A〜D は環境待ち。**手順 D（親子が同じ cgroup のとき）は実環境ゲートの項目で、モック段階の完了条件ではない。未設計・未検証** |
| 16 | 合成の異常系（親の継続・停止/回収・確定版不変・復旧・失敗時出力拒否） | ○（補う試験あり） | `test/p6-gate-synthetic.test.js`（確定版を持つ 1 つのサーバーに、ヒープ外超過・ヒープ超過・時間切れ・待ち行列あふれ・子の異常終了・壊れた入力を順に当てる）。補う試験: `test/task-rss-http.test.js`（検査・書き出しの段階の失敗、DB 不変、別 pid の子で回復）、`test/gen-self-intersect-tasks.test.js`（検査を行えなければ書き出さない）、`test/task-mesh.test.js`、`test/gen-fail-closed.test.js` | 通しが異常を当てるのは最初のタスク（組み立て）が中心（P3-1）。RSS 超過は試験用の子で起こしている（P3-3）。ヒープ超過は V8 の挙動に依存し Node 24 では未確認（P3-4）。OS 強制下の動作は環境待ち |
| 17 | 独立安全性レビューの記録 | ○（条件つき） | 下の「独立安全性レビュー」 | 条件 3 点の対応と PM の判定 |
| 18 | OS 上限を掛けられない場合の理由と未検証範囲 | ○ | `docs/deploy.md` 7.6（この環境の実測: Docker デーモン無し、cgroup v1 の配置、`prlimit` の有無）、7.5 | `prlimit --as` が V8/WASM で誤停止するかは未実測（見込みのまま） |
| 19 | 未対応・未測定の明示 | ○ | `PROJECT_STATUS.md`（未検証・是正バックログ）、`docs/deploy.md` 7.5、本メモの末尾 | 散在しているので、最終一覧は PROJECT_STATUS を正とする |

## 独立安全性レビュー（項目 17）

- 実施: 2026-12-19。対象は main 0f1a25f と上の 2 つの枝。実装・テスト作成とは別の担当。コードは変えず、変異は作業用のコピーの上だけで行った。
- 判定: **条件つき合格**。P0/P1 なし。5 つの性質（親の継続・停止/回収・確定版不変・正常処理復旧・失敗時出力拒否）は、既存の制限の下で実装と試験が成り立つ。
- 条件 3 点: (1) 開発環境で OS 上限を掛けなかった理由と実測の事実の記録（`docs/deploy.md` 7.6 に記録）。手順 D はモック段階の完了条件ではないと明記。(2) 2 つの証跡の枝の統合と CI の通過、このレビューの記録先と PM の判定を残す。(3) P2-1・P2-2 を、6.5/7B より前に直す項目として backlog に載せる（PROJECT_STATUS の是正バックログに記載）。
- 指摘（詳細な再現方法は書かない）:

| 種類 | 内容 | 対処の状態 |
|---|---|---|
| P2-1 | 外部メッシュの解析の計算量に上限が無い箇所（1） | 外部メッシュの解析の計算量に上限を置く。別の枝で対応中、6.5/7B より前に直す |
| P2-2 | 外部メッシュの解析の計算量に上限が無い箇所（2） | 同上 |
| P2-3 | OS 上限を掛けない理由の記録が無い | 対応済み（`docs/deploy.md` 7.6） |
| P3-1 | 通しの異常は最初のタスクが中心 | 対応済み（`test/p6-gate-synthetic.test.js` が検査・書き出しの段階にも時間切れと子の異常終了を当てる） |
| P3-2 | `no-egress` は子を計測していない | 対応済み（`test/child-no-egress.test.js`: 子が読み込む範囲に通信・子プロセス・動的な読み込みが無いことをソースの走査で固定。実行時の計測ではない） |
| P3-3 | RSS 超過は試験用の子で起こしている | 対応済み（製品の子の RSS 超過を通しで起こす段を追加。`/proc` の無い環境では飛ばす） |
| P3-4 | ヒープ超過は V8 の挙動に依存、Node 24 で未確認 | 一部対応（子が捨てられたことを判定するようにした。Node 24 は未確認） |
| P3-5 | 32MiB+1 は子に送る前に親で断られる | 対応済み（題名を実態に合わせた。重い実データの境界は未実施） |
| P3-6 | 親の 512MB の見積もりに、待ち行列の入力と親内の設計モデルの形状処理が無い | `docs/deploy.md` 7.5 の実測項目に追加 |

- このレビューはテストの通過や印刷の成功の証明ではない。repair・intersect・asset の検証器は深く読んでいない。

## 環境待ち・判定

- 環境待ち: 実環境（Debian + Docker、cgroup v2）での手順 A〜D、実機 iPhone/Safari、Bambu Studio での確認、実 API・実課金・実生成モデルの出力での実測。
- 実環境ゲート未達では、6.5 の実利用者ファイル取込と 7B–7D の実生成外部メッシュ処理は不可（ROADMAP の原文のとおり）。
- このメモは PM の合否判定の材料で、**受入済みの宣言ではない**。合否は独立安全性レビューの条件の対応を見たうえで PM が判定する。
