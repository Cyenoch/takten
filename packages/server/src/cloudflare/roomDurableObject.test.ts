import { describe, expect, test } from "bun:test";
import { buildApp, createApp, Time } from "@takten/core";
import {
  blockInput,
  joinGame,
  joinWorld,
  replicationPlugin,
  netPlugin,
  type PeerId,
  type Transport,
  type TransportEvent,
} from "@takten/net";
import { Platform } from "@takten/platform";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { workersPlatform } from "@takten/platform/workers";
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
      if (closed) return "closed";
      clientSocket.send(bytes);
      return "accepted";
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
    expect(transport.waitingBytes(1)).toBeUndefined();
    expect(transport.send(1, new Uint8Array(32), true)).toBe("closed");
    expect(serverSockets[0]!.closedState.closed).toBe(true);
    expect(serverSockets[0]!.closedState.code).toBe(1008);

    await roomDo.closeRoom("test_done");
    expect(roomDo.isActive()).toBe(false);
  });

  test("provides Platform (including precompiled wasmModules and custom workersPlatform) to buildApp(builder)", async () => {
    const ticketSecret = "cf-do-platform-secret-0123456789abcdef";
    const tickets = createTicketAuthority({ secret: ticketSecret, ttlMs: 60_000 });

    // Minimal valid WASM binary exporting `answer() -> i32 { 42 }`
    const answerWasmBytes = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
      0x03, 0x02, 0x01, 0x00, 0x07, 0x0a, 0x01, 0x06, 0x61, 0x6e, 0x73, 0x77, 0x65, 0x72, 0x00,
      0x00, 0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x2a, 0x0b,
    ]);
    const wasmModule = new WebAssembly.Module(answerWasmBytes);

    class PlatformProbe extends Context.Service<
      PlatformProbe,
      { readonly platformName: string; readonly answer: number }
    >()("@test/CfDoPlatformProbe") {}

    const makeProbeApp = (seed: number, stepRate: number, maxPlayers: number) =>
      makeTestGameApp({ seed, stepRate, maxPlayers }).provide(PlatformProbe, {
        backend: "platform-probe",
        capabilities: { deterministic: true, rollback: true },
        layer: Layer.effect(
          PlatformProbe,
          Effect.gen(function* () {
            const platform = yield* Platform;
            const instance = yield* platform.loadWasm("probe.wasm");
            const answer = (instance.exports.answer as () => number)();
            return { platformName: platform.name, answer };
          }),
        ),
      });

    // 1. Default headlessPlatform with platformOptions.wasmModules
    const { state: state1 } = createMockDurableObjectState("match-wasm-headless");
    const HeadlessDO = createRoomDurableObject({
      ticketSecret,
      stepRate: 30,
      maxPlayers: 2,
      enableIntervalTimer: false,
      platformOptions: { wasmModules: { "probe.wasm": wasmModule } },
      buildApp: ({ seed, stepRate, maxPlayers }) => makeProbeApp(seed, stepRate, maxPlayers),
      webSocketPairFactory: () => createMockWebSocketPair(),
      createUpgradeResponse: () => new Response(null, { status: 200 }),
    });
    const do1 = new HeadlessDO(state1, {});
    const t1 = tickets.issue({
      roomId: "match-wasm-headless",
      roomInstanceId: "match-wasm-headless",
      playerId: "alice",
      role: "player",
    });
    const res1 = await do1.fetch(
      new Request("https://game.example.com/rooms/match-wasm-headless", {
        headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `ticket.${t1.token}` },
      }),
    );
    expect(res1.status).toBe(200);
    expect(do1.getApp()!.get(PlatformProbe)).toEqual({ platformName: "headless", answer: 42 });
    await do1.closeRoom("done");

    // 2. Custom workersPlatform({ wasmModules }) via platformLayer
    const { state: state2 } = createMockDurableObjectState("match-wasm-workers");
    const WorkersDO = createRoomDurableObject({
      ticketSecret,
      stepRate: 30,
      maxPlayers: 2,
      enableIntervalTimer: false,
      platformLayer: workersPlatform({ wasmModules: { "probe.wasm": wasmModule } }),
      buildApp: ({ seed, stepRate, maxPlayers }) => makeProbeApp(seed, stepRate, maxPlayers),
      webSocketPairFactory: () => createMockWebSocketPair(),
      createUpgradeResponse: () => new Response(null, { status: 200 }),
    });
    const do2 = new WorkersDO(state2, {});
    const t2 = tickets.issue({
      roomId: "match-wasm-workers",
      roomInstanceId: "match-wasm-workers",
      playerId: "alice",
      role: "player",
    });
    const res2 = await do2.fetch(
      new Request("https://game.example.com/rooms/match-wasm-workers", {
        headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `ticket.${t2.token}` },
      }),
    );
    expect(res2.status).toBe(200);
    expect(do2.getApp()!.get(PlatformProbe)).toEqual({ platformName: "workers", answer: 42 });
    await do2.closeRoom("done");
  });

  test("cold-start rejection releases empty room cleanly (spectator maxSpectators=0 & out-of-range seat) and spectator reconnect #2 succeeds", async () => {
    const ticketSecret = "cf-do-admission-secret-0123456789abcdef";
    const tickets = createTicketAuthority({ secret: ticketSecret, ttlMs: 60_000 });

    // 1. Cold-start rejected spectator when maxSpectators = 0
    {
      const { state } = createMockDurableObjectState("match-no-spec");
      let releasedCount = 0;
      let scopeFinalizers = 0;
      const NoSpecDO = createRoomDurableObject({
        ticketSecret,
        stepRate: 30,
        maxPlayers: 2,
        maxSpectators: 0,
        enableIntervalTimer: false,
        buildApp: ({ seed, stepRate, maxPlayers }) =>
          makeTestGameApp({
            seed,
            stepRate,
            maxPlayers,
            onScopeReleased: () => {
              scopeFinalizers += 1;
            },
          }),
        webSocketPairFactory: () => createMockWebSocketPair(),
        createUpgradeResponse: () => new Response(null, { status: 200 }),
        onRoomReleased: () => {
          releasedCount += 1;
        },
      });
      const roomDo = new NoSpecDO(state, {});
      const specTicket = tickets.issue({
        roomId: "match-no-spec",
        roomInstanceId: "match-no-spec",
        playerId: "spec-1",
        role: "spectator",
      });
      const res = await roomDo.fetch(
        new Request("https://game.example.com/rooms/match-no-spec", {
          headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `ticket.${specTicket.token}` },
        }),
      );
      expect(res.status).toBe(409);
      expect(roomDo.isActive()).toBe(false);
      expect(roomDo.connectedSocketCount()).toBe(0);
      expect(releasedCount).toBe(1);
      expect(scopeFinalizers).toBe(1);
    }

    // 2. Cold-start player with out-of-range seat: 99 -> 409, releases empty room cleanly
    {
      const { state } = createMockDurableObjectState("match-bad-seat");
      let releasedCount = 0;
      let scopeFinalizers = 0;
      const BadSeatDO = createRoomDurableObject({
        ticketSecret,
        stepRate: 30,
        maxPlayers: 2,
        enableIntervalTimer: false,
        buildApp: ({ seed, stepRate, maxPlayers }) =>
          makeTestGameApp({
            seed,
            stepRate,
            maxPlayers,
            onScopeReleased: () => {
              scopeFinalizers += 1;
            },
          }),
        webSocketPairFactory: () => createMockWebSocketPair(),
        createUpgradeResponse: () => new Response(null, { status: 200 }),
        onRoomReleased: () => {
          releasedCount += 1;
        },
      });
      const roomDo = new BadSeatDO(state, {});
      const badSeatTicket = tickets.issue({
        roomId: "match-bad-seat",
        roomInstanceId: "match-bad-seat",
        playerId: "alice",
        role: "player",
        seat: 99,
      });
      const res = await roomDo.fetch(
        new Request("https://game.example.com/rooms/match-bad-seat", {
          headers: {
            Upgrade: "websocket",
            "Sec-WebSocket-Protocol": `ticket.${badSeatTicket.token}`,
          },
        }),
      );
      expect(res.status).toBe(409);
      expect(roomDo.isActive()).toBe(false);
      expect(roomDo.connectedSocketCount()).toBe(0);
      expect(releasedCount).toBe(1);
      expect(scopeFinalizers).toBe(1);
    }

    // 3. Spectator reconnect #1 and #2 (same playerId, connectionGen=1) both succeed
    {
      const { state } = createMockDurableObjectState("match-spec-reconn");
      const serverSockets: Array<MockCfSocket> = [];
      const SpecDO = createRoomDurableObject({
        ticketSecret,
        stepRate: 30,
        maxPlayers: 2,
        maxSpectators: 2,
        enableIntervalTimer: false,
        buildApp: ({ seed, stepRate, maxPlayers }) =>
          makeTestGameApp({ seed, stepRate, maxPlayers }),
        webSocketPairFactory: () => {
          const pair = createMockWebSocketPair();
          serverSockets.push(pair[1]);
          return pair;
        },
        createUpgradeResponse: () => new Response(null, { status: 200 }),
      });
      const roomDo = new SpecDO(state, {});

      // Anchor room with player Alice so it stays active across spectator reconnects
      const aliceTicket = tickets.issue({
        roomId: "match-spec-reconn",
        roomInstanceId: "match-spec-reconn",
        playerId: "alice",
        role: "player",
      });
      expect(
        (
          await roomDo.fetch(
            new Request("https://game.example.com/rooms/match-spec-reconn", {
              headers: {
                Upgrade: "websocket",
                "Sec-WebSocket-Protocol": `ticket.${aliceTicket.token}`,
              },
            }),
          )
        ).status,
      ).toBe(200);

      const joinSpec = async () => {
        const t = tickets.issue({
          roomId: "match-spec-reconn",
          roomInstanceId: "match-spec-reconn",
          playerId: "viewer-1",
          role: "spectator",
          connectionGen: 1,
        });
        return roomDo.fetch(
          new Request("https://game.example.com/rooms/match-spec-reconn", {
            headers: {
              Upgrade: "websocket",
              "Sec-WebSocket-Protocol": `ticket.${t.token}`,
            },
          }),
        );
      };

      // Initial spectator join (effective gen = 1)
      expect((await joinSpec()).status).toBe(200);
      const specWs1 = serverSockets.at(-1)!;
      await roomDo.webSocketClose(specWs1, 1000, "drop 1", true);

      // Reconnect #1 after disconnect (ticket gen = 1 -> effective gen = 2)
      expect((await joinSpec()).status).toBe(200);
      const specWs2 = serverSockets.at(-1)!;
      expect(specWs2.deserializeAttachment?.()).toMatchObject({
        playerId: "viewer-1",
        role: "spectator",
        connectionGen: 2,
      });

      // Reconnect #2 while prior socket still open (supersede) with ticket gen = 1 -> effective gen = 3
      expect((await joinSpec()).status).toBe(200);
      const specWs3 = serverSockets.at(-1)!;
      expect(specWs3.deserializeAttachment?.()).toMatchObject({
        playerId: "viewer-1",
        role: "spectator",
        connectionGen: 3,
      });
      expect(specWs2.closedState.closed).toBe(true);

      // Reconnect #3 after disconnect with ticket gen = 1 -> effective gen = 4
      await roomDo.webSocketClose(specWs3, 1000, "drop 3", true);
      expect((await joinSpec()).status).toBe(200);
      expect(serverSockets.at(-1)!.deserializeAttachment?.()).toMatchObject({
        playerId: "viewer-1",
        role: "spectator",
        connectionGen: 4,
      });

      await roomDo.closeRoom("done");
    }
  });

  test("hibernation wakeup closes stale sockets when room is evicted or roomInstanceId mismatches", async () => {
    const ticketSecret = "cf-do-hibernate-secret-0123456789abcdef";
    const tickets = createTicketAuthority({ secret: ticketSecret, ttlMs: 60_000 });
    const { state } = createMockDurableObjectState("match-hibernate");

    const HibDO = createRoomDurableObject({
      ticketSecret,
      stepRate: 30,
      maxPlayers: 2,
      enableIntervalTimer: false,
      buildApp: ({ seed, stepRate, maxPlayers }) => makeTestGameApp({ seed, stepRate, maxPlayers }),
      webSocketPairFactory: () => createMockWebSocketPair(),
      createUpgradeResponse: () => new Response(null, { status: 200 }),
    });
    const roomDo = new HibDO(state, {});

    // 1. Socket wakes up when activeRoom is undefined (evicted) -> closed with 1012
    const [, staleEvictedWs] = createMockWebSocketPair();
    staleEvictedWs.serializeAttachment?.({
      roomId: "match-hibernate",
      roomInstanceId: "old-instance-id",
      playerId: "alice",
      role: "player",
      seat: 0,
      connectionGen: 1,
    });
    roomDo.webSocketMessage(staleEvictedWs, new Uint8Array([1, 2, 3]).buffer);
    expect(staleEvictedWs.closedState.closed).toBe(true);
    expect(staleEvictedWs.closedState.code).toBe(1012);
    expect(staleEvictedWs.closedState.reason).toContain("evicted");

    // 2. Boot a fresh room instance, then deliver a message from a hibernated socket with mismatched roomInstanceId -> closed with 1012
    const t = tickets.issue({
      roomId: "match-hibernate",
      roomInstanceId: "match-hibernate",
      playerId: "alice",
      role: "player",
    });
    const res = await roomDo.fetch(
      new Request("https://game.example.com/rooms/match-hibernate", {
        headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `ticket.${t.token}` },
      }),
    );
    expect(res.status).toBe(200);
    expect(roomDo.connectedSocketCount()).toBe(1);

    const [, mismatchedWs] = createMockWebSocketPair();
    mismatchedWs.serializeAttachment?.({
      roomId: "match-hibernate",
      roomInstanceId: "stale-instance-id",
      playerId: "bob",
      role: "player",
      seat: 1,
      connectionGen: 1,
    });
    roomDo.webSocketMessage(mismatchedWs, new Uint8Array([4, 5, 6]).buffer);
    expect(mismatchedWs.closedState.closed).toBe(true);
    expect(mismatchedWs.closedState.code).toBe(1012);
    expect(mismatchedWs.closedState.reason).toContain("instance changed");
    expect(roomDo.connectedSocketCount()).toBe(1);

    await roomDo.closeRoom("done");
  });

  test("pins creating ticket 5-tuple fence, persists consumedTickets across eviction with alarm cleanup, enforces policy & replication maxPlayers, and closes webSocketError with 1011", async () => {
    const ticketSecret = "cf-do-hardening-secret-0123456789abcdef";
    let nowMs = 1_700_000_000_000;
    const tickets = createTicketAuthority({
      secret: ticketSecret,
      ttlMs: 30_000,
      now: () => nowMs,
    });

    // 1. Replication mode enforces maxPlayers in 1..63 upfront
    expect(() =>
      createRoomDurableObject({
        ticketSecret,
        mode: "replication",
        maxPlayers: 64,
        buildApp: ({ seed, stepRate, maxPlayers }) =>
          makeTestGameApp({ seed, stepRate, maxPlayers }),
      }),
    ).toThrow(RangeError);

    // 2. Mock CfDurableObjectStorage for consumedTickets persistence + alarm cleanup
    const storageMap = new Map<string, unknown>();
    let scheduledAlarm: number | null = null;
    const makeStateWithStorage = (roomName: string) => {
      const { state, acceptedSockets } = createMockDurableObjectState(roomName);
      const fullState: CfDurableObjectState = {
        ...state,
        storage: {
          async get<T = unknown>(key: string): Promise<T | undefined> {
            return storageMap.get(key) as T | undefined;
          },
          async put<T = unknown>(key: string, value: T): Promise<void> {
            storageMap.set(key, structuredClone(value));
          },
          async delete(key: string): Promise<boolean> {
            return storageMap.delete(key);
          },
          async getAlarm(): Promise<number | null> {
            return scheduledAlarm;
          },
          async setAlarm(scheduledTime: number | Date): Promise<void> {
            scheduledAlarm =
              typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
          },
        },
      };
      return { state: fullState, acceptedSockets };
    };

    const serverSockets: Array<MockCfSocket> = [];
    const makeDoClass = () =>
      createRoomDurableObject({
        ticketSecret,
        stepRate: 30,
        maxPlayers: 2,
        gracePeriodMs: 1_000,
        enableIntervalTimer: false,
        now: () => nowMs,
        policy: {
          visibility: "private",
          allowedPlayers: new Set(["alice", "bob"]),
        },
        buildApp: ({ seed, stepRate, maxPlayers }) =>
          makeTestGameApp({ seed, stepRate, maxPlayers }),
        webSocketPairFactory: () => {
          const pair = createMockWebSocketPair();
          serverSockets.push(pair[1]);
          return pair;
        },
        createUpgradeResponse: () => new Response(null, { status: 200 }),
      });

    const HardenedDO = makeDoClass();
    const { state: state1 } = makeStateWithStorage("match-fence");
    const do1 = new HardenedDO(state1, {});

    // 3. Uninvited stranger on cold DO with private policy is rejected 403 and does NOT become owner
    const strangerTicket = tickets.issue({
      roomId: "match-fence",
      roomInstanceId: "inst-alpha",
      roomIncarnation: "inc-1",
      fenceEpoch: 5n,
      ownerServerId: "srv-a",
      ownerGen: 2n,
      playerId: "mallory",
      role: "player",
    });
    const strangerRes = await do1.fetch(
      new Request("https://game.example.com/rooms/match-fence", {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": `ticket.${strangerTicket.token}`,
        },
      }),
    );
    expect(strangerRes.status).toBe(403);
    expect(do1.isActive()).toBe(false);

    // 4. Alice boots room -> pins roomInstanceId + 5-tuple fence
    const aliceTicket = tickets.issue({
      roomId: "match-fence",
      roomInstanceId: "inst-alpha",
      roomIncarnation: "inc-1",
      fenceEpoch: 5n,
      ownerServerId: "srv-a",
      ownerGen: 2n,
      playerId: "alice",
      role: "player",
    });
    const aliceRes = await do1.fetch(
      new Request("https://game.example.com/rooms/match-fence", {
        headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `ticket.${aliceTicket.token}` },
      }),
    );
    expect(aliceRes.status).toBe(200);
    expect(scheduledAlarm).toBeGreaterThan(nowMs);

    // 5. Wrong roomInstanceId or wrong fenceEpoch is rejected with 403
    const wrongInstanceTicket = tickets.issue({
      roomId: "match-fence",
      roomInstanceId: "inst-other",
      roomIncarnation: "inc-1",
      fenceEpoch: 5n,
      ownerServerId: "srv-a",
      ownerGen: 2n,
      playerId: "bob",
      role: "player",
    });
    expect(
      (
        await do1.fetch(
          new Request("https://game.example.com/rooms/match-fence", {
            headers: {
              Upgrade: "websocket",
              "Sec-WebSocket-Protocol": `ticket.${wrongInstanceTicket.token}`,
            },
          }),
        )
      ).status,
    ).toBe(403);

    const wrongEpochTicket = tickets.issue({
      roomId: "match-fence",
      roomInstanceId: "inst-alpha",
      roomIncarnation: "inc-1",
      fenceEpoch: 6n,
      ownerServerId: "srv-a",
      ownerGen: 2n,
      playerId: "bob",
      role: "player",
    });
    expect(
      (
        await do1.fetch(
          new Request("https://game.example.com/rooms/match-fence", {
            headers: {
              Upgrade: "websocket",
              "Sec-WebSocket-Protocol": `ticket.${wrongEpochTicket.token}`,
            },
          }),
        )
      ).status,
    ).toBe(403);

    // 6. Bob with matching pinned 5-tuple succeeds
    const bobTicket = tickets.issue({
      roomId: "match-fence",
      roomInstanceId: "inst-alpha",
      roomIncarnation: "inc-1",
      fenceEpoch: 5n,
      ownerServerId: "srv-a",
      ownerGen: 2n,
      playerId: "bob",
      role: "player",
    });
    expect(
      (
        await do1.fetch(
          new Request("https://game.example.com/rooms/match-fence", {
            headers: {
              Upgrade: "websocket",
              "Sec-WebSocket-Protocol": `ticket.${bobTicket.token}`,
            },
          }),
        )
      ).status,
    ).toBe(200);
    const bobServerWs = serverSockets.at(-1)!;

    // 7. webSocketError closes socket with valid RFC 6455 code 1011 (never forbidden 1006)
    await do1.webSocketError?.(bobServerWs, new Error("socket boom"));
    expect(bobServerWs.closedState.closed).toBe(true);
    expect(bobServerWs.closedState.code).toBe(1011);

    // 8. Grace expiry releases Bob's seat and bumps generation floor
    nowMs += 2_000;
    do1.stepOnce();
    const stateAfterGrace = do1.getState()!;
    expect(stateAfterGrace.phase !== "closed" && stateAfterGrace.seats.size).toBe(1);

    // 9. Evict DO #1 and construct fresh DO #2 sharing the same storage: replaying Alice's unexpired ticket MUST fail 403!
    await do1.closeRoom("evicted");
    const { state: state2 } = makeStateWithStorage("match-fence");
    const do2 = new HardenedDO(state2, {});
    const replayAfterEvict = await do2.fetch(
      new Request("https://game.example.com/rooms/match-fence", {
        headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `ticket.${aliceTicket.token}` },
      }),
    );
    expect(replayAfterEvict.status).toBe(403);
    expect(do2.isActive()).toBe(false);

    // 10. Advance clock past ticket TTL and run alarm() -> clears expired persisted jti storage
    nowMs += 60_000;
    await do2.alarm?.();
    expect(storageMap.size).toBe(0);
  });
});

function replicationWorker(minPlayersToStart = 1) {
  const roomId = "market";
  const ticketSecret = crypto.randomUUID();
  let now = 1000;
  const tickets = createTicketAuthority({ secret: ticketSecret, now: () => now });
  const buildAppForRoom = (version = "market") =>
    createApp({ stepRate: 30 }).use(replicationPlugin({ version, components: [] }));
  const { state, acceptedSockets } = createMockDurableObjectState(roomId);
  const Room = createRoomDurableObject({
    mode: "replication",
    minPlayersToStart,
    ticketSecret,
    now: () => now,
    enableIntervalTimer: false,
    gracePeriodMs: 500,
    buildApp: () => buildAppForRoom(),
    webSocketPairFactory: createMockWebSocketPair,
    createUpgradeResponse: () => new Response(null, { status: 200 }),
  });
  const worker = new Room(state, {});
  const issue = (playerId = "member") =>
    tickets.issue({
      roomId,
      roomInstanceId: "current",
      playerId,
      role: "player",
      fenceEpoch: 2n,
    }).token;
  const request = (token: string) =>
    worker.fetch(
      new Request("https://example.test/rooms/market/ws", {
        headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "ticket." + token },
      }),
    );
  const upgrade = async (token = issue()) => {
    const response = await request(token);
    expect(response.status).toBe(200);
    const socket = acceptedSockets.at(-1)!;
    return createClientTransportOverCfSocket(socket.peer!, socket, worker);
  };
  const scope = Scope.makeUnsafe();
  async function join(transport: Awaited<ReturnType<typeof upgrade>>, version?: string) {
    const app = await Effect.runPromise(
      buildApp(buildAppForRoom(version)).pipe(Scope.provide(scope)),
    );
    const session = joinWorld(app, { transport, clock: { now: () => now }, roomId });
    transport.emitConnect();
    return session;
  }
  return {
    worker,
    scope,
    acceptedSockets,
    issue,
    request,
    upgrade,
    join,
    advance(ms: number) {
      now += ms;
    },
  };
}

test("replication Worker retains the current peer through pending and rejected Hello", async () => {
  const { worker, scope, acceptedSockets, upgrade, join, advance } = replicationWorker();
  try {
    const initial = await upgrade();
    expect(worker.getState()?.phase).toBe("waiting");
    const live = await join(initial);
    expect(live.player).toBe(1);
    const current = worker.getState();
    expect(current?.phase).toBe("running");
    const bad = await upgrade();
    expect(live.status).toBe("playing");
    expect((await join(bad, "mismatch")).status).toBe("lost");
    expect(live.status).toBe("playing");
    expect(worker.getState()).toEqual(current);
    await upgrade();
    advance(5000);
    worker.stepOnce();
    expect(acceptedSockets.at(-1)!.closedState.closed).toBe(true);
    const next = await join(await upgrade());
    expect(next.player).toBe(1);
    expect(live.status).toBe("lost");
    const running = worker.getState();
    expect(running?.phase === "running" && running.seats.get(1)?.connectionGen).toBe(4);
  } finally {
    await worker.closeRoom();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("replication Worker accepts a fresh external ticket after grace and rejects the earlier grant", async () => {
  const { worker, scope, acceptedSockets, issue, request, upgrade, join, advance } =
    replicationWorker();
  try {
    const first = await join(await upgrade());
    const socket = acceptedSockets.at(-1)!;
    const anchor = await join(await upgrade(issue("other")));
    expect([first.player, anchor.player]).toEqual([1, 2]);
    await worker.webSocketClose(socket, 1000, "left", true);
    const stale = issue();
    advance(500);
    const fresh = issue();
    advance(1);
    worker.stepOnce();
    const released = worker.getState();
    expect(released?.phase === "running" && released.seats.has(1)).toBe(false);
    expect((await request(stale)).status).toBe(409);
    const back = await join(await upgrade(fresh));
    expect(back.player).toBe(1);
    const running = worker.getState();
    expect(running?.phase === "running" && running.seats.get(1)?.connectionGen).toBeGreaterThan(1);
    expect(anchor.status).toBe("playing");
  } finally {
    await worker.closeRoom();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("waiting replication Worker services idle probes and Hello expiry without stepping", async () => {
  const { worker, scope, acceptedSockets, upgrade, join, advance, issue } = replicationWorker(2);
  try {
    const live = await join(await upgrade());
    const first = acceptedSockets[0]!;
    await upgrade(issue("late"));
    for (let frame = 0; frame < 300; frame++) {
      advance(1000 / 30);
      worker.stepOnce();
    }
    expect(acceptedSockets[1]!.closedState.closed).toBe(true);
    expect(worker.getState()?.phase).toBe("waiting");
    expect(worker.getApp()!.stepIndex).toBe(0);
    expect(first.sentFrames.length).toBeGreaterThanOrEqual(10);
    expect(live.status).toBe("playing");
    expect((await join(await upgrade(issue("other")))).player).toBe(2);
    expect(worker.stepOnce()).toBe(true);
    expect(worker.getApp()!.stepIndex).toBe(1);
  } finally {
    await worker.closeRoom();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("rollback Worker keeps the last socket until its replacement commits with zero grace", async () => {
  const roomId = "handoff";
  const ticketSecret = crypto.randomUUID();
  const tickets = createTicketAuthority({ secret: ticketSecret });
  const { state, acceptedSockets } = createMockDurableObjectState(roomId);
  let rejectPair = false;
  const Room = createRoomDurableObject({
    ticketSecret,
    gracePeriodMs: 0,
    maxPlayers: 1,
    enableIntervalTimer: false,
    buildApp: makeTestGameApp,
    webSocketPairFactory: () => {
      if (rejectPair) throw Error("upgrade unavailable");
      return createMockWebSocketPair();
    },
    createUpgradeResponse: () => new Response(null),
  });
  const worker = new Room(state, {});
  const connect = () => {
    const { token } = tickets.issue({
      roomId,
      roomInstanceId: roomId,
      playerId: "a",
      role: "player",
    });
    return worker.fetch(
      new Request("https://example.test/rooms/handoff", {
        headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "ticket." + token },
      }),
    );
  };
  try {
    expect((await connect()).status).toBe(200);
    const app = worker.getApp();
    const first = acceptedSockets[0]!;
    rejectPair = true;
    await expect(connect()).rejects.toThrow("upgrade unavailable");
    expect(first.closedState.closed).toBe(false);
    rejectPair = false;
    expect((await connect()).status).toBe(200);
    expect(first.closedState.closed).toBe(true);
    await worker.webSocketClose(first, 1000, "late close", true);
    expect(worker.connectedSocketCount()).toBe(1);
    expect(worker.getApp()).toBe(app);
    const active = worker.getState();
    expect(active?.phase === "running" && active.seats.get(0)).toMatchObject({
      playerId: "a",
      status: "connected",
      connectionGen: 3,
    });
  } finally {
    await worker.closeRoom();
  }
});
