// 取込（不信入力）: 途中で切れたファイルが、読み取りを「通ってしまう」場合に、後段の関門（検査 → 大きさの確定 → 自己交差 → 書き出しの関門）で止まるか。
// test/intake-truncation.test.js は読み取りの段（parseMesh）だけを見る。ここでは通しで確かめる:
//   parseMesh → ingestMesh → buildAsset（scale つき）→ gatedReport → exportRefusal →（通れば）STL の書き出し
// 結論の形（試験が固定すること）:
//   - 殻が 1 つのファイル: どの位置で切っても、読み取りで拒否されるか、関門（open など）で書き出しを止める。
//   - 殻が複数のファイル（OBJ・ASCII STL の solid）: 殻の境目で切ると、残りが閉じた形になり、読み取りも関門も通って書き出せてしまう。
//     OBJ・ASCII STL には全体の面数・殻数を持つ欄が無く、境目で切れたファイルは「短い正しいファイル」と区別できない。
//     これは `// 現状の固定` として切れ方の件数を固定する。採用された設計（PM 決定 FORM-P65-INTAKE-EDGE-01 の 3）: 構文上正常な短いファイルを破損と断定しない。
//     取込確認で面数・殻数・外寸・単位/軸と「元ファイルの完全性は形式上保証できない」を示して利用者が確かめる（その段は未実装。欠落の推定・補完・修復はしない）。
//   - バイナリ STL・GLB: 長さの欄（面数・全体の長さ・チャンクの長さ）があるので、長さだけ・欄だけの食い違いは読み取りで拒否される（理由のコードを固定）。
//     ただしバイナリ STL も、面数の欄と長さの両方をそろえて殻の境目で切られると、短い正しいファイルと区別できず書き出せる（末尾の試験で固定）。
// 入力は試験の中で式から作る合成メッシュだけ（試験用のファイルは置かない）。鍵・外部通信・実生成なし。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { loadKernel } from '../shared/kernel.js';
import { buildAsset, encodeAssetMesh, exportRefusal, gatedReport, ingestMesh } from '../shared/mesh/pipeline.js';
import { checkMesh } from '../shared/mesh/check.js';
import { selfIntersections } from '../shared/mesh/intersect.js';
import { MESH_LIMITS, MeshInputError, detectMeshFormat, parseMesh } from '../shared/mesh/formats.js';
import { validateOperations } from '../shared/mesh/asset.js';
import { loadConfig } from '../server/config.js';
import { asciiStlText, binaryStl, glbBytes, joinMeshes, standMesh } from './p65-intake-stand.fixture.js';

before(() => loadKernel());

const PRINTER = loadConfig({}).printer;
const OPERATIONS = validateOperations([{ op: 'scale', axis: 'longest', to: 120 }]).operations;
const encode = (text) => new TextEncoder().encode(text);

/** 殻 n 個: スタンドを x 方向に 12 ずつずらして並べる（離れていて、交わらない。座標は 2 進で割り切れる）。 */
const shift = (mesh, dx) => ({ v: mesh.v.map(([x, y, z]) => [x + dx, y, z]), f: mesh.f });
const shells = (n) => Array.from({ length: n }, (_, i) => shift(standMesh(), 12 * i));
const FACES = standMesh().f.length; // 28
const VERTS = standMesh().v.length; // 16

/**
 * 読み取り → 取込 → 加工（大きさ 120mm）→ 関門 → （通れば）STL の書き出し、までの結果を 1 つの値にする。
 * read: 読み取りで拒否（MeshInputError の code）。gate: 検査の関門で書き出しを止めた（blocking）。exported: 書き出せてしまった。
 */
function outcome(bytes) {
  try { parseMesh(bytes); } catch (error) {
    assert.ok(error instanceof MeshInputError, `MeshInputError ではない: ${error?.stack}`);
    return { stage: 'read', code: error.code };
  }
  const ingested = ingestMesh(bytes);
  assert.equal(ingested.ok, true, ingested.message);
  const asset = { name: 'cut', color: '#4f7cac', operations: OPERATIONS };
  const built = buildAsset(ingested.mesh, asset, PRINTER);
  if (built.rejected !== undefined) return { stage: 'build', message: built.rejected };
  const self = built.report.check.watertight ? selfIntersections(built.mesh) : null;
  const report = gatedReport(built.report, self);
  const refusal = exportRefusal(report);
  if (refusal) return { stage: 'gate', blocking: refusal.blocking };
  const written = checkMesh(parseMesh(new Uint8Array(encodeAssetMesh(asset, built.mesh, 'stl'))).mesh);
  return { stage: 'exported', triangles: ingested.triangles, shells: report.check.shells, notes: ingested.notes, level: report.level, size: report.metrics.dimensions, written: [written.watertight, written.shells] };
}

/** 切る位置（先頭からの長さ。内容が完結する長さ end より前のすべて）ごとの結果。 */
function scan(bytes, end, { from = 1 } = {}) {
  const results = [];
  for (let at = from; at < end; at++) results.push({ at, ...outcome(bytes.slice(0, at)) });
  return results;
}
const tally = (results, key) => results.reduce((map, r) => map.set(r[key] ?? r.stage, (map.get(r[key] ?? r.stage) ?? 0) + 1), new Map());

// ---------------------------------------------------------------- OBJ

const f9 = (x) => x.toFixed(9);
const objVertex = (p) => `v ${p.map(f9).join(' ')}`;
/** 殻ごとに 1 つのブロック（o・v・f）で書く OBJ。relative なら面の添字は負の相対（その時点までの頂点の数からの距離）。 */
function objGrouped(list, { relative = false } = {}) {
  const lines = ['# stands'];
  let base = 0;
  list.forEach((mesh, i) => {
    lines.push(`o stand${i}`, ...mesh.v.map(objVertex));
    for (const t of mesh.f) lines.push(`f ${t.map((k) => (relative ? k - mesh.v.length : base + k + 1)).join(' ')}`);
    base += mesh.v.length;
  });
  return `${lines.join('\n')}\n`;
}
/** 頂点をすべて先に書き、面を最後にまとめて書く OBJ（多くの書き出しの形）。 */
function objVertexFirst(list) {
  const all = list.reduce((a, b) => joinMeshes(a, b));
  return `${['# stands', ...all.v.map(objVertex), ...all.f.map((t) => `f ${t.map((k) => k + 1).join(' ')}`)].join('\n')}\n`;
}
/** 内容が完結する長さ（末尾の改行は内容ではない。ここまで切らずに読めば、元のファイルと同じ内容）。 */
const contentEnd = (text) => text.trimEnd().length;

test('OBJ・殻 1 つ: どの位置で切っても（面の行の境目・行の途中・数の途中）、読み取りで拒否されるか、関門が書き出しを止める。書き出せてしまう切れ方は無い', () => {
  const text = objVertexFirst(shells(1));
  const results = scan(encode(text), contentEnd(text));
  assert.equal(results.length, contentEnd(text) - 1);
  assert.deepEqual(results.filter((r) => r.stage === 'exported'), [], '書き出せてしまった切れ方');
  assert.equal(results.filter((r) => r.stage === 'build').length, 0);
  // 受け入れられたもの（面の行の境目・数の途中）は、関門が止める。理由は「閉じていない」「面が食い違う」などで、大きさ未指定ではない（scale は指定済み）
  const gated = results.filter((r) => r.stage === 'gate');
  assert.ok(gated.length > 0);
  for (const r of gated) assert.ok(r.blocking.length > 0 && !r.blocking.includes('unsized'), `${r.at}: ${r.blocking}`);
  // 面の行の境目（改行の直後）で k 枚（0 < k < 28）残して切ったもの: すべて open
  const starts = [...text.matchAll(/^f /gm)].map((m) => m.index);
  for (let k = 1; k < FACES; k++) {
    const r = results.find((x) => x.at === starts[k]);
    assert.deepEqual([r.stage, r.blocking], ['gate', ['open']], `${k} 枚で切った`);
  }
  // 最初の面の行より前（見出し・頂点の行だけ）は、読み取りで拒否
  const early = results.filter((x) => x.at <= starts[0]);
  assert.ok(early.every((r) => r.stage === 'read'));
  assert.deepEqual([...new Set(early.map((r) => r.code))].sort(), ['empty', 'malformed', 'unknown_format']);
  // 面の行の途中で切れたもの（頂点番号が足りない・番号の途中）: 受け入れられた場合も関門が止めた（上）。読み取りで拒否した数と、関門で止めた数の内訳を固定する
  const tallyOf = Object.fromEntries(tally(results, 'stage'));
  assert.deepEqual(tallyOf, OBSERVED_OBJ_SINGLE);
});
// 現状の固定（この入力の観察値。文字単位）: 殻 1 つの OBJ を、すべての位置で切ったときの結果の段の内訳
const OBSERVED_OBJ_SINGLE = { read: 821, gate: 74 };

/**
 * 殻 3 つのファイルを、すべての位置で切る。
 * regions: 殻 k（1 始まり）の最後の面の行の末尾から、次の殻の最初の面の行の先頭までの区間。この区間のどこで切っても、残りは閉じた殻 k 個。
 */
function threeShells(text) {
  const results = scan(encode(text), contentEnd(text));
  const faceLines = [...text.matchAll(/^f [^\n]*/gm)];
  assert.equal(faceLines.length, 3 * FACES);
  const regions = [1, 2].map((k) => ({ shells: k, from: faceLines[k * FACES - 1].index + faceLines[k * FACES - 1][0].length, to: faceLines[k * FACES].index }));
  return { results, regions };
}

const OBJ_LAYOUTS = [
  { label: '殻ごとのブロック（絶対の添字）', text: () => objGrouped(shells(3)), boundaries: 2 * (1 + 1 + VERTS), silentBoundaries: 2 * 2, total: 414 },
  { label: '殻ごとのブロック（負の相対の添字）', text: () => objGrouped(shells(3), { relative: true }), boundaries: 2 * (1 + 1 + VERTS), silentBoundaries: 2 * 2, total: 414 },
  { label: '頂点を先に全部・面を最後にまとめる', text: () => objVertexFirst(shells(3)), boundaries: 2, silentBoundaries: 0, total: 4 },
];
// boundaries: 行の境目（改行の直後）で切って書き出せてしまう位置の数 = 構造から数えた値。殻ごとのブロック: 殻の最後の面の行の直後 1 + 次の殻の o の行の直後 1 + 次の殻の v の行（16）の直後 を、殻の境目 2 か所で。
//   頂点を先に書く形: 殻の最後の面の行の直後 1 を、2 か所で。
// silentBoundaries: そのうち、注意（使われていない頂点を読み込まなかった）が 1 つも出ない位置の数（殻の最後の面の行の直後と、o の行の直後）。

for (const layout of OBJ_LAYOUTS) {
  test(`OBJ・殻 3 つ（${layout.label}）: 殻の境目で切ると、残りが閉じた殻になり、読み取りも関門も通って書き出せてしまう — 現状の固定`, () => {
    const text = layout.text();
    const { results, regions } = threeShells(text);
    const exported = results.filter((r) => r.stage === 'exported');
    // 書き出せてしまう位置は、すべて殻の境目の区間の中。区間の外（面の行の途中・殻の途中）には無い
    for (const r of exported) assert.ok(regions.some((region) => r.at >= region.from && r.at <= region.to), `区間の外で書き出せてしまった: ${r.at}`);
    // 区間の中は、書き出せるか、読み取りが拒否する（頂点の行が途中で切れて値が足りない）かのどちらか。関門が止める位置は無い
    for (const region of regions) {
      const inside = results.filter((r) => r.at >= region.from && r.at <= region.to);
      assert.deepEqual([...new Set(inside.map((r) => r.stage))].sort(), inside.some((r) => r.stage === 'read') ? ['exported', 'read'] : ['exported'], `区間 ${region.shells}`);
      for (const r of inside.filter((x) => x.stage === 'exported')) {
        assert.deepEqual([r.triangles, r.shells, r.written, r.level], [FACES * region.shells, region.shells, [true, region.shells], region.shells === 1 ? 'ok' : 'warn'], `位置 ${r.at}: 残った殻の数（2 個以上なら、つながっていない塊の注意 warn が付くだけ）`);
        nearSize(r.size, region.shells);
      }
    }
    // 行の境目（改行の直後）の位置
    const boundary = exported.filter((r) => text[r.at - 1] === '\n');
    assert.equal(boundary.length, layout.boundaries, '現状の固定: 行の境目で切って書き出せる位置の数（構造から数えた値）。減ったなら読み取りが厳しくなった変更で、数え方の誤りではない。OBJ_LAYOUTS の boundaries / total を見直す');
    assert.deepEqual([...new Set(boundary.map((r) => r.shells))].sort(), [1, 2], '殻 1 個だけ・2 個だけが残る切れ方の両方がある');
    // 注意（job の note に出る）: 読み飛ばした頂点があるときだけ。殻の最後の面の行の直後などは、何も出ない
    const silent = boundary.filter((r) => r.notes.length === 0);
    assert.equal(silent.length, layout.silentBoundaries, '何の注意も出ない切れ方の数');
    for (const r of exported.filter((x) => x.notes.length)) assert.match(r.notes.join(''), /^どの面にも使われていない頂点 \d+ 個は読み込みませんでした。$/);
    // 現状の固定（観察値）: 文字単位で書き出せてしまう位置の総数
    assert.equal(exported.length, layout.total, `${layout.label}: 文字単位の総数`);
  });
}

/** 殻 shells 個を、x 方向に並べた外寸（スケール後。高さ 24 → 120 の 5 倍）。 */
function nearSize(size, count) {
  assert.deepEqual(size, [(8 + 12 * (count - 1)) * 5, 90, 120]);
}

// ---------------------------------------------------------------- ASCII STL

/** 殻ごとに solid … endsolid を分けて並べる。 */
const asciiSolids = (list) => list.map((mesh, i) => new TextDecoder().decode(asciiStlText(mesh, { name: `s${i}` }))).join('');
/** 1 つの solid に、殻をすべて入れる。 */
const asciiOneSolid = (list) => new TextDecoder().decode(asciiStlText(list.reduce((a, b) => joinMeshes(a, b)), { name: 'all' }));

test('ASCII STL・殻 3 つが 1 つの solid: endsolid の語が読めるまでに切れたものは、すべて読み取りで拒否する。語の後（名前・改行の途中）で切れたものだけが、完全な内容として読める', () => {
  const text = asciiOneSolid(shells(3));
  const wordEnd = text.lastIndexOf('endsolid') + 'endsolid'.length;
  const results = scan(encode(text), text.length);
  const before = results.filter((r) => r.at < wordEnd);
  assert.ok(before.every((r) => r.stage === 'read' && ['malformed', 'unknown_format'].includes(r.code)), '語が読めるまでに切れたものは、すべて読み取りで拒否');
  // 先頭の solid の語の途中だけが unknown_format（形式を決められない）、あとは malformed（endsolid で閉じていない・facet の途中）
  assert.equal(before.filter((r) => r.code === 'unknown_format').length, 'solid'.length - 1 + (text.length - text.trimStart().length));
  assert.equal(before.length, wordEnd - 1);
  // 現状の固定（例外）: endsolid の語の後は、名前が途中でも、完全な内容（3 つの殻）として読める。内容が完結しているので切れたことの害は無い
  const after = results.filter((r) => r.at >= wordEnd);
  assert.equal(after.length, text.length - wordEnd, '語の後で切れた位置の数（構造から: 末尾までの文字数）');
  for (const r of after) assert.deepEqual([r.stage, r.triangles, r.shells], ['exported', 3 * FACES, 3], `位置 ${r.at}`);
});

test('ASCII STL・殻 3 つが 3 つの solid: solid の境目で切ると、残りが閉じた殻になり、読み取りも関門も通って書き出せてしまう — 現状の固定。solid の途中で切れたものはすべて拒否', () => {
  const text = asciiSolids(shells(3));
  const ends = [...text.matchAll(/endsolid s\d/g)].map((m) => m.index + 'endsolid'.length); // 各 solid の endsolid の語の終わり
  const starts = [...text.matchAll(/^solid s\d/gm)].map((m) => m.index); // 各 solid の先頭
  assert.deepEqual([ends.length, starts.length], [3, 3]);
  const results = scan(encode(text), ends[2]);
  const exported = results.filter((r) => r.stage === 'exported');
  const rejected = results.filter((r) => r.stage === 'read');
  assert.equal(exported.length + rejected.length, results.length, '受け入れて関門が止めた位置は無い（開いた形は、そもそも読み取りが拒否する）');
  assert.ok(rejected.every((r) => ['malformed', 'unknown_format'].includes(r.code)));
  // 構造から: 殻 k 個が残る区間 = 殻 k の endsolid の語の終わりから、次の solid の先頭（その直前の空白まで）。区間の長さ = 次の solid の先頭 − 語の終わり + 1
  const regions = [1, 2].map((k) => ({ shells: k, from: ends[k - 1], to: starts[k] }));
  for (const region of regions) {
    const inside = results.filter((r) => r.at >= region.from && r.at <= region.to);
    assert.equal(inside.length, region.to - region.from + 1);
    for (const r of inside) assert.deepEqual([r.stage, r.triangles, r.shells, r.notes, r.written], ['exported', FACES * region.shells, region.shells, [], [true, region.shells]], `位置 ${r.at}`);
  }
  assert.equal(exported.length, regions.reduce((sum, region) => sum + region.to - region.from + 1, 0), '書き出せてしまう位置は、境目の区間だけ');
  // 現状の固定: 区間の長さ = 「 s0\n」（空白・名前 2 文字・改行）の 4 文字 + 1 = 5 と、その総数 10。注意（notes）は何も出ない（上）
  assert.deepEqual(regions.map((region) => region.to - region.from + 1), [5, 5]);
  assert.equal(exported.length, 10, '現状の固定: 複数 solid の境目で書き出せる位置の総数。減ったなら読み取りが厳しくなった変更（期待値を見直す）');
  // 2 つ目の solid の途中（見出しの途中・facet の途中・endsolid の語の途中）は、すべて拒否
  const second = results.filter((r) => r.at > starts[1] && r.at < ends[1]);
  assert.ok(second.length > 1000 && second.every((r) => r.stage === 'read' && r.code === 'malformed'), '2 つ目の solid の途中');
});

// ---------------------------------------------------------------- バイナリ STL

const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const resized = (bytes, delta) => {
  if (delta < 0) return bytes.slice(0, bytes.length + delta);
  const out = new Uint8Array(bytes.length + delta);
  out.set(bytes);
  return out;
};
const withCount = (bytes, count) => { const out = bytes.slice(); view(out).setUint32(80, count, true); return out; };
const codeOf = (bytes) => { const r = outcome(bytes); return r.stage === 'read' ? r.code : r.stage; };

test('バイナリ STL: 長さ ±1・±50 バイト（1 面ぶん）・面数の欄だけの書き換えは、読み取りで unknown_format として拒否する（大きさと面数が合わない）', () => {
  const bytes = binaryStl(standMesh());
  assert.equal(bytes.length, 84 + 50 * FACES);
  assert.equal(codeOf(bytes.slice(0)), 'exported', '元のファイルは通る');
  for (const delta of [-50, -1, 1, 50]) {
    assert.equal(codeOf(resized(bytes, delta)), 'unknown_format', `長さ ${delta > 0 ? '+' : ''}${delta}`);
    assert.equal(detectMeshFormat(resized(bytes, delta)), null, `形式を決められない（長さ ${delta}）`);
  }
  // 面数の欄だけを書き換える（ファイルの長さはそのまま）。0・1 つ少ない・1 つ多い・最大・取込上限 + 1
  for (const count of [0, FACES - 1, FACES + 1, 2 * FACES, 0xffffffff, MESH_LIMITS.maxTriangles + 1]) {
    assert.equal(codeOf(withCount(bytes, count)), 'unknown_format', `面数の欄 ${count}`);
  }
  // 見出しの 84 バイトだけ（面が 1 つも無いのに、面数の欄は 28）
  assert.equal(codeOf(bytes.slice(0, 84)), 'unknown_format');
  // どの面の境目で切っても（長さは 84 + 50k、面数の欄は 28 のまま）、拒否
  for (let k = 0; k < FACES; k++) assert.equal(codeOf(bytes.slice(0, 84 + 50 * k)), 'unknown_format', `${k} 面で切った`);
  // 見出しが solid で始まるバイナリ（ASCII と見分けがつかない書き出しがある）: 長さが合えば読める。±1・±50 は ASCII として読んで拒否（malformed）
  const solidHeader = bytes.slice();
  solidHeader.set(encode('solid stand'), 0);
  assert.equal(codeOf(solidHeader), 'exported', '長さが合えばバイナリとして読む');
  for (const delta of [-50, -1, 1, 50]) assert.equal(codeOf(resized(solidHeader, delta)), 'malformed', `solid の見出し・長さ ${delta}`);
});

test('バイナリ STL・殻 3 つ: 長さと面数の欄の両方をそろえた切り詰めは、殻の境目だけ書き出せてしまう — 現状の固定。ほかの位置は関門（open）が止める', () => {
  const all = binaryStl(joinMeshes(joinMeshes(shells(3)[0], shells(3)[1]), shells(3)[2]));
  assert.equal(all.length, 84 + 50 * 3 * FACES);
  const exported = [];
  for (let k = 1; k < 3 * FACES; k++) {
    // 実際の面数 k に合わせて、面数の欄と長さをそろえる（長さだけ・面数の欄だけの切れ方は、上のとおり拒否される）
    const r = outcome(withCount(all.slice(0, 84 + 50 * k), k));
    if (k % FACES === 0) { assert.equal(r.stage, 'exported', `${k} 面`); exported.push(k); } else assert.deepEqual([r.stage, r.blocking], ['gate', ['open']], `${k} 面`);
  }
  // 現状の固定: 面数の欄は、書き手が切り詰めた後で更新できる欄なので、全体の面数を別に持たない限り、短い正しいファイルと区別できない
  assert.deepEqual(exported, [FACES, 2 * FACES], '現状の固定: 面数の欄と長さをそろえた切り詰めで書き出せるのは殻の境目だけ。変わったなら読み取りか関門の変更（期待値を見直す）');
});

// ---------------------------------------------------------------- GLB

test('GLB: 12〜19 バイト・チャンクの境目・長さの欄（全体・JSON・バイナリ）の書き換え・長さをそろえた切り詰めは、すべて読み取りで拒否する（理由のコードを固定）', () => {
  const glb = glbBytes(joinMeshes(joinMeshes(shells(3)[0], shells(3)[1]), shells(3)[2]));
  const jsonLength = view(glb).getUint32(12, true);
  const binAt = 20 + jsonLength; // バイナリのチャンクの先頭（長さ 4 + 種類 4 + 中身）
  assert.equal(view(glb).getUint32(8, true), glb.length, '全体の長さの欄');
  assert.equal(view(glb).getUint32(binAt + 4, true), 0x004e4942, 'バイナリのチャンク');
  assert.equal(codeOf(glb.slice(0)), 'exported');
  const codes = (list) => Object.fromEntries([...tally(list.map((n) => ({ n, code: codeOf(glb.slice(0, n)) })), 'code')]);

  // 長さ 0・1〜11（形式を決められない）・12〜19（見出しだけ）・20 以上（チャンクの途中）。全体の長さの欄は元のまま
  assert.equal(codeOf(glb.slice(0, 0)), 'empty');
  for (let n = 1; n < 12; n++) assert.equal(codeOf(glb.slice(0, n)), 'unknown_format', `${n} バイト`);
  for (let n = 12; n < 20; n++) assert.equal(codeOf(glb.slice(0, n)), 'malformed', `${n} バイト（見出しとチャンクの見出しの途中）`);
  assert.deepEqual(codes(Array.from({ length: glb.length - 20 }, (_, i) => 20 + i)), { malformed: glb.length - 20 }, '20 バイトから最後の 1 バイト手前まで、1 バイトずつ');

  // 長さの欄もそろえた切り詰め: 全体の長さの欄を n にし、バイナリのチャンクの長さの欄（あれば）も中身に合わせる。構造は一貫しているが、
  // JSON が宣言したバッファの大きさに足りない → 拒否
  const boundaries = [12, 20, binAt, binAt + 4, binAt + 8, binAt + 8 + 3 * VERTS * 12, binAt + 8 + 3 * VERTS * 12 + 4 * 3, glb.length - 4, glb.length - 1];
  for (const n of boundaries) {
    const cut = glb.slice(0, n);
    view(cut).setUint32(8, n, true);
    if (n >= binAt + 8) view(cut).setUint32(binAt, n - (binAt + 8), true);
    assert.equal(codeOf(cut), 'malformed', `長さをそろえて ${n} バイトで切った`);
  }
  // JSON のチャンクの長さの欄をそろえて切る（バイナリのチャンクが無い）
  const jsonOnly = glb.slice(0, binAt);
  view(jsonOnly).setUint32(8, binAt, true);
  assert.equal(codeOf(jsonOnly), 'malformed', 'JSON のチャンクで終わる');

  // 長さの欄の書き換え（ファイルは完全）: 全体・JSON・バイナリの欄を ±1・±4・最大・0 に
  for (const [offset, label] of [[8, '全体'], [12, 'JSON のチャンク'], [binAt, 'バイナリのチャンク']]) {
    for (const value of [(view(glb).getUint32(offset, true) + 1) >>> 0, view(glb).getUint32(offset, true) - 1, view(glb).getUint32(offset, true) + 4, view(glb).getUint32(offset, true) - 4, 0xffffffff, 0]) {
      const edited = glb.slice();
      view(edited).setUint32(offset, value, true);
      assert.equal(codeOf(edited), 'malformed', `${label}の長さの欄 ${value}`);
    }
  }
  // 見出し: 版・マジック
  const version = glb.slice();
  view(version).setUint32(4, 1, true);
  assert.equal(codeOf(version), 'unsupported', 'glTF の版が 2 ではない');
  const magic = glb.slice();
  magic[0] = 0;
  assert.equal(codeOf(magic), 'unknown_format', 'マジックが違う');
});
