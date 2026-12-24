import { roomManifest } from "@project/rooms";
import {
  Connection,
  makeRoomDirectory,
  roomRecovery,
  type Login,
  type RegionalTicket,
  type RoomDirectory,
  type JoinRequest,
} from "@takten/api-client/rooms";
import { buildApp, startLoop } from "@takten/core";
import { joinWorld, type RoomFence, type Transport, type WorldClient } from "@takten/net";
import { Platform } from "@takten/platform";
import { Clock, Effect } from "effect";
import { client, world } from "./online";

/** The selected manifest and session belong to this player's scope. */
export const login = Effect.fn("Relay.login")(function* (
  credentials: typeof Login.Type,
  region = roomManifest.regions[0]!.region,
) {
  const directory = yield* makeRoomDirectory(roomManifest, region);
  yield* directory.login(credentials);
  return directory;
});

export const join = Effect.fn("Relay.join")(function* (
  directory: RoomDirectory,
  requestId: string,
) {
  const platform = yield* Platform;
  const app = yield* buildApp(client());
  yield* Effect.acquireRelease(
    Effect.sync(() => startLoop(app, platform.clock)),
    (stop) => Effect.sync(stop),
  );
  let session: WorldClient | undefined;
  let view: ReturnType<typeof world.bindClient> | undefined;
  let active: RegionalTicket | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => session?.leaveRoom()));
  const operation = yield* roomRecovery(
    () =>
      Effect.gen(function* () {
        const request: JoinRequest = active
          ? { kind: "resume", roomId: active.roomId, roomIncarnation: active.roomIncarnation }
          : { kind: "match", requestId, build: world.fingerprint };
        const fence: RoomFence | undefined = active;
        const candidate = yield* directory.open(request, fence);
        const { transport, ticket } = candidate;
        yield* Effect.callback<void, Connection>((resume) => {
          let stage: "hello" | "baseline" = "hello";
          const socket: Transport = {
            ...transport,
            onClientPhase(phase, seat) {
              transport.onClientPhase?.(phase, seat);
              if (phase === "loading") {
                stage = "baseline";
                active = ticket;
              }
              if (phase === "playing") {
                off();
                resume(Effect.void);
              }
            },
          };
          const off = transport.onEvent((event) => {
            if (event.type === "close" || event.type === "disconnect") {
              off();
              resume(Effect.fail(new Connection({ stage })));
            }
          });
          if (!session) {
            session = joinWorld(app, {
              clock: platform.clock,
              transport: socket,
              roomId: ticket.roomId,
              activeRoomFence: ticket,
            });
            view = world.bindClient(session);
          } else if (session.status === "lost")
            session.reconnect(socket, { roomId: ticket.roomId, resetFence: !active });
          else session.switchTransport(socket, { roomId: ticket.roomId });
          return Effect.sync(off);
        });
        return candidate;
      }),
    () => Effect.map(Clock.currentTimeMillis, (now) => now + 30000),
  );
  const recover = operation.pipe(Effect.provideService(Platform, platform));
  const { ticket } = yield* recover;
  return {
    app,
    session: session!,
    view: view!,
    ticket,
    recover,
    result: () => directory.result(ticket.matchId),
  };
});
