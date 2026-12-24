import { documents, names, navigation3D } from "@project/documents";
import { createGameApp } from "@takten/build/runtime";
import { AppBuildError, type App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { bindPlayers } from "./players";
import { host as hostBuilder, world as network } from "../online";
import { occupancy } from "../control";
import { WasmError } from "@takten/platform";
import { rapier3dWasm } from "@takten/physics3d-rapier";
import { rapier3dIdentity } from "@takten/physics3d-rapier/identity";
import { RoomLoadFailure, warmServerInputs, type PreparedRoomOptions } from "@takten/server";
import { Effect, type Redacted } from "effect";
import { controls } from "../input";
import { entrants, relay, relayEntity, Round, Soldier } from "../state";

export const warmRelay = () =>
  warmServerInputs({
    [rapier3dIdentity.module]: {
      kind: "wasm",
      path: rapier3dWasm,
      sha256: rapier3dIdentity.sha256,
    },
  });

export const relayRooms = Effect.fn("Frostline.rooms")(function* (
  ticketSecret: Redacted.Redacted<string>,
  afterStep?: (app: App) => void,
) {
  const build = import.meta.env.BUILD_ID ?? "dev";
  const headless = yield* warmRelay();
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
          configure: (app) =>
            Effect.try({
              try: () => hostBuilder(seed, app),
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
        for (let slot = 0; slot < entrants; slot++) {
          const id = slots.get(slot);
          if (id === undefined)
            return yield* new RoomLoadFailure({
              roomId,
              stage: "bind",
              detail: `${relay} (${build}): missing Soldier slot ${slot}`,
            });
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => bindPlayers(app, room.host, slots, room)),
          (dispose) => Effect.sync(dispose),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            app.onAfterStep(
              () => {
                const phase = app.world.getField(relayEntity(app.world, "player"), Round, "phase");
                if (phase === "victory" || phase === "defeat") room.finishMatch();
                afterStep?.(app);
              },
              { committed: true },
            ),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        );
      }),
  };
  return options;
});
