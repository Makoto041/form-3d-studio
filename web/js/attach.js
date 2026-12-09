// 参考画像の読み込み。端末内で長辺 1024px 以下の JPEG に縮小してから送る
// （通信量を抑え、実際の AI を使うときの画像トークン数に上限を付けるため）。元の写真は端末から出ない。
export const ATTACH_MAX_SIDE = 1024;
const MAX_BYTES = 1_000_000; // サーバーの受け入れ上限（1.2MB）より少し小さく収める

const toJpeg = (canvas, quality) => new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));

/**
 * @param {File} file
 * @returns {Promise<{mediaType: string, data: string, width: number, height: number, bytes: number, url: string}>}
 *   data は base64、url は画面に縮小画像を出すための一時 URL（不要になったら URL.revokeObjectURL で解放する）
 */
export async function readReferenceImage(file) {
  if (!file || !/^image\//.test(file.type || '')) throw new Error('画像ファイルを選んでください。');
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error('この画像は読み込めませんでした。JPEG か PNG を選んでください。'); }
  const scale = Math.min(1, ATTACH_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff'; // 透過 PNG の透明部分は白にする（JPEG は透過を持てない）
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  let blob = null;
  for (const quality of [0.85, 0.7, 0.5]) {
    blob = await toJpeg(canvas, quality);
    if (blob && blob.size <= MAX_BYTES) break;
  }
  if (!blob || blob.size > MAX_BYTES) throw new Error('画像を送れる大きさに変換できませんでした。');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { mediaType: 'image/jpeg', data: btoa(binary), width: canvas.width, height: canvas.height, bytes: bytes.length, url: URL.createObjectURL(blob) };
}
