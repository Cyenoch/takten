import { createPlatformSocketNetTransport } from "@takten/api-client/split";
import type { App } from "@takten/core";
import { joinWorld, type WorldClient } from "@takten/net";
import { Platform, type PlatformApi } from "@takten/platform";
import { markSceneOwned, type SceneContext } from "@takten/scene/runtime";
import {
  Box,
  FocusScope,
  Image,
  Overlay,
  Column,
  Row,
  Show,
  Text,
  UiApi,
  signal,
  type Color,
} from "@takten/ui";
import { Button, TextInput } from "@takten/ui-kit";
import { Clock, Deferred, Effect, Queue, Schema, Scope } from "effect";
import {
  Connection,
  Denied,
  roomRecovery,
  Unavailable,
  type AdmittedRoom,
  type RoomFailure,
} from "@takten/api-client/rooms";
import { subpackages } from "@project/subpackages";
import { legendById, selectedLegend } from "./legends";
import type { ValleyClient } from "./network";
import { roomManifest } from "@project/rooms";
import { Admission, Guest, LobbyView, type LobbyCommand } from "./lobby";
import { ember, glassDark, ice, lime, sunkenBg, textMuted, textPrimary, vermilion } from "./ui";

const Saved = Schema.Struct({
  ...Guest.fields,
  roomId: Schema.Literal("valley"),
  region: Schema.Literal("cn"),
  roomIncarnation: Schema.NonEmptyString,
});
export function sessionKey(
  paired: boolean,
  path = typeof location === "undefined" ? "" : location.pathname,
  query = typeof location === "undefined" ? "" : location.search,
) {
  const peer =
    path.split("/_engine/room-dev/peer/")[1]?.split("/")[0] ||
    (query ? new URLSearchParams(query).get("peer") : null);
  return "suncrest/cn/" + (paired ? "paired/" : "online/") + encodeURIComponent(peer || "local");
}
class Rejected extends Error {
  constructor(
    readonly status: number,
    reason: string,
  ) {
    super(reason);
  }
}
export function onlineLobby<Client extends { checkpoint(): { correction: string } | undefined }>(
  app: App,
  context: SceneContext,
  platform: PlatformApi,
  paired: boolean,
  world: { fingerprint: string; bindClient(session: WorldClient): Client },
  play: (session: WorldClient, client: Client) => void,
  leave: (replay?: boolean) => void,
  onView: (view: "lobby" | "queue") => void,
) {
  const view = signal<LobbyView | undefined>(undefined);
  const message = signal("Signing in…");
  const invite = signal("");
  const playing = signal(false);
  const failed = signal(false);
  const storageKey = sessionKey(paired);
  const region = roomManifest.regions[0]!;
  const origin =
    platform.name === "headless" || platform.name === "web" || paired ? "" : region.apiOrigin;
  const clear = () => platform.storage.remove(storageKey);
  const back = (replay = false) =>
    app.forkEngine(
      clear().pipe(
        Effect.match({
          onFailure: (error) => message.set(error.message),
          onSuccess: () => leave(replay),
        }),
        Effect.forkIn(context.scope),
      ),
    );
  const post = Effect.fn("Suncrest.post")(function* <T>(
    path: string,
    body: unknown,
    schema: Schema.Codec<T, unknown>,
    token?: string,
  ) {
    const response = yield* platform.httpSend({
      redirect: "error",
      method: "POST",
      url: origin + roomManifest.apiPrefix + "/" + path,
      header: {
        "Content-Type": "application/json",
        ...(token && { Authorization: "Bearer " + token }),
      },
      data: JSON.stringify(body),
    });
    if (response.statusCode !== 200) {
      const failure = Schema.decodeUnknownOption(
        Schema.fromJsonString(Schema.Struct({ reason: Schema.String })),
      )(response.data);
      return yield* Effect.fail(
        new Rejected(
          response.statusCode,
          failure._tag === "Some" ? failure.value.reason : "HTTP " + response.statusCode,
        ),
      );
    }
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(response.data);
  });
  let connection: { session: WorldClient; client: Client; roomIncarnation: string } | undefined;
  const run = Effect.gen(function* () {
    const commands = yield* Queue.unbounded<LobbyCommand>();
    const events = yield* Queue.unbounded<"lost" | "activated" | "ended">();
    const wake = () => {
      if (connection?.session.status === "lost") Queue.offerUnsafe(events, "lost");
    };
    context.onCleanup(platform.lifecycle.onShow(wake));
    context.onCleanup(platform.onOnline(wake));
    function send(command: LobbyCommand) {
      Queue.offerUnsafe(commands, command);
    }
    const button = (
      label: string | (() => string),
      onPress: () => void,
      disabled?: () => boolean,
      accent?: Color,
    ) =>
      Row(
        {
          role: "button",
          focusable: () => !(disabled?.() ?? false),
          disabled,
          label,
          paddingX: 16,
          paddingY: 8,
          align: "center",
          justify: "center",
          background: () => accent ?? glassDark,
          borderWidth: 1,
          borderColor: () => (accent ? accent : "#ffffff2c"),
          opacity: () => (disabled?.() ? 0.42 : 1),
          opacityMode: "cascade",
          hoverStyle: { scale: 1.03 },
          pressStyle: { scale: 0.97 },
          transition: { duration: 0.12, ease: "cubicOut" },
          onPress,
        },
        Text(label, {
          fontSize: 12,
          fontWeight: "bold",
          italic: true,
          letterSpacing: 1.0,
          color: () => (accent ? "#ffffff" : textPrimary),
          textWrap: "none",
        }),
      );
    context.onCleanup(
      app.get(UiApi).mount(() =>
        Overlay(
          () => !playing() || !!message(),
          () =>
            FocusScope(
              {
                role: "dialog",
                hit: "block",
                position: "absolute",
                inset: 0,
                align: "center",
                justify: "center",
                exit: false,
              },
              [
                Box({
                  position: "absolute",
                  inset: 0,
                  background: "#05080cd4",
                  backdropBlur: 10,
                }),
                Column(
                  {
                    minWidth: 440,
                    gap: 14,
                    align: "center",
                    padding: 24,
                    background: glassDark,
                    borderWidth: 1,
                    borderColor: "#ffffff36",
                  },
                  [
                    Row({ width: "100%", justify: "between", align: "center", gap: 12 }, [
                      Row({ gap: 10, align: "center" }, [
                        Box(
                          {
                            width: 44,
                            height: 44,
                            background: sunkenBg,
                            borderWidth: 1.5,
                            borderColor: () => legendById(selectedLegend()).accent,
                            overflow: "hidden",
                          },
                          Image({
                            src: () => legendById(selectedLegend()).portrait,
                            width: 44,
                            height: 44,
                            fit: "cover",
                          }),
                        ),
                        Column({ gap: 2 }, [
                          Text("ONLINE DEPLOYMENT", {
                            fontSize: 10,
                            fontWeight: "bold",
                            color: vermilion,
                            letterSpacing: 1.4,
                          }),
                          Text(() => legendById(selectedLegend()).name, {
                            fontSize: 18,
                            fontWeight: "bold",
                            italic: true,
                            color: textPrimary,
                          }),
                        ]),
                      ]),
                      Text(message, { fontWeight: "bold", fontSize: 14, color: ice }),
                    ]),
                    Show(failed, () => button("Return to Lobby / 返回大厅", () => back())),
                    Show(
                      () => !!view() && !playing() && !failed(),
                      () => {
                        const current = () => view()!;
                        const leader = () => current().leader === current().playerId;
                        const action = (kind: "ready" | "unready" | "leave" | "queue" | "cancel") =>
                          send({ kind, revision: current().revision });
                        const ready = () => current().ready.includes(current().playerId);
                        return [
                          Show(
                            () => !current().requestId,
                            () => [
                              Row({ gap: 8 }, [
                                button(
                                  "Solo",
                                  () => send({ kind: "select", mode: "solo" }),
                                  () =>
                                    !leader() ||
                                    current().members.length === 2 ||
                                    current().mode === "solo",
                                ),
                                button(
                                  "Duos",
                                  () => send({ kind: "select", mode: "duos" }),
                                  () => !leader() || current().mode === "duos",
                                ),
                                Show(
                                  () => current().mode !== "solo" && current().members.length === 1,
                                  () =>
                                    button(
                                      () =>
                                        current().mode === "duos_no_fill" ? "Fill" : "No-Fill",
                                      () =>
                                        send({
                                          kind: "select",
                                          mode: current().mode === "duos" ? "duos_no_fill" : "duos",
                                        }),
                                    ),
                                ),
                              ]),
                              Show(
                                () => current().mode === "duos" && current().members.length === 1,
                                () => [
                                  Text(() => "Your ID  " + current().playerId, {
                                    fontSize: 12,
                                    color: textMuted,
                                  }),
                                  Row({ gap: 8 }, [
                                    TextInput({
                                      value: invite,
                                      width: 280,
                                      placeholder: "Partner ID",
                                      maxLength: 36,
                                    }),
                                    button("Invite", () =>
                                      send({ kind: "invite", guest: invite() }),
                                    ),
                                  ]),
                                ],
                              ),
                              Show(
                                () => !!current().invitation,
                                () =>
                                  button(
                                    () => "Join " + current().invitation,
                                    () => send({ kind: "accept", leader: current().invitation! }),
                                    undefined,
                                    ice,
                                  ),
                              ),
                              Row({ gap: 8 }, [
                                button(
                                  () => (ready() ? "Unready" : "Ready"),
                                  () => action(ready() ? "unready" : "ready"),
                                  undefined,
                                  ready() ? undefined : lime,
                                ),
                                Show(leader, () =>
                                  button(
                                    "Queue",
                                    () => action("queue"),
                                    () => current().ready.length !== current().members.length,
                                    ember,
                                  ),
                                ),
                                Show(
                                  () => current().members.length === 2,
                                  () => button("Leave", () => action("leave")),
                                ),
                              ]),
                            ],
                          ),
                          Show(
                            () => !!current().requestId,
                            () => button("Cancel", () => action("cancel")),
                          ),
                        ];
                      },
                    ),
                  ],
                ),
              ],
            ),
        ),
      ),
    );
    const raw = yield* platform.storage.get(storageKey);
    const saved = raw ? Schema.decodeUnknownOption(Schema.fromJsonString(Saved))(raw) : undefined;
    if (raw && saved?._tag !== "Some") yield* clear();
    const authenticate = () =>
      post(
        "session",
        {
          build: import.meta.env.BUILD_ID ?? "dev",
          region: region.region,
          fingerprint: world.fingerprint,
        },
        Guest,
      );
    let guest = saved?._tag === "Some" ? saved.value : yield* authenticate();
    const savedRoom = saved?._tag === "Some" ? saved.value.roomIncarnation : undefined;
    const update = (cmd: LobbyCommand) => post("lobby", cmd, LobbyView, guest.token);
    const connect = Effect.fn("Suncrest.connect")(function* (
      requestId?: string,
    ): Effect.fn.Return<AdmittedRoom, RoomFailure, Scope.Scope> {
      const incarnation = requestId ? undefined : (connection?.roomIncarnation ?? savedRoom);
      const ticket = yield* post(
        requestId ? "matches" : "rooms/valley/resume",
        requestId ? { requestId } : { roomIncarnation: incarnation },
        Admission,
        guest.token,
      ).pipe(
        Effect.mapError((error): RoomFailure => {
          if (error instanceof Rejected) {
            if (error.status === 401) return new Denied({ reason: "session" });
            if (error.status === 429 || error.status >= 500)
              return new Unavailable({ retryAfterMs: 250 });
            return new Denied({ reason: "expired" });
          }
          return error._tag === "SchemaError"
            ? new Denied({ reason: "version" })
            : new Connection({ stage: "http" });
        }),
      );
      if (
        ticket.roomId !== "valley" ||
        ticket.region !== region.region ||
        (incarnation && ticket.roomIncarnation !== incarnation)
      )
        return yield* new Denied({ reason: "expired" });
      const endpoint = yield* Effect.try({
        try: () => new URL(ticket.wsUrl),
        catch: () => new Denied({ reason: "region" }),
      });
      if (
        !["ws:", "wss:"].includes(endpoint.protocol) ||
        (origin && !region.allowedRoomOrigins.some((allowed) => allowed === endpoint.origin))
      )
        return yield* new Denied({ reason: "region" });
      const socket = yield* platform
        .connectSocket(ticket.wsUrl, { protocols: ["ticket." + ticket.ticket, "takten.v1"] })
        .pipe(Effect.mapError(() => new Connection({ stage: "upgrade" })));
      const transport = createPlatformSocketNetTransport(socket);
      yield* Effect.addFinalizer(() => Effect.sync(() => transport.close()));
      const admission = { roomId: ticket.roomId, expectedRoom: ticket };
      const activated = yield* Deferred.make<void, Connection>();
      if (!connection) {
        const session = joinWorld(app, {
          ...admission,
          clock: platform.clock,
          transport,
          onSpawn: (id) => markSceneOwned(app.world, id),
        });
        const client = world.bindClient(session);
        connection = { session, client, roomIncarnation: ticket.roomIncarnation };
        session.onEvent((event) => {
          if (connection?.session !== session) return;
          if (event.type === "lost") Queue.offerUnsafe(events, "lost");
          if (event.type !== "activated") return;
          const ended = client.checkpoint()?.correction === "death";
          Queue.offerUnsafe(events, ended ? "ended" : "activated");
        });
      } else connection.session.reconnect(transport, admission);
      if (!requestId) {
        const session = connection.session;
        const off = session.onEvent((event) => {
          if (event.type === "activated" && session.isActiveTransport(transport))
            Deferred.doneUnsafe(activated, Effect.void);
          if (event.type === "lost")
            Deferred.doneUnsafe(activated, Effect.fail(new Connection({ stage: "baseline" })));
        });
        if (session.status === "lost") {
          off();
          return yield* new Connection({ stage: "hello" });
        }
        yield* Deferred.await(activated).pipe(Effect.ensuring(Effect.sync(off)));
      }
      return { ticket, transport };
    });
    let attempts = 0;
    const recover = yield* roomRecovery(
      () => {
        message.set("Reconnecting to live match… / 正在重连对局… " + ++attempts);
        return connect();
      },
      () => Effect.map(Clock.currentTimeMillis, (t) => t + 30000),
    );
    const restore = Effect.fnUntraced(function* (fromStorage = false) {
      attempts = 0;
      const result = yield* Effect.result(recover.pipe(Effect.provideService(Platform, platform)));
      if (result._tag === "Success") return true;
      connection?.session.close();
      connection = undefined;
      yield* clear();
      if (fromStorage && result.failure._tag === "Denied" && result.failure.reason === "session") {
        guest = yield* authenticate();
        return false;
      }
      return yield* Effect.fail(
        new Error("Match ended or recovery expired / 对局已结束或重连超时"),
      );
    });
    const activate = Effect.fnUntraced(function* (ended: boolean) {
      if (!connection) return;
      if (ended) yield* clear();
      else
        yield* platform.storage.set(
          storageKey,
          JSON.stringify({
            token: guest.token,
            playerId: guest.playerId,
            roomId: "valley",
            roomIncarnation: connection.roomIncarnation,
            region: region.region,
          }),
        );
      if (!playing.peek()) play(connection.session, connection.client);
      playing.set(true);
      message.set("");
    });
    if (savedRoom && (yield* restore(true))) {
      yield* activate(connection?.client.checkpoint()?.correction === "death");
    }
    if (!playing.peek()) {
      let state = yield* update({ kind: "status" });
      if (paired && !state.requestId) {
        state = yield* update({ kind: "ready", revision: state.revision });
        state = yield* update({ kind: "queue", revision: state.revision });
      }
      const releasePending = Effect.fn("Suncrest.releasePending")(function* (requestId: string) {
        const current = yield* update({ kind: "status" });
        if (current.requestId !== requestId) return current;
        return yield* update({ kind: "cancel", revision: current.revision });
      });
      while (!playing.peek()) {
        onView(state.requestId ? "queue" : "lobby");
        view.set(state);
        message.set(
          state.reason ??
            (state.requestId
              ? state.seconds
                ? "Finding players · " + state.seconds + " s"
                : "Loading…"
              : (state.mode === "solo"
                  ? "Solo"
                  : state.mode === "duos"
                    ? "Duos"
                    : "Duos · No-Fill") +
                "   " +
                state.ready.length +
                " / " +
                state.members.length +
                " ready"),
        );
        if (state.requestId && !connection) {
          const pending = yield* Effect.result(connect(state.requestId));
          if (pending._tag === "Failure") {
            message.set(pending.failure.message);
            state = yield* releasePending(state.requestId);
            continue;
          }
        }
        const cmd = yield* Effect.raceFirst(
          Queue.take(events),
          Effect.raceFirst(
            Queue.take(commands),
            Effect.as(Effect.sleep(500), { kind: "status" } as const),
          ),
        );
        if (cmd === "activated" || cmd === "ended") {
          yield* activate(cmd === "ended");
          break;
        }
        const lost = connection?.session.status === "lost" && state.requestId;
        const result = yield* Effect.result(
          lost ? releasePending(lost) : update(cmd === "lost" ? { kind: "status" } : cmd),
        );
        if (playing.peek()) break;
        if (result._tag === "Failure") {
          if (result.failure instanceof Rejected && result.failure.message === "Roster locked") {
            // The server can freeze this seat before its first baseline reaches the client.
            if (!connection) return yield* Effect.fail(result.failure);
            if (connection.session.status === "lost") {
              yield* restore();
              yield* activate(connection.client.checkpoint()?.correction === "death");
              break;
            }
            state = { ...state, seconds: 0 };
            continue;
          }
          message.set(result.failure.message);
          yield* Effect.sleep(1000);
          continue;
        }
        state = result.success;
        if ((lost || !state.requestId) && connection) {
          connection.session.close();
          connection = undefined;
        }
      }
    }
    while (true) {
      const event = yield* Queue.take(events);
      if (event === "ended") {
        yield* clear();
        return;
      }
      if (event === "lost" && connection?.session.status === "lost") {
        yield* restore();
        message.set("");
      }
    }
  });
  context.onCleanup(() => connection?.session.close());
  app.forkEngine(
    run.pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          message.set(error.message);
          failed.set(true);
        }),
      ),
      Scope.provide(context.scope),
      Effect.forkIn(context.scope),
    ),
  );
  return back;
}

/** The standalone regional server uses the generated Rooms API. Development
 * parties are admitted through the lobby above. Both drive the same game App. */
export function regionalMatch(
  app: App,
  context: SceneContext,
  platform: PlatformApi,
  play: (session: WorldClient, view: ValleyClient) => void,
  leave: () => void,
) {
  const status = signal("Finding players… / 正在匹配…");
  context.onCleanup(
    app.get(UiApi).mount(() =>
      Overlay(
        () => !!status(),
        () =>
          FocusScope(
            {
              role: "dialog",
              hit: "block",
              exit: false,
              background: "#05080cd8",
              backdropBlur: 10,
              position: "absolute",
              inset: 0,
              align: "center",
              justify: "center",
              gap: 16,
            },
            Column(
              {
                padding: 24,
                gap: 16,
                align: "center",
                background: glassDark,
                borderWidth: 1,
                borderColor: "#ffffff36",
              },
              [
                Text("REGIONAL MATCHMAKING", {
                  fontSize: 12,
                  fontWeight: "bold",
                  color: vermilion,
                  letterSpacing: 1.6,
                }),
                Text(status, { fontSize: 18, fontWeight: "bold", color: textPrimary }),
                Button(
                  { label: "Return to Lobby", onPress: leave },
                  Text("Return to Lobby / 返回大厅"),
                ),
              ],
            ),
          ),
      ),
    ),
  );
  const start = Effect.gen(function* () {
    yield* platform.loadSubpackage("multiplayer");
    const { login, join } = subpackages.multiplayer;
    const directory = yield* login({ provider: "guest" });
    const { session, view } = yield* join(directory, "valley", app);
    status.set("");
    play(session, view);
    context.onCleanup(
      session.onEvent((event) => {
        if (event.type === "lost") status.set("Reconnecting… / 正在重连…");
        if (event.type === "activated") status.set("");
      }),
    );
    context.onCleanup(
      session.onClose(() => {
        if (view.checkpoint()?.correction !== "death") status.set("Match closed / 对局已结束");
      }),
    );
  });
  app.forkEngine(
    start.pipe(
      Effect.provideService(Platform, platform),
      Scope.provide(context.scope),
      Effect.catch((error) => Effect.sync(() => status.set(error.message))),
      Effect.forkIn(context.scope),
    ),
  );
}
