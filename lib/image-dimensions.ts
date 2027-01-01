// Pixel size of a PNG, GIF, JPEG or WebP picture from its first bytes, so its box can be reserved before it loads.
// Pure: the server (lib/media-cache.ts) and the browser share it.

export interface ImageDimensions { width: number; height: number }

/** Enough of a file to hold its size, also behind a camera's EXIF block. */
export const IMAGE_HEAD_BYTES = 98_304;

function valid(width: number, height: number): ImageDimensions | null {
  return width > 0 && height > 0 && width <= 65535 && height <= 65535 ? { width, height } : null;
}

/** The EXIF orientation (1-8) in a JPEG's APP1 segment starting at `start`, or 1. */
function exifOrientation(view: DataView, start: number, end: number): number {
  // "Exif\0\0", then a TIFF header: byte order, 42, offset of the first directory.
  if (end - start < 14 || view.getUint32(start) !== 0x45786966) return 1;
  const tiff = start + 6;
  const little = view.getUint16(tiff) === 0x4949;
  const directory = tiff + view.getUint32(tiff + 4, little);
  if (directory + 2 > end) return 1;
  const entries = view.getUint16(directory, little);
  for (let i = 0; i < entries; i += 1) {
    const entry = directory + 2 + i * 12;
    if (entry + 12 > end) return 1;
    if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little);
  }
  return 1;
}

/** The size the picture is shown at: a JPEG the camera marked as turned has its sides swapped. */
export function imageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 10) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const head = view.getUint32(0);
  if (head === 0x89504e47) return bytes.length >= 24 ? valid(view.getUint32(16), view.getUint32(20)) : null;
  if (head === 0x47494638) return valid(view.getUint16(6, true), view.getUint16(8, true));
  if (view.getUint16(0) === 0xffd8) {
    let turned = false;
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i += 1; continue; }
      const marker = bytes[i + 1];
      if (marker === 0xff) { i += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (marker === 0xda || marker === 0xd9) break;
      const length = view.getUint16(i + 2);
      if (length < 2) break;
      if (marker === 0xe1) turned ||= exifOrientation(view, i + 4, Math.min(i + 2 + length, bytes.length)) >= 5;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = view.getUint16(i + 5);
        const width = view.getUint16(i + 7);
        return turned ? valid(height, width) : valid(width, height);
      }
      i += 2 + length;
    }
    return null;
  }
  // "RIFF" … "WEBP", then the first chunk: VP8X (extended), VP8L (lossless) or VP8 (lossy).
  if (head === 0x52494646 && bytes.length >= 30 && view.getUint32(8) === 0x57454250) {
    const chunk = view.getUint32(12);
    if (chunk === 0x56503858) return valid((view.getUint32(24, true) & 0xffffff) + 1, (view.getUint32(26, true) >>> 8) + 1);
    if (chunk === 0x5650384c) {
      const bits = view.getUint32(21, true);
      return valid((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === 0x56503820) return valid(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
  }
  return null;
}

/** The same from base64, decoding no more than the head of it. */
export function base64ImageDimensions(base64: string): ImageDimensions | null {
  try {
    const binary = atob(base64.slice(0, IMAGE_HEAD_BYTES / 3 * 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return imageDimensions(bytes);
  } catch {
    return null;
  }
}
