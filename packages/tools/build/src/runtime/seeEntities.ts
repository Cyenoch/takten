import { isNullEntity, type SlotIndex } from "@takten/ecs";
import type { App } from "@takten/core";
import { sceneIdOf } from "@takten/scene/runtime";

export interface EntityQuery {
  /** Only entities that have all of these components and tags, and only the values of these. */
  readonly components?: readonly string[] | undefined;
  /** Only these, by their id in the scene. */
  readonly ids?: readonly string[] | undefined;
  readonly limit: number;
}

export interface SeenEntity {
  /** The same as long as the entity lives. */
  readonly entity: number;
  /** In the scene it came with. */
  readonly id?: string;
  /** Tags have no fields. */
  readonly components: Readonly<Record<string, unknown>>;
  readonly relations?: Readonly<Record<string, readonly number[]>>;
}

/** 0.1 instead of 0.10000000149011612 for what is stored with 32 bits, and lists as such. */
function plain(value: unknown): unknown {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return String(value);
    return Number.isInteger(value) ? value : Number(value.toPrecision(7));
  }
  if (ArrayBuffer.isView(value)) return Array.from(value as Float64Array, plain);
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, plain(field)]));
}

/** What is in the World, as JSON. `total` also counts those beyond the limit. */
export function seeEntities(
  { world, components: known }: App,
  { components, ids, limit }: EntityQuery,
): { readonly total: number; readonly entities: readonly SeenEntity[] } {
  const unknown = components?.filter((name) => !known.has(name)) ?? [];
  if (unknown.length > 0) {
    const names = [...known.keys()].sort().join(", ");
    throw new Error(`[run] no component is called ${unknown.join(", ")}; there are ${names}`);
  }
  const entities: SeenEntity[] = [];
  let total = 0;
  for (let slot = 1; slot <= world.maxEntities; slot++) {
    const entity = world.entityAtSlot(slot as SlotIndex);
    const seen = isNullEntity(entity) ? null : world.inspect(entity);
    if (!seen) continue;
    const id = sceneIdOf(world, entity);
    if (ids && (id === undefined || !ids.includes(id))) continue;
    const all: Record<string, unknown> = {
      ...seen.components,
      ...Object.fromEntries(seen.tags.map((tag) => [tag, {}])),
    };
    if (components?.some((name) => !Object.hasOwn(all, name))) continue;
    total++;
    if (entities.length >= limit) continue;
    const shown = components ?? Object.keys(all);
    entities.push({
      entity,
      ...(id === undefined ? {} : { id }),
      components: Object.fromEntries(shown.map((name) => [name, plain(all[name])])),
      ...(components || Object.keys(seen.relations).length === 0
        ? {}
        : { relations: seen.relations }),
    });
  }
  return { total, entities };
}
