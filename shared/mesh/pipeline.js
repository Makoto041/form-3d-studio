// 外部のメッシュ（自由造形の生成結果）の取り込み・組み立て・書き出しの共通の処理。純粋な関数で、Node の API を使わない。
// 同じプロセスの経路（server/gen/jobs.js・api.js）と、子プロセスのタスク（shared/tasks.js）の両方から使い、判定と文言を 1 か所にそろえる。
// 組み立て（buildAsset）は形状カーネルを使う（平坦化・穴あけ・立体として受け取れるかの確認）。呼ぶ前に loadKernel() を済ませること。
import { applyOperations, assetReport, mergeSelfIntersection } from './asset.js';
import { checkMesh } from './check.js';
import { MeshInputError, parseMesh } from './formats.js';
import { toGlb, toStl } from '../geometry/export.js';

export const EXPORT_FORMATS = Object.freeze(['stl', 'glb']);

/**
 * 生成結果のバイト列を不信入力として読み取り、検査する（いまの生成ジョブの取り込みと同じ判定・同じ文言）。
 * 読めない・上限を超える・不正なデータは {ok: false, message}（MeshInputError の文言）。それ以外の例外はそのまま投げる。
 * @returns {{ok: true, mesh: {v: number[][], f: number[][]}, format: string, notes: string[], vertices: number, triangles: number, size: number[]}
 *   | {ok: false, message: string}}
 */
export function ingestMesh(bytes) {
  let parsed;
  try {
    if (!(bytes instanceof Uint8Array)) throw new MeshInputError('malformed', '生成結果にメッシュが含まれていません。');
    parsed = parseMesh(bytes);
  } catch (error) {
    if (!(error instanceof MeshInputError)) throw error;
    return { ok: false, message: error.message };
  }
  const check = checkMesh(parsed.mesh);
  return { ok: true, mesh: parsed.mesh, format: parsed.format, notes: parsed.notes, vertices: check.vertices, triangles: check.triangles, size: check.dimensions };
}

/**
 * 元のメッシュに操作の一覧を適用し、検査結果を作る（決定論的）。
 * 自己交差はここでは調べない（重いので別のタスク mesh.selfIntersections で調べ、呼び出し側が mergeSelfIntersection で合流させる。
 * サーバーでは server/gen/jobs.js。書き出しの関門は gatedReport で、閉じた形に検査の結果が無ければ書き出さない）。
 * 操作を適用できない（閉じていない形への穴あけ、形に当たらない穴など）ときは {rejected: 文言}。検査（assetReport）の例外はそのまま投げる。
 * @returns {{mesh: {v: number[][], f: number[][]}, steps: object[], report: object} | {rejected: string}}
 */
export function buildAsset(original, asset, printer) {
  let applied;
  try {
    applied = applyOperations(original, asset.operations);
  } catch (error) {
    return { rejected: error instanceof Error ? error.message : String(error) };
  }
  return { mesh: applied.mesh, steps: applied.steps, report: assetReport(asset, applied.mesh, printer, applied.steps) };
}

/**
 * 書き出しの関門に使うレポート。閉じた形（watertight）なら、自己交差の検査の結果（selfIntersections の戻り値か、その要約）を
 * 必ず合流させる。結果が無い（null / undefined）閉じた形は「検査できなかった」（invalid、reason 'missing'）として書き出さない。
 * 閉じていない形は、既存の問題（open など。check.js は閉じていない形に必ず error を付ける）で書き出せないので、そのまま返す。
 */
export function gatedReport(report, selfIntersection) {
  if (report.check?.watertight !== true) return report;
  return mergeSelfIntersection(report, selfIntersection ?? { status: 'invalid', reason: { code: 'missing' } });
}

/**
 * 書き出しの関門。検査で「問題」（exportable でない）なら、書き出さない理由（422 not_exportable の文言と blocking）。書き出せるなら null。
 * @returns {{message: string, blocking: string[]} | null}
 */
export function exportRefusal(report) {
  if (report.exportable) return null;
  return {
    message: `メッシュの検査に「問題」があるため、出力を中止しました（${report.issues.filter((issue) => issue.level === 'error').map((issue) => issue.text).join(' ')}）`,
    blocking: report.blocking,
  };
}

/** 書き出すファイルのバイト列（ArrayBuffer）。関門（exportRefusal）を通ったメッシュにだけ使う。 */
export function encodeAssetMesh(asset, mesh, format) {
  if (format === 'stl') return toStl(mesh);
  if (format === 'glb') return toGlb(mesh, { color: asset.color, name: asset.name });
  throw new TypeError('書き出しの形式は stl か glb です。');
}
