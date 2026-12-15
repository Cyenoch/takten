import type { EntityId, World } from "@takten/ecs";
import type { DebugRow } from "@takten/render";

import { describeWith, type LayerSwitch } from "./layers";

/** Items of a list that are written out. */
const SHOWN_ITEMS = 8;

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
