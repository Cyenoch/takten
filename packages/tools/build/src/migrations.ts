import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Project } from "@takten/tools-host";
import { Schema } from "effect";

export type MigrationDialect = "portable" | "pg" | "sqlite";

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

export class MigrationSqlForbiddenError extends Schema.TaggedError<MigrationSqlForbiddenError>()(
  "MigrationSqlForbiddenError",
  {
    id: Schema.Int,
    name: Schema.String,
    file: Schema.String,
    statementIndex: Schema.Int,
    keyword: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `[migrations] ${this.file} (#${this.id} ${this.name}, statement ${this.statementIndex}, keyword "${this.keyword}"): ${this.reason}`;
  }
}

export class MigrationSqlSyntaxError extends Schema.TaggedError<MigrationSqlSyntaxError>()(
  "MigrationSqlSyntaxError",
  {
    id: Schema.Int,
    name: Schema.String,
    file: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `[migrations] ${this.file} (#${this.id} ${this.name}): ${this.reason}`;
  }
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

export type MigrationScanMeta = {
  readonly id: number;
  readonly name: string;
  readonly file: string;
};

interface SqlToken {
  readonly kind: "word" | "symbol";
  readonly upper: string;
}

interface ScannedSqlStatement {
  readonly sql: string;
  readonly tokens: ReadonlyArray<SqlToken>;
  readonly triggerSubStatements: ReadonlyArray<ReadonlyArray<SqlToken>>;
}

type TriggerBlockState =
  | { readonly kind: "none" }
  | { readonly kind: "trigger_header"; caseDepth: number }
  | { readonly kind: "trigger_body"; caseDepth: number };

const MIGRATION_FILE_RE = /^(\d+)[_-]([A-Za-z0-9][A-Za-z0-9_-]*?)(?:\.(pg|sqlite))?\.sql$/;

/** Matches PostgreSQL `scan.l` `dolq_start` / `ident_start` (`A-Z`, `a-z`, `_`, and UTF-8 bytes >= `0x80`). */
function isIdentStartCodePoint(cp: number): boolean {
  return (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f || cp >= 0x80;
}

function isDolqContCodePoint(cp: number): boolean {
  return isIdentStartCodePoint(cp) || (cp >= 0x30 && cp <= 0x39);
}

function isIdentContCodePoint(cp: number): boolean {
  return isDolqContCodePoint(cp) || cp === 0x24;
}

function matchPgDollarTag(source: string, index: number): string | undefined {
  if (source[index] !== "$") return undefined;
  let pos = index + 1;
  if (source[pos] === "$") return "$$";
  const first = source.codePointAt(pos);
  if (first === undefined || !isIdentStartCodePoint(first)) return undefined;
  pos += first > 0xffff ? 2 : 1;
  while (pos < source.length) {
    if (source[pos] === "$") {
      return source.slice(index, pos + 1);
    }
    const cp = source.codePointAt(pos);
    if (cp === undefined || !isDolqContCodePoint(cp)) return undefined;
    pos += cp > 0xffff ? 2 : 1;
  }
  return undefined;
}

function scanSingleDialect(
  rawSql: string,
  mode: "pg" | "sqlite",
  forbidNonPortable: boolean,
  meta: MigrationScanMeta,
): ReadonlyArray<ScannedSqlStatement> {
  const failSyntax = (reason: string): never => {
    throw new MigrationSqlSyntaxError({
      id: meta.id,
      name: meta.name,
      file: meta.file,
      reason,
    });
  };
  const failForbidden = (statementIndex: number, keyword: string, reason: string): never => {
    throw new MigrationSqlForbiddenError({
      id: meta.id,
      name: meta.name,
      file: meta.file,
      statementIndex,
      keyword,
      reason,
    });
  };

  const len = rawSql.length;
  let i = 0;

  const statements: Array<ScannedSqlStatement> = [];
  let stmtStart = 0;
  let currentTokens: Array<SqlToken> = [];
  let triggerSubStatements: Array<Array<SqlToken>> = [];
  let currentTriggerSubTokens: Array<SqlToken> = [];
  let parenDepth = 0;
  let topCaseDepth = 0;
  let triggerState: TriggerBlockState = { kind: "none" };

  const pushSymbolToken = (upper: string) => {
    const tok: SqlToken = { kind: "symbol", upper };
    currentTokens.push(tok);
    if (triggerState.kind === "trigger_body") {
      currentTriggerSubTokens.push(tok);
    }
    if (upper === "(") {
      parenDepth += 1;
    } else if (upper === ")") {
      if (parenDepth === 0) failSyntax("Unexpected closing parenthesis ')'");
      parenDepth -= 1;
    }
  };

  const pushWordToken = (rawWord: string) => {
    const upper = rawWord.toUpperCase();
    const prev1 = currentTokens.at(-1)?.upper;
    const prev2 = currentTokens.at(-2)?.upper;
    currentTokens.push({ kind: "word", upper });

    if (triggerState.kind === "none") {
      if (
        (currentTokens.length === 2 && prev1 === "CREATE" && upper === "TRIGGER") ||
        (currentTokens.length === 3 &&
          prev2 === "CREATE" &&
          (prev1 === "TEMP" || prev1 === "TEMPORARY") &&
          upper === "TRIGGER")
      ) {
        triggerState = { kind: "trigger_header", caseDepth: 0 };
      } else if (upper === "CASE") {
        topCaseDepth += 1;
      } else if (upper === "END" && topCaseDepth > 0) {
        topCaseDepth -= 1;
      }
      return;
    }

    if (triggerState.kind === "trigger_header") {
      if (upper === "CASE") {
        triggerState.caseDepth += 1;
      } else if (upper === "END") {
        if (triggerState.caseDepth > 0) triggerState.caseDepth -= 1;
      } else if (upper === "BEGIN" && parenDepth === 0 && triggerState.caseDepth === 0) {
        triggerState = { kind: "trigger_body", caseDepth: 0 };
        currentTriggerSubTokens = [];
      }
      return;
    }

    // `triggerState.kind === "trigger_body"`
    if (upper === "CASE") {
      triggerState.caseDepth += 1;
      currentTriggerSubTokens.push({ kind: "word", upper });
      return;
    }
    if (upper === "END") {
      if (triggerState.caseDepth > 0) {
        triggerState.caseDepth -= 1;
        currentTriggerSubTokens.push({ kind: "word", upper });
      } else if (parenDepth === 0) {
        if (currentTriggerSubTokens.length > 0) {
          triggerSubStatements.push(currentTriggerSubTokens);
          currentTriggerSubTokens = [];
        }
        triggerState = { kind: "none" };
      } else {
        currentTriggerSubTokens.push({ kind: "word", upper });
      }
      return;
    }
    currentTriggerSubTokens.push({ kind: "word", upper });
  };

  const flushStatement = (endExclusive: number) => {
    const slice = rawSql.slice(stmtStart, endExclusive).trim();
    if (currentTokens.length > 0 && slice.length > 0) {
      statements.push({
        sql: slice,
        tokens: currentTokens,
        triggerSubStatements,
      });
    }
    currentTokens = [];
    triggerSubStatements = [];
    currentTriggerSubTokens = [];
    parenDepth = 0;
    topCaseDepth = 0;
    triggerState = { kind: "none" };
  };

  while (i < len) {
    const ch = rawSql[i]!;
    const next = rawSql[i + 1];

    // 1. Line comment `-- ... \n`
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && rawSql[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // 2. Block comment `/* ... */`
    if (ch === "/" && next === "*") {
      const stmtIdx = statements.length + 1;
      i += 2;
      if (mode === "pg") {
        let depth = 1;
        while (i < len && depth > 0) {
          if (rawSql[i] === "/" && rawSql[i + 1] === "*") {
            if (forbidNonPortable) {
              failForbidden(
                stmtIdx,
                "non_portable_comment_or_literal",
                "Nested block comments /* /* ... */ */ are non-portable between PostgreSQL and SQLite",
              );
            }
            depth += 1;
            i += 2;
          } else if (rawSql[i] === "*" && rawSql[i + 1] === "/") {
            depth -= 1;
            i += 2;
          } else {
            i += 1;
          }
        }
        if (depth > 0) {
          failSyntax("Unclosed block comment /* ... */");
        }
      } else {
        let closed = false;
        while (i < len) {
          if (forbidNonPortable && rawSql[i] === "/" && rawSql[i + 1] === "*") {
            failForbidden(
              stmtIdx,
              "non_portable_comment_or_literal",
              "Nested block comments /* /* ... */ */ are non-portable between PostgreSQL and SQLite",
            );
          }
          if (rawSql[i] === "*" && rawSql[i + 1] === "/") {
            i += 2;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) {
          failSyntax("Unclosed block comment /* ... */");
        }
      }
      continue;
    }

    // 3. PostgreSQL E'...' / e'...' escape string literal
    const prevUnit = i === 0 ? undefined : rawSql.charCodeAt(i - 1);
    if (
      (ch === "E" || ch === "e") &&
      next === "'" &&
      (prevUnit === undefined || !isIdentContCodePoint(prevUnit))
    ) {
      const stmtIdx = statements.length + 1;
      if (forbidNonPortable || mode === "sqlite") {
        failForbidden(
          stmtIdx,
          forbidNonPortable ? "non_portable_comment_or_literal" : "E'...'",
          "PostgreSQL escape string literal E'...' is not allowed in SQLite/portable migrations",
        );
      }
      i += 2;
      let closed = false;
      while (i < len) {
        if (rawSql[i] === "\\") {
          i += 2;
          continue;
        }
        if (rawSql[i] === "'") {
          if (rawSql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        failSyntax("Unclosed E'...' string literal");
      }
      pushSymbolToken("<STR>");
      continue;
    }

    // 4. Standard single-quoted string literal `'...'`
    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < len) {
        if (rawSql[i] === "'") {
          if (rawSql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        failSyntax("Unclosed single-quoted string literal");
      }
      pushSymbolToken("<STR>");
      continue;
    }

    // 5. Double-quoted identifier `"..."`
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < len) {
        if (rawSql[i] === '"') {
          if (rawSql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        failSyntax('Unclosed double-quoted identifier "..."');
      }
      pushSymbolToken("<IDENT>");
      continue;
    }

    // 6. SQLite backtick or bracket identifier
    if (mode === "sqlite" && (ch === "`" || ch === "[")) {
      if (forbidNonPortable) {
        failForbidden(
          statements.length + 1,
          "non_portable_comment_or_literal",
          `Non-portable identifier quoting '${ch}' is not allowed in portable migrations`,
        );
      }
      if (ch === "`") {
        i += 1;
        let closed = false;
        while (i < len) {
          if (rawSql[i] === "`") {
            if (rawSql[i + 1] === "`") {
              i += 2;
              continue;
            }
            i += 1;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) failSyntax("Unclosed backtick identifier");
      } else {
        i += 1;
        while (i < len && rawSql[i] !== "]") {
          i += 1;
        }
        if (i >= len) failSyntax("Unclosed bracket identifier [...]");
        i += 1;
      }
      pushSymbolToken("<IDENT>");
      continue;
    }

    // 7. PostgreSQL dollar-quoted string `$tag$...$tag$`
    if (ch === "$") {
      const tag = matchPgDollarTag(rawSql, i);
      if (tag !== undefined) {
        const stmtIdx = statements.length + 1;
        if (forbidNonPortable || mode === "sqlite") {
          failForbidden(
            stmtIdx,
            forbidNonPortable ? "non_portable_comment_or_literal" : tag,
            `Dollar-quoted string ${tag} is PostgreSQL-only and not allowed in ${forbidNonPortable ? "portable" : "SQLite"} migrations`,
          );
        }
        i += tag.length;
        const closeIdx = rawSql.indexOf(tag, i);
        if (closeIdx === -1) {
          failSyntax(`Unclosed dollar-quoted string ${tag}`);
        }
        i = closeIdx + tag.length;
        pushSymbolToken("<DOLLAR_STR>");
        continue;
      }
    }

    // 8. Statement separator `;`
    if (ch === ";") {
      if ((triggerState as TriggerBlockState).kind === "trigger_body") {
        if (currentTriggerSubTokens.length > 0) {
          triggerSubStatements.push(currentTriggerSubTokens);
          currentTriggerSubTokens = [];
        }
        currentTokens.push({ kind: "symbol", upper: ";" });
        i += 1;
        continue;
      }
      if (parenDepth > 0) {
        failSyntax("Unexpected ';' inside parenthesized expression");
      }
      if (topCaseDepth > 0) {
        failSyntax("Unexpected ';' inside CASE ... END expression");
      }
      // A PG-style `CREATE TRIGGER ... EXECUTE FUNCTION ...;` never entered `trigger_body`, so `;` ends it.
      flushStatement(i);
      i += 1;
      stmtStart = i;
      continue;
    }

    // 9. Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
      i += 1;
      continue;
    }

    // 10. Identifier / keyword word
    const identStartCp = rawSql.codePointAt(i);
    if (identStartCp !== undefined && isIdentStartCodePoint(identStartCp)) {
      const start = i;
      i += identStartCp > 0xffff ? 2 : 1;
      while (i < len) {
        const cp = rawSql.codePointAt(i);
        if (cp === undefined || !isIdentContCodePoint(cp)) break;
        i += cp > 0xffff ? 2 : 1;
      }
      pushWordToken(rawSql.slice(start, i));
      continue;
    }

    // 11. Numbers / punctuation symbols
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[0-9A-Za-z_.]/.test(rawSql[i]!)) {
        i += 1;
      }
      pushSymbolToken(rawSql.slice(start, i).toUpperCase());
      continue;
    }

    pushSymbolToken(ch);
    i += 1;
  }

  if ((triggerState as TriggerBlockState).kind === "trigger_body") {
    failSyntax("Unclosed CREATE TRIGGER ... BEGIN ... END; compound statement");
  }
  if (parenDepth > 0) {
    failSyntax("Unclosed '(' in migration SQL");
  }
  if (topCaseDepth > 0) {
    failSyntax("Unclosed CASE ... END in migration SQL");
  }

  flushStatement(len);
  return statements;
}

function validateTokenSequence(
  words: ReadonlyArray<SqlToken>,
  dialect: MigrationDialect,
  statementIndex: number,
  meta: MigrationScanMeta,
): void {
  const fail = (keyword: string, reason: string): never => {
    throw new MigrationSqlForbiddenError({
      id: meta.id,
      name: meta.name,
      file: meta.file,
      statementIndex,
      keyword,
      reason,
    });
  };

  const first = words[0]?.upper;
  const second = words[1]?.upper;
  const third = words[2]?.upper;
  if (first === undefined) return;

  // 1. Transaction lifecycle control statements
  if (
    first === "BEGIN" ||
    first === "COMMIT" ||
    first === "ROLLBACK" ||
    first === "SAVEPOINT" ||
    first === "RELEASE" ||
    first === "ABORT" ||
    first === "END"
  ) {
    if ((first === "COMMIT" || first === "ROLLBACK") && second === "PREPARED") {
      fail(`${first} PREPARED`, `Two-phase commit statement "${first} PREPARED" is forbidden`);
    }
    fail(first, `Explicit transaction control statement "${first}" is forbidden inside migrations`);
  }
  if (first === "START" && second === "TRANSACTION") {
    fail("START TRANSACTION", 'Explicit "START TRANSACTION" is forbidden inside migrations');
  }
  if (first === "PREPARE" && second === "TRANSACTION") {
    fail("PREPARE TRANSACTION", 'Two-phase commit "PREPARE TRANSACTION" is forbidden');
  }
  if (
    first === "SET" &&
    (second === "TRANSACTION" ||
      (second === "LOCAL" && third === "TRANSACTION") ||
      (second === "SESSION" && third === "CHARACTERISTICS"))
  ) {
    fail(
      "SET TRANSACTION",
      'Transaction configuration statement "SET ... TRANSACTION" is forbidden',
    );
  }

  // 2. Non-transactional / session-lock-breaking DDL & commands
  if (
    first === "VACUUM" ||
    first === "CLUSTER" ||
    first === "DISCARD" ||
    first === "ATTACH" ||
    first === "DETACH" ||
    first === "PRAGMA"
  ) {
    fail(first, `Statement "${first}" is forbidden inside transactional migrations`);
  }
  if (first === "ALTER" && second === "SYSTEM") {
    fail("ALTER SYSTEM", 'Statement "ALTER SYSTEM" is forbidden inside migrations');
  }
  if (
    (first === "CREATE" || first === "DROP") &&
    (second === "DATABASE" || second === "TABLESPACE")
  ) {
    fail(`${first} ${second}`, `Statement "${first} ${second}" is forbidden inside migrations`);
  }

  // 3. Token stream scan for CONCURRENTLY, ALTER TYPE ... ADD VALUE, pg_advisory_unlock*, and SQLite ROLLBACK traps
  for (let idx = 0; idx < words.length; idx += 1) {
    const t0 = words[idx]!.upper;
    const t1 = words[idx + 1]?.upper;
    const t2 = words[idx + 2]?.upper;

    if (t0 === "CONCURRENTLY") {
      fail("CONCURRENTLY", "CONCURRENTLY DDL cannot run inside a migration transaction");
    }
    if (first === "ALTER" && second === "TYPE" && t0 === "ADD" && t1 === "VALUE") {
      fail(
        "ALTER TYPE ... ADD VALUE",
        "ALTER TYPE ... ADD VALUE is forbidden inside transactional migrations",
      );
    }
    if (t0 === "PG_ADVISORY_UNLOCK" || t0 === "PG_ADVISORY_UNLOCK_ALL") {
      fail(t0, `"${t0}" cannot be called inside managed migrations`);
    }

    if (dialect === "sqlite" || dialect === "portable") {
      if (t0 === "OR" && t1 === "ROLLBACK") {
        fail(
          "OR ROLLBACK",
          "SQLite 'OR ROLLBACK' aborts the enclosing migration transaction; use 'OR ABORT' or 'OR FAIL'",
        );
      }
      if (t0 === "ON" && t1 === "CONFLICT" && t2 === "ROLLBACK") {
        fail(
          "ON CONFLICT ROLLBACK",
          "SQLite 'ON CONFLICT ROLLBACK' aborts the enclosing migration transaction; use 'ON CONFLICT ABORT'",
        );
      }
      if (t0 === "RAISE" && t1 === "(" && t2 === "ROLLBACK") {
        fail(
          "RAISE(ROLLBACK)",
          "SQLite 'RAISE(ROLLBACK, ...)' aborts the enclosing transaction; use 'RAISE(ABORT, ...)'",
        );
      }
    }
  }
}

function validateStatements(
  statements: ReadonlyArray<ScannedSqlStatement>,
  dialect: MigrationDialect,
  meta: MigrationScanMeta,
): void {
  for (let i = 0; i < statements.length; i += 1) {
    const stmt = statements[i]!;
    const stmtIndex = i + 1;
    validateTokenSequence(stmt.tokens, dialect, stmtIndex, meta);
    for (const subTokens of stmt.triggerSubStatements) {
      validateTokenSequence(subTokens, dialect, stmtIndex, meta);
    }
  }
}

/**
 * Deterministically lexes, splits, and validates a SQL migration script for the target dialect.
 */
export function scanAndSplitSqlMigration(
  rawSql: string,
  dialect: MigrationDialect,
  meta: MigrationScanMeta = { id: 0, name: "inline", file: "inline.sql" },
): ReadonlyArray<string> {
  if (dialect === "portable") {
    const pgStmts = scanSingleDialect(rawSql, "pg", true, meta);
    const sqliteStmts = scanSingleDialect(rawSql, "sqlite", true, meta);
    if (pgStmts.length !== sqliteStmts.length) {
      throw new MigrationSqlSyntaxError({
        id: meta.id,
        name: meta.name,
        file: meta.file,
        reason: `Portable migration produced ${pgStmts.length} PG statements vs ${sqliteStmts.length} SQLite statements`,
      });
    }
    for (let i = 0; i < pgStmts.length; i += 1) {
      if (pgStmts[i]!.sql !== sqliteStmts[i]!.sql) {
        throw new MigrationSqlSyntaxError({
          id: meta.id,
          name: meta.name,
          file: meta.file,
          reason: `Portable migration statement #${i + 1} diverges between PG and SQLite lexers`,
        });
      }
    }
    validateStatements(sqliteStmts, "portable", meta);
    return sqliteStmts.map((s) => s.sql);
  }

  const scanned = scanSingleDialect(rawSql, dialect, false, meta);
  validateStatements(scanned, dialect, meta);
  return scanned.map((s) => s.sql);
}

function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n/g, "\n").trim();
}

function computeChecksum(
  version: number,
  name: string,
  sql: string | { readonly pg: string; readonly sqlite: string },
): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`v${version}:${name}\n`);
  if (typeof sql === "string") {
    hasher.update("portable:\n");
    hasher.update(normalizeLineEndings(sql));
  } else {
    hasher.update("pg:\n");
    hasher.update(normalizeLineEndings(sql.pg));
    hasher.update("\n---\nsqlite:\n");
    hasher.update(normalizeLineEndings(sql.sqlite));
  }
  return hasher.digest("hex");
}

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
      const stmts = scanAndSplitSqlMigration(bucket.portable.sql, "portable", {
        id,
        name: bucket.name,
        file: bucket.portable.file,
      });
      if (stmts.length === 0) {
        throw new MigrationSqlSyntaxError({
          id,
          name: bucket.name,
          file: bucket.portable.file,
          reason: "Migration contains zero executable SQL statements",
        });
      }
      entries.push({
        id,
        version: id,
        name: bucket.name,
        dialect: "portable",
        sha256: computeChecksum(id, bucket.name, bucket.portable.sql),
        sql: bucket.portable.sql,
      });
    } else if (bucket.pg && bucket.sqlite) {
      const pgStmts = scanAndSplitSqlMigration(bucket.pg.sql, "pg", {
        id,
        name: bucket.name,
        file: bucket.pg.file,
      });
      if (pgStmts.length === 0) {
        throw new MigrationSqlSyntaxError({
          id,
          name: bucket.name,
          file: bucket.pg.file,
          reason: "Migration contains zero executable SQL statements",
        });
      }
      const sqliteStmts = scanAndSplitSqlMigration(bucket.sqlite.sql, "sqlite", {
        id,
        name: bucket.name,
        file: bucket.sqlite.file,
      });
      if (sqliteStmts.length === 0) {
        throw new MigrationSqlSyntaxError({
          id,
          name: bucket.name,
          file: bucket.sqlite.file,
          reason: "Migration contains zero executable SQL statements",
        });
      }
      const sqlPair = { pg: bucket.pg.sql, sqlite: bucket.sqlite.sql };
      entries.push({
        id,
        version: id,
        name: bucket.name,
        dialect: "portable",
        sha256: computeChecksum(id, bucket.name, sqlPair),
        sql: sqlPair,
      });
    } else if (bucket.pg) {
      const pgStmts = scanAndSplitSqlMigration(bucket.pg.sql, "pg", {
        id,
        name: bucket.name,
        file: bucket.pg.file,
      });
      if (pgStmts.length === 0) {
        throw new MigrationSqlSyntaxError({
          id,
          name: bucket.name,
          file: bucket.pg.file,
          reason: "Migration contains zero executable SQL statements",
        });
      }
      entries.push({
        id,
        version: id,
        name: bucket.name,
        dialect: "pg",
        sha256: computeChecksum(id, bucket.name, bucket.pg.sql),
        sql: bucket.pg.sql,
      });
    } else if (bucket.sqlite) {
      const sqliteStmts = scanAndSplitSqlMigration(bucket.sqlite.sql, "sqlite", {
        id,
        name: bucket.name,
        file: bucket.sqlite.file,
      });
      if (sqliteStmts.length === 0) {
        throw new MigrationSqlSyntaxError({
          id,
          name: bucket.name,
          file: bucket.sqlite.file,
          reason: "Migration contains zero executable SQL statements",
        });
      }
      entries.push({
        id,
        version: id,
        name: bucket.name,
        dialect: "sqlite",
        sha256: computeChecksum(id, bucket.name, bucket.sqlite.sql),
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
