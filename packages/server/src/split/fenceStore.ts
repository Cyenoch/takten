import { Effect, Exit } from "effect";
import type { SqlClient, SqlError } from "effect/sql";

import { extractPgSqlState, isLockTimeoutOrDeadlock } from "../db/classifyError";
import { decodePgPositiveBigInt, decodePgPositiveSafeIntMs } from "../db/int8";
import { type TaktenDbMetaService, dbNowMsFragment, selectDbNowMs } from "../db/meta";
import { runPgBudgetedConn } from "../db/pgBudgetedConn";
import { SplitRoomLeaseError, type SplitRoomLeaseTuple } from "./types";

export interface SplitFencePrecheckResult {
  readonly pgT0Ms: number;
  readonly status: string | null;
  readonly fenceEpoch: bigint | null;
  readonly claimExpiresAtMs: number | null;
  readonly leaseProtectUntilMs: number | null;
}

export interface SplitFenceStore {
  readonly precheck: (
    roomId: string,
  ) => Effect.Effect<SplitFencePrecheckResult, SplitRoomLeaseError | SqlError.SqlError>;
  readonly claim: (input: {
    readonly tuple: SplitRoomLeaseTuple;
    readonly claimDeadlineMs: number;
    readonly budgetMs: number;
  }) => Effect.Effect<void, SplitRoomLeaseError | SqlError.SqlError>;
  readonly activate: (input: {
    readonly tuple: SplitRoomLeaseTuple;
    readonly claimDeadlineMs: number;
    readonly protectDurationMs: number;
    readonly budgetMs: number;
  }) => Effect.Effect<void, SplitRoomLeaseError | SqlError.SqlError>;
  readonly renewProtect: (input: {
    readonly tuple: SplitRoomLeaseTuple;
    readonly protectDurationMs: number;
    readonly budgetMs: number;
  }) => Effect.Effect<void, SplitRoomLeaseError | SqlError.SqlError>;
  readonly compensateAbort: (input: {
    readonly tuple: SplitRoomLeaseTuple;
    readonly budgetMs: number;
  }) => Effect.Effect<void>;
  readonly verifyActiveFenceInTx: (input: {
    readonly tuple: SplitRoomLeaseTuple;
    readonly opName: string;
    readonly onFenced: (detail: string) => void;
  }) => Effect.Effect<void, SplitRoomLeaseError | SqlError.SqlError>;
  readonly persistSnapshotInTx: (input: {
    readonly tuple: SplitRoomLeaseTuple;
    readonly snapshotId: string;
    readonly step: number;
    readonly s3Key: string;
    readonly sizeBytes: bigint;
    readonly sha256: string;
    readonly onFenced: (detail: string) => void;
  }) => Effect.Effect<void, SplitRoomLeaseError | SqlError.SqlError>;
}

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

/**
 * Dialect-encapsulated SQL store for `takten_room_fences` and `room_snapshots`:
 * isolates PostgreSQL stored-procedure / budgeted-connection execution from SQLite transactional equivalents.
 */
export function createSplitFenceStore(
  client: SqlClient.SqlClient,
  meta: TaktenDbMetaService,
): SplitFenceStore {
  const sql = client.withoutTransforms();
  const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");

  const precheck: SplitFenceStore["precheck"] = (roomId) =>
    Effect.gen(function* () {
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
        LEFT JOIN takten_room_fences f ON f.room_id = ${roomId}
      `;
      const preRow = precheckRows[0];
      if (!preRow) {
        return yield* new SplitRoomLeaseError({
          roomId,
          reason: "FENCED",
          detail: "Step 1 precheck query returned zero rows",
        });
      }
      return {
        pgT0Ms: decodePgPositiveSafeIntMs(preRow.pg_t0_ms, "pg_t0_ms"),
        status: preRow.status,
        fenceEpoch:
          preRow.fence_epoch === null || preRow.fence_epoch === undefined
            ? null
            : decodePgPositiveBigInt(preRow.fence_epoch, "fence_epoch"),
        claimExpiresAtMs:
          preRow.claim_expires_at_ms === null || preRow.claim_expires_at_ms === undefined
            ? null
            : decodePgPositiveSafeIntMs(preRow.claim_expires_at_ms, "claim_expires_at_ms"),
        leaseProtectUntilMs:
          preRow.lease_protect_until_ms === null || preRow.lease_protect_until_ms === undefined
            ? null
            : decodePgPositiveSafeIntMs(preRow.lease_protect_until_ms, "lease_protect_until_ms"),
      };
    });

  const claim: SplitFenceStore["claim"] = ({ tuple, claimDeadlineMs, budgetMs }) =>
    Effect.gen(function* () {
      const claimExit = yield* Effect.exit(
        meta.dialect === "pg"
          ? runPgBudgetedConn({
              sql,
              meta,
              budgetMs,
              deadlineEpochMs: claimDeadlineMs,
              reasonPrefix: "pg_claim_room",
              work: (conn) =>
                Effect.gen(function* () {
                  const rows = yield* conn.execute(
                    `SELECT * FROM takten_claim_room($1, $2, $3, $4, $5, $6, $7, $8)`,
                    [
                      tuple.roomId,
                      tuple.matchId,
                      tuple.fenceEpoch,
                      tuple.ownerServerId,
                      tuple.ownerGen,
                      tuple.roomIncarnation,
                      tuple.leaseId,
                      claimDeadlineMs,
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
                      roomId: tuple.roomId,
                      reason: "FENCED",
                      detail: "takten_claim_room returned zero rows",
                    });
                  }
                  const outEpoch = decodePgPositiveBigInt(row.out_fence_epoch, "out_fence_epoch");
                  const outClaimExp = decodePgPositiveSafeIntMs(
                    row.out_claim_expires_at_ms,
                    "out_claim_expires_at_ms",
                  );
                  if (outEpoch !== tuple.fenceEpoch || outClaimExp !== claimDeadlineMs) {
                    return yield* new SplitRoomLeaseError({
                      roomId: tuple.roomId,
                      reason: "FENCED",
                      detail: `takten_claim_room output mismatch (${outEpoch}, ${outClaimExp})`,
                    });
                  }
                }),
            })
          : sql.withTransaction(
              Effect.gen(function* () {
                const preNowMs = yield* selectDbNowMs(sql, meta);
                if (preNowMs > claimDeadlineMs) {
                  return yield* new SplitRoomLeaseError({
                    roomId: tuple.roomId,
                    reason: "PROMOTE_TIMEOUT",
                    detail: `claim_deadline_exceeded (${preNowMs} > ${claimDeadlineMs})`,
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
                  WHERE room_id = ${tuple.roomId}
                `;
                const cur = existingRows[0];
                if (cur === undefined) {
                  yield* sql`
                    INSERT INTO takten_room_fences (
                      room_id, match_id, status, fence_epoch, owner_server_id, owner_gen,
                      room_incarnation, lease_id, claim_expires_at_ms, lease_protect_until_ms, updated_at_ms
                    ) VALUES (
                      ${tuple.roomId}, ${tuple.matchId}, 'claiming', ${tuple.fenceEpoch}, ${tuple.ownerServerId},
                      ${tuple.ownerGen}, ${tuple.roomIncarnation}, ${tuple.leaseId},
                      ${claimDeadlineMs}, ${claimDeadlineMs}, ${preNowMs}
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
                    curEpoch < tuple.fenceEpoch &&
                    (cur.status === "idle" ||
                      cur.status === "aborted" ||
                      (cur.status === "claiming" &&
                        curClaimExp !== null &&
                        preNowMs >= curClaimExp) ||
                      (cur.status === "active" && preNowMs >= curProtectUntil));
                  if (!canTakeover) {
                    return yield* new SplitRoomLeaseError({
                      roomId: tuple.roomId,
                      reason: "FENCED",
                      detail: `SQL fence rejected claim (status=${cur.status}, curEpoch=${curEpoch}, newEpoch=${tuple.fenceEpoch})`,
                    });
                  }
                  yield* sql`
                    UPDATE takten_room_fences
                    SET match_id = ${tuple.matchId},
                        status = 'claiming',
                        fence_epoch = ${tuple.fenceEpoch},
                        owner_server_id = ${tuple.ownerServerId},
                        owner_gen = ${tuple.ownerGen},
                        room_incarnation = ${tuple.roomIncarnation},
                        lease_id = ${tuple.leaseId},
                        claim_expires_at_ms = ${claimDeadlineMs},
                        lease_protect_until_ms = ${claimDeadlineMs},
                        updated_at_ms = ${preNowMs}
                    WHERE room_id = ${tuple.roomId}
                      AND fence_epoch = ${curEpoch}
                  `;
                }
                const postNowMs = yield* selectDbNowMs(sql, meta);
                if (postNowMs > claimDeadlineMs) {
                  return yield* new SplitRoomLeaseError({
                    roomId: tuple.roomId,
                    reason: "PROMOTE_TIMEOUT",
                    detail: `Post-write claim_deadline_exceeded (${postNowMs} > ${claimDeadlineMs})`,
                  });
                }
              }),
            ),
      );
      yield* mapPgFenceError(tuple.roomId, "claim", claimExit);
    });

  const activate: SplitFenceStore["activate"] = ({
    tuple,
    claimDeadlineMs,
    protectDurationMs,
    budgetMs,
  }) =>
    Effect.gen(function* () {
      const activateExit = yield* Effect.exit(
        meta.dialect === "pg"
          ? runPgBudgetedConn({
              sql,
              meta,
              budgetMs,
              deadlineEpochMs: claimDeadlineMs,
              reasonPrefix: "pg_activate_room",
              work: (conn) =>
                Effect.gen(function* () {
                  const rows = yield* conn.execute(
                    `SELECT * FROM takten_activate_room($1, $2, $3, $4, $5, $6, $7)`,
                    [
                      tuple.roomId,
                      tuple.fenceEpoch,
                      tuple.ownerServerId,
                      tuple.ownerGen,
                      tuple.leaseId,
                      claimDeadlineMs,
                      protectDurationMs,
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
                      roomId: tuple.roomId,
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
                if (nowMs > claimDeadlineMs) {
                  return yield* new SplitRoomLeaseError({
                    roomId: tuple.roomId,
                    reason: "PROMOTE_TIMEOUT",
                    detail: `activate_deadline_exceeded (${nowMs} > ${claimDeadlineMs})`,
                  });
                }
                const updated = yield* sql<{ readonly room_id: string }>`
                  UPDATE takten_room_fences
                  SET status = 'active',
                      claim_expires_at_ms = NULL,
                      lease_protect_until_ms = ${nowMs + protectDurationMs},
                      updated_at_ms = ${nowMs}
                  WHERE room_id = ${tuple.roomId}
                    AND status = 'claiming'
                    AND fence_epoch = ${tuple.fenceEpoch}
                    AND owner_server_id = ${tuple.ownerServerId}
                    AND owner_gen = ${tuple.ownerGen}
                    AND lease_id = ${tuple.leaseId}
                    AND ${nowMs} <= ${claimDeadlineMs}
                  RETURNING room_id
                `;
                if (updated.length === 0) {
                  return yield* new SplitRoomLeaseError({
                    roomId: tuple.roomId,
                    reason: "FENCED",
                    detail: "SQL fence row was superseded before activation",
                  });
                }
              }),
            ),
      );
      yield* mapPgFenceError(tuple.roomId, "activate", activateExit);
    });

  const renewProtect: SplitFenceStore["renewProtect"] = ({ tuple, protectDurationMs, budgetMs }) =>
    meta.dialect === "pg"
      ? runPgBudgetedConn({
          sql,
          meta,
          budgetMs,
          deadlineEpochMs: undefined,
          reasonPrefix: "pg_renew_room_protect",
          work: (conn) =>
            Effect.gen(function* () {
              const rows = yield* conn.execute(
                `SELECT * FROM takten_renew_room_protect($1, $2, $3, $4, $5, $6, $7)`,
                [
                  tuple.roomId,
                  tuple.fenceEpoch,
                  tuple.ownerServerId,
                  tuple.ownerGen,
                  tuple.leaseId,
                  protectDurationMs,
                  budgetMs,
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
                  roomId: tuple.roomId,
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
              SET lease_protect_until_ms = MAX(lease_protect_until_ms, ${nowMs + protectDurationMs}),
                  updated_at_ms = ${nowMs}
              WHERE room_id = ${tuple.roomId}
                AND status = 'active'
                AND fence_epoch = ${tuple.fenceEpoch}
                AND owner_server_id = ${tuple.ownerServerId}
                AND owner_gen = ${tuple.ownerGen}
                AND lease_id = ${tuple.leaseId}
              RETURNING room_id
            `;
            if (updated.length === 0) {
              return yield* new SplitRoomLeaseError({
                roomId: tuple.roomId,
                reason: "FENCED",
                detail: "PG fence row no longer active during renewal",
              });
            }
          }),
        );

  const compensateAbort: SplitFenceStore["compensateAbort"] = ({ tuple, budgetMs }) =>
    meta.dialect === "pg"
      ? runPgBudgetedConn({
          sql,
          meta,
          budgetMs,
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
              [tuple.roomId, tuple.fenceEpoch, tuple.ownerServerId, tuple.ownerGen],
              undefined,
            ),
        }).pipe(Effect.ignore)
      : Effect.ignore(
          sql.withTransaction(
            Effect.gen(function* () {
              const nowMs = yield* selectDbNowMs(sql, meta);
              yield* sql`
                UPDATE takten_room_fences
                SET status = 'aborted',
                    claim_expires_at_ms = NULL,
                    lease_protect_until_ms = ${nowMs},
                    updated_at_ms = ${nowMs}
                WHERE room_id = ${tuple.roomId}
                  AND status IN ('claiming', 'active')
                  AND fence_epoch = ${tuple.fenceEpoch}
                  AND owner_server_id = ${tuple.ownerServerId}
                  AND owner_gen = ${tuple.ownerGen}
              `;
            }),
          ),
        );

  const verifyActiveFenceInTx: SplitFenceStore["verifyActiveFenceInTx"] = ({
    tuple,
    opName,
    onFenced,
  }) =>
    Effect.gen(function* () {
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
        WHERE room_id = ${tuple.roomId}${lockClause}
      `;
      const fence = fenceRows[0];
      if (!fence || fence.status !== "active") {
        onFenced(`SQL fence inactive during ${opName} (${fence?.status ?? "missing"})`);
        return yield* new SplitRoomLeaseError({
          roomId: tuple.roomId,
          reason: "FENCED",
          detail: `Fence row is not active during ${opName}`,
        });
      }
      const dbEpoch = decodePgPositiveBigInt(fence.fence_epoch, "fence_epoch");
      const dbOwnerGen = decodePgPositiveBigInt(fence.owner_gen, "owner_gen");
      if (
        dbEpoch !== tuple.fenceEpoch ||
        fence.owner_server_id !== tuple.ownerServerId ||
        dbOwnerGen !== tuple.ownerGen ||
        fence.lease_id !== tuple.leaseId ||
        fence.match_id !== tuple.matchId
      ) {
        onFenced(`SQL fence tuple mismatch during ${opName}`);
        return yield* new SplitRoomLeaseError({
          roomId: tuple.roomId,
          reason: "FENCED",
          detail: `Stale ${opName} writer fenced`,
        });
      }
    });

  const persistSnapshotInTx: SplitFenceStore["persistSnapshotInTx"] = ({
    tuple,
    snapshotId,
    step,
    s3Key,
    sizeBytes,
    sha256,
    onFenced,
  }) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* verifyActiveFenceInTx({ tuple, opName: "snapshot commit", onFenced });
        const nowMs = yield* selectDbNowMs(sql, meta);

        yield* sql`
          UPDATE room_snapshots
          SET superseded_at_ms = COALESCE(superseded_at_ms, ${nowMs})
          WHERE room_id = ${tuple.roomId}
            AND state = 'active'
            AND superseded_at_ms IS NULL
        `;

        yield* sql`
          INSERT INTO room_snapshots (
            snapshot_id, room_id, match_id, fence_epoch, step, s3_key,
            size_bytes, sha256, state, created_at_ms
          ) VALUES (
            ${snapshotId}, ${tuple.roomId}, ${tuple.matchId}, ${tuple.fenceEpoch}, ${step},
            ${s3Key}, ${sizeBytes}, ${sha256}, 'active', ${nowMs}
          )
        `;

        const activeRows = yield* sql<{ readonly fence_epoch: unknown }>`
          SELECT fence_epoch FROM room_active_snapshots
          WHERE room_id = ${tuple.roomId}${lockClause}
        `;
        if (activeRows[0] === undefined) {
          yield* sql`
            INSERT INTO room_active_snapshots (room_id, match_id, snapshot_id, fence_epoch, updated_at_ms)
            VALUES (${tuple.roomId}, ${tuple.matchId}, ${snapshotId}, ${tuple.fenceEpoch}, ${nowMs})
          `;
        } else {
          yield* sql`
            UPDATE room_active_snapshots
            SET match_id = ${tuple.matchId},
                snapshot_id = ${snapshotId},
                fence_epoch = ${tuple.fenceEpoch},
                updated_at_ms = ${nowMs}
            WHERE room_id = ${tuple.roomId}
              AND fence_epoch <= ${tuple.fenceEpoch}
          `;
        }
      }),
    );

  return {
    precheck,
    claim,
    activate,
    renewProtect,
    compensateAbort,
    verifyActiveFenceInTx,
    persistSnapshotInTx,
  };
}
