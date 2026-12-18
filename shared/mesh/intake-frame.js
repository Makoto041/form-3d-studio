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
//   - 生成プロバイダーの出力は、形式によらず物理寸法は未指定（shared/gen の契約）。この確認は、利用者が取り込むファイルだけが対象。
//
// 既知の制約: 既存の scale 操作は目標を 0.1 mm に丸める。換算後の最長辺が 0.1 mm の倍数でないと、全体がその比だけずれる
// （例: 最長辺 25.44 mm → 25.4 mm。比で 0.16%）。ずれは frame.scale.roundingMm に記録する。丸めの無い換算には、係数を直接持つ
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

/**
 * 形式の仕様が決めている単位と上の向き。決めていないものは null（不明）。
 * - GLB（glTF 2.0）: 長さはメートル、+Y が上。読み取り（formats.js）が Y 上 → Z 上へ回してあるので、読み取り後は +z が上。
 * - STL・OBJ: 形式は単位も上の向きも決めていない（慣習はあるが、ファイルからは分からない）。
 */
export const FORMAT_FRAMES = Object.freeze({
  glb: Object.freeze({ unit: 'm', up: '+y' }),
  stl: Object.freeze({ unit: null, up: null }),
  obj: Object.freeze({ unit: null, up: null }),
});

const refuse = (code) => Object.freeze({ ok: false, code });
const isSize = (size) => Array.isArray(size) && size.length === 3 && size.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0);
const isBuild = (build) => Array.isArray(build) && build.length === 3 && build.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0);
const unitOf = (id) => (typeof id === 'string' ? UNITS.find((unit) => unit.id === id) ?? null : null);
const tenth = (n) => Math.round(n * 10) / 10;

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/** 向きを変えても収まるか（外寸を大きい順に並べ、造形範囲の大きい順と比べる。90° 単位の置き直しまでを見る）。 */
function fitsBuild(sizeMm, build) {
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
 * @returns {{ok: true, formatUnit: string|null, formatUp: string|null, candidates: object[], selected: null} | {ok: false, code: string}}
 */
export function unitCandidates(input) {
  if (input === null || typeof input !== 'object') return refuse('bad_input');
  const { format, size, build } = input;
  if (typeof format !== 'string' || !MESH_FORMATS.includes(format) || !Object.hasOwn(FORMAT_FRAMES, format)) return refuse('bad_format');
  if (!isSize(size)) return refuse('bad_size');
  if (build !== undefined && !isBuild(build)) return refuse('bad_build');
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
      fitsBuild: build === undefined ? null : fitsBuild(sizeMm, build),
    };
  });
  // selected は常に null。形式が単位を決めていても、範囲に入る候補が 1 つだけでも、既定の選択は作らない。
  return deepFreeze({ ok: true, formatUnit: frame.unit, formatUp: frame.up, candidates, selected: null });
}

/**
 * 利用者が確認した単位と上の向きを、記録（frame）と既存の操作（orient・scale）に変換する。
 * 確認していない・単位が分からない・範囲外は拒否する（拒否のときは操作を返さないので、大きさは未定のまま = 書き出せない）。
 *
 * @param {object} input
 * @param {'glb'|'stl'|'obj'} input.format
 * @param {number[]} input.size       読み取り後のメッシュの外寸（単位なし）
 * @param {string} input.unit         UNIT_IDS のいずれか。'unknown'・null は「分からない」
 * @param {string} input.up           UPS のいずれか（読み取り後の座標系で、上にする向き。変えないなら '+z'）
 * @param {boolean} input.confirmed   利用者が画面で確認したか（true だけを受け付ける）
 * @returns {{ok: true, frame: object, operations: object[]} | {ok: false, code: string}}
 */
export function confirmFrame(input) {
  if (input === null || typeof input !== 'object') return refuse('bad_input');
  const { format, size, unit: unitId, up, confirmed } = input;
  if (typeof format !== 'string' || !MESH_FORMATS.includes(format) || !Object.hasOwn(FORMAT_FRAMES, format)) return refuse('bad_format');
  if (!isSize(size)) return refuse('bad_size');
  const longest = Math.max(...size);
  if (!(longest > 0)) return refuse('degenerate');
  if (confirmed !== true) return refuse('not_confirmed');
  if (unitId === null || unitId === undefined || unitId === 'unknown') return refuse('unit_unknown');
  const unit = unitOf(unitId);
  if (!unit) return refuse('bad_unit');
  if (typeof up !== 'string' || !UPS.includes(up)) return refuse('bad_up');

  const exactMm = longest * unit.mmPerUnit;
  if (!(exactMm >= SIZE_RANGE.min && exactMm <= SIZE_RANGE.max)) return refuse('out_of_range');
  const to = tenth(exactMm);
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
    formatUp: formatFrame.up,
    unit: unit.id,
    // format = 形式上の単位をそのまま確認した / user = 形式が決めていない、または形式と違う単位を利用者が選んだ
    unitSource: formatFrame.unit === unit.id ? 'format' : 'user',
    mmPerUnit: unit.mmPerUnit,
    up,
    // format = 形式が上の向きを決めていて、読み取り後のまま（変えない）/ user = 利用者が決めた（形式が決めていない場合を含む）
    upSource: formatFrame.up !== null && up === READER_UP ? 'format' : 'user',
    sourceSize: [...size],
    scale: {
      axis: 'longest',
      exactMm,
      to,
      // 既存の scale 操作の丸め（0.1 mm）で生じる差。0 でなければ、全体が to / exactMm 倍になる
      roundingMm: to - exactMm,
      ratio: to / exactMm,
    },
  };
  return deepFreeze({ ok: true, frame, operations });
}

const FRAME_KEYS = Object.freeze(['version', 'format', 'formatUnit', 'formatUp', 'unit', 'unitSource', 'mmPerUnit', 'up', 'upSource', 'sourceSize', 'scale']);
const SCALE_KEYS = Object.freeze(['axis', 'exactMm', 'to', 'roundingMm', 'ratio']);
const SOURCES = Object.freeze(['format', 'user']);

function onlyKeys(value, allowed) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === allowed.length && keys.every((key) => typeof key === 'string' && allowed.includes(key)
    && 'value' in Object.getOwnPropertyDescriptor(value, key));
}

/**
 * 記録（frame）の検査。保存された記録や外から来た記録を信用せず、形と、値どうしの整合（形式上の値・係数・丸め）を確かめる。
 * null（記録なし = 不明）は正しい値として受け付け、推測で補わない。未知の版・未知のキー・型違い・食い違いは全体を拒否する。
 * @returns {{ok: true, frame: object|null} | {ok: false, code: string}}
 */
export function validateFrame(input) {
  if (input === null) return Object.freeze({ ok: true, frame: null });
  if (!onlyKeys(input, FRAME_KEYS)) return refuse('bad_shape');
  if (input.version !== FRAME_VERSION) return refuse('unsupported_version');
  if (!onlyKeys(input.scale, SCALE_KEYS)) return refuse('bad_shape');
  // 同じ入力から作り直し、すべての欄が一致することを確かめる（係数や丸めだけを書き換えた記録を通さない）。
  const rebuilt = confirmFrame({ format: input.format, size: input.sourceSize, unit: input.unit, up: input.up, confirmed: true });
  if (!rebuilt.ok) return refuse('inconsistent');
  const expected = rebuilt.frame;
  if (!SOURCES.includes(input.unitSource) || !SOURCES.includes(input.upSource)) return refuse('inconsistent');
  for (const key of ['formatUnit', 'formatUp', 'unitSource', 'mmPerUnit', 'upSource']) if (input[key] !== expected[key]) return refuse('inconsistent');
  for (const key of SCALE_KEYS) if (input.scale[key] !== expected.scale[key]) return refuse('inconsistent');
  return Object.freeze({ ok: true, frame: expected });
}

/** 記録から、適用する操作（orient・scale）を作り直す。記録なし（null）なら操作なし（大きさは未定のまま）。 */
export function frameOperations(frame) {
  const checked = validateFrame(frame);
  if (!checked.ok) return checked;
  if (checked.frame === null) return Object.freeze({ ok: true, operations: Object.freeze([]) });
  const { up, scale } = checked.frame;
  const operations = [];
  if (up !== READER_UP) operations.push({ op: 'orient', up });
  operations.push({ op: 'scale', axis: scale.axis, to: scale.to });
  return deepFreeze({ ok: true, operations });
}
