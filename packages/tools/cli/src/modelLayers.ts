import {
  inspectionLimits,
  motionLayersInspection,
  PlayedGame,
  type ProjectSnapshot,
} from "@takten/build";
import type { MotionInspectionInput } from "@takten/media/model-tools";
import type { ToolHost } from "@takten/tools-host";
import { Effect, Schema } from "effect";

import { inspectionCursor, openInspection } from "./replayInspection";
import { openSnapshot, runReceipt } from "./snapshot";

type GetRun = (
  name: string,
) => Effect.Effect<ProjectSnapshot & { readonly game: PlayedGame }, Error>;
const invalid = (message: string) => Effect.fail(new Error("[motion.inspect] " + message));

const inspect = Effect.fn("Motion.layers")(function* (
  host: ToolHost,
  input: MotionInspectionInput,
  getRun?: GetRun,
) {
  const {
    topic,
    model,
    source,
    expectedRevision,
    step,
    run,
    scene,
    seed,
    recording,
    limit = 16,
    cursor,
    ...filters
  } = input;
  if (topic !== "layers" || !model)
    return yield* invalid("Active playback requires topic layers and an asset-relative model");
  if (run && (!getRun || recording || scene || seed !== undefined))
    return yield* invalid("Use run only in MCP with its original scene and seed");
  if (recording && (scene || seed !== undefined))
    return yield* invalid("A recording selects its own scene and seed");
  if (!run && step === undefined) return yield* invalid("Select a step or an open MCP run");
  const request = yield* Schema.decodeUnknownEffect(motionLayersInspection)(
    {
      op: "motion.layers",
      step: step ?? 0,
      query: { model, ...filters },
      limit,
      ...(cursor && { cursor }),
    },
    { onExcessProperty: "error" },
  );
  const { query } = request;
  const start = cursor ? Number(cursor.split(".")[0]) : 0;
  function page(
    items: readonly object[],
    motion: { total: number; worlds: readonly string[] },
    nextCursor?: string | null,
  ) {
    return {
      stage: "active",
      model,
      units: { time: "s", weight: "fraction" },
      items,
      complete: !nextCursor,
      coverage: { worlds: motion.worlds, start, end: start + items.length, total: motion.total },
      ...(nextCursor && { nextCursor }),
    };
  }
  if (recording) {
    const replay = yield* openInspection(host, recording, input, getRun ? "project" : "cli");
    const result = yield* replay.query(request);
    if (!result.passed || !result.motion || !result.rows) return yield* invalid(result.summary);
    return {
      playback: "recording",
      source: result.snapshot.source,
      revision: result.snapshot.revision,
      snapshot: result.snapshot,
      artifact: result.artifact,
      step: result.cursor,
      hash: result.hash,
      verdict: result.verdict,
      build: result.build,
      baseline: result.baseline,
      observed: result.observed,
      verified: result.verified,
      target: result.target,
      missing: result.missing,
      missingCount: result.missingCount,
      ...page(result.rows, result.motion, result.nextCursor),
    };
  }
  if (!run && request.step > inspectionLimits.steps)
    return yield* invalid("Simulation budget is " + inspectionLimits.steps + " steps");
  const live = run && getRun ? yield* getRun(run) : undefined;
  const view = live ?? (yield* openSnapshot(host, input));
  const { receipt } = view;
  if (
    (source && source !== receipt.source) ||
    (expectedRevision && expectedRevision !== receipt.revision)
  )
    return yield* invalid("Run is pinned to revision " + receipt.revision);
  const project = yield* view.host.project.current;
  const { game } =
    live ??
    (yield* PlayedGame.open(view.host, {
      ...(project.config.viewSize ?? { width: 1280, height: 720 }),
      seed,
      scene,
    }));
  if (!live && step)
    yield* Effect.tryPromise({ try: () => game.frames({}, step), catch: (cause) => cause });
  const result = yield* Effect.tryPromise({
    try: () => game.motionLayers(query, start, limit),
    catch: (cause) => cause,
  });
  if (step !== undefined && step !== result.step)
    return yield* invalid("Requested step " + step + ", run is at " + result.step);
  const snapshot = live
    ? receipt
    : { ...runReceipt(receipt, "web-dev", seed), launch: game.state.launch };
  const playback = live ? "live" : "simulation";
  const { world, restoreCount, hash, step: actual, rows, motion, nextOffset } = result;
  const pagination = inspectionCursor(cursor, [
    playback,
    snapshot,
    live && [world, restoreCount],
    actual,
    hash,
    query,
    limit,
  ]);
  if (!pagination.valid)
    return yield* invalid("Cursor belongs to another run, revision, state or query");
  return {
    source: receipt.source,
    revision: receipt.revision,
    snapshot,
    playback,
    step: actual,
    hash,
    ...page(rows, motion, nextOffset === undefined ? null : pagination.token(nextOffset)),
  };
}, Effect.scoped);

export const activeLayers = (host: ToolHost, getRun?: GetRun) => (input: MotionInspectionInput) =>
  inspect(host, input, getRun).pipe(
    Effect.timeoutOrElse({
      duration: inspectionLimits.timeoutMs,
      orElse: () => invalid("Inspection exceeded its time budget"),
    }),
  );
