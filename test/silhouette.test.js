// 形の輪郭（shared/mesh/silhouette.js）。合成したメッシュだけを使う（画像・通信・DOM なし）。
// 面積の検査（塗った画素の数と解析的な面積の比較）はこの試験の中だけのもので、製品の公開 API には置かない。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as silhouetteModule from '../shared/mesh/silhouette.js';
import { checkMesh } from '../shared/mesh/check.js';
import { buildMesh, defaultSpec } from '../shared/spec.js';

const {
  meshSilhouette, maskOutline, comparisonFrame,
  SILHOUETTE_VIEWS, SILHOUETTE_LIMITS, COMPARISON_DISCLAIMER, COMPARISON_NOTES, COMPARISON_IMAGE_MAX,
} = silhouetteModule;

const VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'];
const MIRROR = { front: 'back', back: 'front', left: 'right', right: 'left', top: 'bottom', bottom: 'top' };

// ---- 合成メッシュ ----

/** 符号つき体積が負なら、すべての面を裏返す（写像の左右の入れ替わりを直す）。 */
function outward(mesh) {
  let vol = 0;
  for (const [a, b, c] of mesh.f) {
    const [A, B, C] = [mesh.v[a], mesh.v[b], mesh.v[c]];
    vol += A[0] * (B[1] * C[2] - B[2] * C[1]) - A[1] * (B[0] * C[2] - B[2] * C[0]) + A[2] * (B[0] * C[1] - B[1] * C[0]);
  }
  return vol < 0 ? { v: mesh.v, f: mesh.f.map(([a, b, c]) => [a, c, b]) } : mesh;
}
const quad = (f, a, b, c, d) => { f.push([a, b, c], [a, c, d]); };

/** 平面の多角形（反時計回り、cap は三角形の番号）を高さ h だけ押し出す。map(p, q, s) が 3 次元の座標。 */
function prism(poly, cap, h, map) {
  const n = poly.length;
  const v = [...poly.map(([p, q]) => map(p, q, 0)), ...poly.map(([p, q]) => map(p, q, h))];
  const f = [];
  for (const [a, b, c] of cap) { f.push([n + a, n + b, n + c]); f.push([a, c, b]); }
  for (let i = 0; i < n; i++) quad(f, i, (i + 1) % n, n + (i + 1) % n, n + i);
  return outward({ v, f });
}

/** 穴のある板: 外の輪と内の輪（どちらも反時計回り、同じ頂点の数）の間を高さ h だけ押し出す。 */
function ringPrism(outer, inner, h, map) {
  const n = outer.length;
  const v = [];
  const O = (i, s) => (s ? n : 0) + (i % n);
  const I = (i, s) => 2 * n + (s ? n : 0) + (i % n);
  for (const s of [0, h]) for (const [p, q] of outer) v.push(map(p, q, s));
  for (const s of [0, h]) for (const [p, q] of inner) v.push(map(p, q, s));
  const f = [];
  for (let i = 0; i < n; i++) {
    quad(f, O(i, 1), O(i + 1, 1), I(i + 1, 1), I(i, 1)); // 上
    quad(f, O(i, 0), I(i, 0), I(i + 1, 0), O(i + 1, 0)); // 下
    quad(f, O(i, 0), O(i + 1, 0), O(i + 1, 1), O(i, 1)); // 外の壁
    quad(f, I(i + 1, 0), I(i, 0), I(i, 1), I(i + 1, 1)); // 内の壁
  }
  return outward({ v, f });
}

const XY = (p, q, s) => [p, q, s];
const XZ = (p, q, s) => [p, s, q];
const YZ = (p, q, s) => [s, p, q];

const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const box = (x0, y0, z0, x1, y1, z1) => prism(rect(x0, y0, x1, y1), [[0, 1, 2], [0, 2, 3]], z1 - z0, (p, q, s) => [p, q, z0 + s]);
// L 字（反時計回り）: 縦の棒 [0,10]×[0,30] と、右へ伸びる足 [0,30]×[0,10]。P0 からの扇で分割できる。
const L_POLY = [[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]];
const L_CAP = [[0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 5]];
const L_AREA = 30 * 10 + 10 * 20;
const L_PERIMETER = 30 + 10 + 20 + 20 + 10 + 30;
const lShape = (map) => prism(L_POLY, L_CAP, 8, map);
const merge = (...meshes) => {
  const v = [];
  const f = [];
  for (const m of meshes) {
    const base = v.length;
    v.push(...m.v);
    f.push(...m.f.map((t) => t.map((i) => i + base)));
  }
  return { v, f };
};
const circle = (r, n) => Array.from({ length: n }, (_, i) => [r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n)]);

const filled = (mask) => mask.reduce((sum, x) => sum + x, 0);
const at = (s, col, row) => s.mask[row * s.width + col];
const mirrored = (s) => {
  const out = new Uint8Array(s.mask.length);
  for (let r = 0; r < s.height; r++) for (let c = 0; c < s.width; c++) out[r * s.width + c] = s.mask[r * s.width + (s.width - 1 - c)];
  return out;
};
/** 試験の中だけの面積の検査: 塗った画素の数が、解析的な面積 ±（周長 1 画素ぶん + 角 4 画素）に入る。 */
function assertArea(s, area, perimeter, label) {
  const expected = area / s.pixelSize ** 2;
  const band = perimeter / s.pixelSize + 4;
  const got = filled(s.mask);
  assert.ok(Math.abs(got - expected) <= band, `${label}: 塗った画素 ${got}、面積から ${expected.toFixed(1)}、許容 ±${band.toFixed(1)}`);
}

test('合成メッシュは閉じた多様体（試験の前提）', () => {
  for (const [name, mesh] of Object.entries({
    box: box(0, 0, 0, 20, 20, 20),
    lXZ: lShape(XZ), lXY: lShape(XY), lYZ: lShape(YZ),
    frame: ringPrism(rect(0, 0, 40, 40), rect(10, 10, 30, 30), 4, XY),
    ring: ringPrism(circle(20, 64), circle(10, 64), 5, XY),
  })) {
    const check = checkMesh(mesh);
    assert.equal(check.watertight, true, `${name} が閉じていない`);
  }
});

test('立方体: 6 方向とも正方形を全部塗る', () => {
  const cube = box(-10, -10, -10, 10, 10, 10);
  for (const view of VIEWS) {
    const s = meshSilhouette(cube, { view, resolution: 64 });
    assert.equal(s.status, 'ok', view);
    assert.equal(s.view, view);
    assert.equal(s.width, 64);
    assert.equal(s.height, 64);
    assert.equal(s.pixelSize, 20 / 64);
    assert.equal(filled(s.mask), 64 * 64, view);
    assert.deepEqual(s.reasons, []);
  }
  // 直方体の外接枠と寸法（向きの表どおりの軸）
  const slab = box(0, 0, 0, 40, 20, 10);
  const dims = { front: [40, 10], back: [40, 10], left: [20, 10], right: [20, 10], top: [40, 20], bottom: [40, 20] };
  for (const view of VIEWS) {
    const s = meshSilhouette(slab, { view, resolution: 128 });
    assert.equal(s.extent.u[1] - s.extent.u[0], dims[view][0], view);
    assert.equal(s.extent.v[1] - s.extent.v[0], dims[view][1], view);
    assert.equal(s.width, 128 * dims[view][0] / Math.max(...dims[view]));
    assert.equal(s.height, 128 * dims[view][1] / Math.max(...dims[view]));
    assert.equal(filled(s.mask), s.width * s.height, view);
  }
});

test('向きの表: 画面の右・上の軸と、座標の符号', () => {
  assert.deepEqual(Object.keys(SILHOUETTE_VIEWS), VIEWS);
  const slab = box(1, 2, 3, 5, 7, 11);
  const expect = {
    front: { u: [1, 5], v: [3, 11] }, back: { u: [-5, -1], v: [3, 11] },
    left: { u: [-7, -2], v: [3, 11] }, right: { u: [2, 7], v: [3, 11] },
    top: { u: [1, 5], v: [2, 7] }, bottom: { u: [-5, -1], v: [2, 7] },
  };
  for (const view of VIEWS) {
    const s = meshSilhouette(slab, { view });
    assert.deepEqual({ u: [...s.extent.u], v: [...s.extent.v] }, expect[view], view);
  }
});

test('L 字（凹形）: 面積の範囲、凹みの角は塗らない、front/back・left/right・top/bottom で左右が反転する', () => {
  const cases = { front: lShape(XZ), back: lShape(XZ), right: lShape(YZ), left: lShape(YZ), top: lShape(XY), bottom: lShape(XY) };
  const results = {};
  for (const view of VIEWS) {
    const s = meshSilhouette(cases[view], { view, resolution: 128 });
    assert.equal(s.status, 'ok', view);
    assert.equal(s.width, 128);
    assert.equal(s.height, 128);
    assertArea(s, L_AREA, L_PERIMETER, `L ${view}`);
    results[view] = s;
  }
  // front: 足は右（+X）、棒は左。右上（凹みの外）は 0、左上と右下は 1
  const f = results.front;
  assert.equal(at(f, 127, 0), 0);
  assert.equal(at(f, 0, 0), 1);
  assert.equal(at(f, 127, 127), 1);
  assert.equal(at(f, 64, 64), 0); // 凹みの中
  // back は front の左右反転（上下はそのまま）
  assert.deepEqual(results.back.mask, mirrored(f));
  assert.notDeepEqual(results.back.mask, f.mask);
  assert.equal(at(results.back, 0, 0), 0);
  assert.equal(at(results.back, 127, 0), 1);
  // right は +Y が右（YZ の L の足が右）。left はその反転
  assert.equal(at(results.right, 127, 0), 0);
  assert.equal(at(results.right, 127, 127), 1);
  assert.deepEqual(results.left.mask, mirrored(results.right));
  // top は +X が右・+Y が上（足は右、棒は上へ）。bottom は左右反転
  assert.equal(at(results.top, 127, 0), 0);
  assert.equal(at(results.top, 0, 0), 1);
  assert.deepEqual(results.bottom.mask, mirrored(results.top));
  // 同じメッシュで、反対の向き同士は互いの左右反転
  for (const view of VIEWS) {
    const a = meshSilhouette(cases[view], { view });
    const b = meshSilhouette(cases[view], { view: MIRROR[view] });
    assert.deepEqual(b.mask, mirrored(a), view);
  }
});

test('穴のある板: 輪の内側は 0、面積は外 − 内', () => {
  const frame = ringPrism(rect(0, 0, 40, 40), rect(10, 10, 30, 30), 4, XY);
  for (const view of ['top', 'bottom']) {
    const s = meshSilhouette(frame, { view, resolution: 128 });
    assert.equal(s.status, 'ok');
    assert.equal(filled(s.mask), 128 * 128 - 64 * 64, view); // 穴は正確に 64 × 64 画素（格子に乗る）
    for (let r = 33; r < 95; r++) for (let c = 33; c < 95; c++) assert.equal(at(s, c, r), 0);
    assert.equal(at(s, 0, 0), 1);
  }
  // 横からは穴が見えない（内側の空洞を表さない）
  for (const view of ['front', 'back', 'left', 'right']) {
    const s = meshSilhouette(frame, { view, resolution: 128 });
    assert.equal(filled(s.mask), s.width * s.height, view);
  }
  // 円い輪（64 角形）: 面積は多角形の解析値 ± 境界 1 画素ぶん。中心は 0
  const n = 64;
  const ring = ringPrism(circle(20, n), circle(10, n), 5, XY);
  const polyArea = (r) => (n / 2) * r * r * Math.sin((2 * Math.PI) / n);
  const polyPerimeter = (r) => 2 * n * r * Math.sin(Math.PI / n);
  for (const resolution of [32, 128, 512]) {
    for (const view of ['top', 'bottom']) {
      const s = meshSilhouette(ring, { view, resolution });
      assert.equal(s.status, 'ok');
      assertArea(s, polyArea(20) - polyArea(10), polyPerimeter(20) + polyPerimeter(10), `ring ${view} ${resolution}`);
      assert.equal(at(s, resolution / 2, resolution / 2), 0);
    }
  }
});

test('離れた 2 つの殻: 間の列は 0、面積は 2 つの和', () => {
  const two = merge(box(0, 0, 0, 10, 10, 10), box(20, 0, 0, 30, 10, 10));
  const s = meshSilhouette(two, { view: 'front', resolution: 128 });
  assert.equal(s.status, 'ok');
  assertArea(s, 200, 80, 'two front');
  for (let r = 0; r < s.height; r++) for (let c = 44; c < 84; c++) assert.equal(at(s, c, r), 0);
  // 真横からは重なって 1 つに見える
  const side = meshSilhouette(two, { view: 'right', resolution: 128 });
  assert.equal(filled(side.mask), side.width * side.height);
  // 6 方向とも ok
  for (const view of VIEWS) assert.equal(meshSilhouette(two, { view }).status, 'ok', view);
});

test('回転不変ではない: 向きを変える・形を回すと輪郭が変わる', () => {
  const l = lShape(XZ);
  const front = meshSilhouette(l, { view: 'front' });
  const right = meshSilhouette(l, { view: 'right' });
  assert.notDeepEqual([front.width, front.height, ...front.mask], [right.width, right.height, ...right.mask]);
  // Z のまわりに 90° 回した形（(x, y, z) → (−y, x, z)）の正面は、元の正面と違う
  const turned = { v: l.v.map(([x, y, z]) => [-y, x, z]), f: l.f };
  const t = meshSilhouette(turned, { view: 'front' });
  assert.notDeepEqual([t.width, t.height, ...t.mask], [front.width, front.height, ...front.mask]);
  // 回すと元の正面（-Y 向きの面）は +X を向く。回した形の right は元の front と同じ、left はその左右反転（軸の表のとおり）
  assert.deepEqual(meshSilhouette(turned, { view: 'right' }).mask, front.mask);
  assert.deepEqual(meshSilhouette(turned, { view: 'left' }).mask, mirrored(front));
});

test('平行移動・頂点の番号の入れ替え・面の並べ替え・面の頂点の順で同じマスク', () => {
  const ring = ringPrism(circle(20, 48), circle(9, 48), 5, XY);
  const l = lShape(XZ);
  for (const [name, mesh] of [['ring', ring], ['L', l]]) {
    for (const view of VIEWS) {
      const base = meshSilhouette(mesh, { view, resolution: 96 });
      // 平行移動（整数の量。浮動小数の計算が丸めなしで済む範囲）
      for (const [dx, dy, dz] of [[1000, -37, 5], [-512, 256, -1024]]) {
        const moved = meshSilhouette({ v: mesh.v.map(([x, y, z]) => [x + dx, y + dy, z + dz]), f: mesh.f }, { view, resolution: 96 });
        assert.deepEqual(moved.mask, base.mask, `${name} ${view} 平行移動`);
        assert.equal(moved.pixelSize, base.pixelSize);
      }
      // 頂点の番号を逆順に付け直す
      const V = mesh.v.length;
      const renumbered = { v: [...mesh.v].reverse(), f: mesh.f.map((t) => t.map((i) => V - 1 - i)) };
      assert.deepEqual(meshSilhouette(renumbered, { view, resolution: 96 }).mask, base.mask, `${name} ${view} 番号`);
      // 面の並べ替え（決まった並べ替え）と、各面の頂点の順の回転・反転
      const shuffled = mesh.f.map((t, i) => [t, (i * 7919) % 104729]).sort((a, b) => a[1] - b[1]).map(([t], i) => (i % 2 ? [t[1], t[2], t[0]] : [t[0], t[2], t[1]]));
      assert.deepEqual(meshSilhouette({ v: mesh.v, f: shuffled }, { view, resolution: 96 }).mask, base.mask, `${name} ${view} 面`);
    }
  }
});

test('薄い板を真横から: 外接枠が 1 画素未満でも高さ 1 画素の行で塗る。0 幅（投影の面積 0）は invalid の flat', () => {
  const plate = box(0, 0, 0, 100, 100, 0.2);
  for (const view of ['front', 'back', 'left', 'right']) {
    const s = meshSilhouette(plate, { view, resolution: 128 });
    assert.equal(s.status, 'ok', view);
    assert.equal(s.width, 128);
    assert.equal(s.height, 1);
    assert.equal(filled(s.mask), 128, view);
  }
  // 板を立てても同じ（幅が 1 画素）
  const wall = box(0, 0, 0, 0.1, 50, 30);
  const w = meshSilhouette(wall, { view: 'front', resolution: 64 });
  assert.equal(w.status, 'ok');
  assert.equal(w.width, 1);
  assert.equal(w.height, 64);
  assert.equal(filled(w.mask), 64);
  // 厚みのない 1 枚の板（開いたメッシュ）を真横から: 外接枠の高さが 0 → flat
  const sheet = { v: [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]], f: [[0, 1, 2], [0, 2, 3]] };
  for (const view of ['front', 'back', 'left', 'right']) {
    const s = meshSilhouette(sheet, { view });
    assert.equal(s.status, 'invalid');
    assert.equal(s.reasons[0].code, 'flat');
    assert.equal(s.mask, null);
  }
  assert.equal(meshSilhouette(sheet, { view: 'top' }).status, 'ok'); // 真上からは面積がある
  // 底も蓋もない筒を真上から: 外接枠に幅はあるが、すべての面が視線に平行 → flat
  const tube = { v: [], f: [] };
  const n = 16;
  for (let i = 0; i < n; i++) { const [x, y] = circle(10, n)[i]; tube.v.push([x, y, 0], [x, y, 10]); }
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; quad(tube.f, 2 * i, 2 * j, 2 * j + 1, 2 * i + 1); }
  const top = meshSilhouette(tube, { view: 'top' });
  assert.equal(top.status, 'invalid');
  assert.equal(top.reasons[0].code, 'flat');
  assert.equal(meshSilhouette(tube, { view: 'front' }).status, 'ok');
});

test('1 画素より細い面: どの画素の中心も覆わなくても、重心の画素を 1 つ塗る（消えない）', () => {
  // 大きな箱と、離れた所にある細い三角柱（幅 0.01）。正面から見て細い柱が 0 にならない
  const thin = prism([[0, 0], [0.01, 0], [0.005, 0.01]], [[0, 1, 2]], 30, (p, q, s) => [100 + p, 50 + q, s]);
  const mesh = merge(box(0, 0, 0, 30, 30, 30), thin);
  const s = meshSilhouette(mesh, { view: 'front', resolution: 128 });
  assert.equal(s.status, 'ok');
  let right = 0;
  for (let r = 0; r < s.height; r++) right += at(s, s.width - 1, r);
  assert.ok(right > 0);
});

test('invalid: 入力の系統（部分的な輪郭を返さない）', () => {
  const cube = box(0, 0, 0, 10, 10, 10);
  const code = (mesh, options) => {
    const s = meshSilhouette(mesh, options);
    assert.equal(s.status, 'invalid');
    assert.equal(s.mask, null);
    assert.equal(s.extent, null);
    assert.equal(s.pixelSize, null);
    assert.equal(s.width, 0);
    assert.equal(s.height, 0);
    return s.reasons[0].code;
  };
  // options
  assert.equal(code(cube, undefined), 'options');
  assert.equal(code(cube, null), 'options');
  assert.equal(code(cube, 'front'), 'options');
  for (const view of [undefined, 'Front', 'iso', 1, null, 'toString', '__proto__']) assert.equal(code(cube, { view }), 'view');
  for (const resolution of [7, 513, 0, -128, 128.5, '128', NaN, Infinity, null]) assert.equal(code(cube, { view: 'top', resolution }), 'resolution', String(resolution));
  for (const workLimit of [-1, 1.5, SILHOUETTE_LIMITS.work + 1, '10', NaN, Infinity]) assert.equal(code(cube, { view: 'top', workLimit }), 'options');
  // 形
  for (const mesh of [null, undefined, 1, 'mesh', {}, { v: [] }, { f: [] }, { v: {}, f: [] }]) assert.equal(code(mesh, { view: 'top' }), 'shape');
  assert.equal(code({ v: [], f: [] }, { view: 'top' }), 'empty');
  assert.equal(code({ v: cube.v, f: [] }, { view: 'top' }), 'empty');
  assert.equal(code({ v: [], f: new Array(SILHOUETTE_LIMITS.maxTriangles + 1) }, { view: 'top' }), 'size'); // 確保の前に断る
  assert.equal(code({ v: new Array(SILHOUETTE_LIMITS.maxVertices + 1), f: [[0, 1, 2]] }, { view: 'top' }), 'size');
  // 面
  const withFace = (t) => ({ v: cube.v, f: [...cube.f.slice(0, 5), t, ...cube.f.slice(5)] });
  for (const t of [null, [0, 1], [0, 1, 2, 3], 'abc']) assert.equal(code(withFace(t), { view: 'top' }), 'face');
  for (const t of [[0, 1, 8], [0, 1, -1], [0, 1, 1.5], [0, 1, '2'], [0, 1, NaN]]) {
    const s = meshSilhouette(withFace(t), { view: 'top' });
    assert.deepEqual(s.reasons, [{ code: 'index', face: 5 }], String(t));
  }
  // 頂点・座標（使われていない頂点でも、数でない座標は断る）
  for (const bad of [[0, 0, NaN], [0, Infinity, 0], [-Infinity, 0, 0], [0, '1', 0], [0, null, 0]]) {
    const s = meshSilhouette({ v: [...cube.v, bad], f: cube.f }, { view: 'top' });
    assert.deepEqual(s.reasons, [{ code: 'coordinate', vertex: 8 }]);
  }
  for (const bad of [[0, 0], [0, 0, 0, 0], null, 'xyz']) assert.equal(code({ v: [...cube.v.slice(0, 3), bad, ...cube.v.slice(4)], f: cube.f }, { view: 'top' }), 'vertex');
  // 縮退した三角形（同じ頂点を 2 度・一直線上の 3 点・同じ座標の 2 頂点）
  assert.deepEqual(meshSilhouette(withFace([0, 1, 1]), { view: 'top' }).reasons, [{ code: 'degenerate', face: 5 }]);
  const collinear = { v: [...cube.v, [0, 0, 0], [5, 5, 5], [10, 10, 10]], f: [...cube.f, [8, 9, 10]] };
  assert.deepEqual(meshSilhouette(collinear, { view: 'front' }).reasons, [{ code: 'degenerate', face: 12 }]);
  const twin = { v: [...cube.v, [3, 3, 3], [3, 3, 3], [4, 3, 3]], f: [...cube.f, [8, 9, 10]] };
  assert.equal(code(twin, { view: 'front' }), 'degenerate');
  // 外接枠が有限の数で表せない
  assert.equal(code({ v: [[-1e308, 0, 0], [1e308, 0, 0], [0, 1e308, 1]], f: [[0, 1, 2]] }, { view: 'top' }), 'range');
  // 読む途中で例外を投げる入力（getter・Proxy）は外へ出さない
  const throwing = { get v() { throw new Error('boom'); }, f: [] };
  assert.equal(code(throwing, { view: 'top' }), 'read');
  assert.equal(code(new Proxy(cube, { get() { throw new Error('boom'); } }), { view: 'top' }), 'read');
  assert.equal(code(cube, { get view() { throw new Error('boom'); } }), 'read');
  assert.equal(meshSilhouette(cube, { get view() { throw new Error('boom'); } }).view, null);
  // view が正しいときは結果に残す
  assert.equal(meshSilhouette({ v: [], f: [] }, { view: 'left' }).view, 'left');
});

test('limited: 作業量が上限を超えたら輪郭を返さない。ちょうど上限なら ok', () => {
  const cube = box(0, 0, 0, 10, 10, 10);
  const probe = meshSilhouette(cube, { view: 'front', resolution: 128, workLimit: 0 });
  assert.equal(probe.status, 'limited');
  assert.equal(probe.mask, null);
  assert.equal(probe.width, 128);
  assert.equal(probe.height, 128);
  assert.ok(probe.pixelSize > 0);
  assert.equal(probe.reasons[0].code, 'work');
  assert.equal(probe.reasons[0].workLimit, 0);
  const work = probe.reasons[0].work;
  assert.ok(work >= cube.f.length && work <= cube.f.length * (1 + 128 * 128));
  assert.equal(meshSilhouette(cube, { view: 'front', resolution: 128, workLimit: work }).status, 'ok');
  assert.equal(meshSilhouette(cube, { view: 'front', resolution: 128, workLimit: work - 1 }).status, 'limited');
  // 作業量は決定論的（同じ入力で同じ値）で、解像度とともに増える
  assert.equal(meshSilhouette(cube, { view: 'front', resolution: 128, workLimit: 0 }).reasons[0].work, work);
  assert.ok(meshSilhouette(cube, { view: 'front', resolution: 512, workLimit: 0 }).reasons[0].work > work);
});

test('resolution の境界: 既定 128、下限 8、上限 512（長辺の画素数）', () => {
  const slab = box(0, 0, 0, 40, 10, 20);
  assert.equal(meshSilhouette(slab, { view: 'front' }).width, SILHOUETTE_LIMITS.defaultResolution);
  assert.equal(SILHOUETTE_LIMITS.defaultResolution, 128);
  for (const resolution of [SILHOUETTE_LIMITS.minResolution, 9, 255, SILHOUETTE_LIMITS.maxResolution]) {
    const s = meshSilhouette(slab, { view: 'front', resolution });
    assert.equal(s.status, 'ok');
    assert.equal(s.width, resolution);
    assert.equal(s.height, Math.ceil(resolution / 2));
    assert.equal(s.mask.length, s.width * s.height);
    assert.equal(s.pixelSize, 40 / resolution);
  }
  const big = meshSilhouette(box(0, 0, 0, 10, 10, 10), { view: 'top', resolution: 512 });
  assert.equal(filled(big.mask), 512 * 512);
});

test('決定論: 2 回呼んで同じバイト列。毎回新しい配列', () => {
  const ring = ringPrism(circle(20, 37), circle(7, 37), 5, (p, q, s) => [p + 0.1, q * 0.7 + s * 0.3, s]);
  for (const view of VIEWS) {
    const a = meshSilhouette(ring, { view, resolution: 200 });
    const b = meshSilhouette(ring, { view, resolution: 200 });
    assert.equal(a.status, 'ok');
    assert.equal(Buffer.compare(Buffer.from(a.mask), Buffer.from(b.mask)), 0);
    assert.deepEqual(a, b);
    assert.notEqual(a.mask, b.mask);
  }
  // 実際の製品のメッシュ（旧形式の既定の設計）も同じ形で受け取れる
  const planter = buildMesh(defaultSpec('planter'), 'export');
  const p1 = meshSilhouette(planter, { view: 'top' });
  const p2 = meshSilhouette(planter, { view: 'top' });
  assert.equal(p1.status, 'ok');
  assert.equal(Buffer.compare(Buffer.from(p1.mask), Buffer.from(p2.mask)), 0);
});

test('返り値の凍結', () => {
  const s = meshSilhouette(box(0, 0, 0, 10, 10, 10), { view: 'front' });
  for (const o of [s, s.extent, s.extent.u, s.extent.v, s.reasons]) assert.ok(Object.isFrozen(o));
  const bad = meshSilhouette(null, { view: 'front' });
  for (const o of [bad, bad.reasons, bad.reasons[0]]) assert.ok(Object.isFrozen(o));
  const lim = meshSilhouette(box(0, 0, 0, 10, 10, 10), { view: 'front', workLimit: 0 });
  for (const o of [lim, lim.extent, lim.reasons, lim.reasons[0]]) assert.ok(Object.isFrozen(o));
  const o = maskOutline(s.mask, s.width, s.height);
  assert.ok(Object.isFrozen(o) && Object.isFrozen(o.reasons));
  assert.ok(Object.isFrozen(maskOutline(null, 1, 1)));
  const frame = comparisonFrame({ silhouette: s, image: { width: 100, height: 100, mmPerPixel: 0.1, view: 'front' }, sized: true, unit: 'mm' });
  for (const x of [frame, frame.offset, frame.reasons]) assert.ok(Object.isFrozen(x));
  for (const x of [SILHOUETTE_VIEWS, SILHOUETTE_VIEWS.front, SILHOUETTE_VIEWS.front.right, SILHOUETTE_LIMITS, COMPARISON_NOTES]) assert.ok(Object.isFrozen(x));
});

test('maskOutline: 4 近傍で外と接する画素だけ。穴の縁も線になる', () => {
  const full = new Uint8Array(25).fill(1);
  const o = maskOutline(full, 5, 5);
  assert.equal(o.status, 'ok');
  assert.equal(filled(o.mask), 16);
  assert.equal(o.mask[12], 0);
  assert.notEqual(o.mask, full);
  assert.equal(filled(full), 25); // 入力は変えない
  // 1 行だけ・1 画素だけ
  assert.deepEqual([...maskOutline(Uint8Array.of(1, 1, 0, 1), 4, 1).mask], [1, 1, 0, 1]);
  assert.deepEqual([...maskOutline(Uint8Array.of(1), 1, 1).mask], [1]);
  // 斜めだけで外と接する画素は線にしない（4 近傍）: (1,1) などは左上の 0 と斜めに接するだけ
  const plus = Uint8Array.of(
    0, 1, 1, 1, 0,
    1, 1, 1, 1, 1,
    1, 1, 1, 1, 1,
    1, 1, 1, 1, 1,
    0, 1, 1, 1, 0,
  );
  assert.deepEqual([...maskOutline(plus, 5, 5).mask], [
    0, 1, 1, 1, 0,
    1, 0, 0, 0, 1,
    1, 0, 0, 0, 1,
    1, 0, 0, 0, 1,
    0, 1, 1, 1, 0,
  ]);
  // 内側の 0 と上下左右で接する画素は線になる
  const hole = Uint8Array.of(
    1, 1, 1, 1, 1,
    1, 1, 1, 1, 1,
    1, 1, 0, 1, 1,
    1, 1, 1, 1, 1,
    1, 1, 1, 1, 1,
  );
  assert.deepEqual([...maskOutline(hole, 5, 5).mask], [
    1, 1, 1, 1, 1,
    1, 0, 1, 0, 1,
    1, 1, 0, 1, 1,
    1, 0, 1, 0, 1,
    1, 1, 1, 1, 1,
  ]);
  // 穴のある板の輪郭: 外の縁と内の縁
  const s = meshSilhouette(ringPrism(rect(0, 0, 40, 40), rect(10, 10, 30, 30), 4, XY), { view: 'top', resolution: 64 });
  const line = maskOutline(s.mask, s.width, s.height);
  assert.equal(filled(line.mask), 4 * 63 + 4 * 32);
  for (let i = 0; i < line.mask.length; i++) if (line.mask[i]) assert.equal(s.mask[i], 1);
  // invalid
  const code = (...args) => { const r = maskOutline(...args); assert.equal(r.status, 'invalid'); assert.equal(r.mask, null); return r.reasons[0].code; };
  for (const [w, h] of [[0, 5], [5, 0], [1.5, 2], ['5', 5], [513, 1], [NaN, 1]]) assert.equal(code(new Uint8Array(25), w, h), 'size');
  assert.equal(code(new Uint8Array(24), 5, 5), 'shape');
  assert.equal(code([1, 1, 1, 1], 2, 2), 'shape');
  assert.equal(code(new Uint16Array(4), 2, 2), 'shape');
  assert.equal(code(null, 2, 2), 'shape');
  assert.equal(code(Uint8Array.of(0, 1, 2, 1), 2, 2), 'values');
});

// ---- comparisonFrame ----

const sil = (view = 'front') => meshSilhouette(box(0, 0, 0, 40, 20, 10), { view, resolution: 128 });

test('comparisonFrame: mode の表（sized × unit × mmPerPixel × view）', () => {
  const s = sil('front'); // 128 × 32、pixelSize 0.3125 mm
  const sizedValues = [true, false, 'true', 1, undefined, null];
  const units = ['mm', 'cm', 'MM', undefined, null];
  const scales = [0.5, 2, null, undefined, 0, -1, NaN, Infinity, '0.5', 1e-310];
  const views = ['front', 'top', 'back', null, undefined, 'Front', 'diagonal', 3];
  let count = 0;
  for (const sized of sizedValues) for (const unit of units) for (const mmPerPixel of scales) for (const view of views) {
    const image = { width: 400, height: 300, mmPerPixel, view };
    const r = comparisonFrame({ silhouette: s, image, sized, unit });
    count += 1;
    const label = JSON.stringify({ sized, unit, mmPerPixel, view });
    // 期待する mode（試験の側の独立した表）
    const knownView = typeof view === 'string' && VIEWS.includes(view);
    const scaleOk = typeof mmPerPixel === 'number' && Number.isFinite(mmPerPixel) && mmPerPixel > 0 && mmPerPixel !== 1e-310;
    let mode;
    if (!knownView || view !== 'front') mode = 'side_by_side';
    else if (sized === true && unit === 'mm' && scaleOk) mode = 'same_scale';
    else mode = 'fit_only';
    assert.equal(r.mode, mode, label);
    assert.equal(r.disclaimer, COMPARISON_DISCLAIMER, label);
    assert.equal(typeof r.note, 'string');
    assert.ok(r.note.length > 0 && r.note.length <= 80, label);
    if (mode === 'side_by_side') {
      assert.equal(r.scale, null);
      assert.equal(r.offset, null);
      assert.deepEqual(r.reasons, [{ code: knownView ? 'view_differs' : 'view_unknown' }], label);
    } else if (mode === 'same_scale') {
      assert.equal(r.scale, mmPerPixel / s.pixelSize, label);
      assert.deepEqual(r.offset, { x: (400 - 128 / r.scale) / 2, y: (300 - 32 / r.scale) / 2 });
      assert.deepEqual(r.reasons, []);
    } else {
      // fit_only: 輪郭の格子を画像に収める（縦横比を保ち、少なくとも一辺がちょうど）
      assert.equal(r.note, COMPARISON_NOTES.fit_only);
      assert.ok(128 / r.scale <= 400 + 1e-9 && 32 / r.scale <= 300 + 1e-9);
      assert.ok(Math.abs(128 / r.scale - 400) < 1e-9 || Math.abs(32 / r.scale - 300) < 1e-9);
      assert.ok(r.reasons.length >= 1, label);
      const codes = r.reasons.map((x) => x.code);
      assert.equal(codes.includes('not_sized'), sized !== true, label);
      assert.equal(codes.includes('unit_not_mm'), unit !== 'mm', label);
      assert.equal(codes.includes('scale_unknown'), mmPerPixel === null || mmPerPixel === undefined, label);
    }
  }
  assert.equal(count, 6 * 5 * 10 * 8);
  // same_scale の具体例: 0.625 mm/画素 の画像 → 1 画像画素は輪郭の 2 画素
  const r = comparisonFrame({ silhouette: s, image: { width: 400, height: 300, mmPerPixel: 0.625, view: 'front' }, sized: true, unit: 'mm' });
  assert.equal(r.mode, 'same_scale');
  assert.equal(r.scale, 2);
  assert.deepEqual(r.offset, { x: 168, y: 142 });
  assert.equal(r.note, COMPARISON_NOTES.same_scale);
  // 向きが違う・不明の文
  assert.equal(comparisonFrame({ silhouette: s, image: { width: 4, height: 4, view: 'top' }, sized: true, unit: 'mm' }).note, COMPARISON_NOTES.side_by_side_differs);
  assert.equal(comparisonFrame({ silhouette: s, image: { width: 4, height: 4 }, sized: true, unit: 'mm' }).note, COMPARISON_NOTES.side_by_side_unknown);
  // 輪郭の向きに合わせて判定する（top の輪郭と top の画像は重ねる）
  assert.equal(comparisonFrame({ silhouette: sil('top'), image: { width: 40, height: 40, mmPerPixel: 1, view: 'top' }, sized: true, unit: 'mm' }).mode, 'same_scale');
});

test('comparisonFrame: 輪郭や画像が使えないときは unavailable', () => {
  const s = sil();
  const image = { width: 100, height: 100, mmPerPixel: 1, view: 'front' };
  const reason = (input) => {
    const r = comparisonFrame(input);
    assert.equal(r.mode, 'unavailable');
    assert.equal(r.scale, null);
    assert.equal(r.offset, null);
    assert.equal(r.note, COMPARISON_NOTES.unavailable);
    assert.equal(r.disclaimer, COMPARISON_DISCLAIMER);
    return r.reasons[0].code;
  };
  assert.equal(reason(undefined), 'read');
  assert.equal(reason(null), 'read');
  for (const bad of [
    null, undefined, {},
    meshSilhouette(null, { view: 'front' }),
    meshSilhouette(box(0, 0, 0, 1, 1, 1), { view: 'front', workLimit: 0 }),
    { ...s, status: 'limited' }, { ...s, view: 'iso' }, { ...s, mask: null }, { ...s, mask: new Uint8Array(3) },
    { ...s, mask: Array.from(s.mask) }, { ...s, width: 0 }, { ...s, pixelSize: 0 }, { ...s, pixelSize: NaN }, { ...s, pixelSize: '1' },
  ]) assert.equal(reason({ silhouette: bad, image, sized: true, unit: 'mm' }), 'silhouette');
  for (const bad of [null, undefined, 'img', { width: 0, height: 10 }, { width: 10, height: -1 }, { width: 1.5, height: 10 },
    { width: '100', height: 100 }, { width: COMPARISON_IMAGE_MAX + 1, height: 10 }, { width: NaN, height: 10 }]) {
    assert.equal(reason({ silhouette: s, image: bad, sized: true, unit: 'mm' }), 'image', JSON.stringify(bad));
  }
  assert.equal(reason({ silhouette: s, image: { get width() { throw new Error('boom'); } }, sized: true, unit: 'mm' }), 'read');
  assert.equal(reason({ get silhouette() { throw new Error('boom'); } }), 'read');
  // 境界: 上限ちょうどの画像は受け付ける
  assert.equal(comparisonFrame({ silhouette: s, image: { width: COMPARISON_IMAGE_MAX, height: 1, view: 'front' }, sized: false, unit: 'mm' }).mode, 'fit_only');
});

test('禁止語: 返り値のキー・文、公開 export の名前に、重なり・類似などの評価の語を含まない', () => {
  const FORBIDDEN = /score|similarity|iou|overlap|match|ratio|percent|coverage|confidence|pass|一致|類似|合格/i;
  const NOTE_FORBIDDEN = /一致|合っています|類似|ok/i;
  const seen = new Set();
  function walk(value, path) {
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'string') assert.ok(!FORBIDDEN.test(value), `${path}: ${value}`);
      return;
    }
    if (seen.has(value) || ArrayBuffer.isView(value)) return;
    seen.add(value);
    for (const key of Object.keys(value)) {
      assert.ok(!FORBIDDEN.test(key), `${path}.${key}`);
      walk(value[key], `${path}.${key}`);
    }
  }
  for (const name of Object.keys(silhouetteModule)) assert.ok(!FORBIDDEN.test(name), name);
  walk({ ...silhouetteModule }, 'module');
  const results = [];
  const s = sil();
  for (const view of VIEWS) results.push(meshSilhouette(box(0, 0, 0, 3, 4, 5), { view }));
  results.push(meshSilhouette(null, {}), meshSilhouette(box(0, 0, 0, 1, 1, 1), { view: 'top', workLimit: 0 }));
  results.push(maskOutline(s.mask, s.width, s.height), maskOutline(null, 0, 0));
  for (const view of ['front', 'top', null]) for (const mmPerPixel of [1, null]) for (const sized of [true, false]) {
    results.push(comparisonFrame({ silhouette: s, image: { width: 10, height: 10, mmPerPixel, view }, sized, unit: 'mm' }));
  }
  results.push(comparisonFrame(null));
  const modes = new Set();
  for (const [i, r] of results.entries()) {
    walk(r, `result[${i}]`);
    if ('mode' in r) {
      modes.add(r.mode);
      assert.ok(!NOTE_FORBIDDEN.test(r.note), r.note);
      assert.ok(r.disclaimer.includes('合っているかを判定しません'));
    }
  }
  assert.deepEqual([...modes].sort(), ['fit_only', 'same_scale', 'side_by_side', 'unavailable']);
  for (const note of Object.values(COMPARISON_NOTES)) assert.ok(!NOTE_FORBIDDEN.test(note) && !FORBIDDEN.test(note), note);
  // 数値の評価のキーを持たない（mode の結果のキーは決まった 6 つだけ）
  for (const r of results) if ('mode' in r) assert.deepEqual(Object.keys(r).sort(), ['disclaimer', 'draw', 'mode', 'note', 'offset', 'reasons', 'scale']);
  for (const r of results) if ('extent' in r) assert.deepEqual(Object.keys(r).sort(), ['extent', 'height', 'mask', 'pixelSize', 'reasons', 'status', 'view', 'width']);
  // 既存の比べる画面（web/js/compare.js）と同じ言い方の断り書き
  const compare = fs.readFileSync(new URL('../web/js/compare.js', import.meta.url), 'utf8');
  assert.ok(compare.includes('画像と形が合っているかを判定しません。'));
  assert.ok(COMPARISON_DISCLAIMER.endsWith('画像と形が合っているかを判定しません。'));
});

test('レビューの回帰: 描く大きさ（draw）・極端な縮尺・非常に大きい座標・偽の輪郭', () => {
  const box = { v: [[0, 0, 0], [80, 0, 0], [80, 10, 0], [0, 10, 0], [0, 0, 20], [80, 0, 20], [80, 10, 20], [0, 10, 20]], f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]] };
  const s = meshSilhouette(box, { view: 'front', resolution: 128 });
  assert.deepEqual([s.status, s.width, s.height, s.pixelSize], ['ok', 128, 32, 0.625]);
  const at = (mmPerPixel) => comparisonFrame({ silhouette: s, image: { width: 400, height: 300, mmPerPixel, view: 'front' }, sized: true, unit: 'mm' });
  // draw は画像の画素での大きさ: 80 mm ÷ 1.25 mm/画素 = 64 画素、20 mm → 16 画素。scale は割る向き
  const r = at(1.25);
  assert.deepEqual([r.mode, r.scale, r.draw, r.offset], ['same_scale', 2, { width: 64, height: 16 }, { x: 168, y: 142 }]);
  assert.ok(Object.isFrozen(r.draw));
  // 画像の辺の 4 倍まで（80 mm が 1600 画素 = 0.05 mm/画素）。それを超える・1 画素未満になる申告は fit_only
  assert.equal(at(0.05).mode, 'same_scale');
  for (const bad of [0.049, 1e-300, 21, 1e300]) {
    const x = at(bad);
    assert.deepEqual([x.mode, x.reasons], ['fit_only', [{ code: 'scale_invalid' }]], String(bad));
    assert.ok(x.draw.width <= 400 + 1e-9 && x.draw.height <= 300 + 1e-9);
  }
  assert.equal(at(20).mode, 'same_scale'); // 高さ 20 mm がちょうど 1 画素
  const fit = comparisonFrame({ silhouette: s, image: { width: 400, height: 300, view: 'front' }, sized: true, unit: 'mm' });
  assert.deepEqual([fit.draw, fit.offset], [{ width: 400, height: 100 }, { x: 0, y: 100 }]);
  assert.match(fit.note, /画像の枠に収まる/);
  assert.equal(comparisonFrame({ silhouette: s, image: { width: 400, height: 300, view: 'top' }, sized: true, unit: 'mm' }).draw, null);
  // 読むたびに向きが変わる偽の輪郭で、違う向きの画像と重ねない
  let reads = 0;
  const fake = { status: 'ok', width: s.width, height: s.height, mask: s.mask, pixelSize: s.pixelSize, get view() { reads += 1; return reads === 1 ? 'front' : 'top'; } };
  assert.equal(comparisonFrame({ silhouette: fake, image: { width: 400, height: 300, mmPerPixel: 1.25, view: 'top' }, sized: true, unit: 'mm' }).mode, 'side_by_side');
  assert.equal(reads, 1);
  // 和があふれる座標で、誤った輪郭を ok で返さない
  assert.equal(meshSilhouette({ v: [[1e308, 0, 0], [1.5e308, 0, 0], [1.2e308, 0, 1]], f: [[0, 1, 2]] }, { view: 'front' }).status, 'invalid');
  // 反復子を差し替えたマスクでも、中身どおりの線を返す
  const mask = new Uint8Array(9).fill(1);
  mask[Symbol.iterator] = function* () { for (let i = 0; i < 9; i++) yield 0; };
  assert.deepEqual([...maskOutline(mask, 3, 3).mask], [1, 1, 1, 1, 0, 1, 1, 1, 1]);
});
