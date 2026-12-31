import { Debug, DEVICE_TRACE_LIMITS } from "@takten/debug";
import { Platform } from "@takten/platform";
import { createRecorder } from "@takten/replay";
import { Effect } from "effect";
import {
  createGameApp,
  resolveGameLaunch,
  type StartOptions,
  type GameModule,
} from "./createGameApp";
import { exposeDeviceCapture, deviceStart } from "./deviceCapture";
import { withLaunch, type RunHashes } from "./runHashes";
import type { Start } from "./start/start";
import { startBehindScreen, startGameLoop } from "./startGame";

/** Only generated mini-game diagnostics entries import this module. */
export const startDeviceGame = Effect.fn("Dev.miniGame")(function* (
  game: GameModule,
  start: StartOptions,
  screen: Start,
  hashes: RunHashes,
  buildId: string,
) {
  const platform = yield* Platform;
  const launch = resolveGameLaunch(game, start);
  const recorder = createRecorder({
    inputs: game.inputs,
    ...withLaunch(hashes, launch),
    keepSteps: DEVICE_TRACE_LIMITS.steps,
  });
  const app = yield* startBehindScreen(screen, (on) =>
    createGameApp(
      game,
      {
        ...deviceStart(start, platform),
        ...on,
        app: {},
        plugins: [recorder.plugin],
      },
      launch,
    ),
  );
  if (!app.tryGet(Debug)) throw new Error("[trace] requires render and transform plugins");
  yield* exposeDeviceCapture(
    {
      app,
      launch,
      buildId,
      revision: hashes.revision,
      ...(hashes.spriteGenerations && { spriteGenerations: hashes.spriteGenerations }),
      host: platform.name,
      now: () => platform.clock.now(),
      recording: () => recorder.recording(),
    },
    platform,
  );
  const stop = startGameLoop(app, platform);
  yield* Effect.addFinalizer(() => Effect.sync(stop));
});
