import { PlayedGame } from "@takten/build";
import type { ToolHost } from "@takten/tools-host";
import { Effect, Schema } from "effect";

import { ScopedRuns } from "./openRuns";
import { defineTool, json, png, text, type McpTool } from "./server";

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
  getRun(name: string): Effect.Effect<PlayedGame, Error>;
  close(): Effect.Effect<void, unknown>;
} {
  const runs = new ScopedRuns<PlayedGame>(IDLE_MS);
  const tools = [
    defineTool(
      "run_start",
      "Starts the game as it is on disk now (call save first if edits are not saved yet) and returns a handle. It stands still until run_frames. Later changes of files need a new run.",
      Schema.Struct({
        scene: Schema.optionalKey(
          Schema.String.annotate({
            description:
              "Begins to play there, in games that can skip their title. Default: like a player, in startScene",
          }),
        ),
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
          let first: unknown;
          const name = yield* runs.start(
            Effect.gen(function* () {
              const { game, state } = yield* PlayedGame.open(host, options);
              first = state;
              return game;
            }),
          );
          return json({ run: name, ...(first as object) });
        }),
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
      }),
      ({ run: name, frames, ...input }) =>
        Effect.gen(function* () {
          const active = yield* runs.get(name);
          const result = yield* Effect.tryPromise({
            try: () => active.frames(input, frames),
            catch: (error) => error,
          });
          return json(result);
        }),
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
          const active = yield* runs.get(name);
          const result = yield* Effect.tryPromise({
            try: () => active.entities(query),
            catch: (error) => error,
          });
          return json(result);
        }),
    ),
    defineTool(
      "run_picture",
      "Shows what the player sees at this moment of a run.",
      Schema.Struct({ run }),
      ({ run: name }) =>
        Effect.gen(function* () {
          const active = yield* runs.get(name);
          const bytes = yield* Effect.tryPromise({
            try: () => active.picture(),
            catch: (error) => error,
          });
          return png(bytes);
        }),
    ),
    defineTool(
      "run_back",
      "Takes the simulation of a run back to an earlier step and forgets what came after, to try something else from there. Keys that are down stay down; menus and effects stay as they are.",
      Schema.Struct({ run, step }),
      ({ run: name, step: to }) =>
        Effect.gen(function* () {
          const active = yield* runs.get(name);
          const result = yield* Effect.tryPromise({
            try: () => active.goTo(to),
            catch: (error) => error,
          });
          return json(result);
        }),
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
