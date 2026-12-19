# Phase 7B: ローカル画像→3D 生成のモック基盤

- 作成: 2026-12-18。対象: ROADMAP 7B。
- **この文書は、モックで確かめた範囲と、実機へ進む前の手順の固定である。実際の生成モデル・GPU・モデル取得は一切行っていない。採用の決定でも測定結果でもない。**
- 候補・動作可能性・採用前に測る項目は [generation-research.md](generation-research.md) の 4 章（GTX 1080 Ti と Apple Silicon）と 7 章（推奨と実測項目）、課題・指標・合否は [benchmark.md](benchmark.md)。ここには写さない。

## 1. いまモックで確かめたこと

偽のローカル生成ランナー（`test/local-sim.fixture.js`。試験専用で、Docker イメージに入らない。本番の方式の一覧には登録しない）を、既存の方式の注入口（`startTestApp` の `genProviders`）に差して `test/p7b-local-sim.test.js` で固定した。偽ランナーは tier = creative・無料・mock・外部送信なしで、成功時は指示文と画像から決まる形を返す。

| 項目 | 確かめた内容 |
|---|---|
| 未対応環境 | `available: false` と理由（GPU なし・VRAM 不足）が方式一覧に出る。生成要求は 409 `provider_unavailable` で断られ、ランナーは呼ばれず、何も書かれない |
| 有料へ自動で切り替えない | ローカルが使えず有料（mock-ultra）が登録されていても、ルーターは精密設計へ倒れ、有料は「承認が要る提案」として出るだけ。承認なしの有料の実行は 403 |
| 時間切れ | ジョブは failed・`gen_timeout`。ランナーは中止の信号を受け取る。中止を無視して後から結果を返しても資産・原本・作品にならず、ジョブも成功に変わらない |
| 失敗復旧 | 異常終了・メモリ不足を模した失敗のあとも、次の正常な生成が成功する。失敗は資産・確定版・作品に何も残さず、内部の文・パスを利用者へ返さない。同じ冪等キーの再送はランナーを呼び直さない |
| 不信入力 | GLB として読めない出力・面数が上限（40 万）を超える出力・座標が極端に大きい出力は `invalid_output` で拒否され、拒否した生バイトを保存しない（書き出す資産が無い） |
| 来歴 | 方式 id・model・note（模擬であることの明記）・mock の別・画像の有無・ジョブ id が資産に残り、再取得しても同じ |
| 予算（模擬の方式） | 無料の**模擬**方式（`mock: true` を名乗る）は予約を作らず、模擬の帳簿（`sim_usage`）に何も書かず、月の残り・日次の回数が変わらない（成功も失敗も） |
| 予算（mock を名乗らない無料のローカル方式） | **日次の回数は変わらない、は成り立たない**（現状の固定。下の注意と 6 章）。費用・月予算の残りは動かない |

注意（予算）: 日次の回数の集計（`budget.status()` の `requestsToday`）は `provider != 'mock'` の行を数える。`jobs.js` は `provider: descriptor.mock ? 'mock' : descriptor.id` で行を書くので、`mock: false` の無料のローカル方式（実機の方式は該当する）は、成功も失敗も 1 回ごとに日次の回数（AI の解釈と共用の上限）に数えられる。実測（`mock: false` の偽ランナーで 1 回成功・1 回失敗）: `usage` に provider = `local-sim`・費用 0 の行が残り、`requestsToday` は 1 → 2、`spentUsd` は 0 のまま、`remainingUsd`・`monthlyBudgetUsd` も不変、`sim_usage` は 0 件。**実機の前に決めること**: 無料のローカル生成を日次の回数に数えるか（数えない／別枠で数える／共用のまま）。決めたら試験（「予算（現状の固定…）」）を書き換える。

注意: 無料の模擬方式でも、実の帳簿（`usage`）には provider = `mock`・費用 0 の行が 1 件残る（既存の仕様。`status()` の集計の対象外。`test/server-gen.test.js` が固定）。

## 2. 確かめていないこと（環境待ち・未検証）

- 実際の生成モデルの動作・品質・互換性（GPU・VRAM/RAM・時間・成功率・採用率・電力は 5 章の表のとおりすべて未測定）。
- 実際のランナーの異常終了（GPU ドライバの停止、OOM キラー、ゾンビプロセス）の回収。模擬は例外を投げるだけで、プロセスや GPU メモリの後始末は見ていない。
- 中止の実効性。本番のランナーが `signal` に従って GPU の処理を実際に止めるかは未確認（模擬は従う・従わない両方を作れるが、従わない場合の資源の占有は見ていない）。
- 利用者による生成の取消（7 章。**API が存在しない**）。
- **見つけた不足（未修正）: 時間切れのあと、ランナーが動いたままでも次の生成が始まる。** `jobs.js` の `start` は時間切れで `finish` したあと `finally` で `running = false` に戻すので、`ignore-abort` のランナーを時間切れにして release する前に 2 件目を送ると受け付けられ、ランナーが 2 つ同時に動く（実測: 偽ランナー側の同時数の最大が 2。試験「同時実行（現状の固定（既知の不足））」）。4 章の「同時実行は 1 件」「回収してから次を受け付ける」は**設計の要求であり、現状の説明ではない**。
- 実環境ゲート（OS 側の強制メモリ制限。ROADMAP の「実環境ゲート」）。これが未達のうちは、実生成の外部メッシュ処理は不可。
- モデル・依存ライブラリ・生成物のライセンスと利用条件の確認。

## 3. 実機に進む前の手順と中止条件

順に進める。どれかが満たせなければ、そこで止めて報告する（先へ進まない）。

1. 実環境ゲートの合格（独立安全性レビューと PM の受入）。未達なら実生成の出力処理は不可。
2. 隔離実行の設計（4 章）の独立レビュー。
3. 候補モデルごとに、ライセンス・利用条件・生成物の権利を確認して記録する（商用・個人利用、再配布、出力の権利）。不明・不適合なら採用候補から外す。
4. **モデルの取得（ダウンロード）は、本人の個別承認を得てから**。承認前に取得・導入しない。依存ライブラリも同じ。
5. 隔離した環境で、benchmark.md の固定課題を同一条件で実行し、5 章の表を埋める。
6. 外部メッシュの出力は、必ず既存の取り込み（子プロセスでの読み取り・検査）を通す。

中止条件: 実環境ゲート未達／ライセンス不明・不適合／本人の承認が無い／隔離が確認できない／ランナーが中止に従わず資源を占有し続ける／計測中にホストの安定性を損なう／ランナーが外部へ通信しようとする。有料へ自動で切り替えない（ローカルが使えなければ止まる）。

## 4. 隔離実行の設計の要点

- ネットワーク遮断: ランナーは外部へも内部へも通信できない（モデル・依存は事前に隔離環境へ配置し、実行時の取得をしない）。入出力はファイルか標準入出力だけ。
- 読み取り専用: モデルの重みと実行環境は読み取り専用。書き込めるのは使い捨ての作業領域だけで、ジョブごとに作り直して破棄する。
- 資源上限: メモリ・GPU メモリ・CPU 時間・実時間・出力のサイズに上限を設ける。上限は実測と独立レビューで決め、既存のタスクの制限（時間・同時数・RSS 上限）を緩めない。同時実行は 1 件にする**（要求。現状は満たしていない。2 章の不足）**。
- 任意コード実行の禁止: ランナーへ渡すのは指示文と画像のバイト列だけ。AI やモデルが返す文字列・設定・フック・pickle 等の実行可能な形式を読み込まない。モデルの重みは検証した形式・ハッシュで固定する。
- 出力は不信入力: ランナーの出力は GLB などのバイト列としてだけ受け取り、既存の取り込み（形式・大きさ・座標・自己交差の検査）を通ってから資産にする。通らなければ保存しない。
- 失敗時の挙動（要求。現状は未実装）: 時間切れ・取消・異常終了のとき、**ランナーの終了**（プロセス（子孫を含む）と GPU メモリの回収）を確認するまで方式のロックを持ち続け、その間は次を受け付けない（429）。**Promise の決着は終了の証拠にならない場合がある**: 中止の信号で Promise を先に拒否し、プロセスの終了を待たないランナー（リポジトリ内の前例 `server/tasks/pool.js` の `discard` は reject してから kill し、close を待たない）では、決着のときランナーはまだ動いている。Promise の決着を終了の確認として扱ってよいのは、決着が終了の後にしか来ないと方式が宣言できるときだけ（8 章）。回収できなければ、その方式を使えない状態（unavailable）に落とす。

偽ランナー（`test/local-sim.fixture.js`）の制約: `ignore-abort` の保留は呼び出しごとで、`release()` はその時点で保留中の呼び出しだけを解く（以後の呼び出しは、また保留される）。取消の試験案に使うときは、release の前後で何件が保留中かを意識する。`active` / `maxActive` で同時に動いているランナーの数を数えられる。

偽ランナーの `hang` は「中止で Promise を拒否した時点で `active` も減る」（決着と終了が同時）。**実ランナー（子プロセス）とは違う**。実ランナーに近いのは `early-settle`（中止の信号で Promise は即座に拒否するが、プロセスの終了は後から来る。`exit()` を呼ぶまで `active` は減らない）。占有の試験で終了前の再入を確かめるときは `early-settle` を使う。

## 5. 測定表のひな形（すべて未測定）

条件（機種・GPU・ドライバ・モデルの版・ハッシュ・設定）は行ごとに記録する。課題は benchmark.md の固定課題。値は空欄＝**未測定**。

| 候補（モデル・版） | GPU 互換性 | VRAM（最大） | RAM（最大） | 1 件の時間 | 成功率 | 採用率 | 電力の推定 | 備考 |
|---|---|---|---|---|---|---|---|---|
| （例）候補 A | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | |
| （例）候補 B | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | |

電力の推定は、測定した時間 × 測定または公称の消費電力からの推定であり、実測の電力ではないことを明記する。実機未測定のうちは採用を確定しない。

## 6. 見つけたこと（製品コード。未修正）

- ジョブの失敗は HTTP 201（作成成功）で返り、失敗はジョブの `status` / `error.code` で表す（既存の仕様。画面はこれを前提にしている）。
- 無料の模擬方式も `usage` に provider = `mock` の行を残す（1 章の注意）。実の帳簿に何も書かないわけではない。
- 無料でも `mock: false` の方式は日次の回数に数えられる（1 章の注意。実機の前に決める）。
- 時間切れのあと、ランナーが動いたままでも次の生成が始まる（2 章）。
- 時間切れの下限は設定で 1 秒（`FORM_GEN_TIMEOUT_MS` の最小）。試験は `app.jobs.gen` を差し替えて数十ミリ秒にしている（製品の設定の下限は変えていない）。

## 7. 利用者による生成の取消（不足と設計案。未実装）

現状: `server/gen/jobs.js` の生成は、時間切れの `AbortSignal.timeout` だけで中止される。`POST /api/gen/jobs` は完了まで応答しない同期の形で、ジョブの取消の API・状態は無い（`jobs.js`・`api.js` に cancel / 取消の記述が無いことを確認した）。`running` は 1 件だけを許す真偽値で、実行中のジョブへ外から触れる手段がない。画面が接続を切っても、サーバーの生成は続く。

設計案（実装は別の PR。jobs.js・api.js・web/ を触るため、並行中の変更が落ち着いてから）:

- API: `POST /api/gen/jobs/:id/cancel`。本文は JSON（`{}` でよい）を必須にする（下の「認可」）。応答は更新後のジョブ。すでに終わっているジョブには何もせず現在の状態を返す（冪等）。未知の id は 404。
- 状態: `running` → `cancelled`（新設。`failed` にしない）。`error.code = 'cancelled'`。終端の状態で、後から成功・失敗に書き換わらない。
- 取り込みの最中の取消（競合）: 現状、ジョブを終端にする `finish`（`start` の中の UPDATE）は `status` を条件にしておらず、資産を書く処理（`mesh_originals` / `mesh_assets` の INSERT のトランザクション）もジョブの状態を見ない。取消を足すだけでは、取消のあとに取り込みが資産を作り、`cancelled` のジョブが成功で上書きされうる。設計案: 終端への遷移は `UPDATE ... WHERE id = ? AND status = 'running'` の更新件数で決める（0 件なら先に確定した状態を優先し、自分は何も書かない）。資産を書くトランザクションの中で、ジョブが `running` であることを確かめてから INSERT する（違えば ROLLBACK して資産を残さない）。
- 実装の要点: 実行中のジョブごとに `AbortController` を持つ（時間切れの signal と合成して provider へ渡す）。取消で abort し、`Promise.race` の側で打ち切って `finish` する。ランナーが後から返した結果は、時間切れと同じく資産にしない（`cancelled` を終端にして `finish` を 1 回だけ通す）。
- 帳簿: 無料の方式は何も変えない。有料の方式は、取消でも最大の費用を確定のまま残す（課金されたかもしれない。時間切れと同じ扱い）。「課金なし」と明示された場合だけ 0。
- 認可: 取消に固有の認可は**無い**。`api.js` の `OWNER` は認証のない固定の文字列（`'owner'`）で、認可の仕組みではない。実際の防御は、`server/app.js` の同一オリジンの確認（`Sec-Fetch-Site`・`Origin`。どちらも無いブラウザ以外のクライアントは通る）・Host の許可リスト・ネットワークの境界（外部へ公開しない）だけ。本文を読む POST は `readJson` が Content-Type を `application/json` に限る（415）ので、ブラウザの単純な（プリフライトなしの）フォーム送信は止まる。本文を読まない POST では、この Content-Type による防御が効かない。そのため取消は本文に JSON を必須にし、既存の POST と同じ検査を通す。認証を入れるときに、ジョブの主体と比べる（`findApproved` の注記と同じ）。
- 有料の方式の取消: 取消しても相手側の処理は続き、課金が起こりうる。したがって (1) 取消後の再実行は見積もりを取り直す（取消したジョブの見積もりは使用済みのまま。再利用しない）、(2) 画面は「費用が発生しているかもしれない」と示す、(3) #47 の FORM-PREAPI-APPROVAL-01 の A・B（見積もりの無効化と 1 件化）と結び付けて実装する（取消・失敗・時間切れのあとに同じ見積もりで再実行できてはならない）。
- 競合: 取消が完了の直前に来たときは、先に確定した状態を優先する（上の更新件数の規則）。
- 試験案（本書の偽ランナーで書ける）: ① hang のランナーを取消すと `aborted` が 1 になり、ジョブが `cancelled`、資産・原本が増えない。② ignore-abort のランナーが取消のあとに結果を返しても資産にならない。③ 取消のあと、ランナーが決着したら次の生成が成功する（決着するまでは 429。2 章の不足を直した後の挙動）。④ 終わったジョブへの取消は状態を変えない（冪等）。⑤ 有料（模擬）の取消が最大の費用を残す。⑥ 同じ id への取消の二重送信で帳簿・状態が二重に動かない。

## 8. 時間切れ・取消のあとの占有（`server/gen/occupancy.js`。**製品には未結線**）

2 章の不足（時間切れのあとランナーが動いたままでも次が始まる）への対策の準備。純粋な状態機械と模擬の試験（`test/gen-occupancy.test.js`）だけで、`jobs.js`・`api.js`・予算・帳簿は変えていない。**製品の挙動はいまも 2 章のとおり**（`test/p7b-local-sim.test.js` の現状固定の試験は残してある）。実ランナー・実 GPU・実プロセスの kill・実際の再起動は未検証。

### 8.1 インターフェース

`createOccupancy({ now, limits })`（`now()` はミリ秒を返す注入の時計。タイマーは持たず、操作のたびに期限を評価する。`limits`: `stopConfirmMs` 既定 30 秒・`historyMax` 既定 50・`maxProviders` 既定 64）。操作は例外を投げず（入力の getter・Proxy が投げた例外も）`{ ok, code?, state }` を返す。入力のオブジェクトは各キーを 1 回だけ読んだ写しを検査・使用する（検査と使用の間に getter で値を変えられない）。

- `acquire(providerId, jobId, { settlesAfterExit? })` → 成功のとき **`lease`**（取得ごとに増える番号）を返す。以後の操作に渡す。
- `release(providerId, jobId, lease, 'succeeded'|'failed')` / `markTimedOut(providerId, jobId, lease, { reason: 'timeout'|'cancel' })` / `confirmStopped(providerId, jobId, lease, { kind: 'exit'|'settled'|'resource_released'|'not_started', detail? })`（`not_started` は「ランナーを起動する前に失敗した」という呼び出し側の申告） / `recover(providerId, { confirmedBy, basis })`
- `markStarted(providerId, jobId, lease)`: 件をランナー（子）へ渡した、という記録。これ以後、そのジョブの `confirmStopped(not_started)` は `started` で拒否する（起動後の失敗を「起動していない」として解放しない）。復元した記録は起動済みとして扱う。
- `abandon(providerId, { confirmedBy, basis })`: lease を持つ呼び出し側が居なくなった running / stopping を stuck（理由 `abandoned`）にする。free にはしない（8.4）。
- `state(providerId)` / `history(providerId)` / `snapshot()` / `restore(snapshot)` / `size()`
- `createOccupancy({ ..., requireRestore: true })`: `restore` が成功するまで `acquire` を `not_restored` で拒否する（8.4）。
- **拒否の応答の `state.jobId`**: 呼び出したジョブが占有していないときは `null`（占有中の別のジョブの ID を、拒否された側に渡さない。独立 QA の P3）。占有中のジョブの ID を含むのは操作者向けの経路だけ（`state()`・`history()`・`snapshot()` と、`recover` / `abandon` の応答）。これらを利用者向けの API の応答へそのまま出さない。API の応答へ `state()` の jobId を出すかは結線時に決める（出さないのが既定）。
- 拒否コード: `busy`・`stopping`・`stuck`・`unknown_job`（そのジョブ・その lease は占有していない）・`not_stopping`・`not_stuck`・`not_held`（abandon の対象が無い）・`not_restored`（requireRestore で restore が未成功）・`started`（起動を記録した後の not_started の申告）・`not_empty`（restore が記録の空でないとき）・`bad_input`・`limit`（方式の数の上限）。
- **lease**: 遅れて届いた `release` / `markTimedOut` / `confirmStopped` が、同じ jobId を使い直した後のジョブに効かないようにする（lease が違えば `unknown_job`）。lease は `acquire` の結果から受け取り、そのジョブの操作にだけ渡す。jobId を使い直さない運用でも害はない（jobId の使い直しを禁じる前提を置かないために lease を入れた）。再起動で復元した stuck は lease を持たず、jobId だけで照合する（どの操作も stuck で拒否される）。

### 8.2 状態遷移（試験の `TABLE` と同じ。J = 占有中のジョブ、O = 別のジョブ）

| 状態＼操作 | acquire | release(J) | release(O) | markTimedOut(J) | confirmStopped(J, exit) | confirmStopped(J, settled) | recover |
|---|---|---|---|---|---|---|---|
| free | 成功 → running | unknown_job | unknown_job | unknown_job | unknown_job | unknown_job | not_stuck |
| running | busy | **stopping（拒否。free にしない。stopping へ移して期限を置く）**。`settlesAfterExit` を宣言した取得だけ 成功 → free | unknown_job | 成功 → stopping | 成功 → free（終了が決着より先に届いた順序） | bad_input（宣言した方式は not_stopping。決着は release で扱う） | not_stuck |
| stopping | stopping（拒否） | **stopping（拒否。free にしない。履歴に記録だけ残す。期限は延びない）** | unknown_job | 成功（冪等。期限は延びない） | 成功 → free | bad_input（`settlesAfterExit` を宣言した方式なら成功 → free） | not_stuck |
| stuck | stuck（拒否） | stuck（拒否。解放しない） | unknown_job | stuck（拒否） | stuck（拒否） | stuck（拒否） | 成功 → free（記録つき） |

- `release(J)` が成功 → free になるのは、running でも stopping でも、その取得が `settlesAfterExit: true` を宣言したときだけ（表の既定は宣言なし）。宣言なしの `release` の `ok: false, code: 'stopping'` は「まだ解放していない」で、呼び出しの誤りではない（outcome は履歴に残る）。
- `release` と `markTimedOut` のどちらが先に届いても結果は同じ（stopping。期限は先に届いたほうの時刻から。後から届いたほうで延びない）。
- ランナーを起動する前の失敗は `confirmStopped(J, { kind: 'not_started' })` で free（running・stopping のどちらでも）。
- J の古い lease での `release` / `markTimedOut` / `confirmStopped` は、どの状態でも `unknown_job`（状態は変わらない）。
- `stopping` に入ってから `stopConfirmMs` 経っても確認が無ければ `stuck`（自動）。時計が戻っても期限は早まらず、`stuck` は解けない。
- 試験は、4 状態 × 14 操作（J と O の別・古い lease・settled・not_started を含む）の全 56 組。`abandon`・`markStarted` は表の外で、専用の試験が各状態を網羅するを、表を試験の中に書いて照合する。

### 8.3 fail closed の理由

終了を確認できないまま次を受け付けると、ランナーが 2 つ同時に動き、GPU メモリ・VRAM の枯渇や 4 章の「同時 1 件」の破れになる（模擬で `maxActive` = 2 を実測済み）。確認が取れない状態は「たぶん止まった」ではなく「結果不明」として扱い、その方式だけを止める（他の方式は動く）。遅れて届いた決着（`stuck` 後の `release`）でも自動では解放しない。解放は、人の確認を記録する `recover` だけにする。上限・帳簿・予算は緩めない・除外しない（占有は別の層で、数え方に触れない）。

**Promise の決着は終了の証拠にしない（既定）**。独立レビューの指摘で、初版は stopping 中の `release` を「決着 = 終了」として free にしていた。中止の信号で Promise を即座に拒否し、プロセスの終了は後から来るランナー（`early-settle` の模擬。`server/tasks/pool.js` の `discard` と同じ形）では、`markTimedOut` → finally の `release` で終了前に free になり、同時に 2 つ動いた（模擬で `maxActive` = 2 を再現）。そのため、stopping 中の `release` は free にしない（拒否コード `stopping`・状態と期限はそのまま・履歴に `settled_unconfirmed`）。free にするのは `confirmStopped` の証拠 `exit` / `resource_released` だけ。証拠 `settled` は、`acquire` のときに `settlesAfterExit: true`（「この方式では Promise の決着はランナーの終了より後にしか来ない」）を宣言した方式だけが使える（既定 false。誤って宣言すると終了前に free になるので、宣言は同一プロセス内で呼び出しが終わるまで資源を持つと確かめた方式に限る）。`hang` の模擬は中止の拒否と終了が同時なので宣言してよい形だが、**実ランナー（子プロセス）の `hang` ではない**ことに注意する（4 章）。

**running 中の決着も終了の証拠にしない（独立 QA の P1-a / P1-b、7857269676 への修正）**。前の版は「stopping のときだけ」終了の証拠を求め、running 中の `release` は宣言なしでも free にしていた。これには 2 つの穴があった。
- P1-a: 中止でない失敗（異常終了の検知・RSS 超過・起動の時間切れ）でも、`pool.js` の `discard` は「拒否 → kill」の順なので、決着が終了より先に届く。`acquire(j1)` → `release('failed')` → `acquire(j2)` が通っていた。
- P1-b: 中止の listener の中で同期に拒否するランナー（または呼び出し側の race）では、`release` が `markTimedOut` より先に届き、free → 次の取得が通っていた（maxActive = 2）。

修正後は、宣言の無い取得では **running でも stopping でも `release` は free にしない**。free にするのは `confirmStopped`（`exit` / `resource_released` / `not_started`）と `recover` だけ。成功の決着でも同じで、子プロセスのランナーは正常終了のたびに exit の確認が要る（8.5 の 3・5、8.7）。試験は P1-a の 3 手・P1-b の両方の順序・模擬ランナーでの同期の release・終了が先に届く順序を固定し、参照の模型との照合（種つきの乱数で決定論的。`test/gen-occupancy.test.js` の「参照の模型との照合」。2,000 回 × 100 操作）で「終了の確認の前に次の取得が通る」「宣言なしの release で free になる」が 0 件。

### 8.4 再起動

永続化はこのモジュールではしない。`snapshot()`（JSON にできる写し。記録のある方式をすべて含む。lease は含めない）と `restore(snapshot)`（厳格な検証。失敗なら何も変えない）の形だけを実装した。**復元の規則: `running` / `stopping` だったものは、終了を確認できないので `stuck`（理由 `restart`）として復元する**。`free` はそのまま。`stuck` は理由を保つ。履歴は方式ごとに上限つきの輪で、記録は方式の数（上限 64）に比例するだけ。

- **`restore` の結果（`ok`）を必ず確かめる。`ok: false` のまま生成を受け付けない（fail closed）**。失敗（`limit`: 設定の上限を下げた／`not_empty`: 先に acquire が走った／`bad_input`: 写しが壊れている）を無視して進むと、記録が空のまま＝全方式が free として動き、前回の stuck が消える。起動の順序は「restore → ok を確認 → 受け付け開始」に固定し、失敗時はローカル生成を使えない状態として本人に知らせる。
- **fail closed をモジュールで強制する形**: `createOccupancy({ requireRestore: true })` で作ると、`restore` が成功するまで `acquire` は `not_restored`。失敗した `restore`（`bad_input` / `limit`）では解けない。記録の無い初回の起動は、空の写し `{ version: 1, providers: {} }` を `restore` して始める。**空の写しを使うのは、保存先に記録が無いことを確かめられたときだけ**（保存先の読み取りに失敗したときに空へ倒すと、前回の stuck が消える。読めないときは受け付けない）。写しが壊れていて `bad_input` が続くときは、人がランナーの状態を確かめてから写しを作り直す（`recover` と同じ証跡を DB の追記専用の表に残す。手順は結線時に決める。未決）。結線ではこの設定を使う（呼び忘れ・失敗の無視で、前回の stuck を知らないまま受け付けない）。
- **running の取り残しの回復**: `abandon(providerId, { confirmedBy, basis })` で stuck にし（後続を拒否する側へ倒すだけで、解放はしない）、止まったことを人が確かめてから `recover`。2 段とも証跡が履歴と写しに残る。自動の回復は置かない。
- **running の取り残し**（呼び出し側が release も markTimedOut も呼ばずに落ちた）は、モジュールからは見分けられない。同じプロセスなら呼び出し側の時間切れが `markTimedOut` を呼ぶ（→ 確認が無ければ stuck → `recover`）。プロセスごと落ちた場合は再起動の復元で stuck になる。running に期限を置いて自動で stuck にする案は、正当に長い生成を止めるので採っていない（未決）。
- **`restore` は起動時に 1 回だけ**。記録が空（一度も操作していない）のときだけ許し、それ以外は `not_empty` で何も変えない（running 中に空の写しで free に戻す・stuck 中に free の写しで stuck を消す、を防ぐ。stuck を解く経路は `recover` だけ）。検証に失敗したときは空のままなので、正しい写しで再試行できる。方式の数の上限は、各記録を解析する前に確かめる。
- **永続化の結線は `recover` の経路と同時かその後にする**。先に永続化だけ入れると、生成中の再起動 1 回でローカル生成が恒久的に止まり（復元で stuck になる）、解く手段が無いので DB を手で直すしかなくなる。
- **再起動の前に、実行中のジョブを待つ（drain）手順を推奨する**: 新規の受け付けを止め、実行中・stopping のジョブが終わる（free になる）のを待ってから止める。空いているとき（全方式が free）の正常な再起動は stuck にならない（free はそのまま復元される）。
- 子プロセスのランナーは watchdog（`server/tasks/watchdog.js`）で親と一緒に死ぬ設計なので、多くの再起動では実際にはランナーも止まっている。**それでも、止まったことは確認できないので stuck にして、人が確認して `recover` する**（確認の方法は実機で決める。未検証）。
- 輪の履歴（方式ごと上限 50）は監査記録ではない。`recover` の証跡は、あふれると消える（検証済み: 復旧のあとに 25 件以上動かすと輪から出る）。結線のときは、`recover` と `restored_stuck` を DB の追記専用の表に別に記録する。

### 8.5 結線するときの手順と論点（jobs.js の所有者向け。すべて未決を含む）

1. `start` の「`running` 真偽値」の代わりに、生成の呼び出しの直前に `acquire(descriptor.id, jobId)`（返る `lease` を保持し、以後の `release` / `markTimedOut` / `confirmStopped` に渡す）。拒否は 429（`busy` / `stopping` / `stuck` に応じた利用者向けの文。`stuck` は「ローカル生成が使えない状態」）。**`jobId` は `acquire` の前に作る**（`randomUUID()` を `acquire` の前へ移す）。予約・ジョブの行を書く**前**に取る（拒否で何も書かない）。**未決**: 方式ごとの占有に変えると、現在の `running`（全方式で 1 件）の意味が変わる。全体で 1 件も残すか。
2. **`acquire` の後、件をランナーへ渡す前に失敗する経路で `confirmStopped(id, jobId, lease, { kind: 'not_started' })` する**（宣言の無い方式の `release` では free にならない）。該当: 予約の 402/403（予算超過など）、見積もり使用済みの 409、ジョブの行の書き込みの失敗（DB エラー）、プールが子へ渡す前に拒否した場合（8.7 の `not_started` の知らせ）。**`generate` を呼んだ後は使わない**: `generate` が同期で例外を投げた場合も、その前に子を起動しているかもしれないので `not_started` にしない。`Promise.resolve().then(() => generate(...))` で Promise の経路に乗せ、決着（`release`）と終了の知らせ（8.7）で扱う。件を子へ渡す時点（プールの dispatch の知らせ）で `markStarted` を呼ぶと、それ以後の `not_started` はモジュールが `started` で拒否する。手順どおりにしないと running が残り、その方式が恒久的に busy になる（モジュールは勝手に解かない）。実装の形の案: `try { ...予約・行の書き込み... } catch (e) { confirmStopped(..., { kind: 'not_started' }); throw e; }` のあとで、`Promise.resolve().then(() => generate(...))`（try の外）。
3. 正常終了・失敗は、provider の Promise の決着（`finally`）で `release`（outcome の記録。**宣言の無い方式ではこれだけでは free にならない**。続けて終了の確認を届ける: 8.7）。`release` と `markTimedOut` の順序は問わない（どちらが先でも終了前に次は通らない）ので、`AbortSignal.timeout` → race の形でもよい。これを `finish`（利用者への応答）とは**別の時点**にする: 時間切れで先に `finish` しても、`release` はランナーの決着まで行わない。**ただし stopping 中の `release` は free にしない（8.3）**。stopping のあとの free は `confirmStopped` だけ。
4. 時間切れ・取消では、`finish` の直前に `markTimedOut`。
5. 終了の確認の取り方（**未決**。実ランナーの形による）: 子プロセスなら `exit` イベント（`kind: 'exit'`。子孫・GPU メモリの回収を含めるか）、同一プロセス内で資源も呼び出しの間だけ持つ呼び出しなら、`acquire` で `settlesAfterExit: true` を宣言して Promise の決着。**中止の信号で Promise を先に拒否するランナーは宣言してはならない**。確認が無い場合（ハング）は `stopConfirmMs` で `stuck`。この秒数は実測で決める（**未決**）。
6. 永続化（**未決**）: 保存先（SQLite の表か、既存の起動時の「中断」処理と同じ場所か）、書き込みのタイミング（`acquire` と状態変化のたびに同期で書かないと、保存前の異常終了で記憶が消える）、起動時に `restore` を 1 回呼ぶ位置（8.4。**`recover` の経路と同時かその後**）。保存できない場合の扱い（fail closed なら生成を拒否）も未決。`recover` と `restored_stuck` は輪とは別に DB の追記専用の表へ記録する（8.4）。
7. 復旧の操作を誰に許すか（**未決**）: 認証が無い（`OWNER` は固定の文字列。7 章の認可の注記と同じ）ので、`recover` を API として出すなら、本人だけが実行できる経路（サーバーのローカルな操作など）にするか、画面から出すか。`confirmedBy` は自己申告の文字列で、認証ではない。`basis` を必須にして履歴に残す。
8. 画面の表示（**未決**。DESIGN.md に従う）: `stopping`「停止を確認中」・`stuck`「ローカル生成を停止しています。ランナーの状態を確認してください」。有料の方式に誘導しない（有料へ自動で切り替えない）。
9. 試験: 結線のとき、2 章・`p7b-local-sim.test.js` の現状固定の試験（同時に 2 つ動く）を `maxActive === 1`・429 の形に書き換える。足すべき試験: ① 件を渡す前の失敗（予算超過・見積もり使用済み・DB 書き込みの失敗）のあと `not_started` で次が成功する。`generate` の同期の例外は Promise の経路で扱われ、終了の知らせのあとに次が通る（running が残らない・stuck にならない）、② `early-settle` のランナーで、時間切れのあと `release` だけでは次が 429、終了の確認のあとに通る、③ 確認が来なければ stuck。モジュールの試験（`test/gen-occupancy.test.js`）で先に固定してあるのは、`hang`・`crash`・`oom`・`corrupt`・`too-many-faces`・`extreme-size` の決着のあとに free になり次が通ること、件を渡す前の失敗 → `confirmStopped(not_started)` → 次が通ること、`early-settle` の再入防止（いずれも模擬）。
10. 取消（7 章）との関係: 取消は `markTimedOut(..., { reason: 'cancel' })` と同じ経路にできる。取消した利用者への応答は先に返しても、占有は終了の確認まで保つ。

### 8.7 プールへの差分の提案（`server/tasks/pool.js` は実装セッションの所有。**この枝では変更していない**）

いまのプールには、件ごとに「その件を実行した子がどうなったか」を知らせる手段が無い。決着（Promise）だけでは次の 3 つを区別できず、占有を正しく解放できない（内部レビューで実測: 区別しないと、通常の失敗で stuck に詰まるか、詰まりを避ける直し方で終了前に解放される）。

| プールの中で起きること（main の `pool.js`） | 子 | 占有の側で要る証拠 |
|---|---|---|
| 割り当ての前の拒否（busy・closed・unlimited・badInput） | 渡っていない | `not_started` |
| `finish`（成功・task_failed。子は使い回す） | 生きていて次の件に使う | `resource_released`（件の間に資源を持ち越さないランナーだけ） |
| `discard`（異常終了・RSS 超過・時間切れ。拒否 → kill） | 終了は後から | `exit`（その件を送った子の `close`） |

- **案 A（推奨）: 件ごとに 1 回だけ「子の行き先」を知らせる**。`run(task, { onDispatch, onDisposition })`。
  - `onDispatch()`: 件を子へ送る直前。呼び出し側は `markStarted` を呼ぶ。
  - `onDisposition({ kind })`: `not_started`（子へ渡る前に拒否した）／`retained`（決着して子を使い回す）／`exited`（その件を送った子が `close` した）。呼び出し側は `confirmStopped` の `not_started`／`resource_released`／`exit` に写す。
  - `discard` では、kill の前に `worker.once('close', …)` を登録する。拒否 → kill の順は変えなくてよい（占有の側が、決着を終了の証拠にしないため）。
  - **`exited` は、割り当ての時点の子ではなく、その件を実際に送った子（dispatch の時点の子）の `close` で出す**。`replace` は割り当て済みで未送信の件を残したまま古い子を kill して取り替えるので、古い子の `close` をその件の知らせにすると、実行中に次が通る。
  - 失敗の種類（エラーのコード）から子の扱いを推測しない。task_failed は、メモリの検査で捨てられる場合も使い回す場合も同じコードで返る。
  - `retained` を `resource_released` に写してよいのは、件の間に資源（GPU メモリなど）を持ち越さないランナーだけ。持ち越すランナーは 1 件ごとに子を終了させる設定にして `exited` を待つ。
  - `kill` が失敗した・`close` が来ない場合は何も呼ばれない → 占有は `stopConfirmMs` で stuck になる（fail closed）。
- **案 B**: `discard` を「kill → `close` を待つ → 拒否」の順に変える。決着が終了より後になるので `settlesAfterExit: true` を宣言できるが、`close` が来ないと件が決着しなくなり、既存のタスク（形の検査など）の時間切れの応答が遅れる。既存の利用者に影響するので勧めない。
- **契約の固定（この枝の試験。偽のプール）**: `test/gen-occupancy.test.js` の「件ごとの知らせ（偽のプール）」が、案 A の形を 9 通りで通す: 捨てた子（拒否 → close）／時間切れ → 拒否 → close／close が先／close が来ない（stuck）／使い回しの成功／使い回しの失敗（詰まらない）／渡る前の拒否（詰まらない）／未送信での取り替え（解放されない）／送った後の `not_started` の申告（拒否）。どれも同時に動くのは 1 つ。実装セッションが pool.js に案 A を入れたら、偽のプールを実物に差し替えて同じ 9 通りを通すのが結線の受入条件。
- 実物で足す試験: ① 異常終了・RSS 超過・起動の時間切れ・件の時間切れのそれぞれで、知らせが件ごとに 1 回だけ出る、② `close` が来ない子（kill に失敗する偽の子）では出ない、③ 子孫プロセスが残る場合の扱い（未決: プロセスグループごと kill するか。8.6）。
- lease は占有の記録を作り直すと 1 から振り直す。同じプロセスの中で作り直して古い参照から呼ぶ使い方はしない（結線では起動時に 1 回だけ作る）。

### 8.6 未検証

実ランナー・実 GPU・実プロセスの kill・孫プロセスの回収・実際の再起動・永続化・並行する HTTP 要求の下での挙動（このモジュールは同期で、単一プロセスの Node の中だけを想定。複数プロセスの排他は対象外）・独立安全性レビュー（PM の判断の「独立安全性レビュー」は未実施）。
