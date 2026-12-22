import { expect, spyOn, test } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import {
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";

import {
  AdminAuth,
  AdminApi,
  AdminSession,
  CreditInput,
  CurrentOperator,
  Forbidden,
  PlayerNotFound,
  ReadOnlyAdminApi,
} from "@takten/api-client/admin";
import { makeAdminClient } from "@takten/api-client/web";

const session = {
  operatorId: "support-1",
  target: "demo",
  permissions: ["players.read"],
  context: "session-1",
};
const playerId = "9007199254740993";
const input = {
  ticket: "CASE-1",
  currency: "gold",
  amount: playerId,
  reason: "Missing settlement",
};

function useOrigin(origin: URL) {
  const original = globalThis.fetch;
  const browser = (url: RequestInfo | URL, init?: RequestInit) =>
    original(new URL(String(url), origin), init);
  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(browser, { preconnect: original.preconnect }),
  );
}

test("the selected API determines the available calls and exact wire values", () => {
  expect(Object.keys(OpenApi.fromApi(ReadOnlyAdminApi).paths)).toEqual([
    "/api/admin/session",
    "/api/admin/players/{playerId}",
  ]);
  expect(
    Object.keys(OpenApi.fromApi(AdminApi).paths["/api/admin/players/{playerId}/credits"]!),
  ).toContain("post");
  const decode = Schema.decodeUnknownSync(CreditInput);
  expect(decode({ ...input, reason: " Missing settlement " })).toEqual(input);
  for (const amount of ["0", "-1", "01", "1.01", "1e3", "9223372036854775808"]) {
    expect(() => decode({ ...input, amount })).toThrow();
  }
  expect(() => decode({ ...input, reason: "  " })).toThrow();
  const decodeSession = Schema.decodeUnknownSync(AdminSession);
  for (const context of ["context-A", "550e8400-e29b-41d4-a716-446655440000", "a".repeat(64)]) {
    expect(decodeSession({ ...session, context }).context).toBe(context);
  }
  for (const context of ["", "会话", " ctx ", "a b", "ctx\n", "ctx\t1"]) {
    expect(() => decodeSession({ ...session, context })).toThrow();
  }
  const spec = OpenApi.fromApi(ReadOnlyAdminApi);
  const responseSchema =
    spec.paths["/api/admin/session"]?.get?.responses?.["200"]?.content?.["application/json"]
      ?.schema;
  expect(responseSchema).toMatchObject({
    properties: {
      context: {
        type: "string",
        pattern: "^[!-~]+$",
      },
    },
  });
});

test("the browser entry binds the operator to reads and narrows declared failures", async () => {
  let currentContext = session.context;
  const auth = Layer.succeed(
    AdminAuth,
    AdminAuth.of((handler, { endpoint }) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (
          endpoint.path !== "/api/admin/session" &&
          request.headers["x-admin-context"] !== currentContext
        ) {
          return yield* new Forbidden();
        }
        return yield* Effect.provideService(handler, CurrentOperator, {
          ...session,
          context: currentContext,
        });
      }),
    ),
  );
  const sessions = HttpApiBuilder.group(ReadOnlyAdminApi, "session", (handlers) =>
    handlers.handle("get", () => Effect.service(CurrentOperator)),
  );
  const players = HttpApiBuilder.group(ReadOnlyAdminApi, "players", (handlers) =>
    handlers.handle("get", ({ params }) =>
      params.playerId === playerId
        ? Effect.succeed({ id: params.playerId, name: "Robin" })
        : Effect.fail(new PlayerNotFound()),
    ),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(ReadOnlyAdminApi).pipe(
      Layer.provide([sessions, players]),
      Layer.provide(auth),
      Layer.provideMerge(HttpServer.layerServices),
    ),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => handler(request),
  });
  const fetchSpy = useOrigin(server.url);
  try {
    const { connectAdmin, isAdminError } = makeAdminClient(ReadOnlyAdminApi, Effect.runPromiseExit);
    const admin = await connectAdmin();
    expect(admin.session).toEqual(session);
    // @ts-expect-error Read-only projects omit wallet calls.
    expect(admin.wallet).toBeUndefined();
    // @ts-expect-error Read-only projects omit credit calls.
    expect(admin.credits).toBeUndefined();
    const player = await admin.players.get({ params: { playerId } });
    expect(player.id).toBe(playerId);
    // @ts-expect-error Numeric IDs lose precision and fail before any HTTP call.
    await expect(admin.players.get({ params: { playerId: 42 } })).rejects.toEqual({
      _tag: "DecodeError",
      phase: "params",
      path: ["playerId"],
    });
    const failure: unknown = await admin.players
      .get({ params: { playerId: "missing" } })
      .catch((error: unknown) => error);
    if (!isAdminError(failure)) throw new Error("Expected a declared rejection");
    expect(failure).toEqual({ _tag: "PlayerNotFound" });
    expect(isAdminError({ _tag: "unrelated" })).toBe(false);
    currentContext = "changed";
    await expect(admin.players.get({ params: { playerId } })).rejects.toEqual({
      _tag: "Forbidden",
    });
    const reconnected = await connectAdmin();
    expect(await reconnected.players.get({ params: { playerId } })).toEqual(player);
  } finally {
    fetchSpy.mockRestore();
    await server.stop(true);
    await dispose();
  }
});

test("declared project failures preserve codes and paths while proxy and codec errors stay private", async () => {
  const GameGroup = HttpApiGroup.make("saves")
    .add(
      HttpApiEndpoint.get("get", "/api/admin/saves/:slot", {
        params: { slot: Schema.String },
        success: Schema.Struct({
          revision: Schema.String.check(
            Schema.makeFilter((revision) => {
              if (revision === "defect") throw new Error("private failure");
              return true;
            }),
          ),
        }),
        error: [
          Schema.TaggedStruct("SlotUnavailable", {
            code: Schema.String,
            path: Schema.Array(Schema.String),
          }).annotate({ httpApiStatus: 422 }),
          HttpApiSchema.WithHeaders(
            Schema.TaggedStruct("OutOfQuota", { code: Schema.String }).pipe(
              HttpApiSchema.status(429),
            ),
            { "retry-after": Schema.String },
          ),
        ],
      }),
    )
    .middleware(AdminAuth);
  const { connectAdmin, isAdminError } = makeAdminClient(
    ReadOnlyAdminApi.add(GameGroup),
    Effect.runPromiseExit,
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/api/admin/session":
          return Response.json(session);
        case "/api/admin/saves/locked":
          return Response.json(
            {
              _tag: "SlotUnavailable",
              code: "locked",
              path: ["slot"],
              cause: "secret",
            },
            { status: 422 },
          );
        case "/api/admin/saves/quota":
          return Response.json(
            { _tag: "OutOfQuota", code: "daily" },
            { status: 429, headers: { "retry-after": "60" } },
          );
        case "/api/admin/saves/broken":
          return Response.json({ revision: 7, secret: "proxy" });
        case "/api/admin/saves/invalid":
          return new Response("bad json", { headers: { "Content-Type": "application/json" } });
        case "/api/admin/saves/good":
          return Response.json({ revision: "12" });
        case "/api/admin/saves/defect":
          return Response.json({ revision: "defect" });
        default:
          return new Response("private proxy body", {
            status: 502,
            headers: { "Set-Cookie": "secret" },
          });
      }
    },
  });
  const fetchSpy = useOrigin(server.url);
  try {
    const admin = await connectAdmin();
    const result = await admin.saves.get({ params: { slot: "good" } });
    expect(result.revision).toBe("12");
    const readError = async (slot: string) => {
      try {
        await admin.saves.get({ params: { slot } });
      } catch (error) {
        if (isAdminError(error)) return error;
        throw error;
      }
      throw new Error("Expected a failed read");
    };
    const declared = await readError("locked");
    if (declared._tag !== "SlotUnavailable") throw new Error("Expected a project error");
    expect(declared.code).toBe("locked");
    expect(declared.path).toEqual(["slot"]);
    expect(Object.keys(declared).sort()).toEqual(["_tag", "code", "path"]);
    const quota = await readError("quota");
    if (quota._tag !== "OutOfQuota") throw new Error("Expected a tagged quota error");
    expect(quota.code).toBe("daily");
    expect(quota).toEqual({ _tag: "OutOfQuota", code: "daily" });
    expect(await readError("broken")).toEqual({
      _tag: "DecodeError",
      phase: "response",
      path: ["revision"],
    });
    expect(await readError("invalid")).toEqual({ _tag: "DecodeError", phase: "response" });
    expect(await readError("proxy")).toEqual({ _tag: "HttpError", status: 502 });
    expect(await readError("defect")).toEqual({ _tag: "InternalError" });
    await server.stop(true);
    expect(await readError("offline")).toEqual({ _tag: "NetworkError" });
  } finally {
    fetchSpy.mockRestore();
    await server.stop(true);
  }
});

test("an interrupted or undecodable credit has one attempt and leaves later calls usable", async () => {
  let writes = 0;
  const dispatched = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/api/admin/session") return Response.json(session);
      if (request.method === "POST") {
        writes++;
        if (writes === 1) {
          request.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
          dispatched.resolve();
          await aborted.promise;
        }
        return Response.json({ ticket: input.ticket });
      }
      if (new URL(request.url).pathname.endsWith("/slow")) {
        await new Promise((resolve) =>
          request.signal.addEventListener("abort", resolve, { once: true }),
        );
      }
      return Response.json({ id: playerId, name: "Robin" });
    },
  });
  const fetchSpy = useOrigin(server.url);
  try {
    const { connectAdmin } = makeAdminClient(AdminApi, Effect.runPromiseExit);
    await expect(connectAdmin({ signal: AbortSignal.abort() })).rejects.toEqual({
      _tag: "Cancelled",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    const admin = await connectAdmin();
    const controller = new AbortController();
    const params = { playerId };
    const credit = { params, payload: input };
    const preCancelled = admin.credits.issue(credit, { signal: AbortSignal.abort() });
    await expect(preCancelled).rejects.toEqual({ _tag: "Cancelled" });
    await expect(
      admin.credits.issue({ params, payload: { ...input, amount: "0" } }),
    ).rejects.toEqual({
      _tag: "DecodeError",
      phase: "payload",
      path: ["amount"],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const pending = admin.credits.issue(credit, { signal: controller.signal });
    await dispatched.promise;
    controller.abort();
    await expect(pending).rejects.toEqual({ _tag: "Cancelled" });
    await aborted.promise;
    expect(writes).toBe(1);
    await expect(admin.credits.issue(credit)).rejects.toMatchObject({
      _tag: "DecodeError",
      phase: "response",
    });
    expect(writes).toBe(2);
    await expect(
      admin.players.get({ params: { playerId: "slow" }, timeoutMs: 30 }),
    ).rejects.toEqual({ _tag: "Timeout" });
    expect(await admin.players.get({ params })).toEqual({ id: playerId, name: "Robin" });
  } finally {
    fetchSpy.mockRestore();
    await server.stop(true);
  }
});
