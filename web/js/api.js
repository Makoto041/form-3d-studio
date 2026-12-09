// サーバー API の薄いクライアント。失敗は ApiError に統一し、code で分岐できるようにする。
export class ApiError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function request(method, path, body, timeoutMs = 20000) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error.name === 'TimeoutError') throw new ApiError('timeout', 'サーバーの応答がタイムアウトしました。');
    throw new ApiError('offline', 'サーバーに接続できません。');
  }
  let data = null;
  try { data = await response.json(); } catch { /* JSON でない応答は下でエラーにする */ }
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
  // image は省略可: { mediaType, data(base64) }。端末内で縮小した参考画像。
  generate: (prompt, spec, image = null) => request('POST', '/api/generate', image ? { prompt, spec, image } : { prompt, spec }, 180000),
  listWorks: () => request('GET', '/api/works'),
  getWork: (id) => request('GET', `/api/works/${id}`),
  createWork: (version) => request('POST', '/api/works', version),
  addVersion: (id, version) => request('POST', `/api/works/${id}/versions`, version),
  deleteWork: (id) => request('DELETE', `/api/works/${id}`),
  modelUrl: (id, versionId, ext) => `/api/works/${id}/model.${ext}?version=${versionId}`,
};
