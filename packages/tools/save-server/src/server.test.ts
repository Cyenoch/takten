import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import {
  MigrationBadStateError,
  MigrationGapError,
  MigrationTamperedError,
  TaktenDbMeta,
  runMigrations,
} from "@takten/server/db";
import { bunSqlClientLayer, createBunSqlClient } from "@takten/server/db/bun";
import { Effect, Exit, Layer, Schema, Scope } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";

import { SaveRevisionSchema } from "./api";
import { saveServerMigrations } from "./migrations";
import { createSaveServer, createSaveServerLayer } from "./server";

const isValidUuid = Schema.is(SaveRevisionSchema);

const stops: Array<() => Promise<void> | void> = [];
afterAll(async () => {
  for (const stop of stops.toReversed()) {
    await stop();
  }
});

async function startTestServer(options?: {
  readonly limits?: {
    readonly saveBytes?: number;
    readonly playerBytes?: number;
    readonly saves?: number;
  };
  readonly dbUrl?: string;
}) {
  const scope = Scope.makeUnsafe();
  const { sql, meta } = await Effect.runPromise(
    createBunSqlClient({
      dialect: "sqlite",
      ...(options?.dbUrl !== undefined && { url: options.dbUrl }),
    }).pipe(Effect.provideService(Scope.Scope, scope), Effect.provide(Reactivity.layer)),
  );
  const dbLayer = Layer.mergeAll(
    Layer.succeed(SqlClient.SqlClient, sql),
    Layer.succeed(TaktenDbMeta, meta),
  );
  const fetch = createSaveServer({
    dbLayer,
    signIn: (code) => Effect.succeed(code || undefined),
    ...(options?.limits !== undefined && { limits: options.limits }),
  });
  await fetch.ready();
  stops.push(async () => {
    await fetch.dispose();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
  return { sql, fetch };
}

async function login(
  fetch: (request: Request) => Promise<Response>,
  player: string,
): Promise<string> {
  const res = await fetch(new Request("http://save.local/login", { method: "POST", body: player }));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string };
  return body.token;
}

describe("@takten/save-server convergence", () => {
  test("PUT /save rejects empty or non-UUID expected revision with 400 and preserves existing save", async () => {
    const { fetch } = await startTestServer();
    const token = await login(fetch, "ann");
    const auth = { Authorization: `Bearer ${token}` };

    const createRes = await fetch(
      new Request("http://save.local/save?kind=run&slot=main", {
        method: "PUT",
        headers: auth,
        body: "v1",
      }),
    );
    expect(createRes.status).toBe(200);
    const { revision } = (await createRes.json()) as { revision: string };
    expect(isValidUuid(revision)).toBe(true);

    for (const badExpected of ["", "not-a-uuid", "123", "550e8400-e29b-41d4-a716-44665544000"]) {
      const res = await fetch(
        new Request(
          `http://save.local/save?kind=run&slot=main&expected=${encodeURIComponent(badExpected)}`,
          {
            method: "PUT",
            headers: auth,
            body: "tampered",
          },
        ),
      );
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    const readRes = await fetch(
      new Request("http://save.local/save?kind=run&slot=main", { headers: auth }),
    );
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toEqual({ copy: { text: "v1", revision } });
  });

  test("concurrent creates and CAS updates produce strictly one 200 UUID revision and N-1 409 conflicts", async () => {
    const { fetch } = await startTestServer();
    const token = await login(fetch, "ann");
    const auth = { Authorization: `Bearer ${token}` };

    // Concurrent initial creations (expected omitted)
    const createResults = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        fetch(
          new Request("http://save.local/save?kind=run&slot=race", {
            method: "PUT",
            headers: auth,
            body: `init-${idx}`,
          }),
        ),
      ),
    );
    const createWinners = createResults.filter((r) => r.status === 200);
    const createConflicts = createResults.filter((r) => r.status === 409);
    expect(createWinners).toHaveLength(1);
    expect(createConflicts).toHaveLength(7);

    const { revision: rev1 } = (await createWinners[0]!.json()) as { revision: string };
    expect(isValidUuid(rev1)).toBe(true);

    // Concurrent updates via casRevisionToken on rev1
    const updateResults = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        fetch(
          new Request(
            `http://save.local/save?kind=run&slot=race&expected=${encodeURIComponent(rev1)}`,
            {
              method: "PUT",
              headers: auth,
              body: `next-${idx}`,
            },
          ),
        ),
      ),
    );
    const updateWinners = updateResults.filter((r) => r.status === 200);
    const updateConflicts = updateResults.filter((r) => r.status === 409);
    expect(updateWinners).toHaveLength(1);
    expect(updateConflicts).toHaveLength(7);

    const { revision: rev2 } = (await updateWinners[0]!.json()) as { revision: string };
    expect(isValidUuid(rev2)).toBe(true);
    expect(rev2).not.toBe(rev1);
  });

  test("reuses @takten/server readLimitedText (413 maxBytes & 400 invalid UTF-8) and NoStoreMiddleware", async () => {
    const { fetch } = await startTestServer({ limits: { saveBytes: 16 } });

    // Login code > 4096 bytes -> 413 with maxBytes
    const oversizedLogin = await fetch(
      new Request("http://save.local/login", {
        method: "POST",
        body: "a".repeat(4097),
      }),
    );
    expect(oversizedLogin.status).toBe(413);
    expect(oversizedLogin.headers.get("cache-control")).toBe("no-store");
    expect(await oversizedLogin.json()).toMatchObject({
      _tag: "PayloadTooLargeError",
      maxBytes: 4096,
    });

    const token = await login(fetch, "ann");
    const auth = { Authorization: `Bearer ${token}` };

    // Save body > limits.saveBytes -> 413 with maxBytes
    const oversizedSave = await fetch(
      new Request("http://save.local/save?kind=run&slot=main", {
        method: "PUT",
        headers: auth,
        body: "x".repeat(17),
      }),
    );
    expect(oversizedSave.status).toBe(413);
    expect(oversizedSave.headers.get("cache-control")).toBe("no-store");
    expect(await oversizedSave.json()).toMatchObject({
      _tag: "PayloadTooLargeError",
      maxBytes: 16,
    });

    // Invalid UTF-8 bytes -> 400 BadRequestError
    const badUtf8 = await fetch(
      new Request("http://save.local/save?kind=run&slot=main", {
        method: "PUT",
        headers: auth,
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      }),
    );
    expect(badUtf8.status).toBe(400);
    expect(badUtf8.headers.get("cache-control")).toBe("no-store");
  });

  test("composite (player, kind, slot) keys containing delimiters stay strictly isolated", async () => {
    const { fetch } = await startTestServer();
    const tokenA = await login(fetch, "a:b");
    const tokenB = await login(fetch, "a");

    const writeA = await fetch(
      new Request("http://save.local/save?kind=c&slot=d", {
        method: "PUT",
        headers: { Authorization: `Bearer ${tokenA}` },
        body: "from-a:b",
      }),
    );
    expect(writeA.status).toBe(200);

    const writeB = await fetch(
      new Request("http://save.local/save?kind=b%3Ac&slot=d", {
        method: "PUT",
        headers: { Authorization: `Bearer ${tokenB}` },
        body: "from-a",
      }),
    );
    expect(writeB.status).toBe(200);

    const readA = await fetch(
      new Request("http://save.local/save?kind=c&slot=d", {
        headers: { Authorization: `Bearer ${tokenA}` },
      }),
    );
    expect(((await readA.json()) as { copy: { text: string } | null }).copy?.text).toBe("from-a:b");

    const readB = await fetch(
      new Request("http://save.local/save?kind=b%3Ac&slot=d", {
        headers: { Authorization: `Bearer ${tokenB}` },
      }),
    );
    expect(((await readB.json()) as { copy: { text: string } | null }).copy?.text).toBe("from-a");
  });

  test("Migrator records checksums, runs idempotently, and fails closed on tampering, gaps, or stale binary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "save-server-mig-"));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbFile = join(dir, "saves.sqlite");

    // 1. First startup via createSaveServer runs saveServerMigrations and records checksums
    const server1 = createSaveServer({
      db: { dialect: "sqlite", url: dbFile },
      signIn: (code) => Effect.succeed(code),
    });
    await server1.ready();
    await server1.dispose();

    // 2. Re-running runMigrations(saveServerMigrations) on the same DB is idempotent
    await Effect.runPromise(
      Effect.gen(function* () {
        const res = yield* runMigrations(saveServerMigrations);
        expect(res).toEqual({ appliedVersions: [], totalVersions: 1 });

        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly version: unknown; readonly name: string }>`
          SELECT version, name FROM takten_migration_checksums ORDER BY version ASC
        `;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.name).toBe("save_server_init");

        // 3. Tampered checksum fails closed with MigrationTamperedError
        yield* sql`
          UPDATE takten_migration_checksums
          SET checksum = 'tampered-sha256'
          WHERE version = 1
        `;
        const tamperedExit = yield* Effect.exit(runMigrations(saveServerMigrations));
        expect(Exit.isFailure(tamperedExit)).toBe(true);
        if (Exit.isFailure(tamperedExit)) {
          const reason = tamperedExit.cause.reasons[0];
          expect(reason?._tag === "Fail" && reason.error instanceof MigrationTamperedError).toBe(
            true,
          );
        }

        // 4. Stale binary (DB has more versions than known migrations) fails with MigrationBadStateError
        yield* sql`
          INSERT INTO takten_migration_checksums (version, name, checksum, applied_at_ms)
          VALUES (2, 'future_migration', 'abc', 1700000000000)
        `;
        const badStateExit = yield* Effect.exit(runMigrations(saveServerMigrations));
        expect(Exit.isFailure(badStateExit)).toBe(true);
        if (Exit.isFailure(badStateExit)) {
          const reason = badStateExit.cause.reasons[0];
          expect(reason?._tag === "Fail" && reason.error instanceof MigrationBadStateError).toBe(
            true,
          );
        }

        // 5. Version gap fails with MigrationGapError
        yield* sql`DELETE FROM takten_migration_checksums WHERE version = 1`;
        const gapExit = yield* Effect.exit(runMigrations(saveServerMigrations));
        expect(Exit.isFailure(gapExit)).toBe(true);
        if (Exit.isFailure(gapExit)) {
          const reason = gapExit.cause.reasons[0];
          expect(reason?._tag === "Fail" && reason.error instanceof MigrationGapError).toBe(true);
        }
      }).pipe(Effect.provide(bunSqlClientLayer({ dialect: "sqlite", url: dbFile }))),
    );

    // 6. Layer startup (createSaveServerLayer) itself rejects tampered DB fail-closed
    const tamperedServer = createSaveServer({
      db: { dialect: "sqlite", url: dbFile },
      signIn: (code) => Effect.succeed(code),
    });
    await expect(tamperedServer.ready()).rejects.toThrow(
      /non-contiguous migration history|migration/i,
    );
    await tamperedServer.dispose();
  });

  test("createSaveServerLayer integrates directly with bunSqlClientLayer and HttpRouter.layer", async () => {
    const exit = await Effect.runPromise(
      Effect.exit(
        Effect.scoped(
          Layer.build(
            createSaveServerLayer({ signIn: (code) => Effect.succeed(code) }).pipe(
              Layer.provide(bunSqlClientLayer({ dialect: "sqlite" })),
              Layer.provide(HttpRouter.layer),
              Layer.provide(HttpServer.layerServices),
            ),
          ),
        ),
      ),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
  });
});
