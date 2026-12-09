// 形状カーネル（Manifold, WASM）の読み込みと、アプリのメッシュ形式との変換。
// Manifold は「閉じた立体どうしの和・差・積」を、結果が必ず閉じた多様体になる形で計算する。
// 穴あけ・仕切り・切り欠き・部品どうしの干渉計測など、位相が変わる処理だけをここへ任せ、
// 曲面そのもの（断面・輪郭・模様）は shared/model/ の決定論的な JS で作る。
//
// 読み込みは非同期（WASM の初期化）だが、初期化後の API はすべて同期。
// 呼び出し側は起動時に一度 `await loadKernel()` し、以降は `kernel()` を同期で使う。
let api = null;
let pending = null;

export function loadKernel() {
  if (api) return Promise.resolve(api);
  pending ??= import('./vendor/manifold/manifold.js').then(async ({ default: init }) => {
    const wasm = await init();
    wasm.setup();
    api = wasm;
    return api;
  }).catch((error) => {
    pending = null; // 一時的な失敗（通信断など）のあとで再試行できるようにする
    throw error;
  });
  return pending;
}

export const kernelReady = () => api !== null;

export function kernel() {
  if (!api) throw new Error('形状カーネルが初期化されていません（先に loadKernel() を待ってください）。');
  return api;
}

/**
 * Manifold のオブジェクトは WASM 側のメモリを持ち、明示的に delete() しないと解放されない。
 * scope() の中で作ったものを track() で登録しておけば、抜けるときにまとめて解放する。
 */
export function scope(fn) {
  const owned = [];
  const track = (object) => { owned.push(object); return object; };
  try {
    return fn(track);
  } finally {
    for (const object of owned) {
      try { object.delete(); } catch { /* 二重解放は無視する */ }
    }
  }
}

/** アプリのメッシュ（{v: [[x,y,z]], f: [[a,b,c]]}）→ Manifold。閉じた多様体でなければ例外。 */
export function toManifold(mesh) {
  const { Manifold, Mesh } = kernel();
  const vertProperties = new Float32Array(mesh.v.length * 3);
  for (let i = 0; i < mesh.v.length; i++) vertProperties.set(mesh.v[i], i * 3);
  const triVerts = new Uint32Array(mesh.f.length * 3);
  for (let i = 0; i < mesh.f.length; i++) triVerts.set(mesh.f[i], i * 3);
  let solid;
  try {
    solid = new Manifold(new Mesh({ numProp: 3, vertProperties, triVerts }));
  } catch (error) {
    throw new Error(`立体として成立しないメッシュです（${error?.message ?? error}）。`);
  }
  const status = solid.status();
  if (status !== 'NoError') {
    solid.delete();
    throw new Error(`立体として成立しないメッシュです（${status}）。`);
  }
  return solid;
}

/** Manifold → アプリのメッシュ。 */
export function fromManifold(solid) {
  const mesh = solid.getMesh();
  const { vertProperties, triVerts, numProp } = mesh;
  const v = new Array(vertProperties.length / numProp);
  for (let i = 0; i < v.length; i++) v[i] = [vertProperties[i * numProp], vertProperties[i * numProp + 1], vertProperties[i * numProp + 2]];
  const f = new Array(triVerts.length / 3);
  for (let i = 0; i < f.length; i++) f[i] = [triVerts[i * 3], triVerts[i * 3 + 1], triVerts[i * 3 + 2]];
  return { v, f };
}
