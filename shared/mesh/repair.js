// 外部で作られたメッシュの修復。決定論的で、AI も形状カーネルも使わない（面のつながりだけを直す）。
//
// 直せるもの（steps で選ぶ。適用の順序は固定）:
//   clean  … 同じ頂点を 2 度使う面、重複した面（同じ向きなら 1 枚に、逆向きの対なら両方）を取り除く
//   debris … つながっていない塊のうち、表面積が最大のもの以外を取り除く
//   orient … 隣り合う面の向きをそろえ、塊（シェル）ごとに、入れ子の深さに合わない向きの塊だけを反転する
//            （外側の塊は外向き、空洞は内向き。深さは検査と同じ meshShells で求める）。
//            閉じていない間は深さを求められないので、全体の体積が負なら全体を反転するだけにし、holes で閉じたあとで
//            塊ごとの判定をやり直す（orient と holes を両方選んだとき）。
//   holes  … 単純な輪になった縁（穴）を、三角形で塞ぐ。塞いだ面積（表面積に対する割合）を返す
// 直せないもの（そのまま残り、検査で「問題」として出る）:
//   3 面以上が共有する辺、一直線につぶれた面、縁が枝分かれした穴、自己交差、薄すぎる壁。
// 注意:
//   - debris は、空洞の内側の面（別の塊）も取り除く。中空の形は中実になる。
//   - holes は縁の頂点の重心へ向けて扇形に塞ぐ。平らでない大きな穴では、塞いだ面が形と交差することがある（未検証）。
//     器の口のような「開いた形」を塞がないよう、縁の長さ（辺の数）に上限を置く。ただし低ポリの器の口や 1 枚の面（シート）は
//     縁が短いので上限では止まらない。塞いだ面積が表面積の FILL_WARN_PERCENT % を超えたら、検査（asset.js）が注意を出し、
//     提案（suggestRepair）では holes を「任意」に回す（「穴」ではなく「開いた形」の可能性がある）。
//     厚みのない形を塞いだ結果は、検査の平均肉厚の目安（asset.js）で止める。
// どの処理も元のメッシュを書き換えず、新しいメッシュと「何をどれだけ直したか」を返す。

import { vec } from '../geometry/inspect.js';
import { checkMesh, meshShells } from './check.js';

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

const triangleArea = (v, [a, b, c]) => {
  const n = cross(sub(v[b], v[a]), sub(v[c], v[a]));
  return Math.hypot(n[0], n[1], n[2]) / 2;
};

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
  const result = { filledHoles: 0, addedFaces: 0, skippedLong: 0, skippedTangled: 0, largestFilled: 0 };
  const firstAdded = f.length;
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
    // 既存の面は縁を loop[i] → loop[i+1] の向きにたどる。塞ぐ面は逆向きにたどらせる。
    if (loop.length === 3) {
      f.push([loop[0], loop[2], loop[1]]);
      result.addedFaces += 1;
    } else {
      const centre = [0, 0, 0];
      for (const i of loop) for (let k = 0; k < 3; k++) centre[k] += v[i][k] / loop.length;
      const c = v.length;
      v.push(centre);
      for (let i = 0; i < loop.length; i++) f.push([loop[(i + 1) % loop.length], loop[i], c]);
      result.addedFaces += loop.length;
    }
    result.filledHoles += 1;
    result.largestFilled = Math.max(result.largestFilled, loop.length);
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
