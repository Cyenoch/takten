import type { LogRecord } from "@logtape/logtape";

import { batchSink, type BatchSink, type BatchSinkOptions } from "./sinks";

/** `wx.getRealtimeLogManager()`, as far as it is used. */
export interface RealtimeLogManager {
  warn(line: string): void;
  error(line: string): void;
}

export interface RealtimeSinkOptions extends BatchSinkOptions {
  /** Properties that may be sent, by name. Only numbers, booleans, texts and the type of errors. Default `["step"]`. */
  readonly fields?: readonly string[];
  /**
   * Whether the message template of a record may be sent, without its values. Default never: a text that somebody built
   * by hand looks like a template, and can hold a login code. Say yes for code that is known to name its values.
   */
  readonly allowText?: (record: LogRecord) => boolean;
  /** False keeps the records until later. The host does not say whether a line arrived. */
  readonly isOnline?: () => boolean;
}

/** The host cuts long lines. */
const MAX_LENGTH = 2000;

function lineOf(
  record: LogRecord,
  fields: readonly string[],
  allowText: (record: LogRecord) => boolean,
): string {
  const { category, rawMessage, properties } = record;
  const line = [category.join(".")];
  if (allowText(record)) {
    line.push(typeof rawMessage === "string" ? rawMessage : rawMessage.join("{}"));
  }
  for (const field of fields) {
    const value = properties[field];
    if (value instanceof Error) line.push(`${field}=${value.name}`);
    else if (["number", "boolean", "string"].includes(typeof value)) {
      line.push(`${field}=${String(value)}`);
    }
  }
  return line.join(" ").slice(0, MAX_LENGTH);
}

/**
 * Sends warnings and errors to the log console of a mini game host. Of each record it sends the category, the properties
 * named in `fields`, and where `allowText` says so the message template without its values: a message can hold a login
 * code or a player's name, and no filter finds them all.
 */
export function realtimeSink(
  manager: RealtimeLogManager,
  {
    fields = ["step"],
    allowText = () => false,
    isOnline = () => true,
    ...options
  }: RealtimeSinkOptions = {},
): BatchSink {
  const batches = batchSink(({ records, dropped }) => {
    if (!isOnline()) throw new Error("offline");
    if (dropped > 0) manager.warn(`${dropped} records were dropped`);
    for (const record of records) {
      const line = lineOf(record, fields, allowText);
      if (record.level === "warning") manager.warn(line);
      else manager.error(line);
    }
  }, options);
  const sink = (record: LogRecord) => {
    if (["warning", "error", "fatal"].includes(record.level)) batches(record);
  };
  return Object.assign(sink, batches);
}
