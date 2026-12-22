import {
  fixedArrayEntries,
  fixedArrayIndex,
  isObject,
  type ComponentType,
  type JsonValue,
  type ListFieldType,
} from "@takten/scene";

/** A list without these items. */
export function withoutItems(
  type: ListFieldType,
  list: JsonValue,
  ids: readonly string[],
  length = 0,
): JsonValue {
  if (!isObject(list)) return list;
  const entries = fixedArrayEntries(type, list, length);
  if (typeof entries === "string") throw new Error(entries);
  const kept = entries.filter(([id]) => !ids.includes(id));
  return Object.fromEntries(
    fixedArrayIndex(entries[0]?.[0] ?? "") === undefined
      ? kept
      : kept.map(([, value], index) => [`slot-${index}`, value]),
  );
}

/** A sparse positional group can end with default slots. */
export function countedLength(
  type: ComponentType,
  field: string,
  value: (field: string) => JsonValue,
): number {
  for (const [count, { countOf }] of type.labels) {
    if (countOf?.field === field) return Number(value(count)) * countOf.size;
  }
  return 0;
}
