// 3MF（3D Manufacturing Format, Core Specification 1.x）の書き出し。
// 3MF は ZIP の中に XML を入れた形式で、STL と違って単位（mm）と複数の物体を保持できる。
// 複数部品の作品は、部品ごとに別の object / build item として書く（スライサーで個別に配置できる）。
// 依存を増やさないため ZIP も自前で書く。圧縮は標準の CompressionStream があれば使い、なければ無圧縮で格納する。

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes) {
  if (typeof CompressionStream !== 'function') return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null; // 'deflate-raw' 非対応の環境では無圧縮にする
  }
}

/** @param {{name: string, data: Uint8Array}[]} files */
export async function zip(files) {
  const encoder = new TextEncoder();
  const entries = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const packed = await deflateRaw(file.data);
    const useDeflate = packed !== null && packed.length < file.data.length;
    const body = useDeflate ? packed : file.data;
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true); // 展開に必要なバージョン 2.0
    header.setUint16(6, 0x0800, true); // ファイル名は UTF-8
    header.setUint16(8, useDeflate ? 8 : 0, true);
    header.setUint16(10, 0, true); // 時刻・日付は固定（同じ設計から同じファイルを得るため）
    header.setUint16(12, 0x0021, true); // 1980-01-01
    header.setUint32(14, crc32(file.data), true);
    header.setUint32(18, body.length, true);
    header.setUint32(22, file.data.length, true);
    header.setUint16(26, name.length, true);
    header.setUint16(28, 0, true);
    entries.push({ name, body, header: new Uint8Array(header.buffer), offset });
    offset += 30 + name.length + body.length;
  }
  const central = [];
  let centralSize = 0;
  for (const entry of entries) {
    const record = new DataView(new ArrayBuffer(46));
    record.setUint32(0, 0x02014b50, true);
    record.setUint16(4, 20, true);
    new Uint8Array(record.buffer).set(entry.header.subarray(4, 30), 6); // バージョン以降はローカルヘッダーと同じ並び
    record.setUint32(42, entry.offset, true);
    central.push(new Uint8Array(record.buffer), entry.name);
    centralSize += 46 + entry.name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + 22);
  let at = 0;
  const put = (chunk) => { out.set(chunk, at); at += chunk.length; };
  for (const entry of entries) { put(entry.header); put(entry.name); put(entry.body); }
  for (const chunk of central) put(chunk);
  put(new Uint8Array(end.buffer));
  return out.buffer;
}

const escapeXml = (text) => String(text).replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]));
const coordinate = (x) => String(Number(x.toFixed(4)));

/**
 * 行を少しずつバイト列へ変換してためる。三角形が数十万ある設計でも、全行の配列や 1 本の巨大な文字列を作らない。
 * 出力は「各行 + 改行」で、まとめて連結した場合と同じバイト列になる。
 */
function lineWriter(batch = 4096) {
  const encoder = new TextEncoder();
  const chunks = [];
  let pending = [];
  let size = 0;
  const flush = () => {
    if (!pending.length) return;
    const bytes = encoder.encode(pending.join('\n') + '\n');
    chunks.push(bytes);
    size += bytes.length;
    pending = [];
  };
  return {
    line(...lines) { for (const line of lines) pending.push(line); if (pending.length >= batch) flush(); },
    bytes() {
      flush();
      const out = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
      return out;
    },
  };
}

/**
 * @param {{name: string, mesh: {v: number[][], f: number[][]}, offset?: number[]}[]} objects mm 単位、Z が上
 * @param {{title?: string}} options
 * @returns {Promise<ArrayBuffer>}
 */
export async function to3mf(objects, { title = 'FORM model' } = {}) {
  const out = lineWriter();
  out.line(
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xml:lang="ja" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    ` <metadata name="Title">${escapeXml(title)}</metadata>`,
    ' <metadata name="Application">FORM 3D Studio</metadata>',
    ' <resources>',
  );
  objects.forEach((object, index) => {
    out.line(`  <object id="${index + 1}" type="model" name="${escapeXml(object.name)}">`, '   <mesh>', '    <vertices>');
    for (const [x, y, z] of object.mesh.v) out.line(`     <vertex x="${coordinate(x)}" y="${coordinate(y)}" z="${coordinate(z)}"/>`);
    out.line('    </vertices>', '    <triangles>');
    for (const [a, b, c] of object.mesh.f) out.line(`     <triangle v1="${a}" v2="${b}" v3="${c}"/>`);
    out.line('    </triangles>', '   </mesh>', '  </object>');
  });
  out.line(' </resources>', ' <build>');
  objects.forEach((object, index) => {
    const [x, y, z] = object.offset ?? [0, 0, 0];
    out.line(`  <item objectid="${index + 1}" transform="1 0 0 0 1 0 0 0 1 ${coordinate(x)} ${coordinate(y)} ${coordinate(z)}"/>`);
  });
  out.line(' </build>', '</model>');
  const encoder = new TextEncoder();
  return zip([
    { name: '[Content_Types].xml', data: encoder.encode('<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>\n') },
    { name: '_rels/.rels', data: encoder.encode('<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>\n') },
    { name: '3D/3dmodel.model', data: out.bytes() },
  ]);
}
