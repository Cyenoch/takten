import { createBundledServer, createRoomManager } from "@takten/server";
import { Config, Effect, Redacted } from "effect";
import { relayProjection } from "./projection";
import { relayRooms } from "./rooms";

const program = Effect.gen(function* () {
  const verify = process.argv.includes("--verify");
  const ticketSecret = verify
    ? Redacted.make(crypto.randomUUID())
    : yield* Config.Redacted("TICKET_SECRET");
  const trace = Promise.withResolvers<ReturnType<typeof relayProjection>>();
  const options = yield* relayRooms(
    ticketSecret,
    verify
      ? (app) => {
          if (app.stepIndex === 3) trace.resolve(relayProjection(app));
        }
      : undefined,
  );
  const rooms = yield* createRoomManager({ ...options, idleTimeoutMs: Infinity });
  const room = yield* rooms.createRoom({
    roomId: "relay",
    ownerId: "server",
    autoStartAtPlayers: 1,
    ...(verify && { seed: 42 }),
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
  yield* room.closed;
});

await Effect.runPromise(Effect.scoped(program));
