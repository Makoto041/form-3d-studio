# デプロイと実 API

動かす場所は 2 つ。役割が違うので、混ぜない。

| | 開発・プレビュー（Vercel） | 本番（自宅 Debian + Docker Compose + Tailscale） |
|---|---|---|
| 状態 | 設定とビルドは用意済み。**Vercel への接続は本人の操作が必要で未実施**（[5 章](#5-vercel-プレビュー開発確認用)） | 自宅サーバーが使えないため**未実施**（1〜4 章） |
| 中身 | 静的ファイルだけ（`npm run build:static`）。サーバーも API も無い | Node サーバー + SQLite |
| AI | モック応答のみ（ブラウザの中の決まった規則）。実 API は呼べない・呼ばない | 既定はモック。設定すれば実 API（予算管理つき） |
| 3D 生成・検証・STL/GLB/3MF | ブラウザの中 | ブラウザ（表示）とサーバー（保存済みの版の書き出し） |
| 作品の保存先 | 開いた端末のブラウザの中（localStorage）。**同期しない** | サーバーの SQLite |
| 見える範囲 | Vercel Authentication で本人の Vercel ログインに限定（設定は本人が行う） | Tailscale の tailnet 内だけ |
| 費用 | Hobby（無料）プランの範囲。有料機能は使わない | 自宅の機器のみ |

プレビューで作った作品は自宅サーバーへ移らない。プレビューは「画面と操作を iPhone で確かめる場所」で、作品を貯める場所ではない。

1〜4 章は自宅サーバーが使えるようになってからの手順。**ここに書いた手順は未実施**（Docker イメージのビルドと起動だけ開発環境で確認済み）。

原則: インターネットへ公開しない。待ち受けはループバックのみ、iPhone からは Tailscale の tailnet 内でだけ開く。

## 1. ローカル（Mac・サーバーで直接）

```bash
git clone <このリポジトリ> && cd form-3d-studio
npm start                      # http://127.0.0.1:8787 （モック AI）。.env があれば読み込む
```

注意: macOS で直接 `npm start` した場合、設計画面は動くが、自由造形の重い処理（取り込み・組み立て・書き出し。模擬の生成の取り込みを含む）は 503 になる（子プロセスのメモリを計測できないため安全側で止める）。メモリを計測できる Linux（Docker を含む）で動かす。

データは `./data/form-studio.sqlite`。バックアップはこのファイル（と `-wal` / `-shm`）をサーバー停止中にコピーする（手順は 6 章）。

## 2. Docker

```bash
cp .env.example .env           # 必要な項目だけ有効にする（何も変えなければモックで動く）
docker compose up -d --build
docker compose ps              # healthy になることを確認
curl http://127.0.0.1:8787/api/health
```

- `compose.yaml` はホストの `127.0.0.1:8787` にだけ公開する。`0.0.0.0` に変えない。
- データは名前付きボリューム `form-data`（コンテナ内 `/data`）。
- 更新は `git pull && docker compose up -d --build`。
- コンテナ全体のメモリ上限の案（`compose.memlimit.example.yaml`、暫定・未適用）と実環境の確認手順は [7 章](#7-メモリの-os-上限phase-6-の実環境ゲート案手順のみ実環境は未検証)。

## 3. Tailscale Serve（tailnet 内だけに HTTPS で出す）

PWA のホーム画面追加と Service Worker には HTTPS が必要なので、Tailscale Serve を使う。

```bash
tailscale serve --bg 8787      # https://<マシン名>.<tailnet>.ts.net → 127.0.0.1:8787
tailscale serve status
```

- **`tailscale funnel` は使わない**（Funnel はインターネットへ公開する機能）。
- **`docker run -p 8787:8787` のようにポートを直接公開しない**。イメージの中では全インターフェース（`FORM_HOST=0.0.0.0`）で待ち受けており、ホスト側の割り当てを `127.0.0.1:8787:8787`（`compose.yaml` の指定）に限ることで外から届かなくしている。Docker のポート公開は、ホストのファイアウォール（ufw など）を通らずに届くことがある。
- **`FORM_ALLOWED_HOSTS=*` にしない**（Host の検査が無効になり、Origin の検査も緩む）。Host と Origin の検査は、ブラウザ経由の攻撃を防ぐためのもので、認証ではない。
- **tailnet に入れる端末を本人のものに限る**（ACL で絞る。machine sharing で他人に共有しない）。サーバーに届いた人は、全作品の閲覧・作成・変更・削除・書き出しと、実 API を有効にしていれば予算の上限までの利用ができる。
- このリポジトリのコードは公開されている。API の形は誰でも読めるので、「場所を知られていないこと」を保護として当てにしない。
- Serve 経由のホスト名を許可リストに足す。`.env` に `FORM_ALLOWED_HOSTS=<マシン名>.<tailnet>.ts.net` を設定して再起動する。
  設定しないと「このホスト名でのアクセスは許可されていません」(421) になる。
- iPhone 側は Tailscale アプリで同じ tailnet に接続し、Safari で上の URL を開いて「ホーム画面に追加」。

### サーバー稼働後に確認すること（未検証項目）

- [ ] iPhone の Safari で開き、指示 → 生成 → 回転・ピンチ → 修正 → 保存 → STL 出力まで通す
- [ ] ホーム画面に追加して起動できる。機内モードでも起動し、編集と STL 出力ができる
- [ ] STL 出力で共有シートが出て「ファイルに保存」できる（出ない場合は通常のダウンロードになる）
- [ ] キーボード表示中に入力欄と最新のメモが隠れず、キャンバスのモデルが残る（模擬でのみ確認済み）
- [ ] ホーム画面から起動したとき、上下のセーフエリアにヘッダーやドックが食い込まない（模擬でのみ確認済み）
- [ ] 見出しが Georgia、本文がヒラギノで描かれ、参照画像（docs/design-reference.html）と並べて違和感がない
- [ ] Mac で STL を Bambu Studio に読み込み、スライスできる
- [ ] **形状カーネル（WebAssembly）が iPhone の Safari で読み込める**（コレクション › Samples の Modular / Duo が表示される）。ホーム画面から起動した場合と機内モードでも同じ
- [ ] 検証タブの結果（別スレッドでの実測）が数秒以内に出る。出ない場合はメインスレッドでの計算に切り替わるので、その間の操作の重さを確認する
- [ ] 加工のある形（Modular など）で、詳細のスライダーを動かしたときの追従が許容できる
- [ ] 入力欄の添付アイコンから写真を選べる（写真ライブラリ / カメラ）。大きな写真でも縮小して添付できる
- [ ] 3MF を Bambu Studio に読み込み、部品が別オブジェクトとして並び、寸法が mm で合っている（Duo の本体と受け皿）
- [ ] 実プリント: Duo の本体と受け皿のすき間（指定 2mm）、寸法、排水穴、仕切りの厚さ（1.6mm）、Organic の張り出し部を確認する

## 4. 実 API を有効にする前の確認

実 API は課金が発生する。次を**本人が**確認してから有効にする。

- [ ] Claude Console で、付帯クレジットが API 利用に適用されること（適用製品・対象の組織/ワークスペース）
- [ ] 自動チャージ（auto-reload）が **OFF** であること。可能なら Console 側でも月間の利用上限を設定する
- [ ] 使用するモデル名と単価を公式の料金表で確認し、`.env` の `FORM_AI_MODEL` / `FORM_AI_PRICE_*` と一致させる
- [ ] `FORM_AI_MONTHLY_BUDGET_USD`（既定 20）と `FORM_AI_DAILY_REQUEST_LIMIT`（既定 100）を決める

有効化:

```bash
npm ci --omit=dev              # 公式 SDK を入れる（Docker イメージには含まれている）
# .env に次の 2 行を設定する。鍵の値は .env にだけ書き、Git・ログ・チャットに出さない。
#   FORM_AI_PROVIDER=anthropic
#   ANTHROPIC_API_KEY=...
docker compose up -d           # または npm start（どちらも .env を読み込む）
curl http://127.0.0.1:8787/api/health    # provider.name が anthropic、budget が期待どおりか確認
```

既定の設定での目安: 1 回の生成の見積り上限は約 $0.23（再試行 1 回ぶん込みの最悪値）。実績はこれより大幅に小さい見込みだが、
**実測は未実施**。最初の数回は `/api/health` の `budget.spentUsd` と Console の利用量を見比べ、計測のずれがないか確認する。

無効化はいつでも `FORM_AI_PROVIDER` を消して再起動（モックに戻る）。予算に達した場合は自動で AI 生成だけが止まり、
寸法編集・保存・出力はそのまま使える。

### 実 API で最初に確認すること（未検証項目）

- [ ] 生成が成功し、返答と形が指示に沿っている
- [ ] 記録された費用（`budget.spentUsd`）が Console の実績と概ね一致する
- [ ] 範囲外の指示・対応できない指示（自由形状など）で、設計が壊れず説明が返る
- [ ] **構造化出力のスキーマ（プラン）が API に受理される**（`const` / `anyOf` を使っている。受理されない場合はスキーマの書き方を直す）
- [ ] 修正の指示で、返ってくる変更操作が指示した項目だけになっている（触れていない値は構造上変わらないが、余計な操作が混ざらないか）
- [ ] 参考画像つきの指示で、画像の特徴が `observations` に「画像から分かる / 推測 / 分からない」の区別つきで返り、設計に反映される
- [ ] 画像つきの 1 回あたりの費用が、予約額（画像ぶんの最悪値を含む）を超えない

## 5. Vercel プレビュー（開発・確認用）

自宅サーバーなしで、PR ごとの画面を iPhone で開いて確かめるための環境。**Vercel への接続・デプロイ・iPhone での確認は未実施**（開発環境からは Vercel にログインできないため、下の「本人が一度だけ行うこと」が必要）。
確認できているのは、同じ配信物を手元の静的サーバーで配り、iPhone 相当の画面（Chromium）で通したところまで。

この章の記号: **【準備済み】** = リポジトリ側の設定で、手元のテストで確かめた。**【本人】** = 本人の画面操作が要る。**【費用】** = 追加費用が出ないことを本人が確かめる項目。
**【未検証】** = 実際の Vercel では一度も確かめていない（5.5 に一覧）。準備済みであることは、実環境で動くことを意味しない。

### 5.1 仕組み

```
GitHub ──push / PR──▶ Vercel がビルド: npm run build:static（依存のインストールなし）
                                            └─▶ dist/site/ = web/ + shared/ + sw.js（静的ファイルだけ）
iPhone の Safari ──Vercel ログイン──▶ PR ごとのプレビュー URL ──▶ ブラウザの中で モック解釈・メッシュ生成・保存・STL/GLB/3MF 出力
```

- **プレビュー版かどうかはビルド時に決まる**。`web/js/config.js` の `BACKEND` を、静的ビルドだけが `'local'` に書き換える。
  サーバー版（`npm start`）は `'server'` のままで、通信に失敗しても端末内の保存へ黙って切り替わることはない（保存は失敗として伝える）。
- 画面からは同じ `api`（`web/js/api.js`）を呼ぶ。プレビュー版ではその中身が `web/js/local-backend.js` になり、
  サーバーと同じ規則（入力の検証、版番号、並び順、エラーの種類）で、作品と版をブラウザの localStorage に保存する。
- 画面の下の状態は「端末内モック」と出る（サーバー版は「モック応答」）。メニュー（…）の一番下に、何がどこで動いているかの説明を出す。
- `vercel.json` の内容: フレームワークなし・インストールなし・`dist/site` を配信、サーバーと同じ保護ヘッダー（CSP など）、
  検索除け（`X-Robots-Tag: noindex, nofollow`）、**main からはデプロイしない**（`git.deploymentEnabled.main: false`。理由は 5.4）。
  関数・環境変数・鍵は使わない。
- PM 連携のロック専用ブランチ（`claude/pm-bridge-lock`）も `git.deploymentEnabled` でデプロイしない設定（`test/static-site.test.js` が `scripts/pm-bridge.config.json` と名前の一致を確かめる）。

手元で同じものを見る: `npm run preview:static`（`dist/site` を作り、http://127.0.0.1:8788 で配る。`/api/...` は 404）。

### 5.2 本人が一度だけ行うこと

順番が大事。**この変更（vercel.json）が main に入ってから**リポジトリを Vercel に取り込む。
先に取り込むと、設定のないままリポジトリの中身がそのまま配信される。

もう 1 つ大事なこと: Vercel は**新しいプロジェクトの最初のデプロイを、どのブランチからでも必ず本番（production）として扱う**。
本番ドメインは既定の保護（Standard Protection）の対象外なので、保護の設定より先に URL ができると、その URL は誰でも開ける状態になり得る。
これを防ぐため、`vercel.json` の `ignoreCommand`（`scripts/vercel-ignore.js`）が、環境変数 `FORM_PREVIEW_PROTECTED` が `1` でない限りビルドをスキップする（fail-closed）。
スキップされたデプロイでは配信物ができないので、最初の取り込みでは開ける URL ができない見込み。
**この変数は秘密ではなく、「保護を設定して確認した」という本人の合図にすぎない。** API キーなどの秘密は一切設定しない。
**この仕組みの Vercel 上での実動作は未検証**（実環境で確かめていない）。公式文書で確かめられたのは「終了コード 0 でスキップ（状態は CANCELED）、1 で続行」まで。
次の 3 点は公式文書から確かめられていない: (a) スキップされたデプロイに URL が発行されないこと、(b) Preview 環境に入れた変数がこの判定から見えること
（文書は「ビルド時に使えるシステム環境変数」とだけ書いている。見えない場合はビルドが常にスキップされる＝公開はされないがプレビューも作れないので、知らせてほしい）、
(c) 新しいプロジェクトの保護の既定値。なお、スキップされたデプロイも Hobby の 1 日あたりのデプロイ数に数えられる。
そのため、②のあとで③の前に、必ず URL の保護を自分の目で確かめる。

1. **① プロジェクトを作る。【本人】【費用】**
   1. Vercel に個人アカウント（Hobby プラン・無料）でログインする。支払い方法は登録しない。【費用】Pro などへの変更の案内が出ても進まない。Usage 画面に Hobby と出ていることを見る。
   2. アカウント（チーム）の設定で、**Model Training（コンテンツを AI の学習に使う許可）をオプトアウトする**。
      利用規約上、Hobby プランでは既定でコンテンツが学習に使われ得る（設定で外せる）。設定画面の正確な場所は未確認。
   3. 「Add New… → Project」で GitHub の `form-3d-studio` を取り込む。Vercel の GitHub アプリには、このリポジトリだけを許可する。
      - 設定は変えない（`vercel.json` が Build Command・Output Directory・Install Command・Ignored Build Step を決める）。
      - この時点では**環境変数を入れない**。最初のビルドはスキップされ、URL はできない（見込み）。Deployments 一覧で「Canceled / Ignored」などになっていることを見る。
2. **② Deployment Protection を設定する。【本人】** プロジェクトの Settings → **Deployment Protection** → Vercel Authentication を有効にし、対象を **All Deployments** にして Save。
   （新しいプロジェクトの既定は Standard Protection で、本番ドメインだけは保護されない。All Deployments も Hobby で使える。）
   Shareable Links と Protection Bypass for Automation は作らない（どちらも保護を通り抜ける経路になる）。Password Protection は Hobby では使えない。
3. **③ 保護を確認してから、スイッチを入れる。【本人】**
   1. **ログアウトした別のブラウザ（またはプライベートブラウズ）で、プロジェクトの URL を全部開き、Vercel のログイン画面になることを確かめる**
      （ビルドがスキップされているので、「見つからない」などの表示になることもある。アプリの画面が出たら公開されている。その場合はデプロイを削除し、②をやり直す）。
   2. Settings → Environment Variables で、**Preview 環境だけ**に `FORM_PREVIEW_PROTECTED` = `1` を追加する。Production には付けない（main は `vercel.json` でもデプロイしない設定）。
      API キーなどほかの変数は入れない。
4. **④ PR を再デプロイする。【本人】【未検証】** PR を開く（または既存の PR に push する、または Vercel の Deployments から Redeploy する）と、Vercel がプレビューを作る。
   PR の Vercel のコメントか、Deployments 一覧から URL を開く。ログアウトしたブラウザで、この URL もログイン画面になることを再確認する。
5. プレビューが作られない場合: 開発エージェントのコミットは作者が本人の GitHub アカウントではない。Hobby では「コミットの作者がチームの所有者であること」を
   求める記述があり（個人アカウントのリポジトリには適用しないとも書かれていて、**どちらになるかは不明**）、止められる可能性がある。
   そのときは Vercel の Deployments → **Create Deployment** でブランチ名を指定して作る（この操作も未確認）。それでも作れなければ、この方式は成り立たないので知らせてほしい。

### 5.3 iPhone で確かめる

1. iPhone の Safari で PR のプレビュー URL を開く。Vercel のログイン画面が出るので、本人の Vercel アカウントでログインする。
2. 指示 → 生成 → 回転 → 修正 → 保存 → STL 出力を通す。状態が「端末内モック」になっていること。
3. 必要なら「ホーム画面に追加」。

知っておくこと:

- **URL ごとに別のアプリ・別のデータ**になる。作品（localStorage）・下書き・Service Worker・ホーム画面のアイコンは URL（オリジン）単位。
  PR ごと、さらに push ごとの URL でも別になる。同じ PR を続けて見るときは、ブランチの URL（`…-git-<ブランチ名>-…vercel.app`）を使うと push をまたいで残る。
- Vercel のログインも URL ごとに求められる。
- ブラウザのデータを消すと作品は失われる。その URL が開けなくなった場合（デプロイの削除など）も取り出せない。残したい形は STL/GLB/3MF で書き出す。
- 一度開けば通信なしでも起動して使える（Service Worker）。ただしログインの確認が先に走る場面の挙動は未確認。
- 実 API・写真からの生成・サーバー側の機能は、プレビューでは動かない（サーバーが無い）。それらの確認は自宅サーバーで行う。

### 5.4 公式の仕様で確認したこと（2026-12-08 時点）

| 項目 | 確認した内容 | 出典 |
|---|---|---|
| 料金 | Hobby は無料。上限（転送 100 GB/月、デプロイ 100 回/日、ビルド 45 分 など）を超えると一時停止になり、課金はされない | [plans/hobby](https://vercel.com/docs/plans/hobby)、[limits](https://vercel.com/docs/limits) |
| 用途 | Hobby は個人・非商用の利用に限る。Vercel は Hobby のプロジェクトを予告なく停止・削除できる | [Terms of Service](https://vercel.com/legal/terms) |
| 学習利用 | Hobby ではコンテンツが AI の学習に使われ得る。チームの設定でオプトアウトできる | [Terms of Service](https://vercel.com/legal/terms) |
| 非公開リポジトリ | 個人アカウントの非公開リポジトリは Hobby で使える（GitHub の Organization の非公開リポジトリは不可）。作者が Vercel のプロジェクトに入れるコミットだけがデプロイされる | [git/vercel-for-github](https://vercel.com/docs/git/vercel-for-github) |
| PR ごとのプレビュー | push のたびにプレビューを作る。ブランチごとの固定 URL と、デプロイごとの URL がある | [git](https://vercel.com/docs/git)、[generated-urls](https://vercel.com/docs/deployments/generated-urls) |
| 最初のデプロイ | 新しいプロジェクトの最初のデプロイは、どのブランチからでも必ず本番になる | [environments](https://vercel.com/docs/deployments/environments) |
| コミットの作者 | 非公開リポジトリでは、作者が Vercel のプロジェクトに入れるコミットだけをデプロイする。Hobby では作者がチームの所有者であること。ただし「個人の Git アカウントには適用しない」とも書かれている | [git](https://vercel.com/docs/git) |
| 手動のデプロイ | Deployments → Create Deployment で、ブランチ名やコミットを指定して作れる | [git](https://vercel.com/docs/git) |
| 非公開アクセス | Vercel Authentication は全プランで使え、対象を All Deployments にできる。既定の Standard Protection は本番ドメインを保護しない。URL は保護を設定しなければ誰でも開ける | [deployment-protection](https://vercel.com/docs/deployment-protection)、[vercel-authentication](https://vercel.com/docs/deployment-protection/methods-to-protect-deployments/vercel-authentication) |
| 検索除け | プレビューには Vercel が `X-Robots-Tag: noindex` を付ける（`vercel.json` でも全 URL に付けている） | [environments](https://vercel.com/docs/deployments/environments) |
| `vercel.json` | `framework: null`、`installCommand: ""`（インストールを飛ばす）、`buildCommand`、`outputDirectory`、`headers`、`git.deploymentEnabled`（ブランチごとに自動デプロイを止める） | [vercel-json](https://vercel.com/docs/project-configuration/vercel-json)、[git-configuration](https://vercel.com/docs/project-configuration/git-configuration) |
| Node | ビルドは 26.x（既定）・24.x・22.x。`engines.node` が `>=22.13` なので、既定では 26.x が選ばれる | [node-js-versions](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions) |
| `.vercelignore` | `.gitignore` と同じ書き方で、Vercel へ渡すファイルを除く | [vercel-ignore](https://vercel.com/docs/deployments/vercel-ignore) |

main からデプロイしない理由: main のデプロイは本番ドメインに出る。保護の設定（5.2 の ②）が抜けていると、その URL は誰でも開ける。
main へのマージのたびに本番が更新されないよう、既定では止めてある。ただし上の「最初のデプロイ」の規則があるので、これだけでは本番ドメインを空にできない。
公開を防ぐのは 5.2 の ②（All Deployments）と ③-1（ログアウトして確認）で、この設定はその代わりにならない。
本番ドメインには最初のデプロイが残り、更新されない。確認には PR（ブランチ）の URL を使う。
「main の最新をいつも同じ URL で開きたい（作品も同じ場所に残したい）」場合は、All Deployments の保護を確かめたうえで、
`vercel.json` の `git.deploymentEnabled` を消す（別の PR で行う。`test/static-site.test.js` の期待値も合わせて変える）。

### 5.4.1 リポジトリを公開した後の注意

5.4 の「非公開リポジトリ」と「コミットの作者」の行は、公開した後は当てにできない。公開後は次を確かめる（どれも Vercel の画面での本人の操作。実環境では未検証）。

- **フォークからの PR**: `vercel.json` と `scripts/vercel-ignore.js` は PR 側のコミットのものが使われるので、フォークの PR はビルドを止める仕組み（`FORM_PREVIEW_PROTECTED`）を書き換えられる。Settings → Git の **Git Fork Protection** を有効のままにし、フォークの PR のデプロイを承認しない。
- **Deployment Protection**: Vercel Authentication を **All Deployments** にする。Shareable Links と Protection Bypass を作らない。リポジトリの公開・非公開とは別の設定で、公開しても自動では変わらない。
- **確認**: ログアウトしたブラウザで、本番ドメインと既存のプレビュー URL がログイン画面になる（またはデプロイが存在しない）こと。
- **環境変数**: `FORM_PREVIEW_PROTECTED` 以外を入れない（秘密を置かない）。配信物はサーバーも鍵も含まない。
- PR に付く Vercel のコメント（プレビューの URL）と GitHub Actions のログは、公開後は誰でも読める。

### 5.5 未検証（完了扱いにしない）

- [ ] Vercel でのビルドと配信（実際のデプロイは一度も行っていない）。Node 26 でのビルド（手元と CI は Node 22）
- [ ] リポジトリを取り込んだ直後の挙動: `git.deploymentEnabled.main: false` で取り込み時のデプロイが止まるか（**不明**）。どちらでも 5.2 の ② と ③-1 をすぐ行う
- [ ] 開発エージェントが作者のコミットで、プレビューが自動で作られるか（**不明**。5.2 の 5）
- [ ] `.vercelignore` が GitHub 連携のビルドでも効くか（**不明**。効かなくても配信物は変わらない。配るのは `dist/site` だけ）
- [ ] ログアウトしたブラウザから、どの URL もログイン画面になること（5.2 の ③-1 と ④）
- [ ] Model Training のオプトアウトの設定場所と、設定できたこと
- [ ] iPhone の Safari で、Vercel のログイン → 指示 → 生成 → 回転 → 修正 → 保存 → STL 出力（共有シート）が通る
- [ ] iPhone でホーム画面に追加して起動できる。ログインの期限が切れたときの挙動
- [ ] Vercel がプレビューに差し込むツールバー（コメント機能）と CSP の相性（外部のスクリプトは CSP で止まる見込み。画面に影響が無いこと）
- [ ] `vercel.json` のヘッダーが実際の応答に付いていること（手元の静的サーバーでは、同じ設定を読んで付けて確かめた）
- [ ] タスクプールの子がヒープ超過で落ちるときは、子プロセスの abort（SIGABRT）になるので、core dump の設定（`ulimit -c`・systemd の `LimitCORE`）に注意する（巨大な core ファイルが残りうる。**未実測**）
- [ ] 自由造形の取り込み・組み立て・書き出しは子プロセスのプールで実行する（B2-2）。環境変数は既存の `FORM_TASK_WORKERS` / `FORM_TASK_TIMEOUT_MS` / `FORM_TASK_HEAP_MB` / `FORM_TASK_MAX_QUEUE`、子の常駐メモリ（RSS）の監視の `FORM_TASK_RSS_MB`（既定 768MB）・`FORM_TASK_RSS_POLL_MS`（既定 100ms）（既定は 1・30 秒・256MB・16。**RSS の 2 つの既定は暫定値**で、実環境の実測と独立レビューのあとに決める。根拠の一部は、面 39.9 万の GLB〔27.4MB〕の取り込みと自己交差の検査で子のピークが 324MB・346MB だった実測だけ。組み立て・書き出しの上限付近は未測定）。RSS の監視は補助で、OS による強制の上限ではない。メモリを読めない環境（`/proc` が無い）では、重い処理は常に実行しない。解除する設定は無い。**自由造形の重い処理（取り込み・組み立て・書き出し・自己交差の検査）は、メモリを計測できる環境（Linux の `/proc`）でだけ動く。macOS で直接 `npm start` すると、その処理は 503 `task_unlimited`（安全に実行できない）になる。macOS では Docker（Linux のコンテナ）で動かす。** 直接動かしても、設計画面（パラメトリックの設計の生成・編集・保存・書き出しは子プロセスを使わない）は動く。一方、模擬の自由造形の生成も取り込みを子プロセスで行うので、この環境では 503 になる（コードの確認。macOS 実機での実行は未検証）。子の停止は子だけで、子孫には及ばない（いまの worker は子孫を作らない）256MB では面 39.9 万への修復・平坦化・穴あけが 500 `task_out_of_memory` になる（保存済みの作品の表示・書き出しも同じ。上限を上げるかは本人の判断待ちで、既定は変えていない）。コンテナのメモリ上限は、子 1 体の V8 ヒープ（既定 256MB）に加え、ヒープ外（WASM・ArrayBuffer）と親の分を見込む（**未実測**）
- [ ] RSS の監視が入力を拒否する範囲（読めない・超過のとき）: ready 時、待機していた子へ件を送る直前、実行中のポーリング、結果・失敗の段階。送信の直前に読めなければ入力を送らず 503 `task_unlimited`、超過なら入力を送らずその子を捨てて新しい子で実行する（確認済み: 差し替えた読み取りの単体・HTTP の試験）。例外: 子がすでに死んでいる（終了済み・ゾンビ）ときはこの確認の対象にせず、終了の処理に任せて 500 `task_crashed` を返す（死んだ子は入力を処理しない。終了の途中と判定されたときは 503）。実行中のポーリングの時点では入力はすでに子に届いている。残る限界は、確認から送信までの隙間・ポーリング間隔のあいだの短いピーク・OS が強制する上限ではないこと（詳細は docs/architecture.md）。実際の /proc で待機中の子が計測不能になる状況の通しは未検証。
- [ ] 更新時の注意（子プロセスの RSS の上限）: 既存の環境で `FORM_TASK_HEAP_MB` が 768 以上なら、`FORM_TASK_RSS_MB`（既定 768）を `FORM_TASK_HEAP_MB` より大きく設定しないと、起動時に「FORM_TASK_RSS_MB は FORM_TASK_HEAP_MB より大きくしてください。」で止まる（`loadConfig` で確認済み）。`FORM_TASK_RSS_MB` は小さくしすぎない（製品の子は起動しただけで RSS 約 68〜74MB。これに近いと重い処理が毎回止まる）。

## 6. DB のバックアップ・復元・旧版へ戻すとき

**未実施・未検証**: 本番（自宅サーバー）での移行・復元は一度もやっていない。やるときは別の承認が要る。このコードは DB の自動削除・自動復元をしない。
下の手順のうち、開発用 DB（一時ディレクトリ）で確かめたのは「バックアップを戻すと、移行が再び当たり、移行後に保存したメッシュ作品が無くなる」ことだけ（`test/mesh-works.test.js`）。

- **移行の前にバックアップを取る**: DB はコードの新しい版を最初に開いたときに移行される（版 6 で `works.content` と `mesh_versions` が入る）。
  サーバーを止め（`Ctrl-C`／`docker compose stop`）、`form-studio.sqlite` と、あれば `-wal` / `-shm` を**同時に**別の場所へコピーする（どれか 1 つだけだと整合しない）。
  サーバーを止めずに取る方法は、このコードベースでは試していないので書かない。
- **復元**: サーバーを止め、今の `form-studio.sqlite`・`-wal`・`-shm` を退避（消さない）してから、バックアップの `.sqlite`（と `-wal` / `-shm`）を同じ名前で置き、起動する。
  新しいコードで開けば移行が再び当たる。バックアップ以降に保存した作品・履歴・生成の記録は戻らない。
- **旧版のコードへ戻す前に**: 旧コードには「DB の版が新しすぎる」ときの拒否処理が**無い**ので、移行後の DB をそのまま渡しても防げない（開けてしまい、読み書きで壊れる）。
  旧版へ戻す側が先に確かめること: `sqlite3 form-studio.sqlite 'PRAGMA user_version'`（または `node -e "console.log(new (require('node:sqlite').DatabaseSync)(process.argv[1]).prepare('PRAGMA user_version').get())" form-studio.sqlite`）が、旧コードの対応版（版 5 以前）より大きければ、その DB を旧コードに渡さない。
  移行前のバックアップを戻す。「旧版へそのまま差し替える」は安全ではない。
- **戻すと失うもの**: 移行後に保存したメッシュ作品とその版は失われる（バックアップに無い）。設計の作品は、バックアップを取った時点のものに戻る。
- **このコードの側の拒否**: このコードは、DB の版が自分の版より新しいと、DB を変更せず接続を閉じて起動を失敗させる（試験あり）。新しいコードの DB を、より古い版のこのコードが壊すことは防ぐが、拒否の無い旧コードには効かない。

## 7. メモリの OS 上限（Phase 6 の実環境ゲート。案・手順のみ、**実環境は未検証**）

FORM-P6-MEMLIMIT-01 の④（Compose 案）と⑤（実環境の手順と証跡）。**これはデプロイ・特権の付与・追加費用の承認ではない。** 自宅サーバーが使えないので、ここに書いたことは 1 つも実環境で実行していない。Phase 6 のモック段階の受入とは別の受入である。

> **ゲート**: 7.3 の手順が済み、独立した安全性レビューと PM が証跡を受け入れるまで、**外部の実入力（利用者のファイル取り込み）と実生成の出力（7B〜7D）を処理しない**。

### 7.1 いまの構成で、メモリについて何が設定されているか

| 項目 | 設定 | 場所 | 状態 |
|---|---|---|---|
| 子の V8 ヒープ（old） | 256MB（`FORM_TASK_HEAP_MB`） | `server/config.js` | 実装済み・単体試験あり。ヒープ外は対象外 |
| 処理の時間 | 30 秒 | `FORM_TASK_TIMEOUT_MS` | 同上 |
| 同時に動く子 / 待ち行列 | 1 / 16 | `FORM_TASK_WORKERS` / `FORM_TASK_MAX_QUEUE` | 同上 |
| 子 1 体の RSS | 768MB・100ms ごとに /proc を読む（暫定値） | `FORM_TASK_RSS_MB` / `FORM_TASK_RSS_POLL_MS` | 実装済み・合成試験と HTTP 回帰あり。間隔のあいだのピークと子孫の合算は保証しない（VmHWM も同様） |
| メモリを読めない環境 | 重い処理は実行しない（`task_unlimited`） | `server/tasks/pool.js` | 実装済み（Linux 以外では 503） |
| コンテナ全体のメモリ・swap | **無い** | `compose.yaml` | 案: `compose.memlimit.example.yaml`（未適用） |
| pids の上限・init | **無い** | 同上 | 案（同上） |
| 再起動の方針 | `unless-stopped` | `compose.yaml` | あり。OOM で親が落ちても再起動する |
| 特権の削減 | `cap_drop: ALL`・`no-new-privileges`・`read_only`・非 root | `compose.yaml`・`Dockerfile` | あり（この案も特権を足さない） |
| 子の oom_score_adj / 本番必須フラグ | **無い** | - | 未実装（実装する場合も、親の生存は保証されない） |
| prlimit・仮想アドレスの上限 | **無い** | - | 実測まで保留（V8・WASM の予約で誤停止の見込み） |
| 実環境での強制の確認 | **未** | ROADMAP「実環境ゲート」 | 7.3 の手順を後日実施 |

### 7.2 Compose 案（`compose.memlimit.example.yaml`）

- **別ファイルの案にした理由**: `compose.yaml` を変えると、`docker compose up` の既定の挙動（と 2 章の手順）が、実測前の暫定値で変わってしまう。別ファイルは自動で読み込まれない（自動で読まれるのは `compose.override.yaml` / `.yml` と `docker-compose.override.yaml` / `.yml` だけで、このリポジトリには無い）ので、既定は不変。使うときは `-f compose.yaml -f compose.memlimit.example.yaml` と明示する。実測と安全レビューのあと、確定した値を `compose.yaml` に取り込む。
- **値（すべて暫定・実測前）**: `mem_limit: 2560m`、`memswap_limit: 2560m`（swap を使わせない）、`pids_limit: 256`、`init: true`。
- **計算**（既定の 1 体・RSS 768MB のとき）: 子 768MB × 2（捨てた子の回収と次の子の起動が重なる一瞬を想定）＋ 親 512MB（**仮定。未測定**。親は SQLite・設計の組み立て・最大 32MiB の取り込みを持つ。30 秒ごとの HEALTHCHECK の `node -e` や `docker exec` も同じ cgroup で動くが、この仮定には入れておらず、余裕の 25% で吸収する想定）＝ 2048MB。25% の余裕を足して 2560MB。ヒープ 256MB < RSS 768MB（`server/config.js` が強制）なので、子 1 体の上限と矛盾しない。`FORM_TASK_WORKERS` を n にするなら、子 768MB × 2n ＋ 親 512MB ＋ 余裕で計算し直す（捨てた子の終了を待たずに次の子を起動するので、n 体が同時に捨てられると最大 2n 体が重なる。最大 8 体では 12GB を超えるので、ホストの実メモリと照らす）。**既存のヒープ・時間・同時数・RSS の上限は緩めない。**
- **この上限が意味しないこと**: 個々の子の強制上限ではない（コンテナ全体の合計）。親と子は同じ cgroup なので、上限に達すると OOM killer が**親を選んで落とす可能性がある**（`oom_score_adj` で子を先に選ばれやすくしても保証にならない）。落ちると、処理中の要求は失われ、`restart` で再起動する。確定済みの版は SQLite にあるので不変のはずだが、**これは 7.3 で実測する**。
- **再起動の方針**: 現状の `unless-stopped` のまま。`on-failure:N` で再起動を打ち切る案は、落ち続けても気づきにくい面と、サーバーが止まったままになる面があり、実測前には決めない。
- **未採用（追加の権限・構成が要る。本人の承認なしには足さない）**: privileged / `cap_add`、ホストの cgroup の書き込みマウント・委譲による子ごとの cgroup、子を別コンテナに分ける構成（親の生存には最も強いが構成が大きく変わる。実測後に比較）、`ulimit` の `as` / `data`。
- **この環境で確かめたこと**（開発用のクラウド環境。2026-12-19）: 設定の合成だけ。`docker compose -f compose.yaml -f compose.memlimit.example.yaml config` が成功し、`mem_limit: "2684354560"`・`memswap_limit: "2684354560"`・`pids_limit: 256`・`init: true` の 4 項目が出ること、`compose.yaml` だけのときはこの項目が出ないこと（既定の挙動は変わらない）。**コンテナは起動していない**。
- **確かめていないこと**: 実環境（自宅サーバー）での起動、cgroup に上限が設定されること、上限が強制されること（7.3 の手順 A〜C はすべて未実施）。上の合成の確認は、構文とキーの名前の確認であって、上限が効くことの証拠ではない。実環境では、手順 A4 で同じ合成の確認をやり直す。

### 7.3 実環境の確認手順（Debian + Docker Compose。本人または後日の作業者）

全体の方針: **読み取り → 小さな合成負荷 → 上限に達したときの挙動**の順。各段階の期待と違ったら、そこで止めて次へ進まない。ホスト全体を圧迫する負荷は、この手順に入れない。

**記録の作り方**: 結果は「コマンド名・出力の該当する数行・日付」だけを記録する。`docker inspect` や `docker compose config` の全文、`env`、`.env` の中身は貼らない（環境変数に鍵が入りうる）。ホスト名・tailnet 名・IP・利用者のファイル名は、記録の前に消す。確認用の出力は `--format` や `grep` で絞る。

**中止の条件**（どれか 1 つでも）: ホストのメモリの空き（`free -m` の available）が 1GB を切った／ホストの swap が増え続ける／ssh や Tailscale が応答しない／期待と違う結果が出た。中止したら、7.4 で戻す。

**手順 A: 読み取りだけ（何も起動しない）**

| # | コマンド | 期待 | 記録 |
|---|---|---|---|
| A1 | `stat -fc %T /sys/fs/cgroup` | `cgroup2fs`（cgroup v2）。`tmpfs` なら v1 なので、止めて報告（`memory.events` の読み取りも変わる） | 出力 1 行 |
| A2 | `docker info --format '{{.CgroupVersion}} {{.CgroupDriver}}'` と `docker info 2>&1 \| grep -i warning` | `2 systemd` など。`No swap limit support` などの警告が無い | 出力と警告の有無 |
| A3 | `free -m` / `swapon --show` | ホストの実メモリが 2560MB に 1GB 以上の余裕を足した量（約 3.5GB）以上。swap の有無を記録 | 数値の行だけ |
| A4 | `docker compose -f compose.yaml -f compose.memlimit.example.yaml config \| grep -E '^\s*(mem_limit\|memswap_limit\|pids_limit\|init):'` | 4 項目が出る（行頭とキーで絞る。`config` は `.env` の値を展開するので、緩い grep は値の行を拾いうる。全文は記録しない） | grep の結果 |

**手順 B: 上限が設定されたことの確認（通常の起動。合成負荷なし）**

1. `docker compose -f compose.yaml -f compose.memlimit.example.yaml up -d --build` → `docker compose ps` が healthy。
2. `docker compose exec studio cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max /sys/fs/cgroup/pids.max` — 期待: `2684354560`（= 2560MiB）、`0`、`256`。**記録: この 3 行。** 値が `max` なら上限が効いていないので、そこで中止（7.4）。
3. `docker compose exec studio cat /sys/fs/cgroup/memory.events` — 期待: `oom_kill 0`（基準値として記録。`server/tasks/procmem.js` が読むのと同じファイル）。
4. `docker compose exec studio cat /proc/1/comm` — 期待: `docker-init`。続けてホストから `docker compose top studio` — 期待: node が init の子として並び、`<defunct>`（ゾンビ）が無い。（イメージに `ps` が入っていない見込みなので、コンテナ内の `ps` は使わない。未確認）

**手順 C: 上限が効くことの確認（上限より少し大きい確保を 1 回）**

**実行の前提（本人の承認が別に要る）**: 手順 C は実環境への操作で、この文書の統合は実行の承認ではない。**既存のデータ・鍵・実運用のサービスに触れない、隔離した試験用の構成**で行う。試験用の構成は、別のプロジェクト名 `-p form-memtest` と、追加ファイル `compose.memtest.example.yaml`（案）で作る。このファイルは、`studio` の `env_file`（実運用の `.env`）・`ports`・データのボリューム（`form-data`）を空にして、空の試験用ボリューム（`memtest-data`）だけを `/data` に付ける。実行の前に、次の合成を確かめる。`env_file` と `form-data` が出ず、4 項目（`init`・`mem_limit`・`memswap_limit`・`pids_limit`）が残ること。

```bash
docker compose -p form-memtest -f compose.yaml -f compose.memlimit.example.yaml -f compose.memtest.example.yaml config \
  | grep -E '^\s*(env_file|mem_limit|memswap_limit|pids_limit|init):|form-data'
```

期待: `env_file` と `form-data` の行が出ない。4 項目の行だけが出る。出たら実行しない。手順 A4・B も、この試験用の構成（`-p form-memtest` と 3 つの `-f`）でやり直してから進む。用意できなければ実行せず、未確認のままにする。現時点では実行・デプロイしない。

**この環境で確かめたこと**（2026-12-19）: 上の `config` の合成だけ。`env_file` と `form-data` が消え、`memtest-data` が `/data` に付き、4 項目が残ることを確かめた。**コンテナは起動していない**。起動・上限の強制は未確認。

**実行してよい条件**（すべて）: ① 手順 B の 2 で `memory.max` と `memory.swap.max`（= 0）が期待どおりに確認できた。OS の強制上限が確認できなければ実行しない。② 試験用の構成は実運用の `studio` と別のプロジェクトなので、原則は `studio` を止めずに行う。ホストの空きが足りないなどで `studio` を止める必要があるときは、**停止と再開それぞれに、別の本人の承認**が要る（実運用のサービスへの操作のため）。③ `free -m` の available が 3584MB（上限 2560MB ＋ 余裕 1024MB）以上。`studio` が動いたままだと、2 つのコンテナの合計で最大約 5GB を使いうるので、available で判断する。足りなければ実行しない。この確保は数秒で終わるので、実行中に人が中止の条件を見て止めることは当てにしない（事前の条件で守る）。止めた場合の再開は `docker compose up -d`（`compose.yaml` だけ）で行う。**暫定の上限（`compose.memlimit.example.yaml`）で実運用を起こさない**（ゲートが未達のため）。

使い捨ての別コンテナで、同じ上限を持つもの（動いている `studio` の cgroup は使わない）。上限の 2560MiB より 256MiB 大きい確保を 1 回だけ行う（上限に達して止められるまで、**ホストの実メモリを最大 2560MiB 使う**）。終了後の状態を読むため `--rm` は付けない。`OOMKilled` と終了コードだけを記録してから、自分が作ったコンテナだけを `docker rm` する:

```bash
C="docker compose -p form-memtest -f compose.yaml -f compose.memlimit.example.yaml -f compose.memtest.example.yaml"
$C run --name form-memtest-alloc --no-deps --entrypoint node studio \
  -e "const b=Buffer.alloc(2816*1024*1024,1); console.log('survived', b.length)"
echo "exit=$?"
docker inspect --format '{{.State.OOMKilled}} {{.State.ExitCode}}' form-memtest-alloc   # この 1 行だけを記録
docker rm form-memtest-alloc
$C down -v   # 試験用のプロジェクトのボリューム（form-memtest_memtest-data）だけを消す。-p を必ず付ける。実運用の form-data は構成に無い
```

- 期待: `survived` が出ずに強制終了（終了コード 137 = SIGKILL）。`survived` が出たら上限が効いていない → 7.4 の「試験用の構成」の手順で片付けて、ゲート不合格。
- **証跡の扱い**: 終了コード 137 だけでは、cgroup の OOM で止められたことの証明にしない（SIGKILL は別の理由でも起きる）。隔離した試験用の構成の OOM の記録（その cgroup の `memory.events` の `oom_kill` の増加、または `dmesg` の該当する `oom` の行。読める場合）を合わせて記録する。OOM の記録（`OOMKilled` が `true`、または上の `memory.events` / `dmesg`）が得られなければ、「上限の強制は未確認」として扱い、ゲートは通さない。`docker inspect` は上の `--format` の 1 行だけを記録し、全文は記録しない。
- ホストの空きが期待より減る・遅くなるなど中止の条件に当たったら、`docker kill` で止める（`docker ps` で自分が起動したコンテナだけを対象にする）。
- **限界**: これは「別コンテナが上限で止まる」ことだけを示す。**親と子が同じ cgroup のとき、親が落ちるか・子だけが落ちるか**は示さない。次の D は、設計の独立レビューと PM の承認の後に決める。

**手順 D: 親の生存・確定版の不変・復旧・出力拒否（未設計・要レビュー）**

PM の条件では、ホスト/親の生存、確定版の不変、後続の正常処理、失敗時の出力拒否を実証できなければ実環境ゲートは不合格。同じ cgroup の中で子だけに負荷をかける合成が必要だが、ヒープ外の確保を製品の子で起こす安全な方法（本番のコードに試験用の入口を入れずに行う方法）を、このブランチでは決めていない。**ここでは手順を書かない。** 決めるときの前提: 上限のあるコンテナの中だけで行い、1 回の確保は上限の近くにとどめ、前後で `memory.events` の `oom_kill`・親の PID・確定済みの版の取得結果（GET の応答の `version.token`）・`GET /api/health` を記録する。

### 7.4 元に戻す

戻し方は、どの構成を動かしたかで分ける。**試験用の構成（手順 C、`-p form-memtest`）の中止・後片付けで、実運用のプロジェクトに `down` を実行しない**（`-p` を付けない `docker compose down` は、試験用ではなく実運用のプロジェクトを止める）。

**試験用の構成（手順 C と、試験用の構成でやり直した A4・B）**: 同じ `-p form-memtest` と 3 つの `-f` だけで片付ける。実運用の `studio` には触れない。

```bash
C="docker compose -p form-memtest -f compose.yaml -f compose.memlimit.example.yaml -f compose.memtest.example.yaml"
docker rm -f form-memtest-alloc 2>/dev/null   # 手順 C の使い捨てコンテナが残っていれば消す
$C down -v                                    # 試験用のプロジェクトとそのボリュームだけを消す。-p を必ず付ける
```

**通常の構成（手順 B を実運用のプロジェクトに対して行った場合だけ）**: 実運用のサービスへの操作なので、本人の承認の範囲で行う。

```bash
docker compose down                      # 上限つきの構成を止める（volume は消さない。`-v` は付けない）
docker compose up -d                     # 従来の構成（compose.yaml だけ）へ。上限なしに戻るので、7.3 のゲートは未達のまま
```

ゲートが未達の間は、外部の実入力・実生成の出力を処理しない状態を維持する。

### 7.5 実環境でしか確かめられないこと（すべて未検証）

- [ ] cgroup v2・swap・Docker の警告の有無（A1〜A3）
- [ ] `mem_limit` / `memswap_limit` / `pids_limit` / `init` が実際に効く（B2〜B4）
- [ ] 上限を超える確保で OOM kill が起き、ホストに影響しない（C）
- [ ] 親（サーバー本体）の実メモリ（512MB は仮定）と、子 1 体の実際の峰。数値の確定（実測と独立した安全レビューが先）
- [ ] 親と子が同じ cgroup のときの OOM の挙動、親の生存、再起動後の復旧、確定版の不変、失敗時の出力拒否（D。手順は未設計）
- [ ] `pids_limit: 256` で通常の処理が止まらない（スレッドを数えるため）
- [ ] `oom_score_adj` の効き方（実装も未）、別コンテナ・委譲 cgroup 案との比較
- [ ] 親の 512MB の見積もりに入っていないものの実測: 待ち行列の入力（最大 16 件 × 最大 32MiB）と、親のプロセス内で動く設計モデルの形状処理（独立安全性レビュー P3-6）

### 7.6 この開発環境で OS 強制の上限を掛けなかった理由と、未検証の範囲

ROADMAP の Phase 6 は「OS 上限を掛けられない場合はその理由と未検証範囲を記録する」ことを求める。この開発用のクラウド環境（2026-12-19。自宅サーバーではない）で自分のコマンドで確かめた事実（実測）は次のとおり。

| 確かめたこと | 結果 |
|---|---|
| `docker --version` / `docker info` | クライアント 29.9.3 だけで、`docker info` に Server の節が無い（デーモンが無い）。コンテナは起動できない |
| `stat -fc %T /sys/fs/cgroup` | `tmpfs`。コントローラごとに分かれた v1 の配置（`memory`・`pids` 等）。`/sys/fs/cgroup/unified` だけが `cgroup2fs` だが、コントローラは `hugetlb` のみ |
| `/sys/fs/cgroup/memory.max` | 無い |
| `/sys/fs/cgroup/memory/memory.limit_in_bytes` | ルートは `9223372036854771712`（実質無制限）。このシェル自身の cgroup（`/proc/self/cgroup` の memory 行の配下）は `14338203648`（約 13.4GiB）で、環境の管理側が掛けた上限。読んだだけで変更していない |
| `prlimit` | あり（util-linux 2.39.3） |

掛けなかった理由:

1. **Docker のデーモンが無い**ので、`mem_limit` 等を持つ Compose 案（7.2）を起動して強制を確かめられない。確かめたのは設定の合成だけ（7.2）。
2. **cgroup が v1 の配置**で、手順 A1 は v2 を期待し、v1 なら止めて報告する決まり。`server/tasks/procmem.js` の OOM 読み取りは v2 の `memory.events` を先に、無ければ v1 の `memory.oom_control` を読む（試験で確認済み。実環境では未）が、手順 A〜C は v2 前提で、v1 向けには作っていない。この環境のメモリ上限は管理者側の仕組みの管轄で、ここで子の cgroup を作って上限を掛ける操作は、環境への介入になるので行わなかった。
3. **`prlimit --as`（仮想アドレスの上限）は、V8・WASM が大きな予約をするため誤停止する見込みで、実測していない**。7.1 のとおり保留のまま。

未検証の範囲（モック段階の Phase 6 では完了扱いにしない）: 手順 A〜C（実環境の cgroup v2 での上限の強制と OOM の記録）、`pids_limit` の影響、`oom_score_adj`、別コンテナ案との比較。

**手順 D（親と子が同じ cgroup のときの親の生存・確定版の不変・復旧・出力拒否）は実環境ゲートの項目で、モック段階の Phase 6 の完了条件ではない**（ROADMAP の原文: 「実環境ゲート未達では 6.5 の実利用者ファイル取込と 7B–7D の実生成外部メッシュ処理は不可」。モック段階は設計と既存制限の試験の合格で完了可能）。**手順 D は未設計・未検証のまま**で、決めるのは実環境ゲートの前。モック段階の合成の異常系は `test/p6-gate-synthetic.test.js` と既存の試験が既存の制限（ヒープ・時間・同時数・RSS の補助監視）の下で確かめる。これは OS 強制の代わりにはならない。
