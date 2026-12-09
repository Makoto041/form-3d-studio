// サーバー API の薄いクライアント。失敗は ApiError に統一し、code で分岐できるようにする。
export class ApiError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** @param {AbortSignal} [cancel] 利用者が待つのをやめたときに中断するための信号（中断は code: 'cancelled'） */
async function request(method, path, body, timeoutMs = 20000, cancel = null) {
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
    try { data = await response.json(); } catch { /* JSON でない応答は下でエラーにする */ }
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
    throw new ApiError(data?.error?.code || 'http_error', data?.error?.message || `サーバーエラー (${response.status})`, response.status);
  }
  if (data === null) throw new ApiError('offline', 'サーバーから想定外の応答がありました。');
  return data;
}

export const api = {
  health: () => request('GET', '/api/health', undefined, 6000),
  // AI 呼び出しはサーバー側のタイムアウト × 再試行より長く待つ。
  // image は省略可: { mediaType, data(base64) }。端末内で縮小した参考画像。cancel は待機の中断用。
  generate: (prompt, spec, cancel, image = null) => request('POST', '/api/generate', image ? { prompt, spec, image } : { prompt, spec }, 180000, cancel),
  listWorks: () => request('GET', '/api/works'),
  getWork: (id) => request('GET', `/api/works/${id}`),
  createWork: (version) => request('POST', '/api/works', version),
  addVersion: (id, version) => request('POST', `/api/works/${id}/versions`, version),
  deleteWork: (id) => request('DELETE', `/api/works/${id}`),
  modelUrl: (id, versionId, ext) => `/api/works/${id}/model.${ext}?version=${versionId}`,
};
