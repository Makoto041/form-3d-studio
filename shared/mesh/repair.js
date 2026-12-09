// 外部で作られたメッシュの修復。決定論的で、AI も形状カーネルも使わない（面のつながりだけを直す）。
//
// 直せるもの（steps で選ぶ。適用の順序は固定）:
//   clean  … 同じ頂点を 2 度使う面、重複した面（同じ向きなら 1 枚に、逆向きの対なら両方）を取り除く
//   debris … つながっていない塊のうち、表面積が最大のもの以外を取り除く
//   orient … 隣り合う面の向きをそろえ、全体が裏返っていれば反転する
//   holes  … 単純な輪になった縁（穴）を、三角形で塞ぐ
// 直せないもの（そのまま残り、検査で「問題」として出る）:
//   3 面以上が共有する辺、一直線につぶれた面、縁が枝分かれした穴、自己交差、薄すぎる壁。
// 注意:
//   - debris は、空洞の内側の面（別の塊）も取り除く。中空の形は中実になる。
//   - holes は縁の頂点の重心へ向けて扇形に塞ぐ。平らでない大きな穴では、塞いだ面が形と交差することがある（未検証）。
//     器の口のような「開いた形」を塞がないよう、縁の長さ（辺の数）に上限を置く。
// どの処理も元のメッシュを書き換えず、新しいメッシュと「何をどれだけ直したか」を返す。

import { vec } from '../geometry/inspect.js';
import { checkMesh } from './check.js';

const { sub, cross, dot } = vec;

/** 修復の手順（適用する順）。 */
export const REPAIR_STEPS = Object.freeze(['clean', 'debris', 'orient', 'holes']);
/** 塞ぐ穴の縁の長さ（辺の数）の範囲と既定値。 */
export const HOLE_EDGES = Object.freeze({ min: 3, max: 5000, default: 200 });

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

function orient(mesh) {
  const V = mesh.v.length;
  const F = mesh.f.length;
  const edges = new Map(); // 無向の辺 → [面, 向き, 面, 向き, …]（向き: 小さい番号 → 大きい番号なら 1）
  for (let i = 0; i < F; i++) {
    const [a, b, c] = mesh.f[i];
    for (const [x, y] of [[a, b], [b, c], [c, a]]) {
      if (x === y) continue;
      const key = x < y ? x * V + y : y * V + x;
      let list = edges.get(key);
      if (!list) edges.set(key, list = []);
      list.push(i, x < y ? 1 : 0);
    }
  }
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
  let f = mesh.f.map(([a, b, c], i) => (flip[i] ? [a, c, b] : [a, b, c]));
  // 全体が裏返っていれば、まとめて反転する（塊どうしの向きの関係 = 外側と空洞 は保つ）。
  const inverted = F > 0 && signedVolume(mesh.v, f, centreOf(mesh.v, f)) < 0;
  if (inverted) f = f.map(([a, b, c]) => [a, c, b]);
  let flipped = 0;
  for (let i = 0; i < F; i++) if ((flip[i] === 1) !== inverted) flipped += 1;
  // 反転後も内向きのままの塊（空洞か、裏返った破片。どちらかはここでは判定しない）。
  let inward = 0;
  if (groups > 1 && groups <= 4096) {
    const byGroup = Array.from({ length: groups }, () => []);
    for (let i = 0; i < F; i++) byGroup[group[i]].push(f[i]);
    for (const faces of byGroup) if (signedVolume(mesh.v, faces, centreOf(mesh.v, faces)) < 0) inward += 1;
  }
  return { mesh: { v: mesh.v, f }, flippedFaces: flipped, inwardComponents: inward, orientationConflicts: conflicts };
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
  const result = { filledHoles: 0, addedFaces: 0, skippedLong: 0, skippedTangled: 0, largestFilled: 0 };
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
  return { mesh: { v, f }, ...result };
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
  if (steps.includes('orient')) {
    const { mesh: next, ...rest } = orient(current);
    current = next;
    Object.assign(detail, rest);
  }
  if (steps.includes('holes')) {
    const { mesh: next, ...rest } = holes(current, holeEdges);
    current = next;
    Object.assign(detail, rest);
  }
  current = compact(current);
  if (current.f.length === 0) throw new Error('修復の結果、面が残りませんでした。');
  return { mesh: current, detail: { ...detail, before, after: brief(current) } };
}

/**
 * 検査結果から、効きそうな修復の手順を挙げる。
 * needed は「問題」を減らす手順。optional は、形を変える可能性があるので利用者が選ぶ手順
 * （debris は空洞の内側の面も取り除く）。
 */
export function suggestRepair(check) {
  const needed = [];
  if (check.degenerate) needed.push('clean');
  if (check.misorientedEdges || check.inverted) needed.push('orient');
  if (check.boundaryEdges) needed.push('holes');
  return { needed: REPAIR_STEPS.filter((step) => needed.includes(step)), optional: check.components > 1 ? ['debris'] : [] };
}
