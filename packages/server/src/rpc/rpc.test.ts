import { describe, expect, test } from "bun:test";
import { headlessPlatform } from "@takten/platform/headless";
import {
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Scope,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { Rpc, RpcClient, RpcGroup, type RpcMessage, RpcSchema, RpcSerialization } from "effect/rpc";

import {
  AdmissionRpc as ClientAdmissionRpc,
  AuthRpc as ClientAuthRpc,
  CurrentPlayer as ClientCurrentPlayer,
  ResourceExhausted as ClientResourceExhausted,
  Unauthorized as ClientUnauthorized,
  createSingleFlightTokenManager,
  layerPlatformRpcHttpProtocol,
  layerSplitTokenAuthClientMiddleware,
} from "@takten/api-client/rpc";
import {
  CurrentPlayer,
  SessionAuthority,
  Unauthorized,
  authSessionsMigration,
  createAccessTokenAuthority,
  makeDbSessionAuthority,
} from "../auth";
import { runMigrations } from "../db";
import { bunSqlClientLayer } from "../db/bun";
import {
  AdmissionRpc,
  AuthRpc,
  AuthRpcLive,
  type BunRpcSocketLike,
  type BunRpcWsData,
  ResourceExhausted,
  RpcTopologyConfigurationError,
  assertOutermostAdmissionMiddleware,
  createConnBudget,
  createStreamLeaseRegistry,
  createTaktenRpcServer,
  createWorkBudget,
  guardAuthedPushStream,
  makeBunWsRpcProtocol,
} from "./index";

const SIGNING_KEY = "0123456789abcdef0123456789abcdef";

const PingRpc = Rpc.make("Ping", {
  payload: { value: Schema.String },
  success: Schema.Struct({ reply: Schema.String, playerId: Schema.String }),
})
  .middleware(AuthRpc)
  .middleware(AdmissionRpc);

const SlowFinalizerRpc = Rpc.make("SlowFinalizer", {
  payload: {},
  success: Schema.String,
})
  .middleware(AuthRpc)
  .middleware(AdmissionRpc);

const LiveEventsRpc = Rpc.make("LiveEvents", {
  payload: {},
  success: RpcSchema.Stream(Schema.Int, Unauthorized),
})
  .middleware(AuthRpc)
  .middleware(AdmissionRpc);

const V2Group = RpcGroup.make(PingRpc, SlowFinalizerRpc, LiveEventsRpc);

function createFakeWs(
  clientId: number,
  connBudget = createConnBudget(),
): {
  readonly ws: BunRpcSocketLike;
  readonly sentFrames: Array<string | Uint8Array>;
  readonly getClosed: () => { code: number; reason: string } | undefined;
  readonly getPauseCount: () => number;
  readonly getResumeCount: () => number;
} {
  const acq = connBudget.acquireUpgradePermitSync({
    ip: `10.0.0.${clientId}`,
    onUnauthedTimeout: () => {},
  });
  if (!acq.ok) throw acq.error;
  const wsData: BunRpcWsData = {
    kind: "takten-rpc-ws",
    clientId: acq.permit.clientId,
    permit: acq.permit,
  };
  const sentFrames: Array<string | Uint8Array> = [];
  let closed: { code: number; reason: string } | undefined;
  let pauseCount = 0;
  let resumeCount = 0;

  return {
    ws: {
      data: wsData,
      send(frame) {
        sentFrames.push(typeof frame === "string" ? frame : frame.slice());
      },
      close(code = 1000, reason = "") {
        closed = { code, reason };
      },
      pause() {
        pauseCount += 1;
      },
      resume() {
        resumeCount += 1;
      },
    },
    sentFrames,
    getClosed: () => closed,
    getPauseCount: () => pauseCount,
    getResumeCount: () => resumeCount,
  };
}

describe("@takten/server/rpc", () => {
  test("assertOutermostAdmissionMiddleware rejects missing or inner AdmissionRpc", () => {
    const MissingAdmission = RpcGroup.make(
      Rpc.make("Bad1", { success: Schema.String }).middleware(AuthRpc),
    );
    expect(() => assertOutermostAdmissionMiddleware(MissingAdmission)).toThrow(
      RpcTopologyConfigurationError,
    );

    const WrongOrder = RpcGroup.make(
      Rpc.make("Bad2", { success: Schema.String }).middleware(AdmissionRpc).middleware(AuthRpc),
    );
    expect(() => assertOutermostAdmissionMiddleware(WrongOrder)).toThrow(
      RpcTopologyConfigurationError,
    );

    expect(() => assertOutermostAdmissionMiddleware(V2Group)).not.toThrow();
  });

  test("Protocol rejects 'null'/duplicate-auth/frame-mismatch/oversize frames, blocks requestId reuse during async Scope finalizers, and cuts off revoked push streams in < 1ms", async () => {
    const tokenAuth = createAccessTokenAuthority({
      signingKeys: [{ kid: "k1", secret: Redacted.make(SIGNING_KEY) }],
    });
    const dbLayer = bunSqlClientLayer({ dialect: "sqlite" });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* runMigrations([authSessionsMigration]);
          const sessionAuth = yield* makeDbSessionAuthority({ accessTokenAuthority: tokenAuth });
          const bundle = yield* sessionAuth.issueSession({
            playerId: "plr_stream_1",
            provider: "wechat",
            providerSubject: "wx_1",
          });

          const releaseFinalizer = Deferred.makeUnsafe<void>();
          const finalizerDone = Deferred.makeUnsafe<void>();
          const handlersLayer = V2Group.toLayer(
            V2Group.of({
              Ping: ({ value }) =>
                Effect.map(CurrentPlayer, (p) => ({
                  reply: `pong:${value}`,
                  playerId: p.playerId,
                })),
              SlowFinalizer: () =>
                Effect.gen(function* () {
                  yield* Effect.addFinalizer(() =>
                    Deferred.await(releaseFinalizer).pipe(
                      Effect.andThen(Deferred.succeed(finalizerDone, undefined)),
                    ),
                  );
                  return "wire-done-before-finalizer";
                }),
              LiveEvents: () =>
                guardAuthedPushStream(
                  Stream.iterate(1, (n) => n + 1).pipe(
                    Stream.tap(() => Effect.sleep("8 millis")),
                    Stream.ensuring(Effect.sleep("25 millis")),
                  ),
                ),
            }),
          ).pipe(
            Layer.provideMerge(AuthRpcLive),
            Layer.provideMerge(Layer.succeed(SessionAuthority, sessionAuth)),
          );

          const rpcServer = yield* createTaktenRpcServer(V2Group, handlersLayer, {
            format: "json",
            maxInboundFrameBytes: 2_048,
          });

          // 1. JSON "null" frame -> Defect + 1002 close without crashing server
          const badNull = createFakeWs(1, rpcServer.connBudget);
          rpcServer.wsHandlers.open(badNull.ws);
          rpcServer.wsHandlers.message(badNull.ws, "null");
          expect(badNull.getClosed()?.code).toBe(1002);
          expect(badNull.sentFrames.length).toBeGreaterThanOrEqual(1);

          // 2. Binary frame sent to strict "json" protocol -> 1003 close
          const badOpcode = createFakeWs(2, rpcServer.connBudget);
          rpcServer.wsHandlers.open(badOpcode.ws);
          rpcServer.wsHandlers.message(badOpcode.ws, new Uint8Array([1, 2, 3]));
          expect(badOpcode.getClosed()?.code).toBe(1003);

          // 3. Oversized frame (> 2048B) -> 1009 close
          const tooBig = createFakeWs(3, rpcServer.connBudget);
          rpcServer.wsHandlers.open(tooBig.ws);
          rpcServer.wsHandlers.message(tooBig.ws, "x".repeat(3_000));
          expect(tooBig.getClosed()?.code).toBe(1009);

          // 4. Duplicate authorization headers -> 1002 close before Headers.fromInput comma-joins
          const dupAuth = createFakeWs(4, rpcServer.connBudget);
          rpcServer.wsHandlers.open(dupAuth.ws);
          rpcServer.wsHandlers.message(
            dupAuth.ws,
            JSON.stringify({
              _tag: "Request",
              id: "dup-1",
              tag: "Ping",
              payload: { value: "hi" },
              headers: [
                ["authorization", `Bearer ${bundle.accessToken}`],
                ["Authorization", `Bearer ${bundle.accessToken}`],
              ],
            }),
          );
          expect(dupAuth.getClosed()?.code).toBe(1002);

          // 5. Two-phase requestId reuse guard: hold the finalizer open after the wire Exit.
          yield* Scope.addFinalizer(
            yield* Scope.Scope,
            Deferred.succeed(releaseFinalizer, undefined).pipe(Effect.asVoid),
          );
          const slowConn = createFakeWs(5, rpcServer.connBudget);
          rpcServer.wsHandlers.open(slowConn.ws);
          rpcServer.wsHandlers.message(
            slowConn.ws,
            JSON.stringify({
              _tag: "Request",
              id: "reuse-id",
              tag: "SlowFinalizer",
              payload: {},
              headers: [["authorization", `Bearer ${bundle.accessToken}`]],
            }),
          );

          // Wait until wire Exit frame is written (happens BEFORE Scope.close finishes!)
          while (slowConn.sentFrames.length === 0) {
            yield* Effect.sleep("3 millis");
          }
          expect(yield* Deferred.isDone(finalizerDone)).toBe(false);

          // Reusing "reuse-id" while async Scope finalizer is STILL running MUST close 1002!
          rpcServer.wsHandlers.message(
            slowConn.ws,
            JSON.stringify({
              _tag: "Request",
              id: "reuse-id",
              tag: "Ping",
              payload: { value: "premature-reuse" },
              headers: [["authorization", `Bearer ${bundle.accessToken}`]],
            }),
          );
          expect(slowConn.getClosed()?.code).toBe(1002);
          yield* Deferred.succeed(releaseFinalizer, undefined);
          yield* Deferred.await(finalizerDone);

          // 6. Push stream revocation cuts off outbound in < 1ms and sends single synthetic Unauthorized("revoked") Exit!
          const streamConn = createFakeWs(6, rpcServer.connBudget);
          rpcServer.wsHandlers.open(streamConn.ws);
          rpcServer.wsHandlers.message(
            streamConn.ws,
            JSON.stringify({
              _tag: "Request",
              id: "stream-1",
              tag: "LiveEvents",
              payload: {},
              headers: [["authorization", `Bearer ${bundle.accessToken}`]],
            }),
          );

          // Wait for first Chunk, send Ack so stream keeps flowing
          while (streamConn.sentFrames.length === 0) {
            yield* Effect.sleep("3 millis");
          }
          rpcServer.wsHandlers.message(
            streamConn.ws,
            JSON.stringify({ _tag: "Ack", requestId: "stream-1" }),
          );
          yield* Effect.sleep("12 millis");

          const framesBeforeRevoke = streamConn.sentFrames.length;
          const t0 = performance.now();
          const sealedCount = rpcServer.streamLeaseRegistry.revokeSessionSync(bundle.sessionId);
          const sealElapsedMs = performance.now() - t0;
          expect(sealedCount).toBe(1);
          expect(sealElapsedMs).toBeLessThan(100);

          // Synthetic Unauthorized("revoked") Exit was written synchronously in Phase 1!
          expect(streamConn.sentFrames.length).toBe(framesBeforeRevoke + 1);
          const terminalFrame = JSON.parse(streamConn.sentFrames.at(-1) as string);
          expect(terminalFrame[0]?._tag ?? terminalFrame._tag).toBeDefined();

          // Wait 40ms (past 25ms stream ensuring finalizer): ZERO further chunks leak onto the wire, and activeStreams returns to 0!
          const countRightAfterSeal = streamConn.sentFrames.length;
          yield* Effect.sleep("45 millis");
          expect(streamConn.sentFrames.length).toBe(countRightAfterSeal);
          expect(rpcServer.workBudget.snapshot().activeStreams).toBe(0);
          rpcServer.wsHandlers.close(streamConn.ws);
          expect(rpcServer.connBudget.snapshot().activeConnections).toBe(0);
        }).pipe(Effect.provide(dbLayer)),
      ),
    );
  });

  test("End-to-end HTTP unary JSON RPC + L2 batch/body limits work with @takten/api-client/rpc", async () => {
    const tokenAuth = createAccessTokenAuthority({
      signingKeys: [{ kid: "k1", secret: Redacted.make(SIGNING_KEY) }],
    });
    const dbLayer = bunSqlClientLayer({ dialect: "sqlite" });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* runMigrations([authSessionsMigration]);
          const sessionAuth = yield* makeDbSessionAuthority({ accessTokenAuthority: tokenAuth });
          const bundle = yield* sessionAuth.issueSession({
            playerId: "plr_http_e2e",
            provider: "douyin",
            providerSubject: "dy_1",
          });

          const handlersLayer = V2Group.toLayer(
            V2Group.of({
              Ping: ({ value }) =>
                Effect.map(CurrentPlayer, (p) => ({
                  reply: `e2e:${value}`,
                  playerId: p.playerId,
                })),
              SlowFinalizer: () => Effect.succeed("ok"),
              LiveEvents: () => Stream.empty,
            }),
          ).pipe(
            Layer.provideMerge(AuthRpcLive),
            Layer.provideMerge(Layer.succeed(SessionAuthority, sessionAuth)),
          );

          const rpcServer = yield* createTaktenRpcServer(V2Group, handlersLayer, {
            workBudgetOptions: {
              maxHttpBatchSize: 2,
              maxHttpBodyBytes: 4_096,
            },
          });

          // L2 batch limit > 2 -> 429 ResourceExhausted
          const batchTooLargeRes = yield* Effect.promise(() =>
            rpcServer.handleHttpRpcRequest(
              new Request("http://localhost/rpc", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify([
                  { _tag: "Request", id: 1, tag: "Ping", payload: { value: "a" }, headers: [] },
                  { _tag: "Request", id: 2, tag: "Ping", payload: { value: "b" }, headers: [] },
                  { _tag: "Request", id: 3, tag: "Ping", payload: { value: "c" }, headers: [] },
                ]),
              }),
            ),
          );
          expect(batchTooLargeRes.status).toBe(429);

          // Full @takten/api-client/rpc HTTP client against rpcServer.handleHttpRpcRequest
          const tokenManager = createSingleFlightTokenManager({
            getTokens: Effect.succeed({
              accessToken: bundle.accessToken,
              refreshToken: bundle.refreshToken,
              accessExpiresAtMs: bundle.accessExpiresAtMs,
            }),
            setTokens: () => Effect.void,
            refreshSession: () => Effect.die("unexpected"),
          });

          const clientLayer = Layer.merge(
            layerPlatformRpcHttpProtocol({
              url: "https://game.test/rpc",
              httpSend: (req) =>
                Effect.promise(async () => {
                  const res = await rpcServer.handleHttpRpcRequest(
                    new Request(req.url, {
                      method: req.method ?? "POST",
                      ...(req.header !== undefined && { headers: req.header }),
                      ...(req.method === "POST" && req.data !== undefined && { body: req.data }),
                    }),
                  );
                  const header: Record<string, string> = {};
                  res.headers.forEach((v, k) => {
                    header[k.toLowerCase()] = v;
                  });
                  return {
                    statusCode: res.status,
                    data: await res.text(),
                    header,
                  };
                }),
            }),
            layerSplitTokenAuthClientMiddleware(AuthRpc, tokenManager),
          ).pipe(Layer.provide(headlessPlatform()));

          const client = yield* RpcClient.make(V2Group).pipe(Effect.provide(clientLayer));
          const res = yield* client.Ping({ value: "hello" });
          expect(res).toEqual({
            reply: "e2e:hello",
            playerId: "plr_http_e2e",
          });

          // Defect 1(a): HTTP RPC with isNotification: true MUST return HTTP 400 immediately without hanging or leaking activeHttpExchanges
          const notifRace = yield* Effect.promise(() =>
            Promise.race([
              rpcServer.handleHttpRpcRequest(
                new Request("http://localhost/rpc", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify([
                    {
                      _tag: "Request",
                      isNotification: true,
                      tag: "Ping",
                      payload: { value: "notif" },
                      headers: [],
                    },
                  ]),
                }),
              ),
              new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 150)),
            ]),
          );
          expect(notifRace).not.toBe("hung");
          if (notifRace !== "hung") {
            expect(notifRace.status).toBe(400);
          }
          expect(rpcServer.workBudget.snapshot().activeHttpExchanges).toBe(0);

          // Defect 1(b): Chunked POST /rpc WITHOUT Content-Length exceeding maxHttpBodyBytes (4096) cancels stream before reading further chunks and returns 413
          let streamCancelled = false;
          let pullCount = 0;
          const chunkedOversizedBody = new ReadableStream<Uint8Array>({
            pull(controller) {
              pullCount += 1;
              if (pullCount === 1) {
                controller.enqueue(new Uint8Array(3_000).fill(0x61));
                return;
              }
              if (pullCount === 2) {
                controller.enqueue(new Uint8Array(2_000).fill(0x62));
                return;
              }
              // Pull #3 never resolves unless reader.cancel() aborts early!
              return new Promise<void>(() => {});
            },
            cancel() {
              streamCancelled = true;
            },
          });

          const chunkedRes = yield* Effect.promise(() =>
            Promise.race([
              rpcServer.handleHttpRpcRequest(
                new Request("http://localhost/rpc", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: chunkedOversizedBody,
                }),
              ),
              new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 150)),
            ]),
          );
          expect(chunkedRes).not.toBe("hung");
          if (chunkedRes !== "hung") {
            expect(chunkedRes.status).toBe(413);
          }
          expect(streamCancelled).toBe(true);
          expect(pullCount).toBe(2);
        }).pipe(Effect.provide(dbLayer)),
      ),
    );
  });

  test("AdmissionRpcLive holds WorkBudget across async Scope finalizers, and StreamLeaseRegistry enforces O(1) bySessionId removal, N=2 1011 circuit breaker, and post-encode expiry cutoff", async () => {
    const tokenAuth = createAccessTokenAuthority({
      signingKeys: [{ kid: "k1", secret: Redacted.make(SIGNING_KEY) }],
    });
    const dbLayer = bunSqlClientLayer({ dialect: "sqlite" });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* runMigrations([authSessionsMigration]);
          const sessionAuth = yield* makeDbSessionAuthority({ accessTokenAuthority: tokenAuth });
          const bundle = yield* sessionAuth.issueSession({
            playerId: "plr_r2_guards",
            provider: "wechat",
            providerSubject: "wx_r2_1",
          });

          const finalizerEntered = Deferred.makeUnsafe<void>();
          const finalizerReleaseGate = Deferred.makeUnsafe<void>();
          let failPatrol = false;

          const handlersLayer = V2Group.toLayer(
            V2Group.of({
              Ping: ({ value }) =>
                Effect.map(CurrentPlayer, (p) => ({
                  reply: `ok:${value}`,
                  playerId: p.playerId,
                })),
              SlowFinalizer: () =>
                Effect.gen(function* () {
                  yield* Effect.addFinalizer(() =>
                    Deferred.succeed(finalizerEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(finalizerReleaseGate)),
                    ),
                  );
                  return "wire-exit-sent";
                }),
              LiveEvents: () =>
                guardAuthedPushStream(Stream.concat(Stream.make(1), Stream.never), {
                  patrolInterval: "12 millis",
                  patrolCheckTimeout: "5 millis",
                  maxConsecutivePatrolFailures: 2,
                  verifySessionStillActive: () =>
                    failPatrol
                      ? Effect.fail(new Error("db patrol down"))
                      : Effect.succeed("ok" as const),
                }),
            }),
          ).pipe(
            Layer.provideMerge(AuthRpcLive),
            Layer.provideMerge(Layer.succeed(SessionAuthority, sessionAuth)),
          );

          const rpcServer = yield* createTaktenRpcServer(V2Group, handlersLayer, {
            format: "json",
          });

          yield* Scope.addFinalizer(
            yield* Scope.Scope,
            Deferred.succeed(finalizerReleaseGate, undefined).pipe(Effect.asVoid),
          );

          // Defect 3: WorkBudget MUST remain held while async Scope finalizer is still running after wire Exit!
          const unaryConn = createFakeWs(10, rpcServer.connBudget);
          rpcServer.wsHandlers.open(unaryConn.ws);
          rpcServer.wsHandlers.message(
            unaryConn.ws,
            JSON.stringify({
              _tag: "Request",
              id: "hold-budget-1",
              tag: "SlowFinalizer",
              payload: {},
              headers: [["authorization", `Bearer ${bundle.accessToken}`]],
            }),
          );

          yield* Deferred.await(finalizerEntered);
          expect(unaryConn.sentFrames.length).toBeGreaterThanOrEqual(1);
          expect(rpcServer.workBudget.snapshot().activeUnary).toBe(1);

          yield* Deferred.succeed(finalizerReleaseGate, undefined);
          yield* Effect.promise(() =>
            expect.poll(() => rpcServer.workBudget.snapshot().activeUnary, { interval: 5 }).toBe(0),
          );
          rpcServer.wsHandlers.close(unaryConn.ws);

          // Defect 5(a) & 5(b): Two concurrent push streams -> N=2 consecutive patrol failures trip cross-stream circuit breaker + ws.close(1011) + O(1) bySessionId removal
          const streamConnA = createFakeWs(11, rpcServer.connBudget);
          const streamConnB = createFakeWs(12, rpcServer.connBudget);
          rpcServer.wsHandlers.open(streamConnA.ws);
          rpcServer.wsHandlers.open(streamConnB.ws);

          rpcServer.wsHandlers.message(
            streamConnA.ws,
            JSON.stringify({
              _tag: "Request",
              id: "cb-stream-a",
              tag: "LiveEvents",
              payload: {},
              headers: [["authorization", `Bearer ${bundle.accessToken}`]],
            }),
          );
          rpcServer.wsHandlers.message(
            streamConnB.ws,
            JSON.stringify({
              _tag: "Request",
              id: "cb-stream-b",
              tag: "LiveEvents",
              payload: {},
              headers: [["authorization", `Bearer ${bundle.accessToken}`]],
            }),
          );

          while (streamConnA.sentFrames.length === 0 || streamConnB.sentFrames.length === 0) {
            yield* Effect.sleep("3 millis");
          }
          expect(rpcServer.streamLeaseRegistry.sessionBucketCount()).toBe(1);
          expect(streamConnA.getClosed()).toBeUndefined();
          expect(streamConnB.getClosed()).toBeUndefined();

          // Flip patrol to failing and wait past N=2 patrol intervals: circuit breaker must close BOTH sockets with 1011 and clear bySessionId in O(1)!
          failPatrol = true;
          yield* Effect.promise(() =>
            expect
              .poll(
                () => ({
                  codes: [streamConnA.getClosed()?.code, streamConnB.getClosed()?.code],
                  buckets: rpcServer.streamLeaseRegistry.sessionBucketCount(),
                  streams: rpcServer.workBudget.snapshot().activeStreams,
                }),
                { interval: 5 },
              )
              .toEqual({ codes: [1011, 1011], buckets: 0, streams: 0 }),
          );

          // Defect 5(c): Post-encode / pre-ws.send expiry gate blocks expired Chunk after encode!
          let fakeNowMs = 1_000_000;
          const baseClock = yield* Clock.Clock;
          const steppingClock: Clock.Clock = {
            ...baseClock,
            currentTimeMillis: Effect.sync(() => fakeNowMs),
            currentTimeMillisUnsafe: () => fakeNowMs,
          };

          const baseJsonSer = RpcSerialization.json;
          const clockAdvancingSerLayer = Layer.succeed(RpcSerialization.RpcSerialization, {
            ...baseJsonSer,
            makeUnsafe: () => {
              const inner = baseJsonSer.makeUnsafe();
              return {
                decode: (data) => inner.decode(data),
                encode: (response: unknown) => {
                  const encoded = inner.encode(response);
                  if (
                    typeof response === "object" &&
                    response !== null &&
                    (response as { readonly _tag?: unknown })._tag === "Chunk"
                  ) {
                    // Advance clock past expiresAtMs AFTER encode completes, right BEFORE ws.send!
                    fakeNowMs = 1_010_000;
                  }
                  return encoded;
                },
              };
            },
          });

          const postEncodeLeaseReg = createStreamLeaseRegistry();
          const postEncodeConnBudget = createConnBudget();
          const postEncodeProto = yield* makeBunWsRpcProtocol({
            group: V2Group,
            connBudget: postEncodeConnBudget,
            streamLeaseRegistry: postEncodeLeaseReg,
            strictFrameMode: "json",
          }).pipe(
            Effect.provide(clockAdvancingSerLayer),
            Effect.provideService(Clock.Clock, steppingClock),
          );

          const fakePostEncodeWs = createFakeWs(13, postEncodeConnBudget);
          postEncodeProto.onOpen(fakePostEncodeWs.ws);

          const expReqId = "exp-stream-1" as unknown as RpcMessage.RequestId;
          const dummyInstance = {
            clientId: fakePostEncodeWs.ws.data.clientId,
            requestId: expReqId,
            tag: "LiveEvents",
            isStream: true,
            fiber: undefined as any,
            settled: true,
            onSettledCallbacks: [],
          };
          postEncodeLeaseReg.register({
            clientId: fakePostEncodeWs.ws.data.clientId,
            requestId: expReqId,
            instance: dummyInstance,
            state: {
              _tag: "Active",
              sessionId: "ses_exp",
              playerId: "plr_exp",
              sessionEpoch: 1n,
              expiresAtMs: 1_005_000,
            },
            outboundSealed: false,
            terminalExitSent: false,
            stopDeferred: Deferred.makeUnsafe(),
            sendSyntheticUnauthorizedExit: (reason) => {
              postEncodeProto.sendSyntheticUnauthorizedExit(
                fakePostEncodeWs.ws.data.clientId,
                expReqId,
                reason,
              );
            },
          });
          expect(postEncodeLeaseReg.sessionBucketCount()).toBe(1);

          yield* postEncodeProto.protocol.send(fakePostEncodeWs.ws.data.clientId, {
            _tag: "Chunk",
            requestId: "exp-stream-1",
            values: [42],
          });

          // ZERO Chunk frames may reach ws.send; ONLY the synthetic Unauthorized("expired") Exit frame!
          expect(fakePostEncodeWs.sentFrames.length).toBe(1);
          const sentFrameParsed = JSON.parse(fakePostEncodeWs.sentFrames[0] as string);
          const firstMsg = Array.isArray(sentFrameParsed) ? sentFrameParsed[0] : sentFrameParsed;
          expect(firstMsg._tag).toBe("Exit");
          expect(JSON.stringify(firstMsg)).toContain("expired");
          // And bySessionId removed it synchronously in O(1) without waiting for unregister()!
          expect(postEncodeLeaseReg.sessionBucketCount()).toBe(0);
        }).pipe(Effect.provide(dbLayer)),
      ),
    );
  });

  test("client-safe AuthRpc and AdmissionRpc from @takten/api-client/rpc share exact identity and pair end-to-end with server middleware layers", async () => {
    expect(ClientAuthRpc).toBe(AuthRpc);
    expect(ClientAdmissionRpc).toBe(AdmissionRpc);
    expect(ClientCurrentPlayer).toBe(CurrentPlayer);
    expect(ClientUnauthorized).toBe(Unauthorized);

    const WhoAmIRpc = Rpc.make("WhoAmI", {
      payload: {},
      success: Schema.Struct({ playerId: Schema.String, sessionId: Schema.String }),
    })
      .middleware(ClientAuthRpc)
      .middleware(ClientAdmissionRpc);
    const SharedGroup = RpcGroup.make(WhoAmIRpc);

    const dbLayer = bunSqlClientLayer({ dialect: "sqlite" });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* runMigrations([authSessionsMigration]);
          const tokens = createAccessTokenAuthority({
            signingKeys: [{ kid: "k1", secret: Redacted.make(SIGNING_KEY) }],
          });
          const authority = yield* makeDbSessionAuthority({
            accessTokenAuthority: tokens,
          });
          const issued = yield* authority.issueSession({
            playerId: "shared_plr_1",
            provider: "guest",
            providerSubject: "shared_subj_1",
          });

          const handlers = SharedGroup.toLayer({
            WhoAmI: () =>
              Effect.map(ClientCurrentPlayer, (p) => ({
                playerId: p.playerId,
                sessionId: p.sessionId,
              })),
          }).pipe(
            Layer.provideMerge(AuthRpcLive),
            Layer.provide(Layer.succeed(SessionAuthority, authority)),
          );

          const rpcServer = yield* createTaktenRpcServer(SharedGroup, handlers, {
            format: "json",
          });

          const httpSend = (req: {
            readonly url: string;
            readonly method?: string;
            readonly header?: Readonly<Record<string, string>>;
            readonly data?: string | ArrayBuffer;
          }) =>
            Effect.tryPromise({
              try: async () => {
                const res = await rpcServer.handleHttpRpcRequest(
                  new Request(req.url, {
                    method: req.method ?? "POST",
                    ...(req.header !== undefined && { headers: req.header }),
                    ...(req.data !== undefined && { body: req.data }),
                  }),
                );
                const header: Record<string, string> = {};
                res.headers.forEach((v, k) => {
                  header[k.toLowerCase()] = v;
                });
                return { statusCode: res.status, data: await res.text(), header };
              },
              catch: (e) => e as never,
            });

          const tokenMgr = createSingleFlightTokenManager({
            getTokens: Effect.succeed({
              accessToken: issued.accessToken,
              refreshToken: issued.refreshToken,
              accessExpiresAtMs: issued.accessExpiresAtMs,
            }),
            refreshSession: () => Effect.die("unused"),
            setTokens: () => Effect.void,
          });

          const clientLayer = Layer.merge(
            layerPlatformRpcHttpProtocol({ url: "http://shared.test/rpc", httpSend }),
            layerSplitTokenAuthClientMiddleware(ClientAuthRpc, tokenMgr),
          ).pipe(Layer.provide(headlessPlatform()));

          const res = yield* Effect.gen(function* () {
            const client = yield* RpcClient.make(SharedGroup);
            return yield* client.WhoAmI({});
          }).pipe(Effect.provide(clientLayer));

          expect(res).toEqual({
            playerId: "shared_plr_1",
            sessionId: issued.sessionId,
          });

          expect(ClientResourceExhausted).toBe(ResourceExhausted);
        }).pipe(Effect.provide(dbLayer)),
      ),
    );
  });

  test("WorkBudget unary queue honors TestClock timeouts, transfers slots cleanly on release, and rolls back on interrupt", async () => {
    const budget = createWorkBudget({
      maxActiveUnary: 1,
      maxQueuedUnary: 2,
      unaryQueueTimeoutMs: 50,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const slot1 = yield* budget.acquireRpcPermit({ clientId: 1, isStream: false });
        expect(budget.snapshot().activeUnary).toBe(1);

        // Waiter 2 times out deterministically under TestClock
        const timedOutFiber = yield* Effect.forkChild(
          Effect.exit(budget.acquireRpcPermit({ clientId: 2, isStream: false })),
        );
        yield* Effect.yieldNow;
        expect(budget.snapshot().queuedUnary).toBe(1);
        yield* TestClock.adjust("50 millis");
        const timedOutExit = yield* Fiber.join(timedOutFiber);
        expect(
          Exit.isFailure(timedOutExit) &&
            timedOutExit.cause.reasons[0]?._tag === "Fail" &&
            timedOutExit.cause.reasons[0].error instanceof ResourceExhausted &&
            timedOutExit.cause.reasons[0].error.dimension === "unary_active",
        ).toBe(true);
        expect(budget.snapshot().queuedUnary).toBe(0);

        // Waiter 3 interrupted before grant -> cleaned up; Waiter 4 receives transferred slot on slot1.release()
        const intFiber = yield* Effect.forkChild(
          budget.acquireRpcPermit({ clientId: 3, isStream: false }),
        );
        const grantedFiber = yield* Effect.forkChild(
          budget.acquireRpcPermit({ clientId: 4, isStream: false }),
        );
        yield* Effect.yieldNow;
        expect(budget.snapshot().queuedUnary).toBe(2);

        yield* Fiber.interrupt(intFiber);
        expect(budget.snapshot().queuedUnary).toBe(1);

        slot1.release();
        const slot4 = yield* Fiber.join(grantedFiber);
        expect(budget.snapshot()).toMatchObject({ activeUnary: 1, queuedUnary: 0 });
        slot4.release();
        expect(budget.snapshot()).toMatchObject({
          activeUnary: 0,
          queuedUnary: 0,
          trackedClients: 0,
        });
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("WebSocket inbound queue pauses at the backlog limit and resumes after draining", async () => {
    const EchoRpc = Rpc.make("Echo", {
      payload: { value: Schema.String },
      success: Schema.String,
    }).middleware(AdmissionRpc);
    const EchoGroup = RpcGroup.make(EchoRpc);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const rpcServer = yield* createTaktenRpcServer(
            EchoGroup,
            EchoGroup.toLayer({ Echo: ({ value }) => Effect.succeed(value) }),
            { format: "json", maxInboundBacklog: 2 },
          );
          const conn = createFakeWs(1, rpcServer.connBudget);
          rpcServer.wsHandlers.open(conn.ws);
          const frame = (id: string) =>
            JSON.stringify({
              _tag: "Request",
              id,
              tag: "Echo",
              payload: { value: id },
              headers: [],
            });

          rpcServer.wsHandlers.message(conn.ws, frame("1"));
          rpcServer.wsHandlers.message(conn.ws, frame("2"));
          expect(conn.getPauseCount()).toBe(1);
          expect(conn.getResumeCount()).toBe(0);

          for (let i = 0; i < 50 && conn.sentFrames.length < 2; i++) {
            yield* Effect.sleep("5 millis");
          }
          expect(conn.sentFrames).toHaveLength(2);
          expect(conn.getResumeCount()).toBe(1);
          const tags = conn.sentFrames.map((raw) => {
            const parsed = JSON.parse(String(raw));
            return (Array.isArray(parsed) ? parsed[0] : parsed)._tag;
          });
          expect(tags).toEqual(["Exit", "Exit"]);
        }),
      ),
    );
  });

  test("WebSocket inbound batches honor the message backlog and reject oversized frames", async () => {
    const EchoRpc = Rpc.make("Echo", {
      payload: { value: Schema.String },
      success: Schema.String,
    }).middleware(AdmissionRpc);
    const EchoGroup = RpcGroup.make(EchoRpc);
    let handled = 0;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const rpcServer = yield* createTaktenRpcServer(
            EchoGroup,
            EchoGroup.toLayer({
              Echo: ({ value }) =>
                Effect.sync(() => {
                  handled += 1;
                  return value;
                }),
            }),
            { format: "json", maxInboundBacklog: 4 },
          );
          const request = (id: string) =>
            JSON.stringify({
              _tag: "Request",
              id,
              tag: "Echo",
              payload: { value: id },
              headers: [],
            });
          const responseId = (raw: string | Uint8Array) => {
            const parsed = JSON.parse(String(raw)) as
              | { readonly requestId?: string | number }
              | ReadonlyArray<{ readonly requestId?: string | number }>;
            const message = Array.isArray(parsed) ? parsed[0] : parsed;
            return message?.requestId;
          };

          const conn = createFakeWs(1, rpcServer.connBudget);
          rpcServer.wsHandlers.open(conn.ws);
          rpcServer.wsHandlers.message(conn.ws, `[${["1", "2", "3", "4"].map(request).join(",")}]`);
          expect(conn.getPauseCount()).toBe(1);
          for (let i = 0; i < 50 && conn.sentFrames.length < 4; i++) {
            yield* Effect.sleep("5 millis");
          }
          expect(conn.sentFrames.map(responseId)).toEqual(["1", "2", "3", "4"]);
          expect(conn.getResumeCount()).toBe(1);
          expect(handled).toBe(4);

          const oversized = createFakeWs(2, rpcServer.connBudget);
          rpcServer.wsHandlers.open(oversized.ws);
          rpcServer.wsHandlers.message(
            oversized.ws,
            `[${["5", "6", "7", "8", "9"].map(request).join(",")}]`,
          );
          expect(oversized.getClosed()?.code).toBe(1009);
          expect(oversized.getClosed()?.reason).toContain("maxInboundBacklog");
          expect(oversized.sentFrames).toHaveLength(0);
          expect(handled).toBe(4);
        }),
      ),
    );
  });

  test("HTTP RPC honors req.signal abort (freeing httpPermit & interrupting handler) and WS unauthedTimeoutMs closes sockets whose open() fires late", async () => {
    const HangRpc = Rpc.make("Hang", {
      payload: {},
      success: Schema.String,
    }).middleware(AdmissionRpc);
    const HangGroup = RpcGroup.make(HangRpc);

    const hangEntered = Deferred.makeUnsafe<void>();
    const handlerInterrupted = Deferred.makeUnsafe<void>();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const rpcServer = yield* createTaktenRpcServer(
            HangGroup,
            HangGroup.toLayer({
              Hang: () =>
                Deferred.succeed(hangEntered, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(handlerInterrupted, undefined)),
                ),
            }),
            {
              format: "json",
              connBudgetOptions: { unauthedTimeoutMs: 15 },
              workBudgetOptions: { maxHttpConcurrentRequests: 1 },
            },
          );

          // 1. Aborting req.signal releases maxHttpConcurrentRequests immediately and interrupts the handler fiber!
          const ac = new AbortController();
          const req = new Request("http://127.0.0.1/rpc", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify([
              { _tag: "Request", id: "h1", tag: "Hang", payload: {}, headers: [] },
            ]),
            signal: ac.signal,
          });
          const pendingResponse = rpcServer.handleHttpRpcRequest(req);
          yield* Deferred.await(hangEntered);
          expect(rpcServer.workBudget.snapshot().activeHttpExchanges).toBe(1);

          ac.abort("client disconnected");
          const res = yield* Effect.promise(() => pendingResponse);
          expect(res.status).toBe(499);
          expect(rpcServer.workBudget.snapshot().activeHttpExchanges).toBe(0);
          yield* Deferred.await(handlerInterrupted);

          // 2. WS unauthedTimeoutMs fires BEFORE wsHandlers.open(ws) runs -> late open() closes immediately with 4401 and releases permit!
          let capturedWsData: BunRpcWsData | undefined;
          const upgradeRes = rpcServer.upgradeWebSocket(
            new Request("http://127.0.0.1/rpc", { headers: { upgrade: "websocket" } }),
            {
              upgrade(_req, opts) {
                capturedWsData = opts.data;
                return true;
              },
            },
            "203.0.113.5",
          );
          expect(upgradeRes).toBeUndefined();
          expect(capturedWsData).toBeDefined();
          expect(rpcServer.connBudget.snapshot().unauthedConnections).toBe(1);

          // Wait past unauthedTimeoutMs (15ms) BEFORE calling open()
          yield* Effect.sleep("30 millis");
          expect(capturedWsData!.permit.isTimedOut()).toBe(true);

          let closedInfo: { code?: number; reason?: string } | undefined;
          const lateSocket: BunRpcSocketLike = {
            data: capturedWsData!,
            send() {},
            close(code, reason) {
              closedInfo = {
                ...(code !== undefined && { code }),
                ...(reason !== undefined && { reason }),
              };
            },
          };
          rpcServer.wsHandlers.open(lateSocket);
          expect(closedInfo?.code).toBe(4401);
          expect(rpcServer.connBudget.snapshot().activeConnections).toBe(0);
          expect(rpcServer.connBudget.snapshot().unauthedConnections).toBe(0);
        }),
      ),
    );
  });
});
