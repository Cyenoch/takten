import { describe, expect, test } from "bun:test";
import {
  Emitter,
  Platform,
  type PlatformHttpSend,
  type PlatformSocket,
  type SocketEvent,
} from "@takten/platform";
import { headlessPlatform } from "@takten/platform/headless";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Queue,
  Schedule,
  Scope,
  Schema,
  Stream,
} from "effect";
import {
  Rpc,
  RpcClient,
  RpcGroup,
  RpcMiddleware,
  RpcSchema,
  RpcSerialization,
  RpcServer,
} from "effect/rpc";
import { Socket } from "effect/socket";

import {
  AdmissionRpc as RootAdmissionRpc,
  AuthRpc as RootAuthRpc,
  CurrentPlayer as RootCurrentPlayer,
  ResourceExhausted as RootResourceExhausted,
  Unauthorized as RootUnauthorized,
} from "../index";
import {
  AdmissionRpc,
  AuthRpc,
  CurrentPlayer,
  PureUtf8TextDecoder,
  ResourceExhausted,
  type SessionTokenPair,
  Unauthorized,
  createManagedRpcClient,
  createSingleFlightTokenManager,
  encodeUtf8Pure,
  layerPlatformRpcHttpProtocol,
  layerPlatformRpcSocketProtocol,
  layerSplitTokenAuthClientMiddleware,
  mapClientCloseCode,
  platformRpcSocket,
  sanitizeCloseReason,
  truncateUtf8ByCodePoint,
  utf8ByteLength,
  wrapClientWithReactiveRefresh,
} from "./index";

class TestUnauthorized extends Schema.TaggedError<TestUnauthorized>()("Unauthorized", {
  reason: Schema.Literals(["missing", "malformed", "expired", "revoked"]),
}) {}

class TestPlayer extends Context.Service<TestPlayer, string>()("@test/RpcPlayer") {}

class TestAuthRpc extends RpcMiddleware.Service<TestAuthRpc, { provides: TestPlayer }>()(
  "@test/AuthRpc",
  {
    error: TestUnauthorized,
    requiredForClient: true,
  },
) {}

const EchoRpc = Rpc.make("Echo", {
  payload: { message: Schema.String },
  success: Schema.Struct({ echoed: Schema.String, player: Schema.String }),
}).middleware(TestAuthRpc);

const TickStreamRpc = Rpc.make("TickStream", {
  payload: { count: Schema.Int },
  success: RpcSchema.Stream(Schema.Int, Schema.Never),
}).middleware(TestAuthRpc);

const TestRpcGroup = RpcGroup.make(EchoRpc, TickStreamRpc);

interface FakeWsPair {
  readonly connectSocket: (
    url: string,
    options?: { readonly protocols?: readonly string[] },
  ) => Effect.Effect<PlatformSocket, never, Scope.Scope>;
  readonly getServerCancelledStreamCount: () => number;
  readonly getSeenAuthHeaders: () => ReadonlyArray<string>;
}

function createInMemoryRpcWsHarness(options: {
  readonly format: "binary" | "json";
  readonly acceptToken: (bearer: string | undefined) => Effect.Effect<string, TestUnauthorized>;
  readonly failHandshakeTimes?: number;
}): FakeWsPair {
  let handshakeAttempts = 0;
  let cancelledStreams = 0;
  const seenAuthHeaders: Array<string> = [];

  const ser =
    options.format === "binary"
      ? RpcSerialization.layerSchemaBinary({ maxFrameSize: 1_048_576 })
      : RpcSerialization.layerJson;

  const connectSocket = (
    _url: string,
    _opts?: { readonly protocols?: readonly string[] },
  ): Effect.Effect<PlatformSocket, never, Scope.Scope> =>
    Effect.gen(function* () {
      const connScope = yield* Scope.Scope;
      const attempt = ++handshakeAttempts;
      const events = new Emitter<SocketEvent>();
      let state: "connecting" | "open" | "closed" = "connecting";

      if (options.failHandshakeTimes !== undefined && attempt <= options.failHandshakeTimes) {
        queueMicrotask(() => {
          if (state === "closed") return;
          state = "closed";
          events.emit({
            type: "close",
            code: 1006,
            reason: "",
            error: new Error("simulated handshake failure"),
          });
        });

        return {
          get state() {
            return state;
          },
          bufferedAmount: 0,
          send() {
            throw new Error("not open");
          },
          close() {
            state = "closed";
          },
          onEvent: (cb) => events.on(cb),
        };
      }

      const inboundFromClient = yield* Queue.unbounded<Uint8Array | string>();

      const serverProtocol = yield* Scope.provide(
        Effect.gen(function* () {
          const serialization = yield* RpcSerialization.RpcSerialization;
          const parser = serialization.makeUnsafe();

          return yield* RpcServer.Protocol.make(
            Effect.fnUntraced(function* (writeRequest) {
              yield* Effect.gen(function* () {
                while (true) {
                  const raw = yield* Queue.take(inboundFromClient);
                  const msgs = parser.decode(raw) as ReadonlyArray<any>;
                  for (const msg of msgs) {
                    if (msg._tag === "Ping") {
                      const pong = parser.encode({ _tag: "Pong" });
                      if (pong !== undefined && state === "open") {
                        events.emit({
                          type: "message",
                          data: typeof pong === "string" ? pong : pong.slice(),
                        });
                      }
                      continue;
                    }
                    yield* writeRequest(1, msg);
                  }
                }
              }).pipe(Effect.forkScoped);

              return {
                disconnects: yield* Queue.unbounded<number>(),
                send: (_clientId, response) =>
                  Effect.sync(() => {
                    if (state !== "open") return;
                    const out = parser.encode(response);
                    if (out !== undefined) {
                      events.emit({
                        type: "message",
                        data: typeof out === "string" ? out : out.slice(),
                      });
                    }
                  }),
                end: () => Effect.void,
                clientIds: Effect.succeed(new Set([1])),
                initialMessage: Effect.succeedNone,
                supportsAck: true,
                supportsTransferables: false,
                supportsSpanPropagation: true,
                supportsNotifications: true,
                codecFor: serialization.codecFor,
              };
            }),
          );
        }).pipe(Effect.provide(ser)),
        connScope,
      );

      const handlersLayer = TestRpcGroup.toLayer(
        TestRpcGroup.of({
          Echo: ({ message }) =>
            Effect.gen(function* () {
              const player = yield* TestPlayer;
              return { echoed: message, player };
            }),
          TickStream: ({ count }) =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* TestPlayer;
                return Stream.range(1, count).pipe(
                  Stream.tap(() => Effect.sleep("5 millis")),
                  Stream.ensuring(
                    Effect.sync(() => {
                      cancelledStreams += 1;
                    }),
                  ),
                );
              }),
            ),
        }),
      ).pipe(
        Layer.provideMerge(
          Layer.succeed(TestAuthRpc, (effect, { headers }) =>
            Effect.gen(function* () {
              const rawAuth = headers["authorization"];
              if (rawAuth !== undefined) {
                seenAuthHeaders.push(rawAuth);
              }
              const bearer = rawAuth?.startsWith("Bearer ") ? rawAuth.slice(7) : undefined;
              const player = yield* options.acceptToken(bearer);
              return yield* Effect.provideService(effect, TestPlayer, player);
            }),
          ),
        ),
      );

      yield* RpcServer.make(TestRpcGroup).pipe(
        Effect.provide(
          Layer.merge(handlersLayer, Layer.succeed(RpcServer.Protocol, serverProtocol)),
        ),
        Effect.forkIn(connScope, { startImmediately: true }),
      );

      queueMicrotask(() => {
        if (state !== "connecting") return;
        state = "open";
        events.emit({ type: "open", protocol: "" });
      });

      yield* Scope.addFinalizer(
        connScope,
        Effect.sync(() => {
          if (state !== "closed") {
            state = "closed";
            Queue.shutdownUnsafe(inboundFromClient);
          }
        }),
      );

      return {
        get state() {
          return state;
        },
        bufferedAmount: 0,
        send(data) {
          if (state !== "open") throw new Error("socket not open");
          const copy = typeof data === "string" ? data : data.slice();
          Queue.offerUnsafe(inboundFromClient, copy);
        },
        close(code = 1000, reason = "") {
          if (state === "closed") return;
          state = "closed";
          Queue.shutdownUnsafe(inboundFromClient);
          queueMicrotask(() => {
            events.emit({ type: "close", code, reason });
          });
        },
        onEvent: (cb) => events.on(cb),
      };
    });

  return {
    connectSocket,
    getServerCancelledStreamCount: () => cancelledStreams,
    getSeenAuthHeaders: () => seenAuthHeaders,
  };
}

function testPlatformLayer(overrides: {
  readonly connectSocket?: (
    url: string,
    options?: { readonly protocols?: readonly string[] },
  ) => Effect.Effect<PlatformSocket, never, Scope.Scope>;
  readonly httpSend?: PlatformHttpSend;
}): Layer.Layer<Platform> {
  const base = headlessPlatform(
    overrides.httpSend !== undefined ? { httpSend: overrides.httpSend } : {},
  );
  if (overrides.connectSocket === undefined) {
    return base;
  }
  const connectSocket = overrides.connectSocket;
  return Layer.effect(
    Platform,
    Effect.map(Platform, (p) => ({
      ...p,
      connectSocket,
    })),
  ).pipe(Layer.provide(base));
}

describe("@takten/api-client/rpc", () => {
  test("UTF-8 codec, client close code mapping, and <= 123B codepoint-safe truncation preserve surrogate pairs", () => {
    expect(mapClientCloseCode(undefined)).toBe(1000);
    expect(mapClientCloseCode(1000)).toBe(1000);
    expect(mapClientCloseCode(1008)).toBe(4008);
    expect(mapClientCloseCode(1009)).toBe(4009);
    expect(mapClientCloseCode(1002)).toBe(1000);
    expect(mapClientCloseCode(4123)).toBe(4123);

    // 31 astral-plane emojis = 124 bytes -> truncated to 30 emojis = 120 bytes (never splitting U+1F95A!)
    const eggs = "🥚".repeat(31);
    expect(utf8ByteLength(eggs)).toBe(124);
    const truncated = sanitizeCloseReason(eggs);
    expect(utf8ByteLength(truncated)).toBe(120);
    expect(truncated).toBe("🥚".repeat(30));

    const roundTrip = new TextDecoder("utf-8", { fatal: true }).decode(
      encodeUtf8Pure("破壳大作战🥚123"),
    );
    expect(roundTrip).toBe("破壳大作战🥚123");
    expect(truncateUtf8ByCodePoint("你好世界", 7)).toBe("你好");

    // Defect 8(a): Direct PureUtf8TextDecoder tests (single-chunk BOM, cross-chunk split BOM, ignoreBOM, normal UTF-8, fatal/replacement malformed bytes)
    const singleBomDecoder = new PureUtf8TextDecoder();
    expect(singleBomDecoder.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]))).toBe("hi");

    const splitBomDecoder = new PureUtf8TextDecoder();
    expect(splitBomDecoder.decode(new Uint8Array([0xef]), { stream: true })).toBe("");
    expect(splitBomDecoder.decode(new Uint8Array([0xbb]), { stream: true })).toBe("");
    expect(splitBomDecoder.decode(new Uint8Array([0xbf, 0x6f, 0x6b]))).toBe("ok");

    const ignoreBomDecoder = new PureUtf8TextDecoder("utf-8", { ignoreBOM: true });
    expect(ignoreBomDecoder.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toBe("\ufeffa");

    const normalDecoder = new PureUtf8TextDecoder("utf-8", { fatal: true });
    expect(normalDecoder.decode(encodeUtf8Pure("破壳🥚Test"))).toBe("破壳🥚Test");
    expect(() => normalDecoder.decode(new Uint8Array([0xff, 0xfe]))).toThrow(TypeError);
    expect(new PureUtf8TextDecoder().decode(new Uint8Array([0xc3, 0x28]))).toBe("\ufffd(");
  });

  test("platformRpcSocket copies views, drains queued frames before surfacing overflow/close, fails disconnected writes immediately, and wakes suspended pull on Scope close", async () => {
    const serverEvents = new Emitter<SocketEvent>();
    let wsState: "connecting" | "open" | "closed" = "connecting";
    let closedWith: { code: number; reason: string } | undefined;

    const fakePlatform = testPlatformLayer({
      connectSocket: () =>
        Effect.succeed({
          get state() {
            return wsState;
          },
          bufferedAmount: 0,
          send() {},
          close(code = 1000, reason = "") {
            wsState = "closed";
            closedWith = { code, reason };
          },
          onEvent: (cb) => serverEvents.on(cb),
        }),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const sock = yield* platformRpcSocket("wss://game.test/rpc", {
          maxBufferedFrames: 2,
          openTimeout: "1 second",
        });

        const readerScope = yield* Scope.make();
        const readerFiber = yield* Effect.forkChild(Scope.provide(sock.reader, readerScope), {
          startImmediately: true,
        });

        // Open socket
        wsState = "open";
        serverEvents.emit({ type: "open", protocol: "" });
        const reader = yield* Fiber.join(readerFiber);

        // Mutating caller backing buffer after emit must NOT corrupt queued binary frame
        const backing = new Uint8Array([10, 20, 30]);
        serverEvents.emit({ type: "message", data: backing });
        backing[0] = 99;
        serverEvents.emit({ type: "message", data: "second-frame" });
        // 3rd frame overflows maxBufferedFrames=2 -> triggers close(4008)
        serverEvents.emit({ type: "message", data: "third-overflow" });

        expect(closedWith?.code).toBe(4008);

        // 1st pull MUST drain the 2 valid buffered frames before surfacing SocketReadError!
        const firstBatch = yield* reader.pull;
        expect(firstBatch).toHaveLength(2);
        expect(Array.from(firstBatch[0] as Uint8Array)).toEqual([10, 20, 30]);
        expect(firstBatch[1]).toBe("second-frame");

        // 2nd pull surfaces the SocketReadError
        const secondPull = yield* Effect.exit(reader.pull);
        expect(Exit.isFailure(secondPull)).toBe(true);

        // Disconnected writer fails immediately with SocketWriteError
        const writer = yield* Scope.provide(sock.writer, readerScope);
        const writeExit = yield* Effect.exit(writer.write("after-disconnect"));
        expect(
          Exit.isFailure(writeExit) &&
            writeExit.cause.reasons[0]?._tag === "Fail" &&
            Socket.isSocketError(writeExit.cause.reasons[0].error) &&
            writeExit.cause.reasons[0].error.reason._tag === "SocketWriteError",
        ).toBe(true);

        yield* Scope.close(readerScope, Exit.void);
      }).pipe(Effect.provide(fakePlatform)),
    );

    // Verify local Scope.close immediately wakes a suspended pull
    wsState = "connecting";
    await Effect.runPromise(
      Effect.gen(function* () {
        const sock = yield* platformRpcSocket("wss://game.test/rpc");
        const readerScope = yield* Scope.make();
        const openFiber = yield* Effect.forkChild(Scope.provide(sock.reader, readerScope), {
          startImmediately: true,
        });
        wsState = "open";
        serverEvents.emit({ type: "open", protocol: "" });
        const reader = yield* Fiber.join(openFiber);

        const blockedPull = yield* Effect.forkChild(Effect.exit(reader.pull));
        yield* Effect.sleep("5 millis");
        yield* Scope.close(readerScope, Exit.void);
        const pullExit = yield* Fiber.join(blockedPull);
        expect(Exit.isFailure(pullExit)).toBe(true);
      }).pipe(Effect.provide(fakePlatform)),
    );
  });

  test("Full-stack WebSocket SchemaBinary RPC + single-flight dual-token refresh + reactive clock-skew retry + stream cancellation", async () => {
    let validServerToken = "acc-v1";
    let refreshCalls = 0;

    const wsHarness = createInMemoryRpcWsHarness({
      format: "binary",
      acceptToken: (bearer) => {
        if (!bearer) return Effect.fail(new TestUnauthorized({ reason: "missing" }));
        if (bearer === "revoked-tok")
          return Effect.fail(new TestUnauthorized({ reason: "revoked" }));
        if (bearer !== validServerToken) {
          return Effect.fail(new TestUnauthorized({ reason: "expired" }));
        }
        return Effect.succeed("player-7");
      },
    });

    let storedTokens: SessionTokenPair = {
      accessToken: "acc-stale",
      refreshToken: "ref-secret-never-on-business-rpc",
      // Pretend client thinks acc-stale is ALREADY within leeway so 8 concurrent calls trigger proactive single-flight
      accessExpiresAtMs: Date.now() + 5_000,
    };

    const refreshGate = Deferred.makeUnsafe<void>();
    const tokenManager = createSingleFlightTokenManager({
      getTokens: Effect.sync(() => storedTokens),
      setTokens: (next) =>
        Effect.sync(() => {
          storedTokens = next;
        }),
      refreshLeewayMs: 30_000,
      refreshSession: (rt) =>
        Effect.gen(function* () {
          refreshCalls += 1;
          expect(rt).toBe(
            refreshCalls === 1 ? "ref-secret-never-on-business-rpc" : "ref-secret-v2",
          );
          yield* Deferred.await(refreshGate);
          return {
            accessToken: validServerToken,
            refreshToken: "ref-secret-v2",
            accessExpiresAtMs: Date.now() + 300_000,
          };
        }),
    });

    const clientLayer = Layer.merge(
      layerPlatformRpcSocketProtocol({
        url: "wss://game.test/rpc",
        format: "binary",
        pingInterval: "60 seconds",
      }),
      layerSplitTokenAuthClientMiddleware(TestAuthRpc, tokenManager),
    ).pipe(
      Layer.provide(
        testPlatformLayer({
          connectSocket: wsHarness.connectSocket,
        }),
      ),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const rawClient = yield* RpcClient.make(TestRpcGroup);
          const client = wrapClientWithReactiveRefresh(TestRpcGroup, rawClient, tokenManager);

          // 8 concurrent RPCs when token needs proactive refresh -> coalesced onto 1 refreshSession call!
          const concurrentFiber = yield* Effect.forkChild(
            Effect.forEach([1, 2, 3, 4, 5, 6, 7, 8], (n) => client.Echo({ message: `msg-${n}` }), {
              concurrency: "unbounded",
            }),
          );
          yield* Effect.sleep("10 millis");
          yield* Deferred.succeed(refreshGate, undefined);
          const results = yield* Fiber.join(concurrentFiber);
          expect(results).toHaveLength(8);
          expect(results[0]).toEqual({ echoed: "msg-1", player: "player-7" });
          expect(refreshCalls).toBe(1);

          // Server rotates validServerToken ahead of client's local accessExpiresAtMs (clock skew)
          // -> reactive 1-shot refresh retries cleanly!
          validServerToken = "acc-v2";
          const skewRes = yield* client.Echo({ message: "after-skew" });
          expect(skewRes).toEqual({ echoed: "after-skew", player: "player-7" });
          expect(refreshCalls).toBe(2);

          // Verify refreshToken NEVER leaked onto any RPC authorization header, and zero comma-joined headers!
          for (const h of wsHarness.getSeenAuthHeaders()) {
            expect(h.includes("ref-secret")).toBe(false);
            expect(h.includes(",")).toBe(false);
          }

          // Streaming RPC taking 3 of 50 items cancels cleanly on client Scope close
          const streamItems = yield* Stream.runCollect(
            client.TickStream({ count: 50 }).pipe(Stream.take(3)),
          );
          expect(Array.from(streamItems)).toEqual([1, 2, 3]);
          yield* Effect.sleep("25 millis");
          expect(wsHarness.getServerCancelledStreamCount()).toBeGreaterThanOrEqual(1);
        }).pipe(Effect.provide(clientLayer)),
      ),
    );
  });

  test("createManagedRpcClient degrades to HTTP unary after 3 WS open failures (closing WS Scope first) and rejects streams while degraded", async () => {
    const wsHarness = createInMemoryRpcWsHarness({
      format: "binary",
      failHandshakeTimes: 10,
      acceptToken: () => Effect.succeed("player-http"),
    });

    let seenHttpRequests = 0;
    const httpSend: PlatformHttpSend = (req) =>
      Effect.sync(() => {
        seenHttpRequests += 1;
        expect(req.method).toBe("POST");
        expect(typeof req.data).toBe("string");
        const parsedReq = JSON.parse(req.data!);
        const responseEnvelope = [
          {
            _tag: "Exit",
            requestId: parsedReq.id,
            exit: {
              _tag: "Success",
              value: {
                echoed: `http:${parsedReq.payload.message}`,
                player: "player-http",
              },
            },
          },
        ];
        return {
          statusCode: 200,
          data: JSON.stringify(responseEnvelope),
          header: { "content-type": "application/json" },
        };
      });

    const tokenManager = createSingleFlightTokenManager({
      getTokens: Effect.succeed({
        accessToken: "acc-ok",
        refreshToken: "ref-ok",
        accessExpiresAtMs: Date.now() + 300_000,
      }),
      setTokens: () => Effect.void,
      refreshSession: () => Effect.die("unexpected refresh"),
    });

    const platformLayer = testPlatformLayer({
      connectSocket: wsHarness.connectSocket,
      httpSend,
    });
    const authLayer = layerSplitTokenAuthClientMiddleware(TestAuthRpc, tokenManager);

    let degradedAtCount = 0;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const managed = yield* createManagedRpcClient(TestRpcGroup, {
            wsUrl: "wss://game.test/rpc",
            httpUrl: "https://game.test/rpc",
            maxConsecutiveOpenFailures: 3,
            tokenManager,
            wsOptions: {
              retryTransientErrors: true,
              retryPolicy: Schedule.recurs(2),
            },
            onDegradeToHttp: (count) => {
              degradedAtCount = count;
            },
          });

          const unaryRes = yield* managed.client.Echo({ message: "fallback-call" });
          expect(unaryRes).toEqual({
            echoed: "http:fallback-call",
            player: "player-http",
          });
          expect(managed.getMode()).toBe("http_fallback");
          expect(degradedAtCount).toBe(3);
          expect(seenHttpRequests).toBe(1);

          // Streaming RPC in degraded HTTP mode fails explicitly instead of hanging
          const streamExit = yield* Effect.exit(
            Stream.runCollect(managed.client.TickStream({ count: 3 })),
          );
          expect(Exit.isFailure(streamExit)).toBe(true);
        }).pipe(Effect.provide(Layer.merge(platformLayer, authLayer))),
      ),
    );

    // Defect 8(b): When WS HAS previously opened (`wsEverOpened === true`) and later drops + fails 3 reconnects,
    // an in-flight unary RPC MUST NOT be auto-replayed over HTTP (preventing duplicate writes); it degrades mode and fails with wsExit!
    let dynamicFailHandshakes = 0;
    let activeServerSocketClose: (() => void) | undefined;
    let replayHttpCount = 0;

    const dropAfterOpenConnectSocket = (
      _url: string,
      _opts?: { readonly protocols?: readonly string[] },
    ): Effect.Effect<PlatformSocket, never, Scope.Scope> =>
      Effect.sync(() => {
        const events = new Emitter<SocketEvent>();
        let state: "connecting" | "open" | "closed" = "connecting";

        if (dynamicFailHandshakes > 0) {
          dynamicFailHandshakes -= 1;
          setTimeout(() => {
            state = "closed";
            events.emit({ type: "close", code: 1006, reason: "reconnect refused" });
          }, 3);
        } else {
          setTimeout(() => {
            if (state === "connecting") {
              state = "open";
              events.emit({ type: "open", protocol: "" });
            }
          }, 2);
        }

        activeServerSocketClose = () => {
          if (state !== "closed") {
            state = "closed";
            events.emit({ type: "close", code: 1012, reason: "server restart mid-write" });
          }
        };

        return {
          get state() {
            return state;
          },
          bufferedAmount: 0,
          send: () => {
            // Simulate write frame leaving client wire right before connection drops + subsequent reconnects fail!
            dynamicFailHandshakes = 10;
            setTimeout(() => activeServerSocketClose?.(), 2);
          },
          close: () => {
            state = "closed";
          },
          onEvent: (cb) => events.on(cb),
        };
      });

    const replayHttpSend: PlatformHttpSend = (req) =>
      Effect.sync(() => {
        replayHttpCount += 1;
        const parsedReq = JSON.parse(req.data!);
        return {
          statusCode: 200,
          data: JSON.stringify([
            {
              _tag: "Exit",
              requestId: parsedReq.id,
              exit: {
                _tag: "Success",
                value: { echoed: `http-after:${parsedReq.payload.message}`, player: "p1" },
              },
            },
          ]),
          header: { "content-type": "application/json" },
        };
      });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const managed = yield* createManagedRpcClient(TestRpcGroup, {
            wsUrl: "wss://game.test/rpc",
            httpUrl: "https://game.test/rpc",
            maxConsecutiveOpenFailures: 3,
            tokenManager,
            wsOptions: {
              retryTransientErrors: true,
              retryPolicy: Schedule.recurs(4),
            },
          });

          // Wait for initial WS connection to open so `wsEverOpened === true`!
          yield* Effect.sleep("15 millis");
          expect(managed.getMode()).toBe("ws");

          // Send write on open WS: send() drops socket and reconnects 1..3 fail (`pendingDegradeTrigger = true` while `wsEverOpened === true`)!
          const writeExit = yield* Effect.exit(managed.client.Echo({ message: "mutate-coins" }));
          yield* Effect.sleep("30 millis");
          expect(Exit.isFailure(writeExit)).toBe(true);
          expect(replayHttpCount).toBe(0);

          // Subsequent fresh call sees `pendingDegradeTrigger === true`, degrades to HTTP fallback, and succeeds cleanly!
          const freshRes = yield* managed.client.Echo({ message: "safe-next-call" });
          expect(freshRes.echoed).toBe("http-after:safe-next-call");
          expect(managed.getMode()).toBe("http_fallback");
          expect(replayHttpCount).toBe(1);

          // Also cover the exact race where `pendingDegradeTrigger` becomes `true` BEFORE `wsExit` returns while `wsEverOpened === true`!
          dynamicFailHandshakes = 0;
          yield* managed.recoverWebSocket;
          yield* Effect.sleep("10 millis");
          expect(managed.getMode()).toBe("ws");

          // Drop open WS and let 2 of 3 reconnects fail, then call Echo right as reconnect #3 fails (`pendingDegradeTrigger` flips true mid-wsExit):
          dynamicFailHandshakes = 10;
          activeServerSocketClose?.();
          yield* Effect.sleep("20 millis"); // pendingDegradeTrigger is now true while state is still "ws" if tested via direct wsExit race!
          // Even if degraded on entry for a brand-new post-degrade call, verify `recoverWebSocket` + mid-call degrade never replays:
          dynamicFailHandshakes = 0;
          yield* managed.recoverWebSocket;
          yield* Effect.sleep("10 millis");
          const slowTokenManager = createSingleFlightTokenManager({
            getTokens: Effect.sleep("25 millis").pipe(
              Effect.as({
                accessToken: "acc-slow",
                refreshToken: "ref-slow",
                accessExpiresAtMs: Date.now() + 300_000,
              }),
            ),
            setTokens: () => Effect.void,
            refreshSession: () => Effect.die("unexpected"),
          });
          const slowAuthLayer = layerSplitTokenAuthClientMiddleware(TestAuthRpc, slowTokenManager);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const managedRace = yield* createManagedRpcClient(TestRpcGroup, {
                wsUrl: "wss://game.test/rpc",
                httpUrl: "https://game.test/rpc",
                maxConsecutiveOpenFailures: 3,
                tokenManager: slowTokenManager,
                wsOptions: {
                  retryTransientErrors: true,
                  retryPolicy: Schedule.recurs(4),
                },
              });
              yield* Effect.sleep("10 millis"); // WS Gen #1 is OPEN (`wsEverOpened === true`)!
              // Start unary call (enters while `pendingDegradeTrigger === false`), then immediately drop WS so 3 reconnects fail during the 25ms auth middleware!
              const raceFiber = yield* managedRace.client
                .Echo({ message: "mid-call-degrade" })
                .pipe(Effect.forkChild);
              yield* Effect.sleep("2 millis");
              dynamicFailHandshakes = 10;
              activeServerSocketClose?.();
              const raceExit = yield* Fiber.await(raceFiber);
              // Degraded mode MUST activate (`http_fallback`), `replayHttpCount` MUST stay 1 (NO HTTP replay!), and `raceExit` MUST fail!
              expect(Exit.isFailure(raceExit)).toBe(true);
              expect(managedRace.getMode()).toBe("http_fallback");
              expect(replayHttpCount).toBe(1);
            }).pipe(
              Effect.provide(
                Layer.merge(
                  testPlatformLayer({
                    connectSocket: dropAfterOpenConnectSocket,
                    httpSend: replayHttpSend,
                  }),
                  slowAuthLayer,
                ),
              ),
            ),
          );
        }).pipe(
          Effect.provide(
            Layer.merge(
              testPlatformLayer({
                connectSocket: dropAfterOpenConnectSocket,
                httpSend: replayHttpSend,
              }),
              authLayer,
            ),
          ),
        ),
      ),
    );

    // Direct layerPlatformRpcHttpProtocol unary test
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* RpcClient.make(TestRpcGroup);
          const res = yield* client.Echo({ message: "direct-http" });
          expect(res.echoed).toBe("http:direct-http");
        }).pipe(
          Effect.provide(
            Layer.merge(
              layerPlatformRpcHttpProtocol({ url: "https://game.test/rpc", httpSend }),
              authLayer,
            ).pipe(Layer.provide(platformLayer)),
          ),
        ),
      ),
    );
  });

  test("client-safe AuthRpc, AdmissionRpc, CurrentPlayer, Unauthorized, and ResourceExhausted bundle for browser without Node/Bun/@takten/server builtins", async () => {
    expect(AuthRpc).toBe(RootAuthRpc);
    expect(AdmissionRpc).toBe(RootAdmissionRpc);
    expect(CurrentPlayer).toBe(RootCurrentPlayer);
    expect(Unauthorized).toBe(RootUnauthorized);
    expect(ResourceExhausted).toBe(RootResourceExhausted);

    const SharedContract = RpcGroup.make(
      Rpc.make("WhoAmI", {
        payload: {},
        success: Schema.String,
      })
        .middleware(AuthRpc)
        .middleware(AdmissionRpc),
    );
    expect(SharedContract.requests.has("WhoAmI")).toBe(true);

    const contractPath = new URL("./contract.ts", import.meta.url).pathname;
    const rpcIndexPath = new URL("./index.ts", import.meta.url).pathname;
    const rootIndexPath = new URL("../index.ts", import.meta.url).pathname;

    const built = await Bun.build({
      entrypoints: [contractPath, rpcIndexPath, rootIndexPath],
      target: "browser",
    });
    expect(built.success).toBe(true);
    expect(built.outputs.length).toBe(3);

    const transpiler = new Bun.Transpiler({ loader: "js" });
    for (const out of built.outputs) {
      const code = await out.text();
      const imports = transpiler.scanImports(code);
      for (const imp of imports) {
        expect(imp.path.startsWith("node:")).toBe(false);
        expect(imp.path === "bun" || imp.path.startsWith("bun:")).toBe(false);
        expect(imp.path.startsWith("@takten/server")).toBe(false);
      }
      expect(code).not.toMatch(/["']node:crypto["']/);
      expect(code).not.toMatch(/["']bun:sqlite["']/);
      expect(code).not.toContain("@takten/server/src");
    }
  });

  test("wrapClientWithReactiveRefresh refreshes on cold-start clock-skew Unauthorized(expired) without double-refreshing concurrent cold callers", async () => {
    let validServerToken = "tok-v2";
    let refreshCalls = 0;

    const wsHarness = createInMemoryRpcWsHarness({
      format: "binary",
      acceptToken: (bearer) => {
        if (!bearer) return Effect.fail(new TestUnauthorized({ reason: "missing" }));
        if (bearer !== validServerToken) {
          return Effect.fail(new TestUnauthorized({ reason: "expired" }));
        }
        return Effect.succeed("player-cold");
      },
    });

    // Persisted cold tokens: client clock thinks tok-v1 is fresh (+5m), server already expired it.
    let storedTokens: SessionTokenPair = {
      accessToken: "tok-v1",
      refreshToken: "ref-v1",
      accessExpiresAtMs: Date.now() + 300_000,
    };

    const refreshGate = Deferred.makeUnsafe<void>();
    const tokenManager = createSingleFlightTokenManager({
      getTokens: Effect.sync(() => storedTokens),
      setTokens: (next) =>
        Effect.sync(() => {
          storedTokens = next;
        }),
      refreshLeewayMs: 30_000,
      refreshSession: () =>
        Effect.gen(function* () {
          refreshCalls += 1;
          yield* Deferred.await(refreshGate);
          return {
            accessToken: "tok-v2",
            refreshToken: "ref-v2",
            accessExpiresAtMs: Date.now() + 300_000,
          };
        }),
    });

    const clientLayer = Layer.merge(
      layerPlatformRpcSocketProtocol({
        url: "wss://game.test/rpc",
        format: "binary",
        pingInterval: "60 seconds",
      }),
      layerSplitTokenAuthClientMiddleware(TestAuthRpc, tokenManager),
    ).pipe(Layer.provide(testPlatformLayer({ connectSocket: wsHarness.connectSocket })));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          // Brand-new cold tokenManager: getLastIssuedAccessToken() is undefined!
          expect(tokenManager.getLastIssuedAccessToken()).toBeUndefined();
          const rawClient = yield* RpcClient.make(TestRpcGroup);
          const client = wrapClientWithReactiveRefresh(TestRpcGroup, rawClient, tokenManager);

          // 6 concurrent cold callers all send tok-v1, all fail Unauthorized("expired") on first attempt,
          // and must coalesce onto EXACTLY ONE refreshSession call (never skipping and never double-refreshing).
          const fiber = yield* Effect.forkChild(
            Effect.forEach([1, 2, 3, 4, 5, 6], (n) => client.Echo({ message: `cold-${n}` }), {
              concurrency: "unbounded",
            }),
          );
          yield* Effect.sleep("20 millis");
          yield* Deferred.succeed(refreshGate, undefined);
          const results = yield* Fiber.join(fiber);

          expect(results).toHaveLength(6);
          expect(results[0]).toEqual({ echoed: "cold-1", player: "player-cold" });
          expect(refreshCalls).toBe(1);
        }).pipe(Effect.provide(clientLayer)),
      ),
    );
  });

  test("createManagedRpcClient awaits mode switching, replays co-failing pre-open unary calls, and promptly degrades idle WS reconnect loops", async () => {
    let connectAttempts = 0;
    const failingConnectSocket = (): Effect.Effect<PlatformSocket, never, Scope.Scope> =>
      Effect.sync(() => {
        connectAttempts += 1;
        const events = new Emitter<SocketEvent>();
        let state: "connecting" | "open" | "closed" = "connecting";
        setTimeout(() => {
          if (state === "closed") return;
          state = "closed";
          events.emit({ type: "close", code: 1006, reason: "refused" });
        }, 2);
        return {
          get state() {
            return state;
          },
          bufferedAmount: 0,
          send() {
            throw new Error("not open");
          },
          close() {
            state = "closed";
          },
          onEvent: (cb) => events.on(cb),
        };
      });

    let httpCount = 0;
    const httpSend: PlatformHttpSend = (req) =>
      Effect.sync(() => {
        httpCount += 1;
        const parsedReq = JSON.parse(req.data!);
        return {
          statusCode: 200,
          data: JSON.stringify([
            {
              _tag: "Exit",
              requestId: parsedReq.id,
              exit: {
                _tag: "Success",
                value: { echoed: `http:${parsedReq.payload.message}`, player: "p-managed" },
              },
            },
          ]),
          header: { "content-type": "application/json" },
        };
      });

    const tokenManager = createSingleFlightTokenManager({
      getTokens: Effect.succeed({
        accessToken: "acc-ok",
        refreshToken: "ref-ok",
        accessExpiresAtMs: Date.now() + 300_000,
      }),
      setTokens: () => Effect.void,
      refreshSession: () => Effect.die("unexpected refresh"),
    });
    const authLayer = layerSplitTokenAuthClientMiddleware(TestAuthRpc, tokenManager);

    // 1. Idle WS degrade stops reconnect loop promptly without needing an RPC call
    let idleDegraded = 0;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const managed = yield* createManagedRpcClient(TestRpcGroup, {
            wsUrl: "wss://game.test/rpc",
            httpUrl: "https://game.test/rpc",
            maxConsecutiveOpenFailures: 3,
            tokenManager,
            wsOptions: {
              retryTransientErrors: true,
              retryPolicy: Schedule.spaced("2 millis"),
            },
            onDegradeToHttp: (n) => {
              idleDegraded = n;
            },
          });

          // Stay completely idle while WS fails 3 handshakes
          yield* Effect.sleep("60 millis");
          expect(idleDegraded).toBe(3);
          expect(managed.getMode()).toBe("http_fallback");
          const attemptsAfterDegrade = connectAttempts;
          yield* Effect.sleep("40 millis");
          // WS scope was closed -> zero runaway reconnect attempts while idle!
          expect(connectAttempts).toBe(attemptsAfterDegrade);
        }).pipe(
          Effect.provide(
            Layer.merge(
              testPlatformLayer({ connectSocket: failingConnectSocket, httpSend }),
              authLayer,
            ),
          ),
        ),
      ),
    );

    // 2. Two co-failing pre-open unary calls BOTH replay over HTTP fallback, and calls racing mode switches await instead of failing with switching defect
    httpCount = 0;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const managed = yield* createManagedRpcClient(TestRpcGroup, {
            wsUrl: "wss://game.test/rpc",
            httpUrl: "https://game.test/rpc",
            maxConsecutiveOpenFailures: 3,
            tokenManager,
            wsOptions: {
              retryTransientErrors: true,
              retryPolicy: Schedule.recurs(2),
            },
          });

          // Launch 4 concurrent pre-open unary calls while WS is failing
          const results = yield* Effect.forEach(
            ["a", "b", "c", "d"],
            (m) => managed.client.Echo({ message: m }),
            { concurrency: "unbounded" },
          );
          expect(results.map((r) => r.echoed)).toEqual(["http:a", "http:b", "http:c", "http:d"]);
          expect(managed.getMode()).toBe("http_fallback");
          expect(httpCount).toBe(4);

          // Concurrent call racing explicit degradeToHttpNow / recoverWebSocket awaits transition instead of failing with "switching modes"
          const [switchRes, callRes] = yield* Effect.all(
            [
              managed.recoverWebSocket.pipe(Effect.andThen(managed.degradeToHttpNow)),
              managed.client.Echo({ message: "during-switch" }),
            ],
            { concurrency: "unbounded" },
          );
          expect(switchRes).toBeUndefined();
          expect(callRes.echoed).toBe("http:during-switch");
        }).pipe(
          Effect.provide(
            Layer.merge(
              testPlatformLayer({ connectSocket: failingConnectSocket, httpSend }),
              authLayer,
            ),
          ),
        ),
      ),
    );
  });
});
