import {
  configureSync,
  getConfig,
  getThrottlingFilter,
  type LogLevel,
  type LogRecord,
  type Sink,
} from "@logtape/logtape";

import { createCleaner } from "./clean";
import { consoleSink } from "./sinks";
import { currentStep, isMuted } from "./steps";

export interface LogOptions {
  /** Lowest level written, `null` for none. Default `"debug"` in development builds, else `"warning"`. */
  readonly level?: LogLevel | null;
  /** Levels of single categories and what is below them, e.g. `{ "engine.audio": "debug" }`. */
  readonly levels?: Readonly<Record<string, LogLevel | null>>;
  /** Default: the console. */
  readonly sinks?: readonly Sink[];
  /** Names of fields to redact, besides tokens, passwords, open ids, session keys, phones and emails. */
  readonly redact?: readonly RegExp[];
  /** Records with the same category, level and text written per second, `null` for all. Default 10. */
  readonly repeatsPerSecond?: number | null;
}

interface Settings {
  readonly level: LogLevel | null;
  readonly levels: Map<string, LogLevel | null>;
  readonly sinks: readonly Sink[];
  readonly redact: readonly RegExp[];
  readonly repeatsPerSecond: number | null;
}

let settings: Settings | undefined;

/** Only for applications; packages just log. Calling it again replaces the whole configuration. */
export function configureLogging(options: LogOptions = {}): void {
  const dev = process.env.NODE_ENV !== "production";
  apply({
    level: options.level === undefined ? (dev ? "debug" : "warning") : options.level,
    levels: new Map(Object.entries(options.levels ?? {})),
    sinks: options.sinks ?? [consoleSink()],
    redact: options.redact ?? [],
    repeatsPerSecond: options.repeatsPerSecond === undefined ? 10 : options.repeatsPerSecond,
  });
}

/** Changes the level of one category, e.g. `"engine.audio"`; `undefined` makes it follow its parent again. */
export function setLogLevel(category: string, level: LogLevel | null | undefined): void {
  configureFallback();
  if (!settings) throw new Error("[log] LogTape was configured without configureLogging");
  const levels = new Map(settings.levels);
  if (level === undefined) levels.delete(category);
  else levels.set(category, level);
  apply({ ...settings, levels });
}

/** @internal LogTape writes nothing until it is configured, and would lose the errors of games that never do. */
export function configureFallback(): void {
  if (getConfig() === null) configureLogging({ level: "warning" });
}

function apply(next: Settings): void {
  const repeats = limitRepeats(next);
  const prepare = preparer(next, repeats);
  const sinks = Object.fromEntries(
    next.sinks.map((sink, i) => {
      const prepared = (record: LogRecord) => {
        const clean = prepare(record);
        if (clean) sink(clean);
      };
      // Keeps the methods LogTape calls to drain and dispose of the sink.
      return [`sink${i}`, Object.assign(prepared, sink)];
    }),
  );
  // LogTape announces every configuration at the info level.
  const levels = new Map<string, LogLevel | null>([["logtape.meta", "warning"], ...next.levels]);
  configureSync<string, string>({
    reset: true,
    sinks,
    // Not attached to a logger, because filters make disabled calls slow; listed so that it is disposed of.
    filters: repeats ? { repeats } : {},
    loggers: [
      { category: [], lowestLevel: next.level, sinks: Object.keys(sinks) },
      ...[...levels].map(([category, lowestLevel]) => ({
        category: category.split("."),
        lowestLevel,
        // With "inherit" the level of the parent would apply as well.
        parentSinks: "forward" as const,
      })),
    ],
  });
  settings = next;
}

type RepeatFilter = ReturnType<typeof getThrottlingFilter>;

/** What every sink gets for a record, worked out once; null if the record must not be written. */
function preparer(
  { redact }: Settings,
  repeats: RepeatFilter | undefined,
): (record: LogRecord) => LogRecord | null {
  const clean = createCleaner(redact);
  const prepared = new WeakMap<LogRecord, LogRecord | null>();
  return (record) => {
    // Before the limit: a step that runs again must not use up the allowance of new ones.
    if (isMuted()) return null;
    let result = prepared.get(record);
    if (result === undefined) {
      result = clean(record, currentStep());
      if (repeats && !repeats(result)) result = null;
      prepared.set(record, result);
    }
    return result;
  };
}

function limitRepeats({ repeatsPerSecond, sinks }: Settings): RepeatFilter | undefined {
  if (repeatsPerSecond === null) return undefined;
  return getThrottlingFilter({
    limit: repeatsPerSecond,
    windowMs: 1000,
    maxKeys: 200,
    key: (r) => JSON.stringify([r.category, r.level, r.message.map(String)]),
    summary: {
      level: "warning",
      logger: {
        // Straight to the sinks: the last record is clean already and must not be limited again.
        warning(_, { suppressed, lastRecord }) {
          const last = lastRecord as LogRecord;
          const [first, ...rest] = last.message;
          const record: LogRecord = {
            ...last,
            message: ["(", suppressed, ` more times) ${String(first)}`, ...rest],
            rawMessage: `({suppressed} more times) ${typeof last.rawMessage === "string" ? last.rawMessage : last.rawMessage.join("{}")}`,
            properties: { ...last.properties, suppressed },
          };
          for (const sink of sinks) sink(record);
        },
      },
    },
  });
}
