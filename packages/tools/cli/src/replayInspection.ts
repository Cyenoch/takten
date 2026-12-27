import { constants as bufferConstants } from "node:buffer";
import { resolve } from "node:path";
import {
  inspectionLimits,
  openReplay,
  type InspectionQuery,
  type PlaybackResult,
} from "@takten/build";
import {
  MAX_REPRO_BYTES,
  redactReproString,
  reproGaps,
  type ReproGap,
  type TaktenRepro,
} from "@takten/report";
import {
  readRegularFileBytes,
  sha256Hex,
  validateProjectPath,
  type ToolHost,
} from "@takten/tools-host";
import { Effect, Result } from "effect";
import { openSnapshot, type SnapshotSelection } from "./snapshot";

function serviceCoverage(bundle: TaktenRepro | undefined, missing: readonly ReproGap[]) {
  if (!bundle) return "unavailable";
  if (
    bundle.formatVersion === 1 ||
    bundle.diagnostics.truncated ||
    missing.some(({ reason }) => /service|observation/i.test(reason))
  )
    return "partial";
  // The same request may have been issued several times at one boundary.
  const counts = new Map<string, number>();
  for (const { stepIndex, tag, channel } of bundle.diagnostics.recentNetworkCalls) {
    if (channel !== "HttpApi") return "partial";
    const key = `${stepIndex}:${tag}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const { step, method, path } of bundle.sandbox.observations) {
    if (counts.size === 0) break;
    const key = `${step}:${method} ${path}`;
    const count = counts.get(key);
    if (count === 1) counts.delete(key);
    else if (count) counts.set(key, count - 1);
  }
  return counts.size ? "partial" : "recorded";
}

function hasQueryResult(
  query: InspectionQuery,
  inspection: PlaybackResult["inspection"],
  retained: { from: number; through: number },
  fault: { step: number; restoredStep: number } | null,
) {
  if (inspection?.hash === undefined) return false;
  const { cursor } = inspection;
  switch (query.op) {
    case "open":
      return cursor === retained.from;
    case "navigation3d.inspect":
      return cursor === query.step && inspection.navigation !== undefined;
    case "physics3d.inspect":
      return cursor === query.step && inspection.physics !== undefined;
    case "motion.layers":
      return cursor === query.step && inspection.motion !== undefined;
    case "seek":
      return (
        cursor === query.step && (query.entity === undefined || inspection.state !== undefined)
      );
    case "compare":
      return (
        cursor === query.to &&
        inspection.before !== undefined &&
        inspection.after !== undefined &&
        inspection.rows !== undefined
      );
    case "history":
      return cursor === query.to && inspection.rows !== undefined;
    case "events":
      return (
        cursor === (query.to === fault?.step ? fault.restoredStep : query.to) &&
        inspection.rows !== undefined
      );
    case "verify":
      return query.mode === "candidate"
        ? cursor === query.assertion.step && inspection.assertion?.passed === true
        : cursor === (fault?.restoredStep ?? retained.through);
  }
}

export function inspectionCursor(cursor: string | undefined, identity: unknown) {
  const binding = sha256Hex(JSON.stringify(identity));
  const offset = cursor ? Number(cursor.split(".")[0]) : 0;
  const token = (index: number) => index + "." + sha256Hex(binding + ":" + index);
  return { offset, token, valid: cursor === undefined || cursor === token(offset) };
}

/** MCP paths stay under the authenticated project. CLI file arguments are relative to the shell. */
export const openInspection = Effect.fn("Replay.openInspection")(function* (
  host: ToolHost,
  file: string,
  selection: SnapshotSelection,
  access: "project" | "cli",
) {
  const { root } = yield* host.project.current;
  const path = access === "project" ? yield* validateProjectPath(root, file, "read") : undefined;
  const read = readRegularFileBytes(
    path?.absPath ?? resolve(file),
    access === "project" ? MAX_REPRO_BYTES : bufferConstants.MAX_LENGTH,
    file,
    path && { boundaryRoot: path.realRoot, expectedIdentity: path.identity },
  );
  if (Result.isFailure(read)) return yield* read.failure;
  const bytes = read.success;
  const snapshot = yield* openSnapshot(host, selection);
  const { parsed, play } = yield* openReplay(snapshot.host, bytes);
  const { recording } = parsed;
  const bundle = parsed.kind === "repro" ? parsed.bundle : undefined;
  const artifact = sha256Hex(bytes);
  const retained = {
    from: recording.firstStep,
    through: recording.firstStep + recording.steps.length,
  };
  const fault = bundle?.diagnostics.fault;
  const error = parsed.kind === "report" ? parsed.report.error : null;
  const baseline = {
    codeHash: recording.codeHash,
    contentHash: recording.contentHash,
    layoutHash: recording.layoutHash,
    seed: recording.seed,
    stepRate: recording.stepRate,
    ...(bundle?.formatVersion === 2 && {
      selection: bundle.selection,
      ...(bundle.revision && { revision: bundle.revision }),
    }),
    fault:
      fault || error
        ? {
            step: fault?.step ?? retained.through + 1,
            restoredStep: fault?.restoredStep ?? retained.through,
            message: redactReproString(fault?.message ?? error?.message ?? ""),
          }
        : null,
  };
  const gaps = bundle ? reproGaps(bundle, recording) : [];
  const coverage = {
    input: recording.inputs.length ? "recorded" : "none",
    transition: bundle?.formatVersion === 2 && bundle.evidence.transitions ? "recorded" : "derived",
    edit: bundle ? "recorded" : "unavailable",
    fault: parsed.kind === "recording" ? "unavailable" : "recorded",
  };
  const query = Effect.fn("Replay.query")(function* (query: InspectionQuery) {
    const cursor = "cursor" in query ? query.cursor : undefined;
    const atStep = "query" in query;
    const projection = atStep
      ? {
          op: query.op,
          step: query.step,
          query: query.query,
          limit: query.limit ?? (query.op === "motion.layers" ? 16 : 50),
        }
      : { ...query, cursor: undefined };
    const identity = [artifact, snapshot.receipt, projection];
    const page = inspectionCursor(cursor, identity);
    if (!atStep && !page.valid)
      return yield* Effect.fail(
        new Error("[replay] cursor belongs to a different recording, revision or query"),
      );
    const playback = yield* play({ query, offset: page.offset }).pipe(
      Effect.timeoutOrElse({
        duration: inspectionLimits.timeoutMs,
        orElse: () =>
          Effect.succeed<PlaybackResult>({
            verdict: "incomplete",
            diverged: true,
            checked: null,
            field: "timeout",
            summary: "replay inspection exceeded its time budget",
          }),
      }),
    );
    const { inspection, gaps: failures, ...status } = playback;
    const boundary = atStep
      ? inspectionCursor(cursor, [
          ...identity,
          retained.from,
          inspection?.build,
          inspection?.hash,
          inspection?.navigation
            ? [inspection.navigation.digest, inspection.navigation.mapRevision]
            : inspection?.physics?.stepIndex,
        ])
      : page;
    if (!boundary.valid)
      return yield* Effect.fail(
        new Error("[replay] cursor belongs to a different recording, revision, state or query"),
      );
    const { nextOffset, ...details } = inspection ?? {};
    const build = inspection?.build;
    const matching =
      build?.codeHash === baseline.codeHash && build.contentHash === baseline.contentHash;
    const candidate = query.op === "verify" && query.mode === "candidate";
    let verified = matching && !candidate ? playback.checked : null;
    if (verified && playback.expectedHash !== undefined) {
      verified =
        verified.through === retained.from ? null : { ...verified, through: verified.through - 1 };
    }
    const passed =
      hasQueryResult(query, inspection, retained, baseline.fault) &&
      status.verdict !== "invalid" &&
      status.verdict !== "incompatible" &&
      (query.op !== "verify" || (!status.diverged && (candidate || matching)));
    const missing = failures ?? gaps;
    const result = {
      ...status,
      ...details,
      op: query.op,
      ...(query.op === "verify" && { mode: query.mode }),
      ...(candidate &&
        !inspection?.assertion && {
          assertion: { ...query.assertion, actual: null, passed: false },
        }),
      passed,
      artifact,
      snapshot: snapshot.receipt,
      baseline,
      retained,
      recordedCursor: bundle?.currentStep ?? retained.through,
      ...(query.op === "events" && {
        coverage: {
          ...coverage,
          mismatch: missing.length ? "partial" : "derived",
          service: serviceCoverage(bundle, missing),
        },
      }),
      observed:
        inspection?.cursor != null ? { from: retained.from, through: inspection.cursor } : null,
      verified,
      missing: missing.slice(0, 8),
      missingCount: missing.length,
      nextCursor: nextOffset !== undefined ? boundary.token(nextOffset) : null,
    };
    if (Buffer.byteLength(JSON.stringify(result)) > inspectionLimits.responseBytes)
      return yield* Effect.fail(
        new Error("[replay] response exceeds 128 KiB; narrow the projection"),
      );
    return result;
  });
  return { query };
});
export type Inspection = Effect.Success<ReturnType<typeof openInspection>>;
