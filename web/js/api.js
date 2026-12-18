// サーバー API の薄いクライアント。失敗は ApiError に統一し、code で分岐できるようにする。
// プレビュー版（config.js の BACKEND が 'local'）では、同じ窓口を端末内の実装（local-backend.js）が満たす。
import { ApiError } from './api-error.js';
import { BACKEND } from './config.js';
import { createLocalBackend, installModelLinks } from './local-backend.js';
import { deliverFile, safeFileName } from './deliver.js';

export { ApiError };

/** @param {AbortSignal} [cancel] 利用者が待つのをやめたときに中断するための信号（中断は code: 'cancelled'） */
async function request(method, path, body, timeoutMs = 20000, cancel = null, binary = false) {
  const cancelled = () => new ApiError('cancelled', '取り消しました。');
  if (cancel?.aborted) throw cancelled();
  // 時間切れと利用者の中断を 1 つの信号にまとめる（AbortSignal.any に頼らない）。
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onCancel = () => controller.abort();
  cancel?.addEventListener('abort', onCancel, { once: true });
  let response;
  let data = null;
  try {
    response = await fetch(path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    try {
      // binary: 成功した応答はファイルそのもの（失敗は JSON の { error }）
      data = binary && response.ok ? { bytes: await response.arrayBuffer(), type: response.headers.get('Content-Type') ?? '', token: response.headers.get('X-Form-Asset-Token') } : await response.json();
    } catch { /* JSON でない応答は下でエラーにする */ }
  } catch (error) {
    if (cancel?.aborted) throw cancelled();
    if (timedOut) throw new ApiError('timeout', 'サーバーの応答がタイムアウトしました。');
    throw new ApiError('offline', 'サーバーに接続できません。');
  } finally {
    clearTimeout(timer);
    cancel?.removeEventListener('abort', onCancel);
  }
  if (cancel?.aborted) throw cancelled();
  // 中継プロキシ（Tailscale Serve など）が返す 502/503/504 は、サーバーに届いていないのと同じ扱いにする。
  if (!response.ok && !data?.error && response.status >= 502 && response.status <= 504) {
    throw new ApiError('offline', 'サーバーに接続できません。', response.status);
  }
  if (!response.ok) {
    throw new ApiError(data?.error?.code || 'http_error', data?.error?.message || `サーバーエラー (${response.status})`, response.status, data?.error?.details ?? null);
  }
  if (data === null) throw new ApiError('offline', 'サーバーから想定外の応答がありました。');
  return data;
}

const isUuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);

const server = {
  health: () => request('GET', '/api/health', undefined, 6000),
  // AI 呼び出しはサーバー側のタイムアウト × 再試行より長く待つ。
  // image は省略可: { mediaType, data(base64) }。端末内で縮小した参考画像。cancel は待機の中断用。
  generate: (prompt, spec, cancel, image = null) => request('POST', '/api/generate', image ? { prompt, spec, image } : { prompt, spec }, 180000, cancel),
  // 生成方式の提案（読むだけ。費用なし・外部へ送らない）。生成の実行（/api/gen/jobs）はここには置かない。
  genProviders: () => request('GET', '/api/gen/providers', undefined, 10000),
  genPlan: ({ prompt, hasImage }, cancel) => request('POST', '/api/gen/plan', { prompt, hasImage: hasImage === true }, 10000, cancel),
  // 模擬の形の生成（費用なし）。送るのは 3 項目だけ（画像・approval は、ここで取り除く）。表示専用のメッシュ取得は GET のみ。
  genJob: ({ prompt, providerId, idempotencyKey }, cancel) => request('POST', '/api/gen/jobs', { prompt, providerId, idempotencyKey }, 60000, cancel),
  // 有料の方式の見積もりを取る（費用は発生せず、外部へも送らない。利用者が「費用を確かめる」を押したときだけ呼ぶ）。画像は送らないので imageSha256 は null。
  genQuote: ({ prompt, providerId }, cancel) => request('POST', '/api/gen/quotes', { prompt, providerId, imageSha256: null }, 10000, cancel),
  // 模擬の有料方式の実行（承認つき）。送るのは 4 項目だけ（approval は { quoteId, providerId, maxUsd } の 3 項目だけ。画像は送らない）。利用者が承認のボタンを押したときだけ呼ぶ。
  genPaidJob: ({ prompt, providerId, idempotencyKey, approval }, cancel) => request('POST', '/api/gen/jobs', { prompt, providerId, idempotencyKey, approval: { quoteId: approval.quoteId, providerId: approval.providerId, maxUsd: approval.maxUsd } }, 60000, cancel),
  // 承認つきの実行の照合（読むだけ。実行も記録もしない）。冪等キーと見積もり ID が一致するジョブ（{ job }）か、無ければ 404 no_job。利用者が「結果を受け取り直す」を押したときだけ呼ぶ。
  genJobLookup: ({ idempotencyKey, quoteId }, cancel) => request('GET', `/api/gen/jobs?idempotencyKey=${encodeURIComponent(idempotencyKey)}&quoteId=${encodeURIComponent(quoteId)}`, undefined, 15000, cancel),
  // 生成したメッシュの一覧（読むだけ。limit は 1〜100）。
  genAssets: (limit, cancel) => request('GET', `/api/gen/assets?limit=${Number.isInteger(limit) ? limit : 50}`, undefined, 15000, cancel),
  genPreview: (assetId, cancel) => request('GET', `/api/gen/assets/${encodeURIComponent(assetId)}/preview`, undefined, 30000, cancel),
  // 外部メッシュの加工（Issue #21）。読むのと、操作の一覧を丸ごと置き換えるのだけ（書き出し model.stl|glb は genModel（21-C））。
  // recheck: 利用者の明示的な操作（パネルを開く・「もう一度確かめる」）。前に失敗した組み立て・検査をサーバーがやり直す。
  // 既定（再表示のときの同期・保存の失敗の後の確認）は、いまの状態を読むだけ（失敗した重い処理を自動でやり直させない）。
  genAsset: (assetId, cancel, { recheck = false } = {}) => request('GET', `/api/gen/assets/${encodeURIComponent(assetId)}${recheck ? '?recheck=1' : ''}`, undefined, 30000, cancel),
  // 確定版にする明示的な変更リクエスト（POST。同一オリジンの確認を受ける）。開き直し・「もう一度確かめる」で関門を通ったあとにだけ呼ぶ。
  // 自動の同期・再表示・再送からは呼ばない。
  genConfirm: (assetId, token, cancel) => request('POST', `/api/gen/assets/${encodeURIComponent(assetId)}/confirm`, { token }, 60000, cancel),
  // baseToken: 一覧を作った元の版（読んだ時点の version.token）。いまの版と違えば、サーバーは何も書かずに 409 conflict を返す。値があるときだけ送る。
  genSetOperations: (assetId, operations, cancel, { baseToken } = {}) => request('PUT', `/api/gen/assets/${encodeURIComponent(assetId)}/operations`, typeof baseToken === 'string' ? { operations, baseToken } : { operations }, 60000, cancel),
  // 書き出し（21-C）: 模擬の形のファイル。成功は { bytes: ArrayBuffer, type, token }。失敗は ApiError（422 not_exportable は { code, message } だけで、理由は asset の GET の report.blocking から読む）。
  // token: 画面が確かめた版（asset の GET の version.token）。サーバーは、ファイルの元にした版と違えば 409 でファイルを返さない。
  // 成功の応答の token は、サーバーが実際にファイルを作った版（X-Form-Asset-Token）。
  genModel: (assetId, ext, token, cancel) => request('GET', `/api/gen/assets/${encodeURIComponent(assetId)}/model.${ext === 'glb' ? 'glb' : 'stl'}?token=${encodeURIComponent(token)}`, undefined, 60000, cancel, true),
  // メッシュ作品の読み取り（GET のみ。id・asset は UUID 形式だけを URL へ入れる）。書く操作（保存）は genSave。
  genMeshWorks: ({ limit = 50, asset = null } = {}, cancel) => {
    const query = [`limit=${Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 50}`];
    if (asset !== null) {
      if (!isUuid(asset)) return Promise.reject(new ApiError('invalid_request', '資産の指定が正しくありません。'));
      query.push(`asset=${asset}`);
    }
    return request('GET', `/api/gen/mesh-works?${query.join('&')}`, undefined, 15000, cancel);
  },
  genMeshWork: (id, cancel) => (isUuid(id) ? request('GET', `/api/gen/mesh-works/${id}`, undefined, 15000, cancel) : Promise.reject(new ApiError('invalid_request', '作品の指定が正しくありません。'))),
  // 確定版を作品の版として保存する（POST。同一オリジンの確認を受ける）。利用者が「作品に保存」を押したときだけ呼ぶ（自動の同期・再表示・再送からは呼ばない）。
  // 本文は { token, workId: null } か { token, workId, baseSeq }（token: 画面が確かめた版の version.token）。60 秒で時間切れ（再送しても版は増えない）。
  // restate（64 桁の 16 進。409 version_mismatch の error.details.restate.key をそのまま）は、利用者が案内を読んで明示の操作をしたときだけ。workId と baseSeq が必須。
  genSave: (assetId, { token, workId, baseSeq, restate }, cancel) => {
    if (!isUuid(assetId)) return Promise.reject(new ApiError('invalid_request', '資産の指定が正しくありません。'));
    if (workId !== null && !isUuid(workId)) return Promise.reject(new ApiError('invalid_request', '作品の指定が正しくありません。'));
    if (restate !== undefined && (workId === null || typeof restate !== 'string' || !/^[0-9a-f]{64}$/.test(restate))) return Promise.reject(new ApiError('invalid_request', '再保存の指定が正しくありません。'));
    const body = workId === null ? { token, workId: null } : { token, workId, baseSeq };
    if (restate !== undefined) body.restate = restate;
    return request('POST', `/api/gen/assets/${assetId}/save`, body, 60000, cancel);
  },
  listWorks: () => request('GET', '/api/works'),
  getWork: (id, cancel) => request('GET', `/api/works/${id}`, undefined, 20000, cancel),
  createWork: (version) => request('POST', '/api/works', version),
  addVersion: (id, version) => request('POST', `/api/works/${id}/versions`, version),
  deleteWork: (id) => request('DELETE', `/api/works/${id}`),
  modelUrl: (id, versionId, ext) => `/api/works/${id}/model.${ext}?version=${versionId}`,
};

/** window.localStorage の取得そのものが例外になる環境（ブラウザの設定で保存が禁止されている Safari など）でも、読み込みを止めない。 */
export function deviceStorage(win = window) {
  try {
    return win.localStorage;
  } catch (cause) {
    // 取得できないときは、読み書きのたびに同じ理由で失敗する保存領域を渡す。保存・一覧は理由つきで失敗し、画面は起動する。
    const fail = () => { throw cause; };
    return { getItem: fail, setItem: fail };
  }
}

function createLocal() {
  const local = createLocalBackend({ storage: deviceStorage() });
  // 画面からの知らせは main.js が 'form-notice' を受けて通知に出す。
  const notify = (text, kind) => window.dispatchEvent(new CustomEvent('form-notice', { detail: { text, kind } }));
  installModelLinks(document, local, (file) => deliverFile(safeFileName(file.name, file.ext), file.data, file.type), notify);
  return local;
}

// どちらを使うかは配信物で決まる（通信の失敗では切り替わらない）。
export const api = BACKEND === 'local' ? createLocal() : server;
