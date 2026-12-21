import { logger } from "@takten/log";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  type Fiber,
  Schedule,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { Redis } from "effect/persistence";
import { SqlClient, type SqlError } from "effect/sql";

import { randomUUID } from "../crypto";
import { settleMatch } from "../db/ledger";
import { TaktenDbMeta } from "../db/meta";
import { runNonBlockingDeadline } from "../db/pgBudgetedConn";
import type { IssuedTicket, TicketAuthority } from "../tickets";
import {
  assertPositivePgBigInt,
  decodePositivePgBigIntString,
  encodePositivePgBigIntString,
} from "../u64Codec";
import { createSplitFenceStore } from "./fenceStore";
import {
  claimRoomLeaseScript,
  issueSplitTicketByRoomScript,
  issueSplitTicketCheckScript,
  promoteElectingToActiveScript,
  releaseRoomLeaseScript,
  renewRoomLeaseScript,
} from "./luaScripts";
import {
  type ActiveSplitRoomHandle,
  type ClaimAndPromoteRoomOptions,
  DEFAULT_ACTIVE_LEASE_TTL_MS,
  DEFAULT_CLAIM_WINDOW_MS,
  DEFAULT_CLOCK_DRIFT_MARGIN_MS,
  DEFAULT_COMPENSATION_BUDGET_MS,
  DEFAULT_ELECT_TTL_MS,
  DEFAULT_LEASE_SAFETY_MARGIN_MS,
  DEFAULT_MAX_STEP1_RTT_MS,
  DEFAULT_MIN_TICKET_MARGIN_MS,
  DEFAULT_PG_PROTECT_DURATION_MS,
  DEFAULT_RENEW_BUDGET_MS,
  DEFAULT_RENEW_INTERVAL_MS,
  SplitRoomLeaseError,
  type SplitRoomLeaseTuple,
  type SplitRoomPhase,
  SplitTicketUnavailableError,
  type StagedHello,
  WS_CLOSE_SERVICE_RESTART,
  makeRedisLeaseKeys,
} from "./types";

const log = logger("server");

let globalMountGenSeq = 0n;

/**
 * Claims, fences in SQL (`takten_room_fences`), mounts via a 4-way single-winner latch,
 * activates PG `status = 'active'` (`takten_activate_room`), promotes Redis `electing -> active`,
 * and runs coupled `PG(15s) -> Redis(10s) -> Math.min` lease renewal for a V2 Split Room.
 */
export const claimAndPromoteSplitRoom = <M = void>(
  options: ClaimAndPromoteRoomOptions<M>,
): Effect.Effect<
  ActiveSplitRoomHandle<M>,
  SplitRoomLeaseError | SqlError.SqlError | Redis.RedisError,
  SqlClient.SqlClient | TaktenDbMeta | Redis.Redis | Scope.Scope
> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const meta = yield* TaktenDbMeta;
    const redis = yield* Redis.Redis;
    const roomScope = yield* Scope.Scope;
    const fenceStore = createSplitFenceStore(sql, meta);

    const monoNowMs = options.monoNowMs ?? (() => performance.now());
    const wallNowMs = options.wallNowMs ?? (() => Date.now());
    const claimWindowMs = options.claimWindowMs ?? DEFAULT_CLAIM_WINDOW_MS;
    const electTtlMs = options.electTtlMs ?? DEFAULT_ELECT_TTL_MS;
    const activeTtlMs = options.activeTtlMs ?? DEFAULT_ACTIVE_LEASE_TTL_MS;
    const pgProtectDurationMs = options.pgProtectDurationMs ?? DEFAULT_PG_PROTECT_DURATION_MS;
    const safetyMarginMs = options.safetyMarginMs ?? DEFAULT_LEASE_SAFETY_MARGIN_MS;
    const renewIntervalMs = options.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS;
    const clockDriftMarginMs = options.clockDriftMarginMs ?? DEFAULT_CLOCK_DRIFT_MARGIN_MS;
    const minTicketMarginMs = options.minTicketMarginMs ?? DEFAULT_MIN_TICKET_MARGIN_MS;
    const maxStep1RttMs = options.maxStep1RttMs ?? DEFAULT_MAX_STEP1_RTT_MS;
    const compBudgetMs = options.compensationBudgetMs ?? DEFAULT_COMPENSATION_BUDGET_MS;

    assertPositivePgBigInt(options.ownerGen, "ownerGen");
    const ownerGenStr = encodePositivePgBigIntString(options.ownerGen, "ownerGen");
    const roomIncarnation = options.roomIncarnation ?? `inc_${randomUUID()}`;
    const matchId = options.matchId ?? `match_${randomUUID()}`;
    const leaseId = options.leaseId ?? `lease_${randomUUID()}`;
    const { leaseKey, hwmKey } = makeRedisLeaseKeys(options.roomId);

    // =========================================================================
    // Step 1: Capture tPreStep1MonoMs BEFORE readonly SQL precheck; anchor immutable pClaimDeadlineMs
    // =========================================================================
    const tPreStep1MonoMs = monoNowMs();
    const pre = yield* fenceStore.precheck(options.roomId);

    if (
      (pre.status === "active" &&
        pre.leaseProtectUntilMs !== null &&
        pre.pgT0Ms < pre.leaseProtectUntilMs) ||
      (pre.status === "claiming" &&
        pre.claimExpiresAtMs !== null &&
        pre.pgT0Ms < pre.claimExpiresAtMs)
    ) {
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "ALREADY_HELD",
        detail: `PG protection window active (${pre.status}) until ${
          pre.status === "active" ? pre.leaseProtectUntilMs : pre.claimExpiresAtMs
        }`,
      });
    }

    const step1RttMs = Math.max(0, Math.ceil(monoNowMs() - tPreStep1MonoMs));
    if (step1RttMs >= maxStep1RttMs) {
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "PROMOTE_TIMEOUT",
        detail: `Step 1 RTT ${step1RttMs}ms >= maxStep1RttMs ${maxStep1RttMs}ms; read-only backoff`,
      });
    }

    const pClaimDeadlineMs = pre.pgT0Ms + (claimWindowMs - step1RttMs) - clockDriftMarginMs;
    if (!Number.isSafeInteger(pClaimDeadlineMs) || pClaimDeadlineMs <= 0) {
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "PROMOTE_TIMEOUT",
        detail: `Computed invalid pClaimDeadlineMs=${String(pClaimDeadlineMs)}`,
      });
    }
    const pgHighWaterArg =
      pre.fenceEpoch === null
        ? "0"
        : encodePositivePgBigIntString(pre.fenceEpoch, "pgHighWaterArg");

    // =========================================================================
    // Step 2: Redis Lua election (`state = "electing"`, ticket issuance forbidden)
    // =========================================================================
    const claimReply = yield* redis.eval(claimRoomLeaseScript)(
      leaseKey,
      hwmKey,
      pgHighWaterArg,
      options.ownerServerId,
      ownerGenStr,
      roomIncarnation,
      electTtlMs,
      wallNowMs(),
    );

    if (claimReply[0] === "HELD") {
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "ALREADY_HELD",
        detail: `Room lease held in state="${claimReply[1]}" by owner="${claimReply[2]}" epoch="${claimReply[3]}"`,
      });
    }
    if (claimReply[0] === "ERR_CORRUPT_FENCE_STATE" || claimReply[0] === "ERR_CORRUPT_HWM") {
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "CORRUPT_FENCE_STATE",
        detail: "Existing Redis room lease or HWM key has corrupt fence state",
      });
    }
    if (claimReply[0] === "ERR_EPOCH_EXHAUSTED") {
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "EPOCH_EXHAUSTED",
        detail: "Redis fence_epoch reached MAX_PG_BIGINT",
      });
    }
    if (claimReply[0] !== "CLAIMED" || claimReply[1] === undefined) {
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "FENCED",
        detail: `Unexpected claimRoomLease reply: ${claimReply.join(":")}`,
      });
    }

    const fenceEpochStr = claimReply[1];
    const fenceEpoch = decodePositivePgBigIntString(fenceEpochStr, "fenceEpoch");
    assertPositivePgBigInt(fenceEpoch, "fenceEpoch");

    const tuple: SplitRoomLeaseTuple = {
      roomId: options.roomId,
      matchId,
      roomIncarnation,
      fenceEpoch,
      ownerServerId: options.ownerServerId,
      ownerGen: options.ownerGen,
      leaseId,
    };

    const step1Plus2Ms = Math.max(0, Math.ceil(monoNowMs() - tPreStep1MonoMs));
    const minPromotePttlMs = Math.max(
      minTicketMarginMs,
      electTtlMs - (claimWindowMs - step1Plus2Ms) + clockDriftMarginMs,
    );

    const mountGen = ++globalMountGenSeq;
    const promoteAbsoluteDeadlineMonoMs = tPreStep1MonoMs + claimWindowMs;
    let phase: SplitRoomPhase = {
      _tag: "claiming",
    };
    let mountedRef: M | undefined;
    const stagedHellos = new Map<number, Uint8Array>();
    let routeMounted = false;
    let worldDestroyed = false;
    const compTrigger = Deferred.makeUnsafe<void>();

    const destroyWorldOnce = () => {
      if (worldDestroyed) return;
      worldDestroyed = true;
      try {
        options.onDestroyWorld?.(mountedRef);
      } catch (err) {
        log.error("split coordinator onDestroyWorld threw", {
          roomId: options.roomId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    const unmountRouteOnce = () => {
      if (!routeMounted) return;
      routeMounted = false;
      try {
        options.onUnmountRoute?.(mountGen);
      } catch (err) {
        log.error("split coordinator onUnmountRoute threw", {
          roomId: options.roomId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    const closeTransportOnce = () => {
      if (!options.transport) return;
      try {
        options.transport.broadcastClose(WS_CLOSE_SERVICE_RESTART, "service restart");
      } catch (err) {
        log.error("split coordinator transport.broadcastClose threw", {
          roomId: options.roomId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    // Bounded non-blocking Redis + SQL conditional compensation (converges to `phase = "closed"` in `finally`).
    let compStarted = false;
    const compDone = Deferred.makeUnsafe<void>();

    const runRedisCompensation = Effect.asVoid(
      runNonBlockingDeadline({
        eff: redis.eval(releaseRoomLeaseScript)(
          leaseKey,
          fenceEpochStr,
          options.ownerServerId,
          ownerGenStr,
        ),
        budgetMs: compBudgetMs,
        onAbort: (reason) => {
          if (reason === "timeout") {
            log.warn("split redis compensation timed out", {
              roomId: options.roomId,
              budgetMs: compBudgetMs,
            });
          }
        },
      }),
    );

    const runSqlCompensation = fenceStore.compensateAbort({ tuple, budgetMs: compBudgetMs });

    const runBoundedCompensationOnce: Effect.Effect<void> = Effect.uninterruptible(
      Effect.gen(function* () {
        if (compStarted) {
          yield* Deferred.await(compDone);
          return;
        }
        compStarted = true;
        unmountRouteOnce();
        closeTransportOnce();
        destroyWorldOnce();
        const unmountEff =
          options.unmountOnAbort !== undefined
            ? Effect.ignore(options.unmountOnAbort(tuple)).pipe(
                Effect.timeoutOption(`${compBudgetMs} millis`),
                Effect.asVoid,
              )
            : Effect.void;

        yield* Effect.all([runRedisCompensation, runSqlCompensation, unmountEff], {
          concurrency: "unbounded",
        }).pipe(
          Effect.asVoid,
          Effect.ensuring(
            Effect.sync(() => {
              unmountRouteOnce();
              closeTransportOnce();
              destroyWorldOnce();
              phase = { _tag: "closed", fenceEpoch };
              Deferred.doneUnsafe(compDone, Exit.void);
            }),
          ),
        );
      }),
    );

    // Register roomScope cleanup immediately after Step 2 so LIFO stops renewal first and runs compensation second.
    yield* Scope.addFinalizer(roomScope, runBoundedCompensationOnce);
    yield* Deferred.await(compTrigger).pipe(
      Effect.andThen(Effect.yieldNow),
      Effect.andThen(runBoundedCompensationOnce),
      Effect.forkIn(roomScope),
    );

    if (step1Plus2Ms >= maxStep1RttMs || monoNowMs() >= promoteAbsoluteDeadlineMonoMs) {
      yield* runBoundedCompensationOnce;
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "PROMOTE_TIMEOUT",
        detail: `Step 1+2 elapsed ${step1Plus2Ms}ms exceeded budget`,
      });
    }

    // Wrap Steps 3–4 in `Effect.onExit` so any failure or fiber interruption triggers bounded compensation immediately.
    const mountedValue = yield* Effect.gen(function* () {
      // =====================================================================
      // Step 3: SQL claim with immutable `pClaimDeadlineMs`
      // =====================================================================
      const remainingForClaimMs = Math.floor(promoteAbsoluteDeadlineMonoMs - monoNowMs());
      if (remainingForClaimMs <= 0) {
        return yield* new SplitRoomLeaseError({
          roomId: options.roomId,
          reason: "PROMOTE_TIMEOUT",
          detail: "Claim budget exhausted before Step 3 PG claim",
        });
      }

      yield* fenceStore.claim({
        tuple,
        claimDeadlineMs: pClaimDeadlineMs,
        budgetMs: remainingForClaimMs,
      });

      // =====================================================================
      // Step 4.1: Construct in-memory world (bounded by remaining claim budget & drainAbort)
      // =====================================================================
      const mountBudgetMs = Math.max(0, Math.floor(promoteAbsoluteDeadlineMonoMs - monoNowMs()));
      if (mountBudgetMs <= 0) {
        return yield* new SplitRoomLeaseError({
          roomId: options.roomId,
          reason: "PROMOTE_TIMEOUT",
          detail: "Claim budget exhausted before mountRoom",
        });
      }

      type PreMountOutcome =
        | { readonly _tag: "mounted"; readonly value: M }
        | { readonly _tag: "mount_failed"; readonly detail: string }
        | { readonly _tag: "claim_timeout" }
        | { readonly _tag: "drain_aborted" };

      const mountEff = Effect.matchCauseEffect(options.mountRoom(tuple), {
        onFailure: (cause) =>
          Effect.succeed<PreMountOutcome>({ _tag: "mount_failed", detail: String(cause) }),
        onSuccess: (value) => Effect.succeed<PreMountOutcome>({ _tag: "mounted", value }),
      });

      const racedMount =
        options.drainAbort !== undefined
          ? Effect.raceFirst(
              mountEff,
              Deferred.await(options.drainAbort).pipe(
                Effect.as<PreMountOutcome>({ _tag: "drain_aborted" }),
              ),
            )
          : mountEff;

      const preMountOpt = yield* racedMount.pipe(
        Effect.timeoutOption(Duration.millis(mountBudgetMs)),
      );
      const preMountOutcome: PreMountOutcome =
        preMountOpt._tag === "Some" ? preMountOpt.value : { _tag: "claim_timeout" };

      if (preMountOutcome._tag !== "mounted") {
        return yield* new SplitRoomLeaseError({
          roomId: options.roomId,
          reason:
            preMountOutcome._tag === "claim_timeout"
              ? "PROMOTE_TIMEOUT"
              : preMountOutcome._tag === "drain_aborted"
                ? "DRAIN_ABORTED"
                : "MOUNT_FAILED",
          detail:
            preMountOutcome._tag === "mount_failed"
              ? preMountOutcome.detail
              : `Mount interrupted (${preMountOutcome._tag})`,
        });
      }

      mountedRef = preMountOutcome.value;

      // =====================================================================
      // Step 4.2: Record tBeforeActivate & execute SQL activation
      // =====================================================================
      const tBeforeActivate = monoNowMs();
      const activateBudgetMs = Math.floor(promoteAbsoluteDeadlineMonoMs - tBeforeActivate);
      if (activateBudgetMs <= 0) {
        return yield* new SplitRoomLeaseError({
          roomId: options.roomId,
          reason: "PROMOTE_TIMEOUT",
          detail: "Claim deadline elapsed before PG takten_activate_room",
        });
      }

      yield* fenceStore.activate({
        tuple,
        claimDeadlineMs: pClaimDeadlineMs,
        protectDurationMs: pgProtectDurationMs,
        budgetMs: activateBudgetMs,
      });

      // =====================================================================
      // Step 4.2b & 4.3: Mount "promoting" (mountGen) + 4-way single-winner mountController
      // =====================================================================
      if (monoNowMs() >= promoteAbsoluteDeadlineMonoMs) {
        return yield* new SplitRoomLeaseError({
          roomId: options.roomId,
          reason: "PROMOTE_TIMEOUT",
          detail: "Deadline exhausted immediately after PG activation (skipping promoting mount)",
        });
      }

      phase = {
        _tag: "promoting",
        mountGen,
        fenceEpoch,
        roomIncarnation,
      };
      routeMounted = true;

      type PromoteLatchOutcome =
        | {
            readonly _tag: "PromoteOk";
            readonly hellosSnapshot: ReadonlyArray<StagedHello>;
            readonly initSafe: number;
          }
        | { readonly _tag: "PromoteAborted"; readonly reason: string };

      const promoteOutcome = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          let latchSettled = false;
          let quarantined = false;
          const outcomeDeferred = Deferred.makeUnsafe<PromoteLatchOutcome>();
          let promoteFiber: Fiber.Fiber<unknown, unknown> | undefined;
          let drainFiber: Fiber.Fiber<unknown, unknown> | undefined;

          const settleLatchOnce = (outcome: PromoteLatchOutcome) => {
            if (latchSettled) return;
            latchSettled = true;
            Deferred.doneUnsafe(outcomeDeferred, Exit.succeed(outcome));
          };

          const abortToClosing = (reason: string) => {
            if (phase._tag === "closing" || phase._tag === "closed" || phase._tag === "fenced") {
              settleLatchOnce({ _tag: "PromoteAborted", reason });
              return;
            }
            const wasActive = phase._tag === "active";
            if (phase._tag === "promoting" || wasActive) {
              phase = { _tag: "closing", mountGen, fenceEpoch, reason };
            }
            stagedHellos.clear();
            quarantined = true;
            promoteFiber?.interruptUnsafe();
            drainFiber?.interruptUnsafe();
            unmountRouteOnce();
            closeTransportOnce();
            destroyWorldOnce();
            if (wasActive) {
              Deferred.doneUnsafe(compTrigger, Exit.void);
            }
            settleLatchOnce({ _tag: "PromoteAborted", reason });
          };

          try {
            options.onMountPromoting?.({
              mountGen,
              tuple,
              promoteAbsoluteDeadlineMonoMs,
              stageHello: (peerId, frame) => {
                if (phase._tag !== "promoting" || phase.mountGen !== mountGen) {
                  return false;
                }
                if (monoNowMs() >= promoteAbsoluteDeadlineMonoMs) {
                  abortToClosing("ws_precheck_expired");
                  return false;
                }
                if (
                  frame.byteLength > 256 ||
                  stagedHellos.has(peerId) ||
                  stagedHellos.size >= 256
                ) {
                  return false;
                }
                stagedHellos.set(peerId, new Uint8Array(frame));
                return true;
              },
              abortToClosing,
            });
          } catch (err) {
            abortToClosing(`on_mount_promoting_failed: ${String(err)}`);
          }

          if (options.drainAbort !== undefined && phase._tag === "promoting") {
            drainFiber = yield* Effect.forkDetach(
              Deferred.await(options.drainAbort).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    abortToClosing("drain_aborted");
                  }),
                ),
              ),
            );
          }

          const tBeforeRedisPromote = monoNowMs();
          if (
            phase._tag === "promoting" &&
            !quarantined &&
            tBeforeRedisPromote < promoteAbsoluteDeadlineMonoMs
          ) {
            promoteFiber = yield* Effect.forkDetach(
              Effect.exit(
                redis.eval(promoteElectingToActiveScript)(
                  leaseKey,
                  fenceEpochStr,
                  options.ownerServerId,
                  ownerGenStr,
                  roomIncarnation,
                  activeTtlMs,
                  wallNowMs(),
                  minPromotePttlMs,
                ),
              ).pipe(
                Effect.tap((promoteReplyExit) =>
                  Effect.sync(() => {
                    if (
                      quarantined ||
                      phase._tag !== "promoting" ||
                      phase.mountGen !== mountGen ||
                      latchSettled
                    ) {
                      return;
                    }
                    if (!Exit.isSuccess(promoteReplyExit)) {
                      abortToClosing("redis_promote_failed");
                      return;
                    }
                    const promoteReply = promoteReplyExit.value;
                    if (promoteReply[0] !== "PROMOTED") {
                      abortToClosing(`redis_promote_rejected:${promoteReply.join(":")}`);
                      return;
                    }

                    try {
                      const nowCheck = monoNowMs();
                      const initPgSafe = tBeforeActivate + pgProtectDurationMs - safetyMarginMs;
                      const initRedisSafe = tBeforeRedisPromote + activeTtlMs - safetyMarginMs;
                      const initSafe = Math.min(initPgSafe, initRedisSafe);

                      if (
                        phase._tag !== "promoting" ||
                        phase.mountGen !== mountGen ||
                        latchSettled ||
                        nowCheck >= promoteAbsoluteDeadlineMonoMs ||
                        nowCheck >= initSafe
                      ) {
                        abortToClosing("late_or_expired_ok");
                        return;
                      }

                      drainFiber?.interruptUnsafe();
                      const hellosSnapshot: Array<StagedHello> = [];
                      for (const [peerId, frame] of stagedHellos) {
                        hellosSnapshot.push({ peerId, frame });
                      }
                      stagedHellos.clear();
                      phase = {
                        _tag: "active",
                        mountGen,
                        fenceEpoch,
                        roomIncarnation,
                        pgProtectSafeDeadlineMonoMs: initPgSafe,
                        redisLeaseSafeDeadlineMonoMs: initRedisSafe,
                        safeDeadlineMonoMs: initSafe,
                      };
                      // CRITICAL INVARIANT: settle latch BEFORE replaying stagedHellos or running any user callbacks!
                      settleLatchOnce({
                        _tag: "PromoteOk",
                        hellosSnapshot,
                        initSafe,
                      });
                    } catch (err) {
                      abortToClosing(`promote_transition_defect: ${String(err)}`);
                    }
                  }),
                ),
              ),
            );
          } else if (phase._tag === "promoting") {
            abortToClosing("deadline");
          }

          if (latchSettled) {
            return yield* Deferred.await(outcomeDeferred);
          }

          const remainingBudget = Math.max(
            0,
            Math.ceil(promoteAbsoluteDeadlineMonoMs - monoNowMs()),
          );
          const latchExit = yield* Effect.exit(
            restore(
              Effect.raceFirst(
                Deferred.await(outcomeDeferred),
                Effect.sleep(Duration.millis(remainingBudget)).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      abortToClosing("deadline");
                      return { _tag: "PromoteAborted", reason: "deadline" } as const;
                    }),
                  ),
                ),
              ),
            ),
          );

          if (!Exit.isSuccess(latchExit)) {
            abortToClosing("parent_interrupted");
            return yield* Exit.failCause(latchExit.cause);
          }
          return latchExit.value;
        }),
      );

      if (promoteOutcome._tag !== "PromoteOk") {
        const reason =
          promoteOutcome.reason === "drain_aborted"
            ? "DRAIN_ABORTED"
            : promoteOutcome.reason.includes("deadline") ||
                promoteOutcome.reason.includes("expired") ||
                promoteOutcome.reason.includes("low_pttl")
              ? "PROMOTE_TIMEOUT"
              : "FENCED";
        return yield* new SplitRoomLeaseError({
          roomId: options.roomId,
          reason,
          detail: `Promotion aborted (${promoteOutcome.reason})`,
        });
      }

      // Phase A2 (OUTSIDE Effect.callback, after latch settled):
      const postLatchPhase = phase as SplitRoomPhase;
      if (postLatchPhase._tag !== "active" || monoNowMs() >= promoteOutcome.initSafe) {
        closeTransportOnce();
        unmountRouteOnce();
        destroyWorldOnce();
        return yield* new SplitRoomLeaseError({
          roomId: options.roomId,
          reason: postLatchPhase._tag !== "active" ? "FENCED" : "PROMOTE_TIMEOUT",
          detail:
            postLatchPhase._tag !== "active"
              ? `Room left active state before Phase A2 replay (phase=${postLatchPhase._tag})`
              : "Monotonic safety deadline elapsed before Phase A2 stagedHello replay",
        });
      }

      for (const staged of promoteOutcome.hellosSnapshot) {
        try {
          options.onReplayStagedHello?.(staged, mountedRef);
        } catch (peerErr) {
          log.warn("staged hello replay threw for peer; disconnecting isolated peer", {
            roomId: options.roomId,
            peerId: staged.peerId,
            error: peerErr instanceof Error ? peerErr.message : String(peerErr),
          });
          try {
            options.transport?.disconnect(staged.peerId, "invalid hello during promotion");
          } catch {
            // Ignore transport disconnect errors for already-gone peer.
          }
        }
      }

      try {
        options.onActivated?.(mountedRef);
      } catch (startErr) {
        phase = { _tag: "closing", mountGen, fenceEpoch, reason: "promote_activation_failed" };
        closeTransportOnce();
        unmountRouteOnce();
        destroyWorldOnce();
        return yield* new SplitRoomLeaseError({
          roomId: options.roomId,
          reason: "MOUNT_FAILED",
          detail: `Room activation threw: ${startErr instanceof Error ? startErr.message : String(startErr)}`,
        });
      }

      return mountedRef;
    }).pipe(
      Effect.onExit((exit) => (Exit.isFailure(exit) ? runBoundedCompensationOnce : Effect.void)),
    );

    const syncSelfFence = (reason: string, expectedMountGen?: bigint): boolean => {
      if (expectedMountGen !== undefined && expectedMountGen !== mountGen) {
        return false;
      }
      if (phase._tag === "active" || phase._tag === "promoting") {
        phase = {
          _tag: "fenced",
          fenceEpoch,
          detail: reason,
        };
        stagedHellos.clear();
        closeTransportOnce();
        unmountRouteOnce();
        destroyWorldOnce();
        Deferred.doneUnsafe(compTrigger, Exit.void);
        return true;
      }
      return false;
    };

    const assertLeaseSafeOrSelfFenceSync = (): SplitRoomLeaseTuple => {
      if (phase._tag !== "active" || phase.mountGen !== mountGen) {
        throw new SplitRoomLeaseError({
          roomId: options.roomId,
          reason: "FENCED",
          detail: `Room is not active (phase=${phase._tag})`,
        });
      }
      const curMono = monoNowMs();
      if (curMono >= phase.safeDeadlineMonoMs) {
        syncSelfFence(
          `Monotonic safe lease deadline exceeded (${curMono} >= ${phase.safeDeadlineMonoMs})`,
          mountGen,
        );
        throw new SplitRoomLeaseError({
          roomId: options.roomId,
          reason: "FENCED",
          detail: "Local monotonic lease safety window expired; self-fenced",
        });
      }
      return tuple;
    };

    // Coupled renewal mutex + bounded execution: PG protect FIRST -> Redis renew SECOND -> monotonic publish.
    const renewSemaphore = Semaphore.makeUnsafe(1);

    const renewOnce: ActiveSplitRoomHandle<M>["renewOnce"] = renewSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (phase._tag !== "active" || phase.mountGen !== mountGen) {
          return false;
        }
        const oldSafeDeadline = phase.safeDeadlineMonoMs;
        const tPreRenewMonoMs = monoNowMs();
        if (tPreRenewMonoMs >= oldSafeDeadline) {
          syncSelfFence("Lease expired prior to renewal tick", mountGen);
          return false;
        }

        const pgRenewBudgetMs = Math.min(
          DEFAULT_RENEW_BUDGET_MS,
          Math.floor(oldSafeDeadline - tPreRenewMonoMs),
        );
        if (pgRenewBudgetMs <= 0) {
          syncSelfFence("PG renewal budget exhausted within old safeDeadlineMonoMs", mountGen);
          return false;
        }

        const pgRenewExit = yield* Effect.exit(
          fenceStore.renewProtect({
            tuple,
            protectDurationMs: pgProtectDurationMs,
            budgetMs: pgRenewBudgetMs,
          }),
        );

        if (!Exit.isSuccess(pgRenewExit)) {
          syncSelfFence("PG protection renewal failed", mountGen);
          return false;
        }

        const nextPgSafe = tPreRenewMonoMs + pgProtectDurationMs - safetyMarginMs;
        const tBeforeRedisRenewMonoMs = monoNowMs();
        if (
          phase._tag !== "active" ||
          phase.mountGen !== mountGen ||
          tBeforeRedisRenewMonoMs >= oldSafeDeadline ||
          tBeforeRedisRenewMonoMs >= nextPgSafe
        ) {
          syncSelfFence("PG renewal returned after safe deadline elapsed", mountGen);
          return false;
        }

        const redisRenewBudgetMs = Math.min(
          DEFAULT_RENEW_BUDGET_MS,
          Math.floor(oldSafeDeadline - tBeforeRedisRenewMonoMs),
        );
        if (redisRenewBudgetMs <= 0) {
          syncSelfFence("Redis renewal budget exhausted within old safeDeadlineMonoMs", mountGen);
          return false;
        }

        const redisRenewOutcome = yield* runNonBlockingDeadline({
          eff: redis.eval(renewRoomLeaseScript)(
            leaseKey,
            hwmKey,
            fenceEpochStr,
            options.ownerServerId,
            ownerGenStr,
            roomIncarnation,
            activeTtlMs,
            wallNowMs(),
          ),
          budgetMs: redisRenewBudgetMs,
          onAbort: (reason) => {
            if (reason === "timeout") {
              log.warn("split redis renewal timed out", {
                roomId: options.roomId,
                budgetMs: redisRenewBudgetMs,
              });
            }
          },
        });

        if (redisRenewOutcome._tag === "timeout" || !Exit.isSuccess(redisRenewOutcome.exit)) {
          syncSelfFence(
            "Redis renewal failed or timed out within old safeDeadlineMonoMs",
            mountGen,
          );
          return false;
        }

        const reply = redisRenewOutcome.exit.value;
        if (reply[0] !== "RENEWED") {
          syncSelfFence(`Redis renewRoomLease rejected: ${reply.join(":")}`, mountGen);
          return false;
        }

        const nextRedisSafe = tBeforeRedisRenewMonoMs + activeTtlMs - safetyMarginMs;
        const tPostRenewMonoMs = monoNowMs();
        if (
          phase._tag !== "active" ||
          phase.mountGen !== mountGen ||
          tPostRenewMonoMs >= oldSafeDeadline ||
          tPostRenewMonoMs >= Math.min(nextPgSafe, nextRedisSafe)
        ) {
          syncSelfFence("Renewal reply arrived after old safeDeadlineMonoMs elapsed", mountGen);
          return false;
        }

        phase.pgProtectSafeDeadlineMonoMs = Math.max(phase.pgProtectSafeDeadlineMonoMs, nextPgSafe);
        phase.redisLeaseSafeDeadlineMonoMs = Math.max(
          phase.redisLeaseSafeDeadlineMonoMs,
          nextRedisSafe,
        );
        phase.safeDeadlineMonoMs = Math.min(
          phase.pgProtectSafeDeadlineMonoMs,
          phase.redisLeaseSafeDeadlineMonoMs,
        );
        return true;
      }),
    );

    // Background coupled renewal fiber scoped to `roomScope`
    yield* Stream.fromSchedule(Schedule.fixed(`${renewIntervalMs} millis`)).pipe(
      Stream.runForEach(() => Effect.ignore(renewOnce)),
      Effect.forkIn(roomScope),
    );

    return {
      mountGen,
      tuple,
      mounted: mountedValue,
      getPhase: () => phase,
      assertLeaseSafeOrSelfFenceSync,
      syncSelfFence,
      renewOnce,
      issueFencedJoinTicket: (ticketInput) =>
        Effect.gen(function* () {
          yield* Effect.try({
            try: () => assertLeaseSafeOrSelfFenceSync(),
            catch: (err) => err as SplitRoomLeaseError,
          });
          const minRemainingTtlMs = ticketInput.minRemainingTtlMs ?? minTicketMarginMs;
          const check = yield* redis.eval(issueSplitTicketCheckScript)(
            leaseKey,
            fenceEpochStr,
            options.ownerServerId,
            ownerGenStr,
            roomIncarnation,
            minRemainingTtlMs,
            wallNowMs(),
          );
          if (check[0] !== "OK") {
            const subReason = check[1] ?? "fenced";
            if (subReason === "electing" || subReason === "absent" || subReason === "low_ttl") {
              return yield* new SplitTicketUnavailableError({
                roomId: options.roomId,
                reason: subReason,
                retryAfterSeconds: 1,
                detail: `Redis ticket pre-check rejected (${check.join(":")})`,
              });
            }
            return yield* new SplitRoomLeaseError({
              roomId: options.roomId,
              reason: subReason === "corrupt_fence_state" ? "CORRUPT_FENCE_STATE" : "FENCED",
              detail: `Redis ticket pre-check rejected (${check.join(":")})`,
            });
          }
          return ticketInput.tickets.issue({
            roomId: options.roomId,
            roomInstanceId: roomIncarnation,
            roomIncarnation,
            fenceEpoch,
            ownerServerId: options.ownerServerId,
            ownerGen: options.ownerGen,
            matchId: ticketInput.matchId ?? matchId,
            connectionGen: ticketInput.connectionGen ?? 1,
            playerId: ticketInput.playerId,
            role: ticketInput.role,
            ...(ticketInput.seat !== undefined && { seat: ticketInput.seat }),
          });
        }),

      persistFencedSnapshot: (snapInput) =>
        Effect.gen(function* () {
          yield* Effect.try({
            try: () => assertLeaseSafeOrSelfFenceSync(),
            catch: (err) => err as SplitRoomLeaseError,
          });
          const snapshotId = snapInput.snapshotId ?? `snap_${randomUUID()}`;
          yield* fenceStore.persistSnapshotInTx({
            tuple,
            snapshotId,
            step: snapInput.step,
            s3Key: snapInput.s3Key,
            sizeBytes: snapInput.sizeBytes ?? 0n,
            sha256: snapInput.sha256 ?? "",
            onFenced: (detail) => {
              syncSelfFence(detail, mountGen);
            },
          });
          return snapshotId;
        }),

      settleFencedMatch: (settleInput) =>
        Effect.gen(function* () {
          yield* Effect.try({
            try: () => assertLeaseSafeOrSelfFenceSync(),
            catch: (err) => err as SplitRoomLeaseError,
          });
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* fenceStore.verifyActiveFenceInTx({
                  tuple,
                  opName: "match settlement",
                  onFenced: (detail) => {
                    syncSelfFence(detail, mountGen);
                  },
                });
                return yield* settleMatch({
                  matchId: settleInput.matchId,
                  currency: settleInput.currency,
                  legs: settleInput.legs,
                  metadata: {
                    ...settleInput.metadata,
                    roomId: options.roomId,
                    fenceEpoch: fenceEpoch.toString(10),
                    leaseId,
                  },
                });
              }),
            )
            .pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.provideService(TaktenDbMeta, meta),
            );
        }),

      closeRoomGracefully: runBoundedCompensationOnce,
    };
  });

/**
 * Gateway/API-side Split join-ticket issuer:
 * Checks Redis `takten:room:lease:<roomId>` atomically and deterministically fails with
 * `SplitTicketUnavailableError` (`503 Retry-After: 1`) when the room is `absent`, `electing`,
 * `corrupt_fence_state`, or has `PTTL <= minTicketMarginMs` (`4_000 ms`).
 */
export const issueSplitRoomJoinTicket = (input: {
  readonly roomId: string;
  readonly tickets: TicketAuthority;
  readonly playerId: string;
  readonly role: "player" | "spectator";
  readonly seat?: number;
  readonly connectionGen?: number;
  readonly matchId?: string;
  readonly minRemainingTtlMs?: number;
  readonly nowMs?: number;
}): Effect.Effect<IssuedTicket, SplitTicketUnavailableError | Redis.RedisError, Redis.Redis> =>
  Effect.gen(function* () {
    const redis = yield* Redis.Redis;
    const { leaseKey } = makeRedisLeaseKeys(input.roomId);
    const minTtlMs = input.minRemainingTtlMs ?? DEFAULT_MIN_TICKET_MARGIN_MS;
    const nowMs = input.nowMs ?? Date.now();
    const reply = yield* redis.eval(issueSplitTicketByRoomScript)(leaseKey, minTtlMs, nowMs);

    if (reply[0] !== "OK" || reply.length < 6) {
      const rawReason = reply[1] ?? "absent";
      const mappedReason =
        rawReason === "electing" ||
        rawReason === "absent" ||
        rawReason === "low_ttl" ||
        rawReason === "corrupt_fence_state"
          ? rawReason
          : "fenced";
      return yield* new SplitTicketUnavailableError({
        roomId: input.roomId,
        reason: mappedReason,
        retryAfterSeconds: 1,
        detail: `Split room not eligible for ticket issuance (${reply.join(":")})`,
      });
    }

    const fenceEpoch = decodePositivePgBigIntString(reply[1], "fenceEpoch");
    const ownerServerId = reply[2]!;
    const ownerGen = decodePositivePgBigIntString(reply[3], "ownerGen");
    const roomIncarnation = reply[4]!;

    return input.tickets.issue({
      roomId: input.roomId,
      roomInstanceId: roomIncarnation,
      roomIncarnation,
      fenceEpoch,
      ownerServerId,
      ownerGen,
      matchId: input.matchId ?? roomIncarnation,
      connectionGen: input.connectionGen ?? 1,
      playerId: input.playerId,
      role: input.role,
      ...(input.seat !== undefined && { seat: input.seat }),
    });
  });
