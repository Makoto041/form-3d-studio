// 模擬の形の「大きさ・向き」と取り消し（Issue #21 の 21-A）。
//  - 既存の API を呼ぶだけ: GET /api/gen/assets/:id と PUT /api/gen/assets/:id/operations（操作の一覧を丸ごと置き換える）。
//    表示専用の preview は、PUT が成功したときだけ取り直す。承認・画像は、この画面からは送らない。
//  - 書き出し（21-C）: サーバーが「書き出せる」と言い（report.exportable）、大きさ（mm）が決まっているときだけ、STL / GLB の入口を出す。
//    押した直後に GET して updatedAt と版の token を確かめ、違えば書き出さない。ファイルは既存の deliverFile で渡す。
//    書き出し（GET）は確定版を書かない。前後の照合の GET は recheck なし。
//  - GET に ?recheck=1（前に失敗した組み立て・自己交差の検査をサーバーがやり直す）を付けるのは、利用者の明示的な操作（パネルを開く・
//    「もう一度確かめる」）だけ。再表示のときの同期・保存の失敗の後の自動の確認は、いまの状態を読むだけ（2026-12-12 の決定）。
//  - 確定版は GET では書かれない。開き直し・「もう一度確かめる」で関門を通ったのに下書きなら、POST /confirm を 1 回だけ送る（自動の同期・再表示・再送では送らない）。
//  - PUT の応答の version.state が draft（関門を通らない形）なら、書き出せないこと（と、前に書き出せた形の記録が残ること）を結果の文で示す（「保存」「下書き」「確定」の語は出さない）。
//  - 足せる操作は scale（大きさ）・orient（向き）・repair（修復）・flatten（底面の平坦化）・drill（穴あけ）。stretch は一覧に入っていれば表示するだけで足さない。
//    足す操作は「種類を選ぶ → その入力だけが出る」。いまの一覧に足せない操作は、選べるが理由を出す（サーバーの規則と同じ。性質テストで一致を確かめる）。
//  - 作品に保存（C-3）: 大きさが決まり・書き出せ・確かめ済み（confirmed）の形だけ、「作品に保存」を押したときに POST /save を 1 回送る（token は画面が確かめた版。応答の版の token が一致するまで「保存しました」と言わない）。
//    保存先（その資産の作品があるか）は GET /mesh-works?asset= で読み、読めなければ保存を出さない（fail closed）。通信断のあとは作品を読み直して事実を言う。自動の再送はしない。
//  - 設計（state.spec）・下書き・設計の履歴・版には触れない。作品に保存していない形は、再読み込みで、この画面からは開けなくなる（一覧「生成したメッシュ」から開き直せる）。
//  - 寸法はサーバーの report.metrics.dimensions から出す（座標から計算しない）。
//  - 上半分は画面から切り離した純粋な関数（test/mesh-ops-view.test.js で確かめる）。下半分がパネルの描画。
//    サーバー由来の文字列は、すべて textContent で入れる（innerHTML を使わない）。
import { ApiError } from './api-error.js';
import { deliverFile, safeFileName } from './deliver.js';
import { UNSIZED_TEXT, blockingText, latestOnly, validatePreview } from './gen.js';

const trim = (n, digits) => String(Number(n.toFixed(digits)));

// ---------------------------------------------------------------- 語彙（shared/mesh/asset.js と同じ。test で食い違いを確かめる）

export const OPERATIONS_MAX = 16;
export const SIZE_RANGE = Object.freeze({ min: 5, max: 1000 });
export const UPS = Object.freeze(['+x', '-x', '+y', '-y', '+z', '-z']);
const AXES = ['x', 'y', 'z'];
const SCALE_AXES = [...AXES, 'longest'];
const REPAIR_STEPS = ['clean', 'debris', 'orient', 'holes'];
const OPS = ['orient', 'scale', 'stretch', 'repair', 'flatten', 'drill'];
const MM_OPS = ['flatten', 'drill'];
export const HOLE_EDGES_DEFAULT = 200; // 修復で塞ぐ穴の縁の長さの既定値（shared/mesh/repair.js の HOLE_EDGES.default。test で食い違いを確かめる）
export const FLATTEN_RANGE = Object.freeze({ min: 0.2, max: 50 });
export const DRILL_DIAMETER = Object.freeze({ min: 1, max: 100 });
export const DRILL_OFFSET = Object.freeze({ min: -500, max: 500 });
export const HEAVY_MAX = Object.freeze({ repair: 1, flatten: 1, drill: 8 });
export const REPAIR_LABEL = Object.freeze({ clean: '面積ゼロ・重複した面を除く', debris: '離れた破片を除く', orient: '面の向きをそろえる', holes: '小さな穴を塞ぐ' });
const LIMITS = { text: 2000, id: 80, items: 50, dimension: 1e9, updatedAt: 40 };

export const AXIS_LABEL = Object.freeze({ longest: '長辺', x: '幅（x）', y: '奥行き（y）', z: '高さ（z）' });

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value, max = LIMITS.text) => typeof value === 'string' && value.length <= max;
const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
/** 未知のキーも欠けも許さない（own property だけを見るので、__proto__ のような名前の項目も拒否される）。 */
const exactKeys = (value, keys) => isObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const dimsOf = (value) => Array.isArray(value) && value.length === 3 && value.every((n) => isNum(n) && n >= 0 && n <= LIMITS.dimension);

// ---------------------------------------------------------------- 応答の確認（信用しない）

/** 操作 1 つを確かめて、画面が使う形（知っている項目だけ）にする。形が違えば null。 */
export function readOperation(op) {
  if (!isObject(op) || !isText(op.op, 20)) return null;
  if (op.op === 'orient') return exactKeys(op, ['op', 'up']) && UPS.includes(op.up) ? { op: 'orient', up: op.up } : null;
  if (op.op === 'scale') return exactKeys(op, ['op', 'axis', 'to']) && SCALE_AXES.includes(op.axis) && isNum(op.to) && op.to >= SIZE_RANGE.min && op.to <= SIZE_RANGE.max ? { op: 'scale', axis: op.axis, to: op.to } : null;
  if (op.op === 'stretch') return exactKeys(op, ['op', 'factors']) && Array.isArray(op.factors) && op.factors.length === 3 && op.factors.every((n) => isNum(n) && n > 0 && n <= 100) ? { op: 'stretch', factors: op.factors.slice() } : null;
  if (op.op === 'repair') {
    if (!exactKeys(op, ['op', 'steps', 'holeEdges']) || !Array.isArray(op.steps) || !op.steps.length || op.steps.length > REPAIR_STEPS.length) return null;
    if (!op.steps.every((step) => REPAIR_STEPS.includes(step)) || new Set(op.steps).size !== op.steps.length || !Number.isInteger(op.holeEdges) || op.holeEdges < 3 || op.holeEdges > 5000) return null;
    return { op: 'repair', steps: op.steps.slice(), holeEdges: op.holeEdges };
  }
  if (op.op === 'flatten') return exactKeys(op, ['op', 'depth']) && isNum(op.depth) && op.depth >= 0.2 && op.depth <= 50 ? { op: 'flatten', depth: op.depth } : null;
  if (op.op === 'drill') {
    if (!exactKeys(op, ['op', 'axis', 'at', 'diameter']) || !AXES.includes(op.axis) || !Array.isArray(op.at) || op.at.length !== 2 || !op.at.every((n) => isNum(n) && Math.abs(n) <= 500)) return null;
    return isNum(op.diameter) && op.diameter >= 1 && op.diameter <= 100 ? { op: 'drill', axis: op.axis, at: op.at.slice(), diameter: op.diameter } : null;
  }
  return null; // 知らない op
}

// 「前 → 後」の行に添える、知っている項目だけ（数だけ拾う。知らない項目・数でない値は捨てる）。
const DETAIL_LABELS = Object.freeze({
  removedFaces: { label: '取り除いた面', unit: '個' },
  removedComponents: { label: '取り除いた破片', unit: '個' },
  flippedFaces: { label: '向きを直した面', unit: '個' },
  removedVolume: { label: '削った体積', unit: 'mm³' },
  throughHoles: { label: '貫通した穴', unit: '個' },
  filledHoles: { label: '塞いだ穴', unit: '個' },
  addedFaces: { label: '足した面', unit: '個' },
  contactAfter: { label: '平坦化した時点の接地面積', unit: 'mm²' }, // 平坦化の後の穴あけで減りうるので「いま」の面積ではない
});
const SKIPPED_KEYS = ['skippedLong', 'skippedTangled', 'skippedShape', 'skippedNested', 'skippedThin'];
const FIX_KEYS = ['removedFaces', 'removedComponents', 'flippedFaces', 'filledHoles'];

function readStep(step, op) {
  if (!isObject(step) || step.op !== op.op || !dimsOf(step.before) || !dimsOf(step.after)) return null;
  if (!Object.keys(step).every((key) => ['op', 'before', 'after', 'detail'].includes(key))) return null;
  const details = [];
  const notes = [];
  if (step.detail !== undefined) {
    if (!isObject(step.detail)) return null;
    const num = (key) => (Object.hasOwn(step.detail, key) && isNum(step.detail[key]) && step.detail[key] >= 0 ? step.detail[key] : null);
    for (const [key, spec] of Object.entries(DETAIL_LABELS)) {
      const value = num(key);
      if (value !== null && !(op.op === 'repair' && value === 0)) details.push({ key, label: spec.label, value, unit: spec.unit }); // 修復は「0 個」を並べない
    }
    if (op.op === 'repair') {
      // 何を直せたか・直せなかったか。数と、修復後に閉じた形になったか（detail.after.watertight）だけを拾う
      const skipped = SKIPPED_KEYS.reduce((sum, key) => sum + (num(key) ?? 0), 0);
      const fixed = FIX_KEYS.reduce((sum, key) => sum + (num(key) ?? 0), 0);
      const closed = isObject(step.detail.after) && typeof step.detail.after.watertight === 'boolean' ? step.detail.after.watertight : null;
      if (fixed === 0 && skipped === 0) notes.push('直す所は見つかりませんでした');
      if (skipped > 0) notes.push(`塞げなかった穴 ${trim(skipped, 0)} 個`);
      if (closed === true) notes.push('修復後は閉じた形です');
      if (closed === false) notes.push('修復後も閉じていません（直せなかった部分があります）');
    }
  }
  return { op: step.op, before: step.before.slice(), after: step.after.slice(), details, notes };
}

/**
 * GET / PUT /api/gen/assets/... の応答（{asset: {id, asset, steps, report, updatedAt}}）を、画面が使う項目だけ確かめて取り出す。
 * 形が違う・id が食い違う・自己矛盾（大きさの有無と sized、問題の有無と exportable）があれば null。
 * @param {unknown} raw
 * @param {string} expectedId
 */
export function readAssetView(raw, expectedId) {
  if (!isObject(raw) || !exactKeys(raw, ['asset'])) return null;
  const doc = raw.asset;
  if (!exactKeys(doc, ['id', 'asset', 'steps', 'report', 'updatedAt', 'version']) || doc.id !== expectedId) return null;
  if (!isText(doc.updatedAt, LIMITS.updatedAt) || Number.isNaN(Date.parse(doc.updatedAt))) return null;
  const { asset, report } = doc;
  if (!isObject(asset) || !isText(asset.name, 200) || !isObject(asset.source) || asset.source.mock !== true || !Array.isArray(asset.operations) || asset.operations.length > OPERATIONS_MAX) return null;
  const operations = asset.operations.map(readOperation);
  if (operations.some((op) => op === null)) return null;
  if (!Array.isArray(doc.steps) || doc.steps.length !== operations.length) return null;
  const steps = doc.steps.map((step, i) => readStep(step, operations[i]));
  if (steps.some((step) => step === null)) return null;
  if (!isObject(report) || typeof report.sized !== 'boolean' || typeof report.exportable !== 'boolean') return null;
  if (!report.sized && report.exportable) return null; // 大きさ未指定なのに書き出せる、は矛盾
  if (!['ok', 'warn', 'error'].includes(report.level)) return null;
  if (!Array.isArray(report.blocking) || report.blocking.length > LIMITS.items || !report.blocking.every((code) => isText(code, LIMITS.id))) return null;
  if (!Array.isArray(report.issues) || report.issues.length > LIMITS.items) return null;
  const issues = [];
  for (const issue of report.issues) {
    if (!exactKeys(issue, ['id', 'level', 'text']) || !isText(issue.id, LIMITS.id) || !['error', 'warn'].includes(issue.level) || !isText(issue.text)) return null;
    issues.push({ id: issue.id, level: issue.level, text: issue.text });
  }
  if (!Array.isArray(report.unverified) || report.unverified.length > LIMITS.items || !report.unverified.every((text) => isText(text))) return null;
  if (!isObject(report.metrics) || !dimsOf(report.metrics.dimensions)) return null;
  const repair = readRepairHint(report.repair);
  if (!repair) return null;
  if (report.sized !== operations.some((op) => op.op === 'scale')) return null; // 大きさの操作が無いのに「大きさ指定済み」とは言わせない
  if (report.exportable !== (report.blocking.length === 0)) return null;
  const version = readVersion(doc.version, { exportable: report.exportable, operations });
  if (!version) return null;
  return {
    id: doc.id,
    name: asset.name,
    mock: true,
    updatedAt: doc.updatedAt,
    operations,
    steps,
    sized: report.sized,
    exportable: report.exportable,
    blocking: report.blocking.slice(),
    issues,
    unverified: report.unverified.slice(),
    level: report.level,
    dimensions: report.metrics.dimensions.slice(),
    repair,
    version,
  };
}

/**
 * version（いまの形が確定版か下書きか、保存されている確定版）。形が違う・矛盾（書き出せないのに確定版、確定版が無いのに確定版、
 * 確定版の一覧がいまの一覧と違うのに確定版）があれば null（応答ごと表示しない）。
 */
function readVersion(raw, { exportable, operations }) {
  if (!exactKeys(raw, ['state', 'confirmed', 'token']) || !['confirmed', 'draft'].includes(raw.state)) return null;
  if (typeof raw.token !== 'string' || !/^[0-9a-f]{64}$/.test(raw.token)) return null; // 版の識別子（POST confirm にそのまま返す）
  let confirmed = null;
  if (raw.confirmed !== null) {
    if (!exactKeys(raw.confirmed, ['operations', 'savedAt']) || !Array.isArray(raw.confirmed.operations) || raw.confirmed.operations.length > OPERATIONS_MAX) return null;
    if (!isText(raw.confirmed.savedAt, LIMITS.updatedAt) || Number.isNaN(Date.parse(raw.confirmed.savedAt))) return null;
    const list = raw.confirmed.operations.map(readOperation);
    if (list.some((op) => op === null)) return null;
    confirmed = { operations: list, savedAt: raw.confirmed.savedAt };
  }
  if (raw.state === 'confirmed' && (!exportable || !confirmed || JSON.stringify(confirmed.operations) !== JSON.stringify(operations))) return null;
  return { state: raw.state, confirmed, token: raw.token };
}

/** report.repair（いまの形に効きそうな修復の提案）。手順は知っているものだけ。形が違えば null（応答ごと表示しない）。 */
function readRepairHint(raw) {
  if (!exactKeys(raw, ['needed', 'optional', 'notes'])) return null;
  const steps = (list) => Array.isArray(list) && list.length <= REPAIR_STEPS.length && list.every((step) => REPAIR_STEPS.includes(step)) && new Set(list).size === list.length;
  if (!steps(raw.needed) || !steps(raw.optional) || !Array.isArray(raw.notes) || raw.notes.length > LIMITS.items || !raw.notes.every((text) => isText(text))) return null;
  return { needed: raw.needed.slice(), optional: raw.optional.slice(), notes: raw.notes.slice() };
}

// ---------------------------------------------------------------- 表示の文

export const dimensionsText = (dims, digits = 1) => dims.map((n) => trim(n, digits)).join(' × ');

/** 外寸の文。mm の数字か、単位のない数字か（大きさの操作より前は単位なし）。 */
export const sizedDimensions = (dims) => `${dimensionsText(dims, 1)} mm`;
export const unitlessDimensions = (dims) => `${dimensionsText(dims, 2)}（単位なし）`;

/** 大きさの行（ステージの寸法とパネルの状態）。単位が決まっていなければ数字を出さない。 */
export function sizeText(sizing) {
  return sizing?.sized ? sizedDimensions(sizing.dimensions) : '大きさ未指定（単位なし）';
}

/** サーバーの検査結果から、画面が持つ大きさの状態を作る。 */
/**
 * 表示中の preview と、サーバーの最新の状態（view）で、書き出しの可否・理由が食い違うか。
 * 自己交差の検査は、開き直し（GET）でやり直すことがあり（表示専用の preview ではやり直さない）、判定が変わりうる。食い違えば preview を取り直す。
 */
export function verdictDiffers(preview, view) {
  if (preview?.exportable !== view.exportable) return true;
  const shown = Array.isArray(preview?.report?.blocking) ? preview.report.blocking : [];
  return shown.length !== view.blocking.length || shown.some((code, index) => code !== view.blocking[index]);
}

export const sizingOf = (view) => ({ sized: view.sized, exportable: view.exportable, confirmed: view.version.state === 'confirmed', blocking: view.blocking.slice(), dimensions: view.dimensions.slice() });

export const SAVE_TEXT = 'この形は保存・書き出しできません';
export const EXPORT_NOTE = '作品に保存・STL / GLB の書き出しができます';
export const EXPORT_ONLY_NOTE = 'STL / GLB を書き出せます'; // 書き出せるが、作品には（いまの形では）保存できない・保存先を確かめていない・確かめていない形
/** 保存済み（作品の最新の版と同じ形）のときの、書き出しの文。ドック・ステージ・パネルで共通。 */
export const savedExportNote = (seq) => `作品の v${seq} として保存済み・STL / GLB を書き出せます`;
/** 最新の版と同じ形だが、再保存による版かどうか確かめていないときの文（「保存済み」と言わない）。 */
export const unverifiedExportNote = (seq) => `v${seq} と同じ形・再保存は未確認・STL / GLB を書き出せます`; // 短くして、320 幅のドックでも句の途中で折り返さず、ボタンの下に潜らない
/** 書き出せるときの文を、保存の欄の状態（save: saveStanding の結果）に合わせる。保存のボタンが出ているときだけ「作品に保存」と言う。 */
export const foreignExportNote = (seq) => `v${seq} と同じ加工・STL / GLB を書き出せます`; // 「確かめる」で、この再保存の版だとは確かめられなかった版（「保存済み」と言わない。違うとも言わない）
const exportNote = (save) => (save?.kind === 'offer' ? EXPORT_NOTE : save?.kind === 'saved' ? savedExportNote(save.seq) : save?.kind === 'unverified' ? unverifiedExportNote(save.seq) : save?.kind === 'foreign' ? foreignExportNote(save.seq) : EXPORT_ONLY_NOTE);
export const EXPORT_TYPES = Object.freeze({ stl: 'model/stl', glb: 'model/gltf-binary' });
export const BLOCKED_SEE_TEXT = '書き出せない理由は「問題・注意」にあります。';
export const CONFIRMED_KEPT_TEXT = '前に書き出せた形の記録は残っています。';

/**
 * 操作を保存した後の結果の文。理由 → 結果 → 前の形の記録、の順で重複なく出す（「保存」「下書き」「確定」の語は使わない）。
 * done に書き出せない理由がすでに入っているとき（explained: 大きさを合わせた直後）は、「問題・注意」への案内は足さない。
 * 書き出せるとき（exportable）は案内を出さない。前に関門を通った形（view.version.confirmed）があれば、その記録が残っていることを添える。
 * 大きさ未指定だけが理由のときは注意にしない（大きさを決める途中のふつうの状態）。near: 足す欄のそばの複写に使う 1 文目。
 */
export function savedNote(view, done, { explained = false } = {}) {
  if (view.version.state === 'confirmed') return { text: done, kind: 'info' };
  const see = !view.exportable && !explained ? BLOCKED_SEE_TEXT : '';
  const kept = view.version.confirmed ? CONFIRMED_KEPT_TEXT : '';
  return { text: `${done}${see}${kept}`, kind: view.blocking.every((code) => code === 'unsized') ? 'info' : 'warn' };
}
export const STALE_TEXT = '形の表示を更新できませんでした';
export const STALE_DIMS_TEXT = '形の表示が古いままです';

/** 書き出しの入口を出すか: サーバーが書き出せると言い（exportable）、大きさ（mm）が決まっているとき（sized）だけ。 */
export const exportOffered = (sizing) => Boolean(sizing?.sized && sizing.exportable);

/**
 * 保存・書き出しについての文（ドックの状態の行とパネルの状態で共通）。書き出せるのは exportOffered のときだけ。
 * 作品への保存は、save（保存の欄の状態）が offer のときだけ言い、保存済み（saved）なら版を言う。それ以外（確認中・確認失敗・過去の版と同じ形など）は書き出しだけ。
 * 書き出せない理由（造形範囲の超過など）は、ここではなく「問題・注意」と書き出しの欄に出す。
 */
export function blockedText(sizing, { stale = false, save = null } = {}) {
  if (!sizing) return null;
  if (stale) return SAVE_TEXT; // 形の表示を取り直せていないときは、書き出せるとは言わない（ドック・ステージ・詳細と同じ）
  if (!sizing.sized) return UNSIZED_TEXT;
  return exportOffered(sizing) ? exportNote(save) : SAVE_TEXT;
}

/** ステージの aria-label（書き出せるときは、書き出せることも言う）。 */
export const stageLabel = (sizing, { stale = false, save = null } = {}) => (exportOffered(sizing) && !stale
  ? `3D プレビュー（模擬の形。${exportNote(save)}）`
  : '3D プレビュー（模擬の形。保存・書き出しはできません）');

/**
 * ドックの状態の行の各部分（各部分は語の途中で折り返さない）。stale: サーバーの状態に合う形を取り直せていない。
 * 未指定のときは null（gen.js の dockStatusParts に任せる）。書き出しのボタンは、この画面には出さない。
 */
export function dockParts(sizing, { stale = false, save = null } = {}) {
  if (stale) return [STALE_TEXT, SAVE_TEXT];
  if (!sizing?.sized) return null;
  return [blockedText(sizing, { save })];
}

/** 「問題・注意」の行。書き出せない理由（blocking）が、サーバーの問題の一覧に無ければ「問題」として補う。 */
export function issueRows(view) {
  const rows = view.issues.map((issue) => ({ level: issue.level, text: issue.text }));
  const have = new Set(view.issues.map((issue) => issue.id));
  for (const code of view.blocking) if (!have.has(code)) rows.push({ level: 'error', text: blockingText([code]) });
  // 別の画面での変更などで、平坦化のあとに向きが入っていると、平らにした面は底ではない
  const operations = view.operations ?? [];
  const flatAt = operations.findIndex((op) => op.op === 'flatten');
  if (flatAt !== -1 && operations.slice(flatAt + 1).some((op) => op.op === 'orient')) rows.push({ level: 'warn', text: FLATTEN_MOVED_TEXT });
  return rows;
}

/** 穴あけの軸ごとの、ずれ 2 つの向き（shared/mesh/solid.js の drillHole と同じ: 軸 k の (k+1)%3, (k+2)%3）。 */
export const DRILL_OFFSET_AXES = Object.freeze({ x: ['y', 'z'], y: ['z', 'x'], z: ['x', 'y'] });
const offsetName = (axis) => `${AXIS_LABEL[axis]}方向のずれ`;
const drillWhere = (op) => `中心からのずれ ${DRILL_OFFSET_AXES[op.axis][0]} ${trim(op.at[0], 1)} mm・${DRILL_OFFSET_AXES[op.axis][1]} ${trim(op.at[1], 1)} mm`;

/** 体積・面積は整数（小さいときは有効 3 桁）に丸めて出す。個数などはそのまま。 */
const detailNumber = (d) => (d.unit === 'mm³' || d.unit === 'mm²' ? (d.value >= 100 ? String(Math.round(d.value)) : String(Number(d.value.toPrecision(3)))) : trim(d.value, 2));

export function operationLabel(op) {
  if (op.op === 'orient') return `向き: ${op.up} を上にする`;
  if (op.op === 'scale') return `大きさ: ${AXIS_LABEL[op.axis]}を ${op.to} mm に`;
  if (op.op === 'stretch') return `伸縮: ${op.factors.join(' × ')} 倍`;
  if (op.op === 'repair') return `修復（${op.steps.length} 手順）`; // 手順の名前は行の下に出す（内部の名前は出さない）
  if (op.op === 'flatten') return `底面を ${op.depth} mm 切り落とす`;
  return `穴あけ: ${op.axis} 向き・直径 ${op.diameter} mm`;
}

/** 操作の一覧の各行。最初の scale より前は「単位なし」、scale の後は mm（座標から計算せず、steps の外寸をそのまま使う）。 */
export function operationRows(view) {
  let sized = false;
  return view.operations.map((op, i) => {
    const before = sized;
    sized = sized || op.op === 'scale';
    const step = view.steps[i];
    return {
      number: i + 1,
      label: operationLabel(op),
      before: before ? sizedDimensions(step.before) : unitlessDimensions(step.before),
      after: sized ? sizedDimensions(step.after) : unitlessDimensions(step.after),
      details: [...(op.op === 'repair' ? [op.steps.map((step) => REPAIR_LABEL[step]).join('・')] : []), ...(op.op === 'drill' ? [drillWhere(op)] : []), ...step.details.map((d) => `${d.label} ${detailNumber(d)} ${d.unit}`), ...step.notes],
      same: step.before.every((n, k) => trim(n, 2) === trim(step.after[k], 2)) && before === sized, // 寸法が変わらない行は、前後を 1 行にまとめる
    };
  });
}

export const LEVEL_BADGE = Object.freeze({ error: '問題', warn: '注意' });

// ---------------------------------------------------------------- 書き出し（21-C）

export const EXPORT_NO_FILE = 'ファイルは渡していません。';
export const EXPORT_GUARANTEE = '模擬の形です。検査は印刷できることを保証しません。';
export const EXPORT_BAD_FILE = '受け取ったファイルの形が想定と違うため、渡していません。';
export const EXPORT_BAD_ASSET = 'サーバーの応答の形が想定と違うため、書き出しませんでした。ファイルは渡していません。もう一度試せます。';
export const EXPORT_STALE_TEXT = '形の表示を更新できていないため、書き出せません。';
export const EXPORT_STALE_NEXT = '「もう一度確かめる」で、表示を取り直せます。';
export const EXPORT_AGAIN = 'もう一度押すと、最新の形を書き出せます。';
export const EXPORT_ABORTED = '書き出しを中止しました（ファイルは渡していません）。';
export const exportBlockedText = (blocking) => `書き出せません（${blockingText(blocking)}）。`;
/** 書き出せない理由に応じた、実際にできる次の操作（造形範囲の数値は、サーバーの検査の値をこの画面が持たないので書かない）。 */
export const exportBlockedNext = (blocking) => (blocking.includes('build') ? '大きさを小さく合わせ直すか、操作を取り消してください。' : '操作を取り消すと、書き出せる形に戻ることがあります。');
/** 大きさを合わせた直後の結果の文に添える、書き出せるかどうか。 */
export const exportAfterScale = (sizing, save = null) => (exportOffered(sizing)
  ? (save?.kind === 'offer' ? '下の「作品に保存」「書き出し」から、作品に保存・STL / GLB の書き出しができます。' : '下の「書き出し」から STL / GLB を書き出せます。') : sizing.sized ? exportBlockedText(sizing.blocking) : '');
// 一覧の入口が使える版（サーバー版）では、再読み込みしても作品一覧の「生成したメッシュ」から開き直せる
export const REOPEN_NOTE = '作品に保存していない形も、作品一覧の「生成したメッシュ」から開き直せます。';
export const RELOAD_NOTE = '再読み込みすると、この形と加工の内容は開けなくなります。';

/** 書き出すファイル名: 「<名前>-mock.<拡張子>」（模擬と分かる名前）。使えない文字・長さは既存の safeFileName が整える。 */
export const exportFileName = (name, ext) => safeFileName(name, ext, '-mock');
/** 作品の版と同じ形を書き出すときのファイル名: 「<名前>-v<番号>-mock.<拡張子>」。名前が長いときは名前のほうを切り、版の番号は残す。 */
export const versionExportFileName = (name, seq, ext) => safeFileName(name, ext, `-v${seq}-mock`);
export const restoreConfirmText = (seq) => `いまの加工は作品に保存されていません。v${seq} の形に戻すと、いまの加工の内容は消えます。`;
export const restoreFailedText = (seq) => `v${seq} の形に戻せませんでした。`;
export const restoreRefusedText = (seq) => `v${seq} の形に戻せませんでした（サーバーが受け付けませんでした）。いまの形と操作の一覧は変わっていません。`;
/** 読み直した状態で、その版がもう「いまの形」になっている・行が無い（PUT の前に分かった。別の画面の変更による 409 は restoreDeclinedText） */
export const restoreChangedText = '状態が変わったため、戻していません。';
export const restoreUnreadText = 'いまの状態を確かめられなかったため、戻していません。';
export const restoreDeclinedText = (seq) => `v${seq} の形には戻していません。`; // 別の画面で変更されていた（409。サーバーは何も書いていない）
export const RESTORE_CONFLICT_NEXT = '最新の一覧と履歴を確かめてから、もう一度操作してください。';
export const restoreNoTokenText = (seq) => `いまの形の版を確かめられないため、v${seq} の形には戻していません。パネルを開き直してください。`;
export const restoreUnsureText = (seq) => `「もう一度確かめる」を押すと、v${seq} の形に戻ったかを確かめます。`;
/** 戻す途中で通信が切れた・サーバーが失敗したあと、読み直して分かった結果の文。読み直せなかったときは restoreUnsureText（確かめてもらう）。cause: 'offline' | 'server'。current: いまの形に当たる版の番号（どの版とも違えば null）。 */
export const restoreOutcomeText = (seq, { cause, same, current }) => {
  const lead = 'サーバーで問題が起きたため、';
  if (same) return cause === 'offline' ? `通信は途切れましたが、v${seq} の形に戻っていました。` : `サーバーで問題が起きましたが、v${seq} の形に戻っていました。`;
  // 通信断・時間切れのあとは、PUT が遅れて書き込まれる可能性があるため「戻せませんでした」と言い切らない（サーバーが応答を返した場合は処理が終わっている）
  if (cause === 'offline') return `通信が途切れました。いまの時点では v${seq} の形に戻っていません（${current === null ? 'いまの形はどの版とも違います' : `いまの形は v${current} です`}）。遅れて反映されることがあります。`;
  return `${lead}v${seq} の形には戻せませんでした。${current === null ? 'いまの形はどの版とも違います。' : `いまの形は v${current} です。`}`;
};

/** サーバーから受け取ったファイルの形（STL: 件数と長さが合う / GLB: magic・版・長さが合う）。違えば false（渡さない）。 */
export function checkModelFile(bytes, ext) {
  if (!(bytes instanceof ArrayBuffer)) return false;
  const view = new DataView(bytes);
  if (ext === 'stl') return bytes.byteLength >= 84 + 50 && 84 + 50 * view.getUint32(80, true) === bytes.byteLength;
  if (ext === 'glb') return bytes.byteLength >= 20 && view.getUint32(0, true) === 0x46546c67 && view.getUint32(4, true) === 2 && view.getUint32(8, true) === bytes.byteLength;
  return false;
}

/**
 * 書き出しの失敗の区分（サーバーの文は出さない）。
 *  blocked: 422 not_exportable（理由は asset の GET の report.blocking から。HTTP 応答には入っていない） / gone: 404
 *  それ以外は決まった文（通信・タスクの区分は failureState と同じ）。いずれも「ファイルは渡していません」。
 */
export function exportFailure(error) {
  const code = error instanceof ApiError ? error.code : 'unknown';
  if (code === 'not_exportable') return { kind: 'blocked' };
  if (code === 'invalid_asset') return { kind: 'failed', text: EXPORT_BAD_ASSET };
  if (code === 'invalid_response' || code === 'invalid_file') return { kind: 'failed', text: `${EXPORT_BAD_FILE}` };
  const next = failureState(error);
  if (code === 'not_found') return { kind: 'gone', text: next.text };
  if (code === 'offline' || code === 'timeout' || Object.hasOwn(TASK_TEXT, code)) return { kind: 'failed', text: `${next.text}${EXPORT_NO_FILE}${next.noRetry || next.retry === false ? '' : 'もう一度試せます。'}` };
  return { kind: 'failed', text: `書き出せませんでした。${EXPORT_NO_FILE}` };
}

// ---------------------------------------------------------------- 次の一覧（土台は、最後に確かめたサーバーの一覧）

const reject = (message) => ({ ok: false, message });
const clone = (operations) => operations.map((op) => structuredClone(op));

/** 大きさを合わせる操作を末尾に足した一覧。平坦化・穴あけの後には足せない（shared/mesh/asset.js の規則と同じ）。 */
export function withScale(operations, { axis, to }) {
  if (!SCALE_AXES.includes(axis)) return reject('大きさを合わせる向きが不正です。');
  if (!isNum(to) || to < SIZE_RANGE.min || to > SIZE_RANGE.max) return reject(`大きさは ${SIZE_RANGE.min}〜${SIZE_RANGE.max} mm で指定します。`);
  if (operations.length >= OPERATIONS_MAX) return reject(`操作は ${OPERATIONS_MAX} 件までです。`);
  if (operations.some((op) => MM_OPS.includes(op.op))) return reject('平坦化・穴あけのあとで大きさを変えることはできません。');
  return { ok: true, operations: [...clone(operations), { op: 'scale', axis, to: Math.round(to * 10) / 10 }] };
}

export const ORIENT_AFTER_FLATTEN = '底面を平らにしたあとで向きを変えることはできません（平らにした面が底でなくなるため）。';
export const FLATTEN_MOVED_TEXT = '平らにした面が底にありません（平坦化のあとで向きが変わっています）。';

/** 向きの操作を末尾に足した一覧。平坦化のあとには足せない（画面側の規則。shared の規則より厳しい）。 */
export function withOrient(operations, up) {
  if (!UPS.includes(up)) return reject('上にする向きが不正です。');
  if (operations.length >= OPERATIONS_MAX) return reject(`操作は ${OPERATIONS_MAX} 件までです。`);
  // 画面だけ、サーバーより厳しい: 平坦化のあとで向きを変えると、平らにした面が底でなくなる（サーバーは許す）
  if (operations.some((op) => op.op === 'flatten')) return reject(ORIENT_AFTER_FLATTEN);
  return { ok: true, operations: [...clone(operations), { op: 'orient', up }] };
}

const countOf = (operations, name) => operations.filter((op) => op.op === name).length;
const roundMm = (n) => Math.round(n * 10) / 10 + 0; // + 0 で -0 を 0 にする

/** 修復の手順（clean / debris / orient / holes から 1 つ以上）を末尾に足した一覧。大きさの後には足せない。修復は 1 件まで（手順は 1 件の中でまとめて選ぶ）。 */
export function withRepair(operations, steps) {
  if (!Array.isArray(steps) || !steps.length || new Set(steps).size !== steps.length || !steps.every((step) => REPAIR_STEPS.includes(step))) return reject('修復の手順を 1 つ以上選んでください。');
  if (operations.length >= OPERATIONS_MAX) return reject(`操作は ${OPERATIONS_MAX} 件までです。`);
  if (countOf(operations, 'repair') >= HEAVY_MAX.repair) return reject('修復は 1 件までです（手順は 1 件の中でまとめて選べます）。');
  if (operations.some((op) => op.op === 'scale')) return reject('修復は、大きさを合わせる前にだけ足せます（修復で外寸が変わると、指定した大きさが守られないため）。');
  return { ok: true, operations: [...clone(operations), { op: 'repair', steps: REPAIR_STEPS.filter((step) => steps.includes(step)), holeEdges: HOLE_EDGES_DEFAULT }] };
}

/** 底面の平坦化（depth mm を切り落とす）を末尾に足した一覧。大きさ（mm）が決まった後だけ。1 件まで。 */
export function withFlatten(operations, depth) {
  if (!isNum(depth) || depth < FLATTEN_RANGE.min || depth > FLATTEN_RANGE.max) return reject(`深さは ${FLATTEN_RANGE.min}〜${FLATTEN_RANGE.max} mm で指定します。`);
  if (operations.length >= OPERATIONS_MAX) return reject(`操作は ${OPERATIONS_MAX} 件までです。`);
  if (countOf(operations, 'flatten') >= HEAVY_MAX.flatten) return reject('底面の平坦化は 1 件までです。');
  if (!operations.some((op) => op.op === 'scale')) return reject('平坦化は mm で指定するため、先に「大きさを合わせる」で大きさを決めてください。');
  return { ok: true, operations: [...clone(operations), { op: 'flatten', depth: roundMm(depth) }] };
}

/** 穴あけ（axis 向きに貫通する丸穴。at は外寸の中心からのずれ mm）を末尾に足した一覧。大きさ（mm）が決まった後だけ。8 件まで。 */
export function withDrill(operations, { axis, at, diameter }) {
  if (!AXES.includes(axis)) return reject('穴をあける向きが不正です。');
  if (!Array.isArray(at) || at.length !== 2 || !at.every((n) => isNum(n) && n >= DRILL_OFFSET.min && n <= DRILL_OFFSET.max)) return reject(`位置のずれは ${DRILL_OFFSET.min}〜${DRILL_OFFSET.max} mm で指定します。`);
  if (!isNum(diameter) || diameter < DRILL_DIAMETER.min || diameter > DRILL_DIAMETER.max) return reject(`直径は ${DRILL_DIAMETER.min}〜${DRILL_DIAMETER.max} mm で指定します。`);
  if (operations.length >= OPERATIONS_MAX) return reject(`操作は ${OPERATIONS_MAX} 件までです。`);
  if (countOf(operations, 'drill') >= HEAVY_MAX.drill) return reject(`穴あけは ${HEAVY_MAX.drill} 件までです。`);
  if (!operations.some((op) => op.op === 'scale')) return reject('穴あけは mm で指定するため、先に「大きさを合わせる」で大きさを決めてください。');
  return { ok: true, operations: [...clone(operations), { op: 'drill', axis, at: at.map(roundMm), diameter: roundMm(diameter) }] };
}

export const ADD_KINDS = Object.freeze(['scale', 'orient', 'repair', 'flatten', 'drill']);
export const KIND_LABEL = Object.freeze({ scale: '大きさを合わせる', orient: '向きを変える', repair: '修復', flatten: '底面を平らにする', drill: '穴をあける' });
const PROBES = {
  scale: (ops) => withScale(ops, { axis: 'longest', to: 100 }),
  orient: (ops) => withOrient(ops, '+x'),
  repair: (ops) => withRepair(ops, ['clean']),
  flatten: (ops) => withFlatten(ops, 1),
  drill: (ops) => withDrill(ops, { axis: 'z', at: [0, 0], diameter: 5 }),
};

/** いまの一覧に、この種類の操作を足せない理由（足せるなら null）。入力の値ではなく、件数と順序の規則だけ。 */
export function addBlockedReason(operations, kind) {
  const probe = PROBES[kind]?.(operations);
  if (!probe || probe.ok) return null;
  // 取り消せば足せるときだけ、その案内を添える（実際にできる手順だけを言う）
  for (let drop = 1; drop <= operations.length; drop++) {
    if (PROBES[kind](operations.slice(0, operations.length - drop)).ok) return `${probe.message}${drop === 1 ? '最後の操作を取り消すと足せます。' : '後ろの操作から順に取り消すと足せます。'}`;
  }
  return probe.message;
}

/** 最後の操作を外した一覧（一覧の先頭部分）。途中の操作だけを外すことはしない。 */
export function withoutLast(operations) {
  return operations.length ? { ok: true, operations: clone(operations.slice(0, -1)) } : reject('取り消す操作がありません。');
}

/** 空の一覧（元の形に戻す）。 */
export function cleared(operations = []) {
  return operations.length ? { ok: true, operations: [] } : reject('元の形のままです。');
}

/** 大きさの入力欄の値を読む。数値でない・範囲外・小数点以下 2 桁以上は、要求を送らずに理由を返す。 */
export function readSizeEntry(text) {
  const range = `${SIZE_RANGE.min}〜${SIZE_RANGE.max} mm`;
  const raw = String(text ?? '');
  // 「5,000」を 5 mm と読む事故を防ぐ。小数点はピリオドだけ
  if (/[,，、]/.test(raw)) return { ok: false, message: '小数点は . で入力してください（「,」は使えません）。' };
  const cleaned = raw.replace(/[０-９．]/g, (c) => (c === '．' ? '.' : String.fromCharCode(c.charCodeAt(0) - 0xfee0))).trim().replace(/\s*(mm|ｍｍ)$/i, '');
  if (cleaned === '' || !/^\d{1,5}(\.\d{1,9})?$/.test(cleaned)) return { ok: false, message: `大きさは ${range} の数値で入力します。` };
  const value = Number(cleaned);
  if (value < SIZE_RANGE.min || value > SIZE_RANGE.max) return { ok: false, message: `大きさは ${range} で指定します（${cleaned} mm は範囲外です）。` };
  const rounded = Math.round(value * 10) / 10;
  if (Math.abs(rounded - value) > 1e-9) return { ok: false, message: '大きさは 0.1 mm 刻みで指定します。' };
  return { ok: true, value: rounded };
}

/**
 * mm の入力欄の値を読む（深さ・直径・位置のずれ）。数値でない・範囲外・0.1 mm 刻みでない・カンマは、要求を送らずに理由を返す。
 * @param {string} name 理由の文に出す名前（「深さ」など）
 */
export function readMmEntry(text, { name, min, max }) {
  const range = `${min}〜${max} mm`;
  const raw = String(text ?? '');
  if (/[,，、]/.test(raw)) return { ok: false, message: '小数点は . で入力してください（「,」は使えません）。' };
  const cleaned = raw.replace(/[０-９．－]/g, (c) => (c === '．' ? '.' : c === '－' ? '-' : String.fromCharCode(c.charCodeAt(0) - 0xfee0))).trim().replace(/\s*(mm|ｍｍ)$/i, '');
  if (!(min < 0 ? /^-?\d{1,5}(\.\d{1,9})?$/ : /^\d{1,5}(\.\d{1,9})?$/).test(cleaned)) return { ok: false, message: `${name}は ${range} の数値で入力します。` };
  const value = Number(cleaned);
  if (value < min || value > max) return { ok: false, message: `${name}は ${range} で指定します（${cleaned} mm は範囲外です）。` };
  const rounded = roundMm(value);
  if (Math.abs(rounded - value) > 1e-9) return { ok: false, message: `${name}は 0.1 mm 刻みで指定します。` };
  return { ok: true, value: rounded };
}

// ---------------------------------------------------------------- 状態の文

export const CONFLICT_TEXT = '別の画面で変更されています。最新の内容を表示しました。';
export const KEEP_TEXT = '再読み込みすると、この形と加工の内容は開けなくなります。';
export const UNDO_NOTE = '取り消すと、サーバーに残した操作の一覧も書き換わります。元のメッシュは変わりません。';
export const GUARANTEE_TEXT = '検査は印刷できることを保証しません。';
export const REJECTED_TEXT = 'この操作は適用できませんでした。一覧は変わっていません。';
export const NOOP_ORIENT_TEXT = '+z は、いまの向きのままです。変わらない操作は足しません。別の向きを選んでください。';
export const EMPTY_TEXT = '操作はありません（元の形のままです）。';
export const flattenConfirmText = (height, depth) => `高さ ${trim(height, 1)} mm のうち ${trim(depth, 1)} mm を切り落とします。`;
export const resetConfirmText = (count) => `${count} 件の操作を消して元の形に戻します。この操作は取り消せません。`;

export const TASK_TEXT = Object.freeze({
  task_busy: 'いま混み合っています。少し待ってからもう一度試してください。',
  task_timeout: '時間内に終わりませんでした。少し待ってからもう一度試すか、操作を減らしてください。',
  task_out_of_memory: 'この形は大きすぎて処理できませんでした。操作を減らすか、取り消してください。', // 再試行は勧めない（同じ操作は同じ結果になる）
  task_unlimited: 'このサーバーでは加工を実行できません。',
});

/**
 * 区分ごとの、サーバー（shared/mesh/solid.js）の文に含まれる決まった言い回し。test/mesh-ops-view.test.js が、実際の文・ソースの文と照らして、文が変われば落ちるようにしている。
 * 「形が残らない」は「当たらない」と別の区分（穴が形より大きい・全部切り落とす、は位置の問題ではない）。
 */
export const REJECTION_PHRASES = Object.freeze({
  not_closed: ['閉じた立体にしか使えません'],
  vanished: ['形が残りませんでした'],
  no_effect: ['当たっていません', '体積がほぼ 0'],
  too_deep: ['大きすぎます'],
  not_solid: ['立体として成立しない', 'の結果を確かめると'],
});

/**
 * 400（invalid_request）の理由の区分。サーバーの文は出さず、決まった文にする。
 * サーバーは区分のコードを返さない（code は invalid_request だけ）ので、shared/mesh/solid.js・asset.js が投げる文の決まった言い回しから分ける
 * （test/mesh-ops-view.test.js が、実際のサーバーの文で食い違いを確かめる）。見分けられない文は区分なし（一般の文）。
 */
export function rejectionKind(message) {
  const text = typeof message === 'string' ? message : '';
  for (const [kind, phrases] of Object.entries(REJECTION_PHRASES)) if (phrases.some((phrase) => text.includes(phrase))) return kind;
  return null;
}

const REJECT_TEXT = Object.freeze({
  not_closed: { all: 'この形は閉じていないため、平坦化・穴あけはできません。操作を取り消してから、先に修復を足してください。' },
  vanished: { drill: '穴が形より大きく、形が残りません。直径を小さくしてください。', flatten: '形が残りません。深さを小さくしてください。', all: 'この操作では形が残りません。値を見直してください。' },
  no_effect: { drill: 'この位置には穴が当たりません（形から外れているか、かすめるだけです）。位置か直径を見直してください。', flatten: '平坦化で削れる部分がありません。深さを見直してください。', all: 'この操作では形が変わりません。値を見直してください。' },
  too_deep: { all: '切り落とす深さが、形の高さに対して大きすぎます。深さを小さくしてください。' },
  not_solid: { all: 'この操作の結果が立体として成り立たないため、適用しませんでした。位置や大きさを少し変えてください。' },
});
const UNCHANGED = '一覧は変わっていません。';

/**
 * 通信・要求の失敗を、パネルの状態に分ける。サーバーの文は出さない（決まった文だけ）。
 *  400（invalid_request）→ rejected（一覧は前のまま。adding: 足そうとした操作の種類。区分は rejectionKind） / 通信断・時間切れ → checking（GET し直して確かめる）
 *  タスクの失敗（503 task_busy・504 task_timeout・500 task_out_of_memory）→ checking（適用されたか分からないので GET して確かめる。task: true）
 *  503 task_unlimited → rejected（このサーバーでは実行できない。やり直しは出さない）
 *  409 conflict（baseToken が古い。何も書かれていない）→ conflict（読み直して最新を表示する）
 *  404・それ以外（500 asset_broken など）→ unavailable
 */
export function failureState(error, adding = null) {
  const code = error instanceof ApiError ? error.code : 'unknown';
  if (code === 'invalid_request') {
    const kind = rejectionKind(error.message);
    const text = kind ? (REJECT_TEXT[kind][adding] ?? REJECT_TEXT[kind].all) : null;
    return { state: 'rejected', text: text ? `${text}${UNCHANGED}` : REJECTED_TEXT, ...(kind ? { kind } : {}) };
  }
  if (code === 'conflict') return { state: 'conflict', text: '別の画面で変更されていました。' };
  if (code === 'task_unlimited') return { state: 'rejected', text: TASK_TEXT.task_unlimited, retry: false, task: true };
  if (Object.hasOwn(TASK_TEXT, code)) return { state: 'checking', text: TASK_TEXT[code], task: true, ...(code === 'task_out_of_memory' ? { noRetry: true } : {}) };
  if (code === 'offline' || code === 'timeout') return { state: 'checking', text: code === 'timeout' ? 'サーバーの応答が時間内に届きませんでした。' : 'サーバーに接続できませんでした。' };
  if (code === 'not_found') return { state: 'unavailable', text: 'この形はサーバーに見つかりません。', retry: false };
  if (code === 'invalid_preview' || code === 'preview_too_large') return { state: 'stale', text: `${STALE_TEXT}。` };
  if (code === 'invalid_response') return { state: 'unavailable', text: 'サーバーの応答の形が想定と違うため、表示しません。', retry: true };
  if (code === 'asset_broken') return { state: 'unavailable', text: '保存されている形のデータが不正なため、開けません。', retry: true };
  return { state: 'unavailable', text: 'この形を開けませんでした。', retry: true };
}

// ---------------------------------------------------------------- パネル

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : value);
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== ''));
  return node;
}

const PREVIEW_FAILED = '形の表示を更新できませんでした。';
// declined: 別の画面で変更されていて（409。サーバーは何も書いていない）、押した加工が入っていないときの 1 文目の後半。固定の文（サーバーの文は出さない）
export const DONE = Object.freeze({
  scale: { label: '大きさ', done: '大きさを反映しました。', declined: '大きさは合わせていません。' },
  orient: { label: '向き', done: '向きを反映しました。', declined: '向きは足していません。' },
  undo: { label: '取り消し', done: '取り消しを反映しました。', declined: '取り消していません。', undo: true },
  reset: { label: '元の形に戻す操作', done: '元の形に戻しました。', declined: '元の形には戻していません。', held: '元の形に戻していません', undo: true },
  repair: { label: '修復', done: '修復を反映しました。', declined: '修復は足していません。' },
  flatten: { label: '底面の平坦化', done: '底面を平らにしました。', declined: '底面は平らにしていません。', held: '底を切り落としていません' },
  drill: { label: '穴あけ', done: '穴をあけました。', declined: '穴はあけていません。' },
});
const CONFLICT_HEAD = '別の画面で変更されていたため、';
// 確認ダイアログを出している間に、画面の内容（資産・確定した一覧・版）が替わったとき（何も送っていない）。固定の文
export const heldText = (held) => `確認の間に画面の内容が変わったため、${held}。最新の一覧を確かめてから、もう一度操作してください。`;
const STALE_NEXT = '「もう一度確かめる」で最新の形を表示してください。';
const CONFLICT_NEXT = '最新の一覧を確かめてから、もう一度操作してください。';

/**
 * @param {object} deps
 * @param {{genAsset: Function, genSetOperations: Function, genPreview: Function}} deps.api
 * @param {() => object | null} deps.getShown 結果として表示中のもの（gen.js の shown。preview・job を持つ）。更新するときは preview・sizing・updatedAt・previewStale を書き換える
 * @param {(shown: object) => void} deps.onShown shown が更新されたとき（ステージ・寸法・ドックの状態の行を描き直す）
 * @param {(text: string) => void} [deps.notify] 画面の通知（トースト）
 * @param {(text: string, okLabel: string) => Promise<boolean>} [deps.confirm] 確認ダイアログ（既存の confirmDialog）。無ければ確認なしで進める
 * @param {(filename: string, data: ArrayBuffer, type: string) => Promise<string>} [deps.deliver] ファイルを渡す（既存の deliverFile。共有シート／ダウンロード）
 * @param {() => void} [deps.onOpen]
 * @param {() => void} [deps.onClose]
 */
/** 作品の読み直しに失敗したときに、成立の文へ添える文（通常の保存・確かめる・再送で同じ文） */
const HISTORY_UNREAD_TEXT = '作品の履歴を読み込めませんでした。';

export function createMeshOps({ api, getShown, onShown, notify = () => {}, confirm = async () => true, deliver = deliverFile, onOpen = () => {}, onClose = () => {}, reopenable = () => false, workNote = () => null, history = () => null, works = null }) {
  const root = $('mesh-ops');
  const requests = latestOnly(); // 古い応答（閉じた後・別の要求の後に届いたもの）を捨てる
  const sent = new WeakMap(); // shown → 最後に送った一覧（JSON）。照合で自分の変更を「別の画面での変更」と取り違えないため
  let abort = null;
  let state = 'loading'; // loading | ready | applying | rejected | checking | unavailable
  let confirmed = null; // 最後に確かめたサーバーの一覧（次の一覧の土台）
  let note = null; // { text, kind: 'info' | 'warn' | 'error' }
  let failure = null; // checking / unavailable の理由 { text, retry }
  let pending = false; // 通信中（「もう一度確かめる」を出さない）
  let declinedNote = null; // 409 のあと、読み直し・形の取得が終わらなかった: { head, text, tag }（tag: 戻す操作なら { scope: 'restore', seq }。結果の文を履歴の欄の中に出す）。「もう一度確かめる」で確かめたあとも、押した加工が入っていないことを言う
  let scrollTarget = null; // 取り消し・元に戻すが断られたとき 'undo'（一覧と取り消しの欄が見える位置に合わせる）
  let expectedAfter = null; // 通信が切れた PUT の、送った一覧（確かめ直すときに、適用されたかを比べる）
  let opUnsure = null; // 反映を確認できなかった加工 { captured, json（送った一覧）, base（読み直した時点の一覧）, label }。次の読み直しで、送った一覧・元の一覧と比べて結果を言う（次の加工を送れば捨てる）
  let open = false;
  let opener = null;
  let exporting = null; // 書き出し中の要求の番号（二重に押せない・適用と同時にできない）
  let reading = false; // 戻す前に状態を読んでいる間（確認を出している間は含まない）
  let restoreSeq = null; // 戻している最中の版の番号（押した行に「戻しています…」を出す）
  let restoring = false; // 「この版に戻す」の確認を出している間・戻す前に状態を読んでいる間（二重に押せない）
  let reveal = false; // 戻した結果を履歴の欄の中で見える位置に出す（次に結果を描くとき 1 回だけ）
  let historyFocus = null; // 履歴の行でフォーカスしていた版の番号（描き直しで失われたら同じ版へ戻す）
  let saving = null; // 作品に保存中の要求の番号（二重に押せない・適用・書き出しと同時にできない）
  let differsMark = null; // 409 で「最新の版は同じ加工だが中身が違う」と分かった作品・版・token（その間は「保存済み」「同じ形」と言わない）
  // 保存できたか分からない要求の印（保存の途中で閉じた・応答のあと確かめられなかった）。資産 ID ごとに、要求（{ token, workId, baseSeq? }）の一覧を持つ。
  // 表示中の結果の参照には結び付けない（作品一覧から同じ資産を開き直すと、結果は新しい参照になる）。同じページの間だけ保持する（再読み込みでは消える）。
  // 印を外すのは、その資産の作品を読み直して、その要求の成立が確かめられた（saved。再保存は読み直しでは成立にしない）か、成立しないと分かった（other / 再保存は foreign）か、確かめる手段がなくなった（再保存の lost。事実を 1 回だけ言う）ときだけ。ほかの資産・ほかの要求の印には触れない。
  // 再保存の要求の印は restate（{ workId, seq, versionId, token, content, prev, key }）を持つ。再保存は同じ token の版を積むので、token・seq の照合（saveOutcome）では外さず、restateMarkOutcome だけで外す。
  //   content: この再保存で積むはずの確認結果・プリンターの要約（offer.current）/ prev: v(seq) の要約（offer.saved）/ key: 失われた要求と同じ要求を再現する照合キー（「この再保存の版か確かめる」で、同じ要求を 1 回だけ送る）。
  //   content / prev は成立の判定には使わない（要約の一致は完全な要求の同一性の証明ではない）。読み直しで同じ token の v(N+1) があっても成立にせず（unverified）、利用者が「確かめる」を押したとき、同じ要求の冪等の応答（200 created:false）か 409 で決める（自動では送らない）。印はページの再読み込みで失われる。
  const unsure = new Map(); // assetId -> [{ why: 'closed'（途中で閉じた）| 'unsure'（確かめられなかった）, send, restate: null | { workId, seq, versionId, token, content, prev, key } }]
  const foreignKnown = new Map(); // assetId -> { workId, seq, versionId, token }: 「確かめる」で、作品の最新の版がこの再保存の版かは確かめられなかった事実（パネルを閉じても、ページ内だけ覚える。unsure と同じ作法）。作品の最新がその版でなくなったら捨てる
  const lostPending = new Map(); // assetId -> [{ workId, seq: 再保存の版の番号（N+1） }]: 確かめる手段がなくなって印を外した事実で、まだ利用者に見える文として言っていないもの。最新の版番号は持たない（言う時点の値は、見出し・保存の文が言う）。見える文に出したときだけ捨てる（ページ内だけ・資産ごと）
  const verifyFailed = new Set(); // 「確かめる」が確かめられなかった印のキー（2 回目以降の文を変える）
  let verifyReveal = false; // 描いたあとに、注意の欄とボタンを見える範囲へ送る（通信断の直後・開き直し。次に描くとき 1 回だけ）
  let justCut = null; // 通信断の直後の 1 回だけ、欄の先頭に「通信が途切れました。」を足す（その再保存の印のキー）。次の操作・開き直し・閉じるで捨てる
  const resendUnknown = new Set(); // assetId: 再送の送信中に閉じた（届いたか分からない）。押す前に読んだ作品を根拠にしない。その資産の作品を読み直せたら外す
  let verifyingResend = false; // 「確かめる」の要求が再送（作品が v(N) のまま）か。送信中に閉じたとき、押す前に読んだ作品を根拠にしないため
  const sameLost = new Set(); // assetId: 「同じか確かめる」の送信中に閉じた（結果は分からない）。開き直すまで、設計に戻る通知で結果が分からないことを言う
  let sameId = null; // foreign のあとの「いまの確認結果と同じか確かめる」の要求の番号（saving と同じ番号のとき確認中。二重に押せない）
  let verifyingId = null; // 「この再保存の版か確かめる」の要求の番号（saving と同じ番号のとき確認中。二重に押せない）
  let savingSend = null; // 保存中の要求 { assetId, send, restate }（保存の途中で閉じたとき、unsure に移す）
  let resolve = null; // 保存先の解決: null | 'resolving' | 'failed'（失敗したら保存を出さない。workId: null に倒さない）
  let restate = null; // 明示の再保存の案内: { offer, captured, assetId, token, verified, sending, requireRecheck, notice, armedAt }。409 のあと、照合が通ったときだけ置く。パネルを閉じる・資産・作品・版・token が変わったら捨てる
  const workRequests = latestOnly(); // 保存先の解決の応答（古いものを捨てる）。ほかの要求（abort）とは独立
  let workAbort = null;
  let delivering = false; // ファイルを渡している最中（共有シートなど）。このあとで閉じても「渡していません」とは言えない

  const verifying = () => saving !== null && saving === verifyingId;
  const checkingSame = () => saving !== null && saving === sameId;
  const shownOf = () => getShown();
  const assetIdOf = (shown) => shown?.preview?.id ?? null;
  // この資産の保存先（作品）を確かめられていない印（資産 ID に結び付ける。unsure と同じ作法）。ページ内だけ。パネルの resolve は閉じる・開くで null に戻るので、読めていないことはこちらで覚える
  const unread = new Set(); // assetId
  const known = new Set(); // このページの中で、作品があると分かった資産 ID（読めない・未確定のとき「保存されていません」と言い切らないため）。「作品なし」と読めたら外す
  const noteWork = (assetId, work) => { if (work?.id != null) known.add(assetId); else if (work) known.delete(assetId); };
  const baselineOf = (shown) => shown.updatedAt ?? shown.job?.updatedAt ?? null;
  const sameSend = (a, b) => a.token === b.token && a.workId === b.workId && (a.baseSeq ?? null) === (b.baseSeq ?? null);
  const sameMark = (a, b) => a.workId === b.workId && a.seq === b.seq && a.versionId === b.versionId && a.token === b.token;
  /** 印の要素が、この要求（通常の保存 / 再保存）のものか。通常の要求と再保存の要求は、token が同じでも別のものとして扱う。 */
  const sameEntry = (e, send, restateMark) => (restateMark ? Boolean(e.restate) && sameMark(e.restate, restateMark) : !e.restate && sameSend(e.send, send));
  /** 未確定の印を立てる（同じ要求の印は、理由だけ新しくする。古い要求の印は成否が確かめられるまで残す）。restateMark: 再保存の要求のとき。 */
  function markUnsure(assetId, send, why, restateMark = null) {
    const rest = (unsure.get(assetId) ?? []).filter((e) => !sameEntry(e, send, restateMark));
    unsure.set(assetId, [...rest, { why, send: { ...send }, restate: restateMark ? { ...restateMark } : null }]);
  }
  function dropUnsure(assetId, test) {
    const rest = (unsure.get(assetId) ?? []).filter((e) => !test(e));
    if (rest.length) unsure.set(assetId, rest); else unsure.delete(assetId);
  }
  /** 読み直した作品（この資産の作品）で成立が確かめられた（saved）・成立しないと分かった（other / 再保存は foreign）要求の印だけを外す。再保存は読み直しでは成立にしない。読み直せただけでは外さない。 */
  function settleUnsure(assetId, work, { told = null } = {}) {
    dropUnsure(assetId, (e) => {
      if (!e.restate) return ['saved', 'other'].includes(works.outcome(e.send, work).kind);
      const outcome = works.restateMarkOutcome(e.restate, work);
      // lost: 作品の最新が v(N+2) 以降になり、確かめる・再送の手段がもう無い。印を外し、事実（読み直した最新の seq）を 1 回だけ言う（成立とは言わない）。told: 呼び出し側の文がすでにそれを言っている
      if (outcome === 'lost' && !(told && sameMark(e.restate, told))) {
        const l = (lostPending.get(assetId) ?? []).filter((x) => !(x.workId === e.restate.workId && x.seq === e.restate.seq + 1));
        lostPending.set(assetId, [...l, { workId: e.restate.workId, seq: e.restate.seq + 1 }]);
      }
      return outcome !== 'unknown';
    });
  }
  /** 「確かめられなくなった」事実の文を 1 回だけ取り出す（無ければ ''）。パネルの文、または設計に戻るときの通知が使う。 */
  function takeLost(assetId) {
    const l = lostPending.get(assetId) ?? [];
    lostPending.delete(assetId);
    return l.map((x) => works.RESTATE_TEXT.lost(x.seq)).join('');
  }
  const shownTokenOf = (shown) => shown.token ?? shown.job?.token ?? null; // 表示済みの版の識別子（無ければ null。その場合は updatedAt だけで比べる）
  const busy = () => state === 'applying' || state === 'loading' || state === 'checking' || exporting !== null || restoring || saving !== null;

  function begin() {
    justCut = null;
    const id = requests.begin();
    abort?.abort();
    abort = new AbortController();
    return id;
  }

  const setBusy = (node, on) => { if (on) node.setAttribute('aria-disabled', 'true'); else node.removeAttribute('aria-disabled'); };

  function render() {
    // 「下の案内」を指す文は、案内が消えたら（やめる・形が変わる・欄が隠れる・照合が外れる）、案内を指さない文に置き換える
    if (note?.droppedSeq && state !== 'loading' && !(restate !== null && restateComputed().show)) {
      restate = null;
      note = { text: `${works.RESTATE_TEXT.dropped(note.droppedSeq)}${confirmed && exportOffered(sizingOf(confirmed)) ? works.RESTATE_TEXT.noOffer : ''}`, kind: 'info', scope: 'save' };
    }
    // 案内は、見える状態で形（token）が変わっていたら捨てる（注: これは冗長な守り。restateComputed の照合など、ほかの守りでも外れる。ここだけに頼らない）（元の token に戻っても、「確かめた」状態で再び出さない）
    if (restate !== null && state !== 'loading' && confirmed && confirmed.version.token !== restate.token) restate = null;
    root.dataset.state = state;
    if (state === 'loading' || state === 'applying' || state === 'checking' || exporting !== null || saving !== null || reading) root.setAttribute('aria-busy', 'true'); else root.removeAttribute('aria-busy');
    const view = confirmed;
    const sizing = view ? sizingOf(view) : null;
    const hadFocus = root.contains(document.activeElement);
    // 状態の行（読み上げない）と、結果の文（読み上げる: #ops-result だけが live 領域）
    const line = [];
    const result = [];
    if (state === 'loading') line.push(el('span', {}, '読み込んでいます…'));
    else if (state === 'applying') line.push(el('span', {}, '適用しています…'));
    else if (exporting !== null) line.push(el('span', {}, '書き出しています…'));
    else if (saving !== null) { line.push(el('span', {}, verifying() && !verifyingResend ? works.RESTATE_TEXT.verifying : checkingSame() ? works.RESTATE_TEXT.sameChecking : '保存しています…')); if (restate?.sending) result.push(el('span', {}, works.RESTATE_TEXT.sending)); } // 再保存の送信中は、読み上げ（#ops-result）にも言う
    else if (state === 'checking') result.push(el('span', { class: 'badge' }, '通信'), el('span', {}, `${failure?.text ?? ''}${pending ? '実際の状態を確かめています…' : failure?.declined ? 'いまの一覧は確かめられませんでした。' : `実際の状態を確かめられませんでした。${expectedAfter?.restore ? restoreUnsureText(expectedAfter.restore.seq) : ''}`}`.trim()));
    else if (state === 'unavailable') result.push(el('span', { class: 'badge solid' }, '開けません'), el('span', {}, failure?.text ?? ''));
    else if (view) line.push(el('b', { id: 'ops-size' }, sizeText(sizing)));
    if (state === 'rejected') result.push(el('span', { class: 'badge solid' }, '適用できません'), el('span', {}, note?.text ?? ''));
    else if (note && state === 'ready') result.push(...(note.kind === 'warn' ? [el('span', { class: 'badge' }, '注意')] : note.kind === 'error' ? [el('span', { class: 'badge solid' }, '失敗')] : []), el('span', {}, note.text));
    $('ops-line').replaceChildren(...line);
    $('ops-result').replaceChildren(...result);
    $('ops-result').hidden = result.length === 0;
    // 足す欄が一覧の後ろにあるとき（大きさ指定済み）は、結果・理由の文を足す欄の上にも複写する（読み上げは上の 1 か所だけ）。連続して足す・断られた直しが、理由と同時に見える
    const near = Boolean(view?.sized) && state !== 'unavailable' && state !== 'loading';
    // 書き出しの結果は、書き出しの欄の中に複写する（renderExport）。足す欄の上には出さない
    const nearResult = note?.scope === 'export' || note?.scope === 'restore' || note?.scope === 'save' ? [] : result;
    const nearNodes = nearResult.map((node) => node.cloneNode(true));
    if (note?.near && state === 'ready' && nearNodes.length) nearNodes.at(-1).textContent = note.near; // 理由・次の操作は上の結果の文に。ボタンのそばには 1 文目だけ
    $('ops-result-near').replaceChildren(...(near ? nearNodes : []));
    $('ops-result-near').hidden = !(near && nearResult.length);
    // 作品から開いたとき: どの作品の何版か（資産のいまの版が作品の最新の版と違えば、番号を出さずに変更があることを言う）
    const wn = workNote(shownOf());
    $('ops-work').hidden = wn === null;
    $('ops-work').replaceChildren(...(wn === null ? [] : [el('b', {}, wn.title), ...(wn.warning ? [el('span', { class: 'warn' }, el('span', { class: 'badge' }, '注意'), wn.warning)] : [])]));
    const showSave = Boolean(view) && ['ready', 'applying', 'rejected'].includes(state);
    $('ops-save').hidden = !showSave;
    $('ops-save').textContent = showSave ? blockedText(sizing, { stale: shownOf()?.previewStale === true, save: standing(view) }) : '';
    const keepForm = !$('ops-result-near').hidden;
    if (!near && (result.length || state === 'applying' || state === 'checking' || state === 'unavailable')) $('mesh-ops').querySelector('.ops-body').scrollTop = 0; // 結果・理由は、押した操作の位置から見えなくならないよう、上（状態の行）に戻す
    $('ops-retry').hidden = pending || !(((state === 'checking' || state === 'unavailable') && failure?.retry) || (state === 'ready' && (shownOf()?.previewStale === true || note?.opUnsure === true)));
    setBusy($('close-ops'), state === 'applying'); // 本文を出さない状態（開けません）でも必ず戻す。残すと、タップでは閉じられなくなる
    const showBody = Boolean(view) && state !== 'unavailable' && state !== 'loading';
    for (const id of ['ops-list-box', 'ops-undo-box', 'ops-add-box', 'ops-issues-box', 'ops-unverified-box']) $(id).hidden = !showBody;
    renderSave(showBody ? view : null);
    $('ops-export-box').hidden = !(showBody && view.sized); // 大きさ（mm）が決まるまでは出さない（理由は状態の行と「問題・注意」に出る）
    if (showBody) renderBody(view);
    renderHistory(showBody ? view : null, result);
    if (showBody && view.sized) renderExport(view);
    // 書き出しの欄を出している間は、欄の中に「保証しない」旨と「保存されない」旨があるので、末尾は再読み込みの注意だけ（重複させない）
    $('ops-foot').textContent = reopenable()
      ? (showBody && view.sized ? REOPEN_NOTE : `${GUARANTEE_TEXT}${REOPEN_NOTE}`)
      : (showBody && view.sized ? RELOAD_NOTE : `${GUARANTEE_TEXT}${KEEP_TEXT}`);
    const retryShown = !$('ops-retry').hidden;
    // 先頭へ戻す: 「もう一度確かめる」が見えていて、読み直しが終わっていない（state が checking。409 のあとに限らず、通信断で確かめ直しも失敗した場合も含む）か、409 のあと形の取得が終わらなかった（declinedNote）とき。「もう一度確かめる」は先頭にあるので、断りの文（先頭の #ops-result）と一緒に見えるよう先頭へ合わせる
    // 戻す操作の結果は履歴の欄の中に出す（足す欄の上には出さない = keepForm は偽）が、「もう一度確かめる」が見えていなければ同じく先頭へ合わせる
    const toTop = (keepForm || note?.scope === 'restore') && retryShown && (state === 'checking' || declinedNote);
    if (toTop) $('mesh-ops').querySelector('.ops-body').scrollTop = 0;
    else if (keepForm && scrollTarget === 'undo' && !$('ops-undo-box').hidden && !$('ops-list').hidden) $('ops-list').lastElementChild.scrollIntoView({ block: 'start' }); // 取り消し・元に戻すが断られた: 変わった一覧の最後の行を本文の上端に合わせる（行・押したボタン・文が同時に見える）
    else if (keepForm) {
      $(scrollTarget === 'undo' && !$('ops-undo-box').hidden ? 'ops-undo-box' : 'ops-add-box').scrollIntoView({ block: 'nearest' }); // 足す欄が見える位置を保つ（先頭へ戻さない）。結果の文は足す欄の上にある。一覧の更新のあとで測る
      // 入力欄が縦に長い加工（穴あけ）では、足す欄に合わせると文が本文の外に出る。文が全部入っていなければ、文の上端を本文の上端に合わせる（入りきらなくても文を優先）
      const bodyBox = $('mesh-ops').querySelector('.ops-body').getBoundingClientRect();
      const nearBox = $('ops-result-near').getBoundingClientRect();
      if (nearBox.top < bodyBox.top - 1 || nearBox.bottom > bodyBox.bottom + 1) $('ops-result-near').scrollIntoView({ block: 'start' });
    }
    // 先頭へ戻したのに、フォーカスが本文の外の押したボタンに残るときは、「もう一度確かめる」へ移す（押せるときだけ。読み上げは増えない）
    if (toTop && hadFocus && document.activeElement !== $('ops-retry') && !$('ops-retry').hasAttribute('aria-disabled')) $('ops-retry').focus({ preventScroll: true });
    // 結果不明（もう一度確かめるが見えている）で、押したボタンが本文の見える範囲の外にあるときは、「もう一度確かめる」へ移す（読み上げは増えない。利用者が本文の外へ動かしたものには触れない）
    if (hadFocus && note?.opUnsure === true && !$('ops-retry').hidden && !$('ops-retry').hasAttribute('aria-disabled')) {
      const active = document.activeElement;
      const body = $('mesh-ops').querySelector('.ops-body');
      if (active !== $('ops-retry') && body.contains(active) && active.offsetParent !== null) {
        const bodyBox = body.getBoundingClientRect();
        const box = active.getBoundingClientRect();
        if (box.top < bodyBox.top - 1 || box.bottom > bodyBox.bottom + 1) $('ops-retry').focus({ preventScroll: true });
      }
    }
    // 隠した欄の中にフォーカスがあった（取り消しを押した直後など）ときは、見出しへ戻す
    if (hadFocus && (document.activeElement === document.body || document.activeElement?.offsetParent === null)) $('ops-title').focus({ preventScroll: true });
    // 通信断の直後・開き直し: 注意の欄と押せるボタンを、本文の見える範囲へ送る（見えるようになった最初の 1 回だけ）
    if (verifyReveal !== false && state === 'ready' && !$('ops-verify').hidden) {
      const focus = verifyReveal === 'focus';
      verifyReveal = false;
      $('ops-verify').scrollIntoView({ block: 'start' });
      if (focus && $('ops-verify-go').getAttribute('aria-disabled') !== 'true') $('ops-verify-go').focus({ preventScroll: true });
      fitRestateAction($('ops-verify-go'));
    }
  }

  function renderBody(view) {
    const rows = operationRows(view);
    $('ops-empty').hidden = rows.length > 0;
    $('ops-list').hidden = rows.length === 0;
    $('ops-list').replaceChildren(...rows.map((row) => el('li', {},
      el('b', {}, row.label),
      el('span', { class: 'ops-dims' }, ...(row.same ? [el('span', {}, `寸法は変わりません: ${row.after}`)] : [el('span', {}, `前 ${row.before}`), el('span', {}, `後 ${row.after}`)])),
      ...row.details.map((line) => el('span', { class: 'fine' }, line)))));
    $('ops-undo-box').hidden = rows.length === 0; // 操作が無ければ、取り消しの欄ごと隠す
    // 大きさ未指定のときは「操作を足す」を状態の行のすぐ下へ。指定済みなら一覧・取り消しの後ろへ（DOM の順＝見える順）
    const addBox = $('ops-add-box');
    const anchor = view.sized ? $('ops-issues-box') : $('ops-list-box');
    if (addBox.nextElementSibling !== anchor) {
      const active = document.activeElement;
      const hadFocus = addBox.contains(active);
      anchor.before(addBox);
      if (hadFocus) active.focus({ preventScroll: true });
    }
    const locked = busy();
    setBusy($('ops-undo'), locked || !view.operations.length);
    setBusy($('ops-reset'), locked || !view.operations.length);
    renderAdd(view);
    const issues = issueRows(view);
    $('ops-issues').replaceChildren(...issues.map((issue) => el('li', {}, el('span', { class: issue.level === 'error' ? 'badge solid' : 'badge' }, LEVEL_BADGE[issue.level]), issue.text)));
    $('ops-issues-none').hidden = issues.length > 0;
    $('ops-issues').hidden = issues.length === 0;
    $('ops-unverified').textContent = view.unverified.length ? `未検証: ${view.unverified.join('・')}` : '';
    $('ops-unverified-box').hidden = view.unverified.length === 0;
  }

  /** 書き出しの文に使う、保存の欄の状態（保存先の解決の結果と、いまの形の関係）。保存の機能が無い版では other。 */
  function standing(view = confirmed) {
    if (!saveOffered() || !view) return { kind: 'other' };
    const shown = shownOf();
    if (view.id !== assetIdOf(shown)) return { kind: 'other' }; // 閉じたあとに残った確認結果と、別の資産の表示を組み合わせない
    return works.standing({ sizing: sizingOf(view), stale: shown?.previewStale === true, work: shown?.work, resolve, token: view.version.token, differs: differsNow(view), unverified: unverifiedNow(view), foreign: differsEntry(view)?.foreign === true });
  }

  /** 表示中の資産の再保存の印のうち、読み直した作品（最新が v(seq+1)・同じ token）は成立にできず、「確かめる」操作の対象になるもの（無ければ null）。 */
  function unverifiedMark(view = confirmed) {
    const shown = shownOf();
    const assetId = assetIdOf(shown);
    if (!view || !assetId || view.id !== assetId || !isObject(shown?.work) || shown.work.id === null) return null;
    return (unsure.get(assetId) ?? []).findLast((e) => e.restate && e.restate.token === view.version.token && works.restateVerifiable(e.restate, shown.work))?.restate ?? null;
  }
  const unverifiedNow = (view = confirmed) => unverifiedMark(view) !== null;

  /**
   * foreign（作品の最新 v(N+1) が「この再保存の版か確かめられなかった」と分かっている）のとき、
   * 「いまの確認結果と同じか確かめる」の対象（{ workId, seq, versionId, token }。無ければ null）。表示中の形が確定版で最新、作品の最新がその版のままのときだけ。
   */
  function sameTarget(view = confirmed) {
    const shown = shownOf();
    const assetId = assetIdOf(shown);
    if (!view || !assetId || view.id !== assetId || view.version.state !== 'confirmed' || !isObject(shown?.work) || shown.work.id === null || shown.previewStale === true || shown.preview?.token !== view.version.token) return null;
    const f = differsEntry(view);
    return works.foreignCheckTarget(f, shown.work, view.version.token); // 作品の最新の版の token もいまの形と同じとき（異なれば、サーバーは通常の保存として版を足しうる）
  }

  /**
   * 表示中の資産の再保存の印のうち、利用者が押せる操作の対象になるもの（無ければ null）。
   *  - verify: 作品の最新が v(N+1)・同じ token（要約が一致しても成立にしない。「この再保存の版か確かめる」）
   *  - resend: 作品の最新がまだ v(N)（同じ版 id・同じ token）で、表示中の形の token も同じ（「いまの確認結果で v(N+1) として保存」。押したときだけ同じ要求を 1 回送る）
   */
  function verifyTarget(view = confirmed) {
    const shown = shownOf();
    const assetId = assetIdOf(shown);
    if (!view || !assetId || view.id !== assetId || !isObject(shown?.work) || shown.work.id === null || shown.previewStale === true || shown.preview?.token !== view.version.token) return null;
    const list = unsure.get(assetId) ?? [];
    const verify = list.findLast((e) => e.restate && e.restate.token === view.version.token && works.restateVerifiable(e.restate, shown.work));
    if (verify) return { mark: verify.restate, mode: 'verify' };
    const pend = list.findLast((e) => e.restate && e.restate.token === view.version.token && works.restatePending(e.restate, shown.work));
    return pend ? { mark: pend.restate, mode: 'resend' } : null;
  }

  /** 再保存の案内の見え方（restateView）。照合は純粋関数に任せる（作品・版の番号と id・token・確定・表示が古くないか）。この画面の資産・表示とも合わなければ出さない */
  function restateComputed() {
    const r = restate;
    const shown = shownOf();
    if (r === null || !open || !confirmed || shown !== r.captured || assetIdOf(shown) !== r.assetId) return { show: false };
    // now: 画面が読んだ確認結果。案内の「いま」の要約（判定・寸法・未検証の事項）と違えば出さない
    const now = { level: confirmed.level, dimensions: confirmed.dimensions, unverified: confirmed.unverified.slice(0, 16) };
    return works.restateView({ offer: r.offer, work: shown.work, token: confirmed.version.token, now, confirmed: confirmed.version.state === 'confirmed', stale: shown.previewStale === true, exportable: sizingOf(confirmed).exportable === true, verified: r.verified, sending: r.sending, requireRecheck: r.requireRecheck, notice: r.prev === undefined ? null : works.staleNotice(r.prev, r.offer, r.verified) });
  }
  /** 描くときの見え方。読み込み中などで見えない間は残し、見える状態で照合が外れていたら捨てる（次の 409 で取り直す） */
  function restateNow() {
    if (restate === null) return { show: false };
    if (state !== 'ready') return { show: false };
    const view = restateComputed();
    if (!view.show) restate = null;
    return view;
  }

  /** 409 で中身が違うと分かった版（differsMark）・「確かめる」でこの再保存の版ではないと分かった版（foreignKnown）が、いま表示している作品の最新の版・いまの形と同じなら、その印（無ければ null） */
  function differsEntry(view = confirmed) {
    const w = shownOf()?.work;
    const assetId = assetIdOf(shownOf());
    const f = foreignKnown.get(assetId);
    if (f && isObject(w) && w.id !== null && Number.isSafeInteger(w.seq) && (w.id !== f.workId || w.seq !== f.seq || (typeof w.headId === 'string' && w.headId !== f.versionId))) foreignKnown.delete(assetId); // 作品の最新がその版でなくなった（版の id は、作品を読んだときだけ分かる。一覧から開いたときは作品・番号で照合）: 捨てる
    const fm = foreignKnown.get(assetId);
    const matches = (m) => m && Boolean(view) && isObject(w) && w.id === m.workId && w.seq === m.seq && view.version.token === m.token;
    if (matches(differsMark)) return differsMark;
    return fm && matches(fm) ? { ...fm, kinds: null, foreign: true } : null;
  }
  const differsNow = (view = confirmed) => differsEntry(view) !== null;

  const saveOffered = () => Boolean(works) && ['genSave', 'genMeshWorks', 'genMeshWork'].every((name) => typeof api[name] === 'function');
  /** 「作品に保存」の欄の見え方（純粋関数 saveView の結果）。大きさが決まり、サーバーの版が分かっているときだけ。 */
  function saveNow(view = confirmed) {
    if (!saveOffered() || !view) return { hidden: true };
    const shown = shownOf();
    return works.view({ view, sizing: sizingOf(view), stale: shown?.previewStale === true, work: works.context(shown?.work, resolve), saving: saving !== null, differs: (() => { const m = differsEntry(view); return m === null ? false : m.foreign ? 'foreign' : (m.kinds ?? true); })() });
  }

  /** 作品に保存の欄。保存先（どの作品の何版か）を押す前に示す。結果の文は欄の中にも複写する（読み上げは #ops-result だけ）。 */
  function renderSave(view) {
    const box = $('ops-work-box');
    const sv = view ? saveNow(view) : { hidden: true };
    box.hidden = sv.hidden;
    if (sv.hidden) {
      if (state !== 'loading') restate = null; // 保存の欄を隠すとき（大きさを外した・読めない状態）は、案内を捨てる。確かめ直しの読み込み中だけ残す
      $('ops-restate').hidden = true;
      $('ops-verify').hidden = true;
      $('ops-same').hidden = true;
      return;
    }
    const lostFocus = box.contains(document.activeElement);
    const mine = note?.scope === 'save' && state === 'ready' ? note : null;
    const save = sv.button?.action === 'save' ? sv.button : null;
    const rv = restateNow();
    // 再保存の版かどうか確かめていない印（読み直した作品に同じ token の v(N+1) がある。要約の一致は成立の証拠にしない）: 注意の文と「確かめる」ボタン。案内があるときは出さない
    const vt = !rv.show && state === 'ready' && confirmed?.version.state === 'confirmed' ? verifyTarget() : null;
    const vm = vt?.mark ?? null;
    $('ops-work-text').textContent = rv.show || vm ? '' : sv.text; // 案内があるときは、同じ意味の文を重ねない（案内の文が言う）。「同じ形です」も、確かめていない間は言わない
    $('ops-work-text').hidden = rv.show || vm !== null;
    $('ops-verify').hidden = vm === null;
    if (vm) {
      const cut = justCut !== null && justCut === vm.key;
      const parts = vt.mode === 'resend' ? works.RESTATE_TEXT.pendingParts(vm.seq + 1, cut) : works.RESTATE_TEXT.unverifiedParts(vm.seq + 1, cut);
      $('ops-verify').setAttribute('aria-label', vt.mode === 'resend' ? works.RESTATE_TEXT.resendLabel : works.RESTATE_TEXT.verifyLabel); // 読み上げの名前も、いまの操作に合わせる
      $('ops-verify-text').replaceChildren(...parts.map((part) => el('span', { class: 'seg' }, part))); // 句の途中で折り返さない（つなぐと 1 つの文）
      $('ops-verify-go').textContent = verifying() ? (vt.mode === 'resend' ? works.RESTATE_TEXT.sending : works.RESTATE_TEXT.verifying) : vt.mode === 'resend' ? works.RESTATE_TEXT.go(vm.seq + 1) : works.RESTATE_TEXT.verify;
      setBusy($('ops-verify-go'), busy());
    }
    // foreign のあと: 「いまの確認結果と同じか確かめる」。押したときだけ、通常の保存を 1 回送る（自動では送らない）。案内・「確かめる」があるときは出さない
    const sf = !rv.show && vm === null && state === 'ready' ? sameTarget(view) : null;
    $('ops-same').hidden = sf === null;
    if (sf) {
      $('ops-same-text').textContent = works.RESTATE_TEXT.sameCheckHint(sf.seq);
      $('ops-same-go').textContent = checkingSame() ? works.RESTATE_TEXT.sameChecking : works.RESTATE_TEXT.sameCheck;
      setBusy($('ops-same-go'), busy());
    }
    $('ops-restate').hidden = !rv.show;
    if (rv.show) {
      const fill = (id, value) => { $(id).textContent = value ?? ''; $(id).hidden = value === null || value === undefined || value === ''; };
      fill('ops-restate-notice', rv.notice);
      fill('ops-restate-text', rv.text);
      $('ops-restate-rows').replaceChildren(...rv.rows.map((row) => el('div', { class: 'rr' }, el('b', {}, row.label), el('span', {}, el('i', {}, `${rv.titles.saved} `), row.saved), el('span', {}, el('i', {}, `${rv.titles.now} `), row.now))));
      $('ops-restate-rows').hidden = rv.rows.length === 0;
      fill('ops-restate-same', rv.sameText);
      fill('ops-restate-explain', rv.explain);
      fill('ops-restate-more', rv.others);
      fill('ops-restate-hint', rv.hint);
      $('ops-restate-recheck').hidden = !rv.recheck.show;
      setBusy($('ops-restate-recheck'), busy());
      $('ops-restate-go').textContent = rv.button.label;
      setBusy($('ops-restate-go'), rv.button.disabled || busy());
      $('ops-restate-cancel').textContent = rv.cancel.label;
      setBusy($('ops-restate-cancel'), rv.cancel.disabled || busy());
    }
    const recheck = sv.button?.action === 'recheck' || mine?.recheck === true;
    $('ops-work-save').hidden = save === null;
    if (save) { $('ops-work-save').textContent = save.label; setBusy($('ops-work-save'), save.disabled || busy()); }
    $('ops-work-recheck').hidden = !recheck;
    setBusy($('ops-work-recheck'), busy());
    $('ops-work-actions').hidden = save === null && !recheck;
    // 案内・保存先の文が同じ意味を言っているときは、結果の複写を重ねない（読み上げは #ops-result で済む）
    const dup = mine?.dup === true && (rv.show || vm !== null || sv.text === mine.text);
    const lines = mine && !dup ? [...(mine.kind === 'error' ? [el('span', { class: 'badge solid' }, '失敗')] : mine.kind === 'warn' ? [el('span', { class: 'badge' }, '注意')] : []), el('span', {}, mine.text)] : [];
    $('ops-work-result').replaceChildren(...lines);
    $('ops-work-result').hidden = lines.length === 0;
    if (lines.length) { box.scrollIntoView({ block: 'nearest' }); $('ops-work-result').scrollIntoView({ block: 'nearest' }); } // 欄の見出しから結果の文まで見せる（320 幅で見出しが画面の外へ出ない）。そのうえで、結果の文の最後の行（次にすること）を見える範囲に入れる
    // 押したボタンが消えた（保存できて「同じ形です」になった・文が変わった）ときは、欄の見出しへフォーカスを戻す
    if (lostFocus && (document.activeElement === document.body || document.activeElement?.offsetParent === null)) $('ops-work-title').focus({ preventScroll: true });
  }

  /** 版の履歴（作品から開いたときだけ）。壊れた版は選べない行。いまの形と同じ版には「この版に戻す」を出さない。戻した結果の文は欄の中にも複写する（読み上げは #ops-result だけ）。 */
  function renderHistory(view, result = []) {
    const h = view ? history(shownOf(), view.version.token, view.name) : null;
    $('ops-history-box').hidden = h === null;
    if (h === null) return;
    const list = $('ops-history-list');
    if (list.contains(document.activeElement)) { const own = document.activeElement.closest('li[data-seq]'); if (own) historyFocus = Number(own.dataset.seq); }
    $('ops-history-title').textContent = h.title;
    if (works) $('ops-history-explain').textContent = `${works.SAVE_TEXT_SET.historyExplain}${saveOffered() ? works.SAVE_TEXT_SET.historyExplainSave : ''}`; // 保存の欄が出ない版（genSave なし）では、最後の一文を出さない
    $('ops-history-explain').hidden = !h.rows.some((row) => !row.broken && !row.current); // 戻せる版があるときだけ
    $('ops-history-note').hidden = !h.note;
    $('ops-history-note').textContent = h.note ?? '';
    const mine = note?.scope === 'restore' && result.length > 0;
    const locked = busy();
    const items = h.rows.map((row) => {
      if (row.broken) return el('li', { class: 'ops-version broken', 'data-seq': String(row.seq), tabindex: '-1' }, el('span', { class: 'ops-version-head' }, el('b', {}, `v${row.seq}`), ...(row.head ? [el('span', { class: 'badge' }, '最新')] : [])), el('span', { class: 'fine' }, '読み込めない版です（この版には戻せません）'));
      const mineRow = restoreSeq === row.seq;
      const working = mineRow && (reading || state === 'applying'); // PUT まで（読み直し・送信）
      const checking = mineRow && !working && state === 'checking' && pending; // 送ったあとの読み直し（「もう一度確かめる」を含む）。PUT は飛んでいない場合もあるので「戻している」とは言わない
      const button = row.current ? null : el('button', { class: 'link', type: 'button', 'data-seq': String(row.seq), 'aria-label': working ? `v${row.seq} の形に戻しています` : checking ? `v${row.seq} の形を確かめています` : `この版に戻す（v${row.seq}）` }, working ? '戻しています…' : checking ? '確かめています…' : 'この版に戻す');
      if (button) setBusy(button, locked);
      return el('li', { class: 'ops-version', 'data-seq': String(row.seq), tabindex: '-1' },
        el('span', { class: 'ops-version-head' }, el('b', {}, `v${row.seq}`), ...(row.head ? [el('span', { class: 'badge' }, '最新')] : []), ...(row.current ? [el('span', { class: 'badge solid' }, 'いまの形')] : []), ...(row.rewritten ? [el('span', { class: 'badge' }, '確認結果を更新')] : [])),
        el('span', { class: 'fine' }, row.meta), el('span', { class: 'fine' }, row.summary), button);
    });
    // 戻した結果の文は、押した版の行のすぐ下に置く（見るための複写。読み上げは #ops-result だけ）。行と結果が同時に見える
    let resultNode = null;
    if (mine) {
      resultNode = el('li', { class: 'ops-history-result', id: 'ops-history-result', 'aria-hidden': 'true' }, ...result.map((node) => node.cloneNode(true)));
      const at = items.findIndex((item) => item.dataset.seq === String(note.seq));
      items.splice(at + 1, 0, resultNode); // 見つからなければ先頭（at = -1）
    }
    list.replaceChildren(...items);
    // フォーカスが描き直しで失われたら、同じ版のボタン → その行 → 履歴の見出し の順で戻す（パネルの先頭へ飛ばさない）
    const lost = !document.activeElement || document.activeElement === document.body || document.activeElement.offsetParent === null;
    if (historyFocus !== null && lost && open) {
      const rowNode = list.querySelector(`li[data-seq="${historyFocus}"]`);
      (rowNode?.querySelector('button') ?? rowNode ?? $('ops-history-title')).focus({ preventScroll: true });
    }
    if (reveal && mine) {
      reveal = false;
      list.querySelector(`li.ops-version[data-seq="${note.seq}"]`)?.scrollIntoView({ block: 'nearest' }); // 戻した版の行（成功なら「いまの形」の行）
      resultNode.scrollIntoView({ block: 'nearest' });
    }
  }

  /**
   * 書き出しの欄。入口（STL / GLB）はサーバーが書き出せると言い、表示が最新のときだけ。出さないときは理由と次の操作を出す。
   * 模擬の札と保証しない旨は、いつも同じ欄の中に見える。結果が「書き出せない」の文のときは、説明文は出さず結果の文 1 つにする。
   */
  function renderExport(view) {
    const stale = shownOf()?.previewStale === true;
    const offered = exportOffered(sizingOf(view)) && !stale;
    const mine = note?.scope === 'export' && state === 'ready' ? note : null;
    $('ops-export-text').textContent = offered ? 'いま表示している形をファイルにします。'
      : stale ? `${EXPORT_STALE_TEXT}${EXPORT_STALE_NEXT}`
        : `${exportBlockedText(view.blocking)}${exportBlockedNext(view.blocking)}`;
    $('ops-export-text').hidden = Boolean(mine?.replaces) && !offered;
    $('ops-export-actions').hidden = !offered;
    $('ops-export-recheck').hidden = !stale;
    for (const id of ['ops-export-stl', 'ops-export-glb', 'ops-export-retry']) setBusy($(id), busy());
    // 見るための複写（読み上げは、上の #ops-result 1 か所だけ）
    const lines = exporting !== null ? [el('span', {}, '書き出しています…')] : mine ? [...(mine.kind === 'error' ? [el('span', { class: 'badge solid' }, '失敗')] : mine.kind === 'warn' ? [el('span', { class: 'badge' }, '注意')] : []), el('span', {}, mine.text)] : [];
    $('ops-export-result').replaceChildren(...lines);
    $('ops-export-result').hidden = lines.length === 0;
    if (lines.length) $('ops-export-result').scrollIntoView({ block: 'nearest' });
  }

  /** 「操作を足す」: 選んだ種類の入力だけを出す。いまの一覧に足せない種類は、入力を隠して理由を出す。 */
  function renderAdd(view) {
    const kind = $('ops-kind').value;
    const locked = busy();
    for (const option of $('ops-kind').options) {
      const blocked = addBlockedReason(view.operations, option.value) !== null;
      option.textContent = `${KIND_LABEL[option.value]}${blocked ? '（いまは足せません）' : ''}`;
    }
    for (const form of $('ops-add-box').querySelectorAll('.ops-form')) {
      form.hidden = form.dataset.kind !== kind;
      if (form.hidden) continue;
      const reason = addBlockedReason(view.operations, kind);
      form.querySelector('.ops-why').hidden = reason === null;
      form.querySelector('.ops-why').textContent = reason ?? '';
      form.querySelector('.ops-fields').hidden = reason !== null;
    }
    for (const id of ['ops-add-scale', 'ops-add-orient', 'ops-add-repair', 'ops-add-flatten', 'ops-add-drill']) setBusy($(id), locked);
    $('ops-flatten-note').textContent = `いちばん低い所から、指定の深さを水平に切り落とします（いまの高さ ${trim(view.dimensions[2], 1)} mm）。`;
    const hint = view.repair;
    const names = (steps) => steps.map((step) => REPAIR_LABEL[step]).join('・');
    const lines = [hint.needed.length ? `この形への提案: ${names(hint.needed)}` : 'この形に、必ず直す所は見つかっていません。', ...(hint.optional.length ? [`場合によって: ${names(hint.optional)}`] : []), ...hint.notes];
    $('ops-repair-hint').replaceChildren(...lines.map((line) => el('span', {}, line)));
  }

  async function fetchPreview(assetId, signal, expectedToken) {
    const checked = validatePreview(await api.genPreview(assetId, signal));
    if (!checked.ok) throw new ApiError('invalid_preview', `${PREVIEW_FAILED}（${checked.reason}）`);
    if (checked.preview.id !== assetId || checked.preview.mock !== true) throw new ApiError('invalid_preview', `${PREVIEW_FAILED}（模擬の形ではありません）`);
    // 表示するメッシュは、期待する版（直前に読んだ asset の version.token）で組み立てたものだけ。欠落・不一致は、確かめられない表示として扱う
    if (typeof expectedToken !== 'string' || checked.preview.token === null || checked.preview.token !== expectedToken) throw new ApiError('invalid_preview', `${PREVIEW_FAILED}（表示する形の版を確かめられませんでした）`);
    return checked.preview;
  }

  /**
   * サーバーの状態（view）を、要求を出した時点の結果（captured）に取り込む。force: 自分の PUT が成功した直後（必ず preview を取り直す）。
   *  - 応答が届いたときに、表示中の結果が captured と違えば（別の生成結果に替わっていれば）、何も書かずに { stale: true } を返す。
   *  - 手元の基準（updatedAt）と食い違えば、preview を取り直す。自分が送った一覧と同じなら「別の画面での変更」とは言わない。
   *  - preview を取り直せなかったら、sizing・updatedAt はサーバーの新しい値にし、previewStale を立てて（ドックは mm を出さない）、エラーを投げ直す。
   */
  async function adopt(view, { captured, force = false, signal, isLatest }) {
    const live = () => Boolean(captured) && shownOf() === captured && assetIdOf(captured) === view.id;
    if (!live()) return { stale: true };
    confirmed = view;
    const baseline = baselineOf(captured);
    const knownToken = captured.token ?? captured.job?.token ?? null; // 同じ時刻で内容が変わった（A → B）場合も、版の識別子で見つける
    const changed = (baseline !== null && baseline !== view.updatedAt) || (knownToken !== null && knownToken !== view.version.token);
    const own = sent.get(captured) === JSON.stringify(view.operations);
    const conflict = !force && changed && !own;
    const mismatch = captured.preview.sized !== view.sized || verdictDiffers(captured.preview, view);
    if (force || changed || mismatch || captured.previewStale || captured.preview.token !== view.version.token) {
      let preview;
      try {
        preview = await fetchPreview(view.id, signal, view.version.token);
      } catch (error) {
        if (isLatest() && live()) {
          captured.previewStale = true;
          captured.sizing = sizingOf(view);
          captured.updatedAt = view.updatedAt;
          captured.token = view.version.token;
          onShown(captured);
        }
        throw error;
      }
      if (!isLatest() || !live()) return { stale: true };
      captured.preview = preview;
      captured.previewStale = false;
    }
    captured.updatedAt = view.updatedAt;
    captured.token = view.version.token;
    captured.sizing = sizingOf(view);
    sent.delete(captured);
    onShown(captured);
    return { conflict };
  }

  /**
   * パネルを開いたとき・「もう一度確かめる」・通信断の後に、サーバーの実際の状態を読む。
   * recheck: 利用者の明示的な操作（パネルを開く・「もう一度確かめる」）のときだけ true。前に失敗した組み立て・検査をサーバーがやり直す。
   * 保存の失敗の後に自動で確かめるとき（apply から）は false（いまの状態を読むだけ）。
   */
  async function load({ recheck = false } = {}) {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    if (!assetId) return;
    // 再保存の案内は、形の違いを含むときの「もう一度確かめる」だけ残す（今の形を表示し直したら有効にする）。ほかの読み直しでは捨てる
    let reverified = false; // 確かめ直しで案内のボタンが有効になった（結果の文・スクロール・フォーカスを案内へ）
    const keepRestate = recheck && !expectedAfter && restate !== null && restate.captured === captured && !restate.sending && (restate.requireRecheck || restate.offer.differs.includes('shape'));
    if (!keepRestate) restate = null;
    const id = begin();
    const signal = abort.signal;
    const expected = expectedAfter;
    const lateCheck = !expected && opUnsure?.captured === captured ? opUnsure : null;
    pending = true;
    if (expected) { state = 'checking'; } else { state = 'loading'; note = null; failure = null; }
    render();
    try {
      let view = readAssetView(await api.genAsset(assetId, signal, { recheck }), assetId);
      if (!requests.isLatest(id)) return;
      if (!view) throw new ApiError('invalid_response', '応答の形が想定と違います。');
      // GET は確定版を書かない。利用者の明示的な操作（開き直し・もう一度確かめる）で関門を通ったときだけ、確定の変更リクエストを送る。
      // 失敗（別の画面の変更による 409・関門を通らない 422・通信断）は、下書きのまま表示する（確定版は書かれていない）。
      if (recheck && !expected && view.exportable && view.version.state !== 'confirmed' && typeof api.genConfirm === 'function') {
        try {
          const confirmedView = readAssetView(await api.genConfirm(assetId, view.version.token, signal), assetId);
          if (!requests.isLatest(id)) return;
          if (confirmedView) view = confirmedView;
        } catch (error) {
          if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return;
          if (!(error instanceof ApiError)) console.error(error);
          if (error instanceof ApiError && error.code === 'conflict') {
            // 別の画面や保存で変わっていた: 古い内容を見せず、最新を読み直す（recheck なし。確定の再送はしない）
            const latest = readAssetView(await api.genAsset(assetId, signal), assetId);
            if (!requests.isLatest(id)) return;
            if (latest) view = latest;
          }
        }
      }
      const applied = Boolean(expected) && JSON.stringify(view.operations) === JSON.stringify(expected.operations);
      // 反映を確認できなかった加工の読み直し: 送った一覧と同じなら、遅れて届いた自分の加工（別の画面の変更とは言わない）。元の一覧のままなら、適用されていない
      const lateApplied = Boolean(lateCheck) && JSON.stringify(view.operations) === lateCheck.json;
      const lateNotApplied = Boolean(lateCheck) && JSON.stringify(view.operations) === lateCheck.base;
      const result = await adopt(view, { captured, force: applied || lateApplied, signal, isLatest: () => requests.isLatest(id) });
      if (result.stale || !requests.isLatest(id)) return;
      if (keepRestate && restate !== null) {
        // 今の形を表示し直す: 形・作品・版・token が変わっていないときだけ、メッシュを取り直して「確かめた」とする。変わっていれば案内は捨てる（次の 409 で取り直す）
        const before = restateComputed();
        if (result.conflict || !before.show) restate = null;
        else {
          const preview = await fetchPreview(view.id, signal, view.version.token);
          if (!requests.isLatest(id)) return;
          captured.preview = preview;
          captured.previewStale = false;
          onShown(captured);
          if (restateComputed().show) { restate.verified = true; restate.armedAt = Date.now() + 700; reverified = true; } else restate = null;
        }
      }
      state = 'ready';
      pending = false;
      failure = null;
      expectedAfter = null;
      if (expected?.restore) {
        // 戻す操作の確認: 一覧だけでなく、読み直した版の識別子が戻す先の版と一致したときだけ「戻せた」と言う
        // 読み直せたので、分かった結果を言う（確かめてもらうのは、読み直せなかったときだけ）
        const same = view.version.token === expected.restore.token;
        const cur = confirmed && open ? history(shownOf(), confirmed.version.token, confirmed.name)?.rows.find((row) => row.current) : null;
        note = { text: restoreOutcomeText(expected.restore.seq, { cause: expected.cause ?? 'offline', same, current: cur ? cur.seq : null }), kind: same ? 'info' : 'warn', scope: 'restore', seq: expected.restore.seq };
      } else if (expected) {
        // 通信が切れた後の確認: 送った一覧と同じなら適用されていた
        note = applied
          ? { text: `${expected.reason ?? ''}${expected.reason ? '' : '通信は途切れましたが、'}${expected.label}は適用されていました。`, kind: 'info' }
          : expected.reason ? { text: `${expected.reason}${expected.label}は適用されていませんでした。${expected.noRetry ? '' : 'もう一度試せます。'}`, kind: 'warn' }
            // 通信が途切れた場合: 要求がサーバーの順番待ちで遅れて書かれることがある。読み直した時点の結果としてだけ言い、未適用とは言い切らない。
            // 押し直しを勧めない（遅れて反映されていると、押し直しは別の画面の変更として断られる）。「もう一度確かめる」で一覧を読み直せる
            : { text: `${expected.label}の反映を確認できませんでした。遅れて反映される場合があります。「もう一度確かめる」で確かめられます。`, kind: 'warn', opUnsure: true };
        if (!applied && !expected.reason) opUnsure = { captured, json: JSON.stringify(expected.operations), base: JSON.stringify(view.operations), label: expected.label };
      } else {
        note = declinedNote ? { text: declinedNote.text, kind: 'warn', ...declinedNote.tag }
          : lateApplied ? { text: `通信は途切れましたが、${lateCheck.label}は適用されていました。`, kind: 'info' }
            : lateNotApplied && !result.conflict ? { text: `読み直した時点では、${lateCheck.label}は反映されていません。遅れて反映される場合があります。「もう一度確かめる」で確かめられます。`, kind: 'warn', opUnsure: true }
              : result.conflict ? { text: CONFLICT_TEXT, kind: 'warn' } : null;
        declinedNote = null;
        // 届いていた・別の画面の変更と分かったときだけ照合を終える。元のままなら「読み直した時点では」の事実しか言えないので、覚えたまま（遅れて届けば次の読み直しで見つかる）
        if (lateCheck && !(lateNotApplied && !result.conflict)) opUnsure = null;
      }
      if (result.conflict && !expected) notify(CONFLICT_TEXT);
      if (reverified && restate !== null) note = { text: works.RESTATE_TEXT.verified(restate.offer.seq + 1, restate.offer.differs.includes('shape')), kind: 'info', scope: 'save', dup: true, droppedSeq: restate.offer.seq };
      ensureWork(captured);
      render();
      // 読み直しても結果が分からないまま（「もう一度確かめる」が見えている）: 読み直しの間に隠れたボタンの代わりに置いた見出しから、「もう一度確かめる」へ戻す。決着したときは見出しのまま。利用者がほかへ動かしていたら動かさない
      if (recheck && note?.opUnsure === true && opUnsure !== null && !$('ops-retry').hidden && !$('ops-retry').hasAttribute('aria-disabled') && (document.activeElement === document.body || document.activeElement === $('ops-title'))) $('ops-retry').focus({ preventScroll: true });
      if (reverified && restate !== null && !$('ops-restate').hidden) {
        // 本文は読み込みの間に先頭へ戻っている。案内の位置へ戻し、有効になったボタンにフォーカスを置く（押したボタンは読み込みの間に隠れている）
        $('ops-restate').scrollIntoView({ block: 'start' });
        $('ops-restate-go').focus({ preventScroll: true });
        fitRestateAction($('ops-restate-go'));
      }
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return;
      if (!(error instanceof ApiError)) console.error(error);
      restate = null;
      pending = false;
      const next = failureState(error);
      if (next.state === 'stale') { state = 'ready'; expectedAfter = null; note = { text: `${declinedNote?.head ?? ''}${PREVIEW_FAILED}画面の形は前のままです。${declinedNote ? STALE_NEXT : ''}`, kind: 'warn', ...declinedNote?.tag }; render(); return; }
      state = next.state === 'checking' ? 'checking' : 'unavailable'; // GET は 400 を返さない。返ったら想定外（開けない扱い）
      failure = { text: declinedNote ? (next.state === 'checking' ? declinedNote.head : `${declinedNote.head}${next.text}`) : next.text, retry: next.state === 'checking' || next.retry !== false, ...(declinedNote ? { declined: true } : {}) };
      if (declinedNote?.tag?.scope === 'restore') note = { text: declinedNote.head, kind: 'warn', ...declinedNote.tag }; // 戻す操作の断り: load が始めに消した履歴の欄の「戻していません」を入れ直す（読み上げは #ops-result の 1 か所だけ）
      render();
    }
  }

  /** 次の一覧を PUT で置き換える。成功したら preview を取り直す。 */
  async function apply(next, { label, done, declined, undo: isUndo = false, restore = null, baseToken: pinned }, adding = null) {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    if (busy() || !assetId || !confirmed) return;
    opUnsure = null; // 次の加工を送る: 前の加工の結果の照合は捨てる
    // 一覧 next は、呼び出し元が押した時点の confirmed から作ったもの（確認ダイアログの後も作り直さない）。その版を土台として送る。
    // pinned（baseToken）: 呼び出し元が、押した時点の画面の版として先に控えて固定したもの（確認つきの加工・戻す操作。確認や読み込みの間に画面の版が替わっても差し替えない）。undefined のときだけ、ここで confirmed から読む。
    // 版（token）が分からなければ、baseToken なしでは送らず、何も書かずに断る（fail-closed。readAssetView が検証済みなので、いまは起きない経路）
    const source = pinned === undefined ? confirmed.version?.token : pinned;
    const baseToken = typeof source === 'string' && /^[0-9a-f]{64}$/.test(source) ? source : null;
    if (baseToken === null && restore) {
      state = 'ready';
      note = { text: restoreNoTokenText(restore.seq), kind: 'error', scope: 'restore', seq: restore.seq };
      pending = false;
      render();
      return 'rejected';
    }
    if (baseToken === null) {
      state = 'unavailable';
      note = null;
      pending = false;
      failure = { text: 'この形の版を確かめられないため、適用していません。', retry: true };
      render();
      return;
    }
    const id = begin();
    const signal = abort.signal;
    state = 'applying';
    note = null;
    declinedNote = null;
    scrollTarget = null;
    pending = true;
    restoreSeq = restore ? restore.seq : null;
    sent.set(captured, JSON.stringify(next));
    render();
    let saved = false;
    let putView = null;
    const tag = (n) => (restore ? { ...n, scope: 'restore', seq: restore.seq } : n); // 戻す操作の結果は、履歴の欄の中に出す
    try {
      const view = readAssetView(await api.genSetOperations(assetId, next, signal, { baseToken }), assetId);
      if (!requests.isLatest(id)) return 'gone';
      if (!view) throw new ApiError('invalid_response', '応答の形が想定と違います。');
      putView = view;
      saved = true; // サーバーには保存された。以降の失敗は「形の表示を更新できなかった」だけ
      const result = await adopt(view, { captured, force: true, signal, isLatest: () => requests.isLatest(id) });
      if (result.stale || !requests.isLatest(id)) return 'gone';
      // 大きさを決めた直後は、保存先を先に確かめる（保存のボタンが出るかで、結果の文の案内が変わる）
      if (adding === 'scale') { await ensureWork(captured, { whileApplying: true }); if (!requests.isLatest(id) || !open) return 'gone'; }
      state = 'ready';
      pending = false;
      failure = null;
      // 大きさを合わせた直後は、書き出せるようになったか（できないなら理由）も、同じ結果の文に添える。下書きなら、そのあとに下書きの注記が付く
      const after = adding === 'scale' && confirmed ? exportAfterScale(sizingOf(confirmed), standing(confirmed)) : '';
      // 戻した直後は、保存のボタンが出ているときだけ、作品に残す方法を添える（出ていなければ言わない）
      const keep = restore ? saveNow().button : null;
      const keepText = keep?.action === 'save' ? `作品に残すには「${keep.label}」を押します。` : '';
      note = restore && confirmed?.version.token !== restore.token
        ? tag({ text: `${restoreFailedText(restore.seq)}いまの形は v${restore.seq} と同じになりませんでした。`, kind: 'error' })
        : tag({ ...savedNote(view, `${done}${after}${keepText}`, { explained: after !== '' }), near: done });
      ensureWork(captured);
      render();
      return 'ok';
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return 'gone';
      if (!(error instanceof ApiError)) console.error(error);
      pending = false;
      const next2 = failureState(error, adding);
      if (saved) {
        // 一覧は保存されたが、形を取り直せなかった（ステージは前の形のまま。ドックは mm を出さない）
        state = 'ready';
        note = restore
          ? tag({ text: `${putView?.version.token === restore.token ? `v${restore.seq} の形に戻しました。ただし、` : `${restoreUnsureText(restore.seq)}`}${PREVIEW_FAILED}画面の形は前のままです。`, kind: 'warn' })
          : { text: `${label}は反映されましたが、${PREVIEW_FAILED}画面の形は前のままです。`, kind: 'warn' };
        render();
        return 'saved';
      }
      if (next2.state === 'conflict') {
        // 別の画面で版が変わっていた（サーバーは何も書いていない）。自動では送り直さず、最新を読み直して表示する。次の加工は新しい土台から
        sent.delete(captured);
        // 戻す操作: 押した時点の版が古く、サーバーは何も書いていない（戻していない）と分かっている。通信断・サーバーの失敗のあとの「戻ったかを確かめます」とは違う文にする
        const head = restore ? `${CONFLICT_HEAD}${restoreDeclinedText(restore.seq)}` : `${CONFLICT_HEAD}${declined}`;
        const nextText = restore ? RESTORE_CONFLICT_NEXT : CONFLICT_NEXT;
        const declinedTag = restore ? { scope: 'restore', seq: restore.seq } : {};
        scrollTarget = isUndo ? 'undo' : null;
        let latest = null;
        let refreshed = true;
        try {
          latest = readAssetView(await api.genAsset(assetId, signal), assetId);
          if (!requests.isLatest(id)) return 'gone';
          if (!latest) throw new ApiError('invalid_response', '応答の形が想定と違います。');
          const result = await adopt(latest, { captured, signal, isLatest: () => requests.isLatest(id) });
          if (result.stale || !requests.isLatest(id)) return 'gone';
        } catch (e) {
          if (!requests.isLatest(id) || (e instanceof ApiError && e.code === 'cancelled')) return 'gone';
          if (!(e instanceof ApiError)) console.error(e);
          refreshed = latest !== null && e instanceof ApiError; // 一覧は読めたが形を取り直せなかった（adopt の失敗は preview の取得だけ。通信断・大きすぎ・不正を区別しない）
          if (!refreshed) {
            // 読み直せなかった: 「もう一度確かめる」で、実際の状態を確かめる
            const again = failureState(e);
            state = again.state === 'checking' ? 'checking' : 'unavailable';
            declinedNote = { head, text: `${head}${nextText}`, tag: declinedTag };
            if (restore) note = { text: head, kind: 'warn', ...declinedTag }; // 履歴の欄の中にも、戻していない旨を残す（読み上げは #ops-result の 1 か所だけ）
            failure = { text: again.state === 'checking' ? head : `${head}${again.text}`, retry: true, declined: true }; // 「…足していません。いまの一覧は確かめられませんでした。」（足したかどうかが分からない文にしない）
            render();
            return 'conflict';
          }
        }
        state = 'ready';
        failure = null;
        const shapeOk = refreshed && !shownOf()?.previewStale;
        declinedNote = shapeOk ? null : { head, text: `${head}${nextText}`, tag: declinedTag };
        note = { text: shapeOk ? `${head}${nextText}` : `${head}${PREVIEW_FAILED}画面の形は前のままです。${STALE_NEXT}`, kind: 'warn', ...declinedTag };
        render();
        return 'conflict';
      }
      if (next2.state === 'rejected') {
        state = 'rejected';
        note = restore ? tag({ text: restoreRefusedText(restore.seq), kind: 'error' }) : { text: next2.text, kind: 'error' };
        render();
        return 'rejected';
      }
      if (next2.state === 'checking') {
        // 届いたかどうか分からない。次の操作の前に、GET して実際の状態を確かめる
        failure = { text: next2.text, retry: true };
        expectedAfter = { operations: next, label, restore, cause: next2.task ? 'server' : 'offline', reason: next2.task ? next2.text : null, noRetry: next2.noRetry === true };
        state = 'checking';
        load();
        return 'unknown';
      }
      if (restore) {
        // 戻す操作のサーバーの失敗: 形が変わったかは分からない。通信断と同じく読み直して、結果を履歴の中に出す（履歴は消さない）
        failure = { text: 'サーバーで問題が起きました。', retry: true };
        expectedAfter = { operations: next, label, restore, cause: 'server', reason: null, noRetry: false };
        state = 'checking';
        load();
        return 'unknown';
      }
      state = 'unavailable';
      failure = { text: next2.text, retry: next2.retry !== false };
      render();
      return 'unknown';
    }
  }

  /** 大きさが決まった形だけ、保存先（その形の作品があるか）を読む。作品から開いたとき・解決済みのときは読み直さない（大きさ未指定の形では通信を増やさない）。 */
  function ensureWork(captured, { whileApplying = false } = {}) {
    if (saveOffered() && confirmed?.sized && captured.work == null && resolve !== 'resolving' && (state === 'ready' || whileApplying)) return resolveWork();
    return Promise.resolve(false);
  }

  /**
   * 保存先を解決する: この資産の作品があるか（GET /mesh-works?asset=）→ あれば作品を読む。無ければ { id: null }（新しい作品になる）。
   * 失敗したら 'failed'（保存を出さない。workId: null に倒さない）。force: 解決済みの文脈を捨てて読み直す。返すのは解決できたか。
   */
  async function resolveWork({ force = false, told = null } = {}) {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    if (!assetId || !open || !saveOffered()) return false;
    if (!force && captured.work != null) return true;
    const id = workRequests.begin();
    workAbort?.abort();
    workAbort = new AbortController();
    const signal = workAbort.signal;
    captured.work = undefined;
    resolve = 'resolving';
    render();
    const live = () => workRequests.isLatest(id) && open && shownOf() === captured;
    try {
      const found = await works.findFor(api, assetId, signal);
      if (!live()) return false;
      captured.work = found;
      noteWork(assetId, found);
      resolve = null;
      unread.delete(assetId); // 読めた（作品が無いと確かめられた場合も含む）
      if (note?.resendUnread || note?.sameUnread) note = null; // 「まだ分かりません」は読めなかったときの文。読み直せたので、古い結果を残さない
      // 未確定の印は、読み直せただけでは外さない（「作品なし」を読んだ後に遅れた保存が反映される場合がある）。外すのは、要求の成立が確かめられた（版の履歴に自分の版がある）か、別の版が先に入って成立しないと分かったとき
      settleUnsure(assetId, found, { told }); // told: 呼び出し側の文がすでに言った印の lost は、あとで言い直さない
      // 確かめる手段がなくなった印の事実は、force（呼び出し側がこのあと say する）では取り出さない。say が添える（上書きされて消えない）。force でないとき（開いたとき）は、パネルの文として言う
      const lostText = force ? '' : takeLost(assetId);
      if (lostText !== '') note = { text: lostText, kind: 'warn', scope: 'save' };
      resendUnknown.delete(assetId);
      // 読み直しても成否が決まらなかった印は、「もう一度開くと分かります」と言い続けない（開き直しても分からなかった）
      for (const e of unsure.get(assetId) ?? []) e.why = 'unsure';
      onShown(captured); // 副題（作品名と版）を描き直す
      render();
      return true;
    } catch (error) {
      if (!live() || (error instanceof ApiError && error.code === 'cancelled')) return false;
      if (!(error instanceof ApiError)) console.error(error);
      resolve = 'failed';
      unread.add(assetId);
      render();
      return false;
    }
  }

  /**
   * 「作品に保存」: 画面が確かめた版の token で POST /save を 1 回送る（自動の再送はしない）。応答は readSaved で厳格に読み、
   * 応答の版の token・資産・作品が送った内容と一致したときだけ「保存しました」と言う。失敗・通信断では成功と言わない。
   * 通信断・時間切れ・応答の形の違いは、保存先の作品を読み直して、保存されていたかを事実で確かめる。
   */
  async function saveToWork({ again = false, same = null } = {}) {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    if (!saveOffered() || busy() || !open || !assetId || !confirmed || captured.previewStale || !['ready', 'rejected'].includes(state)) return;
    // again: 利用者が再保存の案内のボタンを押した。案内の照合（作品・版・token・確定・表示）が通り、ボタンが有効なときだけ、案内のキーで 1 回送る
    let offer = null;
    let send;
    if (same) {
      // foreign のあとの確かめ: 再保存ではない通常の保存（restate なし）を 1 回送る。サーバーは、最新が同じ内容なら 200 created:false、違えば 409 version_mismatch（違いの案内つき）で、どちらも何も書かない
      if (state !== 'ready' || restate !== null || sameTarget() === null) return;
      send = works.foreignCheckSend(same, confirmed.version.token);
    } else if (again) {
      if (state !== 'ready' || restate === null || restate.sending) return;
      const rv = restateComputed();
      if (!rv.show || rv.button.disabled) return;
      offer = restate.offer;
      send = { token: confirmed.version.token, workId: offer.workId, baseSeq: offer.seq, restate: offer.key };
    } else {
      const sv = saveNow();
      if (sv.hidden || sv.button?.action !== 'save' || sv.button.disabled || !sv.send) return;
      send = sv.send;
    }
    if (captured.preview?.token !== send.token) return; // 表示中の形の版と、保存する版が同じときだけ送る（書き出しと同じ照合。食い違いは adopt が取り直すか previewStale を立てるので、ここは二重の守り）
    const id = begin();
    const signal = abort.signal;
    saving = id; // 二重に押せない（押している間は busy）
    sameId = same ? id : null;
    const sameHadFocus = Boolean(same) && document.activeElement === $('ops-same-go');
    if (offer) restate.sending = true;
    const restateMark = offer ? { workId: offer.workId, seq: offer.seq, versionId: offer.versionId, token: send.token, content: offer.current, prev: offer.saved, key: offer.key } : null; // 再保存は同じ token の版を積むので、token・seq の照合（saveOutcome）には使わない。印は restateMarkOutcome だけで外す
    savingSend = same ? null : { assetId, send: { ...send }, restate: restateMark }; // 確かめる操作は版を作らないので、閉じても「保存できたか不確か」の印は立てない
    if (state === 'rejected') state = 'ready';
    note = null;
    render();
    const live = () => requests.isLatest(id) && open && shownOf() === captured && assetIdOf(captured) === assetId;
    // 確かめる手段がなくなった印の事実（lostPending）は、ここで見える文に添えて取り出す（この操作の中で後から say し直しても、言い済みの文を引き継ぐ）
    let lostSaid = '';
    const say = (text, kind, { tail = '', ...extra } = {}) => { lostSaid = takeLost(assetId) || lostSaid; note = { text: `${text}${lostSaid}${tail}`, kind, scope: 'save', ...extra }; }; // tail: 次の操作の案内。lost の事実の文のあとに置き、文が案内で終わるようにする
    let reveal = null; // 描き直したあとに見せる場所: 'stale'（置き換わった案内の先頭）| 'offer'（初めて出た案内の先頭）| 'result'（案内の下の結果の文）
    const aborted = (e) => !live() || (e instanceof ApiError && e.code === 'cancelled');
    /** 資産の最新の状態を読んで取り込む（取り込めたか・見えた資産を返す。通信の失敗は null） */
    const refreshAsset = async () => {
      try {
        const latest = readAssetView(await api.genAsset(assetId, signal), assetId);
        if (!live()) return { gone: true };
        if (!latest) return { latest: null };
        try { await adopt(latest, { captured, signal, isLatest: () => requests.isLatest(id) }); } catch (e) { if (!(e instanceof ApiError)) console.error(e); }
        return { latest };
      } catch (e) {
        if (aborted(e)) return { gone: true };
        if (!(e instanceof ApiError)) console.error(e);
        return { error: e };
      }
    };
    /** 保存先の作品を読み直す（資産とは別。recheck なし）。{ work } | { broken: true }（最新の版を読めない） | { gone: true }（取り消し・古い） | { failed: true }（通信・形の失敗） */
    const rereadWork = async (workId) => {
      try {
        const raw = await api.genMeshWork(workId, signal);
        if (!live()) return { gone: true };
        if (works.headState(raw, workId) === 'broken') return { broken: true };
        return { work: works.workFromRaw(raw, workId, assetId) };
      } catch (e) {
        if (aborted(e)) return { gone: true };
        if (!(e instanceof ApiError)) console.error(e);
        return { failed: true };
      }
    };
    /** 最新の版を読めない作品: 保存先を出さず（保存のボタンを出さない）、版を足せない旨だけを言う。保存できたかどうかは言わない */
    const closeBroken = () => {
      restate = null;
      const prev = isObject(captured.work) ? captured.work : null;
      captured.work = { broken: true, id: send.workId, name: typeof prev?.name === 'string' ? prev.name : null }; // 作品の行（名前）は残す。保存のボタンも「もう一度確かめる」も出さない
      resolve = null;
      onShown(captured);
      say(works.BROKEN_HEAD_TEXT, 'warn', { dup: true });
    };
    /**
     * foreign のあとの確かめが、同じとも違うとも決まらなかった。作品を読み直し、読めた事実だけを言う（断定しない）。版は作らない要求なので、不確かの印は立てない。
     *  - 409 conflict 系（原因は区別できない: 資産の token が変わった・組み立て中に資産が変わった・最新が v(N+2) 以降）: 資産と作品を読み直し、「確かめる前に変わった」と事実だけ言う
     *  - 通信断・時間切れ・5xx・同じ内容と言えない 2xx: 作品を読み直し、最新の版の番号だけ言う。「同じ」とも「違う」とも言わない
     * foreign の印は、作品の最新がその版でなくなったときだけ、既存の規則で外れる（differsEntry）。
     */
    const settleSameCheck = async (error, failed) => {
      const R = works.RESTATE_TEXT;
      if (failed.kind === 'conflict') {
        const gone = await refreshAsset();
        if (gone.gone) return;
        await resolveWork({ force: true });
        if (!live()) return;
        // 資産を読み直せなかった（古い表示のまま）: 「変わった」とも「変わっていない」とも言わず、確かめ直しの入口を出す（通常の保存の 409 と同じ言い分け。書き込みはしない）
        if (!gone.latest) { say(`${R.sameUnsure}${works.SAVE_TEXT_SET.latestUnchecked}`, 'warn', { recheck: true }); return; }
        const keep = saveNow().button?.action === 'save'; // 通常の保存のボタンが実際に出ているときだけ案内する
        // 読み直した作品の最新が確かめる前と同じ版で、資産の token も変わっていない: 「変わった」と言い切る証拠がない（読めた事実だけ言う）
        const unchanged = gone.latest?.version?.token === same.token && captured.work?.seq === same.seq && captured.work?.headId === same.versionId;
        const text = unchanged ? `${R.sameUnsure}${R.sameLatest(same.seq, true)}` : R.sameMoved(same.seq);
        say(text, 'warn', { tail: keep ? R.keepNow(saveNow().button.label) : '' }); // 次の操作の案内は tail（lost の事実のあとに置く）
        return;
      }
      const lead = failed.kind === 'server' ? works.SAVE_TEXT_SET.serverReplied : error?.code === 'invalid_response' ? R.sameOdd : failed.kind !== 'unknown' ? '' : failed.text !== works.SAVE_TEXT_SET.unknownOutcome ? R.sameTimeout : R.sameCut; // work_exists / asset_mismatch は理由を言わず、読み直した事実だけ言う
      const reread = await rereadWork(same.workId);
      if (reread.gone || !live()) return;
      if (reread.broken) { closeBroken(); return; }
      if (!reread.work) {
        captured.work = undefined; // 保存先が分からない（確かめ直すまで保存を出さない）
        resolve = 'failed';
        unread.add(assetId);
        onShown(captured);
        say(`${lead}${R.sameUnsure}${R.sameUnread}`, 'warn', { sameUnread: true }); // 読み直しが成功したら消す（resolveWork）
        return;
      }
      captured.work = reread.work;
      noteWork(assetId, reread.work);
      resolve = null;
      unread.delete(assetId);
      settleUnsure(assetId, reread.work); // 読み直した作品で成否が決まった別の印は外れ、lost は say が 1 回だけ添える
      onShown(captured);
      say(`${lead}${R.sameUnsure}${R.sameLatest(reread.work.seq, reread.work.seq === same.seq && reread.work.headId === same.versionId)}`, 'warn');
    };
    try {
      const raw = await api.genSave(assetId, send, signal);
      if (!live()) return;
      if (same) {
        // 「同じ」と言えるのは、200 created:false で、応答の版が foreign と分かった v(N+1)（id・番号・token・作品・資産）と一致するときだけ。別の版についての 200・201 は証拠にならない
        const verdict = works.foreignCheckResult(same, raw, assetId);
        if (verdict.kind !== 'same') throw new ApiError('invalid_response', '応答が、確かめた版についての同じ内容の応答ではありません。');
        foreignKnown.delete(assetId); // 内容が同じと分かったので、「この再保存の版かは確かめられなかった」の印は外す（この再保存の版だったとは言わない）
        differsMark = null;
        let fresh = null;
        try { fresh = await works.loadById(api, same.workId, assetId, signal); } catch (e) { if (aborted(e)) return; if (!(e instanceof ApiError)) console.error(e); }
        if (!live()) return;
        captured.work = fresh ?? { id: same.workId, name: captured.work?.name ?? confirmed.name, seq: same.seq, token: same.token, headId: same.versionId, versionCount: works.readSaved(raw).versionCount, versions: null };
        known.add(assetId);
        resolve = null;
        unread.delete(assetId);
        if (fresh) settleUnsure(assetId, fresh);
        onShown(captured);
        restate = null;
        say(`${verdict.text}${fresh ? '' : HISTORY_UNREAD_TEXT}`, fresh ? 'info' : 'warn');
        return;
      }
      const saved = works.readSaved(raw);
      // 応答の版が、送ったものと同じ（token・資産・作品）でなければ、保存したとは言わない（保存できたか分からない扱い）
      if (!saved || saved.token !== send.token || saved.assetId !== assetId || (send.workId !== null && saved.workId !== send.workId)) throw new ApiError('invalid_response', '応答の形が想定と違います。');
      // 再保存: 応答の版が案内の版の次（offer.seq + 1）でなければ、「保存した」とは言わない（読み直して事実を言う）
      const restated = offer ? works.restateSavedText(offer, saved) : null;
      if (offer && restated === null) throw new ApiError('invalid_response', '応答の形が想定と違います。');
      let fresh = null;
      try { fresh = await works.loadById(api, saved.workId, assetId, signal); } catch (e) { if (aborted(e)) return; if (!(e instanceof ApiError)) console.error(e); }
      if (!live()) return;
      // 読み直せなかったときも、応答（サーバーが書いた版）は事実。履歴は出さずに、保存先だけ更新する
      captured.work = fresh ?? { id: saved.workId, name: saved.name, seq: saved.seq, token: saved.token, versionCount: saved.versionCount, versions: null };
      known.add(assetId);
      resolve = null;
      unread.delete(assetId); // 保存が成立し、版が確かめられた（応答はサーバーが書いた版）
      // 応答を受けたこの要求と同じ要求の印は外す。ほかの要求の印は、読み直した作品で成立が確かめられたものだけ外す
      dropUnsure(assetId, (e) => sameEntry(e, send, restateMark));
      if (fresh) settleUnsure(assetId, fresh);
      onShown(captured);
      restate = null;
      say(`${restated ?? works.savedText(saved)}${fresh ? '' : HISTORY_UNREAD_TEXT}`, fresh ? 'info' : 'warn');
    } catch (error) {
      if (aborted(error)) return;
      if (!(error instanceof ApiError)) console.error(error);
      const failed = works.failure(error);
      if (same && ['unknown', 'server', 'conflict', 'work_exists', 'asset_mismatch'].includes(failed.kind)) { await settleSameCheck(error, failed); return; } // 409 version_mismatch は下の既存の経路（違いの案内）に任せる。そのほかの失敗（422・404 など）も既存の文
      if (offer && !['unknown', 'server', 'version_mismatch', 'restate_stale'].includes(failed.kind)) restate = null; // 案内は捨てる（既存の失敗の経路へ）
      if (offer && (failed.kind === 'unknown' || failed.kind === 'server')) {
        // 再保存では版 N と N+1 が同じ token を持つので、token の一致では「保存されていました」と言わない。最新の版の seq と id だけで事実を言う
        const T = works.SAVE_TEXT_SET;
        const reread = await rereadWork(offer.workId);
        if (reread.gone || !live()) return;
        // 確かめられなかった（読み直せない・壊れている・通信断のあと最新が変わっていない）間は、「保存できたか不確か」の印を立てる（設計に戻るときも言い切らない）。
        // 事実が分かった（作品に v(N+1) がある・5xx を返されたあと変わっていない）ときは外す（サーバーの保存は 5xx を返した時点で処理を終えている）
        const timedOut = failed.kind === 'unknown' && failed.text !== T.unknownOutcome;
        const factLead = failed.kind !== 'unknown' ? failed.text : timedOut ? T.timeoutLead : T.cutLead; // 「分かりません」と言った直後に言い切らない
        const fact0 = reread.work && !reread.broken ? works.restateReread({ offer, work: reread.work, token: send.token, cut: failed.cut === true }) : null;
        const decided = reread.broken || (fact0 && (fact0.kind === 'foreign' || (failed.cut !== true && (fact0.kind === 'unchanged' || fact0.kind === 'other'))));
        if (reread.work && !reread.broken) settleUnsure(assetId, reread.work); // 同じ資産のほかの要求のうち、読み直した作品で成否が確かめられたものの印を外す
        if (decided) dropUnsure(assetId, (e) => sameEntry(e, send, restateMark)); else markUnsure(assetId, send, 'unsure', restateMark);
        if (failed.kind === 'unknown' && !timedOut && !decided) justCut = restateMark.key; // 通信断の直後の欄に「通信が途切れました。」を 1 回だけ足す // 再保存は token・seq で成否を照合しない（印は読み直しの成功だけでは外れない。開き直したとき restateMarkOutcome で照合する）
        if (reread.broken) { restate = null; closeBroken(); } else if (!reread.work) {
          restate = null;
          captured.work = undefined; // 保存先が分からない（確かめ直すまで保存を出さない）
          resolve = 'failed';
          unread.add(assetId);
          onShown(captured); // ドック・ステージの文も「作品に保存できます」をやめる
          say(failed.kind !== 'unknown' ? `${failed.text}${T.verifyFailed}` : timedOut ? T.timeoutCheckFailed : T.cutCheckFailed, 'warn'); // 読み直せないときは「保存できませんでした」と断定しない
        } else {
          captured.work = reread.work;
          noteWork(assetId, reread.work);
          resolve = null;
          unread.delete(assetId); // 作品を読めた
          onShown(captured);
          const fact = fact0;
          // 5xx のあと v(N+1) が書けていたときは、通常の保存と同じく「応答はエラーでしたが、読み直したところ、」で始める（「保存できませんでした」と言わない）
          const lead = failed.kind === 'server' ? `${T.serverReplied}読み直したところ、` : `${factLead}読み直したところ、`; // 5xx のあと v(N+2) 以上が見えるときも「保存できませんでした」と断定しない
          if (fact.kind === 'foreign') {
            // 別の保存が先に入っている（token が違う）: この再保存は成立しない。通常の保存の 409 と同じく、最新の資産を取り込み、保存先を読み直す
            restate = null;
            const gone = await refreshAsset();
            if (gone.gone) return;
            await resolveWork({ force: true });
            if (!live()) return;
            // 表示を最新に置き換えたと言えるのは取り込めたときだけ。取り込めなかったときは言わず、確かめ直しの入口を出す（通常の保存の other と同じ言い分け）
            if (gone.latest) say(`${lead}${fact.text}${T.latestShown}`, 'warn');
            else say(`${lead}${fact.text}${T.latestUnchecked}`, 'warn', { recheck: true });
            return;
          }
          if (fact.kind === 'unverified') verifyReveal = 'focus'; // 下の「確かめる」の欄とボタンを見える範囲へ送る
          say(`${lead}${fact.text}`, 'warn', { tail: fact.kind === 'unverified' ? works.RESTATE_TEXT.verifyHint : '', ...(fact.kind === 'unchanged' && restate !== null ? { droppedSeq: offer.seq } : fact.kind === 'unverified' ? { dup: true } : {}) }); // unverified: 同じ文は「確かめる」の欄が言う（複写を重ねない）
          if (fact.kind === 'unchanged' && restate !== null && failed.cut === true) reveal = 'result';
        }
      } else if (failed.kind === 'unknown' || failed.kind === 'server') {
        // 届いたか分からない（5xx は、書いた後に失敗し得る）: 作品を読み直して、最新の版の token が送った token と同じかで確かめる
        const T = works.SAVE_TEXT_SET;
        const timedOut = failed.kind === 'unknown' && failed.text !== T.unknownOutcome; // 時間切れ（通信断・応答の形の違いは unknownOutcome の文）
        const factLead = failed.kind !== 'unknown' ? failed.text : timedOut ? T.timeoutLead : T.cutLead; // 事実が分かったときの前置き（「分かりません」と言った直後に言い切らない）
        let after = null;
        let broke = false;
        if (send.workId === null) {
          try { after = await works.findFor(api, assetId, signal); } catch (e) { if (aborted(e)) return; if (!(e instanceof ApiError)) console.error(e); }
        } else {
          const again = await rereadWork(send.workId);
          if (again.gone) return;
          broke = again.broken === true;
          after = again.work ?? null;
        }
        if (!live()) return;
        // この要求の成立を、版の履歴の seq（baseSeq + 1。新規は 1）と token で照合する。最新の版だけでは、別の画面が足した版に隠れて見誤る
        const outcome = after === null ? null : works.outcome(send, after);
        const verified = outcome?.kind === 'saved';
        // 成立しないと分かった（別の版が先に入った）ときだけ確定。「見当たらない」（absent）では確定にしない: ここへ来るのは通信断・時間切れ・5xx・応答の形の違いで、サーバーが「書いていない」と答えたものではない
        // （既知の無書込のエラー［409・422・404・500 asset_broken など］は、このあとの別の枝で確定の文になり、印は立たない）。サーバーで処理が続いて、遅れて反映される場合がある
        const definite = outcome?.kind === 'other';
        if (after !== null) settleUnsure(assetId, after); // この要求と、同じ資産のほかの要求のうち、読み直した作品で成否が確かめられたものの印を外す
        // 壊れた版は「確かめられた事実」（版を足せない文を出す。保存先を読み直させない）なので、この要求の印は立てない
        if (broke) dropUnsure(assetId, (e) => sameEntry(e, send, null));
        else if (!verified && !definite) markUnsure(assetId, send, 'unsure');
        if (broke) {
          closeBroken();
        } else if (after === null) {
          captured.work = undefined; // 保存先が分からない（確かめ直すまで保存を出さない）
          resolve = 'failed';
          unread.add(assetId);
          onShown(captured); // ドック・ステージの文も「作品に保存できます」をやめる
          say(failed.kind !== 'unknown' ? `${failed.text}${T.verifyFailed}` : timedOut ? T.timeoutCheckFailed : T.cutCheckFailed, 'warn');
        } else {
          captured.work = after;
          noteWork(assetId, after);
          resolve = null;
          unread.delete(assetId); // 作品を読めた
          onShown(captured);
          if (verified) {
            say(failed.kind === 'server' ? `${T.serverButSaved}${works.verifiedText(outcome.seq)}` : `${factLead}読み直したところ、${works.verifiedText(outcome.seq)}`, 'warn'); // 形のデータ・確認結果・設定が同じかは確かめていない（不確かさを含むので注意の札）
          } else if (outcome.kind === 'other') {
            // 別の画面の保存が先に入っている: 409 conflict と同じ扱い（最新の資産を取り込み、保存先を読み直す）。押し直しが成立するのは、最新の資産が自分の形のままのときだけ
            const lead = `${factLead}読み直したところ、`;
            const gone = await refreshAsset();
            if (gone.gone) return;
            await resolveWork({ force: true });
            if (!live()) return;
            if (!gone.latest) say(`${lead}${T.notThereOtherUnchecked}`, 'warn', { recheck: true });
            else if (gone.latest.version.token === send.token && saveNow().button?.action === 'save') say(`${lead}${T.notThereOther}`, 'warn');
            else say(`${lead}${T.replacedByOther}`, 'warn');
          } else if (outcome.kind === 'unknown') {
            say(`${failed.text}${T.unclear}`, 'warn');
          } else {
            // 通信が途切れた・時間切れ・5xx・応答の形の違い: サーバーが処理を続けている場合がある。「保存されていません」と言い切らない
            say(`${failed.text}読み直したところ、${T.notYet}`, 'warn');
          }
        }
      } else if (failed.kind === 'version_mismatch' || failed.kind === 'restate_stale') {
        // 保存済みの版（同じ形）と、いまの確認結果が違う（restate_stale: 案内のあとに状態が変わった）。資産（recheck なし）と保存先の作品を読み直して事実を言う。自動では送らない
        const previous = restate?.offer ?? null; // restate_stale で何が変わったかを言うために、捨てる前の案内を覚えておく
        restate = null; // 古い案内は捨てる。新しい案内は、読み直した結果が照合を通ったときだけ置く
        const stalled = failed.kind === 'restate_stale';
        const seen = await refreshAsset();
        if (seen.gone) return;
        if (send.workId === null) {
          await resolveWork({ force: true });
          if (!live()) return;
          say(failed.text, 'error');
        } else {
          const reread = await rereadWork(send.workId);
          if (reread.gone || !live()) return;
          if (reread.broken) closeBroken();
          else if (reread.work) {
            captured.work = reread.work;
            noteWork(assetId, reread.work);
            resolve = null;
            unread.delete(assetId); // 作品を読めた
            settleUnsure(assetId, reread.work); // 確かめる手段がなくなった印は外す。事実は下の文に添えて 1 回だけ言う
            onShown(captured);
            // 案内: 409 の error.details を厳格に読み、読み直した作品・資産と照合が通ったときだけ（通らなければ出さない）
            const next = works.readRestateOffer(error.details);
            const noted = works.mismatchNote({ work: reread.work, token: seen.latest?.version.token ?? null, differs: next?.differs ?? null });
            if (next && noted.kind !== 'other') {
              // restate_stale から作った案内は、違いの種類に関係なく、利用者が「もう一度確かめる」を押すまで押せない（読んでいない内容を保存させない）
              restate = { offer: next, captured, assetId, token: confirmed?.version.token ?? null, verified: false, sending: false, requireRecheck: stalled, prev: stalled ? previous : undefined, armedAt: 0 };
              if (!restateComputed().show) restate = null;
            }
            const offered = restate === null ? '' : works.RESTATE_TEXT.offered(restate.offer.seq + 1, restate.requireRecheck || restate.offer.differs.includes('shape'));
            const unknownNow = stalled && (error.details === null || error.details === undefined); // restate_stale が詳細なしで返った: 違いがあるとは言えない（前の 409 の印も外す）。詳細はあるが読めなかったときは、サーバーが違いを言っているので印を残す（安全側）
            if (unknownNow) differsMark = null;
            else if (noted.kind !== 'other') differsMark = { workId: reread.work.id, seq: reread.work.seq, token: seen.latest.version.token, kinds: next && next.workId === reread.work.id && next.seq === reread.work.seq ? next.differs : null }; // 最新の版は同じ加工だが中身が違う（その間は「保存済み」「同じ形」と言わない）
            if (differsMark !== null || unknownNow) onShown(captured); // ドック・ステージの文も描き直す
            if (stalled) {
              say(restate !== null ? works.staleNotice(previous, next) : failed.text, 'warn', restate !== null ? { dup: true, droppedSeq: next.seq } : {});
              if (restate !== null) reveal = 'stale';
            }
            else if (noted.kind === 'other') say(failed.text, 'error');
            else {
              // 案内を出さない（details が無い・照合が外れた）ときは、次にできること（書き出し）を添える
              const next1 = restate === null && confirmed && exportOffered(sizingOf(confirmed)) ? works.RESTATE_TEXT.noOffer : '';
              say(noted.text, 'warn', { tail: `${offered}${next1}`, ...(restate !== null ? { dup: true, droppedSeq: reread.work.seq } : {}) });
              if (restate !== null) reveal = 'offer';
            }
          } else {
            captured.work = undefined; // 保存先が分からない（確かめ直すまで保存を出さない）
            resolve = 'failed';
            unread.add(assetId);
            onShown(captured);
            say(`${failed.text}${works.SAVE_TEXT_SET.verifyFailed}`, 'warn');
          }
        }
      } else if (failed.kind === 'conflict' || failed.kind === 'work_exists' || failed.kind === 'asset_mismatch') {
        // 古い版・古い保存先: 最新の資産を取り込み、保存先を読み直す。自動では送り直さない（もう一度押すと保存できる）
        const gone = await refreshAsset();
        if (gone.gone) return;
        await resolveWork({ force: true });
        if (!live()) return;
        if (failed.kind === 'conflict' && !gone.latest) { say(works.SAVE_TEXT_SET.conflictNotChecked, 'warn', { recheck: true }); return; } // 最新を取り込めていないのに「最新を表示しました」と言わない
        const again = saveNow().button?.action === 'save';
        const into = failed.kind === 'work_exists' && works.context(captured.work, resolve).status === 'work' ? 'この作品に版として保存できます。' : '';
        say(failed.text, 'warn', { tail: again ? `${into}${works.SAVE_TEXT_SET.again}` : '' });
      } else if (failed.kind === 'not_confirmed') {
        await refreshAsset();
        if (!live()) return;
        say(failed.text, 'warn', { recheck: true });
      } else if (failed.kind === 'not_exportable') {
        const seen = await refreshAsset();
        if (seen.gone) return;
        const reason = seen.latest && !seen.latest.exportable ? seen.latest.blocking : null;
        say(reason ? `${exportBlockedText(reason)}${failed.text}${exportBlockedNext(reason)}` : failed.text, 'error');
      } else if (failed.kind === 'not_found') {
        const seen = await refreshAsset();
        if (seen.gone) return;
        if (seen.error instanceof ApiError && seen.error.code === 'not_found') { state = 'unavailable'; failure = { text: 'この形はサーバーに見つかりません。', retry: false }; return; }
        await resolveWork({ force: true });
        if (!live()) return;
        say(failed.text, 'error');
      } else {
        say(failed.text, 'error');
      }
    } finally {
      if (saving === id) {
        saving = null;
        sameId = null;
        if (restate !== null) restate.sending = false;
        savingSend = null;
        if (open) render();
        if (same && sameHadFocus && open && live() && !$('ops-same').hidden && (document.activeElement === document.body || document.activeElement === $('ops-work-title'))) $('ops-same-go').focus({ preventScroll: true }); // 結果のあともボタンが残るなら、フォーカスはボタンに留める（読み直しの間に外れて見出しへ移っていた）
        if (open && live()) {
          if (reveal === 'stale' && restate !== null && !$('ops-restate').hidden && !$('ops-restate-recheck').hidden) {
            // 置き換わった案内の先頭（知らせ）へ戻し、押せるボタン（もう一度確かめる）にフォーカスを置く。無効のボタンには置かない
            $('ops-restate').scrollIntoView({ block: 'start' });
            $('ops-restate-recheck').focus({ preventScroll: true });
            fitRestateAction($('ops-restate-recheck'));
          } else if (reveal === 'offer' && restate !== null && !$('ops-restate').hidden) {
            // 初めて出た案内: 案内の先頭（今の行）へ揃え、「やめる」（主のボタンの下）まで入らなければ違いの行の表の上端へ。フォーカスは今の見出しのまま
            const lead = $('ops-restate-notice').hidden ? $('ops-restate-text') : $('ops-restate-notice');
            lead.scrollIntoView({ block: 'start' });
            fitRestateAction($('ops-restate-cancel'));
          } else if (reveal === 'result' && !$('ops-work-result').hidden) $('ops-work-result').scrollIntoView({ block: 'nearest' });
        }
      }
    }
  }

  /**
   * 再保存の印に対する、利用者が押したときだけの操作（自動では送らない。タイマー・再接続・開き直しでは送らない）。失われた要求と同じ要求（同じ restate キー・baseSeq・workId・token）を 1 回送る。
   *  - verify（「この再保存の版か確かめる」）: 読み直した作品に同じ token の v(N+1) がある（要約の一致は証拠にしない）。サーバーは、最新が v(N+1) のとき、同じ要求なら 200 created:false、そうでなければ 409 を返して何も書かない（appendRestated）
   *  - resend（「いまの確認結果で v(N+1) として保存」）: 作品がまだ v(N)。要求が届いていなければ 201 で v(N+1) が書かれる（正常）。遅れて届いていれば 200 created:false
   * 409 conflict は原因を区別できない（資産の token が変わった・組み立て中に資産が変わった・最新が v(N+2) 以降・最新は v(N+1) だが内容かキーが合わない）。作品と資産の両方を読み直し、
   * 3 つ（作品の最新が v(N+1) のまま・その版の id がボタンを出したときと同じ・資産の token が印のまま）がすべて成り立つときだけ foreign、それ以外は moved（事実だけ言う）。読み直しに失敗したら印を残す。
   * 通信断・時間切れ・5xx・不正な応答・作品や seq の合わない 2xx: 印を残す（もう一度押せる）。
   */
  async function verifyRestate() {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    if (!saveOffered() || busy() || !open || !assetId || !confirmed || confirmed.version.state !== 'confirmed' || captured.previewStale || state !== 'ready') return;
    const target = verifyTarget();
    if (target === null || captured.preview?.token !== target.mark.token) return; // 表示中の形が、印の形と同じときだけ
    const { mark } = target;
    const resend = target.mode === 'resend';
    const seenId = resend ? null : captured.work.headId ?? null; // ボタンを出したときに読んだ v(N+1) の id
    const send = works.restateVerifySend(mark);
    const id = begin();
    const signal = abort.signal;
    saving = id; // 二重に押せない（押している間は busy）
    verifyingId = id;
    verifyingResend = resend;
    savingSend = null; // 閉じても、印は残す（「保存の途中で閉じた」の印には置き換えない）
    verifyReveal = false;
    note = null;
    render();
    const live = () => requests.isLatest(id) && open && shownOf() === captured && assetIdOf(captured) === assetId;
    // 確かめる手段がなくなった印の事実（lostPending）は、ここで見える文に添えて取り出す（この操作の中で後から say し直しても、言い済みの文を引き継ぐ）
    let lostSaid = '';
    const say = (text, kind, { tail = '', ...extra } = {}) => { lostSaid = takeLost(assetId) || lostSaid; note = { text: `${text}${lostSaid}${tail}`, kind, scope: 'save', ...extra }; }; // tail: 次の操作の案内。lost の事実の文のあとに置き、文が案内で終わるようにする
    let offerShownNow = false;
    const cancelled = (e) => !live() || (e instanceof ApiError && e.code === 'cancelled');
    /** 資産の最新を取り込む（通信の失敗は無視。取り込めたら true） */
    const refreshAsset = async (latest) => {
      try { await adopt(latest, { captured, signal, isLatest: () => requests.isLatest(id) }); return live(); } catch (e) { if (!(e instanceof ApiError)) console.error(e); return false; }
    };
    /**
     * 再送が分からなかった（通信断・時間切れ・5xx・不正な応答など）。最初の再保存の通信断と同じ作法で、作品を読み直し（restateReread・settleUnsure・markUnsure）、読めた事実だけを言う。
     * 別の token の v(N+1) → 自分の版ではないと確定して印を外す / v(N+1) があるが証明できない（同じ token・要約が同じでも） → 印を残し、欄とボタンは「確かめる」に切り替わる / v(N) のまま → 「いまのところ v(N) のまま」・再送ボタンを残す /
     * 読めない → 作品の読み込みを失敗にして（保存先を確かめ直すまで再送を出さない）、断定しない文にする（戻る通知は leftUnread）。
     */
    const settleResendUnsure = async (error, result) => {
      const T = works.SAVE_TEXT_SET;
      const failed = error ? works.failure(error) : null;
      let fresh = null;
      try { fresh = await works.loadById(api, mark.workId, assetId, signal); } catch (e) { if (cancelled(e)) return; if (!(e instanceof ApiError)) console.error(e); }
      if (!live()) return;
      if (!fresh) {
        captured.work = undefined; // 作品を読めない（確かめ直すまで再送を出さない。開き直すと読み直す）
        resolve = 'failed';
        unread.add(assetId);
        onShown(captured);
        say(works.RESTATE_TEXT.resendUnread(mark.seq + 1), 'warn', { resendUnread: true }); // 読み直しが成功したら消す（resolveWork）
        return;
      }
      captured.work = fresh;
      noteWork(assetId, fresh);
      resolve = null;
      unread.delete(assetId);
      const outcome = works.restateMarkOutcome(mark, fresh); // 印を外す前に控える（foreign = 自分の版ではないと確定。読み直しでは established にならない）
      settleUnsure(assetId, fresh, { told: mark }); // 読み直した作品で成否が確かめられた印（この再送の印を含む）だけ外れる。lost はこの再送の文がすでに言う
      onShown(captured);
      const timedOut = failed?.kind === 'unknown' && failed.text !== T.unknownOutcome;
      const lead = !failed ? '読み直したところ、' : failed.kind === 'server' ? `${T.serverReplied}読み直したところ、` : failed.kind === 'unknown' ? `${timedOut ? T.timeoutLead : T.cutLead}読み直したところ、` : '読み直したところ、';
      const offer = { workId: mark.workId, seq: mark.seq, versionId: mark.versionId, saved: mark.prev, current: mark.content };
      const fact = works.restateReread({ offer, work: fresh, token: mark.token, cut: true });
      if (fact.kind === 'foreign') {
        dropUnsure(assetId, (e) => sameEntry(e, send, mark));
        say(`${lead}${fact.text}`, 'warn');
        return;
      }
      if (!(unsure.get(assetId) ?? []).some((e) => sameEntry(e, send, mark))) { // settleUnsure が印を外した: 自分の版ではないと確定（foreign）
        if (outcome === 'foreign') { say(`${lead}${works.RESTATE_TEXT.otherSaveAt(mark.seq + 1)}`, 'warn'); return; }
        // どちらでもないのに印が無い（起きないはず）: 断定せず、下の読み直した事実の文に任せる
      }
      if (failed?.kind === 'unknown' && !timedOut) justCut = mark.key; // 通信断の直後の欄に「通信が途切れました。」を 1 回だけ足す
      if (fact.kind === 'unverified') verifyReveal = 'focus';
      const body = fact.kind === 'other' ? works.RESTATE_TEXT.resendAdvanced(mark.seq, fresh.seq) : fact.text;
      say(`${lead}${body}`, 'warn', fact.kind === 'unverified' ? { tail: works.RESTATE_TEXT.verifyHint, dup: true } : {}); // unverified: 同じ文は「確かめる」の欄が言う（複写を重ねない）
    };
    try {
      let raw = null;
      let error = null;
      try { raw = await api.genSave(assetId, send, signal); } catch (e) { error = e; }
      if (!live()) return;
      if (error instanceof ApiError && error.code === 'cancelled') return;
      if (error && !(error instanceof ApiError)) console.error(error);
      const ctx = { raw, error, assetId, again: verifyFailed.has(mark.key), resend, seenId };
      let result = works.restateVerifyResult(mark, ctx);
      let latest = null;
      let fresh = null;
      if (result.kind === 'conflict') {
        // 原因を区別できない 409: 作品と資産の両方を読み直して決める（片方でも読めなければ unsure）
        let reread = null;
        try {
          latest = readAssetView(await api.genAsset(assetId, signal), assetId);
          fresh = await works.loadById(api, mark.workId, assetId, signal);
          if (latest) reread = { work: fresh, token: latest.version.token, headId: seenId };
        } catch (e) { if (cancelled(e)) return; if (!(e instanceof ApiError)) console.error(e); }
        if (!live()) return;
        result = works.restateVerifyResult(mark, { ...ctx, reread });
      }
      if (result.kind === 'unsure') {
        verifyFailed.add(mark.key);
        if (resend) { await settleResendUnsure(error, result); return; } // 再送が分からない: 押す前に読んだ作品を根拠にせず、読み直して表示を決める
        say(result.text, 'warn');
        return; // 印とボタンは残る
      }
      // 決まった: この要求の印を外す（再送の 409 で作品が進んでいて、自分の版か確かめられないときは外さない。読み直した作品で成否が確かめられた印だけが settleUnsure で外れる）
      verifyFailed.delete(mark.key);
      if (!result.keepMark) dropUnsure(assetId, (e) => sameEntry(e, send, mark));
      if (result.kind === 'moved' || result.kind === 'stale') {
        // 通常の保存の 409 と同じ方法で、資産と保存先を取り込み直す（古い形の表示を残さない）
        if (result.kind === 'stale') { try { latest = readAssetView(await api.genAsset(assetId, signal), assetId); fresh = await works.loadById(api, mark.workId, assetId, signal); } catch (e) { if (cancelled(e)) return; if (!(e instanceof ApiError)) console.error(e); latest = latest ?? null; } if (!live()) return; }
        if (latest) await refreshAsset(latest);
        if (!live()) return;
        await resolveWork({ force: true, told: result.kind === 'moved' ? mark : null }); // moved の文（movedNote / movedResendAdvanced）がすでに「この再保存の版かは確かめられません」と言う
        if (!live()) return;
        const keep = saveNow().button?.action === 'save'; // 通常の保存のボタンが実際に出ているときだけ、「作品に保存」を案内する
        let text = result.text;
        let tail = '';
        if (result.kind === 'stale') {
          // 確認結果が変わってキーが古い。サーバーが新しい案内の元（details）を返していて、照合が通れば案内を出す。通らなければ、通常のボタンがあるときだけそれを案内する
          const next = works.readRestateOffer(error.details);
          if (next && latest && captured.work?.id === mark.workId) {
            restate = { offer: next, captured, assetId, token: confirmed?.version.token ?? null, verified: false, sending: false, requireRecheck: true, prev: undefined, armedAt: 0 };
            if (!restateComputed().show) restate = null;
          }
          tail = restate !== null ? works.RESTATE_TEXT.offered(restate.offer.seq + 1, true) : keep ? works.RESTATE_TEXT.resendStaleSave(saveNow().button.label) : '';
        } else if (keep) tail = works.RESTATE_TEXT.keepNow(saveNow().button.label);
        say(text, 'warn', { tail, ...(restate !== null ? { dup: true, droppedSeq: restate.offer.seq } : {}) });
        offerShownNow = restate !== null;
        return;
      }
      let historyUnread = false; // 成立の応答から保存先を組み立てた（履歴は読めていない）
      try { fresh = fresh ?? await works.loadById(api, mark.workId, assetId, signal); } catch (e) { if (cancelled(e)) return; if (!(e instanceof ApiError)) console.error(e); }
      if (!live()) return;
      if (fresh) { captured.work = fresh; noteWork(assetId, fresh); resolve = null; unread.delete(assetId); settleUnsure(assetId, fresh, { told: mark }); } else {
        // 読み直せなかった（印はもう外れている）。古い vN を残さない。応答（照合を通った 201/200）が事実なら、そこから保存先を組み立てる（versions: null = 履歴を持たない保存先。次にパネルを開くとき rehydrateWork が読み直す）。
        // 応答に値が無い結果は、保存先を持たない（開き直すと resolveWork が読み直す）。成立の文には、履歴を読めなかった旨を添える
        const saved = result.kind === 'established' || result.kind === 'created' ? works.readSaved(raw) : null;
        if (saved) {
          captured.work = { id: saved.workId, name: saved.name, seq: saved.seq, token: saved.token, versionCount: saved.versionCount, versions: null };
          resolve = null;
          unread.delete(assetId);
          historyUnread = true;
        } else {
          captured.work = undefined; // 開き直すと読み直す
          resolve = 'failed';
          unread.add(assetId);
        }
      }
      if (result.kind === 'foreign') {
        // 最新の版は同じ加工だが、この再保存の版かは確かめられなかった。パネルを閉じても覚える（作品の最新がその版でなくなったら捨てる）
        foreignKnown.set(assetId, { workId: mark.workId, seq: mark.seq + 1, versionId: result.versionId, token: mark.token });
      }
      onShown(captured);
      if (result.kind === 'created' && !resend) {
        console.error('restate verify: 確かめる操作で新しい版が書かれました（サーバーの性質上は起きない）');
        say(`${result.text}確かめる操作のつもりでしたが、新しい版が書かれています。作品の履歴で確かめてください。`, 'warn');
      } else if (historyUnread) say(`${result.text}${HISTORY_UNREAD_TEXT}`, 'warn');
      else say(result.text, result.kind === 'established' || result.kind === 'created' ? 'info' : 'warn');
    } finally {
      if (saving === id) {
        saving = null;
        verifyingId = null;
        verifyingResend = false;
        if (open) render();
        if (open && live() && offerShownNow && restate !== null && !$('ops-restate').hidden) { // 新しい案内: 先頭（知らせ）を見せ、押せるボタン（もう一度確かめる）にフォーカスを置く
          $('ops-restate').scrollIntoView({ block: 'start' });
          if (!$('ops-restate-recheck').hidden) { $('ops-restate-recheck').focus({ preventScroll: true }); fitRestateAction($('ops-restate-recheck')); }
        }
      }
    }
  }

  /**
   * 案内の先頭を見せたあと、押せるボタン（target）が本文の見える高さに入らない（320 幅）ときだけ、スクロールを直す。
   * 違いの行の表の上端に揃える（文の切れ端が上端に残らない）。ただしボタンの下端が見える範囲に入らないなら、従来どおりボタンを優先する。
   */
  function fitRestateAction(target) {
    const bodyEl = document.querySelector('#mesh-ops .ops-body');
    const body = bodyEl.getBoundingClientRect();
    if (target.getBoundingClientRect().bottom <= body.bottom) return;
    const rows = $('ops-restate-rows');
    if (!rows.hidden) {
      const delta = rows.getBoundingClientRect().top - body.top;
      if (delta > 0 && target.getBoundingClientRect().bottom - delta <= body.bottom) { bodyEl.scrollTop += delta; return; }
    }
    target.scrollIntoView({ block: 'end' });
  }

  /**
   * STL / GLB を書き出す。押した直後に asset を GET して updatedAt と版の token を確かめ（違えば書き出さず、最新を表示する）、model.stl|glb を token つきで取る（サーバーは版が違えば 409）。
   * 受け取った後、応答の X-Form-Asset-Token が確かめた版と同じか確かめ、渡す前にもう一度 asset を GET し、token・updatedAt・操作の一覧が最初と同じときだけ deliverFile で渡す（取っている間の別の画面の変更で、画面と違う形を渡さない）。
   * 書き出し中にパネルを閉じる・設計に戻る・別の結果に替わったら、あとから届いた応答ではファイルを渡さない（live）。
   */
  async function exportModel(ext) {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    if (busy() || !open || !assetId || !confirmed || typeof api.genModel !== 'function') return;
    if (!exportOffered(sizingOf(confirmed)) || captured.previewStale || captured.preview.token !== confirmed.version.token) return;
    const id = begin();
    const signal = abort.signal;
    exporting = id;
    if (state === 'rejected') state = 'ready'; // 断られた適用の札（「適用できません」）を、書き出しの結果と混ぜない
    note = null;
    render();
    const live = () => requests.isLatest(id) && open && shownOf() === captured && assetIdOf(captured) === assetId;
    const say = (text, kind, replaces = false) => { note = { text, kind, scope: 'export', replaces }; };
    const readAsset = async () => {
      const view = readAssetView(await api.genAsset(assetId, signal), assetId);
      if (live() && !view) throw new ApiError('invalid_asset', '応答の形が想定と違います。');
      return view;
    };
    /** 別の画面で変更されていた: 渡さず、最新を取り込んで知らせる。自分の変更（sent）は別の画面の変更と取り違えない。false: 衝突ではない（そのまま進める） */
    const refreshOrConflict = async (latest) => {
      const own = sent.get(captured) === JSON.stringify(latest.operations);
      let refreshed = true;
      let result = { conflict: !own };
      try { result = await adopt(latest, { captured, signal, isLatest: () => requests.isLatest(id) }); } catch (error) { if (!(error instanceof ApiError)) console.error(error); refreshed = false; }
      if (!live() || result.stale) return 'gone';
      if (!result.conflict) return false;
      const again = refreshed && exportOffered(sizingOf(latest)) && !shownOf().previewStale;
      say(`${CONFLICT_TEXT}${refreshed ? '' : PREVIEW_FAILED}${EXPORT_NO_FILE}${again ? EXPORT_AGAIN : ''}`, 'warn'); // 読み上げは #ops-result の 1 か所だけ（トーストは出さない）
      return true;
    };
    try {
      const view = await readAsset();
      if (!live()) return;
      const shownToken = shownTokenOf(captured);
      if (view.updatedAt === baselineOf(captured) && (shownToken === null || view.version.token === shownToken) && captured.preview.token === view.version.token) {
        confirmed = view;
      } else {
        const out = await refreshOrConflict(view);
        if (out) return;
      }
      if (!exportOffered(sizingOf(view)) || shownOf().previewStale || shownOf().preview.token !== view.version.token) { say(view.exportable ? `${EXPORT_STALE_TEXT}${EXPORT_NO_FILE}${EXPORT_STALE_NEXT}` : `${exportBlockedText(view.blocking)}${EXPORT_NO_FILE}${exportBlockedNext(view.blocking)}`, 'error', true); return; }
      const file = await api.genModel(assetId, ext, view.version.token, signal);
      if (!live()) return;
      if (!file || !checkModelFile(file.bytes, ext)) throw new ApiError('invalid_file', 'ファイルの形が想定と違います。');
      // サーバーが実際にファイルを作った版が、確かめた版と違えば渡さない（応答に版が無い・形式違いも同じ。確かめられないものは渡さない）
      if (file.token !== view.version.token) throw new ApiError('invalid_file', 'ファイルの版を確かめられませんでした。');
      // 受け取る間に別の画面が変更していないか、渡す前に確かめる（版の token で。時刻・操作の一覧も併用）
      const after = await readAsset();
      if (!live()) return;
      if (after.version.token !== view.version.token || after.updatedAt !== view.updatedAt || JSON.stringify(after.operations) !== JSON.stringify(view.operations)) {
        if (await refreshOrConflict(after)) return;
        if (!live()) return;
        say(`${CONFLICT_TEXT}${EXPORT_NO_FILE}`, 'warn');
        return;
      }
      // 版の番号は、サーバーが作ったファイルと確かめた版（view = after と同じ token・名前）が、作品のある版と同じときだけ付ける
      const exportSeq = history(captured, view.version.token, view.name)?.exportSeq ?? null;
      const filename = exportSeq === null ? exportFileName(view.name, ext) : versionExportFileName(view.name, exportSeq, ext);
      delivering = true;
      const outcome = await deliver(filename, file.bytes, EXPORT_TYPES[ext]);
      delivering = false;
      if (!live()) return;
      say(outcome === 'cancelled' ? `書き出しをキャンセルしました。${EXPORT_NO_FILE}` : `${filename} を書き出しました（模擬の形。${sizedDimensions(view.dimensions)}${exportSeq === null ? '' : `。作品の v${exportSeq} と同じ形`}）。${GUARANTEE_TEXT}`, 'info');
    } catch (error) {
      if (!live() || (error instanceof ApiError && error.code === 'cancelled')) return;
      if (!(error instanceof ApiError)) console.error(error);
      const failed = exportFailure(error);
      if (failed.kind === 'gone') { state = 'unavailable'; failure = { text: failed.text, retry: false }; return; }
      if (error instanceof ApiError && error.code === 'conflict' && error.status === 409) {
        // サーバーが、確かめた版と違う（ファイルを作らなかった）と答えた。最新を取り込み、渡さずに知らせる
        let refreshed = true;
        let latest = null;
        try {
          latest = await readAsset();
          if (!live()) return;
          await adopt(latest, { captured, signal, isLatest: () => requests.isLatest(id) });
        } catch (e) {
          if (!live() || (e instanceof ApiError && e.code === 'cancelled')) return;
          if (!(e instanceof ApiError)) console.error(e);
          refreshed = false;
        }
        if (!live()) return;
        const again = refreshed && latest && exportOffered(sizingOf(latest)) && !shownOf().previewStale;
        say(`${CONFLICT_TEXT}${refreshed ? '' : PREVIEW_FAILED}${EXPORT_NO_FILE}${again ? EXPORT_AGAIN : ''}`, 'warn');
        return;
      }
      if (failed.kind === 'blocked') {
        // 422 の応答には理由（blocking）が入っていない。asset を取り直して、report.blocking から出す
        let reason = null;
        try {
          const again = readAssetView(await api.genAsset(assetId, signal), assetId);
          if (!live()) return;
          if (again) {
            reason = again.exportable ? null : again.blocking;
            try { await adopt(again, { captured, signal, isLatest: () => requests.isLatest(id) }); } catch (e) { if (!(e instanceof ApiError)) console.error(e); }
            if (!live()) return;
          }
        } catch (e) {
          if (!live() || (e instanceof ApiError && e.code === 'cancelled')) return;
          if (!(e instanceof ApiError)) console.error(e);
        }
        if (reason) say(`${exportBlockedText(reason)}${EXPORT_NO_FILE}${exportBlockedNext(reason)}`, 'error', true);
        else say(`書き出せませんでした。${EXPORT_NO_FILE}`, 'error');
        return;
      }
      say(failed.text, 'error');
    } finally {
      delivering = false;
      if (exporting === id) {
        exporting = null;
        if (open) render();
      }
    }
  }

  /**
   * 「この版に戻す」: まず資産の実際の状態を読み直して手元を新しくし（最新を見せて、確認が要るかを決めるため。読めなければ戻さない。他の画面の変更の上書きを防ぐのは、読み直しの結果が押した時点の版と違うときの早期の断りと、サーバーの 409）、
   * 版の操作の一覧を既存の PUT で入れ直す。いまの形が作品のどの版とも違う（保存していない加工がある）ときだけ、先に確認する。
   * 戻したあと、資産の版の token が版の token と一致したときだけ成功と言う。結果の文は履歴の欄の中に出す。
   */
  async function restoreVersion(seq) {
    const shown = shownOf();
    if (busy() || !confirmed || !open || shownOf() !== shown) return;
    // 土台の版は、押した時点の画面の版（最初の await・確認・読み直しの前に、ここで 1 回だけ読んで固定する）。このあと確認を出している間や読み直しの間に confirmed が新しい版に替わっても、差し替えない（サーバーは押した時点の版と違えば 409 で書かない）
    const pressedToken = /^[0-9a-f]{64}$/.test(confirmed.version?.token ?? '') ? confirmed.version.token : null;
    historyFocus = seq;
    reveal = true;
    let result = null;
    try {
      const stop = (text, kind = 'warn') => { if (state === 'rejected') state = 'ready'; if (state === 'ready') note = { text, kind, scope: 'restore', seq }; render(); };
      if (pressedToken === null) { stop(restoreNoTokenText(seq), 'error'); return; } // 版が分からなければ、読み直しも送信もしない（readAssetView が検証済みなので、いまは起きない経路）
      // 1. 手元を新しくする（確認の要否は、読み直した状態で決める）
      restoring = true;
      reading = true;
      restoreSeq = seq;
      render();
      let fresh;
      try { fresh = await refreshForRestore(shown); } finally { reading = false; }
      restoring = false;
      if (fresh === 'gone' || !open || shownOf() !== shown) return;
      if (fresh === 'failed') { stop(restoreUnreadText); return; }
      // 読み直しで、画面の版が押した時点の版（pressedToken）から替わっていたら、確認も PUT も出さずに断る（押した時点には無かった加工の確認を取っても、押した時点の版を土台にするので 409 になるだけ。新しい版には差し替えない）。
      // 画面は読み直しで最新を取り込み済みなので、追加の GET は不要。文は 409 のときと同じ（履歴の欄の中）。
      // restoreChangedText（その版が既に「いまの形」・行が無い）との使い分け: 版が替わっていれば、行の状態にかかわらず必ずこちらを先に出す（原因は別の画面の変更で、どちらも「戻していません」）。版が同じで行だけ無い・いまの形のときは restoreChangedText。
      if (confirmed && confirmed.version?.token !== pressedToken) { stop(`${CONFLICT_HEAD}${restoreDeclinedText(seq)}${RESTORE_CONFLICT_NEXT}`); return; }
      const find = () => (confirmed && open ? history(shown, confirmed.version.token, confirmed.name) : null);
      const pick = () => find()?.rows.find((row) => row.seq === seq && !row.broken && !row.current);
      const target = pick();
      if (!target) { stop(restoreChangedText); return; }
      // 2. 保存していない加工があれば確認する
      if (!find().rows.some((row) => row.current)) {
        restoring = true;
        render();
        let ok = false;
        try { ok = await confirm(restoreConfirmText(seq), `v${seq} の形に戻す`); } finally { restoring = false; }
        if (!ok || !open || shownOf() !== shown || !confirmed) { if (open) { reveal = false; render(); } return; }
        if (!pick() || busy()) { stop(restoreChangedText); return; }
      }
      clearErrors();
      result = await apply(target.operations, { label: `v${seq} の形に戻す操作`, done: `v${seq} の形に戻しました。`, restore: { seq, token: target.token }, baseToken: pressedToken });
    } finally {
      restoring = false;
      if (result !== 'unknown') { historyFocus = null; reveal = false; }
    }
  }

  /** 戻す前に、資産を GET して手元の状態を取り込む。'ok' | 'failed'（読めない・形が違う）| 'gone'（別の要求に替わった・閉じた）。 */
  async function refreshForRestore(shown) {
    const assetId = assetIdOf(shown);
    const id = begin();
    const signal = abort.signal;
    try {
      const view = readAssetView(await api.genAsset(assetId, signal), assetId);
      if (!requests.isLatest(id)) return 'gone';
      if (!view) return 'failed';
      const adopted = await adopt(view, { captured: shown, signal, isLatest: () => requests.isLatest(id) });
      return adopted.stale || !requests.isLatest(id) ? 'gone' : 'ok';
    } catch (error) {
      if (!requests.isLatest(id) || (error instanceof ApiError && error.code === 'cancelled')) return 'gone';
      if (!(error instanceof ApiError)) console.error(error);
      return 'failed';
    }
  }

  const ERROR_BOX = { size: ['ops-error', 'ops-to'], orient: ['ops-orient-error', 'ops-up'], repair: ['ops-repair-error', 'ops-step-clean'], flatten: ['ops-flatten-error', 'ops-depth'], drill: ['ops-drill-error', 'ops-drill-d'] };

  /** 入力欄の直下の理由。見える位置へ寄せる（パネルの本文は縦にスクロールする）。 */
  function showError(text, which = 'size') {
    const [boxId, fieldId] = ERROR_BOX[which];
    const box = $(boxId);
    const field = $(fieldId);
    box.hidden = !text;
    box.textContent = text ?? '';
    if (text) { field.setAttribute('aria-invalid', 'true'); box.scrollIntoView({ block: 'nearest' }); } else field.removeAttribute('aria-invalid');
  }
  const clearErrors = () => { for (const which of Object.keys(ERROR_BOX)) showError(null, which); };

  function addScale() {
    if (busy() || !confirmed) return;
    clearErrors();
    const entry = readSizeEntry($('ops-to').value);
    if (!entry.ok) { showError(entry.message); $('ops-to').focus({ preventScroll: true }); return; }
    const built = withScale(confirmed.operations, { axis: $('ops-axis').value, to: entry.value });
    if (!built.ok) { showError(built.message); return; }
    apply(built.operations, DONE.scale, 'scale');
  }

  function addOrient() {
    if (busy() || !confirmed) return;
    clearErrors();
    const up = $('ops-up').value;
    if (up === '+z') { showError(NOOP_ORIENT_TEXT, 'orient'); return; } // 何も変えない操作は、一覧に増やさない
    const built = withOrient(confirmed.operations, up);
    if (!built.ok) { showError(built.message, 'orient'); return; }
    apply(built.operations, DONE.orient, 'orient');
  }

  function addRepair() {
    if (busy() || !confirmed) return;
    clearErrors();
    const steps = REPAIR_STEPS.filter((step) => $(`ops-step-${step}`).checked);
    const built = withRepair(confirmed.operations, steps);
    if (!built.ok) { showError(built.message, 'repair'); return; }
    apply(built.operations, DONE.repair, 'repair');
  }

  async function addFlatten() {
    if (busy() || !confirmed) return;
    clearErrors();
    const entry = readMmEntry($('ops-depth').value, { name: '深さ', ...FLATTEN_RANGE });
    if (!entry.ok) { showError(entry.message, 'flatten'); $('ops-depth').focus({ preventScroll: true }); return; }
    const built = withFlatten(confirmed.operations, entry.value);
    if (!built.ok) { showError(built.message, 'flatten'); return; }
    // 押した時点の土台（資産・confirmed・版・送る一覧）を控える。確認の後も、この一覧とこの版で送る（作り直さない）
    const pin = pinConfirmed();
    // 高さの半分を超えて切り落とすときは、送る前に確認する（高さはサーバーの検査結果の寸法）
    const height = confirmed.dimensions[2];
    if (entry.value > height / 2) {
      const ok = await confirm(flattenConfirmText(height, entry.value), '切り落とす');
      if (!ok || !open) return;
      if (busy() || !confirmed) return;
      if (pinChanged(pin)) { holdNote(DONE.flatten, null); return; }
    }
    apply(built.operations, { ...DONE.flatten, baseToken: pin.token }, 'flatten');
  }

  function addDrill() {
    if (busy() || !confirmed) return;
    clearErrors();
    const axis = $('ops-drill-axis').value;
    const [nameA, nameB] = DRILL_OFFSET_AXES[axis] ?? ['', ''];
    const fields = [
      [$('ops-drill-a'), { name: offsetName(nameA), ...DRILL_OFFSET }, true],
      [$('ops-drill-b'), { name: offsetName(nameB), ...DRILL_OFFSET }, true],
      [$('ops-drill-d'), { name: '直径', ...DRILL_DIAMETER }, false],
    ];
    const values = [];
    for (const [input, spec, zeroIfEmpty] of fields) {
      const entry = readMmEntry(zeroIfEmpty && input.value.trim() === '' ? '0' : input.value, spec); // ずれの空欄は 0（真ん中）
      if (!entry.ok) { showError(entry.message, 'drill'); input.focus({ preventScroll: true }); return; }
      values.push(entry.value);
    }
    const built = withDrill(confirmed.operations, { axis, at: [values[0], values[1]], diameter: values[2] });
    if (!built.ok) { showError(built.message, 'drill'); return; }
    apply(built.operations, DONE.drill, 'drill');
  }

  function renderDrillAxes() {
    const [a, b] = DRILL_OFFSET_AXES[$('ops-drill-axis').value] ?? ['', ''];
    $('ops-drill-a-name').textContent = `${offsetName(a)}（mm）`;
    $('ops-drill-b-name').textContent = `${offsetName(b)}（mm）`;
  }

  function undo(build, kind) {
    if (busy() || !confirmed) return;
    const built = build(confirmed.operations);
    if (!built.ok) { note = { text: built.message, kind: 'warn' }; render(); return; }
    clearErrors();
    apply(built.operations, DONE[kind]);
  }

  /** 押した時点の土台（表示中の資産・confirmed の参照・版）を控える。確認ダイアログの前に呼ぶ。 */
  function pinConfirmed() {
    return { assetId: assetIdOf(shownOf()), view: confirmed, token: confirmed.version?.token };
  }
  /** 確認の間に、表示中の資産または confirmed（参照か版）が替わったか。 */
  const pinChanged = (pin) => !confirmed || assetIdOf(shownOf()) !== pin.assetId || confirmed !== pin.view || confirmed.version?.token !== pin.token;
  /** 替わっていたら何も送らず、確かめ直しを求める固定の文を本文に出す（自動の再送・再確認はしない）。 */
  function holdNote(done, target) {
    clearErrors();
    scrollTarget = target;
    note = { text: heldText(done.held), kind: 'warn' };
    render();
  }

  /** 元の形に戻す: 操作が 2 件以上なら、消える件数を示して確認する。1 件なら確認しない。確認の後も、押した時点の一覧・版で送る。 */
  async function resetAll() {
    if (busy() || !confirmed) return;
    const built = cleared(confirmed.operations);
    if (!built.ok) { note = { text: built.message, kind: 'warn' }; render(); return; }
    const pin = pinConfirmed();
    const count = confirmed.operations.length;
    if (count >= 2) {
      const ok = await confirm(resetConfirmText(count), '元の形に戻す');
      if (!ok || !open) return;
      if (busy() || !confirmed) return;
      if (pinChanged(pin)) { holdNote(DONE.reset, 'undo'); return; }
    }
    clearErrors();
    apply(built.operations, { ...DONE.reset, baseToken: pin.token });
  }

  function openPanel() {
    const shown = shownOf();
    if (open || !shown) return;
    open = true;
    sameLost.delete(assetIdOf(shown)); // 開き直したので、状態は画面が見せる
    opener = document.activeElement;
    confirmed = null;
    state = 'loading';
    note = null;
    failure = null;
    expectedAfter = null;
    declinedNote = null;
    scrollTarget = null;
    exporting = null;
    saving = null;
    restate = null;
    differsMark = null;
    resolve = null;
    justCut = null;
    verifyReveal = true; // 印があって操作が出るなら、注意の欄まで送る（開き直しただけでは何も送らない）
    // 「作品なし」は、開くたびに読み直す（別の画面で保存されているかもしれない）。保存の途中で閉じたときは、作品があっても読み直す（閉じている間に版が増えたかもしれない）
    if ((shown.work && shown.work.id === null) || unsure.has(assetIdOf(shown))) shown.work = undefined;
    clearErrors(); // 「不確か」の印は、ここでは外さない（保存先を読めて事実が分かったときだけ外す）
    root.hidden = false;
    onOpen();
    render();
    $('ops-title').focus({ preventScroll: true });
    load({ recheck: true }).finally(rehydrateWork); // パネルを開く（開き直す）のは利用者の明示的な操作。履歴の読み直しは、形の取得の結果（note を書き換える）が済んでから
  }

  /**
   * 履歴を持たない保存先（保存・確かめる・再送の応答から組み立てたもの。id があり、壊れた印でなく、versions が配列でない）を、パネルを開くたびに 1 回だけ読み直す。
   * 失敗しても、組み立てた保存先（版番号・token）は捨てない（保存のボタンも版番号も保ち、次に開くとまた試す）。保存・書き出しなどの操作中は読まない。
   */
  async function rehydrateWork() {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    const built = captured?.work;
    if (!assetId || !open || saving !== null || !isObject(built) || typeof built.id !== 'string' || built.broken || Array.isArray(built.versions)) return;
    const id = workRequests.begin();
    workAbort?.abort();
    workAbort = new AbortController();
    const signal = workAbort.signal;
    const live = () => workRequests.isLatest(id) && open && shownOf() === captured && captured.work === built && saving === null;
    let fresh = null;
    try { fresh = await works.loadById(api, built.id, assetId, signal); } catch (e) { if (!(e instanceof ApiError)) console.error(e); }
    if (!live()) return;
    if (fresh) {
      captured.work = fresh;
      noteWork(assetId, fresh);
      onShown(captured);
    } else if (note === null) note = { text: HISTORY_UNREAD_TEXT, kind: 'warn', scope: 'save' };
    render();
  }

  /** 閉じる。force: 設計に戻るときなど、通信中でも閉じる。パネルが開いていなくても、進行中の要求（結果を見せ直したときの確認など）の応答は捨てる。 */
  function closePanel({ force = false } = {}) {
    if (open && exporting !== null && !delivering) notify(EXPORT_ABORTED); // 書き出し中に閉じた: 渡していないことを知らせる（あとから届く応答では渡さない）
    if (open && saving !== null && checkingSame()) { const sid = assetIdOf(shownOf()); if (sid) sameLost.add(sid); }
    if (open && saving !== null && verifying() && verifyingResend) { const rid = assetIdOf(shownOf()); if (rid) resendUnknown.add(rid); }
    if (open && saving !== null) { if (savingSend) markUnsure(savingSend.assetId, savingSend.send, 'closed', savingSend.restate); if (verifying()) notify((verifyingResend ? works?.RESTATE_TEXT.resendClosed : works?.RESTATE_TEXT.verifyClosed) ?? '', 'caution'); else if (checkingSame()) notify(works?.RESTATE_TEXT.sameClosed ?? '', 'caution'); else notify(works?.SAVE_TEXT_SET.closedWhileSaving ?? ''); } // 保存中に閉じた: 応答は捨てる。保存できたかは分からない（開き直して保存を押しても版は重複しない）
    if (resolve === 'resolving') { const id = assetIdOf(shownOf()); if (id) unread.add(id); } // 読み込み中に閉じた: 読めていないまま。資産に結び付けて覚える（resolve は次の形へ漏らさないため null に戻す）
    if (force) { resolve = null; exporting = null; saving = null; restate = null; requests.invalidate(); abort?.abort(); workRequests.invalidate(); workAbort?.abort(); }
    if (!open || (state === 'applying' && !force)) return false;
    open = false;
    restate = null; // 案内は、パネルを閉じたら捨てる
    differsMark = null;
    justCut = null;
    verifyReveal = false;
    exporting = null; // 書き出し中なら、あとから届く応答では渡さない（live が open を見る）
    saving = null;
    requests.invalidate();
    abort?.abort();
    workRequests.invalidate();
    workAbort?.abort();
    root.hidden = true;
    onClose();
    const target = opener;
    opener = null;
    if (!force) (target?.isConnected && target.offsetParent ? target : $('gen-ops')).focus({ preventScroll: true });
    return true;
  }

  /**
   * 結果をもう一度表示するたびに、asset を GET し直す。updatedAt が手元と違えば、別の画面で変更されたものとして最新を表示する。
   * 通信できなければ何もしない（表示は変えない。パネルを開けば、あらためて確かめる）。
   * 応答が届いたとき、表示中の結果が要求を出したときと違えば（別の生成結果に替わっていれば）、何も書かない。
   */
  async function syncOnShow() {
    const captured = shownOf();
    const assetId = assetIdOf(captured);
    if (!assetId || open) return;
    const id = begin();
    const signal = abort.signal;
    try {
      const view = readAssetView(await api.genAsset(assetId, signal), assetId);
      if (!view || !requests.isLatest(id)) return;
      const result = await adopt(view, { captured, signal, isLatest: () => requests.isLatest(id) });
      if (!result.stale && requests.isLatest(id) && result.conflict) notify(CONFLICT_TEXT);
    } catch (error) {
      if (!(error instanceof ApiError)) console.error(error);
    }
  }

  $('gen-ops').addEventListener('click', openPanel);
  $('close-ops').addEventListener('click', () => { if ($('close-ops').getAttribute('aria-disabled') !== 'true') closePanel(); });
  $('ops-add-scale').addEventListener('click', addScale);
  $('ops-add-orient').addEventListener('click', addOrient);
  $('ops-add-repair').addEventListener('click', addRepair);
  $('ops-add-flatten').addEventListener('click', addFlatten);
  $('ops-add-drill').addEventListener('click', addDrill);
  $('ops-kind').addEventListener('change', () => { clearErrors(); if (confirmed) renderAdd(confirmed); });
  $('ops-drill-axis').addEventListener('change', () => { showError(null, 'drill'); renderDrillAxes(); });
  for (const [id, which] of [['ops-depth', 'flatten'], ['ops-drill-a', 'drill'], ['ops-drill-b', 'drill'], ['ops-drill-d', 'drill']]) $(id).addEventListener('input', () => showError(null, which));
  for (const step of REPAIR_STEPS) $(`ops-step-${step}`).addEventListener('change', () => showError(null, 'repair'));
  $('ops-depth').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); addFlatten(); } });
  for (const id of ['ops-drill-a', 'ops-drill-b', 'ops-drill-d']) $(id).addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); addDrill(); } });
  renderDrillAxes();
  $('ops-undo').addEventListener('click', () => { if ($('ops-undo').getAttribute('aria-disabled') !== 'true') undo(withoutLast, 'undo'); });
  $('ops-reset').addEventListener('click', () => { if ($('ops-reset').getAttribute('aria-disabled') !== 'true') resetAll(); });
  $('ops-export-stl').addEventListener('click', () => { if ($('ops-export-stl').getAttribute('aria-disabled') !== 'true') exportModel('stl'); });
  $('ops-export-glb').addEventListener('click', () => { if ($('ops-export-glb').getAttribute('aria-disabled') !== 'true') exportModel('glb'); });
  $('ops-work-save').addEventListener('click', () => { if ($('ops-work-save').getAttribute('aria-disabled') !== 'true') saveToWork(); });
  $('ops-restate-go').addEventListener('click', (event) => {
    if ($('ops-restate-go').getAttribute('aria-disabled') === 'true') return;
    // 確かめ直しの直後は、キーボードの押しっぱなし・連打が、フォーカスの移った先のボタンを押さないようにする（キーボード由来の click だけ。タップは通す）
    if (event.detail === 0 && restate !== null && Date.now() < restate.armedAt) { note = { text: works.RESTATE_TEXT.pressAgain, kind: 'info', scope: 'save', dup: true, droppedSeq: restate.offer.seq }; render(); return; } // 黙って無視しない: 読み上げ（#ops-result）で「もう一度押すと保存します」と言う
    saveToWork({ again: true });
  });
  $('ops-restate-go').addEventListener('keydown', (event) => { if (event.repeat) event.preventDefault(); });
  $('ops-verify-go').addEventListener('click', () => { if ($('ops-verify-go').getAttribute('aria-disabled') !== 'true') verifyRestate(); });
  $('ops-verify-go').addEventListener('keydown', (event) => { if (event.repeat) event.preventDefault(); }); // 押しっぱなしで 2 回送らない
  $('ops-same-go').addEventListener('click', () => { if ($('ops-same-go').getAttribute('aria-disabled') !== 'true') { const f = sameTarget(); if (f) saveToWork({ same: f }); } });
  $('ops-same-go').addEventListener('keydown', (event) => { if (event.repeat) event.preventDefault(); }); // 押しっぱなしで 2 回送らない
  $('ops-restate-cancel').addEventListener('click', () => { if ($('ops-restate-cancel').getAttribute('aria-disabled') !== 'true') { restate = null; render(); } });
  $('ops-restate-recheck').addEventListener('click', () => { if ($('ops-restate-recheck').getAttribute('aria-disabled') !== 'true') load({ recheck: true }); });
  $('ops-work-recheck').addEventListener('click', () => {
    if ($('ops-work-recheck').getAttribute('aria-disabled') === 'true') return;
    if (resolve === 'failed' && !shownOf()?.previewStale && confirmed?.version.state === 'confirmed') resolveWork({ force: true }); // 保存先だけ読み直す
    else load({ recheck: true });
  });
  $('ops-history-list').addEventListener('click', (event) => {
    const button = event.target.closest?.('button[data-seq]');
    if (button && button.getAttribute('aria-disabled') !== 'true') restoreVersion(Number(button.dataset.seq));
  });
  $('ops-retry').addEventListener('click', () => load({ recheck: true })); // 「もう一度確かめる」は利用者の明示的な操作
  $('ops-export-retry').addEventListener('click', () => { if ($('ops-export-retry').getAttribute('aria-disabled') !== 'true') load({ recheck: true }); });
  $('ops-to').addEventListener('input', () => showError(null));
  $('ops-up').addEventListener('change', () => showError(null, 'orient'));
  $('ops-to').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); addScale(); } });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); closePanel(); }
  });

  return {
    isOpen: () => open,
    /** 保存先と書き出しの文に使う、保存の欄の状態（ドック・ステージの文用）。 */
    saveStanding: () => standing(),
    /** 保存の途中（または途中で閉じたまま・応答のあと確かめられないまま）で、保存できたか分からない。'closed' | 'unsure' | null。設計に戻る通知で「保存していません」と言い切らないために使う。 */
    /** 「いまの確認結果と同じか確かめる」の送信中か（設計に戻る通知で、結果が分からないことを言う）。 */
    sameChecking: () => checkingSame() || sameLost.has(assetIdOf(shownOf())),
    /** 設計に戻る通知で伝えたら、その資産の「確かめている途中で閉じた」の覚えを捨てる。 */
    sameForget: () => { const sid = assetIdOf(shownOf()); if (sid) sameLost.delete(sid); },
    saveUnsure: () => (saving !== null && !verifying() && !checkingSame() ? 'closed' : (unsure.get(assetIdOf(shownOf())) ?? []).at(-1)?.why ?? null),
    /** 再保存の通信断のあとの未確定の印が、表示中の資産の最後の印なら、その状態（'verify' | 'pending' | 'unread' | 'none'）。無ければ null。設計に戻る通知で、どの保存の話か・開くと出る操作を言うために使う（出せない操作は約束しない）。 */
    takeLost: () => takeLost(assetIdOf(shownOf())), // quiet でない設計に戻る通知だけが呼ぶ。 確かめる手段がなくなって印を外した事実の文を、設計に戻る通知で 1 回だけ取り出す（無ければ ''）
    saveUnsureRestate: () => {
      if (!(saving === null || verifying())) return null;
      const shown = shownOf();
      const last = (unsure.get(assetIdOf(shown)) ?? []).at(-1);
      if (!(last?.why === 'unsure' && last.restate)) return null;
      const w = shown?.work;
      if (!isObject(w) || w.id === null) return 'unread'; // 作品を読めていない（開くと読み直す）
      if ((verifying() && verifyingResend) || resendUnknown.has(assetIdOf(shown))) return 'unread'; // 再送の送信中（閉じたあとを含む）: 押す前に読んだ作品（v(N) のまま）は、届いたかどうかの根拠にならない（開くと読み直す）
      if (w.broken === true || shown.previewStale === true || shown.preview?.token !== last.restate.token) return 'none';
      if (works.restateVerifiable(last.restate, w)) return 'verify'; // 開くと「確かめる」が出る
      if (works.restatePending(last.restate, w)) return 'pending'; // 開くと「いまの確認結果で保存」が出る
      return 'none'; // 開いても確かめる・再送を出せない（最新が v(N+2) 以降は印を外して事実を 1 回言うので、ここには来ない）。操作も手段も約束しない
    },
    /** 保存先を読んでいる途中・読み込みに失敗したまま（作品に保存されているかを確かめられていない）。設計に戻る通知で「保存していません」と言い切らないために使う。資産 ID に結び付けて覚える（同じ形を見せ直しても残り、その資産の保存先を読めたときに消える。別の形には持ち越さない。ページ内だけ）。 */
    saveTargetUnread: () => {
      if (resolve !== null) return true;
      const shown = shownOf();
      const id = assetIdOf(shown);
      if (id && shown?.work != null) { noteWork(id, shown.work); return false; } // 保存先が分かっている（作品の行から開いたときなど、解決を経ずに分かる場合。{ id: null } は「作品なし」と読めたとき）: 読めた扱い
      if (id && shown.job == null) return true; // このページで作った形ではない（生成一覧から開いた）のに、保存先をまだ確かめていない: 前のページや別の端末で保存されているかもしれないので言い切らない
      return id ? unread.has(id) || known.has(id) : shown != null; // 資産 ID を取れない形は、確かめられないので言い切らない
    },
    close: closePanel,
    syncOnShow,
    /** テスト・診断用（保存はしない）。 */
    snapshot: () => ({ open, state, operations: confirmed ? confirmed.operations.length : null }),
  };
}
