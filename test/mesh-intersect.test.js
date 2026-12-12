// メッシュの自己交差の検査（shared/mesh/intersect.js）。検査器そのもの（レポートへの合流は test/mesh-self-intersect-report.test.js、
// サーバーの書き出しの関門は test/server-gen-intersect.test.js）。
// 正しい閉じた形（隣り合う面が頂点・辺を共有する）で 0 件、貫通・突き抜け・同じ平面の重なりで見つけること、
// 接触の扱い（番号の違う頂点・辺・面で接すれば交差に数える。番号を共有して接するだけなら数えない）、上限での打ち切りが
// 'clear' と混ざらないこと、決定性を確かめる。外部通信なし（カーネルは同梱の WASM）。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import {
  SELF_CANDIDATE_WEIGHT, SELF_FOUND_WEIGHT, SELF_INTERSECT_MAX_PAIRS, SELF_INTERSECT_MAX_TRIANGLES, SELF_INTERSECT_MAX_VERTICES,
  SELF_INTERSECT_WORK_LIMIT, SELF_TEST_WEIGHT, selfIntersections,
} from '../shared/mesh/intersect.js';
import { CONTACT_TOLERANCE, FLAT_OVERLAP_TOLERANCE } from '../shared/mesh/repair.js';
import { DEGENERATE_CROSS, checkMesh } from '../shared/mesh/check.js';
import { trianglesConflict } from '../shared/mesh/contact.js';
import { MESH_LIMITS } from '../shared/mesh/formats.js';
import { blobMesh } from '../server/gen/mock.js';
import { SHAPES, SHAPE_TYPES } from '../shared/shapes/index.js';
import { buildMesh, defaultSpec } from '../shared/spec.js';
import { loadKernel } from '../shared/kernel.js';
import { assembledMesh, buildModel, plateMesh } from '../shared/model/build.js';
import { SAMPLES } from '../shared/model/samples.js';

before(() => loadKernel());

/** 最小の角 o、1 辺 s の立方体（閉じていて、面は外向き。test/mesh.test.js と同じ面の並び）。 */
const cube = (o = [0, 0, 0], s = 2) => ({
  v: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map((p) => p.map((x, k) => o[k] + s * x)),
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});
const tetra = () => ({ v: [[0, 0, 0], [3, 0, 0], [0, 3, 0], [0, 0, 3]], f: [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]] });
/** 経緯で分けた球（極は 1 点。閉じていて外向き）。 */
function sphere(around = 48, stacks = 24, r = 10) {
  const v = [[0, 0, -r]];
  for (let j = 1; j < stacks; j++) {
    const phi = Math.PI * (j / stacks);
    for (let i = 0; i < around; i++) {
      const t = (2 * Math.PI * i) / around;
      v.push([r * Math.sin(phi) * Math.cos(t), r * Math.sin(phi) * Math.sin(t), -r * Math.cos(phi)]);
    }
  }
  v.push([0, 0, r]);
  const ring = (j, i) => 1 + (j - 1) * around + (i % around);
  const f = [];
  for (let i = 0; i < around; i++) {
    f.push([0, ring(1, i + 1), ring(1, i)]);
    for (let j = 1; j < stacks - 1; j++) {
      f.push([ring(j, i), ring(j, i + 1), ring(j + 1, i + 1)], [ring(j, i), ring(j + 1, i + 1), ring(j + 1, i)]);
    }
    f.push([ring(stacks - 1, i), ring(stacks - 1, i + 1), v.length - 1]);
  }
  return { v, f };
}
/** 頂点を共有せずに 1 つのメッシュへまとめる。 */
const merge = (...meshes) => {
  const v = [];
  const f = [];
  for (const m of meshes) {
    const base = v.length;
    v.push(...m.v.map((p) => [...p]));
    f.push(...m.f.map((t) => t.map((i) => i + base)));
  }
  return { v, f };
};
const moved = (mesh, d) => ({ v: mesh.v.map((p) => p.map((x, k) => x + d[k])), f: mesh.f.map((t) => [...t]) });

/** 戻り値の形の共通の確かめ: pairs は i < j の辞書順、件数は count 以下、maxPairs 以下。 */
function wellFormed(r, label) {
  for (let n = 0; n < r.pairs.length; n++) {
    const [i, j] = r.pairs[n];
    assert.ok(Number.isInteger(i) && Number.isInteger(j) && i < j, `${label}: ${r.pairs[n]}`);
    if (n > 0) {
      const [p, q] = r.pairs[n - 1];
      assert.ok(p < i || (p === i && q < j), `${label}: 辞書順`);
    }
  }
  assert.ok(r.pairs.length <= r.count && r.pairs.length <= r.maxPairs, label);
  assert.equal(r.truncated, r.count > r.pairs.length, label);
  assert.ok(r.work <= r.workLimit, label);
  assert.equal(r.status === 'clear', !r.limited && r.count === 0 && r.status !== 'invalid', `${label}: clear は最後まで調べて 0 件のときだけ`);
  return r;
}
const check = (mesh, options, label = '') => wellFormed(selfIntersections(mesh, options), label);
const clear = (mesh, label) => {
  const r = check(mesh, undefined, label);
  assert.equal(r.status, 'clear', `${label}: ${JSON.stringify(r.pairs.slice(0, 5))}`);
  assert.equal(r.count, 0, label);
  assert.equal(r.limited, false, label);
  assert.equal(r.scanned, r.tested, label);
  return r;
};

test('intersect: 既定値は数える量の定数で公開され、空・1 枚の入力は調べるものが無く clear', () => {
  assert.ok(Number.isInteger(SELF_INTERSECT_WORK_LIMIT) && SELF_INTERSECT_WORK_LIMIT > 0);
  assert.ok(Number.isInteger(SELF_INTERSECT_MAX_PAIRS) && SELF_INTERSECT_MAX_PAIRS > 0);
  for (const [label, mesh] of [['空', { v: [], f: [] }], ['頂点だけ', { v: [[0, 0, 0], [1, 2, 3]], f: [] }]]) {
    const r = check(mesh, undefined, label);
    assert.equal(r.status, 'clear', label);
    assert.deepEqual([r.triangles, r.tested, r.checked, r.work, r.tolerance], [0, 0, 0, 0, null], label);
  }
  const one = check({ v: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], f: [[0, 1, 2]] }, undefined, '1 枚');
  assert.equal(one.status, 'clear');
  assert.deepEqual([one.triangles, one.tested, one.scanned, one.checked, one.work], [1, 1, 1, 0, 0]);
});

test('intersect: 閉じた正しい形（立方体・四面体・球・模擬の生成メッシュ）は 0 件。隣り合う面の組を実際に調べたうえで数えない', () => {
  for (const [label, mesh] of [['立方体', cube()], ['四面体', tetra()], ['球', sphere()], ['細かい球', sphere(160, 80)], ['blob 7', blobMesh(7)], ['blob 3', blobMesh(3)]]) {
    const r = clear(mesh, label);
    assert.equal(checkMesh(mesh).watertight, true, `${label}: 前提（閉じた正しい形）`);
    // 隣り合う面（頂点・辺を共有）の組は箱が必ず重なるので、面の数より多く trianglesConflict に渡っている
    assert.ok(r.checked >= mesh.f.length, `${label}: checked ${r.checked}`);
    assert.equal(r.tested, mesh.f.length, label);
    assert.ok(r.tolerance.contact > 0 && r.tolerance.flat >= r.tolerance.contact, label);
  }
  // 原点から 1e6 離れた入力も同じ（座標を外接直方体の中心からの差で扱う）
  clear(moved(sphere(), [1e6, -1e6, 1e6]), '遠い球');
});

test('intersect: 形状エンジンの形（旧形式の全種類・鉢の書き出し用・設計モデルのサンプル 6 作品の造形姿勢）は 0 件', () => {
  for (const type of SHAPE_TYPES) clear(SHAPES[type].build(SHAPES[type].defaults, 'preview'), `${type}/preview`);
  clear(buildMesh(defaultSpec('planter'), 'export'), 'planter/export');
  for (const { id, model } of SAMPLES) clear(plateMesh(buildModel(model, { quality: 'preview' })), `${id}/plate`);
});

test('intersect: 組み立て姿勢の 2 部品（受け皿の床に鉢を載せる）は、面で接するので found。組はすべて部品をまたぐ', () => {
  const built = buildModel(SAMPLES.find((s) => s.id === 'duo').model, { quality: 'preview' });
  const r = check(assembledMesh(built), { maxPairs: Infinity }, 'duo 組み立て');
  assert.equal(r.status, 'found');
  const first = built.parts[0].mesh.f.length;
  for (const [i, j] of r.pairs) assert.ok(i < first && j >= first, `部品をまたがない組 ${i}, ${j}`);
});

test('intersect: 貫通する 2 つの立方体・自分を突き抜ける面・同じ平面で重なる三角形を見つける', () => {
  // 貫通: [0,2]^3 と [1,3]^3（頂点は共有しない）。組はすべて 2 つの立方体をまたぐ
  const two = check(merge(cube(), cube([1, 1, 1])), undefined, '貫通');
  assert.equal(two.status, 'found');
  assert.ok(two.count >= 4, `${two.count}`);
  for (const [i, j] of two.pairs) assert.ok(i < 12 && j >= 12, `${i}, ${j}`);
  assert.equal(checkMesh(merge(cube(), cube([1, 1, 1]))).watertight, true, '閉じた検査だけでは通る形（この検査器が要る理由）');
  // 突き抜け: 立方体の上の角 (2,2,2) を、底面を突き抜けて (1,1,-1) へ動かす。動かした角を使う面が底面（面 0・1）を貫く
  const poked = cube();
  poked.v[6] = [1, 1, -1];
  const r = check(poked, undefined, '突き抜け');
  assert.equal(r.status, 'found');
  assert.ok(r.pairs.some(([i, j]) => i <= 1 && poked.f[j].includes(6)), JSON.stringify(r.pairs));
  // 同じ平面で重なる、頂点を共有しない三角形 2 枚
  const flat = { v: [[0, 0, 0], [4, 0, 0], [0, 4, 0], [1, 1, 0], [5, 1, 0], [1, 5, 0]], f: [[0, 1, 2], [3, 4, 5]] };
  assert.deepEqual(check(flat, undefined, '同じ平面').pairs, [[0, 1]]);
  // 同じ平面で、片方が裏向き（表裏の重なり）
  assert.deepEqual(check({ v: flat.v, f: [[0, 1, 2], [3, 5, 4]] }).pairs, [[0, 1]]);
  // 同じ頂点の面の重複（同じ向き・逆向き）
  assert.deepEqual(check({ v: flat.v, f: [[0, 1, 2], [0, 1, 2]] }).pairs, [[0, 1]]);
  assert.deepEqual(check({ v: flat.v, f: [[0, 1, 2], [2, 1, 0]] }).pairs, [[0, 1]]);
  // 辺 01 を共有して、同じ側へ折り返す（同じ平面で重なる）。反対側へ続くなら交差ではない
  const fold = { v: [[0, 0, 0], [4, 0, 0], [0, 4, 0], [2, 2, 0], [2, -2, 0]], f: [[0, 1, 2], [1, 0, 3]] };
  assert.deepEqual(check(fold, undefined, '折り返し').pairs, [[0, 1]]);
  assert.equal(check({ v: fold.v, f: [[0, 1, 2], [1, 0, 4]] }).status, 'clear', '平らに続く');
  // 頂点 0 を共有し、向かいの辺が相手の面を貫く
  const pierce = { v: [[0, 0, 0], [4, 0, 0], [0, 4, 0], [1, 1, -1], [1, 1, 2]], f: [[0, 1, 2], [0, 3, 4]] };
  assert.deepEqual(check(pierce, undefined, '共有 1 で貫く').pairs, [[0, 1]]);
});

test('intersect: 接触の扱い — 番号の違う頂点・辺・面で接すれば found、番号を共有して接するだけなら数えない。許容の内外で分かれる', () => {
  const A = cube();
  // 頂点で接する（(2,2,2)）・辺で接する（x = y = 2 の辺）・面で接する（x = 2 の面）
  for (const [label, o] of [['頂点', [2, 2, 2]], ['辺', [2, 2, 0]], ['面', [2, 0, 0]]]) {
    const r = check(merge(A, cube(o)), undefined, label);
    assert.equal(r.status, 'found', label);
    for (const [i, j] of r.pairs) assert.ok(i < 12 && j >= 12, `${label}: ${i}, ${j}`);
  }
  // 同じ頂点を番号で共有して接する（蝶ネクタイ形の頂点）: 交わりは共有する頂点だけなので数えない（つながりの問題で、交差ではない）
  const welded = merge(A, cube([2, 2, 2]));
  welded.f = welded.f.map((t) => t.map((i) => (i === 8 ? 6 : i)));
  assert.equal(check(welded, undefined, '番号を共有').status, 'clear');
  // 同じ立方体でも、面ごとに頂点を持つ（番号でまとめていない）と、隣どうしが番号の違う頂点・辺で接するので found（判定は番号で共有を見る）
  const loose = { v: A.f.flatMap((t) => t.map((i) => [...A.v[i]])), f: A.f.map((_, n) => [3 * n, 3 * n + 1, 3 * n + 2]) };
  assert.equal(check(loose, undefined, 'まとめていない立方体').status, 'found');
  // 許容: 形の大きさ（外接直方体の最大の辺）の CONTACT_TOLERANCE 倍。面で接する立方体を離す
  const extent = 4;
  const tol = CONTACT_TOLERANCE * extent;
  assert.equal(check(merge(A, cube([2 + tol / 4, 0, 0])), undefined, '許容の内').status, 'found');
  assert.equal(check(merge(A, cube([2 + 1e-3, 0, 0])), undefined, '1e-3 離す').status, 'clear');
  assert.equal(check(merge(A, cube([2 + 1e-3, 2 + 1e-3, 2 + 1e-3])), undefined, '頂点を 1e-3 離す').status, 'clear');
  // 原点から離しても同じ判定
  assert.equal(check(moved(merge(A, cube([2 + tol / 4, 0, 0])), [5e5, 5e5, 5e5])).status, 'found');
  assert.equal(check(moved(merge(A, cube([2 + 1e-3, 0, 0])), [5e5, 5e5, 5e5])).status, 'clear');
});

test('intersect: 面積ゼロの面は調べずに degenerate に数える（隣の面との交わりが定まらない。checkMesh が別に問題にする）', () => {
  const mesh = cube();
  mesh.v.push([1, 0, 0]); // 辺 0-1 の中点（8）
  mesh.f.push([0, 0, 1], [0, 8, 1], [4, 5, 5]); // 同じ頂点を 2 度使う面・一直線の面
  const r = check(mesh, undefined, '面積ゼロ');
  assert.equal(r.status, 'clear');
  assert.deepEqual([r.triangles, r.tested, r.degenerate], [15, 12, 3]);
  assert.equal(checkMesh(mesh).degenerate, 3, 'checkMesh と同じ数');
  // 面積ゼロの面を除いても、ほかの面の交差は見つかる
  const both = merge(cube(), cube([1, 1, 1]));
  both.f.push([0, 0, 1]);
  const s = check(both);
  assert.equal(s.status, 'found');
  assert.equal(s.degenerate, 1);
  // すべて面積ゼロ
  const flat = check({ v: [[0, 0, 0], [1, 1, 1], [2, 2, 2]], f: [[0, 1, 2], [2, 1, 0]] });
  assert.deepEqual([flat.status, flat.tested, flat.degenerate], ['clear', 0, 2]);
});

test('intersect: 不正な入力は例外を投げず invalid（理由つき）。clear・limited にならない', () => {
  const tri = [[0, 0, 0], [1, 0, 0], [0, 1, 0]];
  const cases = [
    [null, 'shape'], [undefined, 'shape'], [{}, 'shape'], [{ v: tri }, 'shape'], [{ v: 'x', f: [] }, 'shape'],
    [{ v: tri, f: [[0, 1]] }, 'face'], [{ v: tri, f: [null] }, 'face'], [{ v: tri, f: [[0, 1, 2, 0]] }, 'face'],
    [{ v: tri, f: [[0, 1, 3]] }, 'index'], [{ v: tri, f: [[0, 1, -1]] }, 'index'], [{ v: tri, f: [[0, 1, 1.5]] }, 'index'], [{ v: tri, f: [[0, 1, '2']] }, 'index'],
    [{ v: [[0, 0, 0], [1, NaN, 0], [0, 1, 0]], f: [[0, 1, 2]] }, 'coordinate'],
    [{ v: [[0, 0, 0], [1, Infinity, 0], [0, 1, 0]], f: [[0, 1, 2]] }, 'coordinate'],
    [{ v: [[0, 0, 0], [1, '0', 0], [0, 1, 0]], f: [[0, 1, 2]] }, 'coordinate'],
    [{ v: [[0, 0, 0], [1, 0], [0, 1, 0]], f: [[0, 1, 2]] }, 'vertex'],
    [{ v: [[0, 0, 0], null, [0, 1, 0]], f: [[0, 1, 2]] }, 'vertex'],
  ];
  for (const [mesh, code] of cases) {
    const r = selfIntersections(mesh);
    assert.equal(r.status, 'invalid', JSON.stringify(mesh));
    assert.equal(r.reason.code, code, JSON.stringify(mesh));
    assert.deepEqual([r.count, r.pairs.length, r.limited], [0, 0, false]);
  }
  // 使われていない頂点の NaN は形に関わらないので問わない
  assert.equal(selfIntersections({ v: [...tri, [NaN, 0, 0]], f: [[0, 1, 2]] }).status, 'clear');
  for (const options of [{ workLimit: -1 }, { workLimit: NaN }, { workLimit: 1.5 }, { maxPairs: -1 }, { maxPairs: '3' }]) {
    assert.equal(selfIntersections(cube(), options).reason.code, 'options', JSON.stringify(options));
  }
});

test('intersect: 上限 — 小さい workLimit では limited（clear にしない）。見つかったあとで打ち切れば found ＋ limited。maxPairs で並べる数を切る', () => {
  const blob = blobMesh(7);
  const full = clear(blob, 'blob');
  for (const workLimit of [0, 1, 100, 1000, Math.floor(full.work / 2), full.work - 1]) {
    const r = check(blob, { workLimit }, `workLimit ${workLimit}`);
    assert.equal(r.status, 'limited', `${workLimit}`);
    assert.equal(r.limited, true);
    assert.ok(r.scanned < r.tested, `${r.scanned} / ${r.tested}`);
    assert.equal(r.work, workLimit);
  }
  assert.equal(check(blob, { workLimit: full.work }).status, 'clear', '使った量ちょうどなら最後まで調べられる');
  // 交差する 2 枚だけでも、上限 0 なら limited（found にも clear にもならない）
  const pierce = { v: [[0, 0, 0], [4, 0, 0], [0, 4, 0], [1, 1, -1], [1, 1, 2], [2, 1, 2]], f: [[0, 1, 2], [3, 4, 5]] };
  assert.equal(check(pierce, { workLimit: 0 }).status, 'limited');
  assert.equal(check(pierce).status, 'found');
  // 貫通する立方体（面の番号が先）＋ 離れた blob。交差を見つけたあと blob の途中で打ち切る
  const mixed = merge(cube(), cube([1, 1, 1]), moved(blob, [50, 0, 0]));
  const whole = check(mixed, { maxPairs: Infinity });
  assert.equal(whole.status, 'found');
  assert.equal(whole.limited, false);
  const cut = check(mixed, { workLimit: Math.floor(whole.work / 2), maxPairs: Infinity }, '途中まで');
  assert.equal(cut.status, 'found');
  assert.equal(cut.limited, true);
  assert.ok(cut.count <= whole.count);
  assert.deepEqual(cut.pairs, whole.pairs.slice(0, cut.pairs.length), '見つかった組は最後まで調べた結果の先頭と同じ');
  // maxPairs
  const many = check(merge(cube(), cube([1, 1, 1])), { maxPairs: Infinity });
  assert.ok(many.count > 2);
  const one = check(merge(cube(), cube([1, 1, 1])), { maxPairs: 1 });
  assert.deepEqual([one.status, one.count, one.pairs, one.truncated], ['found', many.count, many.pairs.slice(0, 1), true]);
  const none = check(merge(cube(), cube([1, 1, 1])), { maxPairs: 0 });
  assert.deepEqual([none.status, none.count, none.pairs, none.truncated], ['found', many.count, [], true]);
  assert.equal(many.truncated, false);
});

test('intersect: 決定論的 — 同じ入力で同じ結果。面の並びを入れ替えても、見つかる面の組は同じ', () => {
  const mesh = merge(cube(), cube([1, 1, 1]), tetra(), moved(sphere(), [1, 1, 1]));
  const a = selfIntersections(mesh, { maxPairs: Infinity });
  const b = selfIntersections(structuredClone(mesh), { maxPairs: Infinity });
  assert.deepEqual(a, b);
  assert.equal(a.status, 'found');
  assert.deepEqual(selfIntersections(blobMesh(5)), selfIntersections(blobMesh(5)));
  // 並びを入れ替える（決定論的な置換）: 新しい番号 → 元の番号へ戻して比べる
  let seed = 99;
  const order = mesh.f.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const j = seed % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const shuffled = { v: mesh.v, f: order.map((i) => mesh.f[i]) };
  const c = selfIntersections(shuffled, { maxPairs: Infinity });
  const key = (pairs) => pairs.map(([i, j]) => (i < j ? `${i},${j}` : `${j},${i}`)).sort();
  assert.deepEqual(key(c.pairs.map(([i, j]) => [order[i], order[j]])), key(a.pairs));
  assert.equal(c.count, a.count);
});

test('intersect: 大きさの上限 — length だけ大きい疎な配列は、配列を確保する前に invalid（size）。上限は読み取りの上限にそろえる', () => {
  assert.equal(SELF_INTERSECT_MAX_TRIANGLES, MESH_LIMITS.maxTriangles);
  assert.equal(SELF_INTERSECT_MAX_VERTICES, 3 * MESH_LIMITS.maxTriangles);
  const tri = [[0, 0, 0], [1, 0, 0], [0, 1, 0]];
  for (const length of [SELF_INTERSECT_MAX_VERTICES + 1, 2 ** 30, 2 ** 32 - 1]) {
    const v = [...tri];
    v.length = length;
    const r = selfIntersections({ v, f: [[0, 1, 2], [0, 1, 2]] });
    assert.deepEqual([r.status, r.reason.code, r.count, r.limited], ['invalid', 'size', 0, false], `v.length ${length}`);
  }
  for (const length of [SELF_INTERSECT_MAX_TRIANGLES + 1, 2 ** 32 - 1]) {
    const f = [[0, 1, 2]];
    f.length = length;
    const r = selfIntersections({ v: tri, f });
    assert.deepEqual([r.status, r.reason.code, r.triangles], ['invalid', 'size', length], `f.length ${length}`);
  }
  // 上限ちょうどの頂点数（使われていない頂点を含む）は調べる
  const v = [...tri];
  v.length = SELF_INTERSECT_MAX_VERTICES;
  assert.equal(selfIntersections({ v, f: [[0, 1, 2], [0, 1, 2]] }).status, 'found');
});

test('intersect: 大きさの上限ちょうど（面 40 万・頂点 120 万）は受理されて実際に検査される。1 つ超えると invalid（size）', () => {
  // 貫通する 2 枚の三角形（最後の面が最後の頂点を使う）。残りは面積ゼロの面（調べずに数えるだけなので軽い）で上限まで埋める
  const base = [[0, 0, 0], [4, 0, 0], [0, 4, 0], [1, 1, -1], [1, 1, 2], [2, 1, 2]];
  const sized = (faces, vertices) => {
    const v = base.slice(0, 5);
    v.length = vertices - 1; // 使われない頂点は疎（読まれない）。最後の 1 つだけ使う
    v.push(base[5]);
    const f = new Array(faces).fill([0, 0, 0]);
    f[7] = [0, 1, 2];
    f[faces - 1] = [3, 4, vertices - 1];
    return { v, f };
  };
  const at = selfIntersections(sized(SELF_INTERSECT_MAX_TRIANGLES, SELF_INTERSECT_MAX_VERTICES));
  assert.equal(at.status, 'found', `上限ちょうどは検査される: ${JSON.stringify(at.reason ?? at.status)}`);
  assert.deepEqual(at.pairs, [[7, SELF_INTERSECT_MAX_TRIANGLES - 1]], '先頭近くの面と最後の面（最後の頂点を使う）の組を見つける');
  assert.deepEqual([at.triangles, at.tested, at.degenerate, at.limited], [SELF_INTERSECT_MAX_TRIANGLES, 2, SELF_INTERSECT_MAX_TRIANGLES - 2, false]);
  // どちらか 1 つでも超えれば、配列を読む前に invalid（size）
  for (const [label, mesh] of [
    ['面 +1', sized(SELF_INTERSECT_MAX_TRIANGLES + 1, SELF_INTERSECT_MAX_VERTICES)],
    ['頂点 +1', sized(SELF_INTERSECT_MAX_TRIANGLES, SELF_INTERSECT_MAX_VERTICES + 1)],
  ]) {
    const over = selfIntersections(mesh);
    assert.deepEqual([over.status, over.reason.code, over.count, over.limited], ['invalid', 'size', 0, false], label);
  }
});

test('intersect: 計算量の上限ちょうど — 重みの和（節 1・候補 CANDIDATE・判定 TEST・交差 FOUND）が上限に等しければ最後まで調べ、1 つ足りなければ打ち切る', () => {
  // 外接直方体が重ならない 2 枚: 節 1 ＋ 候補 1 組。判定（trianglesConflict）には進まない
  const apart = { v: [[0, 0, 0], [4, 0, 0], [0, 4, 0], [1, 1, 5], [1, 1, 7], [2, 1, 7]], f: [[0, 1, 2], [3, 4, 5]] };
  const apartWork = 1 + SELF_CANDIDATE_WEIGHT;
  assert.equal(check(apart).work, apartWork, '数え方（式）');
  assert.equal(check(apart, { workLimit: apartWork }).status, 'clear');
  const shortApart = check(apart, { workLimit: apartWork - 1 });
  assert.deepEqual([shortApart.status, shortApart.limited, shortApart.count, shortApart.work], ['limited', true, 0, apartWork - 1]);
  // 貫通する 2 枚: 節 1 ＋ 候補 ＋ 判定 ＋ 交差。交差を見つけるには、判定まで（節＋候補＋判定）が上限に収まっている必要がある
  const pierce = { v: [[0, 0, 0], [4, 0, 0], [0, 4, 0], [1, 1, -1], [1, 1, 2], [2, 1, 2]], f: [[0, 1, 2], [3, 4, 5]] };
  const toTest = 1 + SELF_CANDIDATE_WEIGHT + SELF_TEST_WEIGHT;
  const whole = check(pierce);
  assert.deepEqual([whole.status, whole.count, whole.work], ['found', 1, toTest + SELF_FOUND_WEIGHT]);
  const exact = check(pierce, { workLimit: toTest });
  assert.deepEqual([exact.status, exact.limited, exact.count], ['found', false, 1], '判定まで進めればよい（交差の重みは打ち切らない）');
  const short = check(pierce, { workLimit: toTest - 1 });
  assert.deepEqual([short.status, short.limited, short.count], ['limited', true, 0], '判定の 1 つ手前で打ち切れば、交差があっても limited（clear でも found でもない）');
  // いろいろな形で、使った量ちょうどは clear、1 つ少なければ limited（最後に足す重みが節でも候補でも判定でも同じ）
  for (const [label, mesh] of [['立方体', cube()], ['離れた 2 つの立方体', merge(cube(), moved(cube(), [10, 0, 0]))], ['四面体', tetra()], ['球', sphere()], ['blob 3', blobMesh(3)]]) {
    const used = clear(mesh, label).work;
    assert.equal(check(mesh, { workLimit: used }, `${label} ちょうど`).status, 'clear', label);
    const less = check(mesh, { workLimit: used - 1 }, `${label} -1`);
    assert.deepEqual([less.status, less.limited, less.work], ['limited', true, used - 1], label);
    assert.equal(check(mesh, { workLimit: used + 1 }).status, 'clear', `${label} +1`);
  }
  // 種を固定した、バラバラの三角形（節で終わる走査・候補で終わる走査の両方が現れる）。clear になったものすべてで、ちょうど / 1 つ少ない
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let boundaries = 0;
  for (let n = 2; n <= 14; n++) {
    for (let spread = 6; spread < 42; spread += 3) {
      const soup = { v: [], f: [] };
      for (let i = 0; i < n; i++) {
        const o = [rnd() * spread, rnd() * spread, rnd() * spread];
        soup.f.push([soup.v.length, soup.v.length + 1, soup.v.length + 2]);
        for (let j = 0; j < 3; j++) soup.v.push(o.map((x) => x + rnd() * 2));
      }
      const whole = check(soup);
      if (whole.status !== 'clear') continue;
      boundaries += 1;
      const label = `soup n=${n} spread=${spread} work=${whole.work}`;
      assert.equal(check(soup, { workLimit: whole.work }, label).status, 'clear', label);
      assert.equal(check(soup, { workLimit: whole.work - 1 }, label).status, 'limited', label);
    }
  }
  assert.ok(boundaries > 100, `境界を確かめた形の数 ${boundaries}`);
  // 交差のある形（貫通する立方体）も、ちょうどなら最後まで調べて limited:false
  const pair = merge(cube(), cube([1, 1, 1]));
  const all = check(pair, { maxPairs: Infinity });
  assert.deepEqual([all.status, all.limited], ['found', false]);
  const same = check(pair, { workLimit: all.work, maxPairs: Infinity });
  assert.deepEqual([same.status, same.limited, same.count, same.pairs], ['found', false, all.count, all.pairs]);
  assert.equal(check(pair, { workLimit: all.work - 1, maxPairs: Infinity }).status, 'found');
});

test('intersect: 入力は 1 度だけ読む — 後から値が変わる getter でも確かめた値で調べる。例外を投げる getter・Proxy は invalid（read）', () => {
  const far = [[5, 5, 5], [6, 5, 5], [5, 6, 5]];
  const plain = selfIntersections({ v: [[0, 0, 0], [1, 0, 0], [0, 1, 0], ...far], f: [[0, 1, 2], [3, 4, 5]] });
  assert.equal(plain.status, 'clear');
  // 座標: 1 度目は 1、2 度目から NaN
  let reads = 0;
  const p = [1, 0, 0];
  Object.defineProperty(p, 0, { get: () => (++reads > 1 ? NaN : 1) });
  assert.deepEqual(selfIntersections({ v: [[0, 0, 0], p, [0, 1, 0], ...far], f: [[0, 1, 2], [3, 4, 5]] }), plain, '座標');
  assert.equal(reads, 1, '座標は 1 度だけ読む');
  // 面の番号: 1 度目は 5、2 度目から範囲外
  let faceReads = 0;
  const face = [3, 4, 5];
  Object.defineProperty(face, 2, { get: () => (++faceReads > 1 ? 1e9 : 5) });
  assert.deepEqual(selfIntersections({ v: [[0, 0, 0], [1, 0, 0], [0, 1, 0], ...far], f: [[0, 1, 2], face] }), plain, '面の番号');
  assert.equal(faceReads, 1, '面の番号は 1 度だけ読む');
  // 反復子は使わない（例外を投げる反復子でも、番号で読んだ値で調べる）
  const iterating = [3, 4, 5];
  iterating[Symbol.iterator] = function* () { throw new Error('iterator'); };
  assert.deepEqual(selfIntersections({ v: [[0, 0, 0], [1, 0, 0], [0, 1, 0], ...far], f: [[0, 1, 2], iterating] }), plain, '反復子');
  // 例外を投げる getter・Proxy・options
  const tri = [[0, 0, 0], [1, 0, 0], [0, 1, 0]];
  const boom = () => { throw new Error('boom'); };
  const throwingFace = [0, 1, 2];
  Object.defineProperty(throwingFace, 0, { get: boom });
  const throwingPoint = [0, 0, 0];
  Object.defineProperty(throwingPoint, 1, { get: boom });
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  const cases = [
    ['面の番号', { v: tri, f: [throwingFace] }, undefined],
    ['座標', { v: [throwingPoint, tri[1], tri[2]], f: [[0, 1, 2]] }, undefined],
    ['mesh.v', { get v() { return boom(); }, f: [] }, undefined],
    ['mesh.f の length', { v: tri, f: new Proxy([[0, 1, 2]], { get: (t, k) => (k === 'length' ? boom() : t[k]) }) }, undefined],
    ['取り消した Proxy', { v: revoked.proxy, f: [] }, undefined],
    ['options', tri, { get workLimit() { return boom(); } }],
  ];
  for (const [label, mesh, options] of cases) {
    let r;
    assert.doesNotThrow(() => { r = selfIntersections(mesh, options); }, label);
    assert.deepEqual([r.status, r.reason.code, r.count, r.limited], ['invalid', 'read', 0, false], label);
  }
  assert.equal(selfIntersections({ v: tri, f: [[0, 1, 2]] }, null).reason.code, 'options');
});

test('intersect: 総当たりとの一致 — 種を固定した乱数のメッシュで、全組に trianglesConflict を当てた結果と pairs が同じ', () => {
  let seed = 2024;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const point = (s) => [rnd() * s, rnd() * s, rnd() * s];
  const gens = {
    // 乱数の三角形（頂点を共有しない）
    random: (n) => {
      const v = [];
      const f = [];
      for (let i = 0; i < n; i++) {
        const c = point(10);
        const s = rnd() * 3;
        for (let k = 0; k < 3; k++) v.push(c.map((x) => x + (rnd() - 0.5) * s));
        f.push([3 * i, 3 * i + 1, 3 * i + 2]);
      }
      return { v, f };
    },
    // 少ない頂点を共有する面（共有 1・2・3 の組と、同じ頂点を 2 度使う面積ゼロの面を含む）
    shared: (n) => {
      const v = Array.from({ length: n }, () => point(5));
      const f = Array.from({ length: 2 * n }, () => [0, 1, 2].map(() => Math.floor(rnd() * n)));
      return { v, f };
    },
    // ほぼ同じ平面（z の差が形の大きさの 1e-7 倍程度）
    coplanar: (n) => {
      const v = [];
      const f = [];
      for (let i = 0; i < n; i++) {
        for (let k = 0; k < 3; k++) v.push([rnd() * 10, rnd() * 10, (rnd() - 0.5) * 1e-6]);
        f.push([3 * i, 3 * i + 1, 3 * i + 2]);
      }
      return { v, f };
    },
  };
  function brute({ v, f }) {
    const used = [...new Set(f.flat())];
    const min = [0, 1, 2].map((k) => Math.min(...used.map((i) => v[i][k])));
    const max = [0, 1, 2].map((k) => Math.max(...used.map((i) => v[i][k])));
    const mid = min.map((x, k) => (x + max[k]) / 2);
    const extent = Math.max(...max.map((x, k) => x - min[k]));
    const X = new Float64Array(3 * v.length);
    for (const i of used) for (let k = 0; k < 3; k++) X[3 * i + k] = v[i][k] - mid[k];
    const ok = f.map(([a, b, c]) => {
      if (a === b || b === c || c === a) return false;
      const u = [0, 1, 2].map((k) => v[b][k] - v[a][k]);
      const w = [0, 1, 2].map((k) => v[c][k] - v[a][k]);
      return Math.hypot(u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]) >= DEGENERATE_CROSS;
    });
    const out = [];
    for (let i = 0; i < f.length; i++) {
      for (let j = i + 1; j < f.length; j++) {
        if (ok[i] && ok[j] && trianglesConflict(X, ...f[i], ...f[j], CONTACT_TOLERANCE * extent, FLAT_OVERLAP_TOLERANCE * extent)) out.push([i, j]);
      }
    }
    return { pairs: out, degenerate: ok.filter((x) => !x).length };
  }
  let found = 0;
  let degenerate = 0;
  for (const [name, gen] of Object.entries(gens)) {
    for (let t = 0; t < 12; t++) {
      const mesh = gen(5 + Math.floor(rnd() * 40));
      const r = check(mesh, { maxPairs: Infinity }, `${name} ${t}`);
      const b = brute(mesh);
      assert.deepEqual(r.pairs, b.pairs, `${name} ${t}`);
      assert.equal(r.count, b.pairs.length);
      assert.equal(r.degenerate, b.degenerate);
      assert.equal(r.limited, false);
      found += b.pairs.length;
      degenerate += b.degenerate;
    }
  }
  // 試験が空回りしていないこと（交差する組も、面積ゼロの面も含む）
  assert.ok(found > 100, `found ${found}`);
  assert.ok(degenerate > 0, `degenerate ${degenerate}`);
});
