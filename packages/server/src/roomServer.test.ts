import { expect, test } from "bun:test";
import { Closed, RoomApi, type RegionalTicket } from "@takten/api-client/rooms";
import { createApiClient } from "@takten/api-client";
import { createFetchHttpSend } from "@takten/platform/http";
import { buildApp, createApp } from "@takten/core";
import { joinWorld, replicationPlugin } from "@takten/net";
import { ConfigProvider, Context, Deferred, Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { authSessionsMigration, createAccessTokenAuthority, makeDbSessionAuthority } from "./auth";
import { DbPoolHealth, runMigrations } from "./db";
import { bunSqlClientLayer } from "./db/bun";
import {
  createBundledServer,
  createRoomManager,
  MatchDirectory,
  type RoomManagerApi,
  type RoomServerConfig,
  matchDirectoryLayer,
  regionalConfig,
  RoomServerError,
  runRoomServer,
  roomApiLayer,
} from "./index";
import { createInMemoryRoomTransport, testSocketTransport } from "./testing";

const region = {
  region: "east",
  apiOrigin: "https://api.example.org",
  allowedRoomOrigins: ["wss://room.example.org"],
} as const;
const manifest = { regions: [region], apiPrefix: "/v2", wsPrefix: "/play" };
const clientOrigin = "https://game.example.org";
const build = (context?: { seed: number }) =>
  createApp({ stepRate: 20, seed: context?.seed ?? 1, deterministic: false, rollback: false }).use(
    replicationPlugin({ version: "directory", components: [] }),
  );
const directoryOptions = {
  ...manifest,
  region: region.region,
  build: "v2",
  minimumPlayers: 2,
  roomOrigin: () => region.allowedRoomOrigins[0],
  healthy: () => true,
};
const managerOptions = {
  mode: "replication",
  stepRate: 20,
  maxPlayers: 2,
  maxRooms: 1,
  buildApp: build,
} as const;
const player = {
  playerId: "p",
  sessionId: "s",
  provider: "guest",
  issuedAtMs: 0,
  expiresAtMs: 300000,
  sessionEpoch: 1n,
} as const;

test("configuration diagnoses only setting names, even for malformed credentials", async () => {
  const env = {
    REGION: "east",
    API_ORIGIN: region.apiOrigin,
    ROOM_ORIGIN: region.allowedRoomOrigins[0],
    CLIENT_ORIGIN: clientOrigin,
    TICKET_SECRET: crypto.randomUUID(),
    ACCESS_TOKEN_SECRET: crypto.randomUUID(),
    ACCESS_KEY_ID: "key",
    ALLOW_GUEST: "true",
  };
  const load = (overrides: Record<string, string>) =>
    regionalConfig(manifest).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ ...env, ...overrides }, { preserveEmptyStrings: true }),
        ),
      ),
    );
  expect((await Effect.runPromise(load({}))).region.region).toBe("east");
  expect((await Effect.runPromise(Effect.flip(load({ DOUYIN_APP_SECRET: "" })))).detail).toBe(
    "DOUYIN_APP_ID",
  );
  for (const [field, value] of Object.entries({
    HOST: "",
    PORT: "65536",
    REGION: "west",
    API_ORIGIN: "https://elsewhere.example.org",
    ROOM_ORIGIN: "wss://elsewhere.example.org",
    CLIENT_ORIGIN: "http://remote.example.org",
    TICKET_SECRET: "abcdefgh".repeat(4),
    ACCESS_TOKEN_SECRET: env.TICKET_SECRET,
    ACCESS_KEY_ID: "",
    WECHAT_APP_ID: "wx",
  })) {
    const outcome = await Effect.runPromise(Effect.result(load({ [field]: value })));
    if (outcome._tag === "Success") throw new Error("accepted " + field);
    const error = outcome.failure;
    expect(error.detail).toContain(field === "WECHAT_APP_ID" ? "WECHAT_APP_SECRET" : field);
    expect(JSON.stringify(error)).not.toContain(env.TICKET_SECRET);
  }
});

test("one reservation survives concurrent retries, expires on the original deadline and releases capacity", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const rooms = yield* createRoomManager({ ...managerOptions, maxPlayers: 1 });
      const directory = Context.get(
        yield* Layer.build(matchDirectoryLayer(rooms, { ...directoryOptions, minimumPlayers: 1 })),
        MatchDirectory,
      );
      const request = { kind: "match", requestId: "once", build: "v2" } as const;
      const join = directory.admit(player, request);
      const [first, second] = yield* Effect.all([join, join], { concurrency: "unbounded" });
      expect(first.ticket).not.toBe(second.ticket);
      expect(first.roomId).toEqual(second.roomId);
      expect(directory.status().state).toBe("full");
      expect(
        (yield* Effect.flip(directory.admit({ ...player, playerId: "other" }, request)))._tag,
      ).toBe("Unavailable");
      yield* TestClock.adjust("29 seconds");
      expect((yield* join).expiresAtMs).toBe(first.expiresAtMs);
      yield* TestClock.adjust("1 second");
      expect((yield* Effect.flip(join))._tag).toBe("Closed");
      expect(directory.status().state).toBe("ready");
      expect(rooms.acceptWsUpgrade(first.roomId, second.ticket).ok).toBe(false);
      const next = yield* directory.admit({ ...player, playerId: "other" }, request);
      const pending = rooms.acceptWsUpgrade(next.roomId, next.ticket);
      if (!pending.ok) throw pending.error;
      rooms.releasePendingUpgrade(next.roomId, pending.auth);
      expect(directory.status().state).toBe("ready");
      expect(rooms.acceptWsUpgrade(next.roomId, next.ticket).ok).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("the drain deadline prevents ticket issuance before the next room tick", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const transport = createInMemoryRoomTransport();
      const rooms = yield* createRoomManager({
        ...managerOptions,
        transportFactory: () => transport,
        drainTimeoutMs: 10,
      });
      const room = yield* rooms.createRoom({ ownerId: "owner" });
      const credentials = { roomId: room.roomId, playerId: "player" };
      const { token } = yield* rooms.issueJoinTicket(credentials);
      const admission = rooms.acceptWsUpgrade(room.roomId, token);
      if (!admission.ok) throw admission.error;
      const app = yield* buildApp(build());
      const session = joinWorld(app, {
        roomId: room.roomId,
        clock: room.platform.clock,
        transport: transport.prepareClient(admission.auth).client,
      });
      transport.network.advance(0);
      expect(session.player).toBe(1);
      yield* rooms.startRoom(room.roomId, "owner");
      const drain = yield* Effect.forkChild(Effect.flip(rooms.drain()));
      yield* TestClock.adjust(9);
      const before = yield* Effect.result(rooms.issueJoinTicket(credentials));
      yield* TestClock.adjust(1);
      const phase = room.state.phase;
      const atDeadline = yield* Effect.result(rooms.issueJoinTicket(credentials));
      yield* TestClock.adjust(50);
      expect((yield* Fiber.join(drain)).reason).toBe("drain_deadline");
      expect(before._tag === "Success" && before.success.payload.exp).toBe(10);
      expect(phase).toBe("draining");
      expect(atDeadline._tag === "Failure" && atDeadline.failure._tag).toBe("RoomCapacityError");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("the HTTP directory, CORS, bound WebSockets, ready roster and drain share one owner", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrations([authSessionsMigration]);
      const accessTokenAuthority = createAccessTokenAuthority({
        signingKeys: [{ kid: "active", secret: crypto.randomUUID() }],
      });
      const sessions = yield* makeDbSessionAuthority({
        region: region.region,
        accessTokenAuthority,
      });
      const foreign = yield* makeDbSessionAuthority({ region: "west", accessTokenAuthority });
      const db = yield* DbPoolHealth;
      let healthy = true;
      const persisted = yield* Deferred.make<void>();
      const rooms = yield* createRoomManager({
        ...managerOptions,
        onDrainSnapshot: () => Deferred.await(persisted),
      });
      const directory = Context.get(
        yield* Layer.build(
          matchDirectoryLayer(rooms, { ...directoryOptions, healthy: () => healthy }),
        ),
        MatchDirectory,
      );
      const server = yield* createBundledServer({
        rooms,
        clientOrigin,
        wsPathPrefix: manifest.wsPrefix + "/",
        maxBodyBytes: 256,
        dbPoolHealth: { ...db, isHealthy: () => healthy },
        apiLayer: roomApiLayer({
          prefix: manifest.apiPrefix,
          directory,
          sessions,
          auth: {
            allowGuest: true,
            douyin: {
              appId: "app",
              appSecret: Redacted.make(crypto.randomUUID()),
              fetch: () => Effect.succeed({ status: 503, bodyText: "" }),
            },
          },
          result: () => Effect.fail(new Closed({ roomId: "" })),
          resultPage: ({ playerId }, matchId, page) => {
            const room = rooms
              .listRooms()
              .find((candidate) => candidate.roomInstanceId === matchId);
            const owner = room?.seats.roster()?.players.find((p) => p.playerId === playerId);
            if (!owner || page !== "record/1") return Effect.fail(new Closed({ roomId: "" }));
            return Effect.succeed({ state: "complete" as const, result: { seat: owner.seat } });
          },
        }),
      });
      const baseUrl = server.url + manifest.apiPrefix;
      const api = createApiClient(RoomApi, {
        baseUrl,
        httpSend: createFetchHttpSend("test"),
      }).rooms;
      const request = (init: RequestInit) =>
        Effect.promise(() => fetch(baseUrl + "/session", init));
      const preflight = yield* request({
        method: "OPTIONS",
        headers: {
          Origin: clientOrigin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Content-Type, Authorization",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(clientOrigin);
      expect(preflight.headers.get("cache-control")).toBe("no-store");
      expect(
        (yield* request({ method: "POST", headers: { Origin: "https://outside.example.org" } }))
          .status,
      ).toBe(403);
      expect((yield* request({ method: "POST", body: "x".repeat(257) })).status).toBe(413);
      expect((yield* api.discover()).state).toBe("ready");
      expect(
        (yield* Effect.flip(api.login({ payload: { provider: "wechat", code: "unused" } })))._tag,
      ).toBe("Denied");
      expect(
        yield* Effect.flip(api.login({ payload: { provider: "douyin", code: "valid" } })),
      ).toMatchObject({ _tag: "Unavailable", retryAfterMs: 1000 });
      const join = Effect.fnUntraced(function* () {
        const login = yield* api.login({ payload: { provider: "guest" } });
        expect((yield* Effect.flip(foreign.validateBearerToken(login.accessToken)))._tag).toBe(
          "Unauthorized",
        );
        expect((yield* Effect.flip(foreign.refreshSession(login.refreshToken)))._tag).toBe(
          "Unauthorized",
        );
        const refreshed = yield* api.refresh({ payload: { refreshToken: login.refreshToken } });
        const headers = { authorization: "Bearer " + refreshed.accessToken };
        const ticket = yield* api.match({ headers, payload: { requestId: "same", build: "v2" } });
        expect(
          (yield* Effect.flip(
            api.match({ headers, payload: { requestId: "same", build: "other" } }),
          ))._tag,
        ).toBe("VersionConflict");
        expect(ticket.fenceEpoch).toBe(1n);
        const room = rooms.getRoom(ticket.roomId)!;
        expect(ticket.wsUrl).toBe(
          region.allowedRoomOrigins[0] + "/play/" + encodeURIComponent(room.roomId) + "/ws",
        );
        const url = server.wsUrl(room.roomId);
        expect(
          (yield* Effect.promise(() =>
            fetch(url.replace(/^ws/, "http"), {
              headers: { "Sec-WebSocket-Protocol": "ticket." + ticket.ticket + ", takten.v1" },
            }),
          )).status,
        ).toBe(426);
        const app = yield* buildApp(build());
        const options: Bun.WebSocketOptions = {
          protocols: ["ticket." + ticket.ticket, "takten.v1"],
          headers: { Origin: clientOrigin },
        };
        const rejected = (address: string, options: Bun.WebSocketOptions) =>
          Effect.promise(
            () =>
              new Promise<boolean>((resolve) => {
                const peer = new WebSocket(address, options as never);
                peer.onopen = () => {
                  peer.close();
                  resolve(false);
                };
                peer.onerror = () => resolve(true);
                peer.onclose = () => resolve(true);
              }),
          );
        expect(yield* rejected(url + "?ticket=ignored", options)).toBe(true);
        expect(yield* rejected(url.replace("%3A", ":"), options)).toBe(true);
        expect(
          yield* rejected(url, { ...options, headers: { Origin: "https://outside.example.org" } }),
        ).toBe(true);
        expect(
          yield* rejected(url, {
            ...options,
            protocols: ["ticket." + ticket.ticket, "takten.v1", "other"],
          }),
        ).toBe(true);
        const socket = new WebSocket(url, options as never);
        const session = joinWorld(app, {
          transport: testSocketTransport(socket),
          clock: room.platform.clock,
          roomId: room.roomId,
        });
        yield* Effect.promise(async () => {
          await expect.poll(() => session.status, { interval: 5 }).toBe("playing");
        });
        expect(socket.protocol).toBe("takten.v1");
        expect(yield* rejected(url, options)).toBe(true);
        session.ready();
        return { headers, session, ticket, room };
      });
      const a = yield* join();
      const b = yield* join();
      expect(a.ticket.matchId).toBe(b.ticket.matchId);
      expect(rooms.listRooms()).toHaveLength(1);
      yield* Effect.promise(async () => {
        await expect.poll(() => a.room.state.phase, { interval: 5 }).toBe("running");
      });
      expect(a.room.seats.roster()?.players).toHaveLength(2);
      expect((yield* api.discover()).state).toBe("full");
      const probe = (path: string) =>
        Effect.promise(() => fetch(server.url + path).then((r) => r.status));
      expect(yield* probe("/readyz")).toBe(200);
      healthy = false;
      expect(yield* probe("/readyz")).toBe(503);
      expect(yield* probe("/healthz")).toBe(200);
      expect((yield* api.discover()).state).toBe("offline");
      healthy = true;
      expect(yield* probe("/readyz")).toBe(200);
      expect(yield* probe("/maintenance")).toBe(404);
      const resume = (ticket: RegionalTicket) =>
        api.resume({
          headers: a.headers,
          params: { roomId: ticket.roomId },
          payload: { roomIncarnation: ticket.roomIncarnation },
        });
      const outsider = yield* api.login({ payload: { provider: "guest" } });
      const otherHeaders = { authorization: "Bearer " + outsider.accessToken };
      expect(
        (yield* Effect.flip(
          api.resume({
            headers: otherHeaders,
            params: { roomId: a.ticket.roomId },
            payload: { roomIncarnation: a.ticket.roomIncarnation },
          }),
        ))._tag,
      ).toBe("Denied");
      const drain = yield* Effect.forkChild(server.drain());
      yield* Effect.promise(async () => {
        await expect.poll(() => rooms.isDraining()).toBe(true);
      });
      expect((yield* api.discover()).state).toBe("draining");
      expect(
        (yield* Effect.flip(
          api.match({ headers: otherHeaders, payload: { requestId: "other", build: "v2" } }),
        ))._tag,
      ).toBe("Unavailable");
      expect((yield* resume(a.ticket)).roomIncarnation).toBe(a.ticket.roomIncarnation);
      const closing = yield* Effect.forkChild(rooms.closeRoom(a.ticket.roomId, "match_ended"), {
        startImmediately: true,
      });
      const params = { matchId: a.ticket.matchId };
      const state = a.room.state;
      if (state.phase !== "settling") throw new Error("missing settlement boundary");
      expect(yield* api.result({ headers: a.headers, params })).toEqual({
        state: "pending",
        expiresAtMs: state.settleDeadlineMs,
      });
      expect((yield* Effect.flip(api.result({ headers: otherHeaders, params })))._tag).toBe(
        "Closed",
      );
      const page = { params, query: { page: "record/1" } };
      if (a.ticket.seat === undefined) throw new Error("missing assigned seat");
      expect(yield* api.resultPage({ ...page, headers: a.headers })).toEqual({
        state: "complete",
        result: { seat: a.ticket.seat },
      });
      expect((yield* Effect.flip(api.resultPage({ ...page, headers: otherHeaders })))._tag).toBe(
        "Closed",
      );
      expect((yield* Effect.flip(api.resultPage({ ...page, headers: {} })))._tag).toBe(
        "Unauthorized",
      );
      yield* Deferred.succeed(persisted, undefined);
      yield* Fiber.join(closing);
      yield* Fiber.join(drain);
    }).pipe(Effect.scoped, Effect.provide(bunSqlClientLayer({ dialect: "sqlite" }))),
  ));

test("runner stops during startup and preserves typed migration failures without leaking listeners", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const before = process.listenerCount("SIGTERM");
      const config = {
        listen: { port: 0 },
        rooms: { buildApp: build, ticketSecret: Redacted.make(crypto.randomUUID()) },
        apiLayer: Layer.empty,
      };
      const stage = new RoomServerError({ stage: "migration", detail: "test" });
      expect(
        yield* Effect.flip(runRoomServer({ ...config, startup: () => Effect.fail(stage) })),
      ).toEqual(stage);
      const prerequisite = yield* Effect.flip(
        runRoomServer({ ...config, startup: () => Effect.die(new Error("unavailable")) }),
      );
      expect(prerequisite.stage).toBe("preflight");
      const occupied = yield* createBundledServer({ rooms: managerOptions });
      const bind = yield* Effect.flip(
        runRoomServer({ ...config, listen: { port: occupied.port } }),
      );
      expect(bind.stage).toBe("listen");
      yield* occupied.drain();
      const begun = yield* Deferred.make<void>();
      yield* runRoomServer({
        ...config,
        startup: () => Deferred.succeed(begun, undefined).pipe(Effect.andThen(Effect.never)),
        maintenance: Deferred.await(begun),
      });
      expect(process.listenerCount("SIGTERM")).toBe(before);
    }).pipe(Effect.scoped),
  ));

for (const reason of ["settle_failed", "settle_timeout"] as const)
  test("every waiter receives " + reason + " after disposal", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        let calls = 0;
        const server = yield* createBundledServer({
          rooms: {
            ...managerOptions,
            settleTimeoutMs: 100,
            onDrainSnapshot() {
              calls++;
              return reason === "settle_failed"
                ? Effect.fail(new Error("persistence failed"))
                : Effect.never;
            },
          },
        });
        const room = yield* server.rooms.createRoom({ ownerId: "test" });
        const a = yield* Effect.forkChild(Effect.flip(server.drain()));
        const b = yield* Effect.forkChild(Effect.flip(server.stopped));
        yield* TestClock.adjust(110);
        expect((yield* Fiber.join(a)).reason).toBe(reason);
        expect((yield* Fiber.join(b)).reason).toBe(reason);
        expect((yield* room.closed).closeReason).toBe(reason);
        expect(server.readiness.lifecycle()).toBe("stopped");
        expect(calls).toBe(1);
        const replacement = yield* createBundledServer({
          rooms: managerOptions,
          port: server.port,
        });
        expect(replacement.port).toBe(server.port);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
  );

test("a failed natural settlement stops the prepared process before closing startup resources", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const events: string[] = [];
      const ready = yield* Deferred.make<RoomManagerApi<"replication">>();
      const config: RoomServerConfig = {
        region,
        clientOrigin,
        listen: { port: 0 },
        startup: () =>
          Effect.acquireRelease(
            Effect.sync(() => {
              events.push("startup");
            }),
            () =>
              Effect.sync(() => {
                events.push("release");
              }),
          ),
        rooms: {
          mode: "replication" as const,
          maxPlayers: 2,
          maxRooms: 1,
          stepRate: 20,
          headless: {},
          ticketSecret: Redacted.make(crypto.randomUUID()),
          prepareApp: (context) => buildApp(build(context)).pipe(Effect.orDie),
          bindRoom: () =>
            Effect.sync(() => {
              events.push("bind");
            }),
          onDrainSnapshot: () =>
            Effect.sync(() => {
              events.push("settle");
            }).pipe(Effect.andThen(Effect.fail(new Error("persistence")))),
        },
        directory: (rooms) =>
          matchDirectoryLayer(rooms, directoryOptions).pipe(
            Layer.tap(() => Deferred.succeed(ready, rooms)),
          ),
        apiLayer: () => Layer.empty,
      };
      const run = yield* Effect.forkChild(Effect.flip(runRoomServer(config)));
      const manager = yield* Effect.raceFirst(
        Deferred.await(ready),
        Fiber.join(run).pipe(Effect.flatMap(Effect.die)),
      );
      const [room] = manager.listRooms();
      yield* manager.closeRoom(room!.roomId, "match_ended");
      expect(yield* Fiber.join(run)).toMatchObject({ stage: "settle", detail: "settle_failed" });
      expect(events).toEqual(["startup", "bind", "settle", "release"]);
    }).pipe(Effect.scoped),
  ));

test("a waiting player's retry keeps the original reservation and cannot renew its deadline", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const transport = createInMemoryRoomTransport();
      const rooms = yield* createRoomManager({
        ...managerOptions,
        transportFactory: () => transport,
      });
      const directory = Context.get(
        yield* Layer.build(matchDirectoryLayer(rooms, directoryOptions)),
        MatchDirectory,
      );
      const request = { kind: "match", requestId: "waiting", build: "v2" } as const;
      const first = yield* directory.admit(player, request);
      const room = rooms.getRoom(first.roomId)!;
      yield* TestClock.adjust("20 seconds");
      const ticket = yield* directory.admit(player, request);
      const admission = rooms.acceptWsUpgrade(ticket.roomId, ticket.ticket);
      if (!admission.ok) throw admission.error;
      const app = yield* buildApp(build());
      const session = joinWorld(app, {
        roomId: ticket.roomId,
        clock: room.platform.clock,
        transport: transport.prepareClient(admission.auth).client,
      });
      transport.network.advance(0);
      expect(session.player).toBe(ticket.seat);
      session.ready();
      transport.network.advance(0);
      session.close();
      transport.network.advance(0);
      expect(room.seats.roster()).toBeUndefined();
      yield* TestClock.adjust("9 seconds");
      const retry = yield* directory.admit(player, request);
      expect(retry.ticket).not.toBe(ticket.ticket);
      expect(retry.roomId).toBe(first.roomId);
      expect(retry.seat).toBe(ticket.seat);
      yield* TestClock.adjust("1 second");
      expect((yield* Effect.flip(directory.admit(player, request)))._tag).toBe("Closed");
      expect(rooms.acceptWsUpgrade(retry.roomId, retry.ticket).ok).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));
