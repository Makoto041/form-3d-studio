// 外部で作られたメッシュの修復。決定論的で、AI も形状カーネルも使わない（面のつながりだけを直す）。
//
// 直せるもの（steps で選ぶ。適用の順序は固定）:
//   clean  … 同じ頂点を 2 度使う面、重複した面（同じ向きなら 1 枚に、逆向きの対なら両方）を取り除く
//   debris … つながっていない塊のうち、表面積が最大のもの以外を取り除く
//   orient … 隣り合う面の向きをそろえ、塊（シェル）ごとに、入れ子の深さに合わない向きの塊だけを反転する
//            （外側の塊は外向き、空洞は内向き。深さは検査と同じ meshShells で求める）。
//            閉じていない間は深さを求められないので、全体の体積が負なら全体を反転するだけにし、holes で閉じたあとで
//            塊ごとの判定をやり直す（orient と holes を両方選んだとき）。
//   holes  … 単純な輪になった縁（穴）を三角形で塞ぐ。塞いだ面積（表面積に対する割合）を返す。形を壊さないと確かめられた穴だけを塞ぐ:
//            1. 輪郭を最もよく合う平面（Newell 法の法線。射影した面積が最大になる向き）へ射影し、射影した輪郭が単純（自己交差・
//               接触・折り返しが無い）なら、耳切り法で分ける（polygon.js。新しい頂点を足さない）。単純な多角形の耳切りなので、
//               三角形は射影の上で重ならず、すべて周囲の面と合う向きになる（面積の合計でも確かめ直す）。
//            2. 1 の分け方が、すでにメッシュの辺である対角線を使う場合（1 枚の面を袋のように閉じると、既存の面と裏表に重なる面ができる）は、
//               代わりに輪郭の重心から扇形に塞ぐ。ただし扇のどの三角形も射影で正の向き（輪郭が重心から見て星形）の場合だけ。filledByCentre に数える。
//            確かめられない穴（射影すると自己交差する 8 の字の輪郭・面積の無い輪郭・計算量の上限 FILL_WORK_LIMIT を超えた輪郭、
//            2 で星形でない輪郭）は塞がずに残し、skippedShape に数える（メッシュは開いたままなので、検査で書き出し不可になる）。
//            平らでない輪郭（曲面にあいた穴。平面からのずれが輪郭の大きさの FACE_FLATNESS を超えるもの）も、同じ確かめができれば塞ぎ、
//            filledCurved に数える。
//            3. 蓋が重なり得る輪郭の組（同じ平面・ほぼ同じ平面〔隙間 STACKED_GAP 未満〕で、射影すると一方が他方の内側にある・重なる。
//               例: 角筒の上端の環状の欠けの外周と内周）は、どちらも塞がずに残し、skippedNested に数える。輪郭ごとに塞ぐと表裏の蓋が
//               重なり、体積と辺のつながりは正しいので検査をすり抜ける。穴のある多角形として 1 枚の蓋にする分け方は実装していない。
//               平面が十分に離れた組（段のある縁）は、蓋どうしが重ならないので塞ぐ。
// 直せないもの（そのまま残り、検査で「問題」として出る）:
//   3 面以上が共有する辺、一直線につぶれた面、縁が枝分かれした穴、自己交差、薄すぎる壁。
// 注意:
//   - debris は、空洞の内側の面（別の塊）も取り除く。中空の形は中実になる。
//   - holes で塞いだ面は、射影の上では重ならないが、立体としては形のほかの部分と交差することがある（自己交差は未検証）。
//     平らでない穴では、塞いだ面は輪郭の頂点（2 では重心も）を結んだ三角形で、元の曲面を再現するものではない。
//     器の口のような「開いた形」を塞がないよう、縁の長さ（辺の数）に上限を置く。ただし低ポリの器の口や 1 枚の面（シート）は
//     縁が短いので上限では止まらない。塞いだ面積が表面積の FILL_WARN_PERCENT % を超えたら、検査（asset.js）が注意を出し、
//     提案（suggestRepair）では holes を「任意」に回す（「穴」ではなく「開いた形」の可能性がある）。
//     厚みのない形を塞いだ結果は、検査の平均肉厚の目安（asset.js）で止める。
// どの処理も元のメッシュを書き換えず、新しいメッシュと「何をどれだけ直したか」を返す。

import { vec } from '../geometry/inspect.js';
import { checkMesh, meshShells } from './check.js';
import { FACE_FLATNESS } from './formats.js';
import { triangulatePolygon } from './polygon.js';

const { sub, cross, dot } = vec;

/** 修復の手順（適用する順）。 */
export const REPAIR_STEPS = Object.freeze(['clean', 'debris', 'orient', 'holes']);
/** 塞ぐ穴の縁の長さ（辺の数）の範囲と既定値。 */
export const HOLE_EDGES = Object.freeze({ min: 3, max: 5000, default: 200 });
/**
 * 塞いだ面積が、塞ぐ前の表面積のこの割合 (%) を超えたら「開いた形を塞いだ可能性」として扱う（目安）。
 * 本物の穴（読み込みで欠けた数枚の面など）は表面積のごく一部で、器の口・シートを塞ぐと数十 % 以上になる。
 */
export const FILL_WARN_PERCENT = 5;
/**
 * 穴埋め 1 回（全部の穴の合計）で、輪郭の検査と耳切り法に使ってよい向きの判定の回数。
 * 縁 5,000 本の輪郭 1 つで 2,500 万（円）〜1 億回（渦巻き）程度（実測、0.1〜1 秒）。耳切り法は最悪で頂点数の 3 乗に比例し、
 * 長い輪郭が多い入力では合計も膨らむので、回数（時間ではない。結果は決定論的）で打ち切り、残りの穴は塞がずに
 * skippedShape に数える。この上限を使い切るまでの時間は、実測で約 2 秒。
 */
export const FILL_WORK_LIMIT = 200_000_000;

const brief = (mesh) => {
  const c = checkMesh(mesh);
  return {
    triangles: c.triangles,
    boundaryEdges: c.boundaryEdges,
    nonManifoldEdges: c.nonManifoldEdges,
    misorientedEdges: c.misorientedEdges,
    degenerate: c.degenerate,
    components: c.components,
    inverted: c.inverted,
    watertight: c.watertight,
  };
};

/** 使われていない頂点を捨てて、番号を詰める。 */
function compact(mesh) {
  const map = new Int32Array(mesh.v.length).fill(-1);
  const v = [];
  const f = mesh.f.map((t) => t.map((i) => {
    if (map[i] === -1) {
      map[i] = v.length;
      v.push(mesh.v[i]);
    }
    return map[i];
  }));
  return { v, f };
}

function clean(mesh) {
  const kept = [];
  const seen = new Map(); // 頂点の組 → { at: kept の位置, even: 並びの向き }
  let removed = 0;
  for (const [a, b, c] of mesh.f) {
    if (a === b || b === c || c === a) { removed += 1; continue; }
    const s = [a, b, c].sort((x, y) => x - y);
    const key = `${s[0]},${s[1]},${s[2]}`;
    const even = (a < b && b < c) || (b < c && c < a) || (c < a && a < b);
    const twin = seen.get(key);
    if (twin === undefined) {
      seen.set(key, { at: kept.length, even });
      kept.push([a, b, c]);
    } else if (twin.even === even) {
      removed += 1; // 同じ向きの重複: 1 枚だけ残す
    } else {
      kept[twin.at] = null; // 逆向きの対（厚みゼロの膜）: 両方を取り除く
      seen.delete(key);
      removed += 2;
    }
  }
  return { mesh: { v: mesh.v, f: kept.filter(Boolean) }, removed };
}

function debris(mesh) {
  const parent = new Int32Array(mesh.v.length);
  for (let i = 0; i < parent.length; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  for (const [a, b, c] of mesh.f) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
    const rc = find(c);
    const root = find(a);
    if (rc !== root) parent[rc] = root;
  }
  const area = new Map(); // 塊（根の頂点）→ 表面積。Map は挿入順を保つので、同じ面積なら先に現れた塊が残る
  for (const [a, b, c] of mesh.f) {
    const n = cross(sub(mesh.v[b], mesh.v[a]), sub(mesh.v[c], mesh.v[a]));
    const root = find(a);
    area.set(root, (area.get(root) ?? 0) + Math.hypot(n[0], n[1], n[2]) / 2);
  }
  if (area.size <= 1) return { mesh, removedComponents: 0, removedFaces: 0 };
  let keep = -1;
  let best = -1;
  for (const [root, value] of area) {
    if (value > best) {
      best = value;
      keep = root;
    }
  }
  const f = mesh.f.filter((t) => find(t[0]) === keep);
  return { mesh: { v: mesh.v, f }, removedComponents: area.size - 1, removedFaces: mesh.f.length - f.length };
}

/** 体積（符号つき）。origin を基準にする（閉じていない塊でも、基準が形の中にあれば目安になる）。 */
function signedVolume(v, faces, origin) {
  let sum = 0;
  for (const [a, b, c] of faces) sum += dot(sub(v[a], origin), cross(sub(v[b], origin), sub(v[c], origin)));
  return sum / 6;
}
const centreOf = (v, faces) => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const t of faces) {
    for (const i of t) {
      for (let k = 0; k < 3; k++) {
        if (v[i][k] < min[k]) min[k] = v[i][k];
        if (v[i][k] > max[k]) max[k] = v[i][k];
      }
    }
  }
  return min.map((value, k) => (value + max[k]) / 2);
};
const flipFace = ([a, b, c]) => [a, c, b];

/** 無向の辺 → [面, 向き, 面, 向き, …]（向き: 小さい番号 → 大きい番号なら 1）。closed は「どの辺もちょうど 2 面が共有し、同じ頂点を 2 度使う面が無い」。 */
function edgeTable(mesh) {
  const V = mesh.v.length;
  const edges = new Map();
  let closed = true;
  for (let i = 0; i < mesh.f.length; i++) {
    const [a, b, c] = mesh.f[i];
    if (a === b || b === c || c === a) closed = false;
    for (const [x, y] of [[a, b], [b, c], [c, a]]) {
      if (x === y) continue;
      const key = x < y ? x * V + y : y * V + x;
      let list = edges.get(key);
      if (!list) edges.set(key, list = []);
      list.push(i, x < y ? 1 : 0);
    }
  }
  if (closed) for (const list of edges.values()) if (list.length !== 4) { closed = false; break; }
  return { edges, closed };
}

/** 閉じていて向きのそろったメッシュかどうか（塊ごとの深さを求められる状態か）。 */
function closedAndOriented(mesh) {
  const { edges, closed } = edgeTable(mesh);
  if (!closed) return false;
  for (const list of edges.values()) if (list[1] === list[3]) return false;
  return true;
}

/**
 * 塊（シェル）ごとに、入れ子の深さに合わない向きの塊だけを反転する。前提: 閉じていて、各塊の中で向きがそろっている。
 * 深さを判定できない塊（接している・交わっている塊、体積の無い塊、計算の上限で打ち切った場合）は、そのまま残して数える。
 */
function orientShells(mesh) {
  const { shells } = meshShells(mesh);
  const flipped = new Uint8Array(mesh.f.length);
  let flippedShells = 0;
  let cavities = 0;
  let undecided = 0;
  for (const shell of shells) {
    if (shell.depth === null) {
      undecided += 1;
      continue;
    }
    if (shell.inverted) {
      flippedShells += 1;
      for (const i of shell.faces) flipped[i] = 1;
    }
    if (shell.depth % 2 === 1) cavities += 1; // 直したあとで内向きの塊 = 空洞
  }
  const f = flippedShells ? mesh.f.map((t, i) => (flipped[i] ? flipFace(t) : t)) : mesh.f;
  return { mesh: { v: mesh.v, f }, flipped, flippedShells, cavities, undecided };
}

/**
 * 隣り合う面の向きをそろえ、塊ごとに入れ子の深さに合わせる。
 * state は「入力の面のうち、向きを変えた面」の印（1 = 入力から反転）。
 */
function orient(mesh) {
  const F = mesh.f.length;
  const { edges, closed } = edgeTable(mesh);
  const V = mesh.v.length;
  const visited = new Uint8Array(F);
  const flip = new Uint8Array(F);
  const group = new Int32Array(F);
  let groups = 0;
  let conflicts = 0;
  for (let seed = 0; seed < F; seed++) {
    if (visited[seed]) continue;
    visited[seed] = 1;
    group[seed] = groups;
    const queue = [seed];
    for (let head = 0; head < queue.length; head++) {
      const i = queue[head];
      const [a, b, c] = mesh.f[i];
      for (const [x, y] of [[a, b], [b, c], [c, a]]) {
        if (x === y) continue;
        const list = edges.get(x < y ? x * V + y : y * V + x);
        if (list.length !== 4) continue; // 2 面が共有する辺だけをたどる（縁と、3 面以上の辺は越えない）
        const mine = (x < y ? 1 : 0) ^ flip[i];
        const at = list[0] === i ? 2 : 0;
        const other = list[at];
        if (other === i) continue;
        const want = (list[at + 1] === mine ? 1 : 0); // 隣は、この辺を逆向きにたどるのが正しい
        if (!visited[other]) {
          visited[other] = 1;
          flip[other] = want;
          group[other] = groups;
          queue.push(other);
        } else if (flip[other] !== want) {
          conflicts += 1; // 向きをそろえられない面のつながり（メビウスの帯のような形）
        }
      }
    }
    groups += 1;
  }
  let f = mesh.f.map((t, i) => (flip[i] ? flipFace(t) : t));
  const state = flip;
  if (closed && conflicts === 0) {
    // 閉じていて向きがそろった: 塊ごとに、入れ子の深さで向きを決める（検査と同じ判定）。
    const shells = orientShells({ v: mesh.v, f });
    for (let i = 0; i < F; i++) state[i] ^= shells.flipped[i];
    return {
      mesh: shells.mesh,
      state,
      detail: { orientedBy: 'shells', flippedShells: shells.flippedShells, inwardComponents: shells.cavities, undecidedShells: shells.undecided, orientationConflicts: conflicts },
    };
  }
  // 閉じていない（または向きをそろえきれない）: 深さを求められないので、全体の体積が負なら全体を反転するだけ
  // （塊どうしの向きの関係は保つ）。holes で閉じたら、repairMesh が塊ごとの判定をやり直す。
  const inverted = F > 0 && signedVolume(mesh.v, f, centreOf(mesh.v, f)) < 0;
  if (inverted) {
    f = f.map(flipFace);
    for (let i = 0; i < F; i++) state[i] ^= 1;
  }
  // 反転後も内向きのままの塊（空洞か、裏返った破片。閉じていないので、どちらかはここでは判定しない）。
  let inward = 0;
  if (groups > 1 && groups <= 4096) {
    const byGroup = Array.from({ length: groups }, () => []);
    for (let i = 0; i < F; i++) byGroup[group[i]].push(f[i]);
    for (const faces of byGroup) if (signedVolume(mesh.v, faces, centreOf(mesh.v, faces)) < 0) inward += 1;
  }
  return {
    mesh: { v: mesh.v, f },
    state,
    detail: { orientedBy: 'overall', flippedShells: inverted ? groups : 0, inwardComponents: inward, undecidedShells: null, orientationConflicts: conflicts },
  };
}

/**
 * 耳切り法の結果を、別の計算で確かめ直す: どの三角形も射影した面積が正（輪郭と同じ向き）で、その合計が輪郭の面積（Newell 法）に
 * 一致すること。重ならないことの主な根拠は「単純な多角形を耳切り法で分けた」ことで、これは数値の取り違えを拾うための確かめ直し。
 */
function coversOnce(points, { triangles, normal: u }) {
  const area = (a, b, c) => dot(cross(sub(b, a), sub(c, a)), u) / 2;
  let outline = 0;
  for (let i = 1; i + 1 < points.length; i++) outline += area(points[0], points[i], points[i + 1]);
  let sum = 0;
  let scale = 0;
  for (const [p, q, r] of triangles) {
    const value = area(points[p], points[q], points[r]);
    if (!(value > 0)) return false;
    sum += value;
    scale += Math.abs(value);
  }
  return outline > 0 && Math.abs(sum - outline) <= 1e-8 * scale;
}

/** 塞いだ三角形の辺のうち、輪郭の辺（隣り合う角）以外が、どれもメッシュに無い辺であること（耳切り法の結果を確かめ直す）。 */
function newEdgesOnly(triangles, edgeOf) {
  const n = triangles.length + 2;
  for (const t of triangles) {
    for (let k = 0; k < 3; k++) {
      const p = t[k];
      const q = t[(k + 1) % 3];
      if ((p + 1) % n !== q && (q + 1) % n !== p && edgeOf(p, q)) return false;
    }
  }
  return true;
}

/**
 * 輪郭の頂点の重心が、射影した輪郭を星形に見る位置にあれば、その位置を返す（扇形のどの三角形も、射影で厳密に正の向き）。
 * 前提: 射影した輪郭が単純であること（triangulatePolygon が確かめ済み）。単純な輪郭のまわりの回転数は 0 か 1 なので、
 * 扇形の三角形がすべて正の向きなら、重心は輪郭の内側にあり、三角形は重ならない。
 */
function centreIfStar(points, { normal: u, size }) {
  const centre = [0, 0, 0];
  for (const p of points) for (let k = 0; k < 3; k++) centre[k] += p[k] / points.length;
  for (let k = 0; k < points.length; k++) {
    const twice = dot(cross(sub(points[k], centre), sub(points[(k + 1) % points.length], centre)), u);
    if (!(twice > 1e-12 * size * size)) return null;
  }
  return centre;
}

const triangleArea = (v, [a, b, c]) => {
  const n = cross(sub(v[b], v[a]), sub(v[c], v[a]));
  return Math.hypot(n[0], n[1], n[2]) / 2;
};

/**
 * 2 つの輪郭の蓋が「重なる」とみなす、平面どうしの隙間（2 つの輪郭の大きさの大きいほうに対する比）。推定値:
 * 隙間がこれ未満の蓋は、表裏が重なる（同じ平面）か、厚みがほぼ無い層になる。外寸 30mm の輪郭で 0.03mm（ノズル径の 1/10 未満）。
 */
export const STACKED_GAP = 1e-3;

/** 輪郭の平面（Newell 法の単位法線 u、重心 c）、その平面の座標軸 e1, e2、平面からの符号つきの距離の範囲 [lo, hi]、大きさ、外接直方体。 */
function loopPlane(points) {
  const n = points.length;
  const c = [0, 0, 0];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let k = 0; k < 3; k++) {
      c[k] += p[k] / n;
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  const size = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const normal = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const p = sub(points[i], c);
    const q = sub(points[(i + 1) % n], c);
    normal[0] += (p[1] - q[1]) * (p[2] + q[2]);
    normal[1] += (p[2] - q[2]) * (p[0] + q[0]);
    normal[2] += (p[0] - q[0]) * (p[1] + q[1]);
  }
  const length = Math.hypot(...normal);
  if (!(length > 1e-10 * size * size)) return null; // 面積の無い輪郭（塞がないので、重なりも調べない）
  const u = normal.map((x) => x / length);
  const a = Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const e1raw = sub(a, u.map((x) => x * dot(a, u)));
  const e1 = e1raw.map((x) => x / Math.hypot(...e1raw));
  const e2 = cross(u, e1);
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of points) {
    const d = dot(sub(p, c), u);
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  return { points, c, u, e1, e2, lo, hi, size, min, max };
}

/**
 * 輪郭 B の蓋が、輪郭 A の蓋と重なり得るか（A の平面を基準に調べる）。
 * 1. B のどの角も、A の平面からの距離が A の角の範囲 [lo, hi] から隙間の許容（STACKED_GAP）以上離れていれば、重ならない（別の高さの蓋）。
 * 2. そうでなければ、A の平面へ射影して、輪郭どうしが重なるか（一方の角が他方の内側にある・辺が交わる）を調べる。
 * 戻り値: 重なり得るなら true。count は向きの判定の回数（計算量の上限に数える）。
 */
function stackedOn(A, B, gap, count) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of B.points) {
    const d = dot(sub(p, A.c), A.u);
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  if (lo > A.hi + gap || hi < A.lo - gap) return false;
  const flat = (points) => points.map((p) => {
    const r = sub(p, A.c);
    return [dot(r, A.e1), dot(r, A.e2)];
  });
  const a = flat(A.points);
  const b = flat(B.points);
  const inside = (polygon, [x, y]) => { // 偶奇の規則
    let result = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const [xi, yi] = polygon[i];
      const [xj, yj] = polygon[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) result = !result;
    }
    return result;
  };
  count(a.length * b.length * 3);
  if (b.some((p) => inside(a, p)) || a.some((p) => inside(b, p))) return true;
  const orient = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  for (let i = 0; i < a.length; i++) {
    const [p, q] = [a[i], a[(i + 1) % a.length]];
    for (let j = 0; j < b.length; j++) {
      const [r, s] = [b[j], b[(j + 1) % b.length]];
      if (orient(p, q, r) * orient(p, q, s) < 0 && orient(r, s, p) * orient(r, s, q) < 0) return true;
    }
  }
  return false;
}

/**
 * 輪郭の組のうち、蓋が重なり得る組（同じ平面・ほぼ同じ平面で、一方が他方の内側にある・重なる）を探し、その輪郭の番号の集合を返す。
 * 例: 角筒の上端の環状の欠け（外周と内周）。輪郭ごとに塞ぐと、内周の内側に外周の蓋と内周の蓋が表裏に重なる。
 * 穴のある多角形として 1 つの蓋にする分け方は実装していないので、こうした輪郭は塞がずに残す（skippedNested）。
 * 外接直方体（隙間の許容ぶん広げる）が重なる組だけを、x の小さい順に掃いて調べる。計算量の上限を超えたら、
 * 調べきれなかった輪郭も重なり得るものとして扱う（塞がない。budget に数える）。
 */
function stackedLoops(planes, work) {
  const stacked = new Set();
  const unchecked = new Set();
  const order = planes.map((plane, i) => i).filter((i) => planes[i]).sort((i, j) => planes[i].min[0] - planes[j].min[0] || i - j);
  for (let s = 0; s < order.length; s++) {
    const A = planes[order[s]];
    for (let t = s + 1; t < order.length; t++) {
      const B = planes[order[t]];
      work.left -= 1; // 外接直方体の比較も数える（小さな穴が非常に多い入力で、時間に上限を置く）
      const gap = STACKED_GAP * Math.max(A.size, B.size);
      if (B.min[0] > A.max[0] + gap) break;
      let apart = false;
      for (let k = 1; k < 3; k++) if (B.min[k] > A.max[k] + gap || A.min[k] > B.max[k] + gap) apart = true;
      if (apart) continue;
      if (work.left < 2 * A.points.length * B.points.length * 3) { // 2 方向 × 角の数の積 × (内外 2 回 + 辺の交差)
        unchecked.add(order[s]).add(order[t]);
        continue;
      }
      const count = (n) => { work.left -= n; };
      if (stackedOn(A, B, gap, count) || stackedOn(B, A, gap, count)) stacked.add(order[s]).add(order[t]);
    }
  }
  for (const i of stacked) unchecked.delete(i);
  return { stacked, unchecked };
}

function holes(mesh, maxEdges) {
  const V = mesh.v.length;
  const count = new Map();
  for (const [a, b, c] of mesh.f) {
    for (const [x, y] of [[a, b], [b, c], [c, a]]) {
      if (x === y) continue;
      const key = x < y ? x * V + y : y * V + x;
      count.set(key, (count.get(key) ?? 0) + 1);
    }
  }
  const out = new Map(); // 縁の辺（面がたどる向き）: 始点 → 終点の一覧
  const starts = [];
  for (const [a, b, c] of mesh.f) {
    for (const [x, y] of [[a, b], [b, c], [c, a]]) {
      if (x === y || count.get(x < y ? x * V + y : y * V + x) !== 1) continue;
      let list = out.get(x);
      if (!list) out.set(x, list = []);
      list.push(y);
      starts.push([x, y]);
    }
  }
  const v = mesh.v.slice();
  const f = mesh.f.slice();
  const used = new Set();
  const result = { filledHoles: 0, addedFaces: 0, skippedLong: 0, skippedTangled: 0, skippedShape: 0, skippedNested: 0, filledCurved: 0, filledByCentre: 0, largestFilled: 0 };
  const work = { left: FILL_WORK_LIMIT };
  const firstAdded = f.length;
  const rings = []; // 塞ぐ候補の輪郭（見つけた順）
  for (const [start, first] of starts) {
    if (used.has(start * V + first)) continue;
    used.add(start * V + first);
    const loop = [start];
    let current = first;
    let simple = out.get(start).length === 1;
    while (current !== start) {
      const next = out.get(current);
      if (!next || next.length !== 1 || used.has(current * V + next[0])) { simple = false; break; }
      used.add(current * V + next[0]);
      loop.push(current);
      current = next[0];
    }
    if (!simple) { result.skippedTangled += 1; continue; }
    if (loop.length < 3) { result.skippedTangled += 1; continue; }
    if (loop.length > maxEdges) { result.skippedLong += 1; continue; }
    // 既存の面は縁を loop[i] → loop[i+1] の向きにたどる。塞ぐ面は逆向きにたどらせる（逆順の輪郭を、その並びの向きで分ける）。
    rings.push(loop.slice().reverse());
  }
  // 蓋が重なり得る輪郭の組（同じ平面で入れ子になった外周と内周など）は、どちらも塞がない
  const { stacked, unchecked } = stackedLoops(rings.map((ring) => loopPlane(ring.map((i) => v[i]))), work);
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    if (stacked.has(r)) { result.skippedNested += 1; continue; }
    if (unchecked.has(r)) { result.skippedShape += 1; continue; } // 計算量の上限で、重なりを調べきれなかった
    const points = ring.map((i) => v[i]);
    const split = triangulatePolygon(points, { budget: work.left });
    work.left -= split.work;
    if (split.error) { result.skippedShape += 1; continue; } // 射影すると単純でない・面積が無い・計算量の上限
    // すでにメッシュの辺である対角線を使う分け方は採らない（既存の面と裏表に重なる面ができ、3 面が共有する辺になる）
    const edgeOf = (p, q) => count.has(ring[p] < ring[q] ? ring[p] * V + ring[q] : ring[q] * V + ring[p]);
    if (newEdgesOnly(split.triangles, edgeOf) && coversOnce(points, split)) {
      for (const [p, q, r] of split.triangles) f.push([ring[p], ring[q], ring[r]]);
      result.addedFaces += split.triangles.length;
    } else {
      // 代わりに、輪郭の重心から扇形に塞ぐ。輪郭は単純だと確かめてあるので、扇のどの三角形も射影で正の向きなら
      // 輪郭は重心から見て星形で、三角形は重ならない。確かめられなければ塞がない。
      const centre = centreIfStar(points, split);
      if (!centre) { result.skippedShape += 1; continue; }
      const c = v.length;
      v.push(centre);
      for (let k = 0; k < ring.length; k++) f.push([ring[k], ring[(k + 1) % ring.length], c]);
      result.addedFaces += ring.length;
      result.filledByCentre += 1;
    }
    if (split.deviation > FACE_FLATNESS) result.filledCurved += 1;
    result.filledHoles += 1;
    result.largestFilled = Math.max(result.largestFilled, ring.length);
  }
  // 塞いだ面積と、塞ぐ前の表面積に対する割合。面積は元のメッシュの単位（mm とは限らない）で、割合だけが単位によらない。
  let filledArea = 0;
  for (let i = firstAdded; i < f.length; i++) filledArea += triangleArea(v, f[i]);
  let surface = 0;
  for (let i = 0; i < firstAdded; i++) surface += triangleArea(v, f[i]);
  // 塞ぐ前の面がすべて面積ゼロという極端な場合は、割合を求められないので 100 % 扱い（大きい側に倒す）
  const filledPercent = filledArea > 0 ? (surface > 0 ? (100 * filledArea) / surface : 100) : 0;
  return { mesh: { v, f }, ...result, filledArea, filledPercent, filledLarge: filledPercent > FILL_WARN_PERCENT };
}

/**
 * 選んだ手順を、決まった順（clean → debris → orient → holes）で適用する。
 * @param {{v: number[][], f: number[][]}} mesh
 * @param {{steps: string[], holeEdges?: number}} options
 * @returns {{mesh: object, detail: object}} detail は「何をどれだけ直したか」と、適用前後の検査結果の要約
 */
export function repairMesh(mesh, { steps, holeEdges = HOLE_EDGES.default }) {
  const before = brief(mesh);
  const detail = { steps: REPAIR_STEPS.filter((step) => steps.includes(step)) };
  let current = { v: mesh.v, f: mesh.f };
  if (steps.includes('clean')) {
    const result = clean(current);
    current = result.mesh;
    detail.removedFaces = result.removed;
  }
  if (steps.includes('debris')) {
    const result = debris(current);
    current = result.mesh;
    detail.removedComponents = result.removedComponents;
    detail.removedDebrisFaces = result.removedFaces;
  }
  let state = null; // orient: 入力の面のうち、向きを変えた面の印
  if (steps.includes('orient')) {
    const result = orient(current);
    current = result.mesh;
    state = result.state;
    Object.assign(detail, result.detail);
  }
  if (steps.includes('holes')) {
    const { mesh: next, ...rest } = holes(current, holeEdges);
    current = next;
    Object.assign(detail, rest);
    // 閉じていなかったために全体でしか向きを決められなかった場合、閉じた今、塊ごとの判定をやり直す。
    // holes は面を末尾に足すだけなので、入力の面の番号は変わらない。
    if (state && detail.orientedBy === 'overall' && closedAndOriented(current)) {
      const shells = orientShells(current);
      current = shells.mesh;
      for (let i = 0; i < state.length; i++) state[i] ^= shells.flipped[i];
      Object.assign(detail, { orientedBy: 'shells', flippedShells: detail.flippedShells + shells.flippedShells, inwardComponents: shells.cavities, undecidedShells: shells.undecided });
    }
  }
  if (state) {
    let flipped = 0;
    for (let i = 0; i < state.length; i++) flipped += state[i];
    detail.flippedFaces = flipped; // 入力の面のうち、向きが変わった面の数（塞いだ面は数えない）
  }
  current = compact(current);
  if (current.f.length === 0) throw new Error('修復の結果、面が残りませんでした。');
  return { mesh: current, detail: { ...detail, before, after: brief(current) } };
}

/**
 * 検査結果から、効きそうな修復の手順を挙げる。
 * needed は「問題」を減らす手順。optional は、形を変える可能性があるので利用者が選ぶ手順
 * （debris は空洞の内側の面も取り除く。holes は、塞ぐ面積が大きいときは「開いた形」を塞ぐ可能性がある）。
 * mesh を渡すと、holes で塞ぐことになる面積（表面積に対する割合）を確かめ、FILL_WARN_PERCENT % を超えるなら
 * holes を optional に回し、notes に理由を書く。渡さなければ、塞ぐ面積は確かめない。
 * @returns {{needed: string[], optional: string[], notes: string[]}}
 */
export function suggestRepair(check, mesh = null) {
  const needed = [];
  const optional = [];
  const notes = [];
  if (check.degenerate) needed.push('clean');
  if (check.misorientedEdges || check.inverted || check.invertedShells) needed.push('orient');
  if (check.boundaryEdges) {
    const share = mesh ? holes(mesh, HOLE_EDGES.default).filledPercent : 0;
    if (share > FILL_WARN_PERCENT) {
      optional.push('holes');
      notes.push(`縁を塞ぐと、表面積の約 ${Math.round(share)} % ぶんの面を足すことになります。小さな穴ではなく、器の口や 1 枚の面のような「開いた形」の可能性があります。塞ぐと別の形（厚みの無い板・蓋をした器）になることがあるため、提案から外しました。`);
    } else {
      needed.push('holes');
    }
  }
  if (check.components > 1) optional.push('debris');
  return { needed: REPAIR_STEPS.filter((step) => needed.includes(step)), optional: REPAIR_STEPS.filter((step) => optional.includes(step)), notes };
}
