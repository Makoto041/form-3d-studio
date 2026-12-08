// 3MF の書き出しと参考画像の受け口。外部通信なし。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { loadKernel } from '../shared/kernel.js';
import { buildDesign } from '../shared/design.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { crc32, to3mf, zip } from '../shared/geometry/threemf.js';
import { getSample } from '../shared/model/samples.js';
import { IMAGE_LIMITS, readImage } from '../server/image.js';
import { AppError } from '../server/errors.js';
import { read3mf, unzip } from './zip.js';

before(() => loadKernel());

test('ZIP: 読み戻せて、CRC が合い、同じ入力から同じバイト列になる', async () => {
  const encoder = new TextEncoder();
  const files = [{ name: 'a.txt', data: encoder.encode('hello '.repeat(500)) }, { name: '日本語/b.bin', data: new Uint8Array([0, 1, 2, 255]) }];
  const first = await zip(files);
  const out = unzip(first);
  assert.equal(out['a.txt'].toString(), 'hello '.repeat(500));
  assert.deepEqual([...out['日本語/b.bin']], [0, 1, 2, 255]);
  assert.ok(first.byteLength < 1000, '繰り返しの多い内容は圧縮される');
  assert.deepEqual(Buffer.from(await zip(files)), Buffer.from(first));
  assert.equal(crc32(encoder.encode('123456789')), 0xcbf43926);
});

test('3MF: 単位 mm・部品ごとの object・build item を持ち、読み戻したメッシュが元と同じ', async () => {
  const spec = getSample('duo').model;
  const design = buildDesign(spec, 'preview');
  const buffer = await to3mf(design.parts.map((part) => ({ name: part.label, mesh: part.mesh })), { title: 'Duo <&> "test"' });
  const { files, xml, objects, items } = read3mf(buffer);
  assert.deepEqual(Object.keys(files), ['[Content_Types].xml', '_rels/.rels', '3D/3dmodel.model']);
  assert.match(files['_rels/.rels'].toString(), /Target="\/3D\/3dmodel\.model"/);
  assert.match(files['[Content_Types].xml'].toString(), /application\/vnd\.ms-package\.3dmanufacturing-3dmodel\+xml/);
  assert.match(xml, /<model unit="millimeter"[^>]*xmlns="http:\/\/schemas\.microsoft\.com\/3dmanufacturing\/core\/2015\/02">/);
  assert.match(xml, /<metadata name="Title">Duo &lt;&amp;&gt; &quot;test&quot;<\/metadata>/);
  assert.deepEqual(objects.map((object) => object.name), ['本体', '受け皿']);
  assert.deepEqual(items.map((item) => item.id), [1, 2]);
  assert.deepEqual(items[0].transform, [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  objects.forEach((object, i) => {
    const original = inspectMesh(design.parts[i].mesh);
    const restored = inspectMesh(object.mesh);
    assert.equal(restored.valid, true, object.name);
    assert.equal(restored.triangles, original.triangles);
    assert.ok(Math.abs(restored.volume - original.volume) / original.volume < 1e-4);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(restored.dimensions[k] - original.dimensions[k]) < 1e-3);
  });
  assert.deepEqual(Buffer.from(await to3mf(design.parts.map((part) => ({ name: part.label, mesh: part.mesh })), { title: 'Duo <&> "test"' })), Buffer.from(buffer), '同じ設計から同じファイル');
});

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
/** 寸法だけを差し替えた PNG / JPEG の先頭部分（中身の検査は寸法までなので、これで足りる）。 */
function pngOf(width, height) {
  const bytes = Buffer.from(PNG_1X1, 'base64');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString('base64');
}
function jpegOf(width, height) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]).toString('base64');
}

test('参考画像: JPEG / PNG の中身と寸法を確かめ、それ以外は理由つきで断る', () => {
  assert.equal(readImage(undefined), null);
  assert.equal(readImage(null), null);
  assert.deepEqual(readImage({ mediaType: 'image/png', data: PNG_1X1 }), { mediaType: 'image/png', data: PNG_1X1, width: 1, height: 1, bytes: Buffer.from(PNG_1X1, 'base64').length });
  const jpeg = readImage({ mediaType: 'image/jpeg', data: jpegOf(1024, 768) });
  assert.deepEqual([jpeg.width, jpeg.height], [1024, 768]);
  assert.equal(readImage({ mediaType: 'image/png', data: pngOf(IMAGE_LIMITS.side, IMAGE_LIMITS.side) }).width, IMAGE_LIMITS.side);

  const rejects = (input, code, status) => assert.throws(() => readImage(input), (error) => error instanceof AppError && error.code === code && error.status === status, JSON.stringify(input).slice(0, 80));
  rejects('data:image/png;base64,AAAA', 'invalid_image', 400);
  rejects([], 'invalid_image', 400);
  rejects({ mediaType: 'image/png', data: PNG_1X1, url: 'https://example.com/x.png' }, 'invalid_image', 400);
  rejects({ mediaType: 'image/svg+xml', data: PNG_1X1 }, 'invalid_image', 400);
  rejects({ mediaType: 'image/gif', data: 'R0lGODlhAQABAAAAACw=' }, 'invalid_image', 400);
  rejects({ mediaType: 'image/png', data: 'not base64!' }, 'invalid_image', 400);
  rejects({ mediaType: 'image/png', data: '' }, 'invalid_image', 400);
  rejects({ mediaType: 'image/jpeg', data: PNG_1X1 }, 'invalid_image', 400); // 宣言と中身が違う
  rejects({ mediaType: 'image/png', data: jpegOf(10, 10) }, 'invalid_image', 400);
  rejects({ mediaType: 'image/png', data: Buffer.from('<svg onload=alert(1)>').toString('base64') }, 'invalid_image', 400);
  rejects({ mediaType: 'image/png', data: pngOf(0, 10) }, 'invalid_image', 400);
  rejects({ mediaType: 'image/png', data: pngOf(IMAGE_LIMITS.side + 1, 10) }, 'image_too_large', 413);
  rejects({ mediaType: 'image/jpeg', data: jpegOf(10, 5000) }, 'image_too_large', 413);
  rejects({ mediaType: 'image/png', data: Buffer.concat([Buffer.from(PNG_1X1, 'base64'), Buffer.alloc(IMAGE_LIMITS.bytes)]).toString('base64') }, 'image_too_large', 413);
  // 途中で切れた JPEG でも例外で落ちない
  rejects({ mediaType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff]).toString('base64') }, 'invalid_image', 400);
  rejects({ mediaType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x7f, 0xff, 0, 0, 0, 0, 0, 0, 0, 0]).toString('base64') }, 'invalid_image', 400);
});
