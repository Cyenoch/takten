const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const HEX_CHARS = "0123456789abcdef";

function toBytes(input: Uint8Array | string): Uint8Array {
  return typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** Encodes bytes as lowercase hexadecimal. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!;
    out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

/** Decodes UTF-8 bytes strictly (throwing on invalid sequences). */
export function decodeUtf8Strict(bytes: Uint8Array): string {
  return TEXT_DECODER.decode(bytes);
}

/** Encodes bytes or a UTF-8 string as unpadded RFC 4648 base64url (no `Buffer` dependency). */
export function toBase64Url(input: Uint8Array | string): string {
  const bytes = toBytes(input);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes an unpadded base64url string into bytes, returning `undefined` on non-canonical or invalid input. */
export function fromBase64Url(input: string, strictCanonical = false): Uint8Array | undefined {
  if (input.length === 0 || !/^[A-Za-z0-9_-]+$/.test(input)) {
    return undefined;
  }
  const rem = input.length % 4;
  if (rem === 1) {
    return undefined;
  }
  const padded =
    input.replace(/-/g, "+").replace(/_/g, "/") + (rem === 0 ? "" : "=".repeat(4 - rem));
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return undefined;
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  if (strictCanonical && toBase64Url(out) !== input) {
    return undefined;
  }
  return out;
}

/** Generates cryptographically strong random bytes using Web Crypto `crypto.getRandomValues`. */
export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  if (length > 0) {
    globalThis.crypto.getRandomValues(out);
  }
  return out;
}

/** Generates a random UUID v4 using Web Crypto `crypto.randomUUID`. */
export function randomUUID(): string {
  return globalThis.crypto.randomUUID();
}

/** Constant-time byte-slice equality without Node's `timingSafeEqual`. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    let dummy = 0;
    for (let i = 0; i < a.byteLength; i += 1) {
      dummy |= a[i]! ^ a[i]!;
    }
    return dummy !== 0 && false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/** Constant-time UTF-8 string equality. */
export function constantTimeEqualStrings(a: string, b: string): boolean {
  return constantTimeEqual(TEXT_ENCODER.encode(a), TEXT_ENCODER.encode(b));
}

/**
 * Pure ES2022 RFC 6234 SHA-256 implementation for synchronous portable code paths
 * (such as synchronous ticket/access-token signing and deterministic checksums)
 * with zero dependency on Bun or Node crypto modules.
 */
export function sha256Bytes(input: Uint8Array | string): Uint8Array {
  const data = toBytes(input);
  const len = data.byteLength;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;

  const totalBlocks = Math.ceil((len + 9) / 64);
  const padded = new Uint8Array(totalBlocks * 64);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.byteLength - 8, bitLenHi, false);
  view.setUint32(padded.byteLength - 4, bitLenLo, false);

  let h0 = SHA256_INIT[0]!;
  let h1 = SHA256_INIT[1]!;
  let h2 = SHA256_INIT[2]!;
  let h3 = SHA256_INIT[3]!;
  let h4 = SHA256_INIT[4]!;
  let h5 = SHA256_INIT[5]!;
  let h6 = SHA256_INIT[6]!;
  let h7 = SHA256_INIT[7]!;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded.byteLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const digest = new Uint8Array(32);
  const outView = new DataView(digest.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return digest;
}

/** Synchronous portable SHA-256 hex digest. */
export function sha256Hex(input: Uint8Array | string): string {
  return bytesToHex(sha256Bytes(input));
}

/** Synchronous portable RFC 2104 HMAC-SHA256 returning 32 raw bytes. */
export function hmacSha256Bytes(
  keyInput: Uint8Array | string,
  messageInput: Uint8Array | string,
): Uint8Array {
  let key = toBytes(keyInput);
  if (key.byteLength > 64) {
    key = sha256Bytes(key);
  }
  const keyBlock = new Uint8Array(64);
  keyBlock.set(key);

  const message = toBytes(messageInput);
  const inner = new Uint8Array(64 + message.byteLength);
  const outer = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i += 1) {
    inner[i] = keyBlock[i]! ^ 0x36;
    outer[i] = keyBlock[i]! ^ 0x5c;
  }
  inner.set(message, 64);
  const innerHash = sha256Bytes(inner);
  outer.set(innerHash, 64);
  return sha256Bytes(outer);
}

/** Synchronous portable HMAC-SHA256 hex digest. */
export function hmacSha256Hex(
  keyInput: Uint8Array | string,
  messageInput: Uint8Array | string,
): string {
  return bytesToHex(hmacSha256Bytes(keyInput, messageInput));
}

/** Standard Web Crypto `crypto.subtle.digest("SHA-256")` returning 32 raw bytes. */
export async function sha256BytesWebCrypto(input: Uint8Array | string): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", toArrayBuffer(toBytes(input)));
  return new Uint8Array(digest);
}

/** Standard Web Crypto SHA-256 hex digest. */
export async function sha256HexWebCrypto(input: Uint8Array | string): Promise<string> {
  return bytesToHex(await sha256BytesWebCrypto(input));
}

/** Standard Web Crypto HMAC-SHA256 signing returning 32 raw bytes. */
export async function hmacSha256WebCrypto(
  keyInput: Uint8Array | string,
  messageInput: Uint8Array | string,
): Promise<Uint8Array> {
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    toArrayBuffer(toBytes(keyInput)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    toArrayBuffer(toBytes(messageInput)),
  );
  return new Uint8Array(sig);
}

/** Standard Web Crypto constant-time HMAC-SHA256 verification. */
export async function verifyHmacSha256WebCrypto(
  keyInput: Uint8Array | string,
  messageInput: Uint8Array | string,
  signature: Uint8Array,
): Promise<boolean> {
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    toArrayBuffer(toBytes(keyInput)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return globalThis.crypto.subtle.verify(
    "HMAC",
    cryptoKey,
    toArrayBuffer(signature),
    toArrayBuffer(toBytes(messageInput)),
  );
}
