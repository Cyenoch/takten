import { Context, Effect, Layer, type Scope } from "effect";
import { HttpEffect, HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_PARAM_LENGTH,
  NoStoreMiddleware,
  maxBodySizeMiddleware,
} from "../http";
import { matchRoomRoutePath } from "../roomRuntime";
import {
  type BunRpcSocketLike,
  type ConnBudgetOptions,
  type ConnBudgetService,
  DEFAULT_SERVER_MAX_INBOUND_FRAME_BYTES,
  type SharedRpcBudgetSlot,
  SharedRpcBudgets,
  type StreamLeaseRegistryService,
  type TaktenRpcServerHandle,
  type WorkBudgetOptions,
  type WorkBudgetService,
  createConnBudget,
  createWorkBudget,
} from "../rpc";
import type {
  CfDurableObjectNamespace,
  CfExecutionContext,
  CfExportedHandler,
  CfFetcher,
  CfWebSocket,
  CfWebSocketPair,
  CfWorkerEnv,
} from "./types";

export type WorkerApiLayer = Layer.Layer<
  any,
  never,
  | HttpRouter.HttpRouter
  | Layer.Success<typeof HttpServer.layerServices>
  | HttpRouter.Request<"Requires", any>
  | HttpRouter.Request<"GlobalRequires", any>
  | HttpRouter.Request<"Error", any>
  | HttpRouter.Request<"GlobalError", any>
>;

export type WorkerApiLayerInput<Env> =
  WorkerApiLayer | ((env: Env, ctx: CfExecutionContext) => WorkerApiLayer);

export type WorkerRpcServerInput<Env> =
  | TaktenRpcServerHandle
  | ((
      env: Env,
      ctx: CfExecutionContext,
    ) => Effect.Effect<TaktenRpcServerHandle, unknown, Scope.Scope>);

export const DEFAULT_WORKER_RPC_WS_MAX_OUTBOUND_FRAME_BYTES =
  DEFAULT_SERVER_MAX_INBOUND_FRAME_BYTES;
export const DEFAULT_WORKER_RPC_WS_MAX_OUTBOUND_BYTES = 4 * 1_048_576;
export const DEFAULT_WORKER_RPC_WS_MAX_OUTBOUND_FRAMES = 512;

export interface WorkerHandlerOptions<Env = CfWorkerEnv> {
  /** Health probe route path (default `"/healthz"`). Always returns `Cache-Control: no-store`. */
  readonly healthPath?: string;
  /** Optional custom readiness payload builder for `healthPath`. */
  readonly healthCheck?: (
    env: Env,
  ) =>
    | Promise<{ readonly ok: boolean; readonly [k: string]: unknown }>
    | { readonly ok: boolean; readonly [k: string]: unknown };
  /** Path prefix for Effect `HttpApi` / `HttpRouter` requests (default `"/api"`). */
  readonly apiPrefix?: string;
  /** Effect `HttpRouter` / `HttpApiBuilder` layer (static or per-request `(env, ctx) => Layer`). */
  readonly apiLayer?: WorkerApiLayerInput<Env>;
  /**
   * When `true`, builds and disposes a fresh Effect `Scope` per request even for a static `apiLayer`.
   * Factory `apiLayer` functions always run per-request and dispose their `Scope` in `finally`.
   */
  readonly perRequestScope?: boolean;
  /** Maximum streaming HTTP body bytes enforced by `maxBodySizeMiddleware` (default `256 KiB`). */
  readonly maxBodyBytes?: number;
  /** Disable Effect's built-in HTTP request logger middleware (default `true` on Workers). */
  readonly disableLogger?: boolean;
  /** Path prefix for Effect `RpcServer` HTTP/WebSocket endpoints (default `"/rpc"`). */
  readonly rpcPrefix?: string;
  /** Effect `TaktenRpcServerHandle` (static or scoped factory) mounted at `rpcPrefix`. */
  readonly rpcServer?: WorkerRpcServerInput<Env>;
  /** Shared isolate-level RPC connection budget for factory `rpcServer` deployments. */
  readonly rpcConnBudget?: ConnBudgetService;
  /** Options for the shared isolate-level RPC connection budget. */
  readonly rpcConnBudgetOptions?: ConnBudgetOptions;
  /** Shared isolate-level RPC work budget for factory `rpcServer` deployments. */
  readonly rpcWorkBudget?: WorkBudgetService;
  /** Options for the shared isolate-level RPC work budget. */
  readonly rpcWorkBudgetOptions?: WorkBudgetOptions;
  /** Shared isolate-level RPC stream lease registry for factory `rpcServer` deployments. */
  readonly rpcStreamLeaseRegistry?: StreamLeaseRegistryService;
  /** Maximum single outbound WebSocket RPC frame size in bytes (default `1 MiB`). */
  readonly maxRpcWsOutboundFrameBytes?: number;
  /** Maximum cumulative outbound WebSocket RPC bytes per flush window before closing slow peers (default `4 MiB`). */
  readonly maxRpcWsOutboundBytes?: number;
  /** Maximum outbound WebSocket RPC frames per flush window before closing slow peers (default `512`). */
  readonly maxRpcWsOutboundFrames?: number;
  /**
   * Whether to fall back to the first `x-forwarded-for` entry when `cf-connecting-ip` is absent.
   * Disabled (`false`) by default because `x-forwarded-for` is client-spoofable unless behind a trusted proxy.
   */
  readonly trustForwardedFor?: boolean;
  /** Optional custom client IP resolver (takes precedence over `cf-connecting-ip`). */
  readonly resolveClientIp?: (request: Request) => string;
  /** Custom async RPC handler escape hatch if not using `rpcServer`. */
  readonly rpcHandler?: (request: Request, env: Env, ctx: CfExecutionContext) => Promise<Response>;
  /** Path prefix for authoritative room WebSocket upgrades forwarded to Durable Objects (default `"/rooms"`). */
  readonly wsPrefix?: string;
  /** Env binding name for the room Durable Object namespace (default `"ROOMS"`). */
  readonly roomBinding?: keyof Env & string;
  /** Custom resolver for the room Durable Object namespace (takes precedence over `roomBinding`). */
  readonly getRoomNamespace?: (env: Env) => CfDurableObjectNamespace | undefined;
  /** Env binding name for Cloudflare Workers Static Assets fetcher (default `"ASSETS"`). */
  readonly assetsBinding?: keyof Env & string;
  /** Custom resolver for the static assets fetcher (takes precedence over `assetsBinding`). */
  readonly getAssetsFetcher?: (env: Env) => CfFetcher | undefined;
  /** Optional WebSocketPair factory override for unit tests outside `workerd`. */
  readonly webSocketPairFactory?: () => readonly [CfWebSocket, CfWebSocket];
  /** Optional 101 upgrade Response constructor override for unit tests outside `workerd`. */
  readonly createUpgradeResponse?: (clientSocket: CfWebSocket, headers: Headers) => Response;
}

export interface TaktenWorkerHandler<Env = CfWorkerEnv> extends CfExportedHandler<Env> {
  /** Disposes any lazily initialized isolate-scoped Effect HTTP/RPC resources. */
  readonly dispose: () => Promise<void>;
}

const NO_STORE_JSON_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: NO_STORE_JSON_HEADERS,
  });
}

function normalizePrefix(raw: string): string {
  if (raw === "/") return "/";
  const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function matchesPrefix(pathname: string, prefix: string): boolean {
  if (prefix === "/") return true;
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export { matchRoomRoutePath };

function createDefaultWebSocketPair(): readonly [CfWebSocket, CfWebSocket] {
  const Ctor = (globalThis as { readonly WebSocketPair?: new () => CfWebSocketPair }).WebSocketPair;
  if (typeof Ctor !== "function") {
    throw new Error(
      "[server/cloudflare] global WebSocketPair is unavailable; run on Cloudflare workerd or provide webSocketPairFactory in tests",
    );
  }
  const pair = new Ctor();
  return [pair[0], pair[1]];
}

function createDefaultUpgradeResponse(clientSocket: CfWebSocket, headers: Headers): Response {
  return new Response(null, {
    status: 101,
    headers,
    webSocket: clientSocket,
  } as ResponseInit);
}

function resolveBinding<T>(env: unknown, key: string): T | undefined {
  if (typeof env !== "object" || env === null) return undefined;
  const candidate = (env as Record<string, unknown>)[key];
  return candidate as T | undefined;
}

function isCfDurableObjectNamespace(value: unknown): value is CfDurableObjectNamespace {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as CfDurableObjectNamespace).idFromName === "function" &&
    typeof (value as CfDurableObjectNamespace).get === "function"
  );
}

function isCfFetcher(value: unknown): value is CfFetcher {
  return (
    typeof value === "object" && value !== null && typeof (value as CfFetcher).fetch === "function"
  );
}

class ScopedRpcHolder extends Context.Service<ScopedRpcHolder, TaktenRpcServerHandle>()(
  "@takten/server/cloudflare/ScopedRpcHolder",
) {}

/**
 * Boots a scoped `TaktenRpcServerHandle` using Effect's `HttpEffect.toWebHandlerLayerWith`
 * so the Worker handler manages Effect `Scope` creation and cleanup cleanly without `Effect.run*`.
 */
async function acquireScopedRpcServer(
  effect: Effect.Effect<TaktenRpcServerHandle, unknown, Scope.Scope>,
  sharedBudgets: SharedRpcBudgetSlot,
): Promise<{ readonly handle: TaktenRpcServerHandle; readonly dispose: () => Promise<void> }> {
  let captured: TaktenRpcServerHandle | undefined;
  const layer = Layer.effect(
    ScopedRpcHolder,
    Effect.provideService(effect, SharedRpcBudgets, sharedBudgets),
  );
  const web = HttpEffect.toWebHandlerLayerWith(layer, {
    toHandler: (ctx) => {
      captured = Context.get(ctx, ScopedRpcHolder);
      return Effect.succeed(Effect.succeed(HttpServerResponse.empty()));
    },
  });
  try {
    await web.ready();
  } catch (err) {
    await web.dispose();
    throw err;
  }
  return {
    handle: captured!,
    dispose: web.dispose,
  };
}

const utf8Encoder = new TextEncoder();

function resolveRpcClientIp(
  request: Request,
  options: {
    readonly trustForwardedFor: boolean;
    readonly resolveClientIp?: (request: Request) => string;
  },
): string {
  if (options.resolveClientIp !== undefined) {
    const custom = options.resolveClientIp(request).trim();
    if (custom.length > 0) return custom;
  }
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp && cfIp.length > 0) return cfIp;
  if (options.trustForwardedFor) {
    const xff = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (xff && xff.length > 0) return xff;
  }
  return "unknown";
}

function handleRpcWebSocketUpgrade(
  request: Request,
  rpcServer: TaktenRpcServerHandle,
  options: {
    readonly webSocketPairFactory: () => readonly [CfWebSocket, CfWebSocket];
    readonly createUpgradeResponse: (clientSocket: CfWebSocket, headers: Headers) => Response;
    readonly trustForwardedFor: boolean;
    readonly resolveClientIp?: (request: Request) => string;
    readonly maxOutboundFrameBytes: number;
    readonly maxOutboundBytes: number;
    readonly maxOutboundFrames: number;
    readonly onClosed?: () => void;
  },
): Response {
  const clientIp = resolveRpcClientIp(request, options);

  let serverSocket: CfWebSocket | undefined;
  const acq = rpcServer.connBudget.acquireUpgradePermitSync({
    ip: clientIp,
    onUnauthedTimeout: () => {
      try {
        serverSocket?.close(4401, "Authentication timeout");
      } catch {
        // Ignore already-closed socket
      }
    },
  });
  if (!acq.ok) {
    options.onClosed?.();
    return jsonResponse(429, {
      _tag: "ResourceExhausted",
      dimension: acq.error.dimension,
      retryAfterMs: acq.error.retryAfterMs,
    });
  }

  let pair: readonly [CfWebSocket, CfWebSocket];
  try {
    pair = options.webSocketPairFactory();
  } catch (err) {
    acq.permit.release();
    options.onClosed?.();
    return jsonResponse(500, {
      _tag: "InternalServerError",
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const [clientSocket, srvSocket] = pair;
  serverSocket = srvSocket;
  srvSocket.accept?.();

  let closed = false;
  let outboundBytesInWindow = 0;
  let outboundFramesInWindow = 0;
  let resetTimer: ReturnType<typeof setTimeout> | undefined;

  const clearResetTimer = () => {
    if (resetTimer !== undefined) {
      clearTimeout(resetTimer);
      resetTimer = undefined;
    }
  };

  const scheduleWindowReset = () => {
    if (resetTimer !== undefined || closed) return;
    resetTimer = setTimeout(() => {
      resetTimer = undefined;
      outboundBytesInWindow = 0;
      outboundFramesInWindow = 0;
    }, 0);
    (resetTimer as { unref?: () => void }).unref?.();
  };

  const bunLikeSocket: BunRpcSocketLike = {
    data: {
      kind: "takten-rpc-ws",
      clientId: acq.permit.clientId,
      permit: acq.permit,
    },
    send(data) {
      if (closed) return;
      const frameBytes =
        typeof data === "string" ? utf8Encoder.encode(data).byteLength : data.byteLength;
      if (frameBytes > options.maxOutboundFrameBytes) {
        try {
          srvSocket.close(1009, "Outbound RPC frame exceeds limit");
        } catch {
          // Ignore already-closed socket
        }
        finalizeClose(1009, "Outbound RPC frame exceeds limit");
        return;
      }
      const buffered = (srvSocket as { readonly bufferedAmount?: number }).bufferedAmount;
      const effectiveBuffered =
        typeof buffered === "number" && Number.isFinite(buffered) ? buffered : 0;
      if (
        outboundFramesInWindow + 1 > options.maxOutboundFrames ||
        outboundBytesInWindow + frameBytes > options.maxOutboundBytes ||
        effectiveBuffered + frameBytes > options.maxOutboundBytes
      ) {
        try {
          srvSocket.close(1008, "Outbound RPC backpressure limit exceeded");
        } catch {
          // Ignore already-closed socket
        }
        finalizeClose(1008, "Outbound RPC backpressure limit exceeded");
        return;
      }
      outboundFramesInWindow += 1;
      outboundBytesInWindow += frameBytes;
      scheduleWindowReset();
      srvSocket.send(data);
    },
    close(code, reason) {
      srvSocket.close(code, reason);
    },
  };

  const finalizeClose = (code?: number, reason?: string) => {
    if (closed) return;
    closed = true;
    clearResetTimer();
    rpcServer.wsHandlers.close(bunLikeSocket, code, reason);
    options.onClosed?.();
  };

  srvSocket.addEventListener?.("message", (ev: { readonly data?: unknown }) => {
    const raw = ev?.data;
    if (typeof raw === "string") {
      rpcServer.wsHandlers.message(bunLikeSocket, raw);
    } else if (raw instanceof ArrayBuffer) {
      rpcServer.wsHandlers.message(bunLikeSocket, new Uint8Array(raw));
    } else if (ArrayBuffer.isView(raw)) {
      rpcServer.wsHandlers.message(
        bunLikeSocket,
        new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      );
    }
  });
  srvSocket.addEventListener?.(
    "close",
    (ev: { readonly code?: number; readonly reason?: string }) => {
      finalizeClose(ev?.code, ev?.reason);
    },
  );
  srvSocket.addEventListener?.("error", () => {
    try {
      srvSocket.close(1011, "websocket error");
    } catch {
      // Ignore already-closed socket
    }
    finalizeClose(1011, "websocket error");
  });

  rpcServer.wsHandlers.open(bunLikeSocket);

  return options.createUpgradeResponse(clientSocket, new Headers());
}

/**
 * Creates a Cloudflare Module Worker `ExportedHandler` composing:
 * 1. Health readiness probe (`GET /healthz`, `Cache-Control: no-store`);
 * 2. Authoritative room WebSocket routing (`/rooms/:roomId` -> Durable Object stub);
 * 3. Effect `RpcServer` HTTP/WebSocket handling (`/rpc`);
 * 4. Effect `HttpApi` / `HttpRouter` handling (`/api`, via `HttpRouter.toWebHandler`);
 * 5. Static asset fallback via `env.ASSETS.fetch(request)` (or 404 JSON if absent).
 *
 * Manages Effect `Scope` creation and disposal cleanly without leaking resources across requests.
 */
export function createWorkerHandler<Env = CfWorkerEnv>(
  options: WorkerHandlerOptions<Env> = {},
): TaktenWorkerHandler<Env> {
  const healthPath = normalizePrefix(options.healthPath ?? "/healthz");
  const apiPrefix = normalizePrefix(options.apiPrefix ?? "/api");
  const rpcPrefix = normalizePrefix(options.rpcPrefix ?? "/rpc");
  const wsPrefix = normalizePrefix(options.wsPrefix ?? "/rooms");
  const roomBinding = (options.roomBinding ?? "ROOMS") as string;
  const assetsBinding = (options.assetsBinding ?? "ASSETS") as string;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const disableLogger = options.disableLogger ?? true;
  const webSocketPairFactory = options.webSocketPairFactory ?? createDefaultWebSocketPair;
  const createUpgradeResponse = options.createUpgradeResponse ?? createDefaultUpgradeResponse;
  const trustForwardedFor = options.trustForwardedFor ?? false;
  const maxRpcWsOutboundFrameBytes =
    options.maxRpcWsOutboundFrameBytes ?? DEFAULT_WORKER_RPC_WS_MAX_OUTBOUND_FRAME_BYTES;
  const maxRpcWsOutboundBytes =
    options.maxRpcWsOutboundBytes ?? DEFAULT_WORKER_RPC_WS_MAX_OUTBOUND_BYTES;
  const maxRpcWsOutboundFrames =
    options.maxRpcWsOutboundFrames ?? DEFAULT_WORKER_RPC_WS_MAX_OUTBOUND_FRAMES;

  // Hoisted isolate-level RPC budgets so factory-constructed per-request RPC servers share DoS caps.
  const isolateRpcBudgets: SharedRpcBudgetSlot = {
    ...(options.rpcConnBudget !== undefined
      ? { connBudget: options.rpcConnBudget }
      : options.rpcConnBudgetOptions !== undefined
        ? { connBudget: createConnBudget(options.rpcConnBudgetOptions) }
        : {}),
    ...(options.rpcWorkBudget !== undefined
      ? { workBudget: options.rpcWorkBudget }
      : options.rpcWorkBudgetOptions !== undefined
        ? { workBudget: createWorkBudget(options.rpcWorkBudgetOptions) }
        : {}),
    ...(options.rpcStreamLeaseRegistry !== undefined
      ? { streamLeaseRegistry: options.rpcStreamLeaseRegistry }
      : {}),
  };

  const baseMiddlewareLayer = Layer.mergeAll(
    NoStoreMiddleware,
    maxBodySizeMiddleware(maxBodyBytes),
  );

  const buildApiWebHandler = (layer: WorkerApiLayer) => {
    const fullLayer = Layer.mergeAll(baseMiddlewareLayer, layer).pipe(
      Layer.provideMerge(HttpServer.layerServices),
    );
    return HttpRouter.toWebHandler(fullLayer, {
      disableLogger,
      routerConfig: { maxParamLength: DEFAULT_MAX_PARAM_LENGTH },
    });
  };

  let cachedStaticApi: ReturnType<typeof buildApiWebHandler> | undefined =
    options.apiLayer !== undefined &&
    typeof options.apiLayer !== "function" &&
    options.perRequestScope !== true
      ? buildApiWebHandler(options.apiLayer)
      : undefined;

  const dispose = async (): Promise<void> => {
    if (cachedStaticApi !== undefined) {
      const target = cachedStaticApi;
      cachedStaticApi = undefined;
      await target.dispose();
    }
  };

  const fetch = async (request: Request, env: Env, ctx: CfExecutionContext): Promise<Response> => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(request.url);
    } catch {
      return jsonResponse(400, { _tag: "BadRequestError", error: "invalid request URL" });
    }
    const { pathname } = parsedUrl;

    // 1. Health readiness probe (always Cache-Control: no-store)
    if (pathname === healthPath && (request.method === "GET" || request.method === "HEAD")) {
      if (options.healthCheck) {
        const payload = await options.healthCheck(env);
        return jsonResponse(payload.ok ? 200 : 503, {
          runtime: "cloudflare-workers",
          ...payload,
        });
      }
      return jsonResponse(200, { ok: true, runtime: "cloudflare-workers" });
    }

    // 2. Room WebSocket upgrade forwarding -> Durable Object stub
    const roomId = matchRoomRoutePath(pathname, wsPrefix);
    if (roomId !== undefined) {
      const ns = options.getRoomNamespace
        ? options.getRoomNamespace(env)
        : resolveBinding<unknown>(env, roomBinding);
      if (!isCfDurableObjectNamespace(ns)) {
        return jsonResponse(503, {
          _tag: "ServiceUnavailableError",
          error: `Durable Object namespace binding "${roomBinding}" is not configured`,
        });
      }
      const id = ns.idFromName(roomId);
      const stub = ns.get(id);
      return await stub.fetch(request);
    }

    // 3. Effect RpcServer HTTP/WebSocket endpoint
    if (matchesPrefix(pathname, rpcPrefix)) {
      if (options.rpcHandler !== undefined) {
        return await options.rpcHandler(request, env, ctx);
      }
      if (options.rpcServer !== undefined) {
        const isWsUpgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
        const wsUpgradeOpts = {
          webSocketPairFactory,
          createUpgradeResponse,
          trustForwardedFor,
          ...(options.resolveClientIp !== undefined && {
            resolveClientIp: options.resolveClientIp,
          }),
          maxOutboundFrameBytes: maxRpcWsOutboundFrameBytes,
          maxOutboundBytes: maxRpcWsOutboundBytes,
          maxOutboundFrames: maxRpcWsOutboundFrames,
        };
        if (typeof options.rpcServer === "function") {
          const acquired = await acquireScopedRpcServer(
            options.rpcServer(env, ctx),
            isolateRpcBudgets,
          );
          if (isWsUpgrade) {
            return handleRpcWebSocketUpgrade(request, acquired.handle, {
              ...wsUpgradeOpts,
              onClosed: () => {
                ctx.waitUntil(acquired.dispose());
              },
            });
          }
          try {
            return await acquired.handle.handleHttpRpcRequest(request);
          } finally {
            await acquired.dispose();
          }
        }
        if (isWsUpgrade) {
          return handleRpcWebSocketUpgrade(request, options.rpcServer, wsUpgradeOpts);
        }
        return await options.rpcServer.handleHttpRpcRequest(request);
      }
      return jsonResponse(404, { _tag: "NotFoundError", error: "RPC endpoint not configured" });
    }

    // 4. Effect HttpApi / HttpRouter routes
    if (matchesPrefix(pathname, apiPrefix) && options.apiLayer !== undefined) {
      if (typeof options.apiLayer === "function" || options.perRequestScope === true) {
        const reqLayer =
          typeof options.apiLayer === "function" ? options.apiLayer(env, ctx) : options.apiLayer;
        const web = buildApiWebHandler(reqLayer);
        try {
          return await web.handler(request);
        } finally {
          await web.dispose();
        }
      }
      if (cachedStaticApi === undefined) {
        cachedStaticApi = buildApiWebHandler(options.apiLayer);
      }
      return await cachedStaticApi.handler(request);
    }

    // 5. Cloudflare Workers Static Assets fallback
    const assets = options.getAssetsFetcher
      ? options.getAssetsFetcher(env)
      : resolveBinding<unknown>(env, assetsBinding);
    if (isCfFetcher(assets)) {
      return await assets.fetch(request);
    }

    return jsonResponse(404, { _tag: "NotFoundError", error: "Not Found" });
  };

  return { fetch, dispose };
}
