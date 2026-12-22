import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { Schema } from "effect";
import { CliError } from "effect/cli";

import type { Project } from "./project";

/** Raised when CLI arguments or usage are invalid (maps to exit code 2 and problem code `"usage"`). */
export class CliUsageError extends Schema.TaggedError<CliUsageError>()("CliUsageError", {
  message: Schema.String,
}) {}

/** Something wrong with a project: what `--json` and MCP print, and what the texts for people are made from. */
export const problemSchema = Schema.Struct({
  /** Only errors make a command fail. */
  severity: Schema.Literals(["error", "warning", "info"]),
  /** What found it: a check, "types", "document", "project", or "internal" for an error that is no finding. */
  code: Schema.String,
  message: Schema.String,
  /** Revision observed by the owner when a conditional project operation failed. */
  currentRevision: Schema.optionalKey(Schema.NonEmptyString),
  /** Relative to the project, with "/"; absolute if it is not in there. */
  file: Schema.optionalKey(Schema.String),
  /** In a source file, from 1. */
  line: Schema.optionalKey(Schema.Int),
  column: Schema.optionalKey(Schema.Int),
  /** In a JSON file: a JSON Pointer such as "/entities/door/Transform2D/x". */
  path: Schema.optionalKey(Schema.String),
  /** The id in the scene or prefab `file`. */
  entity: Schema.optionalKey(Schema.String),
  /** Table name when reported on a data table (`code: "tables"`). */
  table: Schema.optionalKey(Schema.String),
  /** 0-based data row index in a table when applicable. */
  row: Schema.optionalKey(Schema.Int),
  /** Canonical table row key when applicable. */
  rowId: Schema.optionalKey(Schema.String),
  /** Logical table column name when applicable. */
  columnName: Schema.optionalKey(Schema.String),
  /** If it only concerns the build for this target. */
  target: Schema.optionalKey(Schema.String),
  /** What to do about it, if that is known. */
  fix: Schema.optionalKey(Schema.String),
  /** Of an "internal" error. */
  stack: Schema.optionalKey(Schema.String),
});

export type Problem = (typeof problemSchema)["Type"];

/** Where a problem is. */
export type ProblemPlace = Pick<Problem, "file" | "line" | "column" | "path" | "entity">;

/** The message has all of it for people; `problems` is the same for programs. */
export class ProblemError extends Error {
  constructor(
    message: string,
    readonly problems: readonly Problem[],
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The form that `file` has in a problem. */
export function problemFile({ root }: Pick<Project, "root">, file: string): string {
  // Bundles name files without the links that lead to the project.
  const inside = [root, realpathSync(root)]
    .map((from) => relative(from, file))
    .find((path) => !path.startsWith(".."));
  return (inside ?? file).replaceAll(sep, "/");
}

export const jsonPointer = (keys: readonly PropertyKey[]): string =>
  keys.map((key) => `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");

interface Issue {
  readonly file: string;
  readonly path: string;
  readonly message: string;
}

/** `DocumentError` of `@takten/scene`. It can come from a bundle, which has a class of its own. */
const isDocumentError = (error: unknown): error is Error & { readonly issues: readonly Issue[] } =>
  error instanceof Error &&
  error.name === "DocumentError" &&
  "issues" in error &&
  Array.isArray((error as { readonly issues?: unknown }).issues);

export function documentProblem(
  { file, path, message }: Issue,
  severity: Problem["severity"] = "error",
): Problem {
  const entity = /^\/entities\/([^/]+)/.exec(path)?.[1];
  return {
    severity,
    code: "document",
    message,
    file,
    ...(path === "" ? {} : { path }),
    ...(entity === undefined ? {} : { entity: entity.replaceAll("~1", "/").replaceAll("~0", "~") }),
  };
}

const isWrappedHostError = (
  error: unknown,
): error is Error & { readonly _tag: string; readonly cause: unknown } =>
  error instanceof Error &&
  "_tag" in error &&
  (error._tag === "ProjectLoadError" ||
    error._tag === "ProjectPluginError" ||
    error._tag === "PluginLoadError") &&
  "cause" in error &&
  error.cause !== undefined;

/** What an error says about the project or CLI invocation. Errors that are no finding keep their stack. */
export function problemsOf(error: unknown): readonly Problem[] {
  if (CliError.isCliError(error)) {
    if (error._tag === "ShowHelp") {
      return error.errors.flatMap((inner) =>
        inner._tag === "UserError"
          ? problemsOf(inner.cause)
          : [{ severity: "error" as const, code: "usage", message: inner.message }],
      );
    }
    if (error._tag === "UserError") {
      return problemsOf(error.cause);
    }
    return [{ severity: "error", code: "usage", message: error.message }];
  }
  if (error instanceof CliUsageError) {
    return [{ severity: "error", code: "usage", message: error.message }];
  }
  if (isWrappedHostError(error)) {
    if (
      error._tag === "ProjectLoadError" ||
      error.cause instanceof ProblemError ||
      isDocumentError(error.cause)
    ) {
      return problemsOf(error.cause);
    }
  }
  if (error instanceof ProblemError) return error.problems;
  if (isDocumentError(error)) return error.issues.map((issue) => documentProblem(issue));
  const severity = "error";
  if (!(error instanceof Error)) return [{ severity, code: "internal", message: String(error) }];
  // Errors without our "[package]" prefix come from the game or a bug.
  const known = /^\[([\w-]+)\] ([^]+)$/.exec(error.message);
  if (known) return [{ severity, code: known[1] as string, message: known[2] as string }];
  const { message, stack } = error;
  return [{ severity, code: "internal", message, ...(stack === undefined ? {} : { stack }) }];
}

function placeOf({ file, line, column, path }: ProblemPlace): string {
  if (file === undefined) return "";
  if (path !== undefined) return `${file}#${path}: `;
  return `${[file, line, column].filter((part) => part !== undefined).join(":")}: `;
}

/** For people, e.g. `error [types] src/main.ts:3:7: ...`. */
export function formatProblem(problem: Problem): string {
  const { severity, code, target, message, fix, stack } = problem;
  const lines = [
    `${severity} [${code}] ${target === undefined ? "" : `${target}: `}${placeOf(problem)}${message}`,
  ];
  if (fix !== undefined) lines.push(`  fix: ${fix}`);
  if (stack !== undefined) lines.push(stack);
  return lines.join("\n");
}
