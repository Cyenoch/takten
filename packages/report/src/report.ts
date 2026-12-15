import { recordingFromBytes, recordingToBytes, type Recording } from "@takten/replay";

/** Everything a developer needs to get to the problem. It leaves the machine only if the application sends it. */
export interface ProblemReport {
  readonly buildId: string;
  /** What the application says about the device, e.g. model, system and quality tier. */
  readonly device: Readonly<Record<string, string | number | boolean>>;
  readonly error: {
    readonly name: string;
    readonly message: string;
    readonly stack: string;
  } | null;
  /** The last log records as JSON lines, redacted by `@takten/log`. */
  readonly log: readonly string[];
  /** The last finished steps, and the state before them if they are not all. */
  readonly recording: Recording;
  /** The input of the step that did not finish. */
  readonly failingInput: Uint8Array | null;
}

/** For the player, who decides whether to send it: all that is readable, and what the rest is. */
export function describeReport(report: ProblemReport): string {
  const { buildId, device, error, log, recording } = report;
  return [
    `build ${buildId}`,
    ...Object.entries(device).map(([key, value]) => `${key}: ${String(value)}`),
    `${recording.steps.length} steps of input from step ${recording.firstStep}, seed ${recording.seed}`,
    ...(error ? [`${error.name}: ${error.message}`, error.stack] : []),
    ...log.map((line) => line.trimEnd()),
  ].join("\n");
}

const MAGIC = 0x50455245; // "EREP", little-endian
const FORMAT_VERSION = 2;

/** Little-endian: magic u32, then for the header (ASCII JSON) and each binary part its length u32 and bytes. */
export function reportToBytes(report: ProblemReport): Uint8Array {
  const { recording, failingInput, ...rest } = report;
  const header = JSON.stringify({
    formatVersion: FORMAT_VERSION,
    ...rest,
    hasFailingInput: failingInput !== null,
    // ASCII only, because mini games have no TextEncoder.
  }).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const parts = [
    Uint8Array.from(header, (c) => c.charCodeAt(0)),
    recordingToBytes(recording),
    failingInput ?? new Uint8Array(0),
  ];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + 4 + part.length, 4));
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true);
  let at = 4;
  for (const part of parts) {
    view.setUint32(at, part.length, true);
    out.set(part, at + 4);
    at += 4 + part.length;
  }
  return out;
}

const bad = (message: string, cause?: unknown) =>
  new Error(`[report] not a problem report: ${message}`, { cause });

export function isReport(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true) === MAGIC
  );
}

/** Reports come from players: everything is checked, except the state in the recording, which the replay checks. */
export function reportFromBytes(bytes: Uint8Array): ProblemReport {
  if (!isReport(bytes)) throw bad("it starts differently");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 4;
  const part = () => {
    const length = at + 4 <= bytes.length ? view.getUint32(at, true) : Infinity;
    if (at + 4 + length > bytes.length) throw bad(`it is cut off at byte ${bytes.length}`);
    at += 4 + length;
    return bytes.slice(at - length, at);
  };
  const header = readHeader(part());
  const recording = recordingFromBytes(part());
  const input = part();
  if (at !== bytes.length) throw bad("something follows the last part");
  const inputBytes = recording.inputs.reduce((sum, r) => sum + r.byteLength, 0);
  const { hasFailingInput, ...rest } = header;
  if (input.length !== (hasFailingInput ? inputBytes : 0)) {
    throw bad("the last input has the wrong size");
  }
  return { ...rest, recording, failingInput: hasFailingInput ? input : null };
}

type Header = Pick<ProblemReport, "buildId" | "device" | "error" | "log"> & {
  readonly hasFailingInput: boolean;
};

function readHeader(bytes: Uint8Array): Header {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw bad("the header is not JSON", cause);
  }
  if (!isObject(raw)) throw bad("the header is not an object");
  const { formatVersion, buildId, device, error, log, hasFailingInput } = raw;
  if (formatVersion !== FORMAT_VERSION) throw bad(`format ${String(formatVersion)} is unknown`);
  const isDevice = (value: unknown): value is Header["device"] =>
    isObject(value) &&
    Object.values(value).every((v) => ["string", "number", "boolean"].includes(typeof v));
  const isError = (value: unknown): value is Header["error"] =>
    value === null ||
    (isObject(value) && ["name", "message", "stack"].every((k) => typeof value[k] === "string"));
  if (
    typeof buildId !== "string" ||
    !isDevice(device) ||
    !isError(error) ||
    !Array.isArray(log) ||
    !log.every((line) => typeof line === "string") ||
    typeof hasFailingInput !== "boolean"
  ) {
    throw bad("a field of the header is missing or wrong");
  }
  return { buildId, device, error, log, hasFailingInput };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
