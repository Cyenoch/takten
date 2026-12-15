import { describe, expect, test } from "bun:test";
import { headlessPlatform } from "@takten/platform/headless";
import { Cause, Context, Effect, Exit, Fiber, Layer, Schema, Stream } from "effect";
import { Rpc, RpcGroup, RpcMiddleware, RpcSchema, RpcServer } from "effect/rpc";
import { TestClock } from "effect/testing";

import { defineGameRpcClient } from "./index";
import {
  EditorVirtualRpcLayer,
  type VirtualRpcCallRecord,
  type VirtualRpcOverrides,
} from "./virtual";

class InsufficientCoinsError extends Schema.TaggedError<InsufficientCoinsError>()(
  "InsufficientCoinsError",
  {
    required: Schema.Int,
    available: Schema.Int,
  },
) {}

class QuestAuthError extends Schema.TaggedError<QuestAuthError>()("QuestAuthError", {
  reason: Schema.Literals(["missing", "expired"]),
}) {}

class QuestPlayer extends Context.Service<QuestPlayer, string>()("@test/QuestPlayer") {}

class QuestAuthMiddleware extends RpcMiddleware.Service<
  QuestAuthMiddleware,
  { provides: QuestPlayer }
>()("@test/QuestAuthMiddleware", {
  error: QuestAuthError,
  requiredForClient: true,
}) {}

const ClaimRewardRpc = Rpc.make("ClaimReward", {
  payload: { questId: Schema.String },
  success: Schema.Struct({
    rewardedCoins: Schema.Int,
    questTitle: Schema.String,
    claimed: Schema.Boolean,
  }),
  error: InsufficientCoinsError,
}).middleware(QuestAuthMiddleware);

const SpendCoinsRpc = Rpc.make("SpendCoins", {
  payload: { amount: Schema.Int },
  success: Schema.Struct({ remaining: Schema.Int }),
  error: InsufficientCoinsError,
});

const EventsStreamRpc = Rpc.make("EventsStream", {
  payload: { topic: Schema.String },
  success: RpcSchema.Stream(Schema.Struct({ seq: Schema.Int, text: Schema.String }), Schema.Never),
});

const GameRpcs = RpcGroup.make(ClaimRewardRpc, SpendCoinsRpc, EventsStreamRpc);

const GameRpc = defineGameRpcClient("@test/GameRpc", GameRpcs);

// Pure game client workflow depending ONLY on abstract `GameRpc` service!
const claimAndSpend = Effect.gen(function* () {
  const rpc = yield* GameRpc;
  const reward = yield* rpc.ClaimReward({ questId: "daily_1" });
  const spent = yield* rpc.SpendCoins({ amount: 30 });
  return { reward, spent };
});

describe("@takten/api-client/rpc defineGameRpcClient & EditorVirtualRpcLayer", () => {
  test("schema-mock synthesizes deterministic seeded responses, supports live overrides, TestClock latency, and Schema.TaggedError injection", async () => {
    const records: Array<VirtualRpcCallRecord> = [];
    let dynamicOverrides: VirtualRpcOverrides<typeof GameRpcs> = {};

    const mockLayerA = EditorVirtualRpcLayer(GameRpc, {
      mode: "schema-mock",
      seed: 123,
      overrides: () => dynamicOverrides,
      onRecord: (rec) => records.push(rec),
    });

    const runOnce = Effect.runPromise(claimAndSpend.pipe(Effect.provide(mockLayerA)));
    const first = await runOnce;
    const second = await Effect.runPromise(
      claimAndSpend.pipe(
        Effect.provide(EditorVirtualRpcLayer(GameRpc, { mode: "schema-mock", seed: 123 })),
      ),
    );
    // Identical seed produces deterministic identical AST responses
    expect(first).toEqual(second);
    expect(typeof first.reward.rewardedCoins).toBe("number");
    expect(Number.isInteger(first.reward.rewardedCoins)).toBe(true);
    expect(typeof first.reward.questTitle).toBe("string");
    expect(typeof first.reward.claimed).toBe("boolean");
    expect(records.map((r) => r.tag)).toEqual(["ClaimReward", "SpendCoins"]);

    // Live override injection without rebuilding Layer + Schema.TaggedError passthrough
    dynamicOverrides = {
      ClaimReward: {
        _tag: "value",
        value: { rewardedCoins: 100, questTitle: "First Clear", claimed: true },
      },
      SpendCoins: {
        _tag: "error",
        error: new InsufficientCoinsError({ required: 30, available: 10 }),
      },
    };

    const recovered = await Effect.runPromise(
      claimAndSpend.pipe(
        Effect.catchTag("InsufficientCoinsError", (err) =>
          Effect.succeed({ caught: true, required: err.required, available: err.available }),
        ),
        Effect.provide(mockLayerA),
      ),
    );
    expect(recovered).toEqual({ caught: true, required: 30, available: 10 });

    // Streaming RPC works in schema-mock mode
    const streamItems = await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GameRpc;
        return yield* Stream.runCollect(rpc.EventsStream({ topic: "chat" }));
      }).pipe(Effect.provide(mockLayerA)),
    );
    expect(Array.from(streamItems).length).toBeGreaterThanOrEqual(1);

    // TestClock-driven simulated latency
    const delayedLayer = EditorVirtualRpcLayer(GameRpc, {
      mode: "schema-mock",
      defaultDelayMs: 50,
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GameRpc;
        const fiber = yield* Effect.forkChild(rpc.SpendCoins({ amount: 5 }));
        yield* TestClock.adjust("49 millis");
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        const val = yield* Fiber.join(fiber);
        expect(Number.isInteger(val.remaining)).toBe(true);
      }).pipe(Effect.provide(Layer.merge(delayedLayer, TestClock.layer()))),
    );
  });

  test("inproc-fullstack connects to real RpcServer.makeNoSerialization handlers and switches seamlessly with HTTP transport", async () => {
    let coins = 0;

    // 1. In-Proc Fullstack via RpcServer.makeNoSerialization bridge
    const fullstackLayer = EditorVirtualRpcLayer(GameRpc, {
      mode: "inproc-fullstack",
      connect: (writeFromServer) =>
        Effect.gen(function* () {
          const server = yield* RpcServer.makeNoSerialization(GameRpcs, {
            onFromServer: writeFromServer,
          }).pipe(
            Effect.provide(
              Layer.merge(
                GameRpcs.toLayer(
                  GameRpcs.of({
                    ClaimReward: ({ questId }) =>
                      Effect.gen(function* () {
                        const player = yield* QuestPlayer;
                        coins += 100;
                        return {
                          rewardedCoins: 100,
                          questTitle: `${player}:${questId}`,
                          claimed: true,
                        };
                      }),
                    SpendCoins: ({ amount }) =>
                      Effect.gen(function* () {
                        if (coins < amount) {
                          return yield* new InsufficientCoinsError({
                            required: amount,
                            available: coins,
                          });
                        }
                        coins -= amount;
                        return { remaining: coins };
                      }),
                    EventsStream: ({ topic }) =>
                      Stream.fromIterable([
                        { seq: 1, text: `${topic}:a` },
                        { seq: 2, text: `${topic}:b` },
                      ]),
                  }),
                ),
                Layer.succeed(QuestAuthMiddleware, (effect) =>
                  Effect.provideService(effect, QuestPlayer, "hero-1"),
                ),
              ),
            ),
          );
          return ({ message }) => server.write(0, message);
        }),
    });

    const fullstackResult = await Effect.runPromise(
      claimAndSpend.pipe(Effect.provide(fullstackLayer)),
    );
    expect(fullstackResult).toEqual({
      reward: { rewardedCoins: 100, questTitle: "hero-1:daily_1", claimed: true },
      spent: { remaining: 70 },
    });

    // InsufficientCoinsError Schema.TaggedError passes through intact
    const insufficientExit = await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GameRpc;
        return yield* rpc.SpendCoins({ amount: 500 });
      }).pipe(Effect.exit, Effect.provide(fullstackLayer)),
    );
    expect(
      Exit.isFailure(insufficientExit) &&
        insufficientExit.cause.reasons[0]?._tag === "Fail" &&
        insufficientExit.cause.reasons[0].error instanceof InsufficientCoinsError &&
        insufficientExit.cause.reasons[0].error.available === 70,
    ).toBe(true);

    // Streaming RPC works over inproc-fullstack
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GameRpc;
        return yield* Stream.runCollect(rpc.EventsStream({ topic: "loot" }));
      }).pipe(Effect.provide(fullstackLayer)),
    );
    expect(Array.from(events)).toEqual([
      { seq: 1, text: "loot:a" },
      { seq: 2, text: "loot:b" },
    ]);

    // 2. Same consumer `claimAndSpend` seamlessly switches to production HTTP layer
    const prodHttpLayer = GameRpc.layerHttp({ url: "https://api.example.com/rpc" }).pipe(
      Layer.provide(
        Layer.merge(
          headlessPlatform({
            httpSend: (req) =>
              Effect.sync(() => {
                const parsed = JSON.parse(req.data!);
                const value =
                  parsed.tag === "ClaimReward"
                    ? { rewardedCoins: 200, questTitle: "prod:daily_1", claimed: true }
                    : { remaining: 170 };
                return {
                  statusCode: 200,
                  data: JSON.stringify([
                    {
                      _tag: "Exit",
                      requestId: parsed.id,
                      exit: { _tag: "Success", value },
                    },
                  ]),
                  header: { "content-type": "application/json" },
                };
              }),
          }),
          RpcMiddleware.layerClient(QuestAuthMiddleware, ({ request, next }) => next(request)),
        ),
      ),
    );

    const prodResult = await Effect.runPromise(claimAndSpend.pipe(Effect.provide(prodHttpLayer)));
    expect(prodResult).toEqual({
      reward: { rewardedCoins: 200, questTitle: "prod:daily_1", claimed: true },
      spent: { remaining: 170 },
    });
  });

  test("inproc-fullstack handlers mode executes typed handlers with Schema.TaggedError passthrough", async () => {
    const handlersLayer = EditorVirtualRpcLayer(GameRpc, {
      mode: "inproc-fullstack",
      handlers: {
        ClaimReward: ({ questId }) =>
          Effect.succeed({ rewardedCoins: 50, questTitle: questId, claimed: true }),
        SpendCoins: ({ amount }) =>
          Effect.fail(new InsufficientCoinsError({ required: amount, available: 0 })),
        EventsStream: ({ topic }) => Stream.make({ seq: 1, text: topic }),
      },
    });

    const outcome = await Effect.runPromise(
      claimAndSpend.pipe(
        Effect.catchTag("InsufficientCoinsError", (err) =>
          Effect.succeed({ short: err.required - err.available }),
        ),
        Effect.provide(handlersLayer),
      ),
    );
    expect(outcome).toEqual({ short: 30 });
  });

  test("does not leak inFlight fibers on synchronous virtual RPCs and isolates PRNG per layer build (MF-5, Should-Fix)", async () => {
    const observedMockInFlight: Array<number> = [];
    const mockLayer = EditorVirtualRpcLayer(GameRpc, {
      mode: "schema-mock",
      seed: 123,
      onInFlightCount: (n) => observedMockInFlight.push(n),
    });

    // Reusing the same mockLayer across separate provides must yield identical PRNG sequence
    const first = await Effect.runPromise(claimAndSpend.pipe(Effect.provide(mockLayer)));
    const second = await Effect.runPromise(claimAndSpend.pipe(Effect.provide(mockLayer)));
    expect(first).toEqual(second);

    // 100 synchronous calls must never accumulate leaked inFlight fibers
    await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GameRpc;
        for (let i = 0; i < 100; i += 1) {
          yield* rpc.SpendCoins({ amount: i });
        }
      }).pipe(Effect.provide(mockLayer)),
    );
    expect(observedMockInFlight.length).toBeGreaterThan(0);
    expect(Math.max(...observedMockInFlight)).toBe(0);

    // Same for synchronous inproc-fullstack handlers
    const observedHandlerInFlight: Array<number> = [];
    const handlersLayer = EditorVirtualRpcLayer(GameRpc, {
      mode: "inproc-fullstack",
      onInFlightCount: (n) => observedHandlerInFlight.push(n),
      handlers: {
        ClaimReward: ({ questId }) =>
          Effect.succeed({ rewardedCoins: 1, questTitle: questId, claimed: true }),
        SpendCoins: ({ amount }) => Effect.succeed({ remaining: 100 - amount }),
        EventsStream: ({ topic }) => Stream.make({ seq: 1, text: topic }),
      },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const rpc = yield* GameRpc;
        for (let i = 0; i < 50; i += 1) {
          yield* rpc.SpendCoins({ amount: 1 });
        }
      }).pipe(Effect.provide(handlersLayer)),
    );
    expect(observedHandlerInFlight.length).toBeGreaterThan(0);
    expect(Math.max(...observedHandlerInFlight)).toBe(0);
  });

  test("synchronous throw in handlers, overrides(), override.handler, or invalid delayMs fails explicitly without deadlocking (MF-6)", async () => {
    const syncThrowRecords: Array<VirtualRpcCallRecord> = [];
    const throwingHandlersLayer = EditorVirtualRpcLayer(GameRpc, {
      mode: "inproc-fullstack",
      onRecord: (rec) => syncThrowRecords.push(rec),
      handlers: {
        ClaimReward: () => {
          throw new Error("sync unary handler boom");
        },
        SpendCoins: () => Effect.succeed({ remaining: 0 }),
        EventsStream: () => {
          throw new Error("sync stream handler boom");
        },
      },
    });

    const cases = [
      {
        name: "inproc-fullstack unary handler",
        layer: throwingHandlersLayer,
        expected: "sync unary handler boom",
        call: (rpc: Context.Service.Shape<typeof GameRpc>) => rpc.ClaimReward({ questId: "q1" }),
      },
      {
        name: "inproc-fullstack stream handler",
        layer: throwingHandlersLayer,
        expected: "sync stream handler boom",
        call: (rpc: Context.Service.Shape<typeof GameRpc>) =>
          Stream.runCollect(rpc.EventsStream({ topic: "t1" })),
      },
      {
        name: "schema-mock overrides() getter",
        layer: EditorVirtualRpcLayer(GameRpc, {
          mode: "schema-mock",
          overrides: () => {
            throw new Error("sync overrides getter boom");
          },
        }),
        expected: "sync overrides getter boom",
        call: (rpc: Context.Service.Shape<typeof GameRpc>) => rpc.SpendCoins({ amount: 1 }),
      },
      {
        name: "schema-mock override.handler",
        layer: EditorVirtualRpcLayer(GameRpc, {
          mode: "schema-mock",
          overrides: {
            SpendCoins: {
              _tag: "handler",
              handler: () => {
                throw new Error("sync override handler boom");
              },
            },
          },
        }),
        expected: "sync override handler boom",
        call: (rpc: Context.Service.Shape<typeof GameRpc>) => rpc.SpendCoins({ amount: 1 }),
      },
      {
        name: "schema-mock non-finite delayMs",
        layer: EditorVirtualRpcLayer(GameRpc, {
          mode: "schema-mock",
          defaultDelayMs: Number.POSITIVE_INFINITY,
        }),
        expected: "Invalid virtual RPC delayMs",
        call: (rpc: Context.Service.Shape<typeof GameRpc>) => rpc.SpendCoins({ amount: 1 }),
      },
    ];

    for (const c of cases) {
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const rpc = yield* GameRpc;
          return yield* c.call(rpc);
        }).pipe(Effect.timeout("500 millis"), Effect.exit, Effect.provide(c.layer)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const rendered = Cause.pretty(exit.cause);
        expect(rendered).not.toContain("TimeoutException");
        expect(rendered).toContain(c.expected);
      }
    }

    expect(syncThrowRecords).toHaveLength(2);
    expect(syncThrowRecords.every((r) => r.ok === false)).toBe(true);
  });
});
