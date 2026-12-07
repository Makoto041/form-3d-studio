# UI 見直し 2026-12-07 — 修正前後の比較

[DESIGN.md](../../../DESIGN.md) を必須仕様として、スマホ画面の情報設計を作り直したときの記録。

- **画像はすべて模擬**: Chromium で iPhone 相当の画面サイズ・タッチ・UA を再現して撮影した。**iPhone 実機（Safari）の画像ではない**。フォントも実機のヒラギノではなく、撮影環境の代替フォントで描かれている。
- **3D は実メッシュ**: 写っているモデルは、書き出しと同じ形状エンジンが作ったメッシュを WebGL で描いたもの。レンダリング済みの絵や写真ではない。形状（ジオメトリ）は今回変更していない。
- **キーボード**: 実物のキーボードは出せないため、`visualViewport` の高さだけを縮め、空いた領域に灰色の板を置いている。
- 修正後の画像は `npm run shots` で撮り直せる。修正前は、見直し前のコミット（`10fdd66`）の画面を同じ手順で撮影した。
- 見た目の最終判断は本人が行う。ここにある画像とテストの合格は、デザインの品質を証明するものではない。

## 情報の階層をどう変えたか

| | 修正前 | 修正後 |
|---|---|---|
| 主役 | ステージは画面の約 38%。上に寸法と保存状態のチップ、下に 3 つのボタン、床に方眼 | ステージは約 46%。上に何も重ねず、方眼は既定で切（メニューの「技術表示」で出せる）。接地影と陰影で立体感を出す |
| 常に見える操作 | タブ 5 枚・候補チップ 7 個・保存/STL/GLB の 3 ボタン・元に戻す/やり直す/視点の 3 ボタン・送信 | 塗りのボタンは「送信」だけ。ほかは文字の入口 2 つ（詳細、保存・書き出し）と、上部バーのアイコン 2 つ |
| 寸法・素材/色・検証・履歴 | チャットと同格のタブ | 「詳細」シート。ステージを見たまま調整できるよう、会話の領域だけを覆う |
| 保存と出力 | 同格のボタン 3 つが常設 | 「保存・書き出し」1 つにまとめ、STL / GLB はその中の選択肢。保存済みなら保存ボタンを出さない |
| 元に戻す・視点 | ステージ上に常設 | メニューに集約。加えて、直前の AI の変更は返答の文末から取り消せ、視点は動かしたときだけ戻すボタンが出る |
| 検証結果 | 検証タブを開くまで分からない | 注意・問題があるときだけ、寸法の横に「注意 1 件」のように出る。問題があれば書き出しを止める |
| 作品一覧 | 画面下から出る小さなシート | 独立した全画面の「コレクション」 |
| 状態の表示 | 枠つきのチップ（AI: モック、未保存の新規作品…） | 小さな文字（モック応答、未保存、保存済み v1） |
| キーボード表示中 | 入力欄が保存ボタンの裏に隠れる | ステージを縮め、最新のやりとりと入力欄を残す |
| 320px 幅 | 横にはみ出し、「作品」ボタンが押せない | はみ出しなし |

## 390 × 844

| 状態 | 修正前 | 修正後 |
|---|---|---|
| 起動直後 | <img src="before/390/01-start.webp" width="260" alt="修正前: 起動直後"> | <img src="after/390/01-start.webp" width="260" alt="修正後: 起動直後"> |
| 通常画面（指示 → 生成後） | <img src="before/390/02-normal.webp" width="260" alt="修正前: 通常画面（指示 → 生成後）"> | <img src="after/390/02-normal.webp" width="260" alt="修正後: 通常画面（指示 → 生成後）"> |
| 詳細: 寸法 | <img src="before/390/03-details-dims.webp" width="260" alt="修正前: 詳細: 寸法"> | <img src="after/390/03-details-dims.webp" width="260" alt="修正後: 詳細: 寸法"> |
| 詳細: 素材・色 | <img src="before/390/04-details-material.webp" width="260" alt="修正前: 詳細: 素材・色"> | <img src="after/390/04-details-material.webp" width="260" alt="修正後: 詳細: 素材・色"> |
| 詳細: 検証 | <img src="before/390/05-details-quality.webp" width="260" alt="修正前: 詳細: 検証"> | <img src="after/390/05-details-quality.webp" width="260" alt="修正後: 詳細: 検証"> |
| 詳細: 履歴 | <img src="before/390/06-details-history.webp" width="260" alt="修正前: 詳細: 履歴"> | <img src="after/390/06-details-history.webp" width="260" alt="修正後: 詳細: 履歴"> |
| 保存・書き出し | <img src="before/390/07-export.webp" width="260" alt="修正前: 保存・書き出し"> | <img src="after/390/07-export.webp" width="260" alt="修正後: 保存・書き出し"> |
| キーボード表示中（模擬） | <img src="before/390/08-keyboard.webp" width="260" alt="修正前: キーボード表示中（模擬）"> | <img src="after/390/08-keyboard.webp" width="260" alt="修正後: キーボード表示中（模擬）"> |
| エラー | <img src="before/390/09-error.webp" width="260" alt="修正前: エラー"> | <img src="after/390/09-error.webp" width="260" alt="修正後: エラー"> |
| コレクション | <img src="before/390/10-collection.webp" width="260" alt="修正前: コレクション"> | <img src="after/390/10-collection.webp" width="260" alt="修正後: コレクション"> |

### 修正後のみ（390 × 844）

| 状態 | 修正後 |
|---|---|
| 保存後の「保存・書き出し」（保存ボタンは消え、書き出しだけが残る） | <img src="after/390/07b-export-saved.webp" width="260" alt="保存後の「保存・書き出し」（保存ボタンは消え、書き出しだけが残る）"> |
| メニュー（元に戻す・視点・技術表示など） | <img src="after/390/11-menu.webp" width="260" alt="メニュー（元に戻す・視点・技術表示など）"> |
| トレー | <img src="after/390/12-tray.webp" width="260" alt="トレー"> |
| 受け皿 | <img src="after/390/13-saucer.webp" width="260" alt="受け皿"> |
| 検証に注意があるとき（寸法の横に「注意 1 件」） | <img src="after/390/14-quality-note.webp" width="260" alt="検証に注意があるとき（寸法の横に「注意 1 件」）"> |

## 430 × 932

| 状態 | 修正前 | 修正後 |
|---|---|---|
| 起動直後 | <img src="before/430/01-start.webp" width="260" alt="修正前: 起動直後"> | <img src="after/430/01-start.webp" width="260" alt="修正後: 起動直後"> |
| 通常画面（指示 → 生成後） | <img src="before/430/02-normal.webp" width="260" alt="修正前: 通常画面（指示 → 生成後）"> | <img src="after/430/02-normal.webp" width="260" alt="修正後: 通常画面（指示 → 生成後）"> |
| 詳細: 寸法 | <img src="before/430/03-details-dims.webp" width="260" alt="修正前: 詳細: 寸法"> | <img src="after/430/03-details-dims.webp" width="260" alt="修正後: 詳細: 寸法"> |
| 詳細: 素材・色 | <img src="before/430/04-details-material.webp" width="260" alt="修正前: 詳細: 素材・色"> | <img src="after/430/04-details-material.webp" width="260" alt="修正後: 詳細: 素材・色"> |
| 詳細: 検証 | <img src="before/430/05-details-quality.webp" width="260" alt="修正前: 詳細: 検証"> | <img src="after/430/05-details-quality.webp" width="260" alt="修正後: 詳細: 検証"> |
| 詳細: 履歴 | <img src="before/430/06-details-history.webp" width="260" alt="修正前: 詳細: 履歴"> | <img src="after/430/06-details-history.webp" width="260" alt="修正後: 詳細: 履歴"> |
| 保存・書き出し | <img src="before/430/07-export.webp" width="260" alt="修正前: 保存・書き出し"> | <img src="after/430/07-export.webp" width="260" alt="修正後: 保存・書き出し"> |
| キーボード表示中（模擬） | <img src="before/430/08-keyboard.webp" width="260" alt="修正前: キーボード表示中（模擬）"> | <img src="after/430/08-keyboard.webp" width="260" alt="修正後: キーボード表示中（模擬）"> |
| エラー | <img src="before/430/09-error.webp" width="260" alt="修正前: エラー"> | <img src="after/430/09-error.webp" width="260" alt="修正後: エラー"> |
| コレクション | <img src="before/430/10-collection.webp" width="260" alt="修正前: コレクション"> | <img src="after/430/10-collection.webp" width="260" alt="修正後: コレクション"> |

## 320 × 568（横にはみ出さないことの確認）

| 状態 | 修正前 | 修正後 |
|---|---|---|
| 起動直後 | <img src="before/320/01-start.webp" width="220" alt="修正前: 起動直後"> | <img src="after/320/01-start.webp" width="220" alt="修正後: 起動直後"> |
| 通常画面（指示 → 生成後） | <img src="before/320/02-normal.webp" width="220" alt="修正前: 通常画面（指示 → 生成後）"> | <img src="after/320/02-normal.webp" width="220" alt="修正後: 通常画面（指示 → 生成後）"> |
| 詳細: 寸法 | <img src="before/320/03-details-dims.webp" width="220" alt="修正前: 詳細: 寸法"> | <img src="after/320/03-details-dims.webp" width="220" alt="修正後: 詳細: 寸法"> |
| 詳細: 素材・色 | <img src="before/320/04-details-material.webp" width="220" alt="修正前: 詳細: 素材・色"> | <img src="after/320/04-details-material.webp" width="220" alt="修正後: 詳細: 素材・色"> |
| 詳細: 検証 | <img src="before/320/05-details-quality.webp" width="220" alt="修正前: 詳細: 検証"> | <img src="after/320/05-details-quality.webp" width="220" alt="修正後: 詳細: 検証"> |
| 詳細: 履歴 | <img src="before/320/06-details-history.webp" width="220" alt="修正前: 詳細: 履歴"> | <img src="after/320/06-details-history.webp" width="220" alt="修正後: 詳細: 履歴"> |
| 保存・書き出し | <img src="before/320/07-export.webp" width="220" alt="修正前: 保存・書き出し"> | <img src="after/320/07-export.webp" width="220" alt="修正後: 保存・書き出し"> |
| キーボード表示中（模擬） | <img src="before/320/08-keyboard.webp" width="220" alt="修正前: キーボード表示中（模擬）"> | <img src="after/320/08-keyboard.webp" width="220" alt="修正後: キーボード表示中（模擬）"> |
| エラー | <img src="before/320/09-error.webp" width="220" alt="修正前: エラー"> | <img src="after/320/09-error.webp" width="220" alt="修正後: エラー"> |
| コレクション | <img src="before/320/10-collection.webp" width="220" alt="修正前: コレクション"> | <img src="after/320/10-collection.webp" width="220" alt="修正後: コレクション"> |

## 自動テストで確かめたこと（`npm run e2e`）

- 390×844 / 430×932 / 320×568 のすべてで、既定の画面・詳細の 4 項目・保存と書き出し・コレクション・メニューに、横へはみ出す要素が無い
- 既定の画面にタブ・候補チップ・保存/出力ボタン・塗りのボタンが無い。ステージの高さは画面の 44〜56%
- 回転・ピンチ拡大・視点を戻す、モックへの指示、寸法の確認と変更、素材の変更、検証と履歴の確認、保存、STL / GLB の書き出し、再読み込み後の復元
- 書き出した STL の外形寸法が、その時点で表示している設計と一致する（指示で変えた直後、過去の版へ戻した直後も含む）
- キーボード表示中（模擬）に、上部バー・ステージ・最新の返答・入力欄が見えている範囲に収まり、設計が失われない
- 押せる要素はすべて 44×44px 以上で、名前（ラベル）を持つ。詳細シートとメニューはキーボードで開閉でき、閉じるとフォーカスが元の場所へ戻る
- 検証に問題があると既定の画面に表示され、書き出しが無効になる

配色のコントラスト（本文 7:1 以上、補助の文字 4.5:1 以上、形で見分ける線 3:1 以上）は `npm test` で確認している。

## 確認できていないこと

- iPhone 実機（Safari / ホーム画面に追加した状態）での見え方、ヒラギノでの文字組み、セーフエリア、実際のキーボードの挙動
- 実機での描画性能（陰影と接地影を足したため。Chromium のソフトウェア描画では問題なし）
- スクリーンリーダー（VoiceOver）での読み上げ。確認したのは名前の有無とフォーカスの移動まで
