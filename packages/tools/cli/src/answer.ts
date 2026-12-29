import { formatProblem, parseJsonFlag, problemSchema, type Problem } from "@takten/tools-host";
import { Schema } from "effect";

import { quoteShellArg } from "./commands/new";

export const nextActionSchema = Schema.Struct({
  command: Schema.String,
  description: Schema.String,
  when: Schema.optionalKey(Schema.String),
});

export type NextAction = (typeof nextActionSchema)["Type"];

/** What commands print with `--json`, and what the tools of `takten mcp` with the same names return. */
export const answerSchema = Schema.Struct({
  /** Whether no problem is an error. The exit code is 0 then. */
  ok: Schema.Boolean,
  problems: Schema.Array(problemSchema),
  /** Depends on the command. Left out if it found nothing but problems. */
  result: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  /** Executable follow-up command templates for Terminal HATEOAS navigation. */
  next_actions: Schema.optionalKey(Schema.Array(nextActionSchema)),
});

export interface Outcome {
  readonly problems: readonly Problem[];
  readonly result?: object;
  readonly next_actions?: readonly NextAction[];
}

const isOk = ({ problems }: Outcome): boolean => problems.every((p) => p.severity !== "error");

export const answerText = (outcome: Outcome): string => {
  const { next_actions, ...rest } = outcome;
  return JSON.stringify({
    ok: isOk(outcome),
    ...rest,
    ...(next_actions !== undefined && next_actions.length > 0 ? { next_actions } : {}),
  });
};

/** Stable ordering of severity for human-readable and structured output (`error` -> `warning` -> `info`). */
const SEVERITY_ORDER: Readonly<Record<Problem["severity"], number>> = {
  error: 0,
  warning: 1,
  info: 2,
};

export interface ProblemSummary {
  readonly errors: number;
  readonly warnings: number;
  readonly info: number;
}

export function sortProblemsBySeverity(problems: readonly Problem[]): Problem[] {
  return [...problems].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

/** Splits comma-separated glob lists while preserving commas inside `{a,b}` brace groups. */
export function splitGlobPatterns(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    let depth = 0;
    let start = 0;
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}" && depth > 0) depth--;
      else if (ch === "," && depth === 0) {
        const part = value.slice(start, i).trim();
        if (part.length > 0) out.push(part);
        start = i + 1;
      }
    }
    const tail = value.slice(start).trim();
    if (tail.length > 0) out.push(tail);
  }
  return out;
}

export function summarizeProblems(problems: readonly Problem[]): ProblemSummary {
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const problem of problems) {
    if (problem.severity === "error") errors++;
    else if (problem.severity === "warning") warnings++;
    else info++;
  }
  return { errors, warnings, info };
}

const pluralCount = (n: number, singular: string, plural: string): string =>
  `${n} ${n === 1 ? singular : plural}`;

/** Formats problems grouped into Errors / Warnings / Info sections followed by a summary count line. */
export function formatStructuredProblems(problems: readonly Problem[]): string[] {
  const ordered = sortProblemsBySeverity(problems);
  const groups: ReadonlyArray<readonly [Problem["severity"], string, Problem[]]> = [
    ["error", "Errors", ordered.filter((p) => p.severity === "error")],
    ["warning", "Warnings", ordered.filter((p) => p.severity === "warning")],
    ["info", "Info", ordered.filter((p) => p.severity === "info")],
  ];
  const lines: string[] = [];
  for (const [, label, items] of groups) {
    if (items.length === 0) continue;
    if (lines.length > 0) lines.push("");
    lines.push(`${label} (${items.length}):`);
    for (const item of items) {
      lines.push(formatProblem(item));
    }
  }
  const { errors, warnings, info } = summarizeProblems(ordered);
  if (lines.length > 0) lines.push("");
  lines.push(
    `Summary: ${pluralCount(errors, "error", "errors")}, ${pluralCount(warnings, "warning", "warnings")}, ${info} info`,
  );
  return lines;
}

/** Prints the outcome for a program, or the problems and then `text` for people. Returns the exit code. */
export function answer(
  print: (line: string) => void,
  json: boolean | undefined,
  outcome: Outcome,
  text: readonly string[] = [],
  options?: { readonly structured?: boolean },
): number {
  if (json) {
    print(answerText(outcome));
  } else {
    const problemLines = options?.structured
      ? formatStructuredProblems(outcome.problems)
      : outcome.problems.map(formatProblem);
    for (const line of [...problemLines, ...text]) print(line);
  }
  return isOk(outcome) ? 0 : 1;
}

/** Of a state, as in logs and tests. */
export const hashText = (hash: number): string => hash.toString(16).padStart(8, "0");

const TRUE_LITERALS: ReadonlySet<string> = new Set(["true", "1", "y", "yes", "on"]);
const FALSE_LITERALS: ReadonlySet<string> = new Set(["false", "0", "n", "no", "off"]);

const VALUE_TAKING_FLAGS: ReadonlySet<string> = new Set([
  "--target",
  "--files-target",
  "--out",
  "--out-dir",
  "--project",
  "--scene",
  "--script",
  "--seed",
  "--steps",
  "--sequence",
  "--size",
  "--fps",
  "--step",
  "--synctest",
  "--input-script",
  "--frames",
  "--record",
  "--max-draws",
  "--max-batch-breaks",
  "--max-target-bytes",
  "--max-over16-fallbacks",
  "--idempotency-key",
  "--source",
  "--expected-revision",
  "--query",
  "--limit",
  "--cursor",
  "--fields",
  "--format",
  "--layer",
  "--ids",
  "--components",
  "--camera",
  "--width",
  "--height",
  "--root",
  "--max-depth",
  "--entity",
  "--mode",
  "--room-peers",
  "--ignore-unused-assets",
]);

const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "--json",
  "--dry-run",
  "--include-invisible",
  "--include-all",
  "--ignore-masks",
  "--no-sensors",
  "--check",
  "--frozen",
  "--aot",
  "--room-container",
]);

function parseBooleanFlag(args: readonly string[], name: string): boolean {
  const flag = `--${name}`;
  const negated = `--no-${name}`;
  const eq = `${flag}=`;
  let active = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") break;
    if (token === flag) {
      const next = args[i + 1];
      if (next !== undefined && TRUE_LITERALS.has(next)) {
        active = true;
        i++;
      } else if (next !== undefined && FALSE_LITERALS.has(next)) {
        active = false;
        i++;
      } else {
        active = true;
      }
    } else if (token === negated) {
      active = false;
    } else if (token.startsWith(eq)) {
      const value = token.slice(eq.length);
      if (TRUE_LITERALS.has(value)) active = true;
      else if (FALSE_LITERALS.has(value)) active = false;
    }
  }
  return active;
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const flag = `--${name}`;
  const eq = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === flag) return args[i + 1];
    if (arg.startsWith(eq)) return arg.slice(eq.length);
  }
  return undefined;
}

function positionalsFromArgs(args: readonly string[]): string[] {
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg !== "-" && arg.startsWith("-")) {
      if (!arg.includes("=")) {
        if (VALUE_TAKING_FLAGS.has(arg)) {
          i++;
        } else if (BOOLEAN_FLAGS.has(arg)) {
          const next = args[i + 1];
          if (next !== undefined && (TRUE_LITERALS.has(next) || FALSE_LITERALS.has(next))) {
            i++;
          }
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  return positionals;
}

/**
 * Determines whether stdout should be pure machine-readable JSON:
 * - Always true when `--json` is passed.
 * - True in non-TTY (`!isTty`) for new AX-native flows (`query` unless `--format csv`, and `apply --dry-run`)
 *   while preserving existing non-TTY plain-text CLI contracts for legacy commands.
 */
export function wantsJsonOutput(
  args: readonly string[],
  isTty = Boolean(process.stdout.isTTY),
): boolean {
  if (parseJsonFlag(args)) return true;
  if (isTty) return false;
  const [command] = positionalsFromArgs(args);
  if (command === "query") {
    return flagValue(args, "format") !== "csv";
  }
  if (command === "apply" && parseBooleanFlag(args, "dry-run")) {
    return true;
  }
  return false;
}

function projectTargetFromArgs(args: readonly string[], positionals: readonly string[]): string {
  const projectFlag = flagValue(args, "project");
  if (projectFlag !== undefined) return projectFlag;
  const [cmd, first, second] = positionals;
  if (cmd === "audit" && first === "render") return ".";
  if (
    cmd === "apply" ||
    cmd === "replay" ||
    cmd === "replay-inspect" ||
    cmd === "explain" ||
    cmd === "impact"
  )
    return second ?? ".";
  if (cmd === "query") return second ?? ".";
  return first ?? ".";
}

/** Builds executable `next_actions` templates when validation or command execution produces problems. */
export function nextActionsForProblems(
  args: readonly string[],
  problems: readonly Problem[],
  options?: { readonly dryRun?: boolean },
): NextAction[] {
  const errors = problems.filter((p) => p.severity === "error");
  if (errors.length === 0) return [];
  const positionals = positionalsFromArgs(args);
  const [cmd, firstPositional] = positionals;
  const dir = projectTargetFromArgs(args, positionals);
  const suffix = dir === "." ? "" : ` ${quoteShellArg(dir)}`;
  const codes = new Set(errors.map((p) => p.code));
  const actions: NextAction[] = [];
  const add = (command: string, description: string, when?: string) => {
    if (!actions.some((a) => a.command === command)) {
      actions.push({ command, description, ...(when !== undefined ? { when } : {}) });
    }
  };

  if (codes.has("usage")) {
    const sub = cmd && !cmd.startsWith("-") ? `${cmd} ` : "";
    add(`takten ${sub}--help`, "Inspect valid flags and arguments for this command");
    return actions;
  }
  if (codes.has("types")) {
    add(`takten types${suffix}`, "Regenerate .takten type definitions before re-checking");
  }
  if (
    codes.has("document") ||
    codes.has("scene-assets") ||
    codes.has("edit") ||
    codes.has("apply")
  ) {
    add(
      `takten query scene.bounds${suffix} --json`,
      "Inspect resolved scene entities, bounds, and layer coordinates",
    );
  }
  if (codes.has("recording")) {
    add(
      `takten run${suffix} --steps 60 --json`,
      "Run headless simulation to inspect deterministic step hash",
    );
  }
  const isDryRun = options?.dryRun ?? parseBooleanFlag(args, "dry-run");
  if (cmd === "apply" && !isDryRun && firstPositional !== undefined) {
    add(
      `takten apply ${quoteShellArg(firstPositional)}${suffix} --dry-run --json`,
      "Preview edit diffs and validation errors safely without modifying files",
    );
  }
  if (cmd !== "check") {
    add(`takten check${suffix} --json`, "Run full project type, scene, asset, and replay checks");
  }
  return actions;
}

/** Attaches `next_actions` to an existing `--json` error payload line when not already present. */
export function enrichJsonErrorLine(args: readonly string[], line: string): string {
  try {
    const parsed = JSON.parse(line) as {
      ok?: unknown;
      problems?: readonly Problem[];
      next_actions?: readonly NextAction[];
    };
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray(parsed.problems) &&
      parsed.next_actions === undefined
    ) {
      const next_actions = nextActionsForProblems(args, parsed.problems);
      if (next_actions.length > 0) {
        return JSON.stringify({ ...parsed, next_actions });
      }
    }
  } catch {
    // Non-JSON payload passes through unchanged.
  }
  return line;
}
