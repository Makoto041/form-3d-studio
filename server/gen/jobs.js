// 自由造形の生成ジョブ。プロバイダーを 1 回呼び、返ってきたメッシュを不信入力として検証して、アセットとして保存する。
//
// 費用に関する規則（有料の方式）:
//   - 開始には、その 1 回に対する承認（方式の名前と上限額）が要る。承認が無ければ始めない。自動での切り替えも再試行もしない。
//   - 呼ぶ前に、最大の費用を予約として書き込む（全体の月間予算と、方式ごとの上限を同じトランザクションで確かめる）。
//   - 同じ冪等キーの依頼は、最初のジョブを返すだけで、もう一度は呼ばない（通信の再送や二重タップで二重に課金されない）。
//   - 失敗しても費用が発生し得る。プロバイダーが「課金なし」と明示したとき以外は、最大の費用を使ったものとして記録する。
//   - 時間切れは、相手側で処理が続いている可能性があるので、最大の費用で記録する。
//   - 途中でプロセスが止まったジョブは、起動時に「中断」として閉じる（予約は最大の費用のまま残る）。
import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';
import { classifyIntent } from '../../shared/gen/intent.js';
import { describeProvider } from '../../shared/gen/providers.js';
import { paidBlocker, providerFits, routeGeneration, validApproval } from '../../shared/gen/router.js';
import { ASSET_FORMAT, ASSET_VERSION, mergeSelfIntersection, summarizeSelfIntersection, validateAsset, validateOperations } from '../../shared/mesh/asset.js';
import { MESH_LIMITS, parseMesh } from '../../shared/mesh/formats.js';
import { selfIntersections } from '../../shared/mesh/intersect.js';
import { packMesh, unpackMesh } from '../../shared/mesh/pack.js';
import { buildAsset, encodeAssetMesh, exportRefusal, ingestMesh } from '../../shared/mesh/pipeline.js';
import { runTask } from './tasks.js';
import { COLORS, NAME_MAX, PROMPT_MAX } from '../../shared/spec.js';

const KEY = /^[A-Za-z0-9_-]{8,64}$/;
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
/** 取り込みを 1 回だけやり直す、中身と関係のない一時的な失敗。待ちは短い固定値。 */
const INGEST_RETRY_CODES = new Set(['task_busy', 'task_crashed']);
const INGEST_RETRY_WAIT_MS = 200;

export class GenJobs {
  /**
   * @param {object} deps
   * @param {import('node:sqlite').DatabaseSync} deps.db
   * @param {import('../budget.js').Budget} deps.budget
   * @param {{timeoutMs: number, providerCapUsd: number}} deps.gen config.gen
   * @param {{name: string, build: number[]}} deps.printer
   * @param {Array<{descriptor: object, generate?: Function}>} deps.providers
   * @param {{run: Function}} [deps.tasks] タスクのプール（server/tasks/pool.js）。渡すと、取り込み・組み立て・自己交差の検査・書き出しを
   *   子プロセスで行う（製品の起動は必ず渡す）。無いときは同じプロセスで実行する（プールを使わない構成と単体の試験のため）。
   *   プールが使えないとき（task_unlimited など）に同じプロセスへ黙って切り替えることはしない（エラーか、書き出せないレポートを返す）。
   */
  constructor({ db, budget, gen, printer, providers, tasks = null, now = () => new Date() }) {
    Object.assign(this, { db, budget, gen, printer, providers, tasks, now });
    this.pending = new Map(); // 実行中の組み立て・書き出し（キー → Promise）。同じキーは同時に 1 回だけ実行する
    this.serial = new Map(); // 資産ごとの操作の置き換えの直列化（id → 最後の Promise）
    this.running = false;
    this.meshes = new Map(); // 読み取り済みの元メッシュ（sha256 → mesh）。直近の数個だけ持つ
    this.builds = new Map(); // 組み立て結果（キー → {mesh, steps, report, base}）。直近の BUILD_CACHE_ENTRIES 件だけ持つ
    this.intersections = new Map(); // 自己交差の検査の結果（形の指紋 → 要約）。直近の SELF_INTERSECT_CACHE_ENTRIES 件だけ持つ
    // 自己交差の検査を行えなかった形（形の指紋 → 理由のコード）。結果としては使わない（書き出しを止める理由を、再検査しない要求で同じに返すためだけ）。
    this.uncheckedShapes = new Map();
    // 前回の起動中に終わらなかったジョブを閉じる。予約した費用は最大のまま残す（過小に計上しない）。
    this.db.prepare("UPDATE gen_jobs SET status = 'failed', error_code = 'interrupted', error_message = ?, finished_at = ? WHERE status = 'running'")
      .run('サーバーが止まったため、生成は完了しませんでした。有料の方式では、費用が発生している可能性があります。', this.now().toISOString());
  }

  descriptors() {
    return this.providers.map((provider) => provider.descriptor);
  }

  /** ルーターに渡す予算の残り（全体と、有料の方式ごと）。 */
  budgetView() {
    const status = this.budget.status();
    const providerRemainingUsd = {};
    for (const descriptor of this.descriptors()) {
      if (descriptor.paid) providerRemainingUsd[descriptor.id] = Math.max(0, this.gen.providerCapUsd - this.budget.providerSpentUsd(descriptor.id));
    }
    return { remainingUsd: status.remainingUsd, providerRemainingUsd };
  }

  /** どの方式で作るかの提案。費用は発生せず、外部へも何も送らない。 */
  plan({ prompt, hasImage, preference, approval }) {
    const intent = classifyIntent(prompt, { hasImage });
    const route = routeGeneration({ intent, hasImage, providers: this.descriptors(), budget: this.budgetView(), approval, preference });
    return { intent, route, providers: this.descriptors().map(describeProvider), intentBy: 'mock-rules' };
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
      assetId: row.asset_id,
      note: row.note,
      error: row.error_code ? { code: row.error_code, message: row.error_message } : null,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    };
  }

  get(id) {
    return this.#job(this.db.prepare('SELECT * FROM gen_jobs WHERE id = ?').get(id));
  }

  /**
   * ジョブを始めて、終わるまで待つ。
   * @param {{prompt: string, image: object|null, providerId: string, approval: object|null, idempotencyKey: string}} input
   * @returns {Promise<{job: object, replayed: boolean}>}
   */
  async start({ prompt, image, providerId, approval, idempotencyKey }) {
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
      return { job: this.#job(existing), replayed: true };
    }

    const provider = this.providers.find((entry) => entry.descriptor.id === providerId);
    if (!provider) throw new AppError(404, 'unknown_provider', '指定の生成方式が見つかりません。');
    const { descriptor } = provider;
    if (descriptor.output !== 'mesh' || !provider.generate) throw new AppError(400, 'invalid_request', '精密設計は /api/generate を使います。');

    let estimate = 0;
    if (descriptor.paid) {
      // 有料の方式: この 1 回に対する承認が必須。規則はルーターと同じ関数で判定する。
      if (!validApproval(approval) || approval.providerId !== descriptor.id) {
        throw new AppError(403, 'approval_required', `${descriptor.label} は 1 回ごとに費用がかかるため、費用の見積もりを確認して承認した場合にだけ実行します。`);
      }
      const blocked = paidBlocker(descriptor, { hasImage, budget: this.budgetView(), limitUsd: approval.maxUsd });
      if (blocked) throw new AppError(blocked.code === 'over_approved' ? 403 : 402, blocked.code, blocked.message);
      estimate = descriptor.costUsd;
    } else if (!providerFits(descriptor, hasImage)) {
      throw new AppError(409, 'provider_unavailable', descriptor.available ? 'この方式は、参考画像のある依頼だけを受け付けます。' : descriptor.unavailableReason);
    }
    if (this.running) throw new AppError(429, 'busy', '前の生成が終わっていません。少し待ってください。');
    this.running = true;
    try {
      // 呼ぶ前に、最大の費用を予約として書き込む（上限を超えるなら、ここで止まって何も呼ばない）。
      const reservation = descriptor.paid
        ? this.budget.reserve({ provider: descriptor.id, model: 'pending', worstCaseUsd: estimate, providerCapUsd: this.gen.providerCapUsd })
        : null;
      const id = randomUUID();
      const createdAt = this.now().toISOString();
      this.db.prepare('INSERT INTO gen_jobs (id, idempotency_key, provider, tier, status, prompt, has_image, image_sha256, estimated_usd, cost_usd, cost_estimated, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, idempotencyKey, descriptor.id, descriptor.tier, 'running', text, hasImage ? 1 : 0, imageSha256, estimate, estimate, descriptor.paid ? 1 : 0, createdAt);
      const finish = (fields) => {
        const row = { model: null, cost_usd: 0, cost_estimated: 0, asset_id: null, note: null, error_code: null, error_message: null, ...fields };
        this.db.prepare('UPDATE gen_jobs SET status = ?, model = ?, cost_usd = ?, cost_estimated = ?, asset_id = ?, note = ?, error_code = ?, error_message = ?, finished_at = ? WHERE id = ?')
          .run(row.status, row.model, row.cost_usd, row.cost_estimated, row.asset_id, row.note, row.error_code, row.error_message, this.now().toISOString(), id);
        return { job: this.get(id), replayed: false };
      };
      const settle = (entry) => {
        if (reservation !== null) this.budget.settle(reservation, entry);
        else this.budget.record({ provider: descriptor.mock ? 'mock' : descriptor.id, model: entry.model ?? 'unknown', ...entry });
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
      const actual = descriptor.paid && typeof result?.costUsd === 'number' && Number.isFinite(result.costUsd) && result.costUsd >= 0 ? result.costUsd : estimate;
      const costEstimated = descriptor.paid && actual === estimate && !(typeof result?.costUsd === 'number');
      const model = typeof result?.model === 'string' && result.model ? result.model.slice(0, 80) : 'unknown';
      settle({ model, costUsd: actual, estimated: costEstimated, status: 'ok' });
      if (reservation !== null) this.db.prepare('UPDATE usage SET model = ? WHERE id = ?').run(model, reservation);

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
        if (parsed.mesh) this.#remember(sha256, parsed.mesh);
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

  #remember(sha256, mesh) {
    this.meshes.delete(sha256);
    this.meshes.set(sha256, mesh);
    while (this.meshes.size > 3) this.meshes.delete(this.meshes.keys().next().value);
  }

  #original(sha256) {
    const cached = this.meshes.get(sha256);
    if (cached) return cached;
    const row = this.db.prepare('SELECT data FROM mesh_originals WHERE sha256 = ?').get(sha256);
    if (!row) throw new AppError(500, 'asset_broken', '元のメッシュが見つかりません。');
    // 保存してあるデータも、読み直すたびに同じ検証を通す。
    const { mesh } = parseMesh(new Uint8Array(row.data));
    this.#remember(sha256, mesh);
    return mesh;
  }

  #assetRow(id) {
    const row = this.db.prepare('SELECT * FROM mesh_assets WHERE id = ?').get(id);
    if (!row) throw new AppError(404, 'not_found', 'アセットが見つかりません。');
    const validated = validateAsset(JSON.parse(row.doc_json));
    if (!validated.ok) throw new AppError(500, 'asset_broken', '保存されているアセットが不正です。');
    return { row, asset: validated.asset };
  }

  static #buildKey(asset) {
    return `${asset.original.sha256}\n${JSON.stringify(asset.operations)}`;
  }

  #keepBuild(key, entry) {
    this.builds.delete(key);
    this.builds.set(key, entry);
    while (this.builds.size > BUILD_CACHE_ENTRIES) this.builds.delete(this.builds.keys().next().value);
  }

  /** 生成結果の取り込み。タスクがあれば子プロセスで読み取り・検査する（親では parse しないので mesh は無い）。 */
  async #ingest(bytes) {
    if (!this.tasks) return ingestMesh(bytes);
    // 子へ送る前の検査（同じ文言）。Uint8Array でない・大きすぎるものは送らない。
    if (!(bytes instanceof Uint8Array)) return ingestMesh(bytes);
    if (bytes.byteLength > MESH_LIMITS.maxBytes) return { ok: false, message: `データが大きすぎます（上限 ${Math.round(MESH_LIMITS.maxBytes / 1024 / 1024)}MB）。` };
    // 一時的な理由（混雑・子の異常終了）で失敗したときだけ、1 回だけ再試行する（プロバイダーは呼び直さない）。
    // 時間切れ・メモリ超過は中身に関係するので再試行しない。再試行しても失敗したら、そのエラーを投げる。
    let out;
    try {
      out = await runTask(this.tasks, 'asset.ingest', { bytes });
    } catch (error) {
      if (!(error instanceof AppError) || !INGEST_RETRY_CODES.has(error.code)) throw error;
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

  /** 子プロセスで組み立てる。結果は不信入力として検査する（unpackMesh）。{rejected} は呼び出し側が文言を決める。 */
  async #buildInChild(asset, { onUnreadable } = {}) {
    let bytes;
    try {
      bytes = this.#originalBytes(asset.original.sha256);
    } catch (error) {
      throw onUnreadable ? onUnreadable(error) : error;
    }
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
  // 「自己交差」は未検証に残る）。プールがあれば子プロセスのタスク mesh.selfIntersections で調べ、結果は親で
  // mergeSelfIntersection（shared/mesh/asset.js）に通してレポートへ合流させる。親で検査器を走らせることはしない
  // （プールが使えない・失敗したときに同じプロセスへ切り替えない）。
  // 検査を行えなかった（時間切れ・メモリ不足・異常終了・混雑・例外など）ときは、invalid（reason.code にタスクのエラーのコード）として
  // 合流させ、書き出しを止める。その結果は検査の結果としては持たず、組み立て結果には合流させる前のレポート（base）を残す。
  // 検査をやり直すのは、利用者の操作に当たる要求（GET /assets/:id〔開き直す〕・PUT〔操作の変更〕・書き出し）だけ。
  // 表示専用の preview（画面が PUT や生成の直後に自動で送る）はやり直さず、同じ理由の invalid をそのまま返す（自動の再試行をしない）。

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
   * 検査を行えなかった組み立て結果（書き出せない）。base を残し、利用者の操作に当たる要求で検査だけやり直す。
   * 理由のコードは形の指紋ごとに覚え、再検査しない要求（preview）では、組み立て結果から落ちたあとも同じ理由を返す。
   */
  #unchecked(mesh, steps, base, digest, code) {
    this.uncheckedShapes.delete(digest);
    this.uncheckedShapes.set(digest, code);
    while (this.uncheckedShapes.size > SELF_INTERSECT_CACHE_ENTRIES) this.uncheckedShapes.delete(this.uncheckedShapes.keys().next().value);
    return { mesh, steps, report: mergeSelfIntersection(base, { status: 'invalid', reason: { code } }), base, digest };
  }

  /**
   * 検査の前段。閉じていない形は検査せず、持っておいた結果があればそれを合流させて、組み立て結果を返す（{entry}）。
   * recheck が false（表示専用の preview）で、前に検査を行えなかった形なら、検査せずに同じ理由の invalid を返す。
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

  /** プールなし（同じプロセスの構成）。ほかの処理と同じく同期で調べる。想定外の例外は invalid（reason 'error'）。 */
  #withSelfIntersectionLocal(mesh, steps, base, recheck = true) {
    const plan = this.#prepare(mesh, null, steps, base, recheck);
    if (plan.entry) return plan.entry;
    let result;
    try {
      result = selfIntersections(mesh);
    } catch {
      return this.#unchecked(mesh, steps, base, plan.digest, 'error');
    }
    return this.#checked(mesh, steps, base, plan.digest, result);
  }

  /** プールあり（製品）。子プロセスのタスクで調べる。タスクの失敗はタスクのエラーのコード（task_*）の invalid にする（例外の文は出さない）。 */
  async #withSelfIntersection(mesh, packed, steps, base, recheck = true) {
    const plan = this.#prepare(mesh, packed, steps, base, recheck);
    if (plan.entry) return plan.entry;
    let result;
    try {
      result = await runTask(this.tasks, 'mesh.selfIntersections', { mesh: plan.shape });
    } catch (error) {
      const code = error instanceof AppError && typeof error.code === 'string' ? error.code : 'error';
      return this.#unchecked(mesh, steps, base, plan.digest, code);
    }
    return this.#checked(mesh, steps, base, plan.digest, result);
  }

  /**
   * 操作を適用したメッシュと、その検査結果（自己交差の検査を含む）。同じ元のメッシュ・同じ操作一覧の結果は持っておいたものを返す
   * （返すメッシュ・検査結果は共有なので、呼び出し側で書き換えない）。
   * タスク（プール）があるときは Promise を返し、同じキーの組み立ては同時に 1 回だけ子で行う。無いときは同期で結果を返す
   * （呼び出し側は await する。単体の試験が同期の戻り値を使うので、無いときの形は変えない）。
   * @param {{recheck?: boolean}} [options] recheck: 前に自己交差の検査を行えなかった形なら、検査をやり直す。既定は false（表示専用の preview。
   *   画面が自動で送るので、やり直さずに同じ理由の invalid を返す）。開き直す（view）・書き出し（export）は true。
   * @returns {{id, asset, mesh, steps, report, updatedAt} | Promise<{id, asset, mesh, steps, report, updatedAt}>}
   */
  build(id, { recheck = false } = {}) {
    const { row, asset } = this.#assetRow(id);
    const result = (entry) => ({ id, asset, mesh: entry.mesh, steps: entry.steps, report: entry.report, updatedAt: row.updated_at });
    const built = this.#built(asset, recheck);
    return this.tasks ? built.then(result) : result(built);
  }

  /**
   * 検証済みの資産の組み立て結果 {mesh, steps, report, base, digest}。前回、自己交差の検査を行えなかったもの（base あり）は、
   * recheck のときだけ検査をやり直し、そうでなければそのまま（同じ理由の invalid）返す。タスクがあるときは Promise、無いときは同期。
   */
  #built(asset, recheck) {
    const key = GenJobs.#buildKey(asset);
    const entry = this.builds.get(key);
    if (!this.tasks) {
      let made = entry;
      if (made?.base && recheck) {
        made = this.#withSelfIntersectionLocal(made.mesh, made.steps, made.base);
      } else if (!made) {
        const built = buildAsset(this.#original(asset.original.sha256), asset, this.printer);
        // 保存済みの一覧は保存のときに適用できたもの（決定論的）なので、ここで適用できないのは内部の誤り（500）。
        if (built.rejected !== undefined) throw new Error(built.rejected);
        made = this.#withSelfIntersectionLocal(built.mesh, built.steps, built.report, recheck);
      }
      this.#keepBuild(key, made); // 最近使ったものとして残す
      return made;
    }
    if (entry && (!entry.base || !recheck)) {
      this.#keepBuild(key, entry); // 最近使ったものとして残す
      return Promise.resolve(entry);
    }
    return this.#once(`build\n${key}\n${recheck}`, async () => {
      const cached = this.builds.get(key);
      if (cached && (!cached.base || !recheck)) return cached;
      let made;
      if (cached) {
        made = await this.#withSelfIntersection(cached.mesh, null, cached.steps, cached.base);
      } else {
        const built = await this.#buildInChild(asset);
        if (built.rejected !== undefined) throw new Error(built.rejected);
        if (built.broken !== undefined) throw new Error(built.broken);
        made = await this.#withSelfIntersection(built.mesh, built.packed, built.steps, built.report, recheck);
      }
      this.#keepBuild(key, made);
      return made;
    });
  }

  /** 資産を開く（GET /assets/:id）。利用者が開き直す操作に当たるので、前に検査を行えなかった形は検査をやり直す。 */
  view(id) {
    const shape = ({ asset, steps, report, updatedAt }) => ({ id, asset, steps, report, updatedAt });
    const built = this.build(id, { recheck: true });
    return this.tasks ? built.then(shape) : shape(built);
  }

  /**
   * 書き出し（STL / GLB）。検査で「問題」のあるもの（自己交差の検査を行えなかったものを含む）は 422 not_exportable。
   * バイト列を返すのはここだけ。タスクがあるときは、親が組み立て結果（自己交差を合流させたレポート）で関門を確かめてから、
   * asset.export に自己交差の検査の結果を渡す。子は自分で組み立て直したレポートにその結果を合流させ、関門を通ったときだけバイト列を返す
   * （閉じた形で結果が無ければ書き出さない。shared/mesh/pipeline.js の gatedReport）。タスクが無いときは同期で返す。
   * @returns {{asset: object, data: Uint8Array} | Promise<{asset: object, data: Uint8Array}>}
   */
  export(id, format) {
    const refuse = (report) => {
      const refusal = exportRefusal(report);
      if (refusal) throw new AppError(422, 'not_exportable', refusal.message, { blocking: refusal.blocking });
    };
    if (!this.tasks) {
      const built = this.build(id, { recheck: true });
      refuse(built.report);
      return { asset: built.asset, data: new Uint8Array(encodeAssetMesh(built.asset, built.mesh, format)) };
    }
    const { asset } = this.#assetRow(id);
    return this.#built(asset, true).then((entry) => {
      refuse(entry.report);
      const selfIntersection = entry.report.selfIntersection ?? null;
      const shape = entry.digest ?? null; // 検査した形の指紋。子は組み立て直した形の指紋と比べ、違えば書き出さない
      // キーは書き出しの結果を決めるものすべて（名前・色などの検証済みの資産全体、形式、プリンター、自己交差の検査の結果と形の指紋）。組み立てのキーより広い。
      return this.#once(`export\n${format}\n${JSON.stringify(this.printer)}\n${JSON.stringify(asset)}\n${JSON.stringify(selfIntersection)}\n${shape}`, async () => {
        const bytes = this.#originalBytes(asset.original.sha256);
        return runTask(this.tasks, 'asset.export', { bytes, asset, printer: this.printer, format, selfIntersection, shape });
      });
    }).then((out) => {
      if (out?.notExportable) throw new AppError(422, 'not_exportable', String(out.notExportable.message), { blocking: out.notExportable.blocking });
      if (typeof out?.broken === 'string') throw new Error(out.broken);
      if (typeof out?.rejected === 'string') throw new Error(out.rejected);
      if (!(out?.bytes instanceof Uint8Array)) throw new Error('書き出しの結果が不正です。');
      return { asset, data: out.bytes };
    });
  }

  /**
   * 操作の一覧を置き換える（向き・大きさ・修復・平坦化・穴あけ。生成はやり直さない。空にすれば元のメッシュに戻る）。
   * 適用してみて成立しない一覧（閉じていない形への穴あけ、形に当たらない穴など）は保存しない。
   * タスクがあるときは Promise を返し、同じ資産への置き換えは直列に行う。無いときは同期で結果を返す。
   */
  setOperations(id, input) {
    if (!this.tasks) return this.#setOperationsLocal(id, input);
    const previous = this.serial.get(id) ?? Promise.resolve();
    const run = previous.then(() => this.#setOperationsInChild(id, input));
    const tail = run.catch(() => {});
    this.serial.set(id, tail);
    tail.then(() => { if (this.serial.get(id) === tail) this.serial.delete(id); });
    return run;
  }

  #nextAsset(id, input) {
    const { asset } = this.#assetRow(id);
    const operations = validateOperations(input);
    if (!operations.ok) throw new AppError(400, 'invalid_request', operations.message);
    return { asset, next: { ...asset, operations: operations.operations } };
  }

  /**
   * 自己交差の検査まで終えた組み立て結果（entry）で、操作の一覧を保存する（この応答・続く preview・書き出しが同じ判定になる）。
   * レポートは DB に保存しない。found・invalid（検査を行えなかった場合を含む）の一覧も保存する（書き出しだけが止まる。応答の report で伝える）。
   */
  #saveOperations(id, next, entry) {
    const updatedAt = this.now().toISOString();
    this.db.prepare('UPDATE mesh_assets SET doc_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), updatedAt, id);
    // 大きなメッシュでは適用に数秒かかるので、保存のために適用した結果をそのまま返し、続く表示・書き出しのために持っておく。
    this.#keepBuild(GenJobs.#buildKey(next), entry);
    return { id, asset: next, steps: entry.steps, report: entry.report, updatedAt };
  }

  #setOperationsLocal(id, input) {
    const { asset, next } = this.#nextAsset(id, input);
    let original;
    try {
      original = this.#original(asset.original.sha256);
    } catch (error) {
      throw new AppError(400, 'invalid_request', error.message); // 既存の挙動のまま（元のメッシュを読めないときも 400）
    }
    const applied = buildAsset(original, next, this.printer);
    if (applied.rejected !== undefined) throw new AppError(400, 'invalid_request', applied.rejected);
    return this.#saveOperations(id, next, this.#withSelfIntersectionLocal(applied.mesh, applied.steps, applied.report));
  }

  async #setOperationsInChild(id, input) {
    const { next } = this.#nextAsset(id, input);
    // 既存の挙動のまま（元のメッシュを読めないときも 400）
    const applied = await this.#buildInChild(next, { onUnreadable: (error) => new AppError(400, 'invalid_request', error.message) });
    if (applied.broken !== undefined) throw new AppError(400, 'invalid_request', applied.broken);
    if (applied.rejected !== undefined) throw new AppError(400, 'invalid_request', applied.rejected);
    return this.#saveOperations(id, next, await this.#withSelfIntersection(applied.mesh, applied.packed, applied.steps, applied.report));
  }
}
