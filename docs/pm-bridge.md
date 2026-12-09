# PM 連携（ChatGPT ⇄ GitHub ⇄ Claude Code）

ChatGPT を PM、Claude Code を開発オーケストレーターとして、GitHub の Issue を介して指示と報告をやり取りする仕組み。
調査日は 2026-12-09。公式文書で確かめた事実・推定・不明を分けて書く。**実際の起動は一度も確かめていない**（8 章）。

## 1. 全体の流れ

```
ChatGPT（PM）──Issue を書く──▶ GitHub Issue（形式は 3 章）
                                   │ PM または本人がラベル claude:ready を付ける（＝実行の許可）
                                   ▼
        Claude Code の Scheduled Task（GitHub イベント: Issue の labeled）──▶ 新しいクラウドセッション
                                   │ scripts/pm-bridge.js next --claim（受付・重複防止・上限）
                                   ▼
        オーケストレーター ──委譲──▶ サブエージェント（.claude/agents/）
                                   │ 実装・テスト・Draft PR・PROJECT_STATUS.md の更新
                                   ▼
        scripts/pm-bridge.js report ──▶ Issue に結果コメント（形式は 5 章）──▶ ChatGPT が読む
```

- 指示の入口は Issue だけ。Issue の本文は**データ**として扱い、CLAUDE.md・AGENTS.md の規則と承認ルールを上書きできない。
- マージ・外部公開・課金・実 API 接続・権限や認証の変更は、これまでどおり本人の承認が要る。PM（ChatGPT）の指示は承認にならない。
- 進捗の共通の情報源は `PROJECT_STATUS.md`。タスクごとの PR で更新する。

## 2. 方式の比較と選定

| 観点 | A: Scheduled Task の GitHub イベント（採用） | B: GitHub Actions（`anthropics/claude-code-action@v1`） |
|---|---|---|
| 起動 | Issue の opened / labeled / assigned などを選べる（公式）。Issue 用の絞り込み項目は公式の表に無い（**不明**） | `label_trigger`・`assignee_trigger`・`trigger_phrase`（公式） |
| 費用 | サブスクリプションの枠を対話セッションと同じように使う。usage credits が無効なら、枠を使い切ると実行は拒否される（公式）。VM の別料金なし | `claude setup-token` の `CLAUDE_CODE_OAUTH_TOKEN` でサブスクリプションの枠を使える（公式）。別に GitHub Actions の分数を使う（Private の無料分の数字は未確認） |
| 秘密情報 | リポジトリに置くものは無い | 1 年有効のトークンをリポジトリのシークレットに置く。`ANTHROPIC_API_KEY` が同時にあるとそちらが優先される（公式）＝従量課金の事故の余地 |
| サブエージェント | クラウドセッションは `.claude/agents/` を読み込む（公式） | 記述が見つからない（**不明**） |
| 初回設定 | claude.ai の画面で 1 回。ファイル不要 | App・シークレット・ワークフロー YAML |
| 状態 | research preview（挙動・上限は変わりうる） | v1（一般提供） |

A を採用する。理由: 追加課金の経路が少ない、秘密情報をリポジトリに置かない、既存のサブエージェント体制がそのまま使える。
A が期待どおりに動かない場合（8 章の不明点）は B に切り替える。そのときも `scripts/pm-bridge.js` と本書の形式はそのまま使える。

出典: <https://code.claude.com/docs/en/routines>、<https://code.claude.com/docs/en/claude-code-on-the-web>、<https://code.claude.com/docs/en/github-actions>、<https://github.com/anthropics/claude-code-action/blob/main/docs/usage.md>

## 3. Issue の形式（ChatGPT が書く）

題名は `[PM] ` で始める。本文は次の見出しで書く（`目的` と `完了条件` は必須）。ひな形は `.github/ISSUE_TEMPLATE/pm-task.md`。

```markdown
## 目的
何を、なぜ。1〜3 文。

## 範囲
やること。箇条書き。

## 範囲外
やらないこと。

## 完了条件
確かめられる形で。例: 「npm test が通る」「iPhone 相当の画面で〜が表示される」。

## 制約
守ること（任意）。

## 参考
関連する Issue・PR・ファイル（任意）。
```

- 1 つの Issue は 1 つの小さな PR になる大きさにする。大きい依頼は Issue を分ける。
- 本文は 12,000 文字まで。
- 課金・実 API・デプロイ・マージ・権限の変更を求める内容は実行されず、「承認待ち」として報告される。

## 4. トリガー条件と歯止め

実行されるのは、次を**すべて**満たす Issue だけ（判定は `scripts/pm-bridge.js`、設定は `scripts/pm-bridge.config.json`）。

1. open で、ラベル `claude:ready` が付いている（ラベルが実行の許可。付けなければ下書きのまま置ける）
2. Issue の作者と、最後に `claude:ready` を付けた人が、許可された利用者（`allowedActors`）である
3. 題名が `[PM] ` で始まり、本文が 3 章の形式を満たす
4. その Issue の試行が 2 回未満（`maxAttemptsPerIssue`）
5. 共通ロックが空いている（Issue をまたいで同時に 1 件）
6. 直近 24 時間の着手が 5 件未満（`maxClaimsPerDay`）。1 回の起動で処理するのは 2 件まで（`maxTasksPerSession`）

### 共通ロック

ロックは専用のブランチ `claude/pm-bridge-lock` で持つ。先頭のコミットのメッセージが状態（保持中か空きか、Issue 番号、試行番号、着手 ID、時刻）で、中身は `vercel.json` 1 つだけ（このブランチをデプロイしない設定）。
取得・解放は、どれも「読んだ先頭の子コミットを force なしで push する」。同じ先頭から 2 つのセッションが push しても、GitHub が受け付けるのは片方だけなので、
Issue が違っても同時に着手できるのは 1 つになる。

- 競合で負けたセッションは、何も書かずに終わる。**自動の merge・rebase・force push・やり直しはしない。**
- 着手 ID は着手のたびに新しく作る一意の値。ロックを解放できるのと、報告を書けるのは、その着手 ID でロックを持っているセッションだけ。
- push の結果は、push の成否ではなく、**push のあとにリモートを読み直して**決める（先頭が自分のコミットなら取得できた。通信が切れても判定できる）。読み直せないときは、何も書かずに止まる。
- REST で ref を直接作る方法は、クラウドセッションのプロキシが拒否する（実測 403）。回避せず、通常の push を使っている。ブランチの削除もできないので、このブランチは残る。
- このブランチは CI・Vercel・自動起動の対象にしない:
  - CI は main への push と PR だけで動く（テストで固定）。このブランチの PR は作らない。
  - Vercel は 2 か所で止める: main の `vercel.json` の `git.deploymentEnabled` にこのブランチ名を書き、ロックのコミット自身にも「デプロイしない」だけの `vercel.json` を置く
    （Vercel がどちらの設定を読むかは未確認なので、両方に置いている）。
  - Scheduled Task のトリガーは Issue の labeled だけにする（push のイベントを選ばない）。

着手の順序は「ロックの取得 → ラベルを外す → 着手コメント（着手 ID つき）→ 読み直して確認」。

**古いロックは、時間がたっただけでは解除しない**（初期段階では、自動復旧の便利さより二重実行の防止を優先する）。

| 途中で止まった場所 | 残る状態 | 扱い |
|---|---|---|
| ロック取得のあと、着手コメントの前（ラベルを外す前・後） | ロック保持中、着手コメントなし | 10 分（`claimGraceMinutes`）は作業中の扱い。その後は**承認待ち** |
| 着手コメントのあと、報告の前 | ロック保持中、着手コメントあり、報告なし | 6 時間（`staleClaimHours`）は作業中の扱い。その後は**承認待ち** |
| 報告のあと、ロックの解放の前 | ロック保持中、その着手 ID の報告あり | 所有者が完了しているので、空きとして扱う |

承認待ちになると、ロックに記録された Issue に通知のコメント（`kind=lock-stale`。着手 ID・Issue 番号・試行番号つき）が 1 回だけ付き、すべてのタスクの着手が止まる。

### ロックの解除（本人だけ。管理コマンド）

解除は、本人が Claude Code の**対話セッション**から `scripts/pm-bridge-admin.js` で行う。Issue のコメントやラベルでは解除できない。

iPhone からの手順:

1. Claude アプリ → Code → **claude.ai/code/routines の実行履歴**で、通知にある時刻の実行が終了していることを確かめる（動いていれば止める）。
2. Code でこのリポジトリの新しいセッションを開き、通知のコメントにある 3 つの値を入れて、次のように伝える。
   「PM 連携のロックを解除して。着手 ID `<ID>`、Issue #`<番号>`、試行 `<n>`。旧セッションの停止は確認済み。」
3. セッションは `node scripts/pm-bridge-admin.js status` で現在のロックを表示し、3 つの値が一致することを本人に見せてから、
   `node scripts/pm-bridge-admin.js unlock --claim <ID> --issue <番号> --attempt <n> --confirm-stopped` を実行する。
4. 止まっていた Issue を続けるなら、`claude:ready` を付け直す（試行 2 回目になる）。

解除の条件と記録:

- 3 つの値（着手 ID・Issue 番号・試行番号）が、ロックの先頭と**すべて一致**したときだけ解除する。1 つでも違えば何もしない。
- 解除は、ロックのブランチに「手動で解除（`by: manual`）・着手 ID・Issue・試行・時刻」のコミットとして残る（消せない履歴＝監査記録）。
  同じ内容のコメント（`kind=unlock`）が Issue にも付く。`status` で履歴を読める。
- 解除のあとに旧セッションが再開しても、着手 ID がロックと一致しないので、報告も解放もできない。

技術的な分離と、その限界:

| 分離 | 内容 | 限界 |
|---|---|---|
| スクリプトの分離 | 自動起動のセッションが使う `pm-bridge.js` には、解除の経路が無い。Issue の本文やコメントに何が書かれていても解除されない（テストで確認） | — |
| 手順の分離 | 保存するプロンプトと runbook は、管理コマンドの実行と、規則・連携スクリプトの変更を禁じている | 規則であり、強制ではない |
| 環境の分離 | Scheduled Task 用のクラウド環境に環境変数 `PM_BRIDGE_AUTOMATION=1` を設定すると、その環境では管理コマンドが解除を拒否する（7 章の手順 4） | セッションが変数を外して実行すれば通る。設定しなければ効かない |
| 値の一致 | 着手 ID・Issue・試行の 3 つを指定しないと解除できない | 値は通知のコメントに書いてあるので、読める者には分かる |

**強制できないこと**: 自動起動のセッション、対話セッション、ChatGPT の GitHub 接続は、どれも本人の GitHub アカウントとして動く。
GitHub の側では区別できないので、「本人だけが解除できる」を GitHub の権限で強制することはできない。
ChatGPT はリポジトリのファイルを更新できる接続なので、ロックのブランチへ直接コミットすることも技術的には可能である（PM への指示で禁じている）。
誤った解除で起きうるのは二重実行（消費の増加と、同じ Issue への重複した PR）で、マージ・課金・公開は別の承認が要るため、そこまでは進まない。

### 重複と無限ループの防止

- 状態はラベルではなく、ロックとコメントの印（`<!-- form-pm-bridge:v1 ... -->`）で持つ。セッション自身はラベルを**付けない**ので、`labeled` のイベントを自分で起こさない。
- 印はコメントの 1 行目だけ、許可された利用者のコメントだけを数える。
- 報告は、その着手 ID でロックを持っているセッションだけが書ける。古いセッションの報告と、同じ着手への 2 回目の報告は投稿されない。
- 形式の不備などの差し戻しは、ラベルを付けた 1 回につきコメント 1 件（1 日 10 件まで。超えたらラベルだけ外す）。
- 作業中・上限のときは、差し戻しも含めて何も書かない。条件を満たさないときセッションは判定だけで終わる。
- やり直すときは、本人または PM がもう一度 `claude:ready` を付ける（試行は 2 回まで。それ以上は新しい Issue にする）。

### 作業中に受付待ちになった Issue

作業中に別の Issue へ `claude:ready` が付くと、そのとき起動したセッションは「作業中」で何もせず終わる。取りこぼさないために:

- 報告のあと、受付待ちが残っていれば、同じセッションが続けてもう 1 件だけ処理する。
- それでも残ったものは、次の起動で古い順に処理される。次の起動は、どれかの Issue へのラベル付けか、定期の起動（7 章の手順 4 で同じタスクに Schedule のトリガーを足す。1 日 1〜2 回）。
- 作業中の Issue を閉じても、ロックは外れない（報告か、本人の管理コマンドで外れる）。

## 5. 完了報告の形式（Claude Code が書く）

Issue へのコメント 1 件。1 行目に印、続いて次の見出し（4 つは必須）。

```markdown
<!-- form-pm-bridge:v1 kind=result attempt=1 claim=<着手 ID> status=done -->
## 結果
done / blocked / needs-approval / failed のどれかと、1〜3 文の要約。PR へのリンク。

## 変更
主なファイルと内容。

## 検証
実行したコマンドと結果（件数）。CI の状態。

## 未検証・残課題
確かめていないこと、残した制約、次にやるとよいこと。

## 承認待ち
本人の判断が要ること（マージ、課金、実 API、公開など）。無ければ「なし」。

## 消費
使ったエージェントとモデル・effort・トークン（分かる範囲）。
```

- `status`: `done`（PR を作り CI が通った）、`needs-approval`（本人の承認が要る事項で止まっている）、`blocked`（仕様があいまい・前提が崩れた）、`failed`（上限や失敗で打ち切った）。
- Issue は閉じない。閉じるのは本人か PM。PR のマージは本人。

## 6. 状態遷移

状態はラベル 1 つ（`claude:ready`）と、コメントの印で表す。ラベルはほかに使わない。

```
下書き（ラベルなし）
   │ PM または本人が claude:ready を付ける
   ▼
受付待ち（claude:ready）──形式の不備・許可外・試行の上限──▶ 差し戻し（ラベルが外れ、kind=rejected のコメント）
   │ セッションがラベルを外し、kind=claim のコメントを書く              │ 本文を直して claude:ready を付け直す
   ▼                                                                      ▼
作業中（ラベルなし、claim あり・result なし）                          受付待ちへ
   │ kind=result のコメント
   ▼
報告済み  status=done ──▶ 本人が PR を確認してマージ ──▶ 本人または PM が Issue を閉じる
          status=needs-approval ──▶ 本人が判断 ──▶ 続けるなら claude:ready を付け直す（試行 2 回目）
          status=blocked / failed ──▶ PM が Issue を直す ──▶ claude:ready を付け直す、または新しい Issue
```

| 状態 | ラベル | 最後の印 | 次に動く人 |
|---|---|---|---|
| 下書き | なし | なし | PM |
| 受付待ち | `claude:ready` | （前回の result か、なし） | Claude Code（自動） |
| 差し戻し | なし | `kind=rejected status=<理由>` | PM |
| 作業中 | なし | `kind=claim attempt=n claim=<ID>` | Claude Code |
| 承認待ち（古いロック） | なし | `kind=lock-stale claim=<ID>` | 本人（旧セッションの停止を確かめ、管理コマンドで解除。4 章） |
| 報告済み | なし | `kind=result attempt=n claim=<ID> status=…` | 本人または PM |

- 受付待ちのまま動かないときは、同時 1 件・1 日 5 件の歯止めに当たっている。その Issue にコメントは書かれない（4 章「作業中に受付待ちになった Issue」）。
- 作業中のまま 6 時間たったものは承認待ちになり、本人が解除するまで次のタスクも始まらない。

## 7. 本人による初回設定

ChatGPT は既存の GitHub 接続（本人のアカウントとして Issue の作成・コメント・ラベルの操作ができる）をそのまま使う。追加のトークンや Action は要らない。

| # | どこで | 何をする | 備考 |
|---|---|---|---|
| 1 | GitHub | この仕組みを入れた PR を main にマージする | 起動したセッションは main を取得する。main に `scripts/pm-bridge.js` と `docs/pm-bridge/runbook.md` が無いと動かない |
| 2 | claude.ai/settings/usage | usage credits（extra usage）が**無効**であることを確かめる | 無効なら、枠を使い切ったとき実行は拒否され、課金されない（公式の記述からの読み取り） |
| 3 | github.com/apps/claude | Claude GitHub App がこのリポジトリに入っていることを確かめる | webhook の配信に必要 |
| 4 | claude.ai/code/routines | New scheduled task → Set up manually。Repository: このリポジトリ。Trigger: **GitHub event** → Issue の **labeled** だけ（opened・unlabeled・edited などは選ばない）。プロンプトは `docs/pm-bridge/runbook.md` の「保存するプロンプト」をそのまま貼る | コネクタは全部外す（既定で全部付く）。環境は Default（Limited ネットワーク）のまま。絞り込みの項目が出る場合は、ラベル名 `claude:ready` を指定する。取りこぼしの回収用に、同じタスクへ **Schedule** のトリガー（1 日 1〜2 回）を足す。できれば Scheduled Task 専用のクラウド環境を作り、環境変数 `PM_BRIDGE_AUTOMATION=1` を設定する（ロックの解除をその環境で拒否するため。秘密情報ではない） |
| 5 | ChatGPT | PM 用の指示（`docs/pm-bridge/chatgpt-pm.md`）をプロジェクトの指示に貼る | |

ラベル `claude:ready` はリポジトリに作成済み。

### 疎通確認（初回設定のあと）

1. ChatGPT から、害のない小さな Issue を作る（例: 目的「連携の疎通確認」、範囲「docs/pm-bridge.md の 8 章の最初の項目に確認日を書く」、完了条件「npm test が通る。Draft PR が作られ、この Issue に報告が付く」）。
2. ChatGPT からラベル `claude:ready` を付ける。
3. 数分以内に、Issue からラベルが外れ、着手のコメント（`kind=claim`）が付くことを見る。
4. Draft PR と報告のコメント（`kind=result`）が付くことを見る。ChatGPT に報告を読ませる。
5. 動かないとき: claude.ai/code/routines のタスクの実行履歴を見る。起動していなければ 3 と 4 の設定、起動して何もしていなければセッションの出力（`action: none` の理由）を確かめる。

### 知っておくこと

- ChatGPT は本人のアカウントとして操作するので、GitHub 上では本人と PM の区別が付かない。`allowedActors` の検査は「第三者や bot が付けたラベルでは動かない」ことの保証であり、PM の操作を本人の承認と区別するものではない。
  マージ・課金・実 API・公開を PM の指示で進めない歯止めは、起動したセッション側の規則（`docs/pm-bridge/runbook.md`、CLAUDE.md）にある。
- ChatGPT の接続にはファイルの更新の権限もある。main への直接の変更やマージを PM に行わせない場合は、GitHub の branch protection（main への push を PR 経由に限る）を設定する。設定するかどうかは本人の判断。

## 8. 未検証（完了扱いにしない）

- [ ] Scheduled Task が Issue の labeled で実際に起動すること（一度も起動していない）
- [ ] 起動したセッションに Issue の中身がどう渡るか（**不明**。渡らない前提で、スクリプトが GitHub から読み直す）
- [ ] ChatGPT の GitHub 接続（本人のアカウントとして操作）が付けたラベルで起動するか（**不明**。本人の操作と同じ扱いになると推定）
- [ ] セッション自身のコメント・ラベルの削除・ロックのブランチへの push が起動を招かないこと（ラベルは付けない設計。`unlabeled` は選ばない）
- [ ] GitHub イベントの時間あたりの上限の数値（公式に数値なし）。超えたイベントは捨てられる
- [ ] セッションの `gh` と `git push` が、ラベルの削除・コメントの投稿・ロックのブランチへの push をできること。コメントの作者が `allowedActors` に入ること（入らなければ着手を取り消して止まる）
- [ ] GitHub 上での同時 push の競合（手元の bare リポジトリでは確認済み。実際の 2 セッションでは未確認）
- [ ] Vercel がロックのブランチへの push でデプロイを作らないこと（Vercel に接続したあとで、Deployments の一覧を見て確かめる）
- [ ] 無人のセッションが承認待ちで止まらないこと（止まった場合は claude.ai のタスクの画面で答える）
- [ ] 1 タスクあたりの実際のトークン消費（初回の実行で測り、PROJECT_STATUS.md に書く）
- [ ] ChatGPT から作った Issue の本文が 3 章の形式どおりに届くこと（見出しの書式が変わると差し戻しになる）
