# マルチエージェント開発体制

Claude Code のサブエージェントを使って、開発の効率・品質・トークン消費を整えるための構成と運用の記録。
方針は CLAUDE.md の「マルチエージェント開発体制」。ここには、定義の詳細・公式仕様の確認結果・実測・代替構成を書く。

最終確認: 2026-12-09（Claude Code 2.1.340、クラウドのセッション）。**実測したことと、していないことを分けて書く。**

## 1. 構成

| 役割 | 定義 | モデル / effort | 道具 | 受け持ち |
|---|---|---|---|---|
| オーケストレーター | メインのセッション（定義ファイルなし） | Fable 5.2 / Medium（設計判断は High。代替: Opus 5.5 / Medium） | すべて | 計画・分解・依存関係・委譲・統合・最終判断、コミット・push・PR |
| Architect | `.claude/agents/architect.md` | Opus 5.5 / High | Read, Grep, Glob | 設計判断と根拠。コードは変えない |
| 3D Geometry Engineer | `geometry-engineer.md` | Opus 5.5 / High | Read, Grep, Glob, Edit, Write, Bash | 形状・メッシュ・書き出し・品質レポート |
| UI/UX Designer | `ui-ux-designer.md` | Opus 5.5 / High | Read, Grep, Glob, Bash, Write | 実画面での設計とレビュー。製品コードは変えない |
| Software Engineer | `software-engineer.md` | Sonnet 5.5 / Medium | Read, Grep, Glob, Edit, Write, Bash | 仕様が決まった実装、レビュー指摘の修正 |
| Quality & Security Reviewer | `quality-security-reviewer.md` | Opus 5.5 / High | Read, Grep, Glob, Bash | push 前の独立レビュー。コードは変えない |
| QA Engineer | `qa-engineer.md` | Sonnet 5.5 / High | Read, Grep, Glob, Edit, Write, Bash | テストの追加と実行、再現、CI 失敗の調査 |
| DevOps Engineer | `devops-engineer.md` | Sonnet 5.5 / Medium | Read, Grep, Glob, Edit, Write, Bash | CI・ビルド・コンテナ・デプロイ構成（実環境には触れない） |
| Research & Explorer | `research-explorer.md` | Haiku 5.5 / Low | Read, Grep, Glob, WebFetch, WebSearch | 軽い調査とコード探索。`CLAUDE.md` は読み込まない（`omitClaudeMd`） |

権限を絞る仕組み:

- どの定義も `tools` を許可リストで書いている。`Agent` を入れていないので、サブエージェントは別のエージェントを起動できない。
  MCP の道具（メール・文書など）も許可リストに無いので使えない。
- `.claude/settings.json` で `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`（入れ子の起動を止める）。
- 読むだけの役割（architect・research-explorer）には Edit / Write / Bash を渡していない。
  reviewer と designer の Bash は、テストの実行・再現・撮影のため。**Bash を持つ役割がファイルを書けないようにする強制はしていない**（定義の規則で縛っているだけ）。
- push・PR・GitHub への書き込みは、定義の規則で全員に禁じている（強制ではない）。成果物はオーケストレーターが差分を確かめてからコミットする。

## 2. 公式仕様で確かめたこと（code.claude.com/docs、2026-12-09）

- サブエージェントの frontmatter には `model`（`sonnet` / `opus` / `haiku` / `fable`、完全なモデル ID、`inherit`）と
  `effort`（`low` / `medium` / `high` / `xhigh` / `max`）がある。`model` を省くと、起動した側の会話と同じモデルで動く。
- **モデルの優先順位**（先に当てはまるもの）: ① 呼び出しごとの `model` 指定 → ② 定義の `model` → ③ 環境変数 `CLAUDE_CODE_SUBAGENT_MODEL` → ④ 親のモデル。
  `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` を一緒に設定すると、①② を無視して ③ になる。
- **effort の優先順位**: 環境変数 `CLAUDE_CODE_EFFORT_LEVEL` が最優先で、定義の `effort` も呼び出しごとの指定も上書きする。
  それが無ければ、呼び出しごとの指定 → 定義の `effort`。どちらも無いサブエージェントは、`CLAUDE_CODE_SUBAGENT_EFFORT`、
  それも無ければ（同じモデルのときだけ）セッションの effort を使う。
- 別名の差し替え: `ANTHROPIC_DEFAULT_OPUS_MODEL` / `…_SONNET_MODEL` / `…_HAIKU_MODEL` / `…_FABLE_MODEL`。
  組織の管理設定 `availableModels` に無いモデルは使えず、同じ系統の許可された版 → `CLAUDE_CODE_SUBAGENT_MODEL` → 親のモデル、の順に落ちる。
- 定義の置き場所の優先順位: 管理設定 → `--agents` → プロジェクトの `.claude/agents/` → `~/.claude/agents/` → プラグイン。
- 公式文書は「定義ファイルの変更は数秒で反映され、再起動は要らない」としている。**この環境では当てはまらなかった**（3 章）。

定義では、モデルを別名ではなく完全な ID（`claude-opus-5-5` など）で書いた。別名の差し替えに左右されず、どのモデルを意図したかが残るため。
新しい世代に上げるときは、定義を書き換える（履歴に残る）。

## 3. この環境で実測したこと

**上書きの有無**（クラウドのセッション、2026-12-09）:

- 設定されていない: `CLAUDE_CODE_EFFORT_LEVEL`、`CLAUDE_CODE_SUBAGENT_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL_FORCE`、`CLAUDE_CODE_SUBAGENT_EFFORT`、
  `ANTHROPIC_DEFAULT_*_MODEL`、`ANTHROPIC_MODEL`。利用者・プロジェクト・管理の `settings.json` は存在しない（`model` / `effortLevel` / `availableModels` の指定なし）。
- 設定されている: `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`（入れ子の起動なし）、`CLAUDE_EFFORT=high`（セッションの effort。公式文書に記載のない変数）。
  セッションは Fable 5.2 / High で起動されていた。**セッションの High は、モデルが違うサブエージェントには引き継がれなかった**（下の表）。

**実際に動いたモデルと effort**（`node scripts/agent-audit.js`。各応答に記録された値）:

(a) 定義ファイルからの起動 — このブランチを取り出した**新しいセッション**で、8 役を `model` / `effort` の指定なしで 1 体ずつ起動した結果:

| 役割 | 定義の値 | 実際のモデル | 実際の effort |
|---|---|---|---|
| architect | Opus 5.5 / High | `claude-opus-5-5` | high |
| geometry-engineer | Opus 5.5 / High | `claude-opus-5-5` | high |
| ui-ux-designer | Opus 5.5 / High | `claude-opus-5-5` | high |
| software-engineer | Sonnet 5.5 / Medium | `claude-sonnet-5-5` | medium |
| quality-security-reviewer | Opus 5.5 / High | `claude-opus-5-5` | high |
| qa-engineer | Sonnet 5.5 / High | `claude-sonnet-5-5` | high |
| devops-engineer | Sonnet 5.5 / Medium | `claude-sonnet-5-5` | medium |
| research-explorer | Haiku 5.5 / Low | `claude-haiku-5-5` | low |

8 役とも起動でき、定義どおりだった。そのセッション自体は Sonnet 5.5 / Low で動かしていたので（`CLAUDE_EFFORT=low`）、
**セッションの effort や親のモデルに引きずられていない**ことも分かる。モデルは、親セッションから見えるイベントの記録でも同じ値を確認した。
effort は、そのセッションの中で実行した `scripts/agent-audit.js` の出力による。確認の費用は合計 約 0.8 ドル相当（定額の枠の中）。

(b) 呼び出しごとの指定 — 実行中のセッションから、汎用のエージェントに `model` / `effort` と役割の定義ファイルを渡して委譲した結果:

| 役割 | 指定 | 実際の値 | 委譲した作業 |
|---|---|---|---|
| geometry-engineer の代用 | opus / high | `claude-opus-5-5` / high | 3MF の座標丸めの不具合修正 |
| software-engineer の代用 | sonnet / medium | `claude-sonnet-5-5` / medium | 静的ビルドの起動不具合の修正 |
| quality-security-reviewer の代用 | opus / high | `claude-opus-5-5` / high | メッシュ加工のコミットの独立レビュー |

(c) 体制を入れる前 — 同じセッションでそれまでに委譲した 13 件は、**すべて Fable 5.2 / High** で動いていた
（定義も指定も無く、親のモデルを引き継いだため。調査 1 件で出力 25 万トークン、UI レビュー 1 件で 36 万トークン）。
これが、上位モデルの枠を早く使い切った主な原因。

**定義ファイルの読み込み**: セッションの途中で `.claude/agents/` と `~/.claude/agents/` に定義を置いても、そのセッションでは使えなかった
（「Agent type not found」。数分待っても同じ）。定義は**セッションの開始時に読み込まれる**と考えて運用する。
途中で体制を変えたいときは、汎用のエージェントに、呼び出しごとの `model` / `effort` と役割の定義ファイルを渡して代用できる
（モデルと effort は同じになるが、道具の制限は効かない）。

## 4. 運用

**依頼文に必ず書くこと**: 作業ディレクトリ（worktree）とブランチ、対象のコミット、やること、完了条件、制約、報告の形。
サブエージェントは会話の文脈を持たないので、依頼文がすべてになる。

**並行**: 同時に動かすのは 2〜3 体まで。編集する worktree が重ならないようにする。レビュー担当には、対象のコミット範囲を明示する。

**モデルと effort の上げ下げ**（呼び出しのときだけ。定義は変えない）:

| 状況 | 調整 |
|---|---|
| 機械的な置き換え・文言の修正・テスト件数の更新 | software-engineer を effort Low に下げる |
| 形状の数理に踏み込む不具合、境界条件の退行 | geometry-engineer（Opus 5.5 / High）のまま。必要なら xhigh |
| Sonnet の実装が同じ失敗を 2 回 | Opus に上げて 1 回だけやり直す。それでも駄目なら本人に報告 |
| 広い範囲のコード探索・文書の確認 | research-explorer（Haiku 5.5 / Low）。答えが薄ければ Sonnet / Low に上げる |
| 設計が割れる・複数の PR にまたがる判断 | architect の案を、オーケストレーターが High で判断する |

**無駄を避ける**: 同じ差分への内部レビューは 1 回まで。内部レビューは CI・Codex・CodeRabbit の代わりではない（外部の門はそのまま通す）。
小さな変更（200 行以下で、形状・書き出し・課金・不信入力・保存データに触れない）は、内部レビューを省いて外部の門に任せる。

## 5. モデルが使えないときの代替

| 使えないもの | 代替 |
|---|---|
| Fable 5.2（枠が尽きた・提供されていない） | オーケストレーターを Opus 5.5 / Medium にする。サブエージェントは変えない |
| Opus 5.5 | architect・geometry-engineer・ui-ux-designer・reviewer を Sonnet 5.5 / High で呼ぶ。レビューは実装者と別の呼び出しにする |
| Sonnet 5.5 | software-engineer・devops-engineer を Opus 5.5 / Low〜Medium、qa-engineer を Opus 5.5 / Medium で呼ぶ |
| Haiku 5.5 | research-explorer を Sonnet 5.5 / Low で呼ぶ |

代替は呼び出しごとの `model` / `effort` で行う（定義は書き換えない）。追加課金（extra usage・API の従量課金）で枠を広げることはしない。
枠が尽きて代替も動かないときは、作業を止めて本人に報告する。

## 6. 未確認・既知の制約

- 定義ファイルからの起動は、作業の中身が 1 行で済む確認だけで確かめた。実際の長い作業での確認は、次のセッションから。
- Bash を持つ役割の「ファイルを変えない」「push しない」は、規則であって強制ではない。
- 実行記録（`~/.claude/projects/…/subagents/`）の形式は Claude Code の内部仕様で、版が変わると `scripts/agent-audit.js` が読めなくなる可能性がある。
- オーケストレーターのモデルと effort は、セッションを始めるときの選択で決まる。リポジトリの設定では固定していない
  （Fable の枠が尽きたときに、セッションが始められなくなるのを避けるため）。
