// 外部で作られたメッシュの検査。形状エンジンが作るメッシュ（必ず閉じている）と違い、
// 穴・重複・裏返った面・ばらばらの破片を含み得るので、「何がどれだけ壊れているか」を数えて返す。
//
// ここで実測するもの: 頂点・面の数、外寸、境界の辺（穴）、3 面以上が共有する辺、向きの食い違い、面積ゼロの面、
// つながった塊の数、体積（閉じていて向きがそろっているときだけ意味を持つ）。
// 閉じていて向きがそろっているときは、さらに辺でつながった塊（シェル）ごとに、体積・入れ子の深さ・裏返り・体積なしを見る
// （全体の体積の合計だけでは、外向きの立体と離れた所にある裏返った塊を合わせたメッシュを見逃すため）。
// 検査しないもの（unverified に明示する）: 自己交差、肉厚、内部に隠れた面、印刷できるかどうか。

import { vec } from '../geometry/inspect.js';

const { sub, cross, dot } = vec;

// ---------------------------------------------------------------- シェル（辺でつながった塊）ごとの検査
//
// 入れ子の深さ = そのシェルを内側に含む、ほかのシェルの数。深さが偶数のシェルは外向き（体積が正）、奇数のシェルは空洞
// （体積が負）が正しい。食い違うシェルが「裏返ったシェル」。
// 内外の判定は一般化された巻き数（三角形ごとの立体角の和 ÷ 4π。立体角は Van Oosterom–Strackee の式）で行う。閉じていて
// 向きのそろったシェルなら、内側で ±1（符号はそのシェルの向き）、外側で 0 になり、射線の交差数のように辺や頂点に当たって
// 数え違えることがない。点がシェルの面の上（またはごく近く）にあるときや、値が整数にならないときは「判定できない」とし、
// 合格扱いにしない。
// 面の多いシェルの巻き数は、面を空間で分けた木を使って速く・厳密に求める: 点を含まない枝の面の集まりは、その枝の外寸の箱の
// 中心と、集まりの縁（境界の辺）を結んだ扇に置き換えても、箱の外の点から見た立体角が変わらない（両者を合わせた閉じた面は
// 箱の中にあり、箱の外の点での巻き数は 0）。

/** 判定の上限。超えたら打ち切り、判定できなかった扱い（書き出し不可）にする。 */
export const SHELL_LIMITS = Object.freeze({
  /** 外寸の箱で入れ子の候補をふるうときに調べる組の数。 */
  pairs: 20_000_000,
  /** 立体角を計算する三角形の数（木の扇の三角形を含む）の合計。 */
  work: 40_000_000,
});
/** 面の外積の長さ（面積の 2 倍）がこれ未満の三角形を、面積ゼロの面とみなす。書き出す精度での検算（checkStoredPrecision）も同じ値。 */
export const DEGENERATE_CROSS = 1e-12;
const LEAF = 8; // 木の葉に入れる面の数
const TREE_MIN_FACES = 256; // これより面の少ないシェルは、木を作らずに全部の面で計算する
const TREE_MIN_QUERIES = 16; // 内外を問い合わせるシェルがこれより少なければ、木を作らない
const SAMPLES = 3; // 1 つのシェルにつき試す点の数（巻き数が整数にならないときに、次の点を試す）
const FOUR_PI = 4 * Math.PI;

/** 原点に置いた点から見た三角形 (a, b, c)（点からの相対座標）の符号つき立体角。 */
function solidAngle(ax, ay, az, bx, by, bz, cx, cy, cz) {
  const la = Math.sqrt(ax * ax + ay * ay + az * az);
  const lb = Math.sqrt(bx * bx + by * by + bz * bz);
  const lc = Math.sqrt(cx * cx + cy * cy + cz * cz);
  const det = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  const den = la * lb * lc + (ax * bx + ay * by + az * bz) * lc + (ax * cx + ay * cy + az * cz) * lb + (bx * cx + by * cy + bz * cz) * la;
  return 2 * Math.atan2(det, den);
}

/** 点（原点）が三角形 (a, b, c) の上、または eps 以内にあるか。立体角の式は面の上で値が決まらないので、先に除く。 */
function touches(ax, ay, az, bx, by, bz, cx, cy, cz, eps) {
  const la = Math.sqrt(ax * ax + ay * ay + az * az);
  const lb = Math.sqrt(bx * bx + by * by + bz * bz);
  const lc = Math.sqrt(cx * cx + cy * cy + cz * cz);
  if (la <= eps || lb <= eps || lc <= eps) return true;
  const det = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  // 面の平面までの距離 = |det| / |n|、|n| ≤ la·lb + lb·lc + lc·la。ほとんどの面はここで除ける
  if (Math.abs(det) > eps * (la * lb + lb * lc + lc * la)) return false;
  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const wx = cx - ax, wy = cy - ay, wz = cz - az;
  const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
  const nn = nx * nx + ny * ny + nz * nz;
  if (!(nn > 0)) return false; // 面積ゼロの面（隣の面の辺・頂点で判定される）
  const nl = Math.sqrt(nn);
  if (Math.abs(det) / nl > eps) return false;
  // 平面に乗っている: 三角形の中（縁から eps の余裕を含む）か。各値は、点と 2 頂点で作る三角形の面積の比
  const edge = Math.max(Math.hypot(ux, uy, uz), Math.hypot(wx, wy, wz), Math.hypot(cx - bx, cy - by, cz - bz));
  const tol = (eps * edge) / nl;
  const u = (nx * (by * cz - bz * cy) + ny * (bz * cx - bx * cz) + nz * (bx * cy - by * cx)) / nn;
  const v = (nx * (cy * az - cz * ay) + ny * (cz * ax - cx * az) + nz * (cx * ay - cy * ax)) / nn;
  const w = (nx * (ay * bz - az * by) + ny * (az * bx - ax * bz) + nz * (ax * by - ay * bx)) / nn;
  return u >= -tol && v >= -tol && w >= -tol;
}

/** 面の並び faces[start, end) の、点 p での立体角の和。点が面に触れていれば NaN。 */
function facesAngle(X, F, faces, start, end, px, py, pz, eps) {
  let sum = 0;
  for (let i = start; i < end; i++) {
    const f = faces[i] * 3;
    const a = F[f] * 3, b = F[f + 1] * 3, c = F[f + 2] * 3;
    const ax = X[a] - px, ay = X[a + 1] - py, az = X[a + 2] - pz;
    const bx = X[b] - px, by = X[b + 1] - py, bz = X[b + 2] - pz;
    const cx = X[c] - px, cy = X[c + 1] - py, cz = X[c + 2] - pz;
    if (touches(ax, ay, az, bx, by, bz, cx, cy, cz, eps)) return NaN;
    sum += solidAngle(ax, ay, az, bx, by, bz, cx, cy, cz);
  }
  return sum;
}

/** 面の並びを、重心の座標 key で k 番目が決まるように並べ替える（quickselect）。穴埋めの交差判定の木（contact.js）でも使う。 */
export function select(order, key, lo, hi, k) {
  while (hi > lo) {
    const mid = (lo + hi) >> 1;
    // 3 点の中央値を軸にする
    const a = key[order[lo]], b = key[order[mid]], c = key[order[hi]];
    const pivot = a < b ? (b < c ? b : a < c ? c : a) : (a < c ? a : b < c ? c : b);
    let i = lo, j = hi;
    while (i <= j) {
      while (key[order[i]] < pivot) i++;
      while (key[order[j]] > pivot) j--;
      if (i <= j) {
        const t = order[i]; order[i] = order[j]; order[j] = t;
        i++; j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return;
  }
}

/**
 * 半辺（面 f の j 番目の辺 = F[3f+j] → F[3f+(j+1)%3]）ごとに、同じ辺を逆向きに持つ面（隣の面）を返す。無ければ -1。
 * 頂点ごとに出ていく半辺の一覧を作って探す（文字列や大きな数の Map を使わない）。出ていく半辺が多い頂点では、
 * 行き先で並べて二分探索する（扇形に何万枚も面が集まる頂点でも遅くならない）。
 */
function halfEdgeTwins(F, vertexCount) {
  const m = F.length;
  const next = (h) => (h % 3 === 2 ? h - 2 : h + 1);
  const start = new Int32Array(vertexCount + 1);
  for (let h = 0; h < m; h++) start[F[h] + 1] += 1;
  for (let i = 0; i < vertexCount; i++) start[i + 1] += start[i];
  const list = new Int32Array(m);
  const fill = start.slice(0, vertexCount);
  for (let h = 0; h < m; h++) list[fill[F[h]]++] = h;
  for (let i = 0; i < vertexCount; i++) {
    if (start[i + 1] - start[i] > 16) list.subarray(start[i], start[i + 1]).sort((p, q) => F[next(p)] - F[next(q)]);
  }
  const twin = new Int32Array(m).fill(-1);
  for (let h = 0; h < m; h++) {
    const u = F[h];
    const v = F[next(h)];
    let lo = start[v];
    let hi = start[v + 1];
    if (hi - lo > 16) {
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (F[next(list[mid])] < u) lo = mid + 1;
        else hi = mid;
      }
      if (lo < start[v + 1] && F[next(list[lo])] === u) twin[h] = (list[lo] / 3) | 0;
    } else {
      for (let k = lo; k < hi; k++) {
        if (F[next(list[k])] === u) {
          twin[h] = (list[k] / 3) | 0;
          break;
        }
      }
    }
  }
  return twin;
}

/**
 * 1 つのシェルの面から、巻き数を速く求めるための木を作る。各節は面の並びの区間 [start, end) と外寸の箱を持ち、
 * 面の集まりの縁（向きつきの辺）は、初めて必要になったときに求める。
 */
function buildTree(ctx, faces) {
  const { X, F } = ctx;
  const n = faces.length;
  const order = Int32Array.from(faces);
  // 重心と「面 → order の中の位置」は面の番号で引く。木ごとに自分のシェルの面だけを書くので、木どうしで共有できる
  ctx.cent ??= [new Float64Array(F.length / 3), new Float64Array(F.length / 3), new Float64Array(F.length / 3)];
  ctx.pos ??= new Int32Array(F.length / 3);
  const cent = ctx.cent;
  for (const f of order) {
    for (let k = 0; k < 3; k++) cent[k][f] = (X[F[3 * f] * 3 + k] + X[F[3 * f + 1] * 3 + k] + X[F[3 * f + 2] * 3 + k]) / 3;
  }
  // 葉は LEAF / 2 枚以上の面を持つので、節の数は n を超えない
  const size = n + 1;
  const tree = {
    order,
    count: 0,
    start: new Int32Array(size),
    end: new Int32Array(size),
    left: new Int32Array(size),
    right: new Int32Array(size),
    box: new Float64Array(6 * size),
    edges: new Array(size).fill(null),
  };
  const { start: S, end: E, left: Lf, right: R, box: B } = tree;
  const build = (start, end) => {
    const id = tree.count++;
    S[id] = start;
    E[id] = end;
    Lf[id] = -1;
    if (end - start <= LEAF) {
      for (let k = 0; k < 3; k++) {
        B[6 * id + k] = Infinity;
        B[6 * id + 3 + k] = -Infinity;
      }
      for (let i = start; i < end; i++) {
        const f = order[i] * 3;
        for (let j = 0; j < 3; j++) {
          const p = F[f + j] * 3;
          for (let k = 0; k < 3; k++) {
            if (X[p + k] < B[6 * id + k]) B[6 * id + k] = X[p + k];
            if (X[p + k] > B[6 * id + 3 + k]) B[6 * id + 3 + k] = X[p + k];
          }
        }
      }
      return id;
    }
    // 重心の広がりがいちばん大きい向きで、面の数が半分ずつになるように分ける
    const [cx, cy, cz] = cent;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = start; i < end; i++) {
      const f = order[i];
      const x = cx[f], y = cy[f], z = cz[f];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (z < z0) z0 = z;
      if (z > z1) z1 = z;
    }
    const axis = x1 - x0 >= y1 - y0 ? (x1 - x0 >= z1 - z0 ? 0 : 2) : (y1 - y0 >= z1 - z0 ? 1 : 2);
    const mid = (start + end) >> 1;
    select(order, cent[axis], start, end - 1, mid);
    const left = build(start, mid);
    const right = build(mid, end);
    Lf[id] = left;
    R[id] = right;
    for (let k = 0; k < 3; k++) {
      B[6 * id + k] = Math.min(B[6 * left + k], B[6 * right + k]);
      B[6 * id + 3 + k] = Math.max(B[6 * left + 3 + k], B[6 * right + 3 + k]);
    }
    return id;
  };
  build(0, n);
  for (let i = 0; i < n; i++) ctx.pos[order[i]] = i;
  return tree;
}

/** 節の面の集まりの縁: 隣の面が節の外にある半辺。向きは面の向きのまま（扇がその集まりと同じ縁を持つように）。 */
function nodeEdges(ctx, tree, id) {
  const { F, twin, pos } = ctx;
  const { order } = tree;
  const start = tree.start[id];
  const end = tree.end[id];
  const out = [];
  for (let i = start; i < end; i++) {
    const f = order[i];
    for (let j = 0; j < 3; j++) {
      const other = twin[3 * f + j];
      const at = other < 0 ? -1 : pos[other];
      if (at < start || at >= end) out.push(F[3 * f + j], F[3 * f + (j === 2 ? 0 : j + 1)]);
    }
  }
  return (tree.edges[id] = Int32Array.from(out));
}

/** 木を使った、点 p での立体角の和。work は計算した三角形の数を足していく入れ物。点が面に触れていれば NaN。 */
function treeAngle(ctx, tree, px, py, pz, eps, work) {
  const { X, F } = ctx;
  const { box: b, left, right, order } = tree;
  const stack = [0];
  let sum = 0;
  while (stack.length) {
    const id = stack.pop();
    const o = 6 * id;
    if (px < b[o] - eps || py < b[o + 1] - eps || pz < b[o + 2] - eps || px > b[o + 3] + eps || py > b[o + 4] + eps || pz > b[o + 5] + eps) {
      // 点を含まない枝: 箱の中心から縁へ張った扇で置き換える
      const qx = (b[o] + b[o + 3]) / 2 - px, qy = (b[o + 1] + b[o + 4]) / 2 - py, qz = (b[o + 2] + b[o + 5]) / 2 - pz;
      const edges = tree.edges[id] ?? nodeEdges(ctx, tree, id);
      for (let i = 0; i < edges.length; i += 2) {
        const u = edges[i] * 3, v = edges[i + 1] * 3;
        sum += solidAngle(qx, qy, qz, X[u] - px, X[u + 1] - py, X[u + 2] - pz, X[v] - px, X[v + 1] - py, X[v + 2] - pz);
      }
      work.count += edges.length / 2;
    } else if (left[id] < 0) {
      const angle = facesAngle(X, F, order, tree.start[id], tree.end[id], px, py, pz, eps);
      work.count += tree.end[id] - tree.start[id];
      if (Number.isNaN(angle)) return NaN;
      sum += angle;
    } else {
      stack.push(left[id], right[id]);
    }
  }
  return sum;
}

/** 座標と面を型つき配列にまとめる（計算の繰り返しで速くするため）。 */
function packMesh(mesh) {
  const X = new Float64Array(mesh.v.length * 3);
  for (let i = 0; i < mesh.v.length; i++) {
    const p = mesh.v[i];
    X[3 * i] = p[0]; X[3 * i + 1] = p[1]; X[3 * i + 2] = p[2];
  }
  const F = new Int32Array(mesh.f.length * 3);
  for (let i = 0; i < mesh.f.length; i++) {
    const t = mesh.f[i];
    F[3 * i] = t[0]; F[3 * i + 1] = t[1]; F[3 * i + 2] = t[2];
  }
  return { X, F };
}

/**
 * シェルの分け方（面ごとのシェル番号）から、シェルごとの体積・入れ子の深さ・裏返り・体積なしを求める。
 * 前提: メッシュは閉じていて、向きがそろっている（checkMesh の closed && oriented）。
 */
function analyzeShells(mesh, shellOfFace, shellCount, limits = SHELL_LIMITS, packed = packMesh(mesh)) {
  const { X, F } = packed;
  const vertexCount = mesh.v.length;
  const faceCount = mesh.f.length;
  const ctx = { X, F, twin: packed.twin ?? null, cent: null, pos: null };
  // シェルごとの面の並び（CSR）
  const offsets = new Int32Array(shellCount + 1);
  for (let i = 0; i < faceCount; i++) offsets[shellOfFace[i] + 1] += 1;
  for (let s = 0; s < shellCount; s++) offsets[s + 1] += offsets[s];
  const faceList = new Int32Array(faceCount);
  const fill = offsets.slice(0, shellCount);
  for (let i = 0; i < faceCount; i++) faceList[fill[shellOfFace[i]]++] = i;

  const volume = new Float64Array(shellCount);
  const box = new Float64Array(shellCount * 6);
  const samples = []; // シェルごとに、面積の大きい面の重心（最大 SAMPLES 個）
  let overall = 0;
  for (let s = 0; s < shellCount; s++) {
    const start = offsets[s], end = offsets[s + 1];
    // 体積はシェルの最初の頂点を基準に測る（原点から遠いシェルでの桁落ちを抑える）
    const r = F[3 * faceList[start]] * 3;
    const rx = X[r], ry = X[r + 1], rz = X[r + 2];
    const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const best = []; // [面積, 面] を面積の大きい順に最大 SAMPLES 個
    let sum = 0;
    for (let i = start; i < end; i++) {
      const f = faceList[i] * 3;
      const a = F[f] * 3, bb = F[f + 1] * 3, c = F[f + 2] * 3;
      const ax = X[a] - rx, ay = X[a + 1] - ry, az = X[a + 2] - rz;
      const bx = X[bb] - rx, by = X[bb + 1] - ry, bz = X[bb + 2] - rz;
      const cx = X[c] - rx, cy = X[c + 1] - ry, cz = X[c + 2] - rz;
      sum += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
      for (let k = 0; k < 3; k++) {
        const lo = Math.min(X[a + k], X[bb + k], X[c + k]);
        const hi = Math.max(X[a + k], X[bb + k], X[c + k]);
        if (lo < b[k]) b[k] = lo;
        if (hi > b[3 + k]) b[3 + k] = hi;
      }
      const ux = bx - ax, uy = by - ay, uz = bz - az, wx = cx - ax, wy = cy - ay, wz = cz - az;
      const area2 = (uy * wz - uz * wy) ** 2 + (uz * wx - ux * wz) ** 2 + (ux * wy - uy * wx) ** 2;
      if (best.length < SAMPLES || area2 > best[best.length - 1][0]) {
        best.push([area2, faceList[i]]);
        best.sort((p, q) => q[0] - p[0]);
        if (best.length > SAMPLES) best.pop();
      }
    }
    volume[s] = sum / 6;
    box.set(b, 6 * s);
    for (let k = 0; k < 3; k++) overall = Math.max(overall, b[3 + k] - b[k]);
    samples.push(best.map(([, f]) => [0, 1, 2].map((k) => (X[F[3 * f] * 3 + k] + X[F[3 * f + 1] * 3 + k] + X[F[3 * f + 2] * 3 + k]) / 3)));
  }
  // 体積なしの下限は、メッシュ全体と同じ考え方（そのシェルのいちばん長い外寸の 3 乗 × 1e-9）
  const flat = new Uint8Array(shellCount);
  const solids = [];
  for (let s = 0; s < shellCount; s++) {
    const longest = Math.max(box[6 * s + 3] - box[6 * s], box[6 * s + 4] - box[6 * s + 1], box[6 * s + 5] - box[6 * s + 2]);
    if (Math.abs(volume[s]) > 1e-9 * longest ** 3) solids.push(s);
    else flat[s] = 1;
  }
  // 面の上にある・ごく近いとみなす距離。座標の丸め（float32 の STL など）で生じる差より十分大きく、造形の寸法より十分小さい
  const eps = 1e-6 * overall;

  const depth = new Int32Array(shellCount);
  const unresolved = new Uint8Array(shellCount);
  let limited = false;
  // 1. 外寸の箱でふるう: S が T の内側にあり得るのは、S の箱が T の箱に入り、S の体積の大きさが T 以下のときだけ。
  //    S の箱の最小の角を一様な格子に入れておき、T の箱に重なる格子の升だけを調べる（破片が格子状に並んでも速い）。
  const candidates = new Map(); // T → [S, …]
  if (solids.length > 1) {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const s of solids) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], box[6 * s + k]);
        hi[k] = Math.max(hi[k], box[6 * s + k]);
      }
    }
    const g = Math.max(1, Math.min(64, Math.round(Math.cbrt(solids.length))));
    const cellOf = (value, k) => (hi[k] > lo[k] ? Math.min(g - 1, Math.max(0, Math.floor(((value - lo[k]) / (hi[k] - lo[k])) * g))) : 0);
    const cellStart = new Int32Array(g * g * g + 1);
    const cellIndex = (s) => (cellOf(box[6 * s], 0) * g + cellOf(box[6 * s + 1], 1)) * g + cellOf(box[6 * s + 2], 2);
    for (const s of solids) cellStart[cellIndex(s) + 1] += 1;
    for (let c = 0; c < g * g * g; c++) cellStart[c + 1] += cellStart[c];
    const cellShells = new Int32Array(solids.length);
    const cursor = cellStart.slice(0, g * g * g);
    for (const s of solids) cellShells[cursor[cellIndex(s)]++] = s;
    let pairs = 0;
    outer: for (const t of solids) {
      const tb = 6 * t;
      const from = [0, 1, 2].map((k) => cellOf(box[tb + k] - eps, k));
      const to = [0, 1, 2].map((k) => cellOf(box[tb + 3 + k] + eps, k));
      for (let x = from[0]; x <= to[0]; x++) {
        for (let y = from[1]; y <= to[1]; y++) {
          for (let z = from[2]; z <= to[2]; z++) {
            const c = (x * g + y) * g + z;
            pairs += 1; // 空の升も数える（大きな T が多い場合の上限）
            for (let i = cellStart[c]; i < cellStart[c + 1]; i++) {
              if (++pairs > limits.pairs) { limited = true; break outer; }
              const s = cellShells[i];
              if (s === t) continue;
              const sb = 6 * s;
              let inside = Math.abs(volume[s]) <= Math.abs(volume[t]) * (1 + 1e-9);
              for (let k = 0; k < 3 && inside; k++) inside = box[sb + k] >= box[tb + k] - eps && box[sb + 3 + k] <= box[tb + 3 + k] + eps;
              if (!inside) continue;
              if (!candidates.has(t)) candidates.set(t, []);
              candidates.get(t).push(s);
            }
          }
        }
      }
    }
  }
  // 2. 候補の組だけ、巻き数で内外を決める。値が 0 なら外、T の向きと同じ符号の ±1 なら内、それ以外は判定できない。
  const work = { count: 0 };
  if (!limited) {
    outer: for (const [t, list] of candidates) {
      const start = offsets[t], end = offsets[t + 1];
      const size = end - start;
      // 木を作る手間は、全部の面での計算の 20 回ぶんほど（実測）。問い合わせが少なければ作らない
      let tree = null;
      if (size >= TREE_MIN_FACES && list.length >= TREE_MIN_QUERIES) {
        ctx.twin ??= halfEdgeTwins(F, vertexCount);
        // 扇への置き換えは、シェルが閉じていること（どの辺にも、同じシェルの中に隣の面があること）が前提
        let closed = true;
        for (let i = start; i < end && closed; i++) {
          for (let j = 0; j < 3; j++) {
            const other = ctx.twin[3 * faceList[i] + j];
            if (other < 0 || shellOfFace[other] !== t) closed = false;
          }
        }
        if (!closed) {
          for (const s of list) unresolved[s] = 1;
          continue;
        }
        tree = buildTree(ctx, faceList.subarray(start, end));
      }
      const sign = Math.sign(volume[t]);
      for (const s of list) {
        let verdict = null;
        for (const [px, py, pz] of samples[s]) {
          let angle;
          if (tree) angle = treeAngle(ctx, tree, px, py, pz, eps, work);
          else {
            angle = facesAngle(X, F, faceList, start, end, px, py, pz, eps);
            work.count += size;
          }
          // 点が T の面の上にある = S と T が接している（または重なっている）。内外は決められないので、ほかの点を試さずに打ち切る
          if (Number.isNaN(angle)) break;
          const w = angle / FOUR_PI;
          const r = Math.round(w);
          if (Number.isFinite(w) && Math.abs(w - r) <= 0.1 && (r === 0 || r === sign)) {
            verdict = r !== 0;
            break;
          }
        }
        if (verdict === null) unresolved[s] = 1;
        else if (verdict) depth[s] += 1;
        if (work.count > limits.work) { limited = true; break outer; }
      }
    }
  }
  if (limited) for (const s of solids) unresolved[s] = 1;
  const shells = [];
  for (let s = 0; s < shellCount; s++) {
    const known = !flat[s] && !unresolved[s];
    shells.push({
      faces: faceList.slice(offsets[s], offsets[s + 1]),
      volume: volume[s],
      min: [box[6 * s], box[6 * s + 1], box[6 * s + 2]],
      max: [box[6 * s + 3], box[6 * s + 4], box[6 * s + 5]],
      flat: Boolean(flat[s]),
      unresolved: Boolean(!flat[s] && unresolved[s]),
      depth: known ? depth[s] : null,
      inverted: known ? (depth[s] % 2 === 0) !== (volume[s] > 0) : false,
    });
  }
  return { shells, limited, work: work.count };
}

/** 面を、辺でつながった塊（シェル）に分ける。返すのは面ごとのシェル番号（0 から）と、シェルの数。 */
function faceShells(faceCount, pairs) {
  const parent = new Int32Array(faceCount);
  for (let i = 0; i < faceCount; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  for (let i = 0; i < pairs.length; i += 2) {
    const a = find(pairs[i]);
    const b = find(pairs[i + 1]);
    if (a !== b) parent[b] = a;
  }
  const index = new Int32Array(faceCount).fill(-1);
  const shellOfFace = new Int32Array(faceCount);
  let count = 0;
  for (let i = 0; i < faceCount; i++) {
    const root = find(i);
    if (index[root] < 0) index[root] = count++;
    shellOfFace[i] = index[root];
  }
  return { shellOfFace, count };
}

/**
 * シェル（辺でつながった塊）ごとの情報。修復処理（向き直し）が再利用する。
 * 前提: メッシュは閉じていて、各シェルの中で面の向きがそろっている（checkMesh の closed && oriented）。
 * 前提を満たさないメッシュでは、結果は意味を持たない（体積・深さが正しくない）。
 * @returns {{shells: Array<{faces: Int32Array, volume: number, min: number[], max: number[], flat: boolean, unresolved: boolean, depth: number | null, inverted: boolean}>, limited: boolean}}
 *   faces はそのシェルの面の添字（mesh.f の番号）。depth は入れ子の深さ（体積なし・判定できないシェルは null）。
 *   inverted は「深さから見て向きが逆」（偶数の深さで体積が負、奇数の深さで体積が正）。limited は上限で打ち切ったこと
 *   （そのときは体積のあるシェルすべてが unresolved）。
 */
export function meshShells(mesh, limits = SHELL_LIMITS) {
  const packed = packMesh(mesh);
  packed.twin = halfEdgeTwins(packed.F, mesh.v.length);
  const pairs = [];
  for (let h = 0; h < packed.twin.length; h++) if (packed.twin[h] >= 0) pairs.push((h / 3) | 0, packed.twin[h]);
  const { shellOfFace, count } = faceShells(mesh.f.length, pairs);
  const { shells, limited } = analyzeShells(mesh, shellOfFace, count, limits, packed);
  return { shells, limited };
}

/** 塊を数えるための素集合（頂点を面でつなぐ）。 */
function components(vertexCount, faces) {
  const parent = new Int32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const used = new Uint8Array(vertexCount);
  for (const [a, b, c] of faces) {
    used[a] = used[b] = used[c] = 1;
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
    const rc = find(c);
    const root = find(a);
    if (rc !== root) parent[rc] = root;
  }
  const roots = new Set();
  let unused = 0;
  for (let i = 0; i < vertexCount; i++) {
    if (used[i]) roots.add(find(i));
    else unused += 1;
  }
  return { count: roots.size, unused };
}

/**
 * @param {{v: number[][], f: number[][]}} mesh
 * @param {{shellLimits?: {pairs: number, work: number}}} [options] シェルの内外判定の上限（試験で打ち切りを確かめるため）
 * @returns メッシュの状態。watertight が true なら「閉じていて、向きがそろい、面積ゼロの面が無く、体積が正で、
 *   どのシェルも入れ子の深さに合った向きで体積がある」。
 */
export function checkMesh(mesh, { shellLimits = SHELL_LIMITS } = {}) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of mesh.v) {
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  const edges = new Map(); // 無向の辺 → [共有する面の数, 向きの和, 最初の面]
  const neighbours = []; // 辺を共有する面の組（シェルに分けるため）
  let volume = 0;
  let area = 0;
  let degenerate = 0;
  for (let i = 0; i < mesh.f.length; i++) {
    const [a, b, c] = mesh.f[i];
    const A = mesh.v[a];
    const B = mesh.v[b];
    const C = mesh.v[c];
    const n = cross(sub(B, A), sub(C, A));
    const len = Math.hypot(n[0], n[1], n[2]);
    if (a === b || b === c || c === a || len < DEGENERATE_CROSS) degenerate += 1;
    else area += len / 2;
    volume += dot(A, cross(B, C)) / 6;
    for (const [x, y] of [[a, b], [b, c], [c, a]]) {
      if (x === y) continue;
      const key = x < y ? `${x},${y}` : `${y},${x}`;
      const edge = edges.get(key);
      if (edge === undefined) {
        edges.set(key, [1, x < y ? 1 : -1, i]);
        continue;
      }
      edge[0] += 1;
      edge[1] += x < y ? 1 : -1;
      neighbours.push(i, edge[2]);
    }
  }
  let boundaryEdges = 0; // 1 面にしか属さない辺（穴・開いた縁）
  let nonManifoldEdges = 0; // 3 面以上が共有する辺
  let misorientedEdges = 0; // 2 面が共有するが、向きがそろっていない辺（片方の面が裏返っている）
  for (const [count, direction] of edges.values()) {
    if (count === 1) boundaryEdges += 1;
    else if (count > 2) nonManifoldEdges += 1;
    else if (direction !== 0) misorientedEdges += 1;
  }
  const parts = components(mesh.v.length, mesh.f);
  const closed = boundaryEdges === 0 && nonManifoldEdges === 0;
  const oriented = misorientedEdges === 0;
  const dimensions = max.map((value, k) => (mesh.v.length ? value - min[k] : 0));
  // 体積が「無い」とみなす下限。いちばん長い外寸の 3 乗に対する比で決める（単位が分からないので、絶対値では決められない。
  // 外寸の箱の体積を基準にすると、斜めに置かれた平らな形や、箱ごと薄い形を見逃す）。
  // 面がつながっていても、全頂点が 1 つの平面に載っている・折りたたまれている形は、ここで体積なしになる。
  const volumeFloor = 1e-9 * Math.max(...dimensions) ** 3;
  const solid = closed && oriented && Math.abs(volume) > volumeFloor;
  // シェルごとの検査は、閉じていて向きがそろっているときだけ意味を持つ（そうでなければ null）
  let shells = null;
  let invertedShells = null;
  let flatShells = null;
  let unresolvedShells = null;
  let shellCheckLimited = false;
  if (closed && oriented) {
    const grouped = faceShells(mesh.f.length, neighbours);
    const result = analyzeShells(mesh, grouped.shellOfFace, grouped.count, shellLimits);
    shells = grouped.count;
    invertedShells = result.shells.filter((shell) => shell.inverted).length;
    flatShells = result.shells.filter((shell) => shell.flat).length;
    unresolvedShells = result.shells.filter((shell) => shell.unresolved).length;
    shellCheckLimited = result.limited;
  }
  const shellsSound = invertedShells === 0 && flatShells === 0 && unresolvedShells === 0;
  const watertight = solid && degenerate === 0 && volume > 0 && mesh.f.length > 0 && shellsSound;
  return {
    vertices: mesh.v.length,
    triangles: mesh.f.length,
    min,
    max,
    dimensions,
    area,
    // 体積は、閉じていて向きがそろっているときだけ正しい。そうでなければ null（誤った数を見せない）。
    volume: closed && oriented ? volume : null,
    // 全体が裏返っている（面の向きを一括で反転すれば直る）: 体積のあるすべてのシェルが、入れ子の深さから見て逆向き。
    // 一部のシェルだけが逆向きのときは false にし、invertedShells で報告する。
    inverted: solid && invertedShells > 0 && invertedShells === shells && flatShells === 0 && unresolvedShells === 0,
    flat: closed && oriented && !solid, // 閉じているが体積が無い（平面に載っている・折りたたまれている）
    // 辺でつながった塊（シェル）の数と、そのうち入れ子の深さから見て逆向きのもの・体積の無いもの・内外を判定できなかったもの。
    // 判定できなかったシェルは、成立していない扱い（安全側）。shellCheckLimited は計算の上限で打ち切ったこと。
    shells,
    invertedShells,
    flatShells,
    unresolvedShells,
    shellCheckLimited,
    boundaryEdges,
    nonManifoldEdges,
    misorientedEdges,
    degenerate,
    components: parts.count,
    unusedVertices: parts.unused,
    closed,
    oriented,
    watertight,
    unverified: ['自己交差', '肉厚', '内部に隠れた面', '印刷できるかどうか'],
  };
}

/**
 * 書き出すファイルに実際に保存される座標（float32、ファイルの単位）でも、検査した立体がそのまま成り立つかを確かめる。
 *
 * STL と GLB は、面ごとに 3 頂点の座標を書く（頂点を番号で共有しない）。読み手は同じ座標の頂点を 1 つにまとめるので、
 * float64 では別々だったごく近い頂点が float32 で同じ値になると、面が潰れ、辺を 3 面以上が共有する、検査したのとは別の形になる。
 * 3MF の書き出し（shared/geometry/threemf.js の checkRounding）と同じ考え方で、潰れる面を消して整えることはせず、断る材料を返す。
 * 3MF と違い頂点の番号が残らないので、潰れる面に加えて「別々の頂点が同じ値になること」（位相の変化）も数える。
 *
 * 1. 別々の頂点が同じ保存値になる（merged）、または保存値で面積ゼロになる面（collapsed）があれば、成立しない。
 * 2. どちらも無ければ、読み手が組み立てる面のつながり（閉じているか・向き・塊の分け方）は検査したものと同じなので、
 *    保存値の座標で、checkMesh の残りの判定（面積ゼロ・体積・塊ごとの体積と入れ子の向き）をやり直す。
 * @param {{v: number[][], f: number[][]}} mesh checkMesh で watertight と判定されたメッシュ（mm）
 * @param {Record<string, {store: (x: number) => number, toMm: number}>} formats 形式ごとの、mm の座標 → 保存される値と、
 *   保存される値 → mm の倍率（float32 の値に掛けても丸めが起きない数: 1 や 1000）
 * @returns {Record<string, {merged: number, collapsed: number, sound: boolean}>}
 */
export function checkStoredPrecision(mesh, formats, { shellLimits = SHELL_LIMITS } = {}) {
  const n = mesh.v.length;
  const m = mesh.f.length;
  const { F } = packMesh({ v: [], f: mesh.f });
  let topology = null; // 面のつながりと塊の分け方（形式によらないので 1 度だけ作る）
  const result = {};
  for (const [name, { store, toMm }] of Object.entries(formats)) {
    // 保存される値を mm で持つ（-0 は 0 にそろえる。読み手は同じ値として扱う）
    const X = new Float64Array(3 * n);
    let changed = false;
    for (let i = 0; i < n; i++) {
      const p = mesh.v[i];
      for (let k = 0; k < 3; k++) {
        const value = (store(p[k]) + 0) * toMm;
        X[3 * i + k] = value;
        if (value !== p[k]) changed = true;
      }
    }
    if (!changed) {
      result[name] = { merged: 0, collapsed: 0, sound: true };
      continue;
    }
    // 1. 同じ保存値になる頂点（開番地法のハッシュ。文字列を作らない）
    const bits = new Uint32Array(X.buffer);
    let size = 2;
    while (size < 2 * n) size *= 2;
    const table = new Int32Array(size).fill(-1);
    const weld = new Int32Array(n);
    let merged = 0;
    for (let i = 0; i < n; i++) {
      let h = 0x811c9dc5;
      for (let w = 6 * i; w < 6 * i + 6; w++) h = Math.imul(h ^ bits[w], 0x01000193);
      h ^= h >>> 15;
      let slot = h & (size - 1);
      weld[i] = i;
      for (;;) {
        const j = table[slot];
        if (j < 0) {
          table[slot] = i;
          break;
        }
        if (X[3 * j] === X[3 * i] && X[3 * j + 1] === X[3 * i + 1] && X[3 * j + 2] === X[3 * i + 2]) {
          weld[i] = j;
          merged += 1;
          break;
        }
        slot = (slot + 1) & (size - 1);
      }
    }
    let collapsed = 0;
    let volume = 0;
    for (let i = 0; i < m; i++) {
      const a = F[3 * i], b = F[3 * i + 1], c = F[3 * i + 2];
      if (weld[a] === weld[b] || weld[b] === weld[c] || weld[c] === weld[a]) {
        collapsed += 1;
        continue;
      }
      const ax = X[3 * a], ay = X[3 * a + 1], az = X[3 * a + 2];
      const bx = X[3 * b], by = X[3 * b + 1], bz = X[3 * b + 2];
      const cx = X[3 * c], cy = X[3 * c + 1], cz = X[3 * c + 2];
      const ux = bx - ax, uy = by - ay, uz = bz - az, wx = cx - ax, wy = cy - ay, wz = cz - az;
      if (Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx) < DEGENERATE_CROSS) collapsed += 1;
      volume += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    }
    if (merged || collapsed) {
      result[name] = { merged, collapsed, sound: false };
      continue;
    }
    // 2. 位相は同じ。保存値の座標で、体積と塊ごとの判定をやり直す（checkMesh の watertight と同じ条件）
    volume /= 6;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) {
        const value = X[3 * i + k];
        if (value < lo[k]) lo[k] = value;
        if (value > hi[k]) hi[k] = value;
      }
    }
    const volumeFloor = 1e-9 * Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) ** 3;
    let sound = volume > 0 && volume > volumeFloor;
    if (sound) {
      if (!topology) {
        const twin = halfEdgeTwins(F, n);
        let count = 0;
        for (let h = 0; h < twin.length; h++) if (twin[h] >= 0) count += 1;
        const pairs = new Int32Array(2 * count);
        for (let h = 0, o = 0; h < twin.length; h++) {
          if (twin[h] >= 0) {
            pairs[o++] = (h / 3) | 0;
            pairs[o++] = twin[h];
          }
        }
        topology = { twin, ...faceShells(m, pairs) };
      }
      const { shells } = analyzeShells(mesh, topology.shellOfFace, topology.count, shellLimits, { X, F, twin: topology.twin });
      sound = shells.every((shell) => !shell.inverted && !shell.flat && !shell.unresolved);
    }
    result[name] = { merged: 0, collapsed: 0, sound };
  }
  return result;
}

/** 検査結果を、利用者向けの「問題 / 注意」の一覧にする。 */
export function meshIssues(check) {
  const issues = [];
  const add = (id, level, text) => issues.push({ id, level, text });
  if (check.boundaryEdges) add('open', 'error', `穴または開いた縁があります（境界の辺 ${check.boundaryEdges.toLocaleString('en-US')} 本）。このままでは立体として扱えません。`);
  if (check.nonManifoldEdges) add('non_manifold', 'error', `3 つ以上の面が共有する辺があります（${check.nonManifoldEdges.toLocaleString('en-US')} 本）。`);
  if (check.misorientedEdges) add('orientation', 'error', `面の向きがそろっていません（${check.misorientedEdges.toLocaleString('en-US')} 本の辺で食い違い）。`);
  if (check.inverted) add('inverted', 'error', '面が全体として裏返っています。');
  if (check.degenerate) add('degenerate', 'error', `面積ゼロの面があります（${check.degenerate.toLocaleString('en-US')} 個）。`);
  if (check.flat) add('no_volume', 'error', '面はつながっていますが、体積がありません（平らにつぶれた形です）。立体として扱えません。');
  // 全体の裏返り・全体の体積なしと同じことを、シェル単位で重ねて言わない
  if (check.invertedShells && !check.inverted) add('inverted_shells', 'error', `一部の塊の面が裏返っています（${check.invertedShells.toLocaleString('en-US')} 個。外側の面・空洞の面の向きが、入れ子の関係と合いません）。`);
  if (check.flatShells && !check.flat) add('flat_shells', 'error', `体積の無い塊があります（${check.flatShells.toLocaleString('en-US')} 個。平らにつぶれた閉じた面です）。`);
  if (check.unresolvedShells) {
    add('shells_unresolved', 'error', check.shellCheckLimited
      ? '塊が多すぎるか面が多すぎるため、塊どうしの内外の関係を確かめきれませんでした。確かめられないため、立体として扱いません。'
      : `塊どうしの内外の関係を判定できない塊があります（${check.unresolvedShells.toLocaleString('en-US')} 個。塊どうしが接している・交わっている可能性があります）。`);
  }
  // 上のどれにも当たらないのに立体として成立していない場合も、必ず「問題」にする（検査の抜けで書き出せる状態にしない）。
  if (!check.watertight && issues.length === 0) add('not_solid', 'error', '立体として成立していません。');
  if (check.components > 1) add('components', 'warn', `つながっていない塊が ${check.components} 個あります（浮いた破片は印刷で失敗することがあります）。`);
  return issues;
}
