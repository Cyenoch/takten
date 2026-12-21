/**
 * Canonical pure-ES2022 UTF-8 codec with strict RFC 3629 validation.
 * Works identically across Web, WeChat, Douyin, Bun, and Node runtimes without relying on host TextEncoder/TextDecoder globals.
 */

/** Deterministic pure-TS UTF-8 byte length (matches WTF-16 lone surrogate replacement with U+FFFD). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Encodes `text` as UTF-8 into `target` starting at `offset` and returns the number of bytes written.
 * Lone UTF-16 surrogates are encoded as U+FFFD (0xEF 0xBF 0xBD). Throws `RangeError` if `target` is too small.
 */
export function encodeUtf8Into(text: string, target: Uint8Array, offset = 0): number {
  if (!Number.isInteger(offset) || offset < 0 || offset > target.length) {
    throw new RangeError(`UTF-8 encode offset ${offset} out of bounds for length ${target.length}`);
  }
  let pos = offset;
  const limit = target.length;
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp < 0x80) {
      if (pos + 1 > limit) throw new RangeError("UTF-8 target buffer too small");
      target[pos++] = cp;
    } else if (cp < 0x800) {
      if (pos + 2 > limit) throw new RangeError("UTF-8 target buffer too small");
      target[pos++] = 0xc0 | (cp >> 6);
      target[pos++] = 0x80 | (cp & 0x3f);
    } else if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (pos + 4 > limit) throw new RangeError("UTF-8 target buffer too small");
        cp = 0x10000 + (((cp - 0xd800) << 10) | (next - 0xdc00));
        target[pos++] = 0xf0 | (cp >> 18);
        target[pos++] = 0x80 | ((cp >> 12) & 0x3f);
        target[pos++] = 0x80 | ((cp >> 6) & 0x3f);
        target[pos++] = 0x80 | (cp & 0x3f);
        i++;
      } else {
        if (pos + 3 > limit) throw new RangeError("UTF-8 target buffer too small");
        target[pos++] = 0xef;
        target[pos++] = 0xbf;
        target[pos++] = 0xbd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      if (pos + 3 > limit) throw new RangeError("UTF-8 target buffer too small");
      target[pos++] = 0xef;
      target[pos++] = 0xbf;
      target[pos++] = 0xbd;
    } else {
      if (pos + 3 > limit) throw new RangeError("UTF-8 target buffer too small");
      target[pos++] = 0xe0 | (cp >> 12);
      target[pos++] = 0x80 | ((cp >> 6) & 0x3f);
      target[pos++] = 0x80 | (cp & 0x3f);
    }
  }
  return pos - offset;
}

/** Encodes `text` into a newly allocated UTF-8 `Uint8Array`. */
export function encodeUtf8(text: string): Uint8Array {
  const out = new Uint8Array(utf8ByteLength(text));
  encodeUtf8Into(text, out, 0);
  return out;
}

/**
 * Decodes a UTF-8 byte slice `[start, end)` into a string with strict RFC 3629 validation:
 * rejects truncated sequences, invalid continuation bytes, overlong encodings, UTF-16 surrogates, and code points > U+10FFFF.
 */
export function decodeUtf8(bytes: Uint8Array, start = 0, end = bytes.length): string {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end > bytes.length
  ) {
    throw new RangeError(
      `UTF-8 decode range [${start}, ${end}) out of bounds for length ${bytes.length}`,
    );
  }
  if (start === end) return "";
  const chunks: string[] = [];
  let ascii = "";
  let i = start;
  while (i < end) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      ascii += String.fromCharCode(b0);
      if (ascii.length >= 4096) {
        chunks.push(ascii);
        ascii = "";
      }
      continue;
    }
    if (ascii.length > 0) {
      chunks.push(ascii);
      ascii = "";
    }
    let cp: number;
    if ((b0 & 0xe0) === 0xc0) {
      if (i >= end) throw new RangeError("truncated UTF-8 byte sequence");
      const b1 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80) throw new RangeError("invalid UTF-8 continuation byte");
      cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) throw new RangeError("overlong UTF-8 byte sequence");
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 1 >= end) throw new RangeError("truncated UTF-8 byte sequence");
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        throw new RangeError("invalid UTF-8 continuation byte");
      }
      cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw new RangeError("invalid UTF-8 code point");
      }
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 2 >= end) throw new RangeError("truncated UTF-8 byte sequence");
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new RangeError("invalid UTF-8 continuation byte");
      }
      cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) {
        throw new RangeError("invalid UTF-8 code point");
      }
    } else {
      throw new RangeError("invalid UTF-8 byte sequence");
    }
    chunks.push(String.fromCodePoint(cp));
  }
  if (ascii.length > 0) chunks.push(ascii);
  return chunks.join("");
}
