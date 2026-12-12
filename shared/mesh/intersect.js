// メッシュの自己交差の検査（面どうしの交差・接触・同じ平面での重なり）。決定論的で、Node の API を使わない（ブラウザとサーバーで共用）。
// 配線: 外部メッシュ（自由造形の資産）だけ。server/gen/jobs.js が組み立て後の閉じた形を、子プロセスのタスク mesh.selfIntersections
// （shared/tasks.js）で調べさせ、asset.js の mergeSelfIntersection でレポートと書き出しの関門へ合流させる（found と invalid は書き出し不可、
// limited は未検証のまま通す。タスクの失敗は invalid）。プールを使わない構成（単体の試験）だけ同じプロセスで呼ぶ。設計モデル（shared/model/）には使っていない。
//
// 判定: 三角形の組ごとに contact.js の trianglesConflict（分離軸）で調べる。候補は外接直方体の木（boxTree）で絞る。
//   - 頂点・辺を番号で共有する組（隣り合う面）は、共有する頂点・辺で接するだけなら交差としない。メッシュの面は必ず隣と頂点・辺を
//     共有するので、ここを数えると正しい閉じた形がすべて「交差」になる。共有 1 なら向かいの辺が相手に触れるか、共有 2 なら同じ平面で
//     同じ側へ折り返して重なるか、だけを見る（contact.js の説明）。共有 3（同じ頂点の組の面。向きによらない）は表裏の重なりなので交差。
//   - 番号の違う頂点・辺・面どうしが触れる（距離が許容以内）組は、接するだけでも交差に数える（安全側）。STL には頂点の番号が無く、
//     読み手は同じ座標の頂点を 1 つにまとめるので、別々の塊が点・辺・面で接する形は、書き出すと 3 面以上が共有する辺や
//     表裏の重なりになる。座標が同じでも番号が違えば接触として数える（番号でまとめ直すのは読み取り側の仕事）。
//   - 許容は穴埋め（repair.js）と同じ: 接触は形の大きさ（使われている頂点の外接直方体の最大の辺）の CONTACT_TOLERANCE 倍、
//     ほぼ同じ平面の重なりは FLAT_OVERLAP_TOLERANCE 倍。理由も同じで、倍精度では離れていても、書き出しの float32 の丸め
//     （形の大きさの約 6e-8 倍）で交差・重なりになる組を通さないため。座標は外接直方体の中心からの差で扱う（原点から離れた入力でも同じ判定）。
//   - 面積ゼロの面（同じ頂点を 2 度使う面、外積の長さが DEGENERATE_CROSS 未満の面。checkMesh の degenerate と同じ基準）は調べずに
//     degenerate に数える。面積ゼロの面は向きも内側も無く、隣の面との交わりが定まらない（数えると、正しい形の隣どうしが交差に出る）。
//     checkMesh が面積ゼロの面を「問題」にするので、書き出しの関門ではそちらで止まる。
//
// 計算量: 時計ではなく数える量で上限を置く（結果は回数で決まり、決定論的）。木の節 1 つを 1、葉で三角形と箱を比べる候補 1 組を
// SELF_CANDIDATE_WEIGHT、trianglesConflict 1 回を SELF_TEST_WEIGHT（交差した組はさらに SELF_FOUND_WEIGHT）と数え、合計が workLimit を超えたら打ち切る。
// 打ち切ったら、交差が見つかっていなければ status は 'limited'（'clear' にはしない）、見つかっていれば 'found' で limited: true。
//
// 結果の pairs は mesh.f の番号の組 [i, j]（i < j）で、(i, j) の辞書順。maxPairs を超えた分は数える（count）だけで並べない。
// 結果は面の並びの順序によらない（同じ面の組が見つかる。上限で打ち切った場合を除く）。
//
// 入力: 面の番号と座標は最初に 1 度だけ読んで内部の TypedArray へ写し、以降は写したものだけを使う。大きさは読み取りの上限
// （MESH_LIMITS）にそろえた SELF_INTERSECT_MAX_TRIANGLES / SELF_INTERSECT_MAX_VERTICES まで（超えたら invalid の 'size'）。
// 読む途中で getter・Proxy が例外を投げたら invalid の 'read'（例外は外へ出さない）。
//
// 配線する側の条件（書き出しの関門・レポート・画面へつなぐとき）:
//   - degenerate > 0（tested < triangles）のときの clear は「調べた面には交差なし」であり、面積ゼロの面は調べていない。
//     この場合は「自己交差なし（検証済み）」と表示しない（面積ゼロの面は checkMesh の問題として別に止める）。
//   - workLimit と maxPairs に Infinity を渡すと上限が外れる（時間・メモリに上限が無くなる）。信頼できない入力（読み込んだ外部の
//     メッシュ・AI の出力から作った形）には渡さず、既定値か有限の値を使う。
//   - 組み立て姿勢（assembledMesh。部品が面で接する）ではなく、造形姿勢（plateMesh など、実際に書き出す形）を調べる。
//     組み立て姿勢では、接するだけの部品どうしが found になる。

import { DEGENERATE_CROSS } from './check.js';
import { boxTree, triangleMeetsBox, trianglesConflict } from './contact.js';
import { MESH_LIMITS } from './formats.js';
import { CONTACT_TOLERANCE, FLAT_OVERLAP_TOLERANCE } from './repair.js';

/**
 * 計算量の上限の既定値（数え方は上の説明）。読み取りの上限（MESH_LIMITS.maxTriangles = 40 万面）の滑らかな閉じた形を調べ終えられる量:
 * 開発機の実測で、閉じた曲面 39.9 万面が 6,150 万（3.0〜4.3 秒）、形状エンジンの書き出し用の形（2〜9 万面）が 860〜1,360 万
 * （0.3〜1.2 秒）。使い切るまでの時間は、交差だらけの乱数の三角形 2 万枚で約 3.6〜4.9 秒、外接直方体が重なり合う傾いた三角形 2 万枚で
 * 約 2.1〜2.4 秒。推定値（端末・ブラウザでの時間は未計測）。
 */
export const SELF_INTERSECT_WORK_LIMIT = 64_000_000;
/** 結果に並べる交差の組の数の既定値（数は count で全部数える）。 */
export const SELF_INTERSECT_MAX_PAIRS = 100;
/**
 * 重み（木の節 1 つに対する時間の比。開発機の実測でおおよそそろえた。節 1 つは約 50〜200 ナノ秒、trianglesConflict は離れていると
 * 分かる組で約 0.3 マイクロ秒、交差する組で約 1.2〜1.8 マイクロ秒）。
 */
export const SELF_CANDIDATE_WEIGHT = 2;
export const SELF_TEST_WEIGHT = 10;
export const SELF_FOUND_WEIGHT = 20;

/**
 * 入力の大きさの上限。読み取りの上限（formats.js の MESH_LIMITS.maxTriangles）にそろえる。頂点は、面ごとに頂点を持つ形
 * （STL を番号でまとめずに読んだ形）まで通すよう面の 3 倍。これを超える入力は、配列を確保する前に invalid（reason.code 'size'）にする
 * （疎な配列で length だけ大きい入力が、巨大な配列の確保で RangeError を投げる・メモリを使い切るのを防ぐ）。
 */
export const SELF_INTERSECT_MAX_TRIANGLES = MESH_LIMITS.maxTriangles;
export const SELF_INTERSECT_MAX_VERTICES = 3 * MESH_LIMITS.maxTriangles;

const invalid = (code, detail, base) => ({ ...base, status: 'invalid', reason: { code, ...detail } });

const isCount = (value) => typeof value === 'number' && (Number.isInteger(value) || value === Infinity) && value >= 0;

/**
 * 入力を 1 度だけ読み、内部の TypedArray へ写す（以降は写したものだけを使う。getter などで途中から値が変わる入力でも、
 * 確かめた値と使う値が同じになる）。読めなければ {code, face?, vertex?}。
 * 頂点は面が使うものだけを読む（使われていない頂点の値は問わない）。
 */
function readMesh(mesh) {
  if (mesh === null || typeof mesh !== 'object') return { code: 'shape' };
  const v = mesh.v;
  const f = mesh.f;
  if (!Array.isArray(v) || !Array.isArray(f)) return { code: 'shape' };
  const V = v.length;
  const N = f.length;
  if (N > SELF_INTERSECT_MAX_TRIANGLES || V > SELF_INTERSECT_MAX_VERTICES) return { code: 'size', N };
  // 1. 面の番号（範囲外・整数でない番号は invalid）
  const faces = new Int32Array(3 * N);
  const used = new Uint8Array(V);
  for (let i = 0; i < N; i++) {
    const t = f[i];
    if (!Array.isArray(t) || t.length !== 3) return { code: 'face', face: i, N };
    for (let j = 0; j < 3; j++) {
      const a = t[j];
      if (!Number.isInteger(a) || a < 0 || a >= V) return { code: 'index', face: i, N };
      faces[3 * i + j] = a;
      used[a] = 1;
    }
  }
  // 2. 使われている頂点の座標（数でない・無限の座標は invalid）
  const P = new Float64Array(3 * V);
  for (let i = 0; i < V; i++) {
    if (!used[i]) continue;
    const p = v[i];
    if (!Array.isArray(p) || p.length !== 3) return { code: 'vertex', vertex: i, N };
    for (let k = 0; k < 3; k++) {
      const x = p[k];
      if (typeof x !== 'number' || !Number.isFinite(x)) return { code: 'coordinate', vertex: i, N };
      P[3 * i + k] = x;
    }
  }
  return { V, N, faces, used, P };
}

/**
 * メッシュの自己交差を調べる。
 * @param {{v: number[][], f: number[][]}} mesh 頂点（座標 3 つ）と面（頂点の番号 3 つ）
 * @param {{workLimit?: number, maxPairs?: number}} [options]
 * @returns {{
 *   status: 'clear' | 'found' | 'limited' | 'invalid',
 *   pairs: number[][], count: number, truncated: boolean, limited: boolean,
 *   checked: number, work: number, workLimit: number, maxPairs: number,
 *   triangles: number, tested: number, scanned: number, degenerate: number,
 *   tolerance: {contact: number, flat: number} | null,
 *   reason?: {code: string, face?: number, vertex?: number},
 * }}
 *   status: clear = 調べた面（面積ゼロの面を除く）のどの組も交差しない（最後まで調べた）。found = 交差する組がある
 *   （limited なら途中までで見つかった分）。limited = 上限で打ち切り、それまでに交差は見つかっていない（交差が無いとは言えない）。
 *   invalid = 入力が読めない（reason。例外は投げない）。reason.code は options / shape / size（上限を超える大きさ）/ face / index /
 *   vertex / coordinate / read（読む途中で getter などが例外を投げた）。
 *   count は見つかった組の数（limited なら途中まで）、truncated は maxPairs で pairs を切ったこと。checked は trianglesConflict で
 *   調べた組の数、work は使った計算量、tested は調べた面の数、scanned はそのうち、自分より後ろの面との組を調べ終えた面の数。
 *   tolerance は使った許容（入力の長さの単位。mm）。
 */
export function selfIntersections(mesh, options = {}) {
  const base = {
    status: 'clear', pairs: [], count: 0, truncated: false, limited: false,
    checked: 0, work: 0, workLimit: SELF_INTERSECT_WORK_LIMIT, maxPairs: SELF_INTERSECT_MAX_PAIRS,
    triangles: 0, tested: 0, scanned: 0, degenerate: 0, tolerance: null,
  };
  // 入力（options と mesh）は、ここで 1 度だけ読む。getter・Proxy が例外を投げても外へ出さず invalid（以降は写した値だけを使い、入力には触れない）
  let read;
  try {
    if (options === null || typeof options !== 'object') return invalid('options', {}, base);
    const { workLimit = SELF_INTERSECT_WORK_LIMIT, maxPairs = SELF_INTERSECT_MAX_PAIRS } = options;
    base.workLimit = workLimit;
    base.maxPairs = maxPairs;
    if (!isCount(workLimit) || !isCount(maxPairs)) return invalid('options', {}, base);
    read = readMesh(mesh);
  } catch {
    return invalid('read', {}, base);
  }
  const { workLimit, maxPairs } = base;
  if (read.N !== undefined) base.triangles = read.N;
  if (read.code) {
    const { code, N, ...detail } = read;
    return invalid(code, detail, base);
  }
  const { V, N, faces, used, P } = read;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < V; i++) {
    if (!used[i]) continue;
    for (let k = 0; k < 3; k++) {
      const x = P[3 * i + k];
      if (x < min[k]) min[k] = x;
      if (x > max[k]) max[k] = x;
    }
  }
  // 2. 面積ゼロの面を除いた面の一覧（mesh.f の番号の昇順）
  const ids = new Int32Array(N);
  let K = 0;
  for (let i = 0; i < N; i++) {
    const a = 3 * faces[3 * i], b = 3 * faces[3 * i + 1], c = 3 * faces[3 * i + 2];
    if (a === b || b === c || c === a) continue;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const wx = P[c] - P[a], wy = P[c + 1] - P[a + 1], wz = P[c + 2] - P[a + 2];
    if (Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx) < DEGENERATE_CROSS) continue;
    ids[K++] = i;
  }
  base.tested = K;
  base.degenerate = N - K;
  if (N === 0) return base;
  const mid = min.map((x, k) => (x + max[k]) / 2);
  const extent = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const tol = CONTACT_TOLERANCE * extent;
  const slab = FLAT_OVERLAP_TOLERANCE * extent; // 木の箱は slab だけ広げてたどる（slab ≥ tol。trianglesConflict が true なら距離は slab 以内）
  base.tolerance = { contact: tol, flat: slab };
  if (K < 2) {
    base.scanned = K;
    return base;
  }
  // 座標は外接直方体の中心からの差（P を書き換えて X にする。使われていない頂点は 0 のまま）
  const X = P;
  for (let i = 0; i < V; i++) if (used[i]) for (let k = 0; k < 3; k++) X[3 * i + k] -= mid[k];
  // 3. 面の外接直方体の木。節ごとに、含む面（一覧の位置）の最大を持ち、自分より後ろの面を含まない枝は数えずに飛ばす
  const F = new Int32Array(3 * K);
  const box = new Float64Array(6 * K);
  for (let m = 0; m < K; m++) {
    const t = faces.subarray(3 * ids[m], 3 * ids[m] + 3);
    for (let j = 0; j < 3; j++) F[3 * m + j] = t[j];
    for (let k = 0; k < 3; k++) {
      const p = X[3 * t[0] + k], q = X[3 * t[1] + k], s = X[3 * t[2] + k];
      box[6 * m + k] = Math.min(p, q, s);
      box[6 * m + 3 + k] = Math.max(p, q, s);
    }
  }
  const tree = boxTree(K, box);
  const last = new Int32Array(tree.count);
  // 節の番号は親が子より小さい（前順に作る）ので、後ろから埋めれば子が先に決まる
  for (let id = tree.count - 1; id >= 0; id--) {
    if (tree.left[id] >= 0) {
      last[id] = Math.max(last[tree.left[id]], last[tree.right[id]]);
    } else {
      let top = -1;
      for (let s = tree.start[id]; s < tree.end[id]; s++) if (tree.order[s] > top) top = tree.order[s];
      last[id] = top;
    }
  }
  // 4. 面 m ごとに、木をたどって m より後ろの面との組を調べる（各組を 1 回だけ）。節は外接直方体どうし（slab 広げる）で絞り、
  //    葉の面は三角形と箱（triangleMeetsBox）で絞ってから trianglesConflict（節で triangleMeetsBox を使うより約 2 倍速い。実測）
  const T = new Float64Array(9);
  const stack = new Int32Array(256); // 木の深さは約 log2(K)（中央値で分ける）
  const found = [];
  let work = 0;
  let count = 0;
  let checked = 0;
  let scanned = 0;
  let exhausted = false;
  const pairs = [];
  for (let m = 0; m < K - 1 && !exhausted; m++) {
    const a0 = F[3 * m], a1 = F[3 * m + 1], a2 = F[3 * m + 2];
    for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) T[3 * j + k] = X[3 * F[3 * m + j] + k];
    const lo0 = box[6 * m] - slab, lo1 = box[6 * m + 1] - slab, lo2 = box[6 * m + 2] - slab;
    const hi0 = box[6 * m + 3] + slab, hi1 = box[6 * m + 4] + slab, hi2 = box[6 * m + 5] + slab;
    found.length = 0;
    let top = 0;
    stack[top++] = 0;
    while (top > 0) {
      const id = stack[--top];
      if (last[id] <= m) continue;
      if (++work > workLimit) { exhausted = true; break; }
      const o = 6 * id;
      if (tree.box[o] > hi0 || tree.box[o + 1] > hi1 || tree.box[o + 2] > hi2 || tree.box[o + 3] < lo0 || tree.box[o + 4] < lo1 || tree.box[o + 5] < lo2) continue;
      if (tree.left[id] >= 0) {
        stack[top++] = tree.right[id];
        stack[top++] = tree.left[id];
        continue;
      }
      for (let s = tree.start[id]; s < tree.end[id]; s++) {
        const n = tree.order[s];
        if (n <= m) continue;
        if ((work += SELF_CANDIDATE_WEIGHT) > workLimit) { exhausted = true; break; }
        if (!triangleMeetsBox(T, box, 6 * n, slab)) continue;
        if ((work += SELF_TEST_WEIGHT) > workLimit) { exhausted = true; break; }
        checked += 1;
        if (trianglesConflict(X, a0, a1, a2, F[3 * n], F[3 * n + 1], F[3 * n + 2], tol, slab)) {
          found.push(n);
          work += SELF_FOUND_WEIGHT; // 見つかった組は判定が最後まで進むぶん重い（ここでは打ち切らない。見つかった組は数える）
        }
      }
      if (exhausted) break;
    }
    // 途中で打ち切った面でも、見つかった組は本物の交差なので数える
    found.sort((p, q) => p - q);
    for (const n of found) {
      count += 1;
      if (pairs.length < maxPairs) pairs.push([ids[m], ids[n]]);
    }
    if (!exhausted) scanned += 1;
  }
  if (!exhausted) scanned = K; // 最後の面は、後ろに面が無いので調べ終えている
  return {
    ...base,
    status: count > 0 ? 'found' : exhausted ? 'limited' : 'clear',
    pairs,
    count,
    truncated: count > pairs.length,
    limited: exhausted,
    checked,
    work: Math.min(work, workLimit),
    scanned,
  };
}
