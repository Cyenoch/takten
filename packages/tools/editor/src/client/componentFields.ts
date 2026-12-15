import {
  fixedArrayEntries,
  fixedArrayIndex,
  isObject,
  own,
  type ComponentType,
  type JsonValue,
  type ListFieldType,
} from "@takten/scene";

/** With the fields that count the items of the lists among them. */
export function withCounts(
  type: ComponentType,
  values: Readonly<Record<string, JsonValue>>,
): Readonly<Record<string, JsonValue>> {
  const fields: Record<string, JsonValue> = { ...values };
  for (const [count, { countOf }] of type.labels) {
    const list = countOf && own(values, countOf.field);
    if (countOf && isObject(list)) {
      const field = type.fields.get(countOf.field);
      if (field?.kind !== "list") continue;
      const entries = fixedArrayEntries(field, list);
      if (typeof entries === "string") continue;
      const rows = entries.length / countOf.size;
      fields[count] =
        fixedArrayIndex(entries[0]?.[0] ?? "") === undefined ? Math.floor(rows) : Math.ceil(rows);
    }
  }
  return fields;
}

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

/** The authored count can include trailing default slots. */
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
