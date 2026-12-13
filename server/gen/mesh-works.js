// 生成メッシュの確定版を「作品・版」として持つデータ層（works.content = 'mesh' と mesh_versions。追記のみ）。
// 重い形状処理（組み立て・検査・書き出しの符号化）の関数は取り込まない。ここは検証済みの値の写しを DB に書く・読むだけ。
// 保存 API・関門は GenJobs.save（C-1b）。ここでは「比較つきの追記」と「壊れた行を読まない」ことだけを受け持つ。
import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';
import { validateAsset } from '../../shared/mesh/asset.js';
import { assetToken } from './token.js';
import { NAME_MAX } from '../../shared/spec.js';

export const MESH_VERSION_SNAPSHOT_MAX = 32 * 1024;
export const PRINTER_NAME_MAX = 80;
export const MESH_WORKS_LIST_MAX = 100;
// db.js の MAX_VERSIONS_RETURNED と同じ値（db.js は import しない。import の走査の対象を増やさないため）
export const MESH_VERSIONS_RETURNED = 100;
const FORMAT = 'form-mesh-version';
const LIST_MAX = 16;
const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f-]{36}$/;
const TOP_KEYS = ['format', 'v', 'assetId', 'token', 'shape', 'asset', 'check', 'printer', 'confirmedAt', 'savedAt'];
const CHECK_KEYS = ['level', 'warnings', 'unverified', 'dimensions', 'triangles', 'vertices', 'volumeMm3', 'meanThicknessMm', 'selfIntersection'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (v, keys) => isObject(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const time = (v) => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));
const strings = (v) => Array.isArray(v) && v.length <= LIST_MAX && v.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 200);
const triple = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => finite(n) && n >= 0);
const nonNeg = (v) => v === null || (finite(v) && v >= 0);

function validCheck(c) {
  if (!exactKeys(c, CHECK_KEYS)) return false;
  if (!['ok', 'warn'].includes(c.level) || !strings(c.warnings) || !strings(c.unverified) || !triple(c.dimensions)) return false;
  if (!count(c.triangles) || !count(c.vertices)) return false;
  if (!nonNeg(c.volumeMm3) || !nonNeg(c.meanThicknessMm)) return false;
  const s = c.selfIntersection;
  return s === null || (exactKeys(s, ['status', 'tested', 'degenerate']) && ['clear', 'limited'].includes(s.status) && count(s.tested) && count(s.degenerate));
}

/**
 * 確定版の写し（snapshot_json の文字列）を作る。pairs と issue の文は入れない（文言は版によって変わる。issue は id だけ）。
 * 上限を超える・書き出せない（level が ok / warn でない）ときは throw（何も書かない側で止める）。
 */
export function meshSnapshot({ assetId, asset, token, shape, report, printer, confirmedAt, savedAt }) {
  const si = report.selfIntersection;
  const snapshot = {
    format: FORMAT,
    v: 1,
    assetId,
    token,
    shape,
    asset,
    check: {
      level: report.level,
      warnings: report.issues.filter((issue) => issue.level === 'warn').map((issue) => issue.id).slice(0, LIST_MAX),
      unverified: [...report.unverified].slice(0, LIST_MAX),
      dimensions: [...report.metrics.dimensions],
      triangles: report.metrics.triangles,
      vertices: report.metrics.vertices,
      volumeMm3: report.metrics.volumeMm3,
      meanThicknessMm: report.metrics.meanThicknessMm,
      selfIntersection: si ? { status: si.status, tested: si.tested, degenerate: si.degenerate } : null,
    },
    printer: { name: printer.name.slice(0, PRINTER_NAME_MAX), build: [...printer.build] },
    confirmedAt,
    savedAt,
  };
  const json = JSON.stringify(snapshot);
  if (json.length > MESH_VERSION_SNAPSHOT_MAX) throw new Error('確定版の写しが大きすぎます。');
  // 読み戻せない写しは書かない（書く側と読む側の食い違いをここで止める）
  if (!parseSnapshot(json, { asset_id: assetId, token, shape, original_sha256: asset.original.sha256, created_at: savedAt })) throw new Error('確定版の写しが不正です。');
  return json;
}

function parseSnapshot(json, row) {
  if (typeof json !== 'string' || json.length > MESH_VERSION_SNAPSHOT_MAX) return null;
  let s;
  try { s = JSON.parse(json); } catch { return null; }
  if (!exactKeys(s, TOP_KEYS) || s.format !== FORMAT || s.v !== 1) return null;
  if (s.assetId !== row.asset_id || s.token !== row.token || s.shape !== row.shape || s.savedAt !== row.created_at) return null;
  if (!HEX64.test(s.token) || !HEX64.test(s.shape) || !time(s.confirmedAt) || !time(s.savedAt)) return null;
  if (!validCheck(s.check)) return null;
  const p = s.printer;
  if (!exactKeys(p, ['name', 'build']) || typeof p.name !== 'string' || p.name.length > PRINTER_NAME_MAX || !triple(p.build)) return null;
  const valid = validateAsset(s.asset);
  if (!valid.ok || valid.asset.original.sha256 !== row.original_sha256 || assetToken(valid.asset) !== row.token) return null;
  return { ...s, asset: valid.asset };
}

/** mesh_versions の行を読み、正規化した版を返す。1 つでも検証に外れれば null（壊れた行。例外は外へ出さない）。 */
export function readMeshVersion(row) {
  if (!isObject(row)) return null;
  const s = parseSnapshot(row.snapshot_json, row);
  if (!s || typeof row.id !== 'string' || !Number.isSafeInteger(row.seq) || row.seq < 1) return null;
  const { asset } = s;
  return {
    id: row.id, seq: row.seq, savedAt: s.savedAt, confirmedAt: s.confirmedAt, assetId: s.assetId, token: s.token, shape: s.shape,
    name: asset.name, color: asset.color, material: asset.material, operations: asset.operations, source: asset.source, check: s.check,
    asset, printer: s.printer,
  };
}

const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);

/** 版の中身（id・seq・時刻を除き、キーを並べ替えたもの）。sameVersion・違いの分類・再保存のキーが、同じ比較対象を使う。 */
function comparable(version) {
  const { id, seq, savedAt, confirmedAt, ...rest } = version;
  return sortKeys(rest);
}

/**
 * 既存の版が、いま確かめた状態から作った版（written）と同じ中身か（キーの順序は無視）。
 * 版の識別（id・seq）と時刻（savedAt は再送のたびに、confirmedAt は同じ形を確かめ直すたびに変わる）は比べない。
 * 時刻は中身ではないので、同じ形を確かめ直してから保存し直しても「保存済み」と答える。
 * それ以外（shape・token・original の sha256・asset・check・printer）は比べる。
 */
function sameVersion(existing, written) {
  return JSON.stringify(comparable(existing)) === JSON.stringify(comparable(written));
}

/**
 * 違いの分類。shape・check・printer のどれが違うか、check はどの項目が違うか。
 * other は、それ以外の項目（token・asset・名前など、版の中身のすべて）のどれかが違うこと。
 * 版の項目が増えても other に倒れる（再保存を通さない側＝安全側）。
 * @returns {{kinds: Array<'shape'|'check'|'printer'>, checkFields: string[], other: boolean}}
 */
export function versionDifference(existing, written) {
  const a = comparable(existing);
  const b = comparable(written);
  const differ = (x, y) => JSON.stringify(x) !== JSON.stringify(y);
  const kinds = [];
  if (differ(a.shape, b.shape)) kinds.push('shape');
  const checkFields = differ(a.check, b.check) ? CHECK_KEYS.filter((k) => differ(a.check?.[k], b.check?.[k])) : [];
  if (differ(a.check, b.check)) kinds.push('check');
  if (differ(a.printer, b.printer)) kinds.push('printer');
  const other = [...new Set([...Object.keys(a), ...Object.keys(b)])].some((k) => !['shape', 'check', 'printer'].includes(k) && differ(a[k], b[k]));
  // check の違いが CHECK_KEYS に無い項目（形式の外）なら、項目名で説明できない。other に倒す
  return { kinds, checkFields, other: other || (kinds.includes('check') && checkFields.length === 0) };
}

/**
 * 再保存の照合キー。最新の版（id・seq を含む）と、いま作る版の写しを、時刻を除いて正規化したハッシュ。サーバーは何も保存せず、
 * 実行時に計算し直して比べる。秘密ではない（目的は、見せた内容と違うものを通さないこと。偽造の防止ではない）。
 */
export function restateKey(workId, from, written) {
  const body = JSON.stringify(sortKeys({ workId, fromId: from.id, fromSeq: from.seq, from: comparable(from), to: comparable(written) }));
  return createHash('sha256').update(`form-mesh-restate-v1\n${body}`).digest('hex');
}

/** 409 に付ける版の要約（公開してよい項目だけ。形の指紋・asset・原本の sha256・token・confirmedAt・面と頂点の数・体積は出さない）。 */
function restateSummary(v) {
  return {
    level: v.check.level, dimensions: [...v.check.dimensions], warnings: [...v.check.warnings], unverified: [...v.check.unverified],
    selfIntersection: v.check.selfIntersection ? v.check.selfIntersection.status : null,
    printer: { name: v.printer.name, build: [...v.printer.build] },
  };
}

/** 再保存の手がかり（409 の error.details）。違いが shape・check・printer だけのときだけ。other がある・違いが無いときは null（付加情報なし）。 */
function restateDetails(workId, from, written) {
  if (typeof workId !== 'string') return null;
  const d = versionDifference(from, written);
  if (d.other || d.kinds.length === 0) return null;
  return {
    restate: {
      workId, versionId: from.id, seq: from.seq, savedAt: from.savedAt, differs: d.kinds, checkFields: d.checkFields,
      saved: restateSummary(from), current: restateSummary(written), key: restateKey(workId, from, written),
    },
  };
}

/** 既存の版（再送の相手）を読む。読めなければ 500 version_broken、中身が違えば 409 version_mismatch（違いが 3 種類だけなら、再保存の手がかりを付ける）。 */
function checkedExisting(row, written, workId) {
  const existing = readMeshVersion(row);
  if (!existing) throw new AppError(500, 'version_broken', '保存された版を読めません。');
  if (!sameVersion(existing, written)) {
    const details = restateDetails(workId, existing, written);
    throw new AppError(409, 'version_mismatch', '保存済みの版と、いまの形の確認結果が一致しません。', details ? { details } : {});
  }
}

/** 読めない行は 500 version_broken（固定の文。中身は出さない）。 */
export function meshVersionView(row) {
  const version = readMeshVersion(row);
  if (!version) throw new AppError(500, 'version_broken', '保存された版を読めません。');
  return version;
}

export function meshWorkView(db, workId) {
  const w = db.prepare("SELECT id, name, created_at, updated_at, (SELECT COUNT(*) FROM mesh_versions v WHERE v.work_id = works.id) AS n FROM works WHERE id = ? AND content = 'mesh'").get(workId);
  return w ? { id: w.id, name: w.name, content: 'mesh', createdAt: w.created_at, updatedAt: w.updated_at, versionCount: w.n } : null;
}

const workExists = () => new AppError(409, 'work_exists', 'この形の作品がすでにあります。その作品に版を足してください。');

function hasMeshWorkFor(db, assetId) {
  return !!db.prepare("SELECT 1 FROM mesh_versions v JOIN works w ON w.id = v.work_id AND w.content = 'mesh' WHERE v.asset_id = ? LIMIT 1").get(assetId);
}

/** 新しい作品（workId null）で保存しようとしたとき、その資産の作品がすでにあり、どれの最新の版も token と違えば 409 work_exists（読むだけ。組み立ての前の断り用）。 */
export function assertNoOtherMeshWork(db, assetId, token) {
  if (!hasMeshWorkFor(db, assetId)) return;
  const same = db.prepare(`SELECT 1 FROM mesh_versions v JOIN works w ON w.id = v.work_id AND w.content = 'mesh'
    WHERE v.asset_id = ? AND v.token = ? AND v.seq = (SELECT MAX(seq) FROM mesh_versions WHERE work_id = v.work_id) LIMIT 1`).get(assetId, token);
  if (!same) throw workExists();
}

const restateStale = (extra = {}) => new AppError(409, 'restate_stale', '確かめたあとに状態が変わりました。もう一度、内容を確かめてください。', extra);
const broken = () => new AppError(500, 'version_broken', '保存された版を読めません。');
const conflictAt = () => new AppError(409, 'conflict', '作品が別の画面で更新されています。開き直してください。');

/**
 * 再保存（restate）の事前の断り。読むだけ（BEGIN しない）で、重い組み立ての前に、書き込みの側と同じ判定のうち written に依らないものだけを行う。
 * 通っても、書いてよいという意味ではない（判定と書き込みは appendMeshVersion のトランザクションの中でやり直す）。
 */
export function assertRestateCandidate(db, { assetId, workId, baseSeq, token }) {
  if (typeof workId !== 'string' || !UUID.test(workId) || !Number.isSafeInteger(baseSeq) || baseSeq < 1) throw new AppError(400, 'invalid_request', '再保存には作品の id と baseSeq が必要です。');
  const head = db.prepare('SELECT * FROM mesh_versions WHERE work_id = ? ORDER BY seq DESC LIMIT 1').get(workId);
  if (!head) throw broken();
  if (head.asset_id !== assetId) throw new AppError(409, 'asset_mismatch', 'この作品は、別の資産から作られています。');
  if (head.seq === baseSeq) {
    if (!readMeshVersion(head)) throw broken();
    if (head.token !== token) throw restateStale();
  } else if (head.seq === baseSeq + 1) {
    const prev = db.prepare('SELECT * FROM mesh_versions WHERE work_id = ? AND seq = ?').get(workId, baseSeq);
    if (!prev || !readMeshVersion(prev) || !readMeshVersion(head)) throw broken();
    if (head.token !== token) throw conflictAt();
  } else throw conflictAt();
}

/** トランザクションの中の再保存の判定と追記（appendMeshVersion からだけ呼ぶ）。仕様の順序のとおり。書くのは版 1 行と works.updated_at だけ。 */
function appendRestated({ db, head, workId, baseSeq, token, restate, written, insert, at }) {
  if (typeof restate !== 'string' || !HEX64.test(restate)) throw new AppError(400, 'invalid_request', 'restate は照合キーです。');
  if (head.seq === baseSeq) {
    const existing = readMeshVersion(head);
    if (!existing) throw broken();
    if (head.token !== token) throw restateStale();
    const d = versionDifference(existing, written);
    if (d.other) throw new AppError(409, 'version_mismatch', '保存済みの版と、いまの形の確認結果が一致しません。');
    if (d.kinds.length === 0) throw restateStale();
    if (restateKey(workId, existing, written) !== restate) throw restateStale({ details: restateDetails(workId, existing, written) });
    const versionId = insert(workId, head.seq + 1);
    db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(at, workId);
    return { created: true, workId, versionId };
  }
  if (head.seq === baseSeq + 1) {
    // 再送の証明: 最新の版が、この要求の結果として書かれたものであること（3 つがすべて成り立つときだけ。1 つでも外れれば書かない）
    const prevRow = db.prepare('SELECT * FROM mesh_versions WHERE work_id = ? AND seq = ?').get(workId, baseSeq);
    const prev = prevRow ? readMeshVersion(prevRow) : null;
    const latest = readMeshVersion(head);
    if (!prev || !latest) throw broken();
    if (head.token === token && sameVersion(latest, written) && restateKey(workId, prev, written) === restate) return { created: false, workId, versionId: head.id };
    throw conflictAt();
  }
  throw conflictAt();
}

/**
 * 確定版を 1 つ追記する（restate があれば明示の再保存。同期。BEGIN IMMEDIATE から COMMIT までの間に await を入れない。例外は ROLLBACK して投げる）。
 * 呼び出し側が組み立てを待つ間に資産が変わっていないことを、トランザクションの中で 3 つの値（expect）で確かめる。
 * workId が null なら新しい作品（同じ資産・token が最新の版の作品があれば、それを返す＝冪等。その資産の作品が別の token で既にあれば 409 work_exists）、uuid なら既存のメッシュ作品へ追記する。
 * @returns {{created: boolean, workId: string, versionId: string}}
 */
export function appendMeshVersion(db, { assetId, expect, workId, baseSeq, token, shape, originalSha256, snapshotJson, name, at, restate }) {
  if (workId !== null && (typeof workId !== 'string' || !UUID.test(workId))) throw new AppError(404, 'not_found', '作品が見つかりません。');
  // 書く写しが、列と同じ検証（読む側と同じ）を通ること。通らない版は書かない（読めない版を残さない）
  const written = readMeshVersion({ id: 'x', seq: 1, asset_id: assetId, original_sha256: originalSha256, token, shape, snapshot_json: snapshotJson, created_at: at });
  if (!written || written.name !== name) throw new AppError(500, 'internal', '保存する内容が不正です。');
  const stale = () => new AppError(409, 'conflict', '保存している間に、別の画面で変更されました。開き直してください。');
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT doc_json, updated_at, confirmed_json FROM mesh_assets WHERE id = ?').get(assetId);
    if (!row) throw new AppError(404, 'not_found', '資産が見つかりません。');
    if (row.doc_json !== expect.doc_json || row.updated_at !== expect.updated_at || row.confirmed_json !== expect.confirmed_json) throw stale();
    const insert = (wid, seq) => {
      const versionId = randomUUID();
      db.prepare('INSERT INTO mesh_versions (id, work_id, seq, asset_id, original_sha256, token, shape, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(versionId, wid, seq, assetId, originalSha256, token, shape, snapshotJson, at);
      return versionId;
    };
    let result;
    if (workId === null) {
      const same = db.prepare(`SELECT v.* FROM mesh_versions v JOIN works w ON w.id = v.work_id AND w.content = 'mesh'
        WHERE v.asset_id = ? AND v.token = ? AND v.seq = (SELECT MAX(seq) FROM mesh_versions WHERE work_id = v.work_id) ORDER BY w.rowid LIMIT 1`).get(assetId, token);
      if (same) {
        checkedExisting(same, written, same.work_id);
        result = { created: false, workId: same.work_id, versionId: same.id };
      } else if (hasMeshWorkFor(db, assetId)) {
        // 1 資産 = 1 作品。別の token の形は、その作品に版として足す（2 つ目の作品は作らない）
        throw workExists();
      } else {
        const id = randomUUID();
        db.prepare("INSERT INTO works (id, name, created_at, updated_at, content) VALUES (?, ?, ?, ?, 'mesh')").run(id, name, at, at);
        result = { created: true, workId: id, versionId: insert(id, 1) };
      }
    } else {
      if (!db.prepare("SELECT 1 FROM works WHERE id = ? AND content = 'mesh'").get(workId)) throw new AppError(404, 'not_found', '作品が見つかりません。');
      const head = db.prepare('SELECT * FROM mesh_versions WHERE work_id = ? ORDER BY seq DESC LIMIT 1').get(workId);
      if (!head) throw new AppError(500, 'version_broken', '保存された版を読めません。');
      if (head.asset_id !== assetId) throw new AppError(409, 'asset_mismatch', 'この作品は、別の資産から作られています。');
      if (restate !== undefined) {
        // 明示の再保存（restate）。通常の保存とは別の判定（違いを承知の上で、同じ token の上に版を積む）。通常の経路は下の else で変えない
        result = appendRestated({ db, head, workId, baseSeq, token, restate, written, insert, at });
      } else if (head.token === token) {
        checkedExisting(head, written, workId);
        result = { created: false, workId, versionId: head.id };
      } else {
        // 壊れた最新の版の上には積まない（読めない版を土台にした履歴は、どれが正しいか分からなくなる）
        if (!readMeshVersion(head)) throw new AppError(500, 'version_broken', '保存された版を読めません。');
        if (head.seq !== baseSeq) throw new AppError(409, 'conflict', '作品が別の画面で更新されています。開き直してください。');
        result = { created: true, workId, versionId: insert(workId, head.seq + 1) };
        db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(at, workId);
      }
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// ---- 読み取り（SELECT のみ。一覧・作品の応答に asset（資産の文書全体）と shape は含めない。版の 1 件だけが全体を返す）----

/** works の列の型（改ざん・破損の検出）。名前は文字列で NAME_MAX 以内、日付は 40 文字以内の文字列。 */
const workColumnsOk = (name, createdAt, updatedAt) => typeof name === 'string' && name.length <= NAME_MAX && time(createdAt) && time(updatedAt);

/** 版の要約（asset と shape を除く。source は来歴の要点 tier / provider / mock だけ。prompt・jobId・費用は版の 1 件 GET だけ）。 */
function versionSummary(v) {
  const rest = { ...v };
  delete rest.asset;
  delete rest.shape;
  rest.source = { tier: v.source.tier, provider: v.source.provider, mock: v.source.mock };
  return rest;
}

const VERSION_COLUMNS = 'id, seq, asset_id, original_sha256, token, shape, snapshot_json, created_at';

/** 一覧: 更新の新しい順（WorkStore.list と同じ並び）。limit + 1 件を読んで more を決める。最新の版が読めない・版が無い行は { id, broken: true }（一覧全体は落とさない）。 */
export function listMeshWorks(db, { limit, assetId = null }) {
  const rows = db.prepare(`SELECT w.id, w.name, w.created_at, w.updated_at, (SELECT COUNT(*) FROM mesh_versions c WHERE c.work_id = w.id) AS n,
      h.id AS hid, h.seq, h.asset_id, h.original_sha256, h.token, h.shape, h.snapshot_json, h.created_at AS hcreated
    FROM works w LEFT JOIN mesh_versions h ON h.work_id = w.id AND h.seq = (SELECT MAX(seq) FROM mesh_versions WHERE work_id = w.id)
    WHERE w.content = 'mesh' AND (? IS NULL OR EXISTS (SELECT 1 FROM mesh_versions a WHERE a.work_id = w.id AND a.asset_id = ?))
    ORDER BY w.updated_at DESC, w.rowid DESC LIMIT ?`).all(assetId, assetId, Math.min(limit, MESH_WORKS_LIST_MAX) + 1);
  const shown = Math.min(limit, MESH_WORKS_LIST_MAX);
  const works = [];
  for (const r of rows.slice(0, shown)) {
    let v = null;
    try { v = readMeshVersion({ id: r.hid, seq: r.seq, asset_id: r.asset_id, original_sha256: r.original_sha256, token: r.token, shape: r.shape, snapshot_json: r.snapshot_json, created_at: r.hcreated }); } catch { /* 壊れた行は broken */ }
    if (!v || !workColumnsOk(r.name, r.created_at, r.updated_at)) { works.push({ id: r.id, broken: true }); continue; }
    works.push({
      id: r.id, name: r.name, createdAt: r.created_at, updatedAt: r.updated_at, versionCount: r.n,
      head: {
        id: v.id, seq: v.seq, savedAt: v.savedAt, assetId: v.assetId, token: v.token, color: v.color, material: v.material,
        mock: v.source.mock, tier: v.source.tier, provider: v.source.provider, dimensions: v.check.dimensions, level: v.check.level,
      },
    });
  }
  return { works, more: rows.length > shown };
}

/** 作品 1 件（版は seq の降順で最大 MESH_VERSIONS_RETURNED 件の要約。読めない版は { id, seq, broken: true }）。無い・設計の作品なら null。 */
export function readMeshWork(db, workId) {
  const view = meshWorkView(db, workId);
  if (!view) return null;
  if (!workColumnsOk(view.name, view.createdAt, view.updatedAt)) throw new AppError(500, 'version_broken', '保存された作品を読めません。');
  const versions = db.prepare(`SELECT ${VERSION_COLUMNS} FROM mesh_versions WHERE work_id = ? ORDER BY seq DESC LIMIT ?`).all(workId, MESH_VERSIONS_RETURNED).map((row) => {
    let v = null;
    try { v = readMeshVersion(row); } catch { /* 壊れた行は broken */ }
    return v ? versionSummary(v) : { id: row.id, seq: row.seq, broken: true };
  });
  return { id: view.id, name: view.name, createdAt: view.createdAt, updatedAt: view.updatedAt, versionCount: view.versionCount, versions };
}

/** 版 1 件（asset を含む。保存の応答の version と同じ形）。別の作品の版・設計の作品の id は null。読めなければ 500 version_broken。 */
export function readMeshWorkVersion(db, workId, versionId) {
  const row = db.prepare(`SELECT v.* FROM mesh_versions v JOIN works w ON w.id = v.work_id AND w.content = 'mesh' WHERE v.work_id = ? AND v.id = ?`).get(workId, versionId);
  return row ? meshVersionView(row) : null;
}
