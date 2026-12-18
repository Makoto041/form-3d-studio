// 肉厚の推定（measureThickness の戻り値）を、画面・レポートにそのまま載せられる「警告」にする純関数。決定論的で、Node の API を
// 使わない（ブラウザとサーバーで共用）。設計メモは docs/phase7c-thickness.md の「警告の出し方」。
// 配線: まだどこにもつないでいない（検査レポート・書き出しの関門・画面・サーバーのどれからも呼ばれない）。
//
// 方針: 肉厚は推定なので、書き出しの関門にしない（見逃し・未測定を明示する警告だけ）。
//   - level は 'info' / 'warning' だけ（'error' を返さない）。blocking・exportable のような、関門が読むキーを持たない。
//     assetReport の issues に { id, level, text } だけを写しても、blocking（level === 'error' の id）には載らない。
//   - 必ず区別する 4 つの状態（code）:
//       not_measured          測っていない・測れない（前提を満たさない・invalid・結果が読めない・食い違う・1 つも数えられない）。
//                             mm の数値を一切出さない（values は null。単位の確定していない結果を mm として見せない）。
//       partial               一部しか測れていない（上限で打ち切り・間引き・misses / oblique / backfacing・面積ゼロの面）で、
//                             測れた範囲では thin が無い。調べられなかった数と理由の内訳（breakdown）を出す。
//       thin_found            測れた範囲で、しきい値未満の点が見つかった（個数・最小値・しきい値・面の番号）。一部しか測れて
//                             いないときも thin_found にし、complete: false と内訳を添える（見つかった thin を隠さない）。
//       none_found_in_sample  すべての面の重心で測れ、しきい値未満の点が無かった。それでも「薄い所が無い」とは言わない。
//   - 文言はどの状態でも「推定」「見逃しがありうる」「印刷の保証ではない」を外さない。保証に読める語を使わない。
//
// 数値の表示の丸め（values と文言で同じ値を使う）:
//   - 桁数 decimals: しきい値がちょうど表せる最小の桁（2〜4。0.8 → 2）。表せないときは 4 桁で、しきい値は切り上げて表示する
//     （thresholdRounded: true）。
//   - 厚み（min・p05・median）は decimals の桁で切り捨てる（表示が実測より厚く見えないように）。四捨五入しない:
//     0.796 は「0.79」で、「しきい値 0.80 未満」と矛盾しない。切り捨ては「表示の値 ≤ 実測」なので、thin_found では
//     表示の最小値 < 表示のしきい値が必ず成り立つ。しきい値がちょうど表せるときは、none_found_in_sample / partial で
//     表示の最小値 ≥ 表示のしきい値も成り立つ（表せないときは、表示の最小値を表示のしきい値で下から押さえる。差は 0.0001 mm 未満）。
//
// 入力は信用しない: 欠け・型違い・getter / Proxy の例外・数の食い違いでも例外を投げず、not_measured（理由つき）にする。
// 入力は書き換えない（結果は新しく作ったオブジェクトだけ）。thinFaces は先頭の THICKNESS_MAX_THIN_FACES 個だけ読む。

import { THICKNESS_MAX_ANGLE, THICKNESS_MAX_THIN_FACES, THICKNESS_MAX_TRIANGLES, THICKNESS_UNVERIFIED } from './thickness.js';

/** 警告の id（assetReport の issues と同じ id / level / text の形で載せるときの id）。 */
export const THICKNESS_WARNING_ID = 'thickness_estimate';
export const THICKNESS_WARNING_LABEL = '肉厚（推定）';
/** 状態の機械可読のコード。 */
export const THICKNESS_WARNING_CODES = Object.freeze(['not_measured', 'partial', 'thin_found', 'none_found_in_sample']);
/** 文言に載せる thin の面の番号の数（残りは「ほか N 個」。番号は thin.faces に最大 THICKNESS_MAX_THIN_FACES 個）。 */
export const THICKNESS_WARNING_TEXT_FACES = 5;

/** not_measured の理由（reasons[].code）と文言。mm の数値を含めない。 */
export const THICKNESS_NOT_MEASURED_REASONS = Object.freeze({
  unsized: '大きさ（mm）が決まっていないため、厚みを mm で表せません',
  not_watertight: '閉じた立体として成立していないため（穴・開いた縁・面の向きの食い違い・裏返りなど）、材料の内側と外側を区別できません',
  not_closed: '穴または開いた縁があるため、半直線が形の外へ抜けます',
  not_oriented: '面の向きがそろっていないため、内向きの向きが定まりません',
  inverted: '面が裏返っているため、厚みを測る向きが逆になります',
  self_intersection_found: '面どうしが交差・接触しているため、最初に当たる面が壁の反対側とは限りません',
  self_intersection_unverified: '自己交差が無いことを確かめていないため（検査していない・途中まで・検査できなかった）、最初に当たる面が壁の反対側とは限りません',
  no_result: '肉厚の推定の結果がありません',
  unreadable: '肉厚の推定の結果を読めませんでした',
  unknown_status: '肉厚の推定の結果が、知らない状態です',
  invalid: '肉厚の推定が形のデータを読めませんでした',
  inconsistent: '肉厚の推定の結果の数が食い違っているため、結果を使いません',
  none_measured: '面の重心から飛ばした半直線が、どれも厚みとして数えられませんでした',
});
/** invalid のとき、measureThickness の reason.code ごとの補足（知らないコードは補足なし）。 */
const INVALID_DETAIL = Object.freeze({
  options: '推定の設定が不正です',
  size: '面・頂点の数が推定の上限を超えています',
  empty: '面がありません',
  degenerate: '面積のある面がありません',
  shape: '形のデータの形式が不正です',
  face: '面のデータが不正です',
  index: '面が存在しない頂点を指しています',
  vertex: '頂点のデータが不正です',
  coordinate: '座標が数でない、または大きすぎます',
  read: '形のデータを読む途中で失敗しました',
});

/** 未検証の欄に載せる文言（THICKNESS_UNVERIFIED と同じもの。どの状態でも返す）。 */
const UNVERIFIED = THICKNESS_UNVERIFIED;
const MISSED = '（大きな三角形の細い縁、重心と重心の間の薄い所、法線以外の向きの薄さなど）';
const CAVEAT_ESTIMATE = `面の重心で調べた推定で、見逃しがありえます${MISSED}`;
const CAVEAT_MORE = `面の重心で調べた推定のため、ほかにも薄い所を見逃している可能性があります${MISSED}`;
const CAVEAT_PRINT = '印刷の保証ではありません';
const CAVEAT_SHARP = '鋭い角（刃先・尖った先端・細い角の多い模様）の近くは、壁が薄くなくても薄い点として出ることがあります';

const fmt = (n) => n.toLocaleString('en-US');
const isCount = (value) => Number.isSafeInteger(value) && value >= 0 && value <= THICKNESS_MAX_TRIANGLES;
const isLength = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** x 以下で最大の、10^-d の倍数（を表す最も近い double）。浮動小数点の誤差で 1 つずれた分を直す。 */
export function floorTo(x, d) {
  const s = 10 ** d;
  let k = Math.floor(x * s);
  if (k / s > x) k -= 1;
  if ((k + 1) / s <= x) k += 1;
  return k / s + 0;
}
/** x 以上で最小の、10^-d の倍数。 */
export function ceilTo(x, d) {
  const s = 10 ** d;
  let k = Math.ceil(x * s);
  if (k / s < x) k += 1;
  if ((k - 1) / s >= x) k -= 1;
  return k / s + 0;
}
/** しきい値をちょうど表せる最小の桁（2〜4）。表せなければ null。 */
function gridDecimals(threshold) {
  for (let d = 2; d <= 4; d++) if (Number(threshold.toFixed(d)) === threshold) return d;
  return null;
}

/** 前提（文脈）を読む。満たさない理由の一覧を返す。 */
function readContext(context) {
  const reasons = [];
  const c = context !== null && typeof context === 'object' ? context : {};
  if (c.sized !== true) reasons.push('unsized');
  if (c.watertight !== true) reasons.push('not_watertight');
  if (c.closed === false) reasons.push('not_closed');
  if (c.oriented === false) reasons.push('not_oriented');
  if (c.inverted === true || (typeof c.invertedShells === 'number' && c.invertedShells > 0)) reasons.push('inverted');
  // 自己交差: 'clear' の文字列か、summarizeSelfIntersection の要約（status 'clear'・count 0・degenerate 0）だけを「確かめた」とする。
  const si = c.selfIntersection;
  let siStatus = 'unknown';
  if (typeof si === 'string') siStatus = si === 'clear' || si === 'found' ? si : 'unknown';
  else if (si !== null && typeof si === 'object') {
    const count = si.count;
    const found = si.status === 'found' || (typeof count === 'number' && count > 0) || (Array.isArray(si.pairs) && si.pairs.length > 0);
    if (found) siStatus = 'found';
    else if (si.status === 'clear' && (si.count === undefined || si.count === 0) && (si.degenerate === undefined || si.degenerate === 0)) siStatus = 'clear';
  }
  if (siStatus === 'found') reasons.push('self_intersection_found');
  else if (siStatus !== 'clear') reasons.push('self_intersection_unverified');
  return reasons;
}

/** measureThickness の戻り値を 1 度だけ読み、数の整合を確かめる。読めない・食い違うなら { problem }。 */
function readResult(result) {
  if (result === null || typeof result !== 'object') return { problem: 'no_result' };
  const status = result.status;
  if (status === 'invalid') {
    const code = result.reason !== null && typeof result.reason === 'object' ? result.reason.code : undefined;
    return { problem: 'invalid', invalidCode: typeof code === 'string' && Object.hasOwn(INVALID_DETAIL, code) ? code : null };
  }
  if (status !== 'measured' && status !== 'limited') return { problem: 'unknown_status' };
  const r = {
    limited: status === 'limited' || result.limited === true,
    triangles: result.triangles, degenerate: result.degenerate, tested: result.tested,
    samples: result.samples, measured: result.measured, misses: result.misses, oblique: result.oblique, backfacing: result.backfacing,
    thinCount: result.thinCount, maxSamples: result.maxSamples, cap: null, maxAngle: result.maxAngle,
    threshold: result.threshold, min: result.min, p05: result.p05, median: result.median,
    allMeasured: result.allMeasured, thinTruncated: result.thinTruncated,
  };
  const counts = ['triangles', 'degenerate', 'tested', 'samples', 'measured', 'misses', 'oblique', 'backfacing', 'thinCount'];
  if (!counts.every((key) => isCount(r[key]))) return { problem: 'inconsistent' };
  if (r.samples !== r.measured + r.misses + r.oblique + r.backfacing) return { problem: 'inconsistent' };
  if (r.samples > r.tested || r.tested + r.degenerate !== r.triangles || r.thinCount > r.measured) return { problem: 'inconsistent' };
  if (!(typeof r.threshold === 'number' && Number.isFinite(r.threshold) && r.threshold > 0)) return { problem: 'inconsistent' };
  // allMeasured は数から決まる値（thickness.js と同じ式）。食い違う結果は使わない。上限で打ち切った結果は、選んだ面を調べ終えていない
  // 間引きの上限（読めなければ null。間引きと打ち切りを分けられないだけで、結果は使う）
  const cap = r.maxSamples;
  r.cap = typeof cap === 'number' && cap >= 1 && (Number.isSafeInteger(cap) || cap === Infinity) ? cap : null;
  const selected = r.cap === null ? r.tested : Math.min(r.tested, r.cap);
  if (r.limited ? r.samples >= selected : r.cap !== null && r.samples !== selected) return { problem: 'inconsistent' };
  const expected = !r.limited && r.measured > 0 && r.measured === r.samples && r.samples === r.tested;
  if (r.allMeasured !== expected) return { problem: 'inconsistent' };
  if (r.measured === 0) {
    if (r.min !== null || r.thinCount !== 0) return { problem: 'inconsistent' };
    return { problem: 'none_measured', r };
  }
  if (!isLength(r.min) || !isLength(r.p05) || !isLength(r.median) || r.min > r.p05 || r.p05 > r.median) return { problem: 'inconsistent' };
  // thin の数と最小値の向きが合わない結果は使わない（thin 0 なのに最小値がしきい値未満、など）
  if ((r.thinCount > 0) !== (r.min < r.threshold)) return { problem: 'inconsistent' };
  // thinFaces: 先頭だけを読む（巨大な配列でも全部は読まない）。整数でない・範囲外・昇順でない番号は捨てる
  const faces = [];
  const list = result.thinFaces;
  if (Array.isArray(list)) {
    const n = Math.min(Number.isSafeInteger(list.length) ? list.length : 0, r.thinCount, THICKNESS_MAX_THIN_FACES);
    for (let i = 0; i < n; i++) {
      const face = list[i];
      if (Number.isSafeInteger(face) && face >= 0 && face < r.triangles && (faces.length === 0 || face > faces[faces.length - 1])) faces.push(face);
    }
  }
  r.faces = faces;
  return { r };
}

/** 調べられなかった面の内訳（数が 0 の項目は出さない）。 */
function breakdownOf(r) {
  const notReached = r.tested - r.samples;
  // 間引き（maxSamples より多い面）と、上限での打ち切りを分ける。maxSamples が読めなければ、打ち切りがあれば打ち切り、無ければ間引きとする
  const sampledOut = Math.min(notReached, r.cap === null ? (r.limited ? 0 : notReached) : r.tested - Math.min(r.tested, r.cap));
  const cutOff = notReached - sampledOut;
  const angle = typeof r.maxAngle === 'number' && r.maxAngle > 0 && r.maxAngle <= 90 ? r.maxAngle : THICKNESS_MAX_ANGLE;
  const items = [
    ['work_limit', cutOff, `計算量の上限で途中で打ち切ったため、調べなかった面 ${fmt(cutOff)} 枚`],
    ['sampled_out', sampledOut, `面が多いため間引いて、調べなかった面 ${fmt(sampledOut)} 枚`],
    ['misses', r.misses, `半直線が何にも当たらなかった面 ${fmt(r.misses)} 枚（穴から抜けた・縁をすり抜けた）`],
    ['oblique', r.oblique, `当たった面が ${angle}° より斜めで、厚みとして数えなかった面 ${fmt(r.oblique)} 枚（角の近く・大きく傾いた壁）`],
    ['backfacing', r.backfacing, `外から入る向きの面に先に当たった面 ${fmt(r.backfacing)} 枚（向きの食い違い・内部の面・重なった面）`],
    ['degenerate', r.degenerate, `面積ゼロで調べなかった面 ${fmt(r.degenerate)} 枚`],
  ];
  return items.filter(([, count]) => count > 0).map(([code, count, text]) => ({ code, count, text }));
}

function notMeasured(reasons, { invalidCode = null, r = null } = {}) {
  const list = reasons.map((code) => ({
    code,
    text: code === 'invalid' && invalidCode ? `${THICKNESS_NOT_MEASURED_REASONS.invalid}（${INVALID_DETAIL[invalidCode]}）` : THICKNESS_NOT_MEASURED_REASONS[code],
  }));
  // 1 つも数えられなかったときだけ、数の内訳を添える（数は面の枚数で、mm ではない）。前提を満たさないときは結果の数を見せない
  const onlyNone = reasons.length === 1 && reasons[0] === 'none_measured' && r !== null;
  const breakdown = onlyNone ? breakdownOf(r) : [];
  const detail = breakdown.length ? `（内訳: ${breakdown.map((item) => item.text).join('、')}）` : '';
  const text = `${THICKNESS_WARNING_LABEL}は測っていません。${list.map((item) => item.text).join('。')}${detail}。`
    + '薄い所が無いことは確かめていません（肉厚は未検証のままです）。';
  return {
    id: THICKNESS_WARNING_ID,
    label: THICKNESS_WARNING_LABEL,
    level: 'info',
    code: 'not_measured',
    text,
    estimate: true,
    complete: false,
    reasons: list,
    invalidCode,
    coverage: onlyNone ? coverageOf(r) : null,
    breakdown,
    thin: null,
    values: null,
    unverified: [...UNVERIFIED],
  };
}

function coverageOf(r) {
  return {
    triangles: r.triangles, tested: r.tested, samples: r.samples, measured: r.measured,
    unmeasured: r.triangles - r.measured, misses: r.misses, oblique: r.oblique, backfacing: r.backfacing,
    degenerate: r.degenerate, limited: r.limited,
  };
}

/**
 * 肉厚の推定の結果を、構造化した警告にする（書き出しを止める情報は返さない）。
 * @param {object} result measureThickness の戻り値
 * @param {{sized?: boolean, watertight?: boolean, closed?: boolean, oriented?: boolean, inverted?: boolean, invertedShells?: number | null,
 *   selfIntersection?: 'clear' | 'found' | 'limited' | 'invalid' | 'unknown' | {status: string, count?: number, degenerate?: number}}} context
 *   前提。sized は assetReport の sized、watertight / closed / oriented / inverted / invertedShells は checkMesh の同名の値、
 *   selfIntersection は summarizeSelfIntersection の要約（report.selfIntersection）かその status。'clear' 以外は「確かめていない」。
 * @returns {{
 *   id: string, label: string, level: 'info' | 'warning',
 *   code: 'not_measured' | 'partial' | 'thin_found' | 'none_found_in_sample', text: string,
 *   estimate: true, complete: boolean,
 *   reasons: Array<{code: string, text: string}>, invalidCode: string | null,
 *   coverage: null | {triangles: number, tested: number, samples: number, measured: number, unmeasured: number,
 *     misses: number, oblique: number, backfacing: number, degenerate: number, limited: boolean},
 *   breakdown: Array<{code: 'work_limit' | 'sampled_out' | 'misses' | 'oblique' | 'backfacing' | 'degenerate', count: number, text: string}>,
 *   thin: null | {count: number, faces: number[], truncated: boolean},
 *   values: null | {decimals: number, thresholdMm: number, thresholdRounded: boolean, minMm: number, p05Mm: number, medianMm: number},
 *   unverified: string[],
 * }}
 */
export function thicknessWarning(result, context) {
  let reasons;
  let read;
  try {
    reasons = readContext(context);
    read = readResult(result);
  } catch {
    return notMeasured(['unreadable']);
  }
  if (read.problem) {
    // 前提を満たさないときは、前提の理由を先に並べる（結果の問題は後ろ）
    const all = [...reasons, read.problem];
    return notMeasured(all, { invalidCode: read.invalidCode ?? null, r: read.r ?? null });
  }
  if (reasons.length) return notMeasured(reasons);

  const r = read.r;
  const complete = !r.limited && r.allMeasured === true && r.measured === r.samples && r.samples === r.tested && r.degenerate === 0;
  const breakdown = complete ? [] : breakdownOf(r);

  // 表示の丸め（上の説明）
  const grid = gridDecimals(r.threshold);
  const decimals = grid ?? 4;
  const thresholdMm = grid === null ? ceilTo(r.threshold, decimals) : r.threshold;
  const thin = r.thinCount > 0;
  const floor = (x) => {
    const value = floorTo(x, decimals);
    return thin ? value : Math.max(value, thresholdMm); // thin が無いとき min ≥ threshold。表示でも下回らせない
  };
  const values = {
    decimals, thresholdMm, thresholdRounded: grid === null,
    minMm: floor(r.min), p05Mm: floor(r.p05), medianMm: floor(r.median),
  };
  const mm = (x) => `${x.toFixed(decimals)} mm`;
  const unmeasured = r.triangles - r.measured; // = 内訳の数の和（tested − samples + misses + oblique + backfacing + degenerate）
  const scope = complete
    ? `面 ${fmt(r.tested)} 枚すべての重心で調べました`
    : `厚みを数えられたのは、面 ${fmt(r.triangles)} 枚のうち ${fmt(r.measured)} 枚の重心だけです（調べられなかった面 ${fmt(unmeasured)} 枚の内訳: ${breakdown.map((item) => item.text).join('、')}）`;

  let code;
  let level;
  let text;
  if (thin) {
    code = 'thin_found';
    level = 'warning';
    const shown = r.faces.slice(0, THICKNESS_WARNING_TEXT_FACES);
    const rest = r.thinCount - shown.length;
    const faces = shown.length ? `。面の番号 ${shown.join(', ')}${rest > 0 ? ` ほか ${fmt(rest)} 個` : ''}` : '';
    text = `${THICKNESS_WARNING_LABEL}: しきい値 ${mm(thresholdMm)} 未満の点（面の重心）が ${fmt(r.thinCount)} 個見つかりました（調べた点の最小 約 ${mm(values.minMm)}${faces}）。`
      + `${CAVEAT_SHARP}。${scope}。${CAVEAT_MORE}。${CAVEAT_PRINT}。`;
  } else if (!complete) {
    code = 'partial';
    level = 'info';
    text = `${THICKNESS_WARNING_LABEL}: ${scope}。その範囲では、しきい値 ${mm(thresholdMm)} 未満の点は見つかりませんでした（調べた点の最小 約 ${mm(values.minMm)}）が、`
      + `調べられなかった所に薄い所がある可能性があります。${CAVEAT_ESTIMATE}。${CAVEAT_PRINT}。`;
  } else {
    code = 'none_found_in_sample';
    level = 'info';
    text = `${THICKNESS_WARNING_LABEL}: ${scope}。調べた点では、しきい値 ${mm(thresholdMm)} 未満の点は見つかりませんでした（調べた点の最小 約 ${mm(values.minMm)}）。`
      + `薄い所が無いことは確かめていません。${CAVEAT_ESTIMATE}。${CAVEAT_PRINT}。`;
  }
  return {
    id: THICKNESS_WARNING_ID,
    label: THICKNESS_WARNING_LABEL,
    level,
    code,
    text,
    estimate: true,
    complete,
    reasons: [],
    invalidCode: null,
    coverage: coverageOf(r),
    breakdown,
    thin: thin ? { count: r.thinCount, faces: r.faces, truncated: r.thinTruncated === true || r.thinCount > r.faces.length } : null,
    values,
    unverified: [...UNVERIFIED],
  };
}
