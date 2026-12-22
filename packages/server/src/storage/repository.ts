import { logger } from "@takten/log";
import { Effect, Exit, Stream } from "effect";
import { SqlClient, SqlError, type Statement } from "effect/sql";

import { bytesToHex, randomBytes } from "../crypto";
import { TaktenDbMeta, dbNowMsFragment, selectDbNowMs } from "../db/meta";
import { decodePgNonNegSafeIntMs, decodePgPositiveBigInt } from "../db/int8";
import type { MigrationDefinition } from "../db/migrator";
import { assertPositivePgBigInt } from "../u64Codec";
import {
  S3StorageDriver,
  type S3MultipartUploadPart,
  StorageError,
  buildImmutableAttemptObjectKey,
} from "./s3Contract";

const log = logger("server");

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
  return `att_${bytesToHex(randomBytes(12))}`;
}

function makeIntentId(): string {
  return `mpi_${bytesToHex(randomBytes(12))}`;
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

  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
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

/** A single row inserted only when publication wins its lease. */
export interface BusinessPointerInsert {
  readonly table: string;
  readonly values: Readonly<Record<string, unknown>>;
}

/**
 * Verifies an uploaded S3 object (`HeadObject`) and atomically promotes BOTH `takten_uploads`
 * (Statement 3A) and `takten_objects` (Statement 3B) PLUS an optional caller business-table
 * pointer update inside a single database transaction under strict `takten_objects -> takten_uploads` lock order.
 */
export const commitUploadWithBusinessPointerInTx = <R = never, E = never>(input: {
  readonly attemptId: string;
  readonly verifyLeaseMs?: number;
  readonly insertBusinessPointer?: BusinessPointerInsert;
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
    const client = yield* SqlClient.SqlClient;
    const sql = client.withoutTransforms();
    const meta = yield* TaktenDbMeta;
    const driver = yield* S3StorageDriver;
    const verifyLeaseMs = input.verifyLeaseMs ?? 15_000;
    if (input.updateBusinessPointer && !meta.supportsInteractiveTransactions) {
      return yield* new StorageError({
        operation: "commitUpload",
        reason: "UNSUPPORTED_TRANSACTION",
        detail:
          "Business callbacks require interactive transactions. Use insertBusinessPointer on D1.",
      });
    }

    // Phase 1: Claim `verifying` lease in DB
    const claimTime = dbNowMsFragment(sql, meta);
    const [row] = yield* sql<{
      readonly logical_object_id: string;
      readonly owner_scope: string;
      readonly s3_key: string;
      readonly lease_epoch: unknown;
      readonly expected_bytes: unknown;
      readonly max_bytes: unknown;
      readonly content_type: string;
    }>`
      UPDATE takten_uploads
      SET state = 'verifying', lease_epoch = lease_epoch + 1,
          verify_deadline_ms = ${claimTime} + ${verifyLeaseMs}, updated_at_ms = ${claimTime}
      WHERE attempt_id = ${input.attemptId} AND (
        (state = 'issued' AND expires_at_ms > ${claimTime}) OR
        (state = 'verifying' AND verify_deadline_ms <= ${claimTime})
      )
      RETURNING logical_object_id, owner_scope, s3_key, lease_epoch, expected_bytes, max_bytes, content_type
    `;
    if (!row) {
      const [attempt] =
        yield* sql`SELECT state FROM takten_uploads WHERE attempt_id = ${input.attemptId}`;
      return yield* new StorageError({
        operation: "commitUpload",
        reason: attempt ? "LEASE_CONFLICT" : "NOT_FOUND",
        detail: attempt
          ? `Upload attempt "${input.attemptId}" cannot claim verification from state="${attempt.state}"`
          : `Upload attempt "${input.attemptId}" not found`,
      });
    }
    const claim = {
      logicalObjectId: row.logical_object_id,
      ownerScope: row.owner_scope,
      s3Key: row.s3_key,
      verifyEpoch: decodePgPositiveBigInt(row.lease_epoch, "lease_epoch"),
      maxBytes: decodePgNonNegSafeIntMs(row.max_bytes, "max_bytes"),
      expectedBytes:
        row.expected_bytes === null
          ? undefined
          : decodePgNonNegSafeIntMs(row.expected_bytes, "expected_bytes"),
      contentType: row.content_type,
    };

    // Phase 2: HeadObject verification on S3 outside DB lock
    const head = yield* driver.headObject(claim.s3Key);
    const oversized = head.byteLength > claim.maxBytes;
    if (
      oversized ||
      (claim.expectedBytes !== undefined && head.byteLength !== claim.expectedBytes)
    ) {
      yield* sql`
        UPDATE takten_uploads
        SET state = 'orphan_deleting', lease_epoch = lease_epoch + 1,
            verify_deadline_ms = NULL, updated_at_ms = ${dbNowMsFragment(sql, meta)}
        WHERE attempt_id = ${input.attemptId}
          AND state = 'verifying' AND lease_epoch = ${claim.verifyEpoch}
      `;
      return yield* new StorageError({
        operation: "commitUpload",
        reason: oversized ? "SIZE_EXCEEDED" : "SIZE_MISMATCH",
        detail: oversized
          ? `Uploaded object size ${head.byteLength} exceeds maxBytes ${claim.maxBytes}`
          : `Uploaded object size ${head.byteLength} !== expectedBytes ${claim.expectedBytes}`,
      });
    }

    // Lock objects before uploads on PostgreSQL. SQLite and D1 serialize the
    // entire write batch. Every dependent statement checks the winning epoch.
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const objectId = claim.logicalObjectId;
        const attempt = input.attemptId;
        const epoch = assertPositivePgBigInt(claim.verifyEpoch + 1n, "lease_epoch");
        const existing =
          meta.dialect === "pg"
            ? yield* sql`SELECT logical_object_id FROM takten_objects WHERE logical_object_id = ${objectId} FOR UPDATE`
            : undefined;
        const now = dbNowMsFragment(sql, meta);
        const pointer = input.insertBusinessPointer;
        const eligible = sql`
          attempt_id = ${attempt} AND state = 'verifying'
          AND lease_epoch = ${claim.verifyEpoch} AND verify_deadline_ms > ${now}
          AND NOT EXISTS (
            SELECT 1 FROM takten_objects WHERE logical_object_id = ${objectId}
              AND (state IN ('deleted', 'deleting') OR owner_scope <> ${claim.ownerScope})
          )
        `;
        // D1 serializes the batch. Check expiry once, at the first write, and
        // advance only if that statement actually inserted the business row.
        const beforePublish = [];
        if (pointer && !meta.supportsInteractiveTransactions) {
          const columns = Object.keys(pointer.values).map((name) => sql`${sql(name)}`);
          const values = Object.values(pointer.values).map((value) => sql`${value}`);
          beforePublish.push(sql`
            INSERT OR ABORT INTO ${sql(pointer.table)} (${sql.csv(columns)})
            SELECT ${sql.csv(values)} FROM takten_uploads WHERE ${eligible}
          `);
        }
        const canPublish = beforePublish.length
          ? sql`attempt_id = ${attempt} AND changes() = 1`
          : eligible;
        const publish = sql`
          UPDATE takten_uploads
          SET state = 'committed', lease_epoch = ${epoch}, verify_deadline_ms = NULL,
              etag = ${head.etag}, actual_bytes = ${head.byteLength}, updated_at_ms = ${now}
          WHERE ${canPublish}
        `;
        const published = sql`EXISTS (
          SELECT 1 FROM takten_uploads
          WHERE attempt_id = ${attempt} AND state = 'committed' AND lease_epoch = ${epoch}
        )`;
        const retire = sql`
          UPDATE takten_uploads
          SET state = 'orphan_deleting', lease_epoch = lease_epoch + 1, updated_at_ms = ${now}
          WHERE attempt_id = (
            SELECT current_attempt_id FROM takten_objects WHERE logical_object_id = ${objectId}
          ) AND state = 'committed' AND attempt_id <> ${attempt} AND ${published}
        `;
        // If two PostgreSQL writers both saw an absent row, the loser must
        // roll back on the unique key instead of replacing an unlocked object.
        const replace =
          existing?.length === 0
            ? sql``
            : sql`
          ON CONFLICT (logical_object_id) DO UPDATE SET
            state = 'active', lease_epoch = takten_objects.lease_epoch + 1,
            current_attempt_id = excluded.current_attempt_id, current_s3_key = excluded.current_s3_key,
            etag = excluded.etag, byte_size = excluded.byte_size, content_type = excluded.content_type,
            updated_at_ms = excluded.updated_at_ms
        `;
        const activate = sql<{ readonly lease_epoch: unknown }>`
          INSERT INTO takten_objects (
            logical_object_id, owner_scope, state, lease_epoch, current_attempt_id,
            current_s3_key, etag, byte_size, content_type, created_at_ms, updated_at_ms
          )
          SELECT ${objectId}, ${claim.ownerScope}, 'active', 1, ${attempt},
                 ${claim.s3Key}, ${head.etag}, ${head.byteLength}, ${claim.contentType}, ${now}, ${now}
          WHERE ${published}
          ${replace}
          RETURNING lease_epoch
        `;
        const results = yield* sql.batch([...beforePublish, publish, retire, activate]);
        const object = results.at(-1)![0];
        if (!object) {
          return yield* new StorageError({
            operation: "commitUpload",
            reason: "LEASE_CONFLICT",
            detail: `Could not publish upload "${attempt}" with its verification lease and business pointer`,
          });
        }
        if (pointer && meta.supportsInteractiveTransactions) {
          const insert = meta.dialect === "sqlite" ? sql`INSERT OR ABORT` : sql`INSERT`;
          const inserted = yield* sql`
            ${insert} INTO ${sql(pointer.table)} ${sql.insert(pointer.values)} RETURNING 1
          `;
          if (!inserted.length) {
            return yield* new StorageError({
              operation: "commitUpload",
              reason: "POINTER_CONFLICT",
              detail: `Business table "${pointer.table}" skipped insertion for "${attempt}"`,
            });
          }
        }

        const committed: CommittedObjectMetadata = {
          logicalObjectId: objectId,
          ownerScope: claim.ownerScope,
          attemptId: attempt,
          s3Key: claim.s3Key,
          etag: head.etag,
          byteLength: head.byteLength,
          contentType: claim.contentType,
          objectLeaseEpoch: decodePgPositiveBigInt(object.lease_epoch, "lease_epoch"),
        };

        if (input.updateBusinessPointer !== undefined) {
          yield* input.updateBusinessPointer(client, committed);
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
  readonly insertBusinessPointer?: BusinessPointerInsert;
  readonly stream: Stream.Stream<Uint8Array, E, R>;
}

const DEFAULT_PART_SIZE_BYTES = 5 * 1024 * 1024;

/**
 * Controlled server-side streaming Multipart upload:
 * - Writes `takten_uploads` + `takten_multipart_intents(state='initiating')` BEFORE `CreateMultipartUpload`;
 * - Buffers chunks into `partSizeBytes` parts, strictly enforcing `maxBytes` BEFORE uploading excess data;
 * - Retains an immediately eligible cleanup intent when a multipart abort fails;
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

      const sql = (yield* SqlClient.SqlClient).withoutTransforms();
      const meta = yield* TaktenDbMeta;
      const driver = yield* S3StorageDriver;

      // Record durable intent BEFORE calling S3 CreateMultipartUpload
      const nowMs = yield* selectDbNowMs(sql, meta);
      const deadlineMs = nowMs + multipartLeaseMs;
      yield* sql.batch([
        sql`
          INSERT INTO takten_uploads (
            attempt_id, logical_object_id, owner_scope, s3_key, state, lease_epoch,
            expected_bytes, max_bytes, content_type, expires_at_ms, verify_deadline_ms,
            etag, actual_bytes, created_at_ms, updated_at_ms
          ) VALUES (
            ${attemptId}, ${input.logicalObjectId}, ${input.ownerScope}, ${s3Key}, 'issued', 1,
            NULL, ${input.maxBytes}, ${input.contentType}, ${deadlineMs}, NULL,
            NULL, NULL, ${nowMs}, ${nowMs}
          )
        `,
        sql`
          INSERT INTO takten_multipart_intents (
            intent_id, attempt_id, s3_key, s3_upload_id, state, lease_epoch,
            deadline_at_ms, created_at_ms, updated_at_ms
          ) VALUES (
            ${intentId}, ${attemptId}, ${s3Key}, NULL, 'initiating', 1,
            ${deadlineMs}, ${nowMs}, ${nowMs}
          )
        `,
      ]);

      let uploadId: string | undefined;
      let intentEpoch = 1n;
      let completion: "pending" | "completing" | "completed" = "pending";

      const abortAndCleanup = Effect.gen(function* () {
        let intentState = completion === "completed" ? "completed" : "aborted";
        if (uploadId !== undefined && completion !== "completed") {
          const aborted = yield* Effect.result(
            driver.abortMultipartUpload({ key: s3Key, uploadId }),
          );
          if (aborted._tag === "Failure") {
            intentState = "aborting";
            log.warn("multipart abort deferred to sweeper", {
              intentId,
              reason: aborted.failure.reason,
            });
          }
        }
        const uploadState = completion === "pending" ? "aborted" : "orphan_deleting";
        const now = dbNowMsFragment(sql, meta);
        yield* sql.batch([
          sql`
            UPDATE takten_uploads
            SET state = ${uploadState}, lease_epoch = lease_epoch + 1,
                verify_deadline_ms = NULL, updated_at_ms = ${now}
            WHERE attempt_id = ${attemptId} AND state IN ('issued', 'verifying')
          `,
          sql`
            UPDATE takten_multipart_intents
            SET state = ${intentState}, s3_upload_id = ${uploadId ?? null},
                lease_epoch = lease_epoch + 1, deadline_at_ms = ${now}, updated_at_ms = ${now}
            WHERE intent_id = ${intentId} AND state <> 'completed' AND lease_epoch = ${intentEpoch}
          `,
        ]);
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            log.warn("could not record multipart cleanup", { intentId, reason: error.message });
          }),
        ),
      );

      const uploadExit = yield* Effect.exit(
        restore(
          Effect.gen(function* () {
            const created = yield* driver.createMultipartUpload({
              key: s3Key,
              contentType: input.contentType,
            });
            uploadId = created.uploadId;

            const advanceIntent = (from: "initiating" | "uploading" | "completing") =>
              Effect.gen(function* () {
                const state = {
                  initiating: "uploading",
                  uploading: "completing",
                  completing: "completed",
                }[from];
                const nextEpoch = assertPositivePgBigInt(intentEpoch + 1n, "lease_epoch");
                const updated = yield* sql`
                  UPDATE takten_multipart_intents
                  SET s3_upload_id = ${created.uploadId}, state = ${state},
                      lease_epoch = ${nextEpoch}, updated_at_ms = ${dbNowMsFragment(sql, meta)}
                  WHERE intent_id = ${intentId} AND state = ${from} AND lease_epoch = ${intentEpoch}
                  RETURNING intent_id
                `;
                if (!updated.length) {
                  return yield* new StorageError({
                    operation: "putStream",
                    reason: "LEASE_CONFLICT",
                    detail: `Multipart intent lease lost while moving from ${from} to ${state}`,
                  });
                }
                intentEpoch = nextEpoch;
              });
            yield* advanceIntent("initiating");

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

            yield* advanceIntent("uploading");
            completion = "completing";
            yield* driver.completeMultipartUpload({
              key: s3Key,
              uploadId: created.uploadId,
              parts: uploadedParts,
            });

            completion = "completed";
            yield* advanceIntent("completing");

            return yield* commitUploadWithBusinessPointerInTx({
              attemptId,
              ...(input.insertBusinessPointer && {
                insertBusinessPointer: input.insertBusinessPointer,
              }),
            });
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
  removeBusinessPointer?: { readonly table: string; readonly where: Statement.Fragment },
): Effect.fn.Return<boolean, SqlError.SqlError, SqlClient.SqlClient | TaktenDbMeta> {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const meta = yield* TaktenDbMeta;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const now = dbNowMsFragment(sql, meta);
      const pointer = removeBusinessPointer;
      const beforeClaim = [];
      if (pointer) {
        const lock = meta.dialect === "pg" ? sql`FOR UPDATE` : sql``;
        const remove = sql`
          DELETE FROM ${sql(pointer.table)}
          WHERE (${pointer.where}) AND EXISTS (
            SELECT 1 FROM takten_objects
            WHERE logical_object_id = ${logicalObjectId} AND state = 'active' ${lock}
          )
          RETURNING 1
        `;
        if (meta.supportsInteractiveTransactions) {
          if (!(yield* remove).length) return false;
        } else {
          beforeClaim.push(remove);
        }
      }
      const claim = sql`
        UPDATE takten_objects SET state = 'deleting'
        WHERE logical_object_id = ${logicalObjectId} AND state = 'active'
          ${beforeClaim.length ? sql`AND changes() > 0` : sql``}
      `;
      const deleting = sql`
        SELECT current_attempt_id FROM takten_objects
        WHERE logical_object_id = ${logicalObjectId} AND state = 'deleting'
      `;
      const retire = sql`
        UPDATE takten_uploads
        SET state = 'orphan_deleting', lease_epoch = lease_epoch + 1,
            verify_deadline_ms = NULL, updated_at_ms = ${now}
        WHERE attempt_id = (${deleting}) AND state <> 'deleted'
      `;
      const tombstone = sql`
        UPDATE takten_objects
        SET state = 'deleted', lease_epoch = lease_epoch + 1, updated_at_ms = ${now}
        WHERE logical_object_id = ${logicalObjectId} AND state = 'deleting'
        RETURNING logical_object_id
      `;
      const results = yield* sql.batch([...beforeClaim, claim, retire, tombstone]);
      return results.at(-1)!.length > 0;
    }),
  );
});
