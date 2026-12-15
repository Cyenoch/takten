import { Cause, Layer, Logger, References } from "effect";
import type { LogLevel } from "effect";

import { gameLogger } from "../logger";

const LEVELS = {
  Fatal: "fatal",
  Error: "error",
  Warn: "warning",
  Info: "info",
  Debug: "debug",
  Trace: "trace",
} as const satisfies Record<LogLevel.Severity, string>;

/** The path below `engine` that an annotation names, e.g. `"assets.loader"`; undefined if it names none. */
function categoryOf(annotation: unknown): readonly string[] | undefined {
  if (typeof annotation !== "string") return undefined;
  const path = annotation.split(".");
  return path.includes("") ? undefined : path;
}

/** Escapes all braces, except around the name of one of the `fields`. */
function escapeBraces(text: string, fields: Readonly<Record<string, unknown>>): string {
  return text.replace(/\{([^{}]*)\}|[{}]/g, (found, name: string | undefined) =>
    name !== undefined && Object.hasOwn(fields, name) ? found : found.replace(/[{}]/g, "$&$&"),
  );
}

const toLogTape = Logger.make<unknown, void>(({ message, cause, logLevel, fiber }) => {
  const annotations = fiber.getRef(References.CurrentLogAnnotations);
  const { category, ...others } = annotations;
  const path = categoryOf(category);
  const log = gameLogger("engine", ...(path ?? ["effect"]));
  // Effect only logs with a severity; "All" and "None" are limits.
  const level = LEVELS[logLevel as LogLevel.Severity];
  if (!log.isEnabledFor(level)) return;

  const fields = path ? others : annotations;
  const properties: Record<string, unknown> = { ...fields };
  /** Under another name if an annotation has this one. Returns the placeholder. */
  const add = (name: string, value: unknown) => {
    let free = name;
    for (let n = 2; Object.hasOwn(properties, free); n++) free = `${name}${n}`;
    properties[free] = value;
    return `{${free}}`;
  };
  const { span } = fiber.cache;
  if (span?._tag === "Span") add("span", span.name);
  const parts = (Array.isArray(message) ? message : [message]).map((part: unknown) =>
    typeof part === "string"
      ? escapeBraces(part, fields)
      : add(part instanceof Error ? "error" : "value", part),
  );
  const failures = Cause.prettyErrors(cause).map((error) => add("error", error));
  // Errors are written below the text, so they are only part of it if there is no other.
  const template = (parts.length > 0 ? parts : failures).join(" ");
  // LogTape takes a text without "{" as it is, also its "}}".
  log[level](template.includes("{") ? template : template.replaceAll("}}", "}"), properties);
});

/**
 * Sends what Effect code logs to `@takten/log`, and nowhere else. The category is the annotation `category`, which a
 * service sets in its layer: `Effect.annotateLogsScoped({ category: "assets" })` for `engine.assets`. The other
 * annotations are the properties of the record, and a message may name them: `"{path} is missing"`.
 */
export const logLayer: Layer.Layer<never> = Layer.merge(
  Logger.layer([toLogTape]),
  // Which levels are written is decided by `configureLogging` and `setLogLevel` alone.
  Layer.succeed(References.MinimumLogLevel, "All"),
);
