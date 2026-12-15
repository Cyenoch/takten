import { configureLogging, consoleSink, logger, type LogLevel, type LogRecord } from "@takten/log";

import { t } from "../messages";
import { Store } from "../store";

/** Which of the programs in this page has logged it. */
export type LogPlace = "editor" | "edit" | "play";

/** True for `error` and `fatal` log levels. */
export const isErrorLevel = (level: LogLevel): boolean => level === "error" || level === "fatal";

/** Counts active (non-past) error/fatal log entries, optionally scoped to one `place`. */
export function countActiveErrors(entries: readonly LogEntry[], place?: LogPlace): number {
  let count = 0;
  for (const entry of entries) {
    if (
      !entry.past &&
      isErrorLevel(entry.record.level) &&
      (place === undefined || entry.place === place)
    ) {
      count++;
    }
  }
  return count;
}

export interface LogEntry {
  readonly id: number;
  readonly record: LogRecord;
  readonly place: LogPlace;
  /** Of the error it is about, else of the call that logged it. */
  readonly stack: string;
  /** How often it came in a row. */
  readonly count: number;
  /** The program that logged it has started again since then. */
  readonly past: boolean;
  /** Rewound past this step and continued another way in the same run. */
  readonly rewound: boolean;
}

export interface PlayRange {
  readonly first: number;
  readonly end: number;
}

/**
 * Counted like the steps of the play bar and the performance panel: the first step is 1. The log has the index.
 * Null for what was not logged in a step.
 */
export function stepOf({ record }: LogEntry): number | null {
  const index = record.properties["step"];
  return typeof index === "number" && Number.isInteger(index) ? index + 1 : null;
}

/** Where the current run goes when this entry's step is clicked, or null if it can't. */
export function canJumpToStep(entry: LogEntry, range: PlayRange | null): number | null {
  if (!range || entry.place !== "play" || entry.past || entry.rewound) return null;
  const step = stepOf(entry);
  if (step === null || step <= range.first || step > range.end + 1) return null;
  // A step that threw was never done. The run ends before it.
  return Math.min(step, range.end);
}

/** Drops expanded entry ids that have aged out of `entries`, returning the same set when unchanged. */
export function pruneExpanded(
  expanded: ReadonlySet<number>,
  entries: readonly Pick<LogEntry, "id">[],
): ReadonlySet<number> {
  if (expanded.size === 0) return expanded;
  const kept = new Set<number>();
  for (const { id } of entries) {
    if (expanded.has(id)) kept.add(id);
  }
  return kept.size === expanded.size ? expanded : kept;
}

const safeString = (value: unknown): string => {
  try {
    return String(value);
  } catch {
    return "[Unserializable]";
  }
};

export function textOf(value: unknown): string {
  if (value instanceof Error) return safeString(value);
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value !== "object" || value === null) return safeString(value);
  try {
    const ancestors: object[] = [];
    const serialized = JSON.stringify(value, function (_key, current) {
      if (typeof current === "bigint") return `${current}n`;
      if (typeof current !== "object" || current === null) return current;
      if (ancestors.length > 0) {
        while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
          ancestors.pop();
        }
        if (ancestors.includes(current)) return "[Circular]";
      }
      ancestors.push(current);
      return current;
    });
    return serialized ?? safeString(value);
  } catch {
    return safeString(value);
  }
}

const hasMessagePart = (part: unknown): boolean =>
  part !== undefined && part !== null && (typeof part !== "string" || part.trim().length > 0);

const placeholderNames = (rawMessage: LogRecord["rawMessage"]): readonly string[] => {
  if (typeof rawMessage !== "string") return [];
  return [...rawMessage.matchAll(/\{\{|\{([^}]*)\}/g)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1].trim()],
  );
};

const resolveUndefinedPlaceholder = (
  name: string | undefined,
  properties: Record<string, unknown>,
): string | undefined => {
  if (!name) return undefined;
  const rootKey = name.split(/[.?[\]]/)[0] ?? "";
  if (!rootKey) return undefined;
  const target = properties[rootKey];
  if (!(target instanceof Error)) return undefined;
  if (name === rootKey) return safeString(target);
  if (name === `${rootKey}.message`) return target.message || safeString(target);
  return undefined;
};

export function rawMessageOf({ message, rawMessage, properties }: LogRecord): string {
  const names = placeholderNames(rawMessage);
  const parts = message.map((part, i) => {
    if (i % 2 === 1 && part === undefined) {
      const resolved = resolveUndefinedPlaceholder(names[(i - 1) / 2], properties);
      if (resolved !== undefined) return resolved;
    }
    return part;
  });
  if (parts.some(hasMessagePart)) return parts.map(textOf).join("");
  // Fallback when an Error subclass with a prototype getter `message` (e.g. Schema.TaggedError)
  // was passed directly to LogTape's `log.error(err)`, leaving `message` as `[undefined]`.
  for (const value of Object.values(properties)) {
    if (value instanceof Error) return safeString(value);
  }
  return "";
}

/** The file that an error of the assets is about. */
export const missingFile = (record: LogRecord): string | null =>
  /\[assets\] \w+ "([^"]+)" failed to load/.exec(rawMessageOf(record))?.[1] ?? null;

/** The one fault that people make all the time is in their language; what went wrong in detail is below it. */
export function messageOf(record: LogRecord): string {
  const file = missingFile(record);
  return file === null ? rawMessageOf(record) : t.console.notLoaded(file);
}

const repeats = (a: LogEntry, b: LogEntry): boolean =>
  a.past === b.past &&
  a.rewound === b.rewound &&
  a.stack === b.stack &&
  a.place === b.place &&
  a.record.level === b.record.level &&
  rawMessageOf(a.record) === rawMessageOf(b.record);

const CAPACITY = 10_000;
const SHOW_EVERY = 100;
const OWN = new Set(["editor", "session"]);

const firstError = ({ message, properties }: LogRecord): Error | undefined =>
  [...message, ...Object.values(properties)].find((value) => value instanceof Error);

/** What everything in this page has logged. */
export class ConsoleLog {
  readonly state = new Store<{ readonly entries: readonly LogEntry[] }>({ entries: [] });
  private pending: LogEntry[] = [];
  private pendingHead = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextId = 1;
  private place: LogPlace | null = null;
  /** The game of the play mode runs, or is starting. */
  playing = false;

  /** Number of buffered log entries waiting for the next flush. */
  get pendingCount(): number {
    return this.pending.length;
  }

  /** Again after a game was set up, because that may have configured the log for itself. */
  configure(): void {
    configureLogging({ level: "debug", sinks: [consoleSink(), this.add] });
  }

  /** Errors that nobody has caught. Returns a stop function that detaches both listeners. */
  listen(): () => void {
    const log = logger("editor");
    const onError = ({ error, message }: ErrorEvent) => {
      log.error("{error}", { error: (error as unknown) ?? message });
    };
    const onRejection = ({ reason }: PromiseRejectionEvent) => {
      log.error("{error}", { error: reason as unknown });
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
      if (this.timer !== null) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    };
  }

  /** Attributes what `work` logs to the edit view, also while the game runs. */
  inEditView(work: () => void): void {
    this.place = "edit";
    try {
      work();
    } finally {
      this.place = null;
    }
  }

  /** What it logged until now says nothing about how it is from now on. */
  restarts(place: LogPlace): void {
    this.flush();
    this.state.set({
      entries: this.state.state.entries.map((entry) =>
        entry.place === place && !entry.past ? { ...entry, past: true } : entry,
      ),
    });
  }

  /** Steps from `step` onwards were replaced by a new recording and cannot be jumped to. */
  rewinds(step: number): void {
    this.flush();
    this.state.set({
      entries: this.state.state.entries.map((entry) => {
        if (entry.place !== "play" || entry.past || entry.rewound) return entry;
        const at = entry.record.properties["step"];
        return typeof at === "number" && at >= step ? { ...entry, rewound: true } : entry;
      }),
    });
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = [];
    this.pendingHead = 0;
    this.state.set({ entries: [] });
  }

  /** Flushes any buffered log entries into `state`. */
  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.commitPending();
  }

  private readonly add = (record: LogRecord): void => {
    const [root, name = ""] = record.category;
    const own = root === "engine" && OWN.has(name);
    const place = this.place ?? (own ? "editor" : this.playing ? "play" : "edit");
    const stack = (firstError(record) ?? new Error()).stack ?? "";
    const entry: LogEntry = {
      id: this.nextId++,
      record,
      place,
      stack,
      count: 1,
      past: false,
      rewound: false,
    };
    const count = this.pending.length;
    const tailIndex = count === 0 ? -1 : (this.pendingHead + count - 1) % count;
    const last = tailIndex >= 0 ? this.pending[tailIndex] : undefined;
    if (!last || !repeats(last, entry)) {
      if (count < CAPACITY) {
        this.pending.push(entry);
      } else {
        // Ring overwrite keeps `pending` strictly bounded to CAPACITY in O(1) time.
        this.pending[this.pendingHead] = entry;
        this.pendingHead = (this.pendingHead + 1) % CAPACITY;
      }
    } else {
      // Keep the newest record because it has the newest step.
      this.pending[tailIndex] = { ...entry, id: last.id, count: last.count + 1 };
    }
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.commitPending();
      }, SHOW_EVERY);
    }
  };

  private commitPending(): void {
    if (this.pending.length === 0) return;
    const batch =
      this.pendingHead === 0
        ? this.pending
        : [...this.pending.slice(this.pendingHead), ...this.pending.slice(0, this.pendingHead)];
    this.pending = [];
    this.pendingHead = 0;
    const entries = [...this.state.state.entries];
    for (const entry of batch) {
      const last = entries.at(-1);
      if (!last || !repeats(last, entry)) entries.push(entry);
      else entries[entries.length - 1] = { ...entry, id: last.id, count: last.count + entry.count };
    }
    this.state.set({ entries: entries.slice(-CAPACITY) });
  }
}
