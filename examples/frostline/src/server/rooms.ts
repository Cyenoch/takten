import { documents, names, navigation3D } from "@project/documents";
import { AudioListener3D } from "@takten/audio/spatial3d";
import { createGameApp } from "@takten/build/runtime";
import { AppBuildError, createApp, type App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { world as network } from "../online";
import { bindControllers, controller, occupancy, roomControls } from "./controls";
import { WasmError } from "@takten/platform";
import { rapier3dWasm } from "@takten/physics3d-rapier";
import { rapier3dIdentity } from "@takten/physics3d-rapier/identity";
import { scenesPlugin } from "@takten/scene/runtime";
import { RoomLoadFailure, warmServerInputs, type PreparedRoomOptions } from "@takten/server";
import { transformPlugin } from "@takten/transform";
import { Effect, type Redacted } from "effect";
import { controls } from "../input";
import { battle } from "../rules";
import { relaySimulation } from "../simulation";
import { entrants, relay, Soldier } from "../state";

export const relayRooms = Effect.fn("Frostline.rooms")(function* (
  ticketSecret: Redacted.Redacted<string>,
  afterStep?: (app: App) => void,
  ready?: () => void,
) {
  const build = import.meta.env.BUILD_ID ?? "dev";
  const headless = yield* warmServerInputs({
    [rapier3dIdentity.module]: {
      kind: "wasm",
      path: rapier3dWasm,
      sha256: rapier3dIdentity.sha256,
    },
  });
  const options: PreparedRoomOptions = {
    mode: "replication",
    maxPlayers: entrants,
    maxSpectators: 0,
    stepRate: 60,
    worldOptions: { rate: 30 },
    ticketSecret,
    headless,
    prepareApp({ roomId, seed, stepRate }) {
      const failure = (stage: RoomLoadFailure["stage"], input: string) =>
        new RoomLoadFailure({ roomId, stage, detail: `${relay} (${build}): ${input}` });
      return createGameApp(
        {
          inputs: [controls.resource, network.authority.resource, occupancy.resource],
          configure: (app, start) =>
            Effect.try({
              try: () =>
                relaySimulation(
                  createApp({ ...app, maxEntities: 1280 })
                    .use(scenesPlugin)
                    .use(transformPlugin)
                    .component(AudioListener3D)
                    .resource(controls.resource, controls.history),
                  start,
                )
                  .use(network.plugin)
                  .use(network.authority.plugin)
                  .use(occupancy.plugin)
                  .use(roomControls)
                  .use(battle("match", controller)),
              catch: () => failure("build", "relay navigation and simulation configuration"),
            }),
        },
        {
          app: { seed, stepRate, deterministic: false, rollback: false },
          documents,
          navigation3D,
          names,
          startScene: relay,
        },
      ).pipe(
        Effect.map(({ app }) => app),
        Effect.mapError((error) => {
          if (error instanceof RoomLoadFailure) return error;
          if (error instanceof WasmError) return failure("platform", rapier3dIdentity.module);
          if (error instanceof AppBuildError) return failure("build", "simulation backends");
          return failure("scene", "layout or required simulation data");
        }),
      );
    },
    bindRoom: (room) =>
      Effect.gen(function* () {
        const { app, roomId } = room;
        const slots = new Map<number, EntityId>();
        app.world.query(Soldier).each((id, soldier) => slots.set(soldier.slot, id));
        const ids: EntityId[] = [];
        for (let slot = 0; slot < entrants; slot++) {
          const id = slots.get(slot);
          if (id === undefined)
            return yield* new RoomLoadFailure({
              roomId,
              stage: "bind",
              detail: `${relay} (${build}): missing Soldier slot ${slot}`,
            });
          ids.push(id);
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => bindControllers(room, ids, ready)),
          (dispose) => Effect.sync(dispose),
        );
        if (afterStep) {
          yield* Effect.acquireRelease(
            Effect.sync(() => app.onAfterStep(() => afterStep(app), { committed: true })),
            (unsubscribe) => Effect.sync(unsubscribe),
          );
        }
      }),
  };
  return options;
});
