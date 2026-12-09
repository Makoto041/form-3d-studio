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
//            3. 1・2 で作った蓋の候補の三角形を、元のメッシュの面と、ほかの輪郭の蓋の候補の三角形に対して交差判定し（contact.js の分離軸）、
//               交差・接触（距離が形の大きさの CONTACT_TOLERANCE 以内）・ほぼ同じ平面での面積をもつ重なり（互いの平面から
//               FLAT_OVERLAP_TOLERANCE 以内。書き出しの float32 で表裏が重なる組）のある蓋は塞がずに残し、skippedNested に数える。
//               共有する頂点・辺で接するだけの組は交差としない。蓋どうしの組は両方とも塞がない（結果は面・輪郭の並びの順序によらない。
//               輪郭は番号の最も小さい頂点から始め、その番号の順に扱う。ただし計算量の上限を使い切った場合は、どこまで調べ終えたかが
//               並びに左右されるので、skippedShape になる輪郭は並びの順序で変わりうる）。面の向き（体積の符号・壁の向き）は使わない。
//               交差しなくても、元の面・ほかの蓋の候補の三角形とほぼ平行に向かい合い（互いの平面から THIN_MEMBRANE_RATIO × 輪郭の大きさ
//               以内）、射影が面積をもって重なる蓋は、塞ぐと薄すぎる膜（または隙間）になるので塞がずに残し、skippedThin に数える
//               （例: 開いた筒の内側の縁が外側の縁よりごくわずかに低い、厚みのほとんど無い板の欠けた面）。向きを使わないので、
//               薄い膜と薄い隙間（背中合わせの継ぎ目）は区別しない。
//               例: 角筒の上端の環状の欠けの外周と内周（同じ平面。蓋どうしが重なる → 両方塞がない）、内周の壁が外周の蓋より上へ伸びる角筒
//               （外周の蓋を壁が貫く → 外周だけ塞がない。内周の蓋がどこにも触れなければ内周は塞ぐ。外周が開いたままなので書き出せない）。
//               穴のある多角形として 1 枚の蓋にする分け方は実装していない。同じ輪郭の蓋の三角形どうしは調べない（1・2 で射影の上で重ならない）。
//               候補は外接直方体の木で絞る。計算量の上限 LID_CHECK_WORK_LIMIT を置き、使い切ったら調べ終えていない輪郭は塞がない（skippedShape）。
//               調べていないもの: 元のメッシュ自身の自己交差（元の面どうし）、塞いだ面が元の形の中に丸ごと入るか（面どうしが触れない場合）。
// 直せないもの（そのまま残り、検査で「問題」として出る）:
//   3 面以上が共有する辺、一直線につぶれた面、縁が枝分かれした穴、自己交差、薄すぎる壁。
// 注意:
//   - debris は、空洞の内側の面（別の塊）も取り除く。中空の形は中実になる。
//   - holes で塞いだ面は、3 で元の面・ほかの蓋と交差しないと確かめたものだけ。元のメッシュ自身の自己交差は調べない。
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
import { boxTree, lidContact, triangleMeetsBox } from './contact.js';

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
 * 蓋の接触の許容（形全体の大きさ = 使われている頂点の外接直方体の最大の辺に対する比）。蓋の候補の三角形が、元の面やほかの蓋と
 * この距離以内に近づけば「接触」とみなして塞がない。書き出すファイル（STL・GLB）は float32 で、造形面に置いた座標の丸めは 1 点あたり
 * 形の大きさの約 6e-8 倍（2^-24。原点から外寸程度の座標）。倍精度では離れていても、書き出すと交差する組（距離が大きさの 2e-9〜3e-8）を
 * 通さないよう、2 点分の丸め（約 1.2e-7）より大きくする。細かく分けた曲面の隣り合う角のずれ（半径 50mm の 5,000 角形で 3.9e-5mm =
 * 大きさの 3.9e-7）よりは小さい。推定値（1295169 までは 1e-9 で、float32 の丸めで交差する組を通していた）。
 * 原点から離れた入力（1e6 付近）でも、原点へ移した入力と同じ判定になる（座標を中心からの差で扱うため）。
 */
export const CONTACT_TOLERANCE = 1.5e-7;
/**
 * 「ほぼ同じ平面で面積をもって重なる」とみなす、平面どうしの隔たりの許容（形全体の大きさに対する比）。蓋の候補の三角形と、元の面・ほかの蓋の
 * 三角形が、互いの平面からこの距離以内にあり、射影が面積をもって重なれば塞がない（例: 0.000001mm だけ下にある内周の蓋）。
 * 理由: 書き出すファイル（STL・GLB）は float32 で、造形面に置いた座標（大きさは形全体の大きさ程度）の丸めは 2^-24 ≈ 6e-8 倍。
 * 倍精度では離れていても、書き出すと同じ平面に重なる（表裏の重なり）蓋を通さないよう、その約 8 倍にする。意味のある隙間より十分小さい
 * （外寸 30mm の形で 3e-5mm）。推定値。これより離れていても、THIN_MEMBRANE_RATIO 未満なら薄すぎる膜として塞がない（別に数える）。
 */
export const FLAT_OVERLAP_TOLERANCE = 1e-6;
/**
 * 蓋の候補の交差判定に使ってよい計算の回数（耳切り法の FILL_WORK_LIMIT とは別の予算）。数える単位: 木の節 1 つ（三角形と箱の判定）を 1 回、
 * 三角形どうしの判定 1 組を LID_PAIR_WEIGHT 回。使い切ったら、調べ終えていない蓋はすべて塞がない（skippedShape。結果は回数で決まり、
 * 決定論的）。開発機の実測で、使い切るまで約 1.6〜1.8 秒（同じ平面で外接直方体が互いに重なる細い三角形の穴 2,000 個）。
 * 通常の重い入力は 3〜8 百万回（球のメッシュの穴 19,320 個で 7.4 百万、離れた四面体の穴 4 万個で 3.7 百万、縁 4,998 本の L 字と正方形の
 * 組 2 つで 6.3 百万）。
 */
export const LID_CHECK_WORK_LIMIT = 20_000_000;
/**
 * 薄すぎる膜とみなす隔たり（輪郭の大きさ = 輪郭の頂点の外接直方体の対角線に対する比。蓋どうしでは大きいほう）。蓋の候補の三角形が、
 * 元の面・ほかの蓋の候補と、互いの平面からこの距離以内にあり、射影が面積をもって重なる（ほぼ平行に向かい合う）なら、塞ぐと厚み（または隙間）が
 * これ未満の膜になるので塞がない（skippedThin）。例: 外寸 30mm の角筒の内周が 0.01mm 低い（塞ぐと 0.01mm の膜で覆った止まり穴）。
 * 外寸 30mm の輪郭で 0.042mm（ノズル径 0.4mm の約 1/10）。0.1mm 以上の段差は塞ぐ。推定値（da383f2 までの STACKED_GAP と同じ値）。
 * 膜（間が材料）か隙間（間が空気。例: 1e-4mm 離れた 2 つの箱の継ぎ目）かは区別しない（区別には面の向きが要り、開いた形では向きを確かめられない）。
 */
export const THIN_MEMBRANE_RATIO = 1e-3;
/** 三角形どうしの判定 1 組の重み（三角形と箱の判定 1 回に対する時間の比。実測でそろえる）。 */
const LID_PAIR_WEIGHT = 5;

/**
 * 蓋の候補（lids[r] は輪郭 r の { tris: 頂点の番号の組（-1 は扇の中心）, centre }。塞げない輪郭は null）が、
 * (a) 元のメッシュの面、(b) ほかの輪郭の蓋の候補、と交差・接触・重なりをもつかを調べる（contact.js の trianglesConflict）。
 * 同じ輪郭の蓋の三角形どうしは調べない（単純な輪郭を射影の上で重ならないように分けたもの。repair.js の 1・2）。
 * 戻り値: blocked[r] = 1 なら、輪郭 r の蓋はどこかと交差する（塞がない）。thin[r] = 1 なら、交差はしないが薄すぎる膜になる
 * （THIN_MEMBRANE_RATIO。塞がない）。unchecked[r] = 1 なら、計算量の上限で調べ終えていない（塞がない）。
 * 交差する・薄すぎる蓋の組は両方とも印をつけるので、結果は輪郭や面の並びの順序によらない（上限で打ち切った場合を除く。
 * 打ち切る位置は、輪郭を番号の最も小さい頂点の順に調べた回数で決まる）。
 * 面の向き（体積の符号・壁の向き）は使わない。
 */
function lidConflicts(v, faces, lids) {
  const R = lids.length;
  const V = v.length;
  const blocked = new Uint8Array(R);
  const thin = new Uint8Array(R);
  const unchecked = new Uint8Array(R);
  let L = 0;
  for (const lid of lids) if (lid) L += lid.tris.length;
  if (L === 0) return { blocked, thin, unchecked };
  // 座標は、使われている頂点の外接直方体の中心からの差で扱う（原点から離れた入力でも、原点へ移した入力と同じ判定になる）。
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const t of faces) {
    for (const i of t) {
      const p = v[i];
      for (let k = 0; k < 3; k++) {
        if (p[k] < min[k]) min[k] = p[k];
        if (p[k] > max[k]) max[k] = p[k];
      }
    }
  }
  const mid = min.map((x, k) => (x + max[k]) / 2);
  const extent = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const tol = CONTACT_TOLERANCE * extent;
  const slab = FLAT_OVERLAP_TOLERANCE * extent; // 木の箱・全体の箱は slab だけ広げてたどる（slab ≥ tol）
  const X = new Float64Array(3 * (V + R));
  for (let i = 0; i < V; i++) for (let k = 0; k < 3; k++) X[3 * i + k] = v[i][k] - mid[k];
  for (let r = 0; r < R; r++) if (lids[r]?.centre) for (let k = 0; k < 3; k++) X[3 * (V + r) + k] = lids[r].centre[k] - mid[k];
  // 蓋の三角形（扇の中心は、輪郭ごとの仮の番号 V + r）
  const LT = new Int32Array(3 * L);
  const owner = new Int32Array(L);
  const first = new Int32Array(R + 1);
  const lidBox = new Float64Array(6 * L);
  const union = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  let n = 0;
  for (let r = 0; r < R; r++) {
    first[r] = n;
    if (!lids[r]) continue;
    for (const t of lids[r].tris) {
      for (let j = 0; j < 3; j++) LT[3 * n + j] = t[j] < 0 ? V + r : t[j];
      owner[n] = r;
      for (let k = 0; k < 3; k++) {
        const a = X[3 * LT[3 * n] + k], b = X[3 * LT[3 * n + 1] + k], c = X[3 * LT[3 * n + 2] + k];
        lidBox[6 * n + k] = Math.min(a, b, c);
        lidBox[6 * n + 3 + k] = Math.max(a, b, c);
        union[k] = Math.min(union[k], lidBox[6 * n + k]);
        union[3 + k] = Math.max(union[3 + k], lidBox[6 * n + 3 + k]);
      }
      n += 1;
    }
  }
  first[R] = n;
  // 輪郭ごとの薄すぎる膜の隔たり（輪郭の外接直方体の対角線 × THIN_MEMBRANE_RATIO）。木の箱は、これと slab の大きいほうだけ広げてたどる
  const thinGap = new Float64Array(R);
  let thinMax = 0;
  for (let r = 0; r < R; r++) {
    if (first[r] === first[r + 1]) continue;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let m = first[r]; m < first[r + 1]; m++) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], lidBox[6 * m + k]);
        hi[k] = Math.max(hi[k], lidBox[6 * m + 3 + k]);
      }
    }
    thinGap[r] = THIN_MEMBRANE_RATIO * Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
    thinMax = Math.max(thinMax, thinGap[r]);
  }
  const reach = Math.max(slab, thinMax);
  // 蓋の外接直方体の全体（reach 広げる）にかかる面だけを木に入れる
  let nearCount = 0;
  let near = new Int32Array(Math.max(16, Math.min(faces.length, 1024)));
  let faceBox = new Float64Array(6 * near.length);
  for (let i = 0; i < faces.length; i++) {
    const t = faces[i];
    const a = 3 * t[0], b = 3 * t[1], c = 3 * t[2];
    let inside = true;
    for (let k = 0; k < 3 && inside; k++) {
      const p = X[a + k], q = X[b + k], s = X[c + k];
      const lo = p < q ? (p < s ? p : s) : (q < s ? q : s);
      const hi = p > q ? (p > s ? p : s) : (q > s ? q : s);
      if (lo > union[3 + k] + reach || hi < union[k] - reach) inside = false;
    }
    if (!inside) continue;
    if (nearCount === near.length) {
      const grown = new Int32Array(2 * near.length);
      grown.set(near);
      near = grown;
      const boxes = new Float64Array(12 * nearCount);
      boxes.set(faceBox);
      faceBox = boxes;
    }
    for (let k = 0; k < 3; k++) {
      const p = X[a + k], q = X[b + k], s = X[c + k];
      faceBox[6 * nearCount + k] = p < q ? (p < s ? p : s) : (q < s ? q : s);
      faceBox[6 * nearCount + 3 + k] = p > q ? (p > s ? p : s) : (q > s ? q : s);
    }
    near[nearCount++] = i;
  }
  const faceTree = boxTree(nearCount, faceBox);
  const lidTree = boxTree(L, lidBox, owner);
  let work = LID_CHECK_WORK_LIMIT;
  const T = new Float64Array(9);
  const stack = new Int32Array(256);
  const loadLid = (m) => {
    for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) T[3 * j + k] = X[3 * LT[3 * m + j] + k];
  };
  // 1. 蓋と元の面: 交差した蓋は、残りの三角形を調べずに blocked にする（薄すぎる膜は印をつけて、交差を探し続ける）
  let exhausted = false;
  for (let r = 0; r < R && !exhausted; r++) {
    for (let m = first[r]; m < first[r + 1] && !blocked[r] && !exhausted; m++) {
      loadLid(m);
      // 木は slab 広げた箱と、蓋の三角形を法線の向きに薄すぎる膜の隔たりだけ伸ばした三角柱でたどる（薄い印が付いたら、交差だけを探す）
      const thick = thin[r] ? 0 : thinGap[r];
      let top = 0;
      stack[top++] = 0;
      while (top > 0) {
        const id = stack[--top];
        if ((work -= 1) < 0) { exhausted = true; break; }
        if (!triangleMeetsBox(T, faceTree.box, 6 * id, slab, thick)) continue;
        if (faceTree.left[id] >= 0) {
          stack[top++] = faceTree.right[id];
          stack[top++] = faceTree.left[id];
          continue;
        }
        for (let s = faceTree.start[id]; s < faceTree.end[id]; s++) {
          const item = faceTree.order[s];
          if ((work -= LID_PAIR_WEIGHT) < 0) { exhausted = true; break; }
          if (!triangleMeetsBox(T, faceBox, 6 * item, slab, thick)) continue;
          const [b0, b1, b2] = faces[near[item]];
          const found = lidContact(X, LT[3 * m], LT[3 * m + 1], LT[3 * m + 2], b0, b1, b2, tol, slab, thick);
          if (found === 1) thin[r] = 1;
          if (found === 2) {
            blocked[r] = 1;
            break;
          }
        }
        if (blocked[r] || exhausted) break;
      }
    }
  }
  // 2. 蓋どうし（輪郭の番号が r < s の組を、r の側から 1 回だけ調べる）。どちらも blocked の組は調べない
  for (let r = 0; r < R && !exhausted; r++) {
    for (let m = first[r]; m < first[r + 1] && !exhausted; m++) {
      loadLid(m);
      let top = 0;
      stack[top++] = 0;
      while (top > 0) {
        const id = stack[--top];
        const tag = lidTree.tag[id];
        if (tag >= 0 && tag <= r) continue; // 自分か、番号の小さい輪郭の蓋だけの枝
        if ((work -= 1) < 0) { exhausted = true; break; }
        if (!triangleMeetsBox(T, lidTree.box, 6 * id, slab, thinMax)) continue;
        if (lidTree.left[id] >= 0) {
          stack[top++] = lidTree.right[id];
          stack[top++] = lidTree.left[id];
          continue;
        }
        for (let s = lidTree.start[id]; s < lidTree.end[id]; s++) {
          const item = lidTree.order[s];
          const other = owner[item];
          if (other <= r || (blocked[r] && blocked[other])) continue;
          if ((work -= LID_PAIR_WEIGHT) < 0) { exhausted = true; break; }
          if (!triangleMeetsBox(T, lidBox, 6 * item, slab, thinMax)) continue;
          const found = lidContact(X, LT[3 * m], LT[3 * m + 1], LT[3 * m + 2], LT[3 * item], LT[3 * item + 1], LT[3 * item + 2], tol, slab, thin[r] && thin[other] ? 0 : Math.max(thinGap[r], thinGap[other]));
          if (found === 2) {
            blocked[r] = 1;
            blocked[other] = 1;
          } else if (found === 1) {
            thin[r] = 1;
            thin[other] = 1;
          }
        }
        if (exhausted) break;
      }
    }
  }
  if (exhausted) for (let r = 0; r < R; r++) if (lids[r] && !blocked[r]) unchecked[r] = 1;
  return { blocked, thin, unchecked };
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
  const result = { filledHoles: 0, addedFaces: 0, skippedLong: 0, skippedTangled: 0, skippedShape: 0, skippedNested: 0, skippedThin: 0, filledCurved: 0, filledByCentre: 0, largestFilled: 0 };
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
    // 輪郭は番号の最も小さい頂点から始める（耳切り法の分け方が、面の並びの順序で変わらないように）。
    const ring = loop.reverse();
    let at = 0;
    for (let k = 1; k < ring.length; k++) if (ring[k] < ring[at]) at = k;
    rings.push([...ring.slice(at), ...ring.slice(0, at)]);
  }
  // 輪郭の順序も、面の並びによらないようにそろえる（計算量の上限で打ち切る位置・足す面の順序のため）
  rings.sort((a, b) => a[0] - b[0]);
  // 1・2. 輪郭ごとに蓋の候補を作る（耳切り法、だめなら星形と確かめて重心から扇形）。作れない輪郭は skippedShape。
  const lids = rings.map((ring) => {
    const points = ring.map((i) => v[i]);
    const split = triangulatePolygon(points, { budget: work.left });
    work.left -= split.work;
    if (split.error) { result.skippedShape += 1; return null; } // 射影すると単純でない・面積が無い・計算量の上限
    const curved = split.deviation > FACE_FLATNESS;
    // すでにメッシュの辺である対角線を使う分け方は採らない（既存の面と裏表に重なる面ができ、3 面が共有する辺になる）
    const edgeOf = (p, q) => count.has(ring[p] < ring[q] ? ring[p] * V + ring[q] : ring[q] * V + ring[p]);
    if (newEdgesOnly(split.triangles, edgeOf) && coversOnce(points, split)) {
      return { tris: split.triangles.map((t) => t.map((k) => ring[k])), centre: null, curved };
    }
    // 代わりに、輪郭の重心から扇形に塞ぐ。輪郭は単純だと確かめてあるので、扇のどの三角形も射影で正の向きなら
    // 輪郭は重心から見て星形で、三角形は重ならない。確かめられなければ塞がない。
    const centre = centreIfStar(points, split);
    if (!centre) { result.skippedShape += 1; return null; }
    return { tris: ring.map((x, k) => [x, ring[(k + 1) % ring.length], -1]), centre, curved };
  });
  // 3. 蓋の候補が、元の面・ほかの蓋の候補と交差・接触・重なりをもつなら塞がない（skippedNested）。上限で調べ終えなければ skippedShape。
  const { blocked, thin, unchecked } = lidConflicts(v, mesh.f, lids);
  for (let r = 0; r < rings.length; r++) {
    const lid = lids[r];
    if (!lid) continue;
    if (blocked[r]) { result.skippedNested += 1; continue; }
    if (thin[r]) { result.skippedThin += 1; continue; } // 塞ぐと薄すぎる膜（または隙間）になる
    if (unchecked[r]) { result.skippedShape += 1; continue; }
    let c = -1;
    if (lid.centre) {
      c = v.length;
      v.push(lid.centre);
      result.filledByCentre += 1;
    }
    for (const t of lid.tris) f.push(t.map((i) => (i < 0 ? c : i)));
    result.addedFaces += lid.tris.length;
    if (lid.curved) result.filledCurved += 1;
    result.filledHoles += 1;
    result.largestFilled = Math.max(result.largestFilled, rings[r].length);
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
 * holes を optional に回し、notes に理由を書く。holes で塞げる穴が 1 つも無い（どれも塞がない理由がある）なら、holes を挙げず、
 * 理由を notes に書く（適用しても閉じないため。適用したあとも同じ提案が出続けないように）。渡さなければ、塞ぐ面積は確かめない。
 * @returns {{needed: string[], optional: string[], notes: string[]}}
 */
export function suggestRepair(check, mesh = null) {
  const needed = [];
  const optional = [];
  const notes = [];
  if (check.degenerate) needed.push('clean');
  if (check.misorientedEdges || check.inverted || check.invertedShells) needed.push('orient');
  if (check.boundaryEdges) {
    const trial = mesh ? holes(mesh, HOLE_EDGES.default) : null;
    const share = trial ? trial.filledPercent : 0;
    if (trial && trial.filledHoles === 0) {
      const reasons = [
        [trial.skippedNested, '塞ぐと元の面かほかの穴の蓋と交差・接触・重なる'],
        [trial.skippedThin, '塞ぐと薄すぎる膜になる'],
        [trial.skippedShape, '蓋の形を確かめられない（ねじれた・面積の無い輪郭、計算量の上限など）'],
        [trial.skippedLong, `縁が長すぎる（既定の ${HOLE_EDGES.default} 本を超える。holeEdges で ${HOLE_EDGES.max} 本まで上げられる）`],
        [trial.skippedTangled, '縁が枝分かれしている'],
      ].filter(([n]) => n > 0).map(([n, text]) => `${text}もの ${n} 個`);
      notes.push(`縁（開いた部分）がありますが、修復の「穴埋め」で塞げる穴がありません（${reasons.join('、')}）。穴埋めを適用しても閉じないため、提案から外しました。元のデータを直す必要があります。`);
    } else if (share > FILL_WARN_PERCENT) {
      optional.push('holes');
      notes.push(`縁を塞ぐと、表面積の約 ${Math.round(share)} % ぶんの面を足すことになります。小さな穴ではなく、器の口や 1 枚の面のような「開いた形」の可能性があります。塞ぐと別の形（厚みの無い板・蓋をした器）になることがあるため、提案から外しました。`);
    } else {
      needed.push('holes');
    }
  }
  if (check.components > 1) optional.push('debris');
  return { needed: REPAIR_STEPS.filter((step) => needed.includes(step)), optional: REPAIR_STEPS.filter((step) => optional.includes(step)), notes };
}
