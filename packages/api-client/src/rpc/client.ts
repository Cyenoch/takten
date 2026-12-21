import { Platform } from "@takten/platform";
import {
  Context,
  Deferred,
  type Duration,
  Effect,
  Exit,
  Layer,
  type Schedule,
  Scope,
  Stream,
} from "effect";
import {
  type Rpc,
  RpcClient,
  RpcClientError,
  type RpcGroup,
  RpcSchema,
  RpcSerialization,
} from "effect/rpc";
import type { Socket } from "effect/socket";

import { type SingleFlightTokenManager, wrapClientWithReactiveRefresh } from "./auth";
import { type PlatformRpcHttpOptions, makePlatformRpcHttpProtocol } from "./httpProtocol";
import { type PlatformRpcSocketOptions, layerPlatformRpcSocket } from "./socket";

export const DEFAULT_CLIENT_MAX_FRAME_BYTES = 1_048_576;
export const DEFAULT_WS_FALLBACK_OPEN_FAILURE_THRESHOLD = 3;

export interface RpcSerializationOptions {
  readonly format?: "binary" | "json";
  readonly maxFrameSize?: number;
}

export function rpcSerializationLayer(
  options: RpcSerializationOptions = {},
): Layer.Layer<RpcSerialization.RpcSerialization> {
  if (options.format === "json") {
    return RpcSerialization.layerJson;
  }
  return RpcSerialization.layerSchemaBinary({
    maxFrameSize: options.maxFrameSize ?? DEFAULT_CLIENT_MAX_FRAME_BYTES,
  });
}

export interface PlatformRpcSocketProtocolOptions extends PlatformRpcSocketOptions {
  readonly url: string | Effect.Effect<string>;
  readonly format?: "binary" | "json";
  readonly maxFrameSize?: number;
  readonly pingInterval?: Duration.Input;
  readonly pingTimeout?: Duration.Input;
  readonly retryTransientErrors?: boolean;
  readonly retryPolicy?: Schedule.Schedule<any, Socket.SocketError>;
  readonly onTransientError?: (error: RpcClientError.RpcClientError) => Effect.Effect<void>;
  readonly onPingTimeout?: Effect.Effect<void>;
}

/**
 * Full-stack `RpcClient.Protocol` layer over `@takten/platform`'s `connectSocket`
 * using `SchemaBinary` by default (or `json` when configured).
 */
export function layerPlatformRpcSocketProtocol(
  options: PlatformRpcSocketProtocolOptions,
): Layer.Layer<RpcClient.Protocol, never, Platform> {
  const socketLayer = layerPlatformRpcSocket(options.url, options);
  const serLayer = rpcSerializationLayer({
    ...(options.format !== undefined && { format: options.format }),
    ...(options.maxFrameSize !== undefined && { maxFrameSize: options.maxFrameSize }),
  });
  return RpcClient.layerProtocolSocket({
    ...(options.pingInterval !== undefined && { pingInterval: options.pingInterval }),
    ...(options.pingTimeout !== undefined && { pingTimeout: options.pingTimeout }),
    ...(options.retryTransientErrors !== undefined && {
      retryTransientErrors: options.retryTransientErrors,
    }),
    ...(options.retryPolicy !== undefined && { retryPolicy: options.retryPolicy }),
    ...(options.onTransientError !== undefined && { onTransientError: options.onTransientError }),
    ...(options.onPingTimeout !== undefined && { onPingTimeout: options.onPingTimeout }),
  }).pipe(Layer.provide(Layer.merge(socketLayer, serLayer)));
}

export type ManagedTransportMode = "ws" | "switching" | "http_fallback";

interface WsSessionMeta {
  everOpened: boolean;
  degradeTriggered: boolean;
  readonly settledSignal: Deferred.Deferred<void>;
  readonly degradeSignal: Deferred.Deferred<void>;
}

type TransportState<Client> =
  | {
      readonly _tag: "ws";
      readonly wsScope: Scope.Closeable;
      readonly client: Client;
      readonly meta: WsSessionMeta;
    }
  | {
      readonly _tag: "switching";
    }
  | {
      readonly _tag: "http_fallback";
      readonly httpScope: Scope.Closeable;
      readonly client: Client;
    };

export interface ManagedRpcClientOptions<ERefresh = never> {
  readonly wsUrl: string | Effect.Effect<string>;
  readonly httpUrl: string;
  readonly wsOptions?: Omit<PlatformRpcSocketProtocolOptions, "url">;
  readonly httpOptions?: Omit<PlatformRpcHttpOptions, "url">;
  /** Consecutive WebSocket open failures before degrading unary RPCs to HTTP (default `3`). */
  readonly maxConsecutiveOpenFailures?: number;
  readonly tokenManager?: SingleFlightTokenManager<ERefresh>;
  readonly onDegradeToHttp?: (openFailures: number) => void;
}

export interface ManagedRpcClientHandle<Rpcs extends Rpc.Any> {
  readonly client: RpcClient.RpcClient<Rpcs, RpcClientError.RpcClientError>;
  readonly getMode: () => ManagedTransportMode;
  readonly degradeToHttpNow: Effect.Effect<void>;
  readonly recoverWebSocket: Effect.Effect<void>;
}

/**
 * Creates a managed `RpcClient` that runs over WebSocket (`SchemaBinary` default) and
 * degrades cleanly to unary HTTP (`RpcSerialization.json`) after `maxConsecutiveOpenFailures` (`3`)
 * consecutive WebSocket open failures:
 * - Closes the active WebSocket `Scope` FIRST before activating HTTP fallback so background socket retries stop immediately;
 * - Fails streaming RPCs explicitly while degraded to HTTP unary mode instead of hanging.
 */
export const createManagedRpcClient = <Rpcs extends Rpc.Any, ERefresh = never>(
  group: RpcGroup.RpcGroup<Rpcs>,
  options: ManagedRpcClientOptions<ERefresh>,
): Effect.Effect<
  ManagedRpcClientHandle<Rpcs>,
  never,
  Platform | Rpc.MiddlewareClient<Rpcs> | Scope.Scope
> =>
  Effect.gen(function* () {
    const outerScope = yield* Scope.Scope;
    const baseContext = yield* Effect.context<Platform | Rpc.MiddlewareClient<Rpcs>>();
    const threshold =
      options.maxConsecutiveOpenFailures ?? DEFAULT_WS_FALLBACK_OPEN_FAILURE_THRESHOLD;

    type RawClient = RpcClient.RpcClient<Rpcs, RpcClientError.RpcClientError>;
    let state: TransportState<RawClient> = { _tag: "switching" };
    let transitionDeferred: Deferred.Deferred<void> | undefined;
    let closed = false;

    const readState = (): TransportState<RawClient> => state;

    const awaitSettledState: Effect.Effect<void> = Effect.gen(function* () {
      while (state._tag === "switching" && transitionDeferred !== undefined && !closed) {
        yield* Deferred.await(transitionDeferred);
      }
    });

    const buildHttpFallbackState = Effect.gen(function* () {
      const httpScope = yield* Scope.make();
      const httpProtocol = yield* Scope.provide(
        makePlatformRpcHttpProtocol({
          url: options.httpUrl,
          ...options.httpOptions,
        }).pipe(Effect.provideContext(baseContext)),
        httpScope,
      );
      const rawHttpClient = yield* Scope.provide(
        RpcClient.make(group).pipe(
          Effect.provideContext(Context.add(baseContext, RpcClient.Protocol, httpProtocol)),
        ),
        httpScope,
      );
      const client =
        options.tokenManager !== undefined
          ? wrapClientWithReactiveRefresh(group, rawHttpClient as any, options.tokenManager)
          : rawHttpClient;
      return {
        _tag: "http_fallback" as const,
        httpScope,
        client: client as RawClient,
      };
    });

    const degradeToHttpNow: Effect.Effect<void> = Effect.uninterruptible(
      Effect.gen(function* () {
        yield* awaitSettledState;
        if (closed || state._tag !== "ws") {
          return;
        }
        const prevWsScope = state.wsScope;
        const nextTransition = Deferred.makeUnsafe<void>();
        transitionDeferred = nextTransition;
        state = { _tag: "switching" };
        yield* Effect.ensuring(
          Effect.gen(function* () {
            // Close WebSocket Scope FIRST so runaway reconnect loops and dangling readers stop immediately!
            yield* Scope.close(prevWsScope, Exit.void);
            if (closed) {
              return;
            }
            const nextHttpState = yield* buildHttpFallbackState;
            if (closed) {
              yield* Scope.close(nextHttpState.httpScope, Exit.void);
              return;
            }
            state = nextHttpState;
          }),
          Effect.sync(() => {
            if (transitionDeferred === nextTransition) {
              transitionDeferred = undefined;
            }
            Deferred.doneUnsafe(nextTransition, Exit.void);
          }),
        );
      }),
    );

    const buildWsState = Effect.gen(function* () {
      const wsScope = yield* Scope.make();
      const meta: WsSessionMeta = {
        everOpened: false,
        degradeTriggered: false,
        settledSignal: Deferred.makeUnsafe<void>(),
        degradeSignal: Deferred.makeUnsafe<void>(),
      };

      // Wake any waiters and exit the idle degrade watcher cleanly when this WS scope closes.
      yield* Scope.addFinalizer(
        wsScope,
        Effect.sync(() => {
          Deferred.doneUnsafe(meta.settledSignal, Exit.void);
          Deferred.doneUnsafe(meta.degradeSignal, Exit.void);
        }),
      );

      const wsProtocolLayer = layerPlatformRpcSocketProtocol({
        url: options.wsUrl,
        ...options.wsOptions,
        onOpenSuccess: (gen) => {
          meta.everOpened = true;
          Deferred.doneUnsafe(meta.settledSignal, Exit.void);
          options.wsOptions?.onOpenSuccess?.(gen);
        },
        onOpenFailure: (count, err) => {
          options.wsOptions?.onOpenFailure?.(count, err);
          if (
            count >= threshold &&
            !meta.degradeTriggered &&
            state._tag === "ws" &&
            state.meta === meta
          ) {
            meta.degradeTriggered = true;
            Deferred.doneUnsafe(meta.settledSignal, Exit.void);
            Deferred.doneUnsafe(meta.degradeSignal, Exit.void);
            options.onDegradeToHttp?.(count);
          }
        },
      });

      const protoCtx = yield* Layer.buildWithScope(wsProtocolLayer, wsScope).pipe(
        Effect.provideContext(baseContext),
      );
      const rawWsClient = yield* Scope.provide(
        RpcClient.make(group).pipe(Effect.provideContext(Context.merge(baseContext, protoCtx))),
        wsScope,
      );
      const client =
        options.tokenManager !== undefined
          ? wrapClientWithReactiveRefresh(group, rawWsClient as any, options.tokenManager)
          : rawWsClient;

      // Execute degradation promptly even when idle so WS reconnect loops terminate immediately.
      yield* Effect.gen(function* () {
        yield* Deferred.await(meta.degradeSignal);
        if (!closed && meta.degradeTriggered && state._tag === "ws" && state.meta === meta) {
          yield* degradeToHttpNow;
        }
      }).pipe(Effect.forkIn(outerScope, { startImmediately: true }));

      return {
        _tag: "ws" as const,
        wsScope,
        client: client as RawClient,
        meta,
      };
    });

    const recoverWebSocket: Effect.Effect<void> = Effect.uninterruptible(
      Effect.gen(function* () {
        yield* awaitSettledState;
        if (closed || state._tag !== "http_fallback") {
          return;
        }
        const prevHttpScope = state.httpScope;
        const nextTransition = Deferred.makeUnsafe<void>();
        transitionDeferred = nextTransition;
        state = { _tag: "switching" };
        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Scope.close(prevHttpScope, Exit.void);
            if (closed) {
              return;
            }
            const nextWsState = yield* buildWsState;
            if (closed) {
              yield* Scope.close(nextWsState.wsScope, Exit.void);
              return;
            }
            state = nextWsState;
          }),
          Effect.sync(() => {
            if (transitionDeferred === nextTransition) {
              transitionDeferred = undefined;
            }
            Deferred.doneUnsafe(nextTransition, Exit.void);
          }),
        );
      }),
    );

    state = yield* buildWsState;

    yield* Scope.addFinalizer(
      outerScope,
      Effect.gen(function* () {
        closed = true;
        yield* awaitSettledState;
        const cur = state;
        state = { _tag: "switching" };
        if (cur._tag === "ws") {
          yield* Scope.close(cur.wsScope, Exit.void);
        } else if (cur._tag === "http_fallback") {
          yield* Scope.close(cur.httpScope, Exit.void);
        }
      }),
    );

    const settleTransport: Effect.Effect<void> = Effect.gen(function* () {
      yield* awaitSettledState;
      const cur = readState();
      if (cur._tag === "ws" && cur.meta.degradeTriggered) {
        yield* degradeToHttpNow;
        yield* awaitSettledState;
      }
    });

    const proxyClient: Record<string, unknown> = {};
    for (const [tag, rpc] of group.requests.entries()) {
      const isStream = RpcSchema.isStreamSchema((rpc as unknown as Rpc.AnyWithProps).successSchema);
      if (isStream) {
        proxyClient[tag] = (payload: unknown, callOpts?: unknown) =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* settleTransport;
              const cur = readState();
              if (cur._tag !== "ws") {
                return Stream.fail(
                  new RpcClientError.RpcClientError({
                    reason: new RpcClientError.RpcClientDefect({
                      message: closed
                        ? "RPC client is closed"
                        : "Streaming RPC is unavailable while degraded to HTTP unary fallback",
                      cause: undefined,
                    }),
                  }),
                );
              }
              return (
                cur.client as unknown as Record<
                  string,
                  (...a: ReadonlyArray<unknown>) => Stream.Stream<any, any>
                >
              )[tag]!(payload, callOpts);
            }),
          );
      } else {
        proxyClient[tag] = (payload: unknown, callOpts?: unknown) =>
          Effect.gen(function* () {
            yield* settleTransport;
            const cur = readState();
            if (cur._tag === "ws") {
              const wsMeta = cur.meta;
              const wasEverOpenedBeforeCall = wsMeta.everOpened;
              const wsExit = yield* Effect.exit(
                (
                  cur.client as unknown as Record<
                    string,
                    (...a: ReadonlyArray<unknown>) => Effect.Effect<any, any>
                  >
                )[tag]!(payload, callOpts),
              );
              if (Exit.isSuccess(wsExit)) {
                return wsExit.value;
              }
              if (!wsMeta.everOpened && !wsMeta.degradeTriggered) {
                yield* Effect.ignore(
                  Effect.timeoutOption(Deferred.await(wsMeta.settledSignal), "10 seconds"),
                );
              }
              if (wsMeta.degradeTriggered) {
                yield* degradeToHttpNow;
                yield* awaitSettledState;
                // ONLY auto-replay over HTTP when WS never opened (`!wsMeta.everOpened`):
                // once a WS connection has ever opened, an in-flight unary call may already have
                // transmitted a mutating write before disconnecting, so degrade without replaying!
                if (!wasEverOpenedBeforeCall && !wsMeta.everOpened) {
                  const afterDegrade = readState();
                  if (afterDegrade._tag === "http_fallback") {
                    return yield* (
                      afterDegrade.client as unknown as Record<
                        string,
                        (...a: ReadonlyArray<unknown>) => Effect.Effect<any, any>
                      >
                    )[tag]!(payload, callOpts);
                  }
                }
              }
              return yield* Exit.failCause(wsExit.cause);
            }
            if (cur._tag === "http_fallback") {
              return yield* (
                cur.client as unknown as Record<
                  string,
                  (...a: ReadonlyArray<unknown>) => Effect.Effect<any, any>
                >
              )[tag]!(payload, callOpts);
            }
            return yield* Effect.fail(
              new RpcClientError.RpcClientError({
                reason: new RpcClientError.RpcClientDefect({
                  message: closed ? "RPC client is closed" : "RPC transport is unavailable",
                  cause: undefined,
                }),
              }),
            );
          });
      }
    }

    return {
      client: proxyClient as RawClient,
      getMode: () => state._tag,
      degradeToHttpNow,
      recoverWebSocket,
    };
  });
