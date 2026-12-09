# AI 3D 生成の選択肢比較（Issue #3 の調査記録）

- 調査日: 2026-12-08（全出典のアクセス日も同日）
- 方法: 公開文書のみ（公式ドキュメント・料金ページ・公式 GitHub・モデルカード・ライセンスファイル・リリースノート）。サインアップ、API 呼び出し、支払いは一切行っていない。
- **この文書は採用の決定ではない**。特定のサービスの契約・有料実行・鍵の設定は、本人の明示的な承認が別に必要（Issue #3）。
  コードには、ここに挙げたどのサービス・モデルのアダプタも入っていない（受け口と模擬だけ。[architecture.md](architecture.md) の 16〜19）。
- 注意: 数値はページ取得時に自動要約を介して抽出した。課金や導入の判断の直前に、該当ページを人間が再確認すること。モデルと料金は数週間単位で変わる。
- 表記: 【事実】= 公式文書に記載、【コミュニティ】= 個人・第三者の報告、【推定】= 本調査での推論。確認できなかった項目は「不明」。
- **実測は 1 つも無い**。GTX 1080 Ti・Apple Silicon での動作、生成時間、造形品質、水密率は、すべて文書と他人の報告に基づく。自宅サーバーが使えるようになってから測る。

### 別経路で再確認した項目

判断に効く 7 項目は、調査とは別に、該当ページを取り直して本文と照合した（2026-12-08）。いずれも下の記述と一致した。

| 項目 | 再確認した内容 | 出典 |
|---|---|---|
| Tripo API の単価 | テクスチャなし: H3.1 はテキスト $0.10・画像 $0.20、H3.5（プレビュー価格）はどちらも $0.30。従量制、チャージは $1 から | [52] |
| Tripo の失敗時 | 失敗・キャンセルしたタスクは課金されない（凍結したクレジットを戻す） | [57] |
| Meshy API の条件 | API は Pro 以上が必要。Mesh only は 7.5 / 7.1 / 6 が 20 クレジット、6-lite / t2 / t2.5 が 5、t3-preview が 10 | [63] |
| Hunyuan3D 2.0 のライセンス | 対象地域は EU・英国・韓国を除く全世界。出力に Tencent は権利を主張しない。出力を他の AI モデルの改善に使うこと・地域外での利用は不可。月間 100 万ユーザー超は別途ライセンスが必要 | [2] |
| Hunyuan3D-2.0 の VRAM | 形状のみ 6 GB、形状 + テクスチャ 16 GB（README） | [1] |
| PyTorch と Pascal | 2.14 が CUDA 12.x の wheel を出す最後。2.15 から Maxwell / Pascal / Volta はソースビルドのみ | [35] |
| Tencent HY 3D Global | Geometry（テクスチャなし）15 クレジット。前払い 1,000 クレジット $15、後払い $0.02 / クレジット。無料 200 クレジット（使い切っても後払いへ自動では切り替わらない）。失敗は非課金 | [79] |

補足: Hunyuan3D のライセンスは「商用利用可」と明記しているわけではない（地域内での無償の限定ライセンスと、大規模サービス向けの追加条件がある、という書き方）。
個人・非配布の利用は範囲内と読めるが、法的助言ではない。上の表以外の項目は、再確認していない。

---

## 1. 結論

1. Creative（ローカル）で最初に試す候補は **Hunyuan3D-2mini Turbo + FlashVDM**、次に Hunyuan3D-2.0（1.1B）と 2mv。形状のみなら公式 6 GB で、GTX 1080 Ti での動作報告が 1 件ある（約 25 秒・4.8 GB、コミュニティ報告）。Hunyuan3D-2.1 の形状は公式 10 GB で、11 GB カードでは余裕がなく実測が必要。
2. 1080 Ti は「動くが期限付き」。PyTorch の Pascal 向けビルド済み wheel は **2.14 + cu126 が最後**（2.15 以降はソースビルドのみ）。NVIDIA ドライバーは **580 系が最後**、CUDA Toolkit 13 は Pascal 非対応。サーバーは PyTorch ≤2.14 / ドライバー 580 以下に固定する前提になる。
3. Ultra（有料）で最初に比較するのは **Tripo API（H3.1）**。形状のみでテキスト $0.10、画像 $0.20、最低チャージ $1、サブスク不要、失敗は非課金、STL/3MF 変換と無料の印刷チェックあり。
4. **Meshy API は Pro（$20/月）以上が必須**で月予算 $20 を単独で使い切る。**Rodin 公式 API は Business（$120/月）**。どちらも現予算では採用不可。Rodin は fal.ai 経由なら $0.40/回で試せる。
5. 印刷向け形状品質の順位を決められる独立ベンチマークは見つからなかった。既存の比較はベンダー自身か販売者によるもので、所有者の 5 課題での自前ベンチマークが必須。
6. どの生成器の出力も、そのまま Manifold に入る保証はない。「検査 → 修復（pymeshfix またはボクセル再メッシュ）→ Manifold 取り込み → 決定論的な寸法処理」の層を先に作るのが費用対効果が高い（推定）。

---

## 2. 比較表

### 2.1 ローカル／オープンウェイト候補

| モデル | ライセンス | 入力 | 形状のみ VRAM（公式） | 古い GPU で効く依存 | 出力・水密性 | 1080 Ti 評価 |
|---|---|---|---|---|---|---|
| Hunyuan3D-2.0（1.1B）| Tencent Hunyuan 3D 2.0 Community（EU・英・韓を除く。日本は対象内）[2] | 画像（テキストは別途 T2I）[1][9] | 6 GB [1]／初期の開発者回答は 11.5 GB [5] | 形状は PyTorch のみ。カスタムラスタライザはテクスチャ用 [1] | trimesh → glb/obj/ply/stl [1][9]。SDF をマーチングキューブで抽出 [12] | 有望（要実測）|
| Hunyuan3D-2mini（0.6B）| 同上（HF タグ tencent-hunyuan-community）[6] | 画像 [6] | 不明（2.0 より小型）[6] | 同上 | 同上 | 第一候補。報告 1 件 [44] |
| Hunyuan3D-2mv（1.1B）| 同上 [7] | 多視点（front/left/back の例）[7] | 不明 [7] | 同上 | 同上 | 有望（要実測）|
| Turbo / Fast / FlashVDM | 同上 [1]。FlashVDM 自体は不明 [8] | 同上 | 不明 [8] | PyTorch のみ（推定）| 5 ステップ、RTX 4090 で 1 秒以内と主張 [8] | 必須級（デコード 518 秒 → 約 25 秒の報告）[44] |
| Hunyuan3D-2.1（形状 3.3B）| Tencent Hunyuan 3D 2.1 Community（同じ地域除外）[4] | 画像 [3] | 10 GB [3] | 試験環境は PyTorch 2.5.1 + cu124、Python 3.10 [3] | メッシュ（形式は README に記載なし）[3] | 境界線上（要実測）|
| Hunyuan3D-Omni（3.3B）| tencent-hunyuan-community（HF タグ）[14][19] | 画像 + 点群／ボクセル／bbox／姿勢 [14] | 10 GB [14] | PyTorch 2.5.1 + cu124 [14] | 不明 | 境界線上。bbox 制御は寸法課題に有用かもしれない（推定）|
| Hunyuan3D-Shape-v2-1 Small（0.8B、2026-02）| tencent-hunyuan-community（HF タグ）[16] | 画像 | 不明 [16] | 不明 | 不明 | 未評価（情報不足）|
| Hunyuan3D 2.5 / 3.x / Hy3D 3.6 | オープンウェイトは確認できず。API・ホスト提供 [13][18][19] | — | — | — | — | ローカル不可 |
| TRELLIS（image-large 1.2B）| MIT（依存物は別ライセンス）[20] | 画像・複数画像・テキスト [20] | 16 GB 以上 [20] | spconv、flash-attn または xformers、kaolin、nvdiffrast、diffoctreerast [20] | GLB／Gaussian／放射輝度場 [20]。水密保証なし | 公式要件未達。低 VRAM フォークで 8〜12 GB の報告 [48] |
| TRELLIS.2（4B）| MIT（nvdiffrast・nvdiffrec は NVlabs ライセンス）[21] | 画像 [21] | 24 GB 以上 [21][22] | O-Voxel、FlexGEMM、CuMesh、nvdiffrast、flash-attn [21] | PBR 付き GLB。生メッシュに小さな穴がありうる [22] | 不可（推定）|
| TripoSG（1.5B）| MIT [23] | 画像（scribble 版は落書き + テキスト）[23] | 8 GB 以上 [23] | PyTorch + requirements。カスタム拡張の記載なし [23] | GLB、`--faces` で面数指定 [23] | 第二候補（ライセンスが単純）|
| TripoSR | MIT [24] | 画像 [24] | 約 6 GB [24] | torchmcubes（CUDA ビルド）[24] | メッシュ + 頂点色 [24] | 動く見込み。品質は旧世代（[44] は「Hunyuan mini の方がはるかにきれい」）|
| Stable Fast 3D | Stability AI Community（年商 $1M 以下は商用も無償、ゲート付き）[26] | 画像 [25] | 約 6 GB [25] | texture_baker、uv_unwrapper [25] | GLB、remesh は none/triangle/quad [25] | 動く見込み。CPU・MPS（実験的）もあり [25] |
| SPAR3D | Stability AI ライセンス（名称は README で未確認、ゲート付き）[27] | 画像（点群編集可）[27] | 10.5 GB、低 VRAM モードで約 7 GB [27] | SF3D と同系 [27] | GLB、remesh オプション [27] | 低 VRAM モードなら可能性あり |
| InstantMesh | Apache-2.0 [28] | 画像 [28] | 不明 [28] | PyTorch 2.1.0 + cu121、xformers 0.0.22.post7 [28] | OBJ [28] | 不明。旧世代 |
| Hi3DGen（Stable3DGen）| MIT（NVIDIA 依存を除去と記載）[29] | 不明 [29] | 不明 [29] | PyTorch 2.4.0、spconv 2.3.6、xformers 0.0.27.post2 [29] | 不明 | 不明 |
| Direct3D-S2 | MIT [30] | 画像 [30] | 512: 10 GB 以上、1024: 約 24 GB [30] | TorchSparse、PyTorch 2.5.1 + cu121、CUDA 12.1 [30] | OBJ [30] | 512 のみ境界線上。公式は 512 を非推奨 [30] |
| Step1X-3D | Apache-2.0 [31] | 画像 [31] | 形状 + テクスチャで 27〜29 GB、152 秒。形状のみは不明 [31] | torch-cluster、pytorch3d、kaolin 0.17 [31] | GLB [31] | 不可（推定）|
| Pixal3D（2026）| MIT と報じられるが HF は「other」で不一致 [32] | 画像・多視点 [19][32] | 不明（TRELLIS.2 ベース）[32] | TRELLIS.2 一式 [32] | GLB [32] | 不可（推定）|
| UltraShape 1.0 | Apache-2.0（HF）[33] | 画像 + 粗メッシュ（2.1 の出力を精密化）[33] | 公式値なし。非公式プラグインは 16 GB 以上 [33] | Hunyuan3D-2.1 ベース [33] | — | 厳しい（推定）|
| Hi3D v1.0（2026-10）| Hi3D Open License 1.0（OSI 非承認、規模条項あり）[34] | 画像 + 粗メッシュ [19][34] | 公式値なし [34] | flash-attn、spconv。第三者ブログは SM 8.0 以上と記載 [34] | 形状のみ [34] | 不可（推定）|

### 2.2 有料 API

USD 表記。「形状のみ」はテクスチャなしの最安経路。

| サービス | 現行モデル | 形状のみ 1 回 | 利用の最低条件 | 失敗時 | 出力形式・印刷向け機能 | データの扱い |
|---|---|---|---|---|---|---|
| Tripo API | H3.1（推奨）、H3.5（プレビュー）、P2.0 [52][53][54] | H3.1: テキスト $0.10、画像・多視点 $0.20。H3.5: $0.30。P2.0: $1.00 [52][54] | 従量制、最低チャージ $1 [52] | 非課金 [57] | GLB、変換で STL/3MF/OBJ/FBX/USDZ [59]。face_limit、quad（+$0.05）[52][53]。印刷チェック無料、修復 10 クレジット [60] | 有料ユーザーの入出力は学習に使わない。保存 7 日 [55][56] |
| Meshy API | meshy-7.5（latest）、7.1、6、6-lite、t2/t2.5/t3-preview [63][65] | 7.5・7.1・6: 20 クレジット、6-lite・t2・t2.5: 5、t3-preview: 10 [63] | **Pro（$20/月、1,000 クレジット）以上が必須** [63][64] | 返金（consumed_credits: 0）[65] | glb/obj/fbx/stl/usdz/3mf [65]。印刷解析は無料、修復 10 クレジット [69][70] | 非 Enterprise は opt-out しない限り学習利用あり。API 出力は 3 日で削除 [67][68] |
| Hyper3D Rodin | Gen-2.5 [73][74] | 公式: 基本 0.5 クレジット [73]。fal 経由: $0.40 [74] | 公式 API は Business（$120/月）。直接購入は $1.5/クレジット [72] | 不明 | fal 経由は GLB [74] | 有料プランは非公開アセット無制限 [72]。学習利用は不明 |
| Stability AI | Stable Fast 3D、SPAR3D [75] | SF3D: $0.10、SPAR3D: $0.04（テクスチャ込みの定額）[75][76][77] | 従量制。新規 25 クレジット [75] | 非課金 [76][77] | GLB のみ。remesh、頂点・面数の目標 [76][77] | 学習利用・保持期間は FAQ に記載なし [78] |
| Tencent HY 3D Global | Professional（3.0 / 3.1）、Express [79]。Hy3D 3.6 は TokenHub で提供 [18] | Geometry: 15 クレジット。後払い $0.30、前払いパック $0.225 [79] | Tencent Cloud アカウント。無料 200 クレジット（1 年、1 回）[79] | 非課金 [79] | 形式変換 5 クレジット、Smart Topology 50 [79] | 不明 |
| fal.ai | 各モデルを 1 回単位で提供 | Hunyuan3D v2 白メッシュ $0.16 [81]、v2 mini turbo $0.08 [83]、TRELLIS $0.02 [84]、TRELLIS.2 $0.25〜0.35 [85]、Hunyuan 3D v3.1 Rapid $0.30 / Pro $0.50 [82]、Tripo v2.5 $0.20 [86]、Rodin v2.5 $0.40 [74] | 従量制 | 不明 | GLB が中心 | 不明 |
| Replicate | コミュニティ・公式デプロイ | tencent/hunyuan3d-2: 約 $0.11 [87]、firtoz/trellis: 約 $0.042 [88] | 従量制（実行時間課金）| 不明 | GLB ほか | 不明 |

---

## 3. 各候補の詳細

### 3.1 Hunyuan3D 系（ローカル）

**ライセンス【事実】**
- 2.0 は「TENCENT HUNYUAN 3D 2.0 COMMUNITY LICENSE AGREEMENT」（2025-01-21）、2.1 は同 2.1 版（2025-06-13）[2][4]。
- Territory は「EU、英国、韓国を除く全世界」。日本は除外地域に入っていない [2][4]。
- 非商用限定ではない。月間アクティブユーザー 100 万超のサービスは Tencent に別途ライセンスを求める必要がある [2][4]。
- 出力について: Tencent は出力に権利を主張しない。出力を他の AI モデルの改善に使うことは禁止。出力を Territory 外で使うことも禁止。公開の場に置く機械生成コンテンツは明示が必要（AUP）[2][4]。
- 軍事利用などは AUP で禁止 [2][4]。
- 【推定】日本国内での個人・非商用の印刷利用はライセンスの範囲内。印刷物や STL を EU・英国・韓国へ送る場合は「Territory 外での出力利用」に当たる可能性があるので避ける。法的助言ではない。

**モデルと入力【事実】**
- モデル一覧: DiT-v2-0（1.1B、2025-01-21）、v2-0-Fast（ガイダンス蒸留、2025-02-03）、v2-0-Turbo（ステップ蒸留、2025-03-19）、v2-mv 系（1.1B、2025-03-18）、v2-mini 系（0.6B、2025-03-18）、2.1（形状 3.3B、Paint 2B、2025-06-13/14）[1][3]。
- 2mv は front/left/back などの辞書で多視点画像を渡す [7]。
- テキストから 3D は、Gradio の `--enable_t23d` が HunyuanDiT-v1.1-Diffusers-Distilled を読み込んで画像を作る方式 [9]。形状モデル自体は画像条件 [12]。
- 2.1 の README は画像入力のみを説明している [3]。

**VRAM と時間**
- 【事実】2.0 は形状 6 GB、形状 + テクスチャ 16 GB [1]。
- 【事実】2025-01-22 の開発者回答は形状 11.5 GB、形状 + テクスチャ 24.5 GB [5]。README の値と食い違う。README の方が新しい。
- 【事実】2.1 は形状 10 GB、テクスチャ 21 GB、合計 29 GB [3]。
- 【事実】生成時間は 2.0 / 2.1 の README に記載なし [1][3]。FlashVDM は RTX 4090 で 1 秒以内と主張 [8]。
- 【事実】Gradio の既定値: モデルは 2mini-turbo、オクツリー解像度 256（Low 196 / High 384）、ステップは turbo 5 / 通常 30 [9]。

**依存【事実】**
- 2.0 の requirements.txt はバージョン固定なし。torch、diffusers、transformers、trimesh、pymeshlab、xatlas、rembg、onnxruntime など [10]。
- カスタムラスタライザと差分レンダラはテクスチャ生成用 [1]。形状のみなら不要（[45] も同じ報告）。
- 後処理は pymeshlab を使う: FloaterRemover、DegenerateFaceRemover、FaceReducer（既定 40,000 面）[11]。pymeshlab は GPL-3.0 [98]。
- 2.1 は Python 3.10、PyTorch 2.5.1 + cu124 で試験 [3]。

**出力と水密性**
- 【事実】出力は trimesh オブジェクト。Gradio は glb / obj / ply / stl を書き出せる [1][9]。
- 【事実】予測 SDF をマーチングキューブで三角形メッシュにする [12]。論文本文に「出力が水密」という明示は見つからなかった。
- 【事実】HY3D-Bench の学習データは水密化処理済み（512³ UDF → マーチングキューブ → Delaunay → グラフカット）[17]。
- 【推定】SDF の等値面抽出なので閉曲面になりやすいが、浮遊片、内部の殻、薄すぎる壁は起こりうる。水密性は実測で確認する。

**新しいリリース**
- 【事実】Hunyuan3D 2.5 は技術報告のみ（2025-06、LATTICE、最大 10B）。重みの公開は確認できず [1][13]。
- 【事実・二次】3.x 系はホスト提供のみで、最後のオープンウェイトは 2.1 とする年表がある [19]。
- 【事実】Hy3D 3.6 は 2026-11-30 発表。Tencent Cloud TokenHub の API で提供。オープンウェイトかどうかは発表文に記載なし [18]。
- 【事実】2026 年のオープン公開: HY3D-Bench の Hunyuan3D-Shape-v2-1 Small（0.8B、2026-02-04）[15][16]。
- 【事実・二次】Hunyuan3D-Buffalo 1.0（2026-08）は重み未確認 [19]。

### 3.2 TRELLIS / TRELLIS.2

- 【事実】TRELLIS: MIT。Linux のみ。NVIDIA GPU 16 GB 以上（A100、A6000 で検証）。既定環境は PyTorch 2.4.0 + CUDA 11.8。注意機構は flash-attn が既定で、非対応 GPU は `ATTN_BACKEND=xformers` [20]。
- 【事実】TRELLIS.2-4B: MIT。Linux のみ。24 GB 以上（A100、H100 で検証）。PyTorch 2.6.0 + CUDA 12.4。H100 で 512³ 約 3 秒、1024³ 約 17 秒、1536³ 約 60 秒 [21]。
- 【事実】TRELLIS.2 の生メッシュは小さな穴や位相の不連続を含むことがあり、3D プリント用には穴埋めなどの後処理スクリプトを使うよう案内している [22]。O-Voxel は開いた面や非多様体も表現する設計 [21]。
- 【コミュニティ】TRELLIS（v1）の低 VRAM フォーク（0lento、MontagueM）で 12 GB・8 GB の動作報告。テクスチャ焼き込みで OOM の報告もある [48]。
- 【コミュニティ・信頼度低】商用サイトが「GTX 1080 8 GB で TRELLIS.2 512³ 約 45 秒」と掲載。構成は不明 [48]。
- 【推定】Pascal で spconv、flash-attn、nvdiffrast などの拡張が動くかは不明。1080 Ti で最初に試す対象ではない。

### 3.3 TripoSG / TripoSR

- 【事実】TripoSG: MIT。1.5B の rectified flow。CUDA GPU 8 GB 以上。Python 3.10。出力 GLB、`--faces` で面数指定。VAE エンコーダを使う場合のみ torch-cluster が必要 [23]。
- 【事実】生成時間、MPS、CPU 対応は README に記載なし [23]。
- 【コミュニティ】MPS 対応の PR がある（MPS フォールバック必須、時間の記載なし）[50]。
- 【事実】TripoSR: MIT。約 6 GB。A100 で 0.5 秒未満。torchmcubes の CUDA ビルドが必要 [24]。
- 【コミュニティ】1080 Ti 利用者が「Hunyuan3D-2 mini のメッシュは TripoSR よりはるかにきれい」と記載（基準の定義なし）[44]。

### 3.4 Stability（SF3D / SPAR3D）

- 【事実】SF3D: Stability AI Community License。年商 $1M 以下は研究・非商用・商用とも無償。HF はゲート付き [26]。約 6 GB [25]。
- 【事実】SF3D は MPS が実験的対応（M1 Max 64 GB で試験。ユニファイドメモリ 32 GB 未満は CPU を推奨）。CPU 実行も可能 [25]。
- 【事実】SPAR3D: 既定 10.5 GB、低 VRAM モードで約 7 GB（遅くなる）。MPS は実験的（macOS 15.2 以上、M4 Max 36 GB で試験）。README 内に「約 6 GB」という記述もあり、数値が食い違う [27]。
- 【推定】どちらも単一画像からの高速再構成で、テクスチャ付きゲームアセット向け。形状の精細さは 2025 年以降の拡散系より低い可能性が高い。実測で確認する。

### 3.5 その他のローカル候補

- 【事実】InstantMesh: Apache-2.0。PyTorch 2.1.0 + cu121、xformers 0.0.22.post7。出力 OBJ。VRAM は記載なし [28]。
- 【事実】Hi3DGen（Stable3DGen）: MIT。TRELLIS 由来で、NVIDIA 依存（kaolin、nvdiffrast、flexicube）を外したと記載。PyTorch 2.4.0、spconv 2.3.6、xformers 0.0.27.post2。VRAM は記載なし [29]。
- 【事実】Direct3D-S2: MIT。512 は 10 GB 以上、1024 は約 24 GB。512 は品質が低いとして非推奨。TorchSparse、PyTorch 2.5.1 + cu121 [30]。
- 【事実】Step1X-3D: Apache-2.0。形状 1.3B、テクスチャ 3.5B。形状 + テクスチャで 27〜29 GB、152 秒。形状のみの値は記載なし [31]。
- 【事実・二次】2026 年の公開: Pixal3D（Tencent ARC、SIGGRAPH 2026、TRELLIS.2 ベース）[19][32]、Hi3D v1.0（2026-10-23、粗メッシュの精密化、形状のみ）[19][34]。2025-12 に UltraShape 1.0（Hunyuan3D-2.1 の粗メッシュを精密化）[33]。
- 【事実・二次】Meta SAM 3D Objects（2025-11、独自の SAM License）[19]。本調査では未評価。

### 3.6 Tripo API

- 【事実】非同期。`POST https://openapi.tripo3d.ai/v3/generation/text-to-model` が task_id を返し、ポーリングか Webhook で結果を取る。ドキュメントの例は約 90 秒 [53]。
- 【事実】H 系のモデル: `v3.1-20260211`（推奨）、`v3.0-20250812`。`v2.5-20250123` は廃止済みで HTTP 400 [53][61]。
- 【事実】`texture=false` で形状のみ。`face_limit`、`geometry_quality`（standard / detailed）、`quad`（FBX 出力を強制）、`smart_low_poly`、`auto_size`（実寸メートルへスケール）[53]。
- 【事実】料金（テクスチャなし / 標準テクスチャ）[52]:
  - H3.1: テキスト $0.10 / $0.20、画像 $0.20 / $0.30、多視点 $0.20 / $0.30
  - H3.5（プレビュー）: いずれも $0.30 / $0.40
  - 追加: HD Geometry +$0.20（H3.5 は +$0.15）、Quad +$0.05、Smart Low-poly +$0.10
  - 形式変換: Basic $0.05、Advanced $0.10。テキストから画像: $0.05〜
- 【事実】P2.0（`P2-20260801`）はネイティブ四角形トポロジーのゲーム向けモデル。テクスチャなし $1.00 [54][61]。
- 【事実】課金: タスク作成時にクレジットを凍結し、成功時に消費。失敗とキャンセルは非課金。2026-12-01 からコンソールは USD 表示（1 クレジット = $0.01）[57][61]。
- 【事実】最低チャージ $1。プリセットは $50 / $100 / $250 [52]。
- 【事実】同時実行は H 系 10、P 系 5、モデル処理 5。レート制限の数値は非公開で、`X-RateLimit-Limit` ヘッダーで確認する [58]。
- 【事実】出力は 7 日で自動削除 [56]。
- 【事実】変換形式: GLTF、FBX、USDZ、OBJ、STL、3MF。`flatten_bottom`、`scale_factor`、`face_limit` あり [59]。
- 【事実】3D Print Check & Repair: 水密、非多様体数、1 mm 未満の薄壁率を返す。チェックは無料。修復は 10 クレジットで、修復モデルが生成されたときだけ課金。外部モデルの URL も受け付ける [60]。
- 【事実】規約: 有料ユーザーは入出力の権利を基本的に保持し、運営（Holymolly Ltd.、香港法）にサービス提供目的のライセンスを与える。有料ユーザーの入出力は学習に使わない。無料ユーザーは運営が広い権利を保持する。保存義務はない。クレジットは原則返金不可 [55]。
- 【不明】2026 年時点の新規アカウント無料 API クレジット。過去の公式告知は「初回キー発行時に 2,000 クレジット」[62]。
- 【不明】残高の有効期限、日本からの利用可否の明示。

### 3.7 Meshy API

- 【事実】非同期。`POST https://api.meshy.ai/openapi/v1/image-to-3d`。ポーリングか SSE。API v1 は 2027-03-15 に停止予定で、v2 への移行が案内されている [65][70]。
- 【事実】モデル: `latest` = Meshy 7.5。ほかに 7.1、6、6-lite。`meshy-7` は 2026-12-31 で廃止。Smart Topology は t2、t2.5、t3-preview [65]。
- 【事実】`should_texture=false` で形状のみ。`should_remesh`、`topology`（quad / triangle）、`target_polycount`、`geometry_resolution`（standard / 2k / 4k）、`auto_size`、`origin_at` [65]。
- 【事実】出力形式: glb、obj、fbx、stl、usdz、3mf（3mf は明示指定が必要）[65]。
- 【事実】クレジット: Mesh only は 7.5・7.1・6 が 20、6-lite・t2・t2.5 が 5、t3-preview が 10。Ultra geometry +5、Remesh 5、Convert 1 [63]。
- 【事実】API は Pro 以上が必須。Pro $20/月で 1,000 クレジット、Premium $40/月で 3,000、Ultra $100/月で 8,000。Free は API 不可 [63][64]。
- 【推定】Pro 換算で 1 クレジット = $0.02。Mesh only は 7.5 で $0.40、6-lite で $0.10 相当。クレジットパックの単価は確認できなかった。
- 【事実】失敗タスクは返金される（consumed_credits: 0）[65]。
- 【事実】レート: Pro は 20 リクエスト/秒、同時 10 タスク [66]。
- 【事実】保持: 非 Enterprise の API 出力は最長 3 日 [67][68]。
- 【事実】規約: Free の出力は Meshy が所有し CC BY 4.0。有料は顧客が所有し非公開にできる。非 Enterprise のユーザーコンテンツは、opt-out（support@meshy.ai へ連絡）しない限り学習・改善に使われうる [68]。
- 【事実】印刷向け: Analyze Printability は無料（水密、非多様体辺、穴、縮退面、壁厚。FDM は最小 1.0 mm）。Repair Printability は 10 クレジット（水密化と薄壁の厚肉化、テクスチャは消える）。外部モデルも入力可 [69][70]。

### 3.8 Hyper3D Rodin

- 【事実】非同期の HTTP API。ベース URL は `https://api.hyper3d.com/api/v2`、Bearer 認証 [71]。
- 【事実】プラン: Creator $30/月、Business $120/月（年払い $96/月）。「Full API access」は Business に記載。直接購入のクレジットは $1.5/個 [72]。
- 【事実】Gen-2.5 API は基本 0.5 クレジット、Extreme-High は +0.5、`texture_mode=extreme-high` は +2.0 [73]。
- 【事実】fal.ai 経由の Rodin v2.5 は $0.40/回、HighPack は +$0.80 [74]。
- 【不明】直接購入クレジットだけで公式 API を使えるか（第三者記事は食い違う）。出力形式の一覧、mesh_mode、失敗時課金、学習利用。

### 3.9 Stability AI 3D API

- 【事実】同期呼び出しで GLB を直接返す。`POST https://api.stability.ai/v2beta/3d/stable-fast-3d`、`.../stable-point-aware-3d` [76][77]。
- 【事実】1 クレジット = $0.01。SF3D は 10 クレジット、SPAR3D は 4 クレジット。成功した生成のみ課金。新規アカウントに 25 クレジット [75][76][77]。
- 【事実】`remesh`（none / triangle / quad）。SF3D は `vertex_count`（最大 20,000）、SPAR3D は `target_type` と `target_count`（100〜20,000）[76][77]。
- 【事実】レート制限は 10 秒あたり 150 リクエスト [76][78]。
- 【事実】テクスチャなしのモードは文書にない。出力は GLB のみ [76][77]。
- 【不明】入力の学習利用、保持期間、地域制限 [78]。

### 3.10 Tencent Hunyuan3D 公式クラウド API

- 【事実】Tencent HY 3D Global の課金はクレジット制。前払いパックは 1,000 クレジット $15（1 年有効）など。後払いは $0.02/クレジット（コンソールで有効化が必要）[79]。
- 【事実】Professional: Normal 25、LowPoly 30、**Geometry（テクスチャなし）15**、多視点 +10、PBR +10、FaceCount 指定 +10。3.0 / 3.1 の選択による追加料金なし。Express は 15 [79]。
- 【事実】後処理: Convert 3D Format 5、Smart Topology 50、3D Part 30 [79]。
- 【事実】無料枠 200 クレジット（Professional、1 回、1 年有効）。使い切っても自動で後払いには切り替わらない [79]。
- 【事実】失敗（リスク制御による遮断を含む）は非課金。既定の同時実行は Professional 3、Express 1 [79]。
- 【第三者・未確認】Hy3D 3.6 は「単一画像の白モデル 25 クレジット」とする解説がある。同じ解説が、公式ページの範囲表記と明細が一致しないと述べている [80]。
- 【不明】出力の権利、学習利用、保持期間、日本の個人アカウントでの本人確認要件。

### 3.11 ホスト型マーケットプレイス

- 【事実】fal.ai（1 回あたり）: Hunyuan3D v2 白メッシュ $0.16、テクスチャ付き $0.48 [81]。v2 mini turbo $0.08 [83]。TRELLIS $0.02 [84]。TRELLIS.2 は 512p $0.25、1024p $0.30、1536p $0.35 [85]。Hunyuan 3D v3.1 は Rapid $0.30、Pro $0.50、PBR +$0.20 [82]。Tripo v2.5 テクスチャなし $0.20 [86]。Rodin v2.5 $0.40 [74]。
- 【注意】Tripo 本家は v2.5 を廃止済み [53][61]。fal の Tripo v2.5 ページが現役かどうかは未確認。
- 【事実】Replicate: tencent/hunyuan3d-2 は約 $0.11/回（L40S、約 118 秒）[87]。firtoz/trellis は約 $0.042/回（A100 80GB、約 31 秒、非公式デプロイ）[88]。
- 【第三者・未確認】fishwowater/trellis2 は約 $0.82/回 [89]。
- 【推定】自宅サーバーが使えない間、Hunyuan3D-2 系のホスト実行（$0.08〜0.16/回）は Creative 層の品質を先に確かめる手段になる。ただし課金とアカウント作成を伴うので本人確認が必要。Ultra 専用モデルより安いが無料ではない。

---

## 4. GTX 1080 Ti と Apple Silicon の動作可能性

### 4.1 GTX 1080 Ti（Pascal、11 GB）

**PyTorch【事実】**
- PyTorch 2.8 以降、CUDA 12.8 ビルドから Maxwell と Pascal の対応が外れた（2025-07-14 告知）[36]。
- PyTorch 2.12 時点の構成: CUDA 13.0（安定、PyPI）、13.2（実験的）、**12.6.3（レガシー、download.pytorch.org のみ。Maxwell / Pascal / Volta 対応を維持）**、12.8 は廃止 [37]。
- **PyTorch 2.14 が CUDA 12.x wheel を出す最後のリリース。2.15 から cu126 wheel は公開されず、Maxwell（sm_50）、Pascal（sm_60）、Volta（sm_70）はソースビルドのみ**（2026-09-04 告知）。nightly の cu126 は 2026-09-07 に削除 [35]。
- 推奨: 2.14 以前を `cu126` インデックスで固定する。または CUDA 12.x ツールキットで `TORCH_CUDA_ARCH_LIST="6.0"` を指定してソースビルドする [35]。
- 【コミュニティ】1080 Ti で 2.7.1 + cu126 の成功報告。メンテナーは「2.7.1 以下、または CUDA 12.6 ビルド」を案内 [38]。
- 【推定】Hunyuan3D-2.1 の試験環境（2.5.1 + cu124）は 2.8 より前なので Pascal のカーネルを含む見込み。実機で `torch.cuda.get_arch_list()` を確認する。

**CUDA Toolkit とドライバー【事実】**
- CUDA Toolkit 13.0 で Maxwell / Pascal / Volta のオフラインコンパイルとライブラリ対応が削除された [39]。カスタム CUDA 拡張をビルドするなら 12.x 系が必要。
- Linux ドライバーは 580 系が Pascal 対応の最後。590 系（2025-12 ベータ）で Maxwell / Pascal が外れた [40][41]。
- 580 系の更新期限は出典で食い違う。報道は「セキュリティ更新は 2028-10 まで」[41]、Debian wiki は「580 LTS は 2028-06 まで重要更新」[42]。
- Debian の状況 [42]:
  - Debian 12: 535 系（Pascal 対応。2026-06 以降メンテなし）。CUDA toolkit 11.8.89。
  - Debian 13: 550 系（Pascal 対応。メンテ終了でセキュリティ問題あり。カーネル 6.16 以降では動かない）。580 LTS は Debian 13 のリポジトリにない。CUDA toolkit 12.4.127。
  - NVIDIA 配布の NV DC リポジトリ: Debian 12 向けは 580（Maxwell〜Blackwell）。Debian 13 向けは 590 以降で Pascal 非対応。Debian 13 で 580 を使う方法は wiki 自身が「dirty hack」と書いている。
- 【推定】自宅サーバーの Debian のバージョンは不明。Debian 12 + NV DC 580 か、Debian 13 + 標準カーネル + 550 が現実的。PyTorch の wheel は CUDA ランタイムを同梱するので、形状のみ（純 PyTorch）ならシステムの CUDA toolkit は不要。

**半精度と 11 GB の制約**
- 【事実】compute capability 6.1 の GPU は FP16 の演算レートが低い（NVIDIA 開発者フォーラム）。GTX 1080 の FP16 理論性能は FP32 の約 1/64（AnandTech）[43]。
- 【コミュニティ】逆に GTX 1080 で FP16 が約 2 倍速いという PyTorch フォーラムの報告もある [43]。
- 【コミュニティ】1080 Ti で Hunyuan3D-2 mini を **fp16** + FlashVDM で動かし、推論約 25 秒、4.8 GB。FlashVDM なしの密なボリュームデコードは 518 秒（2026-10-21 の PR。オクツリー解像度、ステップ数、PyTorch とドライバーの版は記載なし）[44]。
- 【推定】FP16 はメモリ削減には効くが、速度は層の種類で変わる。FP32 と FP16 の両方を計測して決める。
- 【推定】11 GB はディスプレイ出力や他プロセスと共有するとさらに減る。Hunyuan3D-2.1（公式 10 GB）と Direct3D-S2 512（10 GB 以上）は OOM の可能性が高い。ヘッドレス運用とオクツリー解像度の引き下げが前提になる。

**モデル別の見立て（推定）**

| モデル | 見立て | 根拠 |
|---|---|---|
| Hunyuan3D-2mini Turbo + FlashVDM | 可能性が高い | 公式 6 GB（2.0）[1]、1080 Ti の報告 [44] |
| Hunyuan3D-2.0 / 2mv（1.1B）| 可能性あり | 公式 6 GB [1]。初期値 11.5 GB [5] との差は実測で確認 |
| Hunyuan3D-2.1 形状 | 境界線上 | 公式 10 GB [3] |
| TripoSG | 可能性あり | 公式 8 GB 以上 [23]。Pascal の報告は見つからず |
| TripoSR / SF3D | 可能性が高い | 公式約 6 GB [24][25] |
| SPAR3D | 低 VRAM モードで可能性あり | 約 7 GB [27] |
| TRELLIS v1 | フォーク次第 | 公式 16 GB [20]、8〜12 GB の報告 [48]、拡張の Pascal 対応は不明 |
| TRELLIS.2、Pixal3D、Step1X-3D、Direct3D-S2 1024、Hi3D v1.0 | 不可 | 24 GB 級 [21][30][31]、SM 8.0 以上の記載 [34] |

### 4.2 Apple Silicon

- 【事実】Hunyuan3D 2.0 / 2.1 の README は「Macos, Windows, Linux をサポート」と記載。MPS の詳細は書かれていない [1][3]。`gradio_app.py` は `--device` を受け取り、device が cpu / mps のとき FlashVDM のメッシュ抽出を `mc` に固定する分岐がある [9]。
- 【コミュニティ】Hunyuan3D-2 の形状生成は MPS で動く。テクスチャ生成はカスタムラスタライザが CUDA 前提で動かない。RAM は最低 16 GB、推奨 32 GB 以上。1 回 3〜5 分（機種の明記なし。ガイドの最終更新日が「2024 年 12 月」とモデル公開日より古く、記述に不整合がある）[45]。
- 【コミュニティ】Hunyuan3D-2 Mini Turbo、FP32、MPS、M3 Max: 4 ステップ、解像度 64 で推論 35〜37 秒。ドライバー割り当てメモリは約 33.5〜37.7 GiB（2026-11-03、第三者サイト）[46]。解像度 64 は実用より低い設定。
- 【コミュニティ】Mac 向けフォークが複数ある（Hunyuan3D-2-Mac、Hunyuan3D-2.1-mac、hunyuan3d-2.1-mac-rocm）。2.1 のテクスチャは 24 GB の Mac で OOM の報告 [47]。
- 【事実】SF3D と SPAR3D は MPS が実験的対応。SF3D は M1 Max 64 GB、SPAR3D は M4 Max 36 GB で試験。どちらもユニファイドメモリ 32 GB 未満では CPU を推奨 [25][27]。
- 【事実】TRELLIS と TRELLIS.2 は Linux のみ [20][21]。
- 【コミュニティ】TripoSG に MPS 対応の PR [50]。
- 【不明】MLX への移植は見つからなかった。所有者の Mac の機種とメモリ量は本調査では不明。
- 【推定】Mac は「形状のみを数十秒〜数分」で動かせる可能性がある。常時稼働サーバーではないので、自宅サーバー復旧までの検証機、または 1080 Ti が非対応になった後の代替として位置づける。

---

## 5. 形状品質の根拠（印刷向け）

結論: **順位は確定できない**。見つかった比較はベンダー自身、販売者、または印刷と別目的の学術評価で、所有者の課題での自前ベンチマークが必要。

| 出典 | 内容 | 信頼度 |
|---|---|---|
| Meshy ブログ（2026-03 公開、2026-10 更新）[90] | 5 生成器（Meshy、Hitem3D、Tripo、Rodin、CSM）の 75 モデルを Materialise Magics と Bambu Studio で検査。Meshy はスライサー通過 97%、書き出し直後の完全水密 55%。別の 9 点スコアは Meshy 8、Hi3D 7、Tripo 5、Rodin 1 | 低。ベンダー自身の実施で他社の数値は非公開。ただし「最良を自称するベンダーでも水密は 55%」は修復層の必要性を示す |
| CADFit 論文 付録（2026-05）[91] | ABC データセットの画像→メッシュ。IoU 平均は Easy で Hunyuan3D 0.692 / Trellis 0.202、Medium で 0.602 / 0.189、Hard で 0.426 / 0.187 | 中。学術。CAD 形状（箱や機械部品に近い）での比較。モデルの版は明記なし |
| HY3D-Bench 論文（Tencent、2026-02）[17] | Uni3D-I / ULIP-I: Trellis 0.3641 / 0.2454、Hunyuan3D 2.1 0.3636 / 0.2446、2.1-Small 0.3606 / 0.2424、CraftsMan 0.3351 / 0.2264 | 中〜低。開発元の評価。画像との整合性の指標で、印刷可能性ではない。上位 3 つはほぼ同値 |
| TRELLIS.2 モデルカード [22] | 生メッシュは小さな穴を含みうる。印刷には後処理が必要 | 高（公式の自己申告）|
| Proteus 論文（2026）[93] | TRELLIS.2 と Pixal3D は o-voxel で非水密、Hunyuan3D-2.1 は SDF + マーチングキューブで水密メッシュ、と記述 | 中（検索結果経由。原文は未取得）|
| Sorceress の 6 モデル比較（2026-05）[92] | トポロジー順は Tripo v3.1 Quad > Rodin 2.0 > Meshy 6 > TRELLIS 2 > Hunyuan 3D 3.1 > TRELLIS。実測の出力は示されていない | 低。販売者の記事 |
| Fuser の 1 枚比較 [93] | Hunyuan3D V3 は滑らか、TRELLIS 2 は細部が写真に近い | 低。1 画像の目視 |

読み取れること（推定）:
- 幾何の正確さでは Hunyuan3D 系が TRELLIS v1 より良いという学術的な根拠が 1 件ある [91]。箱や機能部品に近い形状での結果。
- 水密性は表現方式に依存する。SDF + マーチングキューブ系（Hunyuan3D、TripoSG）は閉曲面になりやすく、O-Voxel 系（TRELLIS.2、Pixal3D）は後処理が前提 [12][22]。
- 有料 API 同士の印刷向け比較は、信頼できるものがない。

---

## 6. メッシュ検査・修復ツール（GPU 不要）

| ツール | ライセンス | 実行形態 | 得意なこと | 限界 |
|---|---|---|---|---|
| Manifold（manifold-3d、既存）| Apache-2.0（取得した wiki ページには名称なし。リポジトリで要確認）[94] | Node / WASM | 多様体同士のブーリアン（出力の多様体性を保証）、`LevelSet`（SDF → 多様体メッシュ）、`Simplify`、`Hull` [95] | 入力は向き付き 2-多様体が必須。非多様体は空の Manifold と `NotManifold` を返す。穴埋めなし。単一メッシュの自己交差除去は未実装 [94][95] |
| trimesh | MIT [96] | Python（必須依存は numpy のみ）| GLB/STL/OBJ/PLY/3MF の読み込み、`is_watertight`、体積、連結成分分割、重複頂点の統合、manifold3d 経由のブーリアン [96] | 修復は巻き方向、法線、三角形・四角形の単純な穴まで [96] |
| pymeshfix | **GPL-3.0**。元の MeshFix は商用に別契約が必要 [97] | Python | 自己交差・縮退・特異点の除去、穴埋め。単一の水密メッシュを出力 [97] | 入力は単一の閉じた立体を想定。CAD 的なメッシュでは失敗や粗い結果がありうる [97] |
| PyMeshLab | **GPL-3.0** [98] | Python（pip）| MeshLab のフィルタ群。Hunyuan3D-2 自身が浮遊片除去と二次誤差デシメーションに使用 [11] | 依存が重い。穴埋めや非多様体修復など個別フィルタは本調査で未確認 |
| Open3D | MIT（取得ページには名称なし。要確認）[99] | Python（`open3d-cpu` wheel、Python 3.10〜3.14）[99] | 水密・多様体・自己交差の判定、デシメーション（一般知識。本調査で一次資料は未取得）| wheel が大きい |
| OpenVDB | Apache-2.0（MPL-2.0 から再ライセンス済み）[100] | C++ / Python。Debian に `python3-openvdb` パッケージ [101] | メッシュ → レベルセット → メッシュのボクセル再メッシュ。閉曲面が得られる。オフセットによる中空化（一般知識）| ボクセル幅より細かい形状は失われる。公式の PyPI wheel は確認できず [101] |
| Blender（ヘッドレス）| **GPL**（一般知識）| 別プロセス | ボクセルリメッシュ、3D-Print Toolbox（非多様体、交差、薄壁の検査）、ブーリアン（一般知識。本調査で一次資料は未取得）| 依存が非常に重い |
| meshoptimizer | MIT [102] | C++ / npm `meshoptimizer`（JS / WASM）[102] | `simplify`（位相を追従、境界ロック可）、`simplifySloppy`（位相無視）[102] | 簡略化後の水密・多様体の保証は記載なし [102] |
| ADMesh | **GPL-2.0** [103] | CLI（STL のみ）| 検査、近接辺の結合、穴埋め、法線修正、縮退面の除去 [103] | STL 専用。新規開発は終了（バグ修正のみ）[103] |
| Tripo Print Check & Repair | 有料 API | HTTP | チェックは無料。修復 10 クレジット（$0.10）。外部モデル可 [60] | 外部送信。修復できない場合あり |
| Meshy Analyze / Repair | 有料 API（Pro 必須）| HTTP | 解析は無料。修復 10 クレジット、薄壁の厚肉化 [69][70] | $20/月が前提 |

**ライセンスについて（一般的な注意、法的助言ではない）**: GPL は配布時に義務が生じる。個人専用・非配布のサーバーで別プロセスとして実行する限り、公開義務は通常発生しない。将来の配布や公開に備え、GPL ツール（pymeshfix、PyMeshLab、Blender、ADMesh）はアプリ本体にリンクせず、サイドカーの別プロセスに閉じ込める。

**推奨パイプライン（推定）**
1. trimesh で読み込み、頂点を統合し、最大の連結成分を残す（浮遊片の除去）。
2. 検査: 水密、成分数、面数、体積が正か。
3. 不合格なら、(a) pymeshfix、(b) それでも駄目なら OpenVDB のボクセル再メッシュ。
4. meshoptimizer または `Manifold.Simplify` で面数を削減。
5. Manifold に取り込み、`Status` が `NoError` かを確認（合否ゲート）。
6. Manifold で決定論的に処理: 目標寸法へのスケール、底面の平坦化（半空間との交差）、既存エンジンの部品との合成。
7. STL / 3MF / GLB を書き出す。壁厚、自己交差、オーバーハングは「未検証」として表示する。

**残る制約**: 生成メッシュは外形を合わせることしかできない。内寸、壁厚、嵌合は保証できない。寸法指定の収納箱は Precision 層（既存エンジン）の担当で、ベンチマークでは Creative / Ultra の限界を示す課題になる（推定）。

---

## 7. 推奨と、採用前に実測すべき項目

### 7.1 Creative（ローカル）

試す順番:
1. **Hunyuan3D-2mini Turbo + FlashVDM**（形状のみ、`--disable_tex`）。理由: 最小 VRAM、純 PyTorch、1080 Ti の動作報告あり、日本での個人利用がライセンス範囲内 [1][2][9][44]。
2. Hunyuan3D-2.0（1.1B）の Turbo / Fast、多視点が用意できるなら 2mv。
3. Hunyuan3D-2.1 形状（10 GB。OOM するなら見送り）。
4. 比較対象として TripoSG（MIT、8 GB）。地域・用途の制約がない。

採用前に 1080 Ti で実測する項目:
- 環境: Debian のバージョン、ドライバー（580 以下）、PyTorch（≤2.14 + cu126、または 2.5.1 + cu124）で `torch.cuda.get_arch_list()` に sm_60 / sm_61 があるか。
- 性能: FP32 と FP16 それぞれの生成時間とピーク VRAM。オクツリー解像度 196 / 256 / 384。FlashVDM の有無。ステップ数 5 / 10 / 30。
- 安定性: 連続 20 回で OOM やハングがないか。他プロセスと共存したときの VRAM。
- 出力: 面数、水密率、連結成分数、Manifold 取り込み成功率（修復前と修復後）、修復にかかる CPU 時間。
- 印刷: Bambu Studio でエラーなくスライスできるか。実物の印刷はユーザーが確認する。
- 入力経路: 日本語指示 → 画像の工程をどう作るか。ローカル T2I は 1080 Ti で形状モデルと VRAM を取り合う。HunyuanDiT [9] か、有料の画像生成（Tripo は $0.05/枚〜 [52]）か。費用と VRAM を計測する。
- 採用率: 5 課題 × 各 N 回で「そのまま使える／修復すれば使える／不可」の割合。

### 7.2 Ultra（有料 API）

最初に比較するのは **Tripo API（H3.1）**。理由:
- 形状のみの単価が明示され安い（テキスト $0.10、画像 $0.20）[52]。
- サブスク不要で最低チャージ $1。月 $20 の予算内で上限を管理しやすい [52]。
- 失敗は非課金 [57]。有料ユーザーの入出力は学習に使われない [55]。
- STL / 3MF 変換、face_limit、無料の印刷チェックがある [59][60]。

次点は **Tencent HY 3D Global**。無料 200 クレジットで Geometry を約 13 回試せる（15 クレジット/回）。以後は $0.225〜0.30/回 [79]。Tencent Cloud のアカウントと本人確認が前提で、データの扱いは未確認。

Rodin は fal.ai 経由（$0.40/回）なら比較だけはできる [74]。ハードサーフェスの評判は販売者の記事にとどまる [92]。

### 7.3 採用 1 モデルあたりの推定費用

前提（推定。採用率は未実測の仮定値）:
- 費用 = 1 回の単価 ÷ 採用率。採用率 50% と 25% の 2 通り。
- 修復、形式変換、画像生成の費用は含めない。

| 経路 | 単価 | 採用率 50% | 採用率 25% | 固定費 |
|---|---|---|---|---|
| ローカル（1080 Ti）| 電気代のみ。350 W で 60 秒なら約 0.006 kWh、1 円未満 | 約 0 | 約 0 | なし（既存機材）|
| Tripo H3.1 テキスト → 3D | $0.10 [52] | $0.20 | $0.40 | なし |
| Tripo H3.1 画像 → 3D | $0.20 [52] | $0.40 | $0.80 | なし |
| Tripo H3.1 画像 + HD Geometry | $0.40 [52] | $0.80 | $1.60 | なし |
| Tripo H3.5（プレビュー）| $0.30 [52] | $0.60 | $1.20 | なし |
| Tencent Geometry（前払い / 後払い）| $0.225 / $0.30 [79] | $0.45 / $0.60 | $0.90 / $1.20 | なし |
| Meshy 7.5 Mesh only | $0.40 相当（20 クレジット）[63][64] | $0.80 | $1.60 | **$20/月** |
| Meshy 6-lite Mesh only | $0.10 相当（5 クレジット）[63][64] | $0.20 | $0.40 | **$20/月** |
| Rodin Gen-2.5（fal 経由）| $0.40 [74] | $0.80 | $1.60 | なし |
| Stability SPAR3D / SF3D | $0.04 / $0.10 [75] | $0.08 / $0.20 | $0.16 / $0.40 | なし |
| fal Hunyuan3D v2 mini turbo / v2 | $0.08 / $0.16 [81][83] | $0.16 / $0.32 | $0.32 / $0.64 | なし |
| Replicate hunyuan3d-2 | 約 $0.11 [87] | 約 $0.22 | 約 $0.44 | なし |

予算の目安（推定）: 月 $20 のうち Ultra に $8 を割り当てると、Tripo H3.1 の画像 → 3D が 40 回、テキスト → 3D が 80 回。5 課題 × 3 回の比較は $3 で足りる（15 回 × $0.20）。

### 7.4 まだ採用しないもの

- **Meshy API**: Pro $20/月が必須で予算を使い切る。既定で学習利用あり（opt-out 制）。API 出力は 3 日で削除 [63][64][67][68]。
- **Rodin 公式 API**: Business $120/月 [72]。
- **Tripo P2.0（$1.00）と H3.5 プレビュー（$0.30〜）**: 印刷用途に対して割高。P2.0 はゲーム向けトポロジーが目的 [52][54]。
- **TRELLIS.2、Pixal3D、Hi3D v1.0、UltraShape、Step1X-3D、Direct3D-S2 1024 のローカル実行**: 24 GB 級、または Pascal 非対応の見込み [21][30][31][33][34]。
- **テクスチャ生成パイプライン全般**: 不要。VRAM は 16〜29 GB [1][3]。
- **サーバーの PyTorch 2.15 以降、CUDA 13、ドライバー 590 以降への更新**: Pascal が動かなくなる [35][39][40]。
- **有料 API への自動フォールバック**: 方針どおり禁止。ユーザーの明示操作と月額上限で制御する。
- **GPL ツールのアプリ本体への組み込み**: 別プロセスに限定する。
- **Tencent Cloud（3.x / 3.6）の本採用**: アカウント、本人確認、データの扱い、3.6 の料金が未確認 [18][79][80]。

### 7.5 所有者が定義したベンチマーク課題

| # | 課題 | 主に見る点 | 予想される難所（推定）|
|---|---|---|---|
| 1 | 鉢カバー | 空洞が再現されるか、壁厚、底面の平坦さ、水密 | 生成器が中身の詰まった塊を返す。壁が薄い |
| 2 | 寸法指定の収納箱 | 指定寸法との誤差、直角と平面、内寸 | 生成 AI は寸法を保証できない。Precision 層の基準値と比べる |
| 3 | 非対称の花瓶 | 自由曲面の滑らかさ、空洞、自立するか | 開口部が閉じる、または内側が非多様体になる |
| 4 | 彫刻・オーナメント | 細部、オーバーハング、浮遊片、面数 | 細い突起、多数の連結成分 |
| 5 | 画像参照モデル | 入力画像への忠実度、見えない背面の妥当性 | 背面の作り込み、前景切り抜きの失敗 |

共通の記録項目: 生成時間、費用、ピーク VRAM、面数、水密か（修復前後）、Manifold 取り込みの可否、Bambu Studio のスライス可否、目視評価（5 段階）、採用可否。各課題を同じ入力で 3 回以上繰り返し、ローカル・Tripo・（任意で）Tencent を同じ表に並べる。

---

## 8. 確認できなかった項目

- Hunyuan3D-2mini、2mv、Turbo の公式 VRAM と生成時間。
- Hunyuan3D の出力が常に水密かどうか（公式の明示なし）。
- 3.x / Hy3D 3.6 のオープンウェイトの有無（発表文に記載なし）と TokenHub での料金。
- TRELLIS、TripoSG、Hi3DGen などの拡張（spconv、flash-attn、xformers、torchsparse）が Pascal で動くか。
- TripoSG の 1080 Ti と MPS での実測値。
- 所有者の Mac の機種とメモリ、自宅サーバーの Debian バージョン。
- Tripo: 2026 年時点の新規無料 API クレジット、残高の有効期限、日本からの利用の明示。
- Meshy: クレジットパックの単価。
- Rodin: 直接購入クレジットだけで公式 API を使えるか、出力形式、失敗時課金、学習利用。
- Stability: 入力の学習利用と保持期間。SPAR3D のライセンス名称。
- Tencent Cloud: 出力の権利、学習利用、保持期間、個人アカウントの要件。
- fal.ai と Replicate: 失敗時課金、データ保持。fal の Tripo v2.5 エンドポイントが現役か。
- 580 ドライバーの更新期限（2028-06 と 2028-10 の 2 説）。
- 印刷向け形状品質の独立した横断ベンチマーク（存在を確認できず）。
- Manifold と Open3D のライセンス名称（取得したページに記載なし。一般には Apache-2.0 と MIT）。
- PyMeshLab、Open3D、Blender の個別修復機能（一次資料を取得していない）。

---

## 9. 出典一覧

アクセス日はすべて 2026-12-08。「検索経由」は検索結果の要約で確認したもので、ページ本文は直接取得していない（信頼度は一段低い）。

| # | タイトル | URL |
|---|---|---|
| 1 | Tencent-Hunyuan/Hunyuan3D-2 README | https://github.com/Tencent-Hunyuan/Hunyuan3D-2 |
| 2 | Hunyuan3D-2 LICENSE（Tencent Hunyuan 3D 2.0 Community License）| https://raw.githubusercontent.com/Tencent-Hunyuan/Hunyuan3D-2/main/LICENSE |
| 3 | Tencent-Hunyuan/Hunyuan3D-2.1 README | https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1 |
| 4 | Hunyuan3D-2.1 LICENSE | https://raw.githubusercontent.com/Tencent-Hunyuan/Hunyuan3D-2.1/main/LICENSE |
| 5 | Hunyuan3D-2 Issue #16「How much VRAM is required」| https://github.com/Tencent-Hunyuan/Hunyuan3D-2/issues/16 |
| 6 | HF tencent/Hunyuan3D-2mini | https://huggingface.co/tencent/Hunyuan3D-2mini |
| 7 | HF tencent/Hunyuan3D-2mv | https://huggingface.co/tencent/Hunyuan3D-2mv |
| 8 | Tencent-Hunyuan/FlashVDM | https://github.com/Tencent-Hunyuan/FlashVDM |
| 9 | Hunyuan3D-2 gradio_app.py | https://raw.githubusercontent.com/Tencent-Hunyuan/Hunyuan3D-2/main/gradio_app.py |
| 10 | Hunyuan3D-2 requirements.txt | https://raw.githubusercontent.com/Tencent-Hunyuan/Hunyuan3D-2/main/requirements.txt |
| 11 | Hunyuan3D-2 postprocessors.py | https://raw.githubusercontent.com/Tencent-Hunyuan/Hunyuan3D-2/main/hy3dgen/shapegen/postprocessors.py |
| 12 | Hunyuan3D 2.0 論文（arXiv 2501.12202v3）| https://arxiv.org/html/2501.12202v3 |
| 13 | Hunyuan3D 2.5 技術報告（arXiv 2506.16504）| https://arxiv.org/abs/2506.16504 |
| 14 | Tencent-Hunyuan/Hunyuan3D-Omni | https://github.com/Tencent-Hunyuan/Hunyuan3D-Omni |
| 15 | Tencent-Hunyuan/HY3D-Bench | https://github.com/Tencent-Hunyuan/HY3D-Bench |
| 16 | HF tencent/HY3D-Bench | https://huggingface.co/tencent/HY3D-Bench |
| 17 | HY3D-Bench 論文（arXiv 2602.03907）| https://arxiv.org/html/2602.03907 |
| 18 | Tencent Launches Hy3D 3.6（プレスリリース転載、2026-11-30）| https://www.webull.com/news/16011773957972992 |
| 19 | AI 3D Model Generation in 2026: Every Major Release, Dated（二次資料）| https://app.cinevva.com/guides/ai-3d-model-generation-timeline-2026 |
| 20 | microsoft/TRELLIS | https://github.com/microsoft/TRELLIS |
| 21 | microsoft/TRELLIS.2 | https://github.com/microsoft/TRELLIS.2 |
| 22 | HF microsoft/TRELLIS.2-4B | https://huggingface.co/microsoft/TRELLIS.2-4B |
| 23 | VAST-AI-Research/TripoSG | https://github.com/VAST-AI-Research/TripoSG |
| 24 | VAST-AI-Research/TripoSR | https://github.com/VAST-AI-Research/TripoSR |
| 25 | Stability-AI/stable-fast-3d | https://github.com/Stability-AI/stable-fast-3d |
| 26 | HF stabilityai/stable-fast-3d | https://huggingface.co/stabilityai/stable-fast-3d |
| 27 | Stability-AI/stable-point-aware-3d | https://github.com/Stability-AI/stable-point-aware-3d |
| 28 | TencentARC/InstantMesh | https://github.com/TencentARC/InstantMesh |
| 29 | Stable-X/Hi3DGen（Stable3DGen）| https://github.com/Stable-X/Hi3DGen |
| 30 | DreamTechAI/Direct3D-S2 | https://github.com/DreamTechAI/Direct3D-S2 |
| 31 | stepfun-ai/Step1X-3D | https://github.com/stepfun-ai/Step1X-3D |
| 32 | Pixal3D（検索経由: GitHub、HF、CGWORLD）| https://github.com/TencentARC/Pixal3D ／ https://huggingface.co/TencentARC/Pixal3D ／ https://cgworld.jp/flashnews/01-202606-Pixal3D.html |
| 33 | UltraShape 1.0（検索経由: HF、arXiv、ComfyUI プラグイン）| https://huggingface.co/infinith/UltraShape ／ https://arxiv.org/abs/2512.21185 ／ https://github.com/jtydhr88/ComfyUI-UltraShape1 |
| 34 | Hi3D v1.0（検索経由: プレスリリース、解説記事）| https://technode.global/prnasia/hi3d-v1-0-goes-open-source-the-first-production-validated-open-source-ai-3d-model/ ／ https://runtimewire.com/article/hi3d-v1-open-source-license-ren-lifeng ／ https://www.orcarouter.ai/blog/hi3d-v1-0-open-source-what-shipped |
| 35 | PyTorch dev-discuss: CUDA 12.6 wheels will no longer be published from PyTorch 2.15（2026-09-04）| https://dev-discuss.pytorch.org/t/notice-cuda-12-6-wheels-will-no-longer-be-published-from-pytorch-2-15-drops-maxwell-pascal-volta/3432 |
| 36 | PyTorch dev-discuss: Maxwell and Pascal support removed in CUDA 12.8 and 12.9 builds（2025-07-14）| https://dev-discuss.pytorch.org/t/cuda-toolkit-version-and-architecture-support-update-maxwell-and-pascal-architecture-support-removed-in-cuda-12-8-and-12-9-builds/3128 |
| 37 | PyTorch dev-discuss: Introducing CUDA 13.2 and Deprecating CUDA 12.8（2026-04-01）| https://dev-discuss.pytorch.org/t/introducing-cuda-13-2-and-deprecating-cuda-12-8-release-2-12/3337 |
| 38 | PyTorch Forums: What version of PyTorch is compatible with GTX 1080（検索経由）| https://discuss.pytorch.org/t/what-version-of-pytorch-is-compatible-with-nvidia-geforce-gtx-1080/222056 |
| 39 | NVIDIA CUDA Features Archive（検索経由）| https://docs.nvidia.com/cuda/cuda-features-archive/index.html |
| 40 | KitGuru: Nvidia drops Maxwell and Pascal support with new Linux 590 branch drivers（2025-12-04）| https://www.kitguru.net/components/graphic-cards/joao-silva/nvidia-drops-maxwell-and-pascal-support-with-new-linux-590-branch-drivers/ |
| 41 | Tom's Hardware ほか: 580 が最後のブランチ、セキュリティ更新は 2028-10 まで（検索経由）| https://www.tomshardware.com/pc-components/gpu-drivers/nvidia-to-axe-maxwell-pascal-and-volta-gpus-with-end-of-driver-support-580-series-drivers-will-be-the-last-to-support-gtx-900-and-1000-cards |
| 42 | Debian Wiki: NvidiaGraphicsDrivers | https://wiki.debian.org/NvidiaGraphicsDrivers |
| 43 | NVIDIA Developer Forums「fp16 vs fp32」、AnandTech「FP16 Throughput on GP104」、PyTorch Forums（検索経由）| https://forums.developer.nvidia.com/t/fp16-vs-fp32/54767 ／ https://www.anandtech.com/show/10325/the-nvidia-geforce-gtx-1080-and-1070-founders-edition-review/5 ／ https://discuss.pytorch.org/t/fp16-speed-with-pascal-cards-1060-1070-1080-1080ti/27886 |
| 44 | printing-mcp PR #2: Feat/hunyuan3d mini（1080 Ti の報告、2026-10-21）| https://github.com/nicholas-papachriston/printing-mcp/pull/2 |
| 45 | alawrenceld/Hunyuan3D_Blender（Mac 向けガイド）| https://github.com/alawrenceld/Hunyuan3D_Blender |
| 46 | LocalAI.tools: Hunyuan3D-2 ベンチマーク（M3 Max、MPS）| https://localai.tools/models/image-to-3d/hunyuan3d |
| 47 | Mac 向けフォーク（検索経由）| https://github.com/Maxim-Lanskoy/Hunyuan3D-2-Mac ／ https://github.com/Brainkeys/Hunyuan3D-2.1-mac ／ https://github.com/VladimirTalyzin/hunyuan3d-2.1-mac-rocm |
| 48 | TRELLIS の低 VRAM 報告（検索経由: Issue #31 のミラー、trellis2.app）| https://github.com/microsoft/TRELLIS/issues/31 ／ https://trellis2.app/blog/trellis-2-low-vram |
| 49 | Hunyuan3D-2GP、WinPortable の解説（検索経由）| https://codersera.com/blog/set-up-hunyuan3d-2-on-windows-a-step-by-step-guide/ |
| 50 | TripoSG PR #44（MPS 対応、検索経由）| https://github.com/VAST-AI-Research/TripoSG/pull/44 |
| 51 | Tripo Developers トップ | https://developers.tripo3d.ai/ |
| 52 | Tripo API Pricing | https://developers.tripo3d.ai/en/pricing |
| 53 | Tripo Docs: Text to 3D Model（H Series）| https://developers.tripo3d.ai/en/docs/generation-text-to-model/standard |
| 54 | Tripo Models: P2.0 | https://developers.tripo3d.ai/en/models/p2 |
| 55 | Tripo Terms of Service | https://developers.tripo3d.ai/en/terms |
| 56 | Tripo Docs: Introduction | https://developers.tripo3d.ai/en/docs/introduction |
| 57 | Tripo Docs: Billing | https://developers.tripo3d.ai/en/docs/billing |
| 58 | Tripo Docs: Rate Limits | https://developers.tripo3d.ai/en/docs/rate-limits |
| 59 | Tripo Docs: Convert Format | https://developers.tripo3d.ai/en/docs/models-convert |
| 60 | Tripo Docs: 3D Print Check & Repair | https://developers.tripo3d.ai/en/docs/mesh-print-autofix |
| 61 | Tripo Docs: Changelog | https://developers.tripo3d.ai/en/docs/changelog |
| 62 | Tripo ブログ: Introducing Tripo's OpenAPI Platform and Payment System（検索経由、旧告知）| https://www.tripo3d.ai/blog/announcement-tripo-openapi-platform-payment-system |
| 63 | Meshy Docs: API Pricing | https://docs.meshy.ai/en/api/pricing |
| 64 | Meshy Pricing & Plans | https://www.meshy.ai/pricing |
| 65 | Meshy Docs: Image to 3D API | https://docs.meshy.ai/en/api/image-to-3d |
| 66 | Meshy Docs: Rate Limits | https://docs.meshy.ai/en/api/rate-limits |
| 67 | Meshy Docs: Asset Retention | https://docs.meshy.ai/en/api/asset-retention |
| 68 | Meshy Terms of Use | https://www.meshy.ai/terms-of-use |
| 69 | Meshy Docs: Repair Printability | https://docs.meshy.ai/en/api/repair-printability |
| 70 | Meshy Docs: Analyze Printability | https://docs.meshy.ai/en/api/analyze-printability |
| 71 | Hyper3D Docs | https://docs.hyper3d.ai/ |
| 72 | Hyper3D Pricing | https://hyper3d.ai/pricing?lang=en |
| 73 | Hyper3D Help: How Many Credits Does Each Hyper3D Generation Cost | https://hyper3d.ai/help/articles/how-many-credits-does-each-hyper3d-generation-cost |
| 74 | fal.ai: Hyper3D Rodin v2.5 | https://fal.ai/models/fal-ai/hyper3d/rodin/v2.5 |
| 75 | Stability AI Docs: Pricing | https://docs.stability.ai/pricing |
| 76 | Stability AI API: Stable Fast 3D | https://docs.stability.ai/api-reference/3d/stable-fast-3d.md |
| 77 | Stability AI API: Stable Point Aware 3D | https://docs.stability.ai/api-reference/3d/stable-point-aware-3d.md |
| 78 | Stability AI Docs: FAQ | https://docs.stability.ai/faq.md |
| 79 | Tencent Cloud: Tencent HY 3D Global 課金ドキュメント | https://www.tencentcloud.com/document/product/1284/75281 |
| 80 | apiyi: Tencent Hunyuan Hy3D 3.6 release guide（第三者、検索経由）| https://help.apiyi.com/en/tencent-hunyuan-hy3d-3-6-release-guide-en.html |
| 81 | fal.ai: Hunyuan3D v2 | https://fal.ai/models/fal-ai/hunyuan3d/v2 |
| 82 | fal.ai: Hunyuan 3D（v3.1）| https://fal.ai/hunyuan-3d |
| 83 | fal.ai: Hunyuan3D v2 mini turbo | https://fal.ai/models/fal-ai/hunyuan3d/v2/mini/turbo |
| 84 | fal.ai: TRELLIS | https://fal.ai/models/fal-ai/trellis |
| 85 | fal.ai: TRELLIS.2 | https://fal.ai/models/fal-ai/trellis-2 |
| 86 | fal.ai: Tripo v2.5 image-to-3d | https://fal.ai/models/tripo3d/tripo/v2.5/image-to-3d |
| 87 | Replicate: tencent/hunyuan3d-2 | https://replicate.com/tencent/hunyuan3d-2 |
| 88 | Replicate: firtoz/trellis | https://replicate.com/firtoz/trellis |
| 89 | Replicate: fishwowater/trellis2（検索経由）| https://replicate.com/fishwowater/trellis2 |
| 90 | Meshy ブログ: Best AI Tools for 3D Printing in 2026 | https://www.meshy.ai/blog/best-ai-tools-for-3d-printing |
| 91 | CADFit（arXiv 2605.01171）付録 D 表 8 | https://arxiv.org/html/2605.01171 |
| 92 | Sorceress: Rank the Best Image to 3D Model AI（Six-Model Test）| https://sorceress.games/blog/rank-the-best-image-to-3d-model-ai-six-model-test |
| 93 | Proteus（arXiv 2611.40830）、Fuser の比較記事（いずれも検索経由）| https://arxiv.org/pdf/2611.40830 ／ https://fuser.studio/articles/best-ai-3d-model-generators |
| 94 | Manifold Wiki: Manifold Library | https://github.com/elalish/manifold/wiki/Manifold-Library |
| 95 | Manifold API ドキュメント（Manifold クラス）| https://manifoldcad.org/docs/html/classmanifold_1_1_manifold.html |
| 96 | mikedh/trimesh | https://github.com/mikedh/trimesh |
| 97 | pyvista/pymeshfix | https://github.com/pyvista/pymeshfix |
| 98 | cnr-isti-vclab/PyMeshLab | https://github.com/cnr-isti-vclab/PyMeshLab |
| 99 | isl-org/Open3D | https://github.com/isl-org/Open3D |
| 100 | AcademySoftwareFoundation/openvdb | https://github.com/AcademySoftwareFoundation/openvdb |
| 101 | Debian パッケージ python3-openvdb（検索経由）| https://packages.debian.org/bookworm/python3-openvdb |
| 102 | zeux/meshoptimizer | https://github.com/zeux/meshoptimizer |
| 103 | admesh/admesh | https://github.com/admesh/admesh |
