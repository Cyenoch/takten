import { expect, test } from "bun:test";
import { Clock, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Platform } from "@takten/platform";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { Unavailable, JoinResponse, makeRoomDirectory, roomRecovery, selectRegion } from "./rooms";
import { MAX_UINT64 } from "./split";

const region = {
  region: "north",
  apiOrigin: "https://api.example.org",
  allowedRoomOrigins: ["wss://game.example.org:8443"],
} as const;
const manifest = { regions: [region], apiPrefix: "/v2", wsPrefix: "/play" };
const request = { kind: "match", build: "test", requestId: "demo" } as const;
const wire = {
  region: "north",
  roomId: "north:r",
  roomIncarnation: "inc",
  ownerServerId: "a",
  ticket: "test",
  matchId: "m",
  acceptedProtocol: "takten.v1",
  expiresAtMs: Number.MAX_SAFE_INTEGER,
  ownerGen: MAX_UINT64.toString(),
  fenceEpoch: MAX_UINT64.toString(),
  wsUrl: "wss://game.example.org:8443/play/north%3Ar/ws",
} as const;
const login = {
  accessToken: "a",
  refreshToken: "r",
  accessExpiresAtMs: 5000,
  refreshExpiresAtMs: 8000,
};
const json = (value: unknown, statusCode = 200, headers = {}) =>
  Effect.succeed({
    data: JSON.stringify(value),
    statusCode,
    header: { "content-type": "application/json", ...headers },
  });

test("a real HTTP ticket reaches a protocol-checked socket without losing uint64 precision", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v2/matches/m/result")
        return Response.json({ state: "complete", result: "won" });
      if (
        url.pathname === "/v2/matches/m/result/page" &&
        req.headers.get("authorization") === "Bearer a"
      )
        return Response.json({ state: "complete", result: { page: url.searchParams.get("page") } });
      return Response.json(req.url.endsWith("/session") ? login : wire);
    },
  });
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const headless = yield* Headless;
        const directory = yield* makeRoomDirectory(
          { ...manifest, regions: [{ ...region, apiOrigin: server.url.origin }] },
          "north",
        );
        yield* directory.login({ provider: "guest" });
        const join = yield* Effect.forkChild(directory.open(request));
        yield* Effect.promise(async () => {
          await expect.poll(() => headless.sockets.length, { interval: 5 }).toBe(1);
        });
        const peer = headless.sockets[0]!;
        expect(peer.protocols).toEqual(["ticket.test", "takten.v1"]);
        peer.accept("takten.v1");
        const opened = yield* Fiber.join(join);
        expect(opened.ticket.fenceEpoch).toBe(MAX_UINT64);
        expect(opened.ticket.ownerGen).toBe(MAX_UINT64);
        expect(Schema.encodeSync(JoinResponse)(opened.ticket)).toEqual(wire);
        expect(yield* directory.result(opened.ticket.matchId)).toEqual({
          state: "complete",
          result: "won",
        });
        expect(yield* directory.result(opened.ticket.matchId, "life/1 + 2")).toEqual({
          state: "complete",
          result: { page: "life/1 + 2" },
        });
      }).pipe(Effect.scoped, Effect.provide(headlessPlatform())),
    );
  } finally {
    await server.stop(true);
  }
});

test("a fast device clock still presents a server-issued ticket for upgrade", () => {
  const ticket = { ...wire, expiresAtMs: 30_000 };
  const host = headlessPlatform({
    httpSend: (req) => json(req.url.endsWith("/session") ? login : ticket),
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(ticket.expiresAtMs + 31_000);
      const directory = yield* makeRoomDirectory(manifest, "north");
      yield* directory.login({ provider: "guest" });
      const join = yield* Effect.forkChild(directory.open(request), { startImmediately: true });
      const [peer] = (yield* Headless).sockets;
      expect(peer?.protocols).toEqual(["ticket.test", "takten.v1"]);
      peer!.accept("takten.v1");
      expect((yield* Fiber.join(join)).ticket.expiresAtMs).toBe(ticket.expiresAtMs);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(host, TestClock.layer()))),
  );
});

test("exact origins and decimal fields reject aliases without a global URL implementation", async () => {
  let response: unknown;
  const host = headlessPlatform({
    httpSend: (req) => json(req.url.endsWith("/session") ? login : response),
  });
  const saved = globalThis.URL;
  try {
    Reflect.deleteProperty(globalThis, "URL");
    await Effect.runPromise(
      Effect.gen(function* () {
        const directory = yield* makeRoomDirectory(manifest, "north");
        expect((yield* Effect.flip(selectRegion(manifest, "west")))._tag).toBe("Denied");
        yield* directory.login({ provider: "guest" });
        for (const field of ["ownerGen", "fenceEpoch"])
          for (const bad of [
            0,
            1,
            "0",
            " 1",
            "-1",
            "+1",
            "01",
            "1.5",
            "1e4",
            "18446744073709551616",
          ]) {
            response = { ...wire, [field]: bad };
            expect(yield* Effect.flip(directory.open(request))).toMatchObject({
              stage: "http",
              field,
            });
          }
        for (const wsUrl of [
          wire.wsUrl + "?x",
          wire.wsUrl + "#",
          wire.wsUrl.replace("%3A", ":"),
          wire.wsUrl.replace(":8443", ""),
          wire.wsUrl.replace("game.", "game.example.org@other."),
        ]) {
          response = { ...wire, wsUrl };
          expect((yield* Effect.flip(directory.open(request)))._tag).toBe("Denied");
        }
        response = { ...wire, roomId: "north:\ud800" };
        expect((yield* Effect.flip(directory.open(request)))._tag).toBe("Denied");
        const active = Schema.decodeUnknownSync(JoinResponse)(wire);
        response = { ...wire, ownerGen: "2" };
        expect(yield* Effect.flip(directory.open(request, active))).toMatchObject({
          reason: "version",
        });
        const headless = yield* Headless;
        expect(headless.sockets.length).toBe(0);
        response = wire;
        for (const name of ["wechat", "douyin"]) {
          const mini = yield* makeRoomDirectory(manifest, "north").pipe(
            Effect.provideService(Platform, { ...headless, name }),
          );
          yield* mini.login({ provider: "guest" });
          const opened = yield* Effect.forkChild(mini.open(request), { startImmediately: true });
          const peer = headless.sockets.at(-1)!;
          expect(peer.url).toBe(wire.wsUrl);
          peer.accept("takten.v1");
          yield* Fiber.join(opened);
        }
      }).pipe(Effect.scoped, Effect.provide(host)),
    );
  } finally {
    globalThis.URL = saved;
  }
});

test("concurrent recovery shares one refresh, honors Retry-After, and never retries permanent failures", () => {
  let refreshes = 0,
    attempts = 0;
  const host = headlessPlatform({
    httpSend: (req) => {
      if (req.url.endsWith("/session")) return json(login);
      if (req.url.endsWith("/refresh")) {
        refreshes++;
        return json({ ...login, accessToken: "b" });
      }
      attempts++;
      if (attempts === 1) return json({}, 401);
      if (attempts === 2) return json({}, 429, { "retry-after": "1" });
      if (attempts === 3) return json({ _tag: "Unavailable", retryAfterMs: 2000 }, 503);
      return json({}, 409);
    },
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const directory = yield* makeRoomDirectory(manifest, "north");
      yield* directory.login({ provider: "guest" });
      const run = yield* roomRecovery(
        () => directory.open(request),
        (yield* Clock.currentTimeMillis) + 5000,
      );
      const both = yield* Effect.forkChild(
        Effect.all([Effect.flip(run), Effect.flip(run)], { concurrency: "unbounded" }),
      );
      yield* TestClock.adjust(999);
      expect(refreshes).toBe(1);
      expect(attempts).toBe(2);
      yield* TestClock.adjust(2000);
      expect(attempts).toBe(3);
      yield* TestClock.adjust(1);
      expect((yield* Fiber.join(both)).map((e) => e._tag)).toEqual(["Denied", "Denied"]);
      expect(attempts).toBe(4);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(host, TestClock.layer()))),
  );
});

test("expired and interrupted operations close their pending upgrade and discard late events", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const directory = yield* makeRoomDirectory(manifest, "north");
      const host = yield* Headless;
      yield* directory.login({ provider: "guest" });
      for (const cancel of [false, true]) {
        const attempt = yield* roomRecovery(
          () => directory.open(request),
          (yield* Clock.currentTimeMillis) + 500,
        );
        const fiber = yield* Effect.forkChild(Effect.flip(attempt));
        yield* TestClock.adjust(1);
        const pending = host.sockets.at(-1)!;
        if (cancel) yield* Fiber.interrupt(fiber);
        else {
          yield* TestClock.adjust(500);
          expect(yield* Fiber.join(fiber)).toMatchObject({ reason: "expired" });
        }
        expect(pending.closedBy).toBeDefined();
        pending.accept("takten.v1");
        expect(pending.received).toHaveLength(0);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          TestClock.layer(),
          headlessPlatform({
            httpSend: (req) => json(req.url.endsWith("/session") ? login : wire),
          }),
        ),
      ),
    ),
  ));

test("leaving the region cancels an external waiter's in-flight request before it can open a socket", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const caller = yield* Scope.make();
      const headless = yield* Headless;
      const started = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const directory = yield* makeRoomDirectory(manifest, "north").pipe(
        Effect.provideService(Platform, {
          ...headless,
          httpSend: (req) =>
            req.url.endsWith("/session")
              ? json(login)
              : Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(reply)),
                  Effect.andThen(json(wire)),
                ),
        }),
      );
      yield* directory.login({ provider: "guest" });
      const recovery = yield* roomRecovery(() => directory.open(request), 5000).pipe(
        Scope.provide(caller),
      );
      const waiter = yield* Effect.forkChild(recovery);
      yield* Deferred.await(started);
      yield* Scope.close(caller, Exit.void);
      yield* Deferred.succeed(reply, undefined);
      expect(Exit.isFailure(yield* Fiber.await(waiter))).toBe(true);
      expect(headless.sockets.length).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(headlessPlatform(), TestClock.layer()))),
  ));

for (const status of [403, 409, 410])
  test("HTTP " + status + " stops regional admission without another attempt", () => {
    let attempts = 0;
    return Effect.runPromise(
      Effect.gen(function* () {
        const directory = yield* makeRoomDirectory(manifest, "north");
        yield* directory.login({ provider: "guest" });
        const tryJoin = yield* roomRecovery(() => directory.open(request), 5000);
        const failure = yield* Effect.flip(tryJoin);
        expect(failure._tag).toBe(status === 410 ? "Closed" : "Denied");
        expect(attempts).toBe(1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(
            TestClock.layer(),
            headlessPlatform({
              httpSend: (req) => {
                if (req.url.endsWith("/session")) return json(login);
                attempts++;
                return json({}, status);
              },
            }),
          ),
        ),
      ),
    );
  });

test("retry starts immediately, doubles to two seconds and jitters only the capped retries", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const starts: number[] = [];
      const run = yield* roomRecovery(
        () =>
          Effect.gen(function* () {
            starts.push(yield* Clock.currentTimeMillis);
            return yield* new Unavailable({ retryAfterMs: 0 });
          }),
        6500,
      );
      const worker = yield* Effect.forkChild(Effect.flip(run));
      yield* TestClock.adjust(6500);
      expect((yield* Fiber.join(worker))._tag).toBe("Denied");
      expect(starts.slice(0, 5)).toEqual([0, 250, 750, 1750, 3750]);
      expect(starts[5]).toBeGreaterThanOrEqual(5350);
      expect(starts[5]).toBeLessThanOrEqual(6150);
      expect(starts).toHaveLength(6);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(headlessPlatform(), TestClock.layer()))),
  ));
