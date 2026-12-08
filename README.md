# FORM / 3D Studio

個人専用の、スマホ中心の 3D 制作環境。iPhone で言葉で指示 → 実メッシュを生成・回転・寸法編集 → 保存 → STL/GLB 出力。印刷直前の確認だけ Mac の Bambu Studio で行う（Bambu Lab X2D 向け）。

非公開・追加課金なし・自動印刷なし。AI は既定でモック（決定論的なルール解釈）で動き、API キーなしで全機能とテストを再現できる。

## できること

- **言葉で生成・修正**: 「直径15cmの鉢が入る鉢カバー」「高さを20mm高く」「この鉢に合う受け皿」「200x90x22のペントレー」
- **実メッシュの 3D 表示**: 画面の主役。ドラッグで回転、ピンチ/ホイールで拡大、ダブルタップで視点リセット
- **寸法・素材・色の直接編集**: 「詳細」シートで、3D を見たまま調整。成立しない寸法の組み合わせは適用せず理由を表示。元に戻す/やり直し
- **形状**: 鉢カバー（リブ・ねじれ・絞り）、角丸トレー、受け皿
- **作品管理**: SQLite に保存。版の履歴を残し、過去の版へ戻せる。未保存の編集は端末内の下書きに自動保存
- **品質検証**: 閉じたメッシュ・退化面・体積・造形範囲・肉厚・推定実効肉厚・オーバーハング。**検査していない項目も必ず表示**
- **出力**: 「保存・書き出し」からバイナリ STL（mm）、GLB（色つき）。保存済みの版はサーバーからも取得可能
- **PWA**: ホーム画面に追加でき、サーバーに届かないときも起動・編集・STL 出力・端末内の簡易解釈が使える

## 使い方

Node.js 22.13 以上。

```bash
npm start            # http://127.0.0.1:8787 で起動（モック AI、データは ./data）
npm test             # ユニット・統合テスト（依存のインストール不要）
npm run build        # 構文・import・配信物の検査と、サンプル STL/GLB の生成 (dist/samples)

npm run build:static    # プレビュー版（サーバーなしの静的な配信物）を dist/site に作る。Vercel が実行するのもこれ
npm run preview:static  # 上を作って http://127.0.0.1:8788 で配る（API なし。作品はブラウザの中に保存）

npm ci && npm run e2e   # iPhone 相当の画面での通しテスト（要 Playwright の Chromium）
npm run shots           # UI レビュー用のスクリーンショット (dist/screenshots)
```

`npm start` と `npm test` と `npm run build` と `npm run build:static` は依存パッケージなしで動く。`npm ci` が必要なのは、通しテスト（Playwright）と実 API（公式 SDK）を使うときだけ。

初めて通しテストを動かす環境では `npx playwright install chromium` を一度実行する。

## 構成

```
shared/   ブラウザとサーバーの両方で動く中核（形状エンジン・設計スキーマ・検証・STL/GLB・モック解釈）
server/   Node 標準ライブラリだけの HTTP サーバー（API・SQLite・予算管理・AI プロバイダー）
web/      PWA 本体（ビルド不要の ES モジュール、依存なしの WebGL ビューア）
test/     ユニット・統合テスト (node:test)
e2e/      iPhone 相当画面での通しテスト (Playwright)
docs/     設計 (architecture.md)、デプロイと実 API (deploy.md)、UI 見直しの記録 (ui-review/)
```

設計の考え方は [docs/architecture.md](docs/architecture.md)、Docker・Tailscale Serve・実 API の有効化手順は [docs/deploy.md](docs/deploy.md)。

動かす場所は 2 つ: **開発・プレビューは Vercel**（PR ごとの静的なプレビュー。モック応答のみ、作品は開いた端末のブラウザの中、Vercel のログインで本人に限定）、
**本番は自宅 Debian + Docker Compose + Tailscale**（いまは未稼働）。Vercel への接続は本人の操作が必要で、手順と未検証の項目は [docs/deploy.md の 5 章](docs/deploy.md#5-vercel-プレビュー開発確認用)。

画面の見た目と情報設計は [DESIGN.md](DESIGN.md)（v2）と参照画像 [docs/design-reference.html](docs/design-reference.html) が必須仕様。参照画像との比較と各状態の画面は [docs/ui-review/2026-12-07-v2](docs/ui-review/2026-12-07-v2/README.md)、その前の見直しは [docs/ui-review/2026-12-07](docs/ui-review/2026-12-07/README.md) にある（どちらも Chromium による模擬で、実機の画像ではない）。

## AI と課金

- 既定はモック。実 API（Claude）は `FORM_AI_PROVIDER=anthropic` と `ANTHROPIC_API_KEY` の**両方**をサーバーに設定したときだけ有効。CI では常にモック。
- AI が返すのは厳格な JSON の設計データだけ。形状生成はローカルの決定論的エンジンが行い、AI の出力をコードとして実行する経路はない。
- 月間予算（既定 $20）・1 日の回数上限・タイムアウト・再試行上限・出力トークン上限を実装済み。上限に達する呼び出しは開始前に止まる。
- 設定項目は [.env.example](.env.example) を参照。

## 未検証・既知の制約

次の項目は**未検証**で、完了扱いにしていない。

- **実 API**: Claude API アダプタは偽クライアントでのテストのみ。実際の応答・料金・付帯クレジットの適用範囲は未確認。
- **iPhone 実機**: 確認は Chromium での iPhone 相当画面のみ。Safari / ホーム画面追加後の動作、共有シートでの STL 保存、キーボード表示時のレイアウト（模擬でのみ確認）、実機での文字組みと描画性能は未確認。
- **見た目の承認**: UI は DESIGN.md（v2）の参照画像に合わせて組み直したが、最終的な見た目の確認は本人が行う。テストの合格はデザインの品質を示さない。
- **実機印刷**: 未実施。Bambu Lab X2D の造形範囲は暫定値（256 mm 立方、`FORM_PRINTER_BUILD_MM` で変更可）。
- **Vercel プレビュー**: 設定とビルドは用意したが、Vercel への接続・デプロイ・iPhone での確認は未実施（本人のログインが必要）。確認は手元の静的サーバーと Chromium のみ。
- **自宅サーバー / Tailscale Serve**: 手順は用意したが未実施。Docker イメージのビルドと起動は開発環境で確認済み。
- **メッシュ検証の限界**: 自己交差、厳密な最小肉厚、サポート要否、反り、水密性は検査していない。基本検証 OK は印刷の成功を保証しない。印刷前に Bambu Studio で確認すること。
- **形状の範囲**: パラメトリックな 3 形状のみ。自由形状・取っ手・仕切りなどは未対応（任意コード実行を伴う生成は、隔離実行の設計とレビュー後）。
- **認証なし**: アクセス制御は「ループバックのみで待ち受け + Tailscale の tailnet 内に限定」に依存する。インターネットへ公開しないこと。
