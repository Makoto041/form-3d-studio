# デプロイと実 API

自宅サーバーが使えるようになってからの手順。**ここに書いた手順は未実施**（Docker イメージのビルドと起動だけ開発環境で確認済み）。

原則: インターネットへ公開しない。待ち受けはループバックのみ、iPhone からは Tailscale の tailnet 内でだけ開く。

## 1. ローカル（Mac・サーバーで直接）

```bash
git clone <このリポジトリ> && cd form-3d-studio
npm start                      # http://127.0.0.1:8787 （モック AI）。.env があれば読み込む
```

データは `./data/form-studio.sqlite`。バックアップはこのファイル（と `-wal` / `-shm`）をサーバー停止中にコピーする。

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

## 3. Tailscale Serve（tailnet 内だけに HTTPS で出す）

PWA のホーム画面追加と Service Worker には HTTPS が必要なので、Tailscale Serve を使う。

```bash
tailscale serve --bg 8787      # https://<マシン名>.<tailnet>.ts.net → 127.0.0.1:8787
tailscale serve status
```

- **`tailscale funnel` は使わない**（Funnel はインターネットへ公開する機能）。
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
