import { commandsFingerprint } from "@takten/commands";
import { DataError } from "@takten/assets";
import { jsonPointer } from "@takten/scene";
import type { ProjectIdentity } from "@takten/session";
import { RequestError } from "@takten/session/client";
import { ProblemError, problemsOf, sha256Hex, type Problem } from "@takten/tools-host";
import { Schema, SchemaIssue } from "effect";
import type { Args } from "./requests";

export interface Report {
  result: Record<string, unknown>;
  png?: Uint8Array;
}
export function modelError(error: unknown): ProblemError {
  if (error instanceof ProblemError) return error;
  let problems: Problem[];
  if (error instanceof RequestError) {
    const detail = {
      severity: "error" as const,
      code: error.code,
      message: error.message,
      ...(error.currentRevision && { currentRevision: error.currentRevision }),
    };
    problems = error.issues.length
      ? error.issues.map(({ file, path, message }) => ({ ...detail, file, path, message }))
      : [detail];
  } else if (error instanceof DataError) {
    problems = [
      {
        severity: "error",
        code: "INVALID_INPUT",
        message: error.message,
        path: jsonPointer(error.path.map(String)),
      },
    ];
  } else if (Schema.isSchemaError(error)) {
    problems = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue)
      .issues.slice(0, 8)
      .map((issue) => ({
        severity: "error",
        code: "INVALID_INPUT",
        message: issue.message,
        path: jsonPointer(issue.path?.map(String) ?? []),
      }));
  } else if (error instanceof Error && error.name === "AbortError") {
    problems = [{ severity: "error", code: "CANCELLED", message: error.message }];
  } else {
    problems = problemsOf(error).map((problem) => {
      if (problem.code !== "internal") return problem;
      const { message } = problem;
      const code = /limit|exceeds [0-9]|too many/i.test(message)
        ? "LIMIT"
        : message.includes("BUDGET_UNMET")
          ? "BUDGET_UNMET"
          : "INVALID_INPUT";
      return { severity: "error", message, code };
    });
  }
  const bounded = problems
    .slice(0, 8)
    .map((problem) => ({ ...problem, message: problem.message.slice(0, 2048) }));
  return new ProblemError(bounded.map(({ message }) => message).join("\n"), bounded, {
    cause: error,
  });
}
export function conflict(message: string, currentRevision: string): never {
  throw new ProblemError(message, [
    { severity: "error", code: "CONFLICT", message, currentRevision },
  ]);
}

export const maxReportBytes = 64 * 1024;
export const maxSummaryBytes = 4096;
export function checkSize(result: object, reserve = 0) {
  if (Buffer.byteLength(JSON.stringify(result)) + reserve > maxReportBytes) {
    throw new Error(
      "[LIMIT] Model response exceeds 64 KiB. Select fewer targets, fields or sample times.",
    );
  }
}
export function summaryOf(result: Record<string, unknown>) {
  const text = JSON.stringify(result);
  if (Buffer.byteLength(text) <= maxSummaryBytes) return text;
  const { source, revision, status, candidateHash, complete, coverage, nextCursor, path, digest } =
    result;
  return JSON.stringify({
    source,
    revision,
    status,
    candidateHash,
    complete,
    coverage,
    nextCursor,
    path,
    digest,
    detail: "See structuredContent for the complete page.",
  });
}
export type Row = { id: string } & Record<string, unknown>;
type Query = Args<"voxel.inspect" | "motion.inspect" | "collision.inspect"> & {
  fields?: readonly string[];
};
export function continuation(identity: ProjectIdentity, filters: unknown, cursor?: string) {
  const key = commandsFingerprint([
    { name: "models", input: [identity.source, identity.revision, filters] },
  ]);
  const token = (index: number) => sha256Hex(key + ":" + index) + ":" + index;
  const start = cursor ? Number(cursor.slice(65)) : 0;
  if (cursor && (!Number.isFinite(start) || start < 0 || token(start) !== cursor)) {
    conflict("Stale cursor. Restart the query on the current revision.", identity.revision);
  }
  return { start, token };
}
export function page(
  identity: ProjectIdentity,
  query: Query,
  rows: readonly Row[] | ((start: number, limit: number) => { items: Row[]; total: number }),
  meta: object = {},
) {
  const { cursor, fields, limit = 16, expectedRevision: _, source: _source, ...filters } = query;
  const { start, token } = continuation(identity, ["inspect", filters, fields, limit], cursor);
  if (!Number.isSafeInteger(start)) conflict("Invalid page cursor.", identity.revision);
  const chunk =
    typeof rows === "function"
      ? rows(start, limit)
      : { items: rows.slice(start, start + limit), total: rows.length };
  if (cursor && start >= chunk.total) conflict("Stale inspection cursor.", identity.revision);
  const items = [];
  let bytes = Buffer.byteLength(JSON.stringify(meta)) + 512;
  for (const row of chunk.items) {
    const projected = fields
      ? Object.fromEntries(
          Object.entries(row).filter(([key]) => key === "id" || fields.includes(key)),
        )
      : row;
    bytes += Buffer.byteLength(JSON.stringify(projected)) + 1;
    if (bytes > maxReportBytes) {
      if (!items.length)
        throw new Error(
          "[LIMIT] Row " +
            row.id +
            " exceeds 64 KiB. Choose fewer fields or request keys separately.",
        );
      break;
    }
    items.push(projected);
  }
  const end = start + items.length;
  const complete = end === chunk.total;
  return {
    ...meta,
    items,
    complete,
    coverage: { start, end, total: chunk.total },
    ...(!complete && { nextCursor: token(end) }),
  };
}
