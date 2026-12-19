// 自由造形の API（/api/gen/...）。app.js からは、この 1 つの関数だけを呼ぶ。
//
//   GET  /api/gen/providers              使える生成方式と、予算の残り
//   POST /api/gen/plan                   どの方式で作るかの提案（費用なし。外部へは何も送らない）
//   POST /api/gen/quotes                 有料の方式の見積もりを発行する（本文 { prompt, providerId, imageSha256?: null|64桁16進 }。201 { quote }。期限つき・一回限り・指示と参考画像の識別・方式・上限額に結び付く。
//                                        費用は発生せず、外部へも送らない。エラー: 400 invalid_request / 404 unknown_provider / 409 not_paid・provider_unavailable / 403 not_needed / 402 over_budget・over_provider_cap・cost_unknown / 429 daily_limit・too_many_quotes）
//   POST /api/gen/quotes/void            見積もりの取り消し（本文 { idempotencyKey, quoteId }。利用者の明示的な書き込み。冪等キー・見積もり ID・主体が一致するときだけ、BEGIN IMMEDIATE の中で取り消す。200 { voided: true, replayed }。
//                                        すでにジョブがあれば 409 job_exists と { job }（取り消しで隠さない）。エラー: 400 invalid_request / 403 quote_mismatch / 404 quote_invalid〔未実行とは断定しない〕/ 409 idempotency_conflict・job_exists / 503 busy_db）
//   POST /api/gen/jobs                   自由造形の生成を 1 回実行する（有料の方式は、その 1 回の承認が必須。承認は { quoteId, providerId, maxUsd }。
//                                        エラー: 403 approval_required・quote_invalid・quote_expired・quote_mismatch / 409 quote_used・quote_voided・quote_superseded / 402 over_budget・over_provider_cap・cost_unknown / 403 over_approved / 429 daily_limit・busy）
//   GET  /api/gen/jobs?idempotencyKey=K&quoteId=Q  承認つきの実行の照合（読むだけ。書き込み・組み立て・検査をしない）。両方が一致するジョブを { job }（GET /jobs/:id と同じ形）で返す。
//                                        無ければ 404 no_job（その承認での実行は記録されていない）。クエリはこの 2 つを 1 つずつだけ（未知・重複・形式違いは 400）
//   GET  /api/gen/jobs/:id               ジョブの状態と費用
//   GET  /api/gen/assets?limit=N         アセットの一覧（{ assets, more }。limit は 1〜100 の整数で既定 50。更新の新しい順）。読むだけ（組み立て・検査・タスク・書き込みをしない）。読めない行は { id, broken: true }
//   GET  /api/gen/assets/:id             アセット（来歴・操作・検査結果・version〔確定版か下書きか〕）。いまの状態を読むだけ（画面の自動の同期・
//                                        保存の失敗の後の確認）。前に失敗した組み立て・自己交差の検査はやり直さない
//   GET  /api/gen/assets/:id?recheck=1   利用者が開き直す・もう一度確かめる明示的な操作。前に失敗した組み立て・検査をやり直す（メモリだけ。DB は書かない。確定版は書かない）
//   POST /api/gen/assets/:id/confirm     確定版にする（本文 { token }。token は GET の応答の version.token。確かめた版と違えば 409）。検査をやり直し、関門を通れば確定版を書く（通らなければ 422 not_exportable）。別の保存が入っていれば 409 conflict。応答は GET と同じ { asset }
//   POST /api/gen/assets/:id/save        確定版を作品の版として保存する（本文 { token, workId: null|uuid, baseSeq? }。新規 201・同じ内容の再送 200。確定版でなければ 422 not_confirmed、関門で拒否なら 422 not_exportable、token・baseSeq が古ければ 409）。1 資産 = 1 作品（その資産の作品が別の token で既にあれば、workId: null は 409 work_exists）。restate（任意。409 version_mismatch の error.details.restate.key をそのまま返す 64 桁の 16 進。workId と baseSeq が必須）で、同じ token の上に shape・check・printer だけが違う版を積む（201。再送は 200。合わなければ 409 restate_stale / conflict。3 種類の外の違いは 409 version_mismatch、形式不正は 400、版が読めなければ 500。ほかは通常の保存と同じ: 422 not_confirmed / not_exportable、原本が壊れていれば 500 asset_broken、時間切れは 504 task_timeout）
//   GET  /api/gen/mesh-works?limit=N[&asset=<uuid>]  メッシュ作品の一覧（{ works, more }。limit は assets と同じ。asset は 0〜1 個の uuid）。読むだけ。asset（資産の文書）・shape は含めない。読めない行は { id, broken: true }
//   GET  /api/gen/mesh-works/:id         メッシュ作品 1 件（版は seq の降順で最大 100 件の要約。読めない版は { id, seq, broken: true }）。設計の作品の id は 404
//   GET  /api/gen/mesh-works/:id/versions/:vid  版 1 件（asset を含む。save の応答の version と同じ形）。別の作品の版は 404、読めなければ 500 version_broken
//   PUT  /api/gen/assets/:id/operations  大きさ・向きの操作を置き換える（生成はやり直さない。baseToken（必須）が古い版なら 409、無い・形式不正は 400）。関門を通れば確定版、通らなければ未確定の下書きとして保存する
//   GET  /api/gen/assets/:id/preview     表示専用のメッシュ（{v,f}）。いまの状態を読むだけ（失敗した組み立て・検査はやり直さない）。displayOnly: true。書き出せるか（exportable）・大きさ（sized / unit）は別の値で返す。DB には書かない（メモリ上の組み立て結果のキャッシュは更新する）。面 15 万・頂点 45 万を超えると 422 preview_too_large。応答は圧縮・条件付き取得なし。画面側は、渡す前に v / f の形を確かめ、unit が null のときは mm の目盛りを見せず、寸法を座標から計算しない
//   GET  /api/gen/assets/:id/model.stl|glb[?token=<version.token>]  書き出し（検査で止めるべきものは 422）。token（任意・画面は必ず付ける）がファイルの元にした版と違えば 409。応答ヘッダー X-Form-Asset-Token に実際に使った版。DB は書かない（確定版も書かない）
import { assetToken, QUOTE_ID } from './jobs.js';
import { AppError } from '../errors.js';
import { readImage } from '../image.js';
import { TIERS, TIER_IDS, describeProvider } from '../../shared/gen/providers.js';

const ID = '([0-9a-f-]{36})';
const TYPES = { stl: 'model/stl', glb: 'model/gltf-binary' };
const MAX_BODY = 64 * 1024;
// preview（表示専用）の上限。読み取りの上限（MESH_LIMITS.maxTriangles = 40 万面）とは別。
// 応答は圧縮も条件付き取得も無い JSON で、同期で直列化する。実測（面がすべて別々の頂点の最悪形）では、
// 40 万面で約 70MB・他の要求が約 0.7 秒止まる。15 万面（頂点 45 万）では約 26MB・約 0.4 秒。端末のメモリも考えてここで止める。
// 間引き・丸めはしない（形状処理は増やさない）。書き出し（model.stl|glb）の判定はこの上限と無関係。
export const PREVIEW_MAX_TRIANGLES = 150_000;
export const PREVIEW_MAX_VERTICES = 450_000;
const MAX_BODY_WITH_IMAGE = 1_800_000;
/** 承認した主体。個人用で認証を持たないので、固定の 'owner'（見積もりの発行と承認が同じ主体でなければ使えない）。認証を足すときは、ここをその識別子にする。 */
export const OWNER = 'owner';

/** GET /assets/:id の recheck（利用者の明示的な操作）。無ければ false、`recheck=1` だけなら true、それ以外は 400。 */
function readRecheck(searchParams) {
  const values = searchParams ? searchParams.getAll('recheck') : [];
  if (values.length === 0) return false;
  if (values.length === 1 && values[0] === '1') return true;
  throw new AppError(400, 'invalid_request', 'recheck は 1 だけを指定できます。');
}

/** GET /assets の limit。無ければ 50、1〜100 の整数だけ（重複・小数・文字列は 400）。ほかのクエリは、既存の GET と同じく読まない。 */
function readLimit(searchParams) {
  const values = searchParams ? searchParams.getAll('limit') : [];
  if (values.length === 0) return 50;
  if (values.length !== 1 || !/^[0-9]{1,3}$/.test(values[0]) || Number(values[0]) < 1 || Number(values[0]) > 100) throw new AppError(400, 'invalid_request', 'limit は 1〜100 の整数です。');
  return Number(values[0]);
}

/** GET /mesh-works の asset。0 個なら null、1 個の uuid 形式だけ（重複・形式違いは 400）。 */
function readAssetFilter(searchParams) {
  const values = searchParams ? searchParams.getAll('asset') : [];
  if (values.length === 0) return null;
  if (values.length !== 1 || !/^[0-9a-f-]{36}$/.test(values[0])) throw new AppError(400, 'invalid_request', 'asset は資産の id（1 つ）です。');
  return values[0];
}

/** model.stl|glb の token（期待する版。応答の version.token）。無ければ null（互換）。複数・形式違いは 400。 */
function readExportToken(searchParams) {
  const values = searchParams ? searchParams.getAll('token') : [];
  if (values.length === 0) return null;
  if (values.length !== 1 || !/^[0-9a-f]{64}$/.test(values[0])) throw new AppError(400, 'invalid_request', 'token は GET の応答の version.token（64 桁の 16 進）です。');
  return values[0];
}

/** GET /jobs の照合のクエリ。idempotencyKey と quoteId を 1 つずつだけ（未知の名前・重複・欠落は 400。値の形式は jobs.findApproved が確かめる）。 */
function readLookup(searchParams) {
  const bad = () => new AppError(400, 'invalid_request', '照合には idempotencyKey と quoteId を 1 つずつ指定します。');
  const params = searchParams ?? new URLSearchParams(); // 無ければ空（欠落として 400。他の読み取りと同じ）
  if ([...params.keys()].some((name) => name !== 'idempotencyKey' && name !== 'quoteId')) throw bad();
  const keys = params.getAll('idempotencyKey');
  const quotes = params.getAll('quoteId');
  if (keys.length !== 1 || quotes.length !== 1) throw bad();
  return { idempotencyKey: keys[0], quoteId: quotes[0] };
}

function onlyKeys(body, keys) {
  for (const key of Object.keys(body)) if (!keys.includes(key)) throw new AppError(400, 'invalid_request', `未知の項目です: ${key}`);
}

/** 承認は「方式の名前」と「上限額」だけの形で受け取る（形が違えば、承認なしとは扱わずに拒否する）。 */
function readApproval(input) {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new AppError(400, 'invalid_request', 'approval は { providerId, maxUsd } です。');
  onlyKeys(input, ['providerId', 'maxUsd']);
  if (typeof input.providerId !== 'string' || typeof input.maxUsd !== 'number' || !Number.isFinite(input.maxUsd) || input.maxUsd <= 0) {
    throw new AppError(400, 'invalid_request', 'approval は { providerId, maxUsd }（maxUsd は正の数）です。');
  }
  return { providerId: input.providerId, maxUsd: input.maxUsd };
}

/**
 * 生成ジョブの承認は { quoteId, providerId, maxUsd } だけ（サーバーが発行した見積もりへの承認）。見積もり ID の無い旧い形・未知の項目・形式違いは、承認なしとは扱わずに 400 で拒否する。
 */
function readJobApproval(input) {
  if (input === undefined || input === null) return null;
  const bad = () => new AppError(400, 'invalid_request', 'approval は { quoteId, providerId, maxUsd }（quoteId は見積もりの ID）です。');
  if (typeof input !== 'object' || Array.isArray(input)) throw bad();
  onlyKeys(input, ['quoteId', 'providerId', 'maxUsd']);
  if (typeof input.quoteId !== 'string' || !QUOTE_ID.test(input.quoteId) || typeof input.providerId !== 'string' || typeof input.maxUsd !== 'number' || !Number.isFinite(input.maxUsd) || input.maxUsd <= 0) throw bad();
  return { quoteId: input.quoteId, providerId: input.providerId, maxUsd: input.maxUsd };
}

/**
 * @param {{jobs: import('./jobs.js').GenJobs}} deps
 * @returns {(request: {method: string, pathname: string, searchParams?: URLSearchParams, readJson: (limit?: number) => Promise<object>}) => Promise<{status: number, json?: object, data?: Buffer, headers?: object}>}
 */
export function createGenApi({ jobs }) {
  return async function genApi({ method, pathname, searchParams, readJson }) {
    let m;
    if (pathname === '/api/gen/providers' && method === 'GET') {
      return { status: 200, json: { tiers: TIER_IDS.map((id) => ({ id, ...TIERS[id] })), providers: jobs.descriptors().map(describeProvider), budget: jobs.budgetView() } };
    }
    if (pathname === '/api/gen/plan' && method === 'POST') {
      const body = await readJson(MAX_BODY);
      onlyKeys(body, ['prompt', 'hasImage', 'preference', 'approval']);
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new AppError(400, 'invalid_request', '指示を入力してください。');
      if (body.hasImage !== undefined && typeof body.hasImage !== 'boolean') throw new AppError(400, 'invalid_request', 'hasImage は真偽値です。');
      if (body.preference !== undefined && body.preference !== null && !TIER_IDS.includes(body.preference)) throw new AppError(400, 'invalid_request', `preference は ${TIER_IDS.join(' / ')} のいずれかです。`);
      return { status: 200, json: jobs.plan({ prompt: body.prompt, hasImage: body.hasImage === true, preference: body.preference ?? null, approval: readApproval(body.approval) }) };
    }
    if (pathname === '/api/gen/quotes' && method === 'POST') {
      const body = await readJson(MAX_BODY);
      onlyKeys(body, ['prompt', 'providerId', 'imageSha256']);
      if (typeof body.providerId !== 'string') throw new AppError(400, 'invalid_request', 'providerId を指定してください。');
      return { status: 201, json: { quote: jobs.quote({ prompt: body.prompt, providerId: body.providerId, imageSha256: body.imageSha256 ?? null, approver: OWNER }) } };
    }
    if (pathname === '/api/gen/quotes/void' && method === 'POST') {
      // 見積もりの取り消し（利用者の明示的な書き込み）。本文は { idempotencyKey, quoteId } だけ（主体はサーバーが決める）。読むだけの GET 照合とは別。
      const body = await readJson(MAX_BODY);
      onlyKeys(body, ['idempotencyKey', 'quoteId']);
      try {
        return { status: 200, json: jobs.voidQuote({ idempotencyKey: body.idempotencyKey, quoteId: body.quoteId, approver: OWNER }) };
      } catch (e) {
        // すでにジョブがあるときは、取り消しに失敗したことと一緒に、そのジョブを返す（隠さない）。
        if (e instanceof AppError && e.code === 'job_exists' && e.extra?.job) return { status: 409, json: { error: { code: e.code, message: e.message }, job: e.extra.job } };
        throw e;
      }
    }
    if (pathname === '/api/gen/jobs' && method === 'POST') {
      const body = await readJson(MAX_BODY_WITH_IMAGE);
      onlyKeys(body, ['prompt', 'image', 'providerId', 'approval', 'idempotencyKey']);
      if (typeof body.providerId !== 'string') throw new AppError(400, 'invalid_request', 'providerId を指定してください。');
      const { job, replayed } = await jobs.start({ prompt: body.prompt, image: readImage(body.image), providerId: body.providerId, approval: readJobApproval(body.approval), idempotencyKey: body.idempotencyKey, approver: OWNER });
      // 生成の実行（同じキーの再送を含む）は利用者の明示的な操作なので、前に失敗した組み立て・検査はやり直す。
      // ここ（start の成立後）の再検査・budgetView が失敗すると 5xx（task_busy・task_timeout・internal）になるが、ジョブと費用の記録は 1 回のまま。
      // 画面はこれを「未実行」に分類せず、GET /jobs?idempotencyKey=&quoteId=（読むだけ）で記録された結果を照合する
      return { status: replayed ? 200 : 201, json: { job, replayed, asset: job.assetId ? await jobs.view(job.assetId, { recheck: true }) : null, budget: jobs.budgetView() } };
    }
    if (pathname === '/api/gen/jobs' && method === 'GET') {
      const job = jobs.findApproved({ ...readLookup(searchParams), approver: OWNER });
      if (!job) throw new AppError(404, 'no_job', 'この承認での実行は記録されていません。');
      return { status: 200, json: { job } };
    }
    if ((m = new RegExp(`^/api/gen/jobs/${ID}$`).exec(pathname)) && method === 'GET') {
      const job = jobs.get(m[1]);
      if (!job) throw new AppError(404, 'not_found', 'ジョブが見つかりません。');
      return { status: 200, json: { job } };
    }
    if (pathname === '/api/gen/assets' && method === 'GET') return { status: 200, json: jobs.listAssets(readLimit(searchParams)) };
    if (pathname === '/api/gen/mesh-works' && method === 'GET') return { status: 200, json: jobs.listMeshWorks(readLimit(searchParams), readAssetFilter(searchParams)) };
    if ((m = new RegExp(`^/api/gen/mesh-works/${ID}$`).exec(pathname)) && method === 'GET') {
      const work = jobs.meshWork(m[1]);
      if (!work) throw new AppError(404, 'not_found', '作品が見つかりません。');
      return { status: 200, json: { work } };
    }
    if ((m = new RegExp(`^/api/gen/mesh-works/${ID}/versions/${ID}$`).exec(pathname)) && method === 'GET') {
      const version = jobs.meshWorkVersion(m[1], m[2]);
      if (!version) throw new AppError(404, 'not_found', '版が見つかりません。');
      return { status: 200, json: { version } };
    }
    if ((m = new RegExp(`^/api/gen/assets/${ID}$`).exec(pathname)) && method === 'GET') return { status: 200, json: { asset: await jobs.view(m[1], { recheck: readRecheck(searchParams) }) } };
    if ((m = new RegExp(`^/api/gen/assets/${ID}/operations$`).exec(pathname)) && method === 'PUT') {
      const body = await readJson(MAX_BODY);
      // baseToken（必須）: 利用者が見た版の識別子（GET の応答の version.token）。いまの版と違うとき 409 conflict（何も書かない）。
      // 欠落・null・数値・大文字・長さ違いは 400（何も書かない・組み立てない）。古い画面（baseToken を送らない）はここで断る。
      onlyKeys(body, ['operations', 'baseToken']);
      if (typeof body.baseToken !== 'string' || !/^[0-9a-f]{64}$/.test(body.baseToken)) throw new AppError(400, 'invalid_request', '画面が古いか、版の情報がありません。画面を読み込み直してください。');
      return { status: 200, json: { asset: await jobs.setOperations(m[1], body.operations, { baseToken: body.baseToken }) } };
    }
    if ((m = new RegExp(`^/api/gen/assets/${ID}/confirm$`).exec(pathname)) && method === 'POST') {
      // 確定版にする明示的な変更リクエスト（app.js の書き込み保護〔同一オリジンの確認・JSON〕を受ける）。本文は { token }（GET の応答の
      // version.token をそのまま入れる。確かめた版と違えば 409）。token の欠落・形式違い・未知の項目は 400（何も書かない）。
      const body = await readJson(MAX_BODY);
      onlyKeys(body, ['token']);
      if (typeof body.token !== 'string' || !/^[0-9a-f]{64}$/.test(body.token)) throw new AppError(400, 'invalid_request', 'token は GET の応答の version.token です。');
      return { status: 200, json: { asset: await jobs.confirm(m[1], body.token) } };
    }
    if ((m = new RegExp(`^/api/gen/assets/${ID}/save$`).exec(pathname)) && method === 'POST') {
      // 本文は { token, workId, baseSeq? }。workId のキーは必須（null = 新しい作品）。uuid のときは baseSeq が必須、null のときは省くか null。
      const body = await readJson(MAX_BODY);
      onlyKeys(body, ['token', 'workId', 'baseSeq', 'restate']);
      const bad = (message) => new AppError(400, 'invalid_request', message);
      if (typeof body.token !== 'string' || !/^[0-9a-f]{64}$/.test(body.token)) throw bad('token は GET の応答の version.token です。');
      if (!Object.hasOwn(body, 'workId') || (body.workId !== null && (typeof body.workId !== 'string' || !/^[0-9a-f-]{36}$/.test(body.workId)))) throw bad('workId は null（新しい作品）か作品の id です。');
      if (body.workId === null ? body.baseSeq !== undefined && body.baseSeq !== null : !Number.isSafeInteger(body.baseSeq) || body.baseSeq < 1) throw bad('baseSeq は、既存の作品に足すときだけ、見た最新の版の番号（1 以上の整数）で指定します。');
      // restate（任意）: 明示の再保存。409 の error.details.restate.key をそのまま返す 64 桁の 16 進だけ（true・null・短い値は 400）。workId（既存の作品）が必須
      if (Object.hasOwn(body, 'restate') && (typeof body.restate !== 'string' || !/^[0-9a-f]{64}$/.test(body.restate) || body.workId === null)) throw bad('restate は 409 で受け取った照合キー（64 桁の 16 進）で、既存の作品（workId）と baseSeq が必要です。');
      try {
        const saved = await jobs.save(m[1], { token: body.token, workId: body.workId, baseSeq: body.baseSeq ?? undefined, restate: body.restate });
        return { status: saved.created ? 201 : 200, json: saved };
      } catch (e) {
        // 再保存の手がかり（error.details）を付けられるのは、この 409 だけ。app.js の共通のエラーの形は変えない
        if (e instanceof AppError && e.status === 409 && e.extra?.details) return { status: 409, json: { error: { code: e.code, message: e.message, details: e.extra.details } } };
        throw e;
      }
    }
    if ((m = new RegExp(`^/api/gen/assets/${ID}/preview$`).exec(pathname)) && method === 'GET') {
      // 表示専用（書き出しではない）。検査で「問題」があっても、形を見るために返す。書き出せるかは exportable で別に伝える。
      const { asset, mesh, report } = await jobs.build(m[1]);
      // 上限は表示専用（書き出しの関門は別。表示できない大きさでも model.stl|glb は検査結果で別に判定される）。
      if (mesh.f.length > PREVIEW_MAX_TRIANGLES) throw new AppError(422, 'preview_too_large', `形が大きいため、この画面では表示できません（面 ${mesh.f.length.toLocaleString('en-US')} / 上限 ${PREVIEW_MAX_TRIANGLES.toLocaleString('en-US')}）。`);
      if (mesh.v.length > PREVIEW_MAX_VERTICES) throw new AppError(422, 'preview_too_large', `形が大きいため、この画面では表示できません（頂点 ${mesh.v.length.toLocaleString('en-US')} / 上限 ${PREVIEW_MAX_VERTICES.toLocaleString('en-US')}）。`);
      const sized = report.sized === true;
      return {
        status: 200,
        json: {
          id: m[1],
          displayOnly: true,
          // このメッシュを組み立てた snapshot（上の build が読んだ asset。読み直さない）の版。画面は、表示メッシュをこの版と一体で持ち、
          // 期待する版（asset の GET の version.token）と違えば表示済みにしない（書き出しの X-Form-Asset-Token と同じ考え方）。
          token: assetToken(asset),
          exportable: report.exportable,
          sized,
          // 大きさ未指定のメッシュの数値には単位が無い。mm と名乗れるのは、大きさ（scale）を指定済みのときだけ。
          unit: sized ? 'mm' : null,
          name: asset.name,
          color: asset.color,
          mock: asset.source.mock,
          mesh: { v: mesh.v, f: mesh.f },
          counts: { triangles: mesh.f.length, vertices: mesh.v.length },
          report: { level: report.level, blocking: report.blocking, unverified: report.unverified },
        },
      };
    }
    if ((m = new RegExp(`^/api/gen/assets/${ID}/model\\.(stl|glb)$`).exec(pathname)) && method === 'GET') {
      // 設計データの書き出しと同じ考え方: 検査で「問題」があるものは、API を直接呼んでも書き出せない（422。判定は jobs.export の中）。
      // token（任意。画面は必ず付ける）: 期待する版。ファイルの元にした snapshot の版と違えば 409（jobs.export の中。ファイルは返さない）。
      const { asset, data } = await jobs.export(m[1], m[2], { token: readExportToken(searchParams) });
      const filename = `${asset.name}-mesh.${m[2]}`.toWellFormed();
      return { status: 200, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength), headers: { 'Content-Type': TYPES[m[2]], 'X-Form-Asset-Token': assetToken(asset), 'Content-Disposition': `attachment; filename="form-mesh.${m[2]}"; filename*=UTF-8''${encodeURIComponent(filename)}` } };
    }
    throw new AppError(404, 'not_found', 'API が見つかりません。');
  };
}
