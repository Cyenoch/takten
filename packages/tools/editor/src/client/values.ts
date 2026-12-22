import type { DataValue } from "@takten/commands";
import {
  componentFieldValue,
  own,
  type ComponentRegistry,
  type ComponentType,
  type FieldLabel,
  type JsonObject,
  type JsonValue,
} from "@takten/scene";

import type { DataValueName } from "./editor";
import { t, titleText } from "./messages";

/** Fields that are not written have their default. Null if the component has no such field. */
export const fieldValue = (
  type: ComponentType | undefined,
  values: JsonObject | undefined,
  field: string,
): JsonValue =>
  type ? componentFieldValue(type, values ?? {}, field) : (own(values, field) ?? null);

export const numberText = (value: number, digits: number) => String(Number(value.toFixed(digits)));

/** Only what is small needs more than two digits behind the point. */
const readable = (value: number) => numberText(value, Math.abs(value) < 1 ? 4 : 2);

/** What the interface calls the values of an enum or mask. */
export type ValueTitles = FieldLabel["enumTitles"];

export const valueName = (titles: ValueTitles | undefined, value: string): string =>
  titleText(titles?.get(value), value);

/** A mask: the names that are in it. */
export function flagsText(
  names: readonly string[],
  titles: ValueTitles | undefined,
  on: readonly string[],
): string {
  if (on.length === 0) return t.components.noFlags;
  if (on.length === names.length) return t.components.allFlags;
  return on.map((name) => valueName(titles, name)).join(", ");
}

/** A value as people read it, e.g. `45°` for what is stored in radians. */
export function valueText(component: ComponentType, field: string, value: JsonValue): string {
  const type = component.fields.get(field);
  const label = component.labels.get(field);
  if (typeof value === "number") {
    const angle = type?.kind === "number" && type.angle;
    if (angle) return `${numberText((value * 180) / Math.PI, 2)}°`;
    return readable(value) + (label?.unit ? ` ${label.unit.en}` : "");
  }
  if (typeof value === "boolean") return value ? t.components.on : t.components.off;
  if (type?.kind === "enum") return valueName(label?.enumTitles, String(value));
  if (type?.kind === "flags") {
    const on = String(value).split(" ").filter(Boolean);
    return flagsText(Object.keys(type.values), label?.enumTitles, on);
  }
  if (value === null || value === "") return t.components.noAsset;
  if (typeof value === "string") return value.length > 40 ? `${value.slice(0, 40)}…` : value;
  return String(Object.keys(value).length);
}

/** A single value of a data file as people read it. */
export function dataText({ unit, angle, textOf }: DataValueName, value: DataValue): string {
  if (typeof value === "boolean") return value ? t.components.on : t.components.off;
  if (typeof value !== "number") return textOf?.(String(value)) ?? String(value);
  if (angle) return `${numberText((value * 180) / Math.PI, 2)}°`;
  return readable(value) + (unit ? ` ${unit}` : "");
}

/** What the interface calls a field. The component is only needed where its card is not around. */
export function fieldName(registry: ComponentRegistry, component: string, field: string): string {
  return titleText(registry.get(component)?.labels.get(field)?.title, field);
}

export const componentName = (registry: ComponentRegistry, component: string): string =>
  titleText(registry.get(component)?.title, component);
