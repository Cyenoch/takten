import { Context, Deferred, Effect, Exit, Fiber, FiberSet, Layer, Queue, Scope } from "effect";
import {
  type Rpc,
  type RpcGroup,
  type RpcMessage,
  RpcSchema,
  RpcSerialization,
  RpcServer,
} from "effect/rpc";

import {
  type ConnBudgetOptions,
  type ConnBudgetService,
  WorkBudget,
  type WorkBudgetOptions,
  type WorkBudgetService,
  createConnBudget,
  createWorkBudget,
} from "./budgets";
import {
  type ActiveRpcRequestInstance,
  AdmissionRpc,
  CurrentClientAuthHooks,
  CurrentDispatchClientId,
  CurrentRpcRequestInstance,
  CurrentStreamWorkPermit,
  RpcTopologyConfigurationError,
} from "./services";
import {
  CurrentOutboundSyntheticSender,
  StreamLeaseRegistry,
  type StreamLeaseRegistryService,
  createStreamLeaseRegistry,
} from "./streamLease";
import {
  type BunRpcSocketLike,
  type BunRpcWsData,
  type ClientRequestTracker,
  makeBunWsRpcProtocol,
  schemaBinaryBoundedLayer,
  validateRawClientEnvelope,
} from "./wsProtocol";

/**
 * Startup topology assertion: verifies every RPC in `group` declares `AdmissionRpc`
 * as its outermost middleware (`mws[mws.length - 1] === AdmissionRpc`).
 */
export function assertOutermostAdmissionMiddleware<Rpcs extends Rpc.Any>(
  group: RpcGroup.RpcGroup<Rpcs>,
): void {
  for (const [tag, rpc] of group.requests.entries()) {
    const rawRpc = rpc as unknown as Rpc.AnyWithProps;
    const mws = Array.from(rawRpc.middlewares.values());
    if (mws.length === 0 || mws[mws.length - 1]?.key !== AdmissionRpc.key) {
      throw new RpcTopologyConfigurationError({
        rpcTag: tag,
        detail:
          "Every RPC must attach `.middleware(AdmissionRpc)` last so AdmissionRpc wraps all inner middlewares (such as AuthRpc) and handlers from the outside",
      });
    }
  }
}

/**
 * Recursively unwraps any `Deferred` returned by a handler/middleware before returning to `RpcServer`
 * so `RpcServer`'s untracked second-fiber `Deferred.isDeferred` path never triggers.
 */
const unwrapReturnedDeferred = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let current: unknown = yield* restore(effect);
      while (Deferred.isDeferred(current)) {
        current = yield* restore(Deferred.await(current as Deferred.Deferred<any, any>));
      }
      return current as A;
    }),
  );

/**
 * Outermost `AdmissionRpc` middleware Layer enforcing L3–L5 `WorkBudget` quotas
 * and recursively unwrapping returned `Deferred` values inside the request's single-ownership RAII scope.
 */
export const AdmissionRpcLive: Layer.Layer<AdmissionRpc, never, WorkBudget> = Layer.effect(
  AdmissionRpc,
  Effect.gen(function* () {
    const workBudget = yield* WorkBudget;

    return (effect, { client, rpc }) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const isStream = RpcSchema.isStreamSchema(rpc.successSchema);
          const permit = yield* restore(
            workBudget.acquireRpcPermit({
              clientId: client.id,
              isStream,
            }),
          );

          const scopeOpt = yield* Effect.serviceOption(Scope.Scope);
          const innerWithStreamBinding = isStream
            ? Effect.provideService(effect, CurrentStreamWorkPermit, {
                bindPlayer: permit.bindPlayer,
              })
            : effect;

          if (scopeOpt._tag === "Some") {
            yield* Scope.addFinalizer(
              scopeOpt.value,
              Effect.sync(() => {
                permit.release();
              }),
            );
            return yield* unwrapReturnedDeferred(restore(innerWithStreamBinding));
          }

          return yield* unwrapReturnedDeferred(restore(innerWithStreamBinding)).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                permit.release();
              }),
            ),
          );
        }),
      );
  }),
);

const makeRequestTrackingOnRequest =
  <Rpcs extends Rpc.Any>(group: RpcGroup.RpcGroup<Rpcs>, requestTracker: ClientRequestTracker) =>
  <X, E, R>(
    effect: Effect.Effect<X, E, R>,
    request: RpcMessage.Request<Rpcs>,
  ): Effect.Effect<X, E, R> => {
    const dispatchClientId = Fiber.getCurrent()?.getRef(CurrentDispatchClientId) ?? 0;
    return Effect.withFiber((fiber) => {
      const rpcDef = group.requests.get(request.tag) as unknown as Rpc.AnyWithProps | undefined;
      const isStream =
        rpcDef !== undefined ? RpcSchema.isStreamSchema(rpcDef.successSchema) : false;
      const clientId =
        dispatchClientId !== 0 ? dispatchClientId : fiber.getRef(CurrentDispatchClientId);

      const instance: ActiveRpcRequestInstance = {
        clientId,
        requestId: request.id,
        tag: request.tag,
        isStream,
        fiber,
        settled: false,
        onSettledCallbacks: [],
      };
      requestTracker.bindActiveInstance(instance);

      return Effect.onExit(Effect.provideService(effect, CurrentRpcRequestInstance, instance), () =>
        Effect.sync(() => {
          requestTracker.markInstanceSettled(instance);
        }),
      );
    });
  };

export interface SharedRpcBudgetSlot {
  connBudget?: ConnBudgetService;
  workBudget?: WorkBudgetService;
  streamLeaseRegistry?: StreamLeaseRegistryService;
}

/**
 * Optional ambient isolate-level budget slot populated by multi-request hosts (such as Cloudflare Workers)
 * so per-request `createTaktenRpcServer` factories share `ConnBudget`, `WorkBudget`, and `StreamLeaseRegistry`
 * across requests instead of resetting DoS caps on every request.
 */
export const SharedRpcBudgets = Context.Reference<SharedRpcBudgetSlot | undefined>(
  "@takten/server/rpc/SharedRpcBudgets",
  { defaultValue: () => undefined },
);

export interface TaktenRpcServerOptions {
  readonly format?: "binary" | "json";
  readonly maxInboundFrameBytes?: number;
  /**
   * Pause a socket once this many inbound messages are actually queued for it, and reject a single
   * frame that decodes to more messages (default `128`). Already-read frames may exceed this mark.
   */
  readonly maxInboundBacklog?: number;
  readonly strictFrameMode?: boolean;
  readonly connBudget?: ConnBudgetService;
  readonly connBudgetOptions?: ConnBudgetOptions;
  readonly workBudget?: WorkBudgetService;
  readonly workBudgetOptions?: WorkBudgetOptions;
  readonly streamLeaseRegistry?: StreamLeaseRegistryService;
}

export interface BunUpgradeTarget {
  upgrade(
    req: Request,
    options: {
      data: any;
      headers?: [string, string][] | Record<string, string> | Headers;
    },
  ): boolean;
}

export interface TaktenRpcServerHandle {
  readonly connBudget: ConnBudgetService;
  readonly workBudget: WorkBudgetService;
  readonly streamLeaseRegistry: StreamLeaseRegistryService;
  readonly upgradeWebSocket: (
    req: Request,
    server: BunUpgradeTarget,
    clientIp: string,
  ) => Response | undefined;
  readonly wsHandlers: {
    readonly open: (ws: BunRpcSocketLike) => void;
    readonly message: (ws: BunRpcSocketLike, message: string | Uint8Array) => void;
    readonly close: (ws: BunRpcSocketLike, code?: number, reason?: string) => void;
  };
  readonly handleHttpRpcRequest: (req: Request) => Promise<Response>;
}

/**
 * Creates a full-featured Takten V2 RPC server hosting BOTH:
 * - Stateful WebSocket RPC (`SchemaBinary` default, L1 `ConnBudget`, L3–L5 `WorkBudget`, `StreamLeaseRegistry` O(1) revocation);
 * - Stateless HTTP unary JSON RPC (`POST`, L2 batch/body/concurrency limits, batch-weight `WorkBudget` charging).
 * Enforces `assertOutermostAdmissionMiddleware(group)` at startup.
 */
export const createTaktenRpcServer = <Rpcs extends Rpc.Any, RHandlers = never>(
  group: RpcGroup.RpcGroup<Rpcs>,
  handlersLayer: Layer.Layer<
    Rpc.ToHandler<Rpcs> | Exclude<Rpc.Middleware<Rpcs>, AdmissionRpc>,
    never,
    RHandlers
  >,
  options: TaktenRpcServerOptions = {},
): Effect.Effect<
  TaktenRpcServerHandle,
  RpcTopologyConfigurationError,
  | Exclude<
      RHandlers,
      | WorkBudget
      | StreamLeaseRegistry
      | CurrentClientAuthHooks
      | CurrentOutboundSyntheticSender
      | CurrentRpcRequestInstance
    >
  | Scope.Scope
> =>
  Effect.gen(function* () {
    yield* Effect.try({
      try: () => assertOutermostAdmissionMiddleware(group),
      catch: (err) =>
        err instanceof RpcTopologyConfigurationError
          ? err
          : new RpcTopologyConfigurationError({ rpcTag: "<group>", detail: String(err) }),
    });

    const serverScope = yield* Scope.Scope;
    const sharedBudgets = yield* SharedRpcBudgets;
    const connBudget =
      options.connBudget ??
      (sharedBudgets !== undefined
        ? (sharedBudgets.connBudget ??= createConnBudget(options.connBudgetOptions))
        : createConnBudget(options.connBudgetOptions));
    const workBudget =
      options.workBudget ??
      (sharedBudgets !== undefined
        ? (sharedBudgets.workBudget ??= createWorkBudget(options.workBudgetOptions))
        : createWorkBudget(options.workBudgetOptions));
    const streamLeaseRegistry =
      options.streamLeaseRegistry ??
      (sharedBudgets !== undefined
        ? (sharedBudgets.streamLeaseRegistry ??= createStreamLeaseRegistry())
        : createStreamLeaseRegistry());

    const format = options.format ?? "binary";
    const wsSerializationLayer =
      format === "json"
        ? RpcSerialization.layerJson
        : schemaBinaryBoundedLayer(options.maxInboundFrameBytes);

    const wsProtocolHandle = yield* makeBunWsRpcProtocol({
      group,
      connBudget,
      streamLeaseRegistry,
      ...(options.maxInboundFrameBytes !== undefined && {
        maxInboundFrameBytes: options.maxInboundFrameBytes,
      }),
      ...(options.maxInboundBacklog !== undefined && {
        maxInboundBacklog: options.maxInboundBacklog,
      }),
      ...(options.strictFrameMode !== false && { strictFrameMode: format }),
    }).pipe(Effect.provide(wsSerializationLayer));

    const sharedSupportLayer = Layer.mergeAll(
      Layer.succeed(WorkBudget, workBudget),
      Layer.succeed(StreamLeaseRegistry, streamLeaseRegistry),
      Layer.succeed(CurrentClientAuthHooks, {
        markClientAuthenticated: (clientId, playerId) => {
          connBudget.markClientAuthenticated(clientId, playerId);
        },
      }),
      Layer.succeed(CurrentOutboundSyntheticSender, {
        sendUnauthorizedExit: wsProtocolHandle.sendSyntheticUnauthorizedExit,
      }),
    );

    const admissionLayer = AdmissionRpcLive.pipe(Layer.provide(sharedSupportLayer));

    const patchedAdmissionLayer = Layer.effect(
      AdmissionRpc,
      Effect.gen(function* () {
        const innerAdmission = yield* AdmissionRpc;
        return (effect, mwOpts) =>
          Effect.gen(function* () {
            const instOpt = yield* Effect.serviceOption(CurrentRpcRequestInstance);
            if (instOpt._tag === "Some") {
              (instOpt.value as { clientId: number }).clientId = mwOpts.client.id;
              wsProtocolHandle.requestTracker.bindActiveInstance(instOpt.value);
            }
            return yield* innerAdmission(effect, mwOpts);
          });
      }),
    ).pipe(Layer.provide(admissionLayer));

    const wsFullLayer = handlersLayer.pipe(
      Layer.provideMerge(patchedAdmissionLayer),
      Layer.provideMerge(sharedSupportLayer),
      Layer.provideMerge(Layer.succeed(RpcServer.Protocol, wsProtocolHandle.protocol)),
    );

    yield* RpcServer.make(group, {
      concurrency: "unbounded",
      onRequest: makeRequestTrackingOnRequest(group, wsProtocolHandle.requestTracker),
    }).pipe(Effect.provide(wsFullLayer), Effect.forkIn(serverScope, { startImmediately: true }));

    // HTTP Unary JSON RPC Protocol & Runtime (no Effect.run* in production code — uses FiberSet.makeRuntimePromise!)
    const httpExchangeInbound = yield* Queue.unbounded<{
      readonly clientId: number;
      readonly message: RpcMessage.FromClientEncoded;
    }>();
    const httpExchangeDisconnects = yield* Queue.unbounded<number>();
    let nextHttpClientId = -1;
    const pendingHttpExchanges = new Map<
      number,
      {
        readonly expectedIds: Set<string>;
        readonly responses: Array<RpcMessage.FromServerEncoded>;
        readonly done: Deferred.Deferred<ReadonlyArray<RpcMessage.FromServerEncoded>>;
      }
    >();

    const httpProtocol = yield* RpcServer.Protocol.make(
      Effect.fnUntraced(function* (writeRequest) {
        yield* Effect.gen(function* () {
          while (true) {
            const item = yield* Queue.take(httpExchangeInbound);
            yield* writeRequest(item.clientId, item.message);
          }
        }).pipe(Effect.forkIn(serverScope, { startImmediately: true }));

        return {
          disconnects: httpExchangeDisconnects,
          supportsAck: false,
          supportsTransferables: false,
          supportsSpanPropagation: true,
          supportsNotifications: true,
          codecFor: RpcSerialization.json.codecFor,
          initialMessage: Effect.succeedNone,
          clientIds: Effect.sync(() => new Set(pendingHttpExchanges.keys())),
          send: (clientId, response) =>
            Effect.sync(() => {
              const ex = pendingHttpExchanges.get(clientId);
              if (!ex) return;
              if (response._tag === "Chunk") {
                // Unary-only over HTTP: reject streaming over HTTP cleanly
                ex.responses.push({
                  _tag: "Defect",
                  defect: { message: "Streaming RPCs require WebSocket transport" },
                });
                pendingHttpExchanges.delete(clientId);
                Deferred.doneUnsafe(ex.done, Exit.succeed(ex.responses));
                Queue.offerUnsafe(httpExchangeDisconnects, clientId);
                return;
              }
              ex.responses.push(response);
              if (response._tag === "Exit") {
                ex.expectedIds.delete(String(response.requestId));
              } else if (response._tag === "Defect" || response._tag === "ClientProtocolError") {
                ex.expectedIds.clear();
              }
              if (ex.expectedIds.size === 0) {
                pendingHttpExchanges.delete(clientId);
                Deferred.doneUnsafe(ex.done, Exit.succeed(ex.responses));
              }
            }),
          end: (clientId) =>
            Effect.sync(() => {
              const ex = pendingHttpExchanges.get(clientId);
              if (ex) {
                pendingHttpExchanges.delete(clientId);
                Deferred.doneUnsafe(ex.done, Exit.succeed(ex.responses));
              }
            }),
        };
      }),
    );

    const httpFullLayer = handlersLayer.pipe(
      Layer.provideMerge(admissionLayer),
      Layer.provideMerge(sharedSupportLayer),
      Layer.provideMerge(Layer.succeed(RpcServer.Protocol, httpProtocol)),
    );

    yield* RpcServer.make(group, {
      concurrency: "unbounded",
    }).pipe(Effect.provide(httpFullLayer), Effect.forkIn(serverScope, { startImmediately: true }));

    const runHttpEffect = yield* Scope.provide(FiberSet.makeRuntimePromise(), serverScope);

    const jsonHeaders = {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    };

    const handleHttpRpcRequest = async (req: Request): Promise<Response> => {
      if (req.method !== "POST") {
        return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
          status: 405,
          headers: { ...jsonHeaders, allow: "POST" },
        });
      }

      if (req.signal?.aborted) {
        return new Response(JSON.stringify({ error: "Client aborted request" }), {
          status: 499,
          headers: jsonHeaders,
        });
      }

      const contentLengthHeader = req.headers.get("content-length");
      if (contentLengthHeader !== null) {
        const parsedLen = Number(contentLengthHeader);
        if (
          !Number.isFinite(parsedLen) ||
          parsedLen < 0 ||
          parsedLen > workBudget.options.maxHttpBodyBytes
        ) {
          return new Response(
            JSON.stringify({
              _tag: "ResourceExhausted",
              dimension: "http_body_bytes",
              retryAfterMs: 100,
            }),
            { status: 413, headers: jsonHeaders },
          );
        }
      }

      let rawBytes: Uint8Array;
      if (!req.body) {
        rawBytes = new Uint8Array(0);
      } else {
        const reader = req.body.getReader();
        const chunks: Array<Uint8Array> = [];
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > workBudget.options.maxHttpBodyBytes) {
              try {
                await reader.cancel("HTTP RPC body exceeded maxHttpBodyBytes");
              } catch {
                // Ignore stream cancel error
              }
              return new Response(
                JSON.stringify({
                  _tag: "ResourceExhausted",
                  dimension: "http_body_bytes",
                  retryAfterMs: 100,
                }),
                { status: 413, headers: jsonHeaders },
              );
            }
            chunks.push(value);
          }
        } catch {
          return new Response(JSON.stringify({ error: "Failed to read request body" }), {
            status: 400,
            headers: jsonHeaders,
          });
        } finally {
          reader.releaseLock();
        }
        rawBytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          rawBytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }

      const parser = RpcSerialization.json.makeUnsafe();
      let decoded: ReadonlyArray<unknown>;
      try {
        decoded = parser.decode(rawBytes);
      } catch {
        return new Response(JSON.stringify({ error: "Malformed JSON RPC body" }), {
          status: 400,
          headers: jsonHeaders,
        });
      }

      if (!Array.isArray(decoded) || decoded.length === 0) {
        return new Response(JSON.stringify({ error: "Empty RPC batch" }), {
          status: 400,
          headers: jsonHeaders,
        });
      }

      // L2 HTTP batch & concurrency admission check BEFORE dispatching to RpcServer
      const httpPermit = workBudget.acquireHttpExchangePermitSync(decoded.length);
      if (!httpPermit.ok) {
        return new Response(
          JSON.stringify({
            _tag: "ResourceExhausted",
            dimension: httpPermit.error.dimension,
            retryAfterMs: httpPermit.error.retryAfterMs,
          }),
          { status: 429, headers: jsonHeaders },
        );
      }

      try {
        const validatedRequests: Array<RpcMessage.RequestEncoded> = [];
        for (const item of decoded) {
          const checked = validateRawClientEnvelope(item);
          if (!checked.ok || checked.envelope._tag !== "Request") {
            return new Response(
              JSON.stringify({
                error: checked.ok ? "Only Request envelopes are allowed over HTTP" : checked.reason,
              }),
              { status: 400, headers: jsonHeaders },
            );
          }
          if (checked.envelope.isNotification === true || checked.envelope.id === undefined) {
            return new Response(
              JSON.stringify({
                error: "Notification requests (isNotification: true) are forbidden over HTTP RPC",
              }),
              { status: 400, headers: jsonHeaders },
            );
          }
          const rpcDef = group.requests.get(checked.envelope.tag) as unknown as
            Rpc.AnyWithProps | undefined;
          if (rpcDef !== undefined && RpcSchema.isStreamSchema(rpcDef.successSchema)) {
            return new Response(
              JSON.stringify({
                error: `Streaming RPC "${checked.envelope.tag}" requires WebSocket`,
              }),
              { status: 400, headers: jsonHeaders },
            );
          }
          validatedRequests.push(checked.envelope);
        }

        // Reject duplicate requestIds within the same HTTP batch
        const expectedIds = new Set<string>();
        for (const r of validatedRequests) {
          const idKey = String(r.id);
          if (expectedIds.has(idKey)) {
            return new Response(
              JSON.stringify({ error: `Duplicate requestId "${idKey}" in HTTP batch` }),
              { status: 400, headers: jsonHeaders },
            );
          }
          expectedIds.add(idKey);
        }

        const httpClientId = nextHttpClientId--;
        const done = Deferred.makeUnsafe<ReadonlyArray<RpcMessage.FromServerEncoded>>();
        pendingHttpExchanges.set(httpClientId, {
          expectedIds,
          responses: [],
          done,
        });

        let aborted = false;
        const abortSignal = req.signal;
        const onAbort = () => {
          aborted = true;
          if (pendingHttpExchanges.delete(httpClientId)) {
            Queue.offerUnsafe(httpExchangeDisconnects, httpClientId);
          }
          Deferred.doneUnsafe(done, Exit.succeed([]));
        };

        try {
          if (abortSignal !== undefined) {
            if (abortSignal.aborted) {
              onAbort();
              return new Response(JSON.stringify({ error: "Client aborted request" }), {
                status: 499,
                headers: jsonHeaders,
              });
            }
            abortSignal.addEventListener("abort", onAbort, { once: true });
          }

          for (const r of validatedRequests) {
            Queue.offerUnsafe(httpExchangeInbound, {
              clientId: httpClientId,
              message: r,
            });
          }

          const responses = await runHttpEffect(Deferred.await(done));
          if (aborted || abortSignal?.aborted) {
            return new Response(JSON.stringify({ error: "Client aborted request" }), {
              status: 499,
              headers: jsonHeaders,
            });
          }
          const encodedOut = parser.encode(responses);
          return new Response(
            typeof encodedOut === "string" ? encodedOut : JSON.stringify(responses),
            { status: 200, headers: jsonHeaders },
          );
        } finally {
          abortSignal?.removeEventListener("abort", onAbort);
          if (pendingHttpExchanges.delete(httpClientId)) {
            Queue.offerUnsafe(httpExchangeDisconnects, httpClientId);
          }
        }
      } finally {
        httpPermit.release();
      }
    };

    const openSocketsByClient = new Map<number, BunRpcSocketLike>();
    const wrappedUpgradeWebSocket: TaktenRpcServerHandle["upgradeWebSocket"] = (
      req,
      server,
      clientIp,
    ) => {
      let assignedClientId = 0;
      const acq = connBudget.acquireUpgradePermitSync({
        ip: clientIp,
        onUnauthedTimeout: () => {
          const sock = openSocketsByClient.get(assignedClientId);
          if (sock !== undefined) {
            try {
              sock.close(4401, "Authentication timeout");
            } catch {
              // Ignore
            }
          }
        },
      });
      if (!acq.ok) {
        return new Response(
          JSON.stringify({
            _tag: "ResourceExhausted",
            dimension: acq.error.dimension,
            retryAfterMs: acq.error.retryAfterMs,
          }),
          { status: 429, headers: jsonHeaders },
        );
      }
      assignedClientId = acq.permit.clientId;
      const wsData: BunRpcWsData = {
        kind: "takten-rpc-ws",
        clientId: assignedClientId,
        permit: acq.permit,
      };
      let upgraded = false;
      try {
        upgraded = server.upgrade(req, { data: wsData });
        if (upgraded) {
          return undefined;
        }
        return new Response(JSON.stringify({ error: "WebSocket upgrade failed" }), {
          status: 400,
          headers: jsonHeaders,
        });
      } finally {
        // Single-ownership RAII: release synchronously if upgrade did NOT take place;
        // once `upgraded === true`, `wsHandlers.close` owns `permit.release()`!
        if (!upgraded) {
          acq.permit.release();
        }
      }
    };

    return {
      connBudget,
      workBudget,
      streamLeaseRegistry,
      upgradeWebSocket: wrappedUpgradeWebSocket,
      wsHandlers: {
        open(ws: BunRpcSocketLike) {
          if (ws.data.permit.isTimedOut()) {
            try {
              ws.close(4401, "Authentication timeout");
            } catch {
              // Ignore already-closed socket
            }
            wsProtocolHandle.onClose(ws, 4401, "Authentication timeout");
            return;
          }
          openSocketsByClient.set(ws.data.clientId, ws);
          wsProtocolHandle.onOpen(ws);
        },
        message(ws: BunRpcSocketLike, msg: string | Uint8Array) {
          wsProtocolHandle.onMessage(ws, msg);
        },
        close(ws: BunRpcSocketLike, code?: number, reason?: string) {
          openSocketsByClient.delete(ws.data.clientId);
          wsProtocolHandle.onClose(ws, code, reason);
        },
      },
      handleHttpRpcRequest,
    };
  }) as any;
