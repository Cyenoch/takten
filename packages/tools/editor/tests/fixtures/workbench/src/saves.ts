import type { App, Plugin } from "@takten/core";
import { logger } from "@takten/log";
import type { PlatformApi } from "@takten/platform";
import { defineSave, openDoc, openSaves, withDefault, type SaveDoc } from "@takten/save";
import { Effect, Schema } from "effect";

import { Run, Stage } from "./components";

const share = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

const Settings = defineSave(
  "settings",
  1,
  Schema.Struct({
    volume: withDefault(share, 0.8),
    shake: withDefault(share, 1),
    /** Until the player chooses one, the system decides. */
    language: Schema.optional(Schema.Literals(["en", "zh-CN"])),
  }),
);

const Progress = defineSave(
  "progress",
  1,
  Schema.Struct({
    /** The glasshouse was entered, so a run may begin there. */
    reached: withDefault(Schema.Boolean, false),
    /** Steps of the fastest whole run, 0 before the first one. */
    best: withDefault(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), 0),
  }),
);

export interface Saves {
  readonly settings: SaveDoc<typeof Settings.schema>;
  readonly progress: SaveDoc<typeof Progress.schema>;
}

export const openGameSaves = Effect.fn("Lampwright.openGameSaves")(function* (
  platform: PlatformApi,
) {
  const store = yield* openSaves(platform, "device", {
    onError: (error) => logger("lampwright").error("A save failed", { error }),
  });
  return {
    settings: yield* openDoc(store, Settings, { repair: true }),
    progress: yield* openDoc(store, Progress, { repair: true }),
  } satisfies Saves;
});

/** Follows the run and remembers what it reached. The simulation never reads a save. */
export const savesPlugin = ({ progress }: Saves): Plugin => ({
  name: "lampwright.saves",
  requires: ["lampwright.rooms"],
  build(b) {
    b.frame("saves.progress", (app: App) => {
      let won = false;
      return () => {
        const run = app.world.resource(Run);
        if (run.room === 1 && run.stage === Stage.playing && !progress.value.reached) {
          progress.edit((p) => void (p.reached = true));
        }
        const wins = run.stage === Stage.won;
        if (
          wins &&
          !won &&
          run.whole &&
          (progress.value.best === 0 || run.steps < progress.value.best)
        ) {
          progress.edit((p) => void (p.best = run.steps));
        }
        won = wins;
      };
    });
  },
});
