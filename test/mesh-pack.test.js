// プロセス間でメッシュを渡すための詰め替え（shared/mesh/pack.js）。往復でビット単位で同じ値に戻ること、不正な入力の拒否。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PackedMeshError, packMesh, unpackMesh } from '../shared/mesh/pack.js';
import { blobMesh } from '../server/gen/mock.js';

/** 数の並びのビット列（Float64 の 8 バイトずつ）。-0 と 0、NaN の違いまで比べる。 */
const bits = (numbers) => Buffer.from(Float64Array.from(numbers).buffer);
const flat = (rows) => rows.flat();

test('往復: 座標はビット単位で同じ値、面の番号も同じ（-0・非正規化数・極端な値・丸めで変わりやすい値を含む）', () => {
  const extremes = [0, -0, Number.MIN_VALUE, -Number.MIN_VALUE, 2.2250738585072014e-308, Number.MAX_VALUE, -Number.MAX_VALUE, 0.1, 1 / 3, Math.PI * 1e-300, 1e300 / 7, 2 ** 53 + 2, -(2 ** -1074) * 3];
  const v = [];
  for (let i = 0; i < extremes.length; i++) v.push([extremes[i], extremes[(i + 1) % extremes.length], extremes[(i + 5) % extremes.length]]);
  const f = v.map((_, i) => [i, (i + 1) % v.length, (i + 2) % v.length]);
  for (const mesh of [{ v, f }, blobMesh(1), blobMesh(99, { around: 7, stacks: 4 })]) {
    const packed = packMesh(mesh);
    assert.ok(packed.v instanceof Float64Array && packed.f instanceof Uint32Array);
    assert.equal(packed.v.length, 3 * mesh.v.length);
    assert.equal(packed.f.length, 3 * mesh.f.length);
    const back = unpackMesh(packed);
    assert.equal(Buffer.compare(bits(flat(back.v)), bits(flat(mesh.v))), 0);
    assert.deepEqual(back.f, mesh.f);
    // 往復した値の 1 つずつ（Object.is で -0 を区別する）
    back.v.forEach((p, i) => p.forEach((x, k) => assert.ok(Object.is(x, mesh.v[i][k]), `v[${i}][${k}]`)));
    // 詰め直しても同じバイト列
    const again = packMesh(back);
    assert.equal(Buffer.compare(Buffer.from(again.v.buffer), Buffer.from(packed.v.buffer)), 0);
    assert.equal(Buffer.compare(Buffer.from(again.f.buffer), Buffer.from(packed.f.buffer)), 0);
  }
});

test('unpack は入力を書き換えず、新しい配列を返す。空のメッシュも往復できる', () => {
  const packed = packMesh(blobMesh(3, { around: 5, stacks: 3 }));
  const copy = { v: packed.v.slice(), f: packed.f.slice() };
  const mesh = unpackMesh(packed);
  mesh.v[0][0] = 12345;
  mesh.f[0][0] = 7;
  assert.deepEqual(packed, copy);
  assert.deepEqual(unpackMesh(packMesh({ v: [], f: [] })), { v: [], f: [] });
});

test('unpack は不正な形を固定の文言で拒否する（長さ・NaN・Infinity・範囲外の番号・型違い・余分な項目）', () => {
  const good = packMesh({ v: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], f: [[0, 1, 2]] });
  const cases = {
    null: null,
    undefined,
    number: 5,
    array: [good.v, good.f],
    noF: { v: good.v },
    extraKey: { ...good, n: 1 },
    vLength: { v: new Float64Array(8), f: good.f },
    fLength: { v: good.v, f: new Uint32Array(4) },
    nan: { v: Float64Array.of(0, 0, 0, 1, NaN, 0, 0, 1, 0), f: good.f },
    infinity: { v: Float64Array.of(0, 0, 0, 1, 0, 0, 0, Infinity, 0), f: good.f },
    indexOut: { v: good.v, f: Uint32Array.of(0, 1, 3) },
    indexHuge: { v: good.v, f: Uint32Array.of(0, 1, 0xffffffff) },
    float32: { v: Float32Array.from(good.v), f: good.f },
    plainArrays: { v: [...good.v], f: [...good.f] },
    int32Faces: { v: good.v, f: Int32Array.from(good.f) },
    float64Faces: { v: good.v, f: Float64Array.from(good.f) },
    bufferAsV: { v: Buffer.from(good.v.buffer), f: good.f },
  };
  for (const [name, input] of Object.entries(cases)) {
    assert.throws(() => unpackMesh(input), (error) => error instanceof PackedMeshError && error.message === '詰め替えたメッシュの形が不正です。', name);
  }
  // 頂点が 0 で面がある
  assert.throws(() => unpackMesh({ v: new Float64Array(0), f: Uint32Array.of(0, 0, 0) }), PackedMeshError);
});

test('pack も形の違うメッシュを拒否する（送る側の誤りを早く見つける）', () => {
  for (const bad of [null, { v: [[0, 0]], f: [] }, { v: [[0, 0, NaN]], f: [] }, { v: [[0, 0, 0]], f: [[0, 0, 1]] }, { v: [[0, 0, 0]], f: [[0, 0, -1]] }, { v: [[0, 0, 0]], f: [[0, 0, 0.5]] }, { v: [[0, 0, '1']], f: [] }]) {
    assert.throws(() => packMesh(bad), PackedMeshError, JSON.stringify(bad));
  }
});
