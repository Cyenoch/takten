import { randomUUID } from "node:crypto";
import { logger } from "@takten/log";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { Redis } from "effect/persistence";
import { SqlClient, type SqlConnection, SqlError } from "effect/sql";

import {
  TaktenDbMeta,
  dbNowMsFragment,
  isConnCondemned,
  isConnMarkedDestroyed,
  scheduleDestroyDirtyReservedConnection,
  selectDbNowMs,
} from "../db/bunSqlClient";
import { extractPgSqlState, isLockTimeoutOrDeadlock } from "../db/classifyError";
import {
  decodePgNonNegSafeIntMs,
  decodePgPositiveBigInt,
  decodePgPositiveSafeIntMs,
} from "../db/int8";
import {
  type LedgerError,
  type MatchSettlementReceipt,
  type PostTransferInput,
  settleMatch,
} from "../db/ledger";
import type { MigrationDefinition } from "../db/migrator";
import type { IssuedTicket, TicketAuthority } from "../tickets";
import {
  assertPositivePgBigInt,
  decodePositivePgBigIntString,
  encodePositivePgBigIntString,
} from "../u64Codec";
import type { ServerRoomTransport } from "../wsTransport";
import {
  claimRoomLeaseScript,
  issueSplitTicketByRoomScript,
  issueSplitTicketCheckScript,
  promoteElectingToActiveScript,
  releaseRoomLeaseScript,
  renewRoomLeaseScript,
} from "./luaScripts";

const log = logger("server");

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

const COMMON_SPLIT_TABLES_SQL = `
  CREATE TABLE takten_room_fences (
    room_id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('idle', 'claiming', 'active', 'aborted')),
    fence_epoch BIGINT NOT NULL CHECK (fence_epoch >= 1),
    owner_server_id TEXT NOT NULL,
    owner_gen BIGINT NOT NULL CHECK (owner_gen >= 1),
    room_incarnation TEXT NOT NULL,
    lease_id TEXT NOT NULL,
    claim_expires_at_ms BIGINT,
    lease_protect_until_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    CHECK (
      (status = 'claiming' AND claim_expires_at_ms IS NOT NULL) OR
      (status IN ('idle', 'active', 'aborted') AND claim_expires_at_ms IS NULL)
    )
  );

  CREATE TABLE room_snapshots (
    snapshot_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    match_id TEXT NOT NULL,
    fence_epoch BIGINT NOT NULL CHECK (fence_epoch >= 1),
    step INTEGER NOT NULL CHECK (step >= 0),
    s3_key TEXT NOT NULL,
    size_bytes BIGINT NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK (state IN ('active', 'gc_marked', 'deleted')),
    created_at_ms BIGINT NOT NULL,
    superseded_at_ms BIGINT,
    gc_marked_at_ms BIGINT,
    deleted_from_s3_at_ms BIGINT
  );

  CREATE INDEX idx_room_snapshots_room_epoch
    ON room_snapshots (room_id, fence_epoch DESC, step DESC);

  CREATE TABLE room_active_snapshots (
    room_id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL REFERENCES room_snapshots(snapshot_id) ON DELETE RESTRICT,
    fence_epoch BIGINT NOT NULL CHECK (fence_epoch >= 1),
    updated_at_ms BIGINT NOT NULL
  );

  CREATE TABLE snapshot_pins (
    pin_id TEXT PRIMARY KEY,
    snapshot_id TEXT NOT NULL REFERENCES room_snapshots(snapshot_id) ON DELETE RESTRICT,
    holder_id TEXT NOT NULL,
    expires_at_ms BIGINT NOT NULL,
    created_at_ms BIGINT NOT NULL
  );

  CREATE INDEX idx_snapshot_pins_expiry
    ON snapshot_pins (snapshot_id, expires_at_ms);
`;

const PG_SPLIT_FUNCTIONS_SQL = `
  CREATE OR REPLACE FUNCTION takten_claim_room(
    p_room_id TEXT,
    p_match_id TEXT,
    p_new_fence BIGINT,
    p_owner_server_id TEXT,
    p_owner_gen BIGINT,
    p_room_incarnation TEXT,
    p_lease_id TEXT,
    p_claim_deadline_ms BIGINT
  ) RETURNS TABLE(out_fence_epoch BIGINT, out_match_id TEXT, out_claim_expires_at_ms BIGINT)
  LANGUAGE plpgsql AS $fn$
  DECLARE
    v_now_ms BIGINT;
    v_budget_ms BIGINT;
  BEGIN
    v_now_ms := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    IF v_now_ms > p_claim_deadline_ms THEN
      RAISE EXCEPTION 'claim_deadline_exceeded' USING ERRCODE = 'P0001';
    END IF;

    v_budget_ms := LEAST(GREATEST(p_claim_deadline_ms - v_now_ms, 1), 5000);
    PERFORM set_config('lock_timeout', v_budget_ms::TEXT || 'ms', true);

    INSERT INTO takten_room_fences (
      room_id, match_id, status, fence_epoch, owner_server_id, owner_gen,
      room_incarnation, lease_id, claim_expires_at_ms, lease_protect_until_ms, updated_at_ms
    )
    SELECT
      p_room_id, p_match_id, 'claiming', p_new_fence, p_owner_server_id, p_owner_gen,
      p_room_incarnation, p_lease_id,
      p_claim_deadline_ms,
      p_claim_deadline_ms,
      (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT
    WHERE (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT <= p_claim_deadline_ms
    ON CONFLICT (room_id) DO UPDATE
      SET match_id = EXCLUDED.match_id,
          status = 'claiming',
          fence_epoch = EXCLUDED.fence_epoch,
          owner_server_id = EXCLUDED.owner_server_id,
          owner_gen = EXCLUDED.owner_gen,
          room_incarnation = EXCLUDED.room_incarnation,
          lease_id = EXCLUDED.lease_id,
          claim_expires_at_ms = EXCLUDED.claim_expires_at_ms,
          lease_protect_until_ms = EXCLUDED.lease_protect_until_ms,
          updated_at_ms = EXCLUDED.updated_at_ms
    WHERE (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT <= p_claim_deadline_ms
      AND takten_room_fences.fence_epoch < EXCLUDED.fence_epoch
      AND (
        takten_room_fences.status IN ('idle', 'aborted')
        OR (takten_room_fences.status = 'claiming' AND (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT >= takten_room_fences.claim_expires_at_ms)
        OR (takten_room_fences.status = 'active' AND (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT >= takten_room_fences.lease_protect_until_ms)
      )
    RETURNING takten_room_fences.fence_epoch, takten_room_fences.match_id, takten_room_fences.claim_expires_at_ms
      INTO out_fence_epoch, out_match_id, out_claim_expires_at_ms;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'fenced_or_protected' USING ERRCODE = 'P0002';
    END IF;

    IF (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT > p_claim_deadline_ms THEN
      RAISE EXCEPTION 'claim_deadline_exceeded' USING ERRCODE = 'P0001';
    END IF;

    RETURN NEXT;
  END;
  $fn$;

  CREATE OR REPLACE FUNCTION takten_activate_room(
    p_room_id TEXT,
    p_new_fence BIGINT,
    p_owner_server_id TEXT,
    p_owner_gen BIGINT,
    p_lease_id TEXT,
    p_claim_deadline_ms BIGINT,
    p_protect_ms BIGINT
  ) RETURNS TABLE(out_fence_epoch BIGINT, out_protect_until_ms BIGINT)
  LANGUAGE plpgsql AS $fn$
  DECLARE
    v_now_ms BIGINT;
    v_budget_ms BIGINT;
    v_row_claim_exp_ms BIGINT;
    v_act_deadline_ms BIGINT;
  BEGIN
    v_now_ms := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    IF v_now_ms > p_claim_deadline_ms THEN
      RAISE EXCEPTION 'activate_deadline_exceeded' USING ERRCODE = 'P0001';
    END IF;

    v_budget_ms := LEAST(GREATEST(p_claim_deadline_ms - v_now_ms, 1), 5000);
    PERFORM set_config('lock_timeout', v_budget_ms::TEXT || 'ms', true);

    SELECT claim_expires_at_ms
      INTO v_row_claim_exp_ms
      FROM takten_room_fences
     WHERE room_id = p_room_id
       AND status = 'claiming'
       AND fence_epoch = p_new_fence
       AND owner_server_id = p_owner_server_id
       AND owner_gen = p_owner_gen
       AND lease_id = p_lease_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'fenced_or_not_claiming' USING ERRCODE = 'P0002';
    END IF;

    v_act_deadline_ms := LEAST(v_row_claim_exp_ms, p_claim_deadline_ms);
    IF (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT > v_act_deadline_ms THEN
      RAISE EXCEPTION 'activate_deadline_exceeded' USING ERRCODE = 'P0001';
    END IF;

    UPDATE takten_room_fences
       SET status = 'active',
           claim_expires_at_ms = NULL,
           lease_protect_until_ms = (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT + p_protect_ms,
           updated_at_ms = (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT
     WHERE room_id = p_room_id
       AND status = 'claiming'
       AND fence_epoch = p_new_fence
       AND owner_server_id = p_owner_server_id
       AND owner_gen = p_owner_gen
       AND lease_id = p_lease_id
       AND (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT <= v_act_deadline_ms
    RETURNING fence_epoch, lease_protect_until_ms
      INTO out_fence_epoch, out_protect_until_ms;

    IF NOT FOUND OR (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT > v_act_deadline_ms THEN
      RAISE EXCEPTION 'activate_deadline_exceeded' USING ERRCODE = 'P0001';
    END IF;

    RETURN NEXT;
  END;
  $fn$;

  CREATE OR REPLACE FUNCTION takten_renew_room_protect(
    p_room_id TEXT,
    p_fence_epoch BIGINT,
    p_owner_server_id TEXT,
    p_owner_gen BIGINT,
    p_lease_id TEXT,
    p_protect_ms BIGINT,
    p_budget_ms BIGINT
  ) RETURNS TABLE(out_fence_epoch BIGINT, out_protect_until_ms BIGINT)
  LANGUAGE plpgsql AS $fn$
  DECLARE
    v_now_ms BIGINT;
    v_new_protect_ms BIGINT;
  BEGIN
    PERFORM set_config('lock_timeout', LEAST(GREATEST(p_budget_ms, 1), 1500)::TEXT || 'ms', true);
    PERFORM 1
      FROM takten_room_fences
     WHERE room_id = p_room_id
       AND status = 'active'
       AND fence_epoch = p_fence_epoch
       AND owner_server_id = p_owner_server_id
       AND owner_gen = p_owner_gen
       AND lease_id = p_lease_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'fenced_or_not_active' USING ERRCODE = 'P0002';
    END IF;

    v_now_ms := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    v_new_protect_ms := v_now_ms + p_protect_ms;

    UPDATE takten_room_fences
       SET lease_protect_until_ms = GREATEST(lease_protect_until_ms, v_new_protect_ms),
           updated_at_ms = v_now_ms
     WHERE room_id = p_room_id
       AND status = 'active'
       AND fence_epoch = p_fence_epoch
       AND owner_server_id = p_owner_server_id
       AND owner_gen = p_owner_gen
       AND lease_id = p_lease_id
    RETURNING fence_epoch, lease_protect_until_ms
      INTO out_fence_epoch, out_protect_until_ms;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'fenced_or_not_active' USING ERRCODE = 'P0002';
    END IF;

    RETURN NEXT;
  END;
  $fn$;
`;

export const splitRoomMigration: MigrationDefinition = {
  version: 1,
  name: "takten_split_room_fences_and_snapshots",
  sql: {
    sqlite: COMMON_SPLIT_TABLES_SQL,
    pg: `
      ${COMMON_SPLIT_TABLES_SQL}
      ${PG_SPLIT_FUNCTIONS_SQL}
    `,
  },
};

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

function makeRedisLeaseKeys(roomId: string): {
  readonly leaseKey: string;
  readonly hwmKey: string;
} {
  return {
    leaseKey: `takten:room:lease:${roomId}`,
    hwmKey: `takten:room:hwm:${roomId}`,
  };
}

let globalMountGenSeq = 0n;

function extractSqlStateCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const visited = new Set<object>();
  const stack: Array<unknown> = [err];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (typeof cur !== "object" || cur === null || visited.has(cur)) continue;
    visited.add(cur);
    const sqlState = extractPgSqlState(cur);
    if (sqlState !== undefined) return sqlState;
    const rec = cur as Record<string, unknown>;
    if (rec.cause !== undefined) stack.push(rec.cause);
    if (rec.reason !== undefined) stack.push(rec.reason);
  }
  return undefined;
}

function runNonBlockingDeadline<A, E>(options: {
  readonly eff: Effect.Effect<A, E>;
  readonly budgetMs: number;
  readonly onAbort?: (reason: "timeout" | "interrupted") => void;
}): Effect.Effect<
  { readonly _tag: "done"; readonly exit: Exit.Exit<A, E> } | { readonly _tag: "timeout" }
> {
  const budgetMs = Math.max(1, Math.floor(options.budgetMs));
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const workerFiber = yield* Effect.forkDetach(options.eff);
      let completed = false;
      const raceResult = yield* restore(
        Effect.raceFirst(
          Fiber.await(workerFiber).pipe(
            Effect.map((exit) => {
              completed = true;
              return { _tag: "done" as const, exit };
            }),
          ),
          Effect.sleep(Duration.millis(budgetMs)).pipe(Effect.as({ _tag: "timeout" as const })),
        ),
      ).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            if (completed) return;
            completed = true;
            options.onAbort?.("interrupted");
            workerFiber.interruptUnsafe();
          }),
        ),
      );

      if (raceResult._tag === "timeout") {
        options.onAbort?.("timeout");
        workerFiber.interruptUnsafe();
      }
      return raceResult;
    }),
  );
}

function mapPgFenceError<A, E>(
  roomId: string,
  op: "claim" | "activate",
  exit: Exit.Exit<A, E>,
): Effect.Effect<A, E | SplitRoomLeaseError> {
  if (Exit.isSuccess(exit)) return Effect.succeed(exit.value);
  const errOpt = Exit.findErrorOption(exit);
  if (errOpt._tag === "Some") {
    const err = errOpt.value;
    if (err instanceof SplitRoomLeaseError) return Effect.fail(err);
    const sqlCode = extractSqlStateCode(err);
    if (sqlCode === "P0001" || sqlCode === "57014") {
      return Effect.fail(
        new SplitRoomLeaseError({
          roomId,
          reason: "PROMOTE_TIMEOUT",
          detail: `PG ${op} deadline/timeout (${sqlCode}): ${String(err)}`,
        }),
      );
    }
    if (sqlCode === "P0002" || isLockTimeoutOrDeadlock(err)) {
      return Effect.fail(
        new SplitRoomLeaseError({
          roomId,
          reason: "FENCED",
          detail: `PG ${op} fenced/locked (${sqlCode ?? "lock"}): ${String(err)}`,
        }),
      );
    }
  }
  return Exit.failCause(exit.cause);
}

function runPgBudgetedConn<A, E>(options: {
  readonly sql: SqlClient.SqlClient;
  readonly meta: TaktenDbMeta["Service"];
  readonly budgetMs: number;
  readonly deadlineEpochMs: number | undefined;
  readonly reasonPrefix: string;
  readonly work: (conn: SqlConnection.Connection) => Effect.Effect<A, E>;
}): Effect.Effect<A, E | SqlError.SqlError> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const budgetMs = Math.max(1, Math.floor(options.budgetMs));
      const connScope = yield* Scope.make();
      let conn: SqlConnection.Connection | undefined;
      let quarantined = false;

      const runner = Effect.gen(function* () {
        const reserved = yield* Scope.provide(options.sql.reserve, connScope);
        conn = reserved;
        if (quarantined) {
          void scheduleDestroyDirtyReservedConnection(
            reserved,
            `${options.reasonPrefix}_late_reserve`,
          );
          return yield* new SqlError.SqlError({
            reason: new SqlError.LockTimeoutError({
              cause: undefined,
              message: `${options.reasonPrefix} quarantined on late reserve`,
              operation: options.reasonPrefix,
            }),
          });
        }

        if (options.meta.dialect === "pg" && options.deadlineEpochMs !== undefined) {
          const preRows = yield* reserved.execute(
            `SELECT GREATEST($1::BIGINT - (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT, 0) AS remaining_ms,
                    set_config('statement_timeout', LEAST(GREATEST($1::BIGINT - (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT, 1), 5000)::TEXT || 'ms', false)`,
            [options.deadlineEpochMs],
            undefined,
          );
          const preRow = preRows[0] as { readonly remaining_ms?: unknown } | undefined;
          const remainingMs = decodePgNonNegSafeIntMs(preRow?.remaining_ms ?? 0, "remaining_ms");
          if (remainingMs <= 0) {
            return yield* new SqlError.SqlError({
              reason: new SqlError.LockTimeoutError({
                cause: { code: "57014" },
                message: `${options.reasonPrefix} remaining_ms <= 0`,
                operation: options.reasonPrefix,
              }),
            });
          }
        } else if (options.meta.dialect === "pg") {
          yield* reserved.execute(
            `SELECT set_config('statement_timeout', $1::TEXT || 'ms', false)`,
            [Math.min(5_000, budgetMs)],
            undefined,
          );
        }

        return yield* options.work(reserved);
      });

      const raceExit = yield* Effect.exit(
        restore(
          runNonBlockingDeadline({
            eff: runner,
            budgetMs,
            onAbort: (reason) => {
              quarantined = true;
              if (conn !== undefined) {
                void scheduleDestroyDirtyReservedConnection(
                  conn,
                  `${options.reasonPrefix}_${reason}`,
                );
              }
            },
          }),
        ),
      );

      const workExit: Exit.Exit<A, E | SqlError.SqlError> = !Exit.isSuccess(raceExit)
        ? Exit.failCause(raceExit.cause)
        : raceExit.value._tag === "timeout"
          ? Exit.fail(
              new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError({
                  cause: { code: "57014" },
                  message: `${options.reasonPrefix} exceeded ${budgetMs}ms local deadline`,
                  operation: options.reasonPrefix,
                }),
              }),
            )
          : raceExit.value.exit;

      // Uninterruptible cleanup: RESET statement_timeout if healthy, else single deduplicated dirty close.
      if (conn !== undefined) {
        if (
          options.meta.dialect === "pg" &&
          Exit.isSuccess(workExit) &&
          !quarantined &&
          !isConnCondemned(conn) &&
          !isConnMarkedDestroyed(conn)
        ) {
          const resetExit = yield* Effect.exit(
            conn.executeUnprepared("RESET statement_timeout", [], undefined),
          );
          if (Exit.isFailure(resetExit)) {
            yield* Effect.promise(() =>
              scheduleDestroyDirtyReservedConnection(conn!, `${options.reasonPrefix}_reset_failed`),
            );
          }
        } else if (options.meta.dialect === "pg" && (Exit.isFailure(workExit) || quarantined)) {
          yield* Effect.promise(() =>
            scheduleDestroyDirtyReservedConnection(conn!, `${options.reasonPrefix}_dirty`),
          );
        }
      }

      yield* Scope.close(connScope, Exit.void);
      return yield* workExit;
    }),
  );
}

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
    // Step 1: Capture tPreStep1MonoMs BEFORE readonly PG precheck; anchor immutable pClaimDeadlineMs
    // =========================================================================
    const tPreStep1MonoMs = monoNowMs();
    const precheckRows = yield* sql<{
      readonly pg_t0_ms: unknown;
      readonly status: string | null;
      readonly fence_epoch: unknown | null;
      readonly claim_expires_at_ms: unknown | null;
      readonly lease_protect_until_ms: unknown | null;
    }>`
      SELECT
        ${dbNowMsFragment(sql, meta)} AS pg_t0_ms,
        f.status,
        f.fence_epoch,
        f.claim_expires_at_ms,
        f.lease_protect_until_ms
      FROM (SELECT 1) AS _anchor
      LEFT JOIN takten_room_fences f ON f.room_id = ${options.roomId}
    `;

    const preRow = precheckRows[0];
    if (!preRow) {
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "FENCED",
        detail: "Step 1 precheck query returned zero rows",
      });
    }

    const pgT0Ms = decodePgPositiveSafeIntMs(preRow.pg_t0_ms, "pg_t0_ms");
    const pgFenceEpoch =
      preRow.fence_epoch === null || preRow.fence_epoch === undefined
        ? null
        : decodePgPositiveBigInt(preRow.fence_epoch, "fence_epoch");
    const claimExpiresAtMs =
      preRow.claim_expires_at_ms === null || preRow.claim_expires_at_ms === undefined
        ? null
        : decodePgPositiveSafeIntMs(preRow.claim_expires_at_ms, "claim_expires_at_ms");
    const leaseProtectUntilMs =
      preRow.lease_protect_until_ms === null || preRow.lease_protect_until_ms === undefined
        ? null
        : decodePgPositiveSafeIntMs(preRow.lease_protect_until_ms, "lease_protect_until_ms");

    if (
      (preRow.status === "active" &&
        leaseProtectUntilMs !== null &&
        pgT0Ms < leaseProtectUntilMs) ||
      (preRow.status === "claiming" && claimExpiresAtMs !== null && pgT0Ms < claimExpiresAtMs)
    ) {
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "ALREADY_HELD",
        detail: `PG protection window active (${preRow.status}) until ${
          preRow.status === "active" ? leaseProtectUntilMs : claimExpiresAtMs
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

    const pClaimDeadlineMs = pgT0Ms + (claimWindowMs - step1RttMs) - clockDriftMarginMs;
    if (!Number.isSafeInteger(pClaimDeadlineMs) || pClaimDeadlineMs <= 0) {
      return yield* new SplitRoomLeaseError({
        roomId: options.roomId,
        reason: "PROMOTE_TIMEOUT",
        detail: `Computed invalid pClaimDeadlineMs=${String(pClaimDeadlineMs)}`,
      });
    }
    const pgHighWaterArg =
      pgFenceEpoch === null ? "0" : encodePositivePgBigIntString(pgFenceEpoch, "pgHighWaterArg");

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

    // Bounded non-blocking Redis + PG conditional compensation (converges to `phase = "closed"` in `finally`).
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

    const runPgCompensation = Effect.suspend(() => {
      if (meta.dialect === "pg") {
        return runPgBudgetedConn({
          sql,
          meta,
          budgetMs: compBudgetMs,
          deadlineEpochMs: undefined,
          reasonPrefix: "pg_compensation",
          work: (conn) =>
            conn.execute(
              `UPDATE takten_room_fences
                 SET status = 'aborted',
                     claim_expires_at_ms = NULL,
                     lease_protect_until_ms = (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT,
                     updated_at_ms = (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT
               WHERE room_id = $1
                 AND status IN ('claiming', 'active')
                 AND fence_epoch = $2
                 AND owner_server_id = $3
                 AND owner_gen = $4`,
              [options.roomId, fenceEpoch, options.ownerServerId, options.ownerGen],
              undefined,
            ),
        }).pipe(Effect.ignore);
      }
      return Effect.ignore(
        sql.withTransaction(
          Effect.gen(function* () {
            const nowMs = yield* selectDbNowMs(sql, meta);
            yield* sql`
              UPDATE takten_room_fences
              SET status = 'aborted',
                  claim_expires_at_ms = NULL,
                  lease_protect_until_ms = ${nowMs},
                  updated_at_ms = ${nowMs}
              WHERE room_id = ${options.roomId}
                AND status IN ('claiming', 'active')
                AND fence_epoch = ${fenceEpoch}
                AND owner_server_id = ${options.ownerServerId}
                AND owner_gen = ${options.ownerGen}
            `;
          }),
        ),
      );
    });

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

        yield* Effect.all([runRedisCompensation, runPgCompensation, unmountEff], {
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
      // Step 3: PG `takten_claim_room` with immutable `pClaimDeadlineMs`
      // =====================================================================
      const remainingForClaimMs = Math.floor(promoteAbsoluteDeadlineMonoMs - monoNowMs());
      if (remainingForClaimMs <= 0) {
        return yield* new SplitRoomLeaseError({
          roomId: options.roomId,
          reason: "PROMOTE_TIMEOUT",
          detail: "Claim budget exhausted before Step 3 PG claim",
        });
      }

      const claimDbExit = yield* Effect.exit(
        meta.dialect === "pg"
          ? runPgBudgetedConn({
              sql,
              meta,
              budgetMs: remainingForClaimMs,
              deadlineEpochMs: pClaimDeadlineMs,
              reasonPrefix: "pg_claim_room",
              work: (conn) =>
                Effect.gen(function* () {
                  const rows = yield* conn.execute(
                    `SELECT * FROM takten_claim_room($1, $2, $3, $4, $5, $6, $7, $8)`,
                    [
                      options.roomId,
                      matchId,
                      fenceEpoch,
                      options.ownerServerId,
                      options.ownerGen,
                      roomIncarnation,
                      leaseId,
                      pClaimDeadlineMs,
                    ],
                    undefined,
                  );
                  const row = rows[0] as
                    | {
                        readonly out_fence_epoch?: unknown;
                        readonly out_claim_expires_at_ms?: unknown;
                      }
                    | undefined;
                  if (!row) {
                    return yield* new SplitRoomLeaseError({
                      roomId: options.roomId,
                      reason: "FENCED",
                      detail: "takten_claim_room returned zero rows",
                    });
                  }
                  const outEpoch = decodePgPositiveBigInt(row.out_fence_epoch, "out_fence_epoch");
                  const outClaimExp = decodePgPositiveSafeIntMs(
                    row.out_claim_expires_at_ms,
                    "out_claim_expires_at_ms",
                  );
                  if (outEpoch !== fenceEpoch || outClaimExp !== pClaimDeadlineMs) {
                    return yield* new SplitRoomLeaseError({
                      roomId: options.roomId,
                      reason: "FENCED",
                      detail: `takten_claim_room output mismatch (${outEpoch}, ${outClaimExp})`,
                    });
                  }
                }),
            })
          : sql.withTransaction(
              Effect.gen(function* () {
                const preNowMs = yield* selectDbNowMs(sql, meta);
                if (preNowMs > pClaimDeadlineMs) {
                  return yield* new SplitRoomLeaseError({
                    roomId: options.roomId,
                    reason: "PROMOTE_TIMEOUT",
                    detail: `claim_deadline_exceeded (${preNowMs} > ${pClaimDeadlineMs})`,
                  });
                }
                const existingRows = yield* sql<{
                  readonly status: string;
                  readonly fence_epoch: unknown;
                  readonly claim_expires_at_ms: unknown | null;
                  readonly lease_protect_until_ms: unknown;
                }>`
                    SELECT status, fence_epoch, claim_expires_at_ms, lease_protect_until_ms
                    FROM takten_room_fences
                    WHERE room_id = ${options.roomId}
                  `;
                const cur = existingRows[0];
                if (cur === undefined) {
                  yield* sql`
                      INSERT INTO takten_room_fences (
                        room_id, match_id, status, fence_epoch, owner_server_id, owner_gen,
                        room_incarnation, lease_id, claim_expires_at_ms, lease_protect_until_ms, updated_at_ms
                      ) VALUES (
                        ${options.roomId}, ${matchId}, 'claiming', ${fenceEpoch}, ${options.ownerServerId},
                        ${options.ownerGen}, ${roomIncarnation}, ${leaseId},
                        ${pClaimDeadlineMs}, ${pClaimDeadlineMs}, ${preNowMs}
                      )
                    `;
                } else {
                  const curEpoch = decodePgPositiveBigInt(cur.fence_epoch, "fence_epoch");
                  const curClaimExp =
                    cur.claim_expires_at_ms === null || cur.claim_expires_at_ms === undefined
                      ? null
                      : decodePgPositiveSafeIntMs(cur.claim_expires_at_ms, "claim_expires_at_ms");
                  const curProtectUntil = decodePgPositiveSafeIntMs(
                    cur.lease_protect_until_ms,
                    "lease_protect_until_ms",
                  );
                  const canTakeover =
                    curEpoch < fenceEpoch &&
                    (cur.status === "idle" ||
                      cur.status === "aborted" ||
                      (cur.status === "claiming" &&
                        curClaimExp !== null &&
                        preNowMs >= curClaimExp) ||
                      (cur.status === "active" && preNowMs >= curProtectUntil));
                  if (!canTakeover) {
                    return yield* new SplitRoomLeaseError({
                      roomId: options.roomId,
                      reason: "FENCED",
                      detail: `SQL fence rejected claim (status=${cur.status}, curEpoch=${curEpoch}, newEpoch=${fenceEpoch})`,
                    });
                  }
                  yield* sql`
                      UPDATE takten_room_fences
                      SET match_id = ${matchId},
                          status = 'claiming',
                          fence_epoch = ${fenceEpoch},
                          owner_server_id = ${options.ownerServerId},
                          owner_gen = ${options.ownerGen},
                          room_incarnation = ${roomIncarnation},
                          lease_id = ${leaseId},
                          claim_expires_at_ms = ${pClaimDeadlineMs},
                          lease_protect_until_ms = ${pClaimDeadlineMs},
                          updated_at_ms = ${preNowMs}
                      WHERE room_id = ${options.roomId}
                        AND fence_epoch = ${curEpoch}
                    `;
                }
                const postNowMs = yield* selectDbNowMs(sql, meta);
                if (postNowMs > pClaimDeadlineMs) {
                  return yield* new SplitRoomLeaseError({
                    roomId: options.roomId,
                    reason: "PROMOTE_TIMEOUT",
                    detail: `Post-write claim_deadline_exceeded (${postNowMs} > ${pClaimDeadlineMs})`,
                  });
                }
              }),
            ),
      );

      yield* mapPgFenceError(options.roomId, "claim", claimDbExit);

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
      // Step 4.2: Record tBeforePgActivateMonoMs & execute `takten_activate_room`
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

      const activateExit = yield* Effect.exit(
        meta.dialect === "pg"
          ? runPgBudgetedConn({
              sql,
              meta,
              budgetMs: activateBudgetMs,
              deadlineEpochMs: pClaimDeadlineMs,
              reasonPrefix: "pg_activate_room",
              work: (conn) =>
                Effect.gen(function* () {
                  const rows = yield* conn.execute(
                    `SELECT * FROM takten_activate_room($1, $2, $3, $4, $5, $6, $7)`,
                    [
                      options.roomId,
                      fenceEpoch,
                      options.ownerServerId,
                      options.ownerGen,
                      leaseId,
                      pClaimDeadlineMs,
                      pgProtectDurationMs,
                    ],
                    undefined,
                  );
                  const row = rows[0] as
                    | {
                        readonly out_fence_epoch?: unknown;
                        readonly out_protect_until_ms?: unknown;
                      }
                    | undefined;
                  if (!row) {
                    return yield* new SplitRoomLeaseError({
                      roomId: options.roomId,
                      reason: "FENCED",
                      detail: "takten_activate_room returned zero rows",
                    });
                  }
                  decodePgPositiveBigInt(row.out_fence_epoch, "out_fence_epoch");
                  decodePgPositiveSafeIntMs(row.out_protect_until_ms, "out_protect_until_ms");
                }),
            })
          : sql.withTransaction(
              Effect.gen(function* () {
                const nowMs = yield* selectDbNowMs(sql, meta);
                if (nowMs > pClaimDeadlineMs) {
                  return yield* new SplitRoomLeaseError({
                    roomId: options.roomId,
                    reason: "PROMOTE_TIMEOUT",
                    detail: `activate_deadline_exceeded (${nowMs} > ${pClaimDeadlineMs})`,
                  });
                }
                const updated = yield* sql<{ readonly room_id: string }>`
                    UPDATE takten_room_fences
                    SET status = 'active',
                        claim_expires_at_ms = NULL,
                        lease_protect_until_ms = ${nowMs + pgProtectDurationMs},
                        updated_at_ms = ${nowMs}
                    WHERE room_id = ${options.roomId}
                      AND status = 'claiming'
                      AND fence_epoch = ${fenceEpoch}
                      AND owner_server_id = ${options.ownerServerId}
                      AND owner_gen = ${options.ownerGen}
                      AND lease_id = ${leaseId}
                      AND ${nowMs} <= ${pClaimDeadlineMs}
                    RETURNING room_id
                  `;
                if (updated.length === 0) {
                  return yield* new SplitRoomLeaseError({
                    roomId: options.roomId,
                    reason: "FENCED",
                    detail: "SQL fence row was superseded before activation",
                  });
                }
              }),
            ),
      );

      yield* mapPgFenceError(options.roomId, "activate", activateExit);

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
      // 1) Re-check active state & monotonic lease safety before side effects;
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

      // 2) Replay each stagedHello isolated in its own per-connection try/catch;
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

      // 3) Room activation callback (room-level failure triggers 1012 + bounded compensation).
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

    // Coupled renewal mutex + bounded execution: PG `takten_renew_room_protect(15s)` FIRST
    // -> Redis `renewRoomLeaseScript(10s)` SECOND -> atomic Math.max publish ONLY if still active,
    // same mountGen, and strictly inside old `safeDeadlineMonoMs` AND `Math.min(nextPgSafe, nextRedisSafe)`.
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
          meta.dialect === "pg"
            ? runPgBudgetedConn({
                sql,
                meta,
                budgetMs: pgRenewBudgetMs,
                deadlineEpochMs: undefined,
                reasonPrefix: "pg_renew_room_protect",
                work: (conn) =>
                  Effect.gen(function* () {
                    const rows = yield* conn.execute(
                      `SELECT * FROM takten_renew_room_protect($1, $2, $3, $4, $5, $6, $7)`,
                      [
                        options.roomId,
                        fenceEpoch,
                        options.ownerServerId,
                        options.ownerGen,
                        leaseId,
                        pgProtectDurationMs,
                        pgRenewBudgetMs,
                      ],
                      undefined,
                    );
                    const row = rows[0] as
                      | {
                          readonly out_fence_epoch?: unknown;
                          readonly out_protect_until_ms?: unknown;
                        }
                      | undefined;
                    if (!row) {
                      return yield* new SplitRoomLeaseError({
                        roomId: options.roomId,
                        reason: "FENCED",
                        detail: "takten_renew_room_protect returned zero rows",
                      });
                    }
                    decodePgPositiveBigInt(row.out_fence_epoch, "out_fence_epoch");
                    decodePgPositiveSafeIntMs(row.out_protect_until_ms, "out_protect_until_ms");
                  }),
              })
            : sql.withTransaction(
                Effect.gen(function* () {
                  const nowMs = yield* selectDbNowMs(sql, meta);
                  const updated = yield* sql<{ readonly room_id: string }>`
                    UPDATE takten_room_fences
                    SET lease_protect_until_ms = MAX(lease_protect_until_ms, ${nowMs + pgProtectDurationMs}),
                        updated_at_ms = ${nowMs}
                    WHERE room_id = ${options.roomId}
                      AND status = 'active'
                      AND fence_epoch = ${fenceEpoch}
                      AND owner_server_id = ${options.ownerServerId}
                      AND owner_gen = ${options.ownerGen}
                      AND lease_id = ${leaseId}
                    RETURNING room_id
                  `;
                  if (updated.length === 0) {
                    return yield* new SplitRoomLeaseError({
                      roomId: options.roomId,
                      reason: "FENCED",
                      detail: "PG fence row no longer active during renewal",
                    });
                  }
                }),
              ),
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

    const verifySqlActiveFenceTx = (opName: string) =>
      Effect.gen(function* () {
        const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");
        const fenceRows = yield* sql<{
          readonly status: string;
          readonly match_id: string;
          readonly fence_epoch: unknown;
          readonly owner_server_id: string;
          readonly owner_gen: unknown;
          readonly lease_id: string;
        }>`
          SELECT status, match_id, fence_epoch, owner_server_id, owner_gen, lease_id
          FROM takten_room_fences
          WHERE room_id = ${options.roomId}${lockClause}
        `;
        const fence = fenceRows[0];
        if (!fence || fence.status !== "active") {
          syncSelfFence(
            `SQL fence inactive during ${opName} (${fence?.status ?? "missing"})`,
            mountGen,
          );
          return yield* new SplitRoomLeaseError({
            roomId: options.roomId,
            reason: "FENCED",
            detail: `Fence row is not active during ${opName}`,
          });
        }
        const dbEpoch = decodePgPositiveBigInt(fence.fence_epoch, "fence_epoch");
        const dbOwnerGen = decodePgPositiveBigInt(fence.owner_gen, "owner_gen");
        if (
          dbEpoch !== fenceEpoch ||
          fence.owner_server_id !== options.ownerServerId ||
          dbOwnerGen !== options.ownerGen ||
          fence.lease_id !== leaseId ||
          fence.match_id !== matchId
        ) {
          syncSelfFence(`SQL fence tuple mismatch during ${opName}`, mountGen);
          return yield* new SplitRoomLeaseError({
            roomId: options.roomId,
            reason: "FENCED",
            detail: `Stale ${opName} writer fenced`,
          });
        }
      });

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

          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* verifySqlActiveFenceTx("snapshot commit");
              const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");

              const nowMs = yield* selectDbNowMs(sql, meta);
              const sizeBytes = snapInput.sizeBytes ?? 0n;
              const sha256 = snapInput.sha256 ?? "";

              yield* sql`
                UPDATE room_snapshots
                SET superseded_at_ms = COALESCE(superseded_at_ms, ${nowMs})
                WHERE room_id = ${options.roomId}
                  AND state = 'active'
                  AND superseded_at_ms IS NULL
              `;

              yield* sql`
                INSERT INTO room_snapshots (
                  snapshot_id, room_id, match_id, fence_epoch, step, s3_key,
                  size_bytes, sha256, state, created_at_ms
                ) VALUES (
                  ${snapshotId}, ${options.roomId}, ${matchId}, ${fenceEpoch}, ${snapInput.step},
                  ${snapInput.s3Key}, ${sizeBytes}, ${sha256}, 'active', ${nowMs}
                )
              `;

              const activeRows = yield* sql<{ readonly fence_epoch: unknown }>`
                SELECT fence_epoch FROM room_active_snapshots
                WHERE room_id = ${options.roomId}${lockClause}
              `;
              if (activeRows[0] === undefined) {
                yield* sql`
                  INSERT INTO room_active_snapshots (room_id, match_id, snapshot_id, fence_epoch, updated_at_ms)
                  VALUES (${options.roomId}, ${matchId}, ${snapshotId}, ${fenceEpoch}, ${nowMs})
                `;
              } else {
                yield* sql`
                  UPDATE room_active_snapshots
                  SET match_id = ${matchId},
                      snapshot_id = ${snapshotId},
                      fence_epoch = ${fenceEpoch},
                      updated_at_ms = ${nowMs}
                  WHERE room_id = ${options.roomId}
                    AND fence_epoch <= ${fenceEpoch}
                `;
              }
            }),
          );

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
                yield* verifySqlActiveFenceTx("match settlement");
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

// ============================================================================
// Snapshot Pinning (`FOR SHARE` parent lock + `AbortSignal` on `gc_marked`)
// ============================================================================

export interface SnapshotPinHandle {
  readonly pinId: string;
  readonly snapshotId: string;
  readonly signal: AbortSignal;
  readonly renew: (ttlMs: number) => Effect.Effect<boolean, SqlError.SqlError>;
  readonly release: Effect.Effect<void, SqlError.SqlError>;
}

/**
 * Acquires a read pin on a `room_snapshots` row under a parent `FOR SHARE` lock (on PostgreSQL;
 * `BEGIN IMMEDIATE` on SQLite) so the snapshot GC sweeper can never mark or delete a snapshot
 * while a restoring room is downloading its S3 payload.
 */
export const acquireSnapshotPin = (input: {
  readonly snapshotId: string;
  readonly holderId: string;
  readonly ttlMs?: number;
  readonly safetyMarginMs?: number;
  readonly monoNowMs?: () => number;
}): Effect.Effect<
  SnapshotPinHandle,
  SplitRoomLeaseError | SqlError.SqlError,
  SqlClient.SqlClient | TaktenDbMeta
> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const meta = yield* TaktenDbMeta;
    const ttlMs = input.ttlMs ?? 30_000;
    const monoNowMs = input.monoNowMs ?? (() => performance.now());
    const computeWatchdogDelay = (durationMs: number) => {
      const margin = input.safetyMarginMs ?? Math.min(3_000, Math.floor(durationMs / 2));
      return Math.max(1, durationMs - margin);
    };
    const pinId = `pin_${randomUUID()}`;
    const abortController = new AbortController();
    let released = false;
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined;

    const clearWatchdog = () => {
      if (watchdogTimer !== undefined) {
        clearTimeout(watchdogTimer);
        watchdogTimer = undefined;
      }
    };

    let safeDeadlineMonoMs = monoNowMs() + computeWatchdogDelay(ttlMs);
    const armWatchdog = (delayMs: number) => {
      clearWatchdog();
      if (released || abortController.signal.aborted) return;
      watchdogTimer = setTimeout(() => {
        if (!released && !abortController.signal.aborted) {
          abortController.abort(new Error(`Snapshot pin "${pinId}" monotonic deadline exceeded`));
        }
      }, delayMs);
      (watchdogTimer as { unref?: () => void }).unref?.();
    };

    yield* sql.withTransaction(
      Effect.gen(function* () {
        const shareLock = meta.dialect === "pg" ? sql.unsafe(" FOR SHARE") : sql.unsafe("");
        const snapRows = yield* sql<{
          readonly room_id: string;
          readonly state: string;
        }>`
          SELECT room_id, state
          FROM room_snapshots
          WHERE snapshot_id = ${input.snapshotId}${shareLock}
        `;
        const snap = snapRows[0];
        if (!snap || snap.state !== "active") {
          return yield* new SplitRoomLeaseError({
            roomId: snap?.room_id ?? "<unknown>",
            reason: "PIN_SNAPSHOT_UNAVAILABLE",
            detail: `Snapshot "${input.snapshotId}" is ${snap?.state ?? "missing"} and cannot be pinned`,
          });
        }
        const nowMs = yield* selectDbNowMs(sql, meta);
        yield* sql`
          INSERT INTO snapshot_pins (pin_id, snapshot_id, holder_id, expires_at_ms, created_at_ms)
          VALUES (${pinId}, ${input.snapshotId}, ${input.holderId}, ${nowMs + ttlMs}, ${nowMs})
        `;
      }),
    );

    armWatchdog(computeWatchdogDelay(ttlMs));

    const renew: SnapshotPinHandle["renew"] = (nextTtlMs) =>
      Effect.gen(function* () {
        const tBeforeRenew = monoNowMs();
        if (released || abortController.signal.aborted || tBeforeRenew >= safeDeadlineMonoMs) {
          clearWatchdog();
          if (!abortController.signal.aborted) {
            abortController.abort(
              new Error(`Snapshot pin "${pinId}" deadline exceeded prior to renew`),
            );
          }
          return false;
        }
        const ok = yield* sql.withTransaction(
          Effect.gen(function* () {
            const shareLock = meta.dialect === "pg" ? sql.unsafe(" FOR SHARE") : sql.unsafe("");
            const snapRows = yield* sql<{ readonly state: string }>`
              SELECT state FROM room_snapshots
              WHERE snapshot_id = ${input.snapshotId}${shareLock}
            `;
            const snap = snapRows[0];
            if (!snap || snap.state !== "active") {
              clearWatchdog();
              abortController.abort(
                new Error(`Snapshot "${input.snapshotId}" became ${snap?.state ?? "missing"}`),
              );
              return false;
            }
            const nowMs = yield* selectDbNowMs(sql, meta);
            const updated = yield* sql<{ readonly pin_id: string }>`
              UPDATE snapshot_pins
              SET expires_at_ms = ${nowMs + nextTtlMs}
              WHERE pin_id = ${pinId}
                AND expires_at_ms > ${nowMs}
              RETURNING pin_id
            `;
            if (updated.length === 0) {
              clearWatchdog();
              abortController.abort(new Error(`Snapshot pin "${pinId}" expired before renewal`));
              return false;
            }
            return true;
          }),
        );
        if (!ok) return false;
        const nowAfter = monoNowMs();
        const nextDelayMs = computeWatchdogDelay(nextTtlMs);
        const candidateDeadline = tBeforeRenew + nextDelayMs;
        if (nowAfter >= safeDeadlineMonoMs || nowAfter >= candidateDeadline) {
          clearWatchdog();
          abortController.abort(new Error(`Snapshot pin "${pinId}" renew returned after deadline`));
          return false;
        }
        safeDeadlineMonoMs = Math.max(safeDeadlineMonoMs, candidateDeadline);
        armWatchdog(Math.max(1, Math.ceil(safeDeadlineMonoMs - nowAfter)));
        return true;
      }).pipe(
        Effect.tapError((err) =>
          Effect.sync(() => {
            clearWatchdog();
            abortController.abort(err);
          }),
        ),
      );

    const release: SnapshotPinHandle["release"] = Effect.sync(() => {
      released = true;
      clearWatchdog();
    }).pipe(Effect.andThen(Effect.asVoid(sql`DELETE FROM snapshot_pins WHERE pin_id = ${pinId}`)));

    return {
      pinId,
      snapshotId: input.snapshotId,
      signal: abortController.signal,
      renew,
      release,
    };
  });

/**
 * Marks superseded (`room_snapshots` not referenced by `room_active_snapshots` and past
 * `superseded_at_ms` grace window) snapshots as `'gc_marked'` ONLY when zero active `snapshot_pins` exist.
 * On PostgreSQL, locks parent `room_snapshots` rows first with `FOR UPDATE SKIP LOCKED` before
 * cleaning expired pins per locked parent row so concurrent `FOR SHARE` pin operations serialize cleanly.
 */
export const markUnpinnedSupersededSnapshotsForGc = Effect.fn(
  "TaktenSplit.markUnpinnedSupersededSnapshotsForGc",
)(function* (
  limit = 50,
  options?: { readonly graceWindowMs?: number },
): Effect.fn.Return<ReadonlyArray<string>, SqlError.SqlError, SqlClient.SqlClient | TaktenDbMeta> {
  const sql = yield* SqlClient.SqlClient;
  const meta = yield* TaktenDbMeta;
  const graceWindowMs = Math.max(0, options?.graceWindowMs ?? DEFAULT_SNAPSHOT_GC_GRACE_MS);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const nowMs = yield* selectDbNowMs(sql, meta);
      const supersededBeforeMs = nowMs - graceWindowMs;
      const skipLocked =
        meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE SKIP LOCKED") : sql.unsafe("");

      // Lock parent `room_snapshots` rows FIRST (FOR UPDATE SKIP LOCKED) before touching child `snapshot_pins`.
      const candidateRows = yield* sql<{ readonly snapshot_id: string }>`
        SELECT s.snapshot_id
        FROM room_snapshots s
        WHERE s.state = 'active'
          AND s.superseded_at_ms IS NOT NULL
          AND s.superseded_at_ms < ${supersededBeforeMs}
          AND NOT EXISTS (
            SELECT 1 FROM room_active_snapshots a
            WHERE a.room_id = s.room_id AND a.snapshot_id = s.snapshot_id
          )
        ORDER BY s.created_at_ms ASC
        LIMIT ${limit}${skipLocked}
      `;

      const markedIds: Array<string> = [];
      for (const cand of candidateRows) {
        const activePins = yield* sql<{ readonly pin_id: string }>`
          SELECT pin_id
          FROM snapshot_pins
          WHERE snapshot_id = ${cand.snapshot_id}
            AND expires_at_ms > ${nowMs}
          LIMIT 1
        `;
        if (activePins.length > 0) {
          continue;
        }
        yield* sql`
          DELETE FROM snapshot_pins
          WHERE snapshot_id = ${cand.snapshot_id}
            AND expires_at_ms <= ${nowMs}
        `;
        const updated = yield* sql<{ readonly snapshot_id: string }>`
          UPDATE room_snapshots
          SET state = 'gc_marked',
              gc_marked_at_ms = ${nowMs}
          WHERE snapshot_id = ${cand.snapshot_id}
            AND state = 'active'
          RETURNING snapshot_id
        `;
        if (updated[0] !== undefined) {
          markedIds.push(updated[0].snapshot_id);
        }
      }
      return markedIds;
    }),
  );
});
