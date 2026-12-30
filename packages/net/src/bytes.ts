/** Maximum unsigned 64-bit integer value (`2^64 - 1`). */
export const MAX_UINT64 = /* @__PURE__ */ BigInt("18446744073709551615");

/** A message from a peer does not follow the protocol. The peer is disconnected with this reason. */
export class MalformedMessage extends Error {}

/** Little-endian, reused between messages. */
export class ByteWriter {
  private buffer = new Uint8Array(256);
  private view = new DataView(this.buffer.buffer);
  length = 0;

  reset(): this {
    this.length = 0;
    return this;
  }

  /** What was written so far; valid until the writer is used again. */
  bytes(): Uint8Array {
    return this.buffer.subarray(0, this.length);
  }

  u8(value: number): this {
    // `reserve` may replace the buffer, so it always comes first.
    const at = this.reserve(1);
    this.buffer[at] = value;
    return this;
  }

  u16(value: number): this {
    const at = this.reserve(2);
    this.view.setUint16(at, value, true);
    return this;
  }

  u32(value: number): this {
    const at = this.reserve(4);
    this.view.setUint32(at, value, true);
    return this;
  }

  /** Writes an unsigned 64-bit integer in little-endian byte order. */
  u64(value: bigint): this {
    if (typeof value !== "bigint" || value < 0 || value > MAX_UINT64) {
      throw new RangeError(`[net] u64 must be a bigint in 0n..${MAX_UINT64}, got ${String(value)}`);
    }
    const at = this.reserve(8);
    this.view.setBigUint64(at, value, true);
    return this;
  }

  raw(bytes: Uint8Array): this {
    const at = this.reserve(bytes.length);
    this.buffer.set(bytes, at);
    return this;
  }

  /** Up to 255 UTF-16 code units; mini games have no TextEncoder. */
  text(value: string): this {
    const length = Math.min(value.length, 255);
    this.u8(length);
    for (let i = 0; i < length; i++) this.u16(value.charCodeAt(i));
    return this;
  }

  /** Overwrites a byte written earlier, e.g. a count that is only known at the end. */
  patchU8(offset: number, value: number): void {
    this.buffer[offset] = value;
  }

  reserve(count: number): number {
    const at = this.length;
    this.length += count;
    if (this.length > this.buffer.length) {
      const grown = new Uint8Array(Math.max(this.length, this.buffer.length * 2));
      grown.set(this.buffer);
      this.buffer = grown;
      this.view = new DataView(grown.buffer);
    }
    return at;
  }
}

/** Reads a message from a peer: every read is checked, and `end` refuses trailing bytes. */
export class ByteReader {
  private readonly view: DataView;
  private at = 0;

  constructor(private readonly source: Uint8Array) {
    this.view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  }

  get remaining(): number {
    return this.source.length - this.at;
  }

  u8(): number {
    return this.view.getUint8(this.take(1));
  }

  u16(): number {
    return this.view.getUint16(this.take(2), true);
  }

  u32(): number {
    return this.view.getUint32(this.take(4), true);
  }

  /** Reads an unsigned 64-bit integer in little-endian byte order. */
  u64(): bigint {
    return this.view.getBigUint64(this.take(8), true);
  }

  /** A view into the message. */
  raw(length: number): Uint8Array {
    const at = this.take(length);
    return this.source.subarray(at, at + length);
  }

  text(): string {
    let out = "";
    for (let left = this.u8(); left > 0; left--) out += String.fromCharCode(this.u16());
    return out;
  }

  end(): void {
    if (this.remaining > 0) throw new MalformedMessage(`${this.remaining} unexpected bytes`);
  }

  private take(length: number): number {
    const at = this.at;
    if (length > this.remaining) throw new MalformedMessage("the message is too short");
    this.at += length;
    return at;
  }
}
