import {
  FORMAT_VERSION,
  ReplayError,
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
  if (typeof stepRate !== "number" || !(stepRate > 0)) throw bad(`"stepRate" must be positive`);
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
  if (typeof text !== "string" || text.length !== length * 2 || /[^0-9a-f]/.test(text)) {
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
  let previous: Uint8Array | null = null;
  const steps = recording.steps.map(({ input, hash }) => {
    const repeated = input === previous;
    previous = input;
    return repeated ? { hash } : { hash, input: toHex(input) };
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
  if (isRecord(raw) && isTaktenReproObject(raw)) {
    return recordingFromReproRecord(raw);
  }
  return recordingFromParsedJson(raw);
}

function recordingFromParsedJson(raw: unknown): Recording {
  const header = readHeader(raw);
  const { steps: list, state: rawState } = raw as Record<string, unknown>;
  if (!Array.isArray(list)) throw bad(`"steps" must be a list`);
  let state: RecordedState | null = null;
  if (rawState !== null) {
    if (!isRecord(rawState) || !isUint(rawState["byteLength"])) {
      throw bad(`"state" must have a byteLength, or be null`);
    }
    const packed = fromHex(rawState["packed"], `"state.packed"`);
    state = { byteLength: rawState["byteLength"], packed };
  }
  checkStart(header, state);
  const byteLength = inputByteLength(header.inputs);
  let input: Uint8Array | null = null;
  const steps = list.map((step: unknown, i): RecordedStep => {
    if (!isRecord(step) || !isUint(step["hash"])) throw bad(`step ${i}: "hash" is missing`);
    if (step["input"] !== undefined) input = fromHex(step["input"], `step ${i}: input`, byteLength);
    if (!input) throw bad(`step ${i}: the first step needs an input`);
    return { input, hash: step["hash"] };
  });
  return { ...header, state, steps };
}

const MAGIC = 0x50524745; // "EGRP", little-endian
const STEP_SAME = 0;
const STEP_FULL = 1;
const STEP_DELTA = 2;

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

function decodeUtf8(bytes: Uint8Array): string {
  const chunks: string[] = [];
  let i = 0;
  let ascii = "";
  while (i < bytes.length) {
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
    if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80) throw bad("invalid utf-8 byte sequence");
      cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) throw bad("overlong utf-8 byte sequence");
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        throw bad("invalid utf-8 byte sequence");
      }
      cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw bad("invalid utf-8 code point");
      }
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw bad("invalid utf-8 byte sequence");
      }
      cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) throw bad("invalid utf-8 code point");
    } else {
      throw bad("this is not a recording");
    }
    chunks.push(String.fromCodePoint(cp));
  }
  if (ascii.length > 0) chunks.push(ascii);
  return chunks.join("");
}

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

function isTaktenReproObject(raw: Record<string, unknown>): boolean {
  return raw["kind"] === "takten-repro";
}

function recordingFromReproRecord(raw: Record<string, unknown>): Recording {
  if (raw["formatVersion"] !== 1 || raw["kind"] !== "takten-repro") {
    throw bad(`repro format ${String(raw["formatVersion"])} is not supported`);
  }
  const mi = raw["masterInputs"];
  if (!isRecord(mi)) throw bad(`.takten-repro is missing "masterInputs"`);
  if (typeof mi["dataBase64"] === "string") {
    return recordingFromBytes(base64ToBytes(mi["dataBase64"]));
  }
  const synth: Record<string, unknown> = {
    formatVersion: FORMAT_VERSION,
    contentHash: raw["contentHash"],
    codeHash: raw["codeHash"],
    layoutHash: raw["layoutHash"],
    seed: raw["seed"],
    stepRate: raw["stepRate"],
    inputs: mi["inputs"],
    firstStep: raw["firstStep"],
    initialHash: mi["initialHash"],
    state: null,
    steps: Array.isArray(mi["steps"])
      ? mi["steps"].map((entry: unknown) => {
          if (!isRecord(entry)) return entry;
          return {
            hash: entry["hash"],
            ...(typeof entry["inputHex"] === "string" ? { input: entry["inputHex"] } : {}),
          };
        })
      : mi["steps"],
  };
  return recordingFromParsedJson(synth);
}

/**
 * Compact form, little-endian: magic u32, header length u32, header as ASCII JSON, size of the state u32 (0 =
 * none), size of the packed state u32 and its bytes, step count u32, then per step the hash u32, a flag u8 (0 =
 * same input as before, 1 = full input follows, 2 = sparse byte runs follow) and any payload bytes.
 */
export function recordingToBytes(recording: Recording): Uint8Array {
  // ASCII only, because mini games have no TextEncoder.
  const header = JSON.stringify(headerOf(recording)).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  const byteLength = inputByteLength(recording.inputs);
  const state = recording.state ?? { byteLength: 0, packed: new Uint8Array(0) };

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
    const hash = step.hash >>> 0;
    if (prev !== undefined && bytesEqual(step.input, prev)) {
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
  for (const encoded of encodedSteps) {
    view.setUint32(at, encoded.hash, true);
    out[at + 4] = encoded.flag;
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
    return recordingFromJson(decodeUtf8(bytes));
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
  let text = "";
  for (let i = 0; i < headerLength; i++)
    text += String.fromCharCode(view.getUint8(headerStart + i));
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw bad(`the header is not valid JSON: ${String(error)}`);
  }
  const header = readHeader(raw);
  const stateBytes = view.getUint32(take(4), true);
  const packedBytes = view.getUint32(take(4), true);
  const packedStart = take(packedBytes);
  const packed = bytes.slice(packedStart, packedStart + packedBytes);
  const state = stateBytes === 0 ? null : { byteLength: stateBytes, packed };
  checkStart(header, state);
  const byteLength = inputByteLength(header.inputs);
  const count = view.getUint32(take(4), true);
  const steps: RecordedStep[] = [];
  let input: Uint8Array | null = null;
  for (let i = 0; i < count; i++) {
    const hash = view.getUint32(take(4), true);
    const flag = view.getUint8(take(1));
    if (flag === STEP_FULL) {
      const start = take(byteLength);
      input = bytes.slice(start, start + byteLength);
    } else if (flag === STEP_DELTA) {
      if (!input) throw bad(`step ${i}: delta step requires a prior input`);
      const next: Uint8Array = new Uint8Array(input);
      const runCount = view.getUint16(take(2), true);
      for (let r = 0; r < runCount; r++) {
        const offset = view.getUint16(take(2), true);
        const len = view.getUint16(take(2), true);
        if (offset + len > byteLength) {
          throw bad(
            `step ${i}: delta run exceeds input byteLength (${offset + len} > ${byteLength})`,
          );
        }
        const dataStart = take(len);
        next.set(bytes.subarray(dataStart, dataStart + len), offset);
      }
      input = next;
    } else if (flag !== STEP_SAME) {
      throw bad(`step ${i}: unknown step encoding flag ${flag}`);
    }
    if (!input) throw bad(`step ${i}: the first step needs an input`);
    steps.push({ input, hash });
  }
  if (at !== bytes.length) throw bad(`${bytes.length - at} unexpected bytes after the last step`);
  return { ...header, state, steps };
}
