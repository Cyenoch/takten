import { Schema } from "effect";

export type MigrationDialect = "pg" | "sqlite" | "portable";

export class MigrationSyntaxError extends Schema.TaggedError<MigrationSyntaxError>()(
  "MigrationSyntaxError",
  {
    version: Schema.Int,
    name: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/migrator] syntax/safety violation in migration ${this.version} (${this.name}): ${this.reason}`;
  }
}

interface SqlToken {
  readonly kind: "word" | "symbol";
  readonly upper: string;
}

export interface ScannedSqlStatement {
  readonly sql: string;
  readonly tokens: ReadonlyArray<SqlToken>;
}

const ASCII_IDENT_START = /[A-Za-z_\x80-\xff]/;
const ASCII_IDENT_CONT = /[A-Za-z0-9_$\x80-\xff]/;
const PG_DOLLAR_TAG_RE = /^\$(?:[A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*)?\$/;

function matchPgDollarTag(source: string, index: number): string | undefined {
  if (source[index] !== "$") return undefined;
  const slice = source.slice(index, index + 64);
  const match = PG_DOLLAR_TAG_RE.exec(slice);
  return match ? match[0] : undefined;
}

function scanSingleDialect(
  rawSql: string,
  mode: "pg" | "sqlite",
  forbidNonPortable: boolean,
  meta: { readonly version: number; readonly name: string },
): ReadonlyArray<ScannedSqlStatement> {
  const fail = (reason: string): never => {
    throw new MigrationSyntaxError({
      version: meta.version,
      name: meta.name,
      reason,
    });
  };

  const len = rawSql.length;
  let i = 0;

  const statements: Array<ScannedSqlStatement> = [];
  let stmtStart = 0;
  let currentTokens: Array<SqlToken> = [];

  // Compound CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END; tracking
  let inCreateTriggerHeader = false;
  let triggerBlockDepth = 0;
  let caseDepth = 0;

  const pushWordToken = (rawWord: string) => {
    const upper = rawWord.toUpperCase();
    const prev1 = currentTokens.at(-1)?.upper;
    const prev2 = currentTokens.at(-2)?.upper;
    const prev3 = currentTokens.at(-3)?.upper;

    currentTokens.push({ kind: "word", upper });

    // Detect CREATE [TEMP|TEMPORARY] TRIGGER at start of statement (SQLite / portable)
    if (mode === "sqlite" && triggerBlockDepth === 0 && !inCreateTriggerHeader) {
      if (
        (currentTokens.length === 2 && prev1 === "CREATE" && upper === "TRIGGER") ||
        (currentTokens.length === 3 &&
          prev2 === "CREATE" &&
          (prev1 === "TEMP" || prev1 === "TEMPORARY") &&
          upper === "TRIGGER") ||
        (prev3 === "CREATE" && (prev2 === "TEMP" || prev2 === "TEMPORARY") && prev1 === "TRIGGER")
      ) {
        inCreateTriggerHeader = true;
      }
    } else if (inCreateTriggerHeader && triggerBlockDepth === 0) {
      if (upper === "BEGIN") {
        inCreateTriggerHeader = false;
        triggerBlockDepth = 1;
        caseDepth = 0;
      }
    } else if (triggerBlockDepth > 0) {
      if (upper === "CASE") {
        caseDepth += 1;
      } else if (upper === "BEGIN") {
        triggerBlockDepth += 1;
      } else if (upper === "END") {
        if (caseDepth > 0) {
          caseDepth -= 1;
        } else {
          triggerBlockDepth -= 1;
        }
      }
    }
  };

  const flushStatement = (endExclusive: number) => {
    const slice = rawSql.slice(stmtStart, endExclusive).trim();
    if (currentTokens.length > 0 && slice.length > 0) {
      statements.push({
        sql: slice,
        tokens: currentTokens,
      });
    }
    currentTokens = [];
    inCreateTriggerHeader = false;
    triggerBlockDepth = 0;
    caseDepth = 0;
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
      i += 2;
      if (mode === "pg") {
        let depth = 1;
        while (i < len && depth > 0) {
          if (rawSql[i] === "/" && rawSql[i + 1] === "*") {
            if (forbidNonPortable) {
              fail(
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
          fail("Unclosed block comment /* ... */");
        }
      } else {
        // SQLite non-nested block comment
        let closed = false;
        while (i < len) {
          if (forbidNonPortable && rawSql[i] === "/" && rawSql[i + 1] === "*") {
            fail(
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
          fail("Unclosed block comment /* ... */");
        }
      }
      continue;
    }

    // 3. PostgreSQL E'...' / e'...' escape string literal
    if (
      (ch === "E" || ch === "e") &&
      next === "'" &&
      (i === 0 || !ASCII_IDENT_CONT.test(rawSql[i - 1]!))
    ) {
      if (forbidNonPortable || mode === "sqlite") {
        fail(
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
        fail("Unclosed E'...' string literal");
      }
      currentTokens.push({ kind: "symbol", upper: "<STR>" });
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
        fail("Unclosed single-quoted string literal");
      }
      currentTokens.push({ kind: "symbol", upper: "<STR>" });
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
        fail('Unclosed double-quoted identifier "..."');
      }
      currentTokens.push({ kind: "symbol", upper: "<IDENT>" });
      continue;
    }

    // 6. SQLite backtick or bracket identifier
    if (mode === "sqlite" && (ch === "`" || ch === "[")) {
      if (forbidNonPortable) {
        fail(`Non-portable identifier quoting '${ch}' is not allowed in portable migrations`);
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
        if (!closed) fail("Unclosed backtick identifier");
      } else {
        i += 1;
        while (i < len && rawSql[i] !== "]") {
          i += 1;
        }
        if (i >= len) fail("Unclosed bracket identifier [...]");
        i += 1;
      }
      currentTokens.push({ kind: "symbol", upper: "<IDENT>" });
      continue;
    }

    // 7. PostgreSQL dollar-quoted string `$tag$...$tag$`
    if (ch === "$") {
      const tag = matchPgDollarTag(rawSql, i);
      if (tag !== undefined) {
        if (forbidNonPortable || mode === "sqlite") {
          fail(
            `Dollar-quoted string ${tag} is PostgreSQL-only and not allowed in ${forbidNonPortable ? "portable" : "SQLite"} migrations`,
          );
        }
        i += tag.length;
        const closeIdx = rawSql.indexOf(tag, i);
        if (closeIdx === -1) {
          fail(`Unclosed dollar-quoted string ${tag}`);
        }
        i = closeIdx + tag.length;
        currentTokens.push({ kind: "symbol", upper: "<DOLLAR_STR>" });
        continue;
      }
    }

    // 8. Statement separator `;` (split only when outside trigger BEGIN ... END)
    if (ch === ";") {
      if (triggerBlockDepth > 0 || inCreateTriggerHeader) {
        currentTokens.push({ kind: "symbol", upper: ";" });
        i += 1;
        continue;
      }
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
    if (ASCII_IDENT_START.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && ASCII_IDENT_CONT.test(rawSql[i]!)) {
        i += 1;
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
      currentTokens.push({ kind: "symbol", upper: rawSql.slice(start, i).toUpperCase() });
      continue;
    }

    currentTokens.push({ kind: "symbol", upper: ch });
    i += 1;
  }

  if (triggerBlockDepth > 0 || inCreateTriggerHeader) {
    fail("Unclosed CREATE TRIGGER ... BEGIN ... END; compound statement");
  }

  flushStatement(len);
  return statements;
}

function validateForbiddenTokens(
  statements: ReadonlyArray<ScannedSqlStatement>,
  dialect: MigrationDialect,
  meta: { readonly version: number; readonly name: string },
): void {
  const fail = (reason: string): never => {
    throw new MigrationSyntaxError({
      version: meta.version,
      name: meta.name,
      reason,
    });
  };

  for (const stmt of statements) {
    const words = stmt.tokens;
    const first = words[0]?.upper;
    const second = words[1]?.upper;

    if (first === undefined) continue;

    // 1. Forbidden explicit transaction control statements
    if (
      first === "BEGIN" ||
      first === "COMMIT" ||
      first === "ROLLBACK" ||
      first === "SAVEPOINT" ||
      first === "RELEASE" ||
      first === "ABORT" ||
      (first === "START" && second === "TRANSACTION") ||
      first === "END"
    ) {
      fail(
        `Explicit transaction control statement "${first}" is forbidden inside managed migrations`,
      );
    }

    // 2. Forbidden non-transactional / unsafe DDL & PRAGMAs
    if (first === "VACUUM" || first === "CLUSTER" || first === "PRAGMA") {
      fail(`Statement "${first}" is forbidden inside transactional migrations`);
    }

    // 3. Scan token stream for CONCURRENTLY, ALTER TYPE ... ADD VALUE, and SQLite ROLLBACK traps
    for (let idx = 0; idx < words.length; idx += 1) {
      const t0 = words[idx]!.upper;
      const t1 = words[idx + 1]?.upper;
      const t2 = words[idx + 2]?.upper;

      if (t0 === "CONCURRENTLY") {
        fail("CONCURRENTLY DDL cannot run inside a migration transaction");
      }

      if (first === "ALTER" && second === "TYPE" && t0 === "ADD" && t1 === "VALUE") {
        fail("ALTER TYPE ... ADD VALUE is forbidden inside portable/transactional migrations");
      }

      if (dialect === "sqlite" || dialect === "portable") {
        if (t0 === "OR" && t1 === "ROLLBACK") {
          fail(
            "SQLite 'OR ROLLBACK' aborts the enclosing migration transaction; use 'OR ABORT' or 'OR FAIL'",
          );
        }
        if (t0 === "ON" && t1 === "CONFLICT" && t2 === "ROLLBACK") {
          fail(
            "SQLite 'ON CONFLICT ROLLBACK' aborts the enclosing migration transaction; use 'ON CONFLICT ABORT'",
          );
        }
        if (t0 === "RAISE" && t1 === "(" && t2 === "ROLLBACK") {
          fail(
            "SQLite 'RAISE(ROLLBACK, ...)' aborts the enclosing transaction; use 'RAISE(ABORT, ...)'",
          );
        }
      }
    }
  }
}

/**
 * Deterministically lexes, splits, and validates a SQL migration script for the target dialect.
 */
export function scanAndSplitSqlMigration(
  rawSql: string,
  dialect: MigrationDialect,
  meta: { readonly version: number; readonly name: string } = { version: 0, name: "inline" },
): ReadonlyArray<string> {
  if (dialect === "portable") {
    const pgStmts = scanSingleDialect(rawSql, "pg", true, meta);
    const sqliteStmts = scanSingleDialect(rawSql, "sqlite", true, meta);
    if (pgStmts.length !== sqliteStmts.length) {
      throw new MigrationSyntaxError({
        version: meta.version,
        name: meta.name,
        reason: `Portable migration produced ${pgStmts.length} PG statements vs ${sqliteStmts.length} SQLite statements`,
      });
    }
    for (let i = 0; i < pgStmts.length; i += 1) {
      if (pgStmts[i]!.sql !== sqliteStmts[i]!.sql) {
        throw new MigrationSyntaxError({
          version: meta.version,
          name: meta.name,
          reason: `Portable migration statement #${i + 1} diverges between PG and SQLite lexers`,
        });
      }
    }
    validateForbiddenTokens(sqliteStmts, "portable", meta);
    return sqliteStmts.map((s) => s.sql);
  }

  const scanned = scanSingleDialect(rawSql, dialect, false, meta);
  validateForbiddenTokens(scanned, dialect, meta);
  return scanned.map((s) => s.sql);
}
