// 設計モデル（version 2）を通した API の流れ: モック生成 → 修正 → 保存 → STL / GLB / 3MF 出力、参考画像、形状カーネルの配信。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { read3mf } from './zip.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { getSample } from '../shared/model/samples.js';
import { setAt } from '../shared/model/schema.js';
import { defaultSpec } from '../shared/spec.js';
import { MOCK_IMAGE_NOTE } from '../server/providers/mock.js';

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** バイナリ STL を読み戻して三角形の数と外寸を得る。 */
function readStl(buffer) {
  const count = buffer.readUInt32LE(80);
  assert.equal(buffer.length, 84 + 50 * count);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 9; k++) {
      const value = buffer.readFloatLE(84 + i * 50 + 12 + k * 4);
      if (value < min[k % 3]) min[k % 3] = value;
      if (value > max[k % 3]) max[k % 3] = value;
    }
  }
  return { count, size: max.map((value, i) => value - min[i]), min };
}

test('API: 新しい設計モデルで 指示 → モック生成 → 修正 → 保存 → 版の追加 → STL / GLB / 3MF 出力', async () => {
  const app = await startTestApp();
  try {
    const first = await app.call('POST', '/api/generate', { prompt: '仕切りのあるデスク収納を作って' });
    assert.equal(first.status, 200);
    assert.deepEqual([first.data.changed, first.data.created, first.data.spec.version], [true, true, 2]);
    assert.ok(first.data.spec.parts[0].features.dividers);
    assert.deepEqual(first.data.changes, []);

    const second = await app.call('POST', '/api/generate', { prompt: '持ち手をつけて、高さを 70mm に', spec: first.data.spec });
    assert.equal(second.status, 200);
    assert.deepEqual([second.data.changed, second.data.created], [true, false]);
    assert.equal(second.data.spec.parts[0].form.height, 70);
    assert.ok(second.data.spec.parts[0].features.grips);
    assert.deepEqual(second.data.spec.parts[0].features.dividers, first.data.spec.parts[0].features.dividers, '触れていない加工はそのまま');
    assert.ok(second.data.changes.some((line) => /高さ 60mm → 70mm/.test(line)) && second.data.changes.some((line) => /持ち手を追加/.test(line)));

    const created = await app.call('POST', '/api/works', { spec: first.data.spec, source: 'ai', prompt: '仕切りのあるデスク収納を作って', reply: first.data.reply });
    assert.equal(created.status, 201);
    const id = created.data.work.id;
    const added = await app.call('POST', `/api/works/${id}/versions`, { spec: second.data.spec, source: 'ai', prompt: '持ち手をつけて、高さを 70mm に', reply: second.data.reply });
    assert.equal(added.status, 201);
    assert.deepEqual(added.data.work.versions.map((v) => v.spec.parts[0].form.height), [70, 60]);
    const list = await app.call('GET', '/api/works');
    assert.deepEqual({ kind: list.data.works[0].kind, type: list.data.works[0].type, versionCount: list.data.works[0].versionCount }, { kind: 'デスク収納', type: null, versionCount: 2 });

    const stl = await app.call('GET', `/api/works/${id}/model.stl`);
    assert.equal(stl.status, 200);
    assert.equal(stl.headers.get('content-type'), 'model/stl');
    const mesh = readStl(stl.data);
    assert.ok(Math.abs(mesh.size[0] - 200) < 0.5 && Math.abs(mesh.size[1] - 100) < 0.5 && Math.abs(mesh.size[2] - 70) < 0.01, `STL の外寸 ${mesh.size}`);
    assert.ok(Math.abs(mesh.min[2]) < 1e-6, '底が z = 0');
    const old = readStl((await app.call('GET', `/api/works/${id}/model.stl?version=${created.data.work.versions[0].id}`)).data);
    assert.ok(Math.abs(old.size[2] - 60) < 0.01, '指定した版の形を出力する');

    const glb = await app.call('GET', `/api/works/${id}/model.glb`);
    assert.equal(glb.data.readUInt32LE(0), 0x46546c67);
    const threemf = await app.call('GET', `/api/works/${id}/model.3mf`);
    assert.equal(threemf.status, 200);
    assert.equal(threemf.headers.get('content-type'), 'model/3mf');
    assert.match(threemf.headers.get('content-disposition'), /filename\*=UTF-8''.*-v2\.3mf/);
    const { objects, xml } = read3mf(threemf.data);
    assert.match(xml, /unit="millimeter"/);
    assert.equal(objects.length, 1);
    const restored = inspectMesh(objects[0].mesh);
    assert.equal(restored.valid, true);
    assert.equal(restored.triangles, mesh.count, 'STL と 3MF は同じメッシュ');
  } finally { await app.close(); }
});

test('API: 複数部品の作品は、3MF では部品ごとの物体に、STL では並べた 1 ファイルになる', async () => {
  const app = await startTestApp();
  try {
    const spec = getSample('duo').model;
    const created = await app.call('POST', '/api/works', { spec, source: 'manual' });
    assert.equal(created.status, 201);
    const id = created.data.work.id;
    assert.deepEqual(created.data.work.versions[0].spec, spec, '保存した設計はそのまま読み戻せる');
    const { objects, items } = read3mf((await app.call('GET', `/api/works/${id}/model.3mf`)).data);
    assert.deepEqual(objects.map((object) => object.name), ['本体', '受け皿']);
    assert.equal(items.length, 2);
    const parts = objects.map((object) => inspectMesh(object.mesh));
    assert.ok(parts.every((part) => part.valid));
    const stl = readStl((await app.call('GET', `/api/works/${id}/model.stl`)).data);
    assert.equal(stl.count, parts[0].triangles + parts[1].triangles);
    assert.ok(stl.size[0] <= 256 && stl.size[1] <= 256, `プレートに収まる並び ${stl.size}`);
    assert.ok(Math.abs(stl.size[2] - 138) < 0.01, '部品は積まずに並べる（組み立てた高さではない）');
  } finally { await app.close(); }
});

test('API: 旧形式の作品は従来どおり保存・出力でき、3MF も出せる（既存データとの互換）', async () => {
  const app = await startTestApp();
  try {
    const spec = defaultSpec('planter');
    const created = await app.call('POST', '/api/works', { spec, source: 'manual' });
    assert.equal(created.status, 201);
    const id = created.data.work.id;
    assert.deepEqual(created.data.work.versions[0].spec, spec);
    const list = await app.call('GET', '/api/works');
    assert.deepEqual([list.data.works[0].type, list.data.works[0].kind], ['planter', '鉢カバー']);
    const stl = readStl((await app.call('GET', `/api/works/${id}/model.stl`)).data);
    const { objects } = read3mf((await app.call('GET', `/api/works/${id}/model.3mf`)).data);
    assert.equal(objects.length, 1);
    assert.equal(objects[0].mesh.f.length, stl.count);
    // 旧形式のまま版を重ねても、勝手に新形式へ変換されない
    const next = await app.call('POST', '/api/generate', { prompt: '高さを 150mm に', spec });
    assert.equal(next.data.spec.version, 1);
  } finally { await app.close(); }
});

test('API: 新しい設計モデルの入力検証（構造の誤り・範囲外・成立しない形は保存できない）', async () => {
  const app = await startTestApp();
  try {
    const spec = getSample('modular').model;
    const cases = [
      [await app.call('POST', '/api/works', { spec: { ...spec, extra: 1 }, source: 'manual' }), 'invalid_spec'],
      [await app.call('POST', '/api/works', { spec: setAt(spec, 'body.form.width', 999), source: 'manual' }), 'invalid_spec'],
      [await app.call('POST', '/api/works', { spec: { ...spec, version: 3 }, source: 'manual' }), 'invalid_spec'],
      [await app.call('POST', '/api/works', { spec: { ...spec, parts: [] }, source: 'manual' }), 'invalid_spec'],
      // 項目ごとの範囲には収まるが、組み立てると成立しない
      [await app.call('POST', '/api/works', { spec: setAt(setAt(spec, 'body.form.chamfer', 6), 'body.form.base', 2), source: 'manual' }), 'invalid_spec'],
      [await app.call('POST', '/api/generate', { prompt: '高さを 80mm に', spec: setAt(spec, 'body.features.grips.width', 999) }), 'invalid_spec'],
    ];
    for (const [response, code] of cases) {
      assert.equal(response.status, 400, JSON.stringify(response.data).slice(0, 200));
      assert.equal(response.data.error.code, code);
    }
    assert.match(cases[4][0].data.error.message, /面取り/);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM works').get().n, 0);
  } finally { await app.close(); }
});

test('参考画像: モックは受け取るが解析せず、そのことを返答と結果の両方で明示する。画像は保存もログもしない', async () => {
  const app = await startTestApp();
  try {
    const image = { mediaType: 'image/png', data: PNG_1X1 };
    const { status, data } = await app.call('POST', '/api/generate', { prompt: 'この写真のような花瓶を作って', image });
    assert.equal(status, 200);
    assert.deepEqual(data.image, { received: true, analyzed: false, observations: [] });
    assert.ok(data.reply.includes(MOCK_IMAGE_NOTE));
    assert.equal(data.changed, true, '文章の指示は反映する');
    const plain = await app.call('POST', '/api/generate', { prompt: 'この写真のような花瓶を作って' });
    assert.equal(plain.data.image, null);
    assert.ok(!plain.data.reply.includes(MOCK_IMAGE_NOTE));
    const health = await app.call('GET', '/api/health');
    assert.equal(health.data.provider.vision, false);

    const bad = async (body, code, statusCode) => {
      const response = await app.call('POST', '/api/generate', body);
      assert.equal(response.status, statusCode, JSON.stringify(response.data));
      assert.equal(response.data.error.code, code);
    };
    await bad({ prompt: 'x', image: { mediaType: 'image/gif', data: PNG_1X1 } }, 'invalid_image', 400);
    await bad({ prompt: 'x', image: { mediaType: 'image/jpeg', data: PNG_1X1 } }, 'invalid_image', 400);
    await bad({ prompt: 'x', image: 'https://example.com/a.png' }, 'invalid_image', 400);
    await bad({ prompt: 'x', image: { mediaType: 'image/png', data: `${PNG_1X1.slice(0, -4)}${'A'.repeat(1_700_000)}` } }, 'image_too_large', 413);
    await bad({ prompt: 'x', image: { mediaType: 'image/png', data: 'A'.repeat(2_000_000) } }, 'payload_too_large', 413);
    // 画像つきの大きな本文を受けるのは生成だけ。保存の API は従来の上限のまま
    const padded = await app.call('POST', '/api/works', { spec: defaultSpec('tray'), source: 'manual', image });
    assert.equal(padded.status, 400);
    assert.equal((await app.call('POST', '/api/works', { spec: defaultSpec('tray'), source: 'manual', prompt: 'x'.repeat(70_000) })).status, 413);

    assert.ok(!JSON.stringify(app.logs).includes(PNG_1X1.slice(0, 24)));
    const stored = JSON.stringify(app.db.prepare('SELECT * FROM usage').all()) + JSON.stringify(app.db.prepare('SELECT * FROM versions').all());
    assert.ok(!stored.includes(PNG_1X1.slice(0, 24)));
  } finally { await app.close(); }
});

test('形状カーネル: 同梱の WASM を自サーバーから配信し、CSP は WebAssembly のコンパイルだけを追加で許可する', async () => {
  const app = await startTestApp();
  try {
    const index = await app.raw('/');
    const csp = index.headers['content-security-policy'];
    assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
    assert.ok(!/'unsafe-eval'|'unsafe-inline'|https?:/.test(csp), csp);
    const wasm = await app.call('GET', '/shared/vendor/manifold/manifold.wasm');
    assert.equal(wasm.status, 200);
    assert.equal(wasm.headers.get('content-type'), 'application/wasm');
    assert.deepEqual([...wasm.data.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
    for (const path of ['/shared/kernel.js', '/shared/vendor/manifold/manifold.js', '/shared/design.js', '/shared/assistant.js', '/shared/model/build.js']) {
      assert.equal((await app.raw(path)).status, 200, path);
    }
    // 配信しない種類のファイルは Service Worker の事前キャッシュにも入れない（1 件の 404 で登録全体が失敗するため）
    const sw = await app.raw('/sw.js');
    const assets = JSON.parse(/const ASSETS = (\[.*?\]);/.exec(sw.body)[1]);
    assert.ok(assets.includes('/shared/vendor/manifold/manifold.wasm') && assets.includes('/shared/kernel.js'));
    assert.ok(!assets.some((url) => /LICENSE|README/.test(url)));
    for (const url of assets) assert.equal((await app.raw(url)).status, 200, url);
  } finally { await app.close(); }
});
