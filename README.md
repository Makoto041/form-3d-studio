# FORM / 3D Studio

個人専用のスマホ中心の3D制作環境。Bambu Lab X2D向け。自宅サーバーが使えるまでGitHubで開発する。

## 現在の試作
Node.js 22以上で `npm test`、`npm run build` を実行し、生成された `index.html` をブラウザで開く。依存パッケージ・APIキー不要。実メッシュの回転、寸法編集、STL出力、ブラウザ内保存に対応。

## 開発方針
- iPhoneで自然言語指示、実メッシュの3D表示、寸法編集、保存、STL出力。MacはBambu Studioで最終確認。
- Claude公式APIとローカル形状生成を分離。Max付帯クレジットを使用する方針だが実API接続・適用範囲は未確認。初期はモックのみ。
- 非公開、追加課金・外部公開・自動印刷禁止。
- 自宅サーバー、Tailscale、実API接続は後工程。
- 詳細は CLAUDE.md を参照。

実機印刷・iPhone実機・API接続は未検証。STLの基本検証は印刷成功を保証しない。
