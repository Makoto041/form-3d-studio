// メッシュアセット: 外部（自由造形の生成モデルや有料サービス）で作られたメッシュを表すデータ型。
//
// パラメトリックな設計データ（shared/spec.js の version 1、shared/model の version 2）とは別の型で、
// 「数値で直せる設計」ではない。直せるのは、元のメッシュに対する決定論的な操作（向き・大きさ・修復・
// 底面の平坦化・貫通穴）だけで、その操作の一覧を持つ。元のメッシュ（original）は書き換えず、
// 表示・書き出しのたびに操作を順に適用する。
//   - 大きさ・向き・加工を変えても、AI や生成をやり直さない（操作の一覧を変えるだけ）。
//   - 取り消しは、操作を一覧から外すだけで必ず元に戻る。
//   - どこで・何から・いくらで作られたか（source）と、元のファイルの同一性（original.sha256）を記録する。

import { COLORS, MATERIALS, NAME_MAX, PROMPT_MAX } from '../spec.js';
import { TIER_IDS } from '../gen/providers.js';
import { checkMesh, checkStoredPrecision, meshIssues } from './check.js';
import { MESH_FORMATS } from './formats.js';
import { SELF_INTERSECT_MAX_PAIRS, SELF_INTERSECT_MAX_TRIANGLES, SELF_INTERSECT_MAX_VERTICES } from './intersect.js';
import { HOLE_EDGES, REPAIR_STEPS, repairMesh, suggestRepair } from './repair.js';
import { acceptedAsSolid, drillHole, flattenBase } from './solid.js';
import { STORED_COORDINATES } from '../geometry/export.js';

export const ASSET_FORMAT = 'form-mesh-asset';
export const ASSET_VERSION = 1;
export const OPERATIONS_MAX = 16;
/** 大きさを合わせるときの目標の範囲 (mm)。 */
export const SIZE_RANGE = Object.freeze({ min: 5, max: 1000 });
export const STRETCH_RANGE = Object.freeze({ min: 0.2, max: 5 });
/** 底を切り落とす高さ (mm)、穴の直径 (mm)、穴の位置のずれ (mm) の範囲。 */
export const FLATTEN_RANGE = Object.freeze({ min: 0.2, max: 50 });
export const DRILL_DIAMETER = Object.freeze({ min: 1, max: 100 });
export const DRILL_OFFSET = Object.freeze({ min: -500, max: 500 });
/**
 * 重い操作の件数の上限。修復は面の数に比例する処理を何度も行い、平坦化・穴あけは 1 件ごとに形状カーネルの集合演算と
 * 結果の検査をやり直す。40 万面の形では 1 件あたり数秒かかる（実測は docs/architecture.md の 20 章）。
 * 修復は手順をまとめて 1 件で選べ、平坦化は 2 度に分ける意味が無いので、どちらも 1 件まで。
 */
export const HEAVY_OPERATIONS = Object.freeze({ repair: 1, flatten: 1, drill: 8 });
/**
 * 平均の厚みの目安 (2 × 体積 ÷ 表面積) の下限 (mm)。ノズル 1 本ぶん（0.4mm、一般的なノズル径）より薄い形は、
 * 線 1 本の幅も出せないので書き出させない。十分に広い板なら厚みそのもの、球なら直径の 1/3 になる。
 * これは平均の目安で、厳密な肉厚ではない（一部だけ薄い形は通る）。肉厚そのものは未検証のまま。
 */
export const MIN_MEAN_THICKNESS = 0.4;
/** mm で指定する加工。大きさ（scale）が決まったあとでだけ使え、そのあとに大きさは変えられない。 */
const MM_OPS = ['flatten', 'drill'];
const OPS = ['orient', 'scale', 'stretch', 'repair', 'flatten', 'drill'];

const AXES = ['x', 'y', 'z'];
const UPS = ['+x', '-x', '+y', '-y', '+z', '-z'];
const HEX = /^#[0-9a-f]{6}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export const isMeshAsset = (value) => value !== null && typeof value === 'object' && value.format === ASSET_FORMAT;

const only = (object, keys, where) => {
  if (object === null || typeof object !== 'object' || Array.isArray(object)) return `${where} はオブジェクトで指定します。`;
  for (const key of Object.keys(object)) if (!keys.includes(key)) return `${where} に未知の項目があります: ${key}`;
  return null;
};
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

/** 操作 1 つを検証して、正規化した形で返す。 */
function readOperation(input, index) {
  const where = `operations[${index}]`;
  if (input === null || typeof input !== 'object') return { message: `${where} が不正です。` };
  if (input.op === 'orient') {
    // 元のメッシュのどの向きを「上」にするか。+z はそのまま。
    const problem = only(input, ['op', 'up'], where);
    if (problem) return { message: problem };
    if (!UPS.includes(input.up)) return { message: `${where}.up は ${UPS.join(' / ')} のいずれかです。` };
    return { value: { op: 'orient', up: input.up } };
  }
  if (input.op === 'scale') {
    // 形を保ったまま（等倍率で）、指定した向きの外寸を to (mm) に合わせる。longest は最も長い向き。
    const problem = only(input, ['op', 'axis', 'to'], where);
    if (problem) return { message: problem };
    if (![...AXES, 'longest'].includes(input.axis)) return { message: `${where}.axis は x / y / z / longest のいずれかです。` };
    if (!finite(input.to) || input.to < SIZE_RANGE.min || input.to > SIZE_RANGE.max) return { message: `${where}.to は ${SIZE_RANGE.min}〜${SIZE_RANGE.max} mm です。` };
    return { value: { op: 'scale', axis: input.axis, to: Math.round(input.to * 10) / 10 } };
  }
  if (input.op === 'stretch') {
    // 向きごとの倍率（形の比率が変わる）。
    const problem = only(input, ['op', 'factors'], where);
    if (problem) return { message: problem };
    if (!Array.isArray(input.factors) || input.factors.length !== 3 || input.factors.some((n) => !finite(n) || n < STRETCH_RANGE.min || n > STRETCH_RANGE.max)) {
      return { message: `${where}.factors は ${STRETCH_RANGE.min}〜${STRETCH_RANGE.max} の倍率 3 つです。` };
    }
    return { value: { op: 'stretch', factors: input.factors.map((n) => Math.round(n * 1000) / 1000) } };
  }
  if (input.op === 'repair') {
    // 面のつながりの修復。手順は閉じた集合から選び、適用の順序は固定（repair.js）。
    const problem = only(input, ['op', 'steps', 'holeEdges'], where);
    if (problem) return { message: problem };
    if (!Array.isArray(input.steps) || input.steps.length === 0 || input.steps.some((step) => !REPAIR_STEPS.includes(step)) || new Set(input.steps).size !== input.steps.length) {
      return { message: `${where}.steps は ${REPAIR_STEPS.join(' / ')} から重複なく 1 つ以上選びます。` };
    }
    const holeEdges = input.holeEdges ?? HOLE_EDGES.default;
    if (!Number.isInteger(holeEdges) || holeEdges < HOLE_EDGES.min || holeEdges > HOLE_EDGES.max) return { message: `${where}.holeEdges は ${HOLE_EDGES.min}〜${HOLE_EDGES.max} の整数です。` };
    return { value: { op: 'repair', steps: REPAIR_STEPS.filter((step) => input.steps.includes(step)), holeEdges } };
  }
  if (input.op === 'flatten') {
    // 底を depth (mm) だけ切り落として、平らな接地面を作る。
    const problem = only(input, ['op', 'depth'], where);
    if (problem) return { message: problem };
    if (!finite(input.depth) || input.depth < FLATTEN_RANGE.min || input.depth > FLATTEN_RANGE.max) return { message: `${where}.depth は ${FLATTEN_RANGE.min}〜${FLATTEN_RANGE.max} mm です。` };
    return { value: { op: 'flatten', depth: Math.round(input.depth * 10) / 10 } };
  }
  if (input.op === 'drill') {
    // axis の向きに貫通する丸穴。at は外寸の中心からのずれ (mm)。
    const problem = only(input, ['op', 'axis', 'at', 'diameter'], where);
    if (problem) return { message: problem };
    if (!AXES.includes(input.axis)) return { message: `${where}.axis は x / y / z のいずれかです。` };
    if (!Array.isArray(input.at) || input.at.length !== 2 || input.at.some((n) => !finite(n) || n < DRILL_OFFSET.min || n > DRILL_OFFSET.max)) {
      return { message: `${where}.at は ${DRILL_OFFSET.min}〜${DRILL_OFFSET.max} mm のずれ 2 つです。` };
    }
    if (!finite(input.diameter) || input.diameter < DRILL_DIAMETER.min || input.diameter > DRILL_DIAMETER.max) return { message: `${where}.diameter は ${DRILL_DIAMETER.min}〜${DRILL_DIAMETER.max} mm です。` };
    return { value: { op: 'drill', axis: input.axis, at: input.at.map((n) => Math.round(n * 10) / 10 + 0), diameter: Math.round(input.diameter * 10) / 10 } };
  }
  return { message: `${where}.op は ${OPS.join(' / ')} のいずれかです。` };
}

export function validateOperations(input) {
  if (!Array.isArray(input) || input.length > OPERATIONS_MAX) return { ok: false, message: `operations は ${OPERATIONS_MAX} 件までの配列です。` };
  const operations = [];
  for (let i = 0; i < input.length; i++) {
    const result = readOperation(input[i], i);
    if (result.message) return { ok: false, message: result.message };
    operations.push(result.value);
  }
  const LABELS = { repair: '修復', flatten: '底面の平坦化', drill: '穴あけ' };
  for (const [op, limit] of Object.entries(HEAVY_OPERATIONS)) {
    const count = operations.filter((operation) => operation.op === op).length;
    if (count > limit) {
      return { ok: false, message: `${LABELS[op]}は ${limit} 件までです（${count} 件あります）。操作を変えるたびに元のメッシュから適用し直すため、大きなメッシュでは 1 件ごとに数秒かかります。${op === 'repair' ? '修復の手順は 1 件の中でまとめて選べます。' : ''}` };
    }
  }
  // 修復は大きさを決める前に。修復は破片を取り除いたり面を捨てたりして外寸を変えることがあるので、
  // scale のあとに置くと、指定した大きさ（mm）が守られない。
  const firstScale = operations.findIndex((operation) => operation.op === 'scale');
  const lateRepair = operations.findIndex((operation, index) => operation.op === 'repair' && firstScale !== -1 && index > firstScale);
  if (lateRepair !== -1) return { ok: false, message: `operations[${lateRepair}]: 修復は大きさ（scale）より前に置いてください（修復で破片を取り除くと外寸が変わり、指定した大きさが守られないため）。` };
  // mm で指定する加工は、大きさが決まってから。加工のあとで大きさを変えると、穴の直径などの数字が嘘になるので認めない。
  const firstMm = operations.findIndex((operation) => MM_OPS.includes(operation.op));
  if (firstMm !== -1) {
    if (!operations.slice(0, firstMm).some((operation) => operation.op === 'scale')) {
      return { ok: false, message: `operations[${firstMm}]: 平坦化・穴あけは mm で指定するため、先に大きさ（scale）を決めてください。` };
    }
    const resized = operations.findIndex((operation, index) => index > firstMm && (operation.op === 'scale' || operation.op === 'stretch'));
    if (resized !== -1) return { ok: false, message: `operations[${resized}]: 平坦化・穴あけのあとで大きさを変えることはできません（大きさの操作を先に置いてください）。` };
  }
  return { ok: true, operations };
}

/**
 * アセットの文書を検証する。未知のキー・型違い・範囲外は全体を拒否する。
 * @returns {{ok: true, asset: object} | {ok: false, message: string}}
 */
export function validateAsset(input) {
  const fail = (message) => ({ ok: false, message });
  let problem = only(input, ['format', 'version', 'name', 'material', 'color', 'source', 'original', 'operations'], 'アセット');
  if (problem) return fail(problem);
  if (input.format !== ASSET_FORMAT || input.version !== ASSET_VERSION) return fail('対応していないアセットの形式です。');
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > NAME_MAX || CONTROL.test(input.name)) return fail(`name は 1〜${NAME_MAX} 文字です。`);
  if (!Object.hasOwn(MATERIALS, input.material)) return fail('material が不正です。');
  if (typeof input.color !== 'string' || !HEX.test(input.color)) return fail('color は #rrggbb です。');

  const source = input.source;
  problem = only(source, ['tier', 'provider', 'model', 'mock', 'prompt', 'image', 'jobId', 'createdAt', 'costUsd', 'license'], 'source');
  if (problem) return fail(problem);
  if (!TIER_IDS.includes(source.tier) || source.tier === 'precision') return fail('source.tier は creative か ultra です。');
  for (const key of ['provider', 'model', 'jobId']) {
    if (typeof source[key] !== 'string' || !source[key] || source[key].length > 80 || CONTROL.test(source[key])) return fail(`source.${key} が不正です。`);
  }
  if (typeof source.mock !== 'boolean' || typeof source.image !== 'boolean') return fail('source.mock / source.image は真偽値です。');
  if (typeof source.prompt !== 'string' || source.prompt.length > PROMPT_MAX) return fail('source.prompt が不正です。');
  if (typeof source.createdAt !== 'string' || Number.isNaN(Date.parse(source.createdAt)) || source.createdAt.length > 40) return fail('source.createdAt が不正です。');
  if (!finite(source.costUsd) || source.costUsd < 0) return fail('source.costUsd が不正です。');
  if (source.license !== null && (typeof source.license !== 'string' || source.license.length > 200 || CONTROL.test(source.license))) return fail('source.license が不正です。');

  const original = input.original;
  problem = only(original, ['sha256', 'format', 'bytes', 'vertices', 'triangles', 'size'], 'original');
  if (problem) return fail(problem);
  if (typeof original.sha256 !== 'string' || !SHA256.test(original.sha256)) return fail('original.sha256 が不正です。');
  if (!MESH_FORMATS.includes(original.format)) return fail('original.format が不正です。');
  for (const key of ['bytes', 'vertices', 'triangles']) if (!Number.isInteger(original[key]) || original[key] <= 0) return fail(`original.${key} が不正です。`);
  if (!Array.isArray(original.size) || original.size.length !== 3 || original.size.some((n) => !finite(n) || n < 0)) return fail('original.size が不正です。');

  const operations = validateOperations(input.operations);
  if (!operations.ok) return fail(operations.message);
  return {
    ok: true,
    asset: {
      format: ASSET_FORMAT,
      version: ASSET_VERSION,
      name: input.name.trim(),
      material: input.material,
      color: input.color,
      source: { tier: source.tier, provider: source.provider, model: source.model, mock: source.mock, prompt: source.prompt, image: source.image, jobId: source.jobId, createdAt: source.createdAt, costUsd: source.costUsd, license: source.license },
      original: { sha256: original.sha256, format: original.format, bytes: original.bytes, vertices: original.vertices, triangles: original.triangles, size: [...original.size] },
      operations: operations.operations,
    },
  };
}

// ---------------------------------------------------------------- 操作の適用（決定論的。AI は関与しない）

const bounds = (v) => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of v) {
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  return { min, max, size: max.map((value, k) => value - min[k]) };
};

// 「上」にする向きごとの回転（どれも行列式 +1 の回転なので、面の向きは変わらない）。
const ORIENT = {
  '+z': (p) => [p[0], p[1], p[2]],
  '-z': (p) => [p[0], -p[1], -p[2]],
  '+y': (p) => [p[0], -p[2], p[1]],
  '-y': (p) => [p[0], p[2], -p[1]],
  '+x': (p) => [-p[2], p[1], p[0]],
  '-x': (p) => [p[2], p[1], -p[0]],
};

const round = (n) => Math.round(n * 100) / 100;
const roundDetail = (detail) => Object.fromEntries(Object.entries(detail).map(([key, value]) => [key, typeof value === 'number' && !Number.isInteger(value) ? round(value) : value]));

/**
 * 元のメッシュに操作を順に適用し、最後に造形面へ置く（底を z = 0、XY の中心を原点にそろえる）。
 * 元のメッシュは変更しない。平坦化・穴あけは形状カーネルを使う（先に loadKernel() が必要）。
 * steps は操作ごとの適用前後の外寸と、修復・加工では「何がどれだけ変わったか」（detail）。
 * @returns {{mesh: {v: number[][], f: number[][]}, steps: Array<{op: string, before: number[], after: number[], detail?: object}>}}
 */
export function applyOperations(original, operations) {
  let v = original.v.map((p) => [p[0], p[1], p[2]]);
  let f = original.f.map((t) => [t[0], t[1], t[2]]);
  const steps = [];
  let known = null; // 直前の加工の結果の検査（同じメッシュをもう一度検査しない）
  for (const operation of operations) {
    const before = bounds(v).size;
    let detail = null;
    const check = known;
    known = null;
    if (operation.op === 'orient') {
      v = v.map(ORIENT[operation.up]);
    } else if (operation.op === 'scale') {
      const k = operation.axis === 'longest' ? before.indexOf(Math.max(...before)) : AXES.indexOf(operation.axis);
      if (!(before[k] > 0)) throw new Error('大きさが 0 の向きを基準にして、大きさを合わせることはできません。');
      const factor = operation.to / before[k];
      v = v.map((p) => [p[0] * factor, p[1] * factor, p[2] * factor]);
    } else if (operation.op === 'stretch') {
      const [sx, sy, sz] = operation.factors;
      v = v.map((p) => [p[0] * sx, p[1] * sy, p[2] * sz]);
    } else {
      // 修復・加工の前に、外接直方体の中心を原点へ移す。原点から離れた入力では、座標の丸め（カーネルの float32、検査の体積の
      // 桁落ち）で加工の寸法が消えたり判定が狂ったりするため。最後に造形面へ置き直すので、結果の位置・外寸には影響しない
      // （平坦化・穴あけは solid.js でも同じように移してからカーネルへ渡す。直接呼ばれる場合のため）。
      const { min, max } = bounds(v);
      const centre = min.map((value, k) => (value + max[k]) / 2);
      v = v.map((p) => [p[0] - centre[0], p[1] - centre[1], p[2] - centre[2]]);
      const result = operation.op === 'repair' ? repairMesh({ v, f }, operation)
        : operation.op === 'flatten' ? flattenBase({ v, f }, operation.depth, { check })
          : drillHole({ v, f }, operation, { check });
      ({ v, f } = result.mesh);
      detail = result.detail;
      known = result.check ?? null;
    }
    steps.push({ op: operation.op, before: before.map(round), after: bounds(v).size.map(round), ...(detail ? { detail: roundDetail(detail) } : {}) });
  }
  const { min, max } = bounds(v);
  const shift = [-(min[0] + max[0]) / 2, -(min[1] + max[1]) / 2, -min[2]];
  v = v.map((p) => [p[0] + shift[0], p[1] + shift[1], p[2] + shift[2]]);
  return { mesh: { v, f }, steps };
}

/** 大きさを mm に合わせる操作が入っているか（入っていなければ、外寸の数字は mm として信用できない）。 */
export const hasSizing = (operations) => operations.some((operation) => operation.op === 'scale');

/**
 * 操作を適用したあとのメッシュの検査結果（実測）。設計データの品質レポートとは別物で、肉厚は見ていない
 * （平均の厚みの目安だけを見る）。自己交差はこの関数では調べない（重いので、呼び出し側が閉じた形のときだけ
 * selfIntersections を走らせ、mergeSelfIntersection で合流させる。サーバーでは server/gen/jobs.js）。
 * @param {{name: string, build: number[]}} printer
 * @param {Array<{op: string, detail?: object}>} [steps] applyOperations の steps（修復で塞いだ面積の注意に使う）
 */
export function assetReport(asset, mesh, printer, steps = []) {
  const check = checkMesh(mesh);
  const issues = meshIssues(check);
  const sized = hasSizing(asset.operations);
  if (!sized) issues.push({ id: 'unsized', level: 'error', text: '大きさ（mm）がまだ決まっていません。生成されたメッシュの数値には単位が無いため、目標の大きさを指定してください。' });
  const fits = sized && check.dimensions.every((value, k) => value <= printer.build[k] + 1e-6);
  if (sized && !fits) issues.push({ id: 'build', level: 'error', text: `造形範囲（${printer.build.join(' × ')} mm）に収まりません。` });
  // 平均の厚みの目安: 2 × 体積 ÷ 表面積。閉じた立体で、大きさ（mm）が決まっているときだけ出す
  const meanThickness = sized && check.watertight && check.area > 0 ? (2 * check.volume) / check.area : null;
  if (meanThickness !== null && meanThickness < MIN_MEAN_THICKNESS) {
    issues.push({ id: 'thin', level: 'error', text: `形全体の平均の厚みの目安（2 × 体積 ÷ 表面積）が ${meanThickness < 0.01 ? meanThickness.toPrecision(2) : meanThickness.toFixed(2)} mm で、ノズル 1 本ぶん（${MIN_MEAN_THICKNESS} mm）より薄い形です。厚みの無い面を閉じた形の可能性があります。` });
  }
  const thinSkipped = steps.reduce((sum, step) => sum + (step.detail?.skippedThin ?? 0), 0);
  if (thinSkipped) {
    issues.push({ id: 'holes_thin', level: 'warn', text: `修復で ${thinSkipped} 個の穴を塞ぎませんでした。塞ぐと、ほかの面とほぼ平行に向かい合う、厚み（または隙間）が輪郭の大きさの 1/1000 未満の薄すぎる膜になるためです（例: 開いた筒の内側の縁が、外側の縁よりごくわずかに低い）。` });
  }
  const filled = steps.map((step) => step.detail).filter((detail) => detail?.filledLarge);
  if (filled.length) {
    const percent = Math.max(...filled.map((detail) => detail.filledPercent));
    issues.push({ id: 'filled_large', level: 'warn', text: `修復で塞いだ面が、塞ぐ前の表面積の約 ${Math.round(percent)} % あります。小さな穴ではなく、器の口や 1 枚の面のような「開いた形」を塞いだ可能性があります。形を確かめてください。` });
  }
  // 形状カーネルが立体として受け取れたか（true / false）。閉じていない・カーネル未初期化なら null（確かめていない）。
  // 受け取れない（false）なら、検査で見つからない問題があるとみなして書き出させない。
  const solid = check.watertight ? acceptedAsSolid(mesh) : null;
  if (solid === false) issues.push({ id: 'kernel_rejected', level: 'error', text: '形状カーネルが、この形を立体として受け取れませんでした（ごく小さな部分が丸めでつぶれるなど、検査で見つからない問題がある可能性があります）。' });
  // 書き出すファイルの精度（float32、STL は mm・GLB は m）でも同じ立体が成り立つか。検査に合格し、大きさが決まっているときだけ
  // 意味がある（それ以外はもともと書き出せない）。画面の表示もサーバーの書き出しも、この結果を含む exportable だけを見る。
  const precision = check.watertight && sized ? checkStoredPrecision(mesh, STORED_COORDINATES) : null;
  const failed = precision ? Object.keys(precision).filter((format) => !precision[format].sound) : [];
  if (failed.length) issues.push({ id: 'precision', level: 'error', text: precisionText(failed, precision) });
  const blocking = issues.filter((issue) => issue.level === 'error').map((issue) => issue.id);
  return {
    kind: 'mesh-asset',
    // 数値で直せる設計ではないことを、データとして明示する（画面が設計データと同じ編集を出さないように）。
    // 直せるのは操作の一覧（向き・大きさ・修復・平坦化・穴あけ）だけ。
    editable: 'operations-only',
    level: blocking.length ? 'error' : issues.length ? 'warn' : 'ok',
    exportable: blocking.length === 0,
    blocking,
    issues,
    sized,
    metrics: {
      dimensions: check.dimensions.map(round),
      triangles: check.triangles,
      vertices: check.vertices,
      volumeMm3: sized && check.volume !== null && check.volume > 0 ? Math.round(check.volume) : null,
      // 平均の厚みの目安 (mm)。厳密な肉厚ではない（未検証）。大きさが決まっていない・閉じていないときは null
      meanThicknessMm: meanThickness === null ? null : round(meanThickness),
      components: check.components,
    },
    check,
    solid,
    // いまの状態に効きそうな修復の手順（提案だけ。適用は利用者が操作として足す）。
    repair: suggestRepair(check, mesh),
    // 形式ごとの、保存する精度での検算（merged = 同じ値になる頂点、collapsed = 潰れる面）。確かめなかったときは null。
    precision,
    unverified: check.unverified,
  };
}

function precisionText(failed, precision) {
  const parts = failed.map((format) => {
    const { merged, collapsed } = precision[format];
    const label = STORED_COORDINATES[format].label;
    return merged || collapsed
      ? `${label}では、別々の頂点 ${merged.toLocaleString('en-US')} 個が同じ位置に重なり、面 ${collapsed.toLocaleString('en-US')} 枚が潰れます`
      : `${label}では、体積や塊の向きの判定が変わり、立体として成り立ちません`;
  });
  return `書き出すファイルの座標の精度（float32）に丸めると、形が変わります（${parts.join('。')}）。検査した形と違うファイルになるため、書き出しません。元のメッシュに、ごく近い位置の頂点（外寸の約 1000 万分の 1 以下の間隔）があると起きます。`;
}

// ---------------------------------------------------------------- 自己交差の検査結果の合流

/** 未検証の一覧での自己交差の項目（check.js の unverified と同じ文字列）。 */
export const SELF_INTERSECTION_UNVERIFIED = '自己交差';
/** レポートの report.selfIntersection に並べる交差の組の数の上限（数は count で全部数える）。 */
export const SELF_INTERSECTION_REPORT_PAIRS = SELF_INTERSECT_MAX_PAIRS;
const SELF_ISSUE_IDS = ['self_intersection', 'self_intersection_unchecked', 'self_intersection_unverified'];
const SELF_STATUSES = ['clear', 'found', 'limited', 'invalid'];
const nonNegative = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
const fmt = (n) => n.toLocaleString('en-US');

/**
 * selfIntersections の結果を、レポートに載せる小さな形にする（pairs は最大 SELF_INTERSECTION_REPORT_PAIRS 組）。
 * 知らない status は invalid として扱う（検査したとは言わない）。
 */
export function summarizeSelfIntersection(result) {
  const pairs = Array.isArray(result?.pairs) ? result.pairs.slice(0, SELF_INTERSECTION_REPORT_PAIRS).map((pair) => [pair[0], pair[1]]) : [];
  const found = nonNegative(result?.count);
  let status = SELF_STATUSES.includes(result?.status) ? result.status : 'invalid';
  // 交差を 1 組でも数えた結果は、状態の名前にかかわらず found（書き出さない）。limited（上限で打ち切り）で見つけたものは limited: true のまま残る。
  if ((status === 'limited' || status === 'clear') && (found > 0 || pairs.length > 0)) status = 'found';
  const summary = {
    status,
    count: found,
    pairs,
    truncated: found > pairs.length,
    limited: result?.limited === true,
    triangles: nonNegative(result?.triangles),
    tested: nonNegative(result?.tested),
    scanned: nonNegative(result?.scanned),
    degenerate: nonNegative(result?.degenerate),
    checked: nonNegative(result?.checked),
    work: nonNegative(result?.work),
    workLimit: Number.isFinite(result?.workLimit) ? result.workLimit : null, // 上限なし（Infinity）は null
  };
  if (status === 'invalid') summary.reason = { code: typeof result?.reason?.code === 'string' ? result.reason.code : 'unknown' };
  return summary;
}

/** limited（計算量の上限で打ち切り）の warn の文。 */
function selfIntersectionLimitedText(summary) {
  return `自己交差の検査を、計算量の上限で途中（面 ${fmt(summary.scanned)} / ${fmt(summary.tested)} 枚まで）で打ち切りました。交差は見つかっていませんが、無いことは確かめていません（自己交差は未検証のままです）。`;
}

/**
 * invalid（検査できなかった）の error の文の理由。利用者向けの言葉だけにする（検査器の内部の語・例外の文は出さない）。
 * キーは report.selfIntersection.reason.code。検査器の invalid（size）と、サーバーが検査を行えなかったときのコード
 * （子プロセスのタスクのエラーのコード task_*、親での想定外の例外 error、書き出しのタスクに結果が渡らなかった missing、
 * 子が検査した形の指紋が送った形と違う shape_mismatch）。
 * 「開き直すと、もう一度検査します」: サーバーは行えなかった結果を検査の結果として持たず、利用者の明示的な操作（作品を開き直す
 * GET /assets/:id?recheck=1・操作の変更 PUT・書き出し）でだけ検査し直す。画面が自動で送る要求（同期の GET・保存の失敗の後の確認・
 * 表示専用の preview）ではやり直さない（自動の再試行をしない）。
 * ここに無いコード（形のデータを読めない・知らない結果）は一般の文。
 */
export const SELF_INTERSECTION_UNCHECKED_REASONS = Object.freeze({
  size: `形の面・頂点の数が、検査の上限（面 ${fmt(SELF_INTERSECT_MAX_TRIANGLES)} 枚・頂点 ${fmt(SELF_INTERSECT_MAX_VERTICES)} 個）を超えています`,
  task_busy: '処理が混み合っていて、検査を始められませんでした。しばらくしてから開き直すと、もう一度検査します',
  task_timeout: '検査が時間内に終わりませんでした。開き直すと、もう一度検査します。続くときは、形を簡単にするか操作を減らしてください',
  task_out_of_memory: '形が大きすぎて、検査の途中でメモリが足りなくなりました。面の数を減らすか、操作を減らしてください',
  task_crashed: '検査の処理が異常終了しました。開き直すと、もう一度検査します',
  task_unlimited: 'このサーバーでは、検査を安全に実行できません',
  task_closed: 'サーバーが処理の受付を終了しています',
  task_failed: '検査を最後まで行えませんでした。開き直すと、もう一度検査します',
  error: '検査を最後まで行えませんでした。開き直すと、もう一度検査します',
  missing: '書き出す形の検査の結果がありません。開き直すと、もう一度検査します',
  shape_mismatch: '検査の結果が、この形のものと確かめられませんでした。開き直すと、もう一度検査します',
});
const UNCHECKED_OTHER = '形のデータを検査できませんでした';

function selfIntersectionUncheckedText(summary) {
  const code = summary.reason?.code;
  const why = typeof code === 'string' && Object.hasOwn(SELF_INTERSECTION_UNCHECKED_REASONS, code) ? SELF_INTERSECTION_UNCHECKED_REASONS[code] : UNCHECKED_OTHER;
  return `自己交差を検査できなかったため、書き出しません（${why}）。交差が無いことを確かめられない形は、書き出すとスライサーで形が変わったり造形に失敗したりするおそれがあるためです。`;
}

/**
 * 自己交差の検査の結果（selfIntersections の戻り値）を、assetReport のレポートへ合流させる（純粋。引数のレポートは書き換えない）。
 *   - found: 書き出しを止める（blocking に self_intersection、error の issue）。未検証の一覧から「自己交差」を外す。
 *   - clear: 未検証の一覧から「自己交差」を外す（面積ゼロの面があって調べていない面があるときは外さない）。issue は足さない。
 *     「印刷できるかどうか」などほかの未検証の項目はそのまま残す（検査は印刷を保証しない）。
 *   - limited（計算量の上限で打ち切り）: 書き出しは止めない。warn の issue self_intersection_unverified を足し、未検証の一覧に残す。
 *   - invalid（大きさの上限を超える・不正な入力・検査器の例外・子プロセスのタスクの失敗〔時間切れ・メモリ不足・異常終了・混雑〕。
 *     知らない status も含む）: 検査できなかったので書き出しを止める
 *     （blocking に self_intersection_unchecked、error の issue）。未検証の一覧に残す。limited とは同一視しない（2026-12-10 の決定）。
 *   - result が undefined / null（検査していない。閉じていない形など）: レポートをそのまま返す。
 * issue は id / level / text の 3 項目だけ（画面はこの 3 項目で受ける）。詳しい結果は report.selfIntersection。
 * 同じレポートに 2 度合流させても、自己交差の issue は 1 つだけ（前の結果を置き換える）。
 */
export function mergeSelfIntersection(report, result) {
  if (result === undefined || result === null) return report;
  const summary = summarizeSelfIntersection(result);
  const issues = report.issues.filter((issue) => !SELF_ISSUE_IDS.includes(issue.id));
  let verified;
  if (summary.status === 'found') {
    const scope = summary.limited ? '。検査は計算量の上限で途中までで、ほかにもある可能性があります' : '';
    issues.push({ id: 'self_intersection', level: 'error', text: `面どうしが交差・接触しています（${fmt(summary.count)} 組${scope}）。別々の塊が重なる・接する、面がほかの面を突き抜けるなどの形は、書き出すとスライサーで形が変わったり造形に失敗したりするおそれがあるため、書き出しません。穴あけ・平坦化を足した後に出たときは、位置や大きさを少し変えると解消することがあります。` });
    verified = true;
  } else if (summary.status === 'clear') {
    verified = summary.degenerate === 0;
  } else if (summary.status === 'limited') {
    issues.push({ id: 'self_intersection_unverified', level: 'warn', text: selfIntersectionLimitedText(summary) });
    verified = false;
  } else {
    issues.push({ id: 'self_intersection_unchecked', level: 'error', text: selfIntersectionUncheckedText(summary) });
    verified = false;
  }
  const rest = report.unverified.filter((item) => item !== SELF_INTERSECTION_UNVERIFIED);
  const unverified = verified ? rest : report.unverified.includes(SELF_INTERSECTION_UNVERIFIED) ? [...report.unverified] : [SELF_INTERSECTION_UNVERIFIED, ...report.unverified];
  const blocking = issues.filter((issue) => issue.level === 'error').map((issue) => issue.id);
  return {
    ...report,
    level: blocking.length ? 'error' : issues.length ? 'warn' : 'ok',
    exportable: blocking.length === 0,
    blocking,
    issues,
    unverified,
    selfIntersection: summary,
  };
}

/** 色の名前（画面表示用）。 */
export const assetColorLabel = (asset) => COLORS.find((color) => color.hex === asset.color)?.label ?? asset.color;
