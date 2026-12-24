/** Component lists are keyed by id. Only prefab binding declarations use string arrays. */
export type JsonValue = string | number | boolean | null | JsonObject | readonly string[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True for anything a document may hold: JSON without arrays. */
export function isDocumentValue(value: unknown): value is JsonValue {
  if (isObject(value)) return Object.values(value).every(isDocumentValue);
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    Number.isFinite(value)
  );
}

/** Own-property lookup: ids and names come from files, so `"constructor"` must not find anything. */
export function own<T>(
  object: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  return object !== undefined && Object.hasOwn(object, key) ? object[key] : undefined;
}

/** UTF-16 code unit order: the same on every machine, unlike `localeCompare`. */
export function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortedKeys(object: object): string[] {
  return Object.keys(object).sort(compareKeys);
}

/** Keys whose values are not the same object or scalar in both, sorted. */
export function changedKeys(before: JsonObject, after: JsonObject): string[] {
  const [left, right] = [Object.keys(before), Object.keys(after)];
  let changed: string[];
  if (left.length === right.length && left.every((key, i) => key === right[i])) {
    // A copy with another value has the same order. This runs for every edit of a scene, over all its entities.
    const [a, b] = [Object.values(before), Object.values(after)];
    changed = left.filter((_, i) => a[i] !== b[i]);
  } else {
    changed = left.filter((key) => before[key] !== own(after, key));
    for (const key of right) if (!Object.hasOwn(before, key)) changed.push(key);
  }
  return changed.sort(compareKeys);
}

export function jsonEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => v === b[i]);
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
}

/** Sorted keys, 2-space indent, trailing newline. Numbers use the shortest round-trip form. */
export function stringifyCanonical(value: JsonValue): string {
  const write = (v: JsonValue, indent: string): string => {
    if (!isObject(v)) return JSON.stringify(v);
    const keys = sortedKeys(v);
    if (keys.length === 0) return "{}";
    const inner = `${indent}  `;
    const lines = keys.map(
      (k) => `${inner}${JSON.stringify(k)}: ${write(v[k] as JsonValue, inner)}`,
    );
    return `{\n${lines.join(",\n")}\n${indent}}`;
  };
  return `${write(value, "")}\n`;
}
