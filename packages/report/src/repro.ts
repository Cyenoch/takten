import { decodeUtf8, utf8ByteLength } from "@takten/ecs";
import {
  base64ToBytes,
  FORMAT_VERSION,
  recordingFromBytes,
  recordingFromParsedJson,
  ReplayError,
  type Recording,
} from "@takten/replay";
import { Schema } from "effect";

import { isReport, reportFromBytes, type ProblemReport } from "./report";

export const TAKTEN_REPRO_VERSION = 2;
export const DEFAULT_MAX_REPRO_BYTES = 1024 * 1024;
export const MAX_REPRO_BYTES = 16 * 1024 * 1024;
const Uint = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff }));
const ReproInputDescriptorSchema = Schema.Struct({
  name: Schema.String,
  byteLength: Uint,
});

const ReproStepInputSchema = Schema.Struct({
  step: Uint,
  inputHex: Schema.optionalKey(Schema.String),
  hash: Uint,
});

const ReproFieldPatchSchema = Schema.Struct({
  entity: Schema.NonEmptyString,
  component: Schema.String,
  field: Schema.NonEmptyString,
  file: Schema.optionalKey(Schema.String),
  lifetime: Schema.optionalKey(Uint),
  value: Schema.Json,
});

const ReproStepOverrideSchema = Schema.Struct({ ...ReproFieldPatchSchema.fields, step: Uint });

const ReproInitialEntityOpSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("create"),
    file: Schema.String,
    entity: Schema.NonEmptyString,
    parent: Schema.optionalKey(Schema.NullOr(Schema.String)),
    preset: Schema.optionalKey(Schema.String),
    components: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)),
  }),
  Schema.Struct({
    kind: Schema.Literal("delete"),
    file: Schema.String,
    entity: Schema.NonEmptyString,
  }),
]);

const ReproRunEnvSchema = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("sandbox"),
    rpcBackend: Schema.Literals(["schema-mock", "inproc-fullstack"]),
  }),
  Schema.Struct({
    mode: Schema.Literal("live-dev"),
    sync: Schema.Literal("live-attached"),
  }),
  Schema.Struct({
    mode: Schema.Literal("live-dev"),
    sync: Schema.Literal("diverged-dry-run"),
    divergedAtStep: Schema.Int,
  }),
]);

const ReproFaultSchema = Schema.Struct({
  step: Uint,
  restoredStep: Uint,
  message: Schema.String,
  stack: Schema.optionalKey(Schema.String),
});

const ReproLogEntrySchema = Schema.Struct({
  level: Schema.String,
  step: Schema.optionalKey(Schema.Int),
  category: Schema.String,
  message: Schema.String,
});

const ReproNetworkCallSchema = Schema.Struct({
  seq: Schema.Int,
  stepIndex: Schema.Int,
  timelineEpoch: Schema.Int,
  channel: Schema.Literals(["Unary", "Stream", "HttpApi", "RoomPacket"]),
  tag: Schema.String,
  method: Schema.optionalKey(Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"])),
  ok: Schema.Boolean,
  dryRun: Schema.Boolean,
  durationMs: Schema.Number,
  payload: Schema.optionalKey(Schema.Json),
  response: Schema.optionalKey(Schema.Json),
  errorTag: Schema.optionalKey(Schema.String),
  errorMessage: Schema.optionalKey(Schema.String),
});

const Legacy = Schema.Struct({
  formatVersion: Schema.Literal(1),
  kind: Schema.Literal("takten-repro"),
  seed: Schema.Int,
  stepRate: Schema.Finite.check(Schema.isGreaterThan(0)),
  contentHash: Schema.String,
  codeHash: Schema.String,
  layoutHash: Schema.String,
  sceneFile: Schema.String,
  firstStep: Uint,
  currentStep: Uint,
  endStep: Uint,
  masterInputs: Schema.Struct({
    inputs: Schema.Array(ReproInputDescriptorSchema),
    initialHash: Uint,
    stepCount: Schema.optionalKey(Schema.Int),
    dataBase64: Schema.optionalKey(Schema.String),
    steps: Schema.optionalKey(Schema.Array(ReproStepInputSchema)),
    truncated: Schema.Boolean,
  }),
  initialScenePatch: Schema.Struct({
    fieldEdits: Schema.Array(ReproFieldPatchSchema),
    entityOps: Schema.Array(ReproInitialEntityOpSchema),
  }),
  stepOverrides: Schema.Array(ReproStepOverrideSchema),
  environment: Schema.Struct({
    runEnv: ReproRunEnvSchema,
    multiplayerMode: Schema.Literals(["solo", "2p-rollback", "remote-room-replay"]),
    platformTarget: Schema.String,
    engineVersion: Schema.String,
  }),
  diagnostics: Schema.Struct({
    fault: Schema.NullOr(ReproFaultSchema),
    recentLogs: Schema.Array(ReproLogEntrySchema),
    recentNetworkCalls: Schema.Array(ReproNetworkCallSchema),
    truncated: Schema.Boolean,
  }),
});

const intent = Schema.Literals(["project", "direct"]);
const Launch = Schema.Union([
  Schema.Struct({ intent, kind: Schema.Literal("layout"), file: Schema.NonEmptyString }),
  Schema.Struct({
    intent,
    kind: Schema.Literal("definition"),
    id: Schema.NonEmptyString,
    layout: Schema.optionalKey(Schema.String),
    embedded: Schema.optionalKey(Schema.Literal(true)),
    params: Schema.optionalKey(Schema.Json),
    paramsJson: Schema.optionalKey(Schema.String),
    inputJson: Schema.optionalKey(Schema.String),
  }),
]);

const StorageChange = Schema.Struct({
  step: Uint,
  key: Schema.String,
  from: Schema.NullOr(Schema.String),
  to: Schema.NullOr(Schema.String),
});
const Observation = Schema.Struct({
  step: Uint,
  method: Schema.Literals(["GET", "POST", "PUT", "DELETE"]),
  path: Schema.String,
  statusCode: Uint,
  data: Schema.String,
});
const Checkpoint = Schema.Struct({
  through: Uint,
  saveClock: Schema.optionalKey(Schema.Finite),
  storage: Schema.Record(Schema.String, Schema.String),
  entities: Schema.Array(Schema.Struct({ entity: Uint, key: Schema.String })),
});
const Gap = Schema.Struct({ step: Uint, reason: Schema.NonEmptyString });
const Portable = Schema.Struct({
  ...Legacy.fields,
  formatVersion: Schema.Literal(TAKTEN_REPRO_VERSION),
  selection: Schema.Literals(["original", "attempt"]),
  launch: Launch,
  revision: Schema.optionalKey(Schema.String),
  originalFirstStep: Uint,
  originalEndStep: Uint,
  truncation: Schema.Array(Schema.Literals(["prefix", "suffix"])),
  masterInputs: Schema.Struct({
    ...Legacy.fields.masterInputs.fields,
    stepCount: Uint,
    dataBase64: Schema.String,
  }),
  checkpoint: Schema.optionalKey(Checkpoint),
  sandbox: Schema.Struct({
    changes: Schema.Array(StorageChange),
    observations: Schema.Array(Observation),
  }),
  evidence: Schema.Struct({
    phase: Schema.Literals(["step", "boundary"]),
    hashes: Schema.optionalKey(Schema.Array(Uint)),
    gaps: Schema.Array(Gap),
    failingInput: Schema.optionalKey(Schema.String),
    transitions: Schema.optionalKey(
      Schema.Array(Schema.Struct({ step: Uint, file: Schema.String })),
    ),
  }),
});
export const TaktenReproSchema = Schema.Union([Legacy, Portable]);
export type TaktenRepro = typeof TaktenReproSchema.Type;
export type ReproV2 = typeof Portable.Type;
export type ReproGap = typeof Gap.Type;
export type ReproObservation = typeof Observation.Type;
export type ReproStorageChange = typeof StorageChange.Type;
export type ReplaySource =
  | { readonly kind: "recording"; readonly recording: Recording }
  | { readonly kind: "report"; readonly recording: Recording; readonly report: ProblemReport }
  | { readonly kind: "repro"; readonly recording: Recording; readonly bundle: TaktenRepro };

export type ReplayVerdict =
  | "verified"
  | "invalid"
  | "incompatible"
  | "incomplete"
  | "initial-mismatch"
  | "diverged"
  | "reproduced-fault";
export interface ReplayResult {
  readonly verdict: ReplayVerdict;
  readonly diverged: boolean;
  readonly summary: string;
  readonly checked: { readonly from: number; readonly through: number } | null;
  readonly firstStep?: number;
  readonly currentStep?: number;
  readonly endStep?: number;
  readonly originalEndStep?: number;
  readonly step?: number;
  readonly field?: string;
  readonly expectedHash?: number;
  readonly actualHash?: number;
  readonly finalHash?: number;
  readonly gaps?: readonly ReproGap[];
}

const bad = (message: string) => new ReplayError("BAD_FORMAT", `[repro] ${message}`);

export function hasReproEdits(bundle: TaktenRepro): boolean {
  return (
    bundle.initialScenePatch.fieldEdits.length > 0 ||
    bundle.initialScenePatch.entityOps.length > 0 ||
    bundle.stepOverrides.length > 0
  );
}

function checkOrder(
  entries: readonly { readonly step: number }[],
  field: string,
  from: number,
  end: number,
): void {
  let previous = from;
  for (const [i, { step }] of entries.entries()) {
    if (step < previous || step > end)
      throw bad(`${field}[${i}] at ${step} is out of order or outside ${from}..${end}`);
    previous = step;
  }
}

function validateEnvelope(bundle: TaktenRepro): void {
  const { firstStep, currentStep, endStep, masterInputs, stepOverrides, initialScenePatch } =
    bundle;
  if (firstStep > currentStep || currentStep > endStep)
    throw bad(`cursor ${currentStep} outside retained range ${firstStep}..${endStep}`);
  const count = masterInputs.stepCount ?? masterInputs.steps?.length;
  const legacyTrim = bundle.formatVersion === 1 && masterInputs.truncated;
  if (
    count !== undefined &&
    (count < 0 ||
      count > 1_000_000 ||
      (legacyTrim ? firstStep + count > endStep : firstStep + count !== endStep))
  ) {
    throw bad("masterInputs.stepCount disagrees with retained interval");
  }
  if ((masterInputs.steps === undefined) === (masterInputs.dataBase64 === undefined))
    throw bad("masterInputs requires exactly one input encoding");
  let operations =
    stepOverrides.length + initialScenePatch.entityOps.length + initialScenePatch.fieldEdits.length;
  if (bundle.formatVersion === 2)
    operations +=
      bundle.sandbox.changes.length +
      bundle.sandbox.observations.length +
      (bundle.checkpoint?.entities.length ?? 0) +
      bundle.evidence.gaps.length +
      (bundle.evidence.transitions?.length ?? 0);
  if (operations > 16384) throw bad("more than 16384 operations");
  const fault = bundle.diagnostics.fault;
  if (
    fault &&
    (fault.restoredStep + 1 !== fault.step ||
      fault.restoredStep < firstStep ||
      fault.restoredStep > endStep)
  )
    throw bad("fault step must follow its last restored boundary");
  if (bundle.formatVersion === 1) {
    for (const [index, write] of stepOverrides.entries())
      if (write.step > endStep) throw bad(`stepOverrides[${index}] outside original interval`);
    return;
  }
  const { checkpoint, evidence, sandbox, originalFirstStep, originalEndStep, truncation } = bundle;
  if (
    originalFirstStep > firstStep ||
    endStep > originalEndStep ||
    truncation.includes("prefix") !== firstStep > originalFirstStep ||
    truncation.includes("suffix") !== endStep < originalEndStep ||
    masterInputs.truncated !== truncation.length > 0
  )
    throw bad("inconsistent truncation and original interval");
  if (firstStep > 0 && (initialScenePatch.entityOps.length || initialScenePatch.fieldEdits.length))
    throw bad("retained checkpoint already includes initial edits");
  if (firstStep === 0 ? checkpoint !== undefined : checkpoint?.through !== firstStep)
    throw bad("retained start requires a matching checkpoint");
  if (bundle.selection === "original" && (hasReproEdits(bundle) || evidence.phase !== "step"))
    throw bad("original selection contains attempt edits");
  if (bundle.selection === "attempt" && evidence.phase !== "boundary")
    throw bad("attempt requires effective boundary evidence");
  if (evidence.phase === "step" && evidence.hashes !== undefined)
    throw bad("step evidence is already in masterInputs");
  if ((evidence.hashes?.length ?? 0) > endStep - firstStep + 1)
    throw bad("too many boundary hashes");
  if (evidence.failingInput !== undefined && !fault) throw bad("failingInput without fault");
  const from = checkpoint ? firstStep + 1 : firstStep;
  checkOrder(stepOverrides, "stepOverrides", from, endStep);
  checkOrder(sandbox.changes, "sandbox.changes", from, endStep);
  checkOrder(sandbox.observations, "sandbox.observations", firstStep, endStep);
  checkOrder(evidence.transitions ?? [], "evidence.transitions", firstStep, endStep);
  checkOrder(evidence.gaps, "evidence.gaps", firstStep, endStep + 1);
  for (const observation of sandbox.observations) {
    if (
      !observation.path.startsWith("/") ||
      /[?#]/.test(observation.path) ||
      observation.statusCode < 100 ||
      observation.statusCode > 599
    )
      throw bad(`invalid service observation at ${observation.step}`);
  }
}

/** Decode only the embedded raw recording. The outer envelope owns launch, edits and proof. */
export function decodeTaktenReproRecording(bundle: TaktenRepro): Recording {
  validateEnvelope(bundle);
  const { masterInputs, contentHash, codeHash, layoutHash, seed, stepRate, firstStep } = bundle;
  const { initialHash, inputs, dataBase64 } = masterInputs;
  const recording =
    dataBase64 !== undefined
      ? recordingFromBytes(base64ToBytes(dataBase64))
      : recordingFromParsedJson({
          formatVersion: FORMAT_VERSION,
          contentHash,
          codeHash,
          layoutHash,
          seed,
          stepRate,
          firstStep,
          initialHash,
          inputs,
          state: null,
          steps: masterInputs.steps?.map(({ step, hash, inputHex }, i) => {
            if (step !== firstStep + i)
              throw bad(`masterInputs.steps[${i}] has step ${step}, expected ${firstStep + i}`);
            return { hash, input: inputHex };
          }),
        });
  for (const key of [
    "contentHash",
    "codeHash",
    "layoutHash",
    "seed",
    "stepRate",
    "firstStep",
  ] as const) {
    if (recording[key] !== bundle[key]) throw bad(`${key} disagrees with masterInputs`);
  }
  if (
    recording.initialHash !== initialHash ||
    inputs.length !== recording.inputs.length ||
    inputs.some(
      ({ name, byteLength }, i) =>
        name !== recording.inputs[i]?.name || byteLength !== recording.inputs[i]?.byteLength,
    )
  )
    throw bad("masterInputs initialHash or input layout disagrees with recording");
  const end = firstStep + recording.steps.length;
  if (
    (masterInputs.stepCount !== undefined && recording.steps.length !== masterInputs.stepCount) ||
    bundle.currentStep > end ||
    end > bundle.endStep ||
    (!masterInputs.truncated && end !== bundle.endStep)
  )
    throw bad("recorded step count disagrees with retained interval or cursor");
  if (
    recording.state &&
    (recording.state.byteLength > 128 * 1024 * 1024 ||
      recording.state.byteLength % 4 ||
      recording.state.packed.length % 4 ||
      !recording.state.packed.length)
  )
    throw bad("invalid or excessive checkpoint size");
  if (bundle.formatVersion === 2) {
    if (
      bundle.checkpoint &&
      bundle.evidence.hashes?.[0] !== undefined &&
      initialHash !== bundle.evidence.hashes[0]
    )
      throw bad("checkpoint hash disagrees with boundary evidence");
    if (firstStep === 0 && recording.state) throw bad("step zero requires a fresh launch");
    const failed = bundle.evidence.failingInput;
    if (failed !== undefined && bundle.diagnostics.fault) {
      const bytes = base64ToBytes(failed);
      if (bytes.byteLength !== inputs.reduce((sum, r) => sum + r.byteLength, 0))
        throw bad("failingInput has the wrong byte length");
      const retained = recording.steps[bundle.diagnostics.fault.restoredStep - firstStep];
      if (retained && bytes.some((value, i) => value !== retained.input[i]))
        throw bad("failingInput disagrees with the retained input at the fault");
    }
  }
  return recording;
}

function decodeBundle(raw: unknown): Extract<ReplaySource, { kind: "repro" }> {
  checkBundleStructure(raw);
  if (!Schema.is(Schema.Struct({ formatVersion: Schema.Literals([1, 2]) }))(raw)) {
    const version = Schema.is(Schema.Struct({ formatVersion: Schema.Int }))(raw)
      ? raw.formatVersion
      : "missing";
    throw bad(`unsupported .takten-repro formatVersion ${version} (expected 1 or 2)`);
  }
  const bundle = Schema.decodeUnknownSync(TaktenReproSchema)(raw);
  const recording = decodeTaktenReproRecording(bundle);
  return { kind: "repro", recording, bundle };
}

function checkBundleSize(input: Uint8Array | string): void {
  if (
    input.length > MAX_REPRO_BYTES ||
    (typeof input === "string" && utf8ByteLength(input) > MAX_REPRO_BYTES)
  )
    throw bad("JSON exceeds 16 MiB");
}

function checkBundleStructure(raw: unknown): void {
  let nodes = 0;
  function check(value: unknown, depth: number): void {
    if (++nodes > 1_500_000 || depth > 32) throw bad("JSON structure exceeds decoding limit");
    if (value !== null && typeof value === "object") {
      for (const key of Object.keys(value)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype")
          throw bad("unsafe JSON key");
        check((value as Record<string, unknown>)[key], depth + 1);
      }
    }
  }
  check(raw, 0);
}

export function parseTaktenRepro(text: string): TaktenRepro {
  checkBundleSize(text);
  return decodeBundle(JSON.parse(text)).bundle;
}

export function serializeTaktenRepro(bundle: TaktenRepro): string {
  return JSON.stringify(Schema.encodeSync(TaktenReproSchema)(bundle));
}

export function readReplaySource(bytes: Uint8Array): ReplaySource {
  if (isReport(bytes)) {
    const report = reportFromBytes(bytes);
    return { kind: "report", report, recording: report.recording };
  }
  const first = bytes.find((byte) => byte !== 32 && byte !== 9 && byte !== 10 && byte !== 13);
  if (first === 123) {
    const raw: unknown = JSON.parse(decodeUtf8(bytes));
    if (Schema.is(Schema.Struct({ kind: Schema.Literal("takten-repro") }))(raw)) {
      checkBundleSize(bytes);
      return decodeBundle(raw);
    }
    return { kind: "recording", recording: recordingFromParsedJson(raw) };
  }
  return { kind: "recording", recording: recordingFromBytes(bytes) };
}

/** The earliest unchecked boundary is explicit even if the artifact did not label its own omissions. */
export function reproGaps(bundle: TaktenRepro, recording: Recording): ReproGap[] {
  const { firstStep } = recording;
  const end = firstStep + recording.steps.length;
  const gaps: ReproGap[] = [];
  if (bundle.formatVersion === 1) {
    if (hasReproEdits(bundle)) {
      const { fieldEdits, entityOps } = bundle.initialScenePatch;
      const start =
        fieldEdits.length || entityOps.length
          ? firstStep
          : Math.max(firstStep, Math.min(...bundle.stepOverrides.map((w) => w.step)));
      gaps.push({ step: start, reason: "version 1 lacks effective hashes for edits" });
    }
    if (firstStep > 0)
      gaps.push({ step: firstStep, reason: "version 1 checkpoint lacks sandbox state" });
    if (bundle.endStep > end)
      gaps.push({ step: end + 1, reason: "version 1 omitted the requested suffix" });
    const call = bundle.diagnostics.recentNetworkCalls[0];
    if (call || bundle.environment.runEnv.mode === "live-dev")
      gaps.push({
        step: Math.max(firstStep, call?.stepIndex ?? firstStep),
        reason: "version 1 lacks portable service observations",
      });
  } else {
    gaps.push(...bundle.evidence.gaps);
    const count = bundle.evidence.hashes?.length ?? 0;
    if (bundle.evidence.phase === "boundary" && count <= recording.steps.length)
      gaps.push({ step: firstStep + count, reason: "missing effective boundary hash" });
    if (bundle.originalEndStep > end)
      gaps.push({ step: end + 1, reason: "export omitted the original suffix" });
  }
  const fault = bundle.diagnostics.fault;
  if (fault && (bundle.formatVersion === 1 || bundle.evidence.failingInput === undefined))
    gaps.push({ step: fault.step, reason: "missing failing input" });
  return gaps.sort((a, b) => a.step - b.step);
}

/** Boundary K is reached after consuming exactly K - firstStep inputs. */
export function reproExpectedHash(
  bundle: TaktenRepro,
  recording: Recording,
  step: number,
): number | undefined {
  const index = step - recording.firstStep;
  if (index < 0 || index > recording.steps.length) return;
  if (bundle.formatVersion === 2 && bundle.evidence.phase === "boundary")
    return bundle.evidence.hashes?.[index];
  if (bundle.formatVersion === 1 && hasReproEdits(bundle)) {
    const { fieldEdits, entityOps } = bundle.initialScenePatch;
    if (
      fieldEdits.length ||
      entityOps.length ||
      bundle.stepOverrides.some((write) => write.step <= step)
    )
      return;
  }
  return index === 0 ? recording.initialHash : recording.steps[index - 1]?.hash;
}

export function compareReproBoundary(
  bundle: TaktenRepro,
  recording: Recording,
  step: number,
  actualHash: number,
): ReplayResult | undefined {
  const expectedHash = reproExpectedHash(bundle, recording, step);
  const { firstStep } = recording;
  const range = {
    firstStep,
    currentStep: bundle.currentStep,
    endStep: firstStep + recording.steps.length,
    originalEndStep: bundle.formatVersion === 2 ? bundle.originalEndStep : bundle.endStep,
    actualHash,
    diverged: true,
  };
  if (expectedHash === undefined)
    return {
      ...range,
      step,
      verdict: "incomplete",
      summary: `missing evidence at boundary ${step}`,
      checked: step === firstStep ? null : { from: firstStep, through: step - 1 },
    };
  if (actualHash === expectedHash) return;
  const initial = step === firstStep;
  const at =
    initial || (bundle.formatVersion === 2 && bundle.evidence.phase === "boundary")
      ? step
      : step - 1;
  return {
    ...range,
    step: at,
    expectedHash,
    verdict: initial ? "initial-mismatch" : "diverged",
    checked: { from: firstStep, through: step },
    summary: `diverged ${initial ? "at initial boundary" : "at step"} ${at}: expected ${expectedHash}, got ${actualHash}`,
  };
}
