import { isObject, own, sortedKeys, type JsonObject, type JsonValue } from "./json";
import type { ListFieldType, Migration } from "./registry";

/** The zero-based slot of an explicit scalar or point coordinate key. */
export function fixedArrayIndex(key: string): number | undefined {
  const slot = /^slot-(0|[1-9]\d*)$/.exec(key);
  if (slot) return Number(slot[1]);
  const point = /^p(0|[1-9]\d*)([xy])$/.exec(key);
  return point ? 2 * Number(point[1]) + Number(point[2] === "y") : undefined;
}

/** Positional gaps are default slots. Ordinary item IDs must provide complete groups. */
export function derivedCount(
  entries: ReturnType<typeof fixedArrayEntries>,
  size: number,
): number | string {
  if (typeof entries === "string") return entries;
  if (entries.length % size && fixedArrayIndex(entries[0]![0]) === undefined) {
    return `expected groups of ${size} items, got ${entries.length}`;
  }
  return Math.ceil(entries.length / size);
}

/** Drop a redundant old count. Preserve implicit trailing zero slots in a full positional list.
 * A count that cannot be justified locally stays visible to the permission diagnostic. */
export const migrateListCounts: Migration = (fields, type, mode) => {
  const next = { ...fields };
  for (const [key, { countOf }] of type.labels) {
    const count = own(fields, key);
    if (!countOf || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
      continue;
    const { field, size } = countOf;
    const list = type.fields.get(field);
    const items = own(fields, field) ?? {};
    if (list?.kind !== "list" || !isObject(items) || count * size > list.capacity) continue;
    const actual = derivedCount(fixedArrayEntries(list, items), size);
    if (typeof actual === "string" || actual > count) continue;
    if (
      mode === "override" &&
      (!Object.hasOwn(fields, field) || Object.values(items).includes(null))
    )
      continue;
    if (count > actual) {
      if (mode === "override" || Object.keys(items).some((id) => fixedArrayIndex(id) === undefined))
        continue;
      next[field] = { ...items, [`slot-${count * size - 1}`]: list.item.default };
    }
    delete next[key];
  }
  return next;
};

/** Entries in storage order, including default values for positional gaps, or a layout diagnostic. */
export function fixedArrayEntries(
  type: ListFieldType,
  items: JsonObject,
  minimumLength = 0,
): [string, JsonValue][] | string {
  const keys = sortedKeys(items);
  const positions = keys.map(fixedArrayIndex);
  if (keys.length > 0 && positions.every((index) => index === undefined)) {
    if (keys.length > type.capacity) {
      return `holds ${keys.length} items, at most ${type.capacity} fit`;
    }
    return keys.map((key) => [key, items[key] as JsonValue]);
  }
  const entries: [string, JsonValue][] = [];
  for (const [i, key] of keys.entries()) {
    const index = positions[i];
    if (index === undefined) return `cannot mix positional keys with item ID "${key}"`;
    if (index >= type.capacity) return `"${key}" is outside the ${type.capacity} available slots`;
    if (entries[index]) return `"${key}" and "${entries[index][0]}" name the same slot`;
    entries[index] = [key, items[key] as JsonValue];
  }
  for (let i = 0; i < Math.max(entries.length, Math.min(minimumLength, type.capacity)); i++) {
    entries[i] ??= [`slot-${i}`, type.item.default];
  }
  return entries;
}
