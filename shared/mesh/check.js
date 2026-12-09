// 外部で作られたメッシュの検査。形状エンジンが作るメッシュ（必ず閉じている）と違い、
// 穴・重複・裏返った面・ばらばらの破片を含み得るので、「何がどれだけ壊れているか」を数えて返す。
//
// ここで実測するもの: 頂点・面の数、外寸、境界の辺（穴）、3 面以上が共有する辺、向きの食い違い、面積ゼロの面、
// つながった塊の数、体積（閉じていて向きがそろっているときだけ意味を持つ）。
// 検査しないもの（unverified に明示する）: 自己交差、肉厚、内部に隠れた面、印刷できるかどうか。

import { vec } from '../geometry/inspect.js';

const { sub, cross, dot } = vec;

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
 * @returns メッシュの状態。watertight が true なら「閉じていて、向きがそろい、面積ゼロの面が無く、体積が正」。
 */
export function checkMesh(mesh) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of mesh.v) {
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  const edges = new Map(); // 無向の辺 → [共有する面の数, 向きの和]
  let volume = 0;
  let area = 0;
  let degenerate = 0;
  for (const [a, b, c] of mesh.f) {
    const A = mesh.v[a];
    const B = mesh.v[b];
    const C = mesh.v[c];
    const n = cross(sub(B, A), sub(C, A));
    const len = Math.hypot(n[0], n[1], n[2]);
    if (a === b || b === c || c === a || len < 1e-12) degenerate += 1;
    else area += len / 2;
    volume += dot(A, cross(B, C)) / 6;
    for (const [x, y] of [[a, b], [b, c], [c, a]]) {
      if (x === y) continue;
      const key = x < y ? `${x},${y}` : `${y},${x}`;
      const edge = edges.get(key) ?? [0, 0];
      edge[0] += 1;
      edge[1] += x < y ? 1 : -1;
      edges.set(key, edge);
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
  const watertight = solid && degenerate === 0 && volume > 0 && mesh.f.length > 0;
  return {
    vertices: mesh.v.length,
    triangles: mesh.f.length,
    min,
    max,
    dimensions,
    area,
    // 体積は、閉じていて向きがそろっているときだけ正しい。そうでなければ null（誤った数を見せない）。
    volume: closed && oriented ? volume : null,
    inverted: solid && volume < 0, // 全体が裏返っている（面の向きを一括で反転すれば直る）
    flat: closed && oriented && !solid, // 閉じているが体積が無い（平面に載っている・折りたたまれている）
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
  // 上のどれにも当たらないのに立体として成立していない場合も、必ず「問題」にする（検査の抜けで書き出せる状態にしない）。
  if (!check.watertight && issues.length === 0) add('not_solid', 'error', '立体として成立していません。');
  if (check.components > 1) add('components', 'warn', `つながっていない塊が ${check.components} 個あります（浮いた破片は印刷で失敗することがあります）。`);
  return issues;
}
