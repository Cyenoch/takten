import { buildApp } from "@takten/core";
import { hostWorld, type WorldHostOptions } from "@takten/net";
import { createBundledServer, createRoomManager } from "@takten/server";
import { Config, Effect, Redacted } from "effect";
import { host, remotePlayers, states, world } from "../online";
import { Action, advance, checkpoint, events, Pose } from "../prediction";
import { sight, weapons } from "../state";
import { relayProjection } from "./projection";
import { relayRooms } from "./rooms";

/** Headless projection for an authenticated room transport. The room owner drives the fixed steps. */
export const openRoom = Effect.fn("Frostline.openRoom")(function* (
  seed: number,
  options: WorldHostOptions,
) {
  const builder = host(seed);
  builder.system("update", "online.advance", (app) => () => {
    for (let seat = 1; seat <= remotePlayers; seat++) {
      const { input } = world.authority.read(app.world, seat);
      if (input.kind === "inactive") continue;
      const actor = actors[seat - 1]!;
      const frame =
        input.kind === "command"
          ? input.frame
          : {
              command: input.held,
              controlGen: 0,
              inputSeq: input.inputSeq,
              viewTick: app.stepIndex,
              viewFraction: 0,
            };
      const next = advance(read(seat), frame, app.stepDt);
      if (frame.command.buttons & 2) {
        const accepted = next.stock[0]! > 0;
        if (accepted) next.stock[0] = next.stock[0]! - 1;
        session.send(
          events[0],
          { action: 1, result: accepted ? 0 : 1, reason: accepted ? 0 : 1, objectId: 0 },
          seat,
          { actorId: actor.actorId, controlGen: frame.controlGen, inputSeq: frame.inputSeq },
        );
      }
      checkpoint.encode(next, actor.row);
      app.world.set(actor.eid, Pose, {
        x: next.x,
        z: next.z,
        vx: next.vx,
        vz: next.vz,
        yaw: next.yaw,
      });
    }
  });
  const app = yield* buildApp(builder);
  const session = hostWorld(app, { ...options, maxPlayers: remotePlayers + 1, maxSpectators: 0 });
  const actors = Array.from({ length: remotePlayers }, (_, slot) => {
    const eid = app.world.spawn();
    const size = checkpoint.byteLength;
    const row = app.world.rawResource(states).subarray(slot * size, (slot + 1) * size);
    const state = checkpoint.substitute();
    state.x = slot * 2;
    state.stock = [
      weapons.rifle.magazine,
      weapons.scatter.magazine,
      weapons.marksman.magazine,
      0,
      0,
      0,
    ];
    checkpoint.encode(state, row);
    app.world.add(eid, Pose, { x: state.x });
    app.world.add(eid, Action, { slot, flags: 1 });
    return { eid, actorId: session.share(eid), row };
  });
  function read(seat: number) {
    const result = checkpoint.decode(actors[seat - 1]!.row);
    if (result.kind === "malformed")
      throw new Error("Invalid checkpoint for seat " + seat + " at " + result.field);
    return result.value;
  }
  world.bindHost(session, {
    readSelf: (seat) => ({ actorId: actors[seat - 1]!.actorId, state: read(seat) }),
    priority(id, seat) {
      const self = actors[seat - 1]!.eid;
      const dx = app.world.getField(id, Pose, "x") - app.world.getField(self, Pose, "x");
      const dz = app.world.getField(id, Pose, "z") - app.world.getField(self, Pose, "z");
      return dx * dx + dz * dz <= sight * sight ? "near" : "hidden";
    },
    // The authority plugin already wrote the resolved row before this hook.
    consume() {},
  });
  return { app, session, fingerprint: world.fingerprint };
});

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

if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(program));
}
