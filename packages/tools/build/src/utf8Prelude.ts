/**
 * Pure TypeScript UTF-8 codec prelude and V3 source map line-offset helpers for mini-game main entries.
 * Zero DOM, Node, or Bun dependencies; runs safely before any bundled module or `effect` top-level evaluation.
 */

export const UTF8_PRELUDE_START = "// @takten/utf8-prelude:start";
export const UTF8_PRELUDE_END = "// @takten/utf8-prelude:end";

const VALID_UTF8_LABELS: ReadonlySet<string> = new Set([
  "unicode-1-1-utf-8",
  "unicode11utf8",
  "unicode20utf8",
  "utf-8",
  "utf8",
  "x-unicode20utf8",
]);

function utf8ByteCount(text: string): number {
  let bytes = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < len ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export class PureUtf8TextEncoder {
  readonly encoding = "utf-8";

  encode(input = ""): Uint8Array<ArrayBuffer> {
    const text = String(input);
    const out = new Uint8Array(new ArrayBuffer(utf8ByteCount(text)));
    let offset = 0;
    const len = text.length;
    for (let i = 0; i < len; i += 1) {
      let cp = text.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff) {
        const low = i + 1 < len ? text.charCodeAt(i + 1) : 0;
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
          i += 1;
        } else {
          cp = 0xfffd;
        }
      } else if (cp >= 0xdc00 && cp <= 0xdfff) {
        cp = 0xfffd;
      }
      if (cp < 0x80) {
        out[offset++] = cp;
      } else if (cp < 0x800) {
        out[offset++] = 0xc0 | (cp >> 6);
        out[offset++] = 0x80 | (cp & 0x3f);
      } else if (cp < 0x10000) {
        out[offset++] = 0xe0 | (cp >> 12);
        out[offset++] = 0x80 | ((cp >> 6) & 0x3f);
        out[offset++] = 0x80 | (cp & 0x3f);
      } else {
        out[offset++] = 0xf0 | (cp >> 18);
        out[offset++] = 0x80 | ((cp >> 12) & 0x3f);
        out[offset++] = 0x80 | ((cp >> 6) & 0x3f);
        out[offset++] = 0x80 | (cp & 0x3f);
      }
    }
    return out;
  }

  encodeInto(source: string, destination: Uint8Array): { read: number; written: number } {
    const text = String(source);
    let read = 0;
    let written = 0;
    const len = text.length;
    while (read < len) {
      const code = text.charCodeAt(read);
      let cp = code;
      let units = 1;
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = read + 1 < len ? text.charCodeAt(read + 1) : 0;
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
          units = 2;
        } else {
          cp = 0xfffd;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        cp = 0xfffd;
      }
      const needed = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (written + needed > destination.length) break;
      if (needed === 1) {
        destination[written++] = cp;
      } else if (needed === 2) {
        destination[written++] = 0xc0 | (cp >> 6);
        destination[written++] = 0x80 | (cp & 0x3f);
      } else if (needed === 3) {
        destination[written++] = 0xe0 | (cp >> 12);
        destination[written++] = 0x80 | ((cp >> 6) & 0x3f);
        destination[written++] = 0x80 | (cp & 0x3f);
      } else {
        destination[written++] = 0xf0 | (cp >> 18);
        destination[written++] = 0x80 | ((cp >> 12) & 0x3f);
        destination[written++] = 0x80 | ((cp >> 6) & 0x3f);
        destination[written++] = 0x80 | (cp & 0x3f);
      }
      read += units;
    }
    return { read, written };
  }
}

export class PureUtf8TextDecoder {
  readonly encoding = "utf-8";
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;

  private pendingCodePoint = 0;
  private bytesNeeded = 0;
  private lowerBoundary = 0x80;
  private upperBoundary = 0xbf;
  private seenBOM = false;

  constructor(label = "utf-8", options?: { fatal?: boolean; ignoreBOM?: boolean }) {
    const normalized = String(label).trim().toLowerCase();
    if (!VALID_UTF8_LABELS.has(normalized)) {
      throw new RangeError(`Unsupported encoding label: ${label}`);
    }
    this.fatal = options?.fatal === true;
    this.ignoreBOM = options?.ignoreBOM === true;
  }

  private resetPending(): void {
    this.pendingCodePoint = 0;
    this.bytesNeeded = 0;
    this.lowerBoundary = 0x80;
    this.upperBoundary = 0xbf;
  }

  private handleInvalid(): string {
    this.resetPending();
    if (this.fatal) {
      throw new TypeError("Invalid UTF-8 byte sequence");
    }
    return "\ufffd";
  }

  decode(input?: ArrayBufferView | ArrayBuffer, options?: { stream?: boolean }): string {
    const stream = options?.stream === true;
    let bytes: Uint8Array;
    if (input === undefined) {
      bytes = new Uint8Array(0);
    } else if (input instanceof Uint8Array) {
      bytes = input;
    } else if (ArrayBuffer.isView(input)) {
      bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    } else {
      bytes = new Uint8Array(input);
    }

    let out = "";
    try {
      for (let i = 0; i < bytes.length; i += 1) {
        const byte = bytes[i]!;
        if (this.bytesNeeded === 0) {
          if (byte <= 0x7f) {
            this.seenBOM = true;
            out += String.fromCharCode(byte);
          } else if (byte >= 0xc2 && byte <= 0xdf) {
            this.bytesNeeded = 1;
            this.pendingCodePoint = byte & 0x1f;
          } else if (byte >= 0xe0 && byte <= 0xef) {
            if (byte === 0xe0) this.lowerBoundary = 0xa0;
            else if (byte === 0xed) this.upperBoundary = 0x9f;
            this.bytesNeeded = 2;
            this.pendingCodePoint = byte & 0x0f;
          } else if (byte >= 0xf0 && byte <= 0xf4) {
            if (byte === 0xf0) this.lowerBoundary = 0x90;
            else if (byte === 0xf4) this.upperBoundary = 0x8f;
            this.bytesNeeded = 3;
            this.pendingCodePoint = byte & 0x07;
          } else {
            this.seenBOM = true;
            out += this.handleInvalid();
          }
          continue;
        }

        if (byte < this.lowerBoundary || byte > this.upperBoundary) {
          this.seenBOM = true;
          out += this.handleInvalid();
          i -= 1;
          continue;
        }

        this.lowerBoundary = 0x80;
        this.upperBoundary = 0xbf;
        this.pendingCodePoint = (this.pendingCodePoint << 6) | (byte & 0x3f);
        this.bytesNeeded -= 1;

        if (this.bytesNeeded === 0) {
          const cp = this.pendingCodePoint;
          this.pendingCodePoint = 0;
          if (!this.ignoreBOM && !this.seenBOM && cp === 0xfeff) {
            this.seenBOM = true;
          } else {
            this.seenBOM = true;
            out += String.fromCodePoint(cp);
          }
        }
      }

      if (!stream && this.bytesNeeded !== 0) {
        out += this.handleInvalid();
      } else if (stream && out.length > 0) {
        this.seenBOM = true;
      }

      return out;
    } finally {
      if (!stream) {
        this.seenBOM = false;
      }
    }
  }
}

/** Ensures `globalThis.TextEncoder` and `globalThis.TextDecoder` exist before any module evaluates. */
export function ensureUtf8TextCodecGlobal(target: typeof globalThis = globalThis): void {
  const g = target as { TextEncoder?: unknown; TextDecoder?: unknown };
  if (typeof g.TextEncoder !== "function") {
    g.TextEncoder = PureUtf8TextEncoder;
  }
  if (typeof g.TextDecoder !== "function") {
    g.TextDecoder = PureUtf8TextDecoder;
  }
}

/** Shifts a V3 source map's `mappings` forward by `prependedLines` empty generated lines (`';'`). */
export function shiftSourceMapMappings(mapJson: string, prependedLines: number): string {
  if (prependedLines <= 0) return mapJson;
  const parsed = JSON.parse(mapJson) as { readonly mappings: string };
  return JSON.stringify({
    ...parsed,
    mappings: ";".repeat(prependedLines) + parsed.mappings,
  });
}

/** Prepends `prelude` onto a mini-game entry script and aligns its V3 source map `mappings`. */
export function prependUtf8Prelude(
  code: string,
  mapJson: string,
  prelude: string,
): { readonly code: string; readonly map: string } {
  const normalized = prelude.endsWith("\n") ? prelude : `${prelude}\n`;
  const prependedLines = normalized.split("\n").length - 1;
  return {
    code: `${normalized}${code}`,
    map: shiftSourceMapMappings(mapJson, prependedLines),
  };
}

/** Strips the injected `@takten/utf8-prelude` block from a built entry script (used by negative sandbox tests). */
export function stripUtf8Prelude(code: string): string {
  if (!code.startsWith(`${UTF8_PRELUDE_START}\n`)) return code;
  const endMarker = `\n${UTF8_PRELUDE_END}\n`;
  const endIdx = code.indexOf(endMarker);
  if (endIdx < 0) return code;
  return code.slice(endIdx + endMarker.length);
}
