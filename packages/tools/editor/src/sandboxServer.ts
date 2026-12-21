import {
  definePlugin,
  ServerServiceKey,
  type DuplicateRegistrationError,
  type EffectSocket,
} from "@takten/tools-host";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  Option,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { Rpc, type RpcGroup, RpcSchema, RpcServer } from "effect/rpc";
import { SqlClient } from "effect/sql";

import {
  decodeStrictJsonBody,
  DEFAULT_JSON_BODY_MAX_BYTES,
  refuseEditorWsUpgrade,
  refusePostRequest,
} from "./authGuard";
import {
  cacheSnapshotsEqual,
  diffSqliteTables,
  EMPTY_OBJECT_SNAPSHOT,
  EMPTY_TABLES_SNAPSHOT,
  extractSqliteTables,
  inspectCacheSnapshot,
  inspectObjectSnapshot,
  objectSnapshotsEqual,
  resolveInspectLimits,
  type InspectLimits,
  type InspectStepResult,
  type SqliteTablesSnapshot,
} from "./sandboxInspect";
import {
  createMemoryCache,
  DistributedLock,
  KeyValueStore,
  LeaderboardStore,
  type MemoryCacheHandle,
  type MemoryCacheSnapshot,
} from "@takten/server/cache";
import {
  type DbPoolHealth,
  type MigrationDefinition,
  runMigrations,
  type TaktenDbMeta,
} from "@takten/server/db";
import {
  bunSqlClientLayer,
  type BunSqlDriverAdapter,
  createMemorySqliteSnapshotController,
  SqliteSnapshotController,
  type SqliteSnapshotControllerService,
} from "@takten/server/db/bun";
import {
  createMemoryObjectStore,
  type MemoryObjectStoreHandle,
  type MemoryObjectStoreSnapshot,
  ObjectStore,
} from "@takten/server/storage";

export {
  DEFAULT_INSPECT_MAX_CELL_CHARS,
  DEFAULT_INSPECT_MAX_ROWS_PER_TABLE,
  DEFAULT_INSPECT_MAX_TABLES,
  DEFAULT_INSPECT_MAX_TOTAL_BYTES,
  type InspectKvEntry,
  type InspectLeaderboardView,
  type InspectLimits,
  type InspectLockEntry,
  type InspectRow,
  type InspectRowModification,
  type InspectStepResult,
  type InspectTableDiff,
  type InspectTableView,
} from "./sandboxInspect";

const NO_STORE = { "Cache-Control": "no-store" };
const DEFAULT_MAX_STORED_CHECKPOINTS = 500;

/** Subprotocol echoed by `/_sandbox/rpc/ws` on upgrade; bearer credential travels as second entry. */
export const SANDBOX_WS_PROTOCOL = "takten-sandbox-rpc";

export const sandboxWsProtocols = (token: string): readonly [string, string] =>
  wsAuthProtocols(SANDBOX_WS_PROTOCOL, token);

export const SandboxControlCommandSchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("ResetRun"),
    runId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    seed: Schema.Int,
    epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    _tag: Schema.Literal("CaptureCheckpoint"),
    step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    _tag: Schema.Literal("RestoreCheckpoint"),
    dbCheckpointId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    nextEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    _tag: Schema.Literal("InspectStep"),
    dbCheckpointId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    prevCheckpointId: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
]);

export type SandboxControlCommand = Schema.Schema.Type<typeof SandboxControlCommandSchema>;

export const SandboxRpcRequestSchema = Schema.Struct({
  tag: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  payload: Schema.optional(Schema.Unknown),
  timelineEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

export type SandboxRpcRequest = Schema.Schema.Type<typeof SandboxRpcRequestSchema>;

export class StaleTimelineEpochError extends Schema.TaggedError<StaleTimelineEpochError>()(
  "StaleTimelineEpochError",
  {
    requestEpoch: Schema.Int,
    currentEpoch: Schema.Int,
  },
) {
  override get message(): string {
    return `[sandbox] stale timelineEpoch ${this.requestEpoch} vs currentEpoch ${this.currentEpoch}`;
  }
}

export class UnknownCheckpointError extends Schema.TaggedError<UnknownCheckpointError>()(
  "UnknownCheckpointError",
  {
    dbCheckpointId: Schema.Int,
  },
) {
  override get message(): string {
    return `[sandbox] unknown checkpoint id ${this.dbCheckpointId}`;
  }
}

export class UnknownSandboxRpcError extends Schema.TaggedError<UnknownSandboxRpcError>()(
  "UnknownSandboxRpcError",
  {
    tag: Schema.String,
  },
) {
  override get message(): string {
    return `[sandbox] unknown RPC "${this.tag}"`;
  }
}

export type SandboxControlResult =
  | {
      readonly _tag: "ResetRun";
      readonly runId: string;
      readonly seed: number;
      readonly epoch: number;
      readonly dbCheckpointId: number;
    }
  | {
      readonly _tag: "CaptureCheckpoint";
      readonly dbCheckpointId: number;
      readonly step: number;
      readonly epoch: number;
      readonly deduplicated: boolean;
      readonly serializeCount: number;
    }
  | {
      readonly _tag: "RestoreCheckpoint";
      readonly dbCheckpointId: number;
      readonly nextEpoch: number;
      readonly interruptedCount: number;
    }
  | InspectStepResult;

export interface SandboxRpcResponse {
  readonly ok: boolean;
  readonly tag: string;
  readonly timelineEpoch: number;
  readonly isStream?: boolean;
  readonly value?: unknown;
  readonly chunks?: readonly unknown[];
  readonly errorTag?: string;
  readonly errorMessage?: string;
  readonly durationMs: number;
  readonly sqlDurationMs: number;
}

export type SandboxHandlerEnv =
  | SqlClient.SqlClient
  | TaktenDbMeta
  | DbPoolHealth
  | SqliteSnapshotController
  | KeyValueStore
  | DistributedLock
  | LeaderboardStore
  | ObjectStore;

export type SimpleSandboxHandler = (
  payload: any,
  ctx: { readonly headers: Readonly<Record<string, string>>; readonly timelineEpoch: number },
) =>
  | Effect.Effect<any, any, SandboxHandlerEnv | Scope.Scope>
  | Stream.Stream<any, any, SandboxHandlerEnv | Scope.Scope>;

export interface CreateSandboxServerOptions<Rpcs extends Rpc.Any = never, E = never, R = never> {
  readonly nowMs?: () => number;
  readonly migrations?: readonly MigrationDefinition[];
  readonly seed?: Effect.Effect<void, unknown, SandboxHandlerEnv>;
  readonly group?: RpcGroup.RpcGroup<Rpcs>;
  readonly handlersLayer?: Layer.Layer<Rpc.ToHandler<Rpcs> | Rpc.Middleware<Rpcs>, E, R>;
  readonly handlers?: Readonly<Record<string, SimpleSandboxHandler>>;
  readonly inspectLimits?: InspectLimits;
  readonly maxCheckpoints?: number;
}

export interface SandboxServerHandle {
  readonly sqlite: SqliteSnapshotControllerService;
  readonly cache: MemoryCacheHandle;
  readonly objectStore: MemoryObjectStoreHandle;
  readonly currentEpoch: () => number;
  readonly activeInFlightCount: () => number;
  readonly dispatchRpc: (
    request: SandboxRpcRequest,
  ) => Effect.Effect<SandboxRpcResponse, StaleTimelineEpochError | UnknownSandboxRpcError>;
  readonly control: (
    command: SandboxControlCommand,
  ) => Effect.Effect<
    SandboxControlResult,
    StaleTimelineEpochError | UnknownCheckpointError | Error
  >;
}

interface StoredCheckpoint {
  readonly id: number;
  readonly prevId: number | undefined;
  readonly step: number;
  readonly sqliteBytes: Uint8Array;
  readonly cacheSnapshot: MemoryCacheSnapshot;
  readonly objectSnapshot: MemoryObjectStoreSnapshot;
  tablesCache?: SqliteTablesSnapshot;
}

interface InFlightRequest {
  readonly id: number;
  readonly epoch: number;
  readonly settled: Deferred.Deferred<void>;
  readonly interrupt: () => Effect.Effect<void>;
}

function extractFailureInfo(cause: Cause.Cause<unknown>): {
  readonly errorTag: string;
  readonly errorMessage: string;
} {
  const failOpt = Cause.findErrorOption(cause);
  if (Option.isSome(failOpt)) {
    const err = failOpt.value as { readonly _tag?: unknown; readonly message?: unknown };
    const errorTag = typeof err?._tag === "string" ? err._tag : "RpcError";
    const errorMessage = typeof err?.message === "string" ? err.message : String(failOpt.value);
    return { errorTag, errorMessage };
  }
  const squashed = Cause.squash(cause);
  return {
    errorTag: Cause.hasInterruptsOnly(cause) ? "Interrupted" : "Defect",
    errorMessage: squashed instanceof Error ? squashed.message : String(squashed),
  };
}

/** Wraps a `BunSqlDriverAdapter` to accumulate SQL execution time once per query without unhandled rejections. */
function createTimedDriver(
  driverOverride: BunSqlDriverAdapter,
  addSqlMs: (ms: number) => void,
): BunSqlDriverAdapter {
  return {
    unsafe: (sqlText, params) => {
      const start = performance.now();
      const query = driverOverride.unsafe(sqlText, params);
      let recorded = false;
      const recordOnce = () => {
        if (recorded) return;
        recorded = true;
        addSqlMs(Math.max(0, performance.now() - start));
      };
      const observe = <T>(p: PromiseLike<T>): Promise<T> =>
        Promise.resolve(p).then(
          (res) => {
            recordOnce();
            return res;
          },
          (err) => {
            recordOnce();
            throw err;
          },
        );
      return new Proxy(query, {
        get(target, prop, receiver) {
          if (prop === "simple" && typeof target.simple === "function") {
            return () => observe(target.simple!());
          }
          if (prop === "values" && typeof target.values === "function") {
            return () => observe(target.values!());
          }
          if (prop === "then") {
            return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
              observe(target).then(onFulfilled, onRejected);
          }
          if (prop === "cancel" && typeof target.cancel === "function") {
            return () => target.cancel!();
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    },
    close: () => driverOverride.close(),
  };
}

/**
 * Creates the Editor Bun Host full-stack in-memory sandbox server (`bun:sqlite` `:memory:`,
 * Effect `MemoryCache`, `MemoryObjectStore`, optional `RpcGroup` / handlers) with
 * synchronous barrier + epoch-first admission & fiber-interruption rollback semantics (`R-12`).
 */
export function createSandboxServer<Rpcs extends Rpc.Any = never, E = never, R = never>(
  options: CreateSandboxServerOptions<Rpcs, E, R> = {},
): Effect.Effect<SandboxServerHandle, E | Error, Scope.Scope | Exclude<R, SandboxHandlerEnv>> {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const limits = resolveInspectLimits(options.inspectLimits);
    const maxCheckpoints = Math.max(2, options.maxCheckpoints ?? DEFAULT_MAX_STORED_CHECKPOINTS);

    const { controller: sqlite, driverOverride } = createMemorySqliteSnapshotController();
    let cumulativeSqlMs = 0;
    const timedDriver = createTimedDriver(driverOverride, (ms) => {
      cumulativeSqlMs += ms;
    });

    const sqlLayer = bunSqlClientLayer({
      dialect: "sqlite",
      url: ":memory:",
      driverOverride: timedDriver,
    });
    const cache = createMemoryCache(options.nowMs ? { nowMs: options.nowMs } : {});
    const objectStore = createMemoryObjectStore(options.nowMs ? { nowMs: options.nowMs } : {});

    const baseEnvLayer = Layer.mergeAll(
      sqlLayer,
      Layer.succeed(SqliteSnapshotController, sqlite),
      cache.layer,
      objectStore.layer,
    );

    const baseContext = yield* Layer.buildWithScope(baseEnvLayer, scope).pipe(
      Effect.mapError((cause) => new Error(`[sandbox] failed to build base env: ${String(cause)}`)),
    );

    const fullContext = options.handlersLayer
      ? Context.merge(
          baseContext,
          yield* Layer.buildWithScope(
            options.handlersLayer.pipe(Layer.provide(Layer.succeedContext(baseContext))),
            scope,
          ),
        )
      : baseContext;

    const runMigrationsAndSeed = Effect.gen(function* () {
      if (options.migrations && options.migrations.length > 0) {
        yield* runMigrations(options.migrations);
      }
      if (options.seed) {
        yield* options.seed;
      }
    }).pipe(Effect.provide(baseContext as Context.Context<SandboxHandlerEnv>));

    const controlSem = yield* Semaphore.make(1);
    const admittingLatch = Latch.makeUnsafe(true);
    let barrierCount = 0;
    const closeBarrier = () => {
      barrierCount += 1;
      admittingLatch.closeUnsafe();
    };
    const openBarrier = () => {
      if (barrierCount > 0) barrierCount -= 1;
      if (barrierCount === 0) admittingLatch.openUnsafe();
    };

    let currentEpoch = 0;
    let nextCheckpointId = 1;
    let nextRequestSeq = 1;
    let baselineCheckpointId: number | undefined;
    let lastCheckpoint: StoredCheckpoint | undefined;
    let currentSqliteBytes: Uint8Array | undefined;
    let currentSqliteTablesCache: SqliteTablesSnapshot | undefined;
    const checkpoints = new Map<number, StoredCheckpoint>();
    const inFlight = new Map<number, InFlightRequest>();

    // Optional `RpcServer.makeNoSerialization` bridge for typed `RpcGroup` execution (including middleware & streams).
    let rpcServerBridge:
      | {
          readonly server: RpcServer.RpcServer<Rpcs>;
          readonly pending: Map<
            number,
            {
              readonly chunks: unknown[];
              readonly exitDeferred: Deferred.Deferred<Exit.Exit<unknown, unknown>>;
              readonly settledDeferred: Deferred.Deferred<void>;
            }
          >;
        }
      | undefined;

    if (options.group) {
      const pending = new Map<
        number,
        {
          readonly chunks: unknown[];
          readonly exitDeferred: Deferred.Deferred<Exit.Exit<unknown, unknown>>;
          readonly settledDeferred: Deferred.Deferred<void>;
        }
      >();
      const rpcServer = yield* RpcServer.makeNoSerialization(options.group, {
        disableClientAcks: true,
        disableFatalDefects: true,
        onFromServer: (msg) =>
          Effect.sync(() => {
            if (msg._tag === "Chunk") {
              const entry = pending.get(Number(msg.requestId));
              if (entry) entry.chunks.push(...msg.values);
            } else if (msg._tag === "Exit") {
              const entry = pending.get(Number(msg.requestId));
              if (entry) Deferred.doneUnsafe(entry.exitDeferred, Exit.succeed(msg.exit));
            } else if (msg._tag === "Defect") {
              for (const entry of pending.values()) {
                Deferred.doneUnsafe(entry.exitDeferred, Exit.succeed(Exit.die(msg.defect)));
              }
            }
          }),
      }).pipe(
        Effect.provide(fullContext as Context.Context<Rpc.ToHandler<Rpcs> | Rpc.Middleware<Rpcs>>),
      );
      rpcServerBridge = { server: rpcServer, pending };
    }

    const evictOldCheckpointsIfNeeded = () => {
      while (checkpoints.size > maxCheckpoints) {
        let victimId: number | undefined;
        for (const id of checkpoints.keys()) {
          if (id !== baselineCheckpointId && id !== lastCheckpoint?.id) {
            victimId = id;
            break;
          }
        }
        if (victimId === undefined) break;
        checkpoints.delete(victimId);
      }
    };

    const captureCheckpointInternal = (
      step: number,
    ): Effect.Effect<{ readonly checkpoint: StoredCheckpoint; readonly deduplicated: boolean }> =>
      Effect.gen(function* () {
        const beforeCount = sqlite.serializeCount();
        const captured = sqlite.capture();
        const afterCount = sqlite.serializeCount();
        const sqliteUnchanged = afterCount === beforeCount && currentSqliteBytes !== undefined;
        const sqliteBytes = sqliteUnchanged ? currentSqliteBytes! : captured;
        if (!sqliteUnchanged) {
          currentSqliteBytes = captured;
          currentSqliteTablesCache = undefined;
        }

        const cacheSnapshot = yield* cache.captureSnapshot();
        const objectSnapshot = objectStore.captureSnapshot();

        if (
          lastCheckpoint !== undefined &&
          sqliteBytes === lastCheckpoint.sqliteBytes &&
          cacheSnapshotsEqual(cacheSnapshot, lastCheckpoint.cacheSnapshot) &&
          objectSnapshotsEqual(objectSnapshot, lastCheckpoint.objectSnapshot)
        ) {
          return { checkpoint: lastCheckpoint, deduplicated: true };
        }

        const id = nextCheckpointId++;
        const checkpoint: StoredCheckpoint = {
          id,
          prevId: lastCheckpoint?.id,
          step,
          sqliteBytes,
          cacheSnapshot,
          objectSnapshot,
          ...(sqliteUnchanged && currentSqliteTablesCache
            ? { tablesCache: currentSqliteTablesCache }
            : {}),
        };
        checkpoints.set(id, checkpoint);
        if (baselineCheckpointId === undefined) baselineCheckpointId = id;
        lastCheckpoint = checkpoint;
        evictOldCheckpointsIfNeeded();
        return { checkpoint, deduplicated: false };
      });

    // Run initial migrations & seed if provided and capture baseline checkpoint 1.
    yield* runMigrationsAndSeed.pipe(
      Effect.mapError((cause) => new Error(`[sandbox] initial setup failed: ${String(cause)}`)),
    );
    yield* captureCheckpointInternal(0);

    const interruptAndDrainEpochs = (shouldInterrupt: (epoch: number) => boolean) =>
      Effect.gen(function* () {
        const victims: InFlightRequest[] = [];
        for (const req of inFlight.values()) {
          if (shouldInterrupt(req.epoch)) victims.push(req);
        }
        if (victims.length === 0) return 0;
        yield* Effect.forEach(victims, (v) => v.interrupt(), {
          concurrency: "unbounded",
          discard: true,
        });
        yield* Effect.forEach(victims, (v) => Deferred.await(v.settled), {
          concurrency: "unbounded",
          discard: true,
        });
        return victims.length;
      });

    const dispatchRpc: SandboxServerHandle["dispatchRpc"] = (request) =>
      Effect.gen(function* () {
        // Wait until any in-flight RestoreCheckpoint / ResetRun barrier reopens.
        while (barrierCount > 0) {
          yield* admittingLatch.await;
        }

        // Synchronous admission + inFlight registration with ZERO `yield*` between check and registration.
        if (request.timelineEpoch < currentEpoch) {
          return yield* new StaleTimelineEpochError({
            requestEpoch: request.timelineEpoch,
            currentEpoch,
          });
        }

        const customHandler = options.handlers?.[request.tag];
        const groupRpc = options.group?.requests.get(request.tag) as Rpc.AnyWithProps | undefined;
        if (!customHandler && !groupRpc) {
          return yield* new UnknownSandboxRpcError({ tag: request.tag });
        }

        const reqId = nextRequestSeq++;
        const settled = Deferred.makeUnsafe<void>();
        const startMs = performance.now();
        const startSqlMs = cumulativeSqlMs;

        if (groupRpc && rpcServerBridge) {
          const isStream = RpcSchema.isStreamSchema(groupRpc.successSchema);
          const exitDeferred = Deferred.makeUnsafe<Exit.Exit<unknown, unknown>>();
          const chunks: unknown[] = [];
          const bridge = rpcServerBridge;
          bridge.pending.set(reqId, { chunks, exitDeferred, settledDeferred: settled });

          const interruptInner = () =>
            bridge.server
              .write(0, { _tag: "Interrupt", requestId: reqId as never, interruptors: [] })
              .pipe(Effect.ignore);

          inFlight.set(reqId, {
            id: reqId,
            epoch: request.timelineEpoch,
            settled,
            interrupt: interruptInner,
          });

          const rpcExit = yield* Effect.gen(function* () {
            let onRequestEntered = false;
            yield* bridge.server
              .write(
                0,
                {
                  _tag: "Request",
                  id: reqId as never,
                  tag: request.tag as never,
                  payload: request.payload as never,
                  headers: Object.entries(request.headers ?? {}) as never,
                } as never,
                {
                  onRequest: (eff) => {
                    onRequestEntered = true;
                    return eff.pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          inFlight.delete(reqId);
                          Deferred.doneUnsafe(settled, Exit.void);
                        }),
                      ),
                    );
                  },
                },
              )
              .pipe(Effect.ignore);
            if (!onRequestEntered) {
              inFlight.delete(reqId);
              Deferred.doneUnsafe(settled, Exit.void);
            }

            const result = yield* Deferred.await(exitDeferred);
            yield* Deferred.await(settled);
            return result;
          }).pipe(
            Effect.onExit((outerExit) =>
              Effect.gen(function* () {
                if (Exit.isFailure(outerExit) && Cause.hasInterrupts(outerExit.cause)) {
                  yield* interruptInner();
                  yield* Deferred.await(settled);
                }
                inFlight.delete(reqId);
                bridge.pending.delete(reqId);
                Deferred.doneUnsafe(settled, Exit.void);
              }),
            ),
          );

          const durationMs = Math.max(0, performance.now() - startMs);
          const sqlDurationMs = Math.max(0, cumulativeSqlMs - startSqlMs);

          if (Exit.isSuccess(rpcExit)) {
            return {
              ok: true,
              tag: request.tag,
              timelineEpoch: request.timelineEpoch,
              ...(isStream ? { isStream: true, chunks } : { value: rpcExit.value }),
              durationMs,
              sqlDurationMs,
            } satisfies SandboxRpcResponse;
          }
          const info = extractFailureInfo(rpcExit.cause);
          return {
            ok: false,
            tag: request.tag,
            timelineEpoch: request.timelineEpoch,
            ...(isStream ? { isStream: true, chunks } : {}),
            errorTag: info.errorTag,
            errorMessage: info.errorMessage,
            durationMs,
            sqlDurationMs,
          } satisfies SandboxRpcResponse;
        }

        // Custom handler map execution: register inFlight synchronously BEFORE Effect.forkIn (zero TOCTOU).
        const chunks: unknown[] = [];
        let isStream = false;
        let cancelledBeforeFork = false;
        let spawnedFiber: Fiber.Fiber<unknown, unknown> | undefined;

        const runnable = Effect.scoped(
          Effect.gen(function* () {
            if (cancelledBeforeFork) {
              return yield* Effect.interrupt;
            }
            const raw = customHandler!(request.payload, {
              headers: request.headers ?? {},
              timelineEpoch: request.timelineEpoch,
            });
            if (Stream.isStream(raw)) {
              isStream = true;
              const collected = yield* Stream.runCollect(raw);
              chunks.push(...collected);
              return undefined;
            }
            return yield* raw;
          }).pipe(Effect.provide(fullContext as Context.Context<SandboxHandlerEnv>)),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlight.delete(reqId);
              Deferred.doneUnsafe(settled, Exit.void);
            }),
          ),
        );

        inFlight.set(reqId, {
          id: reqId,
          epoch: request.timelineEpoch,
          settled,
          interrupt: () =>
            Effect.suspend(() => {
              cancelledBeforeFork = true;
              return spawnedFiber ? Fiber.interrupt(spawnedFiber) : Effect.void;
            }),
        });

        const outcome = yield* Effect.gen(function* () {
          spawnedFiber = yield* Effect.forkIn(runnable, scope, { startImmediately: true });
          const res = yield* Fiber.await(spawnedFiber);
          yield* Deferred.await(settled);
          return res;
        }).pipe(
          Effect.onExit((outerExit) =>
            Effect.gen(function* () {
              if (Exit.isFailure(outerExit) && Cause.hasInterrupts(outerExit.cause)) {
                cancelledBeforeFork = true;
                if (spawnedFiber) {
                  yield* Fiber.interrupt(spawnedFiber);
                }
                yield* Deferred.await(settled);
              }
              inFlight.delete(reqId);
              Deferred.doneUnsafe(settled, Exit.void);
            }),
          ),
        );

        const durationMs = Math.max(0, performance.now() - startMs);
        const sqlDurationMs = Math.max(0, cumulativeSqlMs - startSqlMs);

        if (Exit.isSuccess(outcome)) {
          return {
            ok: true,
            tag: request.tag,
            timelineEpoch: request.timelineEpoch,
            ...(isStream ? { isStream: true, chunks } : { value: outcome.value }),
            durationMs,
            sqlDurationMs,
          } satisfies SandboxRpcResponse;
        }
        const info = extractFailureInfo(outcome.cause);
        return {
          ok: false,
          tag: request.tag,
          timelineEpoch: request.timelineEpoch,
          ...(isStream ? { isStream: true, chunks } : {}),
          errorTag: info.errorTag,
          errorMessage: info.errorMessage,
          durationMs,
          sqlDurationMs,
        } satisfies SandboxRpcResponse;
      });

    const control: SandboxServerHandle["control"] = (command) =>
      Effect.suspend<
        SandboxControlResult,
        StaleTimelineEpochError | UnknownCheckpointError | Error,
        never
      >(() => {
        if (command._tag === "RestoreCheckpoint") {
          if (command.nextEpoch <= currentEpoch) {
            return Effect.fail(
              new StaleTimelineEpochError({
                requestEpoch: command.nextEpoch,
                currentEpoch,
              }),
            );
          }
          // Validate checkpoint existence before advancing currentEpoch or disrupting active requests.
          if (barrierCount === 0 && !checkpoints.has(command.dbCheckpointId)) {
            return Effect.fail(
              new UnknownCheckpointError({
                dbCheckpointId: command.dbCheckpointId,
              }),
            );
          }
          closeBarrier();
          const prevEpoch = currentEpoch;
          currentEpoch = command.nextEpoch;
          return controlSem
            .withPermit(
              Effect.gen(function* () {
                const target = checkpoints.get(command.dbCheckpointId);
                if (!target) {
                  if (currentEpoch === command.nextEpoch) {
                    currentEpoch = prevEpoch;
                  }
                  return yield* new UnknownCheckpointError({
                    dbCheckpointId: command.dbCheckpointId,
                  });
                }
                // Step 1: Interrupt all `< nextEpoch` in-flight fibers & await Scope finalizers FIRST.
                const interruptedCount = yield* interruptAndDrainEpochs(
                  (epoch) => epoch < command.nextEpoch,
                );
                // Step 2: Restore SQLite, MemoryCache & MemoryObjectStore atomically.
                sqlite.restore(target.sqliteBytes);
                currentSqliteBytes = target.sqliteBytes;
                currentSqliteTablesCache = target.tablesCache;
                yield* cache.restoreSnapshot(target.cacheSnapshot);
                objectStore.restoreSnapshot(target.objectSnapshot);
                lastCheckpoint = target;
                return {
                  _tag: "RestoreCheckpoint",
                  dbCheckpointId: target.id,
                  nextEpoch: command.nextEpoch,
                  interruptedCount,
                } satisfies SandboxControlResult;
              }),
            )
            .pipe(Effect.ensuring(Effect.sync(openBarrier)));
        }

        if (command._tag === "ResetRun") {
          closeBarrier();
          currentEpoch = command.epoch;
          return controlSem
            .withPermit(
              Effect.gen(function* () {
                yield* interruptAndDrainEpochs(() => true);
                checkpoints.clear();
                baselineCheckpointId = undefined;
                lastCheckpoint = undefined;
                currentSqliteBytes = undefined;
                currentSqliteTablesCache = undefined;
                nextCheckpointId = 1;
                const fresh = createMemorySqliteSnapshotController();
                const freshBytes = fresh.controller.capture();
                fresh.controller.database().close(false);
                sqlite.restore(freshBytes);
                currentSqliteBytes = freshBytes;
                yield* cache.restoreSnapshot({
                  kv: new Map(),
                  locks: new Map(),
                  leaderboards: new Map(),
                });
                objectStore.restoreSnapshot(EMPTY_OBJECT_SNAPSHOT);
                yield* runMigrationsAndSeed.pipe(
                  Effect.mapError((cause) =>
                    cause instanceof Error ? cause : new Error(String(cause)),
                  ),
                );
                const { checkpoint } = yield* captureCheckpointInternal(0);
                return {
                  _tag: "ResetRun",
                  runId: command.runId,
                  seed: command.seed,
                  epoch: command.epoch,
                  dbCheckpointId: checkpoint.id,
                } satisfies SandboxControlResult;
              }),
            )
            .pipe(Effect.ensuring(Effect.sync(openBarrier)));
        }

        if (command._tag === "CaptureCheckpoint" && command.epoch < currentEpoch) {
          return Effect.fail(
            new StaleTimelineEpochError({
              requestEpoch: command.epoch,
              currentEpoch,
            }),
          );
        }

        return controlSem.withPermit(
          Effect.gen(function* () {
            if (command._tag === "CaptureCheckpoint") {
              if (command.epoch < currentEpoch) {
                return yield* new StaleTimelineEpochError({
                  requestEpoch: command.epoch,
                  currentEpoch,
                });
              }
              const { checkpoint, deduplicated } = yield* captureCheckpointInternal(command.step);
              return {
                _tag: "CaptureCheckpoint",
                dbCheckpointId: checkpoint.id,
                step: command.step,
                epoch: command.epoch,
                deduplicated,
                serializeCount: sqlite.serializeCount(),
              } satisfies SandboxControlResult;
            }

            const target = checkpoints.get(command.dbCheckpointId);
            if (!target) {
              return yield* new UnknownCheckpointError({
                dbCheckpointId: command.dbCheckpointId,
              });
            }
            const prevId = command.prevCheckpointId ?? target.prevId;
            const prev = prevId !== undefined ? checkpoints.get(prevId) : undefined;
            if (command.prevCheckpointId !== undefined && !prev) {
              return yield* new UnknownCheckpointError({
                dbCheckpointId: command.prevCheckpointId,
              });
            }

            target.tablesCache ??= extractSqliteTables(target.sqliteBytes, limits);
            if (target.sqliteBytes === currentSqliteBytes) {
              currentSqliteTablesCache = target.tablesCache;
            }
            if (prev) {
              prev.tablesCache ??= extractSqliteTables(prev.sqliteBytes, limits);
            }
            const prevTables = prev?.tablesCache ?? EMPTY_TABLES_SNAPSHOT;
            const diffs =
              prev && prev.id === target.id ? [] : diffSqliteTables(prevTables, target.tablesCache);

            return {
              _tag: "InspectStep",
              dbCheckpointId: target.id,
              ...(prev ? { prevCheckpointId: prev.id } : {}),
              step: target.step,
              sqlite: {
                tables: target.tablesCache.tables.map(({ rowMap: _rowMap, ...rest }) => rest),
                diffs,
                truncated: target.tablesCache.truncated,
              },
              cache: inspectCacheSnapshot(target.cacheSnapshot, limits),
              objectStore: inspectObjectSnapshot(
                target.objectSnapshot,
                prev?.objectSnapshot ?? EMPTY_OBJECT_SNAPSHOT,
                limits,
              ),
            } satisfies SandboxControlResult;
          }),
        );
      });

    return {
      sqlite,
      cache,
      objectStore,
      currentEpoch: () => currentEpoch,
      activeInFlightCount: () => inFlight.size,
      dispatchRpc,
      control,
    };
  });
}

const WsRpcFrameSchema = Schema.Struct({
  id: Schema.Union([Schema.String, Schema.Int]),
  tag: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  payload: Schema.optional(Schema.Unknown),
  timelineEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const decodeWsRpcFrame = Schema.decodeUnknownResult(WsRpcFrameSchema, {
  onExcessProperty: "error",
});

export interface SandboxRoutesOptions<Rpcs extends Rpc.Any = never, E = never, R = never> {
  readonly session: { readonly url: string; readonly token: string };
  readonly serverOptions?: CreateSandboxServerOptions<Rpcs, E, R>;
  readonly maxBodyBytes?: number;
}

/**
 * Mounts `/_sandbox/ctl`, `/_sandbox/rpc`, and `/_sandbox/rpc/ws` on `ServerServiceKey`
 * strictly protected by `authGuard` (loopback Host + exact Origin + Bearer token / WS subprotocol).
 */
export const mountSandboxRoutes = <Rpcs extends Rpc.Any = never, E = never, R = never>({
  session,
  serverOptions,
  maxBodyBytes = DEFAULT_JSON_BODY_MAX_BYTES,
}: SandboxRoutesOptions<Rpcs, E, R>): Effect.Effect<
  SandboxServerHandle,
  DuplicateRegistrationError | E | Error,
  Scope.Scope | ServerServiceKey | Exclude<R, SandboxHandlerEnv>
> =>
  Effect.gen(function* () {
    const server = yield* ServerServiceKey;
    const sandbox = yield* createSandboxServer(serverOptions);
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const origin = new URL(session.url).origin;
    const auth = { origin, token: session.token };
    const owner = "sandbox-routes";

    yield* server.route(
      "/_sandbox/ctl",
      async (request) => {
        const refused = refusePostRequest(request, auth);
        if (refused) return refused;
        const parsed = await decodeStrictJsonBody(
          request,
          SandboxControlCommandSchema,
          maxBodyBytes,
        );
        if (Result.isFailure(parsed)) return parsed.failure;
        const exit = await runPromise(Effect.exit(sandbox.control(parsed.success)));
        if (Exit.isSuccess(exit)) {
          return Response.json(exit.value, { headers: NO_STORE });
        }
        const info = extractFailureInfo(exit.cause);
        const status =
          info.errorTag === "StaleTimelineEpochError"
            ? 409
            : info.errorTag === "UnknownCheckpointError"
              ? 404
              : 400;
        return Response.json(
          { ok: false, errorTag: info.errorTag, errorMessage: info.errorMessage },
          { status, headers: NO_STORE },
        );
      },
      owner,
    );

    yield* server.route(
      "/_sandbox/rpc",
      async (request) => {
        const refused = refusePostRequest(request, auth);
        if (refused) return refused;
        const parsed = await decodeStrictJsonBody(request, SandboxRpcRequestSchema, maxBodyBytes);
        if (Result.isFailure(parsed)) return parsed.failure;
        const exit = await runPromise(Effect.exit(sandbox.dispatchRpc(parsed.success)));
        if (Exit.isSuccess(exit)) {
          return Response.json(exit.value, { headers: NO_STORE });
        }
        const info = extractFailureInfo(exit.cause);
        const status =
          info.errorTag === "StaleTimelineEpochError"
            ? 409
            : info.errorTag === "UnknownSandboxRpcError"
              ? 404
              : 400;
        return Response.json(
          { ok: false, errorTag: info.errorTag, errorMessage: info.errorMessage },
          { status, headers: NO_STORE },
        );
      },
      owner,
    );

    const sockets = new Map<EffectSocket<null>, Set<Fiber.Fiber<unknown, unknown>>>();
    yield* server.socket<null>(
      "/_sandbox/rpc/ws",
      {
        protocol: SANDBOX_WS_PROTOCOL,
        upgrade: (request) =>
          refuseEditorWsUpgrade(request, {
            origin,
            protocol: SANDBOX_WS_PROTOCOL,
            token: session.token,
          }) ?? null,
        open(socket) {
          sockets.set(socket, new Set());
        },
        message(socket, raw) {
          const byteLength =
            typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
          if (byteLength > maxBodyBytes) {
            socket.send(
              JSON.stringify({
                ok: false,
                errorTag: "PayloadTooLarge",
                errorMessage: `WebSocket RPC frame exceeds ${maxBodyBytes} bytes limit`,
              }),
            );
            return;
          }
          const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            socket.send(
              JSON.stringify({ ok: false, errorTag: "InvalidJson", errorMessage: "Expected JSON" }),
            );
            return;
          }
          const decoded = decodeWsRpcFrame(json);
          if (Result.isFailure(decoded)) {
            socket.send(
              JSON.stringify({
                ok: false,
                errorTag: "InvalidFrame",
                errorMessage: String(decoded.failure),
              }),
            );
            return;
          }
          const frame = decoded.success;
          const activeFibers = sockets.get(socket);
          if (!activeFibers) return;
          let trackedFiber: Fiber.Fiber<unknown, unknown> | undefined;
          void runPromise(
            Effect.withFiber((fiber) => {
              trackedFiber = fiber;
              activeFibers.add(fiber);
              return Effect.exit(sandbox.dispatchRpc(frame));
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (trackedFiber) activeFibers.delete(trackedFiber);
                }),
              ),
            ),
          ).then(
            (exit) => {
              if (!sockets.has(socket)) return;
              if (Exit.isSuccess(exit)) {
                socket.send(JSON.stringify({ id: frame.id, ...exit.value }));
              } else {
                const info = extractFailureInfo(exit.cause);
                socket.send(
                  JSON.stringify({
                    id: frame.id,
                    ok: false,
                    tag: frame.tag,
                    timelineEpoch: frame.timelineEpoch,
                    errorTag: info.errorTag,
                    errorMessage: info.errorMessage,
                  }),
                );
              }
            },
            () => {
              // Socket closed or request fiber interrupted; cleanup handled in Effect.ensuring & close().
            },
          );
        },
        close(socket) {
          const activeFibers = sockets.get(socket);
          sockets.delete(socket);
          if (activeFibers) {
            for (const fiber of activeFibers) {
              fiber.interruptUnsafe();
            }
            activeFibers.clear();
          }
        },
      },
      owner,
    );

    return sandbox;
  });

export const sandboxRoutes = <Rpcs extends Rpc.Any = never, E = never, R = never>(
  options: SandboxRoutesOptions<Rpcs, E, R>,
) =>
  definePlugin({
    name: "sandbox-routes",
    requires: [ServerServiceKey],
    layer: () => Layer.effectDiscard(mountSandboxRoutes(options)),
  });
