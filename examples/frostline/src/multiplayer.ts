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
import { buildApp, startLoop, type App } from "@takten/core";
import { joinWorld, type Transport, type WorldClient } from "@takten/net";
import { markSceneOwned } from "@takten/scene/runtime";
import { Platform } from "@takten/platform";
import { Clock, Deferred, Effect } from "effect";
import { client, network as world, type ValleyClient } from "./royale/network";

/** The selected manifest and session belong to this player's scope. */
export const login = Effect.fn("Valley.login")(function* (
  credentials: typeof Login.Type,
  region = roomManifest.regions[0]!.region,
) {
  const directory = yield* makeRoomDirectory(roomManifest, region);
  yield* directory.login(credentials);
  return directory;
});

export const join = Effect.fn("Valley.join")(function* (
  directory: RoomDirectory,
  requestId: string,
  running?: App,
) {
  const platform = yield* Platform;
  const app = running ?? (yield* buildApp(client()));
  if (!running)
    yield* Effect.acquireRelease(
      Effect.sync(() => startLoop(app, platform.clock)),
      (stop) => Effect.sync(stop),
    );
  let room: { session: WorldClient; view: ValleyClient } | undefined;
  let active: RegionalTicket | undefined;
  const departed = yield* Deferred.make<void>();
  yield* Effect.addFinalizer(() => Effect.sync(() => room?.session.leaveRoom()));
  const operation = yield* roomRecovery(
    () =>
      Effect.gen(function* () {
        const request: JoinRequest = active
          ? { kind: "resume", roomId: active.roomId, roomIncarnation: active.roomIncarnation }
          : { kind: "match", requestId, build: world.fingerprint };
        const candidate = yield* directory.open(request, active);
        const { transport, ticket } = candidate;
        const admission = { roomId: ticket.roomId, expectedRoom: ticket };
        const activated = yield* Deferred.make<void, Connection>();
        let stage: "hello" | "baseline" = "hello";
        const socket: Transport = {
          ...transport,
          onClientPhase(phase, seat) {
            transport.onClientPhase?.(phase, seat);
            if (phase === "loading") {
              stage = "baseline";
              if (active) active = ticket;
            }
          },
        };
        const off = transport.onEvent((event) => {
          if (event.type === "close" || event.type === "disconnect")
            Deferred.doneUnsafe(activated, Effect.fail(new Connection({ stage })));
        });
        if (!room) {
          const session = joinWorld(app, {
            clock: platform.clock,
            transport: socket,
            ...admission,
            onSpawn: running ? (id) => markSceneOwned(app.world, id) : undefined,
          });
          room = { session, view: world.bindClient(session) };
          room.session.onClose(() => Deferred.doneUnsafe(departed, Effect.void));
        } else if (room.session.status === "lost")
          room.session.reconnect(socket, { ...admission, resetFence: !active });
        else room.session.switchTransport(socket, admission);
        const unsubscribe = room.session.onEvent((event) => {
          if (event.type === "activated" && room?.session.isActiveTransport(socket)) {
            active = ticket;
            Deferred.doneUnsafe(activated, Effect.void);
          }
        });
        yield* Deferred.await(activated).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              off();
              unsubscribe();
            }),
          ),
        );
        return candidate;
      }),
    () => Effect.map(Clock.currentTimeMillis, (now) => now + 30000),
  );
  const recover = operation.pipe(Effect.provideService(Platform, platform));
  const { ticket } = yield* recover;
  const { session, view } = room!;
  const interrupted = Effect.gen(function* () {
    const signal = yield* Deferred.make<void>();
    const wake = () => Deferred.doneUnsafe(signal, Effect.void);
    const off = session.onEvent((event) => {
      if (event.type === "lost") wake();
    });
    const online = platform.onOnline(wake);
    const show = platform.lifecycle.onShow(wake);
    if (session.status === "lost") wake();
    yield* Deferred.await(signal).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          off();
          online();
          show();
        }),
      ),
    );
  });
  const worker = yield* Effect.forkScoped(
    Effect.forever(interrupted.pipe(Effect.andThen(recover))).pipe(
      Effect.raceFirst(Deferred.await(departed)),
      Effect.onError(() => Effect.sync(() => session.leaveRoom("recovery ended"))),
    ),
  );
  return { app, session, view, ticket, worker, result: () => directory.result(ticket.matchId) };
});
