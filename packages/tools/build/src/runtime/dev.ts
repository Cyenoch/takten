import type { App } from "@takten/core";
import { Platform, PlatformError, type PlatformApi, type PlatformSocket } from "@takten/platform";
import { createRecorder, recordingToBytes } from "@takten/replay";
import { Effect, Schema, type Scope } from "effect";

import {
  createGameApp,
  resolveGameLaunch,
  type GameModule,
  type StartOptions,
} from "./createGameApp";
import { goOnWith, hotPage, keptRun } from "./hotReload";
import { movieTiming } from "./movie";
import { exposeDeviceCapture, deviceStart } from "./deviceCapture";
import { Debug } from "@takten/debug";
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
    const movie = query.get("movie");
    const timing =
      movie === null
        ? undefined
        : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(movieTiming))(movie);
    return yield* play(
      game,
      start,
      hashes,
      seed === null ? undefined : Number(seed),
      timing,
      query.has("debug") ? location.href : undefined,
    );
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
          ...(query.has("debug") ? deviceStart(start, platform) : start),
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
    if (app.tryGet(Debug))
      yield* exposeDeviceCapture(
        {
          app,
          launch,
          revision: hashes.revision,
          ...(hashes.spriteGenerations && { spriteGenerations: hashes.spriteGenerations }),
          host: platform.name,
          now: () => platform.clock.now(),
          recording: () => recorder.recording(),
        },
        platform,
      );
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

/** Keep observation tied to the exact transport, including across reconnects. */
export function withRoomObservation(platform: PlatformApi): PlatformApi {
  const room = (
    globalThis as typeof globalThis & {
      __taktenRoomView?: {
        headers(url: string): Readonly<Record<string, string>> | undefined;
        admission(url: string): ((status: number) => void) | undefined;
        settled(roomIncarnation: string): void;
        request(
          phase: "waiting" | "cancelled",
          key: string,
          done: (answer: "ready" | "mismatch" | { reason: string }) => void,
        ): (() => void) | undefined;
        open(url: string):
          | {
              url: string;
              phase: NonNullable<PlatformSocket["onClientPhase"]>;
              event: (event: import("@takten/platform").SocketEvent) => void;
            }
          | undefined;
      };
    }
  ).__taktenRoomView;
  const development = Object.assign(Object.create(platform) as PlatformApi, {
    developmentOrigin: location.origin,
  });
  if (!room) return development;
  const connectSocket: PlatformApi["connectSocket"] = (url, options) =>
    Effect.gen(function* () {
      const view = room.open(url);
      const socket = yield* platform.connectSocket(view?.url ?? url, options);
      if (!view) return socket;
      socket.onEvent(view.event);
      return Object.assign(socket, { onClientPhase: view.phase });
    });
  const httpSend: PlatformApi["httpSend"] = (request) => {
    const headers = room.headers(request.url);
    if (!headers) return platform.httpSend(request);
    const response = platform.httpSend({ ...request, header: { ...request.header, ...headers } });
    const admission = request.method === "POST" && room.admission(request.url);
    if (!admission) return response;
    return response.pipe(
      Effect.tap((response) => Effect.sync(() => admission(response.statusCode))),
      Effect.tapError(() => Effect.sync(() => admission(0))),
    );
  };
  const request = (phase: "waiting" | "cancelled", key: string) =>
    Effect.callback<"ready" | "mismatch", PlatformError>((resume) => {
      const stop = room.request(phase, key, (answer) =>
        resume(
          typeof answer === "string"
            ? Effect.succeed(answer)
            : Effect.fail(new PlatformError({ detail: answer.reason })),
        ),
      );
      return stop && Effect.sync(stop);
    });
  const roomPlaytest: NonNullable<PlatformApi["roomPlaytest"]> = {
    cancelled: (roomIncarnation) => Effect.asVoid(request("cancelled", roomIncarnation)),
    settled: room.settled,
    nextRound: (pool) => request("waiting", pool),
  };
  return Object.assign(development, { connectSocket, httpSend, roomPlaytest });
}
