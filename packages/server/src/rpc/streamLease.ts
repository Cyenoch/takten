import {
  Clock,
  Context,
  Deferred,
  type Duration,
  Effect,
  Exit,
  Schedule,
  Scope,
  Stream,
} from "effect";
import { type RpcMessage, RpcSchema } from "effect/rpc";
import { SqlClient } from "effect/sql";

import { CurrentPlayer, SessionAuthority, Unauthorized } from "../auth";
import { condemnActiveTransactionConnection } from "../db/bunSqlClient";
import { type ActiveRpcRequestInstance, CurrentRpcRequestInstance } from "./services";

export type StreamLeaseState =
  | {
      readonly _tag: "Active";
      readonly sessionId: string;
      readonly playerId: string;
      readonly sessionEpoch: bigint;
      expiresAtMs: number;
    }
  | {
      readonly _tag: "Terminating";
      readonly reason: "expired" | "revoked";
      readonly sealedAtMs: number;
    }
  | {
      readonly _tag: "Closed";
    };

export interface StreamLeaseHandle {
  readonly clientId: number;
  readonly requestId: RpcMessage.RequestId;
  readonly instance: ActiveRpcRequestInstance;
  state: StreamLeaseState;
  outboundSealed: boolean;
  terminalExitSent: boolean;
  readonly stopDeferred: Deferred.Deferred<never, Unauthorized>;
  readonly sendSyntheticUnauthorizedExit: (reason: "expired" | "revoked") => void;
}

export interface StreamLeaseTransportHooks {
  readonly closeClientPhase1Sync: (clientId: number, code: number, reason: string) => void;
  readonly notifyDisconnectPhase2Sync: (clientId: number) => void;
}

export interface StreamLeaseRegistryService {
  readonly register: (lease: StreamLeaseHandle) => void;
  readonly unregister: (lease: StreamLeaseHandle) => void;
  readonly getByClientRequest: (
    clientId: number,
    requestId: string | number,
  ) => StreamLeaseHandle | undefined;
  readonly sealStreamLeaseOutboundSync: (
    lease: StreamLeaseHandle,
    reason: "expired" | "revoked",
    nowMs?: number,
  ) => boolean;
  readonly revokeSessionSync: (sessionId: string) => number;
  readonly extendSessionExpirySync: (
    sessionId: string,
    nextEpoch: bigint,
    nextExpiresAtMs: number,
  ) => number;
  readonly sealClientLeasesSync: (clientId: number) => void;
  readonly bindTransportHooks: (hooks: StreamLeaseTransportHooks) => void;
  readonly tripPatrolCircuitBreakerSync: (nowMs?: number) => number;
  readonly activeCount: () => number;
  readonly sessionBucketCount: () => number;
}

export class StreamLeaseRegistry extends Context.Service<
  StreamLeaseRegistry,
  StreamLeaseRegistryService
>()("@takten/server/rpc/StreamLeaseRegistry") {}

function makeClientReqKey(clientId: number, requestId: string | number): string {
  return `${clientId}:${typeof requestId}:${String(requestId)}`;
}

/**
 * Creates the server-wide `StreamLeaseRegistry` implementing Two-Phase Push Stream Revocation:
 * - Phase 1 (`sealStreamLeaseOutboundSync`): O(1) synchronous outbound gate seal + single synthetic `Unauthorized` wire `Exit`, zero inline fiber wakeup;
 * - Phase 2 (`setTimeout(..., 0)` macrotask): drains `pendingLeaseWakeups`, completes `stopDeferred`, and interrupts the exact `ActiveRpcRequestInstance` fiber via `RpcSchema.ClientAbort.annotation`.
 */
export function createStreamLeaseRegistry(): StreamLeaseRegistryService {
  const byClientRequest = new Map<string, StreamLeaseHandle>();
  const bySessionId = new Map<string, Set<StreamLeaseHandle>>();
  const byClientId = new Map<number, Set<StreamLeaseHandle>>();
  let transportHooks: StreamLeaseTransportHooks | undefined;

  const pendingLeaseWakeups: Array<{
    readonly lease: StreamLeaseHandle;
    readonly reason: "expired" | "revoked";
  }> = [];
  const pendingCircuitBreakerDisconnects = new Set<number>();
  let macrotaskScheduled = false;

  const removeFromBySessionIdO1 = (lease: StreamLeaseHandle): void => {
    if (lease.state._tag !== "Active") {
      return;
    }
    const sid = lease.state.sessionId;
    const sesSet = bySessionId.get(sid);
    if (sesSet !== undefined) {
      sesSet.delete(lease);
      if (sesSet.size === 0) {
        bySessionId.delete(sid);
      }
    }
  };

  const ensureDeferredMacrotaskScheduled = () => {
    if (
      macrotaskScheduled ||
      (pendingLeaseWakeups.length === 0 && pendingCircuitBreakerDisconnects.size === 0)
    ) {
      return;
    }
    macrotaskScheduled = true;
    const timer = setTimeout(() => {
      macrotaskScheduled = false;
      const batch = pendingLeaseWakeups.splice(0, pendingLeaseWakeups.length);
      const disconnectsBatch = Array.from(pendingCircuitBreakerDisconnects);
      pendingCircuitBreakerDisconnects.clear();

      for (const { lease, reason } of batch) {
        if (lease.state._tag === "Closed") {
          continue;
        }
        Deferred.doneUnsafe(lease.stopDeferred, Exit.fail(new Unauthorized({ reason })));
        if (!lease.instance.settled && lease.instance.fiber.pollUnsafe() === undefined) {
          lease.instance.fiber.interruptUnsafe(undefined, RpcSchema.ClientAbort.annotation);
        }
      }

      for (const clientId of disconnectsBatch) {
        transportHooks?.notifyDisconnectPhase2Sync(clientId);
      }
    }, 0);
    (timer as { unref?: () => void }).unref?.();
  };

  const sealStreamLeaseOutboundSync: StreamLeaseRegistryService["sealStreamLeaseOutboundSync"] = (
    lease,
    reason,
    nowMs = Date.now(),
  ) => {
    if (lease.state._tag !== "Active") {
      return false;
    }
    // O(1) immediate removal from bySessionId before transitioning out of Active
    removeFromBySessionIdO1(lease);
    lease.state = {
      _tag: "Terminating",
      reason,
      sealedAtMs: nowMs,
    };
    lease.outboundSealed = true;
    if (!lease.terminalExitSent) {
      lease.terminalExitSent = true;
      lease.sendSyntheticUnauthorizedExit(reason);
    }
    pendingLeaseWakeups.push({ lease, reason });
    ensureDeferredMacrotaskScheduled();
    return true;
  };

  return {
    register(lease) {
      const key = makeClientReqKey(lease.clientId, lease.requestId);
      byClientRequest.set(key, lease);

      let clientSet = byClientId.get(lease.clientId);
      if (!clientSet) {
        clientSet = new Set();
        byClientId.set(lease.clientId, clientSet);
      }
      clientSet.add(lease);

      if (lease.state._tag === "Active") {
        let sesSet = bySessionId.get(lease.state.sessionId);
        if (!sesSet) {
          sesSet = new Set();
          bySessionId.set(lease.state.sessionId, sesSet);
        }
        sesSet.add(lease);
      }
    },

    unregister(lease) {
      removeFromBySessionIdO1(lease);
      lease.state = { _tag: "Closed" };
      lease.outboundSealed = true;

      byClientRequest.delete(makeClientReqKey(lease.clientId, lease.requestId));

      const clientSet = byClientId.get(lease.clientId);
      if (clientSet) {
        clientSet.delete(lease);
        if (clientSet.size === 0) {
          byClientId.delete(lease.clientId);
        }
      }
    },

    getByClientRequest(clientId, requestId) {
      return byClientRequest.get(makeClientReqKey(clientId, requestId));
    },

    sealStreamLeaseOutboundSync,

    revokeSessionSync(sessionId) {
      const sesSet = bySessionId.get(sessionId);
      if (!sesSet || sesSet.size === 0) {
        return 0;
      }
      const snapshot = Array.from(sesSet);
      bySessionId.delete(sessionId);
      let count = 0;
      const nowMs = Date.now();
      for (const lease of snapshot) {
        if (sealStreamLeaseOutboundSync(lease, "revoked", nowMs)) {
          count += 1;
        }
      }
      return count;
    },

    extendSessionExpirySync(sessionId, nextEpoch, nextExpiresAtMs) {
      const sesSet = bySessionId.get(sessionId);
      if (!sesSet) return 0;
      let updated = 0;
      for (const lease of sesSet) {
        if (lease.state._tag === "Active" && nextEpoch >= lease.state.sessionEpoch) {
          lease.state = {
            ...lease.state,
            sessionEpoch: nextEpoch,
            expiresAtMs: Math.max(lease.state.expiresAtMs, nextExpiresAtMs),
          };
          updated += 1;
        }
      }
      return updated;
    },

    sealClientLeasesSync(clientId) {
      const clientSet = byClientId.get(clientId);
      if (!clientSet) return;
      for (const lease of Array.from(clientSet)) {
        lease.outboundSealed = true;
        lease.terminalExitSent = true;
        if (lease.state._tag === "Active") {
          removeFromBySessionIdO1(lease);
          lease.state = {
            _tag: "Terminating",
            reason: "revoked",
            sealedAtMs: Date.now(),
          };
          pendingLeaseWakeups.push({ lease, reason: "revoked" });
        }
      }
      ensureDeferredMacrotaskScheduled();
    },

    bindTransportHooks(hooks) {
      transportHooks = hooks;
    },

    tripPatrolCircuitBreakerSync(nowMs = Date.now()) {
      const affectedClientIds = Array.from(byClientId.keys());
      let sealedCount = 0;
      for (const clientId of affectedClientIds) {
        const clientSet = byClientId.get(clientId);
        if (clientSet !== undefined) {
          for (const lease of Array.from(clientSet)) {
            if (sealStreamLeaseOutboundSync(lease, "revoked", nowMs)) {
              sealedCount += 1;
            }
          }
        }
        // Phase 1: synchronously close socket with 1011 & remove from active map;
        // disconnects/interrupts are deferred to Phase 2 macrotask!
        transportHooks?.closeClientPhase1Sync(
          clientId,
          1011,
          "Session patrol circuit breaker tripped",
        );
        pendingCircuitBreakerDisconnects.add(clientId);
      }
      ensureDeferredMacrotaskScheduled();
      return sealedCount;
    },

    activeCount: () => byClientRequest.size,

    sessionBucketCount: () => bySessionId.size,
  };
}

export interface OutboundSyntheticSender {
  readonly sendUnauthorizedExit: (
    clientId: number,
    requestId: RpcMessage.RequestId,
    reason: "expired" | "revoked",
  ) => void;
}

export class CurrentOutboundSyntheticSender extends Context.Service<
  CurrentOutboundSyntheticSender,
  OutboundSyntheticSender
>()("@takten/server/rpc/CurrentOutboundSyntheticSender") {}

export interface GuardAuthedPushStreamOptions {
  /** Non-blocking steady-grid patrol interval (default `"15 seconds"`). */
  readonly patrolInterval?: Duration.Input;
  /** Per-patrol DB check timeout (default `"2 seconds"`). */
  readonly patrolCheckTimeout?: Duration.Input;
  /** Consecutive patrol failures before fail-closed stream cutoff (default `2`). */
  readonly maxConsecutivePatrolFailures?: number;
  /** Optional custom patrol check returning `"ok" | "revoked" | "expired"` (or failing on transient DB error). */
  readonly verifySessionStillActive?: (principal: {
    readonly sessionId: string;
    readonly playerId: string;
    readonly sessionEpoch: bigint;
  }) => Effect.Effect<"ok" | "revoked" | "expired", unknown>;
}

/**
 * Wraps an authenticated server push `Stream` in the 4-stage `StreamLeaseHandle` guard:
 * 1. Registers the stream lease on `StreamLeaseRegistry` (`Active -> Terminating -> Closed`);
 * 2. Checks synchronous outbound seal & wall-clock `expiresAtMs` before every chunk emission;
 * 3. Interrupts stalled upstream pulls immediately when `stopDeferred` fires;
 * 4. Runs a steady-grid `Schedule.fixed` background session patrol with `N = 2` fail-closed circuit breaker
 *    (condemning dirty SQL connections on DB timeout via `condemnActiveTransactionConnection`).
 */
export const guardAuthedPushStream = <A, E, R>(
  source: Stream.Stream<A, E, R>,
  options: GuardAuthedPushStreamOptions = {},
): Stream.Stream<
  A,
  E | Unauthorized,
  R | CurrentPlayer | CurrentRpcRequestInstance | StreamLeaseRegistry
> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const principal = yield* CurrentPlayer;
      const instance = yield* CurrentRpcRequestInstance;
      const registry = yield* StreamLeaseRegistry;
      const syntheticSenderOpt = yield* Effect.serviceOption(CurrentOutboundSyntheticSender);
      const authorityOpt = yield* Effect.serviceOption(SessionAuthority);
      const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
      const clock = yield* Clock.Clock;
      const scope = yield* Scope.Scope;

      const nowMs = clock.currentTimeMillisUnsafe();
      if (nowMs >= principal.expiresAtMs) {
        return Stream.fail(new Unauthorized({ reason: "expired" }));
      }

      const stopDeferred = Deferred.makeUnsafe<never, Unauthorized>();
      const lease: StreamLeaseHandle = {
        clientId: instance.clientId,
        requestId: instance.requestId,
        instance,
        state: {
          _tag: "Active",
          sessionId: principal.sessionId,
          playerId: principal.playerId,
          sessionEpoch: principal.sessionEpoch,
          expiresAtMs: principal.expiresAtMs,
        },
        outboundSealed: false,
        terminalExitSent: false,
        stopDeferred,
        sendSyntheticUnauthorizedExit: (reason) => {
          if (syntheticSenderOpt._tag === "Some") {
            syntheticSenderOpt.value.sendUnauthorizedExit(
              instance.clientId,
              instance.requestId,
              reason,
            );
          }
        },
      };

      registry.register(lease);
      // Unregister from `byClientRequest` ONLY after `instance.settled === true` (after RpcServer's
      // `respond(exit)` has already run!) so RpcServer's post-interruption `Exit` cannot emit a duplicate frame!
      instance.onSettledCallbacks.push(() => {
        registry.unregister(lease);
      });
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          if (instance.settled) {
            registry.unregister(lease);
          }
        }),
      );

      // Steady-grid background patrol (Schedule.fixed prevents drift!)
      const patrolInterval = options.patrolInterval ?? "15 seconds";
      const patrolTimeout = options.patrolCheckTimeout ?? "2 seconds";
      const maxFailures = options.maxConsecutivePatrolFailures ?? 2;
      let consecutiveFailures = 0;

      const checkOnce: Effect.Effect<void> = Effect.gen(function* () {
        if (lease.state._tag !== "Active") {
          return;
        }
        const tickNow = clock.currentTimeMillisUnsafe();
        if (tickNow >= lease.state.expiresAtMs) {
          registry.sealStreamLeaseOutboundSync(lease, "expired", tickNow);
          return;
        }

        if (options.verifySessionStillActive !== undefined) {
          const checkEff = options.verifySessionStillActive({
            sessionId: lease.state.sessionId,
            playerId: lease.state.playerId,
            sessionEpoch: lease.state.sessionEpoch,
          });
          const timedExit = yield* Effect.exit(Effect.timeoutOption(checkEff, patrolTimeout));
          if (!Exit.isSuccess(timedExit) || timedExit.value._tag === "None") {
            if (sqlOpt._tag === "Some") {
              yield* condemnActiveTransactionConnection(sqlOpt.value);
            }
            consecutiveFailures += 1;
            if (consecutiveFailures >= maxFailures) {
              registry.tripPatrolCircuitBreakerSync(clock.currentTimeMillisUnsafe());
            }
            return;
          }
          consecutiveFailures = 0;
          if (timedExit.value.value !== "ok") {
            registry.sealStreamLeaseOutboundSync(
              lease,
              timedExit.value.value,
              clock.currentTimeMillisUnsafe(),
            );
          }
          return;
        }

        if (authorityOpt._tag === "Some" && sqlOpt._tag === "Some") {
          const sql = sqlOpt.value;
          const sessionIdToCheck = lease.state.sessionId;
          const dbExit = yield* Effect.exit(
            Effect.timeoutOption(
              sql.withTransaction(
                sql<{ readonly revoked_at_ms: unknown }>`
                  SELECT revoked_at_ms FROM auth_sessions WHERE session_id = ${sessionIdToCheck}
                `.pipe(Effect.onInterrupt(() => condemnActiveTransactionConnection(sql))),
              ),
              patrolTimeout,
            ),
          );
          if (!Exit.isSuccess(dbExit) || dbExit.value._tag === "None") {
            consecutiveFailures += 1;
            if (consecutiveFailures >= maxFailures) {
              registry.tripPatrolCircuitBreakerSync(clock.currentTimeMillisUnsafe());
            }
            return;
          }
          consecutiveFailures = 0;
          const row = dbExit.value.value[0];
          if (!row || (row.revoked_at_ms !== null && row.revoked_at_ms !== undefined)) {
            registry.sealStreamLeaseOutboundSync(lease, "revoked", clock.currentTimeMillisUnsafe());
          }
        }
      });

      yield* Stream.fromSchedule(Schedule.fixed(patrolInterval)).pipe(
        Stream.runForEach(() => checkOnce),
        Effect.forkIn(scope),
      );

      // Gate every chunk & interrupt immediately when stopDeferred resolves
      return source.pipe(
        Stream.tap(() =>
          Effect.suspend(() => {
            if (lease.state._tag === "Terminating") {
              return Effect.fail(new Unauthorized({ reason: lease.state.reason }));
            }
            if (lease.state._tag === "Closed") {
              return Effect.interrupt;
            }
            const curNow = clock.currentTimeMillisUnsafe();
            if (curNow >= lease.state.expiresAtMs) {
              registry.sealStreamLeaseOutboundSync(lease, "expired", curNow);
              return Effect.fail(new Unauthorized({ reason: "expired" }));
            }
            return Effect.void;
          }),
        ),
        Stream.interruptWhen(
          Effect.matchCauseEffect(Deferred.await(stopDeferred), {
            onFailure: (cause) => Effect.failCause(cause),
            onSuccess: () => Effect.void,
          }),
        ),
      );
    }),
  );
