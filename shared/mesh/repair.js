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
//            3. 別々の蓋で塞ぐと壊れる輪郭の組は、どちらも塞がずに残し、skippedNested に数える。対象は、一方の平面へ射影すると内側どうしが
//               重なる組（平面がどれだけ離れていても）のうち、次のどれでもないもの（compatible）:
//               a. 一方が相手の蓋の材料側に隙間 STACKED_GAP 以上離れてあり、もう一方が相手の蓋の外側に離れていない（例: 上下の面が欠けた箱、
//                  内周が外周の蓋より下の角筒 = 止まり穴、上端が開いた角柱の側面の穴）
//               b. 互いに相手の蓋の外側に離れてあり、どちらの壁も縁で材料側へ折れている（例: 継ぎ目の面が欠けた、わずかに離れた 2 つの箱）
//               例: 角筒の上端の環状の欠けの外周と内周（同じ平面。塞ぐと表裏の蓋が重なる）、内周が外周の蓋より上にある角筒（塞ぐと内側の壁が
//               外周の蓋を貫く）。どちらも体積と辺のつながりは正しいので、塞ぐと検査をすり抜ける。穴のある多角形として 1 枚の蓋にする
//               分け方は実装していない。安全側に倒すので、塞いでも壊れない組（空洞をはさんで同じ向きの面に穴が並ぶ棚のような形、
//               ちょうど接する 2 つの箱の継ぎ目）も塞がないことがある。組を探す計算量には別の上限 PAIR_WORK_LIMIT を置き、
//               使い切ったら調べ終えていない輪郭は塞がない（skippedShape）。
//               面の向きは外向きにそろっている前提で判定する（orient を選ばず全体が裏返っている場合は、体積の符号で反転して判定する）。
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
/**
 * 蓋が重なり得る輪郭の組を探すのに使ってよい計算の回数（耳切り法の FILL_WORK_LIMIT とは別の予算）。
 * 数える単位: 平面からの距離・射影 1 回、点と辺の偶奇の判定 1 回、辺と辺の交差の判定 1 組は 4 回（向きの判定を最大 4 回使う）。
 * 外接直方体の木の節を 1 つ調べるのは 4 回、輪郭の組の下調べ 1 回と、組の判定 1 回の準備はそれぞれ 16 回と数える
 * （1 回あたりの時間を、実測でほかの単位にそろえる）。
 * 開発機の実測で、使い切るまで約 1 秒（同じ位置に重ねた 4,000 個の三角形の穴・同じ平面で隣り合う 5,000 角形 2 つ）。
 * 縁 5,000 本の輪郭 2 つの重なりの判定（最大 1.5 億回）が収まる大きさ。
 * 使い切ったら、まだ組を調べ終えていない輪郭はすべて塞がない（skippedShape）。
 */
export const PAIR_WORK_LIMIT = 200_000_000;

/**
 * 輪郭の平面（Newell 法の単位法線 u、重心 c）、その平面の座標軸 e1, e2、平面からの符号つきの距離の範囲 [lo, hi]、大きさ、外接直方体。
 * sense が -1 なら u を反転する（メッシュ全体が裏返っているとき、u を「塞ぐ蓋の外向き」にそろえる）。
 * walls は、縁の辺を持つ面の、縁に乗っていない頂点（壁の向きを見る）。convex は、壁がどれも蓋の材料側（u の負の側）へはっきり
 * 離れていること（箱の上端のように、縁で面が外へ折れている）。逆に壁が蓋の外側へ伸びる輪郭（角筒の内周のように、縁で面が
 * 内へ折れている）や、壁が蓋とほぼ同じ平面にある輪郭は convex でない。
 */
function loopPlane(points, walls = [], sense = 1) {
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
  const u = normal.map((x) => (sense * x) / length);
  const a = Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const e1raw = sub(a, u.map((x) => x * dot(a, u)));
  const e1 = e1raw.map((x) => x / Math.hypot(...e1raw));
  const e2 = cross(u, e1);
  const xyz = new Float64Array(3 * n); // 角の座標（組の判定で、配列を作らずに計算する）
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) xyz[3 * i + k] = points[i][k];
  const plane = { n, xyz, c, u, e1, e2, size, min, max };
  [plane.lo, plane.hi] = spread(plane, xyz, u);
  plane.r1 = spread(plane, xyz, e1);
  plane.r2 = spread(plane, xyz, e2);
  // 射影の重なりの下調べに使う点: 角が 8 個以下なら角そのもの、多ければ外接直方体の 8 隅（どちらも輪郭の内側を含む凸な形の頂点）
  plane.hull = n <= 8 ? xyz : Float64Array.from({ length: 24 }, (_, i) => ((i / 3) >> (i % 3)) & 1 ? max[i % 3] : min[i % 3]);
  let wallHi = -Infinity;
  for (const p of walls) {
    const d = dot(sub(p, c), u);
    if (d > wallHi) wallHi = d;
  }
  plane.convex = walls.length > 0 && wallHi < plane.lo - STACKED_GAP * size;
  let rho = 0; // 重心から角までの最大の距離（輪郭の内側はこの球に入る）
  for (const p of points) rho = Math.max(rho, Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]));
  plane.rho = rho;
  return plane;
}

/** 点の並び xyz（x, y, z の繰り返し）の、平面 P の重心から測った向き e の成分の範囲 [最小, 最大]。 */
function spread(P, xyz, e) {
  spreadInto(P, xyz, e);
  return [spreadLo, spreadHi];
}
let spreadLo = 0;
let spreadHi = 0;
/** spread と同じ値を spreadLo / spreadHi に書く（配列を作らない。組の判定で何度も使う）。 */
function spreadInto(P, xyz, e) {
  const cx = P.c[0];
  const cy = P.c[1];
  const cz = P.c[2];
  const ex = e[0];
  const ey = e[1];
  const ez = e[2];
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < xyz.length; i += 3) {
    const d = (xyz[i] - cx) * ex + (xyz[i + 1] - cy) * ey + (xyz[i + 2] - cz) * ez;
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  spreadLo = lo;
  spreadHi = hi;
}

/**
 * B の内側が、A の内側を A の法線に沿って伸ばした柱と交わり得るか（A の平面の 2 つの軸 e1, e2 への射影の範囲が、どちらも重なるか）。
 * 必要条件だけを調べる（false なら、A の平面へ射影した B は A と重ならない）。
 */
function inPrism(A, B, margin) {
  spreadInto(A, B.hull, A.e1);
  if (spreadLo > A.r1[1] + margin || spreadHi < A.r1[0] - margin) return false;
  spreadInto(A, B.hull, A.e2);
  return !(spreadLo > A.r2[1] + margin || spreadHi < A.r2[0] - margin);
}

let flatA = new Float64Array(0);
let flatB = new Float64Array(0);
/** 点の並び xyz を、平面 A の座標（e1, e2）へ射影して out に書く（out は足りなければ作り直して返す）。 */
function flatten(A, xyz, out) {
  const n = xyz.length / 3;
  if (out.length < 2 * n) out = new Float64Array(2 * n);
  const [cx, cy, cz] = A.c;
  const [ax, ay, az] = A.e1;
  const [bx, by, bz] = A.e2;
  for (let i = 0; i < n; i++) {
    const x = xyz[3 * i] - cx;
    const y = xyz[3 * i + 1] - cy;
    const z = xyz[3 * i + 2] - cz;
    out[2 * i] = x * ax + y * ay + z * az;
    out[2 * i + 1] = x * bx + y * by + z * bz;
  }
  return out;
}
/** 平面上の点 (x, y) が、n 角形 poly（x, y の繰り返し）の内側にあるか（偶奇の規則）。 */
function insidePolygon(poly, n, x, y) {
  let result = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[2 * i];
    const yi = poly[2 * i + 1];
    const xj = poly[2 * j];
    const yj = poly[2 * j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) result = !result;
  }
  return result;
}

/**
 * A の平面へ（A の法線に沿って）射影して、輪郭 A と B の内側どうしが重なるか（一方の角が他方の内側にある・辺が交わる）。
 * 戻り値: true / false。計算量の上限を使い切ったら null（調べきれなかった）。
 */
function shadowsOverlap(A, B, work) {
  const spend = (n) => (work.left -= n) >= 0;
  const na = A.n;
  const nb = B.n;
  if (!spend(na + nb)) return null;
  flatA = flatten(A, A.xyz, flatA);
  flatB = flatten(A, B.xyz, flatB);
  const a = flatA;
  const b = flatB;
  for (let j = 0; j < nb; j++) {
    if (!spend(na)) return null;
    if (insidePolygon(a, na, b[2 * j], b[2 * j + 1])) return true;
  }
  for (let i = 0; i < na; i++) {
    if (!spend(nb)) return null;
    if (insidePolygon(b, nb, a[2 * i], a[2 * i + 1])) return true;
  }
  const orient = (px, py, qx, qy, rx, ry) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  for (let i = 0; i < na; i++) {
    if (!spend(4 * nb)) return null;
    const i2 = (i + 1) % na;
    const [px, py, qx, qy] = [a[2 * i], a[2 * i + 1], a[2 * i2], a[2 * i2 + 1]];
    for (let j = 0; j < nb; j++) {
      const j2 = (j + 1) % nb;
      const [rx, ry, sx, sy] = [b[2 * j], b[2 * j + 1], b[2 * j2], b[2 * j2 + 1]];
      if (orient(px, py, qx, qy, rx, ry) * orient(px, py, qx, qy, sx, sy) < 0 && orient(rx, ry, sx, sy, px, py) * orient(rx, ry, sx, sy, qx, qy) < 0) return true;
    }
  }
  return false;
}

/**
 * 輪郭 A と B を、それぞれ別の蓋で塞いでよいか。蓋の外向き（u）は、塞いだ面の向き（周囲の面と合う向き）。
 *   1. 互いに相手の蓋の材料側（u の負の側）に、隙間の許容（STACKED_GAP）以上離れてある: 蓋どうしが向かい合い、間は材料。
 *      例: 上下の面が欠けた箱、内周が外周の蓋より下にある角筒（下から掘った止まり穴になる）。→ 塞ぐ
 *      一方だけがそう離れていて、もう一方は相手の平面に触れる・またぐ場合も塞ぐ（2 つの蓋は一方の平面で隔てられ、交わらない）。
 *      例: 上端が開いた角柱の側面の穴（上端の輪郭の角が、側面の穴の平面に乗る）。
 *   2. 互いに相手の蓋の外側（u の正の側）に、数値の誤差を超えて離れてあり、どちらの壁も縁で材料側へ折れている（convex）:
 *      蓋どうしが背中合わせで、間はすき間。例: 継ぎ目の面が欠けた、わずかに離れて重なる 2 つの箱。→ 塞ぐ（別々の立体になる）
 *   3. それ以外で、どちらかの平面へ射影すると内側どうしが重なる → 塞がない。例: 同じ平面で入れ子になった外周と内周（表裏の蓋が
 *      重なる）、内周が外周の蓋より外側（上）にある角筒（内側の壁が外周の蓋を貫く）。射影が重ならなければ塞ぐ。
 * 3 の「塞がない」側には、塞いでも壊れない組（棚のように、空洞をはさんで同じ向きの面に穴が並ぶ場合など）も含まれる（安全側）。
 * 戻り値: true = 塞いでよい、false = 塞がない、null = 計算量の上限で調べきれなかった。
 */
function compatible(A, B, work) {
  work.left -= 16 + A.n + B.n;
  if (work.left < 0) return null;
  const size = Math.max(A.size, B.size);
  const gap = STACKED_GAP * size;
  const noise = 1e-9 * size; // 同じ平面の輪郭を、丸めの誤差で「離れている」と取り違えない
  const side = (P, Q) => {
    spreadInto(P, Q.xyz, P.u); // Q の角の、P の平面からの符号つきの距離（P の外向きが正）
    if (spreadHi < P.lo - gap) return -1;
    if (spreadLo > P.hi + noise) return 1;
    return 0;
  };
  const ab = side(A, B);
  const ba = side(B, A);
  if ((ab === -1 && ba !== 1) || (ba === -1 && ab !== 1)) return true;
  if (ab === 1 && ba === 1 && A.convex && B.convex) return true;
  const one = shadowsOverlap(A, B, work);
  if (one !== false) return one === null ? null : false;
  const two = shadowsOverlap(B, A, work);
  return two === null ? null : !two;
}

/**
 * 直線 c + t·e（t は実数全体）が、外接直方体 [min − r, max + r] を通るか（各軸の範囲の交わり。e は単位ベクトル）。
 * r には丸めの余裕を含めて渡す。
 */
function lineMeetsBox(c, e, min, max, r) {
  let t0 = -Infinity;
  let t1 = Infinity;
  for (let k = 0; k < 3; k++) {
    const lo = min[k] - r - c[k];
    const hi = max[k] + r - c[k];
    if (e[k] === 0) {
      if (lo > 0 || hi < 0) return false;
      continue;
    }
    let a = lo / e[k];
    let b = hi / e[k];
    if (a > b) [a, b] = [b, a];
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }
  return true;
}

/**
 * 輪郭の外接直方体の木（境界の体積の階層）。葉は 4 個以下。重心の広がりが最大の軸の中央値で分ける（決定論的: 同じ値は番号順）。
 * 戻り値の nodes[k] = { min, max, left, right, items }（items は葉だけ）。
 */
function boxTree(planes, index) {
  const nodes = [];
  const build = (items) => {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    const cmin = [Infinity, Infinity, Infinity];
    const cmax = [-Infinity, -Infinity, -Infinity];
    for (const i of items) {
      const P = planes[i];
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], P.min[k]);
        max[k] = Math.max(max[k], P.max[k]);
        cmin[k] = Math.min(cmin[k], P.c[k]);
        cmax[k] = Math.max(cmax[k], P.c[k]);
      }
    }
    const node = { min, max, left: -1, right: -1, items: null };
    const at = nodes.push(node) - 1;
    if (items.length <= 4) {
      node.items = items;
      return at;
    }
    let axis = 0;
    for (let k = 1; k < 3; k++) if (cmax[k] - cmin[k] > cmax[axis] - cmin[axis]) axis = k;
    const sorted = items.slice().sort((i, j) => planes[i].c[axis] - planes[j].c[axis] || i - j);
    const half = sorted.length >> 1;
    node.left = build(sorted.slice(0, half));
    node.right = build(sorted.slice(half));
    return at;
  };
  build(index);
  return nodes;
}

/**
 * 別々の蓋で塞ぐと壊れる輪郭の組（compatible が false）を探し、その輪郭の番号の集合 stacked を返す。
 * 例: 角筒の上端の環状の欠け（外周と内周）。穴のある多角形として 1 つの蓋にする分け方は実装していないので、塞がずに残す（skippedNested）。
 * 調べるのは、射影が重なり得る組だけ: 輪郭 A の内側は、重心 c から半径 rho の球に入るので、A の平面へ射影して A と重なる輪郭 B は、
 * A の重心を通る法線の直線から rho 以内にある。その直線が「rho だけ広げた B の外接直方体」を通る組を、外接直方体の木で探し
 * （平面からの距離は問わない。離れた高さの蓋どうしでも、壁が相手の蓋を貫くことがある）、続けて A の平面の 2 軸への射影（inPrism）で絞る。
 * 組は、両方向（A の直線から B、B の直線から A）のどちらかで見つかれば、先に調べる側で 1 回だけ調べる。
 * 計算量の上限（PAIR_WORK_LIMIT）を使い切ったら、そこで打ち切り、stacked に入っていない輪郭をすべて unchecked に入れる
 * （どの組を調べ終えたかを、組を覚えずには言えないため。塞がない。skippedShape に数える）。
 */
function stackedLoops(planes) {
  const stacked = new Set();
  const unchecked = new Set();
  const work = { left: PAIR_WORK_LIMIT };
  const index = planes.map((plane, i) => i).filter((i) => planes[i]);
  if (index.length < 2) return { stacked, unchecked };
  let extent = 0;
  for (const i of index) extent = Math.max(extent, ...planes[i].c.map(Math.abs), planes[i].size);
  const slack = 1e-9 * extent; // 丸めの余裕（直線と外接直方体の判定）
  const nodes = boxTree(planes, index);
  const reach = (P) => P.rho * (1 + 1e-9) + slack;
  // A の法線の直線の近くにある輪郭 B で、A の平面への射影が A と重なり得るもの
  const candidate = (A, B) => lineMeetsBox(A.c, A.u, B.min, B.max, reach(A)) && inPrism(A, B, STACKED_GAP * Math.max(A.size, B.size));
  const position = new Int32Array(planes.length).fill(-1);
  index.forEach((i, s) => { position[i] = s; });
  const stack = [];
  for (let s = 0; s < index.length; s++) {
    const i = index[s];
    const A = planes[i];
    const r = reach(A);
    stack.length = 0;
    stack.push(0);
    while (stack.length) {
      const node = nodes[stack.pop()];
      if ((work.left -= 4) < 0) break;
      if (!lineMeetsBox(A.c, A.u, node.min, node.max, r)) continue;
      if (!node.items) {
        stack.push(node.right, node.left);
        continue;
      }
      for (const j of node.items) {
        if (j === i) continue;
        const B = planes[j];
        work.left -= 16 + (2 * (A.hull.length + B.hull.length)) / 3;
        if (!candidate(A, B)) continue;
        if (position[j] < s && candidate(B, A)) continue; // B の直線から見つけて、調べ済み
        const ok = compatible(A, B, work);
        if (ok === null) break;
        if (!ok) stacked.add(i).add(j);
      }
      if (work.left < 0) break;
    }
    if (work.left < 0) {
      for (const k of index) if (!stacked.has(k)) unchecked.add(k);
      break;
    }
  }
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
  const third = new Map(); // 縁の辺（面がたどる向き）→ その面の残りの頂点（壁の向きを見る）
  for (const [a, b, c] of mesh.f) {
    for (const [x, y, z] of [[a, b, c], [b, c, a], [c, a, b]]) {
      if (x === y || count.get(x < y ? x * V + y : y * V + x) !== 1) continue;
      let list = out.get(x);
      if (!list) out.set(x, list = []);
      list.push(y);
      starts.push([x, y]);
      third.set(x * V + y, z);
    }
  }
  const v = mesh.v.slice();
  const f = mesh.f.slice();
  const used = new Set();
  const result = { filledHoles: 0, addedFaces: 0, skippedLong: 0, skippedTangled: 0, skippedShape: 0, skippedNested: 0, filledCurved: 0, filledByCentre: 0, largestFilled: 0 };
  const work = { left: FILL_WORK_LIMIT };
  const firstAdded = f.length;
  const rings = []; // 塞ぐ候補の輪郭（見つけた順）
  const walls = []; // 輪郭ごとの、縁の辺を持つ面の残りの頂点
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
    walls.push(loop.map((x, k) => v[third.get(x * V + loop[(k + 1) % loop.length])]));
  }
  // 別々の蓋で塞ぐと壊れる輪郭の組（同じ平面で入れ子になった外周と内周など）は、どちらも塞がない。
  // 蓋の外向きは、面の向きが外向きにそろっている前提で決まる。全体が裏返っている（体積が負。orient を選ばなかった場合）なら、
  // 反転して判定する（orient と同じ、外接直方体の中心を基準にした体積。閉じていないので目安）。
  const sense = rings.length > 1 && signedVolume(v, mesh.f, centreOf(v, mesh.f)) < 0 ? -1 : 1;
  const { stacked, unchecked } = stackedLoops(rings.map((ring, r) => loopPlane(ring.map((i) => v[i]), walls[r], sense)));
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
