import { xxHash32Words } from "@takten/math";

export const astcBlocks = [
  "4x4",
  "5x4",
  "5x5",
  "6x5",
  "6x6",
  "8x5",
  "8x6",
  "8x8",
  "10x5",
  "10x6",
  "10x8",
  "10x10",
  "12x10",
  "12x12",
] as const;
const ASTC = 0x5ca1ab13;
const MIPS = 0x43534154; // TASC, followed by version, transfer, block dimensions, image size and level count.

export interface AstcLevel {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface AstcImage {
  width: number;
  height: number;
  blockWidth: number;
  blockHeight: number;
  transfer: "premultiplied" | "srgb" | "data";
  levels: AstcLevel[];
}

function checksum(bytes: Uint8Array) {
  const aligned = bytes.byteOffset % 4 ? new Uint8Array(bytes) : bytes;
  return xxHash32Words(new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.length / 4));
}

/** Keep standard .astc files for planar assets. Spatial chains store straight RGBA. */
export function packAstc(levels: Uint8Array[], srgb: boolean) {
  const first = levels[0]!;
  const bytes = new Uint8Array(20 + levels.reduce((n, level) => n + level.length - 16, 0));
  const header = new DataView(bytes.buffer);
  header.setUint32(0, MIPS, true);
  bytes.set([1, Number(srgb), first[4]!, first[5]!], 4);
  bytes.set(first.subarray(7, 13), 8);
  bytes[14] = levels.length;
  let offset = 16;
  for (const level of levels) {
    bytes.set(level.subarray(16), offset);
    offset += level.length - 16;
  }
  header.setUint32(offset, checksum(bytes.subarray(0, offset)), true);
  return bytes;
}

/** Validate the entire chain before returning any block data to a graphics API. */
export function readAstc(bytes: Uint8Array, path: string): AstcImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fail = (detail: string): never => {
    throw new Error(`${path}: invalid ASTC ${detail}`);
  };
  if (bytes.length < 16) fail("header");
  const magic = view.getUint32(0, true);
  const chain = magic === MIPS;
  if (
    chain
      ? bytes[4] !== 1 || bytes[5]! > 1 || bytes[15] !== 0
      : magic !== ASTC || bytes[6] !== 1 || bytes[13] !== 1 || bytes[14] || bytes[15]
  )
    fail("header");
  const size = (at: number) => view.getUint16(at, true) | (bytes[at + 2]! << 16);
  const width = size(chain ? 8 : 7),
    height = size(chain ? 11 : 10);
  const blockWidth = bytes[chain ? 6 : 4]!,
    blockHeight = bytes[chain ? 7 : 5]!;
  if (!width || !height || !astcBlocks.some((block) => block === `${blockWidth}x${blockHeight}`))
    fail("dimensions");
  const count = chain ? bytes[14]! : 1;
  if (chain && count !== 32 - Math.clz32(Math.max(width, height))) fail("mip count");
  let offset = 16;
  const levels: AstcLevel[] = [];
  for (let i = 0; i < count; i++) {
    const w = Math.max(1, width >> i),
      h = Math.max(1, height >> i);
    const end = offset + Math.ceil(w / blockWidth) * Math.ceil(h / blockHeight) * 16;
    if (end > bytes.length) fail(`block payload at mip ${i}`);
    levels.push({ width: w, height: h, data: bytes.subarray(offset, end) });
    offset = end;
  }
  if (bytes.length !== offset + (chain ? 4 : 0)) fail("payload length");
  if (chain && checksum(bytes.subarray(0, offset)) !== view.getUint32(offset, true))
    fail("checksum");
  return {
    width,
    height,
    blockWidth,
    blockHeight,
    levels,
    transfer: chain ? (bytes[5] ? "srgb" : "data") : "premultiplied",
  };
}
