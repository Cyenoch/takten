import { MalformedMessage, type ByteReader, type ByteWriter } from "./bytes";
import type { InputStream } from "./stream";

/** Bump it when any message changes. */
export const PROTOCOL = 5;
const MAGIC = 0x4e474745;

export const Message = {
  /** Client: who I am and what I run. Always the first message. */
  hello: 1,
  /** Host: your seat. */
  welcome: 2,
  /** Host: a state follows in chunks, and from now on the input after it. */
  state: 3,
  stateChunk: 4,
  /** Client: I caught up and can play. */
  ready: 6,
  /** Host: the first step whose input comes from you. */
  start: 7,
  /** Host: hashes of final states. */
  hashes: 8,
  /** Client: my state differs from yours at this step, send it to me. */
  diverged: 9,
  /** Both, unreliable: acknowledgements, clock and input. */
  input: 10,
  /** Client: how many bytes of the state have arrived, after each part. */
  arrived: 11,
} as const;

export const NO_SEAT = 255;
/** No message is larger. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
/** Entries of one seat per message. */
const MAX_ENTRIES = 64;
/** An input message is no larger. Holds at least one entry of the largest size for each of 16 seats. */
const MAX_INPUT_BYTES = 32 * 1024;

export interface Hello {
  readonly fingerprint: string;
  /** Random, so that a returning player gets the same seat back. Other clients never see it. */
  readonly client: string;
  readonly spectator: boolean;
}

export function writeHello(w: ByteWriter, hello: Hello): void {
  for (const [field, text] of [
    ["fingerprint", hello.fingerprint],
    ["client", hello.client],
  ] as const) {
    if (text.length > 255)
      throw new RangeError(
        "[net] Hello." + field + " has " + text.length + " UTF-16 units, maximum 255",
      );
  }
  w.u8(Message.hello).u32(MAGIC).u16(PROTOCOL);
  w.text(hello.fingerprint)
    .text(hello.client)
    .u8(hello.spectator ? 1 : 0);
}

/** The reason to refuse a client, or who it is. */
export function readHello(r: ByteReader): Hello | string {
  if (r.u32() !== MAGIC) throw new MalformedMessage("not an @takten/net client");
  const protocol = r.u16();
  if (protocol !== PROTOCOL) return `the client speaks protocol ${protocol}, the host ${PROTOCOL}`;
  const fingerprint = r.text(),
    client = r.text(),
    spectator = r.u8();
  if (spectator > 1) throw new MalformedMessage("invalid spectator flag");
  const hello = { fingerprint, client, spectator: spectator === 1 };
  r.end();
  return hello;
}

/** Announces a state; `previous` are the entries of the step before it, one per seat. */
export interface StateHeader {
  readonly step: number;
  readonly hash: number;
  /** Length of the state, and of its packed form that follows in chunks. */
  readonly stateBytes: number;
  readonly packedBytes: number;
  readonly previous: readonly Uint8Array[];
}

export function writeState(w: ByteWriter, state: StateHeader): void {
  w.u8(Message.state).u32(state.step).u32(state.hash).u32(state.stateBytes).u32(state.packedBytes);
  for (const entry of state.previous) w.raw(entry);
}

export function readState(r: ByteReader, streams: readonly InputStream[]): StateHeader {
  const [step, hash, stateBytes, packedBytes] = [r.u32(), r.u32(), r.u32(), r.u32()];
  const previous = streams.map((s) => r.raw(s.entryBytes).slice());
  r.end();
  return { step, hash, stateBytes, packedBytes, previous };
}

/** The clock part of an input message. Times are the low 32 bits of milliseconds. */
export interface Timing {
  /** The host: its next step. A client: the first one it still needs input for. */
  readonly step: number;
  readonly sentAt: number;
  /** `sentAt` of the last message the sender got, and how long ago that was. */
  readonly echo: number;
  readonly echoAge: number;
}

export function writeTiming(w: ByteWriter, t: Timing): void {
  w.u32(t.step).u32(t.sentAt).u32(t.echo).u16(t.echoAge);
}

export function readTiming(r: ByteReader): Timing {
  return { step: r.u32(), sentAt: r.u32(), echo: r.u32(), echoAge: r.u16() };
}

/** What one of `seats` seats that are still to be written may take of an input message. */
export const inputBudget = (w: ByteWriter, seats: number) =>
  Math.floor((MAX_INPUT_BYTES - w.length) / seats);

/**
 * Entries of `stream` from step `from`, with equal neighbours stored once: at least one, and then as many as fit into
 * `maxBytes`. Returns the step after the last one sent.
 */
export function writeEntries(
  w: ByteWriter,
  seat: number,
  stream: InputStream,
  from: number,
  end: number,
  maxBytes: number,
): number {
  const limit = w.length + maxBytes;
  const until = Math.min(end, from + MAX_ENTRIES);
  w.u8(seat).u32(from);
  const countAt = w.reserve(1);
  let runs = 0;
  let step = from;
  for (; step < until; runs++) {
    if (runs > 0 && w.length + 1 + stream.entryBytes > limit) break;
    const entry = stream.at(step);
    let count = 1;
    while (step + count < until && equalAt(stream, step, step + count)) count++;
    w.u8(count);
    // Without a player the block is all zeros.
    if (entry[0] === 1) w.raw(entry);
    else w.u8(0);
    step += count;
  }
  w.patchU8(countAt, runs);
  return step;
}

function equalAt(stream: InputStream, a: number, b: number): boolean {
  const [x, y] = [stream.at(a), stream.at(b)];
  return x.every((byte, i) => byte === y[i]);
}

export interface EntryRules {
  /** A client may only send for its own seat. */
  mayWrite(seat: number): boolean;
  /** Whether an entry may say that the seat is empty; only the host decides that. */
  readonly allowEmpty: boolean;
  /** Entries from this step on are ignored for now, which bounds what a peer can make us keep. */
  limit(seat: number): number;
  isValid(block: Uint8Array): boolean;
}

/**
 * Checks the entries of one seat. The returned function appends those that follow what the stream has; others were lost
 * on the way, or came twice. Call it once the whole message has proved valid.
 */
export function readEntries(
  r: ByteReader,
  streams: readonly InputStream[],
  rules: EntryRules,
): () => void {
  const seat = r.u8();
  const stream = streams[seat];
  if (!stream || !rules.mayWrite(seat)) throw new MalformedMessage(`input for seat ${seat}`);
  const from = r.u32();
  const entries: Uint8Array[] = [];
  const empty = new Uint8Array(stream.entryBytes);
  for (let runs = r.u8(); runs > 0; runs--) {
    const count = r.u8();
    if (count === 0 || entries.length + count > MAX_ENTRIES)
      throw new MalformedMessage("too much input at once");
    const taken = r.u8();
    let entry = empty;
    if (taken === 1) {
      const block = r.raw(stream.entryBytes - 1);
      if (!rules.isValid(block)) throw new MalformedMessage("input that no player can produce");
      entry = new Uint8Array(stream.entryBytes);
      entry[0] = 1;
      entry.set(block, 1);
    } else if (taken !== 0 || !rules.allowEmpty) {
      throw new MalformedMessage("an invalid input entry");
    }
    for (let i = 0; i < count; i++) entries.push(entry);
  }
  return () => {
    const limit = rules.limit(seat);
    entries.forEach((entry, i) => {
      if (from + i === stream.end && stream.end < limit) stream.push(entry);
    });
  };
}

/**
 * Shrinks a state for sending: most of it is zero. Pairs of a count of bytes to copy and a count of zeros, both u16.
 */
export function packZeros(bytes: Uint8Array, w: ByteWriter): Uint8Array {
  w.reset();
  for (let at = 0; at < bytes.length;) {
    const start = at;
    // A short run of zeros costs less inside the copied part.
    while (at < bytes.length && at - start < 0xffff && !zerosAt(bytes, at, 4)) at++;
    const copied = at;
    while (at < bytes.length && at - copied < 0xffff && bytes[at] === 0) at++;
    w.u16(copied - start)
      .u16(at - copied)
      .raw(bytes.subarray(start, copied));
  }
  return w.bytes();
}

function zerosAt(bytes: Uint8Array, at: number, count: number): boolean {
  for (let i = at; i < Math.min(at + count, bytes.length); i++) if (bytes[i] !== 0) return false;
  return true;
}

export function unpackZeros(r: ByteReader, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let at = 0;
  while (r.remaining > 0) {
    const copied = r.u16();
    const zeros = r.u16();
    const part = r.raw(copied);
    if (at + copied + zeros > length) throw new MalformedMessage("the state is too large");
    out.set(part, at);
    at += copied + zeros;
  }
  if (at !== length) throw new MalformedMessage("the state is incomplete");
  return out;
}

/** Upper bound of `packZeros`, so that a client can refuse an announced size. */
export const maxPackedBytes = (length: number) => length + 4 * (Math.ceil(length / 0xffff) + 1);
