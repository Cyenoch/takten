import { Context, Deferred, Duration, Effect, Exit, Option } from "effect";

import { ResourceExhausted } from "./services";

export interface ConnBudgetOptions {
  readonly maxConnections?: number;
  readonly maxConnectionsPerIp?: number;
  readonly maxUnauthedConnections?: number;
  readonly unauthedTimeoutMs?: number;
}

export interface ConnPermit {
  readonly clientId: number;
  readonly ip: string;
  readonly markAuthenticated: (playerId: string) => void;
  readonly isAuthenticated: () => boolean;
  readonly isTimedOut: () => boolean;
  readonly release: () => void;
}

export interface ConnBudgetSnapshot {
  readonly activeConnections: number;
  readonly unauthedConnections: number;
  readonly trackedIps: number;
}

export interface ConnBudgetService {
  readonly acquireUpgradePermitSync: (input: {
    readonly ip: string;
    readonly onUnauthedTimeout: () => void;
  }) =>
    | { readonly ok: true; readonly permit: ConnPermit }
    | { readonly ok: false; readonly error: ResourceExhausted };
  readonly markClientAuthenticated: (clientId: number, playerId: string) => void;
  readonly snapshot: () => ConnBudgetSnapshot;
}

export class ConnBudget extends Context.Service<ConnBudget, ConnBudgetService>()(
  "@takten/server/rpc/ConnBudget",
) {}

export function createConnBudget(options: ConnBudgetOptions = {}): ConnBudgetService {
  const maxConnections = options.maxConnections ?? 4_096;
  const maxConnectionsPerIp = options.maxConnectionsPerIp ?? 32;
  const maxUnauthedConnections = options.maxUnauthedConnections ?? 1_024;
  const unauthedTimeoutMs = options.unauthedTimeoutMs ?? 10_000;

  let nextClientId = 0;
  let activeConnections = 0;
  let unauthedConnections = 0;
  const perIpCounts = new Map<string, number>();
  const activePermitsByClient = new Map<number, ConnPermit>();

  return {
    acquireUpgradePermitSync(input) {
      const normalizedIp = input.ip.trim() || "unknown";
      if (activeConnections >= maxConnections) {
        return {
          ok: false,
          error: new ResourceExhausted({
            dimension: "connections",
            retryAfterMs: 1_000,
          }),
        };
      }
      const ipCount = perIpCounts.get(normalizedIp) ?? 0;
      if (ipCount >= maxConnectionsPerIp) {
        return {
          ok: false,
          error: new ResourceExhausted({
            dimension: "ip_connections",
            retryAfterMs: 1_000,
          }),
        };
      }
      if (unauthedConnections >= maxUnauthedConnections) {
        return {
          ok: false,
          error: new ResourceExhausted({
            dimension: "unauthed_connections",
            retryAfterMs: 500,
          }),
        };
      }

      const clientId = ++nextClientId;
      activeConnections += 1;
      unauthedConnections += 1;
      perIpCounts.set(normalizedIp, ipCount + 1);

      let authenticated = false;
      let released = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        if (released || authenticated) return;
        timedOut = true;
        input.onUnauthedTimeout();
      }, unauthedTimeoutMs);
      (timer as { unref?: () => void }).unref?.();

      const permit: ConnPermit = {
        clientId,
        ip: normalizedIp,
        markAuthenticated(_playerId) {
          if (released || authenticated || timedOut) return;
          authenticated = true;
          unauthedConnections = Math.max(0, unauthedConnections - 1);
          clearTimeout(timer);
        },
        isAuthenticated: () => authenticated,
        isTimedOut: () => timedOut,
        release() {
          if (released) return;
          released = true;
          clearTimeout(timer);
          activePermitsByClient.delete(clientId);
          activeConnections = Math.max(0, activeConnections - 1);
          if (!authenticated) {
            unauthedConnections = Math.max(0, unauthedConnections - 1);
          }
          const curIp = perIpCounts.get(normalizedIp) ?? 0;
          if (curIp <= 1) {
            perIpCounts.delete(normalizedIp);
          } else {
            perIpCounts.set(normalizedIp, curIp - 1);
          }
        },
      };

      activePermitsByClient.set(clientId, permit);
      return { ok: true, permit };
    },

    markClientAuthenticated(clientId, playerId) {
      activePermitsByClient.get(clientId)?.markAuthenticated(playerId);
    },

    snapshot: () => ({
      activeConnections,
      unauthedConnections,
      trackedIps: perIpCounts.size,
    }),
  };
}

export interface WorkBudgetOptions {
  readonly maxHttpBatchSize?: number;
  readonly maxHttpConcurrentRequests?: number;
  readonly maxHttpBodyBytes?: number;
  readonly maxInFlightPerClient?: number;
  readonly maxGlobalStreams?: number;
  readonly maxStreamsPerPlayer?: number;
  readonly maxStreamsPerClient?: number;
  readonly maxActiveUnary?: number;
  readonly maxQueuedUnary?: number;
  readonly unaryQueueTimeoutMs?: number;
}

export interface WorkPermit {
  readonly bindPlayer: (playerId: string) => Effect.Effect<void, ResourceExhausted>;
  readonly release: () => void;
}

export interface WorkBudgetSnapshot {
  readonly activeUnary: number;
  readonly queuedUnary: number;
  readonly activeStreams: number;
  readonly activeHttpExchanges: number;
  readonly trackedClients: number;
  readonly trackedStreamPlayers: number;
}

export interface WorkBudgetService {
  readonly options: Required<WorkBudgetOptions>;
  readonly acquireRpcPermit: (input: {
    readonly clientId: number;
    readonly isStream: boolean;
  }) => Effect.Effect<WorkPermit, ResourceExhausted>;
  readonly acquireHttpExchangePermitSync: (
    batchCount: number,
  ) =>
    | { readonly ok: true; readonly release: () => void }
    | { readonly ok: false; readonly error: ResourceExhausted };
  readonly snapshot: () => WorkBudgetSnapshot;
}

export class WorkBudget extends Context.Service<WorkBudget, WorkBudgetService>()(
  "@takten/server/rpc/WorkBudget",
) {}

interface UnaryWaiter {
  readonly granted: Deferred.Deferred<void>;
  cancelled: boolean;
}

export function createWorkBudget(rawOptions: WorkBudgetOptions = {}): WorkBudgetService {
  const opts: Required<WorkBudgetOptions> = {
    maxHttpBatchSize: rawOptions.maxHttpBatchSize ?? 16,
    maxHttpConcurrentRequests: rawOptions.maxHttpConcurrentRequests ?? 128,
    maxHttpBodyBytes: rawOptions.maxHttpBodyBytes ?? 262_144,
    maxInFlightPerClient: rawOptions.maxInFlightPerClient ?? 32,
    maxGlobalStreams: rawOptions.maxGlobalStreams ?? 2_048,
    maxStreamsPerPlayer: rawOptions.maxStreamsPerPlayer ?? 8,
    maxStreamsPerClient: rawOptions.maxStreamsPerClient ?? 4,
    maxActiveUnary: rawOptions.maxActiveUnary ?? 256,
    maxQueuedUnary: rawOptions.maxQueuedUnary ?? 512,
    unaryQueueTimeoutMs: rawOptions.unaryQueueTimeoutMs ?? 2_000,
  };

  let activeUnary = 0;
  let activeStreams = 0;
  let activeHttpExchanges = 0;
  const inFlightByClient = new Map<number, number>();
  const streamsByClient = new Map<number, number>();
  const streamsByPlayer = new Map<string, number>();
  const unaryWaiters: Array<UnaryWaiter> = [];

  const incMap = <K>(map: Map<K, number>, key: K) => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };

  const decMap = <K>(map: Map<K, number>, key: K) => {
    const cur = map.get(key) ?? 0;
    if (cur <= 1) {
      map.delete(key);
    } else {
      map.set(key, cur - 1);
    }
  };

  const releaseOneUnarySlot = () => {
    while (unaryWaiters.length > 0) {
      const next = unaryWaiters.shift()!;
      if (next.cancelled) continue;
      // Ownership of the activeUnary slot transfers directly to `next`!
      Deferred.doneUnsafe(next.granted, Exit.void);
      return;
    }
    activeUnary = Math.max(0, activeUnary - 1);
  };

  const removeUnaryWaiter = (waiter: UnaryWaiter) => {
    const idx = unaryWaiters.indexOf(waiter);
    if (idx !== -1) {
      unaryWaiters.splice(idx, 1);
    }
  };

  const makeUnarySlotHandle = () => {
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        releaseOneUnarySlot();
      },
    };
  };

  const acquireUnarySlot: Effect.Effect<{ readonly release: () => void }, ResourceExhausted> =
    Effect.suspend(() => {
      if (activeUnary < opts.maxActiveUnary) {
        activeUnary += 1;
        return Effect.succeed(makeUnarySlotHandle());
      }

      if (unaryWaiters.length >= opts.maxQueuedUnary) {
        return Effect.fail(
          new ResourceExhausted({
            dimension: "unary_queue",
            retryAfterMs: 100,
          }),
        );
      }

      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const waiter: UnaryWaiter = {
            granted: Deferred.makeUnsafe<void>(),
            cancelled: false,
          };
          unaryWaiters.push(waiter);

          const outcomeExit = yield* Effect.exit(
            restore(
              Effect.timeoutOption(
                Deferred.await(waiter.granted),
                Duration.millis(opts.unaryQueueTimeoutMs),
              ),
            ),
          );

          if (Exit.isFailure(outcomeExit)) {
            waiter.cancelled = true;
            removeUnaryWaiter(waiter);
            if (Deferred.isDoneUnsafe(waiter.granted)) {
              releaseOneUnarySlot();
            }
            return yield* Exit.failCause(outcomeExit.cause);
          }

          if (Option.isNone(outcomeExit.value)) {
            waiter.cancelled = true;
            removeUnaryWaiter(waiter);
            if (Deferred.isDoneUnsafe(waiter.granted)) {
              releaseOneUnarySlot();
            }
            return yield* new ResourceExhausted({
              dimension: "unary_active",
              retryAfterMs: 100,
            });
          }

          return makeUnarySlotHandle();
        }),
      );
    });

  return {
    options: opts,

    acquireRpcPermit({ clientId, isStream }) {
      return Effect.gen(function* () {
        // L3: Per-client in-flight cap (applies to WebSocket clientIds > 0)
        if (clientId > 0) {
          const clientCur = inFlightByClient.get(clientId) ?? 0;
          if (clientCur >= opts.maxInFlightPerClient) {
            return yield* new ResourceExhausted({
              dimension: "client_inflight",
              retryAfterMs: 50,
            });
          }
        }

        if (isStream) {
          // L4: Stream quotas (global + per-client + deferred per-player binding)
          if (activeStreams >= opts.maxGlobalStreams) {
            return yield* new ResourceExhausted({
              dimension: "stream_global_quota",
              retryAfterMs: 250,
            });
          }
          if (clientId > 0) {
            const clientStreamCur = streamsByClient.get(clientId) ?? 0;
            if (clientStreamCur >= opts.maxStreamsPerClient) {
              return yield* new ResourceExhausted({
                dimension: "stream_client_quota",
                retryAfterMs: 250,
              });
            }
          }

          activeStreams += 1;
          if (clientId > 0) {
            incMap(inFlightByClient, clientId);
            incMap(streamsByClient, clientId);
          }

          let boundPlayerId: string | undefined;
          let released = false;

          return {
            bindPlayer: (playerId: string) =>
              Effect.suspend(() => {
                if (released || boundPlayerId !== undefined) {
                  return Effect.void;
                }
                const playerCur = streamsByPlayer.get(playerId) ?? 0;
                if (playerCur >= opts.maxStreamsPerPlayer) {
                  return Effect.fail(
                    new ResourceExhausted({
                      dimension: "stream_player_quota",
                      retryAfterMs: 250,
                    }),
                  );
                }
                boundPlayerId = playerId;
                incMap(streamsByPlayer, playerId);
                return Effect.void;
              }),
            release() {
              if (released) return;
              released = true;
              activeStreams = Math.max(0, activeStreams - 1);
              if (clientId > 0) {
                decMap(inFlightByClient, clientId);
                decMap(streamsByClient, clientId);
              }
              if (boundPlayerId !== undefined) {
                decMap(streamsByPlayer, boundPlayerId);
              }
            },
          };
        }

        // L5: Unary slot acquisition (if clientId > 0, reserve L3 first and roll back if L5 fails/interrupts)
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (clientId > 0) {
              incMap(inFlightByClient, clientId);
            }
            const unaryExit = yield* Effect.exit(restore(acquireUnarySlot));
            if (unaryExit._tag === "Failure") {
              if (clientId > 0) {
                decMap(inFlightByClient, clientId);
              }
              return yield* Effect.failCause(unaryExit.cause);
            }

            const unarySlot = unaryExit.value;
            let released = false;

            return {
              bindPlayer: () => Effect.void,
              release() {
                if (released) return;
                released = true;
                if (clientId > 0) {
                  decMap(inFlightByClient, clientId);
                }
                unarySlot.release();
              },
            };
          }),
        );
      });
    },

    acquireHttpExchangePermitSync(batchCount) {
      if (batchCount < 1 || batchCount > opts.maxHttpBatchSize) {
        return {
          ok: false,
          error: new ResourceExhausted({
            dimension: "http_batch",
            retryAfterMs: 100,
          }),
        };
      }
      if (activeHttpExchanges >= opts.maxHttpConcurrentRequests) {
        return {
          ok: false,
          error: new ResourceExhausted({
            dimension: "http_concurrency",
            retryAfterMs: 100,
          }),
        };
      }
      activeHttpExchanges += 1;
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          activeHttpExchanges = Math.max(0, activeHttpExchanges - 1);
        },
      };
    },

    snapshot: () => ({
      activeUnary,
      queuedUnary: unaryWaiters.length,
      activeStreams,
      activeHttpExchanges,
      trackedClients: inFlightByClient.size,
      trackedStreamPlayers: streamsByPlayer.size,
    }),
  };
}
