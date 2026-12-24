import {
  fieldWriteError,
  isObject,
  isOmittable,
  jsonEqual,
  jsonPointer,
  mapComponentReferences,
  normalizeField,
  own,
  unknownNames,
  type ComponentType,
  type DocumentIssue,
  type FieldType,
  type EntityDomain,
  type JsonObject,
  type JsonValue,
} from "@takten/scene";

import type { Draft } from "./draft";
import { CommandError } from "./errors";
import { targetEntity, type Target } from "./locate";

export type FieldValues = Readonly<Record<string, unknown>>;

export function componentType(draft: Draft, name: string): ComponentType {
  const type = draft.registry.get(name);
  if (!type)
    throw new CommandError({
      code: "UNKNOWN_COMPONENT",
      message: `there is no component "${name}"`,
    });
  return type;
}

/** Checks values written by a command, including that the entities they refer to exist. */
export function checkFields(
  draft: Draft,
  file: string,
  path: readonly string[],
  type: ComponentType,
  values: FieldValues,
): JsonObject {
  const issues: DocumentIssue[] = [];
  const out: Record<string, JsonValue> = {};
  const { entities, instances } = draft.resolve(file);
  const fail = (keys: readonly string[], message: string) =>
    issues.push({ file, path: jsonPointer([...path, ...keys]), message });
  for (const [name, value] of Object.entries(values)) {
    const field = type.fields.get(name);
    const denied = fieldWriteError(type, name, "source");
    if (denied || !field) {
      fail([name], denied ?? `${type.name} has no field "${name}"`);
      continue;
    }
    const checked = normalizeField(field, value, "full", (message, item) =>
      fail(item === undefined ? [name] : [name, item], message),
    );
    if (checked === undefined) continue;
    const unknown = unknownNames(field, checked);
    if (unknown.length > 0) fail([name], `there is no ${unknown.map((n) => `"${n}"`).join(", ")}`);
    out[name] = checked;
  }
  mapComponentReferences(draft.registry, type.name, out, (id, field) => {
    if (!entities.has(id) && !instances.has(id)) fail([field], `no entity "${id}"`);
    return id;
  });
  if (issues.length > 0) {
    throw new CommandError({
      code: "INVALID_INPUT",
      message: issues.map((i) => i.message).join("; "),
      issues,
    });
  }
  return out;
}

/** Path of a component this document stores in full, or null if it is inherited from a prefab. */
export function ownComponentPath(
  draft: Draft,
  file: string,
  { at, prefix }: Target,
  component: string,
): string[] | null {
  if (at.kind === "own") return [...at.path, ...prefix, component];
  const path = [...at.layer, "added", at.key, ...prefix, component];
  return draft.get(file, path) === undefined ? null : path;
}

/** What an override has to store so that `inherited` becomes `value`; undefined if they are equal. */
function overrideFor(
  field: FieldType,
  inherited: JsonValue,
  value: JsonValue,
): JsonValue | undefined {
  if (jsonEqual(inherited, value)) return undefined;
  if (field.kind !== "list" || !isObject(inherited) || !isObject(value)) return value;
  const items: Record<string, JsonValue> = {};
  for (const id of Object.keys(inherited)) if (!Object.hasOwn(value, id)) items[id] = null;
  for (const [id, item] of Object.entries(value)) {
    if (!jsonEqual(own(inherited, id), item)) items[id] = item;
  }
  return items;
}

/** Gives fields of an existing component new values; an inherited one gets overrides. */
export function setFields(
  draft: Draft,
  file: string,
  id: string,
  component: string,
  values: FieldValues,
  domain?: EntityDomain,
): void {
  const type = componentType(draft, component);
  const target = targetEntity(draft, file, id, domain);
  const { entity, at } = target;
  if (!own(entity.components, component)) {
    throw new CommandError({
      code: "COMPONENT_NOT_FOUND",
      message: `"${entity.id}" in ${file} has no ${component}`,
    });
  }
  const ownPath = ownComponentPath(draft, file, target, component);
  const path =
    ownPath ??
    (at.kind === "inherited"
      ? [...at.layer, "overrides", at.key, ...target.prefix, component]
      : []);
  const inherited = own(entity.inherited ?? undefined, component);
  for (const [name, value] of Object.entries(checkFields(draft, file, path, type, values))) {
    const field = type.fields.get(name) as FieldType;
    const stored = ownPath
      ? isOmittable(field, value)
        ? undefined
        : value
      : overrideFor(field, own(inherited, name) ?? field.default, value);
    draft.set(file, [...path, name], stored);
  }
}
