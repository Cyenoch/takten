import { PlayedGame, type ProjectSnapshot } from "@takten/build";
import type { ToolHost } from "@takten/tools-host";
import { Effect, Schema } from "effect";

import {
  openSnapshot,
  receiptFields,
  runFields,
  runReceipt,
  snapshotFields,
  sourceHelp,
} from "../snapshot";
import { sceneInput } from "../sceneSelection";
import { maxSteps, modes, playtest, playtestDescription } from "../playtest";
import { ScopedRuns } from "./openRuns";
import { defineTool, structured, png, text, type McpTool } from "./server";

type ActiveRun = ProjectSnapshot & { readonly game: PlayedGame };

const stateFields = { ...runFields, step: Schema.Int, hash: Schema.String };

const IDLE_MS = 10 * 60_000;

const run = Schema.String.annotate({ description: "The handle from run_start" });
const seed = Schema.optionalKey(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff })),
);
const side = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 }));
const step = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** How an agent plays the game itself. Returns the tools, and how to end what is still open. */
export function playTools(host: ToolHost): {
  tools: McpTool[];
  getRun(name: string): Effect.Effect<ActiveRun, Error>;
  close(): Effect.Effect<void, unknown>;
} {
  const runs = new ScopedRuns<ActiveRun>(IDLE_MS);
  const tools = [
    defineTool(
      "playtest",
      playtestDescription,
      Schema.Struct({
        ...snapshotFields,
        mode: Schema.optionalKey(Schema.Literals(modes)),
        budget: Schema.optionalKey(
          Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxSteps })),
        ),
        target: Schema.optionalKey(Schema.NonEmptyString),
        claim: Schema.optionalKey(
          Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxSteps })),
        ),
      }),
      (options) => playtest(host, options).pipe(Effect.map((result) => structured(result))),
      Schema.Struct({
        ...receiptFields,
        room: Schema.Unknown,
        mode: Schema.Literals(modes),
        budget: Schema.Int,
        steps: Schema.Int,
        goals: Schema.Array(Schema.Unknown),
        verdict: Schema.Literals([
          "inspected",
          "incomplete",
          "witnessed",
          "failed",
          "impossible-within-list",
        ]),
      }),
    ),
    defineTool(
      "run_start",
      "Starts the game and returns a handle pinned to its initial snapshot until run_close. Advance with run_frames. " +
        sourceHelp,
      Schema.Struct({
        ...snapshotFields,
        scene: sceneInput,
        seed,
        width: side
          .annotate({ default: 1280 })
          .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1280))),
        height: side
          .annotate({ default: 720 })
          .pipe(Schema.withDecodingDefaultKey(Effect.succeed(720))),
      }),
      (options) =>
        Effect.gen(function* () {
          const name = yield* runs.start(
            Effect.gen(function* () {
              const view = yield* openSnapshot(host, options);
              const { game } = yield* PlayedGame.open(view.host, options);
              return {
                ...view,
                game,
                receipt: {
                  ...runReceipt(view.receipt, "web-dev", options.seed),
                  launch: game.state.launch,
                },
              };
            }),
          );
          const { game, receipt } = yield* runs.get(name);
          return structured({ run: name, ...receipt, ...game.state });
        }),
      Schema.Struct({ ...stateFields, run }),
    ),
    defineTool(
      "run_frames",
      "Changes the input, then runs display frames of one simulation step each (60 are a second; a pause of the game holds the steps). Returns the step, the scene, the hash of the state, and what was logged since the last answer.",
      Schema.Struct({
        run,
        frames: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3600 }))
          .annotate({ default: 1 })
          .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
        actions: Schema.optionalKey(
          Schema.Record(Schema.String, Schema.Boolean).annotate({
            description:
              'Action of the game to whether it is held, e.g. { "jump": true, "move.right": true }. It stays so until changed. A wrong name is answered with all names.',
          }),
        ),
        keys: Schema.optionalKey(
          Schema.Record(Schema.String, Schema.Boolean).annotate({
            description:
              'KeyboardEvent.code to whether it is down, e.g. { "KeyD": true }. It stays so until changed.',
          }),
        ),
        tap: Schema.optionalKey(
          Schema.Struct({ x: Schema.Finite, y: Schema.Finite }).annotate({
            description: "Touches the screen there for the first frame, in pixels of run_picture",
          }),
        ),
        inputBlocks: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              seat: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 })),
              layout: Schema.NonEmptyString.check(Schema.isMaxLength(65536)),
              bytes: Schema.NonEmptyString.check(Schema.isMaxLength(131072)),
            }),
          )
            .check(Schema.isMaxLength(16))
            .annotate({
              description:
                "Validated per-seat action blocks (hex or base64) matched against the expected input layout signature and injected at the recorded capture boundary.",
            }),
        ),
      }),
      ({ run: name, frames, ...input }) =>
        Effect.gen(function* () {
          const { game, receipt } = yield* runs.get(name);
          const result = yield* Effect.tryPromise({
            try: () => game.frames(input, frames),
            catch: (error) => error,
          });
          return structured({ ...receipt, ...result });
        }),
      Schema.Struct({ ...stateFields }),
    ),
    defineTool(
      "run_entities",
      "Reads entities of a run as they are now, with the values of their components.",
      Schema.Struct({
        run,
        components: Schema.optionalKey(
          Schema.Array(Schema.String).check(Schema.isMinLength(1)).annotate({
            description: "Only entities that have all of these, and only the values of these",
          }),
        ),
        ids: Schema.optionalKey(
          Schema.Array(Schema.String)
            .check(Schema.isMinLength(1))
            .annotate({ description: "Only these ids of the scene" }),
        ),
        limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))
          .annotate({ default: 20 })
          .pipe(Schema.withDecodingDefaultKey(Effect.succeed(20))),
      }),
      ({ run: name, ...query }) =>
        Effect.gen(function* () {
          const { game, receipt } = yield* runs.get(name);
          const result = yield* Effect.tryPromise({
            try: () => game.entities(query),
            catch: (error) => error,
          });
          return structured({ ...receipt, ...result });
        }),
      Schema.Struct({ ...runFields, entities: Schema.Array(Schema.Unknown), total: Schema.Int }),
    ),
    defineTool(
      "run_picture",
      "Shows what the player sees at this moment of a run.",
      Schema.Struct({ run }),
      ({ run: name }) =>
        Effect.gen(function* () {
          const { game, receipt } = yield* runs.get(name);
          const { bytes, ...frame } = yield* Effect.tryPromise({
            try: () => game.capture(),
            catch: (error) => error,
          });
          return [...png(bytes), ...structured({ ...receipt, ...frame })];
        }),
      Schema.Struct({ ...stateFields, cameras: Schema.Array(Schema.Unknown) }),
    ),
    defineTool(
      "run_back",
      "Takes the simulation of a run back to an earlier step and forgets what came after, to try something else from there. Keys that are down stay down; menus and effects stay as they are.",
      Schema.Struct({ run, step }),
      ({ run: name, step: to }) =>
        Effect.gen(function* () {
          const { game, receipt } = yield* runs.get(name);
          const result = yield* Effect.tryPromise({
            try: () => game.goTo(to),
            catch: (error) => error,
          });
          return structured({ ...receipt, ...result });
        }),
      Schema.Struct({ ...stateFields }),
    ),
    defineTool("run_close", "Ends a run.", Schema.Struct({ run }), ({ run: name }) =>
      Effect.gen(function* () {
        yield* runs.close(name);
        return text(`closed ${name}`);
      }),
    ),
  ];
  return { tools, getRun: (name: string) => runs.get(name), close: () => runs.closeAll() };
}
