// メッシュをプロセス間（子プロセスのタスク。server/tasks/）で渡すための詰め替え。決定論的で、Node の API を使わない。
//
// アプリのメッシュ {v: [[x,y,z]], f: [[a,b,c]]} は小さな配列の集まりで、構造化複製（advanced シリアライズ）では
// 配列 1 つごとに手間がかかる。渡すときは {v: Float64Array(3 × 頂点数), f: Uint32Array(3 × 面数)} に詰める。
// 座標は Float64 のまま（精度を落とさない。往復でビット単位で同じ値に戻る）。
//
// 受け取った側（unpackMesh）は、送り手を信頼しない: 型・長さ・数値・番号の範囲を確かめ、合わなければ固定の文言で拒否する
// （入力の中身を文言に入れない）。

export class PackedMeshError extends Error {
  constructor() {
    super('詰め替えたメッシュの形が不正です。');
    this.name = 'PackedMeshError';
  }
}

const fail = () => { throw new PackedMeshError(); };

/**
 * {v: [[x,y,z]], f: [[a,b,c]]} → {v: Float64Array, f: Uint32Array}。
 * 送る側（信頼できる側）で使う。形が違う（3 つ組でない・有限の数でない・番号が範囲外）なら PackedMeshError。
 */
export function packMesh(mesh) {
  if (mesh === null || typeof mesh !== 'object' || !Array.isArray(mesh.v) || !Array.isArray(mesh.f)) fail();
  const V = mesh.v.length;
  const N = mesh.f.length;
  const v = new Float64Array(3 * V);
  for (let i = 0; i < V; i++) {
    const p = mesh.v[i];
    if (!Array.isArray(p) || p.length !== 3) fail();
    for (let k = 0; k < 3; k++) {
      const x = p[k];
      if (typeof x !== 'number' || !Number.isFinite(x)) fail();
      v[3 * i + k] = x;
    }
  }
  const f = new Uint32Array(3 * N);
  for (let i = 0; i < N; i++) {
    const t = mesh.f[i];
    if (!Array.isArray(t) || t.length !== 3) fail();
    for (let k = 0; k < 3; k++) {
      const a = t[k];
      if (!Number.isInteger(a) || a < 0 || a >= V) fail();
      f[3 * i + k] = a;
    }
  }
  return { v, f };
}

/**
 * {v: Float64Array, f: Uint32Array} → {v: [[x,y,z]], f: [[a,b,c]]}（新しい配列。入力は書き換えない）。
 * 受け取る側で使う。次のどれかなら PackedMeshError（固定の文言）:
 *   オブジェクトでない・v / f 以外の項目がある・v が Float64Array でない・f が Uint32Array でない・長さが 3 の倍数でない・
 *   座標が有限の数でない（NaN・Infinity）・面の番号が頂点の数以上。
 */
export function unpackMesh(packed) {
  if (packed === null || typeof packed !== 'object' || Array.isArray(packed)) fail();
  const keys = Object.keys(packed);
  if (keys.length !== 2 || !keys.includes('v') || !keys.includes('f')) fail();
  const { v, f } = packed;
  if (!(v instanceof Float64Array) || !(f instanceof Uint32Array)) fail();
  if (v.length % 3 !== 0 || f.length % 3 !== 0) fail();
  const V = v.length / 3;
  const N = f.length / 3;
  const points = new Array(V);
  for (let i = 0; i < V; i++) {
    const x = v[3 * i], y = v[3 * i + 1], z = v[3 * i + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) fail();
    points[i] = [x, y, z];
  }
  const faces = new Array(N);
  for (let i = 0; i < N; i++) {
    const a = f[3 * i], b = f[3 * i + 1], c = f[3 * i + 2];
    if (a >= V || b >= V || c >= V) fail();
    faces[i] = [a, b, c];
  }
  return { v: points, f: faces };
}
