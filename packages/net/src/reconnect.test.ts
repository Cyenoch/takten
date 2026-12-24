import { describe, expect, test } from "bun:test";
import { runTest } from "@takten/core/testing";
import type { PlatformSocket, SocketEvent } from "@takten/platform";
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Schedule, Scope } from "effect";
import { TestClock } from "effect/testing";

import {
  autoReconnect,
  CONNECTION_TOO_SLOW,
  hostGame,
  joinGame,
  MemoryNetwork,
  NetSessionError,
  RelayConnectionError,
  relayTransport,
  type ReconnectState,
  type Transport,
} from "./index";
import { buildGame } from "./testGame";

function fakeSocketFactory() {
  const created: {
    readonly url: string;
    closed: boolean;
    readonly emit: (event: SocketEvent) => void;
  }[] = [];

  const connectSocket = (url: string): Effect.Effect<PlatformSocket, never, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.sync((): PlatformSocket => {
        const listeners = new Set<(event: SocketEvent) => void>();
        const record = {
          url,
          closed: false,
          emit(event: SocketEvent) {
            for (const listener of listeners) listener(event);
          },
        };
        created.push(record);
        return {
          get state() {
            return record.closed ? "closed" : "open";
          },
          protocol: undefined,
          bufferedAmount: 0,
          send() {},
          close() {
            record.closed = true;
          },
          onEvent(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        };
      }),
      (socket) => Effect.sync(() => socket.close()),
    );

  return { connectSocket, created };
}

describe("scoped Effect net lifecycle", () => {
  test("relayTransport closes its socket on Scope exit and fails with RelayConnectionError on invalid scheme", async () => {
    await runTest(
      Effect.gen(function* () {
        const { connectSocket, created } = fakeSocketFactory();

        const bad = yield* Effect.result(
          relayTransport({ connectSocket }, { url: "http://example.com" }),
        );
        expect(bad._tag).toBe("Failure");
        if (bad._tag === "Failure") {
          expect(bad.failure).toBeInstanceOf(RelayConnectionError);
          expect(bad.failure._tag).toBe("RelayConnectionError");
          expect(bad.failure.url).toBe("http://example.com");
        }
        expect(created).toHaveLength(0);

        const scope = yield* Scope.make();
        const transport = yield* relayTransport(
          { connectSocket },
          { url: "wss://relay.test/play", join: "AB12CD" },
        ).pipe(Scope.provide(scope));
        const closedReasons: string[] = [];
        transport.onEvent((event) => {
          if (event.type === "close") closedReasons.push(event.reason);
        });
        expect(created).toHaveLength(1);
        expect(created[0]?.url).toBe("wss://relay.test/play?join=AB12CD");
        expect(created[0]?.closed).toBe(false);

        yield* Scope.close(scope, Exit.void);
        expect(created[0]?.closed).toBe(true);
        expect(closedReasons).toEqual(["closed"]);
      }),
    );
  });

  test("hostGame and joinGame close cleanly with their Scope and reject duplicate sessions with NetSessionError", async () => {
    await runTest(
      Effect.gen(function* () {
        const network = new MemoryNetwork();
        const clock = { now: () => network.now };
        const hostApp = buildGame().app;
        const clientApp = buildGame().app;

        const hostScope = yield* Scope.make();
        const host = yield* hostGame(hostApp, { transport: network.host(), clock }).pipe(
          Scope.provide(hostScope),
        );
        const dup = yield* Effect.result(
          hostGame(hostApp, { transport: new MemoryNetwork().host(), clock }).pipe(
            Scope.provide(hostScope),
          ),
        );
        expect(dup._tag).toBe("Failure");
        if (dup._tag === "Failure") {
          expect(dup.failure).toBeInstanceOf(NetSessionError);
          expect(dup.failure.operation).toBe("host");
        }

        const clientScope = yield* Scope.make();
        const client = yield* joinGame(clientApp, { transport: network.join(), clock }).pipe(
          Scope.provide(clientScope),
        );
        expect(client.status).toBe("joining");

        let hostClosed = false;
        host.onEvent((event) => {
          if (event.type === "close") hostClosed = true;
        });

        yield* Scope.close(clientScope, Exit.void);
        expect(client.status).toBe("closed");

        yield* Scope.close(hostScope, Exit.void);
        expect(hostClosed).toBe(true);

        // Once the previous Scope closed, the same App can open a new session.
        const secondHost = yield* hostGame(hostApp, {
          transport: new MemoryNetwork().host(),
          clock,
        });
        expect(secondHost.seat).toBe(0);
      }),
    );
  });
});

describe("autoReconnect with Schedule and TestClock", () => {
  test("drives deterministic exponential backoff under TestClock, closes previous attempt scopes, and exhausts cleanly", async () => {
    await runTest(
      Effect.gen(function* () {
        const network = new MemoryNetwork();
        const clock = { now: () => network.now };
        const hostApp = buildGame().app;
        const clientApp = buildGame().app;
        yield* hostGame(hostApp, { transport: network.host(), clock });
        const initialTransport = network.join();
        const client = yield* joinGame(clientApp, { transport: initialTransport, clock });

        const attemptTimes: number[] = [];
        const closedScopes: number[] = [];
        const states: ReconnectState[] = [];
        const start = yield* Clock.currentTimeMillis;

        let attemptCounter = 0;
        const connect = Effect.gen(function* () {
          const id = ++attemptCounter;
          const now = yield* Clock.currentTimeMillis;
          attemptTimes.push(now - start);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closedScopes.push(id);
            }),
          );
          if (id === 1) {
            return yield* new RelayConnectionError({
              url: "wss://relay.test",
              detail: "temporary dial failure",
            });
          }
          const t = network.join();
          // Immediately fail the transport (and deliver its close event) so the schedule advances to attempt 3, then exhausts.
          queueMicrotask(() => {
            t.close(`dropped-${id}`);
            network.advance(1);
          });
          return t;
        });

        const fiber = yield* autoReconnect(client, {
          connect,
          schedule: Schedule.max([Schedule.exponential("100 millis"), Schedule.recurs(3)]),
          onState: (state) => states.push(state),
        }).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        initialTransport.close("offline");
        network.advance(1);
        yield* Effect.yieldNow;
        expect(attemptTimes).toEqual([]);
        expect(states).toEqual([{ phase: "reconnecting", attempt: 1, reason: "offline" }]);

        // 1st delay: 100ms -> attempt 1 (fails dial, finalizes scope 1 immediately).
        yield* TestClock.adjust("100 millis");
        expect(attemptTimes).toEqual([100]);
        expect(closedScopes).toEqual([1]);

        // 2nd delay: +200ms (t=300ms) -> attempt 2 (connects then drops).
        yield* TestClock.adjust("200 millis");
        yield* Effect.yieldNow;
        expect(attemptTimes).toEqual([100, 300]);

        // 3rd delay: +400ms (t=700ms) -> attempt 3 (closes scope 2, connects then drops, then exhausts without a 4th reconnecting state).
        yield* TestClock.adjust("400 millis");
        yield* Fiber.join(fiber);

        expect(attemptTimes).toEqual([100, 300, 700]);
        // Exhaustion immediately closes the last attempt's child scope without waiting for the parent Scope.
        expect(closedScopes).toEqual([1, 2, 3]);
        expect(states).toEqual([
          { phase: "reconnecting", attempt: 1, reason: "offline" },
          {
            phase: "reconnecting",
            attempt: 2,
            reason: '[net] relay "wss://relay.test": temporary dial failure',
          },
          { phase: "reconnecting", attempt: 3, reason: "dropped-2" },
          { phase: "exhausted", attempts: 3, reason: "dropped-3" },
        ]);
      }),
    );
  });

  test("reconnects back to playing, resets retry count for a later disconnect, and cancels immediately on Scope close during backoff", async () => {
    await runTest(
      Effect.gen(function* () {
        const network = new MemoryNetwork();
        const clock = { now: () => network.now };
        const hostApp = buildGame().app;
        const clientApp = buildGame().app;
        yield* hostGame(hostApp, { transport: network.host(), clock });
        let activeTransport: Transport = network.join();
        const client = yield* joinGame(clientApp, { transport: activeTransport, clock });

        const stepBoth = (frames: number) => {
          for (let i = 0; i < frames; i++) {
            network.advance(1000 / 120);
            hostApp.frame(1 / 60);
            network.advance(1000 / 120);
            clientApp.frame(1 / 60);
          }
        };
        stepBoth(40);
        expect(client.status).toBe("playing");

        const states: ReconnectState[] = [];
        let attempts = 0;
        const reconnectScope = yield* Scope.make();
        const fiber = yield* autoReconnect(client, {
          connect: Effect.sync(() => {
            attempts++;
            activeTransport = network.join();
            return activeTransport;
          }),
          schedule: Schedule.max([Schedule.spaced("1500 millis"), Schedule.recurs(2)]),
          onState: (state) => states.push(state),
        }).pipe(Scope.provide(reconnectScope), Effect.forkChild);

        yield* Effect.yieldNow;
        // First disconnect -> recovers at 1500ms.
        activeTransport.close("blip");
        network.advance(1);
        yield* Effect.yieldNow;
        expect(client.status).toBe("lost");
        expect(attempts).toBe(0);

        yield* TestClock.adjust("1500 millis");
        expect(attempts).toBe(1);
        stepBoth(40);
        expect(client.status).toBe("playing");
        yield* Effect.yieldNow;
        expect(states).toEqual([
          { phase: "reconnecting", attempt: 1, reason: "blip" },
          { phase: "reconnected", attempt: 1 },
        ]);

        // Second disconnect -> starts fresh at attempt 1, then Scope closes mid-backoff (at 500ms < 1500ms).
        activeTransport.close("blip-2");
        network.advance(1);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("500 millis");
        expect(attempts).toBe(1);

        yield* Scope.close(reconnectScope, Exit.void);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        yield* TestClock.adjust("5000 millis");
        // No further reconnection attempts occurred after Scope closed.
        expect(attempts).toBe(1);
      }),
    );
  });

  test("stops immediately without sleeping on non-retryable CONNECTION_TOO_SLOW", async () => {
    await runTest(
      Effect.gen(function* () {
        const network = new MemoryNetwork();
        const clock = { now: () => network.now };
        network.host();
        const clientApp = buildGame().app;
        const transport = network.join();
        const client = yield* joinGame(clientApp, { transport, clock });

        const states: ReconnectState[] = [];
        let connects = 0;
        const fiber = yield* autoReconnect(client, {
          connect: Effect.sync(() => {
            connects++;
            return network.join();
          }),
          onState: (state) => states.push(state),
        }).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        transport.close(CONNECTION_TOO_SLOW);
        network.advance(1);
        yield* Fiber.join(fiber);

        expect(connects).toBe(0);
        expect(states).toEqual([{ phase: "exhausted", attempts: 0, reason: CONNECTION_TOO_SLOW }]);
      }),
    );
  });

  test("exits immediately and finalizes the attempt scope when session closes while connect is suspended", async () => {
    await runTest(
      Effect.gen(function* () {
        const network = new MemoryNetwork();
        const clock = { now: () => network.now };
        yield* hostGame(buildGame().app, { transport: network.host(), clock });
        const initialTransport = network.join();
        const client = yield* joinGame(buildGame().app, { transport: initialTransport, clock });

        const dialStarted = yield* Deferred.make<void>();
        let dialInterrupted = false;
        let attemptScopeClosed = false;

        const parentScope = yield* Scope.make();
        const fiber = yield* autoReconnect(client, {
          connect: Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                attemptScopeClosed = true;
              }),
            );
            yield* Deferred.succeed(dialStarted, undefined);
            return yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  dialInterrupted = true;
                }),
              ),
            );
          }),
          schedule: Schedule.max([Schedule.spaced("100 millis"), Schedule.recurs(3)]),
        }).pipe(Scope.provide(parentScope), Effect.forkChild);

        yield* Effect.yieldNow;
        initialTransport.close("offline");
        network.advance(1);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("100 millis");
        yield* Deferred.await(dialStarted);

        client.close("user left");
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(dialInterrupted).toBe(true);
        expect(attemptScopeClosed).toBe(true);

        yield* Scope.close(parentScope, Exit.void);
      }),
    );
  });

  test("exits immediately and finalizes the attempt scope when parent Scope closes while connect is suspended", async () => {
    await runTest(
      Effect.gen(function* () {
        const network = new MemoryNetwork();
        const clock = { now: () => network.now };
        yield* hostGame(buildGame().app, { transport: network.host(), clock });
        const initialTransport = network.join();
        const client = yield* joinGame(buildGame().app, { transport: initialTransport, clock });

        const dialStarted = yield* Deferred.make<void>();
        let dialInterrupted = false;
        let attemptScopeClosed = false;

        const parentScope = yield* Scope.make();
        const fiber = yield* autoReconnect(client, {
          connect: Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                attemptScopeClosed = true;
              }),
            );
            yield* Deferred.succeed(dialStarted, undefined);
            return yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  dialInterrupted = true;
                }),
              ),
            );
          }),
          schedule: Schedule.max([Schedule.spaced("100 millis"), Schedule.recurs(3)]),
        }).pipe(Scope.provide(parentScope), Effect.forkChild);

        yield* Effect.yieldNow;
        initialTransport.close("offline");
        network.advance(1);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("100 millis");
        yield* Deferred.await(dialStarted);

        yield* Scope.close(parentScope, Exit.void);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(dialInterrupted).toBe(true);
        expect(attemptScopeClosed).toBe(true);
      }),
    );
  });
});
