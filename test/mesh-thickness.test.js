// 局所の肉厚の推定（shared/mesh/thickness.js）。結線していない純関数だけを試す。
// 期待値は形の寸法から式で出す（関数の出力を写さない）。分割した曲面は、分割の誤差の上限を式で出して許容に使う。
// カーネル（同梱の Manifold WASM）は試験の形を作るためだけに使う。外部通信なし。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import {
  THICKNESS_DEFAULT_THRESHOLD, THICKNESS_MAX_ANGLE, THICKNESS_MAX_TRIANGLES, THICKNESS_WORK_LIMIT, measureThickness,
} from '../shared/mesh/thickness.js';
import { checkMesh } from '../shared/mesh/check.js';
import { MIN_MEAN_THICKNESS, assetReport } from '../shared/mesh/asset.js';
import { DEFAULT_PRINTER } from '../shared/quality.js';
import { fromManifold, kernel, loadKernel, scope } from '../shared/kernel.js';

before(() => loadKernel());

// ---------------------------------------------------------------- 試験の形

/** 最小の角 o、辺 s の直方体（8 頂点 12 面。閉じていて外向き）。 */
const box = (o, s) => ({
  v: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map((p) => p.map((x, k) => o[k] + s[k] * x)),
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});

/** 外側の直方体 [0, outer] から内側の直方体 [lo, hi] を引いた中空の箱（カーネルで作る）。 */
const hollow = (outer, lo, hi) => scope((track) => {
  const { Manifold } = kernel();
  const a = track(Manifold.cube(outer));
  const b = track(track(Manifold.cube(hi.map((x, k) => x - lo[k]))).translate(lo));
  return fromManifold(track(a.subtract(b)));
});

/** 正 n 角形の筒（外の頂点は半径 R、内は r の円の上、同じ角度。高さ H）。手で組む（閉じていて外向き）。 */
function tube(n, R, r, H) {
  const v = [];
  const at = (rad, z) => { for (let i = 0; i < n; i++) { const a = (2 * Math.PI * i) / n; v.push([rad * Math.cos(a), rad * Math.sin(a), z]); } };
  at(R, 0); at(R, H); at(r, 0); at(r, H);
  const O0 = (i) => i % n, O1 = (i) => n + (i % n), I0 = (i) => 2 * n + (i % n), I1 = (i) => 3 * n + (i % n);
  const f = [];
  for (let i = 0; i < n; i++) {
    f.push([O0(i), O0(i + 1), O1(i + 1)], [O0(i), O1(i + 1), O1(i)]); // 外の側面（外向き）
    f.push([I0(i), I1(i + 1), I0(i + 1)], [I0(i), I1(i), I1(i + 1)]); // 内の側面（軸へ向く）
    f.push([O0(i), I0(i + 1), O0(i + 1)], [O0(i), I0(i), I0(i + 1)]); // 底（-z）
    f.push([O1(i), O1(i + 1), I1(i + 1)], [O1(i), I1(i + 1), I1(i)]); // 上（+z）
  }
  return { v, f };
}

/** 経緯で分けた球面（頂点は半径 rad の球の上。flip なら面を内向きに）。 */
function sphereSurface(around, stacks, rad, flip = false, v = [], f = []) {
  const o = v.length;
  v.push([0, 0, -rad]);
  for (let j = 1; j < stacks; j++) {
    const phi = (Math.PI * j) / stacks;
    for (let i = 0; i < around; i++) {
      const t = (2 * Math.PI * i) / around;
      v.push([rad * Math.sin(phi) * Math.cos(t), rad * Math.sin(phi) * Math.sin(t), -rad * Math.cos(phi)]);
    }
  }
  v.push([0, 0, rad]);
  const top = v.length - 1;
  const ring = (j, i) => o + 1 + (j - 1) * around + (i % around);
  const tri = (a, b, c) => f.push(flip ? [a, c, b] : [a, b, c]);
  for (let i = 0; i < around; i++) tri(o, ring(1, i + 1), ring(1, i));
  for (let j = 1; j < stacks - 1; j++) {
    for (let i = 0; i < around; i++) {
      tri(ring(j, i), ring(j, i + 1), ring(j + 1, i + 1));
      tri(ring(j, i), ring(j + 1, i + 1), ring(j + 1, i));
    }
  }
  for (let i = 0; i < around; i++) tri(top, ring(stacks - 1, i), ring(stacks - 1, i + 1));
  return { v, f };
}
/** 球殻（外半径 R、内半径 r。内の面は空洞へ向く）。 */
const sphereShell = (around, stacks, R, r) => {
  const outer = sphereSurface(around, stacks, R);
  return sphereSurface(around, stacks, r, true, outer.v, outer.f);
};

/**
 * xz 平面の凸な多角形（頂点の列 [x, z]）を y = 0〜D に押し出した柱。多角形の辺はそれぞれ n 等分し、端の面は重心からの扇で張る。
 * 向きは符号付き体積で外向きにそろえる。
 */
function prism(profile, D, n) {
  const pts = [];
  for (let k = 0; k < profile.length; k++) {
    const p = profile[k], q = profile[(k + 1) % profile.length];
    for (let s = 0; s < n; s++) pts.push([p[0] + ((q[0] - p[0]) * s) / n, p[1] + ((q[1] - p[1]) * s) / n]);
  }
  const L = pts.length;
  const v = [...pts.map(([x, z]) => [x, 0, z]), ...pts.map(([x, z]) => [x, D, z])];
  const cx = profile.reduce((s, p) => s + p[0], 0) / profile.length, cz = profile.reduce((s, p) => s + p[1], 0) / profile.length;
  v.push([cx, 0, cz], [cx, D, cz]);
  const c0 = 2 * L, c1 = 2 * L + 1;
  const f = [];
  for (let k = 0; k < L; k++) {
    const a0 = k, b0 = (k + 1) % L, a1 = L + k, b1 = L + ((k + 1) % L);
    f.push([a0, b0, b1], [a0, b1, a1], [c0, b0, a0], [c1, a1, b1]);
  }
  let vol = 0;
  for (const [a, b, c] of f) {
    const [A, B, C] = [v[a], v[b], v[c]];
    vol += A[0] * (B[1] * C[2] - B[2] * C[1]) - A[1] * (B[0] * C[2] - B[2] * C[0]) + A[2] * (B[0] * C[1] - B[1] * C[0]);
  }
  return { v, f: vol > 0 ? f : f.map(([a, b, c]) => [a, c, b]) };
}

// ---------------------------------------------------------------- 道具

const faceNormal = (mesh, i) => {
  const [A, B, C] = mesh.f[i].map((j) => mesh.v[j]);
  const u = B.map((x, k) => x - A[k]), w = C.map((x, k) => x - A[k]);
  const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
  const len = Math.hypot(...n);
  return n.map((x) => x / len);
};
const centroid = (mesh, i) => [0, 1, 2].map((k) => mesh.f[i].reduce((s, j) => s + mesh.v[j][k], 0) / 3);
/** 3 頂点の座標 k がどれも value（許容 eps）の面の番号。 */
const facesOnPlane = (mesh, k, value, eps = 1e-5) => mesh.f.flatMap((t, i) => (t.every((j) => Math.abs(mesh.v[j][k] - value) <= eps) ? [i] : []));

/** 決定論的な並べ替え（線形合同法の種 seed）。perm[新しい位置] = 古い位置。 */
function permutation(n, seed) {
  let s = seed >>> 0;
  const p = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const j = s % (i + 1);
    [p[i], p[j]] = [p[j], p[i]];
  }
  return p;
}
const shuffleFaces = (mesh, perm) => ({ v: mesh.v, f: perm.map((i) => mesh.f[i]) });
function renumber(mesh, seed) {
  const perm = permutation(mesh.v.length, seed); // 新しい位置 → 古い番号
  const to = new Array(mesh.v.length);
  perm.forEach((old, i) => { to[old] = i; });
  return { v: perm.map((old) => mesh.v[old]), f: mesh.f.map((t) => t.map((j) => to[j])) };
}
const rotateWithin = (mesh) => ({ v: mesh.v, f: mesh.f.map(([a, b, c], i) => (i % 3 === 0 ? [a, b, c] : i % 3 === 1 ? [b, c, a] : [c, a, b])) });
const translate = (mesh, d) => ({ v: mesh.v.map((p) => p.map((x, k) => x + d[k])), f: mesh.f });
function rotate(mesh, [a, b, c]) {
  const [ca, sa, cb, sb, cc, sc] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b), Math.cos(c), Math.sin(c)];
  const Rz = [[ca, -sa, 0], [sa, ca, 0], [0, 0, 1]], Ry = [[cb, 0, sb], [0, 1, 0], [-sb, 0, cb]], Rx = [[1, 0, 0], [0, cc, -sc], [0, sc, cc]];
  const mul = (M, p) => M.map((row) => row[0] * p[0] + row[1] * p[1] + row[2] * p[2]);
  return { v: mesh.v.map((p) => mul(Rz, mul(Ry, mul(Rx, p)))), f: mesh.f };
}
const deepFreeze = (mesh) => {
  for (const p of mesh.v) Object.freeze(p);
  for (const t of mesh.f) Object.freeze(t);
  Object.freeze(mesh.v);
  Object.freeze(mesh.f);
  return Object.freeze(mesh);
};

const STATS = ['min', 'p05', 'median', 'max'];
const COUNTS = ['status', 'triangles', 'degenerate', 'tested', 'samples', 'measured', 'misses', 'oblique', 'backfacing', 'thinCount'];
function assertSame(got, want, tol, label) {
  for (const key of COUNTS) assert.equal(got[key], want[key], `${label}: ${key}`);
  for (const key of STATS) assert.ok(Math.abs(got[key] - want[key]) <= tol, `${label}: ${key} ${got[key]} と ${want[key]}`);
}

// ---------------------------------------------------------------- 既知の厚みの形

test('板（直方体）: 最小は板の厚さ。上下の面が thin、側面は向かいの側面までの長さ', () => {
  for (const t of [0.3, 1, 2.5]) {
    const plate = box([0, 0, 0], [50, 30, t]);
    const r = measureThickness(plate);
    assert.equal(r.status, 'measured');
    assert.equal(r.estimate, true);
    assert.equal(r.samples, 12);
    assert.equal(r.measured, 12);
    assert.ok(Math.abs(r.min - t) < 1e-12, `厚さ ${t}: min ${r.min}`);
    assert.ok(Math.abs(r.max - 50) < 1e-12);
    // 上下の 4 面が厚さ t、x の側面 4 面が 50、y の側面 4 面が 30。p05（nearest-rank: 1 番目）= t、median（6 番目）= 30
    assert.ok(Math.abs(r.p05 - t) < 1e-12);
    assert.ok(Math.abs(r.median - 30) < 1e-12);
    const flat = [...facesOnPlane(plate, 2, 0), ...facesOnPlane(plate, 2, t)].sort((a, b) => a - b);
    assert.deepEqual(r.thinFaces, t < THICKNESS_DEFAULT_THRESHOLD ? flat : []);
    assert.equal(r.thinCount, t < THICKNESS_DEFAULT_THRESHOLD ? 4 : 0);
  }
});

test('しきい値の比較は「未満」: 厚さとしきい値が等しければ thin にしない', () => {
  const plate = box([0, 0, 0], [50, 30, 1]);
  assert.equal(measureThickness(plate, { threshold: 1 }).thinCount, 0);
  assert.equal(measureThickness(plate, { threshold: 1 + 1e-9 }).thinCount, 4);
  assert.equal(measureThickness(plate, { threshold: 30 + 1e-9 }).thinCount, 8);
});

test('既定のしきい値はノズル 2 周分（DEFAULT_PRINTER.nozzle × 2）', () => {
  assert.equal(THICKNESS_DEFAULT_THRESHOLD, 2 * DEFAULT_PRINTER.nozzle);
  assert.equal(measureThickness(box([0, 0, 0], [1, 1, 1])).threshold, 2 * DEFAULT_PRINTER.nozzle);
});

test('中空の箱（外 40、壁 2 の直方体の殻）: すべてのサンプルが壁の厚さ 2', () => {
  const m = hollow([40, 40, 40], [2, 2, 2], [38, 38, 38]);
  assert.equal(checkMesh(m).watertight, true);
  const r = measureThickness(m);
  assert.equal(r.status, 'measured');
  assert.equal(r.measured, r.samples);
  assert.equal(r.samples, m.f.length);
  for (const key of STATS) assert.ok(Math.abs(r[key] - 2) < 1e-9, `${key} ${r[key]}`);
  assert.equal(r.thinCount, 0);
  assert.equal(measureThickness(m, { threshold: 2.001 }).thinCount, m.f.length);
});

test('正 n 角形の筒: 側面は (R − r)·cos(π/n)。真の円筒の厚さ R − r との差は分割の誤差の上限 (R − r)(1 − cos(π/n)) 以内', () => {
  for (const n of [8, 64]) {
    const [R, r, H] = [20, 18, 30];
    const m = tube(n, R, r, H);
    assert.equal(checkMesh(m).watertight, true);
    const res = measureThickness(m, { threshold: 5 });
    const wall = (R - r) * Math.cos(Math.PI / n);
    assert.equal(res.measured, res.samples);
    assert.ok(Math.abs(res.min - wall) < 1e-9, `n=${n}: min ${res.min} 期待 ${wall}`);
    assert.ok(Math.abs(res.min - (R - r)) <= (R - r) * (1 - Math.cos(Math.PI / n)) + 1e-9);
    assert.ok(Math.abs(res.max - H) < 1e-9, '底と上の面は高さ');
    // 側面（法線が軸に垂直な面）がちょうど thin（しきい値 5 は壁より厚く、高さより薄い）
    const side = m.f.flatMap((_, i) => (Math.abs(faceNormal(m, i)[2]) < 1e-9 ? [i] : []));
    assert.equal(side.length, 4 * n);
    assert.equal(res.thinCount, side.length);
    assert.deepEqual(measureThickness(m, { threshold: 5, maxThinFaces: Infinity }).thinFaces, side);
  }
});

test('球殻: すべてのサンプルが、分割の誤差から式で出した上下限の中', () => {
  const [around, stacks, R, r] = [64, 32, 20, 18];
  const m = sphereShell(around, stacks, R, r);
  assert.equal(checkMesh(m).watertight, true);
  // 単位球の分割で、面の平面が原点から最も近いときの距離 cmin（面の外接円の角半径 α の cos の最小）。
  // 外の面の点は半径 [R·cmin, R]、内の面の点は [r·cmin, r] にあり、面の法線と動径のなす角は α 以下。
  // 下限: どの当たりも、半径 R·cmin 以上の点から半径 r 以下の点まで（またはその逆）なので R·cmin − r 以上。
  // 上限: 外から内へは、内の多面体が含む半径 r·cmin の球に届く前に当たる（R − √((r·cmin)² − R²(1 − cmin²))）。
  //       内から外へは、半径 R の球を出る前に当たる（R − r·cmin²）。
  const unit = sphereSurface(around, stacks, 1);
  const cmin = Math.min(...unit.f.map((t, i) => {
    const n = faceNormal(unit, i);
    return Math.abs(n[0] * unit.v[t[0]][0] + n[1] * unit.v[t[0]][1] + n[2] * unit.v[t[0]][2]);
  }));
  const lower = R * cmin - r;
  const upper = Math.max(R - Math.sqrt((r * cmin) ** 2 - R * R * (1 - cmin * cmin)), R - r * cmin * cmin);
  assert.ok(lower > 1.9 && upper < 2.2, `上下限 ${lower}〜${upper}`); // 分割が十分細かいことの確認
  const res = measureThickness(m);
  assert.equal(res.status, 'measured');
  assert.equal(res.measured, m.f.length);
  assert.equal(res.misses + res.oblique + res.backfacing, 0);
  assert.ok(res.min >= lower - 1e-9 && res.max <= upper + 1e-9, `min ${res.min} max ${res.max}（${lower}〜${upper}）`);
  assert.equal(res.thinCount, 0);
});

// ---------------------------------------------------------------- 一部だけ薄い形

test('壁の 1 か所だけ 0.4mm の箱: thin が見つかり、thinFaces がその壁の外と内の面を指す', () => {
  // 外 [0, 40]³、内 [2, 39.6] × [2, 38] × [2, 38]: +x の壁だけ 0.4mm、ほかは 2mm
  const m = hollow([40, 40, 40], [2, 2, 2], [39.6, 38, 38]);
  assert.equal(checkMesh(m).watertight, true);
  const r = measureThickness(m);
  const wall = [...facesOnPlane(m, 0, 40), ...facesOnPlane(m, 0, 39.6)].sort((a, b) => a - b);
  assert.ok(wall.length >= 4);
  assert.deepEqual(r.thinFaces, wall);
  assert.equal(r.thinCount, wall.length);
  assert.ok(Math.abs(r.min - 0.4) < 1e-5, `min ${r.min}`); // 39.6 は float32 で丸まる（約 2e-6）
  assert.ok(Math.abs(r.median - 2) < 1e-5);
  // thinFaces の上限: 小さい番号から並べ、超えた分は数えるだけ
  const few = measureThickness(m, { maxThinFaces: 2 });
  assert.deepEqual(few.thinFaces, wall.slice(0, 2));
  assert.equal(few.thinTruncated, true);
  assert.equal(few.thinCount, wall.length);
  assert.equal(r.thinTruncated, false);
});

test('平均の厚みの目安（2 × 体積 ÷ 表面積）では通るが、局所では薄い形を thin として見つける', () => {
  // 外 [0, 40]³、内 [2, 39.7] × [2, 38] × [2, 38]: +x の壁だけ 0.3mm（MIN_MEAN_THICKNESS = 0.4 より薄い）
  const m = hollow([40, 40, 40], [2, 2, 2], [39.7, 38, 38]);
  const volume = 40 ** 3 - 37.7 * 36 * 36;
  const area = 6 * 40 * 40 + 2 * (37.7 * 36 + 37.7 * 36 + 36 * 36);
  const mean = (2 * volume) / area; // 約 1.72mm
  assert.ok(mean > MIN_MEAN_THICKNESS);
  // 既存の資産の検査（平均の目安）は thin を出さない
  const report = assetReport({ operations: [{ op: 'scale', axis: 'x', to: 40 }] }, m, DEFAULT_PRINTER);
  assert.ok(Math.abs(report.metrics.meanThicknessMm - Math.round(mean * 100) / 100) < 0.011);
  assert.equal(report.issues.some((issue) => issue.id === 'thin'), false);
  // 局所の推定は、平均の目安の下限より薄いサンプルを見つける
  const r = measureThickness(m, { threshold: MIN_MEAN_THICKNESS });
  assert.ok(Math.abs(r.min - 0.3) < 1e-5, `min ${r.min}`);
  assert.ok(r.thinCount >= 4);
  assert.deepEqual(r.thinFaces, [...facesOnPlane(m, 0, 40), ...facesOnPlane(m, 0, 39.7)].sort((a, b) => a - b));
});

// ---------------------------------------------------------------- 斜めの当たり（角の扱い）

test('鈍い角（内角 75°）の近くの短い当たりは oblique で数えず、鋭い角（15°）の近くは thin に数える', () => {
  // 断面は直角三角形 O(0,0)・B(L,0)・C(0,H)、B の内角 θ = 75°、C の内角 15°。辺を n 等分して y 方向へ D 押し出す
  const [L, theta, D, n] = [10, (75 * Math.PI) / 180, 20, 100];
  const H = L * Math.tan(theta);
  const m = prism([[0, 0], [L, 0], [0, H]], D, n);
  assert.equal(checkMesh(m).watertight, true);
  const bottom = facesOnPlane(m, 2, 0, 1e-12).filter((i) => Math.abs(faceNormal(m, i)[2] + 1) < 1e-12);
  const vertical = facesOnPlane(m, 0, 0, 1e-12).filter((i) => Math.abs(faceNormal(m, i)[0] + 1) < 1e-12);
  assert.equal(bottom.length, 2 * n);
  assert.equal(vertical.length, 2 * n);
  // 底の点 (x, ·, 0) から +z へ飛ばすと斜辺に (L − x)·tan θ で当たり、なす角は θ = 75° > 60°（既定）
  const bottomThin = bottom.filter((i) => (L - centroid(m, i)[0]) * Math.tan(theta) < THICKNESS_DEFAULT_THRESHOLD);
  // 縦の面の点 (0, ·, z) から +x へ飛ばすと斜辺に L·(1 − z/H) で当たり、なす角は 90° − θ = 15°（数える）
  const verticalThin = vertical.filter((i) => L * (1 - centroid(m, i)[2] / H) < THICKNESS_DEFAULT_THRESHOLD);
  assert.ok(bottomThin.length > 0 && verticalThin.length > 0, '試験の形に、角の近くの短い当たりがある');

  const r = measureThickness(m, { maxThinFaces: Infinity });
  assert.equal(THICKNESS_MAX_ANGLE, 60);
  assert.ok(r.oblique >= bottom.length, `oblique ${r.oblique}`);
  assert.deepEqual(r.thinFaces.filter((i) => bottom.includes(i)), [], '鈍い角の近くは thin にしない');
  assert.deepEqual(r.thinFaces.filter((i) => vertical.includes(i)), verticalThin, '鋭い角の近くは thin');

  // 角の基準を外す（90°）と、鈍い角の近くの短い当たりも thin に数える（基準が偽陽性を減らしていることの確認）
  const loose = measureThickness(m, { maxAngle: 90, maxThinFaces: Infinity });
  assert.deepEqual(loose.thinFaces.filter((i) => bottom.includes(i)), bottomThin);
  // 基準を 10° にすると、15° の当たりも数えなくなる
  const strict = measureThickness(m, { maxAngle: 10, maxThinFaces: Infinity });
  assert.deepEqual(strict.thinFaces.filter((i) => vertical.includes(i)), []);
});

test('外から入る面に先に当たる（向きのそろっていない入れ子の箱）: backfacing に数え、肉厚に入れない', () => {
  // 外 [0, 40]³ の中に、外向きのままの [2, 38]³（空洞として裏返していない）
  const outer = box([0, 0, 0], [40, 40, 40]);
  const inner = box([2, 2, 2], [36, 36, 36]);
  const m = { v: [...outer.v, ...inner.v], f: [...outer.f, ...inner.f.map((t) => t.map((j) => j + 8))] };
  const r = measureThickness(m);
  assert.equal(r.backfacing, 12, '外の 12 面の半直線は、内の箱の外向きの面に外から当たる');
  assert.equal(r.measured, 12, '内の箱の面は、内の箱の向かいの面まで（36）');
  assert.ok(Math.abs(r.min - 36) < 1e-9);
  assert.equal(r.thinCount, 0);
});

test('表裏に重なった 2 面（厚み 0 の板）は厚さ 0 として thin', () => {
  const m = { v: [[0, 0, 0], [10, 0, 0], [0, 10, 0]], f: [[0, 1, 2], [0, 2, 1]] };
  const r = measureThickness(m);
  assert.equal(r.measured, 2);
  assert.equal(r.min, 0);
  assert.deepEqual(r.thinFaces, [0, 1]);
});

// ---------------------------------------------------------------- 開いた形・面積ゼロの面

test('開いた形（上の 2 面を外した箱）: 穴から抜ける半直線を miss に数え、例外にしない', () => {
  const closed = box([0, 0, 0], [10, 10, 10]);
  const open = { v: closed.v, f: closed.f.filter((_, i) => i !== 2 && i !== 3) };
  const r = measureThickness(open);
  assert.equal(r.status, 'measured');
  assert.equal(r.samples, 10);
  assert.equal(r.misses, 2, '底の 2 面は上が無いので抜ける');
  assert.equal(r.measured, 8, '側面は向かいの側面に当たる');
  assert.ok(Math.abs(r.min - 10) < 1e-12);
});

test('allMeasured: 測れなかったサンプルがある・間引いた・上限で止まった結果は false（thinCount 0 を安心材料にしない）', () => {
  // 閉じた箱: すべての面で厚みを数えられる
  const solid = measureThickness(box([0, 0, 0], [10, 10, 10]));
  assert.deepEqual([solid.status, solid.allMeasured, solid.measured, solid.tested], ['measured', true, 12, 12]);
  // 既知の偽陰性 1: 厚さ 0.3 の板の面をすべて裏返すと、半直線が外へ出て何にも当たらない。thin は 0 だが、何も測れていない
  const plate = box([0, 0, 0], [20, 20, 0.3]);
  const flipped = measureThickness({ v: plate.v, f: plate.f.map(([a, b, c]) => [a, c, b]) });
  assert.deepEqual([flipped.status, flipped.measured, flipped.misses, flipped.thinCount, flipped.min], ['measured', 0, 12, 0, null]);
  assert.equal(flipped.allMeasured, false);
  // 既知の偽陰性 2: 薄い面（上）だけ裏返すと、0.3 の厚さが統計から消える（下からの半直線は裏向きの面に当たる）
  const oneFlipped = measureThickness({ v: plate.v, f: plate.f.map((t, i) => (i === 2 || i === 3 ? [t[0], t[2], t[1]] : t)) });
  assert.equal(oneFlipped.status, 'measured');
  assert.equal(oneFlipped.thinCount, 0, '薄い所を見逃している（この関数の限界）');
  assert.ok(oneFlipped.min > 0.3 + 1, `min ${oneFlipped.min}`);
  assert.equal(oneFlipped.allMeasured, false);
  // 開いた形・間引き・上限
  const closed = box([0, 0, 0], [10, 10, 10]);
  assert.equal(measureThickness({ v: closed.v, f: closed.f.filter((_, i) => i !== 2 && i !== 3) }).allMeasured, false);
  const sampled = measureThickness(closed, { maxSamples: 6 });
  assert.deepEqual([sampled.status, sampled.samples, sampled.allMeasured], ['measured', 6, false]);
  const cut = measureThickness(closed, { workLimit: 1 });
  assert.deepEqual([cut.status, cut.allMeasured], ['limited', false]);
  // invalid のとき
  assert.equal(measureThickness({ v: [], f: [] }).allMeasured, false);
});

test('長さを偽る入力と、上限を外す options は invalid（壊れた値のまま measured にしない）', () => {
  const ok = box([0, 0, 0], [1, 1, 1]);
  for (const length of [1.5, NaN, -1, 2 ** 60]) {
    const fake = new Proxy(ok.f.slice(), { get(target, key) { return key === 'length' ? length : Reflect.get(target, key); } });
    const r = measureThickness({ v: ok.v, f: fake });
    assert.equal(r.status, 'invalid', `length ${length}`);
    assert.deepEqual(r.thinFaces, []);
  }
  const unlimited = measureThickness(ok, { workLimit: Infinity });
  assert.deepEqual([unlimited.status, unlimited.reason.code], ['invalid', 'options']);
  // 不正な options の値を結果に写さない
  const odd = measureThickness(ok, { threshold: { toString: () => 'x' } });
  assert.deepEqual([odd.status, typeof odd.threshold], ['invalid', 'number']);
});

test('面積ゼロの面は飛ばして degenerate に数える', () => {
  const m = box([0, 0, 0], [10, 10, 1]);
  m.v.push([5, 0, 0]); // 辺の上の点（一直線の面を作る）
  m.f.push([0, 0, 1], [0, 1, 8]);
  const r = measureThickness(m);
  assert.equal(r.triangles, 14);
  assert.equal(r.degenerate, 2);
  assert.equal(r.tested, 12);
  assert.equal(r.samples, 12);
  assert.ok(Math.abs(r.min - 1) < 1e-12);
});

// ---------------------------------------------------------------- 並び・番号・位置・向きによらない

test('面の並び・頂点の番号・面の中の頂点の巡回・平行移動・回転によらず、統計が許容内で同じ', () => {
  const shapes = [
    ['薄い壁の箱', hollow([40, 40, 40], [2, 2, 2], [39.6, 38, 38])],
    ['球殻', sphereShell(48, 24, 20, 18)],
    ['筒', tube(32, 20, 18, 30)],
  ];
  for (const [label, m] of shapes) {
    const want = measureThickness(m, { threshold: 1.99 });
    assert.equal(want.status, 'measured');
    // 面の並び替え: thinFaces は並べ替えた番号を元に戻すと同じ
    const perm = permutation(m.f.length, 7);
    const shuffled = measureThickness(shuffleFaces(m, perm), { threshold: 1.99, maxThinFaces: Infinity });
    assertSame(shuffled, want, 0, `${label}・面の並び`);
    assert.deepEqual(shuffled.thinFaces.map((i) => perm[i]).sort((a, b) => a - b), measureThickness(m, { threshold: 1.99, maxThinFaces: Infinity }).thinFaces);
    // 頂点の番号の付け替え（面の番号は同じ）
    const renamed = measureThickness(renumber(m, 11), { threshold: 1.99 });
    assertSame(renamed, want, 0, `${label}・頂点の番号`);
    assert.deepEqual(renamed.thinFaces, want.thinFaces);
    // 面の中の頂点の巡回（重心の足し算の順が変わるので丸めの範囲で）
    assertSame(measureThickness(rotateWithin(m), { threshold: 1.99 }), want, 1e-9, `${label}・巡回`);
    // 原点から遠い平行移動と、任意の回転
    const far = measureThickness(translate(m, [1e5, -2e5, 3e5]), { threshold: 1.99 });
    assertSame(far, want, 1e-6, `${label}・平行移動`);
    assert.deepEqual(far.thinFaces, want.thinFaces);
    assertSame(measureThickness(rotate(m, [0.3, -1.1, 2.0]), { threshold: 1.99 }), want, 1e-6, `${label}・回転`);
  }
});

test('間引く（面の数 > maxSamples）ときも、面の並び・頂点の番号によらず同じ面を選ぶ', () => {
  const m = sphereShell(48, 24, 20, 18);
  const options = { maxSamples: 300, threshold: 1.995, maxThinFaces: Infinity };
  const want = measureThickness(m, options);
  assert.equal(want.status, 'measured');
  assert.equal(want.samples, 300);
  assert.ok(want.tested > 300);
  const perm = permutation(m.f.length, 3);
  const got = measureThickness(renumber(shuffleFaces(m, perm), 5), options);
  assertSame(got, want, 0, '間引き');
  assert.deepEqual(got.thinFaces.map((i) => perm[i]).sort((a, b) => a - b), want.thinFaces);
  // 同じ入力は同じ結果
  assert.deepEqual(measureThickness(m, options), want);
});

// ---------------------------------------------------------------- 上限での打ち切り

test('計算量の上限で limited（measured にしない）。同じ入力・同じ上限なら同じ結果', () => {
  const m = sphereShell(48, 24, 20, 18);
  const full = measureThickness(m);
  assert.equal(full.status, 'measured');
  assert.equal(full.limited, false);
  assert.ok(full.work < THICKNESS_WORK_LIMIT);
  for (const workLimit of [0, 50, 5000, Math.floor(full.work / 2)]) {
    const a = measureThickness(m, { workLimit });
    assert.equal(a.status, 'limited', `workLimit ${workLimit}`);
    assert.equal(a.limited, true);
    assert.ok(a.samples < full.samples);
    assert.ok(a.work <= workLimit);
    assert.equal(a.samples, a.measured + a.misses + a.oblique + a.backfacing);
    if (a.measured === 0) assert.equal(a.min, null);
    else assert.ok(a.min >= full.min, '見た範囲の最小（全体の最小以上）');
    assert.deepEqual(measureThickness(m, { workLimit }), a);
  }
  // 上限ちょうどで終わる量なら measured
  assert.equal(measureThickness(m, { workLimit: full.work }).status, 'measured');
});

test('交差だらけの乱雑な三角形でも上限で止まる（limited）', () => {
  let s = 1;
  const rnd = () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const v = [];
  const f = [];
  for (let i = 0; i < 3000; i++) {
    const o = v.length;
    for (let j = 0; j < 3; j++) v.push([rnd() * 10, rnd() * 10, rnd() * 10]);
    f.push([o, o + 1, o + 2]);
  }
  const r = measureThickness({ v, f }, { workLimit: 100_000 });
  assert.equal(r.status, 'limited');
  assert.ok(r.samples < 3000);
});

// ---------------------------------------------------------------- 不正な入力

test('不正な入力は例外を出さず invalid（理由つき）', () => {
  const ok = box([0, 0, 0], [1, 1, 1]);
  const throwing = { f: ok.f };
  Object.defineProperty(throwing, 'v', { get() { throw new Error('読めない'); } });
  const proxyFaces = new Proxy(ok.f.slice(), { get(target, key) { if (key === '3') throw new Error('読めない'); return Reflect.get(target, key); } });
  const huge = [];
  huge.length = THICKNESS_MAX_TRIANGLES + 1;
  const cases = [
    [null, 'shape'], [42, 'shape'], [{ v: ok.v }, 'shape'], [{ v: 'x', f: [] }, 'shape'],
    [{ v: [], f: [] }, 'empty'],
    [{ v: ok.v, f: huge }, 'size'],
    [{ v: ok.v, f: [[0, 1, 8]] }, 'index'], [{ v: ok.v, f: [[0, 1, -1]] }, 'index'], [{ v: ok.v, f: [[0, 1, 1.5]] }, 'index'],
    [{ v: ok.v, f: [[0, 1]] }, 'face'], [{ v: ok.v, f: [null] }, 'face'],
    [{ v: [[0, 0, 0], [1, 0, NaN], [0, 1, 0]], f: [[0, 1, 2]] }, 'coordinate'],
    [{ v: [[0, 0, 0], [1, 0, Infinity], [0, 1, 0]], f: [[0, 1, 2]] }, 'coordinate'],
    [{ v: [[0, 0, 0], [1e7, 0, 0], [0, 1, 0]], f: [[0, 1, 2]] }, 'coordinate'],
    [{ v: [[0, 0, 0], [1, 0, '0'], [0, 1, 0]], f: [[0, 1, 2]] }, 'coordinate'],
    [{ v: [[0, 0, 0], [1, 0], [0, 1, 0]], f: [[0, 1, 2]] }, 'vertex'],
    [{ v: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], f: [[0, 1, 2], [0, 0, 1]] }, 'degenerate'],
    [throwing, 'read'], [{ v: ok.v, f: proxyFaces }, 'read'],
  ];
  for (const [mesh, code] of cases) {
    let r;
    assert.doesNotThrow(() => { r = measureThickness(mesh); }, code);
    assert.equal(r.status, 'invalid', code);
    assert.equal(r.reason.code, code);
    assert.equal(r.min, null);
    assert.deepEqual(r.thinFaces, []);
  }
  for (const options of [null, 'x', { threshold: NaN }, { threshold: 0 }, { threshold: -1 }, { threshold: Infinity }, { maxAngle: 0 }, { maxAngle: 91 },
    { maxSamples: 0 }, { maxSamples: 1.5 }, { workLimit: -1 }, { workLimit: '10' }, { maxThinFaces: -1 }]) {
    const r = measureThickness(ok, options);
    assert.equal(r.status, 'invalid', JSON.stringify(options));
    assert.equal(r.reason.code, 'options');
  }
  const throwingOptions = {};
  Object.defineProperty(throwingOptions, 'threshold', { get() { throw new Error('読めない'); } });
  assert.equal(measureThickness(ok, throwingOptions).reason.code, 'read');
});

test('入力を書き換えない（凍結した入力で動き、前後で同じ）', () => {
  for (const m of [box([0, 0, 0], [50, 30, 0.5]), hollow([40, 40, 40], [2, 2, 2], [39.6, 38, 38])]) {
    const before = JSON.stringify(m);
    const r = measureThickness(deepFreeze(m));
    assert.equal(r.status, 'measured');
    assert.ok(r.thinCount > 0);
    assert.equal(JSON.stringify(m), before);
  }
});
