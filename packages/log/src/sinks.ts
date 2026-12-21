import {
  getConsoleSink,
  getTextFormatter,
  type ConsoleSinkOptions,
  type LogRecord,
  type Sink,
} from "@logtape/logtape";

const formatText = getTextFormatter({ timestamp: "time", value: "bare" });

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    const ancestors: object[] = [];
    try {
      return (
        JSON.stringify(value, function (this: unknown, _key, current: unknown) {
          if (typeof current === "bigint") return `${current}n`;
          if (typeof current !== "object" || current === null) return current;
          while (ancestors.length > 0 && ancestors.at(-1) !== this) ancestors.pop();
          if (ancestors.includes(current)) return "[Circular]";
          ancestors.push(current);
          return current;
        }) ?? String(value)
      );
    } catch {
      return String(value);
    }
  }
}

/** The stack with its causes as text, because consoles on phones print error objects as `{}`. */
function describeError(error: Error, depth = 0): string {
  const { name, message, stack = "", cause } = error;
  // Only V8 and Bun repeat the message in the stack.
  const lines = [stack.includes(message) ? stack || name : `${name}: ${message}\n${stack}`];
  const errors = "errors" in error && Array.isArray(error.errors) ? error.errors : [];
  for (const inner of cause === undefined ? errors : [cause, ...errors]) {
    if (depth >= 5) break;
    const text = inner instanceof Error ? describeError(inner, depth + 1) : safeStringify(inner);
    lines.push(`Caused by: ${text}`);
  }
  return lines.join("\n").trimEnd();
}

/**
 * Plain text, then the properties the text does not show, then the errors. No `%c` styles: only browser
 * developer tools render them, terminals and consoles on phones do not.
 */
function formatForConsole(record: LogRecord): readonly unknown[] {
  const text = formatText({
    ...record,
    message: record.message.map((part) => (part instanceof Error ? String(part) : part)),
  });
  const rawMessage = typeof record.rawMessage === "string" ? record.rawMessage : "";
  const rest: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const [key, value] of Object.entries(record.properties)) {
    if (value instanceof Error) {
      errors.push(`\n${describeError(value)}`);
      // Such as the `code` of a system error.
      const own = Object.entries(value).filter(([name]) => name !== "errors");
      if (own.length > 0) rest[key] = Object.fromEntries(own);
    } else if (!rawMessage.includes(`{${key}}`)) rest[key] = value;
  }
  const shown = rawMessage === "{*}" || Object.keys(rest).length === 0;
  return [text.trimEnd(), ...(shown ? [] : [rest]), ...errors];
}

export type ConsoleLike = ConsoleSinkOptions["console"] | object;

/** LogTape's console sink with a format that is readable on every host. */
export function consoleSink(
  options: Omit<ConsoleSinkOptions, "console"> & { readonly console?: ConsoleLike } = {},
): Sink {
  return getConsoleSink({
    formatter: formatForConsole,
    console,
    ...(options as ConsoleSinkOptions),
  });
}

export interface RingSink extends Sink {
  /** The kept records, oldest first. */
  records(): readonly LogRecord[];
  /** Calls `fn` with every new record, while the caller is still logging it. Returns how to stop. */
  subscribe(fn: (record: LogRecord) => void): () => void;
  clear(): void;
}

/** Keeps the last `capacity` records in memory, for overlays, the editor's console and crash reports. */
export function ringSink(capacity = 500): RingSink {
  let kept: LogRecord[] = [];
  const subscribers = new Set<(record: LogRecord) => void>();
  const sink = (record: LogRecord) => {
    kept.push(record);
    if (kept.length > capacity) kept.shift();
    for (const fn of subscribers) fn(record);
  };
  return Object.assign(sink, {
    records: () => [...kept],
    subscribe(fn: (record: LogRecord) => void) {
      subscribers.add(fn);
      return () => void subscribers.delete(fn);
    },
    clear() {
      kept = [];
    },
  });
}

export interface LogBatch {
  readonly records: readonly LogRecord[];
  /** Records lost since the last batch that arrived, because too many were waiting. */
  readonly dropped: number;
}

export interface BatchSinkOptions {
  /** Records that may wait; beyond it the oldest are dropped. Default 500. */
  readonly capacity?: number;
  /** Sends as soon as this many wait. Default 50. */
  readonly batchSize?: number;
  /** Otherwise sends this long after the first one. Also the pause after a failure. Default 5000. */
  readonly intervalMs?: number;
}

export interface BatchSink extends Sink {
  /** Sends what is waiting now, e.g. when the app goes to the background. */
  flush(): void;
}

// Old hosts have no Symbol.dispose; LogTape falls back to the same symbol.
const dispose: typeof Symbol.dispose = Symbol.dispose ?? Symbol.for("Symbol.dispose");

/**
 * Hands records in batches to `send`, one batch at a time. If `send` throws or rejects, the batch waits for
 * the next try, so it should only do that when trying again can help.
 */
export function batchSink(
  send: (batch: LogBatch) => void | Promise<void>,
  { capacity = 500, batchSize = 50, intervalMs = 5000 }: BatchSinkOptions = {},
): BatchSink {
  let waiting: LogRecord[] = [];
  let dropped = 0;
  let sending = false;
  let failed = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const trim = () => {
    const excess = waiting.length - capacity;
    if (excess <= 0) return;
    waiting.splice(0, excess);
    dropped += excess;
  };
  const schedule = () => {
    if (!disposed) timer ??= setTimeout(flush, intervalMs);
  };
  const flush = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!sending && waiting.length > 0) void sendNext();
  };
  const sendNext = async () => {
    const batch: LogBatch = { records: waiting.splice(0, batchSize), dropped };
    dropped = 0;
    sending = true;
    try {
      await send(batch);
      failed = false;
    } catch {
      failed = true;
      waiting = [...batch.records, ...waiting];
      dropped += batch.dropped;
      trim();
    }
    sending = false;
    if (!failed && waiting.length >= batchSize) flush();
    else if (waiting.length > 0) schedule();
  };

  const sink = (record: LogRecord) => {
    // LogTape also disposes of sinks that stay in use: when a level changes, and when a page is hidden.
    disposed = false;
    waiting.push(record);
    trim();
    if (sending) return;
    if (waiting.length >= batchSize && !failed) flush();
    else schedule();
  };
  return Object.assign(sink, {
    flush,
    [dispose]() {
      disposed = true;
      flush();
    },
  });
}
