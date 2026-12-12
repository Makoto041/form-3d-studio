// 別プロセス（子プロセス。server/tasks/）で実行してよい処理の固定の一覧。名前 → 純粋な関数（同期）。
// 任意のコード・モジュールのパスは受け付けない。名前はこの一覧との照合だけで解決する。
// ブラウザでも読めるよう、Node の API は使わない。入力・出力は構造化複製できるデータだけ。
//
// 入力は送り手を信頼せず、タスクの中で確かめる。形が違えば TaskInputError（固定の文言。入力の中身は入れない）を投げ、
// 子の共通処理（server/tasks/serve.js）が task_failed に包んで返す（子は使い続けられる）。
// 判定と文言は、同じプロセスの経路（server/gen/jobs.js・api.js）と同じ関数（shared/mesh/pipeline.js）で作る。
// 組み立て・書き出しは形状カーネルを使う。カーネルが未初期化なら実行しない（製品の子は読み込み終えてから ready を送る）。
import { kernelReady } from './kernel.js';
import { validateAsset } from './mesh/asset.js';
import { checkMesh } from './mesh/check.js';
import { MeshInputError, parseMesh } from './mesh/formats.js';
import { SELF_INTERSECT_MAX_PAIRS, SELF_INTERSECT_MAX_TRIANGLES, SELF_INTERSECT_MAX_VERTICES, SELF_INTERSECT_WORK_LIMIT, selfIntersections } from './mesh/intersect.js';
import { packedMeshDigest } from './mesh/digest.js';
import { packMesh, unpackMesh } from './mesh/pack.js';
import { EXPORT_FORMATS, buildAsset, encodeAssetMesh, exportRefusal, gatedReport, ingestMesh } from './mesh/pipeline.js';

export class TaskInputError extends Error {
  constructor() {
    super('タスクの入力が不正です。');
    this.name = 'TaskInputError';
  }
}

/** 保存されている元のメッシュ（bytes）が読めないときの文言（B2-2 で 500 asset_broken に対応させる）。 */
export const BROKEN_ORIGINAL = '保存されている元のメッシュを読み込めません。';

const bad = () => { throw new TaskInputError(); };

/** オブジェクトで、keys 以外の項目が無いこと（keys のうち optional にないものは必須）。 */
function record(input, keys, optional = []) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) bad();
  for (const key of Object.keys(input)) if (!keys.includes(key)) bad();
  for (const key of keys) if (!optional.includes(key) && !Object.hasOwn(input, key)) bad();
  return input;
}

const isBytes = (value) => value instanceof Uint8Array;

/** プリンターの設定（config.printer の形）。組み立てでは build（造形範囲 mm）だけを使う。 */
function readPrinter(input) {
  const printer = record(input, ['name', 'build', 'nozzle'], ['nozzle']);
  if (typeof printer.name !== 'string' || printer.name.length > 200) bad();
  if (!Array.isArray(printer.build) || printer.build.length !== 3 || printer.build.some((n) => typeof n !== 'number' || !Number.isFinite(n) || n <= 0)) bad();
  if (printer.nozzle !== undefined && (typeof printer.nozzle !== 'number' || !Number.isFinite(printer.nozzle) || printer.nozzle <= 0)) bad();
  return { name: printer.name, build: [...printer.build], ...(printer.nozzle === undefined ? {} : { nozzle: printer.nozzle }) };
}

function requireKernel() {
  if (!kernelReady()) throw new Error('形状カーネルが初期化されていません。');
}

/**
 * 組み立ての共通部分（asset.build と asset.export）。
 * @returns {{built: {mesh, steps, report}, asset: object} | {rejected: string} | {broken: string}}
 */
function assemble(bytes, assetInput, printerInput) {
  if (!isBytes(bytes)) bad();
  const validated = validateAsset(assetInput);
  if (!validated.ok) bad();
  const printer = readPrinter(printerInput);
  requireKernel();
  let original;
  try {
    original = parseMesh(bytes).mesh;
  } catch (error) {
    if (!(error instanceof MeshInputError)) throw error;
    return { broken: BROKEN_ORIGINAL };
  }
  const built = buildAsset(original, validated.asset, printer);
  if (built.rejected !== undefined) return { rejected: built.rejected };
  return { built, asset: validated.asset };
}

const count = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;

const TASKS = Object.freeze({
  // メッシュの検査。入力は { mesh: {v, f} }（配列の形）。
  'mesh.check': (input) => checkMesh(input.mesh),

  // 生成結果の取り込み（読み取りと検査）。{bytes} → {ok: true, format, notes, vertices, triangles, size} | {ok: false, message}。
  // bytes が Uint8Array でないときも、同じプロセスの経路と同じく {ok: false, message}（生成結果にメッシュが含まれていない）。
  'asset.ingest': (input) => {
    const { bytes } = record(input, ['bytes']);
    const result = ingestMesh(bytes);
    if (!result.ok) return { ok: false, message: result.message };
    return { ok: true, format: result.format, notes: result.notes, vertices: result.vertices, triangles: result.triangles, size: result.size };
  },

  // 組み立て。{bytes（元のファイル）, asset（アセットの文書）, printer} → {mesh（packMesh の形）, steps, report} | {rejected} | {broken}。
  // rejected は操作を適用できない（同じプロセスの setOperations では 400 の文言）。broken は元のファイルが読めない。
  'asset.build': (input) => {
    const { bytes, asset, printer } = record(input, ['bytes', 'asset', 'printer']);
    const result = assemble(bytes, asset, printer);
    if (!result.built) return result;
    const { mesh, steps, report } = result.built;
    return { mesh: packMesh(mesh), steps, report };
  },

  // 自己交差の検査（shared/mesh/intersect.js をそのまま包む）。{mesh（packMesh の形）, workLimit?, maxPairs?} → 検査器の結果 ＋ shape。
  // shape は、検査した形の指紋（packedMeshDigest。64 桁の 16 進）。親（server/gen/jobs.js）は送った形の指紋と比べ、違えば結果を使わない
  // （結果の取り違え・別の形の結果を、この形の結果として扱わない）。
  // 上限は既定値以下の整数だけ（Infinity で上限を外すことはできない）。大きさの上限を超えるメッシュは、詰め替えずに検査器の invalid（size）を返す。
  'mesh.selfIntersections': (input) => {
    const { mesh, workLimit = SELF_INTERSECT_WORK_LIMIT, maxPairs = SELF_INTERSECT_MAX_PAIRS } = record(input, ['mesh', 'workLimit', 'maxPairs'], ['workLimit', 'maxPairs']);
    if (!count(workLimit, SELF_INTERSECT_WORK_LIMIT) || !count(maxPairs, SELF_INTERSECT_MAX_PAIRS)) bad();
    const options = { workLimit, maxPairs };
    record(mesh, ['v', 'f']);
    if (!(mesh.v instanceof Float64Array) || !(mesh.f instanceof Uint32Array) || mesh.v.length % 3 !== 0 || mesh.f.length % 3 !== 0) bad();
    const shape = packedMeshDigest(mesh);
    const V = mesh.v.length / 3;
    const N = mesh.f.length / 3;
    // 検査器と同じ判定（size）を、巨大な配列を作らずに得る（長さだけの疎な配列は、要素を読む前に size で止まる）
    if (N > SELF_INTERSECT_MAX_TRIANGLES || V > SELF_INTERSECT_MAX_VERTICES) return { ...selfIntersections({ v: new Array(V), f: new Array(N) }, options), shape };
    // 注意: unpack は全頂点の NaN を拒否するが、検査器は使われている頂点しか見ない。「検査器と同じ結果」は正しい（NaN を含まない）入力に限る。
    let unpacked;
    try { unpacked = unpackMesh(mesh); } catch { bad(); }
    return { ...selfIntersections(unpacked, options), shape };
  },

  // 書き出し。{bytes, asset, printer, format: 'stl' | 'glb', selfIntersection, shape} → {bytes: Uint8Array} | {notExportable: {message, blocking}} | {rejected} | {broken}。
  // selfIntersection は、同じ形の自己交差の検査（mesh.selfIntersections）の結果か null（必須の項目）。組み立て直したレポートに合流させてから
  // 関門を確かめる（gatedReport）。閉じた形で null なら「検査できなかった」として書き出さない（関門が黙って外れない）。
  // shape は、その結果を得た形の指紋（packedMeshDigest。64 桁の 16 進）か null（必須の項目）。閉じた形では、組み立て直した形の指紋と比べ、
  // 違えば（または null なら）結果は別の形のものとして使わず、「検査できなかった」（missing）として書き出さない。
  // 検査で「問題」がある（exportable でない）ときはバイト列を作らない（同じプロセスの 422 not_exportable と同じ判定・文言）。
  'asset.export': (input) => {
    const { bytes, asset, printer, format, selfIntersection, shape } = record(input, ['bytes', 'asset', 'printer', 'format', 'selfIntersection', 'shape']);
    if (!EXPORT_FORMATS.includes(format)) bad();
    if (selfIntersection !== null && (typeof selfIntersection !== 'object' || Array.isArray(selfIntersection))) bad();
    if (shape !== null && (typeof shape !== 'string' || !/^[0-9a-f]{64}$/.test(shape))) bad();
    const result = assemble(bytes, asset, printer);
    if (!result.built) return result;
    // 閉じていない形は、自己交差の結果にかかわらず書き出せない（gatedReport はそのまま返す）。指紋は閉じた形でだけ計算する。
    const sameShape = result.built.report.check?.watertight !== true || (shape !== null && packedMeshDigest(packMesh(result.built.mesh)) === shape);
    const refusal = exportRefusal(gatedReport(result.built.report, sameShape ? selfIntersection : null));
    if (refusal) return { notExportable: refusal };
    return { bytes: new Uint8Array(encodeAssetMesh(result.asset, result.built.mesh, format)) };
  },
});

const NAMES = Object.freeze(Object.keys(TASKS));

export const taskNames = () => NAMES;

/** 一覧にある名前だけを関数に解決する（継承されたプロパティ名は拒否）。無ければ null。 */
export function findTask(name) {
  return typeof name === 'string' && Object.hasOwn(TASKS, name) ? TASKS[name] : null;
}
