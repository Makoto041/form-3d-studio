import test from 'node:test';
import assert from 'node:assert/strict';
import { SHAPES, SHAPE_TYPES } from '../shared/shapes/index.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { toGlb, toStl } from '../shared/geometry/export.js';
import { estimateMinWall } from '../shared/shapes/planter.js';

const planter = SHAPES.planter;

test('鉢カバー: 試作 01 のエンジンと同じ体積・面数になる（回帰）', () => {
  // 期待値は移行前の model.js が出力した値。
  const cases = [
    [planter.defaults, 359239.9115688968, 77568],
    [{ ...planter.defaults, ribs: 0 }, 361391.1798907778, 77568],
    [{ ...planter.defaults, diameter: 240, height: 240, ribs: 48, depth: 8, twist: -60 }, 510762.7755488144, 116352],
    [{ ...planter.defaults, diameter: 70, height: 50, wall: 5, depth: 8, taper: 25 }, 47529.925001433585, 77568],
  ];
  for (const [params, volume, triangles] of cases) {
    const r = inspectMesh(planter.build(params, 'export'));
    assert.ok(r.valid);
    assert.equal(r.triangles, triangles);
    assert.ok(Math.abs(r.volume - volume) < 1e-6, `volume ${r.volume} != ${volume}`);
    assert.ok(Math.abs(r.dimensions[2] - params.height) < 1e-7);
    assert.ok(r.dimensions[0] <= params.diameter + 1e-6);
  }
});

test('全形状: 既定値・プリセット・各パラメータの上下限で閉じた正しいメッシュになる', () => {
  for (const type of SHAPE_TYPES) {
    const shape = SHAPES[type];
    const candidates = [shape.defaults, ...shape.presets.map((p) => ({ ...shape.defaults, ...p.params }))];
    for (const field of shape.fields) {
      candidates.push({ ...shape.defaults, [field.key]: field.min }, { ...shape.defaults, [field.key]: field.max });
    }
    let built = 0;
    for (const params of candidates) {
      if (shape.constraint(params)) continue; // 成立しない組み合わせは入力検証で弾かれる
      for (const quality of ['preview', 'export']) {
        const r = inspectMesh(shape.build(params, quality));
        assert.ok(r.valid, `${type} ${quality} ${JSON.stringify(params)} -> ${JSON.stringify({ e: r.invalidEdges, d: r.degenerate, v: r.volume })}`);
        assert.ok(Math.abs(r.dimensions[2] - params.height) < 1e-6);
      }
      built++;
    }
    assert.ok(built >= shape.fields.length, `${type}: 検証できた組み合わせが少なすぎる`);
  }
});

test('全形状: 決定論的な乱数で振った有効パラメータがすべて正しいメッシュになる', () => {
  let seed = 12345;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  for (const type of SHAPE_TYPES) {
    const shape = SHAPES[type];
    let built = 0;
    for (let i = 0; i < 60; i++) {
      const params = {};
      for (const f of shape.fields) {
        const steps = Math.round((f.max - f.min) / f.step);
        params[f.key] = Number((f.min + Math.round(random() * steps) * f.step).toFixed(3));
      }
      if (shape.constraint(params)) continue;
      const r = inspectMesh(shape.build(params, 'preview'));
      assert.ok(r.valid, `${type} ${JSON.stringify(params)}`);
      built++;
    }
    assert.ok(built >= 15, `${type}: 有効な組み合わせが ${built} 件しかない`);
  }
});

test('外寸: トレーは 幅×奥行×高さ、受け皿は 外径×高さ に一致する', () => {
  const tray = inspectMesh(SHAPES.tray.build({ ...SHAPES.tray.defaults, width: 200, depth: 90, height: 22 }));
  assert.deepEqual(tray.dimensions.map((d) => Math.round(d * 1000) / 1000), [200, 90, 22]);
  const saucer = inspectMesh(SHAPES.saucer.build({ ...SHAPES.saucer.defaults, diameter: 150, height: 20 }));
  assert.deepEqual(saucer.dimensions.map((d) => Math.round(d * 1000) / 1000), [150, 150, 20]);
});

test('検査: 穴の開いたメッシュ・裏返った面を検出する', () => {
  const mesh = SHAPES.saucer.build(SHAPES.saucer.defaults, 'preview');
  const open = { v: mesh.v, f: mesh.f.slice(1) };
  assert.equal(inspectMesh(open).closed, false);
  const flipped = { v: mesh.v, f: [[...mesh.f[0]].reverse(), ...mesh.f.slice(1)] };
  assert.equal(inspectMesh(flipped).valid, false);
  const degenerate = { v: mesh.v, f: [...mesh.f, [0, 0, 1]] };
  assert.ok(inspectMesh(degenerate).degenerate >= 1);
});

test('検査: 受け皿の縁の開きがオーバーハング角として現れる', () => {
  const r = inspectMesh(SHAPES.saucer.build({ ...SHAPES.saucer.defaults, flare: 40 }));
  assert.ok(Math.abs(r.maxOverhangDeg - 40) < 0.5, String(r.maxOverhangDeg));
  assert.equal(r.overhangArea, 0);
  const straight = inspectMesh(SHAPES.saucer.build({ ...SHAPES.saucer.defaults, flare: 0 }));
  assert.ok(straight.maxOverhangDeg < 0.01);
});

test('実効肉厚の推定: 模様なしは設定値に近く、深いねじれ模様では薄くなる', () => {
  const plain = estimateMinWall({ ...planter.defaults, ribs: 0, depth: 0, twist: 0, taper: 0 });
  assert.ok(Math.abs(plain - planter.defaults.wall) < 1e-6);
  const deep = estimateMinWall({ ...planter.defaults, ribs: 48, depth: 8, twist: 60 });
  assert.ok(deep < planter.defaults.wall * 0.8, String(deep));
});

test('STL: バイナリ形式の長さ・面数・単位法線が正しい', () => {
  const mesh = SHAPES.tray.build(SHAPES.tray.defaults);
  const stl = toStl(mesh);
  assert.equal(stl.byteLength, 84 + 50 * mesh.f.length);
  const view = new DataView(stl);
  assert.equal(view.getUint32(80, true), mesh.f.length);
  const n = [view.getFloat32(84, true), view.getFloat32(88, true), view.getFloat32(92, true)];
  assert.ok(Math.abs(Math.hypot(...n) - 1) < 1e-5);
});

test('GLB: ヘッダー・JSON チャンク・バッファ長が glTF 2.0 として整合する', () => {
  const mesh = SHAPES.saucer.build(SHAPES.saucer.defaults, 'preview');
  const glb = toGlb(mesh, { color: '#788a6e', name: '受け皿' });
  const view = new DataView(glb);
  assert.equal(view.getUint32(0, true), 0x46546c67);
  assert.equal(view.getUint32(4, true), 2);
  assert.equal(view.getUint32(8, true), glb.byteLength);
  const jsonLength = view.getUint32(12, true);
  assert.equal(jsonLength % 4, 0);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLength)));
  assert.equal(json.asset.version, '2.0');
  assert.equal(json.accessors[0].count, mesh.f.length * 3);
  assert.equal(json.buffers[0].byteLength, mesh.f.length * 3 * 12 * 2);
  assert.equal(view.getUint32(20 + jsonLength, true), json.buffers[0].byteLength);
  assert.equal(glb.byteLength, 28 + jsonLength + json.buffers[0].byteLength);
  // メートル・Y 上向きへ変換されている（高さ 18mm → Y 方向 0.018m）
  assert.ok(Math.abs(json.accessors[0].max[1] - json.accessors[0].min[1] - 0.018) < 1e-6);
  assert.equal(json.meshes[0].name, '受け皿');
});

test('鉢カバー: 高さ 240mm のプレビューで NaN にならない（試作 01 の潜在バグの回帰）', () => {
  // 旧エンジンは t = z / height が誤差で 1 を超え、(1 - t) ** 1.7 が NaN になっていた。
  const r = inspectMesh(planter.build({ ...planter.defaults, height: 240 }, 'preview'));
  assert.ok(r.valid);
  assert.ok(Number.isFinite(r.volume));
});
