import {
  DEVICE_TRACE_LIMITS as limits,
  missingDeviceFrames,
  type DeviceTrace,
} from "@takten/debug";
import { utf8ByteLength } from "@takten/ecs";
import { parseTaktenRepro, type TaktenRepro } from "@takten/report";
import { Schema } from "effect";

export const DEVICE_ROUTE = "/_engine/device-frames";
export const DEVICE_PROTOCOL = "takten.frames.v1";
const id = Schema.Natural.check(Schema.isLessThanOrEqualTo(0xffffffff));
const label = Schema.NonEmptyString.check(Schema.isMaxLength(512));
const ms = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Finite.check(Schema.isGreaterThan(0));
const detail = Schema.Struct({
  passId: label,
  drawIndex: id,
  reason: label,
  detail: Schema.String,
  entity: Schema.optionalKey(id),
  world: Schema.optionalKey(Schema.Literals(["game", "presentation"])),
  material: Schema.optionalKey(label),
  texture: Schema.optionalKey(id),
  asset: Schema.optionalKey(label),
  sourceSlots: Schema.optionalKey(id),
  ineligible: Schema.optionalKey(label),
  view: Schema.optionalKey(
    Schema.Struct({
      world: Schema.Literals(["game", "presentation"]),
      entity: id,
      seat: Schema.optionalKey(id),
      destination: Schema.optionalKey(id),
    }),
  ),
});
const matrix = Schema.Struct({
  a: Schema.Finite,
  b: Schema.Finite,
  c: Schema.Finite,
  d: Schema.Finite,
  tx: Schema.Finite,
  ty: Schema.Finite,
});
const frame = Schema.Struct({
  sprites: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        entity: id,
        world: Schema.Literals(["game", "presentation"]),
        texture: label,
        matrix,
        anchor: Schema.Tuple([Schema.Finite, Schema.Finite]),
        trim: Schema.optionalKey(Schema.Tuple([ms, ms, positive, positive])),
        camera: Schema.optionalKey(matrix),
        view: Schema.optionalKey(id),
      }),
    ).check(Schema.isMaxLength(limits.details)),
  ),
  frame: id,
  generation: id,
  epoch: id,
  step: id,
  steps: id,
  phase: label,
  timestampMs: ms,
  intervalMs: ms,
  cpuMs: ms,
  simulationMs: ms,
  systems: Schema.Array(ms).check(Schema.isMaxLength(2048)),
  gpuMs: Schema.optionalKey(ms),
  gpuUnavailable: Schema.optionalKey(
    Schema.Literals([
      "unsupported",
      "not_requested",
      "busy_skipped",
      "incomplete",
      "unavailable",
      "invalid",
      "disjoint",
      "loss",
      "expired",
      "interrupted",
      "disabled",
    ]),
  ),
  heapBytes: Schema.optionalKey(Schema.Natural),
  residentBytes: Schema.optionalKey(Schema.Natural),
  uploadBytes: Schema.Natural,
  textureBytes: Schema.Natural,
  targetBytes: Schema.Natural,
  draws: id,
  visible: id,
  programs: id,
  passes: id,
  presents: id,
  breakCount: id,
  correction: Schema.optionalKey(Schema.Struct({ steps: id, ms })),
  corrected: Schema.optionalKey(Schema.Literal(true)),
  passCosts: Schema.Array(
    Schema.Struct({ id: label, cpuMs: ms, draws: id, material: Schema.optionalKey(label) }),
  ).check(Schema.isMaxLength(limits.details)),
  splits: Schema.Array(detail).check(Schema.isMaxLength(limits.details)),
  uploads: Schema.Array(Schema.Struct({ id, owner: label, bytes: Schema.Natural })).check(
    Schema.isMaxLength(limits.details),
  ),
  missing: Schema.Array(label).check(Schema.isMaxLength(limits.details)),
});
const wire = Schema.Struct({
  version: Schema.Literal(1),
  run: label,
  host: label,
  backend: label,
  quality: label,
  width: positive,
  height: positive,
  dpr: positive,
  revision: Schema.optionalKey(label),
  spriteGenerations: Schema.optionalKey(
    Schema.Record(label, Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
  ),
  buildId: Schema.optionalKey(label),
  codeHash: label,
  contentHash: Schema.NonEmptyString,
  layoutHash: label,
  seed: Schema.Int,
  first: id,
  through: Schema.Int,
  elapsedMs: ms.check(Schema.isLessThanOrEqualTo(limits.durationMs)),
  entries: Schema.Array(
    Schema.Struct({ phase: label, name: label, isSystem: Schema.Boolean }),
  ).check(Schema.isMaxLength(2048)),
  frames: Schema.Array(frame).check(Schema.isMaxLength(limits.frames)),
  replay: Schema.optionalKey(Schema.NonEmptyString),
  replayUnavailable: Schema.optionalKey(label),
});

/** File, session relay and editor use the same decoder, including replay envelope verification. */
export function decodeDeviceTrace(text: string): DeviceTrace {
  if (utf8ByteLength(text) > limits.bytes)
    throw new RangeError("[trace] capture exceeds byte limit");
  const trace = Schema.decodeUnknownSync(Schema.fromJsonString(wire))(text, {
    onExcessProperty: "error",
  });
  if (trace.through < trace.first - 1 || trace.through - trace.first >= limits.frames)
    throw new Error("[trace] invalid capture interval");
  missingDeviceFrames(trace);
  for (const row of trace.frames) {
    if (
      row.systems.length !== trace.entries.length ||
      row.step < row.steps ||
      (row.gpuMs === undefined) === (row.gpuUnavailable === undefined)
    )
      throw new Error("[trace] invalid columns at frame " + row.frame);
  }
  if ((trace.replay === undefined) === (trace.replayUnavailable === undefined))
    throw new Error("[trace] expected replay or missing reason");
  if (trace.replay) {
    if (utf8ByteLength(trace.replay) > limits.replayBytes)
      throw new RangeError("[trace] replay exceeds byte limit");
    const bundle = parseTaktenRepro(trace.replay);
    for (const key of ["seed", "layoutHash", "codeHash", "contentHash"] as const) {
      if (bundle[key] !== trace[key]) throw new Error("[trace] mismatched replay " + key);
    }
    if (
      trace.revision !== undefined &&
      (bundle.formatVersion !== 2 || bundle.revision !== trace.revision)
    )
      throw new Error("[trace] mismatched replay revision");
    if (
      bundle.environment.platformTarget !== trace.host ||
      bundle.endStep - bundle.firstStep > limits.steps ||
      trace.frames.some(
        (row) => row.step - row.steps < bundle.firstStep || row.step > bundle.endStep,
      )
    )
      throw new Error("[trace] replay coverage mismatch");
  }
  return trace;
}

export function deviceReplayAt(
  trace: DeviceTrace,
  frameId: number,
  build?: Pick<TaktenRepro, "codeHash" | "contentHash" | "layoutHash">,
) {
  const row = trace.frames.find((item) => item.frame === frameId);
  if (!row || !trace.replay) throw new Error(trace.replayUnavailable ?? "[trace] frame expired");
  if (row.corrected)
    throw new Error("[trace] prediction was corrected. Original measurements only.");
  if (build)
    for (const key of ["codeHash", "contentHash", "layoutHash"] as const) {
      if (build[key] !== trace[key])
        throw new Error("[trace] different " + key + ". Original measurements only.");
    }
  const bundle = parseTaktenRepro(trace.replay);
  return JSON.stringify({ ...bundle, currentStep: row.step });
}
