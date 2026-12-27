export type ReplayErrorCode =
  | "BAD_FORMAT"
  | "LAYOUT_MISMATCH"
  | "SETUP_MISMATCH"
  /** The App cannot go back in time: a backend keeps state that snapshots do not cover. */
  | "CANNOT_RESTORE";

export class ReplayError extends Error {
  readonly code: ReplayErrorCode;

  constructor(code: ReplayErrorCode, message: string) {
    super(`[replay:${code}] ${message}`);
    this.name = "ReplayError";
    this.code = code;
  }
}

const bad = (message: string) => new ReplayError("BAD_FORMAT", message);

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) table[B64_ALPHABET.charCodeAt(i)] = i;
  return table;
})();

/** Pure ES2022 base64 encoder (safe for mini-games without Buffer/btoa). */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out +=
      B64_ALPHABET[(n >>> 18) & 63]! +
      B64_ALPHABET[(n >>> 12) & 63]! +
      (has1 ? B64_ALPHABET[(n >>> 6) & 63]! : "=") +
      (has2 ? B64_ALPHABET[n & 63]! : "=");
  }
  return out;
}

/** Pure ES2022 base64 decoder. */
export function base64ToBytes(encoded: string): Uint8Array {
  const clean = encoded.replace(/\s+/g, "");
  if (clean.length % 4 !== 0) throw bad("invalid base64 length");
  if (clean.length === 0) return new Uint8Array(0);
  const firstPad = clean.indexOf("=");
  if (
    firstPad !== -1 &&
    (firstPad < clean.length - 2 ||
      (firstPad === clean.length - 2 && clean.charCodeAt(clean.length - 1) !== 61))
  ) {
    throw bad("invalid base64 padding");
  }
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let at = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v0 = c0 < 128 ? B64_LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? B64_LOOKUP[c1]! : -1;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? B64_LOOKUP[c2]! : -1;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? B64_LOOKUP[c3]! : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) throw bad("invalid base64 character");
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[at++] = (n >>> 16) & 0xff;
    if (c2 !== 61) out[at++] = (n >>> 8) & 0xff;
    if (c3 !== 61) out[at++] = n & 0xff;
  }
  return out;
}
