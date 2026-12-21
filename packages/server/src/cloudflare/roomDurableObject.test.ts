import { describe, expect, test } from "bun:test";
import { buildApp, createApp, Time } from "@takten/core";
import {
  blockInput,
  joinGame,
  netPlugin,
  type PeerId,
  type Transport,
  type TransportEvent,
} from "@takten/net";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import { createTicketAuthority } from "../tickets";
import { createRoomDurableObject, type RoomDurableObjectInstance } from "./roomDurableObject";
import type { CfDurableObjectState, CfWebSocket } from "./types";

interface MockCfSocket extends CfWebSocket {
  readonly sentFrames: Array<Uint8Array | string>;
  readonly closedState: { closed: boolean; code?: number; reason?: string };
  peer?: MockCfSocket;
  attachment?: unknown;
  onReceive?: (data: string | ArrayBuffer) => void;
  onClose?: (code: number, reason: string) => void;
}

function createMockWebSocketPair(): readonly [MockCfSocket, MockCfSocket] {
  const makeSide = (): MockCfSocket => {
    const sentFrames: Array<Uint8Array | string> = [];
    const closedState: { closed: boolean; code?: number; reason?: string } = { closed: false };
    const sock: MockCfSocket = {
      sentFrames,
      closedState,
      accept() {},
      send(message) {
        if (closedState.closed) return;
        if (typeof message === "string") {
          sentFrames.push(message);
          sock.peer?.onReceive?.(message);
        } else {
          const bytes =
            message instanceof ArrayBuffer
              ? new Uint8Array(message).slice()
              : new Uint8Array(message.buffer, message.byteOffset, message.byteLength).slice();
          sentFrames.push(bytes);
          sock.peer?.onReceive?.(
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          );
        }
      },
      close(code = 1000, reason = "") {
        if (closedState.closed) return;
        closedState.closed = true;
        closedState.code = code;
        closedState.reason = reason;
        sock.peer?.onClose?.(code, reason);
      },
      serializeAttachment(value: unknown) {
        sock.attachment = value;
      },
      deserializeAttachment() {
        return sock.attachment;
      },
    };
    return sock;
  };

  const client = makeSide();
  const server = makeSide();
  client.peer = server;
  server.peer = client;
  return [client, server];
}

function createMockDurableObjectState(roomName: string): {
  readonly state: CfDurableObjectState;
  readonly acceptedSockets: Array<MockCfSocket>;
} {
  const acceptedSockets: Array<MockCfSocket> = [];
  const state: CfDurableObjectState = {
    id: {
      name: roomName,
      toString: () => `do:${roomName}`,
    },
    acceptWebSocket(ws) {
      acceptedSockets.push(ws as MockCfSocket);
    },
    getWebSockets() {
      return acceptedSockets.filter((s) => !s.closedState.closed);
    },
  };
  return { state, acceptedSockets };
}

/**
 * Wraps the client end of a `MockCfSocket` pair into a `@takten/net` `Transport`
 * so real `joinGame` clients exchange binary frames with the Durable Object via `webSocketMessage`.
 */
function createClientTransportOverCfSocket(
  clientSocket: MockCfSocket,
  serverSocket: MockCfSocket,
  doInstance: RoomDurableObjectInstance,
): Transport & { readonly emitConnect: () => void } {
  const listeners = new Set<(event: TransportEvent) => void>();
  let closed = false;

  const emit = (event: TransportEvent) => {
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  };

  // Frames sent from DO's serverSocket arrive on clientSocket -> deliver to joinGame client
  clientSocket.onReceive = (data) => {
    if (closed || typeof data === "string") return;
    emit({ type: "message", peer: 0, bytes: new Uint8Array(data) });
  };
  clientSocket.onClose = (_code, reason) => {
    if (closed) return;
    closed = true;
    emit({ type: "disconnect", peer: 0, reason: reason || "closed" });
  };

  // Frames sent from clientSocket arrive on serverSocket -> invoke DO webSocketMessage!
  serverSocket.onReceive = (data) => {
    doInstance.webSocketMessage?.(serverSocket, data);
  };

  return {
    lossy: false,
    emitConnect() {
      emit({ type: "connect", peer: 0 });
    },
    send(_peer: PeerId, bytes: Uint8Array) {
      if (closed) return;
      clientSocket.send(bytes);
    },
    waitingBytes() {
      return 0;
    },
    disconnect(_peer: PeerId, reason: string) {
      if (closed) return;
      closed = true;
      clientSocket.close(1000, reason);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close(reason = "client closed") {
      if (closed) return;
      closed = true;
      clientSocket.close(1000, reason);
    },
  };
}

class ScopeTrackerService extends Context.Service<ScopeTrackerService, { readonly ok: true }>()(
  "@test/CfDoScopeTracker",
) {}

function makeTestGameApp(options: {
  readonly seed: number;
  readonly stepRate: number;
  readonly maxPlayers: number;
  readonly onScopeReleased?: () => void;
}) {
  const trackerLayer = Layer.effect(
    ScopeTrackerService,
    Effect.acquireRelease(Effect.succeed({ ok: true as const }), () =>
      Effect.sync(() => {
        options.onScopeReleased?.();
      }),
    ),
  );

  return createApp({
    seed: options.seed,
    stepRate: options.stepRate,
    deterministic: true,
    rollback: true,
  })
    .provide(ScopeTrackerService, {
      backend: "test-scope-tracker",
      capabilities: { deterministic: true, rollback: true },
      layer: trackerLayer,
    })
    .use(
      netPlugin({
        mode: "rollback",
        seats: options.maxPlayers,
        input: blockInput({
          name: `cf_do_test_${options.maxPlayers}`,
          seats: options.maxPlayers,
          byteLength: 4,
          sample: (app, _seat, out) => {
            const step = app.world.resource(Time).step;
            out[0] = step & 0xff;
            out[1] = (step >>> 8) & 0xff;
          },
        }),
        version: "cf-do-1",
      }),
    );
}

describe("@takten/server/cloudflare createRoomDurableObject", () => {
  test("rejects unauthenticated upgrades before booting room, steps 2 authenticated players across 120 steps, reconnects to exact seat without duplication, and releases timer + App Scope when empty", async () => {
    const ticketSecret = "cf-do-room-secret-0123456789abcdef";
    const tickets = createTicketAuthority({ secret: ticketSecret, ttlMs: 60_000 });
    const { state, acceptedSockets } = createMockDurableObjectState("match-alpha");

    let roomsCreated = 0;
    let roomsReleased = 0;
    let appScopeFinalizers = 0;
    const clientSocketsByResponse = new WeakMap<Response, MockCfSocket>();
    const serverSocketsByClient = new WeakMap<MockCfSocket, MockCfSocket>();

    const GameRoomDO = createRoomDurableObject({
      ticketSecret,
      stepRate: 30,
      maxPlayers: 2,
      minPlayersToStart: 1,
      seed: 1337,
      enableIntervalTimer: true,
      buildApp: ({ seed, stepRate, maxPlayers }) =>
        makeTestGameApp({
          seed,
          stepRate,
          maxPlayers,
          onScopeReleased: () => {
            appScopeFinalizers += 1;
          },
        }),
      webSocketPairFactory: () => {
        const pair = createMockWebSocketPair();
        serverSocketsByClient.set(pair[0], pair[1]);
        return pair;
      },
      createUpgradeResponse: (clientSocket, headers) => {
        const res = new Response(null, { status: 200, headers });
        clientSocketsByResponse.set(res, clientSocket as MockCfSocket);
        return res;
      },
      onRoomCreated: () => {
        roomsCreated += 1;
      },
      onRoomReleased: () => {
        roomsReleased += 1;
      },
    });

    const roomDo = new GameRoomDO(state, {});

    // 1. Unauthenticated / invalid upgrades are rejected BEFORE creating the room or accepting WS
    const noTicketRes = await roomDo.fetch(
      new Request("https://game.example.com/rooms/match-alpha", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(noTicketRes.status).toBe(401);
    expect(roomDo.isActive()).toBe(false);
    expect(roomsCreated).toBe(0);
    expect(acceptedSockets).toHaveLength(0);

    const wrongRoomTicket = tickets.issue({
      roomId: "other-room",
      roomInstanceId: "other-room",
      playerId: "mallory",
      role: "player",
    });
    const wrongRoomRes = await roomDo.fetch(
      new Request("https://game.example.com/rooms/match-alpha", {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": `ticket.${wrongRoomTicket.token}`,
        },
      }),
    );
    expect(wrongRoomRes.status).toBe(403);
    expect(roomDo.isActive()).toBe(false);
    expect(roomsCreated).toBe(0);
    expect(acceptedSockets).toHaveLength(0);

    // 2. Two authenticated players join via signed tickets
    const aliceTicket = tickets.issue({
      roomId: "match-alpha",
      roomInstanceId: "match-alpha",
      playerId: "alice",
      role: "player",
    });
    const bobTicket = tickets.issue({
      roomId: "match-alpha",
      roomInstanceId: "match-alpha",
      playerId: "bob",
      role: "player",
    });

    const aliceUpgrade = await roomDo.fetch(
      new Request("https://game.example.com/rooms/match-alpha", {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": `ticket.${aliceTicket.token}`,
        },
      }),
    );
    expect(aliceUpgrade.status).toBe(200);
    expect(roomDo.isActive()).toBe(true);
    expect(roomsCreated).toBe(1);
    expect(roomDo.isTimerRunning()).toBe(true);

    // Replaying Alice's already-consumed ticket is rejected with 403
    const replayRes = await roomDo.fetch(
      new Request("https://game.example.com/rooms/match-alpha", {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": `ticket.${aliceTicket.token}`,
        },
      }),
    );
    expect(replayRes.status).toBe(403);

    const bobUpgrade = await roomDo.fetch(
      new Request("https://game.example.com/rooms/match-alpha", {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": `ticket.${bobTicket.token}`,
        },
      }),
    );
    expect(bobUpgrade.status).toBe(200);
    expect(roomDo.connectedSocketCount()).toBe(2);

    const aliceClientWs = clientSocketsByResponse.get(aliceUpgrade)!;
    const aliceServerWs = serverSocketsByClient.get(aliceClientWs)!;
    const bobClientWs = clientSocketsByResponse.get(bobUpgrade)!;
    const bobServerWs = serverSocketsByClient.get(bobClientWs)!;

    // Verify Hibernation attachment metadata persisted on accepted sockets
    expect(aliceServerWs.deserializeAttachment?.()).toMatchObject({
      roomId: "match-alpha",
      playerId: "alice",
      role: "player",
      seat: 0,
    });
    expect(bobServerWs.deserializeAttachment?.()).toMatchObject({
      roomId: "match-alpha",
      playerId: "bob",
      role: "player",
      seat: 1,
    });

    // Attach real @takten/net joinGame clients over the mock Cloudflare WebSockets
    const clientScope = await Effect.runPromise(Scope.make());
    try {
      const aliceTransport = createClientTransportOverCfSocket(
        aliceClientWs,
        aliceServerWs,
        roomDo,
      );
      const bobTransport = createClientTransportOverCfSocket(bobClientWs, bobServerWs, roomDo);

      const bootClient = async (transport: Transport & { emitConnect: () => void }) => {
        const ctx = await Effect.runPromise(Layer.buildWithScope(headlessPlatform(), clientScope));
        const platform = Context.get(ctx, Headless);
        const app = await Effect.runPromise(
          buildApp(makeTestGameApp({ seed: 1337, stepRate: 30, maxPlayers: 2 })).pipe(
            Scope.provide(clientScope),
          ),
        );
        const session = await Effect.runPromise(
          joinGame(app, {
            transport,
            clock: platform.clock,
          }).pipe(Scope.provide(clientScope)),
        );
        transport.emitConnect();
        return { app, platform, session };
      };

      const aliceClient = await bootClient(aliceTransport);
      const bobClient = await bootClient(bobTransport);

      // Step deterministically across 120 simulation steps (first tick primes startLoop baseline)
      const stepMs = 1000 / 30;
      for (let i = 0; i < 122; i += 1) {
        roomDo.stepOnce();
        aliceClient.platform.clock.advance(stepMs);
        bobClient.platform.clock.advance(stepMs);
      }

      const hostApp = roomDo.getApp()!;
      expect(hostApp.world.resource(Time).step).toBeGreaterThanOrEqual(120);
      expect(aliceClient.session.seat).toBe(0);
      expect(bobClient.session.seat).toBe(1);

      const stateBeforeReconnect = roomDo.getState()!;
      expect(stateBeforeReconnect.phase).toBe("running");
      if (stateBeforeReconnect.phase !== "closed") {
        expect(stateBeforeReconnect.seats.size).toBe(2);
        expect(stateBeforeReconnect.seats.get(0)?.playerId).toBe("alice");
        expect(stateBeforeReconnect.seats.get(1)?.playerId).toBe("bob");
      }

      // 3. Alice disconnects while Bob stays connected; Alice reconnects with a fresh valid ticket
      await roomDo.webSocketClose(aliceServerWs, 1000, "network drop", true);
      expect(roomDo.isActive()).toBe(true);
      expect(roomDo.connectedSocketCount()).toBe(1);
      const afterAliceDrop = roomDo.getState()!;
      expect(afterAliceDrop.phase !== "closed" && afterAliceDrop.seats.get(0)?.status).toBe(
        "disconnected",
      );

      const aliceReconnectTicket = tickets.issue({
        roomId: "match-alpha",
        roomInstanceId: "match-alpha",
        playerId: "alice",
        role: "player",
      });
      const aliceReconnectUpgrade = await roomDo.fetch(
        new Request("https://game.example.com/rooms/match-alpha", {
          headers: {
            Upgrade: "websocket",
            "Sec-WebSocket-Protocol": `ticket.${aliceReconnectTicket.token}`,
          },
        }),
      );
      expect(aliceReconnectUpgrade.status).toBe(200);
      expect(roomDo.connectedSocketCount()).toBe(2);

      const aliceReconnectedClientWs = clientSocketsByResponse.get(aliceReconnectUpgrade)!;
      const aliceReconnectedServerWs = serverSocketsByClient.get(aliceReconnectedClientWs)!;
      expect(aliceReconnectedServerWs.deserializeAttachment?.()).toMatchObject({
        playerId: "alice",
        seat: 0,
      });

      const stateAfterReconnect = roomDo.getState()!;
      expect(stateAfterReconnect.phase).toBe("running");
      if (stateAfterReconnect.phase !== "closed") {
        // Exact same seat recovered without duplicating seats!
        expect(stateAfterReconnect.seats.size).toBe(2);
        expect(stateAfterReconnect.seats.get(0)?.playerId).toBe("alice");
        expect(stateAfterReconnect.seats.get(0)?.status).toBe("connected");
        expect(stateAfterReconnect.seats.get(1)?.playerId).toBe("bob");
      }

      // 4. Both players disconnect -> step timer stops immediately & App Scope releases cleanly!
      await roomDo.webSocketClose(aliceReconnectedServerWs, 1000, "alice left", true);
      expect(roomDo.isActive()).toBe(true);
      await roomDo.webSocketClose(bobServerWs, 1000, "bob left", true);

      expect(roomDo.isTimerRunning()).toBe(false);
      expect(roomDo.isActive()).toBe(false);
      expect(roomDo.connectedSocketCount()).toBe(0);
      expect(roomsReleased).toBe(1);
      expect(appScopeFinalizers).toBe(1);
    } finally {
      await Effect.runPromise(Scope.close(clientScope, Exit.void));
    }
  });

  test("enforces bounded outbound bytes per Cloudflare WebSocket", async () => {
    const ticketSecret = "cf-do-bp-secret-0123456789abcdef";
    const tickets = createTicketAuthority({ secret: ticketSecret, ttlMs: 60_000 });
    const { state } = createMockDurableObjectState("match-bp");
    const serverSockets: Array<MockCfSocket> = [];

    const GameRoomDO = createRoomDurableObject({
      ticketSecret,
      stepRate: 30,
      maxPlayers: 2,
      maxOutboundBytes: 16,
      enableIntervalTimer: false,
      buildApp: ({ seed, stepRate, maxPlayers }) => makeTestGameApp({ seed, stepRate, maxPlayers }),
      webSocketPairFactory: () => {
        const pair = createMockWebSocketPair();
        serverSockets.push(pair[1]);
        return pair;
      },
      createUpgradeResponse: () => new Response(null, { status: 200 }),
    });

    const roomDo = new GameRoomDO(state, {});
    const t1 = tickets.issue({
      roomId: "match-bp",
      roomInstanceId: "match-bp",
      playerId: "alice",
      role: "player",
    });

    const res = await roomDo.fetch(
      new Request("https://game.example.com/rooms/match-bp", {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": `ticket.${t1.token}`,
        },
      }),
    );
    expect(res.status).toBe(200);

    const transport = roomDo.getTransport()!;
    // Sending a 32-byte payload exceeds maxOutboundBytes=16 -> closes peer cleanly
    transport.send(1, new Uint8Array(32), true);
    expect(serverSockets[0]!.closedState.closed).toBe(true);
    expect(serverSockets[0]!.closedState.code).toBe(1008);

    await roomDo.closeRoom("test_done");
    expect(roomDo.isActive()).toBe(false);
  });
});
