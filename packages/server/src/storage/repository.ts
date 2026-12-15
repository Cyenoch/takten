import { randomBytes } from "node:crypto";
import { Effect, Exit, Stream } from "effect";
import { SqlClient, SqlError } from "effect/sql";

import { TaktenDbMeta, selectDbNowMs } from "../db/bunSqlClient";
import {
  decodePgNonNegSafeIntMs,
  decodePgPositiveBigInt,
  decodePgPositiveSafeIntMs,
} from "../db/int8";
import type { MigrationDefinition } from "../db/migrator";
import { assertPositivePgBigInt } from "../u64Codec";
import {
  S3StorageDriver,
  type S3MultipartUploadPart,
  StorageError,
  buildImmutableAttemptObjectKey,
} from "./s3Driver";

export const storageMigration: MigrationDefinition = {
  version: 1,
  name: "takten_object_storage",
  dialect: "portable",
  sql: `
    CREATE TABLE takten_objects (
      logical_object_id TEXT PRIMARY KEY,
      owner_scope TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending_upload', 'active', 'superseded', 'deleting', 'deleted')),
      lease_epoch BIGINT NOT NULL CHECK (lease_epoch >= 1),
      current_attempt_id TEXT NOT NULL,
      current_s3_key TEXT NOT NULL UNIQUE,
      etag TEXT,
      byte_size BIGINT CHECK (byte_size IS NULL OR byte_size >= 0),
      content_type TEXT NOT NULL,
      created_at_ms BIGINT NOT NULL,
      updated_at_ms BIGINT NOT NULL
    );

    CREATE INDEX idx_takten_objects_owner
      ON takten_objects (owner_scope, state);

    CREATE TABLE takten_uploads (
      attempt_id TEXT PRIMARY KEY,
      logical_object_id TEXT NOT NULL,
      owner_scope TEXT NOT NULL,
      s3_key TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('issued', 'verifying', 'committed', 'aborted', 'orphan_deleting', 'deleted')),
      lease_epoch BIGINT NOT NULL CHECK (lease_epoch >= 1),
      expected_bytes BIGINT CHECK (expected_bytes IS NULL OR expected_bytes >= 0),
      max_bytes BIGINT NOT NULL CHECK (max_bytes > 0),
      content_type TEXT NOT NULL,
      expires_at_ms BIGINT NOT NULL,
      verify_deadline_ms BIGINT,
      etag TEXT,
      actual_bytes BIGINT CHECK (actual_bytes IS NULL OR actual_bytes >= 0),
      created_at_ms BIGINT NOT NULL,
      updated_at_ms BIGINT NOT NULL,
      CHECK (
        (state = 'verifying' AND verify_deadline_ms IS NOT NULL) OR
        (state <> 'verifying' AND verify_deadline_ms IS NULL)
      )
    );

    CREATE INDEX idx_takten_uploads_sweep
      ON takten_uploads (state, expires_at_ms, attempt_id);

    CREATE TABLE takten_multipart_intents (
      intent_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL REFERENCES takten_uploads(attempt_id) ON DELETE RESTRICT,
      s3_key TEXT NOT NULL,
      s3_upload_id TEXT,
      state TEXT NOT NULL CHECK (state IN ('initiating', 'uploading', 'completing', 'completed', 'aborting', 'aborted')),
      lease_epoch BIGINT NOT NULL CHECK (lease_epoch >= 1),
      deadline_at_ms BIGINT NOT NULL,
      created_at_ms BIGINT NOT NULL,
      updated_at_ms BIGINT NOT NULL
    );

    CREATE INDEX idx_takten_multipart_sweep
      ON takten_multipart_intents (state, deadline_at_ms, intent_id);
  `,
};

export interface IssueUploadInput {
  readonly ownerScope: string;
  readonly logicalObjectId: string;
  readonly contentType: string;
  readonly maxBytes: number;
  readonly expectedBytes?: number;
  readonly expiresInMs?: number;
}

export interface IssuedUploadTicket {
  readonly attemptId: string;
  readonly logicalObjectId: string;
  readonly ownerScope: string;
  readonly s3Key: string;
  readonly uploadUrl: string;
  readonly expiresAtMs: number;
  readonly leaseEpoch: bigint;
}

export interface CommittedObjectMetadata {
  readonly logicalObjectId: string;
  readonly ownerScope: string;
  readonly attemptId: string;
  readonly s3Key: string;
  readonly etag: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly objectLeaseEpoch: bigint;
}

function makeAttemptId(): string {
  return `att_${randomBytes(12).toString("hex")}`;
}

function makeIntentId(): string {
  return `mpi_${randomBytes(12).toString("hex")}`;
}

/**
 * Issues a single-attempt presigned upload ticket backed by `takten_uploads(state='issued')`
 * with an immutable storage key `objects/<ownerScope>/<logicalObjectId>/<attemptId>`.
 */
export const issueUpload = Effect.fn("TaktenStorage.issueUpload")(function* (
  input: IssueUploadInput,
): Effect.fn.Return<
  IssuedUploadTicket,
  StorageError | SqlError.SqlError,
  SqlClient.SqlClient | TaktenDbMeta | S3StorageDriver
> {
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) {
    return yield* new StorageError({
      operation: "issueUpload",
      reason: "INVALID_KEY",
      detail: "maxBytes must be a positive safe integer",
    });
  }
  if (
    input.expectedBytes !== undefined &&
    (!Number.isSafeInteger(input.expectedBytes) ||
      input.expectedBytes < 0 ||
      input.expectedBytes > input.maxBytes)
  ) {
    return yield* new StorageError({
      operation: "issueUpload",
      reason: "INVALID_KEY",
      detail: "expectedBytes must be in [0, maxBytes]",
    });
  }

  const attemptId = makeAttemptId();
  const s3Key = yield* Effect.try({
    try: () =>
      buildImmutableAttemptObjectKey({
        ownerScope: input.ownerScope,
        logicalObjectId: input.logicalObjectId,
        attemptId,
      }),
    catch: (err) =>
      err instanceof StorageError
        ? err
        : new StorageError({
            operation: "issueUpload",
            reason: "INVALID_KEY",
            detail: String(err),
          }),
  });

  const sql = yield* SqlClient.SqlClient;
  const meta = yield* TaktenDbMeta;
  const driver = yield* S3StorageDriver;
  const expiresInMs = input.expiresInMs ?? 15 * 60 * 1_000;

  const { expiresAtMs } = yield* sql.withTransaction(
    Effect.gen(function* () {
      const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");
      // Global lock order: takten_objects -> takten_uploads
      const objRows = yield* sql<{ readonly state: string }>`
        SELECT state FROM takten_objects
        WHERE logical_object_id = ${input.logicalObjectId}${lockClause}
      `;
      if (objRows[0]?.state === "deleted") {
        return yield* new StorageError({
          operation: "issueUpload",
          reason: "LEASE_CONFLICT",
          detail: `Logical object "${input.logicalObjectId}" is permanently deleted`,
        });
      }

      const nowMs = yield* selectDbNowMs(sql, meta);
      const expMs = nowMs + expiresInMs;

      yield* sql`
        INSERT INTO takten_uploads (
          attempt_id, logical_object_id, owner_scope, s3_key, state, lease_epoch,
          expected_bytes, max_bytes, content_type, expires_at_ms, verify_deadline_ms,
          etag, actual_bytes, created_at_ms, updated_at_ms
        ) VALUES (
          ${attemptId}, ${input.logicalObjectId}, ${input.ownerScope}, ${s3Key}, 'issued', 1,
          ${input.expectedBytes ?? null}, ${input.maxBytes}, ${input.contentType}, ${expMs}, NULL,
          NULL, NULL, ${nowMs}, ${nowMs}
        )
      `;

      return { expiresAtMs: expMs };
    }),
  );

  const uploadUrl = yield* driver.presignPutUrl({
    key: s3Key,
    contentType: input.contentType,
    expiresInSeconds: Math.max(1, Math.ceil(expiresInMs / 1_000)),
  });

  return {
    attemptId,
    logicalObjectId: input.logicalObjectId,
    ownerScope: input.ownerScope,
    s3Key,
    uploadUrl,
    expiresAtMs,
    leaseEpoch: 1n,
  };
});

/**
 * Verifies an uploaded S3 object (`HeadObject`) and atomically promotes BOTH `takten_uploads`
 * (Statement 3A) and `takten_objects` (Statement 3B) PLUS an optional caller business-table
 * pointer update inside a single database transaction under strict `takten_objects -> takten_uploads` lock order.
 */
export const commitUploadWithBusinessPointerInTx = <R = never, E = never>(input: {
  readonly attemptId: string;
  readonly verifyLeaseMs?: number;
  readonly updateBusinessPointer?: (
    sql: SqlClient.SqlClient,
    committed: CommittedObjectMetadata,
  ) => Effect.Effect<void, E, R>;
}): Effect.Effect<
  CommittedObjectMetadata,
  E | StorageError | SqlError.SqlError,
  R | SqlClient.SqlClient | TaktenDbMeta | S3StorageDriver
> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const meta = yield* TaktenDbMeta;
    const driver = yield* S3StorageDriver;
    const verifyLeaseMs = input.verifyLeaseMs ?? 15_000;

    // Phase 1: Claim `verifying` lease in DB
    const claim = yield* sql.withTransaction(
      Effect.gen(function* () {
        const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");
        const rows = yield* sql<{
          readonly logical_object_id: string;
          readonly owner_scope: string;
          readonly s3_key: string;
          readonly state: string;
          readonly lease_epoch: unknown;
          readonly expected_bytes: unknown;
          readonly max_bytes: unknown;
          readonly content_type: string;
          readonly expires_at_ms: unknown;
          readonly verify_deadline_ms: unknown;
        }>`
          SELECT logical_object_id, owner_scope, s3_key, state, lease_epoch,
                 expected_bytes, max_bytes, content_type, expires_at_ms, verify_deadline_ms
          FROM takten_uploads
          WHERE attempt_id = ${input.attemptId}${lockClause}
        `;
        const row = rows[0];
        if (!row) {
          return yield* new StorageError({
            operation: "commitUpload",
            reason: "NOT_FOUND",
            detail: `Upload attempt "${input.attemptId}" not found`,
          });
        }

        const nowMs = yield* selectDbNowMs(sql, meta);
        const curEpoch = decodePgPositiveBigInt(row.lease_epoch, "lease_epoch");
        const expiresAtMs = decodePgPositiveSafeIntMs(row.expires_at_ms, "expires_at_ms");

        if (row.state === "issued") {
          if (nowMs >= expiresAtMs) {
            return yield* new StorageError({
              operation: "commitUpload",
              reason: "LEASE_CONFLICT",
              detail: `Upload attempt "${input.attemptId}" has expired`,
            });
          }
        } else if (row.state === "verifying") {
          const vDeadline = decodePgPositiveSafeIntMs(row.verify_deadline_ms, "verify_deadline_ms");
          if (nowMs < vDeadline) {
            return yield* new StorageError({
              operation: "commitUpload",
              reason: "LEASE_CONFLICT",
              detail: `Upload attempt "${input.attemptId}" is currently being verified by another worker`,
            });
          }
        } else {
          return yield* new StorageError({
            operation: "commitUpload",
            reason: "LEASE_CONFLICT",
            detail: `Upload attempt "${input.attemptId}" cannot commit from state="${row.state}"`,
          });
        }

        const nextEpoch = assertPositivePgBigInt(curEpoch + 1n, "lease_epoch");
        const verifyDeadlineMs = nowMs + verifyLeaseMs;

        yield* sql`
          UPDATE takten_uploads
          SET state = 'verifying',
              lease_epoch = ${nextEpoch},
              verify_deadline_ms = ${verifyDeadlineMs},
              updated_at_ms = ${nowMs}
          WHERE attempt_id = ${input.attemptId}
            AND lease_epoch = ${curEpoch}
        `;

        return {
          logicalObjectId: row.logical_object_id,
          ownerScope: row.owner_scope,
          s3Key: row.s3_key,
          verifyEpoch: nextEpoch,
          maxBytes: decodePgPositiveSafeIntMs(row.max_bytes, "max_bytes"),
          expectedBytes:
            row.expected_bytes !== null && row.expected_bytes !== undefined
              ? decodePgNonNegSafeIntMs(row.expected_bytes, "expected_bytes")
              : undefined,
          contentType: row.content_type,
        };
      }),
    );

    // Phase 2: HeadObject verification on S3 outside DB lock
    const head = yield* driver.headObject(claim.s3Key);
    if (head.byteLength > claim.maxBytes) {
      // Condemn oversized object for orphan deletion
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* selectDbNowMs(sql, meta);
          yield* sql`
            UPDATE takten_uploads
            SET state = 'orphan_deleting',
                lease_epoch = lease_epoch + 1,
                verify_deadline_ms = NULL,
                updated_at_ms = ${nowMs}
            WHERE attempt_id = ${input.attemptId}
              AND state = 'verifying'
              AND lease_epoch = ${claim.verifyEpoch}
          `;
        }),
      );
      return yield* new StorageError({
        operation: "commitUpload",
        reason: "SIZE_EXCEEDED",
        detail: `Uploaded object size ${head.byteLength} exceeds maxBytes ${claim.maxBytes}`,
      });
    }

    if (claim.expectedBytes !== undefined && head.byteLength !== claim.expectedBytes) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* selectDbNowMs(sql, meta);
          yield* sql`
            UPDATE takten_uploads
            SET state = 'orphan_deleting',
                lease_epoch = lease_epoch + 1,
                verify_deadline_ms = NULL,
                updated_at_ms = ${nowMs}
            WHERE attempt_id = ${input.attemptId}
              AND state = 'verifying'
              AND lease_epoch = ${claim.verifyEpoch}
          `;
        }),
      );
      return yield* new StorageError({
        operation: "commitUpload",
        reason: "SIZE_MISMATCH",
        detail: `Uploaded object size ${head.byteLength} !== expectedBytes ${claim.expectedBytes}`,
      });
    }

    // Phase 3: Atomic promotion in global lock order `takten_objects -> takten_uploads` + post-lock `db_now_ms()`
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");

        const objRows = yield* sql<{
          readonly state: string;
          readonly lease_epoch: unknown;
          readonly current_attempt_id: string;
        }>`
          SELECT state, lease_epoch, current_attempt_id
          FROM takten_objects
          WHERE logical_object_id = ${claim.logicalObjectId}${lockClause}
        `;
        const existingObj = objRows[0];

        const uploadRows = yield* sql<{
          readonly state: string;
          readonly lease_epoch: unknown;
          readonly verify_deadline_ms: unknown;
        }>`
          SELECT state, lease_epoch, verify_deadline_ms
          FROM takten_uploads
          WHERE attempt_id = ${input.attemptId}${lockClause}
        `;
        const lockedUpload = uploadRows[0];
        const dbNowMs = yield* selectDbNowMs(sql, meta);

        if (!lockedUpload || lockedUpload.state !== "verifying") {
          return yield* new StorageError({
            operation: "commitUpload",
            reason: "LEASE_CONFLICT",
            detail: `Upload "${input.attemptId}" is no longer in verifying state`,
          });
        }
        const lockedEpoch = decodePgPositiveBigInt(lockedUpload.lease_epoch, "lease_epoch");
        const lockedDeadline = decodePgPositiveSafeIntMs(
          lockedUpload.verify_deadline_ms,
          "verify_deadline_ms",
        );
        if (lockedEpoch !== claim.verifyEpoch || dbNowMs >= lockedDeadline) {
          return yield* new StorageError({
            operation: "commitUpload",
            reason: "LEASE_CONFLICT",
            detail: `Verify lease expired or stolen before commit (epoch=${lockedEpoch}, dbNowMs=${dbNowMs})`,
          });
        }

        if (existingObj?.state === "deleted" || existingObj?.state === "deleting") {
          return yield* new StorageError({
            operation: "commitUpload",
            reason: "LEASE_CONFLICT",
            detail: `Logical object "${claim.logicalObjectId}" was deleted before upload committed`,
          });
        }

        // Statement 3(A): Transition takten_uploads -> 'committed' (verify_deadline_ms = NULL)
        const nextUploadEpoch = assertPositivePgBigInt(lockedEpoch + 1n, "lease_epoch");
        const updatedUpload = yield* sql<{ readonly attempt_id: string }>`
          UPDATE takten_uploads
          SET state = 'committed',
              lease_epoch = ${nextUploadEpoch},
              verify_deadline_ms = NULL,
              etag = ${head.etag},
              actual_bytes = ${head.byteLength},
              updated_at_ms = ${dbNowMs}
          WHERE attempt_id = ${input.attemptId}
            AND state = 'verifying'
            AND lease_epoch = ${claim.verifyEpoch}
          RETURNING attempt_id
        `;
        if (updatedUpload.length === 0) {
          return yield* new StorageError({
            operation: "commitUpload",
            reason: "LEASE_CONFLICT",
            detail: "Failed CAS on takten_uploads -> committed",
          });
        }

        // Statement 3(B): Upsert / CAS-promote takten_objects -> 'active' and mark superseded attempt for orphan sweep
        let nextObjectEpoch = 1n;
        if (existingObj === undefined) {
          yield* sql`
            INSERT INTO takten_objects (
              logical_object_id, owner_scope, state, lease_epoch, current_attempt_id,
              current_s3_key, etag, byte_size, content_type, created_at_ms, updated_at_ms
            ) VALUES (
              ${claim.logicalObjectId}, ${claim.ownerScope}, 'active', 1, ${input.attemptId},
              ${claim.s3Key}, ${head.etag}, ${head.byteLength}, ${claim.contentType}, ${dbNowMs}, ${dbNowMs}
            )
          `;
        } else {
          const prevObjEpoch = decodePgPositiveBigInt(existingObj.lease_epoch, "lease_epoch");
          nextObjectEpoch = assertPositivePgBigInt(prevObjEpoch + 1n, "lease_epoch");
          if (existingObj.current_attempt_id !== input.attemptId) {
            yield* sql`
              UPDATE takten_uploads
              SET state = 'orphan_deleting',
                  lease_epoch = lease_epoch + 1,
                  verify_deadline_ms = NULL,
                  updated_at_ms = ${dbNowMs}
              WHERE attempt_id = ${existingObj.current_attempt_id}
                AND state = 'committed'
            `;
          }
          yield* sql`
            UPDATE takten_objects
            SET state = 'active',
                lease_epoch = ${nextObjectEpoch},
                current_attempt_id = ${input.attemptId},
                current_s3_key = ${claim.s3Key},
                etag = ${head.etag},
                byte_size = ${head.byteLength},
                content_type = ${claim.contentType},
                updated_at_ms = ${dbNowMs}
            WHERE logical_object_id = ${claim.logicalObjectId}
              AND lease_epoch = ${prevObjEpoch}
          `;
        }

        const committed: CommittedObjectMetadata = {
          logicalObjectId: claim.logicalObjectId,
          ownerScope: claim.ownerScope,
          attemptId: input.attemptId,
          s3Key: claim.s3Key,
          etag: head.etag,
          byteLength: head.byteLength,
          contentType: claim.contentType,
          objectLeaseEpoch: nextObjectEpoch,
        };

        if (input.updateBusinessPointer !== undefined) {
          yield* input.updateBusinessPointer(sql, committed);
        }

        return committed;
      }),
    );
  });

export const commitUpload = (attemptId: string) =>
  commitUploadWithBusinessPointerInTx({ attemptId });

export interface PutStreamInput<E, R> {
  readonly ownerScope: string;
  readonly logicalObjectId: string;
  readonly contentType: string;
  readonly maxBytes: number;
  /** Minimum S3 multipart part size (default `5 MiB`; configurable smaller in tests). */
  readonly partSizeBytes?: number;
  readonly multipartLeaseMs?: number;
  readonly stream: Stream.Stream<Uint8Array, E, R>;
}

const DEFAULT_PART_SIZE_BYTES = 5 * 1024 * 1024;

/**
 * Controlled server-side streaming Multipart upload:
 * - Writes `takten_uploads` + `takten_multipart_intents(state='initiating')` BEFORE `CreateMultipartUpload`;
 * - Buffers chunks into `partSizeBytes` parts, strictly enforcing `maxBytes` BEFORE uploading excess data;
 * - Aborts the multipart upload on S3 AND transitions the DB intent to `'aborted'` on ANY error, size breach, or fiber interruption;
 * - Atomically commits `takten_objects` + `takten_uploads` upon `CompleteMultipartUpload`.
 */
export const putStream = <E, R>(
  input: PutStreamInput<E, R>,
): Effect.Effect<
  CommittedObjectMetadata,
  E | StorageError | SqlError.SqlError,
  R | SqlClient.SqlClient | TaktenDbMeta | S3StorageDriver
> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const partSizeBytes = input.partSizeBytes ?? DEFAULT_PART_SIZE_BYTES;
      const multipartLeaseMs = input.multipartLeaseMs ?? 15 * 60 * 1_000;
      const attemptId = makeAttemptId();
      const intentId = makeIntentId();

      const s3Key = yield* Effect.try({
        try: () =>
          buildImmutableAttemptObjectKey({
            ownerScope: input.ownerScope,
            logicalObjectId: input.logicalObjectId,
            attemptId,
          }),
        catch: (err) =>
          err instanceof StorageError
            ? err
            : new StorageError({
                operation: "putStream",
                reason: "INVALID_KEY",
                detail: String(err),
              }),
      });

      const sql = yield* SqlClient.SqlClient;
      const meta = yield* TaktenDbMeta;
      const driver = yield* S3StorageDriver;

      // Record durable intent BEFORE calling S3 CreateMultipartUpload
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* selectDbNowMs(sql, meta);
          const deadlineMs = nowMs + multipartLeaseMs;
          yield* sql`
            INSERT INTO takten_uploads (
              attempt_id, logical_object_id, owner_scope, s3_key, state, lease_epoch,
              expected_bytes, max_bytes, content_type, expires_at_ms, verify_deadline_ms,
              etag, actual_bytes, created_at_ms, updated_at_ms
            ) VALUES (
              ${attemptId}, ${input.logicalObjectId}, ${input.ownerScope}, ${s3Key}, 'issued', 1,
              NULL, ${input.maxBytes}, ${input.contentType}, ${deadlineMs}, NULL,
              NULL, NULL, ${nowMs}, ${nowMs}
            )
          `;
          yield* sql`
            INSERT INTO takten_multipart_intents (
              intent_id, attempt_id, s3_key, s3_upload_id, state, lease_epoch,
              deadline_at_ms, created_at_ms, updated_at_ms
            ) VALUES (
              ${intentId}, ${attemptId}, ${s3Key}, NULL, 'initiating', 1,
              ${deadlineMs}, ${nowMs}, ${nowMs}
            )
          `;
        }),
      );

      let uploadId: string | undefined;
      let intentEpoch = 1n;
      let completeAttempted = false;

      const abortAndCleanup = Effect.gen(function* () {
        if (uploadId !== undefined) {
          yield* Effect.ignore(driver.abortMultipartUpload({ key: s3Key, uploadId }));
        }
        const postCleanupUploadState = completeAttempted ? "orphan_deleting" : "aborted";
        yield* Effect.ignore(
          sql.withTransaction(
            Effect.gen(function* () {
              const nowMs = yield* selectDbNowMs(sql, meta);
              yield* sql`
                UPDATE takten_multipart_intents
                SET state = 'aborted',
                    lease_epoch = ${intentEpoch + 1n},
                    updated_at_ms = ${nowMs}
                WHERE intent_id = ${intentId}
                  AND state <> 'completed'
                  AND lease_epoch = ${intentEpoch}
              `;
              yield* sql`
                UPDATE takten_uploads
                SET state = ${postCleanupUploadState},
                    lease_epoch = lease_epoch + 1,
                    verify_deadline_ms = NULL,
                    updated_at_ms = ${nowMs}
                WHERE attempt_id = ${attemptId}
                  AND state IN ('issued', 'verifying')
              `;
            }),
          ),
        );
      });

      const uploadExit = yield* Effect.exit(
        restore(
          Effect.gen(function* () {
            const created = yield* driver.createMultipartUpload({
              key: s3Key,
              contentType: input.contentType,
            });
            uploadId = created.uploadId;

            const nextUploadingEpoch = assertPositivePgBigInt(intentEpoch + 1n, "lease_epoch");
            yield* sql.withTransaction(
              Effect.gen(function* () {
                const nowMs = yield* selectDbNowMs(sql, meta);
                const updated = yield* sql<{ readonly intent_id: string }>`
                  UPDATE takten_multipart_intents
                  SET s3_upload_id = ${created.uploadId},
                      state = 'uploading',
                      lease_epoch = ${nextUploadingEpoch},
                      updated_at_ms = ${nowMs}
                  WHERE intent_id = ${intentId}
                    AND state = 'initiating'
                    AND lease_epoch = ${intentEpoch}
                  RETURNING intent_id
                `;
                if (updated.length === 0) {
                  return yield* new StorageError({
                    operation: "putStream",
                    reason: "LEASE_CONFLICT",
                    detail: "Multipart intent lease lost before uploading",
                  });
                }
              }),
            );
            intentEpoch = nextUploadingEpoch;

            let totalBytes = 0;
            let partNumber = 1;
            const uploadedParts: Array<S3MultipartUploadPart> = [];
            let pendingChunks: Array<Uint8Array> = [];
            let pendingLen = 0;

            const flushPart = (force: boolean): Effect.Effect<void, StorageError> =>
              Effect.gen(function* () {
                while (pendingLen >= partSizeBytes || (force && pendingLen > 0)) {
                  const takeLen = force ? pendingLen : partSizeBytes;
                  const partBuf = new Uint8Array(takeLen);
                  let copied = 0;
                  while (copied < takeLen && pendingChunks.length > 0) {
                    const head = pendingChunks[0]!;
                    const need = takeLen - copied;
                    if (head.byteLength <= need) {
                      partBuf.set(head, copied);
                      copied += head.byteLength;
                      pendingChunks.shift();
                    } else {
                      partBuf.set(head.subarray(0, need), copied);
                      pendingChunks[0] = head.subarray(need);
                      copied += need;
                    }
                  }
                  pendingLen -= takeLen;
                  const part = yield* driver.uploadPart({
                    key: s3Key,
                    uploadId: created.uploadId,
                    partNumber: partNumber++,
                    body: partBuf,
                  });
                  uploadedParts.push(part);
                  if (force && pendingLen === 0) break;
                }
              });

            yield* Stream.runForEach(input.stream, (chunk) =>
              Effect.gen(function* () {
                if (chunk.byteLength === 0) return;
                totalBytes += chunk.byteLength;
                if (totalBytes > input.maxBytes) {
                  return yield* new StorageError({
                    operation: "putStream",
                    reason: "SIZE_EXCEEDED",
                    detail: `Stream exceeded maxBytes (${totalBytes} > ${input.maxBytes})`,
                  });
                }
                pendingChunks.push(chunk);
                pendingLen += chunk.byteLength;
                if (pendingLen >= partSizeBytes) {
                  yield* flushPart(false);
                }
              }),
            );

            // Handle 0-byte empty stream cleanly via single empty part
            if (totalBytes === 0) {
              const emptyPart = yield* driver.uploadPart({
                key: s3Key,
                uploadId: created.uploadId,
                partNumber: 1,
                body: new Uint8Array(0),
              });
              uploadedParts.push(emptyPart);
            } else {
              yield* flushPart(true);
            }

            const nextCompletingEpoch = assertPositivePgBigInt(intentEpoch + 1n, "lease_epoch");
            yield* sql.withTransaction(
              Effect.gen(function* () {
                const nowMs = yield* selectDbNowMs(sql, meta);
                const updated = yield* sql<{ readonly intent_id: string }>`
                  UPDATE takten_multipart_intents
                  SET state = 'completing',
                      lease_epoch = ${nextCompletingEpoch},
                      updated_at_ms = ${nowMs}
                  WHERE intent_id = ${intentId}
                    AND state = 'uploading'
                    AND lease_epoch = ${intentEpoch}
                  RETURNING intent_id
                `;
                if (updated.length === 0) {
                  return yield* new StorageError({
                    operation: "putStream",
                    reason: "LEASE_CONFLICT",
                    detail: "Multipart intent lease lost before completing",
                  });
                }
              }),
            );
            intentEpoch = nextCompletingEpoch;

            completeAttempted = true;
            yield* driver.completeMultipartUpload({
              key: s3Key,
              uploadId: created.uploadId,
              parts: uploadedParts,
            });

            const nextCompletedEpoch = assertPositivePgBigInt(intentEpoch + 1n, "lease_epoch");
            yield* sql.withTransaction(
              Effect.gen(function* () {
                const nowMs = yield* selectDbNowMs(sql, meta);
                const updated = yield* sql<{ readonly intent_id: string }>`
                  UPDATE takten_multipart_intents
                  SET state = 'completed',
                      lease_epoch = ${nextCompletedEpoch},
                      updated_at_ms = ${nowMs}
                  WHERE intent_id = ${intentId}
                    AND state = 'completing'
                    AND lease_epoch = ${intentEpoch}
                  RETURNING intent_id
                `;
                if (updated.length === 0) {
                  return yield* new StorageError({
                    operation: "putStream",
                    reason: "LEASE_CONFLICT",
                    detail: "Multipart intent lease lost after CompleteMultipartUpload",
                  });
                }
              }),
            );
            intentEpoch = nextCompletedEpoch;

            return yield* commitUploadWithBusinessPointerInTx({ attemptId });
          }),
        ),
      );

      if (Exit.isFailure(uploadExit)) {
        yield* abortAndCleanup;
        return yield* Exit.failCause(uploadExit.cause);
      }

      return uploadExit.value;
    }),
  );

/**
 * Transitions a logical object to `'deleted'` tombstone (never deleting the `takten_objects` row
 * so stale concurrent uploads cannot resurrect it!) and marks its `takten_uploads` row `'orphan_deleting'`.
 */
export const deleteLogicalObject = Effect.fn("TaktenStorage.deleteLogicalObject")(function* (
  logicalObjectId: string,
): Effect.fn.Return<boolean, SqlError.SqlError, SqlClient.SqlClient | TaktenDbMeta> {
  const sql = yield* SqlClient.SqlClient;
  const meta = yield* TaktenDbMeta;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const lockClause = meta.dialect === "pg" ? sql.unsafe(" FOR UPDATE") : sql.unsafe("");
      const rows = yield* sql<{
        readonly state: string;
        readonly lease_epoch: unknown;
        readonly current_attempt_id: string;
      }>`
        SELECT state, lease_epoch, current_attempt_id
        FROM takten_objects
        WHERE logical_object_id = ${logicalObjectId}${lockClause}
      `;
      const row = rows[0];
      if (!row || row.state === "deleted") {
        return false;
      }
      const nowMs = yield* selectDbNowMs(sql, meta);
      const prevEpoch = decodePgPositiveBigInt(row.lease_epoch, "lease_epoch");
      const nextEpoch = assertPositivePgBigInt(prevEpoch + 1n, "lease_epoch");

      yield* sql`
        UPDATE takten_objects
        SET state = 'deleted',
            lease_epoch = ${nextEpoch},
            updated_at_ms = ${nowMs}
        WHERE logical_object_id = ${logicalObjectId}
          AND lease_epoch = ${prevEpoch}
      `;

      yield* sql`
        UPDATE takten_uploads
        SET state = 'orphan_deleting',
            lease_epoch = lease_epoch + 1,
            verify_deadline_ms = NULL,
            updated_at_ms = ${nowMs}
        WHERE attempt_id = ${row.current_attempt_id}
          AND state <> 'deleted'
      `;

      return true;
    }),
  );
});
