// 設計モデル（version 2）を通した API の流れ: モック生成 → 修正 → 保存 → STL / GLB / 3MF 出力、参考画像、形状カーネルの配信。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { read3mf } from './zip.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { getSample } from '../shared/model/samples.js';
import { setAt } from '../shared/model/schema.js';
import { defaultSpec } from '../shared/spec.js';
import { buildDesign, reportDesign } from '../shared/design.js';
import { loadKernel } from '../shared/kernel.js';
import { selfIntersections } from '../shared/mesh/intersect.js';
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

// 既知の制約（現状の仕様の固定）: 自己交差の検査は外部メッシュ（自由造形の資産）の品質レポートと書き出しの関門にだけ配線してある（docs/architecture.md）。
// 設計モデル（version 2）と旧形式（version 1）の書き出しには、この関門がない。関門を設計へ広げる変更をしたら、この試験の期待を見直す。
test('既知の制約: 設計モデル（version 2）と旧形式の書き出しには自己交差の関門がない（検査器が found の形でも書き出せる。レポートは「自己交差」を未検証に残す）', async () => {
  await loadKernel();
  const app = await startTestApp();
  try {
    // version 2: 受け皿の床に鉢を載せる作品。組み立てた姿勢（GLB の形）は面で接するので、検査器は found にする
    const model = getSample('duo').model;
    assert.equal(selfIntersections(buildDesign(model, 'preview').display).status, 'found', '前提: GLB に書き出す形（組み立てた姿勢）は、検査器では交差・接触');
    const report = reportDesign(model, { name: 'test', build: [256, 256, 256] });
    assert.deepEqual([report.exportable, report.blocking], [true, []]);
    assert.ok(report.unverified.some((item) => item.startsWith('自己交差')), '未検証として明示している（検証済みとは言わない）');
    assert.ok(!JSON.stringify(report).includes('self_intersection'));
    const created = await app.call('POST', '/api/works', { spec: model, source: 'manual' });
    assert.equal(created.status, 201);
    const glb = await app.call('GET', `/api/works/${created.data.work.id}/model.glb`); // GLB は組み立てた姿勢（STL は並べた姿勢で、検査器でも clear）
    assert.equal(glb.status, 200, 'version 2 glb');

    // 旧形式（version 1）: 同じく関門がない。レポートは「自己交差」を未検証に残す
    const spec = defaultSpec('planter');
    const legacy = reportDesign(spec, { name: 'test', build: [256, 256, 256] }, buildDesign(spec, 'export'));
    assert.deepEqual([legacy.exportable, legacy.blocking], [true, []]);
    assert.ok(legacy.unverified.some((item) => item.startsWith('自己交差')));
    assert.ok(!JSON.stringify(legacy).includes('self_intersection'));
    const old = await app.call('POST', '/api/works', { spec, source: 'manual' });
    assert.equal((await app.call('GET', `/api/works/${old.data.work.id}/model.stl`)).status, 200, 'version 1 stl');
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

test('API: 範囲いっぱいの模様とひねりの設計は、書き出せるか、理由つきで断られる（内部エラーにしない・三角形の数は上限内）', async () => {
  const app = await startTestApp();
  try {
    // 模様の数とひねりを上限まで上げた大きな作品: 細部を粗くして、上限内の三角形の数で書き出す
    const heavy = setAt(setAt(setAt(getSample('spiral').model, 'body.form.width', 250), 'body.form.depth', 250), 'body.form.height', 250);
    heavy.parts[0].form.twist = 180;
    Object.assign(heavy.parts[0].surface, { kind: 'diamond', count: 80, depth: 2, twist: 360, fade: 'none' });
    const created = await app.call('POST', '/api/works', { spec: heavy, source: 'manual' });
    assert.equal(created.status, 201, JSON.stringify(created.data).slice(0, 200));
    const stl = await app.call('GET', `/api/works/${created.data.work.id}/model.stl`);
    assert.equal(stl.status, 200, JSON.stringify(stl.data).slice(0, 200));
    assert.ok(readStl(stl.data).count <= 300000, `三角形 ${readStl(stl.data).count} 枚`);

    // 仕切り・持ち手つきの箱を強くひねった設計: 以前は書き出しの途中で例外になった。
    // いまは形を組み立てたうえで、壁が薄くなりすぎることを理由に断る（500 にしない）
    const twisted = structuredClone(getSample('modular').model);
    Object.assign(twisted.parts[0].surface, { kind: 'flutes', count: 80, depth: 1, twist: 360, fade: 'none' });
    twisted.parts[0].form.twist = 180;
    const saved = await app.call('POST', '/api/works', { spec: twisted, source: 'manual' });
    assert.equal(saved.status, 201, JSON.stringify(saved.data).slice(0, 200));
    const response = await app.call('GET', `/api/works/${saved.data.work.id}/model.stl`);
    assert.equal(response.status, 422);
    assert.equal(response.data.error.code, 'not_exportable');
    assert.match(response.data.error.message, /最小肉厚/);
  } finally { await app.close(); }
});

test('API: 品質レポートに「問題」がある版は、API を直接呼んでも書き出せない（画面と同じ判定）', async () => {
  // 造形範囲の小さいプリンターを設定する。保存はできるが、書き出しは止める。
  const app = await startTestApp({ env: { FORM_PRINTER_BUILD_MM: '120,120,120' } });
  try {
    for (const spec of [getSample('duo').model, defaultSpec('planter')]) {
      const created = await app.call('POST', '/api/works', { spec, source: 'manual' });
      assert.equal(created.status, 201);
      for (const ext of ['stl', 'glb', '3mf']) {
        const response = await app.call('GET', `/api/works/${created.data.work.id}/model.${ext}`);
        assert.equal(response.status, 422, ext);
        assert.equal(response.data.error.code, 'not_exportable');
        assert.match(response.data.error.message, /造形範囲/);
      }
    }
    // 小さな作品は同じプリンターでも書き出せる
    const small = setAt(setAt(getSample('pebble').model, 'body.form.width', 100), 'body.form.depth', 90);
    const created = await app.call('POST', '/api/works', { spec: small, source: 'manual' });
    assert.equal((await app.call('GET', `/api/works/${created.data.work.id}/model.stl`)).status, 200);
  } finally { await app.close(); }

  // 実測の肉厚がノズル 1 本分に足りない版も同じ（太いノズルを設定した場合）
  const coarse = await startTestApp({ env: { FORM_PRINTER_NOZZLE_MM: '1.4' } });
  try {
    const created = await coarse.call('POST', '/api/works', { spec: setAt(getSample('pebble').model, 'body.form.wall', 1.2), source: 'manual' });
    assert.equal(created.status, 201);
    const response = await coarse.call('GET', `/api/works/${created.data.work.id}/model.3mf`);
    assert.equal(response.status, 422);
    assert.match(response.data.error.message, /最小肉厚/);
  } finally { await coarse.close(); }
});

test('API: 名前に壊れた文字（対になっていないサロゲート）があっても、書き出しは失敗しない', async () => {
  const app = await startTestApp();
  try {
    const spec = { ...getSample('pebble').model, name: 'Pebble \ud83d' };
    const created = await app.call('POST', '/api/works', { spec, source: 'manual' });
    assert.equal(created.status, 201, JSON.stringify(created.data).slice(0, 200));
    for (const ext of ['stl', 'glb', '3mf']) {
      const response = await app.call('GET', `/api/works/${created.data.work.id}/model.${ext}`);
      assert.equal(response.status, 200, ext);
      assert.match(response.headers.get('content-disposition'), /filename\*=UTF-8''Pebble%20%EF%BF%BD-v1\./);
    }
  } finally { await app.close(); }
});

test('API: プランが名前だけを変える場合も反映する。変更のないプランは、旧形式の設計を変換しない', async () => {
  const usage = { inputTokens: 0, outputTokens: 0 };
  const intent = { summary: 'テスト', assumptions: [] };
  const fake = (plan, reply) => ({ name: 'fake', model: 'fake-plan', billable: false, vision: false, worstCaseUsd: () => 0, generate: async () => ({ reply, plan, usage }) });

  const renaming = await startTestApp({ provider: fake({ intent, start: 'current', changes: [{ op: 'set', path: 'name', value: '窓辺の鉢' }] }, '名前を変えました。') });
  try {
    const spec = getSample('pebble').model;
    const response = await renaming.call('POST', '/api/generate', { prompt: '名前を「窓辺の鉢」にして', spec });
    assert.equal(response.status, 200, JSON.stringify(response.data).slice(0, 200));
    assert.equal(response.data.changed, true);
    assert.equal(response.data.created, false);
    assert.equal(response.data.spec.name, '窓辺の鉢');
    assert.deepEqual({ ...response.data.spec, name: spec.name }, spec, '名前以外は変わらない');
    assert.deepEqual(response.data.changes, ['名前 「Pebble」 → 「窓辺の鉢」']);
    assert.match(response.data.reply, /名前 「Pebble」 → 「窓辺の鉢」/);
  } finally { await renaming.close(); }

  const idle = await startTestApp({ provider: fake({ intent, start: 'current', changes: [] }, '変更はありません。') });
  try {
    // 旧形式の受け皿は高さ 8mm から作れる（新形式は 10mm から）。何も変えないプランで、高さが勝手に変わらないこと
    const saucer = defaultSpec('saucer');
    saucer.params.height = 8;
    const response = await idle.call('POST', '/api/generate', { prompt: 'そのままで', spec: saucer });
    assert.equal(response.status, 200, JSON.stringify(response.data).slice(0, 200));
    assert.equal(response.data.changed, false);
    assert.deepEqual(response.data.spec, saucer);
    assert.deepEqual(response.data.changes, []);
  } finally { await idle.close(); }
});

test('API: 表示用では成立し、書き出し用の分割で壊れる設計は保存させない（保存できた版が、書き出しで内部エラーにならない）', async () => {
  const app = await startTestApp();
  try {
    // 細かい波模様 × 仕切り 16 区画: 書き出し用の分割でだけ、仕切りを足した結果に面積ゼロの三角形が 1 枚残る（実際に見つかった例）
    const spec = structuredClone(getSample('ridge').model);
    Object.assign(spec.parts[0].form, { width: 120, depth: 120, height: 100, squareness: 0.95, squarenessTop: 0, leanX: 21, chamfer: 1 });
    Object.assign(spec.parts[0].surface, { kind: 'waves', count: 80, depth: 4, twist: -246, fade: 'none' });
    spec.parts[0].features = { drain: { count: 5, diameter: 9, spread: 0.5 }, dividers: { columns: 4, rows: 4, thickness: 3.2, height: 0.3 }, grips: { width: 15, depth: 30 } };
    const created = await app.call('POST', '/api/works', { spec, source: 'manual' });
    if (created.status === 201) {
      // 計算環境の違いで壊れない場合もあり得る。そのときは、保存できた以上、書き出しがメッシュの不正で失敗してはならない
      const response = await app.call('GET', `/api/works/${created.data.work.id}/model.stl`);
      assert.ok([200, 422].includes(response.status), `保存できた版の書き出しが ${response.status}`);
    } else {
      assert.equal(created.status, 400, JSON.stringify(created.data).slice(0, 200));
      assert.equal(created.data.error.code, 'invalid_spec');
      assert.match(created.data.error.message, /書き出し用の正しいメッシュを生成できませんでした/);
      assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM works').get().n, 0);
      // AI の出力として届いた場合も同じ検査を通る
      const fake = { name: 'fake', model: 'fake', billable: false, vision: false, worstCaseUsd: () => 0, generate: async () => ({ reply: '作りました。', spec, usage: { inputTokens: 0, outputTokens: 0 } }) };
      const viaAi = await startTestApp({ provider: fake });
      try {
        const response = await viaAi.call('POST', '/api/generate', { prompt: '細かい波模様の収納', spec: getSample('ridge').model });
        assert.equal(response.status, 502);
        assert.equal(response.data.error.code, 'ai_invalid_output');
      } finally { await viaAi.close(); }
    }
  } finally { await app.close(); }
});
