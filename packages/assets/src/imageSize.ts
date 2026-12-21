export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Size of an image from its first bytes, without decoding it: PNG, JPEG, WebP, GIF, BMP, AVIF and SVG.
 * Undefined for an SVG that names no size in pixels, because then the browser picks one.
 */
export function imageSize(bytes: Uint8Array): ImageSize | undefined {
  try {
    const size = readSize(bytes);
    if (size === undefined || (size.width > 0 && size.height > 0)) return size;
  } catch (cause) {
    // A read past the end of the file; every other problem falls through to the same message.
    if (!(cause instanceof RangeError)) throw cause;
  }
  throw new Error("the file is damaged or not a PNG, JPEG, WebP, GIF, BMP, AVIF or SVG image");
}

const NONE: ImageSize = { width: 0, height: 0 };

function readSize(bytes: Uint8Array): ImageSize | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const is = (at: number, text: string): boolean => {
    for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
    return true;
  };
  if (is(0, "\x89PNG\r\n\x1a\n")) return { width: view.getUint32(16), height: view.getUint32(20) };
  if (is(0, "GIF8")) return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  if (is(0, "BM")) {
    // Rows stored from the top down have a negative height.
    return { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) };
  }
  if (is(0, "\xff\xd8")) return jpegSize(view);
  if (is(0, "RIFF") && is(8, "WEBP")) {
    if (is(12, "VP8X")) {
      const u24 = (at: number) => view.getUint16(at, true) | (view.getUint8(at + 2) << 16);
      return { width: u24(24) + 1, height: u24(27) + 1 };
    }
    if (is(12, "VP8L")) {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (is(12, "VP8 ")) {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
    return NONE;
  }
  if (is(4, "ftypavif") || is(4, "ftypavis")) {
    // Every part of the file has an "ispe" box with its size; the picture is the largest part.
    let size = NONE;
    for (let at = bytes.indexOf(0x69); at >= 0; at = bytes.indexOf(0x69, at + 1)) {
      if (!is(at, "ispe")) continue;
      const part = { width: view.getUint32(at + 8), height: view.getUint32(at + 12) };
      if (part.width * part.height > size.width * size.height) size = part;
    }
    return size;
  }
  return svgSize(new TextDecoder().decode(bytes));
}

/** Walks the segments up to the frame header. */
function jpegSize(view: DataView): ImageSize {
  let at = 2;
  for (;;) {
    if (view.getUint8(at) !== 0xff) return NONE;
    const marker = view.getUint8(at + 1);
    // Fill bytes before a marker.
    if (marker === 0xff) {
      at++;
      continue;
    }
    const frame = marker >= 0xc0 && marker <= 0xcf;
    // Huffman tables, a reserved marker and arithmetic coding share the range of the frame headers.
    if (frame && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
    }
    at += 2 + view.getUint16(at + 2);
  }
}

const SVG_TAG_RE = /<svg\b[^>]*>/;
const SVG_WIDTH_RE = /\swidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/;
const SVG_HEIGHT_RE = /\sheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/;

function svgSize(text: string): ImageSize | undefined {
  const tag = SVG_TAG_RE.exec(text)?.[0];
  if (tag === undefined) return NONE;
  const width = Number(SVG_WIDTH_RE.exec(tag)?.[1]);
  const height = Number(SVG_HEIGHT_RE.exec(tag)?.[1]);
  return width > 0 && height > 0 ? { width, height } : undefined;
}
