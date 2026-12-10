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
import { ASSET_FORMAT, ASSET_VERSION, applyOperations, assetReport, mergeSelfIntersection, summarizeSelfIntersection, validateAsset, validateOperations } from '../../shared/mesh/asset.js';
import { checkMesh } from '../../shared/mesh/check.js';
import { MeshInputError, parseMesh } from '../../shared/mesh/formats.js';
import { selfIntersections } from '../../shared/mesh/intersect.js';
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
 * 自己交差の検査の結果（report.selfIntersection の形。pairs は最大 100 組で 1 件 数 KB）を持っておく件数。キーは組み立て結果と同じ
 * （元のメッシュの sha256, 操作一覧の JSON）。組み立て結果（2 件）より多く持ち、操作を行き来しても重い検査をやり直さない。
 */
export const SELF_INTERSECT_CACHE_ENTRIES = 32;

export class GenJobs {
  /**
   * @param {object} deps
   * @param {import('node:sqlite').DatabaseSync} deps.db
   * @param {import('../budget.js').Budget} deps.budget
   * @param {{timeoutMs: number, providerCapUsd: number}} deps.gen config.gen
   * @param {{name: string, build: number[]}} deps.printer
   * @param {Array<{descriptor: object, generate?: Function}>} deps.providers
   * @param {(mesh: {v: number[][], f: number[][]}) => object} [deps.selfIntersect] 自己交差の検査（既定は selfIntersections を既定の上限で。
   *   テストが小さな上限を注入するためのもの。上限を外す（Infinity）関数は渡さない）
   */
  constructor({ db, budget, gen, printer, providers, now = () => new Date(), selfIntersect = (mesh) => selfIntersections(mesh) }) {
    Object.assign(this, { db, budget, gen, printer, providers, now, selfIntersect });
    this.running = false;
    this.meshes = new Map(); // 読み取り済みの元メッシュ（sha256 → mesh）。直近の数個だけ持つ
    this.builds = new Map(); // 組み立て結果（キー → {mesh, steps, report}）。直近の BUILD_CACHE_ENTRIES 件だけ持つ
    this.intersections = new Map(); // 自己交差の検査の結果（キー → 要約）。直近の SELF_INTERSECT_CACHE_ENTRIES 件だけ持つ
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

      // プロバイダーの出力は信頼しない: 形式・大きさ・数値を検証してから保存する。壊れていれば、ジョブは失敗（費用は発生済み）。
      let parsed;
      try {
        if (!(result?.bytes instanceof Uint8Array)) throw new MeshInputError('malformed', '生成結果にメッシュが含まれていません。');
        parsed = parseMesh(result.bytes);
      } catch (error) {
        if (!(error instanceof MeshInputError)) throw error;
        return finish({ status: 'failed', model, cost_usd: actual, cost_estimated: costEstimated ? 1 : 0, error_code: 'invalid_output', error_message: `生成結果を読み込めませんでした（${error.message}）` });
      }
      const check = checkMesh(parsed.mesh);
      const sha256 = createHash('sha256').update(result.bytes).digest('hex');
      const license = typeof result.license === 'string' ? result.license.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200) : null;
      const validated = validateAsset({
        format: ASSET_FORMAT,
        version: ASSET_VERSION,
        name: (text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, NAME_MAX).toWellFormed().trim()) || '自由造形',
        material: 'PLA',
        color: COLORS[0].hex,
        source: { tier: descriptor.tier, provider: descriptor.id, model, mock: descriptor.mock, prompt: text, image: hasImage, jobId: id, createdAt, costUsd: actual, license },
        original: { sha256, format: parsed.format, bytes: result.bytes.byteLength, vertices: check.vertices, triangles: check.triangles, size: check.dimensions },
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
      this.#remember(sha256, parsed.mesh);
      const note = [typeof result.note === 'string' ? result.note.slice(0, 300) : null, ...parsed.notes].filter(Boolean).join('\n') || null;
      return finish({ status: 'succeeded', model, cost_usd: actual, cost_estimated: costEstimated ? 1 : 0, asset_id: assetId, note });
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

  /**
   * 組み立てたメッシュの自己交差を調べ、レポートへ合流させる。閉じた形（watertight）のときだけ調べる（閉じていない形は、既存の
   * 問題で書き出しが止まるので調べず、「自己交差」は未検証に残る）。結果は同じキーでは同じ（決定論的）なので持っておく
   * （大きさの上限超えなど、検査器が返した invalid も同じ形なら同じなので持っておく）。
   * 同じプロセスで同期に走らせる（上限の 40 万面で数秒。別のプロセスへ移すのは別の変更）。検査器が想定外の例外を投げたら
   * invalid（reason 'error'。検査できなかったので書き出しを止める）。例外の文は応答に出さない。
   * @returns {{report: object, retry: boolean}} retry: 例外で調べられなかった（結果を持っておかず、次に使うときに調べ直す）
   */
  #withSelfIntersection(key, mesh, report) {
    if (report.check?.watertight !== true) return { report, retry: false };
    let summary = this.intersections.get(key);
    if (summary) {
      this.intersections.delete(key);
    } else {
      try {
        summary = summarizeSelfIntersection(this.selfIntersect(mesh));
      } catch {
        // 想定外の例外（メモリ不足など、一時的かもしれない）は持っておかない。次に使うときに調べ直す
        return { report: mergeSelfIntersection(report, { status: 'invalid', reason: { code: 'error' } }), retry: true };
      }
    }
    this.intersections.set(key, summary);
    while (this.intersections.size > SELF_INTERSECT_CACHE_ENTRIES) this.intersections.delete(this.intersections.keys().next().value);
    return { report: mergeSelfIntersection(report, summary), retry: false };
  }

  /**
   * 組み立て結果として持っておく形。検査器の例外で調べられなかったときは、自己交差を合流させる前のレポート（base）も持ち、
   * 次に使うときに検査だけやり直す（操作の適用・ほかの検査はやり直さない）。
   */
  #entry(key, mesh, steps, base) {
    const { report, retry } = this.#withSelfIntersection(key, mesh, base);
    return { mesh, steps, report, base: retry ? base : null };
  }

  /**
   * 操作を適用したメッシュと、その検査結果（自己交差の検査を含む）。同じ元のメッシュ・同じ操作一覧の結果は持っておいたものを返す
   * （返すメッシュ・検査結果は共有なので、呼び出し側で書き換えない）。
   */
  build(id) {
    const { row, asset } = this.#assetRow(id);
    const key = GenJobs.#buildKey(asset);
    let entry = this.builds.get(key);
    if (entry && entry.base) {
      // 前回は検査器の例外で調べられなかった: 自己交差の検査だけやり直す
      entry = this.#entry(key, entry.mesh, entry.steps, entry.base);
    } else if (!entry) {
      const { mesh, steps } = applyOperations(this.#original(asset.original.sha256), asset.operations);
      entry = this.#entry(key, mesh, steps, assetReport(asset, mesh, this.printer, steps));
    }
    this.#keepBuild(key, entry); // 最近使ったものとして残す
    return { id, asset, mesh: entry.mesh, steps: entry.steps, report: entry.report, updatedAt: row.updated_at };
  }

  view(id) {
    const { asset, steps, report, updatedAt } = this.build(id);
    return { id, asset, steps, report, updatedAt };
  }

  /**
   * 操作の一覧を置き換える（向き・大きさ・修復・平坦化・穴あけ。生成はやり直さない。空にすれば元のメッシュに戻る）。
   * 適用してみて成立しない一覧（閉じていない形への穴あけ、形に当たらない穴など）は保存しない。
   */
  setOperations(id, input) {
    const { asset } = this.#assetRow(id);
    const operations = validateOperations(input);
    if (!operations.ok) throw new AppError(400, 'invalid_request', operations.message);
    const next = { ...asset, operations: operations.operations };
    let applied;
    try {
      applied = applyOperations(this.#original(asset.original.sha256), next.operations);
    } catch (error) {
      throw new AppError(400, 'invalid_request', error.message);
    }
    const key = GenJobs.#buildKey(next);
    // 自己交差の検査まで終えたレポートを作ってから保存する（この応答・続く preview・書き出しが同じ判定になる）。
    // レポートは DB に保存しない（表示・書き出しのたびに、組み立て結果のキャッシュか、作り直したものを使う）。
    // 検査できなかった（invalid）一覧も保存する（found と同じく、保存はできて書き出しだけが止まる。応答の report で伝える）。
    const entry = this.#entry(key, applied.mesh, applied.steps, assetReport(next, applied.mesh, this.printer, applied.steps));
    const updatedAt = this.now().toISOString();
    this.db.prepare('UPDATE mesh_assets SET doc_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), updatedAt, id);
    // 大きなメッシュでは適用に数秒かかるので、保存のために適用した結果をそのまま返し、続く表示・書き出しのために持っておく。
    this.#keepBuild(key, entry);
    return { id, asset: next, steps: applied.steps, report: entry.report, updatedAt };
  }
}
