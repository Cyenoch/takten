import { type Deferred, type Effect, Schema } from "effect";
import type { Redis } from "effect/persistence";
import type { SqlError } from "effect/sql";

import type { LedgerError, MatchSettlementReceipt, PostTransferInput } from "../db/ledger";
import type { IssuedTicket, TicketAuthority } from "../tickets";
import type { ServerRoomTransport } from "../wsTransport";

export const DEFAULT_CLAIM_WINDOW_MS = 5_000;
export const DEFAULT_ELECT_TTL_MS = 10_000;
export const DEFAULT_ACTIVE_LEASE_TTL_MS = 10_000;
export const DEFAULT_PG_PROTECT_DURATION_MS = 15_000;
export const DEFAULT_LEASE_SAFETY_MARGIN_MS = 2_000;
export const DEFAULT_RENEW_INTERVAL_MS = 3_000;
export const DEFAULT_CLOCK_DRIFT_MARGIN_MS = 50;
export const DEFAULT_MIN_TICKET_MARGIN_MS = 4_000;
export const DEFAULT_MAX_STEP1_RTT_MS = 1_000;
export const DEFAULT_COMPENSATION_BUDGET_MS = 1_500;
export const DEFAULT_RENEW_BUDGET_MS = 1_500;
export const DEFAULT_SNAPSHOT_GC_GRACE_MS = 3_600_000;
export const WS_CLOSE_SERVICE_RESTART = 1012;

export class SplitRoomLeaseError extends Schema.TaggedError<SplitRoomLeaseError>()(
  "SplitRoomLeaseError",
  {
    roomId: Schema.String,
    reason: Schema.Literals([
      "ALREADY_HELD",
      "CORRUPT_FENCE_STATE",
      "FENCED",
      "PROMOTE_TIMEOUT",
      "MOUNT_FAILED",
      "DRAIN_ABORTED",
      "EPOCH_EXHAUSTED",
      "LOW_TICKET_TTL",
      "PIN_SNAPSHOT_UNAVAILABLE",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/split/${this.roomId}] ${this.reason}: ${this.detail}`;
  }
}

export class SplitTicketUnavailableError extends Schema.TaggedError<SplitTicketUnavailableError>()(
  "SplitTicketUnavailableError",
  {
    roomId: Schema.String,
    reason: Schema.Literals(["electing", "absent", "low_ttl", "corrupt_fence_state", "fenced"]),
    retryAfterSeconds: Schema.Int,
    detail: Schema.String,
  },
  { httpApiStatus: 503 },
) {
  override get message(): string {
    return `[server/split/${this.roomId}] ticket unavailable (${this.reason}): ${this.detail}`;
  }
}

export type SplitRoomPhase =
  | { readonly _tag: "claiming" }
  | {
      readonly _tag: "promoting";
      readonly mountGen: bigint;
      readonly fenceEpoch: bigint;
      readonly roomIncarnation: string;
    }
  | {
      readonly _tag: "active";
      readonly mountGen: bigint;
      readonly fenceEpoch: bigint;
      readonly roomIncarnation: string;
      pgProtectSafeDeadlineMonoMs: number;
      redisLeaseSafeDeadlineMonoMs: number;
      safeDeadlineMonoMs: number;
    }
  | {
      readonly _tag: "closing";
      readonly mountGen: bigint;
      readonly fenceEpoch: bigint;
      readonly reason: string;
    }
  | {
      readonly _tag: "fenced";
      readonly fenceEpoch: bigint;
      readonly detail: string;
    }
  | {
      readonly _tag: "closed";
      readonly fenceEpoch: bigint;
    };

export interface SplitRoomLeaseTuple {
  readonly roomId: string;
  readonly matchId: string;
  readonly roomIncarnation: string;
  readonly fenceEpoch: bigint;
  readonly ownerServerId: string;
  readonly ownerGen: bigint;
  readonly leaseId: string;
}

export interface StagedHello {
  readonly peerId: number;
  readonly frame: Uint8Array;
}

export interface PromotingMountContext {
  readonly mountGen: bigint;
  readonly tuple: SplitRoomLeaseTuple;
  readonly promoteAbsoluteDeadlineMonoMs: number;
  readonly stageHello: (peerId: number, frame: Uint8Array) => boolean;
  readonly abortToClosing: (reason: string) => void;
}

export interface ClaimAndPromoteRoomOptions<M = void> {
  readonly roomId: string;
  readonly ownerServerId: string;
  readonly ownerGen: bigint;
  readonly matchId?: string;
  readonly roomIncarnation?: string;
  readonly leaseId?: string;
  /** End-to-end claim/activate/promote budget `W_claim` starting BEFORE Step 1 (default `5_000ms`). */
  readonly claimWindowMs?: number;
  /** Initial `electing` Redis lease TTL `L_elect` (default `10_000ms`). */
  readonly electTtlMs?: number;
  /** Active Redis lease TTL (default `10_000ms`). */
  readonly activeTtlMs?: number;
  /** PG physical protection window written at activation & each renewal (default `15_000ms`). */
  readonly pgProtectDurationMs?: number;
  /** Safety margin subtracted from PG & Redis leases for monotonic self-fencing (default `2_000ms`). */
  readonly safetyMarginMs?: number;
  /** Coupled renewal interval (default `3_000ms`). */
  readonly renewIntervalMs?: number;
  /** Clock-drift bound deducted from immutable `pClaimDeadlineMs` (default `50ms`). */
  readonly clockDriftMarginMs?: number;
  /** Minimum Redis PTTL required before issuing join tickets (default `4_000ms`). */
  readonly minTicketMarginMs?: number;
  /** Maximum Step 1 RTT before aborting read-only (default `1_000ms`). */
  readonly maxStep1RttMs?: number;
  /** Bounded compensation timeout (default `1_500ms`). */
  readonly compensationBudgetMs?: number;
  /** Monotonic millisecond clock (default `() => performance.now()`). */
  readonly monoNowMs?: () => number;
  /** Wall-clock millisecond source synchronized with Redis PTTL/expiry checks (default `() => Date.now()`). */
  readonly wallNowMs?: () => number;
  /** Optional external drain abort signal racing the 4-way promoting latch. */
  readonly drainAbort?: Deferred.Deferred<void>;
  /** Optional room WS transport closed with `1012` ("service restart") on promotion abort or self-fence. */
  readonly transport?: ServerRoomTransport;
  /** Mounts the authoritative room runtime while holding PG `claiming` & Redis `electing`. */
  readonly mountRoom: (tuple: SplitRoomLeaseTuple) => Effect.Effect<M, unknown>;
  /** Invoked synchronously when the room enters `"promoting"` state (pre-Redis-active WS admission). */
  readonly onMountPromoting?: (ctx: PromotingMountContext) => void;
  /** Invoked to detach the room WS route on abort/closing. */
  readonly onUnmountRoute?: (mountGen: bigint) => void;
  /** Replays each staged `hello` frame AFTER `settleLatchOnce` settles `PromoteOk` (isolated per-peer). */
  readonly onReplayStagedHello?: (hello: StagedHello, mounted: M) => void;
  /** Optional hook invoked after `stagedHellos` replay completes (throws trigger room abort & compensation). */
  readonly onActivated?: (mounted: M) => void;
  /** Optional synchronous teardown for the mounted room world. */
  readonly onDestroyWorld?: (mounted: M | undefined) => void;
  /** Bounded compensation hook (`<= 1_500ms`) run if promotion loses or room closes. */
  readonly unmountOnAbort?: (tuple: SplitRoomLeaseTuple) => Effect.Effect<void, unknown>;
}

export interface ActiveSplitRoomHandle<M = void> {
  readonly mountGen: bigint;
  readonly tuple: SplitRoomLeaseTuple;
  readonly mounted: M;
  readonly getPhase: () => SplitRoomPhase;
  /** Synchronously checks monotonic lease safety; self-fences (`1012` + destroy) if `monoNowMs() >= safeDeadlineMonoMs`. */
  readonly assertLeaseSafeOrSelfFenceSync: () => SplitRoomLeaseTuple;
  /** Synchronously trips self-fence (scoped to `expectedMountGen` when provided). */
  readonly syncSelfFence: (reason: string, expectedMountGen?: bigint) => boolean;
  readonly renewOnce: Effect.Effect<boolean, SplitRoomLeaseError | Redis.RedisError>;
  readonly issueFencedJoinTicket: (input: {
    readonly tickets: TicketAuthority;
    readonly playerId: string;
    readonly role: "player" | "spectator";
    readonly seat?: number;
    readonly connectionGen?: number;
    readonly matchId?: string;
    readonly minRemainingTtlMs?: number;
  }) => Effect.Effect<
    IssuedTicket,
    SplitRoomLeaseError | SplitTicketUnavailableError | Redis.RedisError
  >;
  readonly persistFencedSnapshot: (input: {
    readonly snapshotId?: string;
    readonly step: number;
    readonly s3Key: string;
    readonly sizeBytes?: bigint;
    readonly sha256?: string;
  }) => Effect.Effect<string, SplitRoomLeaseError | SqlError.SqlError>;
  readonly settleFencedMatch: (input: {
    readonly matchId: string;
    readonly currency: string;
    readonly legs: PostTransferInput["legs"];
    readonly metadata?: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<MatchSettlementReceipt, SplitRoomLeaseError | LedgerError>;
  readonly closeRoomGracefully: Effect.Effect<void>;
}

export function makeRedisLeaseKeys(roomId: string): {
  readonly leaseKey: string;
  readonly hwmKey: string;
} {
  return {
    leaseKey: `takten:room:lease:${roomId}`,
    hwmKey: `takten:room:hwm:${roomId}`,
  };
}
