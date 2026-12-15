import type { Compression } from "./payload";

const RESTART = 256;
const END = 257;
const FIRST = 258;
const MAX_CODES = 1 << 16;
/** Keeps the packed text clear of control characters and, with 15 bits per character, of surrogates. */
const OFFSET = 32;

/** One to three bytes per UTF-16 code unit, so that any string survives. */
function toBytes(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) out.push(unit);
    else if (unit < 0x800) out.push(0xc0 | (unit >> 6), 0x80 | (unit & 63));
    else out.push(0xe0 | (unit >> 12), 0x80 | ((unit >> 6) & 63), 0x80 | (unit & 63));
  }
  return out;
}

function fromBytes(bytes: readonly number[]): string {
  const parts: string[] = [];
  const at = (i: number) => (bytes[i] ?? 0) & 63;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] as number;
    let unit = byte;
    if (byte >= 0xe0) unit = ((byte & 15) << 12) | (at(++i) << 6) | at(++i);
    else if (byte >= 0xc0) unit = ((byte & 31) << 6) | at(++i);
    parts.push(String.fromCharCode(unit));
  }
  return parts.join("");
}

/** Bits needed for a code when `used` codes were written since the last restart. */
const widthFor = (used: number): number => 32 - Math.clz32(END + used);

/** LZW. Typical JSON saves shrink to a quarter to a tenth, at a few milliseconds per 100,000 characters. */
export const lzw: Compression = {
  name: "lzw",
  compress(text) {
    const parts: string[] = [];
    let bits = 0;
    let filled = 0;
    let used = 0;
    const write = (code: number) => {
      for (let i = widthFor(used) - 1; i >= 0; i--) {
        bits = (bits << 1) | ((code >> i) & 1);
        if (++filled < 15) continue;
        parts.push(String.fromCharCode(bits + OFFSET));
        bits = filled = 0;
      }
      used++;
    };
    // Key: code of the known beginning * 256 + next byte.
    const known = new Map<number, number>();
    let current = -1;
    for (const byte of toBytes(text)) {
      if (current < 0) {
        current = byte;
        continue;
      }
      const key = current * 256 + byte;
      const longer = known.get(key);
      if (longer !== undefined) {
        current = longer;
        continue;
      }
      write(current);
      known.set(key, FIRST + known.size);
      current = byte;
      if (FIRST + known.size < MAX_CODES - 2) continue;
      write(current);
      write(RESTART);
      known.clear();
      used = 0;
      current = -1;
    }
    if (current >= 0) write(current);
    write(END);
    if (filled > 0) parts.push(String.fromCharCode((bits << (15 - filled)) + OFFSET));
    return parts.join("");
  },
  decompress(text) {
    const out: number[] = [];
    let at = 0;
    let used = 0;
    const read = () => {
      let code = 0;
      for (let i = widthFor(used); i > 0; i--, at++) {
        const unit = text.charCodeAt(Math.floor(at / 15)) - OFFSET;
        if (Number.isNaN(unit)) throw new Error("the compressed text is cut off");
        code = (code << 1) | ((unit >> (14 - (at % 15))) & 1);
      }
      used++;
      return code;
    };
    // Where each known sequence stands in `out`.
    let starts: number[] = [];
    let ends: number[] = [];
    let previous: readonly [number, number] | undefined;
    for (let code = read(); code !== END; code = read()) {
      if (code === RESTART) {
        starts = [];
        ends = [];
        previous = undefined;
        used = 0;
        continue;
      }
      const start = out.length;
      if (previous) {
        // The sequence before plus the first byte of this one, which is written next.
        starts.push(previous[0]);
        ends.push(previous[1] + 1);
      }
      if (code < 256) out.push(code);
      else {
        const from = starts[code - FIRST];
        const to = ends[code - FIRST];
        if (from === undefined || to === undefined)
          throw new Error("the compressed text is damaged");
        for (let i = from; i < to; i++) out.push(out[i] as number);
      }
      previous = [start, out.length];
    }
    return fromBytes(out);
  },
};
