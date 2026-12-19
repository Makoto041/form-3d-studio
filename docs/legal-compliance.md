# 法務・知財・外部サービス規約の初回監査（読み取りのみ）

> **位置づけ**: これは適法・適合の認定ではありません。AI（開発エージェント）が公開情報を読んでまとめた調査記録で、法的な保証でも法的助言でもありません。判定欄の「適合に見える」は、記載した根拠の範囲でそう読める、という意味にとどまります。

## 0. 対象・前提・確認日

| 項目 | 内容 |
|---|---|
| 対象 | このリポジトリ（3D 制作 Web アプリ。ソースは公開、アプリは公開デプロイせず本人 1 人だけが使う）と、その開発・運用で使う外部サービス |
| 利用者 | 本人 1 人。日本在住。販売・第三者提供・利用者の募集はしない（非商用） |
| ソースの公開 | GitHub の公開リポジトリ。OSS ライセンスは付けていない（README の「ライセンスと利用条件」） |
| アプリの状態 | モックで動作。実 API・実機・自宅サーバーは未接続（PROJECT_STATUS.md） |
| 確認日 | 2026-12-16（表 A-2 の候補だけ 2026-12-19。表 A・表 B の出典に挙げたページはこの日に開き直した。開き直していないものは 9 章） |
| 方法 | 公開ページの取得と、取得ツールでの抽出。条文は要旨を言い換え、引用は 1 文以内。アカウント画面・契約・設定の中身は見ていない |
| 対応 Issue | 「法務・知財・外部サービス規約の独立監査と段階別受入」の成果物 1・4（初回） |

### 再確認のきっかけ（どれか 1 つで、この文書の該当行を見直す）

- 規約・ポリシーの更新通知、または下の表の「ページ記載の日付」が変わったとき
- 使うプラン・アカウント種別を変えたとき（例: 個人プラン → 組織・チーム、Hobby → Pro）
- 新しい外部サービス・連携アプリ・GitHub App を追加したとき、または権限を広げたとき
- アプリから外部へデータを送り始めるとき（実 API・画像送信・モデル取得）
- 第三者のコード・モデル・素材・フォント・画像をリポジトリに入れる、または同梱物の版を上げるとき
- 公開範囲・利用者・商用性が変わるとき（第三者に使わせる、販売する、公開デプロイする）
- ROADMAP の段階の境目（8 章）

## 1. 表 A 外部サービス

判定の語: **適合に見える**（根拠つき）／**要確認**（本人・PM の確認か、追加の調査が要る）／**不明**（公開情報では決まらない）／**対象外**（今回は調べない）。

### A-1 利用中

| サービス | 状態 | 実際の利用方法 | 適用規約（文書名・URL・ページ記載の版や日付） | 該当条項の要旨 | 照合 | 判定 | 再確認のきっかけ |
|---|---|---|---|---|---|---|---|
| Anthropic（Claude Code） | 利用中 | 個人の Max プランで Claude Code（クラウドセッションを含む）を開発エージェントとして使う。サブスクの認証で動かし、自作アプリには組み込まない | Consumer Terms https://www.anthropic.com/legal/consumer-terms （Effective Oct 8, 2025）／Claude Code の Legal and compliance https://code.claude.com/docs/en/legal-and-compliance （ページに日付なし）／Usage Policy https://www.anthropic.com/legal/aup （Effective Dec 8, 2026）／Data usage https://code.claude.com/docs/en/data-usage （ページに日付なし） | Consumer Terms §3(7): API キー経由か明示の許可がある場合を除き、ボットやスクリプトなど自動の手段での利用を禁じる。Legal and compliance: Free・Pro・Max・Ultra は Consumer Terms の対象。OAuth（サブスクの認証）は Claude Code と純正アプリの通常の利用のためのもの。自作の製品・サービスは API キーを使う。Pro・Max の利用枠は通常の個人利用を前提とする。Usage Policy: 武器・爆発物などの開発・設計を禁止する。日用品の 3D 設計への直接の言及はない。§4: 出力の権利は利用者へ譲渡。学習への利用は設定で opt-out 可（フィードバックとして送ったものと、安全審査の対象になったものは例外）。§13: 準拠法はカリフォルニア州法、裁判所はサンフランシスコ。Data usage: 個人プランは学習設定がオンなら保持 5 年、オフなら 30 日。クラウドセッションはリポジトリを隔離 VM に複製し、会話記録を保存する | 本人が自分のサブスクで、Anthropic 自身の製品（Claude Code）を使っている。アプリ側は API キーをサーバー側だけで使う設計（未接続）で、サブスクの認証を流用しない | **適合に見える**（根拠: Legal and compliance が Claude Code 自体のサブスク利用を想定し、自作アプリには API キーを求めている。設計がこれに沿う）。§3(7) の「自動の手段」と、スケジュール実行・サブエージェントの多用の関係は解釈の余地があり **要確認**。学習設定は **不明**（アカウント画面） | 規約の改定、プラン変更、スケジュール実行・並行セッションを増やすとき |
| Anthropic（API） | 鍵作成済み・未使用 | Console の組織で API キーを作成済み。アプリにもリポジトリにも設定していない。実 API は呼んでいない | Commercial Terms https://www.anthropic.com/legal/commercial-terms （Effective Jun 17, 2025）／Usage Policy（同上） | API キーなどの利用はこの規約が対象で、消費者向けではない。§B: 入力の権利は顧客に残り、出力は顧客のもの。顧客のコンテンツで学習しない。§D.2: Usage Policy などに従う。§D.4: 競合製品の構築・再販などを禁止 | 未使用のため照合する実利用がない。個人が「組織」として同意している点は、個人利用での位置づけが条文からは読み切れない | **要確認**（実 API 試験の前に、適用製品・認証・付帯クレジットの適用範囲・自動チャージ OFF を本人がアカウント画面で確認。CLAUDE.md の条件） | Phase 7A の実 API 試験の前 |
| OpenAI（ChatGPT） | 利用中 | 有料プランの ChatGPT を PM 役に使う（Issue の文面を作る。GitHub の書き込みは本人または連携の範囲） | Terms of Use（日本などの地域向け）https://openai.com/policies/row-terms-of-use/ （Effective / Published: January 1, 2026）／Service Terms https://openai.com/policies/service-terms/ （Last updated: December 14, 2026） | ToU: 入力の権利は利用者に残り、出力の権利は譲渡される。内容はサービス改善に使われうるが学習は opt-out 可。出力を自動で抜き出すこと、競合モデルの開発に使うことなどを禁止。出力は利用者が確かめる。準拠法はカリフォルニア州法、紛争は仲裁（30 日以内に opt-out 可）。Service Terms §7: 連携アプリ経由の操作の責任は利用者。§14: エージェント機能に与えるアクセスと指示は利用者が決め、利用者が監督し、その操作の責任を負う | PM 役の指示は承認にならない、という運用（docs/pm-bridge.md）があり、結果の責任が本人にあることと整合する | **適合に見える**（根拠: 個人の有料プランを本人が使い、出力は人が確かめてから使う運用）。学習設定・連携アプリの権限は **不明**（アカウント画面） | 規約の改定、連携アプリの追加、仲裁条項の改定通知（opt-out の期限が改定から 30 日） |
| OpenAI（Codex の PR レビュー） | 利用中 | GitHub の PR を Codex が自動レビューする（コメントのみ） | Service Terms §4「Codex and Code Generation」（同上）／ヘルプ「Using Codex with your ChatGPT plan」https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan （「Updated: 6 hours ago」の相対表示のみ）／GitHub 連携の手引き https://learn.chatgpt.com/docs/third-party/github （旧 URL から転送。日付なし） | §4: 生成されたコードには第三者（OSS を含む）のライセンスがかかりうる。ヘルプ: クラウド版は Plus 以上などの対象プラン。Plus・Pro の内容は ChatGPT のデータ設定に従い学習に使われうる（オフにできる）。手引き: リポジトリを接続し、自動レビューを有効にするか `@codex review` で依頼する。レビュー規則は AGENTS.md の「Code Review Rules」 | レビューのため、リポジトリのコードが OpenAI 側で処理される。公開リポジトリなので秘密性は低いが、学習設定は ChatGPT 側の設定に従う | **適合に見える**（根拠: 対象プランの機能を本人のリポジトリに使っている）。データの扱いは **要確認**（ChatGPT のデータ設定。アカウント画面）。レビュー時のデータ保持期間は **不明**（読んだページに記載なし） | プラン変更、Codex の規約・手引きの改定、非公開の情報をリポジトリに置くことになったとき |
| GitHub（リポジトリ・Apps） | 利用中 | 公開リポジトリ。Issue・PR。連携アプリ（Claude、Codex、CodeRabbit、Vercel）。AI が本人のアカウントの権限で書き込む運用がある | Terms of Service https://docs.github.com/en/site-policy/github-terms/github-terms-of-service （Effective date: April 27, 2026）／Acceptable Use Policies https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies （ページに日付の表示なし） | B.3（参考。機械アカウントの定め）: アカウントは人が作る。機械アカウントは人が設定し、人が責任を持つ（「the owner of the Account is ultimately responsible for the machine's actions.」）。B.4: アカウントの安全と、そのアカウントでの投稿・活動の責任は持ち主。D.4: GitHub がコンテンツを保存・処理する許諾。サービスの提供・改善の範囲に AI 機能の学習が含まれる。D.5: 公開リポジトリは、他の利用者に GitHub の機能の範囲での利用・表示・フォークによる複製を許す。D.6: ライセンス表示のあるリポジトリへの投稿はそのライセンスに従う。AUP §4: 自動の過剰な一括操作や不正な自動の交流を禁止 | AI の書き込みは本人の権限で行われ、規約上は本人の活動として扱われる。公開リポジトリなので D.5 の範囲の利用は避けられない（3 章） | **適合に見える**（根拠: 人が作った本人のアカウントで、自分のリポジトリに書き込んでいる。B.4 により、そのアカウントでの活動の責任は本人に帰属）。D.4 の AI 学習への利用は **要確認**（本人が承知しているか。J.3 の opt-out は D.4〜D.8 の許諾には及ばないと書かれており、公開リポジトリの内容は D.4 の範囲で学習に使われうる）。運用上の責任の所在は 6 章 | 規約の改定（特に D.4・J 章）、AI の書き込み権限の範囲を変えるとき、非公開化・公開範囲の変更 |
| GitHub Actions | 利用中 | CI のみ（`npm test`・`npm run build`・静的版のビルド・e2e）。手動起動の読み取り専用ワークフローが 1 つ。デプロイ・定期実行なし | GitHub Terms for Additional Products and Features https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features （Version Effective Date: August 27, 2026） | Actions: アプリケーションの開発・テストのためにだけ使う。GitHub が用意するランナーでは、そのソフトウェアの製作・テスト・デプロイ・公開に関係しない活動を禁止。暗号資産の採掘、CDN やサーバーレス用途、商用サービスとしての提供、リモートデスクトップなども禁止 | 使い方はすべてこのリポジトリのテストとビルド | **適合に見える**（根拠: CI の用途に限られ、実行時間の上限も設定済み） | 定期実行・デプロイ・外部送信を追加するとき、規約の改定 |
| Vercel | 利用中（リポジトリの設定上はビルドを抑止） | Hobby プラン。モックの静的プレビュー用。`vercel.json` で main など 2 つのブランチの自動デプロイを無効にし、ほかのブランチは ignore 設定（`scripts/vercel-ignore.js`）が、環境変数 `FORM_PREVIEW_PROTECTED=1` でない限りビルドしない。Vercel 側のこの変数の状態は未確認 | Terms of Service https://vercel.com/legal/terms （Last updated: 2026-10-19）／Fair Use Guidelines https://vercel.com/docs/limits/fair-use-guidelines （last_updated: 2026-11-12）／Hobby https://vercel.com/docs/plans/hobby （last_updated: 2026-11-12） | §4: Hobby は個人的または非商用の利用に限る（「You shall only use the Services under a Hobby plan for your personal or non-commercial use.」）。§3: コンテンツの責任は利用者。Vercel にサービス提供・改善などのための許諾を与える。Hobby（と Pro の試用）では、コンテンツが AI・機械学習の学習に使われ第三者と共有されうることに同意する。チームの設定で opt-out 可。Fair Use: Hobby の目安（転送量 100 GB など）。超過時は一時停止がありうる。Hobby でも Vercel Authentication でプレビューを保護できる | 個人・非商用で規約の範囲内。ただし Hobby の既定では、配置した内容（公開ソースのビルド物）が学習に使われうる | **適合に見える**（根拠: 個人の非商用利用、Hobby の条件に合う）。学習の opt-out の状態は **不明**（チームの設定画面）。Fair Use の「公正な利用の例」の欄は取得した本文が空で **未確認** | 商用化・第三者への提供、プラン変更、デプロイを再開するとき |
| CodeRabbit | 利用中（実質未使用） | 公開リポジトリの無料枠でインストール済み。レビューの実績はほぼない | Terms of Service https://www.coderabbit.ai/terms-of-service （Updated: December 7, 2026）／料金ページ https://www.coderabbit.ai/pricing （無料枠の記載に日付なし） | §3.3: CodeRabbit と委託先の AI 事業者は顧客のコードで学習しない。委託先とはデータを保持しない取り決め。§6.2: 顧客データの所有は顧客。出力は顧客に譲渡。§9.2: 出力の正確さは保証しない。§12: OSS プロジェクトのレビューを宣伝に使うことがある。顧客の名前とロゴを使えるとの定めもある。§13: 準拠法はカリフォルニア州法、裁判所はサンフランシスコ。冒頭の「ARBITRATION NOTICE」に仲裁の定め。料金ページ: 公開リポジトリは無料でレビュー。「オープンソース」の定義（OSI 承認ライセンスの要否）は書かれていない | 公開リポジトリではあるが OSS ライセンスはない。無料枠の条件は「公開リポジトリ」と読める | **要確認**（OSS ライセンスのない公開リポジトリを無料枠の対象とするかは、読んだページでは「公開リポジトリ」とだけあり、明示の確認はない。§12 の宣伝利用の範囲も不明） | 本格的に使い始めるとき、規約・料金ページの改定 |

### A-2 候補（2026-12-19 に公開ページを読んだ。初回。**どれもまだ使っていない**）

状態はすべて「候補」。アカウント作成・ログイン・モデルやファイルの取得・API の呼び出し・外部への送信はしていない（公開ページを読んだだけ）。ここでの判定は「使ってよい」という意味ではない。実際に使う前に、8 章の段階ごとにもう一度確かめ、本人が決める。

照合の欄の意味: **引用で確認** = ページの文面を、該当の 1 文（または一部）をそのまま取り出して確かめた。**要約のみ** = 取得ツールの要約で読んだだけで、文面そのものは確かめていない（条項番号や要旨に誤りがありうる）。**未取得** = ページを開けなかった・開いていない。

#### ローカルで動かすモデル・ツール

| サービス | 想定する使い方 | 適用規約（文書名・URL・ページ記載の版や日付） | 該当条項の要旨 | 照合 | 判定 | 再確認のきっかけ |
|---|---|---|---|---|---|---|
| Tencent Hunyuan3D 2.0 系 | 個人の PC で形状だけを生成（Phase 7B） | TENCENT HUNYUAN 3D 2.0 COMMUNITY LICENSE AGREEMENT（Release Date: January 21, 2025）。https://raw.githubusercontent.com/Tencent-Hunyuan/Hunyuan3D-2/main/LICENSE | 地域（Territory）は「EU・英国・韓国を除く全世界」。冒頭にも、この 3 地域では適用しない旨。地域の外での使用は許諾されない（5 条 (c)）。出力に対して Tencent は権利を主張しない。月間アクティブユーザー 100 万超の製品・サービスには別の条件（4 条） | 引用で確認（地域の定義・地域外の使用・出力の権利・利用者数の条件の各 1 文）。ほかの条項（出力でほかの AI モデルを改善することの禁止など）は要約のみ | **適合に見える**（日本は除外の 3 地域に入っておらず、個人 1 人の利用は利用者数の条件に当たらない、と読める範囲で）。**要確認**: 配布ページ（モデルカード）のライセンス表記が同じか、依存ライブラリのライセンス、生成物を除外地域へ持ち出す場合の扱い | モデル取得の前。版の改定。配布・販売・第三者提供を考えるとき |
| Tencent Hunyuan3D 2.1 | 同上 | TENCENT HUNYUAN 3D 2.1 COMMUNITY LICENSE AGREEMENT（Release Date: June 13, 2025）。https://raw.githubusercontent.com/Tencent-Hunyuan/Hunyuan3D-2.1/main/LICENSE | 2.0 と同じ文面（地域の定義・地域外の使用・出力の権利・利用者数の条件） | 引用で確認（同じ 4 点） | 2.0 と同じ | 同上 |
| Stable Fast 3D・SPAR3D（Stability AI） | 同上 | STABILITY AI COMMUNITY LICENSE AGREEMENT（Last Updated: July 5, 2024）。https://raw.githubusercontent.com/Stability-AI/stable-fast-3d/main/LICENSE.md 。SPAR3D は https://raw.githubusercontent.com/Stability-AI/stable-point-aware-3d/main/LICENSE.md | 年間売上 100 万米ドルが条件の境目。出力は、Stability AI との間では利用者のもの（適用法の許す範囲で）。商用の登録・配布時の表示・非商用に個人の趣味が含まれること | 引用で確認（文書名・日付・売上の境目・出力の所有。SF3D の LICENSE のみ）。登録・表示・非商用の定義と、SPAR3D の LICENSE は要約のみ | **要確認**（個人の非商用に当たると読めるが、非商用の定義を文面で確かめていない。モデルの配布ページは利用の承認の操作が要る = 本人の操作） | モデル取得の前。配布・販売を考えるとき |
| TripoSG・TripoSR・TRELLIS・TRELLIS.2 | 同上（比較の対象） | 各リポジトリの LICENSE（MIT） | コードは MIT。重み（モデルの配布ページ）と依存ライブラリのライセンスは別のことがある | 要約のみ。重みのライセンスは未取得 | **要確認** | モデル取得の前 |
| Bambu Studio（スライサー本体） | 個人の PC で使う。改変・配布はしない | GNU AFFERO GENERAL PUBLIC LICENSE Version 3, 19 November 2007。https://raw.githubusercontent.com/bambulab/BambuStudio/master/LICENSE | AGPL-3.0。使うだけで配布しない場合の義務の有無は、ここでは判断しない | 引用で確認（文書名と版） | **要確認**（7 章） | 改変・配布を考えるとき |
| Bambu Lab のクラウド・Handy・MakerWorld | 使うかは未定（LAN のみで使う案） | Bambu Lab の Privacy Policy、MakerWorld の規約 | 開けなかった（HTTP 403 / 402） | 未取得 | **不明**（Bambu Studio やプリンターが、LAN のみの設定でどこへ何を送るかを、公開の文面で確かめられていない） | Phase 8 の実機確認の前（本人が設定と通信を確かめる） |
| Docker Engine・Compose プラグイン | Debian のサーバーで Engine と Compose プラグインだけを使う（Docker Desktop は使わない） | moby と docker/compose の LICENSE（Apache License 2.0）。Docker Desktop には Docker Subscription Service Agreement が別にある | Engine と Compose は Apache-2.0。Desktop は条件つき（今回の想定の外） | 要約のみ | **要確認**（Desktop を入れない限り Subscription の条件に当たらない、と読めるが文面は未確認） | Phase 8 の実環境の構築前。Desktop を入れるとき |

#### 外部の生成サービス（指示文・画像を外部へ送るもの）

| サービス | 想定する使い方 | 適用規約（文書名・URL・ページ記載の版や日付） | 該当条項の要旨 | 照合 | 判定 | 再確認のきっかけ |
|---|---|---|---|---|---|---|
| Meshy | 形状だけの試行（Phase 7D。本人の承認の後） | Terms of Service（Last Updated: December 4, 2026）。https://www.meshy.ai/terms-of-use | **無料プランの出力は Meshy が権利を持ち、CC BY 4.0 で利用を許す（Meshy の表示が条件）。有料プランの利用者は出力を所有する**（3.2）。**Enterprise 以外の入力・出力は、サービスの学習・改善に使われうる。やめるには support 宛てに連絡する**（2.9） | 引用で確認（日付・3.2・2.9）。ページは途中で切れており、後半（準拠法・仲裁・年齢・印刷の追加条項）は要約のみ | **要確認**（無料枠で作った物は公開ライセンスの扱いになる。学習に使われない設定は本人の連絡が要る。API の料金と失敗時の課金は 2026-12-08 の調査のままで未再確認） | アカウント作成・画像送信・支払いの前 |
| Tripo | 同上 | Terms of User Agreement（Last updated: July 11, 2025）。https://developers.tripo3d.ai/en/terms | **無料の利用者の入力・出力は、Tripo が使用・複製・改変・公開などの権利を持つ**（5.2.1）。**有料の利用者は原則として権利を持ち、入力・出力は学習に使わない**（5.2.2。同じ条の条件つき）。**API のクレジットは前払いで、買った後は返金されない（法令が求める場合を除く）。使い残しも返金されない**（6.4） | 引用で確認（日付・5.2.1・5.2.2・6.4）。準拠法・年齢・自動取得の禁止は要約のみ | **要確認**（無料枠の入力・出力は事業者が使える。前払いは戻らない = 上限額の承認と自動チャージ OFF の確認が先。日本からの利用についての明示は見つけていない） | 同上 |
| Hyper3D Rodin | 同上 | Terms of Service（https://hyper3d.ai/legal/terms 。日付の表示なし） | 支払いは返金されない・入力と出力をサービスの提供と改善に使う、など | 要約のみ。要約では、準拠法の記述どうしが食い違い、未記入の項目がある、とされた（文面で確かめていない） | **不明**（出力の所有・無料枠の扱い・学習への利用を読み取れていない） | 同上 |
| Tencent HY 3D Global（クラウド API） | 同上 | 未取得（2026-12-08 に見たのは課金のページだけ） | — | 未取得 | **不明** | 同上 |

#### 接続

| サービス | 想定する使い方 | 適用規約（文書名・URL・ページ記載の版や日付） | 該当条項の要旨 | 照合 | 判定 | 再確認のきっかけ |
|---|---|---|---|---|---|---|
| Tailscale（個人の無料プラン・Serve） | 自宅サーバーへ、自分の端末だけから繋ぐ（tailnet の中だけ。docs/deploy.md） | Pricing（https://tailscale.com/pricing ）、Terms（https://tailscale.com/terms 。Last updated: August 25, 2026） | 無料の個人プランは非商用の利用向け（料金ページの FAQ）。Terms の利用目的・Acceptable Use Policy | 引用で確認（料金ページの FAQ の「非商用」の 1 文）。Terms と AUP は要約のみ・AUP は未取得 | **適合に見える**（個人 1 人・非商用という前提の範囲で）。**要確認**: Terms と AUP の文面 | Phase 8 の実環境の構築前。プランの変更 |
| Tailscale Funnel | **使わない** | Funnel の説明（https://tailscale.com/kb/1223/funnel ） | Funnel は、Tailscale を使っていない人も含めて、インターネットから到達できるようにする機能 | 要約のみ | **対象外**（0 章の「公開しない」前提と合わないので使わない。使うのは Serve だけ。docs/deploy.md と同じ） | 構成を変えるとき（公開は本人の承認が要る） |

**使う前に本人が確かめること**（6 章の 8〜12 と同じ内容）:

- 外部の生成サービスの**無料枠**に指示文や画像を入れると、作った物が公開ライセンスの扱い（Meshy）や、事業者が使える扱い（Tripo）になる。無料の Web 枠で試すかどうかは、これを踏まえて決める。人物の写真・他人の著作物・私的な画像は送らない。
- 有料で使う場合も、学習に使われない設定（Meshy は連絡が要る）、前払いが戻らないこと（Tripo）、自動更新・自動チャージが切れていることを、アカウントの画面で確かめる。
- ローカルのモデルは、取得する前に、配布ページのライセンス表記がこの表と同じか・利用の承認の操作が要るかを確かめる。
- Tailscale は Serve だけを使い、Funnel は有効にしない。
- Bambu Studio・プリンターを LAN のみで使う場合、実際の通信先は実機で確かめる（公開の文面では確かめられなかった）。

## 2. 表 B リポジトリ内の第三者素材・依存

確認方法: 版とライセンスは npm のレジストリ（registry.npmjs.org の版ごとの情報）と上流の公式リポジトリの LICENSE で照合した。npmjs.com のパッケージページは取得が拒否されたため（HTTP 403）、レジストリの情報で代えた。

| 項目 | 出所・版 | ライセンス | 同梱の表示の有無 | 義務 | 判定 |
|---|---|---|---|---|---|
| Manifold（`shared/vendor/manifold/` の `manifold.js`・`manifold.wasm`） | npm `manifold-3d` 3.5.5（レジストリ記載のリポジトリは github.com/elalish/manifold）。同梱 README に出所・版・SHA-256。SHA-256 は手元の実ファイルと一致（2026-12-16 に `sha256sum` で確認） | Apache-2.0（レジストリの記載と上流の LICENSE。上流のタグ v3.5.5 のルートに NOTICE は無い〔取得して 404〕） | あり（`LICENSE` を同梱。README からも参照） | 再配布時にライセンスの写しを付ける（済）。変更したファイルには変更の旨を示す（無変更なので該当なし）。NOTICE の転記（上流に NOTICE が無いので該当なし） | **適合に見える**（根拠: 上流と同じ Apache-2.0 の本文を同梱し、無変更で、上流に NOTICE が無い） |
| └ Manifold 内の派生コード（quickhull、linalg） | 上流のタグ v3.5.5 の `src/quickhull.cpp`（Antti Kuukka 氏の public domain の作品から派生と明記）、`include/manifold/linalg.h`（public domain の linalg.h 2.2 が元と明記）。WASM の文字列に linalg の型名あり | どちらもファイル冒頭で Manifold Authors の Apache-2.0 として配布 | Manifold の LICENSE でまかなわれる | 追加の義務は見当たらない（元が public domain） | **適合に見える**（根拠: 上流のファイル冒頭の表示） |
| └ Clipper2（WASM に含まれる） | WASM の文字列に `Clipper2Lib` の型名と Clipper2 のエラー文がある。上流 README は 2D 機能（CrossSection）の任意の依存として挙げ、言語バインディングにはこれが要るとする。組み込まれた Clipper2 の版は **不明** | Boost Software License 1.0（上流 github.com/AngusJohnson/Clipper2 の LICENSE、main で確認） | なし | BSL-1.0 は、コンパイラが生成した機械実行用のオブジェクトコードだけの形の写しには著作権表示と本文の添付を求めない（LICENSE の本文による）。WASM はこれに当たると読める | **適合に見える**（根拠: BSL-1.0 のオブジェクトコードの例外）。ただし版の特定は **不明** |
| └ Emscripten のランタイム（`manifold.js` の JS グルーと WASM 内のシステムライブラリ） | `manifold.js` は Emscripten が生成したローダー。WASM に `/emsdk/emscripten/system/lib/libcxxabi/...` のパスと libc++abi の型名がある。使われた Emscripten の版は **不明** | Emscripten 本体: MIT と University of Illinois/NCSA の二重ライセンス。libc++・libc++abi: Apache-2.0 with LLVM Exceptions。musl libc: MIT（いずれも上流の main の LICENSE で確認。ビルドに使った版の LICENSE ではない） | なし（同梱の LICENSE は Manifold のものだけ） | libc++ 系: LLVM 例外により、コンパイル結果に埋め込まれた部分は Apache-2.0 §4(a)(b)(d) の条件なしで再配布できる。musl: MIT で、ソフトウェアの「全部または相当部分」の写しに表示を求める。WASM に musl のどの部分が入っているかは未確認。Emscripten の LICENSE は Node.js 由来の一部ファイル（MIT）にも触れている。JS グルー: 生成物がランタイムの「相当部分」の写しに当たり MIT の表示が要るかは、Emscripten の LICENSE に生成物の扱いの記載がなく **不明** | **要確認**（実害の可能性は低いと見られるが、MIT 表示の要否が決まらない。保守的には Emscripten と musl の MIT 表示を同梱フォルダに足せば解消する。足すかは別 PR で判断） |
| └ TBB（並列化） | 上流 README は任意の依存として挙げる。WASM と `manifold.js` に `initTBB` という関数名がある。スレッド関連の文字列（pthread、SharedArrayBuffer など）は見当たらない | — | — | 含まれていなければ義務なし | **不明**（文字列の検索だけで、TBB の本体が含まれているかは確定できない） |
| `@anthropic-ai/sdk`（直接依存） | npm 1.17.0（package-lock）。レジストリ記載のリポジトリは github.com/anthropics/anthropic-sdk-typescript | Apache-2.0（レジストリ・上流の LICENSE。上流 main に NOTICE なし〔404〕） | リポジトリには同梱しない（`node_modules/` は Git の対象外）。Docker イメージには npm から入る | リポジトリでは再配布していないので義務は生じない。Docker イメージを第三者に配るならパッケージ内の LICENSE（Apache-2.0）と LICENSE-MIT（1.0.0 より前の版と当時の外部の貢献に適用）がそのまま入る | **適合に見える**（根拠: リポジトリで再配布していない） |
| `playwright`（開発依存）と `playwright-core` | npm 1.63.0。github.com/microsoft/playwright | Apache-2.0（レジストリ・上流の LICENSE）。上流に NOTICE あり（Puppeteer からの派生の表示）。パッケージに NOTICE・ThirdPartyNotices.txt を含む | 同梱しない（開発時に npm から入るだけ。Docker イメージには入らない） | 再配布しないので義務は生じない | **適合に見える**（根拠: 開発時だけの利用で再配布しない） |
| 推移依存 `fast-sha256` | npm 1.3.0。github.com/dchest/fast-sha256-js | Unlicense（レジストリ・上流の LICENSE。パブリックドメインへの献呈） | 同梱しない | なし | **適合に見える**（根拠: Unlicense） |
| 推移依存（ほか 6 件: MIT 5、Apache-2.0 1） | package-lock の記載（`@babel/runtime`、`@stablelib/base64`、`json-schema-to-ts`、`standardwebhooks`、`ts-algebra` が MIT、`@opentelemetry/api` が Apache-2.0） | package-lock の記載のみ。上流のページでは照合していない | 同梱しない | 再配布しないので義務は生じない | **適合に見える**（根拠: package-lock の記載と非同梱。上流との照合は未実施） |
| アプリのアイコン（`web/icons/`） | SVG は単純な図形（角丸の四角、楕円、線）の手書きの記述。PNG はその書き出しと見られる。出所の記録はない | 記載なし | — | — | **要確認**（形からは自作に見える〔推定〕。出所を README などに一行記録すると明確になる） |
| `docs/design-reference.html` | 画面デザインの試作のスクリーンショットを埋め込んだ参考資料。試作の作り手・ツールの記録はない | 記載なし | — | — | **要確認**（試作の出所〔どのツール・素材で作ったか〕を本人に確認） |
| 画面キャプチャ（`docs/ui-review/`） | 開発中に自分のアプリの画面を撮った画像（webp・png）。一部は参考資料（`docs/design-reference.html`）の画像を並べて含む | 記載なし | — | — | **要確認**（自作の画面の部分は問題になりにくい。参考資料の画像を含むものは、参考資料の出所の確認に従う） |
| フォント・第三者の JS・画像素材 | 同梱・外部読み込みなし（初回の棚卸しによる。全ファイルの目視は未実施） | — | — | — | **適合に見える**（根拠: 棚卸し。ただし全数の確認ではない） |

## 3. リポジトリ自身の許諾

- ルートに LICENSE ファイルはない。README の「ライセンスと利用条件」に、著作権の表示、OSS ライセンスを付けていないこと、閲覧と GitHub の規約が認める範囲のフォーク以外の利用（複製・改変・再配布・商用利用）を許諾しないこと、同梱の Manifold は別のライセンスに従うこと、外部からの PR を受け付けないこと、無保証であることが書かれている。
- 公開リポジトリである以上、GitHub の規約 D.5 により、他の利用者には GitHub の機能の範囲で利用・表示・フォークによる複製をする許諾が生じる。README の記載はこれと矛盾しない書き方になっている。
- GitHub の規約 D.4 により、GitHub は内容を保存・処理でき、公開リポジトリではその範囲に AI 機能の学習が含まれる。J.3 の opt-out はこの許諾（D.4〜D.8）には及ばない。非公開リポジトリは E.3 の定めにより、AI 機能への入力にした場合などに限られる。公開した時点で、第三者のクローラーなどによる収集も現実には防げない。
- D.6: ライセンスを表示したリポジトリへの投稿はそのライセンスに従う、という定め。外部の PR を受け付けない運用なので、いまは関係が薄い。
- 判定: **適合に見える**（根拠: README の記載が規約の許諾範囲を除外していない）。公開を続けるか・ライセンスを付けるかは本人の判断で、この文書は変更を提案しない。

## 4. 商標

- 第三者の名称（Anthropic、Claude、Claude Code、OpenAI、ChatGPT、Codex、GitHub、Vercel、CodeRabbit、Bambu Lab、Bambu Studio、X2D、Manifold など）は、使っている製品・対象の機器を説明するための言及に限られる。ロゴ・ブランド素材は使っていない（初回の棚卸し）。
- Claude Code の Legal and compliance は、Claude Code や Anthropic の名称・ロゴを自分の製品名・ロゴに使うこと、提携を示唆する使い方を禁じている。現状の言及はこれに当たらないと読める。
- 判定: **適合に見える**（根拠: 説明的な言及のみ）。
- 自分のアプリ名（FORM / 3D Studio）について、商標の先行調査は **未実施**。今回も調査していない。公開デプロイしない個人利用（ソースは公開）なら問題になりにくいと見られるが、公開・提供を考える段階で調べる。

## 5. データの流れ

| データ | 現状の行き先 | 備考 |
|---|---|---|
| 指示文（アプリでの入力） | 外部へ送らない（モックで解釈）。サーバー版は自分の環境の SQLite に保存 | 実 API 接続後は Anthropic（API）へ送る設計。サーバー側だけ |
| 参考画像 | 既定（モック）では外部へ送らない。サーバー版では端末内で縮小して自分のサーバー（`/api/generate`）へ送る | 実 API を有効にすると Anthropic（API）へ送る実装がある（`server/providers/anthropic.js`。既定は無効で未接続）。Phase 7A・7D の外部送信は、送る前に個別承認 |
| メッシュ・設計データ・書き出し（STL/GLB/3MF） | 端末とサーバー内だけ。現状は外部送信なし | 静的プレビューは端末内だけで動く。実 API を有効にすると、現在の設計データ（寸法などの仕様）を指示文と一緒に Anthropic（API）へ送る実装がある（未接続） |
| アプリのログ | サーバー内のみ | 秘密をログに出さない方針（SECURITY.md） |
| 開発のコード・Issue・PR の本文 | Anthropic（Claude Code の会話とクラウドセッションの VM）、OpenAI（ChatGPT の PM 役、Codex のレビュー）、GitHub（公開）、連携アプリ（CodeRabbit、Vercel） | どれも公開リポジトリの内容が中心。各社の学習設定は 6 章 |
| 開発エージェントのテレメトリー | Anthropic と、その委託先（Data usage の記載）。使用量の計測値はコード・指示文・ファイルパスを含まないとされる。エラー報告は第三者のエラー追跡サービスへ送られ、送る前に秘密などを伏せるとされる。フィードバック機能を使うと、コードを含む会話記録が送られ長期に保持される | 設定で止められる（フィードバックは使うときだけ送られる） |
| 静的プレビューの配信物 | Vercel（ビルドが抑止されている間は新たに送られない。Vercel 側の変数の状態は未確認） | Hobby の既定では学習に使われうる（表 A） |

## 6. 本人・PM の確認が要る点

アカウント画面や本人の判断でしか確かめられない点。この文書は設定・権限の変更を提案しない。

1. 学習・データ保持の設定: Anthropic（claude.ai の個人設定）、OpenAI（ChatGPT のデータ設定。Codex にも及ぶ）、Vercel（Hobby のチーム設定の学習 opt-out）、GitHub（D.4 の AI 学習。J.3 の opt-out は D.4 の許諾には及ばないため、公開を続ける限り避けられないことの承知）。
2. Anthropic Console: 付帯クレジットの適用製品、認証、自動チャージ OFF、予算の上限（実 API 試験の前。CLAUDE.md の条件）。
3. 連携アプリ（GitHub App）に与えている権限の範囲と対象リポジトリ。
4. AI が本人の GitHub アカウントの権限で書き込み・マージ操作を行う運用について: GitHub の規約（B.4。B.3 は参考）と OpenAI の Service Terms（§7・§14）のどちらでも、その結果の責任は本人に帰属する。現行の権限分担は本人が決めた運用であり、この文書は変更を提案しない。責任の所在を承知のうえで続けるかの確認事項として記す。
5. CodeRabbit の無料枠が、OSS ライセンスのない公開リポジトリにも適用されるとの理解でよいか（必要なら本人が問い合わせる）。
6. `docs/design-reference.html` の試作の出所、アプリのアイコンが自作であること。
7. OpenAI の仲裁条項の opt-out をするかどうか（期限は規約の定めによる）。
8. 外部の生成サービス（表 A-2）の無料の Web 枠で試すかどうか。無料枠の入力・出力は、公開ライセンスの扱い（Meshy）や事業者が使える扱い（Tripo）になる。送ってよい内容（人物の写真・他人の著作物・私的な画像は送らない）。
9. 外部の生成サービスを有料で使う場合: 学習に使われない設定（Meshy は連絡が要る）、前払いが戻らないこと（Tripo）、自動更新・自動チャージが切れていること、上限額（docs/phase7d-comparison.md の本人判断の項目と同じ）。
10. ローカルのモデルを取得する前: 配布ページのライセンス表記が表 A-2 と同じか、利用の承認の操作が要るか（本人の操作）。
11. Tailscale は Serve だけを使い、Funnel を有効にしないこと（公開は別の承認）。
12. Bambu Studio・プリンターを LAN のみで使うか、クラウド・Handy を使うか。LAN のみの場合の実際の通信先（実機で確かめる）。

## 7. 専門家に相談が望ましい点

- AI エージェントが本人名義で行った操作（書き込み・マージ・外部サービスへの送信）について、日本法のもとでの責任と、海外の規約（準拠法がカリフォルニア州法、仲裁条項）との関係。
- AI が生成したコードに第三者の OSS のコードが混入した場合の扱い（OpenAI の Service Terms §4 も可能性を明記している）と、その検出の要否。
- ライセンスを付けない公開ソースの扱い（GitHub の規約が与える許諾の範囲、第三者による学習・複製への対応）。
- 将来、公開・第三者提供・販売をするときの商標（アプリ名の先行調査）と、生成物（3D データ・印刷物）の権利。
- 外国の事業者（表 A-2 の生成サービス。規約上の準拠法は米国の州・香港など）へ画像を送るときの、個人情報と著作物の扱い。日本の居住者に対する消費者保護の規定との関係。
- AGPL-3.0 のソフト（Bambu Studio）を、改変・配布せずに使うだけの場合の義務の有無。
- 地域を限るライセンス（Hunyuan3D。EU・英国・韓国を除く）のモデルで作った物を、その地域へ送る・その地域で使う場合の扱い。
- 無料枠で作った物の権利（CC BY 4.0 など）と、将来の販売・第三者提供。
- Emscripten 生成物の MIT 表示の要否のような、表示義務の細部（実務上は表示を足すのが簡単）。

## 8. 段階別の再確認

| 段階（ROADMAP） | 再確認すること |
|---|---|
| Phase 6 最終受入 | この文書の表 A・B を更新（規約の日付の変化、同梱物の版）。表 B の要確認（Emscripten の表示、アイコン・参考資料の出所）の扱いを決める。6 章の未回答の項目を残すなら残すと記録 |
| Phase 6.5 実取込の前 | 利用者ファイル（STL/OBJ/GLB）の出所と権利の扱い、公開リポジトリに私的なファイルや画像を置かないこと、取込ファイルのライセンス表示の保持 |
| Phase 7A 実 API の前 | Anthropic の Commercial Terms・Usage Policy・料金・モデル名の最新、Console の設定（6 章 2）、送るデータ（指示文・参考画像）の範囲と保持、学習に使われないことの確認 |
| Phase 7B モデル取得の前 | モデル・依存ライブラリ・生成物のライセンス（Hunyuan3D の地域・規模条項など、docs/generation-research.md の調査を最新化）、GPL ツールの分離 |
| Phase 7D 外部送信の前 | Meshy・Tripo・Rodin などの規約（出力の所有、無料枠の出力の扱い、学習への利用、準拠法）、無料 Web 枠と API 枠の区別、画像の権利と個人情報 |
| Phase 8 実環境の前 | Tailscale・Bambu Studio 関連の規約、Docker イメージに含まれる依存の表示、公開しない構成の確認 |

## 9. 未確認・限界

- 法的な判断はしていない。条文の読みは AI の解釈で、誤りがありうる。
- ページの取得は取得ツールの抽出を通している。原文の全文を一字ずつ照合してはいない。抽出が空だった箇所（Vercel の Fair Use の「公正な利用の例」の欄）は未確認。
- ページに日付の表示がないもの: Claude Code の Legal and compliance と Data usage、GitHub の Acceptable Use Policies、Codex の GitHub 連携の手引き。Codex のヘルプ記事は相対表示（「6 hours ago」）のみ。
- 開けなかったページ: npmjs.com の `manifold-3d` のページ（HTTP 403。レジストリの情報で代えた）。
- 今回開き直していないもの: Max プラン付帯の API クレジットの適用範囲を述べたヘルプ記事、Anthropic の Privacy Policy、OpenAI の Privacy Policy、GitHub の Privacy Statement、GitHub の規約 J 章（AI 機能）の全文と opt-out の手順（J.3 が D.4〜D.8 に及ばないことだけ確認）、CodeRabbit の Plans のドキュメント（docs 側のページ）。
- 上流ライセンスの照合で、Emscripten・Clipper2・musl は main ブランチの LICENSE を見た。`manifold-3d` 3.5.5 のビルドに使われた版の LICENSE ではない。WASM の中身は文字列の検索だけで、含まれるライブラリを網羅的には特定していない。
- 推移依存 6 件（MIT 5、Apache-2.0 1）は package-lock の記載だけで、上流と照合していない。
- 日本在住者に対する各社の規約の特則（消費者保護、準拠法の扱い）は調べていない。
- アカウント画面・契約・連携アプリの権限・学習設定は見ていない（6 章）。
- 候補サービス（A-2）は 2026-12-19 に公開ページを読んだ初回の記録で、多くは取得ツールの要約のみ（表の「照合」の欄）。引用で確かめたのは表に挙げた文だけで、文書全体を読み通してはいない。Meshy と Tripo の規約のページは途中で切れて取得された。開けなかったもの: Bambu Lab の Privacy Policy（HTTP 403 / 402）、MakerWorld の規約（403）。開いていないもの: 各モデルの配布ページ（重みのライセンス表記）、Hyper3D の Privacy Policy、Meshy の印刷の追加条項、Tencent のクラウドの規約、Tailscale の Acceptable Use Policy、各社の料金ページ（2026-12-08 の調査のまま）。
- 候補サービスの調査は、開発エージェントが下位のモデルに読ませた結果を、主要な文だけ別の取得で引用として確かめ直したもの。条項番号と要旨には誤りがありうる。
- アプリ名の商標の先行調査は未実施。
