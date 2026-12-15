import {
  Clock,
  type Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  SchemaAST,
  Scope,
  Stream,
} from "effect";
import {
  type Rpc,
  RpcClient,
  RpcClientError,
  type RpcGroup,
  type RpcMessage,
  RpcSchema,
} from "effect/rpc";

import type { GameRpcClientService, GameRpcClientTag } from "./gameClient";

/** Deterministic Mulberry32 PRNG (zero `Math.random`, pure ES2022). */
function createSeededPrng(seed: number): { readonly nextUint32: () => number } {
  let state = (seed | 0) >>> 0;
  return {
    nextUint32(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (t ^ (t >>> 14)) >>> 0;
    },
  };
}

function synthesizeFromAst(
  ast: SchemaAST.AST,
  rng: { readonly nextUint32: () => number },
  seq: number,
  depth = 0,
): unknown {
  if (depth > 8) {
    return undefined;
  }

  switch (ast._tag) {
    case "Void":
    case "Undefined":
      return undefined;
    case "Null":
      return null;
    case "Boolean":
      return (rng.nextUint32() & 1) === 1;
    case "Literal":
      return ast.literal;
    case "UniqueSymbol":
      return ast.symbol;
    case "Enum": {
      if (ast.enums.length === 0) return "";
      const idx = rng.nextUint32() % ast.enums.length;
      return ast.enums[idx]![1];
    }
    case "Number":
      return 1 + (rng.nextUint32() % 1000);
    case "BigInt":
      return BigInt(1 + (rng.nextUint32() % 1000));
    case "String":
      return `mock_${seq}_${rng.nextUint32() % 10000}`;
    case "TemplateLiteral":
      return ast.parts
        .map((part) => String(synthesizeFromAst(part, rng, seq, depth + 1) ?? ""))
        .join("");
    case "Objects": {
      const out: Record<string | symbol, unknown> = {};
      for (const ps of ast.propertySignatures) {
        if (SchemaAST.isOptional(ps.type)) continue;
        out[ps.name] = synthesizeFromAst(ps.type, rng, seq, depth + 1);
      }
      return out;
    }
    case "Arrays": {
      const tuple = ast.elements.map((el) => synthesizeFromAst(el, rng, seq, depth + 1));
      return tuple;
    }
    case "Union": {
      const candidates = ast.types.filter((t) => t._tag !== "Never");
      if (candidates.length === 0) return undefined;
      const nonNullish = candidates.filter(
        (t) => t._tag !== "Undefined" && t._tag !== "Null" && t._tag !== "Void",
      );
      const pool = nonNullish.length > 0 ? nonNullish : candidates;
      const chosen = pool[rng.nextUint32() % pool.length]!;
      return synthesizeFromAst(chosen, rng, seq, depth + 1);
    }
    case "Suspend":
      return synthesizeFromAst(ast.thunk(), rng, seq, depth + 1);
    case "Unknown":
    case "Any":
    case "ObjectKeyword":
      return {};
    case "Declaration": {
      const defaultVal = ast.annotations?.default;
      if (defaultVal !== undefined) return defaultVal;
      return {};
    }
    default:
      return undefined;
  }
}

export interface VirtualRpcCallContext {
  readonly tag: string;
  readonly seq: number;
  readonly headers: Readonly<Record<string, string>>;
}

export interface VirtualRpcCallRecord {
  readonly seq: number;
  readonly tag: string;
  readonly payload: unknown;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly errorTag?: string;
}

export type VirtualRpcMockOverride<R extends Rpc.Any> =
  Rpc.Success<R> extends Stream.Stream<infer A, infer E, infer _SR>
    ? | {
          readonly _tag: "stream";
          readonly items: ReadonlyArray<A>;
          readonly delayMs?: number;
        }
      | {
          readonly _tag: "error";
          readonly error: E | Rpc.Error<R> | RpcClientError.RpcClientError;
          readonly delayMs?: number;
        }
      | {
          readonly _tag: "handler";
          readonly handler: (
            payload: Rpc.Payload<R>,
            ctx: VirtualRpcCallContext,
          ) => Stream.Stream<A, E | Rpc.Error<R> | RpcClientError.RpcClientError>;
          readonly delayMs?: number;
        }
    : | {
          readonly _tag: "value";
          readonly value: Rpc.Success<R>;
          readonly delayMs?: number;
        }
      | {
          readonly _tag: "error";
          readonly error: Rpc.Error<R> | RpcClientError.RpcClientError;
          readonly delayMs?: number;
        }
      | {
          readonly _tag: "handler";
          readonly handler: (
            payload: Rpc.Payload<R>,
            ctx: VirtualRpcCallContext,
          ) => Effect.Effect<Rpc.Success<R>, Rpc.Error<R> | RpcClientError.RpcClientError>;
          readonly delayMs?: number;
        };

type ExtractRpcs<T> = T extends RpcGroup.RpcGroup<infer R> ? R : T extends Rpc.Any ? T : never;

export type VirtualRpcOverrides<T extends Rpc.Any | RpcGroup.Any> = {
  readonly [Current in ExtractRpcs<T> as Current["_tag"]]?: VirtualRpcMockOverride<Current>;
};

export type VirtualRpcHandlers<T extends Rpc.Any | RpcGroup.Any> = {
  readonly [Current in ExtractRpcs<T> as Current["_tag"]]: (
    payload: Rpc.Payload<Current>,
    ctx: VirtualRpcCallContext,
  ) => Rpc.Success<Current> extends Stream.Stream<infer A, infer E, infer _SR>
    ? Stream.Stream<A, E | Rpc.Error<Current> | RpcClientError.RpcClientError>
    : Effect.Effect<Rpc.Success<Current>, Rpc.Error<Current> | RpcClientError.RpcClientError>;
};

export type EditorVirtualRpcOptions<Rpcs extends Rpc.Any, E = never, R = never> =
  | {
      readonly mode: "schema-mock";
      readonly seed?: number;
      readonly defaultDelayMs?: number;
      readonly overrides?: VirtualRpcOverrides<Rpcs> | (() => VirtualRpcOverrides<Rpcs>);
      readonly interceptCall?: (ctx: {
        readonly tag: string;
        readonly payload: unknown;
        readonly seq: number;
      }) => Effect.Effect<void, unknown>;
      readonly onRecord?: (record: VirtualRpcCallRecord) => void;
      readonly onInFlightCount?: (count: number) => void;
    }
  | {
      readonly mode: "inproc-fullstack";
      /** Direct `RpcClient.Protocol` layer (e.g. loopback WS protocol to Editor Bun Host). */
      readonly protocolLayer: Layer.Layer<RpcClient.Protocol, E, R>;
      readonly connect?: never;
      readonly handlers?: never;
    }
  | {
      readonly mode: "inproc-fullstack";
      readonly protocolLayer?: never;
      /** Direct decoded `FromClient`/`FromServer` bridge (e.g. `RpcServer.makeNoSerialization`). */
      readonly connect: (
        writeFromServer: (message: RpcMessage.FromServer<Rpcs>) => Effect.Effect<void>,
      ) => Effect.Effect<
        (options: {
          readonly message: RpcMessage.FromClient<Rpcs>;
          readonly context: Context.Context<never>;
        }) => Effect.Effect<void, RpcClientError.RpcClientError>,
        E,
        R
      >;
      readonly handlers?: never;
    }
  | {
      readonly mode: "inproc-fullstack";
      readonly protocolLayer?: never;
      readonly connect?: never;
      /** Direct in-process typed handlers without requiring `@takten/server`. */
      readonly handlers: VirtualRpcHandlers<Rpcs>;
      readonly interceptCall?: (ctx: {
        readonly tag: string;
        readonly payload: unknown;
        readonly seq: number;
      }) => Effect.Effect<void, unknown>;
      readonly onRecord?: (record: VirtualRpcCallRecord) => void;
      readonly onInFlightCount?: (count: number) => void;
    };

function makeLocalDispatchRpcLayer<Identifier extends string, Rpcs extends Rpc.Any>(
  service: GameRpcClientService<Identifier, Rpcs>,
  options: {
    readonly createDispatcher: () => (
      rpc: Rpc.AnyWithProps,
      request: RpcMessage.Request<Rpcs>,
      ctx: VirtualRpcCallContext,
    ) => {
      readonly delayMs?: number;
      readonly runUnary?: () => Effect.Effect<unknown, unknown>;
      readonly runStream?: () => Stream.Stream<unknown, unknown>;
    };
    readonly interceptCall?: (ctx: {
      readonly tag: string;
      readonly payload: unknown;
      readonly seq: number;
    }) => Effect.Effect<void, unknown>;
    readonly onRecord?: (record: VirtualRpcCallRecord) => void;
    readonly onInFlightCount?: (count: number) => void;
  },
): Layer.Layer<GameRpcClientTag<Identifier, Rpcs>> {
  return Layer.effect(
    service,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const dispatch = options.createDispatcher();
      const inFlight = new Map<RpcMessage.RequestId, Fiber.Fiber<any, any>>();
      let seq = 0;
      let writeToClient: (message: RpcMessage.FromServer<Rpcs>) => Effect.Effect<void> = () =>
        Effect.void;

      const onFromClient = ({
        message,
      }: {
        readonly message: RpcMessage.FromClient<Rpcs>;
      }): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (message._tag === "Interrupt") {
            const fiber = inFlight.get(message.requestId);
            if (fiber !== undefined) {
              inFlight.delete(message.requestId);
              options.onInFlightCount?.(inFlight.size);
              yield* Fiber.interrupt(fiber);
            }
            return;
          }
          if (message._tag !== "Request") {
            return;
          }

          const rpc = service.group.requests.get(message.tag) as Rpc.AnyWithProps | undefined;
          if (rpc === undefined) {
            yield* writeToClient({
              _tag: "Exit",
              clientId: 0,
              requestId: message.id,
              exit: Exit.fail(
                new RpcClientError.RpcClientError({
                  reason: new RpcClientError.RpcClientDefect({
                    message: `Unknown RPC "${message.tag}"`,
                    cause: undefined,
                  }),
                }),
              ) as any,
            });
            return;
          }

          const callSeq = ++seq;
          const callCtx: VirtualRpcCallContext = {
            tag: message.tag,
            seq: callSeq,
            headers: { ...message.headers },
          };

          const isStream = RpcSchema.isStreamSchema(rpc.successSchema);
          const emitRecord = (
            startMs: number,
            endMs: number,
            exit: Exit.Exit<unknown, unknown>,
          ): void => {
            if (options.onRecord === undefined) return;
            const errOpt = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : Option.none();
            const errTag =
              Option.isSome(errOpt) &&
              typeof (errOpt.value as { _tag?: unknown })?._tag === "string"
                ? String((errOpt.value as { _tag: string })._tag)
                : undefined;
            options.onRecord({
              seq: callSeq,
              tag: message.tag,
              payload: message.payload,
              ok: Exit.isSuccess(exit),
              durationMs: Math.max(0, endMs - startMs),
              ...(errTag !== undefined && { errorTag: errTag }),
            });
          };

          let completed = false;
          let exitSent = false;

          const sendExitOnce = (exit: Exit.Exit<unknown, unknown>) =>
            Effect.gen(function* () {
              if (exitSent) return;
              exitSent = true;
              yield* writeToClient({
                _tag: "Exit",
                clientId: 0,
                requestId: message.id,
                exit: exit as any,
              });
            });

          const task = Effect.gen(function* () {
            const startMs = yield* Clock.currentTimeMillis;

            const runOutcome = yield* Effect.exit(
              Effect.gen(function* () {
                if (options.interceptCall !== undefined) {
                  yield* options.interceptCall({
                    tag: message.tag,
                    payload: message.payload,
                    seq: callSeq,
                  });
                }

                const plan = dispatch(rpc, message, callCtx);
                if (plan.delayMs !== undefined) {
                  if (!Number.isFinite(plan.delayMs) || plan.delayMs < 0) {
                    return yield* new RpcClientError.RpcClientError({
                      reason: new RpcClientError.RpcClientDefect({
                        message: `Invalid virtual RPC delayMs: ${plan.delayMs}`,
                        cause: undefined,
                      }),
                    });
                  }
                  if (plan.delayMs > 0) {
                    yield* Effect.sleep(Duration.millis(plan.delayMs));
                  }
                }

                if (isStream && plan.runStream !== undefined) {
                  yield* Effect.suspend(() =>
                    Stream.runForEachArray(plan.runStream!(), (chunk) =>
                      writeToClient({
                        _tag: "Chunk",
                        clientId: 0,
                        requestId: message.id,
                        values: chunk as any,
                      }),
                    ),
                  );
                  return undefined;
                }

                if (plan.runUnary !== undefined) {
                  return yield* Effect.suspend(() => plan.runUnary!());
                }
                return undefined;
              }),
            );

            emitRecord(startMs, yield* Clock.currentTimeMillis, runOutcome);
            yield* sendExitOnce(isStream && Exit.isSuccess(runOutcome) ? Exit.void : runOutcome);
          }).pipe(
            Effect.onExit((outerExit) =>
              Effect.gen(function* () {
                completed = true;
                inFlight.delete(message.id);
                options.onInFlightCount?.(inFlight.size);
                if (!exitSent) {
                  yield* sendExitOnce(Exit.isFailure(outerExit) ? outerExit : Exit.void);
                }
              }),
            ),
          );

          const fiber = yield* Effect.forkIn(task, scope, { startImmediately: true });
          if (!completed) {
            inFlight.set(message.id, fiber);
            options.onInFlightCount?.(inFlight.size);
          }
        });

      const made = yield* RpcClient.makeNoSerialization(service.group, {
        supportsAck: false,
        onFromClient,
      }) as unknown as Effect.Effect<
        {
          readonly client: RpcClient.RpcClient<Rpcs, RpcClientError.RpcClientError>;
          readonly write: (message: RpcMessage.FromServer<Rpcs>) => Effect.Effect<void>;
        },
        never,
        Scope.Scope
      >;
      writeToClient = made.write;

      return made.client;
    }),
  );
}

/**
 * Builds an Effect `Layer` for a `defineGameRpcClient` service supporting virtual modes:
 * - `schema-mock`: deterministic Schema AST synthesis with live overrides, latency, and `Schema.TaggedError` injection.
 * - `inproc-fullstack`: real `RpcClient.Protocol`, `RpcServer.makeNoSerialization` bridge, or in-process typed handlers.
 */
export function EditorVirtualRpcLayer<
  S extends GameRpcClientService<any, any>,
  E = never,
  R = never,
>(
  service: S,
  options: S extends GameRpcClientService<any, infer Rpcs>
    ? EditorVirtualRpcOptions<Rpcs, E, R>
    : never,
): Layer.Layer<
  S extends GameRpcClientService<infer Identifier, infer Rpcs>
    ? GameRpcClientTag<Identifier, Rpcs>
    : never,
  E,
  Exclude<R, Scope.Scope>
>;
export function EditorVirtualRpcLayer(
  service: GameRpcClientService<string, any>,
  options: EditorVirtualRpcOptions<any, any, any>,
): Layer.Layer<any, any, any> {
  if (options.mode === "schema-mock") {
    type ErasedOverride =
      | { readonly _tag: "value"; readonly value: unknown; readonly delayMs?: number }
      | {
          readonly _tag: "stream";
          readonly items: ReadonlyArray<unknown>;
          readonly delayMs?: number;
        }
      | { readonly _tag: "error"; readonly error: unknown; readonly delayMs?: number }
      | {
          readonly _tag: "handler";
          readonly handler: (payload: unknown, ctx: VirtualRpcCallContext) => unknown;
          readonly delayMs?: number;
        };

    const readOverrides = (): Record<string, ErasedOverride | undefined> => {
      if (options.overrides === undefined) return {};
      return (
        typeof options.overrides === "function" ? options.overrides() : options.overrides
      ) as Record<string, ErasedOverride | undefined>;
    };

    return makeLocalDispatchRpcLayer(service, {
      ...(options.interceptCall !== undefined && { interceptCall: options.interceptCall }),
      ...(options.onRecord !== undefined && { onRecord: options.onRecord }),
      ...(options.onInFlightCount !== undefined && { onInFlightCount: options.onInFlightCount }),
      createDispatcher: () => {
        const rng = createSeededPrng(options.seed ?? 1);
        return (rpc, request, ctx) => {
          const override = readOverrides()[request.tag];
          const delayMs = override?.delayMs ?? options.defaultDelayMs;
          const streamSuccessSchema = RpcSchema.isStreamSchema(rpc.successSchema)
            ? rpc.successSchema.success
            : undefined;

          if (override !== undefined) {
            if (override._tag === "error") {
              return {
                ...(delayMs !== undefined && { delayMs }),
                runUnary: () => Effect.fail(override.error),
                runStream: () => Stream.fail(override.error),
              };
            }
            if (override._tag === "value") {
              return {
                ...(delayMs !== undefined && { delayMs }),
                runUnary: () => Effect.succeed(override.value),
              };
            }
            if (override._tag === "stream") {
              return {
                ...(delayMs !== undefined && { delayMs }),
                runStream: () => Stream.fromIterable(override.items),
              };
            }
            if (override._tag === "handler") {
              if (streamSuccessSchema !== undefined) {
                return {
                  ...(delayMs !== undefined && { delayMs }),
                  runStream: () =>
                    override.handler(request.payload, ctx) as Stream.Stream<unknown, unknown>,
                };
              }
              return {
                ...(delayMs !== undefined && { delayMs }),
                runUnary: () =>
                  override.handler(request.payload, ctx) as Effect.Effect<unknown, unknown>,
              };
            }
          }

          if (streamSuccessSchema !== undefined) {
            const item = synthesizeFromAst(streamSuccessSchema.ast, rng, ctx.seq);
            return {
              ...(delayMs !== undefined && { delayMs }),
              runStream: () => Stream.make(item),
            };
          }

          const synthesized = synthesizeFromAst(rpc.successSchema.ast, rng, ctx.seq);
          return {
            ...(delayMs !== undefined && { delayMs }),
            runUnary: () => Effect.succeed(synthesized),
          };
        };
      },
    });
  }

  if (options.protocolLayer !== undefined) {
    return service.layer.pipe(Layer.provide(options.protocolLayer));
  }

  if (options.connect !== undefined) {
    const connect = options.connect;
    return Layer.effect(
      service,
      Effect.gen(function* () {
        let onFromClient: (opts: {
          readonly message: RpcMessage.FromClient<any>;
          readonly context: Context.Context<never>;
        }) => Effect.Effect<void, RpcClientError.RpcClientError> = () => Effect.void;

        const { client, write } = yield* RpcClient.makeNoSerialization(service.group, {
          supportsAck: true,
          onFromClient: (opts) => onFromClient(opts),
        }) as unknown as Effect.Effect<
          {
            readonly client: RpcClient.RpcClient<any, RpcClientError.RpcClientError>;
            readonly write: (message: RpcMessage.FromServer<any>) => Effect.Effect<void>;
          },
          never,
          Scope.Scope
        >;

        onFromClient = yield* connect(write);
        return client;
      }),
    );
  }

  const handlers = (options.handlers ?? {}) as Record<
    string,
    ((payload: unknown, ctx: VirtualRpcCallContext) => unknown) | undefined
  >;

  return makeLocalDispatchRpcLayer(service, {
    ...(options.interceptCall !== undefined && { interceptCall: options.interceptCall }),
    ...(options.onRecord !== undefined && { onRecord: options.onRecord }),
    ...(options.onInFlightCount !== undefined && { onInFlightCount: options.onInFlightCount }),
    createDispatcher: () => (rpc, request, ctx) => {
      const fn = handlers[request.tag];
      if (fn === undefined) {
        const missingErr = new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: `Missing inproc-fullstack handler for RPC "${request.tag}"`,
            cause: undefined,
          }),
        });
        return {
          runUnary: () => Effect.fail(missingErr),
          runStream: () => Stream.fail(missingErr),
        };
      }
      if (RpcSchema.isStreamSchema(rpc.successSchema)) {
        return {
          runStream: () => fn(request.payload, ctx) as Stream.Stream<unknown, unknown>,
        };
      }
      return {
        runUnary: () => fn(request.payload, ctx) as Effect.Effect<unknown, unknown>,
      };
    },
  });
}
