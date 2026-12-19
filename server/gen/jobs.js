// 自由造形の生成ジョブ。プロバイダーを 1 回呼び、返ってきたメッシュを不信入力として検証して、アセットとして保存する。
//
// 費用に関する規則（有料の方式）:
//   - 開始には、その 1 回に対する承認が要る。承認は、サーバーが発行した見積もり（quote。期限つき・一回限り）の ID と、方式の名前・上限額。
//     承認が無ければ始めない。見積もりが指示・参考画像・方式・上限額・承認した主体のどれかと違う・期限切れ・使用済み・存在しないなら、何も書かずに断る。
//     自動での切り替えも再試行もしない。
//   - 見積もりの使用済みの印（gen_jobs.quote_id の UNIQUE）・予約・ジョブの行は同じトランザクションで書く（どれか 1 つだけが残ることはない）。
//   - 呼ぶ前に、最大の費用を予約として書き込む（全体の月間予算と、方式ごとの上限を同じトランザクションで確かめる）。
//   - 同じ冪等キーの依頼は、最初のジョブを返すだけで、もう一度は呼ばない（通信の再送や二重タップで二重に課金されない）。
//   - 失敗しても費用が発生し得る。プロバイダーが「課金なし」と明示したとき以外は、最大の費用を使ったものとして記録する。
//   - 時間切れは、相手側で処理が続いている可能性があるので、最大の費用で記録する。
//   - 途中でプロセスが止まったジョブは、起動時に「中断」として閉じる（予約は最大の費用のまま残る）。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';
import { classifyIntent } from '../../shared/gen/intent.js';
import { describeProvider } from '../../shared/gen/providers.js';
import { paidBlocker, providerFits, routeGeneration, validApproval } from '../../shared/gen/router.js';
import { ASSET_FORMAT, ASSET_VERSION, hasSizing, mergeSelfIntersection, summarizeSelfIntersection, validateAsset, validateOperations } from '../../shared/mesh/asset.js';
import { MESH_LIMITS } from '../../shared/mesh/formats.js';
import { packMesh, unpackMesh } from '../../shared/mesh/pack.js';
import { exportRefusal, ingestMesh } from '../../shared/mesh/pipeline.js';
import { Budget, settleFailure } from '../budget.js';
import { isSimulatedProvider } from './mock.js';
import { runTask } from './tasks.js';
import { assetToken } from './token.js';
import { appendMeshVersion, assertNoOtherMeshWork, assertRestateCandidate, listMeshWorks, meshSnapshot, meshVersionView, meshWorkView, readMeshWork, readMeshWorkVersion } from './mesh-works.js';
import { COLORS, NAME_MAX, PROMPT_MAX } from '../../shared/spec.js';

const KEY = /^[A-Za-z0-9_-]{8,64}$/;
/** 見積もりの ID（推測できない値: 暗号学的な乱数 32 バイトの base64url）。形式が違えば、DB を引かずに拒否する。 */
export const QUOTE_ID = /^qt_[A-Za-z0-9_-]{43}$/;
/** 承認した主体（個人用で認証が無いので、固定の 'owner'。認証を足すときは、その識別子を渡す）。 */
export const APPROVER = /^[a-z][a-z0-9_-]{0,31}$/;
/** 期限内で、まだ使っていない見積もりを持てる数（発行を繰り返しても表が溜まらない）。 */
export const MAX_OPEN_QUOTES = 50;
const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
/**
 * 模擬の帳簿で数える方式: 出自で決める（server/gen/mock.js の asSimulatedProvider を通した方式の入れ物だけ）。宣言の旗は、印の上の念のための確認。
 * 旗の自己申告だけの方式（外から足したもの）は、何を宣言していても実の帳簿へ回る（起動時に拒否しないのは、実の帳簿が安全側の行き先だから）。
 */
const isSimulated = (provider) => {
  const d = provider?.descriptor;
  return isSimulatedProvider(provider) && d?.mock === true && d.paid === true && d.sendsDataOut === false;
};
/** 予約の側の停止の名前を、画面が扱う 1 つの語彙（over_budget / over_provider_cap / daily_limit / cost_unknown）にそろえる。 */
const STOP_NAMES = Object.freeze({ budget_exceeded: 'over_budget', provider_cap_exceeded: 'over_provider_cap' });
/**
 * 組み立て結果（操作を適用したメッシュ・手順・検査結果）を持っておく件数。表示（GET）と書き出しのたびに
 * 全操作を適用し直さないため。キーは（元のメッシュの sha256, 操作一覧の JSON）で、同じキーなら結果は同じ（決定論的）。
 * メモリの上限: 1 件は面の数に比例し、上限の 40 万面で実測 約 47MB（JS の配列のメッシュ。検査結果は 1KB ほど）。
 * 2 件で 約 100MB。元のメッシュの読み取り結果（meshes、3 件まで）とは別に持つ。
 */
export const BUILD_CACHE_ENTRIES = 2;
/**
 * 自己交差の検査の結果（report.selfIntersection の形。pairs は最大 100 組で 1 件 数 KB）を持っておく件数。キーは検査した形そのもの
 * （詰めたメッシュの座標と面の番号の SHA-256。meshDigest）。形が 1 ビットでも変われば別のキーになり、検査し直す。
 * 組み立て結果（2 件）より多く持ち、操作を行き来しても重い検査をやり直さない。検査を行えなかった（タスクの失敗）結果は持たない。
 */
export const SELF_INTERSECT_CACHE_ENTRIES = 32;
/** 検査器が返す状態。これ以外（子の結果の形の誤り）は invalid として合流させるが、持っておかない。 */
const SELF_INTERSECT_STATUSES = new Set(['clear', 'found', 'limited', 'invalid']);

/**
 * 形の指紋（自己交差の検査の結果を持っておくキー）。詰めたメッシュ（Float64Array の座標・Uint32Array の面の番号）を
 * ビット単位で SHA-256 にかける（-0 と 0 も別の形として扱う。違えば検査し直すだけで、安全側）。
 */
export function meshDigest({ v, f }) {
  const hash = createHash('sha256');
  hash.update(`${v.length},${f.length}\n`);
  hash.update(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  hash.update(new Uint8Array(f.buffer, f.byteOffset, f.byteLength));
  return hash.digest('hex');
}
/**
 * 取り込みを 1 回だけやり直してよい失敗: 処理が始まる前に断られたと分かる混雑（task_busy）だけ。待ちは短い固定値。
 * task_crashed（子の異常終了）は、子へ送った後にも起きうる（処理の開始前か後かを区別できない）ので、再試行しない。
 */
const INGEST_RETRY_CODE = 'task_busy';
const INGEST_RETRY_WAIT_MS = 200;
/**
 * 失敗の記憶（組み立てに失敗したキー → エラー、自己交差の検査を行えなかった形の指紋 → 理由のコード）の件数。
 * 自動の読み取り（画面の同期・preview）が、失敗した重い処理をやり直さずに同じ失敗を返すためだけに使う（結果としては使わない）。
 * 1 件は数 KB 以下。プロセスの再起動で消え、件数を超えると古いものから消える（消えた後の自動の読み取りは、1 回だけ処理しうる。
 * docs/architecture.md の未検証・制約）。
 */
export const FAILURE_MEMORY_ENTRIES = 256;

/**
 * 別の接続・プロセスが書き込みトランザクションを持っていて BEGIN IMMEDIATE が取れなかった（database is locked）ときだけ、再試行できる 503 にする。
 * 書き込みの前に失敗するので、予約・見積もりは何も変わらない（見積もりは未使用のまま）。busy_timeout は足さない（待たずに断る）。
 */
function busyDb(error) {
  if (error instanceof AppError || !/database is (locked|busy)/i.test(String(error?.message))) return error;
  return new AppError(503, 'busy_db', 'データベースが別の処理で使われています。少し待ってから、同じ見積もりでもう一度お試しください（見積もりは使われていません）。');
}

export class GenJobs {
  /**
   * @param {object} deps
   * @param {import('node:sqlite').DatabaseSync} deps.db
   * @param {import('../budget.js').Budget} deps.budget
   * @param {{timeoutMs: number, providerCapUsd: number}} deps.gen config.gen
   * @param {{name: string, build: number[]}} deps.printer
   * @param {Array<{descriptor: object, generate?: Function}>} deps.providers
   * @param {{run: Function}} deps.tasks タスクのプール（server/tasks/pool.js。必須）。取り込み・組み立て・自己交差の検査・書き出しは
   *   すべて子プロセスで行う。同じプロセスで実行する経路は無い（2026-12-12 の決定で削除）。試験は同じ形の代役（test/helpers.js の
   *   inlineTasks）を注入する。プールが無い・run を持たないときは構築しない（TypeError。fail closed）。
   *   プールが使えないとき（task_unlimited など）は、エラーか書き出せないレポートを返す（同じプロセスへ切り替える先が無い）。
   */
  constructor({ db, budget, simBudget = null, gen, printer, providers, tasks, now = () => new Date() }) {
    if (tasks === null || typeof tasks !== 'object' || typeof tasks.run !== 'function') {
      throw new TypeError('GenJobs にはタスクのプール（run を持つもの）が必要です。重い形状処理を同じプロセスで実行する経路はありません。');
    }
    if (!Number.isInteger(gen?.quoteTtlSec) || gen.quoteTtlSec < 30 || gen.quoteTtlSec > 3600) throw new TypeError('gen.quoteTtlSec（見積もりの有効秒数。30〜3600 の整数）が必要です。');
    // 帳簿の配線を構築時に照合する（取り違えは fail closed）。帳簿は Budget の実体だけ（同じ形を持つだけの別物は受け付けない）: 実の帳簿は usage、模擬の帳簿は sim_usage で、別の実体。どちらもこのジョブと同じ DB に書く。
    if (!(budget instanceof Budget) || budget.simulated !== false || !budget.usesDb(db)) {
      throw new TypeError('GenJobs の budget は、同じ DB の実際の AI 予算の帳簿（usage）でなければなりません。');
    }
    if (simBudget !== null && (!(simBudget instanceof Budget) || simBudget.simulated !== true || !simBudget.usesDb(db))) {
      throw new TypeError('GenJobs の simBudget は、同じ DB の模擬の帳簿（sim_usage）でなければなりません。');
    }
    Object.assign(this, { db, budget, simBudget, gen, printer, providers, tasks, now });
    this.pending = new Map(); // 実行中の組み立て・書き出し（キー → Promise）。同じキーは同時に 1 回だけ実行する
    this.recheckWanted = new Set(); // 実行中の組み立てに、やり直しを求める要求（recheck）が合流した組み立てのキー
    this.serial = new Map(); // 資産ごとの操作の置き換えの直列化（id → 最後の Promise）
    this.running = false;
    this.builds = new Map(); // 組み立て結果（キー → {mesh, steps, report, base, digest}）。直近の BUILD_CACHE_ENTRIES 件だけ持つ
    this.intersections = new Map(); // 自己交差の検査の結果（形の指紋 → 要約）。直近の SELF_INTERSECT_CACHE_ENTRIES 件だけ持つ
    // 自己交差の検査を行えなかった形（形の指紋 → 理由のコード）。結果としては使わない（書き出しを止める理由を、やり直さない要求で同じに返すためだけ）。
    this.uncheckedShapes = new Map();
    // 組み立てに失敗したキー（組み立てのキー → エラー）。自動の読み取りは、これをそのまま返し、組み立てをやり直さない。
    this.failedBuilds = new Map();
    // 前回の起動中に終わらなかったジョブを閉じる。予約した費用は最大のまま残す（過小に計上しない）。
    this.db.prepare("UPDATE gen_jobs SET status = 'failed', error_code = 'interrupted', error_message = ?, finished_at = ? WHERE status = 'running'")
      .run('サーバーが止まったため、生成は完了しませんでした。有料の方式では、費用が発生している可能性があります。', this.now().toISOString());
    this.db.prepare('DELETE FROM gen_quotes WHERE expires_at <= ?').run(this.now().toISOString()); // 期限切れの見積もりを掃除する
  }

  descriptors() {
    return this.providers.map((provider) => provider.descriptor);
  }

  /**
   * 有料の方式が使う帳簿。出自で決める: 登録口（asSimulatedProvider）を通した模擬の有料方式の入れ物は模擬の帳簿、それ以外は実際の予算。
   * 宣言の旗（mock など）の自己申告だけでは模擬の帳簿に入らない（印の上で、旗がそろっていることも確かめる）。
   * 模擬の帳簿が渡されていないのに模擬の有料方式を使おうとしたら、実際の予算へ回さずに止める（fail closed）。
   * @param {{descriptor: object, generate?: Function}} provider 方式の入れ物（記述子だけでは出自が分からない）
   */
  ledger(provider) {
    if (!isSimulated(provider)) return this.budget;
    if (!this.simBudget) throw new AppError(500, 'ledger_invalid', '模擬の帳簿が設定されていないため、模擬の有料方式は使えません。');
    return this.simBudget;
  }

  /** ルーターに渡す予算の残り（全体と、有料の方式ごと）。模擬の有料方式があるときだけ、模擬の帳簿の残りを別の項目で足す。 */
  budgetView() {
    const status = this.budget.status();
    const providerRemainingUsd = {};
    let simulated = null;
    let hasSimulated = false;
    for (const provider of this.providers) {
      const { descriptor } = provider;
      if (!descriptor.paid) continue;
      const ledger = this.ledger(provider);
      if (ledger === this.budget) {
        providerRemainingUsd[descriptor.id] = Math.max(0, this.gen.providerCapUsd - ledger.providerSpentUsd(descriptor.id));
        continue;
      }
      // 模擬の帳簿が読めない（壊れた行・不正な上限）ときは、例外にせず残りを null にする（paidBlocker が over_budget で止める）。
      // 例外のままだと、無料の方式（providers・plan・mock-creative のジョブ）まで 500 になる。予約の側（reserve）は今までどおり例外で止まる。
      hasSimulated = true;
      try {
        simulated = ledger.status();
        providerRemainingUsd[descriptor.id] = Math.max(0, this.gen.providerCapUsd - ledger.providerSpentUsd(descriptor.id));
      } catch {
        simulated = null;
        providerRemainingUsd[descriptor.id] = 0;
      }
    }
    // 停止の印（実費の超過で立つ。残りの額とは別に出す。有料の予約・見積もりの拒否は、予約の側 = Budget.check が行う）。
    const view = { remainingUsd: status.remainingUsd, providerRemainingUsd };
    if (this.budget.halted()) view.halted = true; // 停止していないときは項目を出さない（従来の形のまま）
    if (hasSimulated) Object.assign(view, { simulatedRemainingUsd: simulated?.remainingUsd ?? null, simulatedRequestsToday: simulated?.requestsToday ?? null, simulatedDailyLimit: simulated?.dailyRequestLimit ?? null });
    if (hasSimulated && this.simBudget.halted()) view.simulatedHalted = true;
    return view;
  }

  /** どの方式で作るかの提案。費用は発生せず、外部へも何も送らない。 */
  plan({ prompt, hasImage, preference, approval }) {
    const intent = classifyIntent(prompt, { hasImage });
    const route = routeGeneration({ intent, hasImage, providers: this.descriptors(), budget: this.budgetView(), approval, preference });
    return { intent, route, providers: this.descriptors().map(describeProvider), intentBy: 'mock-rules' };
  }

  /**
   * ジョブの行に記録された帳簿の種類が、いま書こうとしている帳簿（expected: 'usage' | 'sim_usage' | 無料なら null）と一致することを確かめる（fail closed）。
   * 違う・行が無い・読めない値なら、帳簿に何も書かずに止める（LedgerMismatch。呼び出し側が未精算の印を立ててジョブを閉じる）。読み取り自体の失敗はそのまま投げる（同じ扱い）。
   * 捕まえるのは「別の書き手が DB の行を書き換えた」場合。実行中の登録の変更は、比べる値が同じ実体から来るので検出しない。
   * 有料のジョブでは、Budget.settle の within としてこの検査が精算と同じ BEGIN IMMEDIATE の中で動く（照合と精算の間の書き換えは入らない）。無料のジョブは精算が単独の INSERT で取引を持たないので、照合は書く直前の別の読み取り（その間の書き換えは防がない）。
   */
  #assertJobLedger(id, expected) {
    const row = this.db.prepare('SELECT ledger FROM gen_jobs WHERE id = ?').get(id);
    if (!row || row.ledger !== expected) {
      throw new LedgerMismatch(500, 'ledger_invalid', 'ジョブの記録と帳簿が一致しないため、帳簿には書かずに止めました。');
    }
  }

  #job(row) {
    if (!row) return null;
    const descriptor = this.descriptors().find((d) => d.id === row.provider);
    return {
      id: row.id,
      status: row.status,
      provider: row.provider,
      tier: row.tier,
      model: row.model,
      mock: descriptor?.mock === true,
      paid: row.estimated_usd > 0,
      estimatedUsd: row.estimated_usd,
      costUsd: row.cost_usd,
      costEstimated: row.cost_estimated === 1,
      // 費用を載せた帳簿（記録の列から。旗・登録からは計算しない）。見積もりの応答の ledger.kind と同じ語彙: 'real'（usage）| 'simulated'（sim_usage）| null。
      // null = 予約・精算をしない（無料のジョブ）または不明（列が無かった時代の有料の行）。実の請求とは扱わない。DB の列の値（usage / sim_usage）は変えない。
      ledger: row.ledger === 'usage' ? 'real' : row.ledger === 'sim_usage' ? 'simulated' : null,
      assetId: row.asset_id,
      note: row.note,
      error: row.error_code ? { code: row.error_code, message: row.error_message } : null,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    };
  }

  /** 予約の側（Budget）の停止を、画面が扱う名前にそろえて返す（模擬の帳簿の文は、実際の AI 予算の文にしない）。AppError 以外はそのまま。 */
  #stop(error, provider) {
    if (!(error instanceof AppError)) return error;
    const code = STOP_NAMES[error.code] ?? error.code;
    const simulated = isSimulated(provider);
    if (code === 'over_budget' && simulated) return new AppError(error.status, code, '模擬の予算の上限に達するため、実行しませんでした。');
    if (code === 'daily_limit' && simulated) return new AppError(error.status, code, '本日の模擬の呼び出し上限に達しました。');
    return code === error.code ? error : new AppError(error.status, code, error.message);
  }

  /**
   * 有料の方式の見積もりを発行する（書くのは見積もりの行だけ。費用は発生せず、外部へも何も送らない）。
   * 「寸法が要る依頼には有料の方式を使わない」規則もここで効かせる（ルーターを通し、offers に入っていて止まっていない方式だけ）。
   * 日次の回数・月の予算も、書き込まない check で先に確かめる。承認（start）は、ここで結び付けた内容と一致するときだけ通る。
   * @param {{prompt: string, imageSha256?: string|null, providerId: string, approver: string}} input
   */
  quote({ prompt, imageSha256 = null, providerId, approver }) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > PROMPT_MAX) throw new AppError(400, 'invalid_request', `指示は 1〜${PROMPT_MAX} 文字で入力してください。`);
    if (imageSha256 !== null && !(typeof imageSha256 === 'string' && /^[0-9a-f]{64}$/.test(imageSha256))) throw new AppError(400, 'invalid_request', 'imageSha256 は null か 64 桁の 16 進（小文字）です。');
    if (typeof approver !== 'string' || !APPROVER.test(approver)) throw new AppError(400, 'invalid_request', '承認した主体が不正です。');
    const text = prompt.trim();
    const hasImage = imageSha256 !== null;
    const provider = this.providers.find((entry) => entry.descriptor.id === providerId);
    if (!provider) throw new AppError(404, 'unknown_provider', '指定の生成方式が見つかりません。');
    const { descriptor } = provider;
    if (!descriptor.paid || descriptor.output !== 'mesh' || !provider.generate) throw new AppError(409, 'not_paid', 'この方式は費用がかからないため、見積もりは要りません。');

    const route = routeGeneration({ intent: classifyIntent(text, { hasImage }), hasImage, providers: this.descriptors(), budget: this.budgetView() });
    const offer = route.offers.find((entry) => entry.providerId === descriptor.id);
    if (!offer) throw new AppError(403, 'not_needed', '寸法や機能で決まる依頼のため、費用のかからない精密設計で作ります（有料の方式の見積もりは出しません）。');
    if (offer.blocked) {
      const unusable = offer.blocked.code === 'unavailable' || offer.blocked.code === 'input_not_supported';
      throw new AppError(unusable ? 409 : 402, unusable ? 'provider_unavailable' : offer.blocked.code, offer.blocked.message);
    }
    const cost = descriptor.costUsd;
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) throw new AppError(402, 'cost_unknown', '1 回あたりの費用が設定されていないため、使えません。');
    const ledger = this.ledger(provider);
    try { ledger.check(cost); } catch (error) { throw this.#stop(error, provider); } // 日次の回数・月の予算（書き込まない）

    const now = this.now();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + this.gen.quoteTtlSec * 1000).toISOString();
    const id = `qt_${randomBytes(32).toString('base64url')}`;
    try { this.db.exec('BEGIN IMMEDIATE'); } catch (error) { throw busyDb(error); }
    try {
      this.db.prepare('DELETE FROM gen_quotes WHERE expires_at <= ?').run(createdAt);
      const open = this.db.prepare('SELECT COUNT(*) AS n FROM gen_quotes q WHERE NOT EXISTS (SELECT 1 FROM gen_jobs j WHERE j.quote_id = q.id)').get().n;
      if (open >= MAX_OPEN_QUOTES) throw new AppError(429, 'too_many_quotes', '使っていない見積もりが多すぎます。しばらくしてからやり直してください。');
      // 置き換え: 同じ主体の、ジョブが無く・取り消されておらず・まだ置き換えられていない見積もりを、新しい見積もりの発行と同じトランザクションで置き換える（使用済みは対象外）。
      this.db.prepare('UPDATE gen_quotes SET superseded_at = ?, superseded_by = ? WHERE approver = ? AND voided_at IS NULL AND superseded_at IS NULL AND NOT EXISTS (SELECT 1 FROM gen_jobs j WHERE j.quote_id = gen_quotes.id)').run(createdAt, id, approver);
      this.db.prepare('INSERT INTO gen_quotes (id, provider, approver, prompt_sha256, image_sha256, estimated_usd, max_usd, simulated, sends_data_out, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, descriptor.id, approver, sha256Hex(text), imageSha256, cost, cost, isSimulated(provider) ? 1 : 0, descriptor.sendsDataOut ? 1 : 0, createdAt, expiresAt);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    const status = ledger.status();
    return {
      id,
      providerId: descriptor.id,
      label: descriptor.label,
      estimatedUsd: cost,
      maxUsd: cost,
      simulated: isSimulated(provider),
      sendsDataOut: descriptor.sendsDataOut,
      expiresAt,
      ledger: {
        kind: isSimulated(provider) ? 'simulated' : 'real',
        monthRemainingUsd: status.remainingUsd,
        providerRemainingUsd: Math.max(0, this.gen.providerCapUsd - ledger.providerSpentUsd(descriptor.id)),
        requestsToday: status.requestsToday,
        dailyLimit: status.dailyRequestLimit,
      },
    };
  }

  /**
   * 承認（approval.quoteId）が指す見積もりが、この依頼にそのまま使えるかを確かめる（読むだけ）。使えなければ何も書かずに AppError。
   * 順序: 存在しない → 期限切れ → 使用済み → 取り消し済み（quote_voided）→ 置き換え済み（quote_superseded）→ 内容の食い違い（方式・指示・参考画像・上限額・承認した主体・模擬か実か）。
   * 主体の確認は最後なので、他人の見積もりでも期限切れ・使用済み・取り消し済み・置き換え済みの別は返る（認証を入れる前に直す: docs/architecture.md）。
   * 開始前の確認と、予約のトランザクションの中（within）の両方で呼ぶ（後者が確定の判定。同時に来たもう 1 つの承認に負けたら使用済みになる）。
   */
  #checkQuote(approval, { provider, descriptor, text, imageSha256, approver }) {
    if (typeof approval?.quoteId !== 'string' || !QUOTE_ID.test(approval.quoteId)) throw new AppError(403, 'quote_invalid', '見積もりが見つかりません。費用を確かめ直してください。');
    const row = this.db.prepare('SELECT * FROM gen_quotes WHERE id = ?').get(approval.quoteId);
    if (!row) throw new AppError(403, 'quote_invalid', '見積もりが見つかりません。費用を確かめ直してください。');
    if (!(Date.parse(row.expires_at) > this.now().getTime())) throw new AppError(403, 'quote_expired', '見積もりの有効期限が切れました。費用を確かめ直してください。');
    if (this.db.prepare('SELECT 1 FROM gen_jobs WHERE quote_id = ?').get(row.id)) throw new AppError(409, 'quote_used', 'この見積もりは使用済みです。見積もりは 1 回だけ使えます。費用を確かめ直してください。');
    if (row.voided_at !== null && row.voided_at !== undefined) throw new AppError(409, 'quote_voided', 'この見積もりは取り消されています。費用を確かめ直してください。');
    if (row.superseded_at !== null && row.superseded_at !== undefined) throw new AppError(409, 'quote_superseded', 'この見積もりは、あとから出した別の見積もりに置き換えられました。費用を確かめ直してください。');
    const sound = Number.isFinite(row.estimated_usd) && row.estimated_usd > 0 && Number.isFinite(row.max_usd) && row.max_usd >= row.estimated_usd;
    if (!sound || row.provider !== descriptor.id || row.approver !== approver || row.prompt_sha256 !== sha256Hex(text) || (row.image_sha256 ?? null) !== imageSha256
      || row.max_usd !== approval.maxUsd || (row.simulated === 1) !== isSimulated(provider) || (row.sends_data_out === 1) !== (descriptor.sendsDataOut === true)) {
      throw new AppError(403, 'quote_mismatch', '見積もりの内容と、実行しようとした依頼が一致しません。費用を確かめ直してください。');
    }
    return row;
  }

  get(id) {
    return this.#job(this.db.prepare('SELECT * FROM gen_jobs WHERE id = ?').get(id));
  }

  /**
   * 承認つきの実行の照合（読むだけ）。冪等キーと見積もり ID の両方が一致するジョブだけを返す。無ければ null（その承認での実行は、いまは記録されていない）。
   * 書き込み・組み立て・検査・タスクは行わない。だから、POST /jobs の成立後に応答を作る処理（再検査・budgetView）が失敗したあとでも、
   * 記録されたジョブ（費用を含む）をそのまま返せる。見積もりの行は期限切れで消えるので引かない（gen_jobs.quote_id だけで照合する）。
   * approver: 照合する主体。ジョブの行は主体を持たない（個人用で固定の 'owner'）ので、ここでは形式だけを確かめる。
   * 認証を入れるときは、ジョブに主体を記録して、ここで比べる（docs/architecture.md）。
   * @returns {object|null} get(id) と同じ形のジョブ
   */
  findApproved({ idempotencyKey, quoteId, approver }) {
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey) || typeof quoteId !== 'string' || !QUOTE_ID.test(quoteId)) {
      throw new AppError(400, 'invalid_request', '照合には idempotencyKey（8〜64 文字の英数字・ハイフン・下線）と quoteId（見積もりの ID）が必要です。');
    }
    if (typeof approver !== 'string' || !APPROVER.test(approver)) throw new AppError(400, 'invalid_request', '承認した主体が不正です。');
    return this.#job(this.db.prepare('SELECT * FROM gen_jobs WHERE idempotency_key = ? AND quote_id = ?').get(idempotencyKey, quoteId));
  }

  /**
   * 見積もりの取り消し（void）。利用者の明示的な書き込み（POST /api/gen/quotes/void）だけが呼ぶ。読むだけの照合（findApproved）は状態を変えない。
   * 冪等キー・見積もり ID・主体の 3 つが、記録されたものと一致するときだけ、BEGIN IMMEDIATE の中で、ジョブの有無の確認と取り消しの印の書き込みを行う
   * （start の予約も同じ BEGIN IMMEDIATE の中で見積もりを再確認するので、取り消しと開始はどちらか一方だけが成立する）。
   * 取り消しは費用の予約・帳簿（usage / sim_usage）に触れない（予約はジョブの行と同じトランザクションでしか書かれないので、ジョブが無ければ予約も無い）。
   *   - すでにジョブがある（同じ冪等キー・同じ見積もり）: 取り消さず、409 job_exists でそのジョブを extra.job に付けて返す（取り消しで隠さない）。
   *   - 冪等キーと見積もりの組が合わないジョブがある（別のキーで使われた見積もり・別の見積もりで使われたキー）: 何も書かず 409 idempotency_conflict。
   *   - 見積もりの行が無い（期限切れで消えた・存在しない）: 何も書かず 404 quote_invalid。「未実行」とは断定しない。
   *   - 主体が違う: 何も書かず 403 quote_mismatch。
   *   - すでに同じキーで取り消し済み: 何も書かず replayed: true（冪等）。別のキーでは 409 idempotency_conflict。
   * 期限切れ（時計の上）でも、行が残っていれば取り消せる（時計の巻き戻しで再び有効に見えても使えないようにするため）。
   * @returns {{voided: true, replayed: boolean}}
   */
  voidQuote({ idempotencyKey, quoteId, approver }) {
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey) || typeof quoteId !== 'string' || !QUOTE_ID.test(quoteId)) {
      throw new AppError(400, 'invalid_request', '取り消しには idempotencyKey（8〜64 文字の英数字・ハイフン・下線）と quoteId（見積もりの ID）が必要です。');
    }
    if (typeof approver !== 'string' || !APPROVER.test(approver)) throw new AppError(400, 'invalid_request', '承認した主体が不正です。');
    const conflict = () => new AppError(409, 'idempotency_conflict', '冪等キーと見積もりの組み合わせが、記録と一致しません。何も変更していません。');
    try { this.db.exec('BEGIN IMMEDIATE'); } catch (error) { throw busyDb(error); }
    try {
      const quote = this.db.prepare('SELECT * FROM gen_quotes WHERE id = ?').get(quoteId);
      if (quote && quote.approver !== approver) throw new AppError(403, 'quote_mismatch', '見積もりを承認した主体と一致しません。何も変更していません。');
      const job = this.db.prepare('SELECT * FROM gen_jobs WHERE idempotency_key = ? AND quote_id = ?').get(idempotencyKey, quoteId);
      if (job) throw new AppError(409, 'job_exists', 'この見積もりではすでに実行が記録されているため、取り消せません。記録されている実行を示します。', { job: this.#job(job) });
      if (this.db.prepare('SELECT 1 FROM gen_jobs WHERE idempotency_key = ? OR quote_id = ?').get(idempotencyKey, quoteId)) throw conflict();
      if (!quote) throw new AppError(404, 'quote_invalid', '見積もりが見つかりません。実行されたかどうかは、この応答からは分かりません。');
      let replayed = false;
      if (quote.voided_at !== null) {
        if (quote.voided_key !== idempotencyKey) throw conflict();
        replayed = true;
      } else {
        const { changes } = this.db.prepare('UPDATE gen_quotes SET voided_at = ?, voided_key = ? WHERE id = ? AND voided_at IS NULL').run(this.now().toISOString(), idempotencyKey, quoteId);
        if (changes !== 1) throw new AppError(500, 'internal', '取り消しを記録できませんでした。何も変更していません。');
      }
      this.db.exec('COMMIT');
      return { voided: true, replayed };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 開始できていなければ何もしない */ }
      throw error;
    }
  }

  /**
   * ジョブを始めて、終わるまで待つ。
   * @param {{prompt: string, image: object|null, providerId: string, approval: {quoteId: string, providerId: string, maxUsd: number}|null, idempotencyKey: string, approver?: string|null}} input
   *   approver: 承認した主体（見積もりを発行した主体と同じでなければ使えない。省くと、有料の方式は始まらない）
   * @returns {Promise<{job: object, replayed: boolean}>}
   */
  async start({ prompt, image, providerId, approval, idempotencyKey, approver = null }) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > PROMPT_MAX) throw new AppError(400, 'invalid_request', `指示は 1〜${PROMPT_MAX} 文字で入力してください。`);
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey)) throw new AppError(400, 'invalid_request', 'idempotencyKey は 8〜64 文字の英数字・ハイフン・下線です。');
    const text = prompt.trim();
    const hasImage = image !== null;
    // 依頼の識別情報に入れる参考画像の内容のハッシュ（画像なしは null）。画像そのものは保存しない。
    const imageSha256 = hasImage ? createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex') : null;

    // 同じキーの依頼は、最初のジョブをそのまま返す（プロバイダーをもう一度は呼ばない）。
    const existing = this.db.prepare('SELECT * FROM gen_jobs WHERE idempotency_key = ?').get(idempotencyKey);
    if (existing) {
      // 画像は有無と内容のハッシュの両方を比べる。ハッシュ列が無かった時代の行（NULL）は、画像ありでも内容を比べられないので、有無だけで判定する。
      const sameImage = (existing.has_image === 1) === hasImage && (existing.image_sha256 === null || existing.image_sha256 === imageSha256);
      if (existing.provider !== providerId || existing.prompt !== text || !sameImage) throw new AppError(409, 'idempotency_conflict', '同じ冪等キーが、別の内容の依頼で使われています。');
      // 有料のジョブは、承認を付けた再送なら同じ見積もりであること（別の見積もりで同じキーを使うのは誤り。承認なしの再送は、そのまま返す）。
      if (existing.quote_id !== null && approval && approval.quoteId !== existing.quote_id) throw new AppError(409, 'idempotency_conflict', '同じ冪等キーが、別の見積もりで使われています。');
      return { job: this.#job(existing), replayed: true };
    }

    const provider = this.providers.find((entry) => entry.descriptor.id === providerId);
    if (!provider) throw new AppError(404, 'unknown_provider', '指定の生成方式が見つかりません。');
    const { descriptor } = provider;
    if (descriptor.output !== 'mesh' || !provider.generate) throw new AppError(400, 'invalid_request', '精密設計は /api/generate を使います。');

    let estimate = 0;
    let quote = null;
    const binding = { provider, descriptor, text, imageSha256, approver };
    if (descriptor.paid) {
      // 有料の方式: この 1 回に対する承認（サーバーが発行した見積もりへの承認）が必須。規則はルーターと同じ関数で判定する。
      if (!validApproval(approval) || approval.providerId !== descriptor.id) {
        throw new AppError(403, 'approval_required', `${descriptor.label} は 1 回ごとに費用がかかるため、費用の見積もりを確認して承認した場合にだけ実行します。`);
      }
      quote = this.#checkQuote(approval, binding);
      // 上限は見積もりに結び付いた額（価格が上がっていれば over_approved）。
      const blocked = paidBlocker(descriptor, { hasImage, budget: this.budgetView(), limitUsd: quote.max_usd });
      if (blocked) throw new AppError(blocked.code === 'over_approved' ? 403 : 402, blocked.code, blocked.message);
      estimate = descriptor.costUsd;
    } else if (!providerFits(descriptor, hasImage)) {
      throw new AppError(409, 'provider_unavailable', descriptor.available ? 'この方式は、参考画像のある依頼だけを受け付けます。' : descriptor.unavailableReason);
    }
    if (this.running) throw new AppError(429, 'busy', '前の生成が終わっていません。少し待ってください。');
    this.running = true;
    try {
      // 呼ぶ前に、最大の費用を予約として書き込む（上限を超えるなら、ここで止まって何も呼ばない）。
      const ledger = descriptor.paid ? this.ledger(provider) : this.budget;
      const id = randomUUID();
      const createdAt = this.now().toISOString();
      // 帳簿の種類は、予約に使う Budget の実体の表の名前から取る（旗・登録の印からは書かない）。無料のジョブ（予約なし）は NULL。
      const ledgerTable = descriptor.paid ? ledger.table : null;
      const insertJob = () => this.db.prepare('INSERT INTO gen_jobs (id, idempotency_key, provider, tier, status, prompt, has_image, image_sha256, estimated_usd, cost_usd, cost_estimated, created_at, quote_id, ledger) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, idempotencyKey, descriptor.id, descriptor.tier, 'running', text, hasImage ? 1 : 0, imageSha256, estimate, estimate, descriptor.paid ? 1 : 0, createdAt, quote?.id ?? null, ledgerTable);
      let reservation = null;
      if (descriptor.paid) {
        try {
          // 予約・見積もりの再確認・ジョブの行（quote_id の UNIQUE = 使用済みの印）を、同じトランザクションで書く。どれかが失敗すれば全部戻る。
          reservation = ledger.reserve({
            provider: descriptor.id, model: 'pending', worstCaseUsd: estimate, providerCapUsd: this.gen.providerCapUsd,
            within: () => { this.#checkQuote(approval, binding); insertJob(); },
          });
        } catch (error) {
          // 同時に別の承認が同じ見積もりを使い切っていた（UNIQUE 違反）: 使用済み。予約は戻っている。
          if (!(error instanceof AppError) && /UNIQUE constraint failed: gen_jobs\.quote_id/.test(String(error?.message))) throw new AppError(409, 'quote_used', 'この見積もりは使用済みです。見積もりは 1 回だけ使えます。費用を確かめ直してください。');
          throw this.#stop(busyDb(error), provider);
        }
      } else {
        insertJob();
      }
      const finish = (fields) => {
        const row = { model: null, cost_usd: 0, cost_estimated: 0, asset_id: null, note: null, error_code: null, error_message: null, ...fields };
        this.db.prepare('UPDATE gen_jobs SET status = ?, model = ?, cost_usd = ?, cost_estimated = ?, asset_id = ?, note = ?, error_code = ?, error_message = ?, finished_at = ? WHERE id = ?')
          .run(row.status, row.model, row.cost_usd, row.cost_estimated, row.asset_id, row.note, row.error_code, row.error_message, this.now().toISOString(), id);
        return { job: this.get(id), replayed: false };
      };
      // 精算（または照合）が失敗したときの閉じ方（共通）。帳簿には書かない（有料なら予約額のまま残る）。ジョブを running のまま残さず failed で閉じる。
      // ジョブの費用は「予約額と、有効な報告額（有限・非負。推定でないもの）の大きいほう」（無料のジョブは 0）。報告額が予約額を超えたら、報告された額・note に痕跡を残す。
      // 閉じる書き込みも失敗したら、握りつぶさず元の例外を投げる。呼び出し元へは、内部の情報を含まない 503 settle_failed を返す。
      const failClosed = (entry, errorCode, original) => {
        const failure = settleFailure({ job: true });
        const paid = reservation !== null;
        const reportedUsd = !entry.estimated && typeof entry.costUsd === 'number' && Number.isFinite(entry.costUsd) && entry.costUsd >= 0 ? entry.costUsd : null;
        const exceeded = paid && reportedUsd !== null && reportedUsd > estimate;
        try {
          ledger.withBusyRetry(() => finish({
            status: 'failed', cost_usd: paid ? (exceeded ? reportedUsd : estimate) : 0, cost_estimated: paid && !exceeded ? 1 : 0,
            note: exceeded ? '報告された費用が予約額を超えていました。帳簿の記録は確定していません。' : null,
            error_code: errorCode, error_message: failure.message,
          }));
        } catch { throw original; } // 閉じられなければ、起動時に「中断」として閉じられる
        throw failure;
      };
      // 照合の不一致: 行に書かれていた帳簿（相手側）も含め、実・模擬の両方に未精算の印を立てる（安全側。自動では消えない）。
      const haltAllLedgers = () => { for (const b of [this.budget, this.simBudget]) b?.markUnsettled('ledger_invalid'); };
      const settle = (entry) => {
        if (reservation === null) {
          // 無料のジョブ（予約なし）: 帳簿に書く前に照合する。不一致・読み取りの失敗は、書かずに止めてジョブを閉じ、実・模擬の帳簿に印を立てる。
          // 帳簿への記録（INSERT）自体の失敗は、従来どおりそのまま投げる（精算失敗の扱いは有料のときだけ）。
          try { this.#assertJobLedger(id, ledgerTable); } catch (error) {
            haltAllLedgers();
            failClosed(entry, 'ledger_invalid', error);
          }
          this.budget.record({ provider: descriptor.mock ? 'mock' : descriptor.id, model: entry.model ?? 'unknown', ...entry });
          return;
        }
        try {
          // 照合は精算と同じトランザクションの中（Budget.settle の within）。不一致・読み取りの失敗なら何も書かれず、この帳簿に未精算の印が立つ。
          ledger.settle(reservation, { ...entry, ref: id }, { within: () => this.#assertJobLedger(id, ledgerTable) });
        } catch (error) {
          // 精算できなかった（帳簿には未精算の印が立っている。帳簿の行は予約額のまま残る）。
          const mismatch = error instanceof LedgerMismatch;
          if (mismatch) haltAllLedgers();
          failClosed(entry, mismatch ? 'ledger_invalid' : settleFailure().code, error);
        }
      };

      let result;
      const abort = AbortSignal.timeout(this.gen.timeoutMs);
      try {
        result = await Promise.race([
          provider.generate({ prompt: text, image, signal: abort }),
          new Promise((_, reject) => { abort.addEventListener('abort', () => reject(new AppError(504, 'gen_timeout', '生成が時間内に終わりませんでした。')), { once: true }); }),
        ]);
      } catch (error) {
        const known = error instanceof AppError;
        const code = known ? error.code : 'gen_failed';
        // 課金の扱い: 「課金なし」と明示された失敗だけ 0。金額が分かればその額。それ以外は最大の費用（推定）。
        const reported = known && typeof error.extra?.costUsd === 'number' && Number.isFinite(error.extra.costUsd) && error.extra.costUsd >= 0 ? error.extra.costUsd : null;
        const free = !descriptor.paid || (known && error.extra?.billed === 'none');
        const billed = free ? 0 : reported ?? estimate;
        const estimated = !free && reported === null;
        settle({ costUsd: billed, estimated, status: code });
        return finish({ status: 'failed', cost_usd: billed, cost_estimated: estimated ? 1 : 0, error_code: code, error_message: known ? error.message : '生成に失敗しました。' });
      }

      // 成功の応答でも、実費が分からなければ見積もり額（最大）で記録する。見積もりを超える額は、見積もりの誤りとして記録に残す。
      // 「報告なし」（costUsd が無い・null。mock-ultra はこれ）は予約額・推定の印で記録し、止めない。
      // 「報告が不正」（costUsd があるのに有限の非負の数でない）も予約額・推定の印で記録するが、帳簿は永続的に止める（Budget.settle が停止の印を書く）。
      const reportedCost = result?.costUsd;
      const validReport = typeof reportedCost === 'number' && Number.isFinite(reportedCost) && reportedCost >= 0;
      const invalidReport = descriptor.paid && reportedCost !== undefined && reportedCost !== null && !validReport;
      const actual = descriptor.paid && validReport ? reportedCost : estimate;
      const costEstimated = descriptor.paid && !validReport;
      const model = typeof result?.model === 'string' && result.model ? result.model.slice(0, 80) : 'unknown';
      settle({ model, costUsd: invalidReport ? reportedCost : actual, estimated: costEstimated, status: 'ok' });

      // プロバイダーを呼んだ後の想定外の例外（子の結果の形の誤り・検証の失敗・保存の失敗など）で、ジョブを running のまま残さない。
      // 費用は記録済みなので、そのまま（二重にしない）。固定の文で failed にして、例外は投げ直す。
      try {
        // プロバイダーの出力は信頼しない: 形式・大きさ・数値を検証してから保存する。壊れていれば、ジョブは失敗（費用は発生済み）。
        let parsed;
        try {
          parsed = await this.#ingest(result?.bytes);
        } catch (error) {
          // タスク（子プロセス）の失敗。費用は発生済みなので、ジョブは task_* で失敗として終える（保存しない）。
          if (!(error instanceof AppError)) throw error;
          return finish({ status: 'failed', model, cost_usd: actual, cost_estimated: costEstimated ? 1 : 0, error_code: error.code, error_message: error.message });
        }
        if (!parsed.ok) {
          return finish({ status: 'failed', model, cost_usd: actual, cost_estimated: costEstimated ? 1 : 0, error_code: 'invalid_output', error_message: `生成結果を読み込めませんでした（${parsed.message}）` });
        }
        const sha256 = createHash('sha256').update(result.bytes).digest('hex');
        const license = typeof result.license === 'string' ? result.license.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200) : null;
        const validated = validateAsset({
          format: ASSET_FORMAT,
          version: ASSET_VERSION,
          name: (text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, NAME_MAX).toWellFormed().trim()) || '自由造形',
          material: 'PLA',
          color: COLORS[0].hex,
          source: { tier: descriptor.tier, provider: descriptor.id, model, mock: descriptor.mock, prompt: text, image: hasImage, jobId: id, createdAt, costUsd: actual, license },
          original: { sha256, format: parsed.format, bytes: result.bytes.byteLength, vertices: parsed.vertices, triangles: parsed.triangles, size: parsed.size },
          operations: [],
        });
        if (!validated.ok) throw new Error(`アセットを作れませんでした: ${validated.message}`);
        const assetId = randomUUID();
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.db.prepare('INSERT OR IGNORE INTO mesh_originals (sha256, format, data, created_at) VALUES (?, ?, ?, ?)').run(sha256, parsed.format, result.bytes, createdAt);
          this.db.prepare('INSERT INTO mesh_assets (id, original_sha256, doc_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(assetId, sha256, JSON.stringify(validated.asset), createdAt, createdAt);
          this.db.exec('COMMIT');
        } catch (error) {
          this.db.exec('ROLLBACK');
          throw error;
        }
        const note = [typeof result.note === 'string' ? result.note.slice(0, 300) : null, ...parsed.notes].filter(Boolean).join('\n') || null;
        return finish({ status: 'succeeded', model, cost_usd: actual, cost_estimated: costEstimated ? 1 : 0, asset_id: assetId, note });
      } catch (error) {
        try {
          finish({ status: 'failed', model, cost_usd: actual, cost_estimated: costEstimated ? 1 : 0, error_code: 'internal', error_message: '生成結果の保存中に内部エラーが起きました。' });
        } catch { /* 閉じられなければ、起動時に「中断」として閉じられる */ }
        throw error;
      }
    } finally {
      this.running = false;
    }
  }

  // ---------------------------------------------------------------- アセット

  #assetRow(id) {
    const row = this.db.prepare('SELECT * FROM mesh_assets WHERE id = ?').get(id);
    if (!row) throw new AppError(404, 'not_found', 'アセットが見つかりません。');
    const validated = validateAsset(JSON.parse(row.doc_json));
    if (!validated.ok) throw new AppError(500, 'asset_broken', '保存されているアセットが不正です。');
    return { row, asset: validated.asset };
  }

  /**
   * 資産の一覧（読むだけ）。SELECT だけで、組み立て・検査・タスク・キャッシュの更新・DB への書き込み・元のメッシュ（mesh_originals）の読み取りはしない。
   * limit + 1 件を読んで more を決める。読めない行（JSON の破損・検証を通らない）は { id, broken: true }、id が不正な行は SQL で除く（limit を消費しない。JS 側でも形を確かめる）。
   */
  listAssets(limit) {
    const rows = this.db.prepare('SELECT id, doc_json, confirmed_json, created_at, updated_at FROM mesh_assets WHERE typeof(id) = \'text\' AND length(id) = 36 AND id NOT GLOB \'*[^0-9a-f-]*\' ORDER BY updated_at DESC, id DESC LIMIT ?').all(limit + 1);
    const assets = [];
    const stamp = (v) => (typeof v === 'string' && v.length <= 40 ? v : null);
    for (const row of rows.slice(0, limit)) {
      if (typeof row.id !== 'string' || !/^[0-9a-f-]{36}$/.test(row.id)) continue;
      let validated = { ok: false };
      try { validated = validateAsset(JSON.parse(row.doc_json)); } catch { /* 壊れた行は broken */ }
      if (!validated.ok) { assets.push({ id: row.id, broken: true }); continue; }
      const { asset } = validated;
      assets.push({
        id: row.id, name: asset.name, color: asset.color, material: asset.material, mock: asset.source.mock, tier: asset.source.tier, provider: asset.source.provider,
        createdAt: stamp(row.created_at), updatedAt: stamp(row.updated_at), triangles: asset.original.triangles, sized: hasSizing(asset.operations), hasConfirmed: readConfirmed(row.confirmed_json) !== null,
      });
    }
    return { assets, more: rows.length > limit };
  }

  /** メッシュ作品の読み取り（SELECT のみ。組み立て・検査・タスクは呼ばない）。 */
  listMeshWorks(limit, assetId = null) { return listMeshWorks(this.db, { limit, assetId }); }
  meshWork(id) { return readMeshWork(this.db, id); }
  meshWorkVersion(workId, versionId) { return readMeshWorkVersion(this.db, workId, versionId); }

  static #buildKey(asset) {
    return `${asset.original.sha256}\n${JSON.stringify(asset.operations)}`;
  }

  #keepBuild(key, entry) {
    this.builds.delete(key);
    this.builds.set(key, entry);
    while (this.builds.size > BUILD_CACHE_ENTRIES) this.builds.delete(this.builds.keys().next().value);
  }

  /** 失敗の記憶（failedBuilds・uncheckedShapes）に入れる。古いものから捨て、FAILURE_MEMORY_ENTRIES 件まで。 */
  static #rememberFailure(map, key, value) {
    map.delete(key);
    map.set(key, value);
    while (map.size > FAILURE_MEMORY_ENTRIES) map.delete(map.keys().next().value);
  }

  /**
   * 生成結果の取り込み。子プロセスで読み取り・検査する（親では parse しない）。
   * 自動の再試行は、処理が始まる前に断られたと分かる task_busy だけ、1 回（server/tasks/pool.js の run は、待ち行列が一杯のとき
   * 件を待ち行列に入れる前に task_busy で返す。子へは何も送っておらず、副作用が無い）。始まった後の失敗（時間切れ・メモリ超過・
   * 異常終了・混雑以外の原因不明の失敗）は、重い処理の途中で起きたかもしれないので再試行しない（2026-12-12 の決定）。
   */
  async #ingest(bytes) {
    // 子へ送る前の検査（同じ文言）。Uint8Array でない（読み取らずに {ok: false}）・大きすぎるものは送らない。
    if (!(bytes instanceof Uint8Array)) return ingestMesh(bytes);
    if (bytes.byteLength > MESH_LIMITS.maxBytes) return { ok: false, message: `データが大きすぎます（上限 ${Math.round(MESH_LIMITS.maxBytes / 1024 / 1024)}MB）。` };
    let out;
    try {
      out = await runTask(this.tasks, 'asset.ingest', { bytes });
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== INGEST_RETRY_CODE) throw error;
      await new Promise((resolve) => setTimeout(resolve, INGEST_RETRY_WAIT_MS));
      out = await runTask(this.tasks, 'asset.ingest', { bytes });
    }
    if (out?.ok === false && typeof out.message === 'string') return { ok: false, message: out.message };
    if (!out?.ok || typeof out.format !== 'string' || !Array.isArray(out.notes) || !out.notes.every((n) => typeof n === 'string') || !Array.isArray(out.size)) throw new Error('取り込みの結果が不正です。');
    return out;
  }

  /** 同じキーの処理は同時に 1 回だけ実行し、待っている側には同じ結果（失敗も）を返す。終われば残さない（失敗をキャッシュしない）。 */
  #once(key, fn) {
    let promise = this.pending.get(key);
    if (!promise) {
      promise = Promise.resolve().then(fn).finally(() => { if (this.pending.get(key) === promise) this.pending.delete(key); });
      this.pending.set(key, promise);
    }
    return promise;
  }

  /** 元のファイルのバイト列（タスクに送る用）。保存の欠落・大きすぎる・sha256 の不一致は、子を呼ばずに asset_broken。 */
  #originalBytes(sha256) {
    const row = this.db.prepare('SELECT data FROM mesh_originals WHERE sha256 = ?').get(sha256);
    if (!row) throw new AppError(500, 'asset_broken', '元のメッシュが見つかりません。');
    const bytes = new Uint8Array(row.data);
    if (bytes.byteLength > MESH_LIMITS.maxBytes || createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new AppError(500, 'asset_broken', '元のメッシュが保存時と一致しません。');
    }
    return bytes;
  }

  /** 子プロセスで組み立てる。結果は不信入力として検査する（unpackMesh）。{rejected} / {broken} は呼び出し側が応答を決める。 */
  async #buildInChild(asset) {
    const bytes = this.#originalBytes(asset.original.sha256);
    const out = await runTask(this.tasks, 'asset.build', { bytes, asset, printer: this.printer });
    if (typeof out?.broken === 'string') return { broken: out.broken };
    if (typeof out?.rejected === 'string') return { rejected: out.rejected };
    if (!out || typeof out.steps === 'undefined' || typeof out.report !== 'object' || out.report === null) throw new Error('組み立ての結果が不正です。');
    // packed: 子が返した詰めた形（unpackMesh で確かめ済み）。自己交差の検査（子）へそのまま渡し、形の指紋にも使う
    return { mesh: unpackMesh(out.mesh), packed: out.mesh, steps: out.steps, report: out.report };
  }

  // ---------------------------------------------------------------- 自己交差の検査（書き出しの関門の一部）
  //
  // 組み立てたメッシュが閉じた形（watertight）のときだけ調べる（閉じていない形は、既存の問題で書き出しが止まるので調べず、
  // 「自己交差」は未検証に残る）。子プロセスのタスク mesh.selfIntersections で調べ、結果は親で mergeSelfIntersection
  // （shared/mesh/asset.js）に通してレポートへ合流させる。親で検査器を走らせることはしない（同じプロセスの経路は無い）。
  // 子は検査した形の指紋（shape）を返し、親が送った形の指紋と違えば、その結果は使わない（invalid の shape_mismatch）。
  // 検査を行えなかった（時間切れ・メモリ不足・異常終了・混雑・例外・形の不一致など）ときは、invalid（reason.code にそのコード）として
  // 合流させ、書き出しを止める。その結果は検査の結果としては持たず、組み立て結果には合流させる前のレポート（base）を残す。
  // 検査・組み立てをやり直すのは、利用者の明示的な操作（開き直す GET /assets/:id?recheck=1・操作の変更 PUT・書き出し・生成の実行）だけ。
  // 画面が自動で送る要求（再表示のときの同期 GET・保存の失敗の後の確認 GET・preview）は、いまの状態を読むだけで、失敗した検査・組み立てを
  // やり直さない（同じ理由の invalid・同じエラーを返す。2026-12-12 の決定）。

  #keepIntersection(digest, summary) {
    this.intersections.delete(digest);
    this.intersections.set(digest, summary);
    while (this.intersections.size > SELF_INTERSECT_CACHE_ENTRIES) this.intersections.delete(this.intersections.keys().next().value);
  }

  /**
   * 検査器の結果を合流させた組み立て結果。結果が検査器の 4 つの状態のどれかなら、形の指紋をキーに持っておく。
   * それ以外（子の結果の形の誤り）は検査を行えなかったものとして扱う（invalid の unknown。持っておかず、base を残す）。
   */
  #checked(mesh, steps, base, digest, result) {
    const summary = summarizeSelfIntersection(result);
    if (!SELF_INTERSECT_STATUSES.has(result?.status)) return this.#unchecked(mesh, steps, base, digest, summary.reason?.code ?? 'unknown');
    this.#keepIntersection(digest, summary);
    this.uncheckedShapes.delete(digest);
    return { mesh, steps, report: mergeSelfIntersection(base, summary), base: null, digest };
  }

  /**
   * 検査を行えなかった組み立て結果（書き出せない）。base を残し、利用者の明示的な操作でだけ検査をやり直す。
   * 理由のコードは形の指紋ごとに覚え、やり直さない要求（自動の読み取り）では、組み立て結果から落ちたあとも同じ理由を返す。
   */
  #unchecked(mesh, steps, base, digest, code) {
    GenJobs.#rememberFailure(this.uncheckedShapes, digest, code);
    return { mesh, steps, report: mergeSelfIntersection(base, { status: 'invalid', reason: { code } }), base, digest };
  }

  /**
   * 検査の前段。閉じていない形は検査せず、持っておいた結果があればそれを合流させて、組み立て結果を返す（{entry}）。
   * recheck が false（自動の読み取り）で、前に検査を行えなかった形なら、検査せずに同じ理由の invalid を返す。
   * どれでもなければ、検査に渡す詰めた形と指紋（{shape, digest}）。
   */
  #prepare(mesh, packed, steps, base, recheck) {
    if (base.check?.watertight !== true) return { entry: { mesh, steps, report: base, base: null, digest: null } };
    const shape = packed ?? packMesh(mesh);
    const digest = meshDigest(shape);
    const cached = this.intersections.get(digest);
    if (cached) {
      this.#keepIntersection(digest, cached); // 最近使ったものとして残す
      return { entry: { mesh, steps, report: mergeSelfIntersection(base, cached), base: null, digest } };
    }
    if (!recheck && this.uncheckedShapes.has(digest)) return { entry: this.#unchecked(mesh, steps, base, digest, this.uncheckedShapes.get(digest)) };
    return { shape, digest };
  }

  /** 子プロセスのタスクで調べる。タスクの失敗はタスクのエラーのコード（task_*）の invalid にする（例外の文は出さない）。 */
  async #withSelfIntersection(mesh, packed, steps, base, recheck) {
    const plan = this.#prepare(mesh, packed, steps, base, recheck);
    if (plan.entry) return plan.entry;
    let result;
    try {
      result = await runTask(this.tasks, 'mesh.selfIntersections', { mesh: plan.shape });
    } catch (error) {
      const code = error instanceof AppError && typeof error.code === 'string' ? error.code : 'error';
      return this.#unchecked(mesh, steps, base, plan.digest, code);
    }
    // 結果の取り違えを防ぐ: 子が検査した形の指紋が、送った形の指紋と違えば（または無ければ）、この形の結果として使わない。
    if (result === null || typeof result !== 'object' || result.shape !== plan.digest) return this.#unchecked(mesh, steps, base, plan.digest, 'shape_mismatch');
    return this.#checked(mesh, steps, base, plan.digest, result);
  }

  /**
   * 検証済みの資産の組み立て結果 {mesh, steps, report, base, digest}（Promise。共有なので呼び出し側で書き換えない）。
   * 同じ元のメッシュ・同じ操作一覧の結果は持っておいたものを返す（決定論的）。
   *  - 同じキーの組み立て・検査が実行中なら、どの要求もそれに合流する（recheck の有無でキーを分けない。二重に実行しない）。
   *    recheck の要求が組み立ての途中で合流したときは、組み立ての後の検査で、前に行えなかった形もやり直す。
   *  - recheck が false（自動の読み取り）: 前に組み立てに失敗したキーは、同じエラーをそのまま返す（やり直さない）。
   *    前に検査を行えなかった形は、同じ理由の invalid を返す。持っておいた結果も失敗の記憶も無いキーだけ、組み立てて検査する。
   *  - recheck が true（利用者の明示的な操作）: 前に失敗した組み立て・検査をやり直す。
   * 組み立てで適用できない（rejected）・元のファイルが読めない（broken）は BuildRefused を投げる（PUT は 400、それ以外は 500）。
   */
  #built(asset, recheck) {
    const key = GenJobs.#buildKey(asset);
    const slot = `build\n${key}`;
    const running = this.pending.get(slot);
    if (running) {
      if (recheck) this.recheckWanted.add(key);
      return running;
    }
    const entry = this.builds.get(key);
    if (entry && (!entry.base || !recheck)) {
      this.#keepBuild(key, entry); // 最近使ったものとして残す
      return Promise.resolve(entry);
    }
    if (!entry && !recheck && this.failedBuilds.has(key)) return Promise.reject(this.failedBuilds.get(key));
    if (recheck) this.recheckWanted.add(key);
    return this.#once(slot, async () => {
      try {
        const cached = this.builds.get(key);
        let made;
        if (cached) {
          // 組み立ては済んでいて、検査だけを行えなかった形（ここへ来るのは recheck の要求だけ）。検査だけやり直す
          made = cached.base ? await this.#withSelfIntersection(cached.mesh, null, cached.steps, cached.base, true) : cached;
        } else {
          let built;
          try {
            built = await this.#buildInChild(asset);
            if (built.rejected !== undefined) throw new BuildRefused(built.rejected);
            if (built.broken !== undefined) throw new BuildRefused(built.broken);
          } catch (error) {
            GenJobs.#rememberFailure(this.failedBuilds, key, error);
            throw error;
          }
          this.failedBuilds.delete(key);
          // 組み立ての途中で recheck の要求が合流していれば、前に行えなかった形の検査もやり直す（引数は組み立ての後に評価する）
          made = await this.#withSelfIntersection(built.mesh, built.packed, built.steps, built.report, this.recheckWanted.has(key));
        }
        this.#keepBuild(key, made);
        return made;
      } finally {
        this.recheckWanted.delete(key);
      }
    });
  }

  // ---------------------------------------------------------------- 確定版と下書き
  //
  // mesh_assets.doc_json は作業中の一覧（いまの形。下書きのこともある）。confirmed_json は、書き出しの関門を通った最後の一覧
  // （確定版: {operations, shape（形の指紋）, savedAt}）。関門を通らない形（found / invalid / 例外 / 時間切れ / メモリ不足 /
  // 異常終了 / 混雑 / 形の不一致 / 閉じていない / 大きさ未指定 / 造形範囲の超過など）の保存は、未確定の下書きとして doc_json だけを
  // 書き換え、確定版は上書きしない。応答の version.state で、いまの形が確定版か下書きかを明示する。
  // 確定版を書くのは変更メソッドだけ（PUT operations・POST assets/:id/confirm）。POST jobs（再送を含む）は書かない。GET / HEAD（開き直す ?recheck=1・preview・
  // 書き出し STL / GLB を含む）は永続状態を変えない。確定にしたい画面は、関門を通ったあとに POST confirm を明示的に呼ぶ。

  /** いまの形が確定版か（state）と、保存されている確定版（無ければ null）。 */
  #version(confirmedJson, asset, entry) {
    const confirmed = readConfirmed(confirmedJson);
    const head = confirmed !== null && entry.report.exportable === true && typeof entry.digest === 'string'
      && confirmed.shape === entry.digest && JSON.stringify(confirmed.operations) === JSON.stringify(asset.operations);
    return { state: head ? 'confirmed' : 'draft', confirmed: confirmed && { operations: confirmed.operations, savedAt: confirmed.savedAt }, token: assetToken(asset) };
  }

  /**
   * 関門を通った いまの形を、確定版として書き込む（すでに同じなら書かない）。row を読んだ後に作業中の一覧が変わっていれば
   * 書かない（doc_json と updated_at の比較つきの更新）。変更メソッドからだけ呼ぶ。
   * @returns {{json: string|null, conflict: boolean}} json: 書き込んだ confirmed_json（書かなければ null）。conflict: 比較に負けて書かなかった
   */
  #promote(row, asset, entry) {
    if (entry.report.exportable !== true || typeof entry.digest !== 'string') return { json: null, conflict: false };
    const current = readConfirmed(row.confirmed_json);
    if (current && current.shape === entry.digest && JSON.stringify(current.operations) === JSON.stringify(asset.operations)) return { json: null, conflict: false };
    const json = JSON.stringify({ operations: asset.operations, shape: entry.digest, savedAt: this.now().toISOString() });
    const { changes } = this.db.prepare('UPDATE mesh_assets SET confirmed_json = ? WHERE id = ? AND doc_json = ? AND updated_at = ?').run(json, row.id, row.doc_json, row.updated_at);
    return changes === 1 ? { json, conflict: false } : { json: null, conflict: true };
  }

  /**
   * 表示専用の preview のための組み立て結果。いまの状態を読むだけ（recheck しない。前に失敗した組み立て・検査はやり直さない）。
   * @returns {Promise<{id, asset, mesh, steps, report, updatedAt}>}
   */
  async build(id) {
    const { row, asset } = this.#assetRow(id);
    const entry = await this.#built(asset, false);
    return { id, asset, mesh: entry.mesh, steps: entry.steps, report: entry.report, updatedAt: row.updated_at };
  }

  /**
   * 資産を開く（GET /assets/:id）。recheck: 利用者が開き直す・もう一度確かめる明示的な操作（?recheck=1）。前に失敗した組み立て・
   * 検査をやり直す（プロセス内のメモリだけを更新する。DB は書かない）。既定（画面が自動で送る同期・保存の失敗の後の確認）は、いまの状態を読むだけ。
   * 確定版は書かない（確定は confirm と PUT だけ。POST /jobs の再送でも書き換えない）。
   */
  async view(id, { recheck = false } = {}) {
    const { row, asset } = this.#assetRow(id);
    const entry = await this.#built(asset, recheck);
        return { id, asset, steps: entry.steps, report: entry.report, updatedAt: row.updated_at, version: this.#version(row.confirmed_json, asset, entry) };
  }

  /**
   * 書き出し（STL / GLB）。検査で「問題」のあるもの（自己交差の検査を行えなかったもの・形の不一致を含む）は 422 not_exportable。
   * バイト列を返すのはここだけ。親が組み立て結果（自己交差を合流させたレポート）で関門を確かめてから、asset.export に自己交差の検査の
   * 結果と形の指紋を渡す。子は自分で組み立て直したレポートにその結果を合流させ、指紋が一致して関門を通ったときだけバイト列を返す
   * （閉じた形で結果が無い・指紋が違えば書き出さない。shared/mesh/pipeline.js の gatedReport）。書き出しは利用者の明示的な操作なので、
   * 前に失敗した組み立て・検査はやり直す（メモリだけ）。書き出しは GET なので、確定版は書かない（確定は confirm）。
   * @returns {Promise<{asset: object, data: Uint8Array}>}
   */
  async export(id, format, { token = null } = {}) {
    const { row, asset } = this.#assetRow(id);
    // 期待する版（token）は、ファイルの元にする snapshot（この asset。下で組み立て・書き出しに渡すのと同じ値）と照合する。
    // 関門（組み立て・検査）より前に行う: 古い版のために重い処理をしない。token は内容から決まる値なので、先に 409 にしても関門は緩まない
    // （通るのは token 一致のあとに同じ関門を通ったものだけ）。
    if (token !== null && token !== assetToken(asset)) throw new AppError(409, 'conflict', '確かめた内容と、いまの内容が違います。最新の状態を開き直してください。');
    const entry = await this.#built(asset, true);
    const refusal = exportRefusal(entry.report);
    if (refusal) throw new AppError(422, 'not_exportable', refusal.message, { blocking: refusal.blocking });
    const selfIntersection = entry.report.selfIntersection ?? null;
    const shape = entry.digest ?? null; // 検査した形の指紋。子は組み立て直した形の指紋と比べ、違えば書き出さない
    // キーは書き出しの結果を決めるものすべて（名前・色などの検証済みの資産全体、形式、プリンター、自己交差の検査の結果と形の指紋）。組み立てのキーより広い。
    const out = await this.#once(`export\n${format}\n${JSON.stringify(this.printer)}\n${JSON.stringify(asset)}\n${JSON.stringify(selfIntersection)}\n${shape}`, async () => {
      const bytes = this.#originalBytes(asset.original.sha256);
      return runTask(this.tasks, 'asset.export', { bytes, asset, printer: this.printer, format, selfIntersection, shape });
    });
    if (out?.notExportable) throw new AppError(422, 'not_exportable', String(out.notExportable.message), { blocking: out.notExportable.blocking });
    if (typeof out?.broken === 'string') throw new Error(out.broken);
    if (typeof out?.rejected === 'string') throw new Error(out.rejected);
    if (!(out?.bytes instanceof Uint8Array)) throw new Error('書き出しの結果が不正です。');
    return { asset, data: out.bytes };
  }

  /**
   * 確定版にする（POST /assets/:id/confirm。書き込み保護を受ける変更リクエスト）。検査をやり直し、関門を通らなければ 422 not_exportable で
   * 何も書かない。通れば、いまの形を確定版として書く（doc_json と updated_at の比較つきの更新）。待っている間に別の保存が入っていれば
   * 古い形では書かず 409 conflict（確定版も作業中の一覧も変えない）。すでに同じ確定版なら何も書かず、いまの状態を返す。
   * token: 利用者が GET で確かめた版の識別子（応答の version.token）。POST の開始時点の行の識別子と違えば、組み立てもせず 409 conflict
   * （GET と POST の間に別の画面が変えた版を、確かめていないまま確定しない）。処理中の別の保存は、上の比較つきの更新が防ぐ。
   */
  async confirm(id, token) {
    const { row, asset } = this.#assetRow(id);
    if (typeof token !== 'string' || token !== assetToken(asset)) throw new AppError(409, 'conflict', '確かめた内容と、いまの内容が違います。最新の状態を開き直してください。');
    const entry = await this.#built(asset, true);
    const refusal = exportRefusal(entry.report);
    if (refusal) throw new AppError(422, 'not_exportable', refusal.message, { blocking: refusal.blocking });
    if (entry.report.exportable !== true || typeof entry.digest !== 'string') throw new AppError(422, 'not_exportable', '形の検査を終えていないため、確定版にできません。', { blocking: entry.report.blocking ?? [] });
    const { json, conflict } = this.#promote(row, asset, entry);
    if (conflict) throw new AppError(409, 'conflict', '確定している間に、別の画面で変更されました。最新の状態を開き直してください。');
    return { id, asset, steps: entry.steps, report: entry.report, updatedAt: row.updated_at, version: this.#version(json ?? row.confirmed_json, asset, entry) };
  }

  /**
   * 確定版を作品の版として保存する（POST /assets/:id/save。変更リクエスト）。どこで止まっても何も書かない。
   * 順序: token の照合（409。組み立ての前）→ 確定版であること（422 not_confirmed。組み立ての前）→ 保存先の事前確認（読むだけ）→
   * 組み立て → 書き出しと同じ関門 → 写しを作る → 比較つきの追記（同期。待っている間に資産が変わっていれば 409）。
   * 同じ token の再送は新しい版を作らず既存の版を返す（created: false）が、関門は必ず通す。課金・生成・外部通信には触れない。
   * restate（64 桁の 16 進。任意）: 明示の再保存。409 で渡した照合キー。判定と書き込みは appendMeshVersion の中（mesh-works.js の appendRestated）。
   * @param {{token: string, workId: string|null, baseSeq?: number, restate?: string}} input api.js が検証済み
   */
  async save(id, { token, workId, baseSeq, restate }) {
    const { row, asset } = this.#assetRow(id);
    if (token !== assetToken(asset)) throw new AppError(409, 'conflict', '確かめた内容と、いまの内容が違います。最新の状態を開き直してください。');
    const confirmed = readConfirmed(row.confirmed_json);
    if (confirmed === null || JSON.stringify(confirmed.operations) !== JSON.stringify(asset.operations)) {
      throw new AppError(422, 'not_confirmed', 'いまの形は確定版ではないため、保存できません。先に書き出せることを確かめてください。');
    }
    if (workId === null) assertNoOtherMeshWork(this.db, id, token); // 1 資産 = 1 作品。重い処理の前に断る
    if (workId !== null) {
      if (!this.db.prepare("SELECT 1 FROM works WHERE id = ? AND content = 'mesh'").get(workId)) throw new AppError(404, 'not_found', '作品が見つかりません。');
      const head = this.db.prepare('SELECT asset_id FROM mesh_versions WHERE work_id = ? ORDER BY seq DESC LIMIT 1').get(workId);
      if (head && head.asset_id !== id) throw new AppError(409, 'asset_mismatch', 'この作品は、別の資産から作られています。');
    }
    if (restate !== undefined) assertRestateCandidate(this.db, { assetId: id, workId, baseSeq, token }); // 読むだけの事前の断り（組み立ての前）
    const entry = await this.#built(asset, true);
    const refusal = exportRefusal(entry.report);
    if (refusal) throw new AppError(422, 'not_exportable', refusal.message, { blocking: refusal.blocking });
    if (entry.report.exportable !== true || typeof entry.digest !== 'string') throw new AppError(422, 'not_exportable', '形の検査を終えていないため、保存できません。', { blocking: entry.report.blocking ?? [] });
    if (entry.digest !== confirmed.shape) throw new AppError(422, 'not_confirmed', '確定した形と、いまの形が違います。もう一度確かめてください。');
    // 版は元のメッシュを複製せず sha256 で参照する。組み立てのキャッシュが残っていると #built は原本を読まないので、ここで必ず確かめる
    // （欠落・サイズ・sha256 の不一致は 500 asset_broken で何も書かない）。追記と同じ同期区間で行う。
    this.#originalBytes(asset.original.sha256);
    const at = this.now().toISOString();
    const snapshotJson = meshSnapshot({ assetId: id, asset, token, shape: entry.digest, report: entry.report, printer: this.printer, confirmedAt: confirmed.savedAt, savedAt: at });
    const done = appendMeshVersion(this.db, {
      assetId: id, expect: { doc_json: row.doc_json, updated_at: row.updated_at, confirmed_json: row.confirmed_json },
      workId, baseSeq, token, shape: entry.digest, originalSha256: asset.original.sha256, snapshotJson, name: asset.name, at, restate,
    });
    const versionRow = this.db.prepare('SELECT * FROM mesh_versions WHERE id = ?').get(done.versionId);
    return { work: meshWorkView(this.db, done.workId), version: meshVersionView(versionRow), created: done.created };
  }

  /**
   * 操作の一覧を置き換える（向き・大きさ・修復・平坦化・穴あけ。生成はやり直さない。空にすれば元のメッシュに戻る）。
   * 適用してみて成立しない一覧（閉じていない形への穴あけ、形に当たらない穴など）は保存しない（400）。組み立てがタスクの失敗で
   * 終わったときも保存しない（タスクのエラー）。同じ資産への置き換えは直列に行う。
   * baseToken: 利用者が見た版の識別子（assetToken）。直列の自分の番の始め（組み立ての前）で、いまの版と違えば 409 conflict（何も書かない）。
   * baseToken は必須（64 文字の小文字 16 進。API 層で止めるが、ここでも無ければ組み立てる前に同じ 400 で断る。「照合しない」分岐は無い）。書き込みは常に、番の始めに読んだ行（doc_json・updated_at・confirmed_json）との 3 値の比較つきの更新（違えば 409。何も書かない）。
   * 内容から計算するので、A → B → A に戻った版は同じ token になり、検知しない。
   */
  setOperations(id, input, { baseToken } = {}) {
    if (typeof baseToken !== 'string' || !/^[0-9a-f]{64}$/.test(baseToken)) return Promise.reject(new AppError(400, 'invalid_request', '画面が古いか、版の情報がありません。画面を読み込み直してください。'));
    const previous = this.serial.get(id) ?? Promise.resolve();
    const run = previous.then(() => this.#setOperationsInChild(id, input, baseToken));
    const tail = run.catch(() => {});
    this.serial.set(id, tail);
    tail.then(() => { if (this.serial.get(id) === tail) this.serial.delete(id); });
    return run;
  }

  #nextAsset(id, input, baseToken) {
    const { row, asset } = this.#assetRow(id);
    const operations = validateOperations(input);
    if (!operations.ok) throw new AppError(400, 'invalid_request', operations.message);
    if (baseToken !== assetToken(asset)) throw new AppError(409, 'conflict', '確かめた内容と、いまの内容が違います。最新の状態を開き直してください。');
    return { row, asset, next: { ...asset, operations: operations.operations } };
  }

  /**
   * 自己交差の検査まで終えた組み立て結果（entry）で、操作の一覧を保存する（この応答・続く preview・書き出しが同じ判定になる）。
   * レポートは DB に保存しない。関門を通れば確定版として保存する（doc_json と confirmed_json）。通らなければ（found・invalid・
   * 検査を行えなかった場合・大きさ未指定などを含む）、未確定の下書きとして doc_json だけを保存し、確定版は上書きしない。
   * 応答の version.state と report（blocking・issues）で、下書きであることと理由を伝える。
   */
  #saveOperations(id, next, entry, row) {
    const updatedAt = this.now().toISOString();
    const docJson = JSON.stringify(next);
    // 番の始めに読んだ行（doc_json・updated_at・confirmed_json の 3 値）と一致するときだけ書く。違えば（組み立て中に別の書き手が
    // 変えた。confirm は confirmed_json だけを書く）409 で何も書かない（比べる・書く・読み直すの間に await を入れない）。
    // confirmed_json は旧行で NULL のことがあるので、= ではなく IS で比べる。
    let changes;
    if (entry.report.exportable === true && typeof entry.digest === 'string') {
      const confirmedJson = JSON.stringify({ operations: next.operations, shape: entry.digest, savedAt: updatedAt });
      ({ changes } = this.db.prepare('UPDATE mesh_assets SET doc_json = ?, updated_at = ?, confirmed_json = ? WHERE id = ? AND doc_json = ? AND updated_at = ? AND confirmed_json IS ?').run(docJson, updatedAt, confirmedJson, id, row.doc_json, row.updated_at, row.confirmed_json));
    } else {
      ({ changes } = this.db.prepare('UPDATE mesh_assets SET doc_json = ?, updated_at = ? WHERE id = ? AND doc_json = ? AND updated_at = ? AND confirmed_json IS ?').run(docJson, updatedAt, id, row.doc_json, row.updated_at, row.confirmed_json));
    }
    if (changes !== 1) throw new AppError(409, 'conflict', '保存している間に、別の画面で変更されました。最新の状態を開き直してください。');
    const { confirmed_json: confirmedJson } = this.db.prepare('SELECT confirmed_json FROM mesh_assets WHERE id = ?').get(id);
    return { id, asset: next, steps: entry.steps, report: entry.report, updatedAt, version: this.#version(confirmedJson, next, entry) };
  }

  async #setOperationsInChild(id, input, baseToken) {
    const { row, next } = this.#nextAsset(id, input, baseToken);
    let entry;
    try {
      entry = await this.#built(next, true);
    } catch (error) {
      if (error instanceof BuildRefused) throw new AppError(400, 'invalid_request', error.message);
      // 元のメッシュを読めない（保存の欠落・不一致）ときも、既存の挙動のまま 400
      if (error instanceof AppError && error.code === 'asset_broken') throw new AppError(400, 'invalid_request', error.message);
      throw error;
    }
    return this.#saveOperations(id, next, entry, row);
  }
}

/** 組み立てで操作を適用できない（rejected）・元のファイルが読めない（broken）。PUT では 400、それ以外の経路では 500（内部の誤り）。 */
/** ジョブの記録の帳簿と、いま書こうとする帳簿が一致しない（または行が無い）。呼び出し側が未精算の印を立てて閉じる。 */
class LedgerMismatch extends AppError {}

class BuildRefused extends Error {
  constructor(message) {
    super(message);
    this.name = 'BuildRefused';
  }
}

export { assetToken };

/** 保存されている確定版（confirmed_json）を読む。形が違えば null（確定版が無いものとして扱う。fail closed）。 */
export function readConfirmed(json) {
  if (typeof json !== 'string') return null;
  let value;
  try { value = JSON.parse(json); } catch { return null; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !['operations', 'shape', 'savedAt'].every((k) => Object.hasOwn(value, k))) return null;
  const operations = validateOperations(value.operations);
  if (!operations.ok || typeof value.shape !== 'string' || !/^[0-9a-f]{64}$/.test(value.shape)) return null;
  if (typeof value.savedAt !== 'string' || value.savedAt.length > 40 || Number.isNaN(Date.parse(value.savedAt))) return null;
  return { operations: operations.operations, shape: value.shape, savedAt: value.savedAt };
}
