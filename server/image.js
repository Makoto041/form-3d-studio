// 参考画像の受け口。ブラウザが縮小した JPEG / PNG を base64 で受け取り、中身を確かめてからプロバイダーへ渡す。
// 画像は保存しない（DB にもログにも書かない）。寸法の上限は、実 API での画像トークン数の上限を決めるためにある。
import { AppError } from './errors.js';

export const IMAGE_LIMITS = Object.freeze({ bytes: 1_200_000, side: 1600, types: ['image/jpeg', 'image/png'] });
/** 高解像度対応モデルでの 1 画像あたりの視覚トークン上限（公式ドキュメントの値）。最大コストの見積りに使う。 */
export const IMAGE_TOKEN_CAP = 4784;

function pngSize(bytes) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || signature.some((b, i) => bytes[i] !== b) || bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function jpegSize(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    // SOF0〜SOF15（DHT・JPG・DAC を除く）に画像の寸法が入っている。
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { at += 2; continue; }
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return null;
}

/** @returns {{mediaType: string, data: string, width: number, height: number, bytes: number} | null} */
export function readImage(input) {
  if (input === undefined || input === null) return null;
  const bad = (message) => new AppError(400, 'invalid_image', message);
  if (typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !['mediaType', 'data'].includes(key))) throw bad('画像の形式が不正です。');
  if (!IMAGE_LIMITS.types.includes(input.mediaType)) throw bad('参考画像は JPEG か PNG にしてください。');
  if (typeof input.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.data) || input.data.length % 4 !== 0) throw bad('画像データを読み取れませんでした。');
  const bytes = Buffer.from(input.data, 'base64');
  if (bytes.length > IMAGE_LIMITS.bytes) throw new AppError(413, 'image_too_large', '参考画像が大きすぎます。');
  const size = input.mediaType === 'image/png' ? pngSize(bytes) : jpegSize(bytes);
  if (!size || !(size.width > 0 && size.height > 0)) throw bad('画像の中身が、指定された形式（JPEG / PNG）と一致しません。');
  if (size.width > IMAGE_LIMITS.side || size.height > IMAGE_LIMITS.side) throw new AppError(413, 'image_too_large', `参考画像は 1 辺 ${IMAGE_LIMITS.side}px 以内にしてください。`);
  return { mediaType: input.mediaType, data: input.data, width: size.width, height: size.height, bytes: bytes.length };
}
