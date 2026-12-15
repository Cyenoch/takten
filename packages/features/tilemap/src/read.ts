import type { DataReader } from "@takten/assets";

type Reader<T> = (r: DataReader) => T;

/** Reads an object field by field. Other fields are errors; a reader that gives undefined leaves its field out. */
export function readObject<T extends object>(
  r: DataReader,
  readers: { readonly [K in keyof T]-?: Reader<T[K] | undefined> },
  required: readonly (keyof T & string)[],
): T {
  const keys = Object.keys(readers) as (keyof T & string)[];
  r.only(...keys);
  const out: Partial<T> = {};
  for (const key of keys) {
    if (!required.includes(key) && !r.has(key)) continue;
    const value = readers[key](r.at(key));
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

/** Leaves the default value out, so that equal documents are equal text. */
export const unless =
  <T>(fallback: T, read: Reader<T>): Reader<T | undefined> =>
  (r) => {
    const value = read(r);
    return JSON.stringify(value) === JSON.stringify(fallback) ? undefined : value;
  };

export function readRecord<T>(
  r: DataReader,
  read: (r: DataReader, key: string) => T,
): Readonly<Record<string, T>> {
  // Fails unless it is an object.
  r.has("");
  return Object.fromEntries(
    Object.keys(r.value as object).map((key) => [key, read(r.at(key), key)]),
  );
}

/** An empty one is left out. */
export const optionalRecord =
  <T>(read: (r: DataReader, key: string) => T): Reader<Readonly<Record<string, T>> | undefined> =>
  (r) => {
    const record = readRecord(r, read);
    return Object.keys(record).length === 0 ? undefined : record;
  };

export const readNumber: Reader<number> = (r) => r.number();
export const readBoolean: Reader<boolean> = (r) => r.boolean();

/** `"column,row"` and similar keys. */
export function parsePair(key: string): readonly [number, number] | undefined {
  const m = /^(-?\d+),(-?\d+)$/.exec(key);
  const pair = m && ([Number(m[1]), Number(m[2])] as const);
  // "01,2" would be a second name for "1,2".
  return pair && `${pair[0]},${pair[1]}` === key ? pair : undefined;
}

export const readPair =
  (read: Reader<number>): Reader<readonly [number, number]> =>
  (r) => {
    const items = r.list();
    if (items.length !== 2) r.fail(`expected two numbers, got ${items.length}`);
    return [read(items[0] as DataReader), read(items[1] as DataReader)];
  };
