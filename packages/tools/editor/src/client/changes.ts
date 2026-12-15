import { entityDepth, STAGED_FILES, type FileMove } from "@takten/commands";
import type { HistoryItem } from "@takten/session/client";
import type { ComponentRegistry, JsonValue } from "@takten/scene";

import type { DataFiles } from "./editor";
import { fieldLines } from "./fieldLines";
import { commandTitle, t, titleText } from "./messages";
import { dataText, valueText } from "./values";

/** Without what only says its kind. */
export const shortName = (file: string): string =>
  file.replace(/\.(?:\w+\.json|scene|prefab|messages)$/, "");

/** The entity, component and field that keys into a document lead to, as far as they go. */
export function placeOf(keys: readonly string[]): {
  entity: string;
  component?: string;
  field?: string;
} {
  const depth = entityDepth(keys);
  const entity = keys.filter((_, i) => i < depth && i % 2 === 1).join("/");
  const [component, field] = keys.slice(depth);
  return {
    entity,
    ...(component !== undefined && { component }),
    ...(field !== undefined && { field }),
  };
}

/** The entities a step was about, with the document they are in. */
export function changedEntities({ commands, values }: HistoryItem): {
  readonly file: string | null;
  readonly entities: readonly string[];
} {
  const named = commands.flatMap(({ name, input }) => {
    const { file, entity, to, entities } = input as Readonly<Record<string, unknown>>;
    // A deleted picture or sound has no entities, and its `to` is a path.
    if (typeof file !== "string" || name === "asset.delete") return [];
    // A renamed entity is only there under its new name.
    const ids = Array.isArray(entities) ? entities : [typeof to === "string" ? to : entity];
    return ids.map((id: unknown) => ({ file, entity: typeof id === "string" ? id : "" }));
  });
  const changed = values.map(({ file, path }) => ({ file, entity: placeOf(path).entity }));
  const all = [...named, ...changed];
  const file = all[0]?.file ?? null;
  const entities = all.filter((place) => place.file === file && place.entity !== "");
  return { file, entities: [...new Set(entities.map(({ entity }) => entity))] };
}

export interface FieldChange {
  readonly fields: readonly string[];
  readonly label: string;
  /** Null where the document had no value of its own. */
  readonly before: string | null;
  readonly after: string | null;
}

type Values = readonly [JsonValue | undefined, JsonValue | undefined];

function getOr<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) map.set(key, (value = create()));
  return value;
}

/** The changed fields of one component, two that belong together as one. */
export function fieldChanges(
  registry: ComponentRegistry,
  component: string,
  values: ReadonlyMap<string, Values>,
  overrides: boolean,
): FieldChange[] {
  const type = registry.get(component);
  if (!type) return [];
  return fieldLines(type).flatMap(({ fields, label }) => {
    const changed = fields.filter((field) => values.has(field));
    if (changed.length === 0) return [];
    const text = (side: 0 | 1) => {
      const shown = changed.map((field) => {
        const of = type.fields.get(field);
        // Without an override it is the prefab's value, which this does not know.
        const value = values.get(field)?.[side] ?? (overrides ? undefined : of?.default);
        return value === undefined ? null : valueText(type, field, value);
      });
      return shown.includes(null) ? null : shown.join(", ");
    };
    const [only] = changed;
    const fieldLabel =
      changed.length === 1 && only !== undefined
        ? titleText(type.labels.get(only)?.title, only)
        : label;
    return [{ fields: changed, label: fieldLabel, before: text(0), after: text(1) }];
  });
}

/** A step that changed one data file whose values have names; null for any other. */
function describeData(
  dataFiles: readonly DataFiles[],
  { commands, values, changes, label }: HistoryItem,
): string | null {
  const isComplete = values.length === changes;
  // Lists and objects are not among the values, but the command that set them says where.
  const sets = commands
    .filter(({ name }) => name === "data.set")
    .map(({ input }) => input as { readonly file: string; readonly path: readonly string[] });
  const [only] = values;
  const isOne = isComplete && changes === 1;
  const places =
    !isOne && sets.length > 0 && sets.length === commands.length ? sets : isComplete ? values : [];
  const [first] = places;
  if (!first || places.some(({ file, path }) => file !== first.file || path.length === 0)) {
    return null;
  }
  const { file } = first;
  const kind = dataFiles.find(({ suffix }) => file.endsWith(suffix));
  if (!kind?.valueName) return null;
  const subject = file.slice(file.lastIndexOf("/") + 1, -kind.suffix.length);
  if (!only || !isOne) {
    const titles = new Set(places.map(({ path }) => kind.valueName?.(path).title));
    return t.history.changed(subject, [...titles].join(t.history.and));
  }
  const name = kind.valueName(only.path, only.before, only.after, label);
  if (only.after === undefined) return t.history.reset(subject, name.title);
  if (name.titleOnly) return t.history.changed(subject, name.title);
  const before = only.before === undefined ? null : dataText(name, only.before);
  return t.history.set(subject, name.title, before, dataText(name, only.after));
}

/** Where deleted files wait, and others before they are added. */
export const isStaged = (path: string) => path.startsWith(`${STAGED_FILES}/`);

/** Files that were added or deleted have moved too, but nobody knows the path where they wait. */
function describeMoves(label: string, { from, to }: FileMove, count: number): string {
  if (isStaged(from)) return t.history.files(commandTitle(label), to, count);
  if (isStaged(to)) return t.history.files(commandTitle(label), from, count);
  return t.history.moved(from, to, count);
}

/**
 * What a step did, in one line: `Set X on barrel-1 from 330 px to 362 px`. `nameOf` says what the interface calls an
 * entity.
 */
export function describeStep(
  registry: ComponentRegistry,
  nameOf: (file: string, entity: string) => string,
  dataFiles: readonly DataFiles[],
  item: HistoryItem,
): string {
  const { label, moves, values } = item;
  const [move] = moves;
  if (move) return describeMoves(label, move, moves.length);
  const data = describeData(dataFiles, item);
  if (data !== null) return data;
  const { file, entities } = changedEntities(item);
  const names = entities.map((entity) => nameOf(file ?? "", entity));
  const subject =
    names.length > 3
      ? t.components.selected(names.length)
      : names.join(", ") || (file === null ? "" : shortName(file));
  const kind = dataFiles.find(({ suffix }) => file?.endsWith(suffix));
  const general = `${commandTitle(label)} ${kind?.describe?.(item.commands) ?? subject}`.trim();
  const [first] = values;
  if (!first || values.length !== item.changes || entities.length === 0) return general;

  const overrides = first.path.includes("overrides");
  const byEntity = new Map<string, Map<string, Map<string, Values>>>();
  for (const { path, before, after } of values) {
    const { entity, component, field } = placeOf(path);
    if (component === undefined || field === undefined) return general;
    const components = getOr(byEntity, entity, () => new Map<string, Map<string, Values>>());
    const fields = getOr(components, component, () => new Map<string, Values>());
    fields.set(field, [before as JsonValue | undefined, after as JsonValue | undefined]);
  }
  const changes = [...byEntity].map(([entity, components]) => ({
    entity: nameOf(file ?? "", entity),
    fields: [...components].flatMap(([component, fields]) =>
      fieldChanges(registry, component, fields, overrides),
    ),
  }));
  const [one, ...more] = changes;
  const [only, ...others] = one?.fields ?? [];
  if (!one || !only) return general;
  if (more.length === 0 && others.length === 0) {
    return t.history.set(subject ?? "", only.label, only.before, only.after);
  }
  // What moves together has changed in the same way. What a game did to each of them has not.
  if (more.length > 0 && label !== "play.writeBack") {
    const all = new Map<string, Map<string, Values>>();
    for (const [component, fields] of [...byEntity.values()].flatMap((of) => [...of])) {
      const merged = getOr(all, component, () => new Map<string, Values>());
      for (const [field, value] of fields) merged.set(field, value);
    }
    const labels = [...all].flatMap(([component, fields]) =>
      fieldChanges(registry, component, fields, overrides).map((change) => change.label),
    );
    return t.history.changed(subject ?? "", labels.join(t.history.and));
  }
  return changes
    .map(({ entity, fields }) =>
      t.history.several(
        entity,
        fields.map((f) => t.history.change(f.label, f.before, f.after)).join(t.history.and),
      ),
    )
    .join("; ");
}
