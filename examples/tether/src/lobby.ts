import { CurrentApp, type App, type Plugin } from "@takten/core";
import {
  autoReconnect,
  badConnection,
  CONNECTION_TOO_SLOW,
  hostGame,
  joinGame,
  relayTransport,
  type Session,
  type Transport,
} from "@takten/net";
import type { PlatformApi } from "@takten/platform";
import { signal, type ReadSignal } from "@takten/ui";
import { Context, Deferred, Effect, Exit, FiberHandle, Layer, Option, Schedule } from "effect";

import { controlsForOne, controlsForTwo } from "./actions";
import type { Launch } from "./launch";
import { enterMatch, leaveMatch } from "./match";

const RECONNECT_SCHEDULE = Schedule.max([Schedule.spaced("1500 millis"), Schedule.recurs(20)]);
const ROOM_KEY = "tether.room";
/** Sent when a player ends the game, which is no reason to try again. */
const LEFT = "left";

export type Page = "menu" | "connecting" | "game";
/** `reconnecting`: this machine is offline and tries to come back. */
export type Link = "local" | "online" | "reconnecting";

export interface LobbyApi {
  readonly page: ReadSignal<Page>;
  readonly link: ReadSignal<Link>;
  /** The code the other player needs; "" on one device. */
  readonly room: ReadSignal<string>;
  /** Why the player is back in the menu, or "". */
  readonly problem: ReadSignal<string>;
  /** The room joined last, so that a reloaded page can return to it. */
  readonly lastRoom: ReadSignal<string>;
  /** The seat of the player at this machine; undefined with both on one device. */
  readonly seat: number | undefined;
  readonly session: Session | undefined;
  playLocal(): void;
  create(): void;
  join(room: string): void;
  leave(): void;
  /** Cuts the connection as a dead network would, for trying out what happens. */
  cutConnection(): void;
}

export class Lobby extends Context.Service<Lobby, LobbyApi>()("@tether/Lobby") {}

/** Starts and ends matches: on this device, as a host, or as the client of one. */
export function lobbyPlugin(platform: PlatformApi, launch: Launch): Plugin {
  return {
    name: "tether.lobby",
    requires: ["tether.match"],
    build(b) {
      b.provide(Lobby, {
        backend: "relay",
        capabilities: { deterministic: false, rollback: false, presentationOnly: true },
        layer: Layer.effect(
          Lobby,
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const savedRoom = yield* Effect.option(platform.storage.get(ROOM_KEY));
            const sessionHandle = yield* FiberHandle.make();
            return createLobby(
              app,
              platform,
              launch,
              Option.getOrElse(savedRoom, () => null) ?? "",
              sessionHandle,
            );
          }),
        ),
      });
    },
  };
}

function createLobby(
  app: App,
  platform: PlatformApi,
  launch: Launch,
  initialRoom: string,
  sessionHandle: FiberHandle.FiberHandle,
): LobbyApi {
  const page = signal<Page>("menu");
  const link = signal<Link>("local");
  const room = signal("");
  const problem = signal("");
  const lastRoom = signal(initialRoom);
  let session: Session | undefined;
  let transport: Transport | undefined;

  const connectTransport = (join?: string) =>
    relayTransport(platform, {
      url: launch.relayUrl,
      ...(join === undefined ? { onRoom: opened } : { join }),
    }).pipe(
      Effect.map((relay) => {
        const wrapped = launch.network
          ? badConnection(relay, { clock: platform.clock, ...launch.network })
          : relay;
        transport = wrapped;
        return wrapped;
      }),
    );

  const opened = (code: string) => {
    room.set(code);
    page.set("game");
  };

  const toMenu = (why: string) => {
    const ended = session;
    session = undefined;
    transport = undefined;
    ended?.close(LEFT);
    app.fork(FiberHandle.clear(sessionHandle));
    leaveMatch(app);
    room.set("");
    link.set("local");
    problem.set(why);
    page.set("menu");
  };

  const begin = (next: Session, onClosed: () => void) => {
    session = next;
    link.set("online");
    problem.set("");
    page.set("connecting");
    next.onEvent((event) => {
      if (event.type !== "close") return;
      onClosed();
      if (session === next) toMenu(event.reason);
    });
  };

  return {
    page,
    link,
    room,
    problem,
    lastRoom,
    get seat() {
      return session?.seat;
    },
    get session() {
      return session;
    },
    playLocal() {
      controlsForTwo(app);
      enterMatch(app, "local");
      link.set("local");
      problem.set("");
      page.set("game");
    },
    create() {
      const prev = session;
      session = undefined;
      transport = undefined;
      prev?.close(LEFT);
      controlsForOne(app);
      enterMatch(app, "online");
      link.set("online");
      problem.set("");
      page.set("connecting");
      app.fork(
        FiberHandle.run(
          sessionHandle,
          Effect.gen(function* () {
            const initial = yield* connectTransport();
            const host = yield* hostGame(app, { transport: initial, clock: platform.clock });
            const closed = yield* Deferred.make<void>();
            begin(host, () => Deferred.doneUnsafe(closed, Exit.void));
            yield* Deferred.await(closed);
          }).pipe(
            Effect.scoped,
            Effect.catch((error) =>
              Effect.sync(() => toMenu(error instanceof Error ? error.message : String(error))),
            ),
          ),
        ),
      );
    },
    join(code) {
      const prev = session;
      session = undefined;
      transport = undefined;
      prev?.close(LEFT);
      controlsForOne(app);
      link.set("online");
      problem.set("");
      page.set("connecting");
      app.fork(
        FiberHandle.run(
          sessionHandle,
          Effect.gen(function* () {
            const initial = yield* connectTransport(code);
            const client = yield* joinGame(app, { transport: initial, clock: platform.clock });
            const closed = yield* Deferred.make<void>();
            begin(client, () => Deferred.doneUnsafe(closed, Exit.void));
            let joinedOnce = false;
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                client.onEvent((event) => {
                  if (event.type !== "start") return;
                  joinedOnce = true;
                  lastRoom.set(code);
                  app.fork(platform.storage.set(ROOM_KEY, code).pipe(Effect.ignore));
                  link.set("online");
                  opened(code);
                }),
              ),
              (unsubscribe) => Effect.sync(unsubscribe),
            );
            yield* autoReconnect(client, {
              connect: connectTransport(code),
              schedule: RECONNECT_SCHEDULE,
              shouldRetry: (reason) =>
                joinedOnce && reason !== LEFT && reason !== CONNECTION_TOO_SLOW,
              onState(state) {
                if (session !== client) return;
                if (state.phase === "reconnecting") {
                  link.set("reconnecting");
                } else if (state.phase === "reconnected") {
                  link.set("online");
                } else if (state.phase === "exhausted") {
                  toMenu(state.reason === LEFT ? "The other player ended the game." : state.reason);
                }
              },
            }).pipe(Effect.forkScoped);
            yield* Deferred.await(closed);
          }).pipe(
            Effect.scoped,
            Effect.catch((error) =>
              Effect.sync(() => toMenu(error instanceof Error ? error.message : String(error))),
            ),
          ),
        ),
      );
    },
    leave: () => toMenu(""),
    cutConnection: () => transport?.close("cut"),
  };
}
