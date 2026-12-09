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
import { checkMesh, meshIssues } from './check.js';
import { MESH_FORMATS } from './formats.js';
import { HOLE_EDGES, REPAIR_STEPS, repairMesh, suggestRepair } from './repair.js';
import { acceptedAsSolid, drillHole, flattenBase } from './solid.js';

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
  for (const operation of operations) {
    const before = bounds(v).size;
    let detail = null;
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
      const result = operation.op === 'repair' ? repairMesh({ v, f }, operation)
        : operation.op === 'flatten' ? flattenBase({ v, f }, operation.depth)
          : drillHole({ v, f }, operation);
      ({ v, f } = result.mesh);
      detail = result.detail;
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
 * 操作を適用したあとのメッシュの検査結果（実測）。設計データの品質レポートとは別物で、肉厚や自己交差は見ていない。
 * @param {{name: string, build: number[]}} printer
 */
export function assetReport(asset, mesh, printer) {
  const check = checkMesh(mesh);
  const issues = meshIssues(check);
  const sized = hasSizing(asset.operations);
  if (!sized) issues.push({ id: 'unsized', level: 'error', text: '大きさ（mm）がまだ決まっていません。生成されたメッシュの数値には単位が無いため、目標の大きさを指定してください。' });
  const fits = sized && check.dimensions.every((value, k) => value <= printer.build[k] + 1e-6);
  if (sized && !fits) issues.push({ id: 'build', level: 'error', text: `造形範囲（${printer.build.join(' × ')} mm）に収まりません。` });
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
      components: check.components,
    },
    check,
    // 形状カーネルが立体として受け取れたか（true / false）。閉じていない・カーネル未初期化なら null（確かめていない）。
    solid: check.watertight ? acceptedAsSolid(mesh) : null,
    // いまの状態に効きそうな修復の手順（提案だけ。適用は利用者が操作として足す）。
    repair: suggestRepair(check),
    unverified: check.unverified,
  };
}

/** 色の名前（画面表示用）。 */
export const assetColorLabel = (asset) => COLORS.find((color) => color.hex === asset.color)?.label ?? asset.color;
