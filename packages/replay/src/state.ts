import { xxHash32Words, type World } from "@takten/ecs";
import type { App } from "@takten/core";

import { ReplayError } from "./encoding";
import { hex, type RecordedState, type Recording } from "./recording";

/**
 * A state is mostly zeros. Packed it is a list of 32-bit words: how many words follow, how many zeros come after
 * them, the words, and so on.
 */
export function packState(bytes: Uint8Array): RecordedState {
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const { length } = words;
  // Every pair but the last stands for at least two zeros.
  const out = new Uint32Array(length + 2);
  let size = 0;
  for (let at = 0; at < length;) {
    const start = at;
    while (at < length && (words[at] !== 0 || (at + 1 < length && words[at + 1] !== 0))) at++;
    const zeros = at;
    while (at < length && words[at] === 0) at++;
    out[size] = zeros - start;
    out[size + 1] = at - zeros;
    out.set(words.subarray(start, zeros), size + 2);
    size += 2 + zeros - start;
  }
  return { byteLength: bytes.byteLength, packed: new Uint8Array(out.slice(0, size).buffer) };
}

const damaged = (why: string) =>
  new ReplayError("BAD_FORMAT", `the state the recording starts with ${why}`);

/** Only with a `byteLength` that the World can have: a file could ask for any amount of memory. */
function unpackState({ byteLength, packed }: RecordedState): Uint32Array {
  if (packed.byteLength % 4 !== 0) throw damaged("is cut off");
  const words = new Uint32Array(packed.slice().buffer);
  const out = new Uint32Array(byteLength / 4);
  let to = 0;
  for (let at = 0; at < words.length;) {
    const [count = 0, zeros = 0] = words.subarray(at, at + 2);
    at += 2;
    if (at + count > words.length || to + count + zeros > out.length) throw damaged("is too large");
    out.set(words.subarray(at, at + count), to);
    at += count;
    to += count + zeros;
  }
  if (to !== out.length) throw damaged("is incomplete");
  return out;
}

/** Decompresses a `packState` snapshot back into raw Arena snapshot bytes. */
export function unpackStateBytes(state: RecordedState): Uint8Array<ArrayBuffer> {
  const words = unpackState(state);
  return new Uint8Array(words.buffer as ArrayBuffer);
}

/** The state `recording` starts with, checked against its size and hash. Its contents cannot be checked. */
export function checkedState(
  world: World,
  recording: Recording,
  state: RecordedState,
): Uint8Array<ArrayBuffer> {
  if (state.byteLength % 4 !== 0 || state.byteLength > world.arenaByteLength) {
    throw damaged(
      `has ${state.byteLength} bytes; they have to be whole words and at most the ${world.arenaByteLength} this World has`,
    );
  }
  const words = unpackState(state);
  const hash = xxHash32Words(words);
  if (hash !== recording.initialHash) {
    throw damaged(`has the hash ${hex(hash)}, not ${hex(recording.initialHash)}`);
  }
  return new Uint8Array(words.buffer as ArrayBuffer);
}

/** The first backend that keeps state which a snapshot of the World does not contain. */
export function unrestorable(app: App) {
  return app.providedContracts().find(({ capabilities: c }) => !c.presentationOnly && !c.rollback);
}
