import { describe, expect, test } from "bun:test";
import { runTest } from "@takten/core/testing";
import { Cause, Deferred, Effect, Exit, Fiber, Scope, Semaphore } from "effect";
import { TestClock } from "effect/testing";

import {
  CancelledReason,
  createPurchases,
  HostFailureReason,
  PaymentError,
  type OrderAddResult,
  type OrderAnswer,
  type OrderSettledStatus,
  type OrderSettlement,
  type OrderStore,
  type Purchases,
} from "./index";

interface Goods {
  readonly gems: number;
}
type Answer = OrderAnswer<Goods>;

interface StoredWallet {
  readonly gems: number;
  readonly orders: readonly string[];
  readonly settled: Readonly<Record<string, OrderSettledStatus>>;
}

/** A player's device and the server. `start` runs the game anew on what was stored, as after it was killed. */
function setup() {
  const txLock = Semaphore.makeUnsafe(1);
  const world = {
    /** What the server says; an Error is a server that cannot be reached. */
    answer: { status: "pending" } as Answer | Error,
    askOverride: undefined as (() => Effect.Effect<Answer, Error>) | undefined,
    addOverride: undefined as
      | ((orderId: string, commit: () => OrderAddResult) => Effect.Effect<OrderAddResult, Error>)
      | undefined,
    settleOverride: undefined as
      | ((
          orderId: string,
          settlement: OrderSettlement<Goods>,
          commit: () => boolean,
        ) => Effect.Effect<boolean, Error>)
      | undefined,
    payment: (): Effect.Effect<void, PaymentError> => Effect.void,
    stored: JSON.stringify({
      gems: 0,
      orders: [],
      settled: {},
    } satisfies StoredWallet),
    asked: 0,
    paid: 0,
    settles: 0,
    errors: [] as unknown[],
  };
  const readAll = (): StoredWallet => JSON.parse(world.stored) as StoredWallet;
  const read = () => {
    const parsed = readAll();
    return { gems: parsed.gems, orders: [...parsed.orders] };
  };
  const sharedOrders: OrderStore<Goods, Error> = {
    open: () => readAll().orders,
    settled: (orderId) => readAll().settled[orderId],
    add: (orderId) =>
      txLock.withPermits(1)(
        Effect.suspend(() => {
          const commit = (): OrderAddResult => {
            const save = readAll();
            const done = save.settled[orderId];
            if (done) return done;
            if (save.orders.includes(orderId)) return "open";
            world.stored = JSON.stringify({
              ...save,
              orders: [...save.orders, orderId],
            } satisfies StoredWallet);
            return "added";
          };
          if (world.addOverride) return world.addOverride(orderId, commit);
          return Effect.sync(commit);
        }),
      ),
    settle: (orderId, settlement) =>
      txLock.withPermits(1)(
        Effect.suspend(() => {
          const commit = (): boolean => {
            const save = readAll();
            if (save.settled[orderId] || !save.orders.includes(orderId)) return false;
            world.settles++;
            world.stored = JSON.stringify({
              gems: save.gems + (settlement.paid ? settlement.goods.gems : 0),
              orders: save.orders.filter((id) => id !== orderId),
              settled: {
                ...save.settled,
                [orderId]: settlement.paid ? "granted" : "notPaid",
              },
            } satisfies StoredWallet);
            return true;
          };
          if (world.settleOverride) return world.settleOverride(orderId, settlement, commit);
          return Effect.sync(commit);
        }),
      ),
  };
  const start = (): Effect.Effect<
    Purchases<{ readonly orderId: string }, PaymentError, Error>,
    never,
    Scope.Scope
  > =>
    createPurchases({
      orders: sharedOrders,
      pay: () =>
        Effect.suspend(() => {
          world.paid++;
          return world.payment();
        }),
      ask: () =>
        Effect.suspend(() => {
          world.asked++;
          if (world.askOverride) return world.askOverride();
          if (world.answer instanceof Error) return Effect.fail(world.answer);
          return Effect.succeed(world.answer);
        }),
      onError: (error) => void world.errors.push(error),
    });
  return { world, read, readAll, orders: sharedOrders, start };
}

const ORDER = { orderId: "order-1" };
const PAID: Answer = { status: "paid", goods: { gems: 60 } };
const HOST_FAILED = new PaymentError({
  reason: new HostFailureReason({ hostMessage: "system error" }),
});
const CANCELLED = new PaymentError({ reason: new CancelledReason({}) });

describe("purchases", () => {
  test("paid while the host reports a failure: granted, once", async () => {
    await runTest(
      Effect.gen(function* () {
        const { world, read, start } = setup();
        world.payment = () => Effect.fail(HOST_FAILED);
        world.answer = PAID;
        const game = yield* start();
        expect(yield* game.purchase(ORDER)).toEqual({ status: "granted" });
        yield* game.check();
        expect(read()).toEqual({ gems: 60, orders: [] });
      }),
    );
  });

  test("killed while paying: the next start finds the order and grants it once", async () => {
    await runTest(
      Effect.gen(function* () {
        const { world, read, start } = setup();
        const paymentStarted = yield* Deferred.make<void>();
        world.payment = () =>
          Deferred.succeed(paymentStarted, undefined).pipe(Effect.andThen(Effect.never));

        const firstRunScope = yield* Scope.make();
        const firstRun = yield* start().pipe(Scope.provide(firstRunScope));
        const payingFiber = yield* firstRun.purchase(ORDER).pipe(Effect.forkIn(firstRunScope));
        yield* Deferred.await(paymentStarted);
        expect(world.asked).toBe(0);

        // Simulate killing the game while payment is still on screen.
        yield* Scope.close(firstRunScope, Exit.void);
        yield* Fiber.await(payingFiber);

        world.answer = PAID;
        const game = yield* start();
        yield* Effect.all([game.check(), game.check()], { concurrency: "unbounded" });
        expect(read()).toEqual({ gems: 60, orders: [] });

        const third = yield* start();
        yield* third.check();
        expect(read().gems).toBe(60);
        expect(world.paid).toBe(1);
      }),
    );
  });

  test("not paid: nothing is granted, and the order is forgotten once the server is sure", async () => {
    await runTest(
      Effect.gen(function* () {
        const { world, read, start } = setup();
        world.payment = () => Effect.fail(CANCELLED);
        const game = yield* start();
        expect(yield* game.purchase(ORDER)).toEqual({
          status: "pending",
          payment: CANCELLED,
        });
        expect(read()).toEqual({ gems: 0, orders: ["order-1"] });
        world.answer = { status: "notPaid" };
        yield* game.check();
        expect(read()).toEqual({ gems: 0, orders: [] });
      }),
    );
  });

  test("a tap on an open order asks again and never pays twice", async () => {
    await runTest(
      Effect.gen(function* () {
        const { world, start } = setup();
        const offline = new Error("offline");
        const askStarted = yield* Deferred.make<void>();
        const releaseAsk = yield* Deferred.make<void>();
        world.askOverride = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(askStarted, undefined);
            yield* Deferred.await(releaseAsk);
            return yield* Effect.fail(offline);
          });
        const game = yield* start();
        const firstFiber = yield* game.purchase(ORDER).pipe(Effect.forkScoped);
        yield* Deferred.await(askStarted);
        const secondFiber = yield* game.purchase(ORDER).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseAsk, undefined);

        const first = yield* Fiber.join(firstFiber);
        const second = yield* Fiber.join(secondFiber);
        expect(first).toEqual({ status: "pending", payment: "submitted" });
        expect(second).toBe(first);
        expect(world.asked).toBe(1);
        expect(world.errors).toEqual([offline]);

        world.askOverride = undefined;
        world.answer = PAID;
        expect(yield* game.purchase(ORDER)).toEqual({ status: "granted" });
        expect(world.paid).toBe(1);
      }),
    );
  });

  test("asking goes on by itself along the TestClock backoff schedule until settled or Scope closes", async () => {
    await runTest(
      Effect.gen(function* () {
        const { world, read, start } = setup();
        const game = yield* start();
        yield* game.purchase(ORDER);
        expect(world.asked).toBe(1);

        // Verify exact backoff steps: 2s, 4s, 8s, 15s, 30s, 60s, 60s via TestClock.
        const expectedDelays = [2, 4, 8, 15, 30, 60, 60];
        for (let i = 0; i < expectedDelays.length; i++) {
          const delay = expectedDelays[i]!;
          yield* TestClock.adjust(`${delay - 1} seconds`);
          expect(world.asked).toBe(1 + i);
          yield* TestClock.adjust("1 second");
          expect(world.asked).toBe(2 + i);
        }

        // Settling stops background polling cleanly.
        world.answer = PAID;
        yield* TestClock.adjust("60 seconds");
        expect(read()).toEqual({ gems: 60, orders: [] });
        const askedWhenSettled = world.asked;
        yield* TestClock.adjust("5 minutes");
        expect(world.asked).toBe(askedWhenSettled);

        // Closing the Scope stops polling and leaves open orders unsettled.
        world.answer = { status: "pending" };
        const endedScope = yield* Scope.make();
        const ended = yield* start().pipe(Scope.provide(endedScope));
        yield* ended.purchase({ orderId: "order-2" });
        const askedBeforeClose = world.asked;
        yield* Scope.close(endedScope, Exit.void);

        world.answer = PAID;
        yield* TestClock.adjust("5 minutes");
        expect(world.asked).toBe(askedBeforeClose);
        expect(read()).toEqual({ gems: 60, orders: ["order-2"] });
      }),
    );
  });

  test("closing Scope interrupts foreground purchase/check without caller forkIn and rejects new calls", async () => {
    await runTest(
      Effect.gen(function* () {
        const { world, read, start } = setup();
        const addStarted = yield* Deferred.make<void>();
        world.addOverride = () =>
          Deferred.succeed(addStarted, undefined).pipe(Effect.andThen(Effect.never));

        const runScope = yield* Scope.make();
        const game = yield* start().pipe(Scope.provide(runScope));
        // Intentionally forked in the outer test scope (not `forkIn(runScope)`).
        const pendingAdd = yield* game.purchase({ orderId: "order-add" }).pipe(Effect.forkScoped);
        yield* Deferred.await(addStarted);

        yield* Scope.close(runScope, Exit.void);
        const exit = yield* Fiber.await(pendingAdd);
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(world.paid).toBe(0);
        expect(world.asked).toBe(0);
        expect(read()).toEqual({ gems: 0, orders: [] });

        // Calls after Scope close never persist, charge, ask, or settle.
        world.addOverride = undefined;
        world.answer = PAID;
        expect(yield* game.purchase({ orderId: "after-close" })).toEqual({ status: "pending" });
        yield* game.check();
        expect(world.paid).toBe(0);
        expect(world.asked).toBe(0);
        expect(world.settles).toBe(0);
        expect(read()).toEqual({ gems: 0, orders: [] });
      }),
    );
  });

  test("closing Scope waits for an already-entered atomic settle and blocks new work while closing", async () => {
    await runTest(
      Effect.gen(function* () {
        const { world, read, start } = setup();
        const settleStarted = yield* Deferred.make<void>();
        const releaseSettle = yield* Deferred.make<void>();
        world.answer = PAID;
        world.settleOverride = (_orderId, _goods, commit) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(settleStarted, undefined);
            yield* Deferred.await(releaseSettle);
            return commit();
          });

        const runScope = yield* Scope.make();
        const game = yield* start().pipe(Scope.provide(runScope));
        // Forked in the outer scope to prove Scope ownership is enforced inside `createPurchases`.
        const buying = yield* game.purchase(ORDER).pipe(Effect.forkScoped);
        yield* Deferred.await(settleStarted);

        const closing = yield* Scope.close(runScope, Exit.void).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        // Scope close must wait until the atomic settle finishes.
        expect(closing.pollUnsafe()).toBeUndefined();

        // While closing, new purchase/check calls are rejected before touching store or payment.
        expect(yield* game.purchase({ orderId: "during-close" })).toEqual({ status: "pending" });
        yield* game.check();
        expect(world.paid).toBe(1);

        yield* Deferred.succeed(releaseSettle, undefined);
        yield* Fiber.join(closing);
        yield* Fiber.await(buying);
        expect(world.settles).toBe(1);
        expect(read()).toEqual({ gems: 60, orders: [] });
      }),
    );
  });

  test("re-purchasing an already-settled order is idempotent across retries, restarts, and concurrent instances", async () => {
    await runTest(
      Effect.gen(function* () {
        // 1. First settle persistence fails -> recovers -> retry never pays twice and grants once.
        const diskRetry = setup();
        diskRetry.world.answer = PAID;
        const diskFull = new Error("disk full");
        let failFirstSettle = true;
        diskRetry.world.settleOverride = (_orderId, _goods, commit) =>
          Effect.suspend(() => {
            if (failFirstSettle) {
              failFirstSettle = false;
              return Effect.fail(diskFull);
            }
            return Effect.sync(commit);
          });
        const retryGame = yield* diskRetry.start();
        const failedExit = yield* Effect.exit(retryGame.purchase(ORDER));
        expect(Exit.isFailure(failedExit)).toBe(true);
        expect(diskRetry.world.paid).toBe(1);
        expect(diskRetry.world.settles).toBe(0);
        expect(diskRetry.read()).toEqual({ gems: 0, orders: ["order-1"] });

        // After storage recovers, retrying `purchase(ORDER)` skips `pay` and grants once.
        expect(yield* retryGame.purchase(ORDER)).toEqual({ status: "granted" });
        expect(diskRetry.world.paid).toBe(1);
        expect(diskRetry.world.settles).toBe(1);
        expect(diskRetry.read()).toEqual({ gems: 60, orders: [] });

        // 2. Same instance + restart with persisted `OrderStore` never pays or grants a settled order again.
        expect(yield* retryGame.purchase(ORDER)).toEqual({ status: "granted" });
        const afterRestart = yield* diskRetry.start();
        expect(yield* afterRestart.purchase(ORDER)).toEqual({ status: "granted" });
        expect(diskRetry.world.paid).toBe(1);
        expect(diskRetry.world.settles).toBe(1);
        expect(diskRetry.read()).toEqual({ gems: 60, orders: [] });

        // Settled as notPaid is also idempotent across restarts.
        diskRetry.world.answer = { status: "notPaid" };
        const unpaid = { orderId: "order-unpaid" };
        expect(yield* afterRestart.purchase(unpaid)).toEqual({
          status: "notPaid",
          payment: "submitted",
        });
        const thirdRun = yield* diskRetry.start();
        expect(yield* thirdRun.purchase(unpaid)).toEqual({ status: "notPaid" });
        expect(diskRetry.world.paid).toBe(2);
        expect(diskRetry.read()).toEqual({ gems: 60, orders: [] });

        // 3. Two `createPurchases` instances sharing one `OrderStore` run `check()` concurrently -> at most one grant.
        const shared = setup();
        shared.world.stored = JSON.stringify({
          gems: 0,
          orders: ["order-shared"],
          settled: {},
        });
        const bothAsked = yield* Deferred.make<void>();
        const releaseAsks = yield* Deferred.make<void>();
        let inAsk = 0;
        shared.world.askOverride = () =>
          Effect.gen(function* () {
            inAsk++;
            if (inAsk === 2) yield* Deferred.succeed(bothAsked, undefined);
            yield* Deferred.await(releaseAsks);
            return PAID;
          });
        const instanceA = yield* shared.start();
        const instanceB = yield* shared.start();
        const checkA = yield* instanceA.check().pipe(Effect.forkScoped);
        const checkB = yield* instanceB.check().pipe(Effect.forkScoped);
        yield* Deferred.await(bothAsked);
        yield* Deferred.succeed(releaseAsks, undefined);
        yield* Fiber.join(checkA);
        yield* Fiber.join(checkB);
        expect(shared.world.settles).toBe(1);
        expect(shared.read()).toEqual({ gems: 60, orders: [] });
      }),
    );
  });

  test("uncommitted settle without a persisted settled record does not falsely report granted, and TGoods = undefined stays granted across restarts", async () => {
    await runTest(
      Effect.gen(function* () {
        // (i) Order is removed locally (unsettled) while `ask` is in flight -> `settle` returns false -> never reports "granted".
        const removed = setup();
        const askStarted = yield* Deferred.make<void>();
        const releaseAsk = yield* Deferred.make<void>();
        removed.world.askOverride = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(askStarted, undefined);
            yield* Deferred.await(releaseAsk);
            return PAID;
          });
        const game = yield* removed.start();
        const buying = yield* game.purchase(ORDER).pipe(Effect.forkScoped);
        yield* Deferred.await(askStarted);
        // Simulate local cancellation removing the open order without recording it as settled.
        removed.world.stored = JSON.stringify({
          gems: 0,
          orders: [],
          settled: {},
        } satisfies StoredWallet);
        yield* Deferred.succeed(releaseAsk, undefined);
        const outcome = yield* Fiber.join(buying);
        expect(outcome).toEqual({ status: "pending", payment: "submitted" });
        expect(removed.world.settles).toBe(0);
        expect(removed.read()).toEqual({ gems: 0, orders: [] });

        // (ii) Server-side goods (`TGoods = undefined`): paid is persisted as "granted" on first run and after restart.
        let wallet: {
          orders: string[];
          settled: Record<string, OrderSettledStatus>;
        } = { orders: [], settled: {} };
        let pays = 0;
        let settles = 0;
        const serverOwnedOrders: OrderStore<undefined, never> = {
          open: () => wallet.orders,
          settled: (id) => wallet.settled[id],
          add: (id) =>
            Effect.sync(() => {
              const done = wallet.settled[id];
              if (done) return done;
              if (wallet.orders.includes(id)) return "open";
              wallet = { ...wallet, orders: [...wallet.orders, id] };
              return "added";
            }),
          settle: (id, settlement) =>
            Effect.sync(() => {
              if (wallet.settled[id] || !wallet.orders.includes(id)) return false;
              settles++;
              wallet = {
                orders: wallet.orders.filter((order) => order !== id),
                settled: {
                  ...wallet.settled,
                  [id]: settlement.paid ? "granted" : "notPaid",
                },
              };
              return true;
            }),
        };
        const makeRun = () =>
          createPurchases<{ readonly orderId: string }, undefined>({
            orders: serverOwnedOrders,
            pay: () =>
              Effect.sync(() => {
                pays++;
              }),
            ask: () => Effect.succeed({ status: "paid", goods: undefined }),
            onError: () => {},
          });
        const run1 = yield* makeRun();
        expect(yield* run1.purchase(ORDER)).toEqual({ status: "granted" });
        expect(wallet.settled[ORDER.orderId]).toBe("granted");
        const run2 = yield* makeRun();
        expect(yield* run2.purchase(ORDER)).toEqual({ status: "granted" });
        expect(pays).toBe(1);
        expect(settles).toBe(1);
      }),
    );
  });
});
