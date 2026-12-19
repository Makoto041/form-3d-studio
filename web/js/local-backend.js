// プレビュー版（サーバーなし）の裏側。web/js/api.js と同じ窓口を、このブラウザの中だけで満たす。
//  - 指示の解釈: サーバーのモックと同じ決定論的な規則（shared/assistant.js の respond。旧形式の指示と、プラン方式の設計モデル v2 の両方）。AI は呼ばない。
//  - 作品と版: この端末の localStorage に保存する（ほかの端末やサーバーとは同期しない）。
//  - 検証: サーバーと同じ（shared/design.js の窓口、保存時は書き出し解像度でも組み立てる）。通らない設計は保存しない。
//  - 書き出し: STL / GLB / 3MF。品質レポートに「問題」があれば not_exportable で止める（サーバーと同じ）。
//  - 参考画像: 形式と寸法は検証するが、解析はしない（サーバーのモックと同じ文言で、解析していないと返す）。
// 応答の形・版の番号（最大 + 1）・並び順・エラーコードは server/app.js と server/db.js に合わせている。
//
// localStorage を選んだ理由: 設計データは 1 版あたり 1KB に満たない JSON で、容量（およそ 5MB）に対して十分小さい。
// 1 つのキーへの 1 回の書き込みで全体が切り替わる。更新は read → write の間に await を挟まず、さらにタブ間ロックで排他する（下の exclusive）。
// 下書きと同じ仕組みなので、消える条件（ブラウザのデータ削除など）も同じになる。
// 画像のような大きなデータを保存するようになったら IndexedDB へ移す。
import { ApiError } from './api-error.js';
import { NAME_MAX, PROMPT_MAX } from '../../shared/spec.js';
import { MOCK_IMAGE_NOTE, respond } from '../../shared/assistant.js';
import { buildDesign, checkDesign, kindLabel, normalizeDesign, reportDesign, validateDesign } from '../../shared/design.js';
import { inspectMesh } from '../../shared/geometry/inspect.js';
import { DEFAULT_PRINTER } from '../../shared/quality.js';
import { toGlb, toStl } from '../../shared/geometry/export.js';
import { to3mf } from '../../shared/geometry/threemf.js';
import { loadKernel } from '../../shared/kernel.js';

export const STORE_KEY = 'form-studio-works-v1';
export const MODEL_LINK = '#form-model/';
export const MAX_VERSIONS_RETURNED = 100;
const SOURCES = ['ai', 'manual', 'restore'];
const ID = /^[0-9a-f-]{36}$/;
const MODEL = 'mock-rules-v2'; // server/providers/mock.js と同じ（test/local-backend.test.js が一致を確かめる）
const EXPORT_TYPES = { stl: 'model/stl', glb: 'model/gltf-binary', '3mf': 'model/3mf' };

// 参考画像の検査。server/image.js の readImage と同じ規則・同じエラーコード（Buffer を使わずブラウザで動かすため、別に書いている。test が両者の一致を確かめる）。
export const IMAGE_LIMITS = Object.freeze({ bytes: 1_200_000, side: 1600, types: ['image/jpeg', 'image/png'] });
const u16 = (b, at) => (b[at] << 8) | b[at + 1];
const u32 = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
function pngSize(b) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || sig.some((x, i) => b[i] !== x) || String.fromCharCode(b[12], b[13], b[14], b[15]) !== 'IHDR') return null;
  return { width: u32(b, 16), height: u32(b, 20) };
}
function jpegSize(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: u16(b, at + 5), width: u16(b, at + 7) };
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { at += 2; continue; }
    at += 2 + u16(b, at + 2);
  }
  return null;
}
export function readImage(input) {
  if (input === undefined || input === null) return null;
  const bad = (message) => new ApiError('invalid_image', message, 400);
  if (typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !['mediaType', 'data'].includes(key))) throw bad('画像の形式が不正です。');
  if (!IMAGE_LIMITS.types.includes(input.mediaType)) throw bad('参考画像は JPEG か PNG にしてください。');
  if (typeof input.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.data) || input.data.length % 4 !== 0) throw bad('画像データを読み取れませんでした。');
  const bytes = Uint8Array.from(atob(input.data), (c) => c.charCodeAt(0));
  if (bytes.length > IMAGE_LIMITS.bytes) throw new ApiError('image_too_large', '参考画像が大きすぎます。', 413);
  const size = input.mediaType === 'image/png' ? pngSize(bytes) : jpegSize(bytes);
  if (!size || !(size.width > 0 && size.height > 0)) throw bad('画像の中身が、指定された形式（JPEG / PNG）と一致しません。');
  if (size.width > IMAGE_LIMITS.side || size.height > IMAGE_LIMITS.side) throw new ApiError('image_too_large', `参考画像は 1 辺 ${IMAGE_LIMITS.side}px 以内にしてください。`, 413);
  return { mediaType: input.mediaType, width: size.width, height: size.height, bytes: bytes.length };
}

/** 形状カーネル（WASM）の読み込み。失敗は画面に理由が出るエラーにする。 */
async function ready() {
  try { await loadKernel(); } catch { throw new ApiError('kernel_unavailable', '形を作る部品（形状カーネル）を読み込めませんでした。通信を確認して、ページを開き直してください。', 503); }
}
const NOTICE = 'プレビュー版: サーバーを使わず、このブラウザだけで動いています。指示はモック応答（実際の AI は呼ばず、決まった規則で解釈）で処理し、作品はこの端末のブラウザ内に保存します。ほかの端末や自宅サーバーとは同期しません。ブラウザのデータを消すと作品も消えます。';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isVersion = (v) => isObject(v) && typeof v.id === 'string' && Number.isInteger(v.seq) && v.seq >= 1 && isObject(v.spec);
const isWork = (w) => isObject(w) && typeof w.id === 'string' && ID.test(w.id) && typeof w.name === 'string'
  && typeof w.createdAt === 'string' && typeof w.updatedAt === 'string' && Array.isArray(w.versions) && w.versions.length > 0 && w.versions.every(isVersion);

export const LOCK_NAME = 'form-studio-works-v1-write';

// 更新（読む → 変える → 書く）の排他。localStorage 自体は、複数のタブ（別プロセスのことがある）にまたがる
// 「読んで書く」の不可分性を保証しない。そこで更新はすべて、ロックを取ってから最新を読み直して行う。
//  - Web Locks API（navigator.locks）があれば、同じオリジンのタブ間で排他する（iOS Safari 15.4+）。
//  - 無い環境（古いブラウザ・Node のテスト）では、同じ JS コンテキストの中だけで直列化する（下の連鎖）。
//    この場合、タブ間の排他はできない（従来と同じ水準）。
let fallbackChain = Promise.resolve();
function fallbackLocks() {
  return {
    request(_name, fn) {
      const run = fallbackChain.then(() => fn());
      fallbackChain = run.catch(() => {});
      return run;
    },
  };
}
function defaultLocks() {
  const locks = globalThis.navigator?.locks;
  return locks && typeof locks.request === 'function' ? locks : fallbackLocks();
}

// 一覧に出す種類の名前。今の形式で読めない版（古い push で保存した設計など）が 1 件あっても、
// 一覧全体を落とさない。名前が出せないときは null（画面は type などの代わりの表示に落ちる）。
function safeKind(spec) {
  try {
    return kindLabel(spec);
  } catch {
    return null;
  }
}

/**
 * @param {{storage: Storage, now?: () => Date, uuid?: () => string, locks?: {request: (name: string, fn: () => unknown) => Promise<unknown>}}} deps
 *   storage は localStorage と同じ getItem / setItem を持つもの（テストでは偽物を渡す）。
 *   locks は navigator.locks と同じ request(name, fn) を持つもの（省略時は Web Locks、無ければ同一コンテキスト内の直列化）。
 */
export function createLocalBackend({ storage, now = () => new Date(), uuid = () => globalThis.crypto.randomUUID(), locks = defaultLocks() }) {
  // fn は同期の関数で、not_found や保存の失敗を同期で throw する。async で包んで、必ず「拒否された Promise」にして返す。
  // 同期の throw をそのまま渡すと、実装によってはロックが解放されない（Node 24 の navigator.locks で実測。
  // 以後、同じ名前の更新がすべて待ち続ける。Chromium は仕様どおり解放する）。
  const exclusive = (fn) => locks.request(LOCK_NAME, async () => fn());
  /** 保存されている全体を読む。壊れている部分は捨てずに残し、読める作品だけを返す。 */
  function read() {
    let raw;
    try { raw = storage.getItem(STORE_KEY); } catch { throw new ApiError('storage_unavailable', 'この端末の保存領域を読めません（ブラウザの設定で保存が無効になっている可能性があります）。', 507); }
    if (raw === null || raw === undefined) return { works: [], damaged: [] };
    let data = null;
    try { data = JSON.parse(raw); } catch { /* 下で退避する */ }
    if (!isObject(data) || !Array.isArray(data.works)) {
      // 全体が読めないときは、元のデータを別のキーへ退避してから空の状態で続ける（上書きして失わない）。
      // 退避は 1 回だけ（退避できたら元のキーを空の状態に置き換えるので、次に読むときは壊れていない）。
      try {
        storage.setItem(`${STORE_KEY}.corrupt-${now().toISOString()}`, raw);
        storage.setItem(STORE_KEY, JSON.stringify({ version: 1, works: [], damaged: [] }));
      } catch {
        throw new ApiError('storage_corrupt', 'この端末に保存した作品のデータが壊れていて、退避もできませんでした。データを守るため、保存を中止しました。', 507);
      }
      return { works: [], damaged: [] };
    }
    const damaged = Array.isArray(data.damaged) ? [...data.damaged] : [];
    const works = [];
    for (const entry of data.works) (isWork(entry) ? works : damaged).push(entry);
    return { works, damaged };
  }

  function write({ works, damaged }) {
    const json = JSON.stringify({ version: 1, works, damaged });
    try {
      storage.setItem(STORE_KEY, json);
    } catch {
      throw new ApiError('storage_full', 'この端末の保存領域に書き込めませんでした（容量がいっぱいか、ブラウザの設定で保存が無効です）。不要な作品を削除してから、もう一度保存してください。', 507);
    }
  }

  const latest = (work) => work.versions.reduce((a, b) => (b.seq > a.seq ? b : a));
  const workView = (work) => ({
    id: work.id, name: work.name, createdAt: work.createdAt, updatedAt: work.updatedAt,
    versions: [...work.versions].sort((a, b) => b.seq - a.seq).slice(0, MAX_VERSIONS_RETURNED),
  });
  const notFound = (message = '作品が見つかりません。') => new ApiError('not_found', message, 404);
  const find = (data, id) => (typeof id === 'string' && ID.test(id) ? data.works.find((work) => work.id === id) : undefined);

  function requireSpec(input) {
    const result = validateDesign(input);
    if (!result.ok) throw new ApiError('invalid_spec', '設計データが不正です: ' + result.errors.map((e) => `${e.path} ${e.message}`).join(' '), 400);
    return result.spec;
  }

  function onlyKeys(body, keys) {
    if (!isObject(body)) throw new ApiError('invalid_request', '保存する内容が不正です。', 400);
    for (const key of Object.keys(body)) {
      if (!keys.includes(key)) throw new ApiError('invalid_request', `未知の項目です: ${key}`, 400);
    }
  }

  function optionalText(value, name, max) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || value.length > max) throw new ApiError('invalid_request', `${name} は ${max} 文字以内の文字列です。`, 400);
    return value;
  }

  function optionalId(value, name) {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) throw new ApiError('invalid_request', `${name} は UUID の形式で指定してください。`, 400);
    return value;
  }
  // サーバーと同じ契約: 任意の id / versionId（新規）、versionId（版の追加）。既にあれば上書きせず 409 already_exists。
  const alreadyExists = (what) => new ApiError('already_exists', `指定された${what}の id は、すでに使われています。`, 409);
  const versionIdTaken = (data, id) => id !== undefined && data.works.some((work) => work.versions.some((v) => v.id === id));

  function versionInput(body, { newWork = false } = {}) {
    onlyKeys(body, newWork ? ['spec', 'source', 'prompt', 'reply', 'id', 'versionId'] : ['spec', 'source', 'prompt', 'reply', 'versionId']);
    const ids = { id: newWork ? optionalId(body.id, 'id') : undefined, versionId: optionalId(body.versionId, 'versionId') };
    if (!SOURCES.includes(body.source)) throw new ApiError('invalid_request', `source は ${SOURCES.join(' / ')} のいずれかです。`, 400);
    const spec = requireSpec(body.spec);
    // 保存の入口では、実際に書き出す解像度でも組み立てて確かめる（サーバーと同じ）。
    const problem = checkDesign(spec, { thorough: true });
    if (problem) throw new ApiError('invalid_spec', problem, 400);
    return { spec, source: body.source, prompt: optionalText(body.prompt, 'prompt', PROMPT_MAX), reply: optionalText(body.reply, 'reply', 2000), ...ids };
  }

  const newVersion = (seq, input, at) => ({ id: input.versionId ?? uuid(), seq, spec: input.spec, source: input.source, prompt: input.prompt, reply: input.reply, createdAt: at });
  const budget = () => ({ month: now().toISOString().slice(0, 7), monthlyBudgetUsd: 0, spentUsd: 0, remainingUsd: 0, requestsToday: 0, dailyRequestLimit: 0 });

  return {
    async health() {
      // 保存領域を読めなくても起動は止めない（生成・編集・書き出しは使える）。保存・一覧は失敗として伝え、起動時にも知らせる。
      let storageWarning = null;
      try { read(); } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'storage_unavailable') throw error;
        storageWarning = `${error.message}作品の保存と一覧は使えません。`;
      }
      return {
        ok: true,
        provider: { name: 'mock', model: MODEL, billable: false, vision: false, reason: 'プレビュー版（サーバーなし）のため、モック応答で動作します。' },
        budget: budget(),
        printer: DEFAULT_PRINTER,
        limits: { promptMax: PROMPT_MAX, nameMax: NAME_MAX },
        storage: 'device',
        notice: NOTICE,
        ...(storageWarning ? { storageWarning } : {}),
      };
    },

    /** サーバーのモックと同じ規則で解釈する（server/app.js の generate とモックプロバイダーと同じ経路）。外部には何も送らない。
     *  引数の並びはサーバー版（web/js/api.js）と同じ。cancel は待機の中断用の AbortSignal（中断されたら何も返さず code: 'cancelled'）。 */
    async generate(prompt, spec, cancel = null, imageInput = null) {
      const cancelled = () => new ApiError('cancelled', '取り消しました。');
      if (cancel?.aborted) throw cancelled();
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > PROMPT_MAX) {
        throw new ApiError('invalid_request', `指示は 1〜${PROMPT_MAX} 文字で入力してください。`, 400);
      }
      const current = spec === undefined || spec === null ? null : requireSpec(spec);
      const image = readImage(imageInput);
      await ready();
      if (cancel?.aborted) throw cancelled();
      const result = respond(prompt.trim(), current);
      const invalid = (detail) => new ApiError('ai_invalid_output', `AI の出力が仕様に合いませんでした。現在の形は変更していません。${detail ? `（${detail}）` : ''}`, 502);
      // モックプロバイダー（server/providers/mock.js）と同じ形に包む。respond() が適用まで済ませた設計を返す（plan は返さない）。
      const candidate = result.spec;
      const reply = image ? `${result.reply}\n${MOCK_IMAGE_NOTE}` : result.reply;
      const created = result.changed && result.plan ? result.plan.start !== 'current' : false;
      const changes = result.changes ?? [];
      if (typeof reply !== 'string') throw invalid();
      let next = current;
      let notes = [];
      if (candidate !== null && candidate !== undefined) {
        const normalized = normalizeDesign(candidate);
        if (!normalized.ok) throw invalid();
        const problem = checkDesign(normalized.spec, { thorough: true });
        if (problem) throw new ApiError('ai_invalid_output', `AI の出力からは形を作れませんでした。現在の形は変更していません。（${problem}）`, 502);
        next = normalized.spec;
        notes = normalized.notes;
      }
      const changed = next !== null && JSON.stringify(next) !== JSON.stringify(current);
      return {
        reply: [reply, ...notes].join('\n'),
        spec: next,
        changed,
        created: changed && (created || current === null),
        changes: changes.map((change) => change.text).filter((text) => typeof text === 'string').slice(0, 60),
        image: image ? { received: true, analyzed: false, observations: [] } : null,
        provider: 'mock',
        model: MODEL,
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        budget: budget(),
      };
    },

    async listWorks() {
      const { works } = read();
      // 更新が新しい順。同じ時刻なら、後から作ったものを先に（サーバーの ORDER BY updated_at DESC, rowid DESC と同じ）。
      const ordered = works.map((work, index) => ({ work, index }))
        .sort((a, b) => (a.work.updatedAt < b.work.updatedAt ? 1 : a.work.updatedAt > b.work.updatedAt ? -1 : b.index - a.index));
      return {
        works: ordered.map(({ work }) => {
          const { spec } = latest(work);
          return { id: work.id, name: work.name, type: spec.type ?? null, kind: safeKind(spec), color: spec.color, material: spec.material, createdAt: work.createdAt, updatedAt: work.updatedAt, versionCount: work.versions.length };
        }),
      };
    },

    async getWork(id) {
      const work = find(read(), id);
      if (!work) throw notFound();
      return { work: workView(work) };
    },

    async createWork(version) {
      await ready();
      const input = versionInput(version, { newWork: true });
      return exclusive(() => {
        const data = read(); // ロックを取ったあとに読む（最新の状態から変える）
        if (input.id !== undefined && data.works.some((w) => w.id === input.id)) throw alreadyExists('作品');
        if (versionIdTaken(data, input.versionId)) throw alreadyExists('版');
        const at = now().toISOString();
        const work = { id: input.id ?? uuid(), name: input.spec.name, createdAt: at, updatedAt: at, versions: [newVersion(1, input, at)] };
        data.works.push(work);
        write(data);
        return { work: workView(work) };
      });
    },

    async addVersion(id, version) {
      await ready();
      const input = versionInput(version);
      return exclusive(() => {
        const data = read();
        const work = find(data, id);
        if (!work) throw notFound();
        if (versionIdTaken(data, input.versionId)) throw alreadyExists('版');
        const at = now().toISOString();
        // 版は追記のみ。番号は「いまある最大 + 1」（途中の版が欠けていても重複しない）。
        work.versions.push(newVersion(latest(work).seq + 1, input, at));
        work.name = input.spec.name;
        work.updatedAt = at;
        write(data);
        return { work: workView(work) };
      });
    },

    async deleteWork(id) {
      return exclusive(() => {
        const data = read();
        const index = data.works.findIndex((work) => work.id === id);
        if (index < 0) throw notFound();
        data.works.splice(index, 1);
        write(data);
        return { ok: true };
      });
    },

    /** 履歴の「STL / GLB」リンクの行き先。サーバーが無いので、押されたときに modelFile() で作る（installModelLinks）。 */
    modelUrl: (id, versionId, ext) => `${MODEL_LINK}${id}/${versionId}.${ext}`,

    /** 保存済みの版から書き出しファイルを作る。サーバーの /api/works/:id/model.(stl|glb|3mf) と同じ検証（メッシュの基本検証と品質レポートのゲート）を通す。 */
    async modelFile(id, versionId, ext) {
      if (!(ext in EXPORT_TYPES)) throw new ApiError('invalid_request', '書き出しの形式が不正です。', 400);
      const work = find(read(), id);
      if (!work) throw notFound();
      const version = versionId ? work.versions.find((v) => v.id === versionId) : latest(work);
      if (!version) throw notFound('指定の版が見つかりません。');
      const spec = requireSpec(version.spec);
      await ready();
      let design;
      try { design = buildDesign(spec, 'export', { measure: true }); } catch { throw new ApiError('invalid_mesh', 'この版からメッシュを生成できなかったため、出力を中止しました。', 500); }
      if (!design.parts.every((part) => inspectMesh(part.mesh).valid)) throw new ApiError('invalid_mesh', 'メッシュの基本検証に失敗したため、出力を中止しました。', 500);
      const report = reportDesign(spec, DEFAULT_PRINTER, design);
      if (!report.exportable) {
        const blocking = report.blocking ?? [];
        throw new ApiError('not_exportable', `品質レポートに「問題」があるため、出力を中止しました${blocking.length ? `（${blocking.join('、')}）` : ''}。設計を直してから書き出してください。`, 422);
      }
      // STL と 3MF は造形用（部品を並べた姿勢）、GLB は表示用（組み立てた姿勢）。
      const data = ext === 'stl' ? toStl(design.plate)
        : ext === 'glb' ? toGlb(design.display, { color: spec.color, name: spec.name })
          : await to3mf(design.parts.map((part) => ({ name: part.label, mesh: part.mesh })), { title: spec.name });
      return { name: `${spec.name}-v${version.seq}`, ext, type: EXPORT_TYPES[ext], data };
    },
  };
}

/** modelUrl() のリンクから作品・版・形式を取り出す（形式が違えば null）。 */
export function parseModelLink(href) {
  const at = String(href).indexOf(MODEL_LINK);
  const m = at < 0 ? null : /^([0-9a-f-]{36})\/([0-9a-f-]{36})\.(stl|glb|3mf)$/.exec(String(href).slice(at + MODEL_LINK.length));
  return m ? { id: m[1], versionId: m[2], ext: m[3] } : null;
}

/**
 * 履歴の書き出しリンク（modelUrl）を、端末内での生成に差し替える。画面のコードは変えない。
 * @param {Document} doc
 * @param {{modelFile: Function}} backend
 * @param {(file: {name: string, ext: string, type: string, data: ArrayBuffer}) => Promise<unknown>} deliver
 * @param {(text: string, kind: string) => void} notify
 */
export function installModelLinks(doc, backend, deliver, notify) {
  doc.addEventListener('click', async (event) => {
    const link = event.target?.closest?.(`a[href*="${MODEL_LINK}"]`);
    const target = link && parseModelLink(link.getAttribute('href'));
    if (!target) return;
    event.preventDefault();
    try {
      await deliver(await backend.modelFile(target.id, target.versionId, target.ext));
    } catch (error) {
      notify(error instanceof ApiError ? error.message : '書き出しに失敗しました。', 'error');
    }
  });
}
