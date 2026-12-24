import { isNullEntity, type EntityId, type SlotIndex, type World } from "@takten/ecs";
import { partId } from "@takten/animation";
import { Assets, NO_ASSET } from "@takten/assets";
import type { App } from "@takten/core";
import { colorText } from "@takten/math";
import {
  compareKeys,
  sceneEntity,
  sceneIdOf,
  currentSceneContext,
  presentationPart,
  type ComponentMap,
  type ComponentRegistry,
  type ComponentType,
  type FieldType,
  type JsonValue,
  type ResolvedDocument,
  type ResolvedEntity,
  type ScalarFieldType,
} from "@takten/scene";
import { textString } from "@takten/text";
import { ChildOf } from "@takten/transform";

import { fieldValue } from "../values";
import { trackerForWorld } from "./entityRef";
import { spawnedName } from "./spawned";

/** `0.1` instead of `0.10000000149011612` for what is stored with 32 bits. */
function shortest(value: number): number {
  const short = Number(value.toPrecision(7));
  return Math.fround(short) === value ? short : value;
}

/** The part names in the document by their number in the world, which only a hash of the name is. */
function partNames(registry: ComponentRegistry, { entities }: ResolvedDocument) {
  const names = new Map([[partId(""), ""]]);
  for (const { components } of entities.values()) {
    for (const [component, values] of Object.entries(components)) {
      for (const [name, type] of registry.get(component)?.fields ?? []) {
        const value = values[name];
        if (type.kind === "asset" && type.asset === "part" && typeof value === "string") {
          names.set(partId(value), value);
        }
      }
    }
  }
  return names;
}

/** The ids of everything that came with a scene (including retroactive initial creations) and has not been spawned by code. */
export function sceneNames(world: World): ReadonlyMap<EntityId, string> {
  const entities = new Map<string, EntityId>();
  for (let slot = 1; slot <= world.maxEntities; slot++) {
    const entity = world.entityAtSlot(slot as SlotIndex);
    const id = isNullEntity(entity) ? undefined : sceneIdOf(world, entity);
    if (id === undefined) continue;
    // One that stayed from the scene before can have the same id as one of this scene.
    const found = entities.has(id) ? sceneEntity(world, id) : entity;
    if (found !== undefined) entities.set(id, found);
  }
  const out = new Map([...entities].map(([id, entity]) => [entity, id]));
  for (const [entity, alias] of trackerForWorld(world).allSceneAliases(world)) {
    out.set(entity, alias);
  }
  return out;
}

/** How many numbers of each list are in use. The others are what the world has room for. */
function usedItems(
  { labels }: ComponentType,
  values: Readonly<Record<string, unknown>> | undefined,
): ReadonlyMap<string, number> {
  return new Map(
    [...labels].flatMap(([count, { countOf }]) =>
      countOf ? [[countOf.field, Number(values?.[count] ?? 0) * countOf.size]] : [],
    ),
  );
}

/**
 * What is in the world now, in the form of a document, so that everything that shows documents can show it. `names`
 * are the ids in `source`, the document of the scene that is running; what the game spawned itself has none.
 */
export function liveDocument(
  app: App,
  registry: ComponentRegistry,
  names: ReadonlyMap<EntityId, string>,
  source: ResolvedDocument,
  onlyNamed = false,
): ResolvedDocument {
  const { world } = app;
  const assets = app.tryGet(Assets);
  const parts = partNames(registry, source);
  const idOf = (entity: EntityId) => names.get(entity) ?? spawnedName(entity, world);
  const scalar = (type: ScalarFieldType, value: unknown): JsonValue => {
    switch (type.kind) {
      case "number":
        return shortest(value as number);
      case "enum":
        if (type.symbols && typeof value === "string") return value;
        return (
          Object.keys(type.values).find((name) => type.values[name] === value) ?? String(value)
        );
      case "flags":
        return Object.keys(type.values)
          .filter((name) => ((value as number) >>> (type.values[name] as number)) & 1)
          .sort(compareKeys)
          .join(" ");
      case "asset":
        if (type.maxBytes !== undefined) {
          return typeof value === "string" ? value : String(value ?? "");
        }
        if (type.asset === "string") return textString(world, value as number);
        if (type.asset === "part") return parts.get(value as number) ?? `#${value}`;
        return value === NO_ASSET || !assets ? "" : assets.nameOf(value as number);
      case "color":
        return colorText(value as number, type.alpha);
      case "entity":
        return world.isAlive(value as EntityId) ? idOf(value as EntityId) : null;
      default:
        return value as JsonValue;
    }
  };
  const field = (type: FieldType, value: unknown, used: number | undefined): JsonValue =>
    type.kind === "list"
      ? Object.fromEntries(
          Array.from(value as ArrayLike<unknown>)
            .slice(0, used)
            .map((item, i) => [String(i + 1).padStart(2, "0"), scalar(type.item, item)]),
        )
      : scalar(type, value);

  const relations = registry
    .list()
    .flatMap(({ name, def, relation }) =>
      relation && app.relations.has(name) ? [{ name, def }] : [],
    );
  const list: ResolvedEntity[] = [];
  const inspectEntity = (entity: EntityId) => {
    const seen = isNullEntity(entity) ? null : world.inspect(entity);
    if (!seen) return;
    const components: Record<string, ComponentMap[string]> = {};
    for (const name of [...Object.keys(seen.components), ...seen.tags]) {
      const type = registry.get(name);
      const values = seen.components[name] as Readonly<Record<string, unknown>> | undefined;
      if (!type) continue;
      const used = usedItems(type, values);
      components[name] = Object.fromEntries(
        [...type.fields].map(([key, of]) => [key, field(of, values?.[key], used.get(key))]),
      );
    }
    for (const { name, def } of relations) {
      const target = world.getTarget(entity, def);
      if (!isNullEntity(target)) components[name] = { target: idOf(target) };
    }
    const id = idOf(entity);
    const parent = world.getTarget(entity, ChildOf);
    list.push({
      id,
      parent: isNullEntity(parent) ? null : idOf(parent),
      components,
      ...(source.entities.get(id)?.presentation && {
        presentation: source.entities.get(id)?.presentation,
        inheritedPresentation: source.entities.get(id)?.inheritedPresentation,
      }),
      inherited: source.entities.get(id)?.inherited ?? null,
    });
  };
  if (onlyNamed) {
    for (const entity of names.keys()) inspectEntity(entity);
  } else {
    for (let slot = 1; slot <= world.maxEntities; slot++) {
      inspectEntity(world.entityAtSlot(slot as SlotIndex));
    }
  }
  if (app.hasPresentation) {
    const instance = currentSceneContext(app)?.instance;
    if (instance && instance.file === source.file)
      for (const entity of source.entities.values()) {
        if (
          entity.domain === "presentation" &&
          presentationPart(app, instance, entity.id) !== undefined
        )
          list.push(entity);
      }
  }
  list.sort((a, b) => compareKeys(a.id, b.id));
  const entities = new Map(list.map((entity) => [entity.id, entity]));
  const instances = new Map([...source.instances].filter(([, root]) => entities.has(root)));
  return { file: source.file, entities, instances, root: source.root, diagnostics: [] };
}

/** The fields of one component whose running value is not the one in the document. */
export function changedFields(
  registry: ComponentRegistry,
  component: string,
  live: ResolvedEntity,
  source: ResolvedEntity,
): Record<string, JsonValue> {
  const changed: Record<string, JsonValue> = {};
  const type = registry.get(component);
  for (const [field, { kind }] of type?.fields ?? []) {
    // The items of a list have no names in the world, so a document could not say which is which.
    if (kind === "list") continue;
    const now = fieldValue(type, live.components[component], field);
    const before = fieldValue(type, source.components[component], field);
    const same =
      now === before ||
      (typeof now === "number" &&
        typeof before === "number" &&
        now === shortest(Math.fround(before)));
    if (!same) changed[field] = now;
  }
  return changed;
}
