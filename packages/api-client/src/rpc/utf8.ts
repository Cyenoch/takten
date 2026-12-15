/**
 * Pure TypeScript UTF-8 codec & TextEncoder/TextDecoder fallback for mini-game JSCore runtimes.
 * Zero DOM/Node/Bun dependencies; safe under `tsconfig.games.json` (`types: []`, `ES2022`).
 */

import { utf8Length } from "@takten/platform";

export { utf8Length as utf8ByteLength };

function encodeUtf8Into(
  source: string,
  destination: Uint8Array,
): { read: number; written: number } {
  let read = 0;
  let written = 0;
  const len = source.length;

  while (read < len) {
    const code = source.charCodeAt(read);
    let cp = code;
    let units = 1;
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = read + 1 < len ? source.charCodeAt(read + 1) : 0;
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
    if (written + needed > destination.length) {
      break;
    }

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

export function encodeUtf8Pure(text: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(utf8Length(text)));
  encodeUtf8Into(text, out);
  return out;
}

/**
 * Truncates `text` along Unicode codepoint boundaries so its UTF-8 encoding never exceeds `maxBytes`.
 * Never splits a multi-byte character or UTF-16 surrogate pair.
 */
export function truncateUtf8ByCodePoint(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return "";
  }
  let usedBytes = 0;
  let endCodeUnit = 0;
  const len = text.length;

  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    let stepUnits = 1;
    let stepBytes = 1;

    if (code < 0x80) {
      stepBytes = 1;
    } else if (code < 0x800) {
      stepBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < len ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        stepUnits = 2;
        stepBytes = 4;
      } else {
        stepBytes = 3;
      }
    } else {
      stepBytes = 3;
    }

    if (usedBytes + stepBytes > maxBytes) {
      break;
    }
    usedBytes += stepBytes;
    endCodeUnit = i + stepUnits;
    if (stepUnits === 2) {
      i += 1;
    }
  }

  return endCodeUnit === len ? text : text.slice(0, endCodeUnit);
}

class PureUtf8TextEncoder {
  readonly encoding = "utf-8";

  encode(input = ""): Uint8Array<ArrayBuffer> {
    return encodeUtf8Pure(String(input));
  }

  encodeInto(source: string, destination: Uint8Array): { read: number; written: number } {
    return encodeUtf8Into(source, destination);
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
    const normalized = label.trim().toLowerCase();
    if (normalized !== "utf-8" && normalized !== "utf8" && normalized !== "unicode-1-1-utf-8") {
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
        // Re-process current byte as potential start byte per WHATWG UTF-8 decoder spec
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

    if (!stream) {
      if (this.bytesNeeded !== 0) {
        out += this.handleInvalid();
      }
      this.seenBOM = false;
    } else if (out.length > 0) {
      this.seenBOM = true;
    }

    return out;
  }
}

export function ensureUtf8TextCodecGlobal(): void {
  const g = globalThis as {
    TextEncoder?: unknown;
    TextDecoder?: unknown;
  };
  if (typeof g.TextEncoder !== "function") {
    g.TextEncoder = PureUtf8TextEncoder;
  }
  if (typeof g.TextDecoder !== "function") {
    g.TextDecoder = PureUtf8TextDecoder;
  }
}

// Install fallback immediately when module loads if host lacks native TextEncoder/TextDecoder.
ensureUtf8TextCodecGlobal();
