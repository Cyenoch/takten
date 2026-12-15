/**
 * For one picture, and for the pixels and tiles of all cels and tile sets of a file together. It is no limit for the
 * memory of the whole import. A drawing of 1024 x 1024 pixels with 120 full cels is below it.
 */
const MAX_BYTES = 512 * 1024 * 1024;

/** `aseprite-io` fills palettes up to the highest index it reads. */
const MAX_COLORS = 65_536;

const CEL = 0x2005;
const PALETTE = 0x2019;
/** Of old versions, and still written for them. */
const OLD_PALETTES = [0x0004, 0x0011];
const TILESET = 0x2023;
const EMBEDDED_TILES = 2;

export function assertFits(what: string, bytes: number): void {
  if (bytes <= MAX_BYTES) return;
  throw new Error(`${what} needs ${Math.ceil(bytes / 1024 / 1024)} MB; at most 512 MB are allowed`);
}

/** Every packet skips some colours and then has some, so a few bytes can lead to a high index. */
function oldPaletteSize(chunk: DataView): number {
  let colors = 0;
  let at = 2;
  for (let packets = chunk.getUint16(0, true); packets > 0; packets--) {
    const count = chunk.getUint8(at + 1) || 256;
    colors += chunk.getUint8(at) + count;
    at += 2 + count * 3;
  }
  return colors;
}

/** Bytes that a chunk becomes when it is unpacked, as it says itself. */
function unpackedSize(type: number, chunk: DataView, pixel: number): number | undefined {
  const word = (at: number) => chunk.getUint16(at, true);
  const dword = (at: number) => chunk.getUint32(at, true);
  if (type === CEL) {
    const kind = word(7);
    if (kind === 2) return word(16) * word(18) * pixel;
    if (kind === 3) return word(16) * word(18) * Math.ceil(word(20) / 8);
  }
  if (type === TILESET) {
    const tiles = dword(8);
    assertFits(`a list of ${tiles} tiles`, tiles * 8);
    if ((dword(4) & EMBEDDED_TILES) !== 0) return word(12) * word(14) * tiles * pixel;
  }
  let colors = 0;
  if (type === PALETTE) colors = Math.max(dword(0), dword(8) + 1);
  if (OLD_PALETTES.includes(type)) colors = oldPaletteSize(chunk);
  if (colors > MAX_COLORS) {
    throw new Error(`a palette says it has more than ${MAX_COLORS} colours`);
  }
  return undefined;
}

function walk(view: DataView): void {
  const word = (at: number) => view.getUint16(at, true);
  const dword = (at: number) => view.getUint32(at, true);
  if (word(4) !== 0xa5e0) throw new Error("it is not an Aseprite file");
  const pixel = word(12) / 8;
  assertFits("the canvas", word(8) * word(10) * 4);
  let total = 0;
  let at = 128;
  for (let frame = 0; frame < word(6); frame++) {
    const start = at;
    const chunks = dword(at + 12) || word(at + 6);
    at += 16;
    for (let i = 0; i < chunks; i++) {
      const size = dword(at);
      // The buffer can be longer than the file.
      if (at + size > view.byteLength) throw new RangeError("a chunk ends after the file");
      const chunk = new DataView(view.buffer, view.byteOffset + at + 6, size - 6);
      const unpacked = unpackedSize(word(at + 4), chunk, pixel);
      // The reader unpacks without a limit then.
      if (unpacked === 0)
        throw new Error(`frame ${frame + 1} has a cel or a tile set without size`);
      total += unpacked ?? 0;
      assertFits("unpacking it", total);
      at += size;
    }
    const end = start + dword(start);
    if (end >= at && end <= view.byteLength) at = end;
  }
}

/**
 * `aseprite-io` allocates what the file says before it unpacks, so a damaged or made-up file could take all memory.
 * This walks the chunks like its reader does, and leaves everything else that can be wrong to it.
 */
export function assertSizes(bytes: Uint8Array): void {
  try {
    walk(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  } catch (cause) {
    if (cause instanceof RangeError) throw new Error("it is cut off or damaged", { cause });
    throw cause;
  }
}
