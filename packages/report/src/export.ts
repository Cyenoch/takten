import { utf8ByteLength } from "@takten/ecs";
import {
  bytesToBase64,
  recordingToBytes,
  type RecordedState,
  type Recording,
} from "@takten/replay";
import { isSensitiveKey, redactReproString } from "./redact";
import {
  DEFAULT_MAX_REPRO_BYTES,
  MAX_REPRO_BYTES,
  parseTaktenRepro,
  serializeTaktenRepro,
  type ReproV2,
  type ReproGap,
} from "./repro";

export interface ReproCheckpoint {
  readonly step: number;
  readonly initialHash: number;
  readonly state: RecordedState;
  readonly sandbox: NonNullable<ReproV2["checkpoint"]>;
}

type Details = Pick<
  ReproV2,
  | "launch"
  | "revision"
  | "selection"
  | "sceneFile"
  | "currentStep"
  | "environment"
  | "initialScenePatch"
  | "stepOverrides"
  | "evidence"
  | "diagnostics"
  | "sandbox"
>;

export interface ReproExportOptions {
  readonly maxBytes?: number;
  readonly checkpointAtOrBefore?: (step: number) => ReproCheckpoint | null;
  readonly retained?: NonNullable<ReproV2["checkpoint"]>;
  readonly originalFirstStep?: number;
  readonly originalEndStep?: number;
}

/** Required evidence must survive redaction byte for byte. Never certify a placeholder. */
function safe(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (typeof value === "string") {
    if (
      redactReproString(value) !== value ||
      value.includes("[redacted]") ||
      value.includes("<local-path>")
    )
      return false;
    if (/^\s*[[{]/.test(value)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        return true;
      }
      return safe(parsed, depth + 1);
    }
  }
  if (value === null || typeof value !== "object") return true;
  return Object.entries(value).every(
    ([key, child]) => !isSensitiveKey(key) && safe(key, depth + 1) && safe(child, depth + 1),
  );
}

function safeField(
  patch: ReproV2["stepOverrides"][number] | ReproV2["initialScenePatch"]["fieldEdits"][number],
): boolean {
  return !isSensitiveKey(patch.field) && !isSensitiveKey(patch.component) && safe(patch);
}

function sanitize(details: Details): Details {
  const { initialScenePatch, sandbox, diagnostics, evidence } = details;
  if (
    !safe(details.launch) ||
    !safe(details.sceneFile) ||
    !safe(details.revision) ||
    !safe(details.environment) ||
    !safe(details.evidence.transitions)
  )
    throw new Error("[repro] protected launch metadata cannot be exported");
  const gaps: ReproGap[] = evidence.gaps.map(({ step, reason }) => ({
    step,
    reason: redactReproString(reason),
  }));
  const keep = (valid: boolean, step: number, what: string) => {
    if (!valid) gaps.push({ step, reason: `protected ${what} omitted` });
    return valid;
  };
  const fieldEdits = initialScenePatch.fieldEdits.filter((op) =>
    keep(safeField(op), 0, "initial field"),
  );
  const entityOps = initialScenePatch.entityOps.filter((op) => keep(safe(op), 0, "initial entity"));
  const stepOverrides = details.stepOverrides.filter((op) =>
    keep(safeField(op), op.step, "override"),
  );
  const changes = sandbox.changes.filter((op) =>
    keep(!isSensitiveKey(op.key) && safe(op), op.step, "storage change"),
  );
  const observations = sandbox.observations.filter((op) =>
    keep(safe(op), op.step, "service observation"),
  );
  const fault = diagnostics.fault;
  return {
    ...details,
    initialScenePatch: { fieldEdits, entityOps },
    stepOverrides,
    sandbox: { changes, observations },
    evidence: { ...evidence, gaps: gaps.sort((a, b) => a.step - b.step) },
    diagnostics: {
      fault: fault
        ? {
            step: fault.step,
            restoredStep: fault.restoredStep,
            message: redactReproString(fault.message),
            ...(fault.stack && { stack: redactReproString(fault.stack) }),
          }
        : null,
      truncated:
        diagnostics.truncated ||
        diagnostics.recentLogs.length > 200 ||
        diagnostics.recentNetworkCalls.length > 200,
      recentLogs: diagnostics.recentLogs.slice(-200).map((log) => ({
        ...log,
        level: redactReproString(log.level),
        category: redactReproString(log.category),
        message: redactReproString(log.message),
      })),
      recentNetworkCalls: diagnostics.recentNetworkCalls.slice(-200).map((call) => ({
        seq: call.seq,
        stepIndex: call.stepIndex,
        timelineEpoch: call.timelineEpoch,
        channel: call.channel,
        tag: redactReproString(call.tag),
        ok: call.ok,
        dryRun: call.dryRun,
        durationMs: Number.isFinite(call.durationMs) ? call.durationMs : 0,
        ...(call.method && { method: call.method }),
        ...(call.errorTag && { errorTag: redactReproString(call.errorTag) }),
        ...(call.errorMessage && { errorMessage: redactReproString(call.errorMessage) }),
      })),
    },
  };
}

/** A retained snapshot may contain short strings. Inspect printable runs across packed words. */
function safeState(bytes: Uint8Array): boolean {
  let run = "";
  for (const byte of bytes) {
    if (byte >= 32 && byte <= 126) run += String.fromCharCode(byte);
    else if (run) {
      if (!safe(run)) return false;
      run = "";
    }
  }
  return safe(run);
}

/** First drop diagnostics, then retain a complete checkpoint through the cursor. */
export function buildReproduction(
  recording: Recording,
  details: Details,
  options: ReproExportOptions = {},
): ReproV2 {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_REPRO_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_REPRO_BYTES)
    throw new RangeError(`[repro] maxBytes must be between 1 and ${MAX_REPRO_BYTES}`);
  if (
    !safe(recording.inputs) ||
    !safe(recording.contentHash) ||
    !safe(recording.codeHash) ||
    !safe(recording.layoutHash)
  )
    throw new Error("[repro] protected recording identity");
  const clean = sanitize(details);
  const { currentStep, evidence } = clean;
  const { firstStep, steps } = recording;
  const end = firstStep + steps.length;
  if (currentStep < firstStep || currentStep > end)
    throw new Error(`[repro] cursor ${currentStep} outside retained range ${firstStep}..${end}`);
  const originalFirstStep = options.originalFirstStep ?? firstStep;
  const originalEndStep = options.originalEndStep ?? end;
  let minimum = Infinity;
  function attempt(
    source: Recording,
    checkpoint: ReproV2["checkpoint"],
    endStep: number,
    dropDiagnostics: boolean,
  ): ReproV2 | null {
    const start = source.firstStep;
    const offset = start - firstStep;
    const count = endStep - start;
    if (
      start > 0 &&
      (!source.state ||
        !checkpoint ||
        checkpoint.through !== start ||
        !safe(checkpoint) ||
        !safeState(source.state.packed))
    )
      return null;
    const truncation: ("prefix" | "suffix")[] = [];
    if (start > originalFirstStep) truncation.push("prefix");
    if (endStep < originalEndStep) truncation.push("suffix");
    const retained = {
      ...source,
      state: start === 0 ? null : source.state,
      steps: source.steps.slice(0, count),
    };
    const dataBase64 = bytesToBase64(recordingToBytes(retained));
    const { fault } = clean.diagnostics;
    if (fault && (fault.restoredStep > endStep || fault.restoredStep < start)) return null;
    const inRange = (entry: { readonly step: number }) =>
      entry.step >= start && entry.step <= endStep;
    const needed = (entry: { readonly step: number }) =>
      inRange(entry) && (!checkpoint || entry.step > start);
    const bundle: ReproV2 = {
      ...clean,
      kind: "takten-repro",
      formatVersion: 2,
      seed: source.seed,
      stepRate: source.stepRate,
      layoutHash: source.layoutHash,
      codeHash: source.codeHash,
      contentHash: source.contentHash,
      firstStep: start,
      originalFirstStep,
      originalEndStep,
      endStep,
      truncation,
      masterInputs: {
        inputs: source.inputs,
        initialHash: source.initialHash,
        stepCount: count,
        dataBase64,
        truncated: truncation.length > 0,
      },
      ...(checkpoint && { checkpoint }),
      initialScenePatch: start === 0 ? clean.initialScenePatch : { entityOps: [], fieldEdits: [] },
      stepOverrides: clean.stepOverrides.filter(needed),
      sandbox: {
        changes: clean.sandbox.changes.filter(needed),
        observations: clean.sandbox.observations.filter(inRange),
      },
      evidence: {
        ...evidence,
        gaps: evidence.gaps
          .filter((g) => g.step <= endStep + 1)
          .map((g) => ({ ...g, step: Math.max(start, g.step) })),
        ...(evidence.hashes && { hashes: evidence.hashes.slice(offset, offset + count + 1) }),
        ...(evidence.transitions && { transitions: evidence.transitions.filter(inRange) }),
      },
      diagnostics: dropDiagnostics
        ? {
            truncated: true,
            recentLogs: [],
            recentNetworkCalls: [],
            fault: fault
              ? { step: fault.step, restoredStep: fault.restoredStep, message: fault.message }
              : null,
          }
        : clean.diagnostics,
    };
    const text = serializeTaktenRepro(bundle);
    const size = utf8ByteLength(text);
    minimum = Math.min(minimum, size);
    if (size > maxBytes) return null;
    const validated = parseTaktenRepro(text);
    if (validated.formatVersion !== 2) throw new Error("[repro] expected version 2");
    return validated;
  }
  const full =
    attempt(recording, options.retained, end, false) ??
    attempt(recording, options.retained, end, true);
  if (full) return full;
  let before = currentStep;
  let cursorOnly: ReproV2 | null = null;
  while (before > firstStep && options.checkpointAtOrBefore) {
    const cp = options.checkpointAtOrBefore(before);
    if (!cp || cp.step <= firstStep || cp.step > before) break;
    before = cp.step - 1;
    const offset = cp.step - firstStep;
    const expected =
      evidence.phase === "step" ? steps[offset - 1]?.hash : evidence.hashes?.[offset];
    if (expected !== cp.initialHash || evidence.gaps.some((gap) => gap.step <= cp.step)) continue;
    const trimmed = {
      ...recording,
      firstStep: cp.step,
      initialHash: cp.initialHash,
      state: cp.state,
      steps: steps.slice(offset),
    };
    const result =
      attempt(trimmed, cp.sandbox, end, true) ??
      (end > currentStep ? attempt(trimmed, cp.sandbox, currentStep, true) : null);
    if (result && result.masterInputs.stepCount > 0) return result;
    cursorOnly ??= result;
  }
  if (cursorOnly) return cursorOnly;
  if (currentStep < end) {
    const result = attempt(recording, options.retained, currentStep, true);
    if (result) return result;
  }
  if (!Number.isFinite(minimum))
    throw new Error("[repro] a complete, safe sandbox checkpoint is required");
  throw new RangeError(`[repro] budget ${maxBytes} bytes, minimum required ${minimum} bytes`);
}
