# FORM / 3D Studio

個人専用のスマホ中心の3D制作環境。Bambu Lab X2D向け。自宅サーバーが使えるまで、GitHub上で開発・テストを進める。

## 開発方針
- iPhoneで自然言語の設計指示、実メッシュの3D表示、寸法編集、保存、STL出力。MacはBambu Studioでの最終確認のみ。
- Claude公式APIとローカル形状生成を分離。Max付帯クレジットを使用する方針だが実API接続・適用範囲は未確認。初期はモックのみ、APIキー不要。
- 非公開リポジトリ、追加課金・外部公開・自動印刷禁止。
- `npm test` で形状検証、`npm run build` でブラウザ試作版を生成。
- 詳細は `CLAUDE.md` を参照。

現時点は開発中。実機印刷・iPhone実機・API接続は未検証。
