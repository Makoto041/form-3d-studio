// 利用者が取り込むファイル（STL / OBJ / GLB）の「単位」と「上の向き」の確認。純関数と凍結した語彙だけ（I/O・副作用なし）。
//
// 方針（ROADMAP.md「Phase 6.5 の取込契約」）:
//   - 形式の仕様が決めている単位・軸（例: GLB はメートル・Y が上）は「形式上の値」として示すだけで、黙って採用しない。
//     利用者が確認するまで、大きさは決まらない（操作の一覧は空のまま = 既存の検査の「大きさが未定」で書き出せない）。
//   - 単位が分からないとき（STL・OBJ は形式が単位を決めていない）に mm と仮定しない。候補ごとの換算後の mm 寸法を並べ、
//     利用者が選ぶ。「分からない」を選んだら確認は成立しない（大きさを直接指定する既存の操作を使う）。
//   - 確認の結果は、既存の決定論的な操作（orient・scale。shared/mesh/asset.js）に変換する。新しい操作の種類は足さない。
//     元のメッシュ・元のバイト列は変えない。
//   - 元の単位・軸・換算（誰が決めたか、係数、丸めで生じた差）を記録する形（frame）を返す。保存データへの結線はこのファイルでは行わない。
//   - 記録が無い古い資産の単位・軸は「不明」（null）のまま扱い、推測で補わない。
//   - 記録の検査は、実物（読み取った形式と外寸）との照合を必須にする。記録だけを見て信用しない。
//   - 生成プロバイダーの出力は、形式によらず物理寸法は未指定（shared/gen の契約）。この確認は、利用者が取り込むファイルだけが対象。
//
// 既知の制約: 既存の scale 操作は目標を 0.1 mm に丸める。換算後の最長辺が 0.1 mm の倍数でないと、全体がその比だけずれる
// （例: 最長辺 25.44 mm → 25.4 mm。比で 0.16%。5 mm 級の小さな形では最大で約 1%）。ずれは frame.scale.roundingMm に記録する。丸めの無い換算には、係数を直接持つ
// 操作の追加（資産の形式の変更）が要り、結線の PR で判断する。

import { SIZE_RANGE } from './asset.js';
import { MESH_FORMATS } from './formats.js';

export const FRAME_VERSION = 1;

/** 選べる単位（1 単位あたりの mm）。 */
export const UNITS = Object.freeze([
  Object.freeze({ id: 'mm', label: 'ミリメートル', mmPerUnit: 1 }),
  Object.freeze({ id: 'cm', label: 'センチメートル', mmPerUnit: 10 }),
  Object.freeze({ id: 'm', label: 'メートル', mmPerUnit: 1000 }),
  Object.freeze({ id: 'in', label: 'インチ', mmPerUnit: 25.4 }),
]);
export const UNIT_IDS = Object.freeze(UNITS.map((unit) => unit.id));
/** 「上」にする向き。shared/mesh/asset.js の orient 操作と同じ語彙（読み取り後のメッシュの座標系で言う）。 */
export const UPS = Object.freeze(['+x', '-x', '+y', '-y', '+z', '-z']);
/** 読み取り後のメッシュの「上」（shared/mesh/formats.js は Z を上にそろえて返す）。 */
export const READER_UP = '+z';
/** 「単位が分からない」を表す選択肢の値。 */
export const UNKNOWN_UNIT = 'unknown';

/**
 * 形式の仕様が決めている単位と上の向き。決めていないものは null（不明）。
 * - GLB（glTF 2.0）: 長さはメートル、ファイルの中では +Y が上。読み取り（formats.js）が Y 上 → Z 上へ回してあるので、読み取り後は +z が上。
 * - STL・OBJ: 形式は単位も上の向きも決めていない（慣習はあるが、ファイルからは分からない）。
 */
export const FORMAT_FRAMES = Object.freeze({
  // up は読み取り後の座標系での値（orient 操作にそのまま渡せる）。nativeUp はファイルの中の座標系での値で、記録と表示のためだけに持つ
  // （nativeUp を orient に渡してはいけない。GLB の '+y' を渡すと、読み取り後の +y = glTF の背面が上になり、形が倒れる）。
  glb: Object.freeze({ unit: 'm', up: READER_UP, nativeUp: '+y' }),
  stl: Object.freeze({ unit: null, up: null, nativeUp: null }),
  obj: Object.freeze({ unit: null, up: null, nativeUp: null }),
});

const refuse = (code) => Object.freeze({ ok: false, code });
/**
 * 3 つの数の配列を一度だけ読んで写し取る（検査した値と使う値を同じにする。読むたびに値が変わる入力で、食い違った記録を作らないため）。
 * 配列でない・長さが違う・欠けがある・条件に合わない値は null。
 */
function triple(value, accept) {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const out = [];
  for (let k = 0; k < 3; k++) {
    if (!Object.hasOwn(value, k)) return null;
    const n = value[k];
    if (typeof n !== 'number' || !Number.isFinite(n) || !accept(n)) return null;
    out.push(n === 0 ? 0 : n); // -0 は 0 にそろえる
  }
  return out;
}
const sizeOf = (value) => triple(value, (n) => n >= 0);
const buildOf = (value) => triple(value, (n) => n > 0);
/** 0.1 mm への丸めの差が、計算の誤差（1e-9 mm 未満）しか無いときは 0 とみなす。 */
const ROUNDING_NOISE = 1e-9;
const unitOf = (id) => (typeof id === 'string' ? UNITS.find((unit) => unit.id === id) ?? null : null);
const tenth = (n) => Math.round(n * 10) / 10;

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * 置き直せば収まるか（外寸を大きい順に並べ、造形範囲の大きい順と比べる。90° 単位の置き直しまでを見る）。
 * 「いまの向きのまま収まる」ではない。選んだ向きで収まるかは、操作を適用したあとの既存の検査（造形範囲）が判定する。
 */
function fitsReoriented(sizeMm, build) {
  const a = [...sizeMm].sort((x, y) => y - x);
  const b = [...build].sort((x, y) => y - x);
  return a.every((value, k) => value <= b[k] + 1e-6);
}

/**
 * 単位の候補ごとに、換算後の mm 寸法を並べる（画面が選択肢として出すための値）。どれも「選択済み」にはしない。
 *
 * @param {object} input
 * @param {'glb'|'stl'|'obj'} input.format
 * @param {number[]} input.size   読み取り後のメッシュの外寸（単位なしの数値。3 つ）
 * @param {number[]} [input.build] 造形範囲 (mm)。渡したときだけ、収まるかを付ける
 * @returns {{ok: true, formatUnit: string|null, formatUp: string|null, formatUpNative: string|null, candidates: object[], unknown: object, selected: null} | {ok: false, code: string}}
 */
export function unitCandidates(input) {
  if (input === null || typeof input !== 'object') return refuse('bad_input');
  const { format } = input;
  if (typeof format !== 'string' || !MESH_FORMATS.includes(format) || !Object.hasOwn(FORMAT_FRAMES, format)) return refuse('bad_format');
  const size = sizeOf(input.size);
  if (!size) return refuse('bad_size');
  const rawBuild = input.build;
  const build = rawBuild === undefined ? undefined : buildOf(rawBuild);
  if (build === null) return refuse('bad_build');
  const longest = Math.max(...size);
  if (!(longest > 0)) return refuse('degenerate');
  const frame = FORMAT_FRAMES[format];
  const candidates = UNITS.map((unit) => {
    const sizeMm = size.map((n) => n * unit.mmPerUnit);
    const longestMm = longest * unit.mmPerUnit;
    return {
      unit: unit.id,
      label: unit.label,
      mmPerUnit: unit.mmPerUnit,
      sizeMm,
      longestMm,
      // 形式の仕様がこの単位を決めているか（決めていても、利用者の確認は要る）
      declaredByFormat: frame.unit === unit.id,
      // 既存の大きさの範囲（5〜1000 mm）に入るか。入らない候補は confirmFrame が拒否する
      inSizeRange: longestMm >= SIZE_RANGE.min && longestMm <= SIZE_RANGE.max,
      // 置き直せば造形範囲に収まるか（いまの向きのまま、ではない）
      fitsBuildReoriented: build === undefined ? null : fitsReoriented(sizeMm, build),
    };
  });
  // 「分からない」の選択肢。単位からは大きさを決められないので、最長辺の長さ (mm) を利用者が直接指定する（confirmFrame の longestMm）。
  const unknown = { unit: UNKNOWN_UNIT, label: '分からない（大きさを直接指定する）', requiresLongestMm: true, range: { min: SIZE_RANGE.min, max: SIZE_RANGE.max } };
  // selected は常に null。形式が単位を決めていても、範囲に入る候補が 1 つだけでも、既定の選択は作らない。
  return deepFreeze({ ok: true, formatUnit: frame.unit, formatUp: frame.up, formatUpNative: frame.nativeUp, candidates, unknown, selected: null });
}

/**
 * 利用者が確認した単位と上の向きを、記録（frame）と既存の操作（orient・scale）に変換する。
 * 確認していない・単位が分からない・範囲外は拒否する（拒否のときは操作を返さないので、大きさは未定のまま = 書き出せない）。
 *
 * @param {object} input
 * @param {'glb'|'stl'|'obj'} input.format
 * @param {number[]} input.size       読み取り後のメッシュの外寸（単位なし）
 * @param {string} input.unit         UNIT_IDS のいずれか。'unknown' は「分からない」（longestMm が要る）。null・未指定は拒否
 * @param {number} [input.longestMm]  unit が 'unknown' のときだけ: 利用者が直接指定した最長辺の長さ (mm)。単位を選んだときに渡すと拒否
 * @param {string} input.up           UPS のいずれか（読み取り後の座標系で、上にする向き。変えないなら '+z'）
 * @param {boolean} input.confirmed   利用者が画面で確認したか（true だけを受け付ける）
 * @returns {{ok: true, frame: object, operations: object[]} | {ok: false, code: string}}
 */
export function confirmFrame(input) {
  if (input === null || typeof input !== 'object') return refuse('bad_input');
  const { format, unit: unitId, up, confirmed, longestMm } = input;
  if (typeof format !== 'string' || !MESH_FORMATS.includes(format) || !Object.hasOwn(FORMAT_FRAMES, format)) return refuse('bad_format');
  const size = sizeOf(input.size);
  if (!size) return refuse('bad_size');
  const longest = Math.max(...size);
  if (!(longest > 0)) return refuse('degenerate');
  if (confirmed !== true) return refuse('not_confirmed');
  if (unitId === null || unitId === undefined) return refuse('unit_unknown');
  const direct = unitId === UNKNOWN_UNIT;
  const unit = direct ? null : unitOf(unitId);
  if (!direct && !unit) return refuse('bad_unit');
  // 「分からない」は、最長辺を直接指定したときだけ成立する（指定が無ければ、大きさは未定のまま）。単位を選んだのに直接の指定もある、は受け付けない。
  if (direct && longestMm === undefined) return refuse('unit_unknown');
  if (direct && !(typeof longestMm === 'number' && Number.isFinite(longestMm))) return refuse('bad_longest');
  if (!direct && longestMm !== undefined) return refuse('conflicting_size');
  if (typeof up !== 'string' || !UPS.includes(up)) return refuse('bad_up');

  const exactMm = direct ? longestMm : longest * unit.mmPerUnit;
  if (!(exactMm >= SIZE_RANGE.min && exactMm <= SIZE_RANGE.max)) return refuse('out_of_range');
  const to = tenth(exactMm);
  const rounding = Math.abs(to - exactMm) < ROUNDING_NOISE ? 0 : to - exactMm;
  // 丸めで範囲の外へ出ることは無い（範囲の端は 0.1 の倍数）が、端の誤差に備えて確かめる。
  if (!(to >= SIZE_RANGE.min && to <= SIZE_RANGE.max)) return refuse('out_of_range');

  const formatFrame = FORMAT_FRAMES[format];
  const operations = [];
  if (up !== READER_UP) operations.push({ op: 'orient', up });
  // 最長辺の長さは 90° 単位の回転で変わらないので、向きを変えたあとでも同じ目標になる。
  operations.push({ op: 'scale', axis: 'longest', to });

  const frame = {
    version: FRAME_VERSION,
    format,
    // 形式上の値（仕様が決めていなければ null）と、利用者が確認した値を別の欄に持つ
    formatUnit: formatFrame.unit,
    // formatUp は読み取り後の座標系での値、formatUpNative はファイルの中の座標系での値（記録と表示だけに使う）
    formatUp: formatFrame.up,
    formatUpNative: formatFrame.nativeUp,
    // 単位。「分からない」で大きさを直接指定したときは null（単位は不明のまま。mm と仮定したわけではない）
    unit: direct ? null : unit.id,
    // format = 形式上の単位をそのまま確認した / user = 形式が決めていない、形式と違う単位を選んだ、または大きさを直接指定した
    unitSource: !direct && formatFrame.unit === unit.id ? 'format' : 'user',
    mmPerUnit: direct ? null : unit.mmPerUnit,
    up,
    // format = 形式が上の向きを決めていて、読み取り後のまま（変えない）/ user = 利用者が決めた（形式が決めていない場合を含む）
    upSource: formatFrame.up !== null && up === formatFrame.up ? 'format' : 'user',
    sourceSize: [...size],
    scale: {
      axis: 'longest',
      exactMm,
      to,
      // 既存の scale 操作の丸め（0.1 mm）で生じる差。0 でなければ、全体が to / exactMm 倍になる
      roundingMm: rounding,
      ratio: rounding === 0 ? 1 : to / exactMm,
    },
  };
  return deepFreeze({ ok: true, frame, operations });
}

const FRAME_KEYS = Object.freeze(['version', 'format', 'formatUnit', 'formatUp', 'formatUpNative', 'unit', 'unitSource', 'mmPerUnit', 'up', 'upSource', 'sourceSize', 'scale']);
const SCALE_KEYS = Object.freeze(['axis', 'exactMm', 'to', 'roundingMm', 'ratio']);

function onlyKeys(value, allowed) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === allowed.length && keys.every((key) => typeof key === 'string' && allowed.includes(key)
    && 'value' in Object.getOwnPropertyDescriptor(value, key));
}

/**
 * 記録（frame）の検査。保存された記録や外から来た記録を信用せず、形と、値どうしの整合（形式上の値・係数・丸め）と、
 * 実物（読み取った形式と、読み取り後の外寸）との一致を確かめる。実物と照合しないと、単位を選んだ記録で外寸と目標を
 * そろえて書き換えたもの（20 mm の形を 200 mm と記録するなど）や、形式を書き換えた記録が通ってしまう。
 * 大きさを直接指定した記録（unitSource が直接指定）の目標は実物から導けないので、そろえて書き換えると通る。
 * この検査は整合の確認であり、記録が改ざんされていない証明ではない。結線するときは、保存データの版・トークンの
 * 照合で守ること。
 * null（記録なし = 不明）は正しい値として受け付け、推測で補わない。未知の版・未知のキー・型違い・食い違いは全体を拒否する。
 *
 * @param {object|null} input 記録
 * @param {{format: string, size: number[]}} [actual] 実物の形式と読み取り後の外寸。記録が null でなければ必須
 * @returns {{ok: true, frame: object|null} | {ok: false, code: string}}
 */
export function validateFrame(input, actual) {
  if (input === null) return Object.freeze({ ok: true, frame: null });
  if (!onlyKeys(input, FRAME_KEYS)) return refuse('bad_shape');
  if (input.version !== FRAME_VERSION) return refuse('unsupported_version');
  if (!onlyKeys(input.scale, SCALE_KEYS)) return refuse('bad_shape');
  if (actual === null || typeof actual !== 'object') return refuse('actual_required');
  const actualFormat = actual.format;
  const actualSize = sizeOf(actual.size);
  if (typeof actualFormat !== 'string' || !Object.hasOwn(FORMAT_FRAMES, actualFormat) || !actualSize) return refuse('actual_required');
  const recordedSize = sizeOf(input.sourceSize);
  if (input.format !== actualFormat || !recordedSize || recordedSize.some((n, k) => n !== actualSize[k])) return refuse('mismatch');
  // 同じ入力から作り直し、すべての欄が一致することを確かめる（係数や丸めだけを書き換えた記録を通さない）。
  const direct = input.unit === null;
  const rebuilt = confirmFrame({
    format: actualFormat, size: actualSize, up: input.up, confirmed: true,
    ...(direct ? { unit: UNKNOWN_UNIT, longestMm: input.scale.exactMm } : { unit: input.unit }),
  });
  if (!rebuilt.ok) return refuse('inconsistent');
  const expected = rebuilt.frame;
  for (const key of ['formatUnit', 'formatUp', 'formatUpNative', 'unit', 'unitSource', 'mmPerUnit', 'upSource']) if (input[key] !== expected[key]) return refuse('inconsistent');
  for (const key of SCALE_KEYS) if (input.scale[key] !== expected.scale[key]) return refuse('inconsistent');
  return Object.freeze({ ok: true, frame: expected });
}

/** 記録から、適用する操作（orient・scale）を作り直す。記録なし（null）なら操作なし（大きさは未定のまま）。実物との照合は validateFrame と同じ。 */
export function frameOperations(frame, actual) {
  const checked = validateFrame(frame, actual);
  if (!checked.ok) return checked;
  if (checked.frame === null) return Object.freeze({ ok: true, operations: Object.freeze([]) });
  const { up, scale } = checked.frame;
  const operations = [];
  if (up !== READER_UP) operations.push({ op: 'orient', up });
  operations.push({ op: 'scale', axis: scale.axis, to: scale.to });
  return deepFreeze({ ok: true, operations });
}
