# PM 証跡集約（第1段、レビュー用）

## 目的
ChatGPT の定期実行で GitHub の取得処理が実行されず、CI/レビュー済み PR が滞留した。手動の GitHub 接続は成功するため、原因を断定せず、機械的な証跡の収集を AI の判断から切り離す。PM_POLICY 第7章のマージ権限・品質ゲートは一切変更しない。

## 構成
- scripts/pm-evidence.js: 既存の認証済み gh を使う読み取り専用コレクター。main SHA/CI、open PR、head、Draft、競合、当該 head の CI/Codex summary、未解決スレッドを JSON 化。独立レビューの内容・実画面・受入条件は PM が実際の証跡を確認する。出力は合格判定ではない。
- test/pm-evidence.test.js: 古い SHA、失敗、部分取得、不正/重複 marker、ページ欠落を検証。
- PM evidence (read only): main の workflow_dispatch のみ。GitHub の既存トークンを読み取り専用に制限し、PR のコードを実行せず、job summary に数値・状態のみ記録。外部送信、コメント投稿、ラベル、マージ、権限変更、秘密追加、定期起動は行わない。
- GitHub Actions の残り無料枠・請求停止設定は未確認。workflow_dispatch であっても無料範囲と追加課金禁止を確認するまで起動しない。自動スケジュールは別途設計・安全性レビューと費用確認後のみ。

## 使い方
既存の認証済み gh が使える環境で、レビュー済み main から node scripts/pm-evidence.js を実行する。新規トークンを発行しない。Actions の手動実行は無料枠の確認後に main を指定する。
取得不能・ページ上限（100件、PRは10件）・未知の値は unknown として扱う。取得時刻と main の変動を確認する。古い snapshot でマージしない。マージ前に必ず最新 main と対象 head、CI、独立レビュー/UX、スレッド、競合、依存、受入条件、停止状態を確認し、第7章の正規操作を実行する。

## 次の段階
1. 独立安全性レビュー、CI、Codex を通す。PM が作成した本PRを自己承認しない。
2. 既存の認証済み環境で実際に取得できること、失敗が可視化されることを検証。main と結果を照合する。
3. 定期運用の実処理が欠落する原因は未確定。証跡集約が成功しても自動マージの経路が直ったとはみなさない。GitHub 側のイベント連携、実行主体、停止条件、費用・権限を検証して別PRで導入する。既存の PM 定期運用と Claude bridge は維持し、品質条件・上限を緩和しない。

## キューの出力（段階 1）
PM が 1〜2 回の取得で判断対象を特定できるよう、収集結果から「PM キュー」（`form-pm-queue/1`）を直接出す。読み取りだけで、権限・ワークフロー・規則は変えない。引数なしの出力（schema 1）は従来のまま。

### 使い方
- `node scripts/pm-evidence.js --queue`: キューの JSON を標準出力に出す。
- `node scripts/pm-evidence.js --queue --overlay <path>`: 手で管理する追加情報（overlay）を重ねる。ファイルが読めない・JSON でないときは overlay なしで続け、`overlayIssues` に数える。
- PR のタイトル・ブランチ名・mergeable_state は既に取得している `pulls/<番号>` から、判断依頼と回答は Codex 用に取得済みの `issues/<番号>/comments` から読む（取得は増やさない）。コメントの本文・API のエラーは出力しない。

### 項目
- `schema`、`generatedAt`、`generator`、`authority`、`overlayIssues`（overlay で捨てた項目の件数）
- `main`: `sha`、`ci`、`ciRunId`、`changedDuringRead`
- `bridge`: 段階 1 では `{state:'UNKNOWN', reason:'not_collected'}` 固定（pm-bridge は呼ばない）
- `wip`: 未統合の `claude/` ブランチの PR 数と上限（2）
- `ownerStop`、`otherRequests[]`、`pipeline[]`、`ownerActions[]`: overlay の主張
- `pullRequests[]`（取得不能なら文字列 `'UNKNOWN'`）: `number`、`title`（120 文字まで）、`branch`、`head`、`base`、`draft`、`conflict`、`mergeableState`、`risk`（L/M/H/C、不正は UNKNOWN）と `riskBasis`、`ci` と `ciRunId`、`codex` と `codexCommentId`、`unresolvedThreads`（数値か `UNKNOWN`）、`independentReview`、`uxReview`、`dependsOn`、`pm.requests[]`、`next`、`blocked`、`claimed`（overlay 由来の項目名）、`gates`、`mergeCandidate`

### 状態値
`PASS` / `FAIL` / `PENDING` / `UNKNOWN` / `NOT_APPLICABLE`。取得できないものは `UNKNOWN` で、合格として扱わない。
- CI: 取得不能 `UNKNOWN`、未完了 `PENDING`、success `PASS`、それ以外の完了 `FAIL`。
- Codex: completed かつ未解決なし `PASS`、未解決あり `FAIL`、running / in_progress `PENDING`、それ以外 `UNKNOWN`。
- 競合: mergeable true `PASS`、false `FAIL`、null `UNKNOWN`。

### 判断依頼と回答
- 対象は `author_association` が `OWNER` のコメントだけ。コメントの**最初の空でない行**が `#`〜`######` の見出しで `PM_REQUEST` / `PM_DECISION` から始まるときだけ、依頼・回答として扱う（本文の途中・引用・コードブロック内は数えない）。ID（`FORM-…`）はその行から取り、直後が区切り（空白・`:`・`：`・`（`・`(`・行末）でなければそのコメントは無視する。回答は `PM_DECISION <ID>: APPROVE|REVISE|REJECT|HOLD`（それ以外は `UNKNOWN`。JSON ブロックの `decision` が見出しと食い違えば `UNKNOWN`）。
- 本文の最初の ```json ブロック 1 つだけを読む（`pm_request` / `pm_decision`）。依頼からは `head`（40 桁 hex）・`type`・`pr`、回答からは `head`・`request_comment` を読む。型が違う・壊れていれば項目は null。
- JSON ブロックの無い従来の書式（見出しだけ）の回答も、同じ ID の依頼に対応づける（head が取れないので `validity` は `UNKNOWN`、回答済みとして扱い、PM 宛ての再依頼は出さない）。新旧の書式が混在するときは最後の 1 件だけを採る。
- 同じ ID の依頼は最後のもの。回答は依頼よりコメント ID が大きいものだけを対応づけ、複数あれば最後のもの。`request_comment` が別の依頼を指す回答は対応づけない。コメントが 100 件以上、または配列でないときは `UNKNOWN`。
- 回答ごとに `validity`: 回答の `head` が PR の現在の head と一致で `CURRENT`、違えば `STALE`、head が無ければ `UNKNOWN`。古い head への承認を有効に見せない。

### gates と mergeCandidate
`gates` は `ci`、`codex`、`threads`、`conflict`、`mainCi`、`notDraft`、`independentReview`、`decisionCurrent`。
- `decisionCurrent`: 最新の依頼が `type: "merge"` かつ `pr` がその PR の番号で、回答が APPROVE かつ `CURRENT` のときだけ `PASS`。依頼なし・旧書式（`type` なし）・不明は `UNKNOWN`、未回答は `PENDING`、REVISE・REJECT・HOLD・別件の依頼・`STALE` は `FAIL`。
- `independentReview`: 独立レビューは機械では確かめられない。overlay の PASS（head が PR の現在の head と一致）は `CLAIMED` という値になり、`PASS` にはならない。PR の head が取れないときは `UNKNOWN`。
- `mergeCandidate`: `independentReview` が `CLAIMED`、ほかの gate がすべて `PASS`、かつ `candidateBlockers` が空のときだけ `true`。`candidateBlockers` の語は `owner_stop`（ownerStop が NOT_OBSERVED 以外）、`main_changed`（読み取り中に main が変わった・不明）、`risk_high`（H/C）、`risk_unknown`、`ux_fail`、`blocked`、`depends`。
- **`mergeCandidate` は機械的に分かる条件がそろったという印で、統合の許可ではない。`true` でも、独立レビューは PM が実物で確かめる。** 統合の前に、第7章の手順で最新の実物を取り直す。

### 注意
- キューはキャッシュで、承認や権限の正本ではない。`generatedAt` と head が実物と違えば捨てる。
- overlay は実装者側が書く主張（`claimed`）で、独立した証拠ではない。許可したキーだけを通し、未知のキー・型違い・長すぎる値（300 文字、配列は 30 件まで）は捨てて `overlayIssues` に数える。CI・Codex・スレッド・競合・head は overlay で上書きできない。`independentReview.head` が PR の現在の head と違えば（PR の head が取れないときも）`UNKNOWN` + `staleHead: true`（head 欠落は `headMissing: true`）に落とす。`next` は、未回答の依頼があれば計算結果（PM が回答する）を優先し、overlay の `next` は `claimedNext` として別に出す。`--overlay` の直後にパスが無ければ `overlayIssues` に 1 を数える。`prs` のキーは `^[1-9][0-9]{0,6}$` のみ。`title` は制御文字・双方向制御文字・バッククォート・`@` を取り除いて 120 文字で切る。
- PM・Claude・本人は同じアカウントで投稿するため、コメントの投稿者だけでは PM の承認を認証できない。JSON ブロックは対応づけの目印で、承認の証明ではない。
- スレッドは従来どおり GraphQL。使えない環境では `UNKNOWN` になる（正しい動作）。

段階 2〜4（関門チェック、ブランチ保護と auto-merge、事前承認の範囲内の L/M）の安全設計と受入条件は [pm-automation-design.md](pm-automation-design.md)（提案。未承認・未実装）。

## 依頼・判断の機械的な読み取り（追補）
実際のコメント（#69 の依頼 7771852637、その APPROVE 7775109964、条件つき APPROVE 7775142526、旧 HOLD 7767872602）を `test/fixtures/pm-evidence/` に固定し、回帰試験にした（秘密・個人情報なしを確認）。
- 誤認の原因: 依頼の `type` が大文字（`"MERGE"`）で、小文字だけを受けていたため `type` が null になり、統合の依頼として扱われず `decisionCurrent` が `UNKNOWN` になった。見出しの「HOLD の是正後」を判断と取り違える誤りは、既存の厳格な見出し判定で起きていなかった（試験で固定）。修正: `type` を小文字にそろえる（`merge` / `design` / `ci`。読めない語は null）。
- 追加した出力: 依頼の `supersedes`（`FORM-…` の ID だけ）と `supersededBy`（同じ PR で、より新しい依頼が名指しで置き換えたときだけ。置き換えられた依頼は注意事項から外れる）、判断の `conditions`（文字列の配列をそのまま。20 個・各 2000 文字まで。不正は `INVALID`。解釈も強制もしない）。
- 既存を再利用: 最新 head との照合は `decisionValidity` / `judgementValidity`、CI は `ciStatus`。`design` / `ci` の依頼は PR を持たず、統合の gate には入らない。

### 案（未実装）
- `conditions` の中の「CI run の成功後に再照合」などを機械的な待ち条件に変える案。文面の解釈が要るため実装しない（PM が読む）。
- 判断のない依頼ごとの一覧（種類別の件数）をキュー最上位に出す案。出力が大きくなるため見送り。
- 新しい workflow・権限・定期実行は足していない。実行主体・認証・無料枠の確認後に別途判断する。
- 条件つき APPROVE や `conditions` が `INVALID` の APPROVE を注意事項に出す案（現状は出ない。今回の差分の退行ではないため未実装）。
