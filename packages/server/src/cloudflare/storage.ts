import { Clock, Effect, Layer, type Scope, Semaphore, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, type SqlConnection, type SqlError, Statement } from "effect/sql";

import {
  CacheError,
  KeyValueStore,
  type KeyValueStoreService,
  assertNonEmptyCacheString,
  assertPositiveTtlMs,
  assertSafeInteger,
} from "../cache/contracts";
import { toSqlError } from "../db/classifyError";
import { TaktenDbMeta, type TaktenDbMetaService } from "../db/meta";
import {
  type S3ListedMultipartUpload,
  type S3ListedObject,
  S3StorageDriver,
  type S3StorageDriverService,
  StorageError,
} from "../storage/s3Contract";
import type {
  CfD1Database,
  CfD1PreparedStatement,
  CfD1Result,
  CfKVNamespace,
  CfR2Bucket,
} from "./types";

// ============================================================================
// Cloudflare D1 -> Effect SqlClient + TaktenDbMeta (SQLite dialect)
// ============================================================================

export interface D1SqlClientOptions {
  readonly transformQueryNames?: (str: string) => string;
  readonly transformResultNames?: (str: string) => string;
  /** Test seam for deterministic `db_now_ms()` evaluation on D1/SQLite. */
  readonly testDbNowMs?: () => number;
}

export interface D1SqlBundle {
  readonly sql: SqlClient.SqlClient;
  readonly meta: TaktenDbMetaService;
}

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Normalizes JS values into Cloudflare D1 bind-safe primitives.
 * D1 rejects raw JS `bigint` bindings (`D1_TYPE_ERROR`); values within IEEE-754 safe integer
 * bounds bind as `number` (SQLite `INTEGER`), while larger 64-bit integers bind as canonical
 * decimal strings compatible with `@takten/server/db` int8 decoders.
 */
function normalizeD1Param(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "bigint") {
    if (value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT) {
      return Number(value);
    }
    return value.toString(10);
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  return value;
}

function bindD1Statement(
  db: CfD1Database,
  sqlText: string,
  params: ReadonlyArray<unknown>,
): CfD1PreparedStatement {
  const stmt = db.prepare(sqlText);
  if (params.length === 0) return stmt;
  const normalized = params.map(normalizeD1Param);
  return stmt.bind(...normalized);
}

function assertD1Success<T>(result: CfD1Result<T>, operation: string): ReadonlyArray<T> {
  if (result.success === false) {
    throw new Error(result.error ?? `D1 ${operation} returned success=false`);
  }
  return result.results ?? [];
}

/**
 * Creates a scoped Effect `SqlClient` + `TaktenDbMeta` (`dialect: "sqlite"`) backed by a
 * Cloudflare D1 binding (`env.DB`).
 *
 * Because D1 rejects raw `BEGIN` / `COMMIT` / `ROLLBACK` SQL statements over `prepare().all()`,
 * this adapter serializes `withTransaction` blocks per client via a semaphore while forwarding
 * `sql.batch([...])` to D1's native atomic `db.batch([...])` API. Single-statement CAS queries
 * (`casIncrementVersion`, `casRevisionToken`) execute atomically on D1's single-writer SQLite engine.
 */
export const createD1SqlClient = (
  db: CfD1Database,
  options: D1SqlClientOptions = {},
): Effect.Effect<D1SqlBundle, SqlError.SqlError, Scope.Scope | Reactivity.Reactivity> =>
  Effect.gen(function* () {
    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined;

    const executeQuery = (
      sqlText: string,
      params: ReadonlyArray<unknown>,
      rowTransform: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined,
      operation: string,
    ): Effect.Effect<ReadonlyArray<any>, SqlError.SqlError> =>
      Effect.tryPromise({
        try: async () => {
          const stmt = bindD1Statement(db, sqlText, params);
          const result = await stmt.all();
          const rows = Array.from(assertD1Success(result, operation)) as Array<any>;
          return rowTransform ? rowTransform(rows) : rows;
        },
        catch: (err) => toSqlError("sqlite", err, operation),
      });

    const executeValuesQuery = (
      sqlText: string,
      params: ReadonlyArray<unknown>,
      operation: string,
    ): Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError.SqlError> =>
      Effect.tryPromise({
        try: async () => {
          const stmt = bindD1Statement(db, sqlText, params);
          return await stmt.raw();
        },
        catch: (err) => toSqlError("sqlite", err, operation),
      });

    const connection: SqlConnection.Connection = {
      execute: (sqlText, params, rowTransform) =>
        executeQuery(sqlText, params, rowTransform, "execute"),
      executeUnprepared: (sqlText, params, rowTransform) =>
        executeQuery(sqlText, params, rowTransform, "executeUnprepared"),
      executeRaw: (sqlText, params) =>
        Effect.tryPromise({
          try: async () => {
            const stmt = bindD1Statement(db, sqlText, params);
            const result = await stmt.all();
            assertD1Success(result, "executeRaw");
            return result;
          },
          catch: (err) => toSqlError("sqlite", err, "executeRaw"),
        }),
      executeValues: (sqlText, params) => executeValuesQuery(sqlText, params, "executeValues"),
      executeValuesUnprepared: (sqlText, params) =>
        executeValuesQuery(sqlText, params, "executeValuesUnprepared"),
      executeStream: (sqlText, params, rowTransform) =>
        Stream.fromIterableEffect(executeQuery(sqlText, params, rowTransform, "executeStream")),
      executeBatch: (statements) =>
        Effect.tryPromise({
          try: async () => {
            if (statements.length === 0) return [];
            const prepared = statements.map(([s, p]) => bindD1Statement(db, s, p));
            const results = await db.batch(prepared);
            return results.map((res, idx) =>
              Array.from(assertD1Success(res, `executeBatch[${idx}]`)),
            );
          },
          catch: (err) => toSqlError("sqlite", err, "executeBatch"),
        }),
    };

    const txSemaphore = Semaphore.makeUnsafe(1);
    const lease: SqlConnection.Acquirer = Effect.uninterruptibleMask((restore) =>
      Effect.andThen(restore(txSemaphore.takeScoped(1)), Effect.succeed(connection)),
    );

    const sql = yield* SqlClient.make({
      acquirer: lease,
      transactionAcquirer: lease,
      borrower: (f) => txSemaphore.withPermit(f(connection)),
      compiler: Statement.makeCompilerSqlite(options.transformQueryNames),
      driver: "cloudflare-d1",
      spanAttributes: [
        ["db.system.name", "sqlite"],
        ["db.cloudflare.d1", true],
      ],
      // D1 forbids interactive BEGIN / COMMIT / ROLLBACK / SAVEPOINT SQL statements over prepare().all().
      begin: () => Effect.void,
      commit: () => Effect.void,
      isTransaction: () => false,
      transformRows,
    });

    // D1 forbids SAVEPOINT / RELEASE SAVEPOINT / ROLLBACK TO SAVEPOINT: reuse the outer
    // transaction context directly when sql.withTransaction is nested.
    const baseWithTransaction = sql.withTransaction;
    const withTransaction: SqlClient.SqlClient["withTransaction"] = (self) =>
      Effect.flatMap(Effect.serviceOption(sql.transactionService), (activeTx) =>
        activeTx._tag === "Some"
          ? Effect.andThen(SqlClient.activeTransactionConnection(activeTx.value), self)
          : baseWithTransaction(self),
      );
    Object.assign(sql, { withTransaction });

    const meta: TaktenDbMetaService = {
      dialect: "sqlite",
      supportsInteractiveTransactions: false,
      ...(options.testDbNowMs !== undefined && { testDbNowMs: options.testDbNowMs }),
    };

    return { sql, meta };
  });

/**
 * Scoped Effect `Layer` providing `SqlClient.SqlClient` and `TaktenDbMeta` (`dialect: "sqlite"`)
 * backed by a Cloudflare D1 binding.
 */
export const d1SqlClientLayer = (
  db: CfD1Database,
  options: D1SqlClientOptions = {},
): Layer.Layer<SqlClient.SqlClient | TaktenDbMeta, SqlError.SqlError> =>
  Layer.unwrap(
    Effect.map(createD1SqlClient(db, options), ({ sql, meta }) =>
      Layer.mergeAll(Layer.succeed(SqlClient.SqlClient, sql), Layer.succeed(TaktenDbMeta, meta)),
    ),
  ).pipe(Layer.provide(Reactivity.layer));

// ============================================================================
// Cloudflare R2 -> S3StorageDriver
// ============================================================================

export interface R2StorageDriverOptions {
  /**
   * Optional custom presigned PUT URL generator (e.g. Worker-signed upload route or S3 presigner).
   * When omitted, `presignPutUrl` fails explicitly because Cloudflare R2 bindings do not mint S3 presigned URLs natively.
   */
  readonly presignPutUrl?: (input: {
    readonly key: string;
    readonly contentType: string;
    readonly expiresInSeconds: number;
  }) => Effect.Effect<string, StorageError>;
  /**
   * Optional custom presigned GET URL generator.
   * When omitted, `presignGetUrl` fails explicitly because Cloudflare R2 bindings do not mint S3 presigned URLs natively.
   */
  readonly presignGetUrl?: (input: {
    readonly key: string;
    readonly expiresInSeconds: number;
  }) => Effect.Effect<string, StorageError>;
  readonly nowMs?: () => number;
}

function toR2StorageError(operation: string, err: unknown): StorageError {
  if (err instanceof StorageError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const isNotFound = /404|not\s*found|nosuchkey|nosuchupload/i.test(msg);
  return new StorageError({
    operation,
    reason: isNotFound ? "NOT_FOUND" : "UPSTREAM_ERROR",
    detail: msg,
  });
}

/**
 * Creates a `@takten/server/storage` `S3StorageDriverService` backed by a Cloudflare R2 binding (`env.BUCKET`).
 */
export function createR2StorageDriver(
  bucket: CfR2Bucket,
  options: R2StorageDriverOptions = {},
): S3StorageDriverService {
  const nowMs = options.nowMs ?? Date.now;
  // R2Bucket bindings do not expose ListMultipartUploads; track uploads initiated by this driver instance.
  const activeMultipart = new Map<string, S3ListedMultipartUpload>();

  return {
    presignPutUrl: (input) => {
      if (options.presignPutUrl) {
        return options.presignPutUrl(input);
      }
      return Effect.fail(
        new StorageError({
          operation: "presignPutUrl",
          reason: "UPSTREAM_ERROR",
          detail:
            "Cloudflare R2 binding does not support native S3 presigned PUT URLs; provide presignPutUrl option or upload through Worker streaming",
        }),
      );
    },

    presignGetUrl: (input) => {
      if (options.presignGetUrl) {
        return options.presignGetUrl(input);
      }
      return Effect.fail(
        new StorageError({
          operation: "presignGetUrl",
          reason: "UPSTREAM_ERROR",
          detail:
            "Cloudflare R2 binding does not support native S3 presigned GET URLs; provide presignGetUrl option or serve through Worker",
        }),
      );
    },

    putBytes: ({ key, bytes, contentType }) =>
      Effect.tryPromise({
        try: async () => {
          const putRes = await bucket.put(key, bytes, {
            httpMetadata: { contentType },
          });
          if (putRes === null) {
            throw new StorageError({
              operation: "putBytes",
              reason: "UPSTREAM_ERROR",
              detail: `R2 put("${key}") returned null`,
            });
          }
          return {
            etag: putRes.httpEtag ?? putRes.etag,
            byteLength: putRes.size,
          };
        },
        catch: (err) => toR2StorageError("putBytes", err),
      }),

    headObject: (key) =>
      Effect.tryPromise({
        try: async () => {
          const obj = await bucket.head(key);
          if (obj === null) {
            throw new StorageError({
              operation: "headObject",
              reason: "NOT_FOUND",
              detail: `R2 key "${key}" not found`,
            });
          }
          return {
            etag: obj.httpEtag ?? obj.etag,
            byteLength: obj.size,
            ...(obj.httpMetadata?.contentType !== undefined && {
              contentType: obj.httpMetadata.contentType,
            }),
            lastModifiedMs: obj.uploaded.getTime(),
          };
        },
        catch: (err) => toR2StorageError("headObject", err),
      }),

    deleteObject: (key) =>
      Effect.tryPromise({
        try: async () => {
          await bucket.delete(key);
        },
        catch: (err) => toR2StorageError("deleteObject", err),
      }).pipe(
        Effect.catchIf(
          (e) => e.reason === "NOT_FOUND",
          () => Effect.void,
        ),
      ),

    createMultipartUpload: ({ key, contentType }) =>
      Effect.tryPromise({
        try: async () => {
          const mpu = await bucket.createMultipartUpload(key, {
            httpMetadata: { contentType },
          });
          activeMultipart.set(mpu.uploadId, {
            key,
            uploadId: mpu.uploadId,
            initiatedAtMs: nowMs(),
          });
          return { uploadId: mpu.uploadId };
        },
        catch: (err) => toR2StorageError("createMultipartUpload", err),
      }),

    uploadPart: ({ key, uploadId, partNumber, body }) =>
      Effect.tryPromise({
        try: async () => {
          const mpu = bucket.resumeMultipartUpload(key, uploadId);
          const part = await mpu.uploadPart(partNumber, body);
          return {
            partNumber: part.partNumber,
            etag: part.etag,
          };
        },
        catch: (err) => toR2StorageError("uploadPart", err),
      }),

    completeMultipartUpload: ({ key, uploadId, parts }) =>
      Effect.tryPromise({
        try: async () => {
          const mpu = bucket.resumeMultipartUpload(key, uploadId);
          const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
          const obj = await mpu.complete(sorted);
          activeMultipart.delete(uploadId);
          return { etag: obj.httpEtag ?? obj.etag };
        },
        catch: (err) => toR2StorageError("completeMultipartUpload", err),
      }),

    abortMultipartUpload: ({ key, uploadId }) =>
      Effect.tryPromise({
        try: async () => {
          const mpu = bucket.resumeMultipartUpload(key, uploadId);
          await mpu.abort();
          activeMultipart.delete(uploadId);
        },
        catch: (err) => toR2StorageError("abortMultipartUpload", err),
      }).pipe(
        Effect.catchIf(
          (e) => e.reason === "NOT_FOUND",
          () =>
            Effect.sync(() => {
              activeMultipart.delete(uploadId);
            }),
        ),
      ),

    listMultipartUploads: (input = {}) =>
      Effect.sync(() => {
        const maxUploads = input.maxUploads ?? 100;
        const all = Array.from(activeMultipart.values())
          .filter((u) => (input.prefix ? u.key.startsWith(input.prefix) : true))
          .sort((a, b) =>
            a.key === b.key ? (a.uploadId < b.uploadId ? -1 : 1) : a.key < b.key ? -1 : 1,
          );
        let startIdx = 0;
        if (input.keyMarker !== undefined) {
          startIdx = all.findIndex(
            (u) =>
              u.key > input.keyMarker! ||
              (u.key === input.keyMarker! &&
                (input.uploadIdMarker === undefined || u.uploadId > input.uploadIdMarker)),
          );
          if (startIdx === -1) startIdx = all.length;
        }
        const page = all.slice(startIdx, startIdx + maxUploads);
        const isTruncated = startIdx + maxUploads < all.length;
        const last = page.at(-1);
        return {
          uploads: page,
          isTruncated,
          ...(isTruncated && last !== undefined
            ? { nextKeyMarker: last.key, nextUploadIdMarker: last.uploadId }
            : {}),
        };
      }),

    listObjectsV2: (input = {}) =>
      Effect.tryPromise({
        try: async () => {
          const listed = await bucket.list({
            ...(input.prefix !== undefined && { prefix: input.prefix }),
            ...(input.startAfter !== undefined && { startAfter: input.startAfter }),
            ...(input.maxKeys !== undefined && { limit: input.maxKeys }),
          });
          const contents: Array<S3ListedObject> = listed.objects.map((o) => ({
            key: o.key,
            byteLength: o.size,
            lastModifiedMs: o.uploaded.getTime(),
            etag: o.httpEtag ?? o.etag,
          }));
          const last = contents.at(-1);
          return {
            contents,
            isTruncated: listed.truncated === true,
            ...(listed.truncated && last !== undefined ? { nextStartAfter: last.key } : {}),
          };
        },
        catch: (err) => toR2StorageError("listObjectsV2", err),
      }),
  };
}

/**
 * Scoped Effect `Layer` providing `S3StorageDriver` backed by a Cloudflare R2 binding.
 */
export const r2StorageDriverLayer = (
  bucket: CfR2Bucket,
  options: R2StorageDriverOptions = {},
): Layer.Layer<S3StorageDriver> =>
  Layer.succeed(S3StorageDriver, createR2StorageDriver(bucket, options));

// ============================================================================
// Cloudflare KV -> KeyValueStore
// ============================================================================

export interface KvCacheOptions {
  /** Optional key prefix applied to all KV keys (default none). */
  readonly keyPrefix?: string;
  /** Optional clock override in milliseconds (defaults to Effect `Clock.currentTimeMillis`). */
  readonly nowMs?: () => number;
}

interface KvEntryMetadata {
  readonly expiresAtMs?: number;
}

const MIN_CF_KV_EXPIRATION_TTL_SECONDS = 60;

function readExpiresAtMs(metadata: unknown): number | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const val = (metadata as KvEntryMetadata).expiresAtMs;
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function toKvCacheError(operation: string, cause: unknown): CacheError {
  if (cause instanceof CacheError) return cause;
  return new CacheError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

/**
 * Creates a `@takten/server/cache` `KeyValueStoreService` backed by a Cloudflare KV namespace (`env.KV`).
 *
 * Note: Cloudflare KV is eventually consistent; use it for non-CAS caching and session/config reads,
 * and use `d1SqlClientLayer` (or Durable Object storage) for atomic compare-and-swap account saves.
 */
export function createKvKeyValueStore(
  kv: CfKVNamespace,
  options: KvCacheOptions = {},
): KeyValueStoreService {
  const prefix = options.keyPrefix ?? "";
  const qualify = (key: string) => `${prefix}${key}`;
  const readNowMs: Effect.Effect<number> = options.nowMs
    ? Effect.sync(options.nowMs)
    : Clock.currentTimeMillis;

  const getRawWithMeta = (
    fullKey: string,
    operation: string,
  ): Effect.Effect<{ readonly value: string | null; readonly metadata: unknown }, CacheError> =>
    Effect.tryPromise({
      try: () => kv.getWithMetadata(fullKey, "text"),
      catch: (cause) => toKvCacheError(operation, cause),
    });

  return {
    get: Effect.fn("CfKvStore.get")(function* (key: string) {
      yield* assertNonEmptyCacheString(key, "kv.get", "key");
      const nowMs = yield* readNowMs;
      const fullKey = qualify(key);
      const { value, metadata } = yield* getRawWithMeta(fullKey, "kv.get");
      if (value === null) return null;
      const expiresAtMs = readExpiresAtMs(metadata);
      if (expiresAtMs !== undefined && nowMs >= expiresAtMs) {
        return null;
      }
      return value;
    }),

    set: Effect.fn("CfKvStore.set")(function* (key: string, value: string, ttlMs?: number) {
      yield* assertNonEmptyCacheString(key, "kv.set", "key");
      const fullKey = qualify(key);
      if (ttlMs !== undefined) {
        const validTtlMs = yield* assertPositiveTtlMs(ttlMs, "kv.set");
        const nowMs = yield* readNowMs;
        const expiresAtMs = nowMs + validTtlMs;
        // Cloudflare KV requires expirationTtl >= 60s; enforce exact sub-60s TTL via metadata too.
        const expirationTtl = Math.max(
          MIN_CF_KV_EXPIRATION_TTL_SECONDS,
          Math.ceil(validTtlMs / 1_000),
        );
        yield* Effect.tryPromise({
          try: () =>
            kv.put(fullKey, value, {
              expirationTtl,
              metadata: { expiresAtMs } satisfies KvEntryMetadata,
            }),
          catch: (cause) => toKvCacheError("kv.set", cause),
        });
        return;
      }
      yield* Effect.tryPromise({
        try: () => kv.put(fullKey, value, { metadata: {} satisfies KvEntryMetadata }),
        catch: (cause) => toKvCacheError("kv.set", cause),
      });
    }),

    del: Effect.fn("CfKvStore.del")(function* (key: string) {
      yield* assertNonEmptyCacheString(key, "kv.del", "key");
      const nowMs = yield* readNowMs;
      const fullKey = qualify(key);
      const { value, metadata } = yield* getRawWithMeta(fullKey, "kv.del");
      const expiresAtMs = readExpiresAtMs(metadata);
      const existed = value !== null && (expiresAtMs === undefined || nowMs < expiresAtMs);
      if (value !== null) {
        yield* Effect.tryPromise({
          try: () => kv.delete(fullKey),
          catch: (cause) => toKvCacheError("kv.del", cause),
        });
      }
      return existed;
    }),

    incr: Effect.fn("CfKvStore.incr")(function* (key: string, delta = 1) {
      yield* assertNonEmptyCacheString(key, "kv.incr", "key");
      yield* assertSafeInteger(delta, "kv.incr", "delta");
      const nowMs = yield* readNowMs;
      const fullKey = qualify(key);
      const { value, metadata } = yield* getRawWithMeta(fullKey, "kv.incr");
      const expiresAtMs = readExpiresAtMs(metadata);
      const live = value !== null && (expiresAtMs === undefined || nowMs < expiresAtMs);

      let current = 0;
      if (live) {
        if (!/^-?\d+$/.test(value.trim())) {
          return yield* new CacheError({
            operation: "kv.incr",
            detail: `Key "${key}" contains non-integer value "${value}"`,
          });
        }
        current = Number(value.trim());
        if (!Number.isSafeInteger(current)) {
          return yield* new CacheError({
            operation: "kv.incr",
            detail: `Key "${key}" integer value exceeds safe integer range`,
          });
        }
      }

      const next = current + delta;
      if (!Number.isSafeInteger(next)) {
        return yield* new CacheError({
          operation: "kv.incr",
          detail: `Increment result for key "${key}" exceeds safe integer range`,
        });
      }

      const putOptions =
        live && expiresAtMs !== undefined
          ? {
              expirationTtl: Math.max(
                MIN_CF_KV_EXPIRATION_TTL_SECONDS,
                Math.ceil((expiresAtMs - nowMs) / 1_000),
              ),
              metadata: { expiresAtMs } satisfies KvEntryMetadata,
            }
          : { metadata: {} satisfies KvEntryMetadata };

      yield* Effect.tryPromise({
        try: () => kv.put(fullKey, String(next), putOptions),
        catch: (cause) => toKvCacheError("kv.incr", cause),
      });
      return next;
    }),

    ttl: Effect.fn("CfKvStore.ttl")(function* (key: string) {
      yield* assertNonEmptyCacheString(key, "kv.ttl", "key");
      const nowMs = yield* readNowMs;
      const fullKey = qualify(key);
      const { value, metadata } = yield* getRawWithMeta(fullKey, "kv.ttl");
      if (value === null) return null;
      const expiresAtMs = readExpiresAtMs(metadata);
      if (expiresAtMs === undefined) return -1;
      const remaining = expiresAtMs - nowMs;
      return remaining <= 0 ? null : remaining;
    }),
  };
}

/**
 * Scoped Effect `Layer` providing `KeyValueStore` backed by a Cloudflare KV namespace.
 */
export const kvCacheLayer = (
  kv: CfKVNamespace,
  options: KvCacheOptions = {},
): Layer.Layer<KeyValueStore> => Layer.succeed(KeyValueStore, createKvKeyValueStore(kv, options));
