import { buildApp } from "@takten/core";
import { provideScenes, enterScene } from "@takten/scene/runtime";
import { documents, names } from "@project/documents";
import { Soldier, relay } from "../state";
import type { EntityId } from "@takten/ecs";
import { hostWorld, type WorldHostOptions } from "@takten/net";
import { createBundledServer, createRoomManager } from "@takten/server";
import { Config, Effect, Latch, Redacted } from "effect";
import { host, remotePlayers, world } from "../online";
import { bindPlayers } from "./players";
import { relayProjection } from "./projection";
import { headlessPlatform } from "@takten/platform/headless";
import { relayRooms, warmRelay } from "./rooms";

/** Headless projection for an authenticated room transport. The room owner drives the fixed steps. */
export const openRoom = Effect.fn("Frostline.openRoom")(function* (
  seed: number,
  options: WorldHostOptions,
) {
  const builder = host(seed);
  const app = yield* buildApp(builder).pipe(Effect.provide(headlessPlatform(yield* warmRelay())));
  const session = hostWorld(app, { ...options, maxPlayers: remotePlayers + 1, maxSpectators: 0 });
  provideScenes(app, Object.values(documents), { names, resolveAsset: () => 0 });
  enterScene(app, relay);
  const slots = new Map<number, EntityId>();
  app.world.query(Soldier).each((id, actor) => slots.set(actor.slot, id));
  bindPlayers(app, session, slots);
  return { app, session, fingerprint: world.fingerprint };
});
const program = Effect.gen(function* () {
  const verify = process.argv.includes("--verify");
  const ticketSecret = verify
    ? Redacted.make(crypto.randomUUID())
    : yield* Config.Redacted("TICKET_SECRET");
  const ready = yield* Latch.make();
  const trace = Promise.withResolvers<ReturnType<typeof relayProjection>>();
  const options = yield* relayRooms(
    ticketSecret,
    verify
      ? (app) => {
          if (app.stepIndex === 3) trace.resolve(relayProjection(app));
        }
      : undefined,
    () => ready.openUnsafe(),
  );
  const rooms = yield* createRoomManager({ ...options, idleTimeoutMs: Infinity });
  const room = yield* rooms.createRoom({
    roomId: "relay",
    ownerId: "server",
    ...(verify ? { seed: 42 } : { start: "ready", minimumPlayers: 1 }),
  });
  if (verify) {
    yield* rooms.startRoom(room.roomId, "server");
    const projection = yield* Effect.raceFirst(
      Effect.promise(() => trace.promise),
      room.closed.pipe(Effect.flatMap((state) => Effect.fail(new Error(state.closeReason)))),
    );
    yield* rooms.drain();
    process.stdout.write(JSON.stringify(projection) + "\n");
    return;
  }
  const server = yield* createBundledServer({
    rooms,
    hostname: yield* Config.String("HOST").pipe(Config.withDefault("127.0.0.1")),
    port: yield* Config.Int("PORT").pipe(Config.withDefault(0)),
    installSignalHandlers: true,
  });
  process.send?.({ type: "takten:server-ready", url: server.url });
  const start = Effect.gen(function* () {
    while (room.state.phase === "waiting") {
      yield* ready.await;
      ready.closeUnsafe();
      // A disconnect between readiness and the owner's decision leaves the room waiting.
      yield* rooms
        .startRoom(room.roomId, "server")
        .pipe(Effect.catchTag("RoomCapacityError", () => Effect.void));
    }
  });
  yield* Effect.raceFirst(start, room.closed);
  yield* room.closed;
});

if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(program));
}
