/** Keys from the top of a file; a number is the index in a list. */
export type DataPath = readonly (string | number)[];

const pathText = (path: DataPath): string =>
  path.reduce<string>((text, key) => {
    if (typeof key === "number") return `${text}[${key}]`;
    return text === "" ? key : `${text}.${key}`;
  }, "");

/** A file has something wrong at `path`. The message names the file and the place, `reason` does not. */
export class DataError extends Error {
  constructor(
    source: string,
    readonly path: DataPath,
    readonly reason: string,
  ) {
    super(`${path.length === 0 ? source : `${source} ${pathText(path)}`}: ${reason}`);
    this.name = "DataError";
  }
}

/**
 * Reads a parsed JSON file field by field. Every error names the place, e.g.
 * `"sparks.particle.json" speed.min: expected a number`.
 */
export class DataReader {
  constructor(
    readonly value: unknown,
    /** The file, for error messages. */
    private readonly source: string,
    private readonly path: DataPath = [],
  ) {}

  fail(message: string): never {
    throw new DataError(this.source, this.path, message);
  }

  /** Checks that this is an object without any other keys, so a misspelt one is an error. */
  only(...keys: readonly string[]): this {
    const unknown = Object.keys(this.object()).find((key) => !keys.includes(key));
    if (unknown !== undefined) this.fail(`unknown field "${unknown}"; known: ${keys.join(", ")}`);
    return this;
  }

  has(key: string): boolean {
    const obj = this.object();
    return Object.hasOwn(obj, key) && obj[key] !== undefined;
  }

  at(key: string): DataReader {
    const obj = this.object();
    return new DataReader(Object.hasOwn(obj, key) ? obj[key] : undefined, this.source, [
      ...this.path,
      key,
    ]);
  }

  /** Reads `key`, or gives `fallback` when it is left out. */
  optional<T, F>(key: string, read: (r: DataReader) => T, fallback: F): T | F {
    return this.has(key) ? read(this.at(key)) : fallback;
  }

  list(): DataReader[] {
    return this.entries().map((_, i) => this.item(i));
  }

  /**
   * One entry of a list. For long lists, where a reader for each entry takes too much memory: go over `value` and make
   * one only for an entry that is wrong.
   */
  item(index: number): DataReader {
    return new DataReader(this.entries()[index], this.source, [...this.path, index]);
  }

  number(min = -Infinity, max = Infinity): number {
    const v = this.value;
    if (typeof v !== "number" || !Number.isFinite(v)) return this.fail("expected a number");
    if (v < min || v > max) this.fail(`expected a number from ${min} to ${max}, got ${v}`);
    return v;
  }

  integer(min = -Infinity, max = Infinity): number {
    const v = this.number(min, max);
    return Number.isInteger(v) ? v : this.fail(`expected a whole number, got ${v}`);
  }

  boolean(): boolean {
    return typeof this.value === "boolean" ? this.value : this.fail("expected true or false");
  }

  string(): string {
    return typeof this.value === "string" ? this.value : this.fail("expected a string");
  }

  oneOf<const T extends string>(values: readonly T[]): T {
    const found = values.find((v) => v === this.value);
    return found ?? this.fail(`expected one of ${values.join(", ")}`);
  }

  /** Runs `parse` on the string here and adds the place to its error. */
  parsed<T>(parse: (text: string) => T): T {
    const text = this.string();
    try {
      return parse(text);
    } catch (cause) {
      return this.fail(cause instanceof Error ? cause.message : String(cause));
    }
  }

  private entries(): readonly unknown[] {
    return Array.isArray(this.value) ? this.value : this.fail("expected a list");
  }

  private object(): Readonly<Record<string, unknown>> {
    const v = this.value;
    if (typeof v !== "object" || v === null || Array.isArray(v)) this.fail("expected an object");
    return v as Readonly<Record<string, unknown>>;
  }
}
