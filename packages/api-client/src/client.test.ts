import { describe, expect, test } from "bun:test";
import { headlessPlatform } from "@takten/platform/headless";
import { createMiniGameHttp, type HostRequest, type MiniGameApi } from "@takten/platform/testing";
import type { PlatformHttpSend } from "@takten/platform";
import { Context, Effect, Exit, Fiber, Layer, Redacted, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from "effect/http-api";
import { TestClock } from "effect/testing";

import {
  ApiContractError,
  ApiDecodeError,
  ApiHttpError,
  ApiTimeoutError,
  createApiClient,
  makeApiClient,
} from "./index";

class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>()(
  "UnauthorizedError",
  { reason: Schema.String },
  { httpApiStatus: 401 },
) {}

class RoomNotFoundError extends Schema.TaggedError<RoomNotFoundError>()(
  "RoomNotFoundError",
  { roomId: Schema.String },
  { httpApiStatus: 404 },
) {}

class RoomFullError extends Schema.TaggedError<RoomFullError>()(
  "RoomFullError",
  { capacity: Schema.Int },
  { httpApiStatus: 409 },
) {}

class RoomClosedError extends Schema.TaggedError<RoomClosedError>()(
  "RoomClosedError",
  { roomId: Schema.String },
  { httpApiStatus: 409 },
) {}

class CurrentPlayer extends Context.Service<CurrentPlayer, string>()("@test/CurrentPlayer") {}

class AuthMiddleware extends HttpApiMiddleware.Service<
  AuthMiddleware,
  { provides: CurrentPlayer; requires: never }
>()("@test/AuthMiddleware", {
  security: { bearer: HttpApiSecurity.bearer },
  error: UnauthorizedError,
}) {}

const RoomsGroup = HttpApiGroup.make("rooms")
  .add(
    HttpApiEndpoint.get("list", "/rooms", {
      query: {
        tags: Schema.optionalKey(Schema.Array(Schema.String)),
        mode: Schema.optionalKey(Schema.String),
      },
      success: Schema.Struct({
        mode: Schema.optionalKey(Schema.String),
        tags: Schema.Array(Schema.String),
        player: Schema.String,
      }),
    }),
    HttpApiEndpoint.get("getOne", "/rooms/:roomId", {
      params: { roomId: Schema.String },
      success: Schema.Struct({ roomId: Schema.String }),
      error: [RoomNotFoundError, RoomFullError, RoomClosedError],
    }),
    HttpApiEndpoint.post("create", "/rooms", {
      payload: Schema.Struct({ mode: Schema.Literals(["coop", "arena"]) }),
      success: Schema.Struct({ roomId: Schema.String, mode: Schema.String }),
      error: [RoomFullError],
    }),
    HttpApiEndpoint.put("setNote", "/rooms/:roomId/note", {
      params: { roomId: Schema.String },
      payload: Schema.String.pipe(HttpApiSchema.asText()),
      success: Schema.String.pipe(HttpApiSchema.asText()),
    }),
    HttpApiEndpoint.delete("remove", "/rooms/:roomId", {
      params: { roomId: Schema.String },
      success: HttpApiSchema.NoContent,
    }),
  )
  .middleware(AuthMiddleware)
  .prefix("/api");

const HealthGroup = HttpApiGroup.make("health", { topLevel: true }).add(
  HttpApiEndpoint.get("ping", "/ping", {
    success: Schema.Struct({ ok: Schema.Boolean }),
  }),
);

const TestApi = HttpApi.make("test").add(RoomsGroup, HealthGroup);

function buildTestHandler() {
  const AuthLive = Layer.succeed(
    AuthMiddleware,
    AuthMiddleware.of({
      bearer: Effect.fn("TestAuth.authorize")(function* (httpEffect, { credential }) {
        const raw = Redacted.value(credential);
        if (raw !== "valid-token") {
          return yield* new UnauthorizedError({ reason: "bad token" });
        }
        return yield* Effect.provideService(httpEffect, CurrentPlayer, "player-42");
      }),
    }),
  );

  const RoomsLive = HttpApiBuilder.group(TestApi, "rooms", (handlers) =>
    handlers
      .handle("list", ({ query }) =>
        Effect.gen(function* () {
          const player = yield* CurrentPlayer;
          return {
            ...(query.mode !== undefined && { mode: query.mode }),
            tags: query.tags ?? [],
            player,
          };
        }),
      )
      .handle("getOne", ({ params }) => {
        if (params.roomId === "missing") {
          return Effect.fail(new RoomNotFoundError({ roomId: params.roomId }));
        }
        if (params.roomId === "full") {
          return Effect.fail(new RoomFullError({ capacity: 4 }));
        }
        if (params.roomId === "closed") {
          return Effect.fail(new RoomClosedError({ roomId: params.roomId }));
        }
        return Effect.succeed({ roomId: params.roomId });
      })
      .handle("create", ({ payload }) =>
        Effect.succeed({ roomId: `room-${payload.mode}`, mode: payload.mode }),
      )
      .handle("setNote", ({ params, payload }) => Effect.succeed(`${params.roomId}:${payload}`))
      .handle("remove", () => Effect.void),
  );

  const HealthLive = HttpApiBuilder.group(TestApi, "health", (handlers) =>
    handlers.handle("ping", () => Effect.succeed({ ok: true })),
  );

  const apiLayer = HttpApiBuilder.layer(TestApi).pipe(
    Layer.provide(RoomsLive),
    Layer.provide(HealthLive),
    Layer.provide(AuthLive),
    Layer.provideMerge(HttpServer.layerServices),
  );

  return HttpRouter.toWebHandler(apiLayer);
}

function webHandlerToHttpSend(handler: (request: Request) => Promise<Response>): PlatformHttpSend {
  return (req) =>
    Effect.tryPromise({
      try: async () => {
        const init: RequestInit = {
          method: req.method ?? "GET",
          ...(req.header !== undefined && { headers: req.header }),
          ...((req.method === "POST" || req.method === "PUT") &&
            req.data !== undefined && { body: req.data }),
        };
        const res = await handler(new Request(req.url, init));
        const header: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          header[k.toLowerCase()] = v;
        });
        return {
          statusCode: res.status,
          data: req.responseType === "arraybuffer" ? await res.arrayBuffer() : await res.text(),
          header,
        };
      },
      catch: (cause) => cause as never,
    });
}

describe("@takten/api-client", () => {
  test("executes GET/POST/PUT/DELETE, repeated query params, RFC 3986 path params, Bearer auth, and 204 over Platform.httpSend", async () => {
    const { handler, dispose } = buildTestHandler();
    try {
      let token = "valid-token";
      const client = createApiClient(TestApi, {
        baseUrl: "https://game.test",
        getAuthToken: () => token,
      });

      const layer = headlessPlatform({
        httpSend: webHandlerToHttpSend(handler),
      });

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const ping = yield* client.ping();
          const list = yield* client.rooms.list({
            query: { tags: ["coop", "boss!"], mode: "hard" },
          });
          const special = yield* client.rooms.getOne({
            params: { roomId: "egg/1! (a)" },
          });
          const created = yield* client.rooms.create({
            payload: { mode: "coop" },
          });
          const note = yield* client.rooms.setNote({
            params: { roomId: "r-1" },
            payload: "hello plain text",
          });
          const removed = yield* client.rooms.remove({
            params: { roomId: "r-1" },
          });
          return { ping, list, special, created, note, removed };
        }).pipe(Effect.provide(layer)),
      );

      expect(result.ping).toEqual({ ok: true });
      expect(result.list).toEqual({
        mode: "hard",
        tags: ["coop", "boss!"],
        player: "player-42",
      });
      expect(result.special).toEqual({ roomId: "egg/1! (a)" });
      expect(result.created).toEqual({ roomId: "room-coop", mode: "coop" });
      expect(result.note).toBe("r-1:hello plain text");
      expect(result.removed).toBeUndefined();

      // Typed error decoding (401 middleware error + 404 + two distinct 409 tagged errors)
      token = "wrong-token";
      const authExit = await Effect.runPromiseExit(
        client.rooms.list({ query: {} }).pipe(Effect.provide(layer)),
      );
      expect(Exit.isFailure(authExit)).toBe(true);
      if (Exit.isFailure(authExit)) {
        const reason = authExit.cause.reasons[0];
        expect(reason?._tag).toBe("Fail");
        if (reason?._tag === "Fail") {
          expect(reason.error).toBeInstanceOf(UnauthorizedError);
          expect((reason.error as UnauthorizedError).reason).toBe("bad token");
        }
      }

      token = "valid-token";
      const closedExit = await Effect.runPromiseExit(
        client.rooms.getOne({ params: { roomId: "closed" } }).pipe(Effect.provide(layer)),
      );
      expect(Exit.isFailure(closedExit)).toBe(true);
      if (Exit.isFailure(closedExit)) {
        const reason = closedExit.cause.reasons[0];
        if (reason?._tag === "Fail") {
          expect(reason.error).toBeInstanceOf(RoomClosedError);
          expect((reason.error as RoomClosedError).roomId).toBe("closed");
        }
      }

      const fullExit = await Effect.runPromiseExit(
        client.rooms.getOne({ params: { roomId: "full" } }).pipe(Effect.provide(layer)),
      );
      expect(Exit.isFailure(fullExit)).toBe(true);
      if (Exit.isFailure(fullExit)) {
        const reason = fullExit.cause.reasons[0];
        if (reason?._tag === "Fail") {
          expect(reason.error).toBeInstanceOf(RoomFullError);
          expect((reason.error as RoomFullError).capacity).toBe(4);
        }
      }
    } finally {
      await dispose();
    }
  });

  test("falls back to ApiHttpError preserving status and body for undeclared non-2xx errors", async () => {
    const client = createApiClient(TestApi, {
      baseUrl: "https://game.test",
      httpSend: () =>
        Effect.succeed({
          statusCode: 503,
          data: '{"detail":"maintenance"}',
          header: { "Retry-After": "30" },
        }),
    });

    const exit = await Effect.runPromiseExit(client.ping());
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const reason = exit.cause.reasons[0];
      expect(reason?._tag).toBe("Fail");
      if (reason?._tag === "Fail") {
        expect(reason.error).toBeInstanceOf(ApiHttpError);
        const err = reason.error as ApiHttpError;
        expect(err.status).toBe(503);
        expect(err.body).toBe('{"detail":"maintenance"}');
        expect(err.headers["retry-after"]).toBe("30");
      }
    }
  });

  test("enforces timeoutMs with TestClock and aborts in-flight httpSend", async () => {
    let aborted = false;
    const client = createApiClient(TestApi, {
      baseUrl: "https://game.test",
      timeoutMs: 15_000,
      httpSend: () =>
        Effect.callback(() => {
          return Effect.sync(() => {
            aborted = true;
          });
        }),
    });

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(client.ping());
        yield* TestClock.adjust("15 seconds");
        return yield* Fiber.await(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(aborted).toBe(true);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const reason = exit.cause.reasons[0];
      expect(reason?._tag).toBe("Fail");
      if (reason?._tag === "Fail") {
        expect(reason.error).toBeInstanceOf(ApiTimeoutError);
        expect((reason.error as ApiTimeoutError).timeoutMs).toBe(15_000);
      }
    }
  });

  test("rejects PATCH, DELETE-with-body, multipart, streaming, binary, mixed-union, WithHeaders-stream, and bad media-type at compile time and runtime", async () => {
    const patchApi = HttpApi.make("bad1").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.patch("p", "/p", {
          payload: Schema.Struct({ x: Schema.Number }),
          success: Schema.Void,
        }),
      ),
    );
    // @ts-expect-error PATCH is rejected at compile time
    expect(() => createApiClient(patchApi, { baseUrl: "https://a" })).toThrow(ApiContractError);

    const deleteBodyApi = HttpApi.make("bad2").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.delete("d", "/d", {
          payload: Schema.Struct({ id: Schema.String }),
          success: HttpApiSchema.NoContent,
        }),
      ),
    );
    // @ts-expect-error DELETE with payload is rejected at compile time
    expect(() => createApiClient(deleteBodyApi, { baseUrl: "https://a" })).toThrow(
      ApiContractError,
    );

    const multipartApi = HttpApi.make("bad3").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.post("m", "/m", {
          payload: Schema.Struct({ file: Schema.String }).pipe(HttpApiSchema.asMultipart()),
          success: HttpApiSchema.NoContent,
        }),
      ),
    );
    const multipartExit = await Effect.runPromiseExit(
      // @ts-expect-error multipart payload is rejected at compile time
      makeApiClient(multipartApi, { baseUrl: "https://a" }),
    );
    expect(Exit.isFailure(multipartExit)).toBe(true);

    const streamApi = HttpApi.make("bad4").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.get("s", "/s", {
          success: HttpApiSchema.StreamUint8Array(),
        }),
      ),
    );
    // @ts-expect-error StreamUint8Array is rejected at compile time
    expect(() => createApiClient(streamApi, { baseUrl: "https://a" })).toThrow(ApiContractError);

    const binaryApi = HttpApi.make("bad5").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.get("b", "/b", {
          success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
        }),
      ),
    );
    // @ts-expect-error raw Uint8Array response is rejected at compile time
    expect(() => createApiClient(binaryApi, { baseUrl: "https://a" })).toThrow(ApiContractError);

    const mixedUnionApi = HttpApi.make("bad6").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.get("mix", "/mix", {
          success: [Schema.String, HttpApiSchema.StreamUint8Array()],
        }),
      ),
    );
    // @ts-expect-error mixed union containing stream branch is rejected at compile time
    expect(() => createApiClient(mixedUnionApi, { baseUrl: "https://a" })).toThrow(
      ApiContractError,
    );

    const withHeadersStreamApi = HttpApi.make("bad7").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.get("whs", "/whs", {
          success: HttpApiSchema.WithHeaders(HttpApiSchema.StreamUint8Array(), {
            "x-id": Schema.String,
          }),
        }),
      ),
    );
    // @ts-expect-error WithHeaders wrapping stream is rejected at compile time
    expect(() => createApiClient(withHeadersStreamApi, { baseUrl: "https://a" })).toThrow(
      ApiContractError,
    );

    const binaryErrorApi = HttpApi.make("bad8").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.get("be", "/be", {
          success: Schema.String,
          error: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
        }),
      ),
    );
    // @ts-expect-error raw Uint8Array error schema is rejected at compile time
    expect(() => createApiClient(binaryErrorApi, { baseUrl: "https://a" })).toThrow(
      ApiContractError,
    );

    // Unsupported custom media types (including multipart/*+json) are rejected at runtime.
    const badMediaApi = HttpApi.make("bad9").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.post("bm", "/bm", {
          payload: Schema.String.pipe(HttpApiSchema.asText({ contentType: "multipart/form-data" })),
          success: HttpApiSchema.NoContent,
        }),
      ),
    );
    expect(() => createApiClient(badMediaApi, { baseUrl: "https://a" })).toThrow(ApiContractError);

    const multipartPlusJsonApi = HttpApi.make("bad10").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.post("mpj", "/mpj", {
          payload: Schema.Struct({ x: Schema.Number }).pipe(
            HttpApiSchema.asJson({ contentType: "multipart/form-data+json" }),
          ),
          success: HttpApiSchema.NoContent,
        }),
      ),
    );
    expect(() => createApiClient(multipartPlusJsonApi, { baseUrl: "https://a" })).toThrow(
      ApiContractError,
    );

    // Caller custom headers (any casing) CANNOT override or inject Content-Type.
    const seenHeaders: Readonly<Record<string, string>>[] = [];
    const safeClient = createApiClient(TestApi, {
      baseUrl: "https://safe.test",
      headers: { "Content-Type": "multipart/form-data", "X-Trace": "1" },
      httpSend: (req) => {
        seenHeaders.push(req.header ?? {});
        return Effect.succeed({
          statusCode: 200,
          data: req.method === "POST" ? '{"roomId":"r","mode":"coop"}' : '{"ok":true}',
          header: { "content-type": "application/json" },
        });
      },
    });
    await Effect.runPromise(safeClient.rooms.create({ payload: { mode: "coop" } }));
    expect(seenHeaders[0]?.["content-type"]).toBe("application/json");
    expect(seenHeaders[0]?.["x-trace"]).toBe("1");

    await Effect.runPromise(
      safeClient.ping({ headers: { "CONTENT-TYPE": "multipart/form-data" } }),
    );
    expect(seenHeaders[1]?.["content-type"]).toBeUndefined();
  });

  test("mini-game sandbox: runs GET/POST/PUT/DELETE/Bearer/repeated-query/errors/abort with all 7 Web globals deleted", async () => {
    const webGlobals = [
      "fetch",
      "URLSearchParams",
      "FormData",
      "ReadableStream",
      "Request",
      "Response",
      "Headers",
    ] as const;

    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of webGlobals) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      delete (globalThis as Record<string, unknown>)[key];
    }

    try {
      // Confirm all 7 Web globals are genuinely absent in the sandbox.
      for (const key of webGlobals) {
        expect(typeof (globalThis as Record<string, unknown>)[key]).toBe("undefined");
      }

      const requests: HostRequest[] = [];
      let abortCount = 0;

      const fakeApi = {
        request(opts: HostRequest) {
          requests.push(opts);
          if (opts.url.includes("/rooms/hang")) {
            return {
              abort() {
                abortCount += 1;
              },
            };
          }
          queueMicrotask(() => {
            if (opts.header?.["authorization"] !== "Bearer mg-secret") {
              opts.success({
                statusCode: 401,
                data: JSON.stringify({ _tag: "UnauthorizedError", reason: "missing bearer" }),
                header: { "Content-Type": "application/json" },
              });
              return;
            }
            if (opts.method === "GET" && opts.url.includes("/api/rooms?")) {
              opts.success({
                statusCode: 200,
                data: JSON.stringify({ mode: "coop", tags: ["a", "b"], player: "wx-1" }),
                header: { "Content-Type": "application/json" },
              });
              return;
            }
            if (opts.method === "POST") {
              const body = JSON.parse(opts.data ?? "{}") as { mode: string };
              opts.success({
                statusCode: 200,
                data: JSON.stringify({ roomId: "wx-room", mode: body.mode }),
                header: { "Content-Type": "application/json" },
              });
              return;
            }
            if (opts.method === "PUT") {
              opts.success({
                statusCode: 200,
                data: `saved:${opts.data ?? ""}`,
                header: { "Content-Type": "text/plain" },
              });
              return;
            }
            if (opts.method === "DELETE") {
              opts.success({ statusCode: 204, data: "", header: {} });
              return;
            }
            if (opts.url.includes("/rooms/not-found")) {
              opts.success({
                statusCode: 404,
                data: JSON.stringify({ _tag: "RoomNotFoundError", roomId: "not-found" }),
                header: { "Content-Type": "application/json" },
              });
              return;
            }
            opts.success({ statusCode: 500, data: "boom", header: {} });
          });
          return {
            abort() {
              abortCount += 1;
            },
          };
        },
      } as unknown as MiniGameApi;

      const miniHttp = createMiniGameHttp({ name: "wechat", api: fakeApi } as never);
      let token: string | undefined = "mg-secret";
      const client = createApiClient(TestApi, {
        baseUrl: "https://wx.game.test",
        getAuthToken: () => token,
        httpSend: miniHttp.send,
      });

      const list = await Effect.runPromise(
        client.rooms.list({ query: { tags: ["a", "b"], mode: "coop" } }),
      );
      expect(list).toEqual({ mode: "coop", tags: ["a", "b"], player: "wx-1" });
      expect(requests[0]?.url).toBe("https://wx.game.test/api/rooms?tags=a&tags=b&mode=coop");
      expect(requests[0]?.header?.["authorization"]).toBe("Bearer mg-secret");

      const created = await Effect.runPromise(client.rooms.create({ payload: { mode: "arena" } }));
      expect(created).toEqual({ roomId: "wx-room", mode: "arena" });

      const note = await Effect.runPromise(
        client.rooms.setNote({ params: { roomId: "r1" }, payload: "hi" }),
      );
      expect(note).toBe("saved:hi");

      const removed = await Effect.runPromise(client.rooms.remove({ params: { roomId: "r1" } }));
      expect(removed).toBeUndefined();

      // Typed error decoding without Web globals
      const notFoundExit = await Effect.runPromiseExit(
        client.rooms.getOne({ params: { roomId: "not-found" } }),
      );
      expect(Exit.isFailure(notFoundExit)).toBe(true);
      if (Exit.isFailure(notFoundExit)) {
        const reason = notFoundExit.cause.reasons[0];
        if (reason?._tag === "Fail") {
          expect(reason.error).toBeInstanceOf(RoomNotFoundError);
        }
      }

      // Unauthorized when token missing
      token = undefined;
      const unauthExit = await Effect.runPromiseExit(client.rooms.list({ query: {} }));
      expect(Exit.isFailure(unauthExit)).toBe(true);

      // Fiber interruption calls wx.request task.abort()
      token = "mg-secret";
      const hangingFiber = Effect.runFork(client.rooms.getOne({ params: { roomId: "hang" } }));
      await new Promise((r) => setTimeout(r, 5));
      await Effect.runPromise(Fiber.interrupt(hangingFiber));
      expect(abortCount).toBe(1);
    } finally {
      for (const [key, desc] of saved.entries()) {
        if (desc) Object.defineProperty(globalThis, key, desc);
      }
    }
  });

  test("enforces compile-time payload and param types", () => {
    const client = createApiClient(TestApi, {
      baseUrl: "https://game.test",
      httpSend: () => Effect.succeed({ statusCode: 200, data: "{}", header: {} }),
    });
    const _typeCheck = () => {
      // @ts-expect-error invalid mode literal
      void client.rooms.create({ payload: { mode: "invalid" } });
      // @ts-expect-error missing required roomId param
      void client.rooms.getOne({ params: {} });
    };
    expect(typeof _typeCheck).toBe("function");
  });

  test("strict status code, asNoContent decoding, and Content-Type codec selection (#12)", async () => {
    const StrictApi = HttpApi.make("strict").add(
      HttpApiGroup.make("g").add(
        HttpApiEndpoint.get("count", "/count", {
          success: Schema.Number,
        }),
        HttpApiEndpoint.delete("purge", "/purge", {
          success: Schema.Literal("purged").pipe(
            HttpApiSchema.asNoContent({ decode: () => "purged" as const }),
            HttpApiSchema.status(204),
          ),
        }),
        HttpApiEndpoint.get("dual", "/dual", {
          // Deliberately list text BEFORE JSON on the same 200 status.
          success: [
            Schema.String.pipe(HttpApiSchema.asText()),
            Schema.Struct({ ok: Schema.Boolean }),
          ],
        }),
      ),
    );

    // 1. Endpoint declaring 200 number MUST fail on undeclared 204 instead of returning undefined.
    const countClient = createApiClient(StrictApi, {
      baseUrl: "https://strict.test",
      httpSend: () => Effect.succeed({ statusCode: 204, data: "", header: {} }),
    });
    const unexpected204 = await Effect.runPromiseExit(countClient.g.count());
    expect(Exit.isFailure(unexpected204)).toBe(true);
    if (Exit.isFailure(unexpected204)) {
      const reason = unexpected204.cause.reasons[0];
      expect(reason?._tag === "Fail" && reason.error).toBeInstanceOf(ApiDecodeError);
    }

    // 2. `asNoContent` decodes empty 204 response to its declared literal value.
    const purgeClient = createApiClient(StrictApi, {
      baseUrl: "https://strict.test",
      httpSend: () => Effect.succeed({ statusCode: 204, data: "", header: {} }),
    });
    const purged = await Effect.runPromise(purgeClient.g.purge());
    expect(purged).toBe("purged");

    // 3. Same 200 status with text + JSON selects codec strictly by response Content-Type.
    let mode: "json" | "text" = "json";
    const dualClient = createApiClient(StrictApi, {
      baseUrl: "https://strict.test",
      httpSend: () =>
        Effect.succeed(
          mode === "json"
            ? {
                statusCode: 200,
                data: '{"ok":true}',
                header: { "Content-Type": "application/json; charset=utf-8" },
              }
            : {
                statusCode: 200,
                data: "plain hello",
                header: { "Content-Type": "text/plain; charset=utf-8" },
              },
        ),
    });
    expect(await Effect.runPromise(dualClient.g.dual())).toEqual({ ok: true });
    mode = "text";
    expect(await Effect.runPromise(dualClient.g.dual())).toBe("plain hello");
  });

  test("supports Effect HttpApi suffixed path templates (/:id.json) and rejects route-rewriting dot segments (#14)", async () => {
    const PathApi = HttpApi.make("paths").add(
      HttpApiGroup.make("files").add(
        HttpApiEndpoint.get("readJson", "/files/:id.json", {
          params: { id: Schema.String },
          success: Schema.Struct({ id: Schema.String }),
        }),
        HttpApiEndpoint.get("byRoom", "/rooms/:roomId", {
          params: { roomId: Schema.String },
          success: Schema.Struct({ roomId: Schema.String }),
        }),
      ),
    );

    const FilesLive = HttpApiBuilder.group(PathApi, "files", (handlers) =>
      handlers
        .handle("readJson", ({ params }) => Effect.succeed({ id: params.id }))
        .handle("byRoom", ({ params }) => Effect.succeed({ roomId: params.roomId })),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      HttpApiBuilder.layer(PathApi).pipe(
        Layer.provide(FilesLive),
        Layer.provideMerge(HttpServer.layerServices),
      ),
    );

    try {
      const seenUrls: string[] = [];
      const baseSend = webHandlerToHttpSend(handler);
      const client = createApiClient(PathApi, {
        baseUrl: "https://paths.test",
        httpSend: (req) => {
          seenUrls.push(req.url);
          return baseSend(req);
        },
      });

      const res = await Effect.runPromise(client.files.readJson({ params: { id: "level-1" } }));
      expect(res).toEqual({ id: "level-1" });
      expect(seenUrls[0]).toBe("https://paths.test/files/level-1.json");

      // Dot segments `.` and `..` MUST be rejected before issuing any HTTP request.
      for (const bad of [".", ".."]) {
        const dotExit = await Effect.runPromiseExit(
          client.files.byRoom({ params: { roomId: bad } }),
        );
        expect(Exit.isFailure(dotExit)).toBe(true);
        if (Exit.isFailure(dotExit)) {
          const reason = dotExit.cause.reasons[0];
          expect(reason?._tag === "Fail" && reason.error).toBeInstanceOf(ApiDecodeError);
        }
      }
      expect(seenUrls.length).toBe(1);
    } finally {
      await dispose();
    }
  });
});
