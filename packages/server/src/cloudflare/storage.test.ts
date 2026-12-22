import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Deferred, Effect, Exit, Fiber, Layer, Redacted, Stream } from "effect";
import { SqlClient } from "effect/sql";

import {
  Unauthorized,
  authSessionsMigration,
  createAccessTokenAuthority,
  makeDbSessionAuthority,
} from "../auth";
import { CacheError, KeyValueStore } from "../cache/contracts";
import { sha256Hex } from "../crypto";
import { CasConflictError, casIncrementVersion, casRevisionToken } from "../db/cas";
import { d1Batch, drizzleSqlite } from "../db/drizzle/sqlite";
import {
  IdempotencyInFlightError,
  executeIdempotent,
  hashIdempotencyPayload,
  idempotencyMigration,
} from "../db/idempotency";
import {
  LedgerValidationError,
  createLedgerAccount,
  ledgerMigration,
  postTransfer,
  settleMatch,
} from "../db/ledger";
import { TaktenDbMeta } from "../db/meta";
import { type MigrationDefinition, runMigrations } from "../db/migrator";
import {
  commitUploadWithBusinessPointerInTx,
  deleteLogicalObject,
  putStream,
  storageMigration,
} from "../storage/repository";
import { runMultipartSweepOnce } from "../storage/sweepers";
import { S3StorageDriver, StorageError } from "../storage/s3Contract";
import { d1SqlClientLayer, kvCacheLayer, r2StorageDriverLayer } from "./storage";
import type {
  CfD1Database,
  CfD1PreparedStatement,
  CfD1Result,
  CfKVNamespace,
  CfR2Bucket,
  CfR2MultipartUpload,
  CfR2Object,
  CfR2ObjectBody,
  CfR2UploadedPart,
} from "./types";

/**
 * Faithful Cloudflare D1 mock backed by `bun:sqlite` that enforces real D1 constraints:
 * - Rejects raw `BEGIN` / `COMMIT` / `ROLLBACK` statements executed through `prepare()`
 * - Rejects raw JS `bigint` bind parameters (matching real `D1_TYPE_ERROR`)
 * - Executes `db.batch([...])` atomically inside a SQLite transaction
 */
function createMockD1Database(options?: {
  readonly beforeQueryHook?: (sql: string) => Promise<void>;
}): {
  readonly db: CfD1Database;
  readonly close: () => void;
} {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  const validateQueryAndParams = (sql: string, params: ReadonlyArray<unknown>) => {
    const trimmed = sql.trim().toUpperCase();
    if (
      trimmed.startsWith("BEGIN") ||
      trimmed === "COMMIT" ||
      trimmed.startsWith("ROLLBACK") ||
      trimmed.startsWith("SAVEPOINT") ||
      trimmed.startsWith("RELEASE")
    ) {
      throw new Error(`D1_ERROR: Do not use interactive transaction statement "${trimmed}" in D1`);
    }
    for (const p of params) {
      if (typeof p === "bigint") {
        throw new Error("D1_TYPE_ERROR: Type 'bigint' not supported for value");
      }
    }
  };

  const makeStatement = (
    sql: string,
    bound: ReadonlyArray<unknown> = [],
  ): CfD1PreparedStatement & {
    readonly __sql: string;
    readonly __params: ReadonlyArray<unknown>;
  } => ({
    __sql: sql,
    __params: bound,
    bind(...values: ReadonlyArray<unknown>) {
      return makeStatement(sql, values);
    },
    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const res = await this.all<T>();
      const row = res.results[0];
      if (row === undefined) return null;
      if (colName !== undefined) {
        return ((row as Record<string, unknown>)[colName] ?? null) as T | null;
      }
      return row;
    },
    async run<T = Record<string, unknown>>(): Promise<CfD1Result<T>> {
      return this.all<T>();
    },
    async all<T = Record<string, unknown>>(): Promise<CfD1Result<T>> {
      if (options?.beforeQueryHook) {
        await options.beforeQueryHook(sql);
      }
      validateQueryAndParams(sql, bound);
      const stmt = sqlite.query(sql);
      const upper = sql.trim().toUpperCase();
      const returnsRows =
        upper.startsWith("SELECT") ||
        upper.startsWith("PRAGMA") ||
        upper.startsWith("WITH") ||
        /\bRETURNING\b/i.test(sql);
      if (returnsRows) {
        const rows = stmt.all(...(bound as any[])) as Array<T>;
        return { results: rows, success: true };
      }
      const info = stmt.run(...(bound as any[]));
      return {
        results: [],
        success: true,
        meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
      };
    },
    async raw<T = ReadonlyArray<unknown>>(): Promise<ReadonlyArray<T>> {
      if (options?.beforeQueryHook) {
        await options.beforeQueryHook(sql);
      }
      validateQueryAndParams(sql, bound);
      const stmt = sqlite.query(sql);
      return stmt.values(...(bound as any[])) as unknown as ReadonlyArray<T>;
    },
  });

  const db: CfD1Database = {
    prepare(query: string) {
      return makeStatement(query);
    },
    async batch<T = Record<string, unknown>>(statements: ReadonlyArray<CfD1PreparedStatement>) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const out: Array<CfD1Result<T>> = [];
        for (const s of statements) {
          out.push(await s.all<T>());
        }
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  };

  return { db, close: () => sqlite.close() };
}

function createMockR2Bucket(): CfR2Bucket {
  interface StoredObj {
    readonly bytes: Uint8Array;
    readonly etag: string;
    readonly uploaded: Date;
    readonly contentType?: string;
  }
  const store = new Map<string, StoredObj>();
  const multiparts = new Map<
    string,
    {
      readonly key: string;
      readonly contentType?: string;
      readonly parts: Map<number, { readonly bytes: Uint8Array; readonly etag: string }>;
    }
  >();
  let nextMpuId = 1;

  const toBytes = (
    value: ArrayBuffer | ArrayBufferView | string | ReadableStream<Uint8Array> | null,
  ): Uint8Array => {
    if (value === null) return new Uint8Array(0);
    if (typeof value === "string") return new TextEncoder().encode(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value).slice();
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    }
    throw new Error("ReadableStream not expected in mock R2 put");
  };

  const toR2Object = (key: string, obj: StoredObj): CfR2Object => ({
    key,
    size: obj.bytes.byteLength,
    etag: obj.etag,
    httpEtag: `"${obj.etag}"`,
    uploaded: obj.uploaded,
    ...(obj.contentType !== undefined && { httpMetadata: { contentType: obj.contentType } }),
  });

  return {
    async head(key) {
      const obj = store.get(key);
      return obj ? toR2Object(key, obj) : null;
    },
    async get(key): Promise<CfR2ObjectBody | null> {
      const obj = store.get(key);
      if (!obj) return null;
      return {
        ...toR2Object(key, obj),
        async arrayBuffer() {
          return obj.bytes.slice().buffer;
        },
        async text() {
          return new TextDecoder().decode(obj.bytes);
        },
      };
    },
    async put(key, value, options) {
      const bytes = toBytes(value);
      const etag = sha256Hex(bytes).slice(0, 32);
      const stored: StoredObj = {
        bytes,
        etag,
        uploaded: new Date(),
        ...(options?.httpMetadata?.contentType !== undefined && {
          contentType: options.httpMetadata.contentType,
        }),
      };
      store.set(key, stored);
      return toR2Object(key, stored);
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        store.delete(k);
      }
    },
    async list(options) {
      const limit = options?.limit ?? 1000;
      const keys = Array.from(store.keys())
        .filter((k) => (options?.prefix ? k.startsWith(options.prefix) : true))
        .sort();
      const startIdx =
        options?.startAfter !== undefined ? keys.findIndex((k) => k > options.startAfter!) : 0;
      const sliced = startIdx === -1 ? [] : keys.slice(startIdx, startIdx + limit);
      const truncated = startIdx !== -1 && startIdx + limit < keys.length;
      return {
        objects: sliced.map((k) => toR2Object(k, store.get(k)!)),
        truncated,
      };
    },
    async createMultipartUpload(key, options): Promise<CfR2MultipartUpload> {
      const uploadId = `r2_mpu_${nextMpuId++}`;
      multiparts.set(uploadId, {
        key,
        ...(options?.httpMetadata?.contentType !== undefined && {
          contentType: options.httpMetadata.contentType,
        }),
        parts: new Map(),
      });
      return this.resumeMultipartUpload(key, uploadId);
    },
    resumeMultipartUpload(key, uploadId): CfR2MultipartUpload {
      return {
        key,
        uploadId,
        async uploadPart(partNumber, value): Promise<CfR2UploadedPart> {
          const mpu = multiparts.get(uploadId);
          if (!mpu || mpu.key !== key) {
            throw new Error(`NoSuchUpload: ${uploadId}`);
          }
          const bytes = toBytes(value);
          const etag = `part-${partNumber}-${sha256Hex(bytes).slice(0, 12)}`;
          mpu.parts.set(partNumber, { bytes, etag });
          return { partNumber, etag };
        },
        async abort() {
          multiparts.delete(uploadId);
        },
        async complete(uploadedParts) {
          const mpu = multiparts.get(uploadId);
          if (!mpu || mpu.key !== key) {
            throw new Error(`NoSuchUpload: ${uploadId}`);
          }
          const sorted = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
          let total = 0;
          const chunks: Array<Uint8Array> = [];
          for (const p of sorted) {
            const stored = mpu.parts.get(p.partNumber);
            if (!stored || stored.etag !== p.etag) {
              throw new Error(`InvalidPart #${p.partNumber}`);
            }
            chunks.push(stored.bytes);
            total += stored.bytes.byteLength;
          }
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const c of chunks) {
            merged.set(c, offset);
            offset += c.byteLength;
          }
          const etag = `${sha256Hex(merged).slice(0, 32)}-${sorted.length}`;
          const finalObj: StoredObj = {
            bytes: merged,
            etag,
            uploaded: new Date(),
            ...(mpu.contentType !== undefined && { contentType: mpu.contentType }),
          };
          store.set(key, finalObj);
          multiparts.delete(uploadId);
          return toR2Object(key, finalObj);
        },
      };
    },
  };
}

function createMockKVNamespace(): CfKVNamespace {
  const map = new Map<string, { readonly value: string; readonly metadata: unknown }>();
  return {
    async get(key) {
      return map.get(key)?.value ?? null;
    },
    async getWithMetadata<M = unknown>(key: string) {
      const entry = map.get(key);
      return {
        value: entry?.value ?? null,
        metadata: (entry?.metadata ?? null) as M | null,
      };
    },
    async put(key, value, options) {
      if (options?.expirationTtl !== undefined && options.expirationTtl < 60) {
        throw new Error("KV PUT expirationTtl must be at least 60 seconds");
      }
      map.set(key, { value, metadata: options?.metadata ?? null });
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

const accountSavesMigration: MigrationDefinition = {
  version: 1,
  name: "account_saves",
  dialect: "portable",
  sql: `
    CREATE TABLE account_saves (
      slot_id TEXT PRIMARY KEY,
      player_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
      revision TEXT NOT NULL
    );
  `,
};

describe("@takten/server/cloudflare D1, R2, and KV storage adapters", () => {
  test("D1 accepts an identical migration committed between discovery and the batch", async () => {
    const { db, close } = createMockD1Database();
    const migrations = [idempotencyMigration];
    let applied: readonly number[] | undefined;
    const competing = d1SqlClientLayer({
      ...db,
      async batch<T>(statements: ReadonlyArray<CfD1PreparedStatement>) {
        const first = await Effect.runPromise(
          runMigrations(migrations).pipe(Effect.provide(d1SqlClientLayer(db))),
        );
        applied = first.appliedVersions;
        return db.batch<T>(statements);
      },
    });
    try {
      const result = await Effect.runPromise(
        runMigrations(migrations).pipe(Effect.provide(competing)),
      );
      expect(applied).toEqual([1]);
      expect(result).toEqual({ appliedVersions: [], totalVersions: 1 });
    } finally {
      close();
    }
  });

  test("D1 executes Drizzle batches atomically and rejects interactive transactions before the callback", async () => {
    const { db: binding, close } = createMockD1Database();
    const players = sqliteTable("players", {
      name: text().primaryKey(),
      active: integer({ mode: "boolean" }).notNull(),
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* SqlClient.SqlClient;
          yield* client`CREATE TABLE players(name TEXT PRIMARY KEY, active INTEGER)`;
          const db = yield* drizzleSqlite();
          const failure = yield* Effect.flip(
            db.transaction((): Effect.Effect<void> => {
              throw new Error("unexpected transaction callback");
            }),
          );
          expect(failure.message).toContain("D1");
          const insert = db.insert(players).values({ name: sql.placeholder("name"), active: true });
          const failed = yield* Effect.flip(d1Batch([insert, insert], { name: "Ada's" }));
          expect(failed._tag).toBe("SqlError");
          expect(yield* db.select().from(players)).toEqual([]);
          const rows = yield* d1Batch([insert, db.select().from(players)], { name: "Ada's" });
          expect(rows[1]).toEqual([{ name: "Ada's", active: 1 }]);
          expect(yield* db.select().from(players)).toEqual([{ name: "Ada's", active: true }]);
        }).pipe(Effect.provide(d1SqlClientLayer(binding))),
      );
    } finally {
      close();
    }
  });

  test("D1 compare-and-swap account saves allow exactly one winner under concurrent writes with same expected revision", async () => {
    const nowMs = 1_700_000_000_000;
    const { db, close } = createMockD1Database();
    try {
      const layer = d1SqlClientLayer(db, { testDbNowMs: () => nowMs });

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* runMigrations([accountSavesMigration]);
          const sql = yield* SqlClient.SqlClient;

          // Seed initial account save slot at version=1n, revision="rev-1"
          yield* sql`
            INSERT INTO account_saves (slot_id, player_id, payload_json, version, revision)
            VALUES ('plr_1:slot_0', 'plr_1', '{"gold":100}', 1, 'rev-1')
          `;

          // Synchronize two concurrent writers so both race at the exact same moment on expectedVersion=1n
          const gate = yield* Deferred.make<void>();
          let arrived = 0;
          const waitBoth = Effect.gen(function* () {
            arrived += 1;
            if (arrived === 2) {
              yield* Deferred.succeed(gate, undefined);
            }
            yield* Deferred.await(gate);
          });

          const writerA = Effect.gen(function* () {
            yield* waitBoth;
            return yield* casIncrementVersion({
              table: "account_saves",
              idColumn: "slot_id",
              id: "plr_1:slot_0",
              expectedVersion: 1n,
              updates: { payload_json: '{"gold":250,"writer":"A"}', revision: "rev-2A" },
            });
          });

          const writerB = Effect.gen(function* () {
            yield* waitBoth;
            return yield* casIncrementVersion({
              table: "account_saves",
              idColumn: "slot_id",
              id: "plr_1:slot_0",
              expectedVersion: 1n,
              updates: { payload_json: '{"gold":999,"writer":"B"}', revision: "rev-2B" },
            });
          });

          const [exitA, exitB] = yield* Effect.all([Effect.exit(writerA), Effect.exit(writerB)], {
            concurrency: "unbounded",
          });

          const successes = [exitA, exitB].filter(Exit.isSuccess);
          const failures = [exitA, exitB].filter(Exit.isFailure);
          expect(successes).toHaveLength(1);
          expect(failures).toHaveLength(1);

          // Winner incremented version to 2n
          expect(successes[0]!.value.nextVersion).toBe(2n);

          // Loser received CasConflictError without overwriting stored data
          const loserErr = failures[0]!.cause.reasons[0];
          expect(loserErr?._tag === "Fail" && loserErr.error).toBeInstanceOf(CasConflictError);
          if (loserErr?._tag === "Fail" && loserErr.error instanceof CasConflictError) {
            expect(loserErr.error.expected).toBe("1");
          }

          const rows = yield* sql<{
            readonly payload_json: string;
            readonly version: number;
            readonly revision: string;
          }>`SELECT payload_json, version, revision FROM account_saves WHERE slot_id = 'plr_1:slot_0'`;
          expect(rows).toHaveLength(1);
          expect(rows[0]!.version).toBe(2);
          const winningRevision = rows[0]!.revision;
          expect(winningRevision === "rev-2A" || winningRevision === "rev-2B").toBe(true);

          // Now verify concurrent opaque revision-token CAS as well!
          const revA = casRevisionToken({
            table: "account_saves",
            idColumn: "slot_id",
            id: "plr_1:slot_0",
            expectedRevision: winningRevision,
            nextRevision: "rev-3A",
            updates: { payload_json: '{"gold":300,"writer":"A"}' },
          });
          const revB = casRevisionToken({
            table: "account_saves",
            idColumn: "slot_id",
            id: "plr_1:slot_0",
            expectedRevision: winningRevision,
            nextRevision: "rev-3B",
            updates: { payload_json: '{"gold":400,"writer":"B"}' },
          });

          const [revExitA, revExitB] = yield* Effect.all([Effect.exit(revA), Effect.exit(revB)], {
            concurrency: "unbounded",
          });
          expect([revExitA, revExitB].filter(Exit.isSuccess)).toHaveLength(1);
          expect([revExitA, revExitB].filter(Exit.isFailure)).toHaveLength(1);
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      close();
    }
  });

  test("D1 supports atomic sql.batch and idempotency + R2 multipart putStream end-to-end", async () => {
    const nowMs = 1_700_000_000_000;
    const { db, close } = createMockD1Database();
    const r2 = createMockR2Bucket();

    try {
      const d1Layer = d1SqlClientLayer(db, { testDbNowMs: () => nowMs });
      const r2Layer = r2StorageDriverLayer(r2);
      const fullLayer = Layer.mergeAll(d1Layer, r2Layer);

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* runMigrations([
            { ...idempotencyMigration, version: 1 },
            { ...storageMigration, version: 2 },
          ]);
          const sql = yield* SqlClient.SqlClient;
          const driver = yield* S3StorageDriver;

          // Atomic D1 batch execution
          const [batchCount] = yield* sql.batch([
            sql<{ readonly cnt: number }>`SELECT COUNT(*) AS cnt FROM takten_objects`,
          ]);
          expect(batchCount[0]!.cnt).toBe(0);

          // Idempotency over D1
          const exec1 = yield* executeIdempotent({
            mode: "permanent_key",
            scope: "shop",
            key: "order-1",
            principal: "plr_1",
            payloadCanonical: '{"sku":"sword"}',
            ownerId: "worker-1",
            encodeResult: (v: { readonly ok: boolean }) => JSON.stringify(v),
            decodeResult: (s) => JSON.parse(s) as { readonly ok: boolean },
            effect: Effect.succeed({ ok: true }),
          });
          expect(exec1.replayed).toBe(false);
          const exec2 = yield* executeIdempotent({
            mode: "permanent_key",
            scope: "shop",
            key: "order-1",
            principal: "plr_1",
            payloadCanonical: '{"sku":"sword"}',
            ownerId: "worker-1",
            encodeResult: (v: { readonly ok: boolean }) => JSON.stringify(v),
            decodeResult: (s) => JSON.parse(s) as { readonly ok: boolean },
            effect: Effect.succeed({ ok: false }),
          });
          expect(exec2.replayed).toBe(true);
          expect(exec2.value).toEqual({ ok: true });

          // R2 direct putBytes / head / list / delete + explicit presign error
          const putMeta = yield* driver.putBytes({
            key: "saves/direct.bin",
            bytes: new Uint8Array([1, 2, 3, 4]),
            contentType: "application/octet-stream",
          });
          expect(putMeta.byteLength).toBe(4);
          const headMeta = yield* driver.headObject("saves/direct.bin");
          expect(headMeta.byteLength).toBe(4);
          expect(headMeta.contentType).toBe("application/octet-stream");

          const listed = yield* driver.listObjectsV2({ prefix: "saves/" });
          expect(listed.contents.map((c) => c.key)).toEqual(["saves/direct.bin"]);

          const presignExit = yield* Effect.exit(
            driver.presignPutUrl({
              key: "saves/direct.bin",
              contentType: "application/octet-stream",
              expiresInSeconds: 60,
            }),
          );
          expect(Exit.isFailure(presignExit)).toBe(true);
          if (Exit.isFailure(presignExit)) {
            const err = presignExit.cause.reasons[0];
            expect(err?._tag === "Fail" && err.error).toBeInstanceOf(StorageError);
          }

          yield* driver.deleteObject("saves/direct.bin");
          const afterDeleteHead = yield* Effect.exit(driver.headObject("saves/direct.bin"));
          expect(Exit.isFailure(afterDeleteHead)).toBe(true);

          // Full repository putStream multipart upload backed by D1 + R2!
          const upload = {
            ownerScope: "plr_1",
            logicalObjectId: "replay_001",
            contentType: "application/octet-stream",
            maxBytes: 1024,
            partSizeBytes: 8,
            stream: Stream.fromIterable([
              new Uint8Array([1, 2, 3, 4, 5]),
              new Uint8Array([6, 7, 8, 9, 10]),
            ]),
          };
          yield* sql`CREATE TABLE replays (id TEXT PRIMARY KEY ON CONFLICT IGNORE, name TEXT NOT NULL)`;
          const pointer = {
            table: "replays",
            values: { id: upload.logicalObjectId, name: "first" },
          };
          const committed = yield* putStream({ ...upload, insertBusinessPointer: pointer });
          expect(committed.byteLength).toBe(10);
          expect(committed.objectLeaseEpoch).toBe(1n);
          expect(yield* sql`SELECT name FROM replays`).toEqual([{ name: "first" }]);

          yield* sql`CREATE TRIGGER ignore_replay BEFORE INSERT ON replays BEGIN SELECT RAISE(IGNORE); END`;
          yield* Effect.flip(putStream({ ...upload, insertBusinessPointer: pointer }));
          yield* sql`DROP TRIGGER ignore_replay`;
          const duplicate = yield* Effect.flip(
            putStream({ ...upload, insertBusinessPointer: pointer }),
          );
          expect(duplicate._tag).toBe("SqlError");
          expect(
            yield* sql`SELECT current_attempt_id FROM takten_objects WHERE state = 'active'`,
          ).toEqual([{ current_attempt_id: committed.attemptId }]);
          expect(
            yield* sql`SELECT attempt_id FROM takten_uploads WHERE state = 'committed'`,
          ).toEqual([{ attempt_id: committed.attemptId }]);

          const unsupported = yield* Effect.flip(
            commitUploadWithBusinessPointerInTx({
              attemptId: committed.attemptId,
              updateBusinessPointer: () => Effect.die("unexpected callback"),
            }),
          );
          expect(unsupported.message).toContain("interactive");
          const replacement = yield* putStream(upload);
          expect(replacement.objectLeaseEpoch).toBe(2n);
          const remove = { table: "replays", where: sql`id = ${upload.logicalObjectId}` };
          const wrongOwner = { table: "replays", where: sql`id = 'someone-else'` };
          expect(yield* deleteLogicalObject(upload.logicalObjectId, wrongOwner)).toBe(false);
          yield* sql`CREATE TRIGGER ignore_delete BEFORE DELETE ON replays BEGIN SELECT RAISE(IGNORE); END`;
          expect(yield* deleteLogicalObject(upload.logicalObjectId, remove)).toBe(false);
          yield* sql`DROP TRIGGER ignore_delete`;
          yield* sql`CREATE TRIGGER keep_replay BEFORE DELETE ON replays BEGIN SELECT RAISE(ABORT, 'keep'); END`;
          yield* Effect.flip(deleteLogicalObject(upload.logicalObjectId, remove));
          expect(yield* sql`SELECT state FROM takten_objects`).toEqual([{ state: "active" }]);
          expect(
            yield* sql`SELECT attempt_id FROM takten_uploads WHERE state = 'committed'`,
          ).toEqual([{ attempt_id: replacement.attemptId }]);
          yield* sql`DROP TRIGGER keep_replay`;
          expect(yield* deleteLogicalObject(upload.logicalObjectId, remove)).toBe(true);
          expect(yield* sql`SELECT * FROM replays`).toEqual([]);
          yield* Effect.flip(putStream({ ...upload, insertBusinessPointer: pointer }));
          expect(yield* sql`SELECT * FROM replays`).toEqual([]);
          expect(yield* sql`SELECT state FROM takten_objects`).toEqual([{ state: "deleted" }]);
        }).pipe(Effect.provide(fullLayer)),
      );
    } finally {
      close();
    }
  });

  test("a fresh Worker can finish a failed R2 multipart abort from its durable intent", async () => {
    const { db, close } = createMockD1Database();
    const bucket = createMockR2Bucket();
    let aborts = 0;
    const resume = bucket.resumeMultipartUpload.bind(bucket);
    const shared = {
      ...bucket,
      resumeMultipartUpload(key: string, uploadId: string) {
        const upload = resume(key, uploadId);
        return {
          ...upload,
          async abort() {
            aborts++;
            if (aborts === 1) throw new Error("temporary R2 outage");
            return upload.abort();
          },
        };
      },
    };
    const worker = () => Layer.merge(d1SqlClientLayer(db), r2StorageDriverLayer(shared));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* runMigrations([storageMigration]);
          const failure = yield* Effect.flip(
            putStream({
              ownerScope: "p1",
              logicalObjectId: "too_large",
              contentType: "image/png",
              maxBytes: 1,
              stream: Stream.make(new Uint8Array(2)),
            }),
          );
          expect(failure).toMatchObject({ reason: "SIZE_EXCEEDED" });
        }).pipe(Effect.provide(worker())),
      );
      const swept = await Effect.runPromise(runMultipartSweepOnce().pipe(Effect.provide(worker())));
      expect(swept.dbAbortedIntents).toBe(1);
      expect(aborts).toBe(2);
      expect(
        await db.prepare("SELECT state FROM takten_multipart_intents").first<string>("state"),
      ).toBe("aborted");
    } finally {
      close();
    }
  });

  test("KV cache layer supports get/set/del/incr/ttl including sub-60s metadata TTL accuracy", async () => {
    let nowMs = 1_700_000_000_000;
    const kv = createMockKVNamespace();
    const layer = kvCacheLayer(kv, {
      keyPrefix: "game:",
      nowMs: () => nowMs,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* KeyValueStore;

        expect(yield* store.get("session:1")).toBeNull();
        expect(yield* store.ttl("session:1")).toBeNull();

        // Persistent entry (no TTL) -> ttl returns -1
        yield* store.set("config:motd", "welcome");
        expect(yield* store.get("config:motd")).toBe("welcome");
        expect(yield* store.ttl("config:motd")).toBe(-1);

        // Sub-60s TTL (5_000 ms) enforced accurately via metadata while passing expirationTtl >= 60 to CF KV
        yield* store.set("temp:token", "abc", 5_000);
        expect(yield* store.get("temp:token")).toBe("abc");
        expect(yield* store.ttl("temp:token")).toBe(5_000);

        nowMs += 3_000;
        expect(yield* store.ttl("temp:token")).toBe(2_000);

        nowMs += 2_000;
        expect(yield* store.get("temp:token")).toBeNull();
        expect(yield* store.ttl("temp:token")).toBeNull();

        // Atomic-style counter increment & non-integer rejection
        expect(yield* store.incr("counter:visits")).toBe(1);
        expect(yield* store.incr("counter:visits", 4)).toBe(5);

        const badIncr = yield* Effect.exit(store.incr("config:motd", 1));
        expect(Exit.isFailure(badIncr)).toBe(true);
        if (Exit.isFailure(badIncr)) {
          const r = badIncr.cause.reasons[0];
          expect(r?._tag === "Fail" && r.error).toBeInstanceOf(CacheError);
        }

        // Delete returns true once, false thereafter
        expect(yield* store.del("config:motd")).toBe(true);
        expect(yield* store.del("config:motd")).toBe(false);
        expect(yield* store.get("config:motd")).toBeNull();
      }).pipe(Effect.provide(layer)),
    );
  });

  test("D1 forbids SAVEPOINT in nested sql.withTransaction and serializes concurrent non-tx queries via txSemaphore", async () => {
    const queryOrder: Array<string> = [];
    let pauseFirstTxQuery: (() => Promise<void>) | undefined;
    let firstTxQueryStarted: (() => void) | undefined;

    const { db, close } = createMockD1Database({
      beforeQueryHook: async (sqlText) => {
        if (sqlText.includes("/* tx-q1 */")) {
          queryOrder.push("tx-q1");
          firstTxQueryStarted?.();
          if (pauseFirstTxQuery) {
            await pauseFirstTxQuery();
          }
        } else if (sqlText.includes("/* tx-nested */")) {
          queryOrder.push("tx-nested");
        } else if (sqlText.includes("/* tx-q2 */")) {
          queryOrder.push("tx-q2");
        } else if (sqlText.includes("/* non-tx */")) {
          queryOrder.push("non-tx");
        }
      },
    });

    try {
      const layer = d1SqlClientLayer(db, { testDbNowMs: () => 1_700_000_000_000 });

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE tx_test (id INTEGER PRIMARY KEY, label TEXT NOT NULL)`;

          // 1. Nested sql.withTransaction (succeeding & failing inner) never emits BEGIN/COMMIT/ROLLBACK/SAVEPOINT/RELEASE
          const nestedVal = yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO tx_test (id, label) VALUES (1, 'outer')`;
              const inner = yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`INSERT INTO tx_test (id, label) VALUES (2, 'inner')`;
                  return "nested-ok";
                }),
              );
              const failedInner = yield* Effect.exit(
                sql.withTransaction(Effect.fail("inner-boom" as const)),
              );
              expect(Exit.isFailure(failedInner)).toBe(true);
              return inner;
            }),
          );
          expect(nestedVal).toBe("nested-ok");

          const rows = yield* sql<{ readonly id: number }>`SELECT id FROM tx_test ORDER BY id ASC`;
          expect(rows.map((r) => r.id)).toEqual([1, 2]);

          // 2. Non-tx query started while a transaction is active waits until the transaction completes
          let releasePause!: () => void;
          const pausePromise = new Promise<void>((resolve) => {
            releasePause = resolve;
          });
          let resolveStarted!: () => void;
          const startedPromise = new Promise<void>((resolve) => {
            resolveStarted = resolve;
          });
          pauseFirstTxQuery = () => pausePromise;
          firstTxQueryStarted = resolveStarted;

          const txFiber = yield* Effect.forkChild(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`SELECT /* tx-q1 */ 1 AS v`;
                yield* sql.withTransaction(sql`SELECT /* tx-nested */ 2 AS v`);
                yield* sql`SELECT /* tx-q2 */ 3 AS v`;
              }),
            ),
          );

          // Wait until txFiber holds txSemaphore inside tx-q1
          yield* Effect.promise(() => startedPromise);

          const nonTxFiber = yield* Effect.forkChild(sql`SELECT /* non-tx */ 4 AS v`);
          // Yield a microtask turn so nonTxFiber queues on txSemaphore before we release tx-q1
          yield* Effect.promise(() => Promise.resolve());
          releasePause();

          yield* Effect.all([Fiber.join(txFiber), Fiber.join(nonTxFiber)]);
          expect(queryOrder).toEqual(["tx-q1", "tx-nested", "tx-q2", "non-tx"]);
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      close();
    }
  });

  test("D1 exposes supportsInteractiveTransactions=false, runs migrations atomically via batch, fails closed on ledger, and guards cross-isolate idempotency & session rotation with CAS", async () => {
    let nowMs = 1_700_000_000_000;
    let idempSelectWaiters = 0;
    let releaseIdempBarrier: (() => void) | undefined;
    const idempBarrier = new Promise<void>((resolve) => {
      releaseIdempBarrier = resolve;
    });
    let sessionSelectWaiters = 0;
    let releaseSessionBarrier: (() => void) | undefined;
    const sessionBarrier = new Promise<void>((resolve) => {
      releaseSessionBarrier = resolve;
    });
    let enableStealBarrier = false;
    let enableRefreshBarrier = false;

    const { db, close } = createMockD1Database({
      beforeQueryHook: async (sqlText) => {
        // Force both independent Worker isolates to observe the stale row concurrently before either writes!
        if (enableStealBarrier && sqlText.includes("FROM takten_idempotency")) {
          idempSelectWaiters += 1;
          if (idempSelectWaiters === 2) {
            releaseIdempBarrier?.();
          }
          await idempBarrier;
        }
        if (enableRefreshBarrier && sqlText.includes("FROM auth_sessions")) {
          sessionSelectWaiters += 1;
          if (sessionSelectWaiters === 2) {
            releaseSessionBarrier?.();
          }
          await sessionBarrier;
        }
      },
    });

    try {
      const isolateA = d1SqlClientLayer(db, { testDbNowMs: () => nowMs });
      const isolateB = d1SqlClientLayer(db, { testDbNowMs: () => nowMs });

      await Effect.runPromise(
        Effect.gen(function* () {
          const meta = yield* TaktenDbMeta;
          expect(meta.dialect).toBe("sqlite");
          expect(meta.supportsInteractiveTransactions).toBe(false);

          // 1. Mid-migration failure rolls back completely via D1 db.batch([...]) (zero half-applied DDL!)
          const badMigration: MigrationDefinition = {
            version: 1,
            name: "broken_ddl",
            sql: `
              CREATE TABLE should_roll_back (id INTEGER PRIMARY KEY);
              INSERT INTO nonexistent_table_causes_abort VALUES (1);
            `,
          };
          const badMigExit = yield* Effect.exit(runMigrations([badMigration]));
          expect(Exit.isFailure(badMigExit)).toBe(true);

          const sql = yield* SqlClient.SqlClient;
          const leakedTables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_roll_back'
          `;
          expect(leakedTables).toHaveLength(0);

          // Now run real migrations cleanly
          yield* runMigrations([
            { ...idempotencyMigration, version: 1 },
            { ...ledgerMigration, version: 2 },
            { ...authSessionsMigration, version: 3 },
          ]);

          // 2. postTransfer and settleMatch fail closed on D1 (supportsInteractiveTransactions = false)
          yield* createLedgerAccount({ accountId: "a1", currency: "gold", initialBalance: 100n });
          yield* createLedgerAccount({ accountId: "a2", currency: "gold", initialBalance: 0n });

          const transferExit = yield* Effect.exit(
            postTransfer({
              idempotencyKey: "d1-tx-1",
              currency: "gold",
              kind: "trade",
              legs: [
                { accountId: "a1", amount: -10n },
                { accountId: "a2", amount: 10n },
              ],
            }),
          );
          expect(
            Exit.isFailure(transferExit) &&
              transferExit.cause.reasons[0]?._tag === "Fail" &&
              transferExit.cause.reasons[0].error instanceof LedgerValidationError,
          ).toBe(true);

          const settleExit = yield* Effect.exit(
            settleMatch({
              matchId: "m-d1-1",
              currency: "gold",
              legs: [
                { accountId: "a1", amount: -10n },
                { accountId: "a2", amount: 10n },
              ],
            }),
          );
          expect(
            Exit.isFailure(settleExit) &&
              settleExit.cause.reasons[0]?._tag === "Fail" &&
              settleExit.cause.reasons[0].error instanceof LedgerValidationError,
          ).toBe(true);

          // 3. Cross-isolate expired pending lease steal: RETURNING check ensures ONLY ONE isolate runs effect!
          yield* sql`
            INSERT INTO takten_idempotency (
              scope, idem_key, mode, state, request_hash, lease_epoch, owner_id,
              pending_expires_at_ms, retention_until_ms, response_json, created_at_ms, updated_at_ms
            ) VALUES (
              'shop', 'steal-race', 'permanent_key', 'pending',
              ${hashIdempotencyPayload("shop", "plr_1", '{"item":1}')},
              1, 'dead-worker', ${nowMs - 1000}, NULL, NULL, ${nowMs - 5000}, ${nowMs - 5000}
            )
          `;
        }).pipe(Effect.provide(isolateA)),
      );

      // Simulate two distinct Worker isolates racing to steal the expired pending lease simultaneously!
      enableStealBarrier = true;
      let sideEffectExecutions = 0;
      const runSteal = (ownerId: string) =>
        executeIdempotent({
          mode: "permanent_key",
          scope: "shop",
          key: "steal-race",
          principal: "plr_1",
          payloadCanonical: '{"item":1}',
          ownerId,
          encodeResult: (v: { readonly winner: string }) => JSON.stringify(v),
          decodeResult: (s) => JSON.parse(s) as { readonly winner: string },
          effect: Effect.sync(() => {
            sideEffectExecutions += 1;
            return { winner: ownerId };
          }),
        });

      const [stealA, stealB] = await Effect.runPromise(
        Effect.all(
          [
            Effect.exit(runSteal("isolate-A").pipe(Effect.provide(isolateA))),
            Effect.exit(runSteal("isolate-B").pipe(Effect.provide(isolateB))),
          ],
          { concurrency: "unbounded" },
        ),
      );

      const stealSuccesses = [stealA, stealB].filter(Exit.isSuccess);
      const stealFailures = [stealA, stealB].filter(Exit.isFailure);
      expect(stealSuccesses).toHaveLength(1);
      expect(stealFailures).toHaveLength(1);
      expect(sideEffectExecutions).toBe(1);
      const loserReason = stealFailures[0]!.cause.reasons[0];
      expect(
        loserReason?._tag === "Fail" && loserReason.error instanceof IdempotencyInFlightError,
      ).toBe(true);

      // 4. Cross-isolate refreshSession rotation on D1: session_epoch CAS + atomic batch allows ONLY ONE rotation!
      const tokenAuth = createAccessTokenAuthority({
        signingKeys: [{ kid: "k1", secret: Redacted.make("0123456789abcdef0123456789abcdef") }],
      });
      const issued = await Effect.runPromise(
        Effect.gen(function* () {
          const auth = yield* makeDbSessionAuthority({ accessTokenAuthority: tokenAuth });
          return yield* auth.issueSession({
            playerId: "plr_cf_auth",
            provider: "guest",
            providerSubject: "g_1",
          });
        }).pipe(Effect.provide(isolateA)),
      );

      const doRefresh = (layer: typeof isolateA) =>
        Effect.gen(function* () {
          const auth = yield* makeDbSessionAuthority({ accessTokenAuthority: tokenAuth });
          return yield* auth.refreshSession(issued.refreshToken);
        }).pipe(Effect.provide(layer));

      enableRefreshBarrier = true;
      const [refA, refB] = await Effect.runPromise(
        Effect.all([Effect.exit(doRefresh(isolateA)), Effect.exit(doRefresh(isolateB))], {
          concurrency: "unbounded",
        }),
      );
      const refSuccesses = [refA, refB].filter(Exit.isSuccess);
      const refFailures = [refA, refB].filter(Exit.isFailure);
      expect(refSuccesses).toHaveLength(1);
      expect(refFailures).toHaveLength(1);
      const refFailReason = refFailures[0]!.cause.reasons[0];
      expect(refFailReason?._tag === "Fail" && refFailReason.error instanceof Unauthorized).toBe(
        true,
      );
    } finally {
      close();
    }
  });
});
