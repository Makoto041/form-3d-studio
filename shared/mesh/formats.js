// 外部で作られたメッシュ（GLB / STL / OBJ）の読み取り。入力は信頼しない。
//
// ここを通るのは、生成モデルや外部サービスが返したファイルで、壊れている・巨大・悪意がある可能性がある。
// - 読むのは三角形の位置だけ。テクスチャ・アニメーション・拡張・外部ファイルへの参照（uri）は読まず、参照があれば拒否する
//   （ファイルやネットワークへ取りに行く経路を作らない）。
// - GLB は「既定の形」（アニメーションを再生しない静止した形）を読む。基底の POSITION と違う形になる機能は、反映するか拒否する:
//   モーフは既定の重みで反映し、スキン・GPU インスタンス化・必須の拡張（圧縮・量子化など）・疎なアクセサは拒否する。
// - 大きさ・頂点数・面数・座標の範囲・入れ子の深さに上限を置き、超えたら全体を拒否する（一部だけ読んで続けない）。
//   GLB は同じデータを何度も参照できるので、読む量（頂点のデータ・面の頂点の指定・モーフの差分・プリミティブ）そのものに上限を置く。
// - 数値はすべて有限であること。オフセットと長さは、読む前に必ずバッファの範囲と照合する。
// - 出力はアプリ共通のメッシュ {v: [[x,y,z]], f: [[a,b,c]]}（同じ位置の頂点は 1 つにまとめる。Z が上）。
// 単位は分からない（生成モデルの出力は、たいてい 1 前後に正規化された無次元の大きさ）。mm への換算は asset.js の操作で行う。

import { triangulatePolygon } from './polygon.js';

export class MeshInputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MeshInputError';
    this.code = code;
  }
}

export const MESH_LIMITS = Object.freeze({
  maxBytes: 32 * 1024 * 1024,
  maxTriangles: 400_000,
  maxJsonBytes: 2 * 1024 * 1024,
  maxNodes: 4096,
  maxDepth: 32,
  // GLB のプリミティブ（面の集まり）の数。同じメッシュを置くノードごとに数える（延べ）。ふつうのファイルは材質ごとに 1 つで、
  // ノード 1 つあたり数個。ノードの上限 4,096 に対して 1 ノードあたり 4 つまでの余裕をとる。読み取り以外の手間（検査・ループ）を抑える。
  maxPrimitives: 16_384,
  // GLB のモーフターゲット（＝既定の重み）の数。表情などの変形でも数十〜数百（スキンのあるものはそもそも読まない）。
  // ターゲットはプリミティブごとに確かめるので、手間はプリミティブの延べ × この数で抑えられる。
  maxMorphTargets: 1024,
  maxAbs: 1e6, // 座標の絶対値の上限（単位は不明だが、これを超える値は壊れたデータとみなす）
  // OBJ の面 1 つの頂点数の上限。多角形の分割（耳切り法）は頂点数の 2〜3 乗に比例するので、ここで計算量を抑える。
  maxFaceVertices: 64,
});

/**
 * OBJ の多角形の面が、平面からどこまで外れてよいか（面の大きさ＝角の外接直方体の対角線に対する比）。
 * - 平らな面は、文字で書かれた数値の丸め（有効数字 6〜7 桁）でも 1e-6 程度しかずれないので、十分に下回る。
 * - 曲面を四角形で覆ったメッシュ（リメッシュされた生成モデルの出力など）は、少しねじれた四角形を含むことがある。
 *   分割は面の平面への射影で行い、射影で重ならない三角形だけを作るので、ねじれていても面が重なることはない。
 * - ただし、ずれが大きいと分け方（どの対角線を使うか）で形が変わる（差は最大でずれの約 2 倍）。
 *   面の大きさの 5% を超えるもの（折れ曲がった面など）は、形が一つに決まらないものとして拒否する。
 */
export const FACE_FLATNESS = 0.05;

export const MESH_FORMATS = Object.freeze(['glb', 'stl', 'obj']);

const bad = (code, message) => { throw new MeshInputError(code, message); };

/** 頂点を位置でまとめながらメッシュを組み立てる。有限でない値・範囲外の値・上限超過はここで止める。 */
function builder(limits) {
  const v = [];
  const f = [];
  const index = new Map();
  /** 頂点の検査だけ（頂点は作らない）。point と同じ順・同じ文で断る。 */
  const check = (x, y, z) => {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) bad('not_finite', '座標に数値でない値（NaN・無限大）が含まれています。');
    if (Math.abs(x) > limits.maxAbs || Math.abs(y) > limits.maxAbs || Math.abs(z) > limits.maxAbs) bad('out_of_range', '座標が大きすぎます（壊れたデータの可能性があります）。');
  };
  const point = (x, y, z) => {
    check(x, y, z);
    // -0 と 0 を同じ頂点として扱う
    const key = `${x + 0},${y + 0},${z + 0}`;
    let i = index.get(key);
    if (i === undefined) {
      i = v.length;
      v.push([x + 0, y + 0, z + 0]);
      index.set(key, i);
    }
    return i;
  };
  const triangle = (a, b, c) => {
    if (f.length >= limits.maxTriangles) bad('too_many_triangles', `三角形が多すぎます（上限 ${limits.maxTriangles.toLocaleString('en-US')}）。`);
    f.push([a, b, c]);
  };
  return { v, f, point, check, triangle };
}

// ---------------------------------------------------------------- STL

function parseBinaryStl(bytes, limits) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  if (count > limits.maxTriangles) bad('too_many_triangles', `三角形が多すぎます（上限 ${limits.maxTriangles.toLocaleString('en-US')}）。`);
  if (bytes.byteLength !== 84 + 50 * count) bad('malformed', 'STL の大きさが、記録された三角形の数と合いません。');
  const out = builder(limits);
  for (let i = 0; i < count; i++) {
    const o = 84 + i * 50 + 12; // 法線は使わない（頂点の並びから計算し直す）
    const ids = [0, 1, 2].map((k) => out.point(view.getFloat32(o + k * 12, true), view.getFloat32(o + k * 12 + 4, true), view.getFloat32(o + k * 12 + 8, true)));
    out.triangle(ids[0], ids[1], ids[2]);
  }
  return out;
}

const NUMBER = '[-+]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][-+]?\\d+)?';

// 正しい facet 1 つ（頂点ちょうど 3 つ）。現在の位置から照合する（sticky）。法線は使わないので書式だけ見る（省略・nan も許す）。
const VERTEX = `\\s+vertex\\s+(${NUMBER})\\s+(${NUMBER})\\s+(${NUMBER})`;
const STL_FACET = new RegExp(`facet(?:\\s+normal\\s+\\S+\\s+\\S+\\s+\\S+)?\\s+outer\\s+loop${VERTEX}${VERTEX}${VERTEX}\\s+endloop\\s+endfacet(?=\\s|$)`, 'y');
const STL_WORD = /\s*(\S+)/y;
const STL_SOLID = /^(?:end)?solid\b/;
const LINE_END = /[\r\n]/g;

/** 読めなかった k 番目の facet の、拒否の理由（頂点の数が違う・閉じていない・書式が違う）。 */
function badFacet(text, at, k) {
  const end = text.indexOf('endfacet', at + 5);
  const body = text.slice(at + 5, end === -1 ? text.length : end);
  if (end === -1 || /(?:^|\s)facet(?=\s|$)/.test(body)) bad('malformed', `STL の ${k} 番目の facet が endfacet で閉じていません。`);
  const count = body.match(/(?:^|\s)vertex(?=\s|$)/g)?.length ?? 0;
  if (count !== 3) bad('malformed', `STL の ${k} 番目の facet の頂点が ${count} 個です（3 個である必要があります）。`);
  bad('malformed', `STL の ${k} 番目の facet の書式が不正です（outer loop・endloop、座標の数値など）。`);
}

/**
 * ASCII の STL を facet（facet … outer loop … endloop … endfacet）の単位で読む。
 * 頂点を 3 つずつ数えるだけの読み方では、規格外の facet（4 頂点など）があると以降の組が黙ってずれ、別の形になる。
 * そこで 1 つの facet の頂点が 3 つでない・閉じていない・facet の外に語がある場合は、ファイル全体を拒否する。
 * solid / endsolid の行の残りは名前として読まない（名前の中の vertex などを拾わない。名前の一致も見ない）。
 * solid … endsolid の対応も確かめる: endsolid で閉じない solid（facet の境目で切れたファイルは、読めた分だけで
 * 閉じた殻に見えることがある）・solid の外の facet・対応する solid の無い endsolid は、ファイル全体を拒否する。
 * solid … endsolid が複数並ぶのはよい（入れ子は無い）。
 */
function parseAsciiStl(text, limits) {
  const out = builder(limits);
  let pos = 0;
  let facets = 0;
  let open = false; // solid の中か
  for (;;) {
    STL_WORD.lastIndex = pos;
    const word = STL_WORD.exec(text);
    if (!word) break; // 残りは空白だけ
    const at = STL_WORD.lastIndex - word[1].length;
    if (word[1] === 'facet') {
      if (!open) bad('malformed', `STL の facet が solid … endsolid の外にあります（${facets + 1} 番目の facet）。`);
      facets += 1;
      STL_FACET.lastIndex = at;
      const m = STL_FACET.exec(text);
      if (!m) badFacet(text, at, facets);
      const a = out.point(Number(m[1]), Number(m[2]), Number(m[3]));
      const b = out.point(Number(m[4]), Number(m[5]), Number(m[6]));
      const c = out.point(Number(m[7]), Number(m[8]), Number(m[9]));
      out.triangle(a, b, c);
      pos = STL_FACET.lastIndex;
    } else if (STL_SOLID.test(word[1])) {
      const end = word[1].startsWith('end');
      if (end && !open) bad('malformed', `STL の endsolid に対応する solid がありません（${facets} 番目の facet の後）。`);
      if (!end && open) bad('malformed', `STL の solid が endsolid で閉じないまま、次の solid が始まっています（${facets} 番目の facet の後）。`);
      open = !end;
      LINE_END.lastIndex = at;
      pos = LINE_END.exec(text) ? LINE_END.lastIndex : text.length;
    } else {
      // 入力の文字列はメッセージに入れない
      bad('malformed', `STL の facet の外に、読めない語があります（${facets} 番目の facet の後）。`);
    }
  }
  // 読めた分だけの形を返さない（部分的な成功にしない）
  if (open) bad('malformed', `STL の solid が endsolid で閉じていません（${facets} 番目の facet の後で終わっています。ファイルが途中で切れている可能性があります）。`);
  return out;
}

// ---------------------------------------------------------------- OBJ

/**
 * 平面から外れすぎず、4 つの角がすべて同じ向きに（厳密に）曲がる四角形か。そうなら凸で自己交差しないので、
 * これまでどおり先頭の頂点からの扇形で分けてよい。最も多い面なので、配列を作らずに計算する（判定の基準は triangulateFace と同じ）。
 */
function isConvexQuad(p0, p1, p2, p3) {
  const points = [p0, p1, p2, p3];
  const cx = (p0[0] + p1[0] + p2[0] + p3[0]) / 4;
  const cy = (p0[1] + p1[1] + p2[1] + p3[1]) / 4;
  const cz = (p0[2] + p1[2] + p2[2] + p3[2]) / 4;
  const size = Math.hypot(
    Math.max(p0[0], p1[0], p2[0], p3[0]) - Math.min(p0[0], p1[0], p2[0], p3[0]),
    Math.max(p0[1], p1[1], p2[1], p3[1]) - Math.min(p0[1], p1[1], p2[1], p3[1]),
    Math.max(p0[2], p1[2], p2[2], p3[2]) - Math.min(p0[2], p1[2], p2[2], p3[2]),
  );
  // 四角形の Newell 法の法線は、2 本の対角線の外積に等しい
  const ax = p2[0] - p0[0]; const ay = p2[1] - p0[1]; const az = p2[2] - p0[2];
  const bx = p3[0] - p1[0]; const by = p3[1] - p1[1]; const bz = p3[2] - p1[2];
  const nx = ay * bz - az * by;
  const ny = az * bx - ax * bz;
  const nz = ax * by - ay * bx;
  const length = Math.hypot(nx, ny, nz);
  if (!(length > 1e-10 * size * size)) return false;
  const ux = nx / length; const uy = ny / length; const uz = nz / length;
  const eps = 1e-12 * size * size;
  for (let i = 0; i < 4; i++) {
    const a = points[(i + 3) % 4];
    const b = points[i];
    const c = points[(i + 1) % 4];
    if (Math.abs((b[0] - cx) * ux + (b[1] - cy) * uy + (b[2] - cz) * uz) > FACE_FLATNESS * size) return false;
    const e1x = b[0] - a[0]; const e1y = b[1] - a[1]; const e1z = b[2] - a[2];
    const e2x = c[0] - b[0]; const e2y = c[1] - b[1]; const e2z = c[2] - b[2];
    if (!((e1y * e2z - e1z * e2y) * ux + (e1z * e2x - e1x * e2z) * uy + (e1x * e2y - e1y * e2x) * uz > eps)) return false;
  }
  return true;
}

/**
 * 4 頂点以上の面（多角形）を三角形に分ける。返すのは角の番号（0 始まり）の組で、向きは元の頂点の並びと同じ。
 *
 * 先頭の頂点からの扇形分割は、凹んだ多角形（U 字・L 字など）では面の外へはみ出す三角形と裏返った三角形を作る。
 * 辺のつながりと体積の合計は正しいままなので検査をすり抜け、形を壊したまま書き出せてしまう。そこで:
 * 1. 面の法線を Newell 法で求め（凹んでいても、ねじれていても安定）、面をその平面へ射影する。
 * 2. 輪郭が自己交差・接触・折り返していないことを確かめる（頂点数 n に対して O(n²)）。
 * 3. 耳切り法で分ける（O(n³) まで。n は maxFaceVertices で抑える）。凸な多角形では先頭の頂点からの扇形と同じ結果になる。
 * 三角形にできない面（面積が無い・平面から大きく外れる・輪郭が自己交差する）は、読み取り全体を拒否する。
 * 1〜3 の本体は polygon.js の triangulatePolygon（修復の穴埋めと共用。ここでは平面からのずれを FACE_FLATNESS に限る）。
 * @param {number[][]} points 角の位置
 * @param {number} line OBJ の行番号（メッセージ用）
 * @returns {number[][]}
 */
export function triangulateFace(points, line = 0) {
  const n = points.length;
  if (n === 4 && isConvexQuad(points[0], points[1], points[2], points[3])) return [[0, 1, 2], [0, 2, 3]];
  const result = triangulatePolygon(points, { flatness: FACE_FLATNESS });
  if (result.error) {
    const where = line ? `OBJ の ${line} 行目の面` : 'OBJ の面';
    bad('bad_face', `${where}を三角形に分けられません（${result.error}）。`);
  }
  return result.triangles;
}

const SPACE = /\s/;

/**
 * OBJ の位置（v）と面（f）だけを読む。
 * - 行の区切りは LF・CRLF・CR のどれでもよい。行末の \ は次の行へ続く（OBJ の仕様の継続行。間は空白 1 つとして扱う）。
 * - キーワードと値の区切りは任意の空白（タブを含む）。「v」「f」とちょうど一致する語だけを読み、vn・vt・vp などと取り違えない。
 *   区切りを空白 1 文字に限ると、タブの行が黙って読み飛ばされ、以降の頂点の番号もずれて別の形になる。
 * - OBJ には終わりの印が無いので、文の境目で切れたファイルは見分けられない。見分けられる切れ方（値の足りない v・f の行、
 *   面の中で終わり方のそろわない / で終わる頂点の指定、続く行の無い行末の \）は、ファイル全体を拒否する。
 */
function parseObj(text, limits) {
  const out = builder(limits);
  const ids = []; // OBJ の頂点番号（1 始まり）→ まとめた後の番号
  // CR だけの改行は LF にそろえる（CRLF の CR は行の trim で落ちるので、写し直さない）
  if (text.includes('\r') && /\r(?!\n)/.test(text)) text = text.replace(/\r\n?/g, '\n');
  let start = 0;
  let count = 0; // 読んだ物理的な行の数
  const nextRow = () => {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const row = text.slice(start, end).trim();
    start = end + 1;
    count += 1;
    return row;
  };
  while (start < text.length) {
    const line = count + 1; // メッセージに出す行番号（継続行は、始まりの行）
    let row = nextRow();
    const head = row.charCodeAt(0);
    // 継続行は v / f で始まる行（読む行）だけに効かせる。コメントなどの行末の \（Windows のパスなど）が、次の行を飲み込まない。
    if (head !== 118 && head !== 102) continue;
    let continued = false;
    if (row.endsWith('\\')) {
      // 継続した行は、物理的な行（行末の \ を除く）を集めて最後に 1 回だけつなぐ。つなぎながら末尾を調べ直すと、
      // 継続行の数の 2 乗の手間になる。つないだ文字列の末尾は、最後に読んだ行の末尾と同じなので、調べるのは最後の行だけでよい。
      continued = true;
      const pieces = [];
      let piece = row;
      while (piece.endsWith('\\')) {
        pieces.push(piece.slice(0, -1));
        // 続く行が無いまま終わる（ファイルが途中で切れた跡）。読めた分だけで読まない。
        if (start >= text.length) bad('malformed', `OBJ の ${line} 行目から続く行（行末の \\）が、続く行の無いままファイルの終わりになっています。`);
        piece = nextRow();
      }
      pieces.push(piece);
      row = pieces.join(' ').trim();
    }
    if (row.length === 1) bad('malformed', `OBJ の ${line} 行目に値がありません。`);
    // v / f の後に空白（タブなど）が続く行だけを読む。vn・vt・vp・fo などは 2 文字目が空白でないので読まない。
    const second = row.charCodeAt(1);
    if (second !== 32 && second !== 9 && !SPACE.test(row[1])) continue;
    if (head === 118) {
      const parts = row.split(/\s+/);
      if (parts.length < 4) bad('malformed', 'OBJ の頂点の行が不正です。');
      // 継続した行は、次の行を誤って飲み込んでいないこと（例: 行末の \ の次が別の v 行）を、すべての値が数であることで確かめる
      if (continued && parts.some((part, k) => k > 0 && !Number.isFinite(Number(part)))) bad('malformed', `OBJ の ${line} 行目から続く頂点の行（行末の \\）に、数でない値があります。`);
      ids.push(out.point(Number(parts[1]), Number(parts[2]), Number(parts[3])));
    } else {
      const parts = row.split(/\s+/).slice(1);
      if (parts.length < 3 || parts.length > limits.maxFaceVertices) bad('malformed', `OBJ の面の頂点数が不正です（3〜${limits.maxFaceVertices}）。`);
      // 「1/」「1/2/」「1//」は頂点の指定の途中で終わっている（v・v/vt・v/vt/vn・v//vn のどれでもない。切れたファイルの跡）。
      // ただし、面のすべての頂点が同じ形で / で終わる書き方（「1// 2// 3//」など。番号を省いて書き出すツールがある）は、切れた跡と見分けられないので読む。
      const tail = (part) => (part.endsWith('/') ? part.split('/').length : 0);
      if (parts.some((part) => tail(part) !== tail(parts[0]))) {
        bad('malformed', `OBJ の ${line} 行目の面の頂点の指定が、途中で終わっています（/ の後に番号がありません）。`);
      }
      const corner = parts.map((part) => {
        const raw = Number(part.split('/')[0]);
        if (!Number.isInteger(raw) || raw === 0) bad('malformed', 'OBJ の面の頂点番号が不正です。');
        const at = raw > 0 ? raw - 1 : ids.length + raw;
        if (at < 0 || at >= ids.length) bad('index_out_of_range', 'OBJ の面が、存在しない頂点を参照しています。');
        return ids[at];
      });
      if (corner.length === 3) {
        // 三角形はそのまま（面積ゼロなどは検査 checkMesh が数える）
        out.triangle(corner[0], corner[1], corner[2]);
        continue;
      }
      if (corner.length === 4) {
        // 最も多い凸な四角形は、配列を作らずに判定して、これまでどおり扇形で分ける
        const [a, b, c, d] = corner;
        if (a !== b && a !== c && a !== d && b !== c && b !== d && c !== d && isConvexQuad(out.v[a], out.v[b], out.v[c], out.v[d])) {
          out.triangle(a, b, c);
          out.triangle(a, c, d);
          continue;
        }
      }
      // 同じ位置の角が 2 回現れる多角形は、輪郭が自分自身に触れている（または長さ 0 の辺がある）。分け方が一つに決まらない。
      if (corner.some((id, k) => corner.indexOf(id) !== k)) bad('bad_face', `OBJ の ${line} 行目の面を三角形に分けられません（同じ位置の頂点が 2 回使われています）。`);
      for (const [p, q, r] of triangulateFace(corner.map((id) => out.v[id]), line)) out.triangle(corner[p], corner[q], corner[r]);
    }
  }
  return out;
}

// ---------------------------------------------------------------- GLB（glTF 2.0 のバイナリ）

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const COMPONENTS = { 5121: [1, 'getUint8'], 5123: [2, 'getUint16'], 5125: [4, 'getUint32'], 5126: [4, 'getFloat32'] };

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** 0 以上の整数。fallback を渡さない場合は必須（省略されていたら不正なデータとして止める）。 */
const uint = (value, fallback) => {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) bad('malformed', 'glTF の数値が不正です。');
  return value;
};

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** 列優先の 4×4 行列の積 a·b */
function multiply(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}
const numbers = (value, length) => {
  if (!Array.isArray(value) || value.length !== length || value.some((n) => typeof n !== 'number' || !Number.isFinite(n))) bad('malformed', 'glTF のノードの変換が不正です。');
  return value;
};
function localMatrix(node) {
  if (node.matrix !== undefined) return numbers(node.matrix, 16);
  const [tx, ty, tz] = node.translation === undefined ? [0, 0, 0] : numbers(node.translation, 3);
  const [x, y, z, w] = node.rotation === undefined ? [0, 0, 0, 1] : numbers(node.rotation, 4);
  const [sx, sy, sz] = node.scale === undefined ? [1, 1, 1] : numbers(node.scale, 3);
  return [
    (1 - 2 * (y * y + z * z)) * sx, (2 * (x * y + z * w)) * sx, (2 * (x * z - y * w)) * sx, 0,
    (2 * (x * y - z * w)) * sy, (1 - 2 * (x * x + z * z)) * sy, (2 * (y * z + x * w)) * sy, 0,
    (2 * (x * z + y * w)) * sz, (2 * (y * z - x * w)) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}
const determinant3 = (m) => m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);

function parseGlb(bytes, limits) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC) bad('malformed', 'GLB の先頭が不正です。');
  if (view.getUint32(4, true) !== 2) bad('unsupported', 'glTF 2.0 以外の GLB には対応していません。');
  if (view.getUint32(8, true) !== bytes.byteLength) bad('malformed', 'GLB に記録された長さが、実際の大きさと合いません。');

  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== CHUNK_JSON) bad('malformed', 'GLB の最初のチャンクが JSON ではありません。');
  if (jsonLength > limits.maxJsonBytes || 20 + jsonLength > bytes.byteLength) bad('malformed', 'GLB の JSON チャンクの長さが不正です。');
  let gltf;
  try { gltf = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, 20 + jsonLength))); } catch { bad('malformed', 'GLB の JSON を読めません。'); }
  if (!isObject(gltf)) bad('malformed', 'GLB の JSON が不正です。');
  // 入れ物の版（上の 2）とは別に、中身の版も確かめる。版の書かれていないもの・2.x 以外は、読み方が保証できないので読まない。
  if (!isObject(gltf.asset) || typeof gltf.asset.version !== 'string' || !/^2\.\d+$/.test(gltf.asset.version)) bad('unsupported', 'glTF 2.x 以外のデータには対応していません。');

  let bin = null;
  const binHeader = 20 + jsonLength;
  if (binHeader + 8 <= bytes.byteLength) {
    const binLength = view.getUint32(binHeader, true);
    if (view.getUint32(binHeader + 4, true) !== CHUNK_BIN || binHeader + 8 + binLength > bytes.byteLength) bad('malformed', 'GLB のバイナリチャンクが不正です。');
    bin = new DataView(bytes.buffer, bytes.byteOffset + binHeader + 8, binLength);
  }

  // 圧縮や量子化など、読み方を変える拡張が必須になっているファイルは読まない（誤った形として読んでしまうため）。
  if (Array.isArray(gltf.extensionsRequired) && gltf.extensionsRequired.length) bad('unsupported', `対応していない拡張が必須になっています（${gltf.extensionsRequired.slice(0, 3).map(String).join(', ').slice(0, 80)}）。`);
  const list = (key) => (gltf[key] === undefined ? [] : Array.isArray(gltf[key]) ? gltf[key] : bad('malformed', `glTF の ${key} が不正です。`));
  const buffers = list('buffers');
  const views = list('bufferViews');
  const accessors = list('accessors');
  const meshes = list('meshes');
  const nodes = list('nodes');
  const scenes = list('scenes');
  if (nodes.length > limits.maxNodes) bad('too_complex', 'ノードが多すぎます。');
  // 外部ファイル・data URI への参照は読まない。GLB に埋め込まれたバイナリ 1 つだけを使う。
  for (const buffer of buffers) if (!isObject(buffer) || buffer.uri !== undefined) bad('external_reference', '外部のファイルを参照するデータは読み込めません。');
  if (buffers.length > 1) bad('unsupported', 'バッファが複数あるデータには対応していません。');

  const accessor = (index, type, allowed) => {
    const a = accessors[uint(index)];
    if (!isObject(a)) bad('malformed', 'glTF のアクセサが見つかりません。');
    if (a.sparse !== undefined) bad('unsupported', '疎なアクセサには対応していません。');
    if (a.type !== type || !allowed.includes(a.componentType)) bad('unsupported', '対応していない形式の頂点データです。');
    const [size, getter] = COMPONENTS[a.componentType];
    const width = type === 'VEC3' ? 3 : 1;
    const bufferView = views[uint(a.bufferView)];
    if (!isObject(bufferView) || !bin || uint(bufferView.buffer, 0) !== 0) bad('malformed', 'glTF のバッファビューが不正です。');
    const viewOffset = uint(bufferView.byteOffset, 0);
    const viewLength = uint(bufferView.byteLength);
    const stride = uint(bufferView.byteStride, size * width);
    const offset = uint(a.byteOffset, 0);
    const count = uint(a.count);
    if (stride < size * width || viewOffset + viewLength > bin.byteLength) bad('malformed', 'glTF のバッファビューが範囲外です。');
    if (count > 0 && offset + (count - 1) * stride + size * width > viewLength) bad('malformed', 'glTF のアクセサが範囲外です。');
    return { count, read: (i, k) => bin[getter](viewOffset + offset + i * stride + k * size, true) };
  };

  // モーフ（形の変形）。既定の形 = 基底の POSITION + Σ 重み × ターゲットの POSITION の差分（glTF 2.0 の定義）。
  // 既定の重みは node.weights、無ければ mesh.weights、どちらも無ければすべて 0（基底の形のまま）。
  // 重みがすべて 0 なら、ターゲットは読まない（読めない形式のターゲットがあっても、基底の形を読めばよい）。
  // 0 でない重みがあるのに差分を読めない（疎なアクセサ・float 以外の量子化など）ときは、accessor() が全体を拒否する。
  // 読む量の上限。同じアクセサ・同じメッシュを多数のプリミティブ・ノードから参照できるので、読む量そのものを数える。
  // 上限はどれも 3 × 三角形の上限（maxTriangles）から決める（新しい定数を足さない）。超えたら、そのプリミティブの配列を
  // 読み始める前に全体を拒否する。ただし三角形の上限も超えると分かるもの（読み終えた三角形 ＋ ファイル全体のまだ読んでいない
  // プリミティブの読まずに分かる三角形。下の triangles）は、従来どおり「三角形が多すぎます」で断る（overflow）。
  // - 頂点のデータ（positions。位置のアクセサ）: 初めて使うアクセサの頂点数を 1 回だけ数える（同じアクセサは何度使っても 1 回）。
  //   どの頂点も面に使われるなら、頂点の数は（ファイル全体の）面の数の 3 倍以下。三角形の上限内で超えるのは、
  //   面に使われない頂点を大量に含むもの。
  // - 面の頂点の指定（corners。添字。添字の無いものは頂点の並び）: 参照ごとに数える（延べ）。三角形の並び（mode 4）で
  //   ちょうど 3 × 面の数。帯・扇のつなぎ目（面積の無い三角形）は三角形の上限に数えないので、ここで数えないと上限なく読める。
  // - モーフの差分（deltas）: 初めて使う差分のアクセサの頂点数（1 回だけ）＋ 0 でない重みのターゲットの照合（プリミティブごと）。
  // - 頂点の変換（converted。位置＋モーフ＋ノードの変換で、出力の頂点を作る）: 下の full と lazy を合わせた 1 つの延べ。
  //   変換で足すモーフの差分（convertedDeltas）も、変換 1 回につき重みが 0 でないターゲットの数で、同じく 1 つの延べにする。
  //   出力前の頂点の数は変換の延べ以下なので、正当な上限ちょうどのファイル（どの頂点も面に使う 40 万三角形 = 120 万頂点）と同じ水準で止まる。
  // 頂点の変換は、位置のアクセサ・重みが 0 でないターゲットの組・ノードの変換（の値）ごとに次のどちらかで行う:
  // - すべて変換する（full）: 従来どおり、アクセサのすべての頂点を変換する（使われない頂点も範囲を検査し、
  //   「使われない頂点」の数に入る）。1 つのノードだけが面に使う位置のアクセサ（単独）で、変換の延べに収まるとき。
  //   すべて変換するのはアクセサごとに 1 回まで（その延べは頂点のデータの延べ以下）。
  // - 参照された頂点だけ変換する（lazy）: 複数のノードが面に使う位置のアクセサ（共有。ファイル全体を先に 1 回だけ走査して決める）は、
  //   最初のノードからこちら。1 つの頂点のデータを多数のノード・メッシュが添字の範囲だけを分けて使う書き出し（正当）で、
  //   ノードごとに全頂点を変換すると「頂点数 × ノード数」の手間になるため。単独のアクセサでも、2 回目の変換（同じノードで
  //   モーフのターゲットの組が違うもの）と、すべて変換すると延べに収まらないものはこちら。
  //   変換するのは面が使う頂点だけ（同じ組・同じ変換の値で 1 回。変換の値が同じノードは使い回す）で、プリミティブを読む前に、
  //   その面の頂点の指定の数（その組と変換の値でまだ変換していない頂点の数が少なければそちら）が延べに収まることを確かめる
  //   （使い回すときに、変換済みの頂点を二重に数えない）。
  //   検査は full と同じに保つ（使われない頂点も、そのノードの変換をかけた座標で、有限であることと範囲を確かめる）:
  //   アクセサの生の値を 1 回だけ走査して、有限か・各座標の最小と最大（箱）を覚える。組ごと・変換の値ごとに、箱（モーフは差分の箱を
  //   重みで足した、安全側の箱）の 8 隅を変換し、丸めの余裕を見ても範囲内なら、すべての頂点が範囲内（アフィン変換の各座標の最大・最小は
  //   箱の隅でとる）。言えないとき（有限でない値がある・隅が範囲を超える）だけ、すべての頂点を変換して検査する（頂点は作らない。
  //   full と同じ順に調べるので、同じ文で断る）。この検査は頂点を作らない変換として、変換の延べ（converted）に数える。
  //   形（面と、面が使う頂点の位置）と、拒否する入力（読む量の上限による too_complex を除く）は full と同じ。
  //   違うのは「使われない頂点」の通知だけ（参照されない頂点が残ると数を示さない。下の unreferenced と parseMesh）。
  const maxReads = 3 * limits.maxTriangles;
  const reads = { positions: 0, corners: 0, deltas: 0, primitives: 0, converted: 0, convertedDeltas: 0 };
  const REPEATED = '（同じデータを複数の箇所から参照するものは、参照ごとに数えます）';
  const tooManyTriangles = () => bad('too_many_triangles', `三角形が多すぎます（上限 ${limits.maxTriangles.toLocaleString('en-US')}）。`);
  /** 読む量の上限を超えたとき。三角形の上限も超えるもの（triangles() が、まだ out.f に入っていない三角形の数を返す）は、三角形の上限で断る。 */
  const overflow = (message, triangles) => {
    if (out.f.length + triangles() > limits.maxTriangles) tooManyTriangles();
    bad('too_complex', message);
  };
  const spend = (key, amount, message, triangles) => {
    reads[key] += amount;
    if (reads[key] > maxReads) overflow(message, triangles);
  };
  const seenPositions = new Set(); // 頂点の数を数えた位置のアクセサ
  const seenDeltas = new Set(); // 頂点の数を数えた差分のアクセサ
  const fullyConverted = new Set(); // すべての頂点を変換した位置のアクセサ（すべて変換するのは 1 回まで）
  const scans = new Map(); // 生の値を走査したアクセサ → { finite, min, max }（アクセサごとに 1 回）

  let morphed = 0;
  const morphWeights = (node, mesh) => {
    const weights = node.weights ?? mesh.weights;
    if (weights === undefined) return null;
    if (!Array.isArray(weights)) bad('malformed', 'glTF のモーフの重み（weights）が不正です。');
    // 重みの並びはノードごとに調べるので、長さを先に抑える（同じ mesh.weights を多数のノードが使う）
    if (weights.length > limits.maxMorphTargets) bad('too_complex', 'モーフターゲット（形の変形）が多すぎます。');
    if (weights.some((w) => typeof w !== 'number' || !Number.isFinite(w))) bad('malformed', 'glTF のモーフの重み（weights）が不正です。');
    return weights.some((w) => w !== 0) ? weights : null;
  };
  const morphDeltas = (primitive, weights, count) => {
    const targets = primitive.targets === undefined ? [] : Array.isArray(primitive.targets) ? primitive.targets : bad('malformed', 'glTF のモーフターゲット（targets）が不正です。');
    if (!weights) return [];
    if (targets.length !== weights.length) bad('malformed', 'glTF のモーフの重みの数が、モーフターゲットの数と合いません。');
    const deltas = [];
    targets.forEach((target, k) => {
      if (!isObject(target)) bad('malformed', 'glTF のモーフターゲットが不正です。');
      if (weights[k] === 0 || target.POSITION === undefined) return;
      const delta = accessor(target.POSITION, 'VEC3', [5126]);
      if (delta.count !== count) bad('malformed', 'glTF のモーフターゲットの頂点数が、元の頂点数と合いません。');
      // 3 つ目は、同じ読み取りを使い回すための目印（何番目のターゲットが、どのアクセサを使うか）。4 つ目はアクセサの番号。
      deltas.push([weights[k], delta, `${k}:${target.POSITION}`, target.POSITION]);
    });
    // ここまでは範囲の照合だけで、差分はまだ読んでいない（数えるのは呼び出し側。読むかどうかで数え方が変わる）
    if (deltas.length) morphed += 1;
    return deltas;
  };

  const out = builder(limits);
  /** 頂点 i の位置を読み、モーフとノードの変換をかけて、まとめた後の頂点の番号を返す。 */
  const convert = (position, deltas, world, i) => {
    let x = position.read(i, 0);
    let y = position.read(i, 1);
    let z = position.read(i, 2);
    for (const [w, delta] of deltas) {
      x += w * delta.read(i, 0);
      y += w * delta.read(i, 1);
      z += w * delta.read(i, 2);
    }
    const wx = world[0] * x + world[4] * y + world[8] * z + world[12];
    const wy = world[1] * x + world[5] * y + world[9] * z + world[13];
    const wz = world[2] * x + world[6] * y + world[10] * z + world[14];
    // glTF は Y が上。アプリは Z が上（回転なので、面の向きは変わらない）。
    return out.point(wx, -wz, wy);
  };
  /** convert と同じ計算で頂点 i を検査するだけ（頂点は作らない。point と同じ順・同じ文で断る）。計算は convert と必ず同じに保つ。 */
  const inspect = (position, deltas, world, i) => {
    let x = position.read(i, 0);
    let y = position.read(i, 1);
    let z = position.read(i, 2);
    for (const [w, delta] of deltas) {
      x += w * delta.read(i, 0);
      y += w * delta.read(i, 1);
      z += w * delta.read(i, 2);
    }
    const wx = world[0] * x + world[4] * y + world[8] * z + world[12];
    const wy = world[1] * x + world[5] * y + world[9] * z + world[13];
    const wz = world[2] * x + world[6] * y + world[10] * z + world[14];
    out.check(wx, -wz, wy);
  };
  /** アクセサの生の値を 1 回だけ走査する（有限か・各座標の最小と最大）。手間は頂点のデータ・差分の延べに数えてある。 */
  const scan = (index, data) => {
    let result = scans.get(index);
    if (result) return result;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    let finite = true;
    for (let i = 0; i < data.count && finite; i++) {
      for (let k = 0; k < 3; k++) {
        const value = data.read(i, k);
        if (!Number.isFinite(value)) finite = false;
        else {
          if (value < min[k]) min[k] = value;
          if (value > max[k]) max[k] = value;
        }
      }
    }
    result = { finite, min, max };
    scans.set(index, result);
    return result;
  };
  /**
   * 組（位置＋重みが 0 でない差分）にノードの変換をかけたすべての頂点が、有限で座標の範囲（maxAbs）に収まると、生の値の箱から言えるか。
   * モーフをかけた頂点は、位置の箱に「重み × 差分の箱」を足した箱に入る。変換の各座標は頂点のアフィン関数なので、箱の中での最大・最小は
   * 8 隅のどれかでとる。計算の丸め（足し算の数に比例し、項の絶対値の和 size に対して 1e-13 程度）に対して、size の 1e-9 の余裕をとる。
   * 安全側である根拠は、隅の計算を convert と同じ順・同じ演算で行うこと（丸めは単調なので、頂点の計算値は隅の計算値の間に入る）。
   * 計算は convert と必ず同じに保つ。余裕は、順を変えてしまったときの保険。
   */
  const withinRange = (source, position, deltas, world) => {
    if (position.count === 0) return true;
    const base = scan(source, position);
    if (!base.finite) return false;
    const lo = [...base.min];
    const hi = [...base.max];
    const magnitude = [0, 1, 2].map((k) => Math.max(Math.abs(lo[k]), Math.abs(hi[k])));
    for (const [w, delta, , target] of deltas) {
      const box = scan(target, delta);
      if (!box.finite) return false;
      for (let k = 0; k < 3; k++) {
        const a = w * box.min[k];
        const b = w * box.max[k];
        lo[k] += Math.min(a, b);
        hi[k] += Math.max(a, b);
        magnitude[k] += Math.abs(w) * Math.max(Math.abs(box.min[k]), Math.abs(box.max[k]));
      }
    }
    for (let r = 0; r < 3; r++) {
      const size = Math.abs(world[r]) * magnitude[0] + Math.abs(world[4 + r]) * magnitude[1] + Math.abs(world[8 + r]) * magnitude[2] + Math.abs(world[12 + r]);
      let peak = 0;
      for (let c = 0; c < 8; c++) {
        const x = c & 1 ? hi[0] : lo[0];
        const y = c & 2 ? hi[1] : lo[1];
        const z = c & 4 ? hi[2] : lo[2];
        peak = Math.max(peak, Math.abs(world[r] * x + world[4 + r] * y + world[8 + r] * z + world[12 + r]));
      }
      if (!(peak + 1e-9 * size <= limits.maxAbs)) return false; // 有限でない値（NaN を含む）も、ここで false
    }
    return true;
  };
  /**
   * 読まずに分かる三角形の数（三角形の並びは添字の数の 1/3、添字の無い帯・扇は頂点の数 − 2）。分からないものは 0。
   * 添字のある帯・扇は、つなぎ目（同じ頂点を 2 回使う面積の無い三角形）を数えないので、添字を読まないと分からない。
   */
  const knownTriangles = (mode, indices, count) => (mode === 4 ? (count % 3 === 0 ? count / 3 : 0) : indices ? 0 : Math.max(count - 2, 0));
  /** 添字のある帯・扇の三角形の数（つなぎ目を除く）。読む量の上限を超えて断るときに 1 回だけ使う（手間はこの添字の数まで）。 */
  const stripTriangles = (indices, count, strip) => {
    if (count < 3) return 0;
    let n = 0;
    const first = indices.read(0, 0); // 扇の中心
    let a = first;
    let b = indices.read(1, 0);
    for (let t = 0; t + 2 < count; t++) {
      const c = indices.read(t + 2, 0);
      const p = strip ? a : first; // 帯は (t, t+1, t+2)、扇は (t+1, t+2, 0)。並びの入れ替えは、面積が無いかの判定に関係しない
      if (p !== b && b !== c && c !== p) n += 1;
      a = b;
      b = c;
    }
    return n;
  };
  /** 添字のアクセサ（無ければ null）。形式が不正なら undefined（拒否は従来どおりの順で、下の本来の呼び出しが行う）。 */
  const peekIndices = (primitive) => {
    if (primitive.indices === undefined) return null;
    try { return accessor(primitive.indices, 'SCALAR', [5121, 5123, 5125]); } catch (error) {
      if (error instanceof MeshInputError) return undefined;
      throw error;
    }
  };
  /** プリミティブの読まずに分かる三角形の数（点・線、読めない・不正なものは 0。拒否は従来どおりの順で、本来の読み取りが行う）。 */
  const knownOf = (primitive) => {
    try {
      const mode = uint(primitive.mode, 4);
      if (mode < 4 || mode > 6) return 0;
      const indices = peekIndices(primitive);
      if (indices === undefined) return 0;
      return knownTriangles(mode, indices, indices ? indices.count : accessor(primitive.attributes.POSITION, 'VEC3', [5126]).count);
    } catch (error) {
      if (error instanceof MeshInputError || error instanceof TypeError) return 0;
      throw error;
    }
  };
  /**
   * 読む前に、ファイル全体（シーンから辿る各ノードのメッシュの各プリミティブ。同じメッシュはノードごと）を 1 回だけ走査する。配列は読まない。
   * - known: 読まずに分かる三角形の合計。読む量の上限で断るときに使う（位置のアクセサ 1 つを多数のプリミティブ・ノードが添字の範囲で
   *   分けて使うものは、位置の上限に当たった時点では、三角形の多くがまだ読んでいないプリミティブにある）。辿れないもの・不正なものは数えない（下界）。
   * - shared: 複数のノードが面（三角形・帯・扇）に使う位置のアクセサ。1 つのノードの中の複数のプリミティブは数えない
   *   （同じ組なら変換を使い回すので手間が増えない。モーフの組が違うものは、変換するときに lazy にする）。
   *   ここで分類を誤っても（不正なファイル）、上界は変わらない（すべて変換するのはアクセサごとに 1 回まで・変換の延べは常に数える）。
   * 手間はノードの数（各ノード 1 回）と、プリミティブの延べの上限（超えた分は数えない）と、JSON の大きさで抑える。
   */
  const survey = () => {
    let known = 0;
    let counted = 0;
    const seen = new Set();
    const owner = new Map(); // 位置のアクセサ → 最初に面に使ったノード
    const shared = new Set();
    const visit = (index, depth) => {
      if (depth > limits.maxDepth || counted > limits.maxPrimitives || !Number.isInteger(index) || seen.has(index)) return;
      seen.add(index);
      const node = nodes[index];
      if (!isObject(node)) return;
      const mesh = Number.isInteger(node.mesh) ? meshes[node.mesh] : undefined;
      if (isObject(mesh) && Array.isArray(mesh.primitives)) {
        for (const primitive of mesh.primitives) {
          if (++counted > limits.maxPrimitives) return;
          known += knownOf(primitive);
          if (!isObject(primitive) || !isObject(primitive.attributes)) continue;
          const mode = primitive.mode === undefined ? 4 : primitive.mode;
          const position = primitive.attributes.POSITION;
          if (!Number.isInteger(mode) || mode < 4 || mode > 6 || !Number.isInteger(position)) continue; // 点・線は変換しない
          const first = owner.get(position);
          if (first === undefined) owner.set(position, index);
          else if (first !== index) shared.add(position);
        }
      }
      if (Array.isArray(node.children)) for (const child of node.children) visit(child, depth + 1);
    };
    for (const root of roots) visit(root, 0);
    return { known, shared };
  };
  let fileKnown = 0; // survey の known
  let sharedPositions = new Set(); // survey の shared
  let processedKnown = 0; // 読み終えた（out.f に入れた）プリミティブの、読まずに分かる三角形の合計（survey と同じ数え方）
  let skipped = 0;
  let stitches = 0;
  const visited = new Set();
  // 読み取りの使い回し: 材質ごとにプリミティブを分けるファイルは、位置のアクセサ 1 つを共有し、添字だけを分ける。
  // 位置のアクセサと重みが 0 でないターゲットの組と、ノードの変換（行列の値）が同じなら、変換した結果（まとめた後の頂点の番号）は
  // 同じになるので、変換するのも延べに数えるのも 1 回にする（同じノードの中、または変換の値が同じ別のノード）。
  // 結果は変換し直したときと同じ（同じ位置は builder が同じ番号にまとめ、新しい頂点は増えない）。
  // 変換が違えば変換し直す（すべて変換するか、参照された頂点だけを変換するかは、上の full / lazy）。
  // 同じノードの中で、同じ位置のアクセサをモーフのターゲットの組を変えて使うものは、組ごとに変換し直す（2 つ目の組からは lazy）。
  const cache = new Map(); // 組と変換の値 → { ids }（full）または { slots / map: 変換した頂点 → 番号, size: その数, count }（lazy）
  const walk = (index, parent, depth) => {
    if (depth > limits.maxDepth) bad('too_complex', 'ノードの入れ子が深すぎます。');
    const node = nodes[uint(index)];
    if (!isObject(node)) bad('malformed', 'glTF のノードが見つかりません。');
    if (visited.has(index)) bad('malformed', 'glTF のノードが循環しているか、重複して参照されています。');
    visited.add(index);
    const world = multiply(parent, localMatrix(node));
    // 既定の形が、基底の POSITION とノードの変換だけでは決まらないもの（黙って別の形を読まないよう、拒否する）
    // - スキン: 形は骨格（関節のノード）の姿勢で決まり、メッシュのノードの変換は使わない。
    // - GPU インスタンス化（EXT_mesh_gpu_instancing）: 同じメッシュを、属性の数だけ別の位置に置く。必須でなくてもよい拡張なので、
    //   extensionsRequired だけでは見つからない。読まずに進むと、1 つだけ置いた別の形になる。
    if (node.skin !== undefined) bad('unsupported', 'スキン（骨格で変形するメッシュ）には対応していません（既定の姿勢の形を求められないため）。');
    if (isObject(node.extensions) && node.extensions.EXT_mesh_gpu_instancing !== undefined) bad('unsupported', 'GPU インスタンス化（EXT_mesh_gpu_instancing）には対応していません。');
    if (node.mesh !== undefined) {
      const mesh = meshes[uint(node.mesh)];
      if (!isObject(mesh) || !Array.isArray(mesh.primitives)) bad('malformed', 'glTF のメッシュが不正です。');
      const weights = morphWeights(node, mesh);
      const mirrored = determinant3(world) < 0; // 鏡映の変換では、面の向きを保つために頂点の並びを入れ替える
      const placement = world.join(',');
      // 点・線（読まずに通知するもの）も数える。並びを 1 つも調べる前に断る。
      // このメッシュの読まずに分かる三角形だけで三角形の上限を超えるなら、三角形の上限で断る（手間はこのメッシュのプリミティブの数まで）。
      reads.primitives += mesh.primitives.length;
      if (reads.primitives > limits.maxPrimitives) {
        overflow('プリミティブ（面の集まり）が多すぎます。', () => mesh.primitives.reduce((sum, primitive) => sum + knownOf(primitive), 0));
      }
      for (const primitive of mesh.primitives) {
        if (!isObject(primitive) || !isObject(primitive.attributes)) bad('malformed', 'glTF のプリミティブが不正です。');
        // 0〜3 は点・線（面でないので読まない）、4 は三角形、5 は三角形の帯、6 は三角形の扇。それ以外は glTF に無い。
        const mode = uint(primitive.mode, 4);
        if (mode > 6) bad('malformed', 'glTF のプリミティブの種類（mode）が不正です。');
        if (mode < 4) { skipped += 1; continue; }
        const position = accessor(primitive.attributes.POSITION, 'VEC3', [5126]);
        const deltas = morphDeltas(primitive, weights, position.count);
        // ここから下で配列を読む前に、三角形の数と読む量を確かめる。添字の形式が不正なものは、従来どおり位置を変換した後に断る。
        const peeked = peekIndices(primitive);
        const corners = peeked === undefined ? 0 : peeked ? peeked.count : position.count;
        // 1. 三角形の上限（読まずに数が分かるもの）。読む量の上限より先に確かめる（どちらも超えるなら、三角形の上限の文で断る）。
        const known = peeked === undefined ? 0 : knownTriangles(mode, peeked, corners);
        if (out.f.length + known > limits.maxTriangles) tooManyTriangles();
        // 読む量の上限で断るときの三角形の数: 読み終えたもの（out.f）＋ このプリミティブ（添字のある帯・扇は添字を 1 回読んで数える）
        // ＋ まだ読んでいない他のプリミティブの読まずに分かる数（ファイル全体の合計から、読み終えた分とこのプリミティブの分を除く）。
        const triangles = () => {
          const rest = Math.max(fileKnown - processedKnown - known, 0);
          if (out.f.length + rest > limits.maxTriangles) return rest; // 他だけで超える（このプリミティブの添字は読まない）
          return rest + (peeked !== undefined && peeked && mode !== 4 ? stripTriangles(peeked, corners, mode === 5) : known);
        };
        // 2. 読む量の上限
        const source = primitive.attributes.POSITION;
        const key = `${[source, ...deltas.map(([w, , target]) => `${target}*${w}`)].join(',')}|${placement}`; // 重みも変換の一部
        let entry = cache.get(key);
        const DELTAS = `読み取るモーフの差分が多すぎます${REPEATED}。`;
        spend('deltas', deltas.length, DELTAS, triangles); // ターゲットの照合（上の morphDeltas）は、使い回すときも毎回する
        if (!seenPositions.has(source)) {
          seenPositions.add(source);
          spend('positions', position.count, '頂点のデータが多すぎます（どの面にも使われない頂点を大量に含むものは読みません）。', triangles);
        }
        for (const [, delta, , target] of deltas) {
          if (seenDeltas.has(target)) continue;
          seenDeltas.add(target);
          spend('deltas', delta.count, DELTAS, triangles);
        }
        // 頂点の変換の延べ（full と lazy で 1 つ）。full は単独のアクセサの最初の変換で、すべて変換しても延べに収まるときだけ。
        // lazy で新しく変換する頂点は、このプリミティブの面の頂点の指定の数と、この組と変換の値でまだ変換していない頂点の数
        // （アクセサの頂点の数 − 使い回す表で変換済みの数 entry.size）の小さい方まで。変換済みの頂点は表から引くだけで変換しないので、
        // 同じ組と変換の値を使い回すノード・プリミティブで、変換済みの頂点を二重に予約しない（予約は実際に行う変換の上界のまま）。
        // ここでは収まることを確かめるだけで、延べに足すのは実際に変換した数（同じ頂点を参照する面が多くても 1 回）。
        const full = !entry && !sharedPositions.has(source) && !fullyConverted.has(source)
          && reads.converted + position.count <= maxReads && reads.convertedDeltas + position.count * deltas.length <= maxReads;
        // 座標の範囲: lazy で新しく変換する組は、生の値の箱で範囲内と言えなければ、すべての頂点を検査する。検査は頂点を作らない変換なので、
        // 頂点の変換と同じ延べに数える（検査と変換を合わせて 3 × maxTriangles）。生の値の走査は、頂点のデータ・差分の延べ（上）で数えてある。
        // 生の値の走査（と検査）は、変換する頂点が延べに収まると分かってから行う。
        let checking = 0;
        if (entry ? !entry.ids : !full) {
          const reserve = Math.min(corners, position.count - (entry ? entry.size : 0));
          if (reads.converted + reserve > maxReads) overflow(`読み取る頂点が多すぎます${REPEATED}。`, triangles);
          if (reads.convertedDeltas + reserve * deltas.length > maxReads) overflow(DELTAS, triangles);
          if (!entry && !withinRange(source, position, deltas, world)) {
            checking = position.count;
            if (reads.converted + checking + reserve > maxReads || reads.convertedDeltas + (checking + reserve) * deltas.length > maxReads) {
              overflow(`座標の範囲を確かめる頂点が多すぎます${REPEATED}。`, triangles);
            }
          }
        }
        const exact = checking > 0;
        spend('corners', corners, `読み取る面の頂点の指定が多すぎます${REPEATED}。`, triangles);
        processedKnown += known; // ここから下は読む量の上限で断らない（このプリミティブの三角形は out.f に入る）
        // 3. 頂点の変換
        if (!entry) {
          if (full) {
            reads.converted += position.count;
            reads.convertedDeltas += position.count * deltas.length;
            fullyConverted.add(source);
            const ids = new Array(position.count);
            for (let i = 0; i < position.count; i++) ids[i] = convert(position, deltas, world, i);
            entry = { ids };
          } else {
            // full と同じ順に、すべての頂点を検査する（頂点は作らない）。有限でない値・範囲外の値があれば、full と同じ文で断る。
            if (exact) {
              reads.converted += checking;
              reads.convertedDeltas += checking * deltas.length;
              for (let i = 0; i < position.count; i++) inspect(position, deltas, world, i);
            }
            // 変換した頂点の番号の表。アクセサの頂点の数が、このプリミティブで変換しうる数の 4 倍以下なら配列（速い）、それより大きければ
            // Map（多数のノードが小さな範囲だけを使うもの）。配列の大きさの合計は、面の頂点の指定の延べの 4 倍以下。
            const slots = position.count <= 4 * Math.min(corners, position.count) ? new Int32Array(position.count).fill(-1) : null;
            entry = { slots, map: slots ? null : new Map(), size: 0, count: position.count };
          }
          cache.set(key, entry);
        }
        const { ids } = entry;
        const lazyId = (i) => {
          reads.converted += 1;
          reads.convertedDeltas += deltas.length;
          entry.size += 1;
          return convert(position, deltas, world, i);
        };
        // Map の表は、変換した頂点が頂点の数の 1/4 に達したら配列に移す（変換の値が同じ多数のノードで使い回すもの。配列の大きさは変換の延べの 4 倍以下）
        const promote = () => {
          entry.slots = new Int32Array(entry.count).fill(-1);
          for (const [i, id] of entry.map) entry.slots[i] = id;
          entry.map = null;
        };
        const idOf = ids ? (i) => ids[i] : (i) => {
          if (entry.slots) {
            let id = entry.slots[i];
            if (id < 0) entry.slots[i] = id = lazyId(i);
            return id;
          }
          let id = entry.map.get(i);
          if (id === undefined) {
            entry.map.set(i, id = lazyId(i));
            if (4 * entry.size >= entry.count) promote();
          }
          return id;
        };
        const indices = primitive.indices === undefined ? null : accessor(primitive.indices, 'SCALAR', [5121, 5123, 5125]);
        const count = indices ? indices.count : position.count;
        const vertex = (i) => {
          const id = indices ? indices.read(i, 0) : i;
          if (id >= position.count) bad('index_out_of_range', '面が、存在しない頂点を参照しています。');
          return id;
        };
        if (mode === 4) {
          if (count % 3 !== 0) bad('malformed', '三角形の頂点の数が 3 の倍数ではありません。');
          for (let i = 0; i < count; i += 3) {
            if (mirrored) out.triangle(idOf(vertex(i)), idOf(vertex(i + 2)), idOf(vertex(i + 1)));
            else out.triangle(idOf(vertex(i)), idOf(vertex(i + 1)), idOf(vertex(i + 2)));
          }
          continue;
        }
        // 帯・扇は glTF 2.0 の定義どおりに三角形へ展開する（三角形の数の上限は、展開した後の数を builder で数える）。
        // - 帯: i 番目の三角形は (i, i+1, i+2)。奇数番目は (i, i+2, i+1) と並びを入れ替える（入れ替えないと 1 枚おきに裏返る）。
        // - 扇: i 番目の三角形は (i+1, i+2, 0)。
        // 同じ頂点（添字）を 2 回使う三角形は、帯どうしをつなぐための面積の無いもので、面ではないので読まない（数は知らせる）。
        if (count === 0) continue;
        if (count < 3) bad('malformed', '三角形の帯・扇の頂点が 3 つ未満です。');
        const strip = mode === 5;
        let x = vertex(0); // 帯: v[t]（窓の古い方）。扇: v[0]（中心、動かない）
        let y = vertex(1); // 帯: v[t+1]。扇: v[t+1]
        for (let t = 0; t + 2 < count; t++) {
          const z = vertex(t + 2);
          let p; let q; let r;
          if (strip) {
            if (t % 2) { p = x; q = z; r = y; } else { p = x; q = y; r = z; }
            x = y;
          } else {
            p = y; q = z; r = x;
          }
          y = z;
          if (p === q || q === r || r === p) stitches += 1;
          else if (mirrored) out.triangle(idOf(p), idOf(r), idOf(q));
          else out.triangle(idOf(p), idOf(q), idOf(r));
        }
      }
    }
    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) bad('malformed', 'glTF のノードの子が不正です。');
      for (const child of node.children) walk(child, world, depth + 1);
    }
  };

  let roots;
  if (scenes.length) {
    const scene = scenes[uint(gltf.scene, 0)];
    if (!isObject(scene) || (scene.nodes !== undefined && !Array.isArray(scene.nodes))) bad('malformed', 'glTF のシーンが不正です。');
    roots = scene.nodes ?? [];
  } else {
    // シーンが無いファイルは、どこからも参照されていないノードを根とみなす。
    const children = new Set(nodes.flatMap((node) => (isObject(node) && Array.isArray(node.children) ? node.children : [])));
    roots = nodes.map((_, i) => i).filter((i) => !children.has(i));
  }
  ({ known: fileKnown, shared: sharedPositions } = survey());
  for (const root of roots) walk(root, IDENTITY, 0);
  // lazy で参照されなかった頂点: 組と変換の値ごとの（頂点の数 − 面が参照した相異なる頂点の数）の合計。0 でなければ、作らなかった
  // 使われない頂点がある（作っていないので、他の頂点とまとめた後の数は分からない。組と変換ごとの延べで、ファイルにある頂点の数を超えうる）。
  // parseMesh は、これが 0 でないとき「使われない頂点」の通知に数を示さない。手間は組の数（プリミティブの延べ以下）。
  let unreferenced = 0;
  for (const entry of cache.values()) if (!entry.ids) unreferenced += entry.count - entry.size;
  return { ...out, skipped, stitches, morphed, unreferenced };
}

// ---------------------------------------------------------------- 入口

/** 先頭のバイト列から形式を判定する（拡張子や申告された種類は信用しない）。 */
export function detectMeshFormat(bytes) {
  if (bytes.byteLength >= 12 && new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) === GLB_MAGIC) return 'glb';
  if (bytes.byteLength >= 84) {
    const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true);
    if (bytes.byteLength === 84 + 50 * count) return 'stl';
  }
  const head = new TextDecoder('utf-8').decode(bytes.subarray(0, 512));
  if (/^\s*solid\b/.test(head)) return 'stl-ascii';
  if (/^(?:\s*#[^\n]*\n|\s*\n)*\s*(?:v|vn|vt|o|g|mtllib|usemtl|s)\s/.test(head)) return 'obj';
  return null;
}

/** 使われていない頂点の数を正確に数えられないとき（GLB で面が参照する頂点だけを読んだもの）の通知。 */
export const UNUSED_VERTICES_UNCOUNTED = 'どの面にも使われていない頂点は読み込みませんでした（面が使う頂点だけを読んだため、数は示しません）。';

/** 面が参照していない頂点を除き、面の添字を詰め直す（面の順序と向きは変えない）。 */
function dropUnusedVertices(v, f) {
  const index = new Int32Array(v.length).fill(-1);
  const kept = [];
  const faces = f.map((face) => face.map((i) => {
    if (index[i] < 0) {
      index[i] = kept.length;
      kept.push(v[i]);
    }
    return index[i];
  }));
  return { v: kept, f: faces, dropped: v.length - kept.length };
}

/**
 * @param {Uint8Array} bytes 外部から受け取ったファイルの中身
 * @param {{limits?: Partial<typeof MESH_LIMITS>}} [options]
 * @returns {{mesh: {v: number[][], f: number[][]}, format: 'glb'|'stl'|'obj', notes: string[]}}
 * @throws {MeshInputError} 読めない・上限を超える・不正なデータ
 */
export function parseMesh(bytes, { limits: overrides = {} } = {}) {
  const limits = { ...MESH_LIMITS, ...overrides };
  if (!(bytes instanceof Uint8Array)) bad('malformed', 'メッシュのデータはバイト列で渡します。');
  if (bytes.byteLength === 0) bad('empty', 'データが空です。');
  if (bytes.byteLength > limits.maxBytes) bad('too_large', `データが大きすぎます（上限 ${Math.round(limits.maxBytes / 1024 / 1024)}MB）。`);
  const detected = detectMeshFormat(bytes);
  if (!detected) bad('unknown_format', '対応していない形式です（GLB / STL / OBJ）。');
  let built;
  try {
    if (detected === 'glb') built = parseGlb(bytes, limits);
    else if (detected === 'stl') built = parseBinaryStl(bytes, limits);
    else {
      const text = new TextDecoder('utf-8').decode(bytes);
      built = detected === 'obj' ? parseObj(text, limits) : parseAsciiStl(text, limits);
    }
  } catch (error) {
    if (error instanceof MeshInputError) throw error;
    // 範囲外の読み取り（RangeError）など、検査をすり抜けた壊れ方も「不正なデータ」として返す。
    if (error instanceof RangeError || error instanceof TypeError) bad('malformed', 'データが壊れているため、読み込めません。');
    throw error;
  }
  if (!built.f.length) bad('empty', '三角形が 1 つも含まれていません。');
  const notes = [];
  if (built.skipped) notes.push(`面でない要素（点・線）${built.skipped} 個は読み込みませんでした。`);
  if (built.morphed) notes.push(`モーフ（形の変形）を、ファイルに書かれた既定の重みで反映して読み込みました（${built.morphed} 個の面の集まり）。`);
  if (built.stitches) notes.push(`三角形の帯・扇の中の、同じ頂点を 2 回使う面積の無い三角形 ${built.stitches} 個（帯をつなぐためのもの）は読み込みませんでした。`);
  // どの面にも使われていない頂点は捨てる。残すと外寸に数えられ、大きさ・置き方・加工の位置が実際の形とずれる。
  // 数は、すべての頂点を変換して作り、まとめてから面に使われない頂点を数えたもの（mesh.dropped）だけが正確（main と同じ数）。
  // GLB で面が参照する頂点だけを変換したもの（lazy）に参照されない頂点が残ると（built.unreferenced > 0）、その頂点は作っていないので
  // まとめられず、組と変換ごとの延べになる（ファイルにある頂点の数を超えうる）。そのときは数を示さない文にする。
  // lazy でもすべての頂点が参照されたなら（unreferenced = 0）、作った頂点の集まりはすべて変換したときと同じなので、数は正確。
  const mesh = dropUnusedVertices(built.v, built.f);
  if (built.unreferenced) notes.push(UNUSED_VERTICES_UNCOUNTED);
  else if (mesh.dropped) notes.push(`どの面にも使われていない頂点 ${mesh.dropped} 個は読み込みませんでした。`);
  return { mesh: { v: mesh.v, f: mesh.f }, format: detected === 'stl-ascii' ? 'stl' : detected, notes };
}
