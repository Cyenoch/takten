import { createBundledServer, createRoomManager } from "@takten/server";
import { Config, Effect, Latch, Redacted } from "effect";
import { relayProjection } from "./projection";
import { relayRooms } from "./rooms";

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
