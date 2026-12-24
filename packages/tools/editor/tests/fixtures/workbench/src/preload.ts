import { Read } from "@takten/ecs";
import { AssetLoadError, Assets } from "@takten/assets";
import { CurrentApp, type App, type Plugin } from "@takten/core";
import { logger } from "@takten/log";
import { bakedSceneFile, NavigationMesh } from "@takten/navigation";
import type { PlatformApi } from "@takten/platform";
import { currentScene, prepareScene } from "@takten/scene/runtime";
import { Context, Effect, Layer } from "effect";

import { Gate, Run, Stage } from "./components";
import type { Saves } from "./saves";
import { ROOMS } from "./setup";

export interface RoomLoadingApi {
  /**
   * The game stands still unless it is "ready". "offline": the network lost files, and they are tried again by
   * themselves. "stopped": they are not any more, until `tryAgain`.
   */
  readonly state: "ready" | "loading" | "offline" | "stopped";
  /** Call it before the step that may enter the room, because steps cannot wait. */
  waitFor(room: number): void;
  tryAgain(): void;
}
export class RoomLoading extends Context.Service<RoomLoading, RoomLoadingApi>()(
  "@lampwright/RoomLoading",
) {}

const prepare = (app: App, room: number) => prepareScene(app, ROOMS[room] as string);

/** Saves the baking in the step of the switch. Nobody waits for it: without it the room is baked there. */
function loadMesh(app: App, files: PlatformApi, room: number) {
  const file = bakedSceneFile(ROOMS[room] as string);
  return files.fetchText(file).pipe(
    Effect.tap((text) => Effect.sync(() => app.get(NavigationMesh).loadBaked(text))),
    Effect.catch((error) =>
      Effect.sync(() =>
        logger("lampwright").warn("A baked navigation mesh is missing", { file, error }),
      ),
    ),
    Effect.asVoid,
  );
}

function createRoomLoading(app: App): RoomLoadingApi {
  const { failures } = app.get(Assets);
  /** Whether the network took files of the room. `failures` also lists those of the rest of the game. */
  const isOffline = (error: unknown) =>
    error instanceof AssetLoadError &&
    failures().some(
      ({ state, handle }) =>
        state === "stopped" && error.failures.some((failed) => failed.handle === handle),
    );
  let waits = 0;
  let stopped: (() => void)[] = [];
  return {
    get state() {
      if (stopped.length > 0) return "stopped";
      if (waits === 0) return "ready";
      return failures().some(({ state }) => state === "retrying") ? "offline" : "loading";
    },
    waitFor(room) {
      const hold = app.time.hold(0);
      waits++;
      const go = () => {
        waits--;
        hold.release();
      };
      const load = () => {
        app.fork(
          prepare(app, room).pipe(
            Effect.matchEffect({
              onSuccess: () => Effect.sync(go),
              onFailure: (error) =>
                Effect.sync(() => {
                  if (isOffline(error)) stopped.push(load);
                  // Trying again does not help. Without a picture the game goes on, and without a map the switch says so.
                  else go();
                }),
            }),
          ),
        );
      };
      load();
    },
    tryAgain() {
      const loads = stopped;
      stopped = [];
      for (const load of loads) load();
    },
  };
}

/** `wholeGame`: all rooms are there from the start, for runs that do not wait between steps. */
export const preloadPlugin = (
  files: PlatformApi,
  { progress }: Saves,
  wholeGame: boolean,
): Plugin => ({
  name: "lampwright.preload",
  requires: ["assets", "tilemap", "navigation", "ai", "scenes", "lampwright.rooms"],
  build(b) {
    // The room the game starts in is loaded by whoever starts it.
    b.startup((app) => {
      // The sign for waiting has to be there before the network is lost.
      app.get(Assets).texture("flame.png");
      if (wholeGame) {
        for (let room = 0; room < ROOMS.length; room++) {
          app.fork(prepare(app, room).pipe(Effect.ignore));
        }
      }
    });
    b.provide(RoomLoading, {
      backend: "scenes",
      capabilities: { deterministic: false, rollback: false, presentationOnly: true },
      layer: Layer.effect(
        RoomLoading,
        Effect.gen(function* () {
          const app = yield* CurrentApp;
          return wholeGame
            ? { state: "ready", waitFor() {}, tryAgain() {} }
            : createRoomLoading(app);
        }),
      ),
    });
    if (wholeGame) return;

    b.frame("rooms.prepare", (app) => {
      const { world } = app;
      const loading = app.get(RoomLoading);
      const gates = world.query(Read(Gate));
      const [gate] = gates.cursors;
      const gateOpen = () => {
        if (gates.count() === 0) return false;
        gates.seek(0);
        return gate.open;
      };
      const meshes = new Set<number>();
      let visit = -1;
      let prepared = false;
      let opened = false;
      return () => {
        const { switches } = currentScene(world);
        if (switches !== visit) {
          visit = switches;
          prepared = opened = false;
        }
        const { stage, room } = world.resource(Run);
        const next = room + 1;
        if (next >= ROOMS.length) return;
        // All lamps are too far from the gate to walk through it in the frame in which it opens.
        if (!opened && gateOpen()) {
          opened = true;
          loading.waitFor(next);
        }
        // From the title only a save leads there.
        const wanted = stage === Stage.playing || progress.value.reached;
        if (!prepared && wanted) {
          prepared = true;
          // The assets log what failed.
          app.fork(prepare(app, next).pipe(Effect.ignore));
          // The headless platform has no files that a build makes.
          if (!meshes.has(next) && files.name !== "headless") app.fork(loadMesh(app, files, next));
          meshes.add(next);
        }
      };
    });
  },
});
