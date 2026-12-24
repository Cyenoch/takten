import { createPlatformSocketNetTransport } from "@takten/api-client/split";
import type { App } from "@takten/core";
import { joinWorld, type WorldClient, type Transport } from "@takten/net";
import type { PlatformApi } from "@takten/platform";
import type { SceneContext } from "@takten/scene/runtime";
import { Box, Image, Column, Row, Show, Text, UiApi, signal } from "@takten/ui";
import { Button, TextInput } from "@takten/ui-kit";
import { Effect, Queue, Schema, Scope } from "effect";
import { world } from "../online";
import type { RelayClient } from "../roomClient";
import { Admission, Guest, LobbyView, type LobbyCommand } from "./lobby";

export function onlineLobby(
  app: App,
  context: SceneContext,
  platform: PlatformApi,
  paired: boolean,
  play: (session: WorldClient, client: RelayClient) => void,
) {
  const view = signal<LobbyView | undefined>(undefined);
  const message = signal("Signing in…");
  const invite = signal("");
  const playing = signal(false);
  const post = Effect.fn("Frostline.post")(function* <T>(
    path: string,
    body: unknown,
    schema: Schema.Codec<T, unknown>,
    token?: string,
  ) {
    const response = yield* platform.httpSend({
      method: "POST",
      url: "/api/" + path,
      header: {
        "Content-Type": "application/json",
        ...(token && { Authorization: "Bearer " + token }),
      },
      data: JSON.stringify(body),
    });
    if (response.statusCode !== 200) {
      const failure = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ reason: Schema.String })),
      )(response.data);
      return yield* Effect.fail(new Error(failure.reason));
    }
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(response.data);
  });
  let connection:
    | {
        session: WorldClient;
        client: RelayClient;
        transport: Transport;
        previousGeneration?: number;
        phase: "joining" | "loading" | "ready" | "playing";
      }
    | undefined;
  function frame() {
    const link = connection;
    if (!link || link.session.status !== "playing" || link.phase === "playing") return;
    const seat = link.session.player!;
    if (link.phase === "joining") {
      link.transport.onClientPhase?.("loading", seat);
      link.phase = "loading";
    }
    if (
      link.phase === "loading" &&
      link.client.checkpoint() &&
      link.client.checkpoint()?.controlGen !== link.previousGeneration
    ) {
      link.transport.onClientPhase?.("ready", seat);
      link.phase = "ready";
    }
    if (link.phase === "ready" && link.client.firstTick !== undefined) {
      link.transport.onClientPhase?.("playing", seat);
      link.phase = "playing";
      if (!playing.peek()) play(link.session, link.client);
      playing.set(true);
      message.set("");
    }
  }
  const run = Effect.gen(function* () {
    const commands = yield* Queue.unbounded<LobbyCommand>();
    const disconnected = yield* Queue.unbounded<void>();
    function send(command: LobbyCommand) {
      Queue.offerUnsafe(commands, command);
    }
    const button = (
      label: string | (() => string),
      onPress: () => void,
      disabled?: () => boolean,
    ) => Button({ label, onPress, disabled }, Text(label));
    context.onCleanup(
      app.get(UiApi).mount(() =>
        Show(
          () => !playing() || !!message(),
          () =>
            Box(
              { position: "absolute", inset: 0, align: "center", justify: "center", exit: false },
              [
                Image({ src: "whiteout.jpg", fit: "cover", position: "absolute", inset: 0 }),
                Box({ position: "absolute", inset: 0, background: "#06102080" }),
                Column(
                  { gap: 10, align: "center", padding: 20, background: "#101f2bf2", radius: 12 },
                  [
                    Text(message, { fontWeight: "bold", fontSize: 20 }),
                    Show(
                      () => !!view() && !playing(),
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
                                  Text(() => "Your ID  " + current().playerId),
                                  Row({ gap: 8 }, [
                                    TextInput({
                                      value: invite,
                                      width: 300,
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
                                  ),
                              ),
                              Row({ gap: 8 }, [
                                button(
                                  () => (ready() ? "Unready" : "Ready"),
                                  () => action(ready() ? "unready" : "ready"),
                                ),
                                Show(leader, () =>
                                  button(
                                    "Queue",
                                    () => action("queue"),
                                    () => current().ready.length !== current().members.length,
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
    const guest = yield* post(
      "session",
      { build: import.meta.env.BUILD_ID ?? "dev", region: "cn", fingerprint: world.fingerprint },
      Guest,
    );
    const update = (cmd: LobbyCommand) => post("lobby", cmd, LobbyView, guest.token);
    const connect = Effect.fn("Frostline.connect")(function* (requestId?: string) {
      const ticket = yield* post(
        requestId ? "matches" : "rooms/relay/resume",
        { requestId },
        Admission,
        guest.token,
      );
      const endpoint = yield* Effect.try({
        try: () => new URL(ticket.wsUrl),
        catch: () => new Error("Invalid room URL"),
      });
      if (!["ws:", "wss:"].includes(endpoint.protocol) || ticket.roomId !== "relay")
        return yield* Effect.fail(new Error("Invalid room destination"));
      const socket = yield* platform.connectSocket(ticket.wsUrl, {
        protocols: ["ticket." + ticket.ticket, "takten.v1"],
      });
      return createPlatformSocketNetTransport(socket);
    });
    let state = yield* update({ kind: "status" });
    if (paired) {
      state = yield* update({ kind: "ready", revision: state.revision });
      state = yield* update({ kind: "queue", revision: state.revision });
    }
    const releasePending = Effect.fn("Frostline.releasePending")(function* (requestId: string) {
      const current = yield* update({ kind: "status" });
      if (current.requestId !== requestId) return current;
      return yield* update({ kind: "cancel", revision: current.revision });
    });
    while (!playing.peek()) {
      view.set(state);
      message.set(
        state.reason ??
          (state.requestId
            ? state.seconds
              ? "Finding players · " + state.seconds + " s"
              : "Loading…"
            : (state.mode === "solo" ? "Solo" : state.mode === "duos" ? "Duos" : "Duos · No-Fill") +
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
        const transport = pending.success;
        const session = joinWorld(app, { roomId: "relay", clock: platform.clock, transport });
        const client = world.bindClient(session);
        session.onEvent((event) => {
          if (event.type === "lost" && playing.peek()) Queue.offerUnsafe(disconnected, undefined);
        });
        connection = { session, client, transport, phase: "joining" };
      }
      const cmd = yield* Effect.raceFirst(
        Queue.take(commands),
        Effect.as(Effect.sleep(500), { kind: "status" } as const),
      );
      if (playing.peek()) break;
      const lost = connection?.session.status === "lost" && state.requestId;
      if (lost) {
        connection?.session.close();
        connection = undefined;
      }
      const result = yield* Effect.result(lost ? releasePending(lost) : update(cmd));
      if (playing.peek()) break;
      if (result._tag === "Failure") {
        if (
          connection &&
          connection.session.status !== "lost" &&
          result.failure.message === "Roster locked"
        ) {
          state = { ...state, seconds: 0 };
          continue;
        }
        message.set(result.failure.message);
        if (result.failure.message === "Roster locked") return;
        yield* Effect.sleep(1000);
        continue;
      }
      state = result.success;
      if (!state.requestId && connection) {
        connection.session.close();
        connection = undefined;
      }
    }
    const link = connection!;
    while (true) {
      yield* Queue.take(disconnected);
      if (link.session.status === "lost") {
        message.set("Reconnecting…");
        link.previousGeneration = link.client.checkpoint()?.controlGen;
        link.transport = yield* connect();
        link.phase = "joining";
        link.session.reconnect(link.transport);
      }
    }
  });
  context.onCleanup(() => connection?.session.close());
  app.forkEngine(
    run.pipe(
      Effect.catch((error) => Effect.sync(() => message.set(error.message))),
      Scope.provide(context.scope),
      Effect.forkIn(context.scope),
    ),
  );
  return frame;
}
