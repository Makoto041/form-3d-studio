// 取り込み（不信入力）: 途中で切れたファイルを、読めた分だけの形として受け取らない（部分的な成功にしない）。
// - ASCII STL: endsolid で閉じていない solid は、facet の境目で切れて閉じた殻が残る場合も含めて、ファイル全体を拒否する。
//   solid … endsolid の対応の破損（入れ子・対応の無い endsolid・solid の外の facet）も拒否する。
// - OBJ: 終わりの印が無いので、文の境目で切れたものは見分けられない。見分けられる切れ方（面の中で終わり方のそろわない / で終わる頂点の指定、
//   続く行の無い行末の \）だけを拒否する。
// 入力は試験の中で文字列として組み立てる（試験用のファイルは置かない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { MESH_LIMITS, MeshInputError, parseMesh } from '../shared/mesh/formats.js';
import { checkMesh } from '../shared/mesh/check.js';
import { toStl } from '../shared/geometry/export.js';
import { buildMesh, defaultSpec } from '../shared/spec.js';

const encode = (text) => new TextEncoder().encode(text);
const failure = (bytes) => {
  try { parseMesh(bytes); } catch (error) {
    assert.ok(error instanceof MeshInputError, `MeshInputError ではない: ${error?.stack}`);
    return error;
  }
  return null;
};

// 閉じた四面体（面は外向き）。dx だけ X にずらす。
const tetra = (dx = 0) => ({
  v: [[dx, 0, 0], [dx + 1, 0, 0], [dx, 1, 0], [dx, 0, 1]],
  f: [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]],
});
// 離れた 2 つの四面体（殻 2 つ）
const twoTetra = () => {
  const a = tetra(0);
  const b = tetra(5);
  return { v: [...a.v, ...b.v], f: [...a.f, ...b.f.map((t) => t.map((i) => i + 4))] };
};
// 1 辺 2 の立方体（閉じていて、面は外向き）
const cube = () => ({
  v: [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0], [0, 0, 2], [2, 0, 2], [2, 2, 2], [0, 2, 2]],
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});

/** メッシュの facet の文字列（1 つずつ。末尾は改行）。法線は書式だけ（読み手は使わない）。 */
const facets = (mesh, { eol = '\n', normal = 'facet normal 0 0 0' } = {}) => mesh.f.map((t) => [
  normal, ' outer loop', ...t.map((i) => `  vertex ${mesh.v[i].join(' ')}`), ' endloop', 'endfacet',
].join(eol) + eol);
const asciiStl = (mesh, { name = 't', eol = '\n', end = name } = {}) => `solid ${name}${eol}${facets(mesh, { eol }).join('')}endsolid ${end}${eol}`.replace(/ \n/g, '\n').replace(/ \r/g, '\r');

/** 読み取った形を、位置の組で比べられる形にする（頂点の番号の付け方によらない）。 */
const triangles = (mesh) => mesh.f.map((t) => t.map((i) => mesh.v[i].join(',')).join(' ')).sort();

const assertUnclosed = (bytes, label) => {
  const error = failure(bytes);
  assert.ok(error, `${label}: 拒否されない（読めた分だけの形を返した）`);
  assert.equal(error.code, 'malformed', `${label}: ${error.message}`);
  assert.match(error.message, /endsolid で閉じていません/, label);
};

// ---------------------------------------------------------------- ASCII STL: facet の境目で切れたもの

test('ASCII STL: endsolid の無い solid は、殻 1 つ・2 つの入力のすべての facet の境目で拒否する（閉じた殻が残る位置を含む）', () => {
  let cuts = 0;
  let closedCuts = 0;
  for (const [label, mesh] of [['殻 1', tetra()], ['殻 2', twoTetra()]]) {
    for (const eol of ['\n', '\r\n']) {
      const parts = facets(mesh, { eol });
      for (let k = 0; k <= parts.length; k++) {
        const body = `solid t${eol}${parts.slice(0, k).join('')}`;
        // endfacet の直後の改行の有無の両方で切る
        for (const cut of [body, body.trimEnd()]) {
          assertUnclosed(encode(cut), `${label}・${JSON.stringify(eol)}・${k} 個の facet`);
          cuts += 1;
        }
        if (k === 0) continue;
        // 同じ位置に endsolid を足すと読める（拒否の理由は endsolid が無いことだけ）。殻が閉じる位置を数える。
        const closed = parseMesh(encode(`${body}endsolid t${eol}`));
        assert.equal(closed.mesh.f.length, k);
        const check = checkMesh(closed.mesh);
        if (check.watertight) {
          closedCuts += 1;
          assert.ok(k === 4 || k === 8, `${label}: ${k} 個で閉じた`);
        }
      }
    }
  }
  // 殻 1: 4 個（閉じた殻 1 つ）。殻 2: 4 個（閉じた殻 1 つ）と 8 個（全体）。それぞれ LF・CRLF で。
  assert.equal(closedCuts, 6, '閉じた殻が残る位置を試験に含めた');
  assert.equal(cuts, 2 * 2 * (5 + 9));
});

test('ASCII STL: 1 つ目の solid が閉じた殻で完結し、2 つ目の solid が途中で切れたものも拒否する', () => {
  const first = asciiStl(tetra(0), { name: 'a' });
  assert.equal(checkMesh(parseMesh(encode(first)).mesh).watertight, true, '1 つ目だけで閉じた殻 1 つ');
  const parts = facets(tetra(5));
  for (let k = 0; k <= parts.length; k++) {
    const cut = `${first}solid b\n${parts.slice(0, k).join('')}`;
    assertUnclosed(encode(cut), `2 つ目の solid の ${k} 個の facet`);
    assertUnclosed(encode(cut.trimEnd()), `2 つ目の solid の ${k} 個の facet（末尾の改行なし）`);
  }
  // 2 つ目の solid の見出しの途中で切れたもの
  assert.equal(failure(encode(`${first}sol`))?.code, 'malformed');
  // 2 つ目まで完結すれば読める
  assert.equal(checkMesh(parseMesh(encode(`${first}solid b\n${parts.join('')}endsolid b\n`)).mesh).shells, 2);
});

test('ASCII STL: すべての文字の位置で切ったものは、endsolid の語が読めた後（名前の途中）を除いて拒否する', () => {
  for (const [label, text] of [['殻 2・LF', asciiStl(twoTetra(), { name: 'part one' })], ['殻 1・CRLF', asciiStl(tetra(), { eol: '\r\n' })]]) {
    const full = parseMesh(encode(text));
    const endsolid = text.lastIndexOf('endsolid') + 'endsolid'.length;
    let rejected = 0;
    for (let length = 1; length < text.length; length++) {
      const error = failure(encode(text.slice(0, length)));
      if (length < endsolid) {
        assert.ok(error, `${label}: ${length} 文字で切ったものが読めた`);
        // 先頭の「solid」の途中は STL と判定されない
        assert.ok(['malformed', 'unknown_format'].includes(error.code), `${label}: ${length} 文字: ${error.code}`);
        rejected += 1;
      } else {
        // endsolid の名前は読まない（一致も見ない）ので、名前の途中で切れたものは見分けられない。形は完全なものと同じ。
        assert.equal(error, null, `${label}: ${length} 文字`);
        assert.deepEqual(triangles(parseMesh(encode(text.slice(0, length))).mesh), triangles(full.mesh));
      }
    }
    assert.equal(rejected, endsolid - 1, label);
  }
});

test('ASCII STL: 行の途中・endsolid の途中（endsol）で切れたものは拒否する', () => {
  const text = asciiStl(tetra());
  const cases = {
    'vertex の数値の途中': text.slice(0, text.indexOf('vertex 0 1 0') + 'vertex 0 1'.length),
    'facet normal の途中': text.slice(0, text.indexOf('facet normal', 10) + 'facet norm'.length),
    'endfacet の途中': text.slice(0, text.lastIndexOf('endfacet') + 'endfac'.length),
    endsol: text.slice(0, text.lastIndexOf('endsolid') + 'endsol'.length),
    'endsol（CRLF）': asciiStl(tetra(), { eol: '\r\n' }).replace(/endsolid t\r\n$/, 'endsol'),
  };
  for (const [label, cut] of Object.entries(cases)) assert.equal(failure(encode(cut))?.code, 'malformed', label);
});

test('ASCII STL: solid … endsolid の対応の破損は拒否する（入れ子・閉じないままの次の solid・対応の無い endsolid・solid の外の facet）', () => {
  const [a, b] = [facets(tetra(0)).join(''), facets(tetra(5)).join('')];
  const cases = {
    入れ子: `solid a\nsolid b\n${a}endsolid b\nendsolid a\n`,
    閉じないままの次の_solid: `solid a\n${a}solid b\n${b}endsolid b\n`,
    対応の無い_endsolid: `solid a\n${a}endsolid a\nendsolid a\n`,
    solid_の外の_facet: `solid a\n${a}endsolid a\n${b}`,
    solid_の外の_facet_と次の_solid: `solid a\n${a}endsolid a\n${b}solid c\nendsolid c\n`,
  };
  for (const [label, text] of Object.entries(cases)) {
    const error = failure(encode(text));
    assert.equal(error?.code, 'malformed', label);
  }
});

// ---------------------------------------------------------------- ASCII STL: 許容が保たれること

test('ASCII STL: 複数の solid・BOM・CRLF・CR・末尾の改行なし・名前の有無と空白・名前の不一致・法線の書式は、これまでどおり読む', () => {
  const two = twoTetra();
  const expect2 = triangles(two);
  const read = (text, label) => {
    const error = failure(encode(text));
    assert.equal(error, null, `${label}: ${error?.message}`);
    return parseMesh(encode(text)).mesh;
  };
  const [a, b] = [facets(tetra(0)).join(''), facets(tetra(5)).join('')];
  const accepted = {
    複数の_solid: `solid a\n${a}endsolid a\nsolid b\n${b}endsolid b\n`,
    複数の_solid_の間に空行: `solid a\n${a}endsolid a\n\n\nsolid b\n${b}endsolid b\n`,
    // #71 の ascii-two-shells-bom.stl 相当（BOM つき・殻 2 つ）。1 つの solid・2 つの solid の両方
    BOM_殻_2_つ: `\uFEFF${asciiStl(two, { name: 'shells' })}`,
    BOM_複数の_solid: `\uFEFFsolid a\n${a}endsolid a\nsolid b\n${b}endsolid b\n`,
    CRLF: asciiStl(two, { eol: '\r\n' }),
    CR_のみ: asciiStl(two, { eol: '\r' }),
    末尾の改行なし: asciiStl(two).trimEnd(),
    'CRLF・末尾の改行なし': asciiStl(two, { eol: '\r\n' }).trimEnd(),
    名前なし: asciiStl(two, { name: '' }),
    名前つき: asciiStl(two, { name: 'tray' }),
    名前に空白: asciiStl(two, { name: 'my tray part 1' }),
    名前に語: asciiStl(two, { name: 'vertex 9 9 9 facet endsolid' }),
    名前の不一致: asciiStl(two, { name: 'a', end: 'b' }),
    endsolid_に名前なし: asciiStl(two, { name: 'a', end: '' }),
    大文字の名前: asciiStl(two, { name: 'TRAY', end: 'TRAY' }),
    先頭の空白: `  \n\t${asciiStl(two)}`,
    末尾の空白: `${asciiStl(two)}\n  \n`,
    法線の省略: asciiStl(two).replace(/facet normal 0 0 0/g, 'facet'),
    法線が_nan: asciiStl(two).replace(/facet normal 0 0 0/g, 'facet normal nan nan nan'),
    法線が違う向き: asciiStl(two).replace(/facet normal 0 0 0/g, 'facet normal 0 0 -1'),
  };
  for (const [label, text] of Object.entries(accepted)) {
    const mesh = read(text, label);
    assert.deepEqual(triangles(mesh), expect2, label);
    const check = checkMesh(mesh);
    assert.deepEqual([check.watertight, check.shells], [true, 2], label);
  }
  // #71 の ascii-box-crlf.stl 相当（CRLF の箱）
  const box = read(asciiStl(cube(), { name: 'box', eol: '\r\n' }), 'CRLF の箱');
  const boxCheck = checkMesh(box);
  assert.deepEqual([box.f.length, boxCheck.watertight, boxCheck.shells, boxCheck.dimensions], [12, true, 1, [2, 2, 2]]);
  // 中身の無い solid は、これまでどおり「三角形が無い」（構造は正しい）
  assert.equal(failure(encode('solid a\nendsolid a\n'))?.code, 'empty');
  assert.equal(parseMesh(encode(`solid a\nendsolid a\nsolid b\n${b}endsolid b\n`)).mesh.f.length, 4);
});

test('ASCII STL: 大文字小文字はこれまでどおり（キーワードは小文字だけ。大文字の SOLID は STL と判定しない）', () => {
  const text = asciiStl(tetra());
  assert.equal(failure(encode(text.replace('solid t', 'SOLID t').replace('endsolid t', 'ENDSOLID t')))?.code, 'unknown_format');
  assert.equal(failure(encode(text.replace('endsolid t', 'ENDSOLID t')))?.code, 'malformed');
  assert.equal(failure(encode(text.replace('endsolid t', 'endSolid t')))?.code, 'malformed');
  assert.equal(failure(encode(text.replace('facet normal', 'FACET normal')))?.code, 'malformed');
});

// ---------------------------------------------------------------- 書き出し → 読み直し

test('書き出し → 読み直し: アプリの STL（バイナリ）と、同じ形の ASCII STL は、同じ形として読める', () => {
  for (const [label, mesh] of [['殻 2', twoTetra()], ['箱', cube()], ['鉢カバー', buildMesh(defaultSpec())]]) {
    const written = new Uint8Array(toStl(mesh));
    const binary = parseMesh(written);
    assert.equal(binary.format, 'stl');
    assert.equal(binary.mesh.f.length, mesh.f.length, label);
    // float32 で保存した値で比べる
    const stored = { v: mesh.v.map((p) => p.map((x) => Math.fround(x))), f: mesh.f };
    assert.deepEqual(triangles(binary.mesh), triangles(stored), label);
    assert.equal(checkMesh(binary.mesh).watertight, true, label);
    // ASCII（float32 の値を、そのまま往復する桁で書く）
    const ascii = parseMesh(encode(asciiStl(stored, { name: label })));
    assert.deepEqual(triangles(ascii.mesh), triangles(binary.mesh), `${label}（ASCII）`);
  }
});

// ---------------------------------------------------------------- OBJ

const OBJ = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nvt 0 0\nvn 0 0 1\nf 1/1/1 3/1/1 2/1/1\nf 1/1/1 2/1/1 4/1/1\nf 1/1/1 4/1/1 3/1/1\nf 2/1/1 3/1/1 4/1/1\n';

test('OBJ: 見分けられる切れ方（面の中で終わり方のそろわない / で終わる頂点の指定・続く行の無い行末の \\）は拒否する', () => {
  assert.equal(checkMesh(parseMesh(encode(OBJ)).mesh).watertight, true);
  const lastFace = OBJ.lastIndexOf('f ');
  // 最後の面の行の、/ で終わるすべての位置
  let slashes = 0;
  for (let length = lastFace; length < OBJ.length; length++) {
    if (OBJ[length - 1] !== '/') continue;
    assert.equal(failure(encode(OBJ.slice(0, length)))?.code, 'malformed', `${length} 文字`);
    slashes += 1;
  }
  assert.equal(slashes, 6);
  const rejected = {
    'v//vn の途中': 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1//1 2//1 3//',
    'v/ の途中': 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3/',
    '途中の面（後ろに行がある）': 'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 3 2/\nf 1 2 4\nf 1 4 3\nf 2 3 4\n',
    '行末の \\ の v（改行なし）': `${OBJ}v 5 5 5 \\`,
    '行末の \\ の v（改行あり）': `${OBJ}v 5 5 5 \\\n`,
    '行末の \\ の f（改行なし）': OBJ.replace(/\n$/, ' \\'),
    '行末の \\ の f（改行あり）': OBJ.replace(/\n$/, ' \\\n'),
    '行末の \\ の f（CRLF）': OBJ.replace(/\n/g, '\r\n').replace(/\r\n$/, ' \\\r\n'),
    '行末の \\ の f（CR のみ）': OBJ.replace(/\n/g, '\r').replace(/\r$/, ' \\\r'),
  };
  for (const [label, text] of Object.entries(rejected)) {
    const error = failure(encode(text));
    assert.equal(error?.code, 'malformed', `${label}: ${error?.message}`);
  }
});

test('OBJ: これまで拒否していた切れ方は同じ code のまま、読めていたものは読める（文の境目で切れたものは見分けられない）', () => {
  // 値の足りない行（これまでどおり拒否）
  const before = {
    '数値の足りない v': ['v 0 0 0\nv 1 0 0\nv 0 1\nf 1 2 3\n', 'malformed'],
    '番号の足りない f': ['v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2', 'malformed'],
    'v だけ': ['v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\nv', 'malformed'],
    'f だけ': ['v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\nf', 'malformed'],
    '指数の途中': ['v 0 0 0\nv 1 0 0\nv 0 1 1e\nf 1 2 3\n', 'not_finite'],
    '符号だけ': ['v 0 0 0\nv 1 0 0\nv 0 1 -\nf 1 2 3\n', 'not_finite'],
  };
  for (const [label, [text, expected]] of Object.entries(before)) assert.equal(failure(encode(text))?.code, expected, label);
  // 読めるもの（これまでどおり）
  const accepted = {
    'v/vt/vn・v//vn・v/vt・v': ['v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1/1/1 3//1 2/1\nf 1 2 4\nf 1 4 3\nf 2 3 4\n', 4],
    // すべての頂点が同じ形で / で終わる書き方は、切れた跡と見分けられないので読む（番号を省いて書き出すツールがある）
    '全頂点が // で終わる': ['v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1// 3// 2//\nf 1// 2// 4//\nf 1// 4// 3//\nf 2// 3// 4//\n', 4],
    '行末の \\ の次の行': ['v 0 0 0\nv 1 0 0\nv 0 1 \\\n0\nf 1 2 \\\n3\n', 1],
    '行末の \\ の次が空行': ['v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3 \\\n\n', 1],
    'コメントの行末の \\ で終わる': ['v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n# C:\\', 1],
    '末尾の改行なし': ['v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3', 1],
    // 文の境目・数値の境目で切れたもの（見分けられない。読めた分を読む）
    '面の行の境目で切れた': [OBJ.slice(0, OBJ.lastIndexOf('f ')), 3],
    '数値の小数点の後で切れた': ['v 0 0 0\nv 1 0 0\nv 0 1 0.\nf 1 2 3\n', 1],
    '頂点の番号の途中で切れた（1/1/1 → 1/1）': [OBJ.slice(0, OBJ.length - 3), 4],
  };
  for (const [label, [text, count]] of Object.entries(accepted)) {
    const error = failure(encode(text));
    assert.equal(error, null, `${label}: ${error?.message}`);
    assert.equal(parseMesh(encode(text)).mesh.f.length, count, label);
  }
});

// ---------------------------------------------------------------- OBJ の継続行（行末の \）の計算量と上限

// 3 頂点の後に、行末の \ で m 行続く 1 つの面「f 1 2 … 3」。つないだ文の長さは m + 8 文字（"f 1 2 " + 空白 m+1 個 + "3"）。
const TRI = 'v 0 0 0\nv 1 0 0\nv 0 1 0\n';
const continuedFace = (m) => `${TRI}f 1 2 \\\n${'\\\n'.repeat(m)}3\n`;
const timed = (fn) => {
  const t = performance.now();
  const value = fn();
  return [value, performance.now() - t];
};

test('OBJ の継続行: 2〜3 行に分かれた v・f と 64 頂点の面は、1 行で書いたものと同じ形に読む', () => {
  const plain = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 3 2\nf 1 2 4\nf 1 4 3\nf 2 3 4\n';
  const split = 'v 0 0 0\nv 1 \\\n 0 \\\n0\nv 0 1 0\nv 0 0 1\nf 1 \\\n3 \\\n2\nf 1 2 \\\r\n4\nf 1 4 3\nf 2\t\\\n3 4\n';
  assert.deepEqual(parseMesh(encode(split)), parseMesh(encode(plain)));
  // 正当な文で最も長い、64 頂点の面（角ごとに 1 行。v/vt/vn の指定と前後の空白つき）は上限に届かない
  const ring = Array.from({ length: 64 }, (_, k) => `v ${Math.cos(k * Math.PI / 32)} ${Math.sin(k * Math.PI / 32)} 0\n`).join('');
  const corners = Array.from({ length: 64 }, (_, k) => `${k + 1}/1/1`);
  const one = parseMesh(encode(`${ring}vt 0 0\nvn 0 0 1\nf ${corners.join(' ')}\n`));
  const many = parseMesh(encode(`${ring}vt 0 0\nvn 0 0 1\nf ${corners.map((c) => `   ${c}   \\\n`).join('')}\n`));
  assert.equal(one.mesh.f.length, 62);
  assert.deepEqual(many, one);
});

test('OBJ の継続行: 継続行が大量に続く入力（約 1MB）でも、短い時間で結論が出る（修正前は数十秒以上）', () => {
  const text = continuedFace(512 * 1024); // 約 1MB の「\」だけの行
  // 既定の上限では、上限を超えた時点で拒否する
  const [error, rejectMs] = timed(() => failure(encode(text)));
  assert.equal(error?.code, 'malformed');
  assert.match(error.message, /4 行目から続く行.*長すぎます/);
  assert.ok(rejectMs < 2000, `拒否に ${rejectMs.toFixed(0)}ms`);
  // 上限を外しても、つなぐ処理そのものが入力の長さに比例する（受理して 1 つの三角形になる）
  const [mesh, acceptMs] = timed(() => parseMesh(encode(text), { limits: { maxObjStatement: Infinity } }).mesh);
  assert.equal(mesh.f.length, 1);
  assert.ok(acceptMs < 2000, `受理に ${acceptMs.toFixed(0)}ms`);
});

test('OBJ の継続行: つないだ文の長さが上限ちょうどは読み、1 文字超えるとファイル全体を拒否する', () => {
  const max = MESH_LIMITS.maxObjStatement;
  assert.equal(max, 64 * 1024);
  // 長さの数え方（行を空白 1 つでつないだ文字数）を、実際に組み立てた文で確かめる
  assert.equal(['f 1 2 ', ...Array(max - 8).fill(''), '3'].join(' ').length, max);
  assert.equal(parseMesh(encode(continuedFace(max - 8))).mesh.f.length, 1);
  const over = failure(encode(continuedFace(max - 7)));
  assert.equal(over?.code, 'malformed');
  assert.match(over.message, /OBJ の 4 行目から続く行（行末の \\）が長すぎます（上限 65,536 文字）/);
  // 文の終わりの行（行末が \ でない行）で超える場合も拒否する
  const tail = failure(encode(`${TRI}f 1 2 \\\n3${'0'.repeat(max)}\n`));
  assert.equal(tail?.code, 'malformed');
  assert.match(tail.message, /4 行目から続く行.*長すぎます/);
  // 上限は継続した文にだけ効く（1 行の文は、これまでどおり長さで拒否しない）
  assert.equal(parseMesh(encode(`${TRI}f 1 2${' '.repeat(max * 2)}3\n`)).mesh.f.length, 1);
  // 上限は呼び出し側から小さくできる（境界は同じ数え方）
  assert.equal(parseMesh(encode(continuedFace(2)), { limits: { maxObjStatement: 10 } }).mesh.f.length, 1);
  assert.throws(() => parseMesh(encode(continuedFace(3)), { limits: { maxObjStatement: 10 } }), (error) => error instanceof MeshInputError && error.code === 'malformed' && /上限 10 文字/.test(error.message));
});
