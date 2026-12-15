import { Deferred, Duration, Effect, Fiber, FiberHandle, FiberSet, type Scope } from "effect";

import type { PaymentError } from "./contracts";

/** What your server knows about an order. */
export type OrderAnswer<TGoods> =
  | { readonly status: "paid"; readonly goods: TGoods }
  /** Not known yet: the host's notice has not arrived, or the player has not paid but still could. */
  | { readonly status: "pending" }
  /** Final, e.g. closed or expired: the game forgets the order and never asks again. */
  | { readonly status: "notPaid" };

/** Persisted settlement status of an order, or `undefined` when not yet settled. */
export type OrderSettledStatus = "granted" | "notPaid";

/** Result of atomically recording an order before paying. */
export type OrderAddResult =
  /** Newly persisted as open: proceed to `pay(order)`. */
  | "added"
  /** Already open (e.g. retried or resumed after a crash): skip `pay(order)` and ask the server. */
  | "open"
  /** Already settled in storage (survives restarts): return immediately without paying or asking. */
  | OrderSettledStatus;

/** Explicit server settlement outcome passed to `OrderStore.settle` (unambiguous even when `TGoods` is `undefined`). */
export type OrderSettlement<TGoods> =
  { readonly paid: true; readonly goods: TGoods } | { readonly paid: false };

/**
 * Where the game keeps open and settled orders together with the goods it grants.
 *
 * Every mutation (`add` and `settle`) must execute as a single atomic persisted transaction (e.g. `@takten/save`'s
 * `openKv.update`) so failed writes never mutate visible state and concurrent instances cannot settle the same order
 * twice.
 */
export interface OrderStore<TGoods, EStore = never> {
  open(): readonly string[];
  /** Returns `"granted"` or `"notPaid"` if `orderId` was already settled (persisted across restarts), else `undefined`. */
  settled(orderId: string): OrderSettledStatus | undefined;
  /**
   * Atomically persists `orderId` as open when it is neither open nor already settled.
   * Completes only once the change would survive the game being killed.
   */
  add(orderId: string): Effect.Effect<OrderAddResult, EStore>;
  /**
   * Atomically verifies `orderId` is still open and unsettled, removes it from open orders, marks it settled
   * (`"granted"` when `settlement.paid` is `true`, else `"notPaid"`), and grants `settlement.goods` when paid in one
   * persisted change.
   *
   * Returns `true` if this call actually settled the order, or `false` if it was already settled / no longer open
   * (idempotent no-op — must not grant again). On persistence failure, neither visible state nor goods may change.
   */
  settle(orderId: string, settlement: OrderSettlement<TGoods>): Effect.Effect<boolean, EStore>;
}

export interface PurchasesOptions<
  TOrder extends { readonly orderId: string },
  TGoods,
  EPay = PaymentError,
  EAsk = unknown,
  EStore = never,
> {
  /** `payment.pay`, or `WechatServices.payForItem` with what the order holds. */
  readonly pay: (order: TOrder) => Effect.Effect<void, EPay>;
  /** Asks your server. It answers the same for the same order each time; a failure means "ask again later". */
  readonly ask: (orderId: string) => Effect.Effect<OrderAnswer<TGoods>, EAsk>;
  readonly orders: OrderStore<TGoods, EStore>;
  /** The server could not be asked, or goods could not be stored in the background. Asking goes on. */
  readonly onError: (error: unknown) => void;
}

export type PurchaseResult<EPay = PaymentError> =
  | { readonly status: "granted" }
  /**
   * Show "confirming", not "failed": the player may have paid. `settle` is called when the server knows. `payment` is
   * `"submitted"` or the typed `PaymentError` the host reported (e.g. `Cancelled`). Missing if the order was paid for earlier.
   */
  | { readonly status: "pending"; readonly payment?: "submitted" | EPay }
  | { readonly status: "notPaid"; readonly payment?: "submitted" | EPay };

export interface Purchases<TOrder, EPay = PaymentError, EStore = never> {
  /** Pays and asks the server, whatever the host says. An order that is already open is only asked about. */
  purchase(order: TOrder): Effect.Effect<PurchaseResult<EPay>, EStore>;
  /** Asks about every open order. Call it at the start of the game and when it is shown again. */
  check(): Effect.Effect<void>;
}

/** Seconds between questions about open orders; the last one repeats. */
const DELAYS = [2, 4, 8, 15, 30, 60] as const;

type Lifecycle = "open" | "closing" | "closed";

interface ActivePurchase<EPay, EStore> {
  readonly deferred: Deferred.Deferred<PurchaseResult<EPay>, EStore>;
  fiber: Fiber.Fiber<PurchaseResult<EPay>, EStore> | undefined;
  waiters: number;
}

/**
 * A purchase in which only the server decides. The order is stored before the player pays, so one that was paid while
 * the host reported a failure or the game was killed is found again and granted once.
 *
 * Scoped: closing the owning `Scope` rejects new `purchase`/`check` calls, interrupts in-flight pay/ask/polling work,
 * and waits for any already-entered atomic `settle` to finish while leaving open orders in `orders`.
 */
export function createPurchases<
  TOrder extends { readonly orderId: string },
  TGoods,
  EPay = PaymentError,
  EAsk = unknown,
  EStore = never,
>(
  options: PurchasesOptions<TOrder, TGoods, EPay, EAsk, EStore>,
): Effect.Effect<Purchases<TOrder, EPay, EStore>, never, Scope.Scope> {
  return Effect.gen(function* () {
    const { orders } = options;
    const purchases = new Map<string, ActivePurchase<EPay, EStore>>();
    const questions = new Map<string, Deferred.Deferred<OrderAnswer<TGoods>["status"], EStore>>();
    const settled = new Map<string, OrderSettledStatus>();
    let lifecycle: Lifecycle = "open";
    let attempt = 0;

    // LIFO close order: flip lifecycle to "closing" first, then interrupt/await polling and foreground work, then mark "closed".
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        lifecycle = "closed";
      }),
    );
    const work = yield* FiberSet.make<unknown, unknown>();
    const runPoll = yield* FiberHandle.makeRuntime<never, never, void>();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        lifecycle = "closing";
      }),
    );

    const settledStatusOf = (orderId: string): OrderSettledStatus | undefined => {
      const local = settled.get(orderId);
      if (local !== undefined) return local;
      const persisted = orders.settled(orderId);
      if (persisted !== undefined) settled.set(orderId, persisted);
      return persisted;
    };

    const askOne = (orderId: string): Effect.Effect<OrderAnswer<TGoods>["status"], EStore> =>
      Effect.gen(function* () {
        if (lifecycle !== "open") return "pending";
        const already = settledStatusOf(orderId);
        if (already !== undefined) return already === "granted" ? "paid" : "notPaid";
        const answer = yield* options.ask(orderId).pipe(
          Effect.catch((error) => {
            options.onError(error);
            return Effect.succeed<OrderAnswer<TGoods>>({ status: "pending" });
          }),
        );
        // After the Scope starts closing the store may belong to another player. The order stays in it for the next start.
        if (answer.status === "pending" || lifecycle !== "open") return "pending";
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (lifecycle !== "open") return "pending" as const;
            const nowSettled = settledStatusOf(orderId);
            if (nowSettled !== undefined) {
              return nowSettled === "granted" ? ("paid" as const) : ("notPaid" as const);
            }
            const outcome: OrderSettledStatus = answer.status === "paid" ? "granted" : "notPaid";
            const settlement: OrderSettlement<TGoods> =
              answer.status === "paid" ? { paid: true, goods: answer.goods } : { paid: false };
            const committed = yield* orders.settle(orderId, settlement);
            if (committed) {
              settled.set(orderId, outcome);
              return answer.status;
            }
            const persisted = orders.settled(orderId);
            if (persisted !== undefined) {
              settled.set(orderId, persisted);
              return persisted === "granted" ? ("paid" as const) : ("notPaid" as const);
            }
            // Neither committed nor recorded as settled (e.g. removed locally while asking): never report "granted".
            return "pending" as const;
          }),
        );
      });

    /** One question at a time per order: two answers would grant it twice. */
    const question = (orderId: string): Effect.Effect<OrderAnswer<TGoods>["status"], EStore> =>
      Effect.gen(function* () {
        if (lifecycle !== "open") return "pending";
        const existing = questions.get(orderId);
        if (existing) return yield* Deferred.await(existing);
        const deferred = yield* Deferred.make<OrderAnswer<TGoods>["status"], EStore>();
        questions.set(orderId, deferred);
        yield* FiberSet.run(
          work,
          askOne(orderId).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                questions.delete(orderId);
                yield* Deferred.done(deferred, exit);
              }),
            ),
          ),
        );
        return yield* Deferred.await(deferred);
      });

    const checkOnce: Effect.Effect<void> = Effect.gen(function* () {
      if (lifecycle !== "open") return;
      // An order whose payment is still on screen is asked about when that is over.
      const due = orders.open().filter((orderId) => !purchases.has(orderId));
      yield* Effect.forEach(
        due,
        (orderId) =>
          question(orderId).pipe(
            Effect.asVoid,
            Effect.catch((error) => Effect.sync(() => options.onError(error))),
          ),
        { concurrency: "unbounded" },
      );
    });

    const schedulePoll = (): void => {
      if (lifecycle !== "open" || orders.open().length === 0) return;
      const loop = Effect.gen(function* () {
        while (lifecycle === "open" && orders.open().length > 0) {
          const delay = DELAYS[Math.min(attempt++, DELAYS.length - 1)]!;
          yield* Effect.sleep(Duration.seconds(delay));
          if (lifecycle !== "open") return;
          yield* checkOnce;
        }
      });
      runPoll(loop, { onlyIfMissing: true });
    };

    const check: () => Effect.Effect<void> = Effect.fn("Purchases.check")(function* () {
      if (lifecycle !== "open") return;
      const fiber = yield* FiberSet.run(work, checkOnce);
      yield* Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));
      if (lifecycle === "open") schedulePoll();
    });

    const runOrder = (order: TOrder): Effect.Effect<PurchaseResult<EPay>, EStore> =>
      Effect.gen(function* () {
        if (lifecycle !== "open") return { status: "pending" };
        const { orderId } = order;
        const already = settledStatusOf(orderId);
        if (already !== undefined) return { status: already };
        let payment: "submitted" | EPay | undefined;
        if (!questions.has(orderId)) {
          const addOutcome = yield* orders.add(orderId);
          if (addOutcome === "granted" || addOutcome === "notPaid") {
            settled.set(orderId, addOutcome);
            return { status: addOutcome };
          }
          if (lifecycle !== "open") return { status: "pending" };
          if (addOutcome === "added") {
            payment = yield* options.pay(order).pipe(
              Effect.as<"submitted" | EPay>("submitted"),
              Effect.catch((error) => Effect.succeed<"submitted" | EPay>(error)),
            );
            if (lifecycle !== "open") return { status: "pending", payment };
          }
        }
        const status = yield* question(orderId);
        if (status === "paid") return { status: "granted" };
        return { status, ...(payment !== undefined && { payment }) };
      });

    const awaitPurchase = (
      entry: ActivePurchase<EPay, EStore>,
    ): Effect.Effect<PurchaseResult<EPay>, EStore> =>
      Deferred.await(entry.deferred).pipe(
        Effect.onInterrupt(() =>
          Effect.suspend(() => {
            entry.waiters--;
            if (entry.waiters === 0 && entry.fiber) {
              return Fiber.interrupt(entry.fiber);
            }
            return Effect.void;
          }),
        ),
      );

    const purchase = Effect.fn("Purchases.purchase")(function* (
      order: TOrder,
    ): Effect.fn.Return<PurchaseResult<EPay>, EStore> {
      if (lifecycle !== "open") return { status: "pending" };
      const existing = purchases.get(order.orderId);
      if (existing) {
        existing.waiters++;
        return yield* awaitPurchase(existing);
      }
      const already = settledStatusOf(order.orderId);
      if (already !== undefined) return { status: already };
      const deferred = yield* Deferred.make<PurchaseResult<EPay>, EStore>();
      const entry: ActivePurchase<EPay, EStore> = { deferred, fiber: undefined, waiters: 1 };
      purchases.set(order.orderId, entry);
      const fiber = yield* FiberSet.run(
        work,
        runOrder(order).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              purchases.delete(order.orderId);
              attempt = 0;
              yield* Deferred.done(deferred, exit);
              schedulePoll();
            }),
          ),
        ),
      );
      entry.fiber = fiber;
      return yield* awaitPurchase(entry);
    });

    return { purchase, check };
  });
}
