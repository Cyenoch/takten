import { Assets, type AssetLoadError, type LoadFailure } from "@takten/assets";
import { startLoop, type App } from "@takten/core";
import { logger } from "@takten/log";
import {
  downloadErrorIn,
  Platform,
  type DownloadError,
  type PlatformApi,
  type StartProblem,
  type StartText,
  type WasmError,
  type WebGL2Error,
} from "@takten/platform";
import { Render, type WebGPUError } from "@takten/render";
import { Library, missingInSteps } from "@takten/scene/runtime";
import { Cache, Deferred, Duration, Effect, Exit, Scope } from "effect";

import { locateWasmError } from "./assetPaths";
import {
  createGameApp,
  type GameApp,
  type GameAppOptions,
  type GameModule,
  type StartOptions,
} from "./createGameApp";
import { loadFiles } from "./loadFiles";
import { downloadProblem, problemOf, showFiles, type Start } from "./start/start";
import { StartFiles } from "./start/startFiles";

/** Text that changes in every frame never gets there. */
const MAX_FIRST_FRAMES = 60;
const FILES_READY = 0.5;
const RENDER_READY = 0.95;

const NO_WEBGL2 = {
  system: "oldSystem",
  app: "oldApp",
  device: "noWebGL2",
} as const satisfies Record<WebGL2Error["problem"], StartText>;

/** Lets `files` follow everything that is loaded. */
const followed = Effect.fnUntraced(function* (platform: PlatformApi, files: StartFiles) {
  const { compressedTexture } = platform;
  const loadSubpackage: PlatformApi["loadSubpackage"] = (name, onProgress) =>
    files.follow((change) =>
      Effect.suspend(() =>
        platform.loadSubpackage(name, (progress) => {
          const { loaded, total, problem } = progress;
          change({ part: total > 0 ? Math.min(1, loaded / total) : 0, problem });
          onProgress?.(progress);
        }),
      ),
    );
  // One progress item for all waiters. The platform owns retries and keeps successful downloads.
  const pending =
    platform.wasmSubpackage &&
    (yield* Cache.makeWith<string, void, DownloadError>((name) => loadSubpackage(name), {
      capacity: Infinity,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    }));
  const own: Partial<PlatformApi> = {
    loadImage: (...args) => files.load(Effect.suspend(() => platform.loadImage(...args))),
    loadFont: (...args) => files.load(Effect.suspend(() => platform.loadFont(...args))),
    fetchBytes: (...args) => files.load(Effect.suspend(() => platform.fetchBytes(...args))),
    fetchText: (...args) => files.load(Effect.suspend(() => platform.fetchText(...args))),
    loadWasm: (path, imports) => {
      const owner = platform.wasmSubpackage?.(path);
      const instantiate = Effect.suspend(() => platform.loadWasm(path, imports));
      return pending && owner !== undefined
        ? Cache.get(pending, owner).pipe(Effect.andThen(instantiate))
        : files.load(instantiate);
    },
    loadSubpackage,
    ...(compressedTexture && {
      compressedTexture(path) {
        const ask = () => compressedTexture.call(platform, path);
        // Only asking tells whether there is one.
        const first = ask();
        let next = first;
        return (
          first &&
          files.load(
            Effect.suspend(() => {
              const bytes = next ?? ask();
              next = undefined;
              return bytes!;
            }),
          )
        );
      },
    }),
  };
  return Object.assign(Object.create(platform) as PlatformApi, own);
});

/** Until every file is there or the player wants to play without. */
const settleFiles = (app: App, { show, texts, interactive }: Start): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const assets = app.tryGet(Assets);
    if (!assets) return;
    // Include files requested during warmup without retrying failed files.
    if (interactive === false) return yield* assets.whenLoaded();
    for (;;) {
      const broken: readonly LoadFailure[] = assets.failures();
      if (broken.length === 0) return;
      const active = app.world.getResource(Library).active;
      const canPlay =
        !active || missingInSteps(app, active.definition ?? active.context.file).length === 0;
      const again = yield* Effect.callback<boolean>((resume) => {
        show({
          status: "failed",
          problem: {
            reason: "brokenFile",
            text: texts.brokenFile,
            detail: broken.map(({ path }) => path).join("\n"),
          },
          retry: () => resume(Effect.succeed(true)),
          ...(canPlay && { playAnyway: () => resume(Effect.succeed(false)) }),
        });
      });
      if (!again) return;
      // What fails again is the next thing to show.
      yield* loadFiles(
        app,
        broken.map(({ handle }) => handle),
      );
    }
  });

/** @internal Draw the initial state without advancing time until the picture is ready. */
export const drawFirstFrame = (
  clock: PlatformApi["clock"],
  draw: () => boolean,
): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    for (let frames = 0; frames < MAX_FIRST_FRAMES; frames++) {
      yield* Effect.callback<void>((resume) => {
        const handle = clock.requestFrame(() => resume(Effect.void));
        return Effect.sync(() => clock.cancelFrame(handle));
      });
      const ready = yield* Effect.try({ try: draw, catch: (error) => error });
      if (ready) return;
    }
  });

/**
 * Runs `create` behind the start screen, which is gone when the first picture is there. The caller then starts the loop.
 * Errors are shown and re-failed.
 */
export const startBehindScreen = Effect.fn("Game.startBehindScreen")(function* <E, R>(
  start: Start,
  create: (
    options: Pick<GameAppOptions, "onSceneRequested" | "onPrepareProgress">,
  ) => Effect.Effect<GameApp, E, R | Scope.Scope | Platform>,
): Effect.fn.Return<App, unknown, Exclude<R, Scope.Scope | Platform> | Scope.Scope | Platform> {
  const platform = yield* Platform;
  start.takeOver();
  let renderProgress = 0;
  const blocked =
    start.interactive === false ? yield* Deferred.make<never, DownloadError>() : undefined;
  const showProgress = () =>
    showFiles(start, files, Math.max(files.progress * FILES_READY, renderProgress));
  const files = new StartFiles(platform, showProgress, blocked);
  const parentScope = yield* Scope.Scope;
  const appScope = yield* Scope.fork(parentScope, "sequential");

  const reportStartError = (error: unknown, problem: StartProblem, permanent = false) =>
    Effect.gen(function* () {
      files.end();
      logger("game").fatal("The game failed to start", { error });
      const { restart } = start;
      start.show({
        status: "failed",
        problem,
        ...(!permanent && restart && { retry: restart }),
      });
      yield* Scope.close(appScope, Exit.fail(error));
    });

  const inner = Effect.gen(function* () {
    const tracked = yield* followed(platform, files);
    const { app } = yield* create({
      onSceneRequested: () => files.sceneRequested(),
      onPrepareProgress: (fraction) => {
        renderProgress = FILES_READY + (RENDER_READY - FILES_READY) * fraction;
        showProgress();
      },
    }).pipe(Effect.provideService(Platform, tracked), Scope.provide(appScope));
    yield* settleFiles(app, start);
    renderProgress = RENDER_READY;
    showProgress();
    const render = app.tryGet(Render);
    yield* drawFirstFrame(platform.clock, () => {
      app.frame(0);
      return !render?.pending;
    }) as Effect.Effect<void, Error>;
    files.end();
    start.show({ status: "loading", progress: 1 });
    start.show({ status: "started" });
    return app;
  }) as Effect.Effect<
    App,
    WebGL2Error | WebGPUError | WasmError | DownloadError | AssetLoadError | Error,
    Exclude<R, Scope.Scope | Platform>
  >;

  const startup = blocked ? Effect.raceFirst(inner, Deferred.await(blocked)) : inner;
  return yield* startup.pipe(
    Effect.onInterrupt(() => Effect.sync(() => files.end())),
    Effect.catchTags(
      {
        WebGL2Error: (error) =>
          reportStartError(
            error,
            { reason: "graphics", text: start.texts[NO_WEBGL2[error.problem]] },
            true,
          ).pipe(Effect.andThen(Effect.fail(error))),
        WebGPUError: (error) =>
          reportStartError(error, { reason: "graphics", text: start.texts.noWebGPU }, true).pipe(
            Effect.andThen(Effect.fail(error)),
          ),
        WasmError: (error) => {
          const failure = locateWasmError(
            error,
            platform.name,
            platform.wasmSubpackage?.(error.path),
          );
          return reportStartError(failure, problemOf(failure, start.texts), true).pipe(
            Effect.andThen(Effect.fail(failure)),
          );
        },
        DownloadError: (error) =>
          reportStartError(error, downloadProblem(error, start.texts)).pipe(
            Effect.andThen(Effect.fail(error)),
          ),
        AssetLoadError: (error) => {
          const download = downloadErrorIn(error.cause);
          return reportStartError(
            error,
            download
              ? downloadProblem(download, start.texts)
              : { reason: "brokenFile", text: start.texts.brokenFile, detail: error.message },
          ).pipe(Effect.andThen(Effect.fail(error)));
        },
      },
      (error) =>
        reportStartError(error, problemOf(error, start.texts)).pipe(
          Effect.andThen(Effect.fail(error)),
        ),
    ),
    Effect.catchDefect((defect) =>
      reportStartError(defect, problemOf(defect, start.texts)).pipe(
        Effect.andThen(Effect.die(defect)),
      ),
    ),
  );
});

/** Event-driven hosts can stop the clock while hidden and resume without a time jump. */
export function startGameLoop(app: App, { name, clock, lifecycle }: PlatformApi) {
  // SDL delivers focus and quit events only while polling for a requested frame.
  if (name === "native") return startLoop(app, clock);
  let stop: (() => void) | undefined;
  const hide = () => {
    stop?.();
    stop = undefined;
  };
  const show = () => {
    stop ??= startLoop(app, clock);
  };
  if (!lifecycle.hidden) show();
  const offHide = lifecycle.onHide(hide);
  const offShow = lifecycle.onShow(show);
  return () => {
    offShow();
    offHide();
    hide();
  };
}

/** How releases start: the game runs until the page or the mini game is closed. */
export const startGame = Effect.fn("Game.start")(function* (
  game: GameModule,
  options: StartOptions,
  start: Start,
): Effect.fn.Return<void, unknown, Scope.Scope | Platform> {
  const platform = yield* Platform;
  const app = yield* startBehindScreen(start, (on) =>
    createGameApp(game, { ...options, ...on, app: {} }),
  );
  const stop = startGameLoop(app, platform);
  yield* Effect.addFinalizer(() => Effect.sync(stop));
});
