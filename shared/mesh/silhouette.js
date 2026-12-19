// 形の輪郭（正射影のシルエット）と、参考画像の横に置くときの並べ方を決める純粋な関数（Phase 7C の準備。まだ画面に結線していない）。
// DOM・通信・画像の中身を使わない。決定論的（同じ入力から同じバイト列）。例外を投げず、結果のオブジェクト（凍結）を返す。
//
// 何をするか:
//   meshSilhouette: メッシュ {v: [[x,y,z]], f: [[a,b,c]]}（shared/mesh/intersect.js と同じ形）を、決めた向きへ正射影して塗った 0/1 のマスク。
//   maskOutline: マスクの境界の画素（4 近傍のどれかが外または 0）だけを残したマスク。画面で重ねる線に使う。
//   comparisonFrame: 輪郭と画像の寸法・利用者の申告から、重ねてよいか・どの縮尺で置くかを決める（画像の中身は受け取らない）。
//
// 何を保証しないか（注釈・試験・画面の文言で「保証」と書かないこと）:
//   - 輪郭は形の外形だけ。奥行き・内側の空洞・裏に隠れた形・凹みの深さは表さない（器を正面から見ると、中の空洞は輪郭に出ない）。
//   - 正射影（平行な視線）であり、カメラの遠近（透視）を表さない。写真は透視なので、同じ向きから撮った写真でも
//     写真の輪郭とこの輪郭は一致しない（手前は大きく、奥は小さく写る。レンズの歪みもある）。
//   - 画素は中心で塗るかを決める（三角形の内側か縁に画素の中心があれば塗る）。1 画素より細い部分は、途切れたり点線になったりする
//     （面が 1 つも画素の中心を覆わないときは、その面の重心の画素を 1 つ塗る。消えはしないが、形は表さない）。
//   - 閉じた多様体か・面の向き・自己交差は確かめない（checkMesh / selfIntersections の役目）。開いたメッシュでも面を塗るだけ。
//   - comparisonFrame は表示の置き方を決めるだけで、画像と形が合っているかを判定しない。重なりの割合などの数値も出さない。
//
// 向きの表（製品の座標系: Z が上。正面は -Y 側から +Y の向きに見る。web/js/viewer.js の「正面 (-Y 側) から見る」と同じ）。
// u = 画面の右へ増える座標、v = 画面の上へ増える座標。どちらもメッシュの軸の ±1 倍なので、座標の値は丸めずにそのまま写る。
//   view    見る位置 → 向き   画面の右   画面の上
//   front   -Y → +Y           +X         +Z
//   back    +Y → -Y           -X         +Z
//   left    -X → +X           -Y         +Z
//   right   +X → -X           +Y         +Z
//   top     +Z → -Z           +X         +Y   （平面図。正面側が画面の下）
//   bottom  -Z → +Z           -X         +Y   （裏返すとき、Y 軸のまわりに回して見上げる。top と左右が反転する）
// front と back、left と right、top と bottom は、互いに左右が反転した像になる（上下はそのまま）。
//
// 格子の決め方: 輪郭の外接枠（面が使う頂点の u, v の範囲）の長辺を resolution 画素にする（pixelSize = 長辺 / resolution）。
// 短辺は ceil(短辺 / pixelSize) 画素（1 以上、resolution 以下）で、格子は外接枠の中心に合わせて置く（はみ出た分は両側へ等しく）。
// 外接枠の短辺が 1 画素に満たない（薄い板を真横から見た）ときも、高さ（幅）は 1 画素になり、外接枠の中心の 1 行（1 列）で塗る。
// 外接枠が 0 幅（すべての面が視線に平行。例: 平らな 1 枚の板の面だけのメッシュを真横から、底のない筒を真上から）なら、
// 投影の面積が 0 なので invalid（reason 'flat'）にし、輪郭を返さない。
//
// 作業量: 面ごとに、投影した三角形の外接矩形が覆う画素の数 + 1 を足したもの（塗る前に数える）。上限（SILHOUETTE_LIMITS.work、
// options.workLimit で下げられる）を超えたら 'limited' にして、マスクを返さない（途中まで塗った輪郭は返さない）。

import { DEGENERATE_CROSS } from './check.js';
import { MESH_LIMITS } from './formats.js';

/** 向きごとの画面の右・上の軸（上の表）。 */
export const SILHOUETTE_VIEWS = Object.freeze({
  front: Object.freeze({ right: Object.freeze([1, 0, 0]), up: Object.freeze([0, 0, 1]) }),
  back: Object.freeze({ right: Object.freeze([-1, 0, 0]), up: Object.freeze([0, 0, 1]) }),
  left: Object.freeze({ right: Object.freeze([0, -1, 0]), up: Object.freeze([0, 0, 1]) }),
  right: Object.freeze({ right: Object.freeze([0, 1, 0]), up: Object.freeze([0, 0, 1]) }),
  top: Object.freeze({ right: Object.freeze([1, 0, 0]), up: Object.freeze([0, 1, 0]) }),
  bottom: Object.freeze({ right: Object.freeze([-1, 0, 0]), up: Object.freeze([0, 1, 0]) }),
});
const VIEW_NAMES = Object.freeze(Object.keys(SILHOUETTE_VIEWS));

/**
 * 上限。resolution は長辺の画素数（整数のみ）。work は上の作業量の上限。面と頂点の数は読み取りの上限（formats.js の MESH_LIMITS）に
 * そろえる（頂点は面ごとに頂点を持つ形まで通すよう面の 3 倍。intersect.js と同じ）。
 */
export const SILHOUETTE_LIMITS = Object.freeze({
  defaultResolution: 128,
  minResolution: 8,
  maxResolution: 512,
  work: 64_000_000, // 自己交差の検査（SELF_INTERSECT_WORK_LIMIT）と同じ桁。製品のサンプル 6 作品は解像度 512 でも 1,700 万以下（実測）
  maxTriangles: MESH_LIMITS.maxTriangles,
  maxVertices: 3 * MESH_LIMITS.maxTriangles,
});

const EMPTY = Object.freeze([]);
const isView = (view) => typeof view === 'string' && Object.hasOwn(SILHOUETTE_VIEWS, view);

function result(status, view, reasons, frame = null, mask = null) {
  return Object.freeze({
    status,
    view: isView(view) ? view : null,
    width: frame ? frame.width : 0,
    height: frame ? frame.height : 0,
    mask,
    extent: frame ? frame.extent : null,
    pixelSize: frame ? frame.pixelSize : null,
    reasons: reasons.length ? Object.freeze(reasons.map((r) => Object.freeze({ ...r }))) : EMPTY,
  });
}

/**
 * 入力を 1 度だけ読み、TypedArray へ写す（以降は写したものだけを使う。getter などで途中から値が変わる入力でも、確かめた値と使う値が同じ）。
 * 読めなければ {code, face?, vertex?}。座標はすべての頂点で確かめる（使われていない頂点でも、数でない値は壊れた入力とみなす）。
 */
function readMesh(mesh) {
  if (mesh === null || typeof mesh !== 'object') return { code: 'shape' };
  const v = mesh.v;
  const f = mesh.f;
  if (!Array.isArray(v) || !Array.isArray(f)) return { code: 'shape' };
  const V = v.length;
  const N = f.length;
  if (N > SILHOUETTE_LIMITS.maxTriangles || V > SILHOUETTE_LIMITS.maxVertices) return { code: 'size' };
  if (N === 0) return { code: 'empty' };
  const faces = new Int32Array(3 * N);
  const used = new Uint8Array(V);
  for (let i = 0; i < N; i++) {
    const t = f[i];
    if (!Array.isArray(t) || t.length !== 3) return { code: 'face', face: i };
    for (let j = 0; j < 3; j++) {
      const a = t[j];
      if (!Number.isInteger(a) || a < 0 || a >= V) return { code: 'index', face: i };
      faces[3 * i + j] = a;
      used[a] = 1;
    }
  }
  const P = new Float64Array(3 * V);
  for (let i = 0; i < V; i++) {
    const p = v[i];
    if (!Array.isArray(p) || p.length !== 3) return { code: 'vertex', vertex: i };
    for (let k = 0; k < 3; k++) {
      const x = p[k];
      if (typeof x !== 'number' || !Number.isFinite(x)) return { code: 'coordinate', vertex: i };
      P[3 * i + k] = x;
    }
  }
  return { V, N, faces, used, P };
}

/** 面 i が 3 次元で面積ゼロか（同じ頂点を 2 度使う、または外積の長さが DEGENERATE_CROSS 未満。checkMesh の degenerate と同じ基準）。 */
function degenerate(faces, P, i) {
  const a = faces[3 * i];
  const b = faces[3 * i + 1];
  const c = faces[3 * i + 2];
  if (a === b || b === c || c === a) return true;
  const e1x = P[3 * b] - P[3 * a]; const e1y = P[3 * b + 1] - P[3 * a + 1]; const e1z = P[3 * b + 2] - P[3 * a + 2];
  const e2x = P[3 * c] - P[3 * a]; const e2y = P[3 * c + 1] - P[3 * a + 1]; const e2z = P[3 * c + 2] - P[3 * a + 2];
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  return !(Math.hypot(nx, ny, nz) >= DEGENERATE_CROSS);
}

// 点 (px, py) が、辺 P→Q（P が辞書順で先）の左にどれだけあるか。辺の端点の順を辞書順に固定するので、同じ辺を共有する 2 つの面で
// まったく同じ計算になり（丸めも同じ）、面の並べ替え・頂点の順の入れ替えでマスクが変わらない。
const edge = (ax, ay, bx, by, px, py) => (bx - ax) * (py - ay) - (by - ay) * (px - ax);
const before = (ax, ay, bx, by) => ax < bx || (ax === bx && ay < by);

/**
 * メッシュを正射影した輪郭。
 * @param {{v: number[][], f: number[][]}} mesh 頂点（座標 3 つ）と面（頂点の番号 3 つ）。単位はそのまま（製品では mm）。
 * @param {{view: 'front'|'back'|'left'|'right'|'top'|'bottom', resolution?: number, workLimit?: number}} options
 * @returns {Readonly<{
 *   status: 'ok'|'limited'|'invalid', view: string|null, width: number, height: number,
 *   mask: Uint8Array|null, extent: {u: [number, number], v: [number, number]}|null, pixelSize: number|null,
 *   reasons: {code: string, face?: number, vertex?: number, work?: number, workLimit?: number}[],
 * }>}
 *   mask は 0/1、行優先（mask[row * width + col]、row 0 が画面の上、col 0 が左）。ok のときだけ。毎回新しく作る（TypedArray は凍結
 *   できないので、受け取った側で書き換えないこと）。extent は面が使う頂点の u, v の範囲（メッシュの単位）。pixelSize は 1 画素の幅（同じ単位）。
 *   limited は作業量の上限を超えた（reasons[0] = {code: 'work', work, workLimit}。width・height・extent・pixelSize は分かるが mask は null）。
 *   invalid は入力が使えない（reasons[0].code: options / view / resolution / read / shape / size / empty / face / index / vertex /
 *   coordinate / degenerate（面積ゼロの面。face）/ range（外接枠が有限の数で表せない）/ flat（投影の面積が 0）。部分的な輪郭は返さない）。
 */
export function meshSilhouette(mesh, options) {
  let view;
  let resolution = SILHOUETTE_LIMITS.defaultResolution;
  let workLimit = SILHOUETTE_LIMITS.work;
  let read;
  try {
    if (options === null || typeof options !== 'object') return result('invalid', null, [{ code: 'options' }]);
    view = options.view;
    if (!isView(view)) return result('invalid', null, [{ code: 'view' }]);
    if (options.resolution !== undefined) resolution = options.resolution;
    if (options.workLimit !== undefined) workLimit = options.workLimit;
    if (!Number.isInteger(resolution) || resolution < SILHOUETTE_LIMITS.minResolution || resolution > SILHOUETTE_LIMITS.maxResolution) {
      return result('invalid', view, [{ code: 'resolution' }]);
    }
    if (!Number.isInteger(workLimit) || workLimit < 0 || workLimit > SILHOUETTE_LIMITS.work) return result('invalid', view, [{ code: 'options' }]);
    read = readMesh(mesh);
  } catch {
    return result('invalid', isView(view) ? view : null, [{ code: 'read' }]);
  }
  if (read.code) {
    const { code, ...detail } = read;
    return result('invalid', view, [{ code, ...detail }]);
  }
  const { V, N, faces, used, P } = read;
  for (let i = 0; i < N; i++) if (degenerate(faces, P, i)) return result('invalid', view, [{ code: 'degenerate', face: i }]);

  // 投影（u, v）と外接枠。軸は ±1 倍なので、値は丸めない。
  const { right, up } = SILHOUETTE_VIEWS[view];
  const ru = right.findIndex((x) => x !== 0);
  const rs = right[ru];
  const uu = up.findIndex((x) => x !== 0);
  const us = up[uu];
  let umin = Infinity; let umax = -Infinity; let vmin = Infinity; let vmax = -Infinity;
  for (let i = 0; i < V; i++) {
    if (!used[i]) continue;
    const u = rs * P[3 * i + ru];
    const w = us * P[3 * i + uu];
    if (u < umin) umin = u;
    if (u > umax) umax = u;
    if (w < vmin) vmin = w;
    if (w > vmax) vmax = w;
  }
  const du = umax - umin;
  const dv = vmax - vmin;
  if (!Number.isFinite(du) || !Number.isFinite(dv)) return result('invalid', view, [{ code: 'range' }]);
  if (du === 0 || dv === 0) return result('invalid', view, [{ code: 'flat' }]);
  const long = Math.max(du, dv);
  const pixelSize = long / resolution;
  if (!(pixelSize > 0) || !Number.isFinite(pixelSize)) return result('invalid', view, [{ code: 'range' }]);
  const side = (d) => (d === long ? resolution : Math.min(resolution, Math.max(1, Math.ceil(d / pixelSize))));
  const width = side(du);
  const height = side(dv);
  const frame = {
    width,
    height,
    pixelSize,
    extent: Object.freeze({ u: Object.freeze([umin, umax]), v: Object.freeze([vmin, vmax]) }),
  };

  // 画素の座標へ: X は左から、Y は上から（画素 (col, row) の中心は (col + 0.5, row + 0.5)）。格子は外接枠の中心に合わせる。
  // 和ではなく差で求める（非常に大きい座標で umin + umax があふれ、誤った輪郭を ok で返さないため）
  const uc = umin + (umax - umin) / 2;
  const vc = vmin + (vmax - vmin) / 2;
  const X = new Float64Array(V);
  const Y = new Float64Array(V);
  for (let i = 0; i < V; i++) {
    if (!used[i]) continue;
    X[i] = (rs * P[3 * i + ru] - uc) / pixelSize + width / 2;
    Y[i] = height / 2 - (us * P[3 * i + uu] - vc) / pixelSize;
  }

  // 1 回目: 作業量を数える（塗る前。上限を超えたら塗らない）。面ごとの、画素の中心が入りうる範囲 [c0, c1] × [r0, r1]。
  const box = new Int32Array(4 * N);
  let work = 0;
  for (let i = 0; i < N; i++) {
    const a = faces[3 * i]; const b = faces[3 * i + 1]; const c = faces[3 * i + 2];
    const xmin = Math.min(X[a], X[b], X[c]); const xmax = Math.max(X[a], X[b], X[c]);
    const ymin = Math.min(Y[a], Y[b], Y[c]); const ymax = Math.max(Y[a], Y[b], Y[c]);
    const c0 = Math.max(0, Math.ceil(xmin - 0.5)); const c1 = Math.min(width - 1, Math.floor(xmax - 0.5));
    const r0 = Math.max(0, Math.ceil(ymin - 0.5)); const r1 = Math.min(height - 1, Math.floor(ymax - 0.5));
    box[4 * i] = c0; box[4 * i + 1] = c1; box[4 * i + 2] = r0; box[4 * i + 3] = r1;
    work += 1 + (c1 >= c0 && r1 >= r0 ? (c1 - c0 + 1) * (r1 - r0 + 1) : 0);
  }
  if (work > workLimit) return result('limited', view, [{ code: 'work', work, workLimit }], frame);

  // 2 回目: 塗る。頂点は辞書順（X, Y）に並べ替えてから計算する（頂点の順・面の向きによらず同じ判定）。
  const mask = new Uint8Array(width * height);
  let painted = 0;
  for (let i = 0; i < N; i++) {
    let a = faces[3 * i]; let b = faces[3 * i + 1]; let c = faces[3 * i + 2];
    if (before(X[b], Y[b], X[a], Y[a])) [a, b] = [b, a];
    if (before(X[c], Y[c], X[b], Y[b])) [b, c] = [c, b];
    if (before(X[b], Y[b], X[a], Y[a])) [a, b] = [b, a];
    const ax = X[a]; const ay = Y[a]; const bx = X[b]; const by = Y[b]; const cx = X[c]; const cy = Y[c];
    const area = edge(ax, ay, bx, by, cx, cy);
    if (area === 0) continue; // 視線に平行な面（3 次元では面積があるが、投影は線）。塗らない
    painted += 1;
    const s = area > 0 ? 1 : -1;
    const c0 = box[4 * i]; const c1 = box[4 * i + 1]; const r0 = box[4 * i + 2]; const r1 = box[4 * i + 3];
    let covered = false;
    for (let r = r0; r <= r1; r++) {
      const py = r + 0.5;
      for (let col = c0; col <= c1; col++) {
        const px = col + 0.5;
        // 縁の上の中心も内側（隣の面との継ぎ目に隙間を作らない）
        if (s * edge(ax, ay, bx, by, px, py) >= 0 && s * edge(bx, by, cx, cy, px, py) >= 0 && -s * edge(ax, ay, cx, cy, px, py) >= 0) {
          mask[r * width + col] = 1;
          covered = true;
        }
      }
    }
    if (!covered) {
      // どの画素の中心も覆わない細い面: 重心の画素を 1 つ塗る（細い部分が消えないように。形は表さない）
      const col = Math.min(width - 1, Math.max(0, Math.floor((ax + bx + cx) / 3)));
      const row = Math.min(height - 1, Math.max(0, Math.floor((ay + by + cy) / 3)));
      mask[row * width + col] = 1;
    }
  }
  if (painted === 0) return result('invalid', view, [{ code: 'flat' }]);
  return result('ok', view, [], frame, mask);
}

/**
 * マスクの境界の画素（1 で、上下左右のどれかが 0 か格子の外）だけを 1 にしたマスク。表示で重ねる線に使う。
 * @param {Uint8Array} mask 0/1、行優先（meshSilhouette と同じ並び）
 * @returns {Readonly<{status: 'ok'|'invalid', width: number, height: number, mask: Uint8Array|null, reasons: {code: string}[]}>}
 *   invalid の reasons[0].code: size（width・height が 1〜SILHOUETTE_LIMITS.maxResolution の整数でない）/ shape（Uint8Array でない・
 *   長さが width × height でない）/ values（0 と 1 以外の値がある）。
 */
export function maskOutline(mask, width, height) {
  const fail = (code) => Object.freeze({ status: 'invalid', width: 0, height: 0, mask: null, reasons: Object.freeze([Object.freeze({ code })]) });
  const okSize = (n) => Number.isInteger(n) && n >= 1 && n <= SILHOUETTE_LIMITS.maxResolution;
  if (!okSize(width) || !okSize(height)) return fail('size');
  if (!(mask instanceof Uint8Array) || mask.length !== width * height) return fail('shape');
  const src = new Uint8Array(mask); // 型付き配列どうしの写し（入力の反復子を通さない）。 写してから読む（読む途中で呼び出し側が書き換えても、確かめた値と使う値が同じ）
  for (let i = 0; i < src.length; i++) if (src[i] > 1) return fail('values');
  const out = new Uint8Array(width * height);
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const i = r * width + c;
      if (!src[i]) continue;
      if (r === 0 || c === 0 || r === height - 1 || c === width - 1 || !src[i - width] || !src[i + width] || !src[i - 1] || !src[i + 1]) out[i] = 1;
    }
  }
  return Object.freeze({ status: 'ok', width, height, mask: out, reasons: EMPTY });
}

/** comparisonFrame が受け取る画像の寸法の上限（画素。縮小画像の想定より十分大きい）。 */
export const COMPARISON_IMAGE_MAX = 16384;

/** same_scale で描く輪郭の大きさの上限（画像の辺の何倍までか。仮の値）。 */
const DRAW_MAX_RATIO = 4;

/** どの mode でも付ける一文（web/js/compare.js の「この画面は、画像と形が合っているかを判定しません。」とそろえる）。 */
export const COMPARISON_DISCLAIMER = 'この表示は、画像と形が合っているかを判定しません。';

/** mode ごとの短い説明（日本語）。 */
export const COMPARISON_NOTES = Object.freeze({
  same_scale: '申告された縮尺で大きさをそろえています。位置は中央に置いただけです。写真には遠近があるため、輪郭はずれて見えます。',
  fit_only: '輪郭を画像の枠に収まる大きさにしています。写っている物の大きさには合わせていません。寸法の比較はできません。',
  side_by_side_unknown: '画像の向きが分からないため、重ねずに並べています。',
  side_by_side_differs: '画像の向きと輪郭の向きが違うため、重ねずに並べています。',
  unavailable: '形の輪郭を用意できないため、比べる表示を出せません。',
});

const frameResult = (mode, scale, offset, note, reasons, draw = null) => Object.freeze({
  mode,
  scale,
  draw: draw ? Object.freeze(draw) : null,
  offset: offset ? Object.freeze(offset) : null,
  note,
  disclaimer: COMPARISON_DISCLAIMER,
  reasons: Object.freeze(reasons.map((code) => Object.freeze({ code }))),
});
const unavailable = (code) => frameResult('unavailable', null, null, COMPARISON_NOTES.unavailable, [code]);

/** 輪郭（meshSilhouette の ok の結果）として使えるか。写した値を返す。 */
function readSilhouette(s) {
  if (s === null || typeof s !== 'object') return null;
  const { status, view, width, height, mask, pixelSize } = s; // 各欄は一度だけ読む（確かめた値と使う値を同じにする）
  if (status !== 'ok' || !isView(view)) return null;
  const okSize = (n) => Number.isInteger(n) && n >= 1 && n <= SILHOUETTE_LIMITS.maxResolution;
  if (!okSize(width) || !okSize(height) || !(mask instanceof Uint8Array) || mask.length !== width * height) return null;
  if (typeof pixelSize !== 'number' || !Number.isFinite(pixelSize) || !(pixelSize > 0)) return null;
  return { view, width, height, pixelSize };
}

/**
 * 輪郭と参考画像を、重ねて見せるか・どの縮尺で置くかを決める。画像の中身は受け取らない（寸法と、利用者が申告した情報だけ）。
 * 条件が揃わないときは、控えめな側（same_scale → fit_only → side_by_side → unavailable）へ倒す。
 * @param {{
 *   silhouette: ReturnType<typeof meshSilhouette>,
 *   image: {width: number, height: number, mmPerPixel?: number|null, view?: string|null},
 *   sized: boolean, unit: string,
 * }} input sized: メッシュの大きさが確定しているか（読み込んだメッシュで単位が不明なら false）。unit: メッシュの単位（'mm' のときだけ縮尺を使う）。
 * @returns {Readonly<{
 *   mode: 'same_scale'|'fit_only'|'side_by_side'|'unavailable',
 *   scale: number|null, draw: {width: number, height: number}|null, offset: {x: number, y: number}|null, note: string, disclaimer: string, reasons: {code: string}[],
 * }>}
 *   scale は「画像の 1 画素あたりの輪郭の画素数」（same_scale は mmPerPixel / pixelSize、fit_only は輪郭の格子を画像に収める値）。
 *   **描くときは draw を使う**: draw は輪郭の格子を画像の上に描く大きさ（画像の画素。width = 輪郭の width ÷ scale）。scale は割る向きなので、
 *   `輪郭の幅 × scale` と書くと大きさが scale² 倍ずれる。same_scale は、描く大きさが 1 画素以上かつ画像の辺の DRAW_MAX_RATIO 倍以内のときだけ
 *   （外れる申告は scale_invalid で fit_only に倒す）。
 *   offset は輪郭の格子の左上を置く画像の画素の位置（中央に置く。画像の中の物の位置は見ていない）。side_by_side・unavailable では
 *   どちらも null（重ねない）。どの mode でも、重なりの割合などの数値の評価は返さない。
 *   reasons の code: silhouette / image / read（unavailable の理由）、view_unknown / view_differs（side_by_side）、
 *   not_sized / unit_not_mm / scale_unknown / scale_invalid（fit_only。申告の縮尺が無い・使えない）。
 */
export function comparisonFrame(input) {
  let sil;
  let iw;
  let ih;
  let mmPerPixel;
  let imageView;
  let sized;
  let unit;
  try {
    if (input === null || typeof input !== 'object') return unavailable('read');
    sil = readSilhouette(input.silhouette);
    if (!sil) return unavailable('silhouette');
    const image = input.image;
    if (image === null || typeof image !== 'object') return unavailable('image');
    iw = image.width;
    ih = image.height;
    mmPerPixel = image.mmPerPixel;
    imageView = image.view;
    sized = input.sized;
    unit = input.unit;
  } catch {
    return unavailable('read');
  }
  const okImage = (n) => Number.isInteger(n) && n >= 1 && n <= COMPARISON_IMAGE_MAX;
  if (!okImage(iw) || !okImage(ih)) return unavailable('image');

  // 向き: 申告が無い・知らない値なら不明。輪郭と違えば重ねない。
  if (!isView(imageView)) return frameResult('side_by_side', null, null, COMPARISON_NOTES.side_by_side_unknown, ['view_unknown']);
  if (imageView !== sil.view) return frameResult('side_by_side', null, null, COMPARISON_NOTES.side_by_side_differs, ['view_differs']);

  const drawn = (scale) => ({ width: sil.width / scale, height: sil.height / scale });
  const centered = (draw) => ({ x: (iw - draw.width) / 2, y: (ih - draw.height) / 2 });
  // 縮尺: 大きさが確定（sized === true かつ unit === 'mm'）で、申告の mmPerPixel が有限の正の数のときだけ。
  const reasons = [];
  if (sized !== true) reasons.push('not_sized');
  if (unit !== 'mm') reasons.push('unit_not_mm');
  if (mmPerPixel === undefined || mmPerPixel === null) reasons.push('scale_unknown');
  else if (typeof mmPerPixel !== 'number' || !Number.isFinite(mmPerPixel) || !(mmPerPixel > 0)) reasons.push('scale_invalid');
  if (reasons.length === 0) {
    const scale = mmPerPixel / sil.pixelSize;
    const draw = drawn(scale);
    const plausible = (n, side) => Number.isFinite(n) && n >= 1 && n <= side * DRAW_MAX_RATIO;
    if (Number.isFinite(scale) && scale > 0 && plausible(draw.width, iw) && plausible(draw.height, ih)) {
      return frameResult('same_scale', scale, centered(draw), COMPARISON_NOTES.same_scale, [], draw);
    }
    reasons.push('scale_invalid'); // 申告の縮尺では、輪郭が 1 画素未満か、画像よりはるかに大きくなる
  }
  // 外接枠（輪郭の格子）を画像に収める（縦横比を保つ）。
  const scale = Math.max(sil.width / iw, sil.height / ih);
  const draw = drawn(scale);
  return frameResult('fit_only', scale, centered(draw), COMPARISON_NOTES.fit_only, reasons, draw);
}
