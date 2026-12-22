import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MigrationDefinition } from "@takten/server/db/migrations";
import { createHostEffect, loadProject } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import { buildTools, BuildServiceKey } from "./index";
import {
  compileProjectMigrations,
  MigrationDiscoveryError,
  MigrationSqlForbiddenError,
  MigrationSqlSyntaxError,
  scanAndSplitSqlMigration,
} from "./migrations";

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-migrations-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

async function createServerProject(
  name: string,
  files: Record<string, string> = {},
  serverConfig: Record<string, unknown> = {},
): Promise<string> {
  const root = join(temp, name);
  await Bun.write(join(root, "src/main.ts"), "export function configure() {}\n");
  await Bun.write(
    join(root, "src/authoring.ts"),
    'import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n',
  );
  await Bun.write(join(root, "src/server/main.ts"), "export const ok = true;\n");
  await Bun.write(
    join(root, "scenes/main.scene"),
    JSON.stringify({ kind: "scene", version: 1, entities: {} }),
  );
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({ name, server: serverConfig }, null, 2),
  );
  for (const [rel, text] of Object.entries(files)) {
    await Bun.write(join(root, rel), text);
  }
  return root;
}

test("SQL scanner distinguishes PG nested comments / $tag$ vs SQLite non-nested comments and rejects smuggling", () => {
  expect(() => scanAndSplitSqlMigration("-- note\rCOMMIT\nWORK;", "pg")).toThrow(
    MigrationSqlForbiddenError,
  );
  expect(() => scanAndSplitSqlMigration("-- note\rCOMMIT\nWORK;", "portable")).toThrow(
    MigrationSqlForbiddenError,
  );
  expect(scanAndSplitSqlMigration("-- note\rCOMMIT\nSELECT 1;", "sqlite")).toHaveLength(1);
  // PG allows nested block comments and $tag$ dollar-quoted bodies.
  const pgStmts = scanAndSplitSqlMigration(
    `/* outer /* nested COMMIT; */ still comment */
CREATE FUNCTION fn() RETURNS void AS $body$ BEGIN NULL; END; $body$ LANGUAGE plpgsql;`,
    "pg",
    { id: 1, name: "fn", file: "0001_fn.pg.sql" },
  );
  expect(pgStmts).toHaveLength(1);

  // 2. SQLite closes block comment at first */ so `/* a /* b */ COMMIT; -- */` exposes COMMIT!
  expect(() =>
    scanAndSplitSqlMigration("/* a /* b */ COMMIT; -- */", "sqlite", {
      id: 1,
      name: "smuggle",
      file: "0001_smuggle.sqlite.sql",
    }),
  ).toThrow(MigrationSqlForbiddenError);

  // 3. Portable .sql rejects nested block comments, $tag$, and E'...' literals.
  expect(() =>
    scanAndSplitSqlMigration("/* a /* b */ SELECT 1; */", "portable", {
      id: 1,
      name: "nested",
      file: "0001_nested.sql",
    }),
  ).toThrow(MigrationSqlForbiddenError);

  expect(() =>
    scanAndSplitSqlMigration("SELECT $$hello$$;", "portable", {
      id: 1,
      name: "dollar",
      file: "0001_dollar.sql",
    }),
  ).toThrow(MigrationSqlForbiddenError);

  expect(() =>
    scanAndSplitSqlMigration("SELECT E'hello\\n';", "portable", {
      id: 1,
      name: "escape",
      file: "0001_escape.sql",
    }),
  ).toThrow(MigrationSqlForbiddenError);

  // 4. SQLite rejects $tag$ dollar-quoting.
  expect(() =>
    scanAndSplitSqlMigration("SELECT $tag$x$tag$;", "sqlite", {
      id: 1,
      name: "dollar_sqlite",
      file: "0001_dollar.sqlite.sql",
    }),
  ).toThrow(MigrationSqlForbiddenError);
});

test("SQL scanner handles CREATE TRIGGER ... BEGIN ... END; with nested CASE WHEN ... END and rejects ROLLBACK traps", () => {
  const validTrigger = `
CREATE TABLE items (id INTEGER PRIMARY KEY, qty INTEGER NOT NULL);
CREATE TRIGGER items_guard BEFORE UPDATE ON items
BEGIN
  SELECT CASE WHEN NEW.qty < 0 THEN RAISE(ABORT, 'negative qty') END;
  UPDATE items SET qty = NEW.qty WHERE id = NEW.id;
END;
`;
  const stmts = scanAndSplitSqlMigration(validTrigger, "sqlite", {
    id: 1,
    name: "trigger_ok",
    file: "0001_trigger_ok.sqlite.sql",
  });
  expect(stmts).toHaveLength(2);
  expect(stmts[1]).toContain("CREATE TRIGGER items_guard");
  expect(stmts[1]).toContain("END");

  // Unclosed trigger body fails with syntax error.
  expect(() =>
    scanAndSplitSqlMigration(
      "CREATE TRIGGER bad_trig AFTER INSERT ON items BEGIN INSERT INTO items VALUES (1, 1);",
      "sqlite",
      { id: 1, name: "unclosed", file: "0001_unclosed.sqlite.sql" },
    ),
  ).toThrow(MigrationSqlSyntaxError);

  // Forbidden clauses inside trigger body or statements (OR ROLLBACK, ON CONFLICT ROLLBACK, RAISE(ROLLBACK), DETACH, PRAGMA, CONCURRENTLY, etc.).
  for (const space of ["\u00a0", "\ufeff", "\v", "\u2003"]) {
    expect(() => scanAndSplitSqlMigration("SELECT 1;" + space + "COMMIT;", "portable")).toThrow();
    expect(() => scanAndSplitSqlMigration("COMMIT" + space + ";", "portable")).toThrow();
  }
  const forbiddenCases = [
    "CREATE TRIGGER tr AFTER INSERT ON items BEGIN SELECT RAISE(ROLLBACK, 'boom'); END;",
    "INSERT OR ROLLBACK INTO items VALUES (1, 1);",
    "CREATE TABLE t (id INT PRIMARY KEY ON CONFLICT ROLLBACK);",
    "BEGIN TRANSACTION; CREATE TABLE t (id INT);",
    "COMMIT;",
    "SAVEPOINT sp1;",
    "VACUUM;",
    "PRAGMA journal_mode = WAL;",
    "ATTACH DATABASE 'other.db' AS other;",
    "CREATE INDEX CONCURRENTLY idx_x ON items(qty);",
    "SELECT pg_advisory_unlock_all();",
    "SET LOCAL \"transaction_isolation\" = 'serializable';",
    "RESET default_transaction_deferrable;",
    "SET LOCAL transaction_read_only = on;",
    "SET SESSION default_transaction_read_only = on;",
  ];
  for (const sql of forbiddenCases) {
    expect(() =>
      scanAndSplitSqlMigration(sql, "portable", {
        id: 1,
        name: "bad",
        file: "0001_bad.sql",
      }),
    ).toThrow(MigrationSqlForbiddenError);
  }
});

test("compileProjectMigrations enforces realpath symlink containment and produces valid MigrationDefinition + checksums", async () => {
  const root = await createServerProject("mig-gen", {
    "db/migrations/0001_init.sql":
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\n",
    "db/migrations/0002_triggers.pg.sql":
      "CREATE TABLE logs (id BIGINT PRIMARY KEY, body TEXT NOT NULL);\n",
    "db/migrations/0002_triggers.sqlite.sql":
      "CREATE TABLE logs (id INTEGER PRIMARY KEY, body TEXT NOT NULL);\n",
  });

  const project = await loadProject(root);
  const compiled = compileProjectMigrations(project);
  expect(compiled.manifest).toHaveLength(2);
  expect(compiled.entries[0]?.version).toBe(1);
  expect(compiled.entries[0]?.dialect).toBe("portable");
  expect(compiled.entries[0]?.sha256).toBe(
    "8f10ecfc5417cfdbc5bdfe6581602bc78835ab3b12b84a2e8ed8de017b74ee04",
  );
  expect(compiled.entries[1]?.version).toBe(2);
  expect(compiled.entries[1]?.dialect).toBe("portable");
  expect(compiled.entries[1]?.sha256).toBe(
    "b2a83b9bfc78cabd9977823a67aee6806801026a137ac86931ae2e261ba27e9a",
  );

  // Verify generated code matches runMigrations from @takten/server/db when imported.
  const genPath = join(root, ".takten/migrations.gen.ts");
  await Bun.write(genPath, compiled.code);
  const mod = (await import(genPath)) as {
    migrations: readonly MigrationDefinition[];
    migrationManifest: typeof compiled.manifest;
  };
  expect(mod.migrationManifest).toEqual(compiled.manifest);
  expect(mod.migrations).toHaveLength(2);

  // Symlink escaping migrationsDir must be rejected.
  const outsideSql = join(temp, "outside-secret.sql");
  await Bun.write(outsideSql, "CREATE TABLE leak (x INT);");
  const escapedRoot = await createServerProject("mig-symlink-escape");
  await Bun.write(join(escapedRoot, "db/migrations/0001_ok.sql"), "CREATE TABLE ok (id INT);");
  await symlink(outsideSql, join(escapedRoot, "db/migrations/0002_escape.sql"));
  const escapedProject = await loadProject(escapedRoot);
  expect(() => compileProjectMigrations(escapedProject)).toThrow(MigrationDiscoveryError);
});

test("ensureTypes writes .takten/migrations.gen.ts when server is configured, preserves it across writeModules, and updates incrementally on .sql changes", async () => {
  const root = await createServerProject("mig-ensure-types", {
    "db/migrations/0001_init.sql": "CREATE TABLE players (id INTEGER PRIMARY KEY);\n",
  });

  const scope = Scope.makeUnsafe();
  try {
    const { build } = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(root);
        const buildService = yield* host.service(BuildServiceKey);
        return { build: buildService };
      }).pipe(Scope.provide(scope)),
    );

    const first = await Effect.runPromise(build.ensureTypes());
    expect(first).toContainEqual({ file: ".takten/migrations.gen.ts", kind: "created" });

    // writeModules via generateModules must NOT delete `.takten/migrations.gen.ts`.
    await Effect.runPromise(build.generateModules());
    expect(await Bun.file(join(root, ".takten/migrations.gen.ts")).exists()).toBe(true);

    // Adding a second migration routes `typeTargetsFor` strictly to `"migrations"` and updates `.takten/migrations.gen.ts`.
    await Bun.write(
      join(root, "db/migrations/0002_scores.sql"),
      "CREATE TABLE scores (id INTEGER PRIMARY KEY, pts INTEGER NOT NULL);\n",
    );
    const targets = build.typeTargetsFor({
      paths: new Set(["db/migrations/0002_scores.sql"]),
      fileChanges: [{ file: "db/migrations/0002_scores.sql", kind: "created" }],
      assetsFolder: "assets/",
      isDocument: (p) => p.endsWith(".scene") || p.endsWith(".prefab"),
    });
    expect([...targets]).toEqual(["migrations"]);

    const second = await Effect.runPromise(build.ensureTypes(undefined, targets));
    expect(second).toEqual([{ file: ".takten/migrations.gen.ts", kind: "changed" }]);
    const content = await Bun.file(join(root, ".takten/migrations.gen.ts")).text();
    expect(content).toContain('"id": 2');
    expect(content).toContain("scores");
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("SQL scanner rejects smuggled COMMIT via >= 65-char and UTF-8 dollar-quote tags across dialects", () => {
  const longTag = "a".repeat(63);
  const longSmuggle = `SELECT $${longTag}$ ' $${longTag}$; COMMIT; -- '`;
  const utf8Smuggle = `SELECT $中$ ' $中$; COMMIT; -- '`;

  for (const sql of [longSmuggle, utf8Smuggle]) {
    expect(() =>
      scanAndSplitSqlMigration(sql, "pg", {
        id: 1,
        name: "smuggle_pg",
        file: "0001_smuggle.pg.sql",
      }),
    ).toThrow(MigrationSqlForbiddenError);

    for (const dialect of ["portable", "sqlite"] as const) {
      expect(() =>
        scanAndSplitSqlMigration(sql, dialect, {
          id: 1,
          name: "smuggle",
          file: "0001_smuggle.sql",
        }),
      ).toThrow(MigrationSqlForbiddenError);
    }
  }

  const validPg = `SELECT $${longTag}$ safe $${longTag}$; SELECT $中$ safe $中$;`;
  expect(
    scanAndSplitSqlMigration(validPg, "pg", {
      id: 1,
      name: "valid_pg",
      file: "0001_valid.pg.sql",
    }),
  ).toHaveLength(2);
});
