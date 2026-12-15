import type {
  AnyDataComponentDef,
  ComponentInit,
  ComponentSchema,
  FieldInitValue,
  FieldDef,
  ScalarLogicalValue,
  TagDef,
} from "./schema";
import { EcsError } from "./types";

export interface DataBlueprintEntry<TSchema extends ComponentSchema = ComponentSchema> {
  readonly kind: "data";
  readonly def: AnyDataComponentDef<TSchema>;
  readonly init?: ComponentInit<TSchema>;
}

export interface TagBlueprintEntry {
  readonly kind: "tag";
  readonly def: TagDef;
}

export type BlueprintEntry = DataBlueprintEntry<ComponentSchema> | TagBlueprintEntry;

export interface BlueprintDef {
  readonly name: string;
  readonly entries: readonly BlueprintEntry[];
}

export function entry<TSchema extends ComponentSchema>(
  def: AnyDataComponentDef<TSchema>,
  init?: ComponentInit<TSchema>,
): DataBlueprintEntry<TSchema> {
  return { kind: "data", def, init };
}

export function tagEntry(def: TagDef): TagBlueprintEntry {
  return { kind: "tag", def };
}

function mergeEntries(
  baseEntries: readonly BlueprintEntry[],
  extraEntries: readonly BlueprintEntry[],
): BlueprintEntry[] {
  const result: BlueprintEntry[] = [];
  const indexByDefId = new Map<number, number>();

  const pushOne = (item: BlueprintEntry): void => {
    const existingIdx = indexByDefId.get(item.def.id);
    if (existingIdx === undefined) {
      indexByDefId.set(item.def.id, result.length);
      result.push(item);
      return;
    }
    const existing = result[existingIdx] as BlueprintEntry;
    if (existing.kind === "data" && item.kind === "data") {
      const mergedInit =
        existing.init === undefined
          ? item.init
          : item.init === undefined
            ? existing.init
            : ({ ...existing.init, ...item.init } as ComponentInit<ComponentSchema>);
      result[existingIdx] = { kind: "data", def: item.def, init: mergedInit };
    } else {
      result[existingIdx] = item;
    }
  };

  for (let i = 0; i < baseEntries.length; i++) {
    pushOne(baseEntries[i] as BlueprintEntry);
  }
  for (let i = 0; i < extraEntries.length; i++) {
    pushOne(extraEntries[i] as BlueprintEntry);
  }

  return result;
}

export function defineBlueprint(name: string, entries: readonly BlueprintEntry[]): BlueprintDef {
  if (!name) {
    throw new EcsError("INVALID_CONFIG", "Blueprint name must be a non-empty string");
  }
  return {
    name,
    entries: mergeEntries(entries, []),
  };
}

export function extendBlueprint(
  name: string,
  base: BlueprintDef,
  overrides: readonly BlueprintEntry[],
): BlueprintDef {
  if (!name) {
    throw new EcsError("INVALID_CONFIG", "Blueprint name must be a non-empty string");
  }
  return {
    name,
    entries: mergeEntries(base.entries, overrides),
  };
}

type Init = Record<string, FieldInitValue<FieldDef> | undefined>;

/** @internal A blueprint with captured values, owned by one command until released. */
export interface PreparedBlueprintPayload {
  readonly blueprint: BlueprintDef;
  release(): void;
}

/** @internal Builds a pool of blueprint payloads with the override fields bound once. */
export function prepareBlueprintPayload(
  blueprint: BlueprintDef,
  overrides: readonly DataBlueprintEntry[],
): () => PreparedBlueprintPayload {
  const layouts = blueprint.entries.map((item) => {
    if (item.kind === "tag") return undefined;
    const source = overrides.find(({ def }) => def.id === item.def.id)?.init;
    if (!source) return undefined;
    const fields = Object.keys(source).map((name) => ({ name, field: item.def.schema[name]! }));
    return { item, fields, source };
  });
  interface Payload extends PreparedBlueprintPayload {
    capture(): void;
    next: Payload | undefined;
  }
  let free: Payload | undefined;

  function allocate(): Payload {
    const captures: (() => void)[] = [];
    const entries = blueprint.entries.map((item, index) => {
      const layout = layouts[index];
      if (!layout) return item;
      const init: Init = { ...layout.item.init };
      const { fields, source } = layout;
      const arrays = fields.map(({ field }) =>
        field.isFixedArray
          ? Array.from(
              { length: field.length },
              (): ScalarLogicalValue => field.element.defaultValue,
            )
          : undefined,
      );
      captures.push(() => {
        for (let i = 0; i < fields.length; i++) {
          const { name, field } = fields[i]!;
          const value = source[name];
          if (!field.isFixedArray || value === undefined) {
            init[name] = value;
            continue;
          }
          const array = value as readonly ScalarLogicalValue[];
          const copy = arrays[i]!;
          const length = Math.min(array.length, field.length);
          for (let j = 0; j < length; j++) copy[j] = array[j]!;
          for (let j = length; j < field.length; j++) copy[j] = field.element.defaultValue;
          init[name] = copy;
        }
      });
      return entry(layout.item.def, init as ComponentInit<ComponentSchema>);
    });
    const payload: Payload = {
      blueprint: { name: blueprint.name, entries },
      next: undefined,
      capture() {
        for (let i = 0; i < captures.length; i++) captures[i]!();
      },
      release() {
        payload.next = free;
        free = payload;
      },
    };
    return payload;
  }

  return () => {
    const payload = free ?? allocate();
    free = payload.next;
    payload.next = undefined;
    try {
      payload.capture();
    } catch (error) {
      payload.release();
      throw error;
    }
    return payload;
  };
}
