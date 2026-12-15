import { SqlError } from "effect/sql";

export type DbDialect = "pg" | "sqlite";

interface ErrorLike {
  readonly message?: unknown;
  readonly code?: unknown;
  readonly errno?: unknown;
  readonly sqlState?: unknown;
  readonly sqlstate?: unknown;
  readonly constraint?: unknown;
  readonly table?: unknown;
}

const PG_SQLSTATE_RE = /^[0-9A-Z]{5}$/;

function extractMessage(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  if (
    typeof cause === "object" &&
    cause !== null &&
    typeof (cause as ErrorLike).message === "string"
  ) {
    return (cause as ErrorLike).message as string;
  }
  if (typeof cause === "string") {
    return cause;
  }
  return "Unknown SQL error";
}

export function extractPgSqlState(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) {
    return undefined;
  }
  const err = cause as ErrorLike;
  if (typeof err.errno === "string" && PG_SQLSTATE_RE.test(err.errno)) {
    return err.errno;
  }
  if (typeof err.sqlState === "string" && PG_SQLSTATE_RE.test(err.sqlState)) {
    return err.sqlState;
  }
  if (typeof err.sqlstate === "string" && PG_SQLSTATE_RE.test(err.sqlstate)) {
    return err.sqlstate;
  }
  if (typeof err.code === "string" && PG_SQLSTATE_RE.test(err.code)) {
    return err.code;
  }
  return undefined;
}

function extractConstraint(cause: unknown): string {
  if (typeof cause === "object" && cause !== null) {
    const err = cause as ErrorLike;
    if (typeof err.constraint === "string" && err.constraint.length > 0) {
      return err.constraint;
    }
    if (typeof err.message === "string") {
      const sqlitePrefix = "UNIQUE constraint failed:";
      const idx = err.message.indexOf(sqlitePrefix);
      if (idx !== -1) {
        return err.message.slice(idx + sqlitePrefix.length).trim() || "unknown";
      }
      const pgMatch = /constraint\s+"([^"]+)"/i.exec(err.message);
      if (pgMatch?.[1]) {
        return pgMatch[1];
      }
    }
  }
  return "unknown";
}

export function classifyPgError(
  cause: unknown,
  options: { readonly message?: string; readonly operation?: string } = {},
): SqlError.SqlErrorReason {
  const message = options.message ?? extractMessage(cause);
  const props = {
    cause,
    message,
    ...(options.operation !== undefined && { operation: options.operation }),
  };

  const sqlState = extractPgSqlState(cause);
  if (sqlState !== undefined) {
    if (sqlState === "23505") {
      return new SqlError.UniqueViolation({
        ...props,
        constraint: extractConstraint(cause),
      });
    }
    if (sqlState.startsWith("23")) {
      return new SqlError.ConstraintError(props);
    }
    if (sqlState === "40P01") {
      return new SqlError.DeadlockError(props);
    }
    if (sqlState === "40001") {
      return new SqlError.SerializationError(props);
    }
    if (sqlState === "55P03") {
      return new SqlError.LockTimeoutError(props);
    }
    if (sqlState === "57014") {
      return new SqlError.StatementTimeoutError(props);
    }
    if (sqlState.startsWith("28")) {
      return new SqlError.AuthenticationError(props);
    }
    if (sqlState === "42501") {
      return new SqlError.AuthorizationError(props);
    }
    if (sqlState === "42601") {
      return new SqlError.SqlSyntaxError(props);
    }
    if (sqlState.startsWith("08")) {
      return new SqlError.ConnectionError(props);
    }
  }

  const code =
    typeof cause === "object" && cause !== null && typeof (cause as ErrorLike).code === "string"
      ? ((cause as ErrorLike).code as string)
      : undefined;

  if (
    code === "ERR_POSTGRES_CONNECTION_CLOSED" ||
    code === "ERR_POSTGRES_CONNECTION_TIMEOUT" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET"
  ) {
    return new SqlError.ConnectionError(props);
  }
  if (code === "ERR_POSTGRES_QUERY_CANCELLED") {
    return new SqlError.StatementTimeoutError(props);
  }

  return new SqlError.UnknownError(props);
}

export function classifySqliteErrorWithPrimaryKey(
  cause: unknown,
  options: { readonly message?: string; readonly operation?: string } = {},
): SqlError.SqlErrorReason {
  const message = options.message ?? extractMessage(cause);
  const props = {
    cause,
    message,
    ...(options.operation !== undefined && { operation: options.operation }),
  };

  if (typeof cause === "object" && cause !== null) {
    const err = cause as ErrorLike;
    if (
      err.code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
      err.errno === 1555 ||
      err.code === 1555 ||
      (typeof err.message === "string" && err.message.includes("UNIQUE constraint failed:"))
    ) {
      return new SqlError.UniqueViolation({
        ...props,
        constraint: extractConstraint(cause),
      });
    }
  }

  return SqlError.classifySqliteError(cause, props);
}

export function toSqlError(
  dialect: DbDialect,
  cause: unknown,
  operation?: string,
): SqlError.SqlError {
  if (SqlError.isSqlError(cause)) {
    return cause;
  }
  const reason =
    dialect === "pg"
      ? classifyPgError(cause, operation !== undefined ? { operation } : {})
      : classifySqliteErrorWithPrimaryKey(cause, operation !== undefined ? { operation } : {});
  return new SqlError.SqlError({ reason });
}

export function isUniqueViolation(error: unknown): boolean {
  return SqlError.isSqlError(error) && error.reason._tag === "UniqueViolation";
}

export function isLockTimeoutOrDeadlock(error: unknown): boolean {
  return (
    SqlError.isSqlError(error) &&
    (error.reason._tag === "LockTimeoutError" ||
      error.reason._tag === "DeadlockError" ||
      error.reason._tag === "StatementTimeoutError")
  );
}
