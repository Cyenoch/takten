import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Project } from "@takten/tools-host";
import { Schema } from "effect";

import {
  type MigrationDialect,
  computeMigrationChecksum,
  scanMigrationFile as scanAndSplitSqlMigration,
} from "@takten/server/db/migrations";

export {
  type MigrationDialect,
  type MigrationScanMeta,
  MigrationSqlForbiddenError,
  MigrationSqlSyntaxError,
  scanMigrationFile as scanAndSplitSqlMigration,
} from "@takten/server/db/migrations";

export interface MigrationManifestEntry {
  readonly id: number;
  readonly name: string;
  readonly dialect: MigrationDialect;
  readonly sha256: string;
}

export interface CompiledMigrationEntry extends MigrationManifestEntry {
  readonly version: number;
  readonly sql: string | { readonly pg: string; readonly sqlite: string };
}

export interface CompiledProjectMigrations {
  readonly entries: readonly CompiledMigrationEntry[];
  readonly manifest: readonly MigrationManifestEntry[];
  readonly code: string;
}

export class MigrationDiscoveryError extends Schema.TaggedError<MigrationDiscoveryError>()(
  "MigrationDiscoveryError",
  {
    file: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `[migrations] ${this.file}: ${this.reason}`;
  }
}

const MIGRATION_FILE_RE = /^(\d+)[_-]([A-Za-z0-9][A-Za-z0-9_-]*?)(?:\.(pg|sqlite))?\.sql$/;

function isWithinRealDir(realRoot: string, realCandidate: string): boolean {
  const rel = relative(realRoot, realCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function renderMigrationsModule(
  migrationsDir: string,
  entries: readonly CompiledMigrationEntry[],
): string {
  const manifest = entries.map(({ id, name, dialect, sha256 }) => ({ id, name, dialect, sha256 }));
  return `// Generated from ${migrationsDir}; do not edit.
export type MigrationDialect = "portable" | "pg" | "sqlite";

export interface MigrationManifestEntry {
  readonly id: number;
  readonly name: string;
  readonly dialect: MigrationDialect;
  readonly sha256: string;
}

export interface GeneratedMigration {
  readonly id: number;
  readonly version: number;
  readonly name: string;
  readonly dialect: MigrationDialect;
  readonly sha256: string;
  readonly sql: string | { readonly pg: string; readonly sqlite: string };
}

export const migrationManifest: readonly MigrationManifestEntry[] = ${JSON.stringify(manifest, null, 2)};

export const migrations: readonly GeneratedMigration[] = ${JSON.stringify(entries, null, 2)};
`;
}

interface RawMigrationBucket {
  readonly id: number;
  readonly name: string;
  portable?: { readonly file: string; readonly sql: string };
  pg?: { readonly file: string; readonly sql: string };
  sqlite?: { readonly file: string; readonly sql: string };
}

/**
 * Discovers, security-scans, and compiles `<migrationsDir>/*.sql` into `.takten/migrations.gen.ts`
 * and manifest metadata, enforcing strict `realpath` symlink containment and §3.3 SQL safety rules.
 */
export function compileProjectMigrations(project: Project): CompiledProjectMigrations {
  const serverCfg = project.config.server;
  const migrationsDir = serverCfg?.migrationsDir ?? "db/migrations";
  if (!serverCfg) {
    return {
      entries: [],
      manifest: [],
      code: renderMigrationsModule(migrationsDir, []),
    };
  }

  const realRoot = realpathSync(project.root);
  const migrationsAbs = resolve(project.root, migrationsDir);
  const dirLstat = lstatSync(migrationsAbs, { throwIfNoEntry: false });
  if (!dirLstat) {
    return {
      entries: [],
      manifest: [],
      code: renderMigrationsModule(migrationsDir, []),
    };
  }

  let realMigrations: string;
  try {
    realMigrations = realpathSync(migrationsAbs);
  } catch (cause) {
    throw new MigrationDiscoveryError({
      file: migrationsDir,
      reason: `cannot resolve realpath: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }

  if (!isWithinRealDir(realRoot, realMigrations) || realMigrations === realRoot) {
    throw new MigrationDiscoveryError({
      file: migrationsDir,
      reason: "migrationsDir resolves outside or to the project root via symlink",
    });
  }
  if (!statSync(realMigrations).isDirectory()) {
    throw new MigrationDiscoveryError({
      file: migrationsDir,
      reason: "migrationsDir exists on disk but is not a directory",
    });
  }
  if (existsSync(project.assetsDir)) {
    const realAssets = realpathSync(project.assetsDir);
    if (
      isWithinRealDir(realAssets, realMigrations) ||
      isWithinRealDir(realMigrations, realAssets)
    ) {
      throw new MigrationDiscoveryError({
        file: migrationsDir,
        reason: `migrationsDir cannot overlap assets folder "${project.config.assets}" (including via symlinks)`,
      });
    }
  }

  const dirEntries = readdirSync(realMigrations, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const buckets = new Map<number, RawMigrationBucket>();
  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

  for (const dirent of dirEntries) {
    if (!dirent.name.endsWith(".sql")) continue;
    const relFile = `${migrationsDir}/${dirent.name}`;
    const absFile = join(realMigrations, dirent.name);
    let realFile: string;
    try {
      realFile = realpathSync(absFile);
    } catch (cause) {
      throw new MigrationDiscoveryError({
        file: relFile,
        reason: `broken or unreadable migration path: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }
    if (!isWithinRealDir(realMigrations, realFile) || realFile === realMigrations) {
      throw new MigrationDiscoveryError({
        file: relFile,
        reason: "migration file resolves outside migrationsDir (symlink escape rejected)",
      });
    }
    if (!statSync(realFile).isFile()) {
      throw new MigrationDiscoveryError({
        file: relFile,
        reason: "expected a regular .sql file",
      });
    }

    const match = MIGRATION_FILE_RE.exec(dirent.name);
    if (!match) {
      throw new MigrationDiscoveryError({
        file: relFile,
        reason:
          'invalid migration filename; expected "<digits>_<name>.sql", "<digits>_<name>.pg.sql", or "<digits>_<name>.sqlite.sql"',
      });
    }
    const id = Number(match[1]);
    const name = match[2]!;
    const variant = (match[3] as "pg" | "sqlite" | undefined) ?? "portable";
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new MigrationDiscoveryError({
        file: relFile,
        reason: `migration id must be a positive integer >= 1 (got ${match[1]})`,
      });
    }

    let sql: string;
    try {
      const bytes = new Uint8Array(readFileSync(realFile));
      sql = utf8Decoder.decode(bytes);
    } catch (cause) {
      throw new MigrationDiscoveryError({
        file: relFile,
        reason: `failed to read valid UTF-8 SQL: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }

    let bucket = buckets.get(id);
    if (!bucket) {
      bucket = { id, name };
      buckets.set(id, bucket);
    } else if (bucket.name !== name) {
      throw new MigrationDiscoveryError({
        file: relFile,
        reason: `conflicting migration name "${name}" for id ${id} (already "${bucket.name}")`,
      });
    }
    if (variant === "portable") {
      if (bucket.portable || bucket.pg || bucket.sqlite) {
        throw new MigrationDiscoveryError({
          file: relFile,
          reason: `duplicate migration definition for id ${id}`,
        });
      }
      bucket.portable = { file: relFile, sql };
    } else if (variant === "pg") {
      if (bucket.portable || bucket.pg) {
        throw new MigrationDiscoveryError({
          file: relFile,
          reason: `duplicate pg migration definition for id ${id}`,
        });
      }
      bucket.pg = { file: relFile, sql };
    } else {
      if (bucket.portable || bucket.sqlite) {
        throw new MigrationDiscoveryError({
          file: relFile,
          reason: `duplicate sqlite migration definition for id ${id}`,
        });
      }
      bucket.sqlite = { file: relFile, sql };
    }
  }

  const orderedIds = [...buckets.keys()].sort((a, b) => a - b);
  const entries: CompiledMigrationEntry[] = [];

  for (let idx = 0; idx < orderedIds.length; idx += 1) {
    const id = orderedIds[idx]!;
    const expectedId = idx + 1;
    if (id !== expectedId) {
      throw new MigrationDiscoveryError({
        file: migrationsDir,
        reason: `non-contiguous migration versions: expected ${expectedId} before ${id}`,
      });
    }
    const bucket = buckets.get(id)!;
    if (bucket.portable) {
      scanAndSplitSqlMigration(bucket.portable.sql, "portable", {
        id,
        name: bucket.name,
        file: bucket.portable.file,
      });
      entries.push({
        id,
        version: id,
        name: bucket.name,
        dialect: "portable",
        sha256: computeMigrationChecksum({
          version: id,
          name: bucket.name,
          sql: bucket.portable.sql,
        }),
        sql: bucket.portable.sql,
      });
    } else if (bucket.pg && bucket.sqlite) {
      scanAndSplitSqlMigration(bucket.pg.sql, "pg", {
        id,
        name: bucket.name,
        file: bucket.pg.file,
      });
      scanAndSplitSqlMigration(bucket.sqlite.sql, "sqlite", {
        id,
        name: bucket.name,
        file: bucket.sqlite.file,
      });
      const sqlPair = { pg: bucket.pg.sql, sqlite: bucket.sqlite.sql };
      entries.push({
        id,
        version: id,
        name: bucket.name,
        dialect: "portable",
        sha256: computeMigrationChecksum({ version: id, name: bucket.name, sql: sqlPair }),
        sql: sqlPair,
      });
    } else if (bucket.pg) {
      scanAndSplitSqlMigration(bucket.pg.sql, "pg", {
        id,
        name: bucket.name,
        file: bucket.pg.file,
      });
      entries.push({
        id,
        version: id,
        name: bucket.name,
        dialect: "pg",
        sha256: computeMigrationChecksum({ version: id, name: bucket.name, sql: bucket.pg.sql }),
        sql: bucket.pg.sql,
      });
    } else if (bucket.sqlite) {
      scanAndSplitSqlMigration(bucket.sqlite.sql, "sqlite", {
        id,
        name: bucket.name,
        file: bucket.sqlite.file,
      });
      entries.push({
        id,
        version: id,
        name: bucket.name,
        dialect: "sqlite",
        sha256: computeMigrationChecksum({
          version: id,
          name: bucket.name,
          sql: bucket.sqlite.sql,
        }),
        sql: bucket.sqlite.sql,
      });
    }
  }

  return {
    entries,
    manifest: entries.map(({ id, name, dialect, sha256 }) => ({ id, name, dialect, sha256 })),
    code: renderMigrationsModule(migrationsDir, entries),
  };
}
