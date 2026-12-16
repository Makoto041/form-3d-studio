// 外部から入ってくるメッシュの固定コーパス（test/fixtures/intake/）の回帰試験。
// 自前の書き出しの読み戻しではなく、外部の道具が出しそうな書式のゆれ（CRLF・指数表記・BOM・属性バイト・負の添字・
// 節点の変換・添字の幅など）を、固定したファイルで確かめる。ファイルは make.mjs が手で組み立てたもの（外部の取得物ではない）。
//
// 期待値は、ファイルを作った式から独立に、ここで寸法から計算する（読み取りの出力を写さない）。
//   箱 a×b×c: 体積 = a·b·c、頂点 8、三角形 12
//   角柱: 体積 = 輪郭の面積 × 厚さ（L 字は 30×10 と 10×15 の長方形の和、穴の板は外形から穴を引く）
//   節点つき GLB: 局所の箱に 拡大 → 回転 → 平行移動 を手で当てた外寸（コメントに式）
// 読み取りが返す座標の単位は「読んだ数値そのまま」（mm への換算は asset.js の操作）。GLB は Y 上を Z 上へ直す。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { MeshInputError, parseMesh } from '../shared/mesh/formats.js';
import { checkMesh } from '../shared/mesh/check.js';
import { toGlb, toStl } from '../shared/geometry/export.js';
import { to3mf } from '../shared/geometry/threemf.js';
import { build } from './fixtures/intake/make.mjs';
import { read3mf } from './zip.js';

const DIR = fileURLToPath(new URL('./fixtures/intake/', import.meta.url));
const load = (name) => new Uint8Array(readFileSync(join(DIR, name)));
const close = (actual, expected, relative = 1e-9, message = '') => {
  assert.ok(Math.abs(actual - expected) <= relative * Math.max(1, Math.abs(expected)), `${message} 期待 ${expected}、実際 ${actual}`);
};
const closeAll = (actual, expected, relative, message) => {
  assert.equal(actual.length, expected.length, message);
  expected.forEach((x, k) => close(actual[k], x, relative, `${message}[${k}]`));
};

// 閉じた 1 つの立体の既定値
const SOLID = { closed: true, watertight: true, shells: 1, components: 1, boundaryEdges: 0, degenerate: 0 };

// ---------------------------------------------------------------- 読めるもの: 期待値の表

const BOX = 20 * 10 * 5; // 箱 20 × 10 × 5
const L_AREA = 30 * 10 + 10 * 15; // L 字: 横の腕 30×10 と、縦の腕 10×15（重ならない部分）
const HOLE_AREA = 40 * 40 - 10 * 10; // 穴の板: 外形 40×40 − 穴 10×10

const READABLE = [
  {
    file: 'ascii-box-crlf.stl', format: 'stl', vertices: 8, triangles: 12, dims: [20, 10, 5], min: [0, 0, 0], volume: BOX,
    ...SOLID, // ASCII（CRLF・インデントはタブ・指数部 3 桁の指数表記・名前に空白）
  },
  {
    file: 'ascii-two-shells-bom.stl', format: 'stl', vertices: 16, triangles: 24, dims: [35, 10, 10], min: [0, 0, 0], volume: 10 ** 3 + 5 ** 3,
    ...SOLID, shells: 2, components: 2, // 先頭に BOM、法線は省略せず 0（法線は使わない）、離れた 2 つの殻
  },
  {
    file: 'bin-box-solid-header.stl', format: 'stl', vertices: 8, triangles: 12, dims: [20, 10, 5], min: [-10, -5, 0], volume: BOX,
    ...SOLID, // バイナリだがヘッダーが "solid" で始まる・属性バイトが 0 でない（大きさで見分ける）
  },
  {
    file: 'bin-lplate.stl', format: 'stl', vertices: 12, triangles: 20, dims: [30, 25, 4], min: [0, 0, 0], volume: L_AREA * 4,
    ...SOLID, // 法線がすべて 0、ヘッダーが空
  },
  {
    file: 'bin-plate-hole.stl', format: 'stl', vertices: 16, triangles: 32, dims: [40, 40, 3], min: [0, 0, 0], volume: HOLE_AREA * 3,
    ...SOLID, // 穴の開いた板（輪が 2 つある立体でも閉じていて体積が正）
  },
  {
    file: 'bin-open-box.stl', format: 'stl', vertices: 8, triangles: 10, dims: [10, 10, 10], min: [0, 0, 0], volume: null,
    closed: false, watertight: false, shells: null, components: 1, boundaryEdges: 4, degenerate: 0, // 上面を欠く: 縁の 4 辺が開く
  },
  {
    // 閉じた箱 20×10×5 に、一直線上の 3 点の面が表裏 1 組（辺は対で閉じる）と、3 点とも同じ位置の面が 1 枚
    // 頂点: 8 + 3（一直線）+ 1（同じ位置の 3 点は 1 つにまとまる）、三角形: 12 + 2 + 1
    file: 'bin-degenerate.stl', format: 'stl', vertices: 12, triangles: 15, dims: [40, 10, 5], min: [0, 0, 0], volume: BOX,
    closed: true, watertight: false, shells: 3, components: 3, boundaryEdges: 0, degenerate: 3,
  },
  {
    file: 'lplate-hexagon-negative.obj', format: 'obj', vertices: 12, triangles: 20, dims: [30, 25, 4], min: [0, 0, 0], volume: L_AREA * 4,
    ...SOLID, // 凹んだ六角形の面 2 枚（各 4 三角形）+ 四角形 6 枚（各 2 三角形）= 20。負の添字、v に頂点色つき
  },
  {
    file: 'two-objects-negative.obj', format: 'obj', vertices: 16, triangles: 24, dims: [35, 10, 10], min: [0, 0, 0], volume: 10 ** 3 + 5 ** 3,
    ...SOLID, shells: 2, components: 2, // o が 2 つ（三角形の箱と四角形の箱）、それぞれ直前に書いた頂点への負の添字、最後の行に改行なし
  },
  {
    // 局所の箱 2×1×3 → 拡大 [5,10,10] で x[0,10] y[0,10] z[0,30] → Y 軸まわり 90 度（x'=z, z'=-x）で x[0,30] y[0,10] z[-10,0]
    // → 平行移動 [100,5,0] で x[100,130] y[5,15] z[-10,0] → アプリの座標（x, -z, y）へ: x[100,130] y[0,10] z[5,15]
    file: 'nodes-box.glb', format: 'glb', vertices: 8, triangles: 12, dims: [30, 10, 10], min: [100, 0, 5], volume: (2 * 5) * (1 * 10) * (3 * 10),
    ...SOLID, relative: 1e-9,
  },
  {
    // 添字なし（面ごとに 3 頂点 = 36 頂点）は、同じ位置の頂点を 1 つにまとめて 8 頂点になる。単位はメートルのまま（20 mm → 0.02）。
    // 箱 x 0.02 × y（上）0.005 × z 0.01 → アプリは Z 上: 外寸 [0.02, 0.01, 0.005]、y = -z なので min の y は -0.01
    file: 'nonindexed-box.glb', format: 'glb', vertices: 8, triangles: 12, dims: [0.02, 0.01, 0.005], min: [0, -0.01, 0], volume: 0.02 * 0.005 * 0.01,
    ...SOLID, relative: 1e-6, // float32 の丸め
  },
  {
    // 箱 10（16 ビット添字）+ L 字の板（32 ビット添字、x へ +50）。L 字の局所は (30, 25, 4) = (x, y, z) なので、
    // アプリでは x[50,80]、y = -z で [-4,0]、z = y で [0,25]。箱は x[0,10] y[-10,0] z[0,10]。合わせて x 80、y 10、z 25。
    file: 'two-meshes-16-32bit.glb', format: 'glb', vertices: 20, triangles: 32, dims: [80, 10, 25], min: [0, -10, 0], volume: 10 ** 3 + L_AREA * 4,
    ...SOLID, shells: 2, components: 2, relative: 1e-9,
  },
];

for (const c of READABLE) {
  test(`コーパス（読める）: ${c.file} の形式・頂点数・面数・外寸・体積・閉じているか`, () => {
    const parsed = parseMesh(load(c.file));
    assert.equal(parsed.format, c.format);
    assert.deepEqual(parsed.notes, [], '読み飛ばしの注記が出ていない（全部の頂点と面を使った）');
    const check = checkMesh(parsed.mesh);
    const relative = c.relative ?? 1e-9;
    assert.equal(check.vertices, c.vertices, '頂点数');
    assert.equal(check.triangles, c.triangles, '面数');
    closeAll(check.dimensions, c.dims, relative, '外寸');
    closeAll(check.min, c.min, relative, '最小の角');
    if (c.volume === null) assert.equal(check.volume, null, '開いたメッシュの体積は数を出さない');
    else close(check.volume, c.volume, relative, '体積');
    for (const key of ['closed', 'watertight', 'shells', 'components', 'boundaryEdges', 'degenerate']) assert.equal(check[key], c[key], key);
    assert.equal(check.unusedVertices, 0);
    assert.equal(check.misorientedEdges, 0, '面の向きがそろっている');
    assert.equal(check.nonManifoldEdges, 0);
  });
}

// ---------------------------------------------------------------- 現状の挙動（仕様は未決定）

test('コーパス（現状の挙動・仕様は未決定）: OBJ の Y 上は Z 上へ直さない。GLB は直す', () => {
  // OBJ の座標軸の向きは規約が一定でない（Y 上が多い）が、いまの読み取りは数値をそのまま x, y, z として読む。
  // 箱 20 (x) × 5 (y) × 10 (z) は、そのまま外寸 [20, 5, 10]（Z が上なら高さ 10）になる。仕様が決まったらこの期待値を変える。
  const obj = parseMesh(load('box-yup-quads-vtvn.obj'));
  assert.equal(obj.format, 'obj');
  const check = checkMesh(obj.mesh);
  closeAll(check.dimensions, [20, 5, 10], 1e-9, 'OBJ の外寸（軸を入れ替えない）');
  close(check.volume, 20 * 5 * 10);
  assert.equal(check.vertices, 8);
  assert.equal(check.triangles, 12, '四角形 6 枚 → 三角形 12 枚');
  assert.equal(check.watertight, true);
  assert.deepEqual(obj.notes, []);
  // 同じ「Y が上の箱」を GLB で読むと、Z 上へ回す（箱の y 5 が高さ = z になる）。形式によって軸の扱いが違う。
  const glb = checkMesh(parseMesh(load('nonindexed-box.glb')).mesh);
  assert.ok(glb.dimensions[2] < glb.dimensions[1], 'GLB は Y（0.005）が高さ（z）へ回る');
});

test('コーパス（現状の挙動・仕様は未決定）: 末尾に 1 バイトの NUL がある ASCII STL・CR だけの改行でコメントから始まる OBJ は、形式を決められず拒否する', () => {
  const rejected = (name) => {
    try { parseMesh(load(name)); } catch (error) { assert.ok(error instanceof MeshInputError); return error.code; }
    return 'no-error';
  };
  // 一部の書き出しは ASCII の末尾に NUL を足す。facet の外の語として「読めない語」になり、全体を拒否する。
  assert.equal(rejected('undecided-ascii-trailing-nul.stl'), 'malformed');
  // 読み取り本体は CR だけの改行を読める（コメントなしなら読める）が、形式の判定の正規表現（formats.js の detectMeshFormat）は
  // 先頭のコメントを \n までと決めているので、CR だけの改行で「コメントから始まる」OBJ は unknown_format になる。
  assert.equal(rejected('undecided-obj-cr-comment.obj'), 'unknown_format');
  const withoutComment = new TextEncoder().encode('v 0 0 0\rv 1 0 0\rv 0 1 0\rf 1 2 3\r');
  assert.equal(parseMesh(withoutComment).mesh.f.length, 1);
});

test('コーパス（現状の挙動・仕様は未決定）: ヘッダーが "solid" のバイナリ STL が途中で切れると、ASCII として読んで「三角形がない」で拒否する', () => {
  // 拒否はされる（安全側）が、理由は「切れている」ではなく empty。ヘッダーが solid でなければ unknown_format になる。
  assert.equal(codeOf(load('reject-bin-truncated-solid-header.stl')), 'empty');
  assert.equal(codeOf(load('reject-bin-truncated.stl')), 'unknown_format');
});

function codeOf(bytes) {
  try { parseMesh(bytes); } catch (error) {
    assert.ok(error instanceof MeshInputError, `MeshInputError ではない: ${error?.stack}`);
    assert.ok(typeof error.message === 'string' && error.message.length > 0);
    return error.code;
  }
  return 'no-error';
}

// ---------------------------------------------------------------- 拒否されるもの: エラーのコード

const REJECTED = [
  ['reject-ascii-empty.stl', 'empty', '三角形のない solid'],
  ['reject-ascii-nan.stl', 'malformed', 'ASCII の nan は数値として読めず、書式の誤りになる（バイナリの NaN は not_finite で、コードが分かれる。現状の挙動）'],
  ['reject-ascii-truncated.stl', 'malformed', 'facet の途中で切れた'],
  ['reject-bin-nan.stl', 'not_finite', 'バイナリの NaN'],
  ['reject-bin-infinity.stl', 'not_finite', 'バイナリの Infinity'],
  ['reject-bin-truncated.stl', 'unknown_format', '三角形の数と大きさが合わない（途中で切れた）'],
  ['reject-bin-trailing-bytes.stl', 'unknown_format', '末尾に余分なバイト（大きさが合わない）'],
  ['reject-bin-zero-triangles.stl', 'empty', '三角形 0 枚のバイナリ STL（84 バイト）'],
  ['reject-obj-index-range.obj', 'index_out_of_range', '正の添字が頂点数を超える'],
  ['reject-obj-negative-range.obj', 'index_out_of_range', '負の添字が頂点数を超える'],
  ['reject-obj-infinity.obj', 'not_finite', 'Infinity'],
  ['reject-obj-truncated.obj', 'malformed', '最後の面が途中で切れた（頂点 2 つ）'],
  ['reject-obj-no-faces.obj', 'empty', '面が 0 枚'],
  ['reject-glb-draco.glb', 'unsupported', 'KHR_draco_mesh_compression が必須'],
  ['reject-glb-truncated.glb', 'malformed', '途中で切れた（記録された長さと合わない）'],
  ['reject-glb-index-range.glb', 'index_out_of_range', '添字が頂点数を超える'],
  ['reject-glb-nan.glb', 'not_finite', 'float の位置が NaN'],
  ['reject-unknown.ply', 'unknown_format', '対応しない形式（PLY）'],
];

for (const [file, expected, reason] of REJECTED) {
  test(`コーパス（拒否）: ${file} は ${expected}（${reason}）`, () => {
    assert.equal(codeOf(load(file)), expected);
  });
}

test('コーパス（拒否）: 切れたファイルは、どの長さで切っても例外は MeshInputError だけ。バイナリ（STL / GLB）は一部だけ読んだ結果を返さない（ASCII STL は判定していない: 未検出の既知の不具合）', () => {
  for (const file of ['nodes-box.glb', 'bin-plate-hole.stl', 'ascii-box-crlf.stl', 'two-meshes-16-32bit.glb']) {
    const bytes = load(file);
    // 全体の長さの 5% ごと（ASCII は行の途中も含む）。切った位置が偶然ちょうど終わりになる 100% は含めない。
    for (let at = 0; at < bytes.length; at += Math.ceil(bytes.length / 20)) {
      const cut = bytes.slice(0, at);
      let result = 'parsed';
      try { parseMesh(cut); } catch (error) {
        assert.ok(error instanceof MeshInputError, `${file} を ${at} バイトで切ると ${error?.name}: ${error?.message}`);
        result = error.code;
      }
      // バイナリ（STL / GLB）の切れたものは必ず拒否する。ASCII STL は facet の境目で切れると、読めた分だけの正しい形に見えうる。
      // これは正しい挙動として固定していない（ここでは判定しない）。未閉鎖の solid は全体を拒否する方針（FORM-INTAKE-TRUNCATION-01）で、是正と回帰試験は別の PR で入れる。
      if (!file.endsWith('.stl') || file.startsWith('bin-')) assert.notEqual(result, 'parsed', `${file} を ${at} バイトで切ったのに読めた`);
    }
  }
});

// ---------------------------------------------------------------- フィクスチャ自身の確認

test('コーパス: 再生成するとバイト単位で同じ。余分なファイルがなく、1 つ 8KB 以下', () => {
  const built = build();
  const onDisk = readdirSync(DIR).filter((name) => name !== 'make.mjs' && !name.startsWith('.'));
  assert.deepEqual(onDisk.sort(), [...built.keys()].sort(), '置いてあるファイルと make.mjs の出力が同じ一覧');
  for (const [name, bytes] of built) {
    assert.ok(Buffer.from(bytes).equals(readFileSync(join(DIR, name))), `${name} が make.mjs の出力と違う`);
    assert.ok(statSync(join(DIR, name)).size <= 8 * 1024, `${name} が大きすぎる`);
  }
  assert.deepEqual([...build().entries()].map(([n, b]) => [n, Buffer.from(b).toString('hex')]), [...built.entries()].map(([n, b]) => [n, Buffer.from(b).toString('hex')]), '2 回作っても同じ');
});

test('コーパス: 各ファイルが、書式のゆれとして主張する中身を実際に持つ', () => {
  const text = (name) => Buffer.from(load(name)).toString('latin1');
  // ASCII STL（CRLF・指数表記・名前に空白・タブのインデント）
  const crlf = text('ascii-box-crlf.stl');
  assert.ok(crlf.startsWith('solid my box part v2\r\n'));
  assert.ok(!/[^\r]\n/.test(crlf), '改行はすべて CRLF');
  assert.match(crlf, /vertex 2\.000000e\+001 /);
  assert.match(crlf, /\r\n\t\touter loop/);
  assert.deepEqual([...load('ascii-two-shells-bom.stl').subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  // バイナリ STL
  const solid = load('bin-box-solid-header.stl');
  assert.equal(Buffer.from(solid.subarray(0, 5)).toString(), 'solid');
  const view = new DataView(solid.buffer, solid.byteOffset, solid.byteLength);
  assert.equal(solid.length, 84 + 50 * view.getUint32(80, true));
  assert.notEqual(view.getUint16(84 + 48, true), 0, '属性バイトが 0 でない');
  // OBJ
  const obj = text('box-yup-quads-vtvn.obj');
  assert.match(obj, /^f \d+\/\d+\/\d+ \d+\/\d+\/\d+ \d+\/\d+\/\d+ \d+\/\d+\/\d+$/m);
  assert.match(obj, /^vt /m);
  assert.match(obj, /^vn /m);
  assert.match(obj, /^mtllib /m);
  assert.equal((obj.match(/^o /gm) ?? []).length, 2);
  assert.ok((obj.match(/^g /gm) ?? []).length >= 2);
  assert.match(text('lplate-hexagon-negative.obj'), /^f -\d+ -\d+ -\d+ -\d+ -\d+ -\d+$/m);
  assert.ok(!text('two-objects-negative.obj').endsWith('\n'));
  // GLB（節点の変換・添字の幅）
  const gltf = (name) => {
    const bytes = load(name);
    const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true);
    return JSON.parse(Buffer.from(bytes.subarray(20, 20 + length)).toString('utf8'));
  };
  const nodes = gltf('nodes-box.glb');
  assert.ok(nodes.nodes[0].translation && nodes.nodes[0].rotation && nodes.nodes[1].scale);
  assert.equal(gltf('nonindexed-box.glb').meshes[0].primitives[0].indices, undefined);
  const two = gltf('two-meshes-16-32bit.glb');
  assert.equal(two.meshes.length, 2);
  assert.deepEqual(two.accessors.filter((a) => a.type === 'SCALAR').map((a) => a.componentType), [5123, 5125]);
});

// ---------------------------------------------------------------- 書き出し → 読み戻し

/** 3 つの寸法・体積・シェル数が保たれるか。expected は読み込んだ直後の検査（mm 扱い）。倍率は書き出しの単位の違い。 */
function sameShape(after, before, scale, relative) {
  assert.equal(after.watertight, true);
  assert.equal(after.shells, before.shells);
  assert.equal(after.triangles, before.triangles);
  closeAll(after.dimensions, before.dimensions.map((x) => x * scale), relative, '外寸');
  close(after.volume, before.volume * scale ** 3, relative, '体積');
}

test('コーパス（書き出し → 読み戻し）: 穴の開いた板（バイナリ STL から）を STL に書いて読み直すと、外寸・体積・面数が同じ', () => {
  const before = checkMesh(parseMesh(load('bin-plate-hole.stl')).mesh);
  const again = parseMesh(new Uint8Array(toStl(parseMesh(load('bin-plate-hole.stl')).mesh)));
  assert.equal(again.format, 'stl');
  sameShape(checkMesh(again.mesh), before, 1, 1e-9);
  // 期待値は式から: 40 × 40 × 3 の板から 10 × 10 の穴
  close(checkMesh(again.mesh).volume, (40 * 40 - 10 * 10) * 3);
});

test('コーパス（書き出し → 読み戻し）: L 字の板（凹んだ六角形の OBJ から）を GLB に書いて読み直すと、メートルに直った外寸・体積になる', () => {
  const mesh = parseMesh(load('lplate-hexagon-negative.obj')).mesh;
  const before = checkMesh(mesh);
  const again = parseMesh(new Uint8Array(toGlb(mesh)));
  assert.equal(again.format, 'glb');
  // GLB は m で書かれる: 30 × 25 × 4 mm → 0.030 × 0.025 × 0.004、体積 1800 mm³ → 1.8e-6 m³。軸（Z 上）は元のまま戻る。
  const after = checkMesh(again.mesh);
  sameShape(after, before, 1 / 1000, 1e-6);
  closeAll(after.dimensions, [0.03, 0.025, 0.004], 1e-6, '外寸（m）');
  close(after.volume, 1800 / 1e9, 1e-6, '体積（m³）');
});

test('コーパス（書き出し → 読み戻し）: 離れた 2 つの殻（ASCII STL から）を 3MF に書いて読み直すと、mm のまま 2 つの殻・同じ体積', async () => {
  const mesh = parseMesh(load('ascii-two-shells-bom.stl')).mesh;
  const threemf = read3mf(await to3mf([{ name: 'two shells', mesh }]));
  assert.match(threemf.xml, /unit="millimeter"/);
  assert.equal(threemf.objects.length, 1);
  const after = checkMesh(threemf.objects[0].mesh);
  sameShape(after, checkMesh(mesh), 1, 1e-9);
  assert.equal(after.shells, 2);
  close(after.volume, 10 ** 3 + 5 ** 3);
  closeAll(after.dimensions, [35, 10, 10], 1e-9, '外寸');
});
