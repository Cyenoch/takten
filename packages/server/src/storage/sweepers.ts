import { logger } from "@takten/log";
import { type Duration, Effect, Exit, Schedule, type Scope, Stream } from "effect";
import { SqlClient, SqlError } from "effect/sql";

import { TaktenDbMeta, condemnActiveTransactionConnection, selectDbNowMs } from "../db/meta";
import { isLockTimeoutOrDeadlock } from "../db/classifyError";
import { decodePgPositiveBigInt } from "../db/int8";
import { assertPositivePgBigInt } from "../u64Codec";
import { S3StorageDriver, StorageError } from "./s3Contract";

/**
 * Wraps a sweeper SQL transaction with PostgreSQL local lock & statement timeouts (`1000ms` / `5000ms`),
 * distinguishing pre-COMMIT errors from `UNKNOWN_COMMIT` (where connection/timeout ambiguity during COMMIT
 * condemns the connection and fails closed without assuming rollback).
 */
export const withSweeperPgLockBudget = <A, E, R>(
  body: Effect.Effect<A, E, R>,
  options?: { readonly clientTimeoutMs?: number },
): Effect.Effect<A, E | StorageError | SqlError.SqlError, R | SqlClient.SqlClient | TaktenDbMeta> =>
  Effect.gen(function* () {
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const meta = yield* TaktenDbMeta;
    const clientTimeoutMs = options?.clientTimeoutMs ?? 1_500;
    let bodyCompletedReachedCommit = false;

    const txExit = yield* Effect.exit(
      sql.withTransaction(
        Effect.gen(function* () {
          if (meta.dialect === "pg") {
            yield* sql.unsafe("SET LOCAL lock_timeout = '1000ms'");
            yield* sql.unsafe("SET LOCAL statement_timeout = '5000ms'");
          }
          const timedOpt = yield* Effect.timeoutOption(body, `${clientTimeoutMs} millis`).pipe(
            Effect.onInterrupt(() => condemnActiveTransactionConnection(sql).pipe(Effect.asVoid)),
          );
          if (timedOpt._tag === "None") {
            // Condemn active transaction connection INSIDE sql.withTransaction scope before rollback/release!
            yield* condemnActiveTransactionConnection(sql);
            return yield* new SqlError.SqlError({
              reason: new SqlError.LockTimeoutError({
                cause: { errno: "57014" },
                message: `Sweeper transaction exceeded ${clientTimeoutMs}ms client budget`,
                operation: "sweeperTx",
              }),
            });
          }
          bodyCompletedReachedCommit = true;
          return timedOpt.value;
        }),
      ),
    );

    if (Exit.isSuccess(txExit)) {
      return txExit.value;
    }

    const errOpt = Exit.findErrorOption(txExit);
    if (bodyCompletedReachedCommit) {
      // Body finished and failure occurred during COMMIT (connection already condemned inside BunSqlClient COMMIT error handler) -> fail-closed!
      return yield* new StorageError({
        operation: "sweeperTx",
        reason: "UNKNOWN_COMMIT",
        detail:
          errOpt._tag === "Some" && errOpt.value instanceof Error
            ? errOpt.value.message
            : "Ambiguous COMMIT failure in sweeper transaction",
      });
    }

    return yield* Exit.failCause(txExit.cause);
  });

export interface MultipartSweepStats {
  readonly dbAbortedIntents: number;
  readonly s3OrphanAbortedUploads: number;
}

/**
 * Runs one bounded pass of `MultipartSweepWorker`:
 * - Path 2B (DB-driven): Keyset-paginated scan (`intent_id > resumeAfterIntentId`) so contended rows never starve later intents;
 * - Path 2A (S3-driven): Paginated `ListMultipartUploads` aborting dangling S3 multipart uploads older than `unindexedMultipartGraceMs`.
 */
export const runMultipartSweepOnce = (options?: {
  readonly batchSize?: number;
  readonly unindexedMultipartGraceMs?: number;
  readonly singlePage?: boolean;
}): Effect.Effect<
  MultipartSweepStats,
  StorageError | SqlError.SqlError,
  SqlClient.SqlClient | TaktenDbMeta | S3StorageDriver
> =>
  Effect.gen(function* () {
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const meta = yield* TaktenDbMeta;
    const driver = yield* S3StorageDriver;
    const batchSize = options?.batchSize ?? 50;
    const unindexedGraceMs = options?.unindexedMultipartGraceMs ?? 30 * 60 * 1_000;

    let dbAbortedIntents = 0;
    let resumeAfterIntentId = "";

    // Path 2B: DB keyset pagination with `resumeAfterIntentId` cursor
    while (true) {
      const nowMs = yield* selectDbNowMs(sql, meta);
      const candidates = yield* sql<{
        readonly intent_id: string;
        readonly attempt_id: string;
        readonly s3_key: string;
        readonly s3_upload_id: string | null;
        readonly lease_epoch: unknown;
      }>`
        SELECT intent_id, attempt_id, s3_key, s3_upload_id, lease_epoch
        FROM takten_multipart_intents
        WHERE state IN ('initiating', 'uploading', 'completing', 'aborting')
          AND deadline_at_ms <= ${nowMs}
          AND intent_id > ${resumeAfterIntentId}
        ORDER BY intent_id ASC
        LIMIT ${batchSize}
      `;

      if (candidates.length === 0) {
        break;
      }

      for (const cand of candidates) {
        // Always advance keyset cursor BEFORE processing so skipped/locked rows never stall pagination!
        resumeAfterIntentId = cand.intent_id;
        const prevEpoch = decodePgPositiveBigInt(cand.lease_epoch, "lease_epoch");
        const nextEpoch = assertPositivePgBigInt(prevEpoch + 1n, "lease_epoch");

        const claimedExit = yield* Effect.exit(
          withSweeperPgLockBudget(
            Effect.gen(function* () {
              const txNowMs = yield* selectDbNowMs(sql, meta);
              const updated = yield* sql<{ readonly intent_id: string }>`
                UPDATE takten_multipart_intents
                SET state = 'aborting',
                    lease_epoch = ${nextEpoch},
                    updated_at_ms = ${txNowMs}
                WHERE intent_id = ${cand.intent_id}
                  AND state IN ('initiating', 'uploading', 'completing', 'aborting')
                  AND deadline_at_ms <= ${txNowMs}
                  AND lease_epoch = ${prevEpoch}
                RETURNING intent_id
              `;
              return updated.length > 0;
            }),
          ),
        );

        if (!Exit.isSuccess(claimedExit)) {
          const errOpt = Exit.findErrorOption(claimedExit);
          if (errOpt._tag === "Some" && isLockTimeoutOrDeadlock(errOpt.value)) {
            continue;
          }
          return yield* Exit.failCause(claimedExit.cause);
        }
        if (!claimedExit.value) {
          continue;
        }

        if (cand.s3_upload_id !== null) {
          yield* driver.abortMultipartUpload({
            key: cand.s3_key,
            uploadId: cand.s3_upload_id,
          });
        } else {
          // Crash occurred during 'initiating' before s3_upload_id was recorded: scan matching S3 prefix
          const listed = yield* driver.listMultipartUploads({ prefix: cand.s3_key });
          for (const u of listed.uploads) {
            if (u.key === cand.s3_key) {
              yield* driver.abortMultipartUpload({ key: u.key, uploadId: u.uploadId });
            }
          }
        }

        yield* withSweeperPgLockBudget(
          Effect.gen(function* () {
            const txNowMs = yield* selectDbNowMs(sql, meta);
            // Global lock order: takten_uploads -> takten_multipart_intents
            yield* sql.batch([
              sql`
              UPDATE takten_uploads
              SET state = 'aborted',
                  lease_epoch = lease_epoch + 1,
                  verify_deadline_ms = NULL,
                  updated_at_ms = ${txNowMs}
              WHERE attempt_id = ${cand.attempt_id}
                AND state IN ('issued', 'verifying')
            `,
              sql`
              UPDATE takten_multipart_intents
              SET state = 'aborted',
                  lease_epoch = ${nextEpoch + 1n},
                  updated_at_ms = ${txNowMs}
              WHERE intent_id = ${cand.intent_id}
                AND state = 'aborting'
                AND lease_epoch = ${nextEpoch}
            `,
            ]);
          }),
        );
        dbAbortedIntents += 1;
      }

      if (options?.singlePage || candidates.length < batchSize) {
        break;
      }
    }

    // Path 2A: S3 ListMultipartUploads scan for unindexed/orphaned multipart sessions
    let s3OrphanAbortedUploads = 0;
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;

    while (true) {
      const page = yield* driver.listMultipartUploads({
        prefix: "objects/",
        ...(keyMarker !== undefined && { keyMarker }),
        ...(uploadIdMarker !== undefined && { uploadIdMarker }),
        maxUploads: batchSize,
      });

      const nowMs = yield* selectDbNowMs(sql, meta);
      for (const u of page.uploads) {
        if (nowMs - u.initiatedAtMs < unindexedGraceMs) {
          continue;
        }
        const activeIntent = yield* sql<{ readonly intent_id: string }>`
          SELECT intent_id
          FROM takten_multipart_intents
          WHERE s3_upload_id = ${u.uploadId}
            AND state IN ('initiating', 'uploading', 'completing')
            AND deadline_at_ms > ${nowMs}
        `;
        if (activeIntent.length === 0) {
          yield* driver.abortMultipartUpload({ key: u.key, uploadId: u.uploadId });
          s3OrphanAbortedUploads += 1;
        }
      }

      if (options?.singlePage || !page.isTruncated || page.nextKeyMarker === undefined) {
        break;
      }
      keyMarker = page.nextKeyMarker;
      uploadIdMarker = page.nextUploadIdMarker;
    }

    return {
      dbAbortedIntents,
      s3OrphanAbortedUploads,
    };
  });

export interface ObjectOrphanSweepStats {
  readonly phaseADeletedUploads: number;
  readonly phaseBDeletedUnindexedKeys: number;
  readonly nextStartAfter?: string;
}

/**
 * Runs one bounded pass of `ObjectOrphanSweeper`:
 * - Phase A: Reclaims expired `'issued'` / expired `'verifying'` / `'orphan_deleting'` rows in `takten_uploads`,
 *   strictly checking `takten_objects` (`takten_objects -> takten_uploads` lock order) so an `'active'` object's
 *   `current_s3_key` is NEVER deleted and `'deleted'` tombstones in `takten_objects` are preserved forever;
 * - Phase B: Scans S3 `objects/` prefix for unindexed orphan keys older than `unindexedObjectGraceMs`.
 */
export const runObjectOrphanSweepOnce = (options?: {
  readonly batchSize?: number;
  readonly unindexedObjectGraceMs?: number;
  readonly singlePage?: boolean;
  readonly startAfter?: string;
}): Effect.Effect<
  ObjectOrphanSweepStats,
  StorageError | SqlError.SqlError,
  SqlClient.SqlClient | TaktenDbMeta | S3StorageDriver
> =>
  Effect.gen(function* () {
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const meta = yield* TaktenDbMeta;
    const driver = yield* S3StorageDriver;
    const batchSize = options?.batchSize ?? 50;
    const unindexedGraceMs = options?.unindexedObjectGraceMs ?? 60 * 60 * 1_000;

    let phaseADeletedUploads = 0;
    let resumeAfterAttemptId = "";

    // Phase A: DB-tracked orphan/expired upload attempts
    while (true) {
      const nowMs = yield* selectDbNowMs(sql, meta);
      const candidates = yield* sql<{
        readonly attempt_id: string;
        readonly logical_object_id: string;
        readonly s3_key: string;
        readonly state: string;
        readonly lease_epoch: unknown;
      }>`
        SELECT attempt_id, logical_object_id, s3_key, state, lease_epoch
        FROM takten_uploads
        WHERE (
          state = 'orphan_deleting' OR
          (state = 'issued' AND expires_at_ms <= ${nowMs}) OR
          (state = 'verifying' AND verify_deadline_ms IS NOT NULL AND verify_deadline_ms <= ${nowMs})
        )
        AND attempt_id > ${resumeAfterAttemptId}
        ORDER BY attempt_id ASC
        LIMIT ${batchSize}
      `;

      if (candidates.length === 0) {
        break;
      }

      for (const cand of candidates) {
        resumeAfterAttemptId = cand.attempt_id;
        const prevEpoch = decodePgPositiveBigInt(cand.lease_epoch, "lease_epoch");
        const claimEpoch = assertPositivePgBigInt(prevEpoch + 1n, "lease_epoch");

        const claimedExit = yield* Effect.exit(
          withSweeperPgLockBudget(
            Effect.gen(function* () {
              const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");
              // Strict global lock order: takten_objects -> takten_uploads
              const objRows = yield* sql<{
                readonly state: string;
                readonly current_s3_key: string;
              }>`
                SELECT state, current_s3_key
                FROM takten_objects
                WHERE logical_object_id = ${cand.logical_object_id}${lockClause}
              `;
              const obj = objRows[0];
              if (obj && obj.state === "active" && obj.current_s3_key === cand.s3_key) {
                // Never delete the S3 key currently backing an active logical object!
                return false;
              }

              const txNowMs = yield* selectDbNowMs(sql, meta);
              const updated = yield* sql<{ readonly attempt_id: string }>`
                UPDATE takten_uploads
                SET state = 'orphan_deleting',
                    lease_epoch = ${claimEpoch},
                    verify_deadline_ms = NULL,
                    updated_at_ms = ${txNowMs}
                WHERE attempt_id = ${cand.attempt_id}
                  AND lease_epoch = ${prevEpoch}
                  AND (
                    state = 'orphan_deleting' OR
                    (state = 'issued' AND expires_at_ms <= ${txNowMs}) OR
                    (state = 'verifying' AND verify_deadline_ms IS NOT NULL AND verify_deadline_ms <= ${txNowMs})
                  )
                RETURNING attempt_id
              `;
              return updated.length > 0;
            }),
          ),
        );

        if (!Exit.isSuccess(claimedExit)) {
          const errOpt = Exit.findErrorOption(claimedExit);
          if (errOpt._tag === "Some" && isLockTimeoutOrDeadlock(errOpt.value)) {
            continue;
          }
          return yield* Exit.failCause(claimedExit.cause);
        }
        if (!claimedExit.value) {
          continue;
        }

        yield* driver.deleteObject(cand.s3_key);

        const deletedMarkExit = yield* Effect.exit(
          withSweeperPgLockBudget(
            Effect.gen(function* () {
              const txNowMs = yield* selectDbNowMs(sql, meta);
              yield* sql`
                UPDATE takten_uploads
                SET state = 'deleted',
                    lease_epoch = ${claimEpoch + 1n},
                    verify_deadline_ms = NULL,
                    updated_at_ms = ${txNowMs}
                WHERE attempt_id = ${cand.attempt_id}
                  AND state = 'orphan_deleting'
                  AND lease_epoch = ${claimEpoch}
              `;
            }),
          ),
        );
        if (!Exit.isSuccess(deletedMarkExit)) {
          const errOpt = Exit.findErrorOption(deletedMarkExit);
          if (errOpt._tag === "Some" && isLockTimeoutOrDeadlock(errOpt.value)) {
            continue;
          }
          return yield* Exit.failCause(deletedMarkExit.cause);
        }
        phaseADeletedUploads += 1;
      }

      if (options?.singlePage || candidates.length < batchSize) {
        break;
      }
    }

    // Phase B: S3 prefix scan for completely unindexed orphan keys
    let phaseBDeletedUnindexedKeys = 0;
    let startAfter = options?.startAfter;

    while (true) {
      const page = yield* driver.listObjectsV2({
        prefix: "objects/",
        ...(startAfter !== undefined && { startAfter }),
        maxKeys: batchSize,
      });

      const nowMs = yield* selectDbNowMs(sql, meta);
      const keys = page.contents
        .filter((object) => nowMs - object.lastModifiedMs >= unindexedGraceMs)
        .map((object) => sql`(${object.key})`);
      // Check both ownership tables in a single snapshot. D1 allows 100 bindings per query.
      for (let offset = 0; offset < keys.length; offset += 100) {
        const orphans = yield* sql<{ readonly object_key: string }>`
          WITH listed(object_key) AS (VALUES ${sql.csv(keys.slice(offset, offset + 100))})
          SELECT object_key FROM listed
          WHERE NOT EXISTS (
            SELECT 1 FROM takten_objects WHERE current_s3_key = object_key AND state <> 'deleted'
          ) AND NOT EXISTS (
            SELECT 1 FROM takten_uploads
            WHERE s3_key = object_key AND state IN ('issued', 'verifying', 'committed')
          )
        `;
        for (const orphan of orphans) {
          yield* driver.deleteObject(orphan.object_key);
          phaseBDeletedUnindexedKeys += 1;
        }
      }

      startAfter = page.isTruncated ? page.nextStartAfter : undefined;
      if (options?.singlePage || startAfter === undefined) break;
    }

    return {
      phaseADeletedUploads,
      phaseBDeletedUnindexedKeys,
      ...(startAfter !== undefined && { nextStartAfter: startAfter }),
    };
  });

const log = logger("server");

/** Run both cleanup passes even if a storage backend fails one of them. */
const runStorageSweepOnce = (options?: { readonly batchSize?: number }) =>
  Effect.validate(
    [
      Effect.asVoid(runMultipartSweepOnce(options)),
      Effect.asVoid(runObjectOrphanSweepOnce(options)),
    ],
    (sweep) => sweep,
    { discard: true },
  );

export const startStorageSweepersScoped = (options?: {
  readonly interval?: Duration.Input;
  readonly batchSize?: number;
}): Effect.Effect<
  void,
  never,
  SqlClient.SqlClient | TaktenDbMeta | S3StorageDriver | Scope.Scope
> =>
  Stream.fromSchedule(Schedule.fixed(options?.interval ?? "60 seconds")).pipe(
    Stream.runForEach(() =>
      runStorageSweepOnce(options).pipe(
        Effect.catch((errors) =>
          Effect.sync(() => {
            log.warn("storage sweep failed", { reasons: errors.map((error) => error.message) });
          }),
        ),
      ),
    ),
    Effect.forkScoped,
    Effect.asVoid,
  );
