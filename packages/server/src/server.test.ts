import { describe, expect, test } from "bun:test";
import { i16 } from "@takten/ecs";
import { buildApp, createApp, Time } from "@takten/core";
import {
  blockInput,
  defineNetMessage,
  definePredictedWorld,
  fixedLayout,
  joinGame,
  joinWorld,
  NetSessionError,
  netPlugin,
  Networked,
  type PeerAuth,
  replicationPlugin,
} from "@takten/net";
import { Platform } from "@takten/platform";
import { headlessPlatform } from "@takten/platform/headless";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Redacted, Schema, Scope } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSecurity,
} from "effect/http-api";
import { TestClock } from "effect/testing";
import { Rpc, RpcGroup } from "effect/rpc";
import { AdmissionRpc, createTaktenRpcServer } from "./rpc";

import {
  createBundledServer,
  createRoomManager,
  PayloadTooLargeError,
  redactTicketFromUrl,
  RoomCapacityError,
  RoomPolicyError,
  ServerDrainError,
  ServerWsTransport,
  TicketError,
  UnauthorizedError,
  WS_CLOSE_POLICY_VIOLATION,
} from "./index";
import {
  createInMemoryRoomTransport,
  testSocketTransport,
  type InMemoryRoomTransport,
} from "./testing";

function makeTestRoomApp(options: {
  readonly seed: number;
  readonly stepRate: number;
  readonly maxPlayers: number;
  readonly throwAtStep?: number;
}) {
  return createApp({
    seed: options.seed,
    stepRate: options.stepRate,
    deterministic: true,
    rollback: true,
  })
    .use(
      netPlugin({
        mode: "rollback",
        seats: options.maxPlayers,
        input: blockInput({
          name: `test_${options.maxPlayers}`,
          seats: options.maxPlayers,
          byteLength: 4,
          sample: () => {},
        }),
        version: "test-1",
      }),
    )
    .system("update", "count", () => (world) => {
      const step = world.resource(Time).step;
      if (options.throwAtStep !== undefined && step + 1 === options.throwAtStep) {
        throw new Error(`simulated crash at step ${step + 1}`);
      }
    });
}

class CurrentPlayer extends Context.Service<CurrentPlayer, string>()("@test/ServerPlayer") {}

class TestAuth extends HttpApiMiddleware.Service<
  TestAuth,
  { provides: CurrentPlayer; requires: never }
>()("@test/ServerAuth", {
  security: { bearer: HttpApiSecurity.bearer },
  error: UnauthorizedError,
}) {}

const DemoApi = HttpApi.make("demo").add(
  HttpApiGroup.make("echo")
    .add(
      HttpApiEndpoint.post("send", "/echo", {
        payload: Schema.Struct({ text: Schema.String }),
        success: Schema.Struct({ player: Schema.String, length: Schema.Int }),
        error: [PayloadTooLargeError],
      }),
    )
    .middleware(TestAuth)
    .prefix("/api"),
);

function makeDemoApiLayer() {
  const AuthLive = Layer.succeed(
    TestAuth,
    TestAuth.of({
      bearer: Effect.fn("TestAuth.bearer")(function* (httpEffect, { credential }) {
        if (Redacted.value(credential) !== "secret-bearer") {
          return yield* new UnauthorizedError({ error: "invalid bearer token" });
        }
        return yield* Effect.provideService(httpEffect, CurrentPlayer, "alice");
      }),
    }),
  );

  const EchoLive = HttpApiBuilder.group(DemoApi, "echo", (handlers) =>
    handlers.handle("send", ({ payload }) =>
      Effect.gen(function* () {
        const player = yield* CurrentPlayer;
        return { player, length: payload.text.length };
      }),
    ),
  );

  return HttpApiBuilder.layer(DemoApi).pipe(Layer.provide(EchoLive), Layer.provide(AuthLive));
}

describe("@takten/server in-memory deterministic lifecycle (InMemoryTransport + TestClock)", () => {
  test("room lifecycle, policy auth, full-room grace reclaim, grace expiry, and idle auto-reclaim", async () => {
    const transports = new Map<string, InMemoryRoomTransport>();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            stepRate: 10, // 100 ms per step
            maxPlayers: 1,
            gracePeriodMs: 1_000,
            idleTimeoutMs: 2_000,
            ticketSecret: "test-secret-key",
            transportFactory: (roomId) => {
              const t = createInMemoryRoomTransport();
              transports.set(roomId, t);
              return t;
            },
          });

          const room = yield* manager.createRoom({
            ownerId: "alice",
            roomId: "room-1",
            seed: 42,
            policy: {
              visibility: "invite_only",
              allowedPlayers: new Set(["bob"]),
              allowSpectators: false,
            },
          });

          // Unauthorized stranger cannot get a ticket.
          const strangerExit = yield* Effect.exit(
            manager.issueJoinTicket({ roomId: "room-1", playerId: "mallory" }),
          );
          expect(Exit.isFailure(strangerExit)).toBe(true);
          if (Exit.isFailure(strangerExit)) {
            const r = strangerExit.cause.reasons[0];
            expect(r?._tag === "Fail" && r.error).toBeInstanceOf(RoomPolicyError);
          }

          // Non-owner cannot start the room.
          const bobStartExit = yield* Effect.exit(manager.startRoom("room-1", "bob"));
          expect(Exit.isFailure(bobStartExit)).toBe(true);

          // Owner issues ticket, upgrades atomically, connects in memory.
          const t1 = yield* manager.issueJoinTicket({ roomId: "room-1", playerId: "alice" });
          const admitted1 = manager.acceptWsUpgrade("room-1", t1.token);
          expect(admitted1.ok).toBe(true);
          if (!admitted1.ok) return;

          const transport = transports.get("room-1")!;
          const conn1 = transport.connectClient(admitted1.auth);

          // Start room -> simulation steps deterministically with TestClock.
          yield* manager.startRoom("room-1", "alice");
          expect(room.state.phase).toBe("running");

          yield* TestClock.adjust("500 millis");
          expect(room.app.world.resource(Time).step).toBeGreaterThanOrEqual(4);

          // Disconnect alice -> seat 0 stays grace-reserved for 1000 ms.
          conn1.client.close("drop");
          transport.network.advance(0);
          expect(room.state.phase === "running" && room.state.seats.get(0)?.status).toBe(
            "disconnected",
          );

          // Invited player bob is rejected while room is full with alice's reserved seat.
          const bobTicketExit = yield* Effect.exit(
            manager.issueJoinTicket({ roomId: "room-1", playerId: "bob" }),
          );
          expect(Exit.isFailure(bobTicketExit)).toBe(true);
          if (Exit.isFailure(bobTicketExit)) {
            const r = bobTicketExit.cause.reasons[0];
            expect(r?._tag === "Fail" && r.error).toBeInstanceOf(RoomCapacityError);
          }

          // Alice reclaims her reserved seat within grace window with higher connectionGen.
          const t2 = yield* manager.issueJoinTicket({ roomId: "room-1", playerId: "alice" });
          const admitted2 = manager.acceptWsUpgrade("room-1", t2.token);
          expect(admitted2.ok).toBe(true);
          if (!admitted2.ok) return;
          expect(admitted2.auth.connectionGen).toBeGreaterThan(admitted1.auth.connectionGen);
          const conn2 = transport.connectClient(admitted2.auth);
          expect(room.state.phase === "running" && room.state.seats.get(0)?.status).toBe(
            "connected",
          );

          // Disconnect again and let gracePeriodMs expire -> seat released; then idleTimeoutMs -> auto-closed.
          conn2.client.close("leave");
          transport.network.advance(0);
          yield* TestClock.adjust("1100 millis");
          expect(room.state.phase === "running" && room.state.seats.size).toBe(0);

          yield* TestClock.adjust("1200 millis");
          const closedState = yield* room.closed;
          expect(closedState.phase).toBe("closed");
          expect(closedState.closeReason).toBe("idle_timeout");
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("isolates single-room simulation exceptions without affecting sibling rooms", async () => {
    const transports = new Map<string, InMemoryRoomTransport>();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ roomId, seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({
                seed,
                stepRate,
                maxPlayers,
                throwAtStep: roomId === "crash-room" ? 2 : undefined,
              }),
            stepRate: 10,
            idleTimeoutMs: 60_000,
            ticketSecret: "isolation-secret",
            transportFactory: (roomId) => {
              const t = createInMemoryRoomTransport();
              transports.set(roomId, t);
              return t;
            },
          });

          const badRoom = yield* manager.createRoom({ ownerId: "a", roomId: "crash-room" });
          const goodRoom = yield* manager.createRoom({ ownerId: "b", roomId: "healthy-room" });

          const tA = yield* manager.issueJoinTicket({ roomId: "crash-room", playerId: "a" });
          const admA = manager.acceptWsUpgrade("crash-room", tA.token);
          expect(admA.ok).toBe(true);
          if (admA.ok) transports.get("crash-room")!.connectClient(admA.auth);

          const tB = yield* manager.issueJoinTicket({ roomId: "healthy-room", playerId: "b" });
          const admB = manager.acceptWsUpgrade("healthy-room", tB.token);
          expect(admB.ok).toBe(true);
          if (admB.ok) transports.get("healthy-room")!.connectClient(admB.auth);

          yield* manager.startRoom("crash-room", "a");
          yield* manager.startRoom("healthy-room", "b");

          yield* TestClock.adjust("500 millis");
          const badClosed = yield* badRoom.closed;
          expect(badClosed.closeReason).toBe("simulation_error");
          expect(goodRoom.state.phase).toBe("running");
          expect(goodRoom.app.world.resource(Time).step).toBeGreaterThanOrEqual(4);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("settling snapshot failure and timeout always log error, broadcast close reason, and reach closed", async () => {
    const transports = new Map<string, InMemoryRoomTransport>();

    // Case 1: Snapshot fails with an Error
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            stepRate: 10,
            settleTimeoutMs: 500,
            ticketSecret: "settle-fail-secret",
            onDrainSnapshot: () => Effect.fail(new Error("db disk full")),
            transportFactory: (roomId) => {
              const t = createInMemoryRoomTransport();
              transports.set(roomId, t);
              return t;
            },
          });

          const room = yield* manager.createRoom({ ownerId: "u1", roomId: "fail-settle" });
          const t = yield* manager.issueJoinTicket({ roomId: "fail-settle", playerId: "u1" });
          const adm = manager.acceptWsUpgrade("fail-settle", t.token);
          if (adm.ok) transports.get("fail-settle")!.connectClient(adm.auth);

          const closed = yield* manager.closeRoom("fail-settle", "manual");
          expect(closed.phase).toBe("closed");
          expect(closed.closeReason).toBe("settle_failed");
          expect(closed.settleError).toContain("db disk full");
          expect(transports.get("fail-settle")!.closedNotices.at(-1)?.reason).toBe("settle_failed");
          expect(manager.getRoom("fail-settle")).toBeUndefined();
          expect(room.state.phase).toBe("closed");
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );

    // Case 2: Snapshot hangs forever -> bounded by settleTimeoutMs
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            stepRate: 10,
            settleTimeoutMs: 300,
            ticketSecret: "settle-timeout-secret",
            onDrainSnapshot: () => Effect.never,
            transportFactory: (roomId) => {
              const t = createInMemoryRoomTransport();
              transports.set(roomId, t);
              return t;
            },
          });

          yield* manager.createRoom({ ownerId: "u1", roomId: "hang-settle" });
          const closeFiber = yield* Effect.forkChild(manager.closeRoom("hang-settle", "manual"));
          yield* TestClock.adjust("350 millis");
          const closed = yield* Fiber.join(closeFiber);
          expect(closed.phase).toBe("closed");
          expect(closed.closeReason).toBe("settle_timeout");
          expect(transports.get("hang-settle")!.closedNotices.at(-1)?.reason).toBe(
            "settle_timeout",
          );
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("client joins in-memory room via joinGame with server-authoritative PeerAuth", async () => {
    const transports = new Map<string, InMemoryRoomTransport>();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            stepRate: 20,
            ticketSecret: "join-game-secret",
            transportFactory: (roomId) => {
              const t = createInMemoryRoomTransport();
              transports.set(roomId, t);
              return t;
            },
          });
          const room = yield* manager.createRoom({ ownerId: "p1", roomId: "net-room" });
          const t = yield* manager.issueJoinTicket({ roomId: "net-room", playerId: "p1" });
          const adm = manager.acceptWsUpgrade("net-room", t.token);
          expect(adm.ok).toBe(true);
          if (!adm.ok) return;

          const transport = transports.get("net-room")!;
          const { client } = transport.prepareClient(adm.auth);

          const clientApp = yield* buildApp(
            makeTestRoomApp({ seed: room.seed, stepRate: 20, maxPlayers: 4 }),
          );
          const joined = yield* joinGame(clientApp, {
            transport: client,
            clock: room.platform.clock,
          });
          transport.network.advance(0);
          yield* TestClock.adjust("1 second");
          expect(room.app.stepIndex).toBe(0);
          expect(room.platform.clock.now()).toBe(0);
          yield* manager.startRoom("net-room", "p1");
          for (let i = 0; i < 6; i++) {
            clientApp.frame(0.05);
            transport.network.advance(50);
            yield* TestClock.adjust("50 millis");
            transport.network.advance(50);
            clientApp.frame(0.05);
          }

          expect(joined.seat).toBe(0);
          expect(room.host.players.length).toBe(1);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });
});

for (const [gracePeriodMs, phase] of [
  [0, "running"],
  [30_000, "draining"],
] as const)
  test("rollback WebSocket replaces the last online player atomically while " + phase, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const manager = yield* createRoomManager({
          buildApp: makeTestRoomApp,
          maxPlayers: 1,
          gracePeriodMs,
        });
        const room = yield* manager.createRoom({ ownerId: "owner" });
        const { roomId, transport } = room;
        if (!(transport instanceof ServerWsTransport)) throw Error("expected a WebSocket room");
        const claim = Effect.fnUntraced(function* () {
          const ticket = yield* manager.issueJoinTicket({ roomId, playerId: "a" });
          const result = manager.acceptWsUpgrade(roomId, ticket.token);
          if (!result.ok) throw result.error;
          return result.auth;
        });
        const closed: number[] = [];
        const open = (auth: PeerAuth) => {
          const socket = {
            getBufferedAmount: () => 0,
            sendBinary: (data: Uint8Array | ArrayBuffer) => data.byteLength,
            close: () => closed.push(auth.connectionGen),
          };
          const peer = transport.attachSocket(socket, auth);
          return { peer, socket };
        };
        const first = open(yield* claim());
        yield* manager.startRoom(roomId, "owner");
        if (phase === "draining") {
          yield* Effect.forkChild(manager.drain());
          yield* TestClock.adjust("1 millis");
        }
        try {
          const delayed = yield* claim();
          const fresh = yield* claim();
          open(delayed);
          expect(closed).toEqual([2]);
          const next = open(fresh);
          expect(closed).toEqual([2, 1]);
          expect(room.host.releaseSeat(0)).toBe(false);
          transport.handleClose(first.socket, 1000, "late");
          const last = open(yield* claim());
          transport.handleClose(next.socket, 1000, "late");
          yield* TestClock.adjust("1 millis");
          expect(closed).toEqual([2, 1, 3]);
          expect(room.state.phase).toBe(phase);
          expect(room.state.phase === phase && room.state.seats.get(0)).toMatchObject({
            status: "connected",
            playerId: "a",
            peer: last.peer,
            connectionGen: 4,
          });
          transport.handleClose(last.socket, 1000, "left");
          yield* TestClock.adjust("1 millis");
          if (phase === "draining") expect(room.state.phase).toBe("closed");
          else expect(room.state.phase === phase && room.state.seats.size).toBe(0);
        } finally {
          if (manager.getRoom(roomId)) yield* manager.closeRoom(roomId);
        }
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
  );

describe("@takten/server real Bun.serve integration (HTTP + chunked 413 + native WS + drain)", () => {
  test("serves Effect HttpApi with Cache-Control: no-store, 401 auth, and chunked (no Content-Length) streaming 413", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const server = await Effect.runPromise(
        createBundledServer({
          port: 0,
          apiLayer: makeDemoApiLayer(),
          maxBodyBytes: 128,
          rooms: {
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            ticketSecret: "http-test-secret",
          },
        }).pipe(Scope.provide(scope)),
      );

      // 1. /healthz & /readyz
      const healthz = await fetch(`${server.url}/healthz`);
      expect(healthz.status).toBe(200);
      expect(healthz.headers.get("cache-control")).toBe("no-store");

      const readyz = await fetch(`${server.url}/readyz`);
      expect(readyz.status).toBe(200);
      expect(readyz.headers.get("cache-control")).toBe("no-store");

      // 2. End-to-end POST via Platform.httpSend (headlessPlatform)
      const ok = await Effect.runPromise(
        Effect.gen(function* () {
          const platform = yield* Platform;
          return yield* platform.httpSend({
            url: `${server.url}/api/echo`,
            method: "POST",
            header: {
              "content-type": "application/json",
              authorization: "Bearer secret-bearer",
            },
            data: JSON.stringify({ text: "hello" }),
          });
        }).pipe(Effect.provide(headlessPlatform())),
      );
      expect(ok.statusCode).toBe(200);
      expect(ok.header["cache-control"]).toBe("no-store");
      expect(JSON.parse(ok.data as string)).toEqual({ player: "alice", length: 5 });

      // 3. Unauthorized returns 401 + Cache-Control: no-store
      const unauth = await fetch(`${server.url}/api/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "nope" }),
      });
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("cache-control")).toBe("no-store");

      // 4. Chunked transfer encoding (ReadableStream body, NO Content-Length header) exceeding 128 bytes -> 413 JSON!
      const chunkedStream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('{"text":"'));
          for (let i = 0; i < 16; i++) {
            controller.enqueue(encoder.encode("0123456789abcdef")); // 256 bytes > 128 byte cap
          }
          controller.enqueue(encoder.encode('"}'));
          controller.close();
        },
      });
      const oversized = await fetch(`${server.url}/api/echo`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-bearer",
        },
        body: chunkedStream,
      });
      expect(oversized.status).toBe(413);
      expect(oversized.headers.get("cache-control")).toBe("no-store");
      const errJson = (await oversized.json()) as { _tag: string; maxBytes: number };
      expect(errJson._tag).toBe("PayloadTooLargeError");
      expect(errJson.maxBytes).toBe(128);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("enforces single-use jti anti-replay (concurrent & sequential), real WS upgrade, waitingBytes, and rate-limit 1008", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const server = await Effect.runPromise(
        createBundledServer({
          port: 0,
          rooms: {
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            stepRate: 20,
            ticketSecret: "ws-integration-secret",
            rateLimit: { messagesPerSecond: 5, burst: 3 },
          },
        }).pipe(Scope.provide(scope)),
      );

      const room = await Effect.runPromise(
        server.rooms.createRoom({ ownerId: "alice", roomId: "ws-room" }),
      );
      const issued = await Effect.runPromise(
        server.rooms.issueJoinTicket({ roomId: "ws-room", playerId: "alice" }),
      );

      // Concurrent replay race: 5 simultaneous upgrades with the exact same single-use ticket.
      // Synchronously consumed before server.upgrade -> strictly 1 succeeds, 4 fail!
      const wsBase = server.wsUrl("ws-room");
      const ordinary = await fetch(
        wsBase.replace("ws:", "http:") + "?ticket=" + encodeURIComponent(issued.token),
      );
      expect(ordinary.status).toBe(426);
      const attemptConnect = (protocols?: string[]) =>
        new Promise<{ readonly opened: boolean; readonly ws?: WebSocket }>((resolve) => {
          const ws = protocols
            ? new WebSocket(wsBase, protocols)
            : new WebSocket(`${wsBase}?ticket=${encodeURIComponent(issued.token)}`);
          ws.binaryType = "arraybuffer";
          let done = false;
          ws.onopen = () => {
            if (done) return;
            done = true;
            resolve({ opened: true, ws });
          };
          ws.onerror = () => {
            if (done) return;
            done = true;
            resolve({ opened: false });
          };
          ws.onclose = () => {
            if (done) return;
            done = true;
            resolve({ opened: false });
          };
        });

      expect((await attemptConnect()).opened).toBe(false);
      const raceResults = await Promise.all([
        attemptConnect([`ticket.${issued.token}`, "takten.v1"]),
        attemptConnect([`ticket.${issued.token}`, "takten.v1"]),
        attemptConnect([`ticket.${issued.token}`, "takten.v1"]),
        attemptConnect([`ticket.${issued.token}`, "takten.v1"]),
      ]);
      const opened = raceResults.filter((r) => r.opened);
      expect(opened.length).toBe(1);
      expect(opened[0]!.ws?.protocol).toBe("takten.v1");

      expect((await attemptConnect()).opened).toBe(false);
      // HTTP requests never enter the ticket authority.
      const replayRes = await fetch(
        `${server.url}/rooms/ws-room/ws?ticket=${encodeURIComponent(issued.token)}`,
      );
      expect(replayRes.status).toBe(426);

      // Verify room recorded connected seat and transport waitingBytes() returns numeric bufferedAmount.
      await expect
        .poll(
          () => room.state.phase === "waiting" && room.state.seats.get(0)?.status === "connected",
          { interval: 5, timeout: 2000, message: "seat 0 connected" },
        )
        .toBe(true);
      const seat0 = room.state.phase === "waiting" ? room.state.seats.get(0) : undefined;
      expect(seat0?.status).toBe("connected");
      const peerId = seat0?.status === "connected" ? seat0.peer : 1;
      expect(typeof room.transport.waitingBytes(peerId)).toBe("number");
      expect(room.transport.waitingBytes(peerId)).toBeGreaterThanOrEqual(0);

      // Flood inbound frames beyond burst=3 -> server closes connection with 1008 Policy Violation.
      const winnerWs = opened[0]!.ws!;
      const closeEvent = new Promise<{ code: number; reason: string }>((resolve) => {
        winnerWs.onclose = (ev) => resolve({ code: ev.code, reason: ev.reason });
      });
      for (let i = 0; i < 10; i++) {
        winnerWs.send(new Uint8Array([i, 1, 2, 3]));
      }
      const closed = await closeEvent;
      expect(closed.code).toBe(WS_CLOSE_POLICY_VIOLATION);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("graceful drain flips /readyz to 503, keeps running room stepping during draining, snapshots on settling, and closes cleanly", async () => {
    const scope = Scope.makeUnsafe();
    const snapshots: { roomId: string; steps: number; reason: string }[] = [];
    const snapshotGate = Deferred.makeUnsafe<void>();

    try {
      const server = await Effect.runPromise(
        createBundledServer({
          port: 0,
          rooms: {
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            stepRate: 50, // 20 ms per step
            drainTimeoutMs: 140,
            settleTimeoutMs: 1_000,
            ticketSecret: "drain-test-secret",
            onDrainSnapshot: ({ roomId, app, reason }) =>
              Effect.gen(function* () {
                snapshots.push({
                  roomId,
                  steps: app.world.resource(Time).step,
                  reason,
                });
                yield* Deferred.succeed(snapshotGate, undefined);
              }),
          },
        }).pipe(Scope.provide(scope)),
      );

      const room = await Effect.runPromise(
        server.rooms.createRoom({ ownerId: "p1", roomId: "drain-room" }),
      );
      const ticket = await Effect.runPromise(
        server.rooms.issueJoinTicket({ roomId: "drain-room", playerId: "p1" }),
      );
      const ws = new WebSocket(server.wsUrl("drain-room"), ["ticket." + ticket.token, "takten.v1"]);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("ws failed to open"));
      });
      const wsClosed = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.onclose = (ev) => resolve({ code: ev.code, reason: ev.reason });
      });

      await Effect.runPromise(server.rooms.startRoom("drain-room", "p1"));
      await expect
        .poll(() => room.app.world.resource(Time).step, { interval: 5, timeout: 2000 })
        .toBeGreaterThan(0);
      const stepsBeforeDrain = room.app.world.resource(Time).step;

      // Start drain asynchronously so we can inspect /readyz and continued stepping during `draining`.
      const drainFiber = Effect.runFork(server.drain("server_drain"));
      await expect.poll(() => room.state.phase, { interval: 5, timeout: 2000 }).toBe("draining");

      // /readyz is now 503 and creating a new room is rejected with ServerDrainError.
      const readyzDuringDrain = await fetch(`${server.url}/readyz`);
      expect(readyzDuringDrain.status).toBe(503);
      const newRoomExit = await Effect.runPromiseExit(server.rooms.createRoom({ ownerId: "p2" }));
      expect(Exit.isFailure(newRoomExit)).toBe(true);
      if (Exit.isFailure(newRoomExit)) {
        const r = newRoomExit.cause.reasons[0];
        expect(r?._tag === "Fail" && r.error).toBeInstanceOf(ServerDrainError);
      }

      // Wait for drain to finish settling & closing.
      expect(await Effect.runPromise(Effect.flip(Fiber.join(drainFiber)))).toMatchObject({
        reason: "drain_deadline",
      });
      const closedNotice = await wsClosed;
      expect(snapshots.length).toBe(1);
      expect(snapshots[0]!.roomId).toBe("drain-room");
      // Proves the room KEPT stepping during `draining` before entering `settling`!
      expect(snapshots[0]!.steps).toBeGreaterThan(stepsBeforeDrain);
      expect(room.state.phase).toBe("closed");
      expect(closedNotice.code).toBe(1001);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("atomic creating reservation blocks duplicate ID, capacity bypass, and zombie room during drain (#2)", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>();
          const enteredLayer = yield* Deferred.make<void>();

          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }).layer(
                Layer.effectDiscard(
                  Effect.gen(function* () {
                    yield* Deferred.succeed(enteredLayer, undefined);
                    yield* Deferred.await(gate);
                  }),
                ),
              ),
            maxRooms: 1,
            ticketSecret: "creating-race-secret",
          });

          // Start creating room "dup-id", suspended inside AppBuilder.layer.
          const firstFiber = yield* Effect.forkChild(
            manager.createRoom({ ownerId: "a", roomId: "dup-id" }),
          );
          yield* Deferred.await(enteredLayer);

          // Duplicate ID while first is still `creating` is rejected immediately.
          const dupExit = yield* Effect.exit(
            manager.createRoom({ ownerId: "b", roomId: "dup-id" }),
          );
          expect(Exit.isFailure(dupExit)).toBe(true);
          if (Exit.isFailure(dupExit)) {
            const r = dupExit.cause.reasons[0];
            expect(r?._tag === "Fail" && r.error).toBeInstanceOf(RoomCapacityError);
          }

          // Different ID also respects `maxRooms: 1` while first is `creating`.
          const capExit = yield* Effect.exit(
            manager.createRoom({ ownerId: "b", roomId: "other-id" }),
          );
          expect(Exit.isFailure(capExit)).toBe(true);
          if (Exit.isFailure(capExit)) {
            const r = capExit.cause.reasons[0];
            expect(r?._tag === "Fail" && r.error).toBeInstanceOf(RoomCapacityError);
          }

          // Draining while `creating` aborts pending room creation so releasing `gate` leaves 0 active rooms.
          const drainFiber = yield* Effect.forkChild(manager.drain("server_drain"));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(drainFiber);
          const firstExit = yield* Fiber.await(firstFiber);
          expect(Exit.isFailure(firstExit)).toBe(true);
          expect(manager.listRooms().length).toBe(0);
        }),
      ),
    );
  });

  test("interrupted closeRoom/drain never strands settling, catches sync throw, and bounds uninterruptible snapshot (#3)", async () => {
    // 1. Interrupted caller of closeRoom does NOT kill manager-owned settle; subsequent drain finishes cleanly.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const snapStarted = yield* Deferred.make<void>();
          const snapRelease = yield* Deferred.make<void>();

          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            settleTimeoutMs: 5_000,
            ticketSecret: "interrupt-settle-secret",
            onDrainSnapshot: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(snapStarted, undefined);
                yield* Deferred.await(snapRelease);
              }),
          });

          const room = yield* manager.createRoom({ ownerId: "u1", roomId: "r-int" });
          const callerFiber = yield* Effect.forkChild(manager.closeRoom("r-int", "manual"));
          yield* Deferred.await(snapStarted);
          yield* Fiber.interrupt(callerFiber);

          // Now release snapshot and call drain(); must complete cleanly without hanging!
          yield* Deferred.succeed(snapRelease, undefined);
          yield* manager.drain("server_drain");
          expect(room.state.phase).toBe("closed");
        }),
      ),
    );

    // 2. Synchronous throw inside onDrainSnapshot is caught and reaches `closed` (`settle_failed`).
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            ticketSecret: "sync-throw-secret",
            onDrainSnapshot: () => {
              throw new Error("sync boom before Effect");
            },
          });

          yield* manager.createRoom({ ownerId: "u1", roomId: "r-sync" });
          const closed = yield* manager.closeRoom("r-sync", "manual");
          expect(closed.phase).toBe("closed");
          expect(closed.closeReason).toBe("settle_failed");
          expect(closed.settleError).toContain("sync boom before Effect");
        }),
      ),
    );

    // 3. Uninterruptible slow snapshot still closes near settleTimeoutMs (hard bound via raceFirst).
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            settleTimeoutMs: 25,
            ticketSecret: "unint-snap-secret",
            onDrainSnapshot: () => Effect.uninterruptible(Effect.sleep("400 millis")),
          });

          yield* manager.createRoom({ ownerId: "u1", roomId: "r-unint" });
          const startedAt = performance.now();
          const closed = yield* manager.closeRoom("r-unint", "manual");
          const elapsedMs = performance.now() - startedAt;
          expect(closed.phase).toBe("closed");
          expect(closed.closeReason).toBe("settle_timeout");
          // Must finish well before the 400ms uninterruptible snapshot finishes.
          expect(elapsedMs).toBeLessThan(250);
        }),
      ),
    );

    // 4. Interrupting first server.drain() caller: second server.drain() genuinely waits for shutdown completion.
    const scope = Scope.makeUnsafe();
    try {
      const snapEntered = Deferred.makeUnsafe<void>();
      const snapDone = Deferred.makeUnsafe<void>();
      let snapshotFinished = false;

      const server = await Effect.runPromise(
        createBundledServer({
          port: 0,
          rooms: {
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            settleTimeoutMs: 2_000,
            ticketSecret: "reentrant-drain-secret",
            onDrainSnapshot: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(snapEntered, undefined);
                yield* Deferred.await(snapDone);
                snapshotFinished = true;
              }),
          },
        }).pipe(Scope.provide(scope)),
      );

      await Effect.runPromise(server.rooms.createRoom({ ownerId: "p1", roomId: "re-room" }));
      const firstDrain = Effect.runFork(server.drain("server_drain"));
      await Effect.runPromise(Deferred.await(snapEntered));
      await Effect.runPromise(Fiber.interrupt(firstDrain));

      // Second drain call MUST wait until the shared drain task actually finishes, not return early.
      const secondDrain = Effect.runFork(server.drain("server_drain"));
      await new Promise((r) => setTimeout(r, 25));
      expect(snapshotFinished).toBe(false);

      await Effect.runPromise(Deferred.succeed(snapDone, undefined));
      await Effect.runPromise(Fiber.join(secondDrain));
      expect(snapshotFinished).toBe(true);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("binds tickets to un-reusable roomInstanceId and re-checks policy on upgrade (#4)", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            ticketSecret: "instance-binding-secret",
          });

          // Public room issues ticket for stranger "mallory".
          yield* manager.createRoom({
            ownerId: "owner-a",
            roomId: "reused-id",
            policy: { visibility: "public", allowSpectators: true },
          });
          const oldTicket = yield* manager.issueJoinTicket({
            roomId: "reused-id",
            playerId: "mallory",
          });

          // Close room and recreate a PRIVATE room under the same `roomId` with a different owner.
          yield* manager.closeRoom("reused-id", "manual");
          yield* manager.createRoom({
            ownerId: "owner-b",
            roomId: "reused-id",
            policy: { visibility: "private", allowSpectators: false },
          });

          const admission = manager.acceptWsUpgrade("reused-id", oldTicket.token);
          expect(admission.ok).toBe(false);
          if (!admission.ok) {
            expect(admission.status).toBe(401);
            expect(admission.error).toBeInstanceOf(TicketError);
            expect((admission.error as TicketError).reason).toBe("wrong_instance");
          }

          // Even a freshly forged ticket with the new roomInstanceId is rejected if policy denies the player.
          const newRoom = manager.getRoom("reused-id")!;
          const policyMismatchTicket = manager.tickets.issue({
            roomId: "reused-id",
            roomInstanceId: newRoom.roomInstanceId,
            playerId: "mallory",
            role: "player",
          });
          const denied = manager.acceptWsUpgrade("reused-id", policyMismatchTicket.token);
          expect(denied.ok).toBe(false);
          if (!denied.ok) {
            expect(denied.status).toBe(403);
            expect(denied.error).toBeInstanceOf(RoomPolicyError);
          }
        }),
      ),
    );
  });

  test("pre-issuing two tickets for an empty 2-seat room seats both players cleanly without colliding on seat 0 (#6)", async () => {
    const transports = new Map<string, InMemoryRoomTransport>();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            stepRate: 20,
            maxPlayers: 2,
            ticketSecret: "pre-issue-seats-secret",
            transportFactory: (roomId) => {
              const t = createInMemoryRoomTransport();
              transports.set(roomId, t);
              return t;
            },
          });

          const room = yield* manager.createRoom({
            ownerId: "alice",
            roomId: "two-seat",
            maxPlayers: 2,
          });

          // Issue BOTH tickets before either player connects.
          const ticketA = yield* manager.issueJoinTicket({ roomId: "two-seat", playerId: "alice" });
          const ticketB = yield* manager.issueJoinTicket({ roomId: "two-seat", playerId: "bob" });
          expect(ticketA.payload.seat).toBeUndefined();
          expect(ticketB.payload.seat).toBeUndefined();

          const admA = manager.acceptWsUpgrade("two-seat", ticketA.token);
          const admB = manager.acceptWsUpgrade("two-seat", ticketB.token);
          expect(admA.ok).toBe(true);
          expect(admB.ok).toBe(true);
          if (!admA.ok || !admB.ok) return;
          expect(admA.auth.seat).toBe(0);
          expect(admB.auth.seat).toBe(1);

          const transport = transports.get("two-seat")!;
          const cA = transport.prepareClient(admA.auth);
          const cB = transport.prepareClient(admB.auth);

          const appA = yield* buildApp(
            makeTestRoomApp({ seed: room.seed, stepRate: 20, maxPlayers: 2 }),
          );
          const appB = yield* buildApp(
            makeTestRoomApp({ seed: room.seed, stepRate: 20, maxPlayers: 2 }),
          );
          const clock = { now: () => transport.network.now };
          const joinedA = yield* joinGame(appA, { transport: cA.client, clock });
          const joinedB = yield* joinGame(appB, { transport: cB.client, clock });
          transport.network.advance(0);
          yield* manager.startRoom("two-seat", "alice");

          // For one second, A sends halfway between server ticks and B sends on the tick.
          for (let i = 0; i < 20; i++) {
            for (const app of [appA, appB]) {
              transport.network.advance(25);
              yield* TestClock.adjust("25 millis");
              transport.network.advance(0);
              app.frame(0.05);
              transport.network.advance(0);
            }
          }

          expect([joinedA.status, joinedB.status]).toEqual(["playing", "playing"]);
          expect(joinedA.seat).toBe(0);
          expect(joinedB.seat).toBe(1);
          expect(room.host.players.map((p) => p.seat)).toEqual([0, 1]);
          expect(room.state.phase === "running" && room.state.seats.size).toBe(2);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("redactTicketFromUrl strips percent-encoded and mixed-case ticket query keys (#7)", () => {
    expect(redactTicketFromUrl("http://127.0.0.1/rooms/r1/ws?%74icket=secret123&mode=1")).toBe(
      "http://127.0.0.1/rooms/r1/ws?%74icket=[REDACTED]&mode=1",
    );
    expect(redactTicketFromUrl("http://127.0.0.1/rooms/r1/ws?a=1&tick%65t=secret456#top")).toBe(
      "http://127.0.0.1/rooms/r1/ws?a=1&tick%65t=[REDACTED]#top",
    );
    expect(redactTicketFromUrl("/rooms/r1/ws?TICKET=secret789")).toBe(
      "/rooms/r1/ws?TICKET=[REDACTED]",
    );
  });

  test("cancelling suspended createRoom cleans up creatingRooms and never hangs subsequent drain()", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          let block = true;

          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }).layer(
                Layer.effectDiscard(
                  Effect.gen(function* () {
                    if (!block) return;
                    yield* Deferred.succeed(entered, undefined);
                    yield* Effect.never;
                  }),
                ),
              ),
            maxRooms: 1,
            ticketSecret: "cancel-create-secret",
          });

          const createFiber = yield* Effect.forkChild(
            manager.createRoom({ ownerId: "a", roomId: "cancelled-room" }),
          );
          yield* Deferred.await(entered);
          yield* Fiber.interrupt(createFiber);

          // Placeholder MUST be gone: same roomId can be created again and drain() completes cleanly.
          expect(manager.getRoomState("cancelled-room")).toBeUndefined();

          // 0-step immediate interrupts (before setupFiber takes a single step) MUST also never leak or hang drain().
          for (let i = 0; i < 10; i++) {
            const immediateFiber = yield* Effect.forkChild(
              manager.createRoom({ ownerId: "a", roomId: `zero-step-${i}` }),
            );
            yield* Fiber.interrupt(immediateFiber);
            expect(manager.getRoomState(`zero-step-${i}`)).toBeUndefined();
          }

          block = false;
          const recreated = yield* manager.createRoom({ ownerId: "a", roomId: "cancelled-room" });
          expect(recreated.state.phase).toBe("waiting");
          yield* manager.drain("server_drain");
          expect(recreated.state.phase).toBe("closed");
        }),
      ),
    );
  });

  test("concurrent Scope.close waits for BundledServer.drain() until settling rooms reach closed", async () => {
    const scope = Scope.makeUnsafe();
    const snapEntered = Deferred.makeUnsafe<void>();
    const snapRelease = Deferred.makeUnsafe<void>();
    let drainFinished = false;
    let roomClosedBeforeDrainReturn = false;

    const server = await Effect.runPromise(
      createBundledServer({
        port: 0,
        rooms: {
          buildApp: ({ seed, stepRate, maxPlayers }) =>
            makeTestRoomApp({ seed, stepRate, maxPlayers }),
          settleTimeoutMs: 2_000,
          ticketSecret: "scope-drain-barrier-secret",
          onDrainSnapshot: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(snapEntered, undefined);
              yield* Deferred.await(snapRelease);
            }),
        },
      }).pipe(Scope.provide(scope)),
    );

    const room = await Effect.runPromise(
      server.rooms.createRoom({ ownerId: "p1", roomId: "settling-room" }),
    );

    const drainFiber = Effect.runFork(
      server.drain("server_drain").pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            roomClosedBeforeDrainReturn = room.state.phase === "closed";
            drainFinished = true;
          }),
        ),
      ),
    );
    await Effect.runPromise(Deferred.await(snapEntered));

    // Close scope concurrently while room is still in `settling`: NEITHER drain nor Scope.close may return early!
    const closeFiber = Effect.runFork(Scope.close(scope, Exit.void));
    await new Promise((r) => setTimeout(r, 30));
    expect(drainFinished).toBe(false);
    expect(room.state.phase).toBe("settling");

    // Release snapshot -> both drain() and Scope.close() finish only after room reaches `closed`.
    await Effect.runPromise(Deferred.succeed(snapRelease, undefined));
    await Effect.runPromise(Fiber.join(drainFiber));
    await Effect.runPromise(Fiber.join(closeFiber));
    expect(drainFinished).toBe(true);
    expect(roomClosedBeforeDrainReturn).toBe(true);
    expect(room.state.phase).toBe("closed");
  });

  test("preserves original initialization error when createRoom fails outside draining", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }).layer(
                Layer.effectDiscard(Effect.fail(new Error("plugin init boom"))),
              ),
            ticketSecret: "init-error-preserve-secret",
          });

          const exit = yield* Effect.exit(
            manager.createRoom({ ownerId: "alice", roomId: "bad-init-room" }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const reason = exit.cause.reasons[0];
            expect(reason?._tag).toBe("Fail");
            if (reason?._tag === "Fail") {
              expect(reason.error).not.toBeInstanceOf(ServerDrainError);
              expect(reason.error).toBeInstanceOf(Error);
              expect((reason.error as Error).message).toBe("plugin init boom");
            }
          }
          expect(manager.isDraining()).toBe(false);
          expect(manager.getRoomState("bad-init-room")).toBeUndefined();
        }),
      ),
    );
  });

  test("Bundled O(1) scalar nextBundledRoomEpoch grows monotonically across reused roomId rebuilds while closedStates stays bounded <= 1024 (R16-2, R17-1)", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            ticketSecret: "bundled-epoch-scalar-secret",
          });

          // Create and close 1,100 distinct temporary rooms: closedStates must stay bounded <= 1,024!
          for (let i = 0; i < 1_100; i++) {
            const tempId = `temp-room-${i}`;
            yield* manager.createRoom({ ownerId: "host", roomId: tempId });
            yield* manager.closeRoom(tempId, "manual");
          }
          expect(manager.listRooms()).toHaveLength(0);
          // Oldest entries (> 1,024 ago) were evicted; newest entries remain retained
          expect(manager.getRoomState("temp-room-0")).toBeUndefined();
          expect(manager.getRoomState("temp-room-1099")?.phase).toBe("closed");

          // Reused roomId closes and rebuilds with strictly increasing fenceEpoch (e2 > e1) and fresh roomInstanceId
          const r1 = yield* manager.createRoom({ ownerId: "alice", roomId: "reused-room" });
          const e1 = r1.fenceEpoch;
          expect(e1).toBe(1101n);
          const ticket1 = yield* manager.issueJoinTicket({
            roomId: "reused-room",
            playerId: "bob",
          });
          expect(ticket1.payload.fenceEpoch).toBe(e1);

          yield* manager.closeRoom("reused-room", "manual");

          const r2 = yield* manager.createRoom({ ownerId: "alice", roomId: "reused-room" });
          const e2 = r2.fenceEpoch;
          expect(e2).toBeGreaterThan(e1);
          expect(e2).toBe(1102n);
          expect(r2.roomInstanceId).not.toBe(r1.roomInstanceId);

          // Old ticket from r1 is rejected with 401 wrong_instance; new ticket from r2 succeeds
          const rejected = manager.acceptWsUpgrade("reused-room", ticket1.token);
          expect(rejected.ok).toBe(false);
          if (!rejected.ok) {
            expect(rejected.status).toBe(401);
          }

          const ticket2 = yield* manager.issueJoinTicket({
            roomId: "reused-room",
            playerId: "bob",
          });
          expect(ticket2.payload.fenceEpoch).toBe(e2);
          const admitted = manager.acceptWsUpgrade("reused-room", ticket2.token);
          expect(admitted.ok).toBe(true);

          yield* manager.drain("server_drain");
        }),
      ),
    );
  });
});

const PingWorldMsg = defineNetMessage("PingWorld", {});

function makeTestReplicationApp(options: { readonly seed: number; readonly stepRate: number }) {
  return createApp({
    seed: options.seed,
    stepRate: options.stepRate,
  }).use(
    replicationPlugin({
      version: "world-test-1",
      components: [],
      messages: [PingWorldMsg],
    }),
  );
}

describe("@takten/server replicationPlugin + hostWorld rooms (RoomManager & BundledServer)", () => {
  test("admits all N remote players on seats 1..N (reserving HOST=0), preserves grace reconnect, releases seats on timeout/kick, supports spectators, and auto-reclaims idle rooms", async () => {
    const transports = new Map<string, InMemoryRoomTransport>();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            mode: "replication",
            buildApp: ({ seed, stepRate }) => makeTestReplicationApp({ seed, stepRate }),
            stepRate: 20,
            maxPlayers: 4,
            maxSpectators: 1,
            gracePeriodMs: 300,
            idleTimeoutMs: 600,
            ticketSecret: "hostworld-room-secret",
            transportFactory: (roomId) => {
              const t = createInMemoryRoomTransport();
              transports.set(roomId, t);
              return t;
            },
          });

          // 64 remote players would exceed HostWorld's 64-slot cap (HOST=0 + 64 = 65); fails explicitly with NetSessionError.
          const tooManyExit = yield* Effect.exit(
            manager.createRoom({ ownerId: "owner", roomId: "too-big", maxPlayers: 64 }),
          );
          expect(Exit.isFailure(tooManyExit)).toBe(true);
          if (Exit.isFailure(tooManyExit)) {
            const reason = tooManyExit.cause.reasons[0];
            expect(reason?._tag === "Fail" && reason.error).toBeInstanceOf(NetSessionError);
          }

          // Configure a 4-player co-op room: MUST admit all 4 remote players on seats 1..4 (never 3!).
          const room = yield* manager.createRoom({
            ownerId: "p1",
            roomId: "world-coop",
            maxPlayers: 4,
            maxSpectators: 1,
          });
          expect(room.mode).toBe("replication");
          const transport = transports.get("world-coop")!;

          const joinWorldClient = (playerId: string, role: "player" | "spectator" = "player") =>
            Effect.gen(function* () {
              const ticket = yield* manager.issueJoinTicket({
                roomId: "world-coop",
                playerId,
                role,
              });
              const adm = manager.acceptWsUpgrade("world-coop", ticket.token);
              expect(adm.ok).toBe(true);
              if (!adm.ok) throw new Error("unexpected admission failure");
              const { client } = transport.prepareClient(adm.auth);
              const clientApp = yield* buildApp(
                makeTestReplicationApp({ seed: room.seed, stepRate: 20 }),
              );
              const session = joinWorld(clientApp, {
                transport: client,
                clock: room.platform.clock,
                spectator: role === "spectator",
                roomId: "world-coop",
              });
              transport.network.advance(0);
              return { auth: adm.auth, client, clientApp, session };
            });

          const c1 = yield* joinWorldClient("p1");
          const c2 = yield* joinWorldClient("p2");
          const c3 = yield* joinWorldClient("p3");
          const c4 = yield* joinWorldClient("p4");
          expect([c1.auth.seat, c2.auth.seat, c3.auth.seat, c4.auth.seat]).toEqual([1, 2, 3, 4]);
          expect([
            c1.session.player,
            c2.session.player,
            c3.session.player,
            c4.session.player,
          ]).toEqual([1, 2, 3, 4]);
          expect(c1.session.activeRoomFence).toEqual({
            roomId: "world-coop",
            fenceEpoch: room.fenceEpoch,
            roomIncarnation: room.roomInstanceId,
          });

          // 5th player MUST be rejected cleanly with RoomCapacityError (4/4).
          const fifthTicketExit = yield* Effect.exit(
            manager.issueJoinTicket({ roomId: "world-coop", playerId: "p5" }),
          );
          expect(Exit.isFailure(fifthTicketExit)).toBe(true);
          if (Exit.isFailure(fifthTicketExit)) {
            const reason = fifthTicketExit.cause.reasons[0];
            expect(reason?._tag === "Fail" && reason.error).toBeInstanceOf(RoomCapacityError);
          }

          // Spectator joins with SPECTATOR_WELCOME (status === "spectating", player === undefined) without consuming player seats.
          const spec = yield* joinWorldClient("spec1", "spectator");
          expect(spec.session.status).toBe("spectating");
          expect(spec.session.player).toBeUndefined();
          const secondSpecExit = yield* Effect.exit(
            manager.issueJoinTicket({
              roomId: "world-coop",
              playerId: "spec2",
              role: "spectator",
            }),
          );
          expect(Exit.isFailure(secondSpecExit)).toBe(true);

          yield* manager.startRoom("world-coop", "p1");

          // Host shares entities owned by seat 2 and seat 3 and replicates them to clients & spectator.
          const eid2 = room.app.world.spawn();
          const shared2 = room.host.share(eid2, { owner: 2, kind: 11 });
          const eid3 = room.app.world.spawn();
          const shared3 = room.host.share(eid3, { owner: 3, kind: 22 });

          const pump = (ticks: number, ...apps: readonly (typeof c1.clientApp)[]) =>
            Effect.gen(function* () {
              for (let i = 0; i < ticks; i++) {
                for (const app of apps) app.frame(0.05);
                transport.network.advance(50);
                yield* TestClock.adjust("50 millis");
                transport.network.advance(50);
                for (const app of apps) app.frame(0.05);
              }
            });

          yield* pump(5, c1.clientApp, c2.clientApp, c3.clientApp, c4.clientApp, spec.clientApp);
          expect(room.host.players.map((p) => p.player)).toEqual([0, 1, 2, 3, 4]);
          expect(c1.session.entity(shared2)).toBeDefined();
          expect(c1.session.entity(shared3)).toBeDefined();
          expect(spec.session.entity(shared2)).toBeDefined();

          // Disconnect p2 -> enters grace: newcomer p5 still blocked, p2 reclaims seat 2 & keeps eid2 ownership!
          c2.client.close("drop");
          transport.network.advance(0);
          yield* pump(2, c1.clientApp, c3.clientApp, c4.clientApp, spec.clientApp);
          expect(room.app.world.get(eid2, Networked).owner).toBe(2);

          const p5Blocked = yield* Effect.exit(
            manager.issueJoinTicket({ roomId: "world-coop", playerId: "p5" }),
          );
          expect(Exit.isFailure(p5Blocked)).toBe(true);

          const c2Rejoin = yield* joinWorldClient("p2");
          expect(c2Rejoin.auth.seat).toBe(2);
          expect(c2Rejoin.session.player).toBe(2);
          expect(room.app.world.get(eid2, Networked).owner).toBe(2);

          // Disconnect p3 and let gracePeriodMs (300ms) expire -> seat 3 released, eid3 returns to HOST (0), p5 claims seat 3!
          c3.client.close("gone");
          transport.network.advance(0);
          yield* pump(8, c1.clientApp, c2Rejoin.clientApp, c4.clientApp, spec.clientApp);
          expect(room.app.world.get(eid3, Networked).owner).toBe(0);

          const c5 = yield* joinWorldClient("p5");
          expect(c5.auth.seat).toBe(3);
          expect(c5.session.player).toBe(3);

          // Explicit kickPlayer evicts p4 immediately, returns seat 4 for p6.
          yield* manager.kickPlayer("world-coop", "p1", "p4", "owner kicked");
          transport.network.advance(0);
          yield* pump(2, c1.clientApp, c2Rejoin.clientApp, c5.clientApp, spec.clientApp);
          expect(c4.session.status).toBe("lost");

          const c6 = yield* joinWorldClient("p6");
          expect(c6.auth.seat).toBe(4);
          expect(c6.session.player).toBe(4);

          // Disconnect all players -> idleTimeoutMs (600ms) auto-reclaims room cleanly.
          c1.client.close("bye");
          c2Rejoin.client.close("bye");
          c5.client.close("bye");
          c6.client.close("bye");
          spec.client.close("bye");
          transport.network.advance(0);

          yield* TestClock.adjust("1000 millis");
          const closed = yield* room.closed;
          expect(closed.phase).toBe("closed");
          expect(closed.closeReason).toBe("idle_timeout");
          expect(manager.getRoom("world-coop")).toBeUndefined();
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("two bundled clients recover frozen control and terminal results during drain", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const profile = definePredictedWorld({
          version: "harvest",
          stepRate: 20,
          snapshotRate: 20,
          command: fixedLayout([["amount", i16()]]),
          self: fixedLayout([["score", i16()]]),
          components: [],
          events: [],
          model: () => ({ advance: (state) => state }),
        });
        const build = () =>
          createApp({ stepRate: 20, deterministic: false, rollback: false }).use(profile.plugin);
        const server = yield* createBundledServer({
          port: 0,
          rooms: {
            mode: "replication",
            buildApp: build,
            stepRate: 20,
            maxPlayers: 2,
            maxSpectators: 0,
            gracePeriodMs: 300,
          },
        });
        const room = yield* server.rooms.createRoom({
          roomId: "ws-world",
          ownerId: "owner",
          start: "ready",
          minimumPlayers: 2,
        });
        const { host, app, roomId, seats } = room;
        const actors = [0, host.share(app.world.spawn()), host.share(app.world.spawn())];
        const scores = [0, 10, 20];
        const ready = new Set<number>();
        const released: number[] = [];
        seats.onControlChange((event) => {
          if (event.kind === "released") released.push(event.seat);
        });
        profile.bindHost(host, {
          ready: (seat) => ready.add(seat),
          readSelf: (seat) => ({ actorId: actors[seat]!, state: { score: scores[seat]! } }),
          result: (seat) => ({ actorId: actors[seat]!, state: { score: scores[seat]! } }),
          priority: () => "near",
          consume(seat, _tick, input) {
            if (input.kind === "command") scores[seat] = scores[seat]! + input.frame.command.amount;
          },
        });
        const open = Effect.fnUntraced(function* (playerId: string) {
          const { token } = yield* server.rooms.issueJoinTicket({ roomId, playerId });
          const app = yield* buildApp(build());
          const socket = new WebSocket(server.wsUrl(room.roomId), ["ticket." + token, "takten.v1"]);
          const transport = testSocketTransport(socket);
          const session = joinWorld(app, {
            transport,
            clock: room.platform.clock,
            roomId: room.roomId,
          });
          const view = profile.bindClient(session);
          const pump = () => {
            host.pumpPrediction();
            app.frame(0);
          };
          yield* Effect.promise(async () => {
            await expect
              .poll(
                () => {
                  pump();
                  return session.status;
                },
                { interval: 5 },
              )
              .toBe("playing");
          });
          return { session, socket, view, pump };
        });
        const a = yield* open("a");
        const b = yield* open("b");
        const waitFor = (condition: () => boolean) =>
          Effect.promise(async () => {
            await expect.poll(condition, { interval: 5 }).toBe(true);
          });
        yield* waitFor(() => {
          a.pump();
          b.pump();
          return ready.size === 2;
        });
        expect([a.session.player, b.session.player]).toEqual([1, 2]);
        expect(a.view.state()).toBeUndefined();
        yield* server.rooms.startRoom(roomId, "owner");
        yield* waitFor(() => {
          a.pump();
          b.pump();
          return !!a.view.firstTick && !!b.view.firstTick;
        });
        const closed = new Promise<number>((resolve) => {
          a.socket.addEventListener("close", (ev) => resolve(ev.code));
        });
        const drain = yield* Effect.forkScoped(server.drain("server_drain"));
        yield* waitFor(() => room.state.phase === "draining");
        b.view.submit({ amount: 40 }, 0);
        b.session.close();
        yield* waitFor(
          () =>
            room.state.phase === "draining" && room.state.seats.get(2)?.status === "disconnected",
        );
        yield* TestClock.adjust("100 millis");
        expect(scores[2]).toBe(20);
        const back = yield* open("b");
        yield* waitFor(() => {
          back.pump();
          return !!back.view.firstTick;
        });
        expect(back.view.checkpoint()).toMatchObject({
          actorId: actors[2],
          controlGen: 2,
          state: { score: 20 },
        });
        const replacement = yield* open("b");
        yield* waitFor(() => {
          replacement.pump();
          return !!replacement.view.firstTick;
        });
        expect(replacement.view.checkpoint()?.controlGen).toBe(3);
        expect(seats.retire(2)).toBe(true);
        const result = yield* open("b");
        yield* waitFor(() => {
          result.pump();
          return result.view.checkpoint()?.correction === "death";
        });
        expect(result.view.firstTick).toBeUndefined();
        expect(result.session.entity(1)).toBeUndefined();
        const old = yield* server.rooms.issueJoinTicket({ roomId, playerId: "a" });
        result.session.close();
        yield* waitFor(
          () =>
            room.state.phase === "draining" && room.state.seats.get(2)?.status === "disconnected",
        );
        yield* TestClock.adjust("299 millis");
        expect(released).toEqual([]);
        yield* TestClock.adjust("1 millis");
        expect(released).toEqual([2]);
        expect(
          (yield* Effect.flip(server.rooms.issueJoinTicket({ roomId, playerId: "b" })))._tag,
        ).toBe("RoomCapacityError");
        yield* server.rooms.closeRoom(roomId);
        yield* Fiber.join(drain);
        expect(yield* Effect.promise(() => closed)).toBe(1001);
        expect(room.state.phase).toBe("closed");
        expect(server.rooms.acceptWsUpgrade(roomId, old.token).ok).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ));

  test("rejects delayed ws.open after grace expiry or kickPlayer without seat hijack, seat-2 fallback, or ghost grace seat", async () => {
    const transports = new Map<string, InMemoryRoomTransport>();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* createRoomManager({
            mode: "replication",
            buildApp: ({ seed, stepRate }) => makeTestReplicationApp({ seed, stepRate }),
            stepRate: 20,
            maxPlayers: 2, // seats 1, 2
            maxSpectators: 0,
            gracePeriodMs: 300,
            idleTimeoutMs: 5_000,
            ticketSecret: "delayed-ws-open-secret",
            transportFactory: (roomId) => {
              const t = createInMemoryRoomTransport();
              transports.set(roomId, t);
              return t;
            },
          });

          const room = yield* manager.createRoom({
            ownerId: "owner",
            roomId: "toctou-room",
            maxPlayers: 2,
          });
          const transport = transports.get("toctou-room")!;
          yield* manager.startRoom("toctou-room", "owner");

          // 1. Alice joins seat 1, then disconnects into grace.
          const tAlice1 = yield* manager.issueJoinTicket({
            roomId: "toctou-room",
            playerId: "alice",
          });
          const admAlice1 = manager.acceptWsUpgrade("toctou-room", tAlice1.token);
          expect(admAlice1.ok).toBe(true);
          if (!admAlice1.ok) return;
          const alice1Client = transport.prepareClient(admAlice1.auth);
          const alice1App = yield* buildApp(
            makeTestReplicationApp({ seed: room.seed, stepRate: 20 }),
          );
          const alice1Session = joinWorld(alice1App, {
            transport: alice1Client.client,
            clock: room.platform.clock,
            roomId: "toctou-room",
          });
          transport.network.advance(0);
          for (let i = 0; i < 4; i++) {
            alice1App.frame(0.05);
            transport.network.advance(50);
            yield* TestClock.adjust("50 millis");
          }
          expect(alice1Session.player).toBe(1);

          alice1Client.client.close("drop");
          transport.network.advance(0);
          expect(room.state.phase === "running" && room.state.seats.get(1)?.status).toBe(
            "disconnected",
          );

          // Alice upgrades a reconnect ticket (connectionGen=2, seat=1), but ws.open has NOT fired yet.
          const tAlice2 = yield* manager.issueJoinTicket({
            roomId: "toctou-room",
            playerId: "alice",
          });
          const admAlice2 = manager.acceptWsUpgrade("toctou-room", tAlice2.token);
          expect(admAlice2.ok).toBe(true);
          if (!admAlice2.ok) return;
          expect(admAlice2.auth.seat).toBe(1);
          expect(admAlice2.auth.connectionGen).toBe(2);

          // Grace expires -> Alice's seat 1 is released and minValidGen bumped to 3.
          yield* TestClock.adjust("350 millis");
          expect(room.state.phase === "running" && room.state.seats.size).toBe(0);

          // Bob claims seat 1 (and has NOT sent hello yet when Alice's delayed ws.open fires!).
          const tBob = yield* manager.issueJoinTicket({ roomId: "toctou-room", playerId: "bob" });
          const admBob = manager.acceptWsUpgrade("toctou-room", tBob.token);
          expect(admBob.ok).toBe(true);
          if (!admBob.ok) return;
          expect(admBob.auth.seat).toBe(1);

          const bobPrepared = transport.prepareClient(admBob.auth);
          const bobApp = yield* buildApp(makeTestReplicationApp({ seed: room.seed, stepRate: 20 }));
          const bobSession = joinWorld(bobApp, {
            transport: bobPrepared.client,
            clock: room.platform.clock,
            roomId: "toctou-room",
          });
          // Deliver Bob's connect (still before Bob's hello reaches HostWorld).
          transport.network.advance(0);

          // Now Alice's delayed ws.open arrives with her pre-expiry auth { playerId: "alice", seat: 1, connectionGen: 2 }!
          const aliceDelayed = transport.prepareClient(admAlice2.auth);
          let aliceDelayedClosedReason: string | undefined;
          aliceDelayed.client.onEvent((event) => {
            if (event.type === "close") aliceDelayedClosedReason = event.reason;
          });
          const alice2App = yield* buildApp(
            makeTestReplicationApp({ seed: room.seed, stepRate: 20 }),
          );
          const alice2Session = joinWorld(alice2App, {
            transport: aliceDelayed.client,
            clock: room.platform.clock,
            roomId: "toctou-room",
          });
          transport.network.advance(0);

          for (let i = 0; i < 5; i++) {
            bobApp.frame(0.05);
            alice2App.frame(0.05);
            transport.network.advance(50);
            yield* TestClock.adjust("50 millis");
          }

          // Alice MUST be disconnected immediately; Bob MUST own seat 1; seat 2 MUST remain empty (no fallback, no ghost grace seat)!
          expect(aliceDelayedClosedReason).toBeDefined();
          expect(alice2Session.status).toBe("lost");
          expect(bobSession.status).toBe("playing");
          expect(bobSession.player).toBe(1);
          expect(room.state.phase === "running" && room.state.seats.size).toBe(1);
          expect(room.state.phase === "running" && room.state.seats.get(1)?.playerId).toBe("bob");
          expect(room.state.phase === "running" && room.state.seats.has(2)).toBe(false);

          // 2. Post-kick delayed ws.open even when seat 1 is STILL VACANT MUST be rejected by generation fence!
          const tBob2 = yield* manager.issueJoinTicket({ roomId: "toctou-room", playerId: "bob" });
          const admBob2 = manager.acceptWsUpgrade("toctou-room", tBob2.token);
          expect(admBob2.ok).toBe(true);
          if (!admBob2.ok) return;
          expect(admBob2.auth.connectionGen).toBe(2);

          // Owner kicks Bob BEFORE admBob2's ws.open fires. Seat 1 becomes empty.
          yield* manager.kickPlayer("toctou-room", "owner", "bob", "banned");
          transport.network.advance(0);
          expect(room.state.phase === "running" && room.state.seats.size).toBe(0);

          // Now Bob's pre-kick ws.open arrives while seat 1 is vacant -> MUST still be rejected!
          const bobDelayed = transport.prepareClient(admBob2.auth);
          let bobDelayedClosedReason: string | undefined;
          bobDelayed.client.onEvent((event) => {
            if (event.type === "close") bobDelayedClosedReason = event.reason;
          });
          const bob2App = yield* buildApp(
            makeTestReplicationApp({ seed: room.seed, stepRate: 20 }),
          );
          const bob2Session = joinWorld(bob2App, {
            transport: bobDelayed.client,
            clock: room.platform.clock,
            roomId: "toctou-room",
          });
          transport.network.advance(0);
          for (let i = 0; i < 3; i++) {
            bob2App.frame(0.05);
            transport.network.advance(50);
            yield* TestClock.adjust("50 millis");
          }

          expect(bobDelayedClosedReason).toBe("stale or evicted connection generation");
          expect(bob2Session.status).toBe("lost");
          expect(room.state.phase === "running" && room.state.seats.size).toBe(0);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("createBundledServer accepts both /rooms/:roomId and /rooms/:roomId/ws upgrades aligned with workerHandler", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const server = await Effect.runPromise(
        createBundledServer({
          port: 0,
          rooms: {
            buildApp: ({ seed, stepRate, maxPlayers }) =>
              makeTestRoomApp({ seed, stepRate, maxPlayers }),
            stepRate: 20,
            ticketSecret: "route-parity-secret",
          },
        }).pipe(Scope.provide(scope)),
      );

      await Effect.runPromise(server.rooms.createRoom({ ownerId: "alice", roomId: "parity-room" }));
      const t1 = await Effect.runPromise(
        server.rooms.issueJoinTicket({ roomId: "parity-room", playerId: "alice" }),
      );
      const t2 = await Effect.runPromise(
        server.rooms.issueJoinTicket({ roomId: "parity-room", playerId: "bob" }),
      );

      const openWs = (url: string, token: string) =>
        new Promise<WebSocket>((resolve, reject) => {
          const ws = new WebSocket(url, [`ticket.${token}`, "takten.v1"]);
          ws.onopen = () => resolve(ws);
          ws.onerror = () => reject(new Error(`failed to connect ${url}`));
        });

      const wsRoot = await openWs(server.wsUrl("parity-room").replace(/\/ws$/, ""), t1.token);
      const wsSub = await openWs(server.wsUrl("parity-room"), t2.token);
      wsRoot.close();
      wsSub.close();
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});

test("a paused TCP reader yields to another room peer and RPC, then drains without resubmission", async () => {
  const scope = Scope.makeUnsafe();
  const echo = Rpc.make("Echo", {
    payload: { value: Schema.String },
    success: Schema.String,
  }).middleware(AdmissionRpc);
  const group = RpcGroup.make(echo);
  const rpcServer = await Effect.runPromise(
    createTaktenRpcServer(
      group,
      group.toLayer({
        Echo: ({ value }) => Effect.succeed(value),
      }),
      { format: "json" },
    ).pipe(Scope.provide(scope)),
  );
  try {
    const server = await Effect.runPromise(
      createBundledServer({
        rpcServer,
        rooms: { buildApp: makeTestRoomApp, ticketSecret: crypto.randomUUID(), stepRate: 20 },
      }).pipe(Scope.provide(scope)),
    );
    const roomId = "slow-reader";
    const room = await Effect.runPromise(server.rooms.createRoom({ roomId, ownerId: "slow" }));
    const issue = (playerId: string) =>
      Effect.runPromise(server.rooms.issueJoinTicket({ roomId, playerId }));
    const slow = await issue("slow");
    const url = new URL(server.wsUrl(roomId));
    const upgraded = Promise.withResolvers<void>();
    let response = "";
    const reader = await Bun.connect({
      hostname: url.hostname,
      port: Number(url.port),
      socket: {
        open(socket) {
          socket.write(
            [
              "GET " + url.pathname + " HTTP/1.1",
              "Host: " + url.host,
              "Connection: Upgrade",
              "Upgrade: websocket",
              "Sec-WebSocket-Version: 13",
              "Sec-WebSocket-Key: " + crypto.getRandomValues(new Uint8Array(16)).toBase64(),
              "Sec-WebSocket-Protocol: ticket." + slow.token + ", takten.v1",
              "",
              "",
            ].join("\r\n"),
          );
        },
        data(socket, bytes) {
          if (response.includes("\r\n\r\n")) return;
          response += bytes.toString();
          if (response.includes("\r\n\r\n")) {
            socket.pause();
            upgraded.resolve();
          }
        },
        error(_, error) {
          upgraded.reject(error);
        },
      },
    });
    try {
      await upgraded.promise;
      expect(response.startsWith("HTTP/1.1 101")).toBe(true);
      const fast = await issue("fast");
      const client = new WebSocket(url, ["ticket." + fast.token, "takten.v1"]);
      const rpc = new WebSocket(server.url.replace(/^http/, "ws") + "/rpc");
      try {
        await expect.poll(() => [client.readyState, rpc.readyState]).toEqual([1, 1]);
        const frame = new Uint8Array(2048);
        let count = 0;
        while (count++ < 16384 && room.transport.send(1, frame, false) === "accepted") {}
        expect(room.transport.isBackpressured?.(1)).toBe(true);
        expect(room.transport.waitingBytes(1)).toBeLessThanOrEqual(65536);
        const received = Promise.withResolvers<number>();
        client.binaryType = "arraybuffer";
        client.onmessage = ({ data }) => received.resolve(data.byteLength);
        const pong = Promise.withResolvers<string>();
        rpc.onmessage = ({ data }) => pong.resolve(String(data));
        rpc.send(JSON.stringify([{ _tag: "Ping" }]));
        expect(room.transport.send(2, Uint8Array.of(7), true)).toBe("accepted");
        expect(await received.promise).toBe(1);
        expect(await pong.promise).toContain("Pong");
        reader.resume();
        await expect.poll(() => room.transport.isBackpressured?.(1)).toBe(false);
        expect(room.transport.send(1, Uint8Array.of(1), true)).toBe("accepted");
      } finally {
        client.close();
        rpc.close();
      }
    } finally {
      reader.end();
    }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
