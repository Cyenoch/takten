import {
  DocumentError,
  isObject,
  jsonPointer,
  own,
  sortedKeys,
  type DocumentIssue,
  type JsonObject,
  type JsonValue,
} from "@takten/scene";

type Path = readonly string[];

function describeValue(raw: unknown): string {
  if (raw === null) return "null";
  if (Array.isArray(raw)) return "an array";
  return typeof raw;
}

/** Collects every problem of one file instead of stopping at the first. */
export class DocReader {
  private readonly issues: DocumentIssue[] = [];

  constructor(private readonly file: string) {}

  fail(path: Path, message: string): void {
    this.issues.push({ file: this.file, path: jsonPointer(path), message });
  }

  section(
    path: Path,
    raw: unknown,
    keys: readonly string[],
    unexpectedMessage?: (key: string) => string,
  ): Section {
    const source = this.object(path, raw);
    for (const key of sortedKeys(source)) {
      if (!keys.includes(key)) {
        this.fail(
          [...path, key],
          unexpectedMessage
            ? unexpectedMessage(key)
            : `unexpected key; expected ${keys.join(", ")}`,
        );
      }
    }
    return new Section(this, path, source);
  }

  trackSection(
    path: Path,
    raw: unknown,
    keys: readonly string[],
    example: string,
  ): Section | undefined {
    if (!isObject(raw)) {
      this.fail(
        path,
        `expected a track object wrapping "keys" (e.g. ${example}), got ${describeValue(raw)}`,
      );
      return undefined;
    }
    if (own(raw, "keys") === undefined) {
      this.fail(path, `track must wrap keyframes inside "keys" (e.g. ${example})`);
      return undefined;
    }
    return this.section(path, raw, keys);
  }

  object(path: Path, raw: unknown): JsonObject {
    if (isObject(raw)) return raw;
    this.fail(path, "expected an object");
    return {};
  }

  /** Throws `DocumentError` if anything failed. */
  finish(): void {
    if (this.issues.length > 0) throw new DocumentError({ issues: this.issues });
  }
}

/** One object of a file. Values equal to their default are left out of `out`, the canonical form. */
export class Section {
  readonly out: Record<string, JsonValue> = {};

  constructor(
    readonly reader: DocReader,
    readonly path: Path,
    readonly source: JsonObject,
  ) {}

  has(key: string): boolean {
    return Object.hasOwn(this.source, key);
  }

  fail(key: string, message: string): void {
    this.reader.fail([...this.path, key], message);
  }

  /** Without a fallback the key is required. */
  number(key: string, fallback?: number, min = -Infinity, max = Infinity): number {
    const value = this.source[key];
    if (value === undefined && fallback !== undefined) return fallback;
    if (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max) {
      return this.put(key, value === 0 ? 0 : value, fallback);
    }
    const range = min === -Infinity ? "" : max === Infinity ? ` >= ${min}` : ` in [${min}, ${max}]`;
    this.fail(key, `expected a number${range}`);
    return fallback ?? 0;
  }

  text(key: string, fallback?: string): string {
    const value = this.source[key];
    if (value === undefined && fallback !== undefined) return fallback;
    if (typeof value === "string" && (value !== "" || fallback === "")) {
      return this.put(key, value, fallback);
    }
    this.fail(key, "expected a name");
    return fallback ?? "";
  }

  flag(key: string): boolean {
    const value = this.source[key];
    if (value === undefined) return false;
    if (typeof value === "boolean") return this.put(key, value, false);
    this.fail(key, "expected true or false");
    return false;
  }

  choice<T extends string>(key: string, names: readonly T[], fallback: T): T {
    const value = this.source[key];
    if (value === undefined) return fallback;
    const name = names.find((n) => n === value);
    if (name !== undefined) return this.put(key, name, fallback);
    this.fail(key, `expected one of ${names.join(", ")}`);
    return fallback;
  }

  /** An object with free keys. Entries for which `visit` returns undefined are left out. */
  map(key: string, visit: (path: Path, id: string, raw: JsonValue) => JsonValue | undefined): void {
    const raw = own(this.source, key);
    if (raw === undefined) return;
    const path = [...this.path, key];
    const source = this.reader.object(path, raw);
    const out: Record<string, JsonValue> = {};
    for (const id of sortedKeys(source)) {
      const value = visit([...path, id], id, source[id] as JsonValue);
      if (value !== undefined) out[id] = value;
    }
    if (Object.keys(out).length > 0) this.out[key] = out;
  }

  /** `keys`: an object from times in seconds to values. */
  timeline(
    visit: (path: Path, raw: JsonValue) => JsonValue | undefined,
    example = '{ "0": 1 }',
  ): void {
    const rawKeys = own(this.source, "keys");
    if (rawKeys === undefined) {
      this.fail("keys", `expected at least one keyframe (e.g. { "keys": ${example} })`);
      return;
    }
    if (!isObject(rawKeys)) {
      this.fail(
        "keys",
        `expected an object mapping time in seconds to keyframes (e.g. ${example}), got ${describeValue(rawKeys)}`,
      );
      return;
    }
    if (Object.keys(rawKeys).length === 0) {
      this.fail("keys", `expected at least one keyframe (e.g. ${example})`);
      return;
    }
    this.map("keys", (path, time, raw) => {
      const seconds = Number(time);
      if (!(seconds >= 0 && seconds < Infinity) || String(seconds) !== time) {
        this.reader.fail(path, `expected a time in seconds such as "0.25"`);
      }
      return visit(path, raw);
    });
  }

  private put<T extends JsonValue>(key: string, value: T, fallback: T | undefined): T {
    if (value !== fallback) this.out[key] = value;
    return value;
  }
}
