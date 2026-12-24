import type { App } from "@takten/core";
import { Platform, type PlatformApi } from "@takten/platform";
import { createRecorder, recordingToBytes } from "@takten/replay";
import { Effect, type Scope } from "effect";

import {
  createGameApp,
  resolveGameLaunch,
  type GameModule,
  type StartOptions,
} from "./createGameApp";
import { goOnWith, hotPage, keptRun } from "./hotReload";
import { play } from "./play";
import type { Start } from "./start/start";
import { startBehindScreen, startGameLoop } from "./startGame";
import { withLaunch, type RunHashes } from "./runHashes";

export { withFreshPictures } from "./hotReload";

/** What `?debug` puts on `globalThis.engine`. */
export interface DebugHandle {
  readonly app: App;
  readonly platform: PlatformApi;
  /** Downloads everything since the start, for `takten replay`. */
  saveRecording(): void;
}

/**
 * Goes on where the last page was if this one was loaded because something changed. With `?debug` there is a handle on
 * `globalThis`, and with `?play&seed=S` the tools play, without a start screen.
 */
export const runDev = Effect.fn("Dev.run")(function* (
  game: GameModule,
  start: StartOptions,
  hashes: RunHashes,
  screen: Start,
  subpackages: readonly string[],
): Effect.fn.Return<void, unknown, Scope.Scope | Platform> {
  const query = new URLSearchParams(location.search);
  const seed = query.get("seed");
  if (query.has("play")) {
    return yield* play(game, start, hashes, seed === null ? undefined : Number(seed));
  }
  const platform = yield* Platform;
  const launch = resolveGameLaunch(game, start);
  hashes = withLaunch(hashes, launch);
  const kept = keptRun(hashes);
  const recorder = createRecorder({ inputs: game.inputs, ...hashes });
  const app = yield* startBehindScreen(screen, (on) =>
    Effect.gen(function* () {
      if (kept) {
        // createGameApp loads scene packages. A replay can also switch to a bundled
        // layout whose maps, model actions or game code live in other packages.
        const scenePackages = new Set([
          ...Object.values(start.scenesInSubpackages ?? {}),
          ...(game.startupSubpackages ?? []),
        ]);
        const tracked = yield* Platform;
        for (const name of subpackages) {
          if (!scenePackages.has(name)) yield* tracked.loadSubpackage(name);
        }
      }
      const created = yield* createGameApp(
        game,
        {
          ...start,
          ...on,
          app: kept ? { seed: kept.seed } : seed === null ? {} : { seed: Number(seed) },
          plugins: [recorder.plugin],
          // Nothing waits for them between the steps of the replay.
          loadAllScenes: kept !== undefined,
        },
        launch,
      );
      if (kept) yield* goOnWith(kept, created.app, game, hashes);
      return created;
    }),
  );
  Object.assign(globalThis, { engineHot: hotPage(app, recorder) });
  if (query.has("debug")) {
    const engine: DebugHandle = {
      app,
      platform,
      saveRecording() {
        const link = document.createElement("a");
        const bytes = new Uint8Array(recordingToBytes(recorder.recording()));
        link.href = URL.createObjectURL(new Blob([bytes]));
        link.download = `step-${app.stepIndex}.replay`;
        link.click();
      },
    };
    Object.assign(globalThis, { engine });
  }
  const stop = startGameLoop(app, platform);
  yield* Effect.addFinalizer(() => Effect.sync(stop));
});
