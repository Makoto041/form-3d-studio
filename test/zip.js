// テスト用: 書き出した ZIP / 3MF を読み戻す（検算用。製品コードでは使わない）。
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { crc32 } from '../shared/geometry/threemf.js';

/** ZIP を中央ディレクトリから読み戻す（書き出しの検算用）。 */
export function unzip(buffer) {
  const bytes = Buffer.from(buffer);
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'ZIP の終端レコードがある');
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(at), 0x02014b50);
    const method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16);
    const packed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const body = bytes.subarray(start, start + packed);
    const data = method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body);
    assert.equal(data.length, size, name);
    assert.equal(crc32(data), crc, `${name}: CRC`);
    files[name] = data;
    at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return files;
}

/** 3MF の XML からメッシュを読み戻す。 */
export function read3mf(buffer) {
  const files = unzip(buffer);
  const xml = files['3D/3dmodel.model'].toString('utf8');
  const objects = [...xml.matchAll(/<object id="(\d+)" type="model" name="([^"]*)">([\s\S]*?)<\/object>/g)].map(([, id, name, inner]) => ({
    id: Number(id),
    name,
    mesh: {
      v: [...inner.matchAll(/<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"\/>/g)].map((m) => m.slice(1, 4).map(Number)),
      f: [...inner.matchAll(/<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"\/>/g)].map((m) => m.slice(1, 4).map(Number)),
    },
  }));
  const items = [...xml.matchAll(/<item objectid="(\d+)" transform="([^"]+)"\/>/g)].map(([, id, transform]) => ({ id: Number(id), transform: transform.split(' ').map(Number) }));
  return { files, xml, objects, items };
}
