import { inspectionLimits, inspectionQuery } from "@takten/build";
import { MAX_REPRO_BYTES } from "@takten/report";
import type { ToolHost } from "@takten/tools-host";
import { Effect, Schema } from "effect";

import { openInspection, type Inspection } from "../replayInspection";
import { receiptFields, snapshotFields, sourceHelp } from "../snapshot";
import { MAX_OPEN, ScopedRuns } from "./openRuns";
import { defineTool, structured } from "./server";

const handle = Schema.NonEmptyString.check(Schema.isMaxLength(96));
const range = Schema.Struct({ from: Schema.Natural, through: Schema.Natural });
const resultFields = {
  artifact: Schema.NonEmptyString,
  snapshot: Schema.Struct(receiptFields),
  retained: range,
  recordedCursor: Schema.Natural,
  observed: Schema.NullOr(range),
  verified: Schema.NullOr(range),
  passed: Schema.Boolean,
  verdict: Schema.NonEmptyString,
  summary: Schema.String,
  nextCursor: Schema.NullOr(Schema.String),
};

export function replayTools(host: ToolHost, idleMs = 300_000) {
  const owner = "inspection-" + crypto.randomUUID();
  const runs = new ScopedRuns<Inspection>(idleMs, owner);
  const limits = { ...inspectionLimits, idleMs, handles: MAX_OPEN, inputBytes: MAX_REPRO_BYTES };
  const release = (name: string) => runs.close(name, { ifOpen: true });
  const tools = [
    defineTool(
      "replay_open",
      `Open a project-relative recording, report or .takten-repro on a private snapshot. ${sourceHelp} Limits: ${JSON.stringify(limits)}.`,
      Schema.Struct({
        file: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
        ...snapshotFields,
      }),
      ({ file, ...selection }) =>
        Effect.gen(function* () {
          const name = yield* runs.start(openInspection(host, file, selection, "project"));
          return yield* Effect.gen(function* () {
            const inspection = yield* runs.get(name);
            const result = yield* inspection.query({ op: "open" });
            if (result.field === "timeout") return yield* Effect.fail(new Error(result.summary));
            return structured({ ...result, handle: name, limits });
          }).pipe(
            Effect.onExit((exit) =>
              exit._tag === "Failure" ? release(name).pipe(Effect.orDie) : Effect.void,
            ),
          );
        }),
      Schema.Struct({ ...resultFields, handle }),
    ),
    defineTool(
      "replay_query",
      `Read an exact boundary, inspect motion.layers, physics3d.inspect or navigation3d.inspect, compare fields, page through events/history or verify a fix. Check passed on every result. Reuse nextCursor as query.cursor with the same snapshot, interval and filters. Cancellation closes the inspection. Limits: ${JSON.stringify(limits)}.`,
      Schema.Struct({ handle, query: inspectionQuery }),
      ({ handle: name, query }) =>
        Effect.gen(function* () {
          const inspection = yield* runs.get(name);
          const result = yield* inspection.query(query);
          if (result.field === "timeout") yield* release(name);
          return structured(result);
        }).pipe(Effect.onInterrupt(() => release(name).pipe(Effect.orDie))),
      Schema.Struct(resultFields),
    ),
    defineTool(
      "replay_close",
      "Release this inspection. Repeating close is safe.",
      Schema.Struct({ handle }),
      ({ handle: name }) =>
        Effect.gen(function* () {
          if (!name.startsWith(owner + "-"))
            return yield* Effect.fail(new Error("[replay] foreign inspection handle"));
          yield* release(name);
          return structured({ closed: true });
        }),
      Schema.Struct({ closed: Schema.Boolean }),
    ),
  ];
  return { tools, close: () => runs.closeAll() };
}
