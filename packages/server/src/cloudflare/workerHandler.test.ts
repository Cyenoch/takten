import { describe, expect, test } from "bun:test";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSecurity,
} from "effect/http-api";
import { Rpc, RpcGroup } from "effect/rpc";

import { UnauthorizedError } from "../errors";
import { AdmissionRpc, createTaktenRpcServer } from "../rpc";
import type {
  CfDurableObjectId,
  CfDurableObjectNamespace,
  CfExecutionContext,
  CfFetcher,
} from "./types";
import { createWorkerHandler } from "./workerHandler";

class ApiPlayer extends Context.Service<ApiPlayer, string>()("@test/CfWorkerApiPlayer") {}

class ApiBearerAuth extends HttpApiMiddleware.Service<
  ApiBearerAuth,
  { provides: ApiPlayer; requires: never }
>()("@test/CfWorkerBearerAuth", {
  security: { bearer: HttpApiSecurity.bearer },
  error: UnauthorizedError,
}) {}

const WorkerDemoApi = HttpApi.make("worker-demo").add(
  HttpApiGroup.make("echo")
    .add(
      HttpApiEndpoint.post("send", "/echo", {
        payload: Schema.Struct({ text: Schema.String }),
        success: Schema.Struct({ player: Schema.String, echoed: Schema.String }),
      }),
    )
    .middleware(ApiBearerAuth)
    .prefix("/api"),
);

const PingRpc = Rpc.make("ping", {
  payload: Schema.Struct({ msg: Schema.String }),
  success: Schema.Struct({ reply: Schema.String }),
}).middleware(AdmissionRpc);

const DemoRpcGroup = RpcGroup.make(PingRpc);

function makeCtx(): {
  readonly ctx: CfExecutionContext;
  readonly pending: Array<Promise<unknown>>;
} {
  const pending: Array<Promise<unknown>> = [];
  return {
    ctx: {
      waitUntil(promise) {
        pending.push(promise);
      },
    },
    pending,
  };
}

describe("@takten/server/cloudflare createWorkerHandler", () => {
  test("routes /healthz (no-store), /api/* (Effect HttpApi), /rpc (Effect RpcServer), /rooms/:id (DO stub), and / (ASSETS fallback)", async () => {
    const doForwarded: Array<{ readonly roomName: string; readonly url: string }> = [];
    const assetRequests: Array<string> = [];
    let scopeAcquires = 0;
    let scopeReleases = 0;

    class ScopedResource extends Context.Service<ScopedResource, string>()(
      "@test/CfScopedResource",
    ) {}

    const makeApiLayer = () => {
      const resourceLayer = Layer.effect(
        ScopedResource,
        Effect.acquireRelease(
          Effect.sync(() => {
            scopeAcquires += 1;
            return "acquired-resource";
          }),
          () =>
            Effect.sync(() => {
              scopeReleases += 1;
            }),
        ),
      );

      const authLayer = Layer.succeed(
        ApiBearerAuth,
        ApiBearerAuth.of({
          bearer: Effect.fn("ApiBearerAuth.bearer")(function* (httpEffect, { credential }) {
            if (Redacted.value(credential) !== "cf-valid-token") {
              return yield* new UnauthorizedError({ error: "invalid token" });
            }
            return yield* Effect.provideService(httpEffect, ApiPlayer, "player-cf");
          }),
        }),
      );

      const echoLayer = HttpApiBuilder.group(WorkerDemoApi, "echo", (handlers) =>
        handlers.handle("send", ({ payload }) =>
          Effect.gen(function* () {
            const player = yield* ApiPlayer;
            const res = yield* ScopedResource;
            return { player, echoed: `${res}:${payload.text}` };
          }),
        ),
      );

      return HttpApiBuilder.layer(WorkerDemoApi).pipe(
        Layer.provide(echoLayer),
        Layer.provide(authLayer),
        Layer.provideMerge(resourceLayer),
      );
    };

    const roomsNamespace: CfDurableObjectNamespace = {
      idFromName(name: string): CfDurableObjectId {
        return { name, toString: () => `do-id:${name}` };
      },
      get(id: CfDurableObjectId) {
        return {
          id,
          async fetch(input: Request | string | URL) {
            const reqUrl =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            doForwarded.push({ roomName: id.name ?? id.toString(), url: reqUrl });
            return new Response(JSON.stringify({ forwardedTo: id.name }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          },
        };
      },
    };

    const assetsFetcher: CfFetcher = {
      async fetch(input) {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        assetRequests.push(new URL(url).pathname);
        return new Response("<html>takten-game</html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    };

    let rpcScopeReleases = 0;
    const worker = createWorkerHandler<{
      readonly ROOMS: CfDurableObjectNamespace;
      readonly ASSETS: CfFetcher;
    }>({
      apiLayer: () => makeApiLayer(),
      rpcServer: () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              rpcScopeReleases += 1;
            }),
          );
          const handlersLayer = DemoRpcGroup.toLayer({
            ping: ({ msg }) => Effect.succeed({ reply: `pong:${msg}` }),
          });
          return yield* createTaktenRpcServer(DemoRpcGroup, handlersLayer, { format: "json" });
        }),
      roomBinding: "ROOMS",
      assetsBinding: "ASSETS",
    });

    const env = { ROOMS: roomsNamespace, ASSETS: assetsFetcher };
    const { ctx } = makeCtx();

    // 1. GET /healthz -> 200 readiness JSON with Cache-Control: no-store
    const healthRes = await worker.fetch(new Request("https://game.example.com/healthz"), env, ctx);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("cache-control")).toBe("no-store");
    expect(await healthRes.json()).toEqual({ ok: true, runtime: "cloudflare-workers" });

    // 2. POST /api/echo -> executes Effect HttpApi & cleans up Scope after request
    const apiRes = await worker.fetch(
      new Request("https://game.example.com/api/echo", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer cf-valid-token",
        },
        body: JSON.stringify({ text: "hello" }),
      }),
      env,
      ctx,
    );
    expect(apiRes.status).toBe(200);
    expect(apiRes.headers.get("cache-control")).toBe("no-store");
    expect(await apiRes.json()).toEqual({
      player: "player-cf",
      echoed: "acquired-resource:hello",
    });
    expect(scopeAcquires).toBe(1);
    expect(scopeReleases).toBe(1);

    // 2b. Unauthorized /api/echo also disposes its per-request Effect Scope cleanly
    const unauthRes = await worker.fetch(
      new Request("https://game.example.com/api/echo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "nope" }),
      }),
      env,
      ctx,
    );
    expect(unauthRes.status).toBe(401);
    expect(scopeAcquires).toBe(2);
    expect(scopeReleases).toBe(2);

    // 3. POST /rpc -> Effect RpcServer HTTP unary JSON RPC & Scope cleanup
    const rpcRes = await worker.fetch(
      new Request("https://game.example.com/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([
          { _tag: "Request", id: "1", tag: "ping", payload: { msg: "cf" }, headers: [] },
        ]),
      }),
      env,
      ctx,
    );
    expect(rpcRes.status).toBe(200);
    expect(rpcRes.headers.get("cache-control")).toBe("no-store");
    const rpcBody = (await rpcRes.json()) as Array<{
      readonly _tag: string;
      readonly exit?: { readonly _tag: string; readonly value?: { readonly reply: string } };
    }>;
    expect(rpcBody[0]?._tag).toBe("Exit");
    expect(rpcBody[0]?.exit?._tag).toBe("Success");
    expect(rpcBody[0]?.exit?.value).toEqual({ reply: "pong:cf" });
    expect(rpcScopeReleases).toBe(1);

    // 4. /rooms/:roomId -> forwards to Durable Object stub via idFromName(roomId)
    const roomRes = await worker.fetch(
      new Request("https://game.example.com/rooms/match-42", {
        headers: { Upgrade: "websocket" },
      }),
      env,
      ctx,
    );
    expect(roomRes.status).toBe(200);
    expect(await roomRes.json()).toEqual({ forwardedTo: "match-42" });
    expect(doForwarded).toEqual([
      { roomName: "match-42", url: "https://game.example.com/rooms/match-42" },
    ]);

    // 4b. /rooms/:roomId/ws variant also resolves exact roomId
    const roomWsRes = await worker.fetch(
      new Request("https://game.example.com/rooms/match-99/ws", {
        headers: { Upgrade: "websocket" },
      }),
      env,
      ctx,
    );
    expect(roomWsRes.status).toBe(200);
    expect(await roomWsRes.json()).toEqual({ forwardedTo: "match-99" });

    // 5. GET / -> falls through to env.ASSETS.fetch(request)
    const assetRes = await worker.fetch(new Request("https://game.example.com/"), env, ctx);
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toBe("<html>takten-game</html>");
    expect(assetRequests).toEqual(["/"]);

    // 5b. Missing ASSETS returns 404 JSON with no-store
    const noAssetRes = await worker.fetch(
      new Request("https://game.example.com/missing.js"),
      { ROOMS: roomsNamespace, ASSETS: undefined as unknown as CfFetcher },
      ctx,
    );
    expect(noAssetRes.status).toBe(404);
    expect(noAssetRes.headers.get("cache-control")).toBe("no-store");
  });

  test("static apiLayer builds eagerly at handler creation and disposes its Effect Scope cleanly via worker.dispose()", async () => {
    let acquired = 0;
    let released = 0;
    class StaticRes extends Context.Service<StaticRes, string>()("@test/CfStaticRes") {}

    const staticResourceLayer = Layer.effect(
      StaticRes,
      Effect.acquireRelease(
        Effect.sync(() => {
          acquired += 1;
          return "static-ok";
        }),
        () =>
          Effect.sync(() => {
            released += 1;
          }),
      ),
    );

    const StaticApi = HttpApi.make("static").add(
      HttpApiGroup.make("info")
        .add(
          HttpApiEndpoint.get("get", "/info/:id", {
            params: { id: Schema.String },
            success: Schema.Struct({ id: Schema.String, status: Schema.String }),
          }),
        )
        .prefix("/api"),
    );

    const staticLayer = HttpApiBuilder.layer(StaticApi).pipe(
      Layer.provide(
        HttpApiBuilder.group(StaticApi, "info", (handlers) =>
          handlers.handle("get", ({ params }) =>
            Effect.map(StaticRes, (status) => ({ id: params.id, status })),
          ),
        ),
      ),
      Layer.provideMerge(staticResourceLayer),
    );

    const worker = createWorkerHandler({ apiLayer: staticLayer });
    const { ctx } = makeCtx();

    // A ticket or opaque player ID can exceed the router's default 100 characters.
    const id = "case-".padEnd(128, "7");
    const res = await worker.fetch(new Request("https://game.example.com/api/info/" + id), {}, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, status: "static-ok" });
    expect(acquired).toBe(1);
    expect(released).toBe(0);

    await worker.dispose();
    expect(released).toBe(1);
  });

  test("hoists isolate-level RPC budgets across factory requests, ignores spoofable x-forwarded-for by default, and enforces outbound WS caps", async () => {
    function makeMockWsPair() {
      const serverListeners = new Map<string, Array<(ev: any) => void>>();
      const sentByServer: Array<string | ArrayBuffer | ArrayBufferView> = [];
      let serverClosed: { code?: number; reason?: string } | undefined;
      const serverClosedDone = Promise.withResolvers<void>();

      const emit = (type: string, ev: any) => {
        for (const fn of serverListeners.get(type) ?? []) {
          fn(ev);
        }
      };

      const srvWs = {
        accept() {},
        send(data: string | ArrayBuffer | ArrayBufferView) {
          sentByServer.push(data);
        },
        close(code?: number, reason?: string) {
          serverClosed = {
            ...(code !== undefined && { code }),
            ...(reason !== undefined && { reason }),
          };
          serverClosedDone.resolve();
          emit("close", { code, reason });
        },
        addEventListener(type: string, fn: (ev: any) => void) {
          const list = serverListeners.get(type) ?? [];
          list.push(fn);
          serverListeners.set(type, list);
        },
      };
      const clientWs = {
        send(data: string | ArrayBuffer | ArrayBufferView) {
          emit("message", { data });
        },
        close(code?: number, reason?: string) {
          emit("close", { code, reason });
        },
      };
      return {
        pair: [clientWs, srvWs] as const,
        sentByServer,
        closed: serverClosedDone.promise,
        getServerClosed: () => serverClosed,
      };
    }

    const pairs: Array<ReturnType<typeof makeMockWsPair>> = [];
    const worker = createWorkerHandler({
      rpcConnBudgetOptions: { maxConnectionsPerIp: 1, maxConnections: 10 },
      maxRpcWsOutboundFrameBytes: 64,
      rpcServer: () =>
        createTaktenRpcServer(
          DemoRpcGroup,
          DemoRpcGroup.toLayer({
            ping: ({ msg }) => Effect.succeed({ reply: `echo:${msg}` }),
          }),
          { format: "json" },
        ),
      webSocketPairFactory: () => {
        const p = makeMockWsPair();
        pairs.push(p);
        return p.pair;
      },
      createUpgradeResponse: () => new Response(null, { status: 200 }),
    });

    const { ctx, pending } = makeCtx();

    // 1. Two WS upgrades with DIFFERENT spoofed x-forwarded-for (no cf-connecting-ip) share the same "unknown" IP bucket
    //    and share the hoisted isolate-level connBudget across factory invocations -> 2nd upgrade rejected with 429!
    const ws1 = await worker.fetch(
      new Request("https://game.example.com/rpc", {
        headers: { Upgrade: "websocket", "x-forwarded-for": "1.1.1.1" },
      }),
      {},
      ctx,
    );
    expect(ws1.status).toBe(200);

    const ws2 = await worker.fetch(
      new Request("https://game.example.com/rpc", {
        headers: { Upgrade: "websocket", "x-forwarded-for": "2.2.2.2" },
      }),
      {},
      ctx,
    );
    expect(ws2.status).toBe(429);
    const body2 = (await ws2.json()) as { readonly dimension?: string };
    expect(body2.dimension).toBe("ip_connections");

    // 2. Distinct cf-connecting-ip IS accepted, and sending a response exceeding maxRpcWsOutboundFrameBytes (64B) closes with 1009!
    const ws3 = await worker.fetch(
      new Request("https://game.example.com/rpc", {
        headers: { Upgrade: "websocket", "cf-connecting-ip": "198.51.100.7" },
      }),
      {},
      ctx,
    );
    expect(ws3.status).toBe(200);
    const pair3 = pairs[1]!;
    pair3.pair[0].send(
      JSON.stringify({
        _tag: "Request",
        id: "big-reply",
        tag: "ping",
        payload: { msg: "x".repeat(120) },
        headers: [],
      }),
    );
    await pair3.closed;
    expect(pair3.getServerClosed()?.code).toBe(1009);
    expect(pair3.sentByServer).toHaveLength(0);

    // Close first socket and flush waitUntil disposals
    pairs[0]!.pair[0].close(1000, "done");
    await Promise.all(pending);
  });
});
