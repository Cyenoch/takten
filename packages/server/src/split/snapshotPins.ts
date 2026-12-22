import { Effect } from "effect";
import { SqlClient, type SqlError } from "effect/sql";

import { randomUUID } from "../crypto";
import { TaktenDbMeta, selectDbNowMs } from "../db/meta";
import { DEFAULT_SNAPSHOT_GC_GRACE_MS, SplitRoomLeaseError } from "./types";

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
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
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
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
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
