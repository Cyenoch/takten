import type { LogRecord } from "@logtape/logtape";

const REDACTED = "[redacted]";

/** Matched against property names at every depth, and against the placeholders of the message. */
const PRIVATE_FIELDS: readonly RegExp[] = [
  /token/i,
  /passw(?:or)?d/i,
  /(?:open|union)[\s_-]?id/i,
  /session[\s_-]?key/i,
  /phone/i,
  /e-?mail/i,
];

// A record may mention the App or a whole asset table; sinks that keep records must stay small.
const MAX_DEPTH = 6;
const MAX_ITEMS = 100;
const MAX_OBJECTS = 500;
const MAX_TEXT = 10_000;

function isTypedArray(value: object): value is Uint8Array {
  return ArrayBuffer.isView(value) && !(value instanceof DataView);
}

/** The names inside `{}` in a message template, in order, skipping the escapes LogTape skips. */
function placeholders(template: string): string[] {
  return [...template.matchAll(/\{\{|\{([^}]*)\}/g)].flatMap((m) =>
    m[1] === undefined ? [] : [m[1].trim()],
  );
}

/**
 * Returns a function that copies a record without private fields. The copy also freezes the values: callers
 * pass pooled events and live state, while sinks may keep a record for minutes.
 */
export function createCleaner(
  extraFields: readonly RegExp[],
): (record: LogRecord, step: number | undefined) => LogRecord {
  const fields = [...PRIVATE_FIELDS, ...extraFields];
  // `search` ignores `lastIndex`, so patterns with the g flag work too.
  const isPrivate = (name: string) => fields.some((field) => name.search(field) >= 0);
  const isPrivatePath = (path: string) => path.split(/[.?[\]"']+/).some(isPrivate);

  return (record, step) => {
    const copies = new Map<object, unknown>();

    const copyFields = (
      entries: Iterable<readonly [unknown, unknown]>,
      target: Record<string, unknown>,
      depth: number,
    ) => {
      let count = 0;
      for (const [key, value] of entries) {
        if (count++ >= MAX_ITEMS) {
          target["…"] = "more";
          break;
        }
        const name = String(key);
        target[name] = isPrivate(name) ? REDACTED : copy(value, depth + 1);
      }
      return target;
    };

    const copyError = (error: Error, depth: number): Error => {
      // Not `new Error`: Bun prints where an error was constructed, whatever its stack says.
      const result = Object.create(Error.prototype) as Error;
      copies.set(error, result);
      const keep = (key: string, value: unknown) =>
        Object.defineProperty(result, key, { value, configurable: true, writable: true });
      keep("name", error.name);
      keep("message", copy(error.message, depth));
      keep("stack", copy(error.stack, depth));
      if (error.cause !== undefined) keep("cause", copy(error.cause, depth + 1));
      const own = Object.entries(error).filter(([key]) => !(key in result));
      // Not enumerable in an AggregateError, but JSON needs it to be.
      if ("errors" in error && !Object.keys(error).includes("errors")) {
        own.push(["errors", error.errors]);
      }
      copyFields(own, result as unknown as Record<string, unknown>, depth);
      return result;
    };

    const copy = (value: unknown, depth: number): unknown => {
      if (typeof value === "string") {
        return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
      }
      // JSON has no bigint, and sinks that send records need JSON.
      if (typeof value === "bigint") return `${value}n`;
      if (typeof value !== "object" || value === null) return value;
      const known = copies.get(value);
      if (known !== undefined) return known;
      if (depth > MAX_DEPTH || copies.size >= MAX_OBJECTS) return "[…]";
      if (value instanceof Error) return copyError(value, depth);
      if (value instanceof Date) return new Date(value);
      if (value instanceof Map) {
        const result = {};
        copies.set(value, result);
        return copyFields(value, result, depth);
      }
      // Only built-in collections: iterating a generator would consume it.
      if (Array.isArray(value) || value instanceof Set || isTypedArray(value)) {
        const result: unknown[] = [];
        copies.set(value, result);
        for (const item of value) {
          if (result.length >= MAX_ITEMS) {
            result.push("…");
            break;
          }
          result.push(copy(item, depth + 1));
        }
        return result;
      }
      const result = {};
      copies.set(value, result);
      return copyFields(Object.entries(value), result, depth);
    };

    // LogTape reports a failing sink together with the original record, whose message is already rendered.
    const { record: _, ...safe } = record.properties;
    const source = record.category[0] === "logtape" ? safe : record.properties;
    const properties = copy(source, 0) as Record<string, unknown>;
    const { rawMessage } = record;
    const names = typeof rawMessage === "string" ? placeholders(rawMessage) : [];
    return {
      ...record,
      message: record.message.map((part, i) => {
        if (i % 2 === 0) return part;
        return isPrivatePath(names[(i - 1) / 2] ?? "") ? REDACTED : copy(part, 1);
      }),
      properties: step === undefined ? properties : { step, ...properties },
    };
  };
}
