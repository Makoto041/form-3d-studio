// プレビュー版（サーバーなし）の裏側。偽の保存領域で、サーバーと同じ契約（版の番号・並び・検証・エラーコード）を確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MODEL_LINK, STORE_KEY, createLocalBackend, installModelLinks, parseModelLink } from '../web/js/local-backend.js';
import { ApiError } from '../web/js/api-error.js';
import { startTestApp } from './helpers.js';
import { defaultSpec } from '../shared/spec.js';
import { getSample } from '../shared/model/samples.js';
import { MOCK_IMAGE_NOTE } from '../server/providers/mock.js';
import { readImage as serverReadImage } from '../server/image.js';
import { IMAGE_LIMITS, readImage } from '../web/js/local-backend.js';

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** localStorage と同じ getItem / setItem を持つ偽物。quota を超える書き込みは例外にする。 */
function fakeStorage({ quota = Infinity } = {}) {
  const items = new Map();
  return {
    items,
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem(key, value) {
      if (String(value).length > quota) throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
      items.set(key, String(value));
    },
  };
}

function setup(options = {}) {
  const storage = options.storage ?? fakeStorage(options);
  let tick = 0;
  const backend = createLocalBackend({ storage, now: options.now ?? (() => new Date(Date.UTC(2026, 11, 8, 0, 0, tick++))) });
  return { storage, backend };
}

const version = (spec, extra = {}) => ({ spec, source: 'manual', ...extra });
const rejects = (promise, code) => assert.rejects(promise, (error) => error instanceof ApiError && error.code === code, `code ${code}`);

test('プレビュー版: health はモックであること・課金が無いこと・端末に保存することを返す', async () => {
  const { backend } = setup();
  const health = await backend.health();
  assert.equal(health.provider.name, 'mock');
  assert.equal(health.provider.billable, false);
  assert.equal(health.storage, 'device');
  assert.match(health.notice, /モック応答/);
  assert.match(health.notice, /実際の AI は呼ばず/);
  assert.match(health.notice, /この端末/);
  assert.match(health.notice, /同期しません/);
  assert.deepEqual(health.printer.build, [256, 256, 260]); // サーバーの既定（server/config.js）と同じ
  assert.equal(health.provider.vision, false);
  assert.equal(health.provider.model, 'mock-rules-v2');
  assert.deepEqual([health.budget.spentUsd, health.budget.monthlyBudgetUsd], [0, 0]);
});

test('プレビュー版: 指示の解釈はサーバーのモックと同じ結果になり、通信をしない', async (t) => {
  const { backend } = setup();
  const app = await startTestApp();
  const realFetch = globalThis.fetch;
  try {
    const cases = [
      ['直径15cmの鉢が入る鉢カバー、色はセージ', null],
      ['高さを20mm高くして', defaultSpec('planter')],
      ['200x90x22のペントレー テラコッタ', defaultSpec('planter')],
      ['高さを500mmに', defaultSpec('planter')], // 範囲に合わせた調整の注記も同じ
      ['いい感じにして', defaultSpec('saucer')], // 解釈できない指示は変更なし
    ];
    const expected = [];
    for (const [prompt, spec] of cases) expected.push((await app.call('POST', '/api/generate', spec ? { prompt, spec } : { prompt })).data);
    // ここから先は、通信しようとしたら失敗させる
    globalThis.fetch = () => { throw new Error('プレビュー版は通信しない'); };
    t.after(() => { globalThis.fetch = realFetch; });
    for (const [index, [prompt, spec]] of cases.entries()) {
      const local = await backend.generate(prompt, spec);
      for (const key of ['reply', 'spec', 'changed', 'provider', 'model']) assert.deepEqual(local[key], expected[index][key], `${prompt}: ${key}`);
      assert.deepEqual(local.usage, { inputTokens: 0, outputTokens: 0, costUsd: 0 });
    }
    await rejects(backend.generate('   ', null), 'invalid_request');
    await rejects(backend.generate('あ'.repeat(501), null), 'invalid_request');
    await rejects(backend.generate('高さを150mmに', { ...defaultSpec(), type: 'unknown' }), 'invalid_spec');
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
  }
});

test('プレビュー版: 作成 → 版の追加 → 取得 → 一覧 → 削除。版の番号は最大 + 1、並びは更新が新しい順', async () => {
  const { backend, storage } = setup();
  const spec = defaultSpec('planter');
  const a = (await backend.createWork(version(spec, { source: 'ai', prompt: '鉢カバー', reply: '作りました。' }))).work;
  assert.match(a.id, /^[0-9a-f-]{36}$/);
  assert.equal(a.name, spec.name);
  assert.deepEqual(a.versions.map((v) => [v.seq, v.source, v.prompt, v.reply]), [[1, 'ai', '鉢カバー', '作りました。']]);

  const b = (await backend.createWork(version(defaultSpec('tray')))).work;
  const taller = { ...spec, name: '玄関の鉢', params: { ...spec.params, height: 150 } };
  const a2 = (await backend.addVersion(a.id, version(taller))).work;
  assert.deepEqual(a2.versions.map((v) => v.seq), [2, 1]); // 新しい版が先
  assert.equal(a2.name, '玄関の鉢'); // 作品名は最新の版の名前
  assert.equal(a2.versions[0].spec.params.height, 150);
  assert.equal(a2.versions[1].spec.params.height, spec.params.height); // 過去の版は書き換えない
  assert.ok(a2.updatedAt > a2.createdAt);

  const got = (await backend.getWork(a.id)).work;
  assert.deepEqual(got, a2);
  const list = (await backend.listWorks()).works;
  assert.deepEqual(list.map((w) => [w.id, w.name, w.type, w.versionCount]), [[a.id, '玄関の鉢', 'planter', 2], [b.id, defaultSpec('tray').name, 'tray', 1]]);
  assert.deepEqual(Object.keys(list[0]).sort(), ['color', 'createdAt', 'id', 'kind', 'material', 'name', 'type', 'updatedAt', 'versionCount']);

  // 保存先は 1 つのキーで、ほかの端末やサーバーへは何も送らない（保存領域の中身だけが変わる）
  assert.deepEqual([...storage.items.keys()], [STORE_KEY]);
  // 作り直した裏側（再読み込み後）からも同じ内容が読める
  const reloaded = createLocalBackend({ storage });
  assert.deepEqual((await reloaded.getWork(a.id)).work, a2);

  assert.deepEqual(await backend.deleteWork(b.id), { ok: true });
  assert.deepEqual((await backend.listWorks()).works.map((w) => w.id), [a.id]);
  await rejects(backend.deleteWork(b.id), 'not_found');
  await rejects(backend.getWork(b.id), 'not_found');
  await rejects(backend.addVersion(b.id, version(spec)), 'not_found');
  await rejects(backend.getWork('../../etc/passwd'), 'not_found');
});

test('プレビュー版: 版の番号は、途中の版が欠けていても重複しない（最大 + 1）', async () => {
  const { backend, storage } = setup();
  const spec = defaultSpec();
  const { work } = await backend.createWork(version(spec));
  await backend.addVersion(work.id, version(spec));
  await backend.addVersion(work.id, version(spec));
  // v2 だけが失われた状態を作る
  const data = JSON.parse(storage.getItem(STORE_KEY));
  data.works[0].versions = data.works[0].versions.filter((v) => v.seq !== 2);
  storage.setItem(STORE_KEY, JSON.stringify(data));
  const next = (await backend.addVersion(work.id, version(spec))).work;
  assert.deepEqual(next.versions.map((v) => v.seq), [4, 3, 1]);
});

test('プレビュー版: 不正な設計・未知の項目・不正な source は保存しない（サーバーと同じ検証）', async () => {
  const { backend, storage } = setup();
  const spec = defaultSpec();
  await rejects(backend.createWork(version({ ...spec, params: { ...spec.params, height: 99999 } })), 'invalid_spec');
  await rejects(backend.createWork(version({ ...spec, type: 'teapot' })), 'invalid_spec');
  await rejects(backend.createWork({ spec, source: 'robot' }), 'invalid_request');
  await rejects(backend.createWork({ spec, source: 'manual', admin: true }), 'invalid_request');
  await rejects(backend.createWork({ spec, source: 'manual', prompt: 'あ'.repeat(501) }), 'invalid_request');
  await rejects(backend.createWork(null), 'invalid_request');
  assert.equal(storage.items.size, 0); // 何も書き込まれていない
  const { work } = await backend.createWork(version(spec));
  await rejects(backend.addVersion(work.id, version({ ...spec, material: 'gold' })), 'invalid_spec');
  assert.equal((await backend.getWork(work.id)).work.versions.length, 1);
});

test('プレビュー版: 保存領域がいっぱいのときは理由を返し、保存済みのデータを壊さない', async () => {
  const storage = fakeStorage();
  const { backend } = setup({ storage });
  const spec = defaultSpec();
  const { work } = await backend.createWork(version(spec));
  const before = storage.getItem(STORE_KEY);
  storage.setItem = () => { throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' }); };
  await assert.rejects(backend.addVersion(work.id, version(spec)), (error) => error instanceof ApiError && error.code === 'storage_full' && /保存領域/.test(error.message) && /削除/.test(error.message));
  await rejects(backend.createWork(version(spec)), 'storage_full');
  assert.equal(storage.getItem(STORE_KEY), before);
  assert.equal((await backend.getWork(work.id)).work.versions.length, 1); // 失敗した版は見えない
});

test('プレビュー版: 保存領域を読めないときは、health は起動を止めず警告を返し、保存・一覧は失敗する', async () => {
  const storage = { getItem() { throw new Error('SecurityError'); }, setItem() { throw new Error('SecurityError'); } };
  const { backend } = setup({ storage });
  const health = await backend.health();
  assert.equal(health.ok, true);
  assert.match(health.storageWarning, /保存領域を読めません/);
  assert.match(health.storageWarning, /保存と一覧は使えません/);
  await rejects(backend.listWorks(), 'storage_unavailable');
  await rejects(backend.createWork(version(defaultSpec('planter'))), 'storage_unavailable');
  // 保存領域が使えても警告は付かない
  assert.equal((await setup().backend.health()).storageWarning, undefined);
  // 生成と書き出しは保存領域に触れない
  assert.equal((await backend.generate('高さを20mm高くして', defaultSpec('planter'))).provider, 'mock');
});

test('プレビュー版: window.localStorage の取得そのものが例外でも、api.js の読み込みは失敗せず、保存は明示的に失敗する', async (t) => {
  // build:static と同じく config.js の BACKEND だけを 'local' にした web/ の写しを作って読み込む（../../shared は元のものを指す）。
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'form-api-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  await fs.cp(path.join(root, 'web'), path.join(tmp, 'web'), { recursive: true });
  await fs.symlink(path.join(root, 'shared'), path.join(tmp, 'shared'), 'dir');
  const config = path.join(tmp, 'web/js/config.js');
  await fs.writeFile(config, (await fs.readFile(config, 'utf8')).replace("BACKEND = 'server'", "BACKEND = 'local'"));
  const saved = Object.fromEntries(['window', 'document', 'CustomEvent'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const events = [];
  globalThis.window = { dispatchEvent: (event) => events.push(event) };
  Object.defineProperty(globalThis.window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError'); } });
  globalThis.document = { addEventListener() {} };
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  t.after(() => { for (const [key, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });

  const { api } = await import(pathToFileURL(path.join(tmp, 'web/js/api.js')).href); // 例外で読み込みが失敗しない
  const health = await api.health();
  assert.equal(health.ok, true);
  assert.match(health.storageWarning, /保存領域/);
  // 写しの api.js は別のモジュールなので、ApiError は class ではなく code で確かめる
  const failsWith = (promise) => assert.rejects(promise, (error) => error instanceof Error && error.code === 'storage_unavailable' && /保存領域/.test(error.message));
  await failsWith(api.listWorks());
  await failsWith(api.createWork(version(defaultSpec('planter'))));
  assert.equal((await api.generate('直径15cmの鉢が入る鉢カバー', null)).provider, 'mock'); // 生成は使える
});

test('プレビュー版: 壊れたデータは捨てずに退避し、読める作品はそのまま使える', async () => {
  // 全体が JSON として読めない: 別のキーへ退避して、空の状態で続ける
  const raw = '{"works": [こわれている';
  const broken = fakeStorage();
  broken.setItem(STORE_KEY, raw);
  const first = setup({ storage: broken });
  assert.deepEqual((await first.backend.listWorks()).works, []);
  assert.deepEqual((await first.backend.listWorks()).works, []); // 何度読んでも、退避は 1 回だけ
  await first.backend.health();
  const backups = [...broken.items.keys()].filter((key) => key.startsWith(`${STORE_KEY}.corrupt-`));
  assert.equal(backups.length, 1);
  assert.equal(broken.getItem(backups[0]), raw);
  await first.backend.createWork(version(defaultSpec()));
  assert.equal((await first.backend.listWorks()).works.length, 1);
  assert.equal(broken.getItem(backups[0]), raw); // 退避したデータは保存後も残る

  // 退避もできないときは、上書きせずに止める
  const full = fakeStorage();
  full.setItem(STORE_KEY, 'not json');
  full.setItem = () => { throw new Error('quota'); };
  await rejects(setup({ storage: full }).backend.listWorks(), 'storage_corrupt');
  assert.equal(full.getItem(STORE_KEY), 'not json');

  // 一部の作品だけが壊れている: 読める作品は使え、壊れた分は書き込みのあとも残る
  const { backend, storage } = setup();
  const good = (await backend.createWork(version(defaultSpec()))).work;
  const data = JSON.parse(storage.getItem(STORE_KEY));
  const damaged = [{ id: 'x', name: 42 }, { ...data.works[0], id: '11111111-1111-4111-8111-111111111111', versions: [] }, 'ごみ'];
  data.works.push(...damaged);
  storage.setItem(STORE_KEY, JSON.stringify(data));
  assert.deepEqual((await backend.listWorks()).works.map((w) => w.id), [good.id]);
  await rejects(backend.getWork('11111111-1111-4111-8111-111111111111'), 'not_found');
  await backend.addVersion(good.id, version(defaultSpec()));
  const after = JSON.parse(storage.getItem(STORE_KEY));
  assert.deepEqual(after.damaged, damaged);
  assert.deepEqual(after.works.map((w) => w.id), [good.id]);

  // 版の設計が古い・不正でも一覧は落ちない（開くときに画面側が validateSpec で弾く）
  const odd = JSON.parse(storage.getItem(STORE_KEY));
  odd.works[0].versions.push({ id: 'v', seq: 9, spec: { type: 'teapot' }, source: 'manual', prompt: null, reply: null, createdAt: '2026-12-08T00:00:00.000Z' });
  storage.setItem(STORE_KEY, JSON.stringify(odd));
  assert.equal((await backend.listWorks()).works[0].type, 'teapot');
  await rejects(backend.modelFile(good.id, 'v', 'stl'), 'invalid_spec'); // 不正な設計は書き出さない

  // 今の形式で読めない設計モデル（version 2）の版でも一覧は返る。種類の名前だけ null になり、削除もできる
  for (const spec of [{ version: 2 }, { version: 2, parts: [] }, { version: 2, parts: [{ id: 'body' }] }, { version: 2, parts: [{ id: 'body', role: 'body', form: {} }] }]) {
    const next = JSON.parse(storage.getItem(STORE_KEY));
    next.works[0].versions.push({ id: 'w', seq: 10, spec, source: 'manual', prompt: null, reply: null, createdAt: '2026-12-08T00:00:00.000Z' });
    storage.setItem(STORE_KEY, JSON.stringify(next));
    const listed = (await backend.listWorks()).works;
    assert.equal(listed.length, 1, JSON.stringify(spec));
    assert.equal(listed[0].kind, null, JSON.stringify(spec));
    next.works[0].versions.pop();
    storage.setItem(STORE_KEY, JSON.stringify(next));
  }
  await backend.deleteWork(good.id);
  assert.deepEqual((await backend.listWorks()).works, []);
});

test('プレビュー版: 保存済みの版の書き出しは、サーバーの出力と同じバイト列になる', async () => {
  const { backend } = setup();
  const app = await startTestApp();
  try {
    const spec = { ...defaultSpec('tray'), name: 'ペン皿' };
    const local = (await backend.createWork(version(spec))).work;
    const remote = (await app.call('POST', '/api/works', version(spec))).data.work;
    for (const ext of ['stl', 'glb', '3mf']) {
      const file = await backend.modelFile(local.id, local.versions[0].id, ext);
      const served = await app.call('GET', `/api/works/${remote.id}/model.${ext}?version=${remote.versions[0].id}`);
      assert.equal(file.name, 'ペン皿-v1');
      assert.equal(file.type, served.headers.get('content-type'));
      assert.ok(Buffer.from(file.data).equals(served.data), `${ext} の内容がサーバーと違う`);
    }
    await rejects(backend.modelFile(local.id, local.versions[0].id, 'exe'), 'invalid_request');
    await rejects(backend.modelFile(local.id, '22222222-2222-4222-8222-222222222222', 'stl'), 'not_found');
  } finally { await app.close(); }
});

/** 同じ名前の更新を 1 つずつ実行する偽の navigator.locks（タブ間の排他の代わり。2 つのバックエンドで共有する）。 */
function fakeLocks() {
  let chain = Promise.resolve();
  const names = [];
  return { names, request(name, fn) { names.push(name); const run = chain.then(() => fn()); chain = run.catch(() => {}); return run; } };
}

/** 1 回だけ、読み取りの直後（書き込みの前）に別タブの保存を割り込ませる。 */
function interruptingStorage(base, onFirstRead) {
  let armed = true;
  return {
    items: base.items,
    getItem(key) {
      const value = base.getItem(key);
      if (armed && key === STORE_KEY) { armed = false; onFirstRead(); }
      return value;
    },
    setItem: (key, value) => base.setItem(key, value),
  };
}

test('プレビュー版: 2 つのタブが同時に保存しても、先に保存された作品を上書きして失わない（タブ間ロック）', async () => {
  const base = fakeStorage();
  const locks = fakeLocks();
  let other; // 別タブの裏側（同じ保存領域・同じロックを共有）
  const storageA = interruptingStorage(base, () => { pending = other.createWork(version({ ...defaultSpec('tray'), name: 'B の作品' })); });
  let pending = null;
  const a = createLocalBackend({ storage: storageA, locks });
  other = createLocalBackend({ storage: base, locks });

  // A の読み取りの直後に B の保存が割り込む。ロックが無ければ A の書き込みが B の作品を消す。
  await a.createWork(version({ ...defaultSpec('planter'), name: 'A の作品' }));
  await pending;
  const names = (await a.listWorks()).works.map((w) => w.name).sort();
  assert.deepEqual(names, ['A の作品', 'B の作品']);
  assert.ok(locks.names.length >= 2 && locks.names.every((n) => n === locks.names[0])); // 更新は共通のロック名

  // 版の追加も同じ: 同じ作品へ同時に追加しても、番号が重複せず両方の版が残る
  const { work } = await a.createWork(version(defaultSpec()));
  let pendingAdd = null;
  const storageC = interruptingStorage(base, () => { pendingAdd = other.addVersion(work.id, version({ ...defaultSpec(), name: '別タブの版' })); });
  const c = createLocalBackend({ storage: storageC, locks });
  await c.addVersion(work.id, version({ ...defaultSpec(), name: 'こちらの版' }));
  await pendingAdd;
  const seqs = (await a.getWork(work.id)).work.versions.map((v) => [v.seq, v.spec.name]);
  assert.deepEqual(seqs.map(([seq]) => seq), [3, 2, 1]);
  assert.deepEqual(seqs.slice(0, 2).map(([, name]) => name).sort(), ['こちらの版', '別タブの版']);

  // 削除も同じ: 削除の読み取り中に別タブが作った作品は残る
  let pendingCreate = null;
  const storageD = interruptingStorage(base, () => { pendingCreate = other.createWork(version({ ...defaultSpec('tray'), name: '削除中に作成' })); });
  const d = createLocalBackend({ storage: storageD, locks });
  await d.deleteWork(work.id);
  await pendingCreate;
  const left = (await a.listWorks()).works.map((w) => w.name);
  assert.ok(left.includes('削除中に作成') && !left.includes('こちらの版'));
  assert.equal(left.length, 3);
});

test('プレビュー版: ロック無し（Web Locks の無い環境）でも、同じコンテキストの更新は 1 つずつ実行される', async () => {
  const { backend, storage } = setup();
  const spec = defaultSpec();
  const { work } = await backend.createWork(version(spec));
  // 同時に投げても、番号は重複せず全部残る
  await Promise.all([1, 2, 3].map((n) => backend.addVersion(work.id, version({ ...spec, name: `v${n}` }))));
  assert.deepEqual((await backend.getWork(work.id)).work.versions.map((v) => v.seq), [4, 3, 2, 1]);
  assert.equal(JSON.parse(storage.getItem(STORE_KEY)).works.length, 1);
  // 失敗した更新が、あとの更新を止めない
  await rejects(backend.addVersion('33333333-3333-4333-8333-333333333333', version(spec)), 'not_found');
  assert.equal((await backend.addVersion(work.id, version(spec))).work.versions.length, 5);
});

test('プレビュー版: 履歴の書き出しリンクは端末内の生成に差し替わり、失敗は理由を知らせる', async () => {
  const { backend } = setup();
  const { work } = await backend.createWork(version(defaultSpec()));
  const href = backend.modelUrl(work.id, work.versions[0].id, 'stl');
  assert.ok(href.startsWith(MODEL_LINK));
  assert.deepEqual(parseModelLink(href), { id: work.id, versionId: work.versions[0].id, ext: 'stl' });
  assert.deepEqual(parseModelLink(`https://preview.example/${href}`), { id: work.id, versionId: work.versions[0].id, ext: 'stl' });
  for (const bad of ['#form-model/../../x.stl', `${MODEL_LINK}${work.id}/${work.versions[0].id}.exe`, '/api/works/x/model.stl', '#other']) assert.equal(parseModelLink(bad), null);

  // 画面（document）の代わりに、クリックの受け口だけを持つ偽物を使う
  let onClick = null;
  const doc = { addEventListener: (type, handler) => { assert.equal(type, 'click'); onClick = handler; } };
  const delivered = [];
  const notices = [];
  installModelLinks(doc, backend, async (file) => { delivered.push(file); }, (text, kind) => notices.push([text, kind]));
  const click = (link) => {
    const event = { prevented: false, preventDefault() { this.prevented = true; }, target: { closest: () => link } };
    return Promise.resolve(onClick(event)).then(() => event.prevented);
  };
  assert.equal(await click({ getAttribute: () => href }), true);
  assert.deepEqual(delivered.map((file) => [file.name, file.ext, file.type, file.data.byteLength > 84]), [[`${defaultSpec().name}-v1`, 'stl', 'model/stl', true]]);
  // ほかのリンクには手を出さない
  assert.equal(await click(null), false);
  assert.equal(await click({ getAttribute: () => '#form-model/not-a-model' }), false);
  // 消えた作品のリンク: 既定の動作は止め、理由を知らせる
  await backend.deleteWork(work.id);
  assert.equal(await click({ getAttribute: () => href }), true);
  assert.deepEqual(notices, [['作品が見つかりません。', 'error']]);
  assert.equal(delivered.length, 1);
});

test('プレビュー版: 設計モデル（version 2）の生成・保存・書き出しは、サーバーと同じ結果とバイト列になる', async () => {
  const { backend } = setup();
  const app = await startTestApp();
  try {
    // 新規作成（プラン方式の指示）と、その修正。生成結果はサーバーのモックと一致する
    let current = null;
    let remoteCurrent = null;
    for (const prompt of ['花瓶を作って、仕切りも追加', '上部を少し絞って', 'サイズを 20% 小さく']) {
      const remote = (await app.call('POST', '/api/generate', remoteCurrent ? { prompt, spec: remoteCurrent } : { prompt })).data;
      const local = await backend.generate(prompt, current);
      for (const key of ['reply', 'spec', 'changed', 'created', 'changes', 'image', 'provider', 'model']) assert.deepEqual(local[key], remote[key], `${prompt}: ${key}`);
      current = local.spec;
      remoteCurrent = remote.spec;
    }
    assert.equal(current.version, 2);

    const local = (await backend.createWork(version(current, { source: 'ai' }))).work;
    const remote = (await app.call('POST', '/api/works', version(current, { source: 'ai' }))).data.work;
    const listed = (await backend.listWorks()).works[0];
    assert.deepEqual([listed.type, listed.kind], [null, (await app.call('GET', '/api/works')).data.works[0].kind]);
    for (const ext of ['stl', 'glb', '3mf']) {
      const file = await backend.modelFile(local.id, local.versions[0].id, ext);
      const served = await app.call('GET', `/api/works/${remote.id}/model.${ext}?version=${remote.versions[0].id}`);
      assert.equal(served.status, 200, ext);
      assert.equal(file.type, served.headers.get('content-type'));
      assert.ok(Buffer.from(file.data).equals(served.data), `${ext} の内容がサーバーと違う`);
    }
  } finally { await app.close(); }
});

test('プレビュー版: 品質レポートに「問題」がある版は書き出せない（not_exportable）。保存はできる', async () => {
  const { backend } = setup();
  const app = await startTestApp();
  try {
    // 強くひねった設計は、サーバーでも保存できるが書き出しは 422 で止まる
    const twisted = structuredClone(getSample('modular').model);
    Object.assign(twisted.parts[0].surface, { kind: 'flutes', count: 80, depth: 1, twist: 360, fade: 'none' });
    twisted.parts[0].form.twist = 180;
    const remote = (await app.call('POST', '/api/works', version(twisted))).data.work;
    const remoteResponse = await app.call('GET', `/api/works/${remote.id}/model.stl`);
    assert.equal(remoteResponse.status, 422);
    const local = (await backend.createWork(version(twisted))).work;
    for (const ext of ['stl', 'glb', '3mf']) {
      await assert.rejects(backend.modelFile(local.id, local.versions[0].id, ext), (error) => error instanceof ApiError && error.code === 'not_exportable' && error.status === 422 && error.message === remoteResponse.data.error.message);
    }
  } finally { await app.close(); }
});

test('プレビュー版: 参考画像は検査するが解析しない。サーバーのモックと同じ文言・同じ扱い・同じ拒否', async () => {
  const { backend } = setup();
  const app = await startTestApp();
  try {
    const image = { mediaType: 'image/png', data: PNG_1X1 };
    const prompt = 'この写真のような花瓶を作って';
    const remote = (await app.call('POST', '/api/generate', { prompt, image })).data;
    const local = await backend.generate(prompt, null, null, image);
    assert.deepEqual(local.image, { received: true, analyzed: false, observations: [] });
    assert.ok(local.reply.includes(MOCK_IMAGE_NOTE));
    for (const key of ['reply', 'spec', 'image', 'changes']) assert.deepEqual(local[key], remote[key], key);
    assert.equal((await backend.generate(prompt, null)).image, null);
    // 引数の並びはサーバー版の api.generate(prompt, spec, cancel, image) と同じ（画面は 3 番目に中断の信号、4 番目に画像を渡す）。中断済みなら何も返さない
    assert.equal((await backend.generate(prompt, null, new AbortController().signal, image)).image.received, true);
    const stop = new AbortController();
    stop.abort();
    await rejects(backend.generate(prompt, null, stop.signal, image), 'cancelled');
    assert.ok(!(await backend.generate(prompt, null)).reply.includes(MOCK_IMAGE_NOTE));

    // 拒否の規則はサーバーの readImage と同じ（コードも一致）
    const cases = [
      { mediaType: 'image/gif', data: PNG_1X1 }, { mediaType: 'image/jpeg', data: PNG_1X1 }, 'https://example.com/a.png', [], { ...image, extra: 1 },
      { mediaType: 'image/png', data: '***' }, { mediaType: 'image/png', data: 'AAAA' },
      { mediaType: 'image/png', data: `${PNG_1X1.slice(0, -4)}${'A'.repeat(1_700_000)}` },
    ];
    for (const input of cases) {
      let expected;
      try { serverReadImage(input); } catch (error) { expected = error.code; }
      assert.ok(expected, JSON.stringify(input).slice(0, 60));
      await rejects(backend.generate(prompt, null, null, input), expected);
    }
    assert.equal(readImage(null), null);
    assert.deepEqual(IMAGE_LIMITS, (await import('../server/image.js')).IMAGE_LIMITS);
    const { data: _data, ...serverSide } = serverReadImage(image);
    assert.deepEqual(readImage(image), serverSide);
  } finally { await app.close(); }
});

/** コールバックが同期で throw すると、そのロックを二度と解放しない偽の locks（Node 24 の navigator.locks の実測の挙動）。 */
function stickyOnSyncThrowLocks() {
  let chain = Promise.resolve();
  return {
    request(_name, fn) {
      const run = chain.then(() => {
        let result;
        try {
          result = fn();
        } catch (error) {
          chain = new Promise(() => {}); // 解放されない: 以後の request は永久に待つ
          return Promise.reject(error);
        }
        return result;
      });
      chain = run.catch(() => {});
      return run;
    },
  };
}

test('プレビュー版: 更新が失敗（not_found・保存領域の失敗）しても、ロックを持ったままにしない（同期の throw を locks に渡さない）', async () => {
  const withTimeout = (promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`待ち続けています: ${label}`)), 2000))]);
  const storage = fakeStorage();
  const backend = createLocalBackend({ storage, locks: stickyOnSyncThrowLocks() });
  const spec = defaultSpec('planter');
  const a = (await withTimeout(backend.createWork(version(spec)), 'createWork')).work;
  await assert.rejects(withTimeout(backend.deleteWork('00000000-0000-4000-8000-000000000000'), 'deleteWork（無い作品）'), (error) => error.code === 'not_found');
  await assert.rejects(withTimeout(backend.addVersion('00000000-0000-4000-8000-000000000000', version(spec)), 'addVersion（無い作品）'), (error) => error.code === 'not_found');
  // 失敗の後も、同じ名前のロックを取る更新が進む。
  const a2 = (await withTimeout(backend.addVersion(a.id, version({ ...spec, name: '2 版目' })), 'addVersion')).work;
  assert.equal(a2.versions.length, 2);
  // 保存領域がいっぱい（同期の throw）でも同じ。
  const full = createLocalBackend({ storage: fakeStorage({ quota: 10 }), locks: stickyOnSyncThrowLocks() });
  await assert.rejects(withTimeout(full.createWork(version(spec)), 'createWork（容量超過）'), (error) => error.code === 'storage_full');
  await assert.rejects(withTimeout(full.createWork(version(spec)), 'createWork（容量超過の後）'), (error) => error.code === 'storage_full');
  await withTimeout(backend.deleteWork(a.id), 'deleteWork');
});
