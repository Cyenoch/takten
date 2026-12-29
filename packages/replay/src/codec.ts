import { decodeUtf8 } from "@takten/ecs";

import { ReplayError } from "./encoding";
import {
  FORMAT_VERSION,
  bytesEqual,
  inputByteLength,
  type RecordedResource,
  type RecordedState,
  type RecordedStep,
  type Recording,
} from "./recording";

type Header = Omit<Recording, "steps" | "state">;

const bad = (message: string) => new ReplayError("BAD_FORMAT", message);

const isUint = (value: unknown, max = 0xffffffff): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function readHeader(raw: unknown): Header {
  if (!isRecord(raw)) throw bad("a recording must be an object");
  if (raw["formatVersion"] !== FORMAT_VERSION) {
    const found = String(raw["formatVersion"]);
    throw bad(`recording format ${found} is not supported (expected ${FORMAT_VERSION})`);
  }
  const text = (key: string): string => {
    const value = raw[key];
    if (typeof value !== "string") throw bad(`"${key}" must be a string`);
    return value;
  };
  const { seed, stepRate, firstStep, initialHash, inputs } = raw;
  if (typeof seed !== "number" || !Number.isFinite(seed)) throw bad(`"seed" must be a number`);
  if (typeof stepRate !== "number" || !Number.isFinite(stepRate) || !(stepRate > 0))
    throw bad(`"stepRate" must be positive`);
  if (!isUint(firstStep)) throw bad(`"firstStep" must be a number of steps`);
  if (!isUint(initialHash)) throw bad(`"initialHash" must be a 32-bit number`);
  if (!Array.isArray(inputs)) throw bad(`"inputs" must be a list`);
  return {
    formatVersion: FORMAT_VERSION,
    contentHash: text("contentHash"),
    codeHash: text("codeHash"),
    layoutHash: text("layoutHash"),
    seed,
    stepRate,
    firstStep,
    initialHash,
    inputs: inputs.map((r: unknown, i): RecordedResource => {
      if (!isRecord(r) || typeof r["name"] !== "string" || !isUint(r["byteLength"])) {
        throw bad(`"inputs[${i}]" must have a name and a byteLength`);
      }
      return { name: r["name"], byteLength: r["byteLength"] };
    }),
  };
}

function headerOf(recording: Recording): Header {
  const { steps: _steps, state: _state, ...header } = recording;
  return header;
}

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

function fromHex(text: unknown, what: string, byteLength?: number): Uint8Array {
  const length = byteLength ?? (typeof text === "string" ? text.length / 2 : NaN);
  if (
    !Number.isInteger(length) ||
    typeof text !== "string" ||
    text.length !== length * 2 ||
    /[^0-9a-f]/.test(text)
  ) {
    throw bad(`${what} must be ${byteLength ?? "whole"} bytes in hex`);
  }
  return Uint8Array.from({ length }, (_, i) => Number.parseInt(text.slice(i * 2, i * 2 + 2), 16));
}

/** A recording without a state begins with the scene, which is there at step 0. */
function checkStart({ firstStep }: Header, state: RecordedState | null): void {
  if (!state && firstStep !== 0) throw bad(`it starts at step ${firstStep} without a state`);
}

/** Readable form. A step without `input` had the same input as the step before. */
export function recordingToJson(recording: Recording): string {
  const byteLength = checkSteps(recording, recording.steps.length);
  let previous: Uint8Array | null = null;
  const steps = recording.steps.map(({ input, hash, beforeInput }, i) => {
    checkInput(input, byteLength, i);
    const repeated = input === previous;
    previous = input;
    const step = repeated ? { hash } : { hash, input: toHex(input) };
    if (!beforeInput) return step;
    checkInput(beforeInput, byteLength, i);
    return { ...step, beforeInput: beforeInput === input ? true : toHex(beforeInput) };
  });
  const state = recording.state && {
    byteLength: recording.state.byteLength,
    packed: toHex(recording.state.packed),
  };
  return `${JSON.stringify({ ...headerOf(recording), state, steps })}\n`;
}

export function recordingFromJson(text: string): Recording {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw bad(`not valid JSON: ${String(error)}`);
  }
  return recordingFromParsedJson(raw);
}

function checkSteps(header: Header, count: number): number {
  if (!isUint(header.firstStep) || !isUint(header.firstStep + count))
    throw bad("step count exceeds the 32-bit timeline");
  for (const [i, input] of header.inputs.entries()) {
    if (!isUint(input.byteLength)) throw bad(`"inputs[${i}]" must have a 32-bit byteLength`);
  }
  const size = inputByteLength(header.inputs);
  if (!Number.isSafeInteger(size)) throw bad("input byte length is not representable");
  return size;
}

function checkInput(input: Uint8Array, byteLength: number, index: number): void {
  if (input.length !== byteLength)
    throw bad(`step ${index}: expected ${byteLength} input bytes, got ${input.length}`);
}

/** Validate a recording when a host has already parsed the JSON to identify its format. */
export function recordingFromParsedJson(raw: unknown): Recording {
  const header = readHeader(raw);
  const { steps: list, state: rawState } = raw as Record<string, unknown>;
  if (!Array.isArray(list)) throw bad(`"steps" must be a list`);
  const byteLength = checkSteps(header, list.length);
  let state: RecordedState | null = null;
  if (rawState !== null) {
    if (!isRecord(rawState) || !isUint(rawState["byteLength"])) {
      throw bad(`"state" must have a byteLength, or be null`);
    }
    const packed = fromHex(rawState["packed"], `"state.packed"`);
    state = { byteLength: rawState["byteLength"], packed };
  }
  checkStart(header, state);
  let input: Uint8Array | null = null;
  const steps = list.map((step: unknown, i): RecordedStep => {
    if (!isRecord(step) || !isUint(step["hash"])) throw bad(`step ${i}: "hash" is missing`);
    if (step["input"] !== undefined) input = fromHex(step["input"], `step ${i}: input`, byteLength);
    if (!input) throw bad(`step ${i}: the first step needs an input`);
    const before = step["beforeInput"];
    if (before === undefined) return { input, hash: step["hash"] };
    const beforeInput =
      before === true ? input : fromHex(before, `step ${i}: beforeInput`, byteLength);
    return { input, hash: step["hash"], beforeInput };
  });
  return { ...header, state, steps };
}

const MAGIC = 0x50524745; // "EGRP", little-endian
const STEP_SAME = 0;
const STEP_FULL = 1;
const STEP_DELTA = 2;
const STEP_ENCODING_MASK = 3;
const BEFORE_SAME = 4;
const BEFORE_FULL = 8;

interface SparseDeltaRun {
  readonly offset: number;
  readonly length: number;
}

function computeSparseRuns(prev: Uint8Array, next: Uint8Array): SparseDeltaRun[] | null {
  if (prev.length > 0xffff) return null;
  const runs: SparseDeltaRun[] = [];
  let i = 0;
  while (i < next.length) {
    if (prev[i] === next[i]) {
      i++;
      continue;
    }
    const offset = i;
    i++;
    while (i < next.length) {
      if (prev[i] !== next[i]) {
        i++;
        continue;
      }
      // Coalesce runs separated by <= 4 equal bytes to beat per-run 4-byte header overhead.
      let gap = 1;
      while (gap <= 4 && i + gap < next.length && prev[i + gap] === next[i + gap]) gap++;
      if (gap <= 4 && i + gap < next.length) {
        i += gap;
        continue;
      }
      break;
    }
    runs.push({ offset, length: i - offset });
  }
  return runs;
}

/**
 * Compact form, little-endian: magic u32, header length u32, header as ASCII JSON, size of the state u32 (0 =
 * none), size of the packed state u32 and its bytes, step count u32, then per step the hash u32, a flag u8 (0 =
 * same input as before, 1 = full input follows, 2 = sparse byte runs follow) and any payload bytes.
 * Bit 2 also applies the sampled bytes before preparation. Bit 3 appends a distinct pre-step input.
 */
export function recordingToBytes(recording: Recording): Uint8Array {
  // ASCII only, because mini games have no TextEncoder.
  const header = JSON.stringify(headerOf(recording)).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  const byteLength = checkSteps(recording, recording.steps.length);
  const state = recording.state ?? { byteLength: 0, packed: new Uint8Array(0) };
  if (!isUint(header.length) || !isUint(state.byteLength) || !isUint(state.packed.length))
    throw bad("header and state lengths must fit in 32 bits");
  const encodedSteps: (
    | { readonly flag: typeof STEP_SAME; readonly hash: number; readonly input: Uint8Array }
    | { readonly flag: typeof STEP_FULL; readonly hash: number; readonly input: Uint8Array }
    | {
        readonly flag: typeof STEP_DELTA;
        readonly hash: number;
        readonly input: Uint8Array;
        readonly runs: readonly SparseDeltaRun[];
      }
  )[] = [];
  let payloadBytes = 0;
  let prev: Uint8Array | undefined;
  for (const step of recording.steps) {
    checkInput(step.input, byteLength, encodedSteps.length);
    if (step.beforeInput) {
      checkInput(step.beforeInput, byteLength, encodedSteps.length);
      if (step.beforeInput !== step.input) payloadBytes += byteLength;
    }
    const hash = step.hash >>> 0;
    if (step.input === prev || (prev !== undefined && bytesEqual(step.input, prev))) {
      encodedSteps.push({ flag: STEP_SAME, hash, input: step.input });
    } else if (prev !== undefined) {
      const runs = computeSparseRuns(prev, step.input);
      const deltaSize =
        runs !== null ? runs.reduce((sum, run) => sum + 4 + run.length, 2) : Infinity;
      if (runs !== null && deltaSize < byteLength) {
        encodedSteps.push({ flag: STEP_DELTA, hash, input: step.input, runs });
        payloadBytes += deltaSize;
      } else {
        encodedSteps.push({ flag: STEP_FULL, hash, input: step.input });
        payloadBytes += byteLength;
      }
    } else {
      encodedSteps.push({ flag: STEP_FULL, hash, input: step.input });
      payloadBytes += byteLength;
    }
    prev = step.input;
  }

  const out = new Uint8Array(
    20 + header.length + state.packed.length + recording.steps.length * 5 + payloadBytes,
  );
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, header.length, true);
  for (let i = 0; i < header.length; i++) out[8 + i] = header.charCodeAt(i);
  let at = 8 + header.length;
  view.setUint32(at, state.byteLength, true);
  view.setUint32(at + 4, state.packed.length, true);
  out.set(state.packed, at + 8);
  at += 8 + state.packed.length;
  view.setUint32(at, recording.steps.length, true);
  at += 4;
  for (const [i, encoded] of encodedSteps.entries()) {
    const { beforeInput } = recording.steps[i]!;
    view.setUint32(at, encoded.hash, true);
    let tag: number = encoded.flag;
    if (beforeInput) tag |= beforeInput === encoded.input ? BEFORE_SAME : BEFORE_FULL;
    out[at + 4] = tag;
    at += 5;
    if (encoded.flag === STEP_FULL) {
      out.set(encoded.input, at);
      at += byteLength;
    } else if (encoded.flag === STEP_DELTA) {
      view.setUint16(at, encoded.runs.length, true);
      at += 2;
      for (const run of encoded.runs) {
        view.setUint16(at, run.offset, true);
        view.setUint16(at + 2, run.length, true);
        out.set(encoded.input.subarray(run.offset, run.offset + run.length), at + 4);
        at += 4 + run.length;
      }
    }
    if (beforeInput && beforeInput !== encoded.input) {
      out.set(beforeInput, at);
      at += byteLength;
    }
  }
  return out;
}

function startsWithJsonObject(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
    return b === 0x7b;
  }
  return false;
}

export function recordingFromBytes(bytes: Uint8Array): Recording {
  if (bytes.byteLength >= 4) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) === MAGIC) {
      return binaryRecordingFromBytes(bytes, view);
    }
  }
  if (startsWithJsonObject(bytes)) {
    let text: string;
    try {
      text = decodeUtf8(bytes);
    } catch (error) {
      throw bad(error instanceof Error ? error.message : String(error));
    }
    return recordingFromJson(text);
  }
  throw bad("this is not a recording");
}

function binaryRecordingFromBytes(bytes: Uint8Array, view: DataView): Recording {
  let at = 4;
  const take = (length: number): number => {
    const start = at;
    if (start + length > bytes.length) throw bad(`the file is cut off at byte ${bytes.length}`);
    at += length;
    return start;
  };
  const headerLength = view.getUint32(take(4), true);
  const headerStart = take(headerLength);
  let raw: unknown;
  try {
    raw = JSON.parse(decodeUtf8(bytes.subarray(headerStart, headerStart + headerLength)));
  } catch (error) {
    throw bad(`the header is not valid JSON: ${String(error)}`);
  }
  const header = readHeader(raw);
  const stateBytes = view.getUint32(take(4), true);
  const packedBytes = view.getUint32(take(4), true);
  const packedStart = take(packedBytes);
  if (stateBytes === 0 && packedBytes !== 0) throw bad("unexpected bytes for absent state");
  const packed = bytes.slice(packedStart, packedStart + packedBytes);
  const state = stateBytes === 0 ? null : { byteLength: stateBytes, packed };
  checkStart(header, state);
  const count = view.getUint32(take(4), true);
  const byteLength = checkSteps(header, count);
  if (count * 5 > bytes.length - at) throw bad("step data is cut off for the declared step count");
  const first = at;
  // Verify the complete stream before expanding sparse changes into independent input arrays.
  function readSteps(steps?: RecordedStep[]): void {
    let input: Uint8Array | undefined;
    for (let i = 0; i < count; i++) {
      const hash = view.getUint32(take(4), true);
      const tag = view.getUint8(take(1));
      const flag = tag & STEP_ENCODING_MASK;
      const before = tag & ~STEP_ENCODING_MASK;
      if (before !== 0 && before !== BEFORE_SAME && before !== BEFORE_FULL)
        throw bad(`step ${i}: unknown step encoding flag ${tag}`);
      if (i === 0 && flag !== STEP_FULL) throw bad("step 0: the first step needs an input");
      if (flag === STEP_FULL) {
        const start = take(byteLength);
        if (steps) input = bytes.slice(start, start + byteLength);
      } else if (flag === STEP_DELTA) {
        const runCount = view.getUint16(take(2), true);
        let next: Uint8Array | undefined;
        for (let r = 0; r < runCount; r++) {
          const offset = view.getUint16(take(2), true);
          const len = view.getUint16(take(2), true);
          if (offset + len > byteLength)
            throw bad(
              `step ${i}: delta run exceeds input byteLength (${offset + len} > ${byteLength})`,
            );
          const dataStart = take(len);
          if (!input || !len) continue;
          const run = bytes.subarray(dataStart, dataStart + len);
          if (!next && bytesEqual(run, input.subarray(offset, offset + len))) continue;
          next ??= new Uint8Array(input);
          next.set(run, offset);
        }
        input = next ?? input;
      } else if (flag !== STEP_SAME) {
        throw bad(`step ${i}: unknown step encoding flag ${flag}`);
      }
      const offset = before === BEFORE_FULL ? take(byteLength) : 0;
      if (!input) continue;
      if (before === 0) steps!.push({ input, hash });
      else {
        const beforeInput =
          before === BEFORE_SAME ? input : bytes.slice(offset, offset + byteLength);
        steps!.push({ input, hash, beforeInput });
      }
    }
    if (at !== bytes.length) throw bad(`${bytes.length - at} unexpected bytes after the last step`);
  }
  readSteps();
  at = first;
  const steps: RecordedStep[] = [];
  readSteps(steps);
  return { ...header, state, steps };
}
