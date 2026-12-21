import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber, Layer, Redacted, Stream } from "effect";
import { SqlClient, SqlError } from "effect/sql";

import { composeMigrations, isConnCondemned, runMigrations } from "../db";
import { bunSqlClientLayer } from "../db/bun";
import { createBunS3StorageDriver } from "./bun";
import {
  S3StorageDriver,
  StorageError,
  buildImmutableAttemptObjectKey,
  commitUpload,
  commitUploadWithBusinessPointerInTx,
  createInMemoryS3StorageDriver,
  deleteLogicalObject,
  issueUpload,
  putStream,
  runMultipartSweepOnce,
  runObjectOrphanSweepOnce,
  storageMigration,
  withSweeperPgLockBudget,
} from "./index";

describe("@takten/server/storage", () => {
  test("Immutable attempt keys, atomic business-pointer commit, superseding orphan sweep, and deleted tombstones", async () => {
    expect(() =>
      buildImmutableAttemptObjectKey({
        ownerScope: "../escape",
        logicalObjectId: "avatar",
        attemptId: "att_1",
      }),
    ).toThrow(StorageError);

    let nowMs = 1_700_000_000_000;
    const memS3 = createInMemoryS3StorageDriver({ nowMs: () => nowMs });
    const dbLayer = bunSqlClientLayer({
      dialect: "sqlite",
      testDbNowMs: () => nowMs,
    });
    const fullLayer = Layer.merge(dbLayer, Layer.succeed(S3StorageDriver, memS3.driver));

    const avatarsTableMigration = {
      version: 2,
      name: "player_avatars",
      sql: "CREATE TABLE player_avatars (player_id TEXT PRIMARY KEY, s3_key TEXT NOT NULL);",
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(composeMigrations(storageMigration, avatarsTableMigration));

        // 1. Issue upload v1 -> upload bytes -> atomic commit updating player_avatars in same tx
        const issued1 = yield* issueUpload({
          ownerScope: "plr_1",
          logicalObjectId: "avatar_plr_1",
          contentType: "image/png",
          maxBytes: 1_024,
          expectedBytes: 4,
        });
        yield* memS3.driver.putBytes({
          key: issued1.s3Key,
          bytes: new Uint8Array([1, 2, 3, 4]),
          contentType: "image/png",
        });

        const committed1 = yield* commitUploadWithBusinessPointerInTx({
          attemptId: issued1.attemptId,
          updateBusinessPointer: (sql, meta) =>
            Effect.asVoid(
              sql`
                INSERT INTO player_avatars (player_id, s3_key)
                VALUES ('plr_1', ${meta.s3Key})
              `,
            ),
        });
        expect(committed1.objectLeaseEpoch).toBe(1n);
        expect(memS3.objects.has(issued1.s3Key)).toBe(true);

        // 2. Supersede with attempt v2 -> v1 becomes 'orphan_deleting', ObjectOrphanSweeper deletes v1 on S3 while keeping v2!
        nowMs += 1_000;
        const issued2 = yield* issueUpload({
          ownerScope: "plr_1",
          logicalObjectId: "avatar_plr_1",
          contentType: "image/png",
          maxBytes: 1_024,
        });
        expect(issued2.s3Key).not.toBe(issued1.s3Key);
        yield* memS3.driver.putBytes({
          key: issued2.s3Key,
          bytes: new Uint8Array([9, 8, 7, 6, 5]),
          contentType: "image/png",
        });

        const committed2 = yield* commitUpload(issued2.attemptId);
        expect(committed2.objectLeaseEpoch).toBe(2n);

        const sweep1 = yield* runObjectOrphanSweepOnce();
        expect(sweep1.phaseADeletedUploads).toBe(1);
        expect(memS3.objects.has(issued1.s3Key)).toBe(false);
        expect(memS3.objects.has(issued2.s3Key)).toBe(true);

        // 3. Delete logical object -> preserves 'deleted' tombstone row forever and sweeps S3 bytes
        expect(yield* deleteLogicalObject("avatar_plr_1")).toBe(true);
        const sweep2 = yield* runObjectOrphanSweepOnce();
        expect(sweep2.phaseADeletedUploads).toBe(1);
        expect(memS3.objects.has(issued2.s3Key)).toBe(false);

        const sql = yield* SqlClient.SqlClient;
        const tombRows = yield* sql<{ readonly state: string }>`
          SELECT state FROM takten_objects WHERE logical_object_id = 'avatar_plr_1'
        `;
        expect(tombRows[0]?.state).toBe("deleted");

        // Re-issuing upload for deleted tombstone is rejected!
        const resurrectExit = yield* Effect.exit(
          issueUpload({
            ownerScope: "plr_1",
            logicalObjectId: "avatar_plr_1",
            contentType: "image/png",
            maxBytes: 1_024,
          }),
        );
        expect(Exit.isFailure(resurrectExit)).toBe(true);
      }).pipe(Effect.provide(fullLayer)),
    );
  });

  test("putStream multipart upload, maxBytes abort without committing partial bytes, HTTP 200 <Error> XML catch, and MultipartSweepWorker keyset pagination", async () => {
    let nowMs = 1_700_000_000_000;
    const memS3 = createInMemoryS3StorageDriver({ nowMs: () => nowMs });
    const dbLayer = bunSqlClientLayer({
      dialect: "sqlite",
      testDbNowMs: () => nowMs,
    });
    const fullLayer = Layer.merge(dbLayer, Layer.succeed(S3StorageDriver, memS3.driver));

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([storageMigration]);

        // 1. Multi-chunk putStream happy path
        const replayBytes = Stream.make(
          new Uint8Array([1, 2, 3, 4]),
          new Uint8Array([5, 6, 7, 8]),
          new Uint8Array([9, 10]),
        );
        const uploaded = yield* putStream({
          ownerScope: "replays",
          logicalObjectId: "match_replay_1",
          contentType: "application/octet-stream",
          maxBytes: 100,
          partSizeBytes: 5,
          stream: replayBytes,
        });
        expect(uploaded.byteLength).toBe(10);
        expect(memS3.objects.get(uploaded.s3Key)?.bytes.byteLength).toBe(10);

        // 2. Oversized stream (> maxBytes=6) aborts multipart upload cleanly on S3 & DB (zero partial object!)
        const oversizeExit = yield* Effect.exit(
          putStream({
            ownerScope: "replays",
            logicalObjectId: "match_replay_oversize",
            contentType: "application/octet-stream",
            maxBytes: 6,
            partSizeBytes: 4,
            stream: Stream.make(new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7])),
          }),
        );
        expect(
          Exit.isFailure(oversizeExit) &&
            oversizeExit.cause.reasons[0]?._tag === "Fail" &&
            oversizeExit.cause.reasons[0].error instanceof StorageError &&
            oversizeExit.cause.reasons[0].error.reason === "SIZE_EXCEEDED",
        ).toBe(true);
        expect(memS3.abortedUploadIds.length).toBe(1);
        expect(memS3.multipartUploads.size).toBe(0);

        // 3. Seed 3 expired multipart intents in DB + 1 unindexed S3 multipart upload -> MultipartSweepWorker paginates with batchSize=2 and cleans all!
        const sql = yield* SqlClient.SqlClient;
        for (let i = 1; i <= 3; i += 1) {
          const created = yield* memS3.driver.createMultipartUpload({
            key: `objects/replays/stalled_${i}/att_${i}`,
            contentType: "application/octet-stream",
          });
          yield* sql`
            INSERT INTO takten_uploads (
              attempt_id, logical_object_id, owner_scope, s3_key, state, lease_epoch,
              expected_bytes, max_bytes, content_type, expires_at_ms, verify_deadline_ms,
              etag, actual_bytes, created_at_ms, updated_at_ms
            ) VALUES (
              ${`att_stalled_${i}`}, ${`stalled_${i}`}, 'replays', ${`objects/replays/stalled_${i}/att_${i}`},
              'issued', 1, NULL, 100, 'application/octet-stream', ${nowMs + 5_000}, NULL, NULL, NULL, ${nowMs}, ${nowMs}
            )
          `;
          yield* sql`
            INSERT INTO takten_multipart_intents (
              intent_id, attempt_id, s3_key, s3_upload_id, state, lease_epoch, deadline_at_ms, created_at_ms, updated_at_ms
            ) VALUES (
              ${`mpi_stalled_${i}`}, ${`att_stalled_${i}`}, ${`objects/replays/stalled_${i}/att_${i}`},
              ${created.uploadId}, 'uploading', 1, ${nowMs + 5_000}, ${nowMs}, ${nowMs}
            )
          `;
        }
        // Unindexed S3 multipart upload
        yield* memS3.driver.createMultipartUpload({
          key: "objects/replays/unindexed_orphan/att_x",
          contentType: "application/octet-stream",
        });

        nowMs += 45 * 60 * 1_000;
        const mpSweep = yield* runMultipartSweepOnce({
          batchSize: 2,
          unindexedMultipartGraceMs: 30 * 60 * 1_000,
        });
        expect(mpSweep).toEqual({
          dbAbortedIntents: 3,
          s3OrphanAbortedUploads: 1,
        });
        expect(memS3.multipartUploads.size).toBe(0);
      }).pipe(Effect.provide(fullLayer)),
    );

    // 4. Verify BunS3StorageDriver SigV4 CompleteMultipartUpload catches HTTP 200 OK containing `<Error>` XML!
    const sigv4Driver = createBunS3StorageDriver({
      endpoint: "http://127.0.0.1:9000",
      bucket: "takten",
      accessKeyId: Redacted.make("AKIA_TEST"),
      secretAccessKey: Redacted.make("SECRET_TEST_KEY_1234567890"),
      fetchOverride: (async () =>
        new Response(
          `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>We encountered an internal error.</Message></Error>`,
          { status: 200, headers: { "content-type": "application/xml" } },
        )) as unknown as typeof fetch,
    });

    const xmlErrExit = await Effect.runPromise(
      Effect.exit(
        sigv4Driver.completeMultipartUpload({
          key: "objects/u/o/a",
          uploadId: "up_1",
          parts: [{ partNumber: 1, etag: '"e1"' }],
        }),
      ),
    );
    expect(
      Exit.isFailure(xmlErrExit) &&
        xmlErrExit.cause.reasons[0]?._tag === "Fail" &&
        xmlErrExit.cause.reasons[0].error instanceof StorageError &&
        xmlErrExit.cause.reasons[0].error.reason === "MULTIPART_XML_ERROR",
    ).toBe(true);
  });

  test("Defect 7 regressions: putStream lease_epoch CAS & post-complete orphan_deleting, XML entity unescape, strict S3 bucket validation, and sweeper tx condemnation & 55P03/57014 skip", async () => {
    // 1. Invalid S3 bucket names MUST fail immediately (preventing virtualHostedStyle Host injection)
    for (const badBucket of [
      "Bad_Upper",
      "takten\r\nx-injected: 1",
      "../escape",
      "ab",
      "192.168.1.1",
      "bad..dots",
    ]) {
      expect(() =>
        createBunS3StorageDriver({
          endpoint: "http://127.0.0.1:9000",
          bucket: badBucket,
          accessKeyId: Redacted.make("AKIA_TEST"),
          secretAccessKey: Redacted.make("SECRET_TEST_KEY_1234567890"),
        }),
      ).toThrow(StorageError);
    }

    // 2. XML entity unescaping in CompleteMultipartUpload (<ETag>&quot;...&quot;</ETag>) & ListMultipartUploads (<Key>, <UploadId>)
    const xmlEntityDriver = createBunS3StorageDriver({
      endpoint: "http://127.0.0.1:9000",
      bucket: "takten-prod-assets",
      accessKeyId: Redacted.make("AKIA_TEST"),
      secretAccessKey: Redacted.make("SECRET_TEST_KEY_1234567890"),
      fetchOverride: (async (input: RequestInfo | URL) => {
        const urlStr = String(input);
        if (urlStr.includes("uploads=")) {
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?>
            <ListMultipartUploadsResult>
              <IsTruncated>false</IsTruncated>
              <Upload>
                <Key>objects/team&amp;1/file&apos;a</Key>
                <UploadId>up&lt;42&gt;</UploadId>
                <Initiated>2026-01-01T00:00:00.000Z</Initiated>
              </Upload>
            </ListMultipartUploadsResult>`,
            { status: 200, headers: { "content-type": "application/xml" } },
          );
        }
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <CompleteMultipartUploadResult>
            <ETag>&quot;deadbeef1234&quot;</ETag>
          </CompleteMultipartUploadResult>`,
          { status: 200, headers: { "content-type": "application/xml" } },
        );
      }) as unknown as typeof fetch,
    });

    const completedXml = await Effect.runPromise(
      xmlEntityDriver.completeMultipartUpload({
        key: "objects/u/o/a",
        uploadId: "up_1",
        parts: [{ partNumber: 1, etag: '"p1"' }],
      }),
    );
    expect(completedXml.etag).toBe('"deadbeef1234"');

    const listedXml = await Effect.runPromise(xmlEntityDriver.listMultipartUploads());
    expect(listedXml.uploads[0]?.key).toBe("objects/team&1/file'a");
    expect(listedXml.uploads[0]?.uploadId).toBe("up<42>");

    // 3. Slow putStream vs MultipartSweepWorker lease_epoch CAS race + post-complete failure -> orphan_deleting
    let nowMs = 1_700_000_000_000;
    const memS3 = createInMemoryS3StorageDriver({ nowMs: () => nowMs });
    const dbLayer = bunSqlClientLayer({
      dialect: "sqlite",
      testDbNowMs: () => nowMs,
    });
    const fullLayer = Layer.merge(dbLayer, Layer.succeed(S3StorageDriver, memS3.driver));

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([storageMigration]);
        const sql = yield* SqlClient.SqlClient;

        // 3a. Slow uploader paused mid-stream while MultipartSweepWorker aborts expired intent
        const firstChunkSent = Deferred.makeUnsafe<void>();
        const releaseSecondChunk = Deferred.makeUnsafe<void>();

        const slowStream = Stream.concat(
          Stream.make(new Uint8Array([1, 2, 3, 4, 5])),
          Stream.fromEffect(
            Deferred.succeed(firstChunkSent, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSecondChunk)),
            ),
          ).pipe(Stream.drain),
        );

        const slowFiber = yield* putStream({
          ownerScope: "replays",
          logicalObjectId: "slow_race_obj",
          contentType: "application/octet-stream",
          maxBytes: 100,
          partSizeBytes: 5,
          multipartLeaseMs: 5_000,
          stream: slowStream,
        }).pipe(Effect.forkChild);

        yield* Deferred.await(firstChunkSent);

        // Advance time past multipartLeaseMs (5s) and run MultipartSweepWorker!
        nowMs += 10_000;
        const sweepStats = yield* runMultipartSweepOnce({ batchSize: 10 });
        expect(sweepStats.dbAbortedIntents).toBe(1);

        // Resume slow uploader: its CAS on takten_multipart_intents MUST reject with LEASE_CONFLICT and NEVER materialize the object!
        yield* Deferred.succeed(releaseSecondChunk, undefined);
        const slowExit = yield* Fiber.await(slowFiber);
        expect(
          Exit.isFailure(slowExit) &&
            slowExit.cause.reasons[0]?._tag === "Fail" &&
            slowExit.cause.reasons[0].error instanceof StorageError &&
            slowExit.cause.reasons[0].error.reason === "LEASE_CONFLICT",
        ).toBe(true);
        expect(memS3.objects.size).toBe(0);

        const intentRows = yield* sql<{ readonly state: string }>`
          SELECT state FROM takten_multipart_intents
        `;
        expect(intentRows[0]?.state).toBe("aborted");

        // 3b. Failure AFTER CompleteMultipartUpload succeeded (logical object deleted concurrently) MUST mark upload 'orphan_deleting' so ObjectOrphanSweeper deletes the S3 object!
        const seedUpload = yield* issueUpload({
          ownerScope: "replays",
          logicalObjectId: "post_complete_tombstone",
          contentType: "application/octet-stream",
          maxBytes: 100,
        });
        yield* memS3.driver.putBytes({
          key: seedUpload.s3Key,
          bytes: new Uint8Array([1]),
          contentType: "application/octet-stream",
        });
        yield* commitUpload(seedUpload.attemptId);
        yield* deleteLogicalObject("post_complete_tombstone");
        yield* runObjectOrphanSweepOnce();
        expect(memS3.objects.size).toBe(0);

        // Now putStream for the tombstoned logicalObjectId: CompleteMultipartUpload writes bytes to S3, then commitUploadWithBusinessPointerInTx fails with LEASE_CONFLICT!
        const postCompleteExit = yield* Effect.exit(
          putStream({
            ownerScope: "replays",
            logicalObjectId: "post_complete_tombstone",
            contentType: "application/octet-stream",
            maxBytes: 100,
            partSizeBytes: 5,
            stream: Stream.make(new Uint8Array([7, 8, 9])),
          }),
        );
        expect(Exit.isFailure(postCompleteExit)).toBe(true);
        // S3 object was materialized by CompleteMultipartUpload before commit failed:
        expect(memS3.objects.size).toBe(1);

        // Upload row MUST be marked 'orphan_deleting' (NOT 'aborted') so ObjectOrphanSweeper deletes the orphan S3 object!
        const orphanSweep = yield* runObjectOrphanSweepOnce();
        expect(orphanSweep.phaseADeletedUploads).toBe(1);
        expect(memS3.objects.size).toBe(0);
      }).pipe(Effect.provide(fullLayer)),
    );

    // 4. Sweeper tx condemnation INSIDE sql.withTransaction + runObjectOrphanSweepOnce skipping 55P03 lock-conflict row to sweep remaining rows!
    let releasedCount = 0;
    let closedCount = 0;
    let fakeReservedHandle: any;
    const pgMockLayer = bunSqlClientLayer({
      dialect: "pg",
      driverOverride: {
        unsafe: () => Promise.resolve([]),
        close: async () => {},
        reserve: async () => {
          fakeReservedHandle = {
            unsafe: () => Promise.resolve([]),
            release: async () => {
              releasedCount += 1;
            },
            close: async () => {
              closedCount += 1;
            },
          };
          return fakeReservedHandle;
        },
      },
    });

    const timeoutExit = await Effect.runPromise(
      Effect.scoped(
        Effect.exit(
          withSweeperPgLockBudget(Effect.sleep("80 millis"), {
            clientTimeoutMs: 15,
          }).pipe(Effect.provide(pgMockLayer)),
        ),
      ),
    );
    expect(Exit.isFailure(timeoutExit)).toBe(true);
    expect(isConnCondemned(fakeReservedHandle)).toBe(true);
    expect(releasedCount).toBe(0);
    expect(closedCount).toBe(1);

    // Verify runObjectOrphanSweepOnce skips 55P03 LockTimeoutError on row #1 and deletes row #2!
    const memS3Skip = createInMemoryS3StorageDriver({ nowMs: () => nowMs });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([storageMigration]);
        const baseSql = yield* SqlClient.SqlClient;

        for (const id of ["att_row_1_locked", "att_row_2_free"]) {
          const s3Key = `objects/u/${id}/k`;
          yield* memS3Skip.driver.putBytes({
            key: s3Key,
            bytes: new Uint8Array([1, 2]),
            contentType: "application/octet-stream",
          });
          yield* baseSql`
            INSERT INTO takten_uploads (
              attempt_id, logical_object_id, owner_scope, s3_key, state, lease_epoch,
              expected_bytes, max_bytes, content_type, expires_at_ms, verify_deadline_ms,
              etag, actual_bytes, created_at_ms, updated_at_ms
            ) VALUES (
              ${id}, ${`obj_${id}`}, 'u', ${s3Key}, 'orphan_deleting', 1,
              NULL, 100, 'application/octet-stream', ${nowMs}, NULL, NULL, NULL, ${nowMs}, ${nowMs}
            )
          `;
        }

        let txCallCount = 0;
        const lockFailFirstTxSql = Object.assign(
          ((...args: Parameters<SqlClient.SqlClient>) => baseSql(...args)) as SqlClient.SqlClient,
          baseSql,
          {
            withTransaction: <R, E, A>(eff: Effect.Effect<A, E, R>) => {
              txCallCount += 1;
              if (txCallCount === 1) {
                return Effect.fail(
                  new SqlError.SqlError({
                    reason: new SqlError.LockTimeoutError({
                      cause: { errno: "55P03" },
                      message: "could not obtain lock on row att_row_1_locked",
                      operation: "execute",
                    }),
                  }),
                );
              }
              return baseSql.withTransaction(eff);
            },
          },
        );

        const stats = yield* runObjectOrphanSweepOnce({ batchSize: 10 }).pipe(
          Effect.provideService(SqlClient.SqlClient, lockFailFirstTxSql),
        );
        expect(stats.phaseADeletedUploads).toBe(1);
        expect(memS3Skip.objects.has("objects/u/att_row_1_locked/k")).toBe(true);
        expect(memS3Skip.objects.has("objects/u/att_row_2_free/k")).toBe(false);
      }).pipe(
        Effect.provide(
          Layer.merge(
            bunSqlClientLayer({ dialect: "sqlite", testDbNowMs: () => nowMs }),
            Layer.succeed(S3StorageDriver, memS3Skip.driver),
          ),
        ),
      ),
    );
  });

  test("createBunS3StorageDriver rejects CR/LF and control characters in SigV4 inputs and parses S3 XML via Bun.XML.parse", async () => {
    const baseCfg = {
      endpoint: "http://127.0.0.1:9000",
      bucket: "takten-test-bucket",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret-key",
    };

    expect(() =>
      createBunS3StorageDriver({ ...baseCfg, region: "us-east-1\r\nx-injected: 1" }),
    ).toThrow(StorageError);
    expect(() => createBunS3StorageDriver({ ...baseCfg, region: "us-east-1/evil" })).toThrow(
      StorageError,
    );
    expect(() =>
      createBunS3StorageDriver({
        ...baseCfg,
        sessionToken: Redacted.make("tok\r\ninjected: 1"),
      }),
    ).toThrow(StorageError);
    expect(() =>
      createBunS3StorageDriver({
        ...baseCfg,
        accessKeyId: "AKIA\nEVIL",
      }),
    ).toThrow(StorageError);

    let callIdx = 0;
    const driver = createBunS3StorageDriver({
      ...baseCfg,
      region: "us-east-1",
      fetchOverride: (async (_url, _init) => {
        callIdx += 1;
        if (callIdx === 1) {
          // Leading keep-alive whitespace + XML declaration + XML entity decoding
          return new Response(
            '   \n<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><UploadId>up-123&amp;4</UploadId></InitiateMultipartUploadResult>',
            { status: 200 },
          );
        }
        if (callIdx === 2) {
          // HTTP 200 OK with <Error> XML body
          return new Response(
            '<?xml version="1.0"?><Error><Code>InternalError</Code><Message>fail</Message></Error>',
            { status: 200 },
          );
        }
        return new Response(
          "<ListMultipartUploadsResult><IsTruncated>true</IsTruncated><NextKeyMarker>k-next</NextKeyMarker><Upload><Key>a&amp;b</Key><UploadId>u1</UploadId><Initiated>2026-01-01T00:00:00Z</Initiated></Upload></ListMultipartUploadsResult>",
          { status: 200 },
        );
      }) as typeof fetch,
    });

    // Reject CR/LF in contentType
    const badCtExit = await Effect.runPromise(
      Effect.exit(
        driver.createMultipartUpload({
          key: "objects/u/a/1",
          contentType: "application/octet-stream\r\nx-evil: 1",
        }),
      ),
    );
    expect(
      Exit.isFailure(badCtExit) &&
        badCtExit.cause.reasons[0]?._tag === "Fail" &&
        badCtExit.cause.reasons[0].error instanceof StorageError &&
        badCtExit.cause.reasons[0].error.reason === "INVALID_KEY",
    ).toBe(true);

    // Valid InitiateMultipartUploadResult XML with leading whitespace + entity
    const created = await Effect.runPromise(
      driver.createMultipartUpload({
        key: "objects/u/a/1",
        contentType: "application/octet-stream",
      }),
    );
    expect(created.uploadId).toBe("up-123&4");

    // HTTP 200 <Error> on CompleteMultipartUpload
    const completeExit = await Effect.runPromise(
      Effect.exit(
        driver.completeMultipartUpload({
          key: "objects/u/a/1",
          uploadId: "up-123&4",
          parts: [{ partNumber: 1, etag: '"e1"' }],
        }),
      ),
    );
    expect(
      Exit.isFailure(completeExit) &&
        completeExit.cause.reasons[0]?._tag === "Fail" &&
        completeExit.cause.reasons[0].error instanceof StorageError &&
        completeExit.cause.reasons[0].error.reason === "MULTIPART_XML_ERROR" &&
        completeExit.cause.reasons[0].error.detail.includes("InternalError"),
    ).toBe(true);

    // Single-item ListMultipartUploadsResult via Bun.XML.parse
    const listed = await Effect.runPromise(driver.listMultipartUploads());
    expect(listed.isTruncated).toBe(true);
    expect(listed.nextKeyMarker).toBe("k-next");
    expect(listed.uploads).toHaveLength(1);
    expect(listed.uploads[0]!.key).toBe("a&b");
    expect(listed.uploads[0]!.uploadId).toBe("u1");
  });
});
