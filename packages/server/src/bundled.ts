import { logger } from "@takten/log";
import type { PeerAuth } from "@takten/net";
import { Cause, Deferred, Effect, FiberSet, Layer, Predicate, type Scope } from "effect";
import { HttpRouter, HttpServer } from "effect/http";

import type { DbPoolHealthService } from "./db/bunSqlClient";
import {
  createServerReadiness,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_PARAM_LENGTH,
  healthRoutesLayer,
  maxBodySizeMiddleware,
  NoStoreMiddleware,
  type ServerLifecycle,
  type ServerReadinessApi,
} from "./http";
import {
  createRoomManager,
  type RoomHostMode,
  type RoomManagerApi,
  type RoomManagerOptions,
  type RoomModeOf,
} from "./roomManager";
import { matchRoomRoutePath } from "./roomRuntime";
import type { SettleReason } from "./roomState";
import type { BunRpcSocketLike, BunRpcWsData, TaktenRpcServerHandle } from "./rpc";
import { createStaticAssetHandler, type StaticRootInvalidError } from "./static";
import { extractTicketFromUpgrade } from "./tickets";
import { ServerWsTransport, type ServerRoomTransport } from "./wsTransport";

const log = logger("server");

export const DEFAULT_WS_MAX_PAYLOAD_LENGTH = 64 * 1024;
export const DEFAULT_WS_BACKPRESSURE_LIMIT = 256 * 1024;
export const DEFAULT_WS_IDLE_TIMEOUT_SECONDS = 60;

export interface WsServerLimits {
  /** Max single WebSocket frame size in bytes (default `64 KiB`). */
  readonly maxPayloadLength?: number;
  /** Backpressure cap in bytes before closing slow connections (default `256 KiB`). */
  readonly backpressureLimit?: number;
  /** Close connection immediately when `backpressureLimit` is reached (default `true`). */
  readonly closeOnBackpressureLimit?: boolean;
  /** Idle timeout in seconds (default `60`). */
  readonly idleTimeout?: number;
}

export type BundledApiLayer = Layer.Layer<
  never,
  never,
  HttpRouter.HttpRouter | Layer.Success<typeof HttpServer.layerServices>
>;

export interface BundledServerOptions {
  /** Opt in when the project serves authenticated room admission and recovery. */
  readonly pairedDevelopment?: boolean;
  /** Bind address (default `"127.0.0.1"`). */
  readonly hostname?: string;
  /** Listen port (default `0` for ephemeral OS port). */
  readonly port?: number;
  /** Optional HTTP router layer (e.g. `HttpApiBuilder.layer(MyApi).pipe(...)`). */
  readonly apiLayer?: BundledApiLayer;
  /** Optional V2 `TaktenRpcServerHandle` mounted at `rpcPath` (default `"/rpc"`). */
  readonly rpcServer?: TaktenRpcServerHandle;
  /** Path for V2 RPC WebSocket upgrades and HTTP unary POSTs (default `"/rpc"`). */
  readonly rpcPath?: string;
  /** Optional static build directory (e.g. `dist/web`) served with hardened traversal protection and SPA fallback. */
  readonly staticDir?: string | URL;
  /** Route prefixes excluded from `staticDir` SPA fallback (default `["/api", "/rpc", "/healthz", "/readyz"]`). */
  readonly apiPathPrefixes?: readonly string[];
  /** Optional DB pool health probe integrated into `/readyz`. */
  readonly dbPoolHealth?: DbPoolHealthService;
  /** Room manager configuration (or pre-built `RoomManagerApi`). */
  readonly rooms: RoomManagerOptions | RoomManagerApi;
  /** Maximum streaming HTTP body bytes (default `256 KiB`). */
  readonly maxBodyBytes?: number;
  /** Prefix for WebSocket room upgrades (`<prefix>/:roomId/ws`, default `"/rooms"`). */
  readonly wsPathPrefix?: string;
  /** Native Bun WebSocket backpressure & payload limits. */
  readonly wsLimits?: WsServerLimits;
  /** Attach `SIGTERM` / `SIGINT` listeners that trigger `drain()` (default `false`). */
  readonly installSignalHandlers?: boolean;
}

type BundledMode<R extends BundledServerOptions["rooms"]> =
  R extends RoomManagerApi<infer M> ? M : R extends RoomManagerOptions ? RoomModeOf<R> : never;

export interface BundledServer<M extends RoomHostMode = RoomHostMode> {
  readonly url: string;
  readonly port: number;
  readonly hostname: string;
  readonly readiness: ServerReadinessApi;
  readonly rooms: RoomManagerApi<M>;
  /** Returns the WebSocket URL (`ws://...`) for a room without embedding any ticket. */
  readonly wsUrl: (roomId: string) => string;
  /** Direct web handler for `/api/*`, `/rpc`, `/healthz`, `/readyz`, and optional `staticDir` (useful for zero-port inspection). */
  readonly webHandler: (request: Request) => Promise<Response>;
  /** Marks `/readyz` as `503`, drains all rooms cleanly, and stops listening. Re-entrant and interruption-safe. */
  readonly drain: (reason?: SettleReason) => Effect.Effect<void>;
}

type WsSocketData =
  | {
      readonly kind: "room";
      readonly roomId: string;
      readonly auth: PeerAuth;
      readonly transport: ServerRoomTransport;
    }
  | BunRpcWsData;

function isRoomManagerApi(value: RoomManagerOptions | RoomManagerApi): value is RoomManagerApi {
  return "acceptWsUpgrade" in value && typeof value.acceptWsUpgrade === "function";
}

function isApiPlanePath(pathname: string, prefixes: readonly string[]): boolean {
  for (const rawPrefix of prefixes) {
    const p = rawPrefix.endsWith("/") && rawPrefix.length > 1 ? rawPrefix.slice(0, -1) : rawPrefix;
    if (pathname === p || pathname.startsWith(`${p}/`)) {
      return true;
    }
  }
  return false;
}

function extractRawPathnameFromRequestUrl(rawUrl: string): string | undefined {
  // Preserve raw percent-encoding before URL normalization collapses `..` segments!
  const schemeIdx = rawUrl.indexOf("://");
  const pathStart =
    schemeIdx === -1 ? (rawUrl.startsWith("/") ? 0 : -1) : rawUrl.indexOf("/", schemeIdx + 3);
  if (pathStart === -1) {
    return "/";
  }
  const qIdx = rawUrl.indexOf("?", pathStart);
  const hIdx = rawUrl.indexOf("#", pathStart);
  let end = rawUrl.length;
  if (qIdx !== -1 && qIdx < end) end = qIdx;
  if (hIdx !== -1 && hIdx < end) end = hIdx;
  return rawUrl.slice(pathStart, end) || "/";
}

function jsonErrorResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Starts a Bundled single-process, single-port server hosting Effect `HttpApi` + `/healthz` +
 * `/readyz` (via `HttpRouter.toWebHandler`), optional V2 `effect/rpc` (`/rpc`), optional hardened
 * static SPA assets (`staticDir`), and native `Bun.serve` WebSocket rooms (`/rooms/:roomId/ws`),
 * managed cleanly by Effect `Scope` and an explicit `ServerLifecycle` state machine.
 */
export function createBundledServer<O extends BundledServerOptions>(
  options: O,
): Effect.Effect<
  BundledServer<BundledMode<O["rooms"]>>,
  O["staticDir"] extends string | URL ? StaticRootInvalidError : never,
  Scope.Scope
> {
  return Effect.gen(function* () {
    const hostname = options.hostname ?? "127.0.0.1";
    const port = options.port ?? 0;
    const generation =
      options.pairedDevelopment &&
      process.env.TAKTEN_DEV === "1" &&
      process.env.TAKTEN_ROOM_PEERS === "2"
        ? process.env.TAKTEN_DEV_GENERATION
        : undefined;
    let devOrigin: string | undefined;
    if (generation && process.send) {
      const acceptOrigin = (message: unknown) => {
        if (
          !Predicate.isReadonlyObject(message) ||
          message.type !== "takten:dev-origin" ||
          message.generation !== generation ||
          typeof message.origin !== "string"
        )
          return;
        const url = URL.parse(message.origin);
        if (
          !url ||
          url.protocol !== "http:" ||
          !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
          url.origin !== message.origin ||
          url.port === "0"
        )
          return;
        devOrigin = url.origin;
        process.send?.({ type: "takten:dev-origin-ack", generation, origin: devOrigin });
      };
      process.on("message", acceptOrigin);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.off("message", acceptOrigin);
        }),
      );
    }
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const wsPathPrefix = options.wsPathPrefix ?? "/rooms";
    const rpcPath = options.rpcPath ?? "/rpc";
    const apiPathPrefixes = options.apiPathPrefixes ?? [
      "/api",
      rpcPath,
      wsPathPrefix,
      "/healthz",
      "/readyz",
    ];

    const staticHandler =
      options.staticDir !== undefined
        ? yield* Effect.try({
            try: () => createStaticAssetHandler({ staticDir: options.staticDir! }),
            catch: (err) => err as StaticRootInvalidError,
          })
        : undefined;

    const readiness = createServerReadiness(
      options.dbPoolHealth !== undefined ? { dbPoolHealth: options.dbPoolHealth } : undefined,
    );
    const rooms = isRoomManagerApi(options.rooms)
      ? options.rooms
      : yield* createRoomManager(options.rooms);

    const baseRoutes = Layer.mergeAll(
      healthRoutesLayer(readiness),
      NoStoreMiddleware,
      maxBodySizeMiddleware(maxBodyBytes),
    );
    const mergedRoutes = options.apiLayer
      ? Layer.mergeAll(baseRoutes, options.apiLayer)
      : baseRoutes;
    const fullHttpLayer = mergedRoutes.pipe(Layer.provideMerge(HttpServer.layerServices));
    // Build every route before binding the port. The Effect handler's dispose is
    // idempotent, so the scope also covers startup failures before drain exists.
    const http = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(fullHttpLayer, {
          routerConfig: { maxParamLength: DEFAULT_MAX_PARAM_LENGTH },
        }),
      ),
      (handler) => Effect.promise(handler.dispose),
    );
    yield* Effect.promise(http.ready);

    const unifiedHttpHandler = async (request: Request): Promise<Response> => {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(request.url);
      } catch {
        return jsonErrorResponse(400, { _tag: "BadRequestError", error: "invalid request URL" });
      }
      const rawPathname = extractRawPathnameFromRequestUrl(request.url) ?? parsedUrl.pathname;

      if (options.rpcServer !== undefined && parsedUrl.pathname === rpcPath) {
        return await options.rpcServer.handleHttpRpcRequest(request);
      }

      if (staticHandler !== undefined && !isApiPlanePath(parsedUrl.pathname, apiPathPrefixes)) {
        return await staticHandler.handle(request, rawPathname);
      }

      return await http.handler(request);
    };

    const wsLimits = options.wsLimits ?? {};
    const bunServer = Bun.serve<WsSocketData>({
      hostname,
      port,
      development: process.env.NODE_ENV !== "production",
      fetch(request, server) {
        let pathname: string;
        try {
          pathname = new URL(request.url).pathname;
        } catch {
          return jsonErrorResponse(400, { _tag: "BadRequestError", error: "invalid request URL" });
        }

        // 1. V2 RPC WebSocket upgrade (when `upgrade: websocket` header present on `rpcPath`)
        if (
          options.rpcServer !== undefined &&
          pathname === rpcPath &&
          request.headers.get("upgrade")?.toLowerCase() === "websocket"
        ) {
          const ip = server.requestIP(request)?.address ?? "127.0.0.1";
          return options.rpcServer.upgradeWebSocket(request, server, ip);
        }

        // 2. Authoritative room WebSocket upgrade (`/rooms/:roomId` or `/rooms/:roomId/ws`)
        const roomId = matchRoomRoutePath(pathname, wsPathPrefix);
        if (roomId !== undefined) {
          if (
            request.method !== "GET" ||
            request.headers.get("upgrade")?.toLowerCase() !== "websocket"
          )
            return jsonErrorResponse(426, { error: "WebSocket upgrade required" });
          const { ticket, acceptedProtocol } = extractTicketFromUpgrade(request);
          if (!ticket) {
            log.warn("ws upgrade rejected: missing ticket", {
              roomId,
              pathname,
            });
            return jsonErrorResponse(401, {
              _tag: "TicketError",
              reason: "malformed",
              detail: "missing join ticket",
            });
          }

          if (
            generation &&
            (!devOrigin ||
              request.headers.get("origin") !== devOrigin ||
              acceptedProtocol !== "takten.v1")
          )
            return jsonErrorResponse(403, { error: "invalid room origin or protocol" });
          const admission = rooms.acceptWsUpgrade(roomId, ticket);
          if (!admission.ok) {
            log.warn("ws upgrade rejected", {
              roomId,
              pathname,
              status: admission.status,
              reason: admission.error._tag,
            });
            return jsonErrorResponse(admission.status, {
              _tag: admission.error._tag,
              detail: "room admission rejected",
            });
          }

          let upgraded = false;
          try {
            upgraded = server.upgrade(request, {
              data: {
                kind: "room",
                roomId: admission.roomId,
                auth: admission.auth,
                transport: admission.transport,
              },
              ...(acceptedProtocol !== undefined && {
                headers: {
                  "Sec-WebSocket-Protocol": acceptedProtocol,
                  ...(devOrigin && {
                    "X-Takten-Room-Admission": encodeURIComponent(
                      JSON.stringify({
                        subjectId: admission.auth.playerId,
                        roomId,
                        roomIncarnation: rooms.getRoom(roomId)?.roomInstanceId,
                        seat: admission.auth.seat,
                      }),
                    ),
                  }),
                },
              }),
            });
          } finally {
            if (!upgraded) rooms.releasePendingUpgrade(roomId, admission.auth);
          }
          if (!upgraded) {
            return jsonErrorResponse(400, {
              _tag: "BadRequestError",
              error: "WebSocket upgrade failed",
            });
          }
          return undefined;
        }

        return unifiedHttpHandler(request);
      },
      websocket: {
        maxPayloadLength: wsLimits.maxPayloadLength ?? DEFAULT_WS_MAX_PAYLOAD_LENGTH,
        backpressureLimit: wsLimits.backpressureLimit ?? DEFAULT_WS_BACKPRESSURE_LIMIT,
        closeOnBackpressureLimit: wsLimits.closeOnBackpressureLimit ?? true,
        idleTimeout: wsLimits.idleTimeout ?? DEFAULT_WS_IDLE_TIMEOUT_SECONDS,
        open(ws) {
          if (ws.data.kind === "takten-rpc-ws") {
            options.rpcServer?.wsHandlers.open(ws as unknown as BunRpcSocketLike);
            return;
          }
          if (ws.data.transport instanceof ServerWsTransport) {
            ws.data.transport.attachSocket(ws, ws.data.auth);
          }
        },
        message(ws, data) {
          if (ws.data.kind === "takten-rpc-ws") {
            const payload =
              typeof data === "string"
                ? data
                : data instanceof Uint8Array
                  ? data
                  : new Uint8Array(data);
            options.rpcServer?.wsHandlers.message(ws as unknown as BunRpcSocketLike, payload);
            return;
          }
          if (ws.data.transport instanceof ServerWsTransport) {
            ws.data.transport.handleMessage(ws, data);
          }
        },
        close(ws, code, reason) {
          if (ws.data.kind === "takten-rpc-ws") {
            options.rpcServer?.wsHandlers.close(ws as unknown as BunRpcSocketLike, code, reason);
            return;
          }
          if (ws.data.transport instanceof ServerWsTransport) {
            ws.data.transport.handleClose(ws, code, reason);
          }
        },
      },
    });

    const drainDeferred = yield* Deferred.make<void>();
    // Explicit ServerLifecycle state machine: "serving" -> "draining" -> "stopped"
    let lifecycle: ServerLifecycle = "serving";

    const executeDrain = (reason: SettleReason): Effect.Effect<void> =>
      Effect.gen(function* () {
        readiness.markDraining();
        yield* rooms.drain(reason);
        if (lifecycle !== "stopped") {
          lifecycle = "stopped";
          readiness.markStopped();
          yield* Effect.promise(() => bunServer.stop(true));
          yield* Effect.promise(http.dispose);
        }
      }).pipe(
        Effect.ensuring(Deferred.succeed(drainDeferred, undefined)),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            log.error("bundled server drain failed", { error: Cause.pretty(cause) });
          }),
        ),
      );

    const drain: BundledServer["drain"] = (reason = "server_drain") =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (lifecycle === "serving") {
            lifecycle = "draining";
            readiness.markDraining();
            yield* Effect.forkDetach(executeDrain(reason));
          }
          return yield* restore(Deferred.await(drainDeferred));
        }),
      );

    // A room can initiate drain independently of a process signal.
    yield* Effect.forkScoped(rooms.drainStarted.pipe(Effect.flatMap(drain)));

    if (options.installSignalHandlers) {
      const runBg = yield* FiberSet.makeRuntime();
      const onSignal = () => {
        runBg(
          drain("server_drain").pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                log.error("graceful signal drain failed", { error: Cause.pretty(cause) });
              }),
            ),
          ),
        );
      };
      process.on("SIGTERM", onSignal);
      process.on("SIGINT", onSignal);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.off("SIGTERM", onSignal);
          process.off("SIGINT", onSignal);
        }),
      );
    }

    yield* Effect.addFinalizer(() =>
      drain("server_drain").pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            log.error("bundled server finalizer drain failed", { error: Cause.pretty(cause) });
          }),
        ),
      ),
    );

    const boundPort = bunServer.port ?? port;
    const baseUrl = `http://${hostname}:${boundPort}`;
    const normalizedPrefix = wsPathPrefix.endsWith("/") ? wsPathPrefix.slice(0, -1) : wsPathPrefix;

    return {
      url: baseUrl,
      port: boundPort,
      hostname,
      readiness,
      rooms,
      wsUrl: (roomId: string) =>
        `${devOrigin?.replace(/^http/, "ws") ?? "ws://" + hostname + ":" + boundPort}${normalizedPrefix}/${encodeURIComponent(roomId)}/ws`,
      webHandler: unifiedHttpHandler,
      drain,
    };
  }) as any;
}
