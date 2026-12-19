// 取込・生成の結果を「表示できる件数か」で止める判定と、取込確認の画面に出す要約。純関数と凍結した語彙だけ（I/O・副作用なし）。
// まだどこにも結線していない（取込 API・画面は別の作業）。
//
// 方針（ROADMAP.md「Phase 6.5 の取込契約」）:
//   - 表示上限（面 150,000・頂点 450,000）は緩めない。ちょうど上限は通し、1 つでも超えたら止める。
//     利用者の取込は拒否して理由を示す（表示用に簡略化して取り込むことはしない。独立に検証された簡略化の経路が無いため）。
//     生成出力は、原本と費用記録を残したうえで「表示不可・未確認」とし、表示に依存する編集・確定保存・書き出しを止める。
//     加工後に超えた場合は、どちらの出どころでも同じく止め、直前の確定版を使い続ける。
//   - 取込確認の要約は、元ファイルの完全性を形式上保証できないこと（途中で切れていても形式から見分けられない場合がある）を、
//     形式によらず必ず示す。欠落の推定・補完・修復はしない。明確な破損の拒否は既存の読み取り（shared/mesh/formats.js）の役目。
//   - 離れた殻（部品）は拒否しない。注意として示し、印刷できることは保証しない。自己交差・開放・非多様体などの合否は
//     既存の検査（shared/mesh/check.js・asset.js）の役目で、この要約は合否を知らない。
//   - 単位が分からないときに mm と仮定しない。単位（または大きさ）が確認されるまで、mm の外寸を出さず、書き出しの条件も満たさない。
//
// 保証しないこと:
//   - displayGate は件数だけを見る。形が正しいか・表示が端末で間に合うか（iPhone 実測）・メモリや時間の上限は見ない。
//   - intakeSummary は、渡された件数・外寸・殻の数が実物と一致することを確かめない（呼び出し側が既存の読み取り・検査から渡す）。
//     単位の記録（frame）だけは intake-frame.js の検査で実物の外寸と照合する。
//   - どちらも、取込・生成・加工の結果を印刷できることを保証しない。

import { applyOperations } from './asset.js';
import { MESH_FORMATS } from './formats.js';
import { FORMAT_FRAMES, UNITS, frameOperations, validateFrame } from './intake-frame.js';

/** 表示の上限（server/gen/api.js の PREVIEW_MAX_*、web/js/gen.js の PREVIEW_LIMITS と同じ値。離れたら試験が落ちる）。 */
export const DISPLAY_LIMITS = Object.freeze({ triangles: 150_000, vertices: 450_000 });
/** 出どころ: 利用者の取込 / 生成出力。 */
export const DISPLAY_ORIGINS = Object.freeze(['user', 'generated']);
/** 段階: 取込（受け取った直後）/ 加工後。 */
export const DISPLAY_STAGES = Object.freeze(['intake', 'processed']);
/** 表示上限を超えたときに止める、表示に依存する操作。 */
export const DISPLAY_BLOCKS = Object.freeze(['edit', 'confirm_save', 'export']);
/** 取込確認で、形式によらず必ず示す注意。 */
export const COMPLETENESS_NOTICE = '元ファイルの完全性は形式上保証できません。面の数・部品の数など、上に示した内容が意図した形と合うか確認してください。';

const FORMAT_LABELS = Object.freeze({ glb: 'GLB', stl: 'STL', obj: 'OBJ' });
/** 要約に添える注意（呼び出し側の文。parseMesh の notes など）の上限。 */
const WARNINGS_MAX = 32;
const WARNING_LENGTH_MAX = 500;

const count = (n) => n.toLocaleString('en-US');
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const refuse = (code) => Object.freeze({ ok: false, code });

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * 表示の上限で止めるかを決める。入力は一度だけ読み、例外は投げない（読めない入力は bad_input で止める。通す側に倒さない）。
 *
 * 返り値の欄:
 *   - ok: 「件数の条件では続けてよい」。display_limit_user でも false（intakeSummary の ok は「要約を作れた」で、意味が違う）。
 *   - action: proceed（続ける）/ reject（受け付けない）/ hold（原本を残して保留。表示不可・未確認）/ revert（加工結果を捨て、直前の確定版に戻す）
 *     / invalid（bad_input。判定できなかった。**破棄の指示ではない**: 呼び出し側の誤りとして止め、受け取り済みの原本・費用記録・確定版に触れない。
 *     出どころが読めても件数が壊れていれば invalid で、reject にしない。生成出力を「受け付けない＝捨てる」と読まれないため）
 *   - blocks: 止める操作。proceed 以外では必ず DISPLAY_BLOCKS 全部（止める側に倒す）
 *   - keepOriginal: true は「表示できなくても、受け取った原本（と費用記録）を残す」。false は「この判定からは残す指示が無い」で、
 *     削除の指示ではない（利用者の取込を拒否したときに生ファイルを永続保存しないのは、既存の取込経路の役目）。
 *   - keepConfirmed: true は「この結果で確定版を置き換えない（直前の確定版を使い続ける）」。止めるときは常に true。
 *     within_limit の false は「この判定からは止めない」だけで、確定版を置き換えてよいという意味ではない（形の検査の門と確定保存は別に要る）。
 *   - 入力の欄は自身のプロパティだけを読む（継承された値は読まない）。件数だけの判定なので 0 件も上限内として通す（形にならない入力を拒むのは読み取りと検査の役目で、この関数ではない）。
 *
 * @param {{triangles: number, vertices: number, origin: 'user'|'generated', stage: 'intake'|'processed'}} input
 * @returns {Readonly<{ok: boolean, code: string, withinLimit: boolean, action: string, blocks: readonly string[], keepOriginal: boolean, keepConfirmed: boolean, text: string}>}
 */
export function displayGate(input) {
  let triangles;
  let vertices;
  let origin;
  let stage;
  try {
    if (input === null || typeof input !== 'object') return badGate();
    if (!GATE_KEYS.every((key) => Object.hasOwn(input, key))) return badGate();
    ({ triangles, vertices, origin, stage } = input);
  } catch {
    return badGate();
  }
  if (!isCount(triangles) || !isCount(vertices)) return badGate();
  if (typeof origin !== 'string' || !DISPLAY_ORIGINS.includes(origin)) return badGate();
  if (typeof stage !== 'string' || !DISPLAY_STAGES.includes(stage)) return badGate();

  const over = [];
  if (triangles > DISPLAY_LIMITS.triangles) over.push(`面 ${count(triangles)}（上限 ${count(DISPLAY_LIMITS.triangles)}）`);
  if (vertices > DISPLAY_LIMITS.vertices) over.push(`頂点 ${count(vertices)}（上限 ${count(DISPLAY_LIMITS.vertices)}）`);
  if (over.length === 0) {
    return gate({
      ok: true, code: 'within_limit', withinLimit: true, action: 'proceed', blocks: [], keepOriginal: false, keepConfirmed: false,
      text: `表示の上限の範囲です（面 ${count(triangles)} / 上限 ${count(DISPLAY_LIMITS.triangles)}、頂点 ${count(vertices)} / 上限 ${count(DISPLAY_LIMITS.vertices)}）。件数だけの判定で、形の検査は別です。`,
    });
  }
  const detail = over.join('、');
  // 加工後は、出どころによらず同じ扱い（加工結果を使わず、直前の確定版に戻す）。原本は加工で置き換えないので残す。
  if (stage === 'processed') {
    return gate({
      ok: false, code: 'display_limit_processed', withinLimit: false, action: 'revert', blocks: DISPLAY_BLOCKS, keepOriginal: true, keepConfirmed: true,
      text: `加工後の形が表示の上限を超えたため、表示不可・未確認です（${detail}）。この加工結果は使わず、直前の確定版のままにします。`,
    });
  }
  if (origin === 'generated') {
    return gate({
      ok: false, code: 'display_limit_generated', withinLimit: false, action: 'hold', blocks: DISPLAY_BLOCKS, keepOriginal: true, keepConfirmed: true,
      text: `生成された形が表示の上限を超えたため、表示不可・未確認です（${detail}）。原本と費用の記録は残します。編集・確定保存・書き出しはできません。`,
    });
  }
  return gate({
    ok: false, code: 'display_limit_user', withinLimit: false, action: 'reject', blocks: DISPLAY_BLOCKS, keepOriginal: false, keepConfirmed: true,
    text: `表示の上限を超えるため、このファイルは取り込めません（${detail}）。`,
  });
}

const GATE_KEYS = Object.freeze(['triangles', 'vertices', 'origin', 'stage']);
const SUMMARY_KEYS = Object.freeze(['format', 'triangles', 'vertices', 'components', 'bounds']);
const gate = (result) => Object.freeze({ ...result, blocks: Object.freeze([...result.blocks]) });
const badGate = () => gate({
  ok: false, code: 'bad_input', withinLimit: false, action: 'invalid', blocks: DISPLAY_BLOCKS, keepOriginal: true, keepConfirmed: true,
  text: '件数などの情報が読み取れないため、進められません。',
});

/** 3 つの有限の数の配列を一度だけ読んで写し取る。配列でない・長さが違う・欠けがある・数でないものは null。 */
function triple(value) {
  if (!Array.isArray(value)) return null;
  const length = value.length;
  if (length !== 3) return null;
  const out = [];
  for (let k = 0; k < 3; k++) {
    if (!Object.hasOwn(value, k)) return null;
    const n = value[k];
    if (typeof n !== 'number' || !Number.isFinite(n)) return null;
    out.push(n === 0 ? 0 : n);
  }
  return out;
}

/** 外寸（min・max）を一度だけ読み、大きさ（max − min）を返す。読めない・逆転・大きさが 0 なら null。 */
function sizeFromBounds(bounds) {
  if (bounds === null || typeof bounds !== 'object') return null;
  const { min: rawMin, max: rawMax } = bounds;
  const min = triple(rawMin);
  const max = triple(rawMax);
  if (!min || !max) return null;
  // shared/mesh/check.js の dimensions、asset.js の bounds と同じ計算（max − min）。intake-frame の size と同じ数になる。
  const size = max.map((value, k) => value - min[k]);
  if (size.some((n) => !Number.isFinite(n) || n < 0) || !(Math.max(...size) > 0)) return null;
  return size.map((n) => (n === 0 ? 0 : n));
}

function warningsOf(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const length = value.length;
  if (!Number.isSafeInteger(length) || length > WARNINGS_MAX) return null;
  const out = [];
  for (let k = 0; k < length; k++) {
    if (!Object.hasOwn(value, k)) return null;
    const text = value[k];
    if (typeof text !== 'string' || text.length === 0 || text.length > WARNING_LENGTH_MAX) return null;
    out.push(text);
  }
  return out;
}

/**
 * frame（confirmFrame の結果、または未確認を表す null / undefined）を、実物と照合して読む。
 *   - null・undefined: 未確認（unconfirmed）
 *   - confirmFrame の拒否 { ok: false, code }: code が unit_unknown なら不明（unknown）、それ以外は未確認
 *   - confirmFrame の成功 { ok: true, frame }: 記録を intake-frame の validateFrame で実物（形式・外寸）と照合し、作り直した記録を使う。
 *     単位を選んだ記録は confirmed、「分からない」で大きさを直接指定した記録は size_specified（単位は不明のまま。大きさは決まっている）
 * 照合に通らない・形が違うものは null（呼び出し側で bad_input）。
 */
function readFrame(frame, actual) {
  if (frame === null || frame === undefined) return { state: 'unconfirmed' };
  if (typeof frame !== 'object') return null;
  const { ok, code, frame: record } = frame;
  if (ok === false) {
    if (typeof code !== 'string') return null;
    return { state: code === 'unit_unknown' ? 'unknown' : 'unconfirmed' };
  }
  if (ok !== true) return null;
  const checked = validateFrame(record, actual);
  if (!checked.ok || checked.frame === null) return null;
  const rebuilt = checked.frame;
  const operations = frameOperations(rebuilt, actual);
  if (!operations.ok) return null;
  return { state: rebuilt.unit === null ? 'size_specified' : 'confirmed', frame: rebuilt, operations: operations.operations };
}

/** 記録の操作（orient・scale）を、実物の外寸の直方体に既存の applyOperations で適用し、適用後の外寸 (mm) を得る（向きの入れ替えを二重に持たない）。 */
function sizeAfter(size, operations) {
  const [x, y, z] = size;
  const box = {
    v: [[0, 0, 0], [x, 0, 0], [x, y, 0], [0, y, 0], [0, 0, z], [x, 0, z], [x, y, z], [0, y, z]],
    f: [],
  };
  const { mesh } = applyOperations(box, operations);
  const out = [0, 1, 2].map((k) => {
    const values = mesh.v.map((p) => p[k]);
    return Math.round((Math.max(...values) - Math.min(...values)) * 100) / 100;
  });
  return out;
}

const mmText = (size) => size.map((n) => n.toFixed(1)).join(' × ');
const upText = (up) => `${up[0] === '-' ? '−' : '+'}${up[1].toUpperCase()}`;
const unitLabel = (id) => UNITS.find((unit) => unit.id === id)?.label ?? null;

/**
 * 取込確認の画面に出す要約を作る。入力は一度だけ読み、例外は投げない。読めない・数が不正・単位の記録が実物と合わないときは
 * { ok: false, code: 'bad_input' } だけを返す（数値や外寸を出さない）。
 *
 * 単位が確認されていない（未確認・不明）ときは、size を null にし、文にも mm の数値を出さない（読み取った数値は単位が無いので、
 * mm と読める形で出さない）。unitAllowsExport は「単位（または大きさ）の条件が満たされているか」だけで、
 * 検査（閉じているか・自己交差など）の合否は含まない。書き出せるかは既存の検査が決める。
 *
 * この関数は displayGate を呼ばない。表示の上限を超えた件数でも ok: true の要約を返す（ok は「要約を作れた」で、「取り込める」ではない）。
 * 件数の判定は、呼び出し側が displayGate で別に行う。必須の欄は自身のプロパティだけを読む。
 *
 * warnings は検査せずに notices の後ろへ並べる。**呼び出し側が責任を持つ固定の文（parseMesh の notes）に限る**。利用者・ファイルの中身・API 由来の
 * 文字列を入れない（単位が未確認でも mm の数字や安心材料に読める語が出てしまう）。画面では lines・notices を textContent で入れ、innerHTML を使わない。
 *
 * confirmFrame は単位をまだ選んでいないだけでも unit_unknown を返すので、その場合も「不明」と表示される（止める側。文言の区別は結線時に決める）。
 *
 * @param {object} input
 * @param {'glb'|'stl'|'obj'} input.format   読み取った形式（parseMesh の format。ASCII STL も 'stl'）
 * @param {number} input.triangles           面の数
 * @param {number} input.vertices            頂点の数
 * @param {number} input.components          つながった塊（殻）の数（checkMesh の components）
 * @param {{min: number[], max: number[]}} input.bounds 読み取り後のメッシュの外接直方体（単位なし。checkMesh の min・max）
 * @param {object|null} [input.frame]        confirmFrame の結果。null・未指定は未確認
 * @param {string[]} [input.warnings]        添える注意の文（parseMesh の notes など）。そのまま notices の後ろに並べる
 */
export function intakeSummary(input) {
  try {
    return summarize(input);
  } catch {
    // 読むたびに例外を投げる入力（getter・Proxy）など。通す側に倒さない。
    return refuse('bad_input');
  }
}

function summarize(input) {
  if (input === null || typeof input !== 'object') return refuse('bad_input');
  if (!SUMMARY_KEYS.every((key) => Object.hasOwn(input, key))) return refuse('bad_input');
  const frame = Object.hasOwn(input, 'frame') ? input.frame : undefined;
  const rawWarnings = Object.hasOwn(input, 'warnings') ? input.warnings : undefined;
  const { format, triangles, vertices, components, bounds } = input;
  if (typeof format !== 'string' || !MESH_FORMATS.includes(format) || !Object.hasOwn(FORMAT_FRAMES, format)) return refuse('bad_input');
  if (!isCount(triangles) || !isCount(vertices) || !isCount(components)) return refuse('bad_input');
  // 読み取りは面が 1 つも無いファイルを拒否する。面があれば塊は 1 つ以上、面の数を超えない。
  if (triangles < 1 || vertices < 3 || components < 1 || components > triangles) return refuse('bad_input');
  const rawSize = sizeFromBounds(bounds);
  if (!rawSize) return refuse('bad_input');
  const warnings = warningsOf(rawWarnings);
  if (!warnings) return refuse('bad_input');
  const read = readFrame(frame, { format, size: rawSize });
  if (!read) return refuse('bad_input');

  const formatFrame = FORMAT_FRAMES[format];
  const sized = read.state === 'confirmed' || read.state === 'size_specified';
  const size = sized ? sizeAfter(rawSize, read.operations) : null;
  const unit = {
    state: read.state,
    id: read.state === 'confirmed' ? read.frame.unit : null,
    formatUnit: formatFrame.unit,
  };
  const up = sized
    ? { state: 'confirmed', id: read.frame.up, formatUp: formatFrame.up }
    : { state: 'unconfirmed', id: null, formatUp: formatFrame.up };

  const lines = [
    `形式: ${FORMAT_LABELS[format]}`,
    `面 ${count(triangles)}・頂点 ${count(vertices)}・部品（つながった塊） ${count(components)}`,
  ];
  const declared = formatFrame.unit === null ? '形式は単位を決めていません' : `形式上は${unitLabel(formatFrame.unit)}`;
  if (read.state === 'confirmed') {
    lines.push(`外寸: ${mmText(size)} mm`);
    lines.push(`単位: ${unitLabel(unit.id)}（確認済み。${declared}）`);
  } else if (read.state === 'size_specified') {
    lines.push(`外寸: ${mmText(size)} mm（大きさを直接指定）`);
    lines.push(`単位: 不明（大きさを直接指定。${declared}）`);
  } else if (read.state === 'unknown') {
    lines.push('外寸: 単位が不明なため、示せません');
    lines.push(`単位: 不明（${declared}）`);
  } else {
    lines.push('外寸: 単位が未確認のため、示せません');
    lines.push(`単位: 未確認（${declared}）`);
  }
  const declaredUp = formatFrame.up === null ? '形式は決めていません' : `形式上は ${upText(formatFrame.up)} が上`;
  lines.push(sized ? `上の向き: ${upText(up.id)} が上（確認済み。${declaredUp}）` : `上の向き: 未確認（${declaredUp}）`);

  const notices = [COMPLETENESS_NOTICE];
  if (components > 1) notices.push(`つながっていない部品が ${count(components)} 個あります（離れているか、重なっているだけでつながっていません）。意図した形か確認してください。印刷できることは保証しません。`);
  if (read.state === 'unknown') notices.push('単位が不明です。mm とは仮定しません。大きさを指定するまで書き出せません。');
  else if (read.state === 'unconfirmed') notices.push('単位が未確認です。単位か大きさを指定するまで書き出せません。');
  else notices.push('書き出せるかは形の検査の結果で決まります（この確認は単位・大きさ・向きだけです）。');
  notices.push(...warnings);

  return deepFreeze({
    ok: true,
    code: { confirmed: 'unit_confirmed', size_specified: 'size_specified', unknown: 'unit_unknown', unconfirmed: 'unit_unconfirmed' }[read.state],
    lines,
    counts: { triangles, vertices, components },
    size,
    unit,
    up,
    completeness: 'not_guaranteed',
    notices,
    requiresConfirmation: true,
    // 単位（または大きさ）の条件だけ。検査の合否は別（この関数は知らない）。
    unitAllowsExport: sized,
  });
}
