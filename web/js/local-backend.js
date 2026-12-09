// プレビュー版（サーバーなし）の裏側。web/js/api.js と同じ窓口を、このブラウザの中だけで満たす。
//  - 指示の解釈: サーバーのモックと同じ決定論的な規則（shared/interpret.js）。AI は呼ばない。
//  - 作品と版: この端末の localStorage に保存する（ほかの端末やサーバーとは同期しない）。
//  - 検証: サーバーと同じ（validateSpec とメッシュの基本検証）。通らない設計は保存しない。
// 応答の形・版の番号（最大 + 1）・並び順・エラーコードは server/app.js と server/db.js に合わせている。
//
// localStorage を選んだ理由: 設計データは 1 版あたり 1KB に満たない JSON で、容量（およそ 5MB）に対して十分小さい。
// 1 つのキーへの 1 回の書き込みで全体が切り替わる。更新は read → write の間に await を挟まず、さらにタブ間ロックで排他する（下の exclusive）。
// 下書きと同じ仕組みなので、消える条件（ブラウザのデータ削除など）も同じになる。
// 画像のような大きなデータを保存するようになったら IndexedDB へ移す。
import { ApiError } from './api-error.js';
import { NAME_MAX, PROMPT_MAX, buildMesh, normalizeSpec, validateSpec } from '../../shared/spec.js';
import { inspectMesh } from '../../shared/geometry/inspect.js';
import { interpret } from '../../shared/interpret.js';
import { DEFAULT_PRINTER } from '../../shared/quality.js';
import { toGlb, toStl } from '../../shared/geometry/export.js';

export const STORE_KEY = 'form-studio-works-v1';
export const MODEL_LINK = '#form-model/';
export const MAX_VERSIONS_RETURNED = 100;
const SOURCES = ['ai', 'manual', 'restore'];
const ID = /^[0-9a-f-]{36}$/;
const MODEL = 'mock-rules-v1';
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

/**
 * @param {{storage: Storage, now?: () => Date, uuid?: () => string, locks?: {request: (name: string, fn: () => unknown) => Promise<unknown>}}} deps
 *   storage は localStorage と同じ getItem / setItem を持つもの（テストでは偽物を渡す）。
 *   locks は navigator.locks と同じ request(name, fn) を持つもの（省略時は Web Locks、無ければ同一コンテキスト内の直列化）。
 */
export function createLocalBackend({ storage, now = () => new Date(), uuid = () => globalThis.crypto.randomUUID(), locks = defaultLocks() }) {
  const exclusive = (fn) => locks.request(LOCK_NAME, fn);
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
    const result = validateSpec(input);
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

  function versionInput(body) {
    onlyKeys(body, ['spec', 'source', 'prompt', 'reply']);
    if (!SOURCES.includes(body.source)) throw new ApiError('invalid_request', `source は ${SOURCES.join(' / ')} のいずれかです。`, 400);
    const spec = requireSpec(body.spec);
    if (!inspectMesh(buildMesh(spec, 'preview')).valid) throw new ApiError('invalid_spec', 'この設計からは正しいメッシュを生成できません。', 400);
    return { spec, source: body.source, prompt: optionalText(body.prompt, 'prompt', PROMPT_MAX), reply: optionalText(body.reply, 'reply', 2000) };
  }

  const newVersion = (seq, input, at) => ({ id: uuid(), seq, spec: input.spec, source: input.source, prompt: input.prompt, reply: input.reply, createdAt: at });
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
        provider: { name: 'mock', model: MODEL, billable: false, reason: 'プレビュー版（サーバーなし）のため、モック応答で動作します。' },
        budget: budget(),
        printer: DEFAULT_PRINTER,
        limits: { promptMax: PROMPT_MAX, nameMax: NAME_MAX },
        storage: 'device',
        notice: NOTICE,
        ...(storageWarning ? { storageWarning } : {}),
      };
    },

    /** サーバーのモックと同じ規則で解釈する。外部には何も送らない。 */
    async generate(prompt, spec) {
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > PROMPT_MAX) {
        throw new ApiError('invalid_request', `指示は 1〜${PROMPT_MAX} 文字で入力してください。`, 400);
      }
      const current = spec === undefined || spec === null ? null : requireSpec(spec);
      const result = interpret(prompt.trim(), current);
      const normalized = normalizeSpec(result.spec);
      if (!normalized.ok || typeof result.reply !== 'string' || !inspectMesh(buildMesh(normalized.spec, 'preview')).valid) {
        throw new ApiError('ai_invalid_output', '指示から正しい形を作れませんでした。現在の形は変更していません。', 502);
      }
      return {
        reply: [result.reply, ...normalized.notes].join('\n'),
        spec: normalized.spec,
        changed: JSON.stringify(normalized.spec) !== JSON.stringify(current),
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
          return { id: work.id, name: work.name, type: spec.type, color: spec.color, material: spec.material, createdAt: work.createdAt, updatedAt: work.updatedAt, versionCount: work.versions.length };
        }),
      };
    },

    async getWork(id) {
      const work = find(read(), id);
      if (!work) throw notFound();
      return { work: workView(work) };
    },

    async createWork(version) {
      const input = versionInput(version);
      return exclusive(() => {
        const data = read(); // ロックを取ったあとに読む（最新の状態から変える）
        const at = now().toISOString();
        const work = { id: uuid(), name: input.spec.name, createdAt: at, updatedAt: at, versions: [newVersion(1, input, at)] };
        data.works.push(work);
        write(data);
        return { work: workView(work) };
      });
    },

    async addVersion(id, version) {
      const input = versionInput(version);
      return exclusive(() => {
        const data = read();
        const work = find(data, id);
        if (!work) throw notFound();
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

    /** 保存済みの版から書き出しファイルを作る。サーバーの /api/works/:id/model.(stl|glb) と同じ検証を通す。 */
    modelFile(id, versionId, ext) {
      if (ext !== 'stl' && ext !== 'glb') throw new ApiError('invalid_request', '書き出しの形式が不正です。', 400);
      const work = find(read(), id);
      if (!work) throw notFound();
      const version = versionId ? work.versions.find((v) => v.id === versionId) : latest(work);
      if (!version) throw notFound('指定の版が見つかりません。');
      const spec = requireSpec(version.spec);
      const mesh = buildMesh(spec, 'export');
      if (!inspectMesh(mesh).valid) throw new ApiError('invalid_mesh', 'メッシュの基本検証に失敗したため、出力を中止しました。', 500);
      return {
        name: `${spec.name}-v${version.seq}`,
        ext,
        type: ext === 'stl' ? 'model/stl' : 'model/gltf-binary',
        data: ext === 'stl' ? toStl(mesh) : toGlb(mesh, { color: spec.color, name: spec.name }),
      };
    },
  };
}

/** modelUrl() のリンクから作品・版・形式を取り出す（形式が違えば null）。 */
export function parseModelLink(href) {
  const at = String(href).indexOf(MODEL_LINK);
  const m = at < 0 ? null : /^([0-9a-f-]{36})\/([0-9a-f-]{36})\.(stl|glb)$/.exec(String(href).slice(at + MODEL_LINK.length));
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
      await deliver(backend.modelFile(target.id, target.versionId, target.ext));
    } catch (error) {
      notify(error instanceof ApiError ? error.message : '書き出しに失敗しました。', 'error');
    }
  });
}
