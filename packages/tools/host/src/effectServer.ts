import { connect } from "node:net";
import type { ServerWebSocket } from "bun";
import { logger } from "@takten/log";
import { Context, Effect, Layer, Schema, type Scope } from "effect";

import { ScopedRegistry, type DuplicateRegistrationError } from "./effectRegistry";

/** `path` is decoded; for a route ending in `/*` it is the suffix behind the prefix. */
export type EffectRouteHandler = (request: Request, path: string) => Response | Promise<Response>;

export const DEFAULT_MAX_QUEUED_WS_MESSAGES = 1024;
export const DEFAULT_MAX_QUEUED_WS_BYTES = 16 * 1024 * 1024;
export const WS_CLOSE_OUTBOX_OVERFLOW = 1009;

const EffectSocketUpgradeTypeId: unique symbol = Symbol.for(
  "@takten/tools-host/EffectSocketUpgrade",
);

export interface EffectSocketUpgrade<T> {
  readonly [EffectSocketUpgradeTypeId]: true;
  readonly data: T;
  /** Dynamic `Sec-WebSocket-Protocol` echoed on 101 upgrade (`undefined` omits the header). */
  readonly protocol?: string | undefined;
}

/** Wraps socket connection data with per-connection `Sec-WebSocket-Protocol` negotiation options. */
export const acceptSocketUpgrade = <T>(
  data: T,
  options?: { readonly protocol?: string | undefined },
): EffectSocketUpgrade<T> => ({
  [EffectSocketUpgradeTypeId]: true,
  data,
  ...(options !== undefined && "protocol" in options ? { protocol: options.protocol } : {}),
});

function isEffectSocketUpgrade(value: unknown): value is EffectSocketUpgrade<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    EffectSocketUpgradeTypeId in value &&
    (value as { readonly [EffectSocketUpgradeTypeId]?: unknown })[EffectSocketUpgradeTypeId] ===
      true
  );
}

export interface EffectSocket<T> {
  readonly data: T;
  send(message: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
}

export interface EffectSocketHandler<T> {
  /** Subprotocol explicitly echoed on 101 upgrade when accepted by `upgrade()`. */
  readonly protocol?: string;
  /** Maximum messages buffered while socket is backpressured before failing closed (default `1024`). */
  readonly maxQueuedMessages?: number;
  /** Maximum UTF-8 / binary bytes buffered while socket is backpressured before failing closed (default `16 MiB`). */
  readonly maxQueuedBytes?: number;
  /** Accepts a connection (synchronously or asynchronously), or refuses it with a Response before upgrade. */
  upgrade(
    request: Request,
    path: string,
    signal: AbortSignal,
  ): T | EffectSocketUpgrade<T> | Response | Promise<T | EffectSocketUpgrade<T> | Response>;
  /** Called when an accepted upgrade is aborted before `open` (e.g. route scope closed or `bunServer.upgrade` failed). */
  abortUpgrade?(data: T): void;
  open?(socket: EffectSocket<T>): void;
  message?(socket: EffectSocket<T>, message: string | Uint8Array): void;
  close?(socket: EffectSocket<T>, code: number, reason: string): void;
}

export interface EffectListenOptions {
  /** `0` picks an ephemeral free port. */
  readonly port: number;
  readonly hostname: string;
}

export interface ListeningServer {
  readonly url: string;
  readonly port: number;
  readonly hostname: string;
}

/** Raised when `assertPortFreeEffect` detects another server already listening on `hostname:port`. */
export class PortInUseError extends Schema.TaggedError<PortInUseError>()("PortInUseError", {
  hostname: Schema.String,
  port: Schema.Int,
  message: Schema.String,
}) {}

/** Raised when `Bun.serve` fails to bind or start. */
export class ServerStartError extends Schema.TaggedError<ServerStartError>()("ServerStartError", {
  hostname: Schema.String,
  port: Schema.Int,
  cause: Schema.Defect(),
  message: Schema.String,
}) {}

interface HttpRouteEntry {
  readonly handle: EffectRouteHandler;
}

interface SocketRouteEntry {
  readonly handler: EffectSocketHandler<unknown>;
  readonly open: Set<Peer>;
  readonly inFlightUpgrades: Set<AbortController>;
  disposed: boolean;
}

interface Connection {
  readonly route: SocketRouteEntry;
  readonly data: unknown;
  socket?: EffectSocket<unknown>;
  onDrain?: () => void;
  onPeerClosed?: (code?: number, reason?: string) => void;
  closeFromServer?: (code?: number, reason?: string) => void;
  enterCallback?: () => void;
  leaveCallback?: () => void;
}

type Peer = ServerWebSocket<Connection>;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const WS_PROTOCOL_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Validates an HTTP token per RFC 9110 §5.6.2 / RFC 6455 §4.1 `Sec-WebSocket-Protocol`. */
export function isValidWsSubprotocolToken(token: string): boolean {
  return WS_PROTOCOL_TOKEN_RE.test(token);
}

const routeReloadingResponse = (): Response =>
  Response.json(
    { error: "route_reloading", retryAfterMs: 200 },
    {
      status: 503,
      headers: {
        "Retry-After": "1",
        "Cache-Control": "no-store",
      },
    },
  );

function safeAbortUpgrade(handler: EffectSocketHandler<unknown>, data: unknown): void {
  if (!handler.abortUpgrade) return;
  try {
    handler.abortUpgrade(data);
  } catch (error) {
    logger("host").error("Socket abortUpgrade cleanup failed: {error}", { error });
  }
}

/** Guard #4 helper: cleans up `upgradeData` and closes `peer` if route scope disposed before `open`. */
export function guardSocketOpenIfDisposed(peer: {
  readonly data: {
    readonly route: { readonly disposed: boolean; readonly handler: EffectSocketHandler<unknown> };
    readonly data: unknown;
  };
  close(code?: number, reason?: string): void;
}): boolean {
  const { route: matched, data } = peer.data;
  if (!matched.disposed) return false;
  safeAbortUpgrade(matched.handler, data);
  try {
    peer.close(1001, "the plugin was unloaded");
  } catch {
    // Ignore close errors on tearing-down sockets.
  }
  return true;
}

/**
 * Checks whether a user-chosen port is free before `Bun.serve`.
 * macOS allows two servers to bind the same port concurrently; probing via TCP connect prevents silent collisions.
 */
export function assertPortFreeEffect({
  port,
  hostname,
}: EffectListenOptions): Effect.Effect<void, PortInUseError> {
  if (port === 0) return Effect.void;
  return Effect.callback<void, PortInUseError>((resume) => {
    const socket = connect({ port, host: hostname });
    let settled = false;
    const finish = (taken: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (taken) {
        resume(
          Effect.fail(
            new PortInUseError({
              hostname,
              port,
              message: `[host] another program already listens on ${hostname}:${port}`,
            }),
          ),
        );
      } else {
        resume(Effect.void);
      }
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    return Effect.sync(() => {
      settled = true;
      socket.destroy();
    });
  });
}

function matchRoute<V>(
  routes: ScopedRegistry<string, V>,
  path: string,
): { readonly route: V; readonly rest: string } | undefined {
  const exact = routes.get(path);
  if (exact) return { route: exact, rest: path };
  for (let end = path.lastIndexOf("/"); end >= 0; end = path.lastIndexOf("/", end - 1)) {
    const route = routes.get(`${path.slice(0, end)}/*`);
    if (route) return { route, rest: path.slice(end + 1) };
    if (end === 0) break;
  }
  return undefined;
}

export interface ServerServiceShape {
  /**
   * Registers an HTTP route for the lifetime of the caller's `Scope`.
   * `path` is exact, or ends in `/*` to match everything below it (longest match wins).
   */
  readonly route: (
    path: string,
    handle: EffectRouteHandler,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /**
   * Registers a WebSocket upgrade endpoint for the lifetime of the caller's `Scope`.
   * When the scope closes, the route is unregistered first and active sockets are closed with code 1001.
   */
  readonly socket: <T>(
    path: string,
    handler: EffectSocketHandler<T>,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /**
   * Starts `Bun.serve` on `hostname:port` for the lifetime of the caller's `Scope`.
   * Checks `assertPortFreeEffect` for non-zero ports and calls `server.stop(true)` on scope close.
   */
  readonly listen: (
    options: EffectListenOptions,
  ) => Effect.Effect<ListeningServer, PortInUseError | ServerStartError, Scope.Scope>;
}

/**
 * Effect-native local HTTP and WebSocket server service.
 * Plugins register HTTP routes and WebSocket handlers in a `ScopedRegistry` at any time, including while running.
 */
export class ServerServiceKey extends Context.Service<ServerServiceKey, ServerServiceShape>()(
  "@takten/tools-host/ServerService",
) {
  static readonly layer: Layer.Layer<ServerServiceKey> = Layer.effect(
    ServerServiceKey,
    Effect.gen(function* () {
      const httpRoutes = new ScopedRegistry<string, HttpRouteEntry>("http route");
      const socketRoutes = new ScopedRegistry<string, SocketRouteEntry>("socket route");
      const activeServers = new Set<Bun.Server<Connection>>();

      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          [...activeServers],
          (server) => {
            activeServers.delete(server);
            return Effect.promise(() => server.stop(true)).pipe(Effect.ignore);
          },
          { discard: true },
        ),
      );

      const route: ServerServiceShape["route"] = (path, handle, owner = "server") =>
        httpRoutes.add(path, { handle }, owner);

      const socket: ServerServiceShape["socket"] = <T>(
        path: string,
        handler: EffectSocketHandler<T>,
        owner = "server",
      ) =>
        Effect.gen(function* () {
          const entry: SocketRouteEntry = {
            // `T` enters via `upgrade` and only exits to this same handler's callbacks.
            handler: handler as EffectSocketHandler<unknown>,
            open: new Set<Peer>(),
            inFlightUpgrades: new Set<AbortController>(),
            disposed: false,
          };
          // Registered BEFORE `socketRoutes.add` so LIFO scope close removes the route first,
          // marks `disposed = true`, aborts in-flight upgrades, then closes active peers.
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              entry.disposed = true;
              const pending = [...entry.inFlightUpgrades];
              entry.inFlightUpgrades.clear();
              for (const ac of pending) {
                try {
                  ac.abort(new Error("socket route scope closed"));
                } catch (error) {
                  logger("host").error("Failed to abort in-flight WebSocket upgrade: {error}", {
                    error,
                  });
                }
              }
              const openPeers = [...entry.open];
              entry.open.clear();
              for (const peer of openPeers) {
                try {
                  if (peer.data.closeFromServer) {
                    peer.data.closeFromServer(1001, "the plugin was unloaded");
                  } else {
                    peer.close(1001, "the plugin was unloaded");
                  }
                } catch (error) {
                  logger("host").error(
                    "Failed to close open WebSocket during scope cleanup: {error}",
                    {
                      error,
                    },
                  );
                }
              }
            }),
          );
          yield* socketRoutes.add(path, entry, owner);
        });

      const listen: ServerServiceShape["listen"] = (options) =>
        Effect.gen(function* () {
          yield* assertPortFreeEffect(options);
          const { port, hostname } = options;
          const onlyLocal = LOOPBACK.has(hostname) || hostname === "::1";

          const server = yield* Effect.acquireRelease(
            Effect.try({
              try: () => {
                const instance = Bun.serve<Connection>({
                  port,
                  hostname,
                  idleTimeout: 0,
                  development: false,
                  fetch: (request, bunServer) => {
                    let path: string;
                    let host: string;
                    try {
                      const url = new URL(request.url);
                      path = decodeURIComponent(url.pathname);
                      host = url.hostname;
                    } catch {
                      return new Response("Malformed URL", { status: 400 });
                    }
                    // Reject DNS-rebinding Host headers when bound strictly to loopback.
                    if (onlyLocal && !LOOPBACK.has(host)) {
                      return new Response(`This server does not answer for ${host}`, {
                        status: 403,
                      });
                    }
                    const isWsUpgrade =
                      request.headers
                        .get("upgrade")
                        ?.split(",")
                        .some((token) => token.trim().toLowerCase() === "websocket") === true;

                    const handleSocketRoute = (socketFound: {
                      readonly route: SocketRouteEntry;
                      readonly rest: string;
                    }): Response | undefined | Promise<Response | undefined> => {
                      const matched = socketFound.route;
                      if (matched.disposed) return routeReloadingResponse();
                      const ac = new AbortController();
                      matched.inFlightUpgrades.add(ac);
                      const onRequestAbort = () =>
                        ac.abort(request.signal.reason ?? new Error("client aborted"));
                      if (request.signal.aborted) {
                        onRequestAbort();
                      } else {
                        request.signal.addEventListener("abort", onRequestAbort, { once: true });
                      }
                      const cleanup = () => {
                        matched.inFlightUpgrades.delete(ac);
                        request.signal.removeEventListener("abort", onRequestAbort);
                      };
                      const completeUpgrade = (
                        result: unknown | EffectSocketUpgrade<unknown> | Response,
                      ): Response | undefined => {
                        if (result instanceof Response) return result;
                        const upgradeData = isEffectSocketUpgrade(result) ? result.data : result;
                        const protocol = isEffectSocketUpgrade(result)
                          ? result.protocol
                          : matched.handler.protocol;
                        if (!isWsUpgrade) {
                          safeAbortUpgrade(matched.handler, upgradeData);
                          return new Response("Expected a WebSocket", { status: 426 });
                        }
                        if (matched.disposed || ac.signal.aborted) {
                          safeAbortUpgrade(matched.handler, upgradeData);
                          return routeReloadingResponse();
                        }
                        if (protocol !== undefined && !isValidWsSubprotocolToken(protocol)) {
                          safeAbortUpgrade(matched.handler, upgradeData);
                          return Response.json(
                            { error: "invalid_ws_protocol" },
                            { status: 502, headers: { "Cache-Control": "no-store" } },
                          );
                        }
                        const headers =
                          protocol === undefined
                            ? undefined
                            : { "Sec-WebSocket-Protocol": protocol };
                        let upgraded = false;
                        try {
                          upgraded = bunServer.upgrade(request, {
                            data: { route: matched, data: upgradeData },
                            ...(headers ? { headers } : {}),
                          });
                        } catch {
                          safeAbortUpgrade(matched.handler, upgradeData);
                          return Response.json(
                            { error: "ws_upgrade_failed" },
                            { status: 502, headers: { "Cache-Control": "no-store" } },
                          );
                        }
                        if (upgraded) return undefined;
                        safeAbortUpgrade(matched.handler, upgradeData);
                        return new Response("Expected a WebSocket", { status: 426 });
                      };

                      let outcome:
                        | unknown
                        | EffectSocketUpgrade<unknown>
                        | Response
                        | Promise<unknown | EffectSocketUpgrade<unknown> | Response>;
                      try {
                        outcome = matched.handler.upgrade(request, socketFound.rest, ac.signal);
                      } catch (error) {
                        cleanup();
                        throw error;
                      }
                      if (outcome instanceof Promise) {
                        return outcome.then(
                          (resolved) => {
                            cleanup();
                            return completeUpgrade(resolved);
                          },
                          (error) => {
                            cleanup();
                            throw error;
                          },
                        );
                      }
                      cleanup();
                      return completeUpgrade(outcome);
                    };

                    if (isWsUpgrade) {
                      const socketFound = matchRoute(socketRoutes, path);
                      if (socketFound) return handleSocketRoute(socketFound);
                      const httpFallback = matchRoute(httpRoutes, path);
                      if (httpFallback) {
                        return httpFallback.route.handle(request, httpFallback.rest);
                      }
                      return new Response(`Not found: ${path}`, { status: 404 });
                    }

                    const httpFound = matchRoute(httpRoutes, path);
                    if (httpFound) {
                      return httpFound.route.handle(request, httpFound.rest);
                    }
                    const socketFallback = matchRoute(socketRoutes, path);
                    if (socketFallback) return handleSocketRoute(socketFallback);
                    return new Response(`Not found: ${path}`, { status: 404 });
                  },
                  error(error) {
                    logger("host").error("A request failed: {error}", { error });
                    return new Response(error.message, { status: 500 });
                  },
                  websocket: {
                    idleTimeout: 0,
                    perMessageDeflate: false,
                    maxPayloadLength: 16 * 1024 * 1024,
                    backpressureLimit: 16 * 1024 * 1024,
                    closeOnBackpressureLimit: false,
                    open(peer) {
                      if (guardSocketOpenIfDisposed(peer)) return;
                      const { route: matched, data } = peer.data;
                      const maxQueuedMessages = Math.max(
                        1,
                        matched.handler.maxQueuedMessages ?? DEFAULT_MAX_QUEUED_WS_MESSAGES,
                      );
                      const maxQueuedBytes = Math.max(
                        1,
                        matched.handler.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_WS_BYTES,
                      );
                      const outbox: Array<{
                        readonly payload: string | Uint8Array<ArrayBuffer>;
                        readonly byteLength: number;
                      }> = [];
                      let queuedBytes = 0;
                      let state: "ready" | "backpressured" | "closed" = "ready";
                      let closeHandlerNotified = false;
                      let callbackDepth = 0;

                      const sendDirect = (payload: string | Uint8Array<ArrayBuffer>): number =>
                        callbackDepth > 0
                          ? peer.send(payload, false)
                          : peer.cork((corked) => corked.send(payload, false));

                      let clientSocket!: EffectSocket<unknown>;

                      const terminatePeer = (opts: {
                        readonly sendCloseFrame: boolean;
                        readonly code?: number;
                        readonly reason?: string;
                      }) => {
                        state = "closed";
                        outbox.length = 0;
                        queuedBytes = 0;
                        matched.open.delete(peer);
                        if (opts.sendCloseFrame && peer.readyState === 1) {
                          try {
                            peer.close(opts.code, opts.reason);
                          } catch {
                            // Ignore close errors on tearing-down sockets.
                          }
                        }
                        if (!closeHandlerNotified && clientSocket) {
                          closeHandlerNotified = true;
                          try {
                            matched.handler.close?.(
                              clientSocket,
                              opts.code ?? 1000,
                              opts.reason ?? "",
                            );
                          } catch (error) {
                            logger("host").error("Socket close handler failed: {error}", { error });
                          }
                        }
                      };

                      const enqueueOrFailClosed = (
                        payload: string | Uint8Array<ArrayBuffer>,
                        byteLength: number,
                      ): boolean => {
                        if (
                          byteLength > maxQueuedBytes ||
                          outbox.length + 1 > maxQueuedMessages ||
                          queuedBytes + byteLength > maxQueuedBytes
                        ) {
                          terminatePeer({
                            sendCloseFrame: true,
                            code: WS_CLOSE_OUTBOX_OVERFLOW,
                            reason: "Outbound WebSocket queue limit exceeded",
                          });
                          return false;
                        }
                        outbox.push({ payload, byteLength });
                        queuedBytes += byteLength;
                        return true;
                      };

                      const flushOutbox = () => {
                        if (state !== "ready" || outbox.length === 0) return;
                        if (peer.readyState !== 1) {
                          terminatePeer({ sendCloseFrame: false });
                          return;
                        }
                        const runFlush = () => {
                          while (outbox.length > 0 && state === "ready") {
                            if (peer.readyState !== 1) {
                              terminatePeer({ sendCloseFrame: false });
                              return;
                            }
                            const head = outbox[0]!;
                            const rc = peer.send(head.payload, false);
                            if (rc === -1) {
                              outbox.shift();
                              queuedBytes -= head.byteLength;
                              state = "backpressured";
                              return;
                            }
                            if (rc === 0) {
                              if (peer.readyState !== 1) {
                                terminatePeer({ sendCloseFrame: false });
                              } else {
                                state = "backpressured";
                              }
                              return;
                            }
                            outbox.shift();
                            queuedBytes -= head.byteLength;
                          }
                        };
                        if (callbackDepth > 0) runFlush();
                        else peer.cork(() => runFlush());
                      };

                      peer.data.onDrain = () => {
                        if (state === "closed") return;
                        callbackDepth++;
                        try {
                          state = "ready";
                          flushOutbox();
                        } finally {
                          callbackDepth--;
                        }
                      };
                      peer.data.onPeerClosed = (code, reason) => {
                        terminatePeer({ sendCloseFrame: false, code, reason });
                      };
                      peer.data.closeFromServer = (code, reason) => {
                        terminatePeer({ sendCloseFrame: true, code, reason });
                      };
                      peer.data.enterCallback = () => {
                        callbackDepth++;
                      };
                      peer.data.leaveCallback = () => {
                        callbackDepth--;
                      };

                      clientSocket = {
                        data,
                        send: (message) => {
                          if (state === "closed") return;
                          if (peer.readyState !== 1) {
                            terminatePeer({ sendCloseFrame: false });
                            return;
                          }
                          const byteLength =
                            typeof message === "string"
                              ? Buffer.byteLength(message, "utf8")
                              : message.byteLength;
                          if (byteLength > maxQueuedBytes) {
                            terminatePeer({
                              sendCloseFrame: true,
                              code: WS_CLOSE_OUTBOX_OVERFLOW,
                              reason: "Outbound WebSocket frame exceeds queue byte limit",
                            });
                            return;
                          }
                          if (state === "backpressured" || outbox.length > 0) {
                            enqueueOrFailClosed(message, byteLength);
                            return;
                          }
                          const rc = sendDirect(message);
                          if (rc === -1) {
                            state = "backpressured";
                          } else if (rc === 0) {
                            if (peer.readyState !== 1) {
                              terminatePeer({ sendCloseFrame: false });
                            } else if (enqueueOrFailClosed(message, byteLength)) {
                              state = "backpressured";
                            }
                          }
                        },
                        close: (code, reason) => {
                          terminatePeer({ sendCloseFrame: true, code, reason });
                        },
                      };
                      peer.data.socket = clientSocket;
                      matched.open.add(peer);
                      callbackDepth++;
                      try {
                        matched.handler.open?.(clientSocket);
                      } finally {
                        callbackDepth--;
                      }
                    },
                    drain(peer) {
                      peer.data.onDrain?.();
                    },
                    message({ data }, message) {
                      if (data.route.disposed || !data.socket) return;
                      data.enterCallback?.();
                      try {
                        data.route.handler.message?.(data.socket, message);
                      } finally {
                        data.leaveCallback?.();
                      }
                    },
                    close(peer, code, reason) {
                      if (peer.data.onPeerClosed) {
                        peer.data.onPeerClosed(code, reason);
                        return;
                      }
                      const { route: matched, socket: clientSocket } = peer.data;
                      matched.open.delete(peer);
                      if (clientSocket) {
                        try {
                          matched.handler.close?.(clientSocket, code, reason);
                        } catch (error) {
                          logger("host").error("Socket close handler failed: {error}", { error });
                        }
                      }
                    },
                  },
                });
                activeServers.add(instance);
                return instance;
              },
              catch: (cause) =>
                new ServerStartError({
                  hostname,
                  port,
                  cause,
                  message: `[host] failed to listen on ${hostname}:${port}: ${cause instanceof Error ? cause.message : String(cause)}`,
                }),
            }),
            (instance) =>
              Effect.suspend(() => {
                if (!activeServers.delete(instance)) return Effect.void;
                return Effect.promise(() => instance.stop(true)).pipe(Effect.ignore);
              }),
          );

          return {
            url: server.url.href,
            port: server.port ?? port,
            hostname: server.hostname ?? hostname,
          };
        });

      return ServerServiceKey.of({
        route,
        socket,
        listen,
      });
    }),
  );
}
