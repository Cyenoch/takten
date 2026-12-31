import type { ImageSize } from "./imageSize";

export type EnvironmentFormat = "hdr" | "exr";

export function environmentFormat(path: string): EnvironmentFormat | undefined {
  const ext = /^[^?#]*\.(hdr|exr)(?:[?#]|$)/i.exec(path)?.[1]?.toLowerCase();
  return ext === "hdr" || ext === "exr" ? ext : undefined;
}

function dimensions(width: number, height: number) {
  // Both decoders materialize four float channels before upload.
  if (!(width > 0 && height > 0 && width * height * 16 <= 0x7fffffff))
    throw new Error("invalid environment dimensions " + width + "x" + height);
  return { width, height };
}

/** HDRLoader accepts short literal runs and missing rows. Check the encoded extent first. */
function radiance(bytes: Uint8Array): ImageSize {
  const text = new TextDecoder();
  let at = 0;
  function line() {
    const end = bytes.indexOf(10, at);
    if (end < 0) throw new Error("truncated Radiance header");
    const value = text.decode(bytes.subarray(at, end)).trim();
    at = end + 1;
    return value;
  }
  if (!/^#\?(?:RADIANCE|RGBE)$/.test(line())) throw new Error("invalid Radiance signature");
  let format = "";
  for (;;) {
    const field = line();
    if (!field) break;
    if (field.startsWith("FORMAT=")) format = field.slice(7);
  }
  if (format !== "32-bit_rle_rgbe") throw new Error("expected Radiance FORMAT=32-bit_rle_rgbe");
  const size = /^-Y\s+(\d+)\s+\+X\s+(\d+)$/.exec(line());
  if (!size) throw new Error("expected Radiance dimensions -Y height +X width");
  const { width, height } = dimensions(Number(size[2]), Number(size[1]));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    width < 8 ||
    width > 32767 ||
    bytes[at] !== 2 ||
    bytes[at + 1] !== 2 ||
    bytes[at + 2]! >= 128
  ) {
    if (bytes.length - at !== width * height * 4)
      throw new Error("truncated or oversized RGBE image");
  } else {
    for (let y = 0; y < height; y++) {
      if (view.getUint32(at) !== 0x02020000 + width) throw new Error("invalid RGBE row " + y);
      at += 4;
      for (let channel = 0; channel < 4; channel++) {
        let left = width;
        while (left) {
          const run = view.getUint8(at++);
          const length = run > 128 ? run - 128 : run;
          if (!length || length > left) throw new Error("invalid RGBE run at row " + y);
          left -= length;
          at += run > 128 ? 1 : length;
          if (at > bytes.length) throw new Error("truncated RGBE row " + y);
        }
      }
    }
    if (at !== bytes.length) throw new Error("oversized RGBE image");
  }
  return { width, height };
}

// Scanline block heights from the OpenEXR file layout, indexed by compression code.
const blockHeights = [1, 1, 1, 16, 32, 16, 32, 32, 32, 256];
const attributeSizes = new Map(
  Object.entries({
    box2i: 16,
    chromaticities: 32,
    compression: 1,
    envmap: 1,
    float: 4,
    int: 4,
    lineOrder: 1,
    rational: 8,
    tiledesc: 9,
    timecode: 8,
    v2f: 8,
    v3f: 12,
  }),
);

// r188 reads null-terminated DWA rules without an end check. It also counts
// decoded characters as bytes, so a rule name must be single-byte ASCII.
function checkDwaRules(view: DataView, start: number, length: number) {
  if (length < 11 * 8 + 2) throw new Error("truncated OpenEXR DWA header");
  const rules = start + 11 * 8;
  const end = rules + view.getUint16(rules, true);
  let at = rules + 2;
  if (end < at || end > start + length) throw new Error("truncated OpenEXR DWA rules");
  while (at < end) {
    while (at < end && view.getUint8(at) !== 0) {
      if (view.getUint8(at++) > 127) throw new Error("invalid OpenEXR DWA rule name");
    }
    at += 3; // terminator, compression flags and pixel type
    if (at > end) throw new Error("truncated OpenEXR DWA rule");
  }
}

/** Bound null-terminated names and chunk reads before handing the image to EXRLoader. */
function openExr(bytes: Uint8Array): ImageSize {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 20000630) throw new Error("invalid OpenEXR signature");
  if (view.getUint8(4) !== 2 || view.getUint8(5) & 24)
    throw new Error("expected a single-part, non-deep OpenEXR 2 image");
  const text = new TextDecoder();
  let at = 8;
  function name(limit = bytes.length) {
    const end = bytes.indexOf(0, at);
    if (end < 0 || end >= limit) throw new Error("truncated OpenEXR attribute or channel name");
    const value = text.decode(bytes.subarray(at, end));
    at = end + 1;
    return value;
  }
  let size: ImageSize | undefined;
  let yMin = 0;
  let compression = -1;
  let pixelBytes = 0;
  let colorType: number | undefined;
  let subsampled = false;
  let tileWidth = 0;
  let tileHeight = 0;
  let levels = 0;
  for (;;) {
    const key = name();
    if (!key) break;
    const type = name();
    const length = view.getUint32(at, true);
    at += 4;
    const end = at + length;
    if (end > bytes.length) throw new Error("truncated OpenEXR " + key);
    const expected = attributeSizes.get(type);
    if (expected && expected !== length) throw new Error("invalid OpenEXR " + key + " length");
    if (key === "dataWindow" && type === "box2i") {
      yMin = view.getInt32(at + 4, true);
      size = dimensions(
        view.getInt32(at + 8, true) - view.getInt32(at, true) + 1,
        view.getInt32(at + 12, true) - yMin + 1,
      );
    } else if (key === "compression" && type === "compression") {
      compression = view.getUint8(at);
      if (!blockHeights[compression])
        throw new Error("unsupported OpenEXR compression " + compression);
    } else if (type === "chlist") {
      while (at < end - 1) {
        const channel = name(end);
        if (!channel || at + 16 >= end) throw new Error("invalid OpenEXR channel descriptor");
        if (key === "channels") {
          const type = view.getInt32(at, true);
          if (type !== 1 && type !== 2) throw new Error("unsupported OpenEXR channel type " + type);
          // EXRLoader chooses one float reader for every output channel.
          if (/^(?:[RGBAY]|[RB]Y)$/.test(channel)) {
            colorType ??= type;
            if (type !== colorType) throw new Error("mixed OpenEXR color channel types");
          }
          const x = view.getInt32(at + 8, true);
          const y = view.getInt32(at + 12, true);
          if (x < 1 || y < 1) throw new Error("invalid OpenEXR channel sampling");
          subsampled ||= x !== 1 || y !== 1;
          pixelBytes += type * 2;
        }
        at += 16;
      }
      if (at !== end - 1 || bytes[at] !== 0) throw new Error("unterminated OpenEXR channel list");
    } else if (key === "tiles" && type === "tiledesc") {
      tileWidth = view.getUint32(at, true);
      tileHeight = view.getUint32(at + 4, true);
      levels = view.getUint8(at + 8);
      if (!tileWidth || !tileHeight) throw new Error("invalid OpenEXR tile dimensions");
      if ((levels & 15) > 1 || levels > 17) throw new Error("unsupported OpenEXR tile levels");
    }
    at = end;
  }
  const rows = blockHeights[compression];
  if (!size || !rows || !pixelBytes)
    throw new Error("missing OpenEXR dataWindow, compression or channels");
  if (subsampled && compression !== 6 && compression !== 7)
    throw new Error("subsampled OpenEXR channels require B44 or B44A");
  const tiled = (view.getUint8(5) & 2) !== 0;
  if (tiled && !tileWidth) throw new Error("missing OpenEXR tile dimensions");
  const blockWidth = tiled ? tileWidth : size.width;
  const blockHeight = tiled ? tileHeight : rows;
  const round = levels & 16 ? Math.ceil : Math.floor;
  let { width, height } = size;
  const tables = [];
  let chunks = 0;
  for (;;) {
    const columns = Math.ceil(width / blockWidth);
    const count = columns * Math.ceil(height / blockHeight);
    tables.push({ width, height, columns, count, start: at });
    chunks += count;
    at += count * 8;
    if (!tiled || !(levels & 1) || (width === 1 && height === 1)) break;
    width = Math.max(1, round(width / 2));
    height = Math.max(1, round(height / 2));
  }
  // EXRLoader reads the base level sequentially. Check every chunk against the
  // offset table, including mip levels skipped by the decoder.
  for (let i = 0; i < chunks; i++) {
    const level = tiled ? view.getUint32(at + 8, true) : 0;
    const table = tables[level];
    if (
      !table ||
      (tiled && view.getUint32(at + 12, true) !== level) ||
      (i < tables[0]!.count && level !== 0)
    )
      throw new Error("invalid OpenEXR mip level at chunk " + i);
    const x = tiled ? view.getInt32(at, true) : 0;
    const y = tiled ? view.getInt32(at + 4, true) : (view.getInt32(at, true) - yMin) / rows;
    const index = y * table.columns + x;
    if (
      x < 0 ||
      x >= table.columns ||
      !Number.isInteger(y) ||
      y < 0 ||
      index >= table.count ||
      Number(view.getBigUint64(table.start + index * 8, true)) !== at
    )
      throw new Error("invalid OpenEXR " + (tiled ? "tile" : "scanline") + " at chunk " + i);
    at += tiled ? 20 : 8;
    const length = view.getUint32(at - 4, true);
    const raw =
      Math.min(blockWidth, table.width - x * blockWidth) *
      Math.min(blockHeight, table.height - y * blockHeight) *
      pixelBytes;
    if (
      !length ||
      length > raw ||
      (compression === 0 && length !== raw) ||
      at + length > bytes.length
    )
      throw new Error("truncated or invalid OpenEXR chunk " + i);
    if (compression >= 8 && length < raw) checkDwaRules(view, at, length);
    at += length;
  }
  return size;
}

export function readEnvironmentHeader(path: string, bytes: Uint8Array) {
  const format = environmentFormat(path);
  if (!format) throw new Error(path + ": expected .hdr or .exr");
  try {
    return { format, ...(format === "hdr" ? radiance(bytes) : openExr(bytes)) };
  } catch (cause) {
    const reason = cause instanceof RangeError ? "truncated " + format + " data" : String(cause);
    throw new Error(path + ": " + reason, { cause });
  }
}

interface EnvironmentDecoder {
  parse(buffer: ArrayBuffer): { width?: number; height?: number; data?: unknown; flipY?: boolean };
}

/** Decode into linear RGBA. The caller supplies the platform's float decoders. */
export function decodeEnvironment(
  path: string,
  bytes: Uint8Array,
  decoders: Record<EnvironmentFormat, EnvironmentDecoder>,
) {
  const { format, width, height } = readEnvironmentHeader(path, bytes);
  const buffer =
    bytes.buffer instanceof ArrayBuffer && bytes.buffer.byteLength === bytes.byteLength
      ? bytes.buffer
      : new Uint8Array(bytes).buffer;
  try {
    const image = decoders[format].parse(buffer);
    const { data } = image;
    if (
      image.width !== width ||
      image.height !== height ||
      !(data instanceof Float32Array) ||
      data.length !== width * height * 4
    )
      throw new Error("expected a complete linear RGBA image");
    for (let i = 0; i < data.length; i++)
      if (!Number.isFinite(data[i])) throw new Error("non-finite channel at pixel " + (i >> 2));
    return { width, height, data, flipY: image.flipY === true };
  } catch (cause) {
    throw new Error(path + ": " + String(cause), { cause });
  }
}
