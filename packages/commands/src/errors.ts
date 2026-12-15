import { DocumentIssueSchema, type DocumentIssue } from "@takten/scene";
import { Effect, Schema } from "effect";

import type { DataValue, ExpectedValue } from "./data";

export const CommandErrorCodeSchema = Schema.Literals([
  "UNKNOWN_COMMAND",
  "INVALID_INPUT",
  "DOCUMENT_NOT_FOUND",
  "ENTITY_NOT_FOUND",
  "ID_TAKEN",
  "UNKNOWN_COMPONENT",
  "UNKNOWN_PRESET",
  "COMPONENT_NOT_FOUND",
  "COMPONENT_EXISTS",
  /** The command makes no sense for this entity, e.g. renaming one that comes from a prefab. */
  "NOT_ALLOWED",
  "NOTHING_TO_REVERT",
  /** The command would leave a document invalid; `issues` says where. */
  "INVALID_DOCUMENT",
  /** A file to rename, delete or take back is not on disk. */
  "NOT_FOUND",
  /** Something else has the name that a file would get. */
  "TARGET_EXISTS",
  /** A file to rename has edits that are not on disk, or a document on disk still names one to take away. */
  "UNSAVED_FILE",
  /** Undo or redo would move an added or deleted file that somebody has changed on disk since. */
  "FILE_CHANGED",
  /** The disk refused to move a file. `issues` lists those that could not be moved back, if any. */
  "MOVE_FAILED",
  /** Undo or redo would overwrite or break what another source changed later. */
  "CONFLICT",
  /** Another transaction is open; retry after it commits or bails. */
  "TRANSACTION_OPEN",
  "TRANSACTION_CLOSED",
  /** The mark is from another transaction, or a bail went back past it. */
  "INVALID_MARK",
]);

export type CommandErrorCode = (typeof CommandErrorCodeSchema)["Type"];

function isDataValue(root: unknown): root is DataValue {
  if (
    root === null ||
    typeof root === "string" ||
    typeof root === "number" ||
    typeof root === "boolean"
  ) {
    return true;
  }
  if (typeof root !== "object") return false;

  const stack: Array<{
    readonly node: object;
    readonly values: readonly unknown[];
    index: number;
  }> = [];
  const active = new Set<object>();
  const verified = new WeakSet<object>();

  const push = (node: object): boolean => {
    if (verified.has(node)) return true;
    if (active.has(node)) return false;
    let values: readonly unknown[];
    if (Array.isArray(node)) {
      values = node;
    } else {
      const proto = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) return false;
      values = Object.values(node);
    }
    active.add(node);
    stack.push({ node, values, index: 0 });
    return true;
  };

  if (!push(root)) return false;

  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (top.index >= top.values.length) {
      active.delete(top.node);
      verified.add(top.node);
      stack.pop();
      continue;
    }
    const next = top.values[top.index++]!;
    if (
      next === null ||
      typeof next === "string" ||
      typeof next === "number" ||
      typeof next === "boolean"
    ) {
      continue;
    }
    if (typeof next !== "object" || !push(next)) return false;
  }
  return true;
}

function isExpectedValue(input: unknown): input is ExpectedValue {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) return false;
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (record["kind"] === "absent") {
    return keys.length === 1;
  }
  if (record["kind"] === "value") {
    return keys.length === 2 && Object.hasOwn(record, "value") && isDataValue(record["value"]);
  }
  return false;
}

/**
 * Stack-safe iterative schema for `ExpectedValue`: validates arbitrarily deep `DataValue` trees
 * without JS recursion and accepts non-finite numbers (`Infinity`/`-Infinity`/`NaN`) that a custom
 * `DataKind` may already hold in memory. Wire JSON serialization via `JSON.stringify` continues to
 * follow standard JSON protocol semantics (non-finite numbers serialize as `null`).
 */
const actualValueSchema = Schema.declare(isExpectedValue, {
  identifier: "ExpectedValue",
  expected: '{ readonly kind: "absent" } | { readonly kind: "value"; readonly value: DataValue }',
});

/** Plain data for an agent or the problems panel: `{ code, message, issues, actual? }`. */
export class CommandError extends Schema.TaggedError<CommandError>()("CommandError", {
  code: CommandErrorCodeSchema,
  message: Schema.String,
  /** Where in which document, when the problem has a place. */
  issues: Schema.Array(DocumentIssueSchema).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([] as readonly DocumentIssue[])),
    Schema.withConstructorDefault(Effect.succeed([] as readonly DocumentIssue[])),
  ),
  /** Current value when a conditional write (`expected`) was rejected with `CONFLICT`. */
  actual: Schema.optionalKey(actualValueSchema),
}) {
  override toJSON() {
    return {
      code: this.code,
      message: this.message,
      issues: this.issues,
      ...(this.actual !== undefined && { actual: this.actual }),
    };
  }
}
