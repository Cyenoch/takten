import type { EntityId, World } from "@takten/ecs";
import type { DebugRow } from "@takten/render";

import { describeWith, type LayerSwitch } from "./layers";

/** Items of a list that are written out. */
const SHOWN_ITEMS = 8;

/** Preserve scalar precision and the entity generation for machine-readable history. */
export function inspectFields(world: World, entity: EntityId, fields: readonly string[]) {
  const seen = world.inspect(entity);
  if (!seen) return null;
  const values: Record<string, string | number | boolean> = {};
  const unavailable: string[] = [];
  for (const path of fields) {
    const dot = path.lastIndexOf(".");
    const component = seen.components[path.slice(0, dot)];
    const field = path.slice(dot + 1);
    const value = component && Object.hasOwn(component, field) ? component[field] : undefined;
    if (
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    )
      values[path] = value;
    else unavailable.push(path);
  }
  return { lifetime: seen.eid, slot: seen.slot, generation: seen.generation, values, unavailable };
}

export interface DescribedComponent {
  readonly name: string;
  /** Empty for tags. */
  readonly fields: readonly (readonly [name: string, value: string])[];
}

export interface DescribedEntity {
  readonly entity: EntityId;
  readonly components: readonly DescribedComponent[];
  /** From the layers that know the entity. */
  readonly layers: readonly { readonly name: string; readonly rows: readonly DebugRow[] }[];
}

/** Short and the same for an entity as long as it lives. */
export const entityName = (world: World, e: EntityId): string => `#${world.slotOf(e)}`;

function valueText(value: unknown): string {
  // 0.1 instead of 0.10000000149011612 for what is stored with 32 bits.
  if (typeof value === "number") return String(Number(value.toPrecision(7)));
  if (typeof value !== "object" || value === null) return String(value);
  const items = Array.from(value as ArrayLike<unknown>);
  const shown = items.slice(0, SHOWN_ITEMS).map(valueText).join(", ");
  return items.length > SHOWN_ITEMS ? `${shown}, ... (${items.length})` : shown;
}

/** Components, tags and relations of an entity as text; undefined once it is gone. */
export function describeEntity(
  world: World,
  entity: EntityId,
  layers: readonly LayerSwitch[],
): DescribedEntity | undefined {
  const seen = world.inspect(entity);
  if (!seen) return undefined;
  const relations = Object.entries(seen.relations).map(
    ([name, targets]) =>
      [name, targets.map((target) => entityName(world, target)).join(", ")] as const,
  );
  return {
    entity,
    layers: describeWith(layers, entity),
    components: [
      ...Object.entries(seen.components).map(([name, values]) => ({
        name,
        fields: Object.entries(values).map(([field, value]) => [field, valueText(value)] as const),
      })),
      ...seen.tags.map((name) => ({ name, fields: [] })),
      ...(relations.length > 0 ? [{ name: "Relations", fields: relations }] : []),
    ],
  };
}
