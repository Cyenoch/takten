import type { EntityId, EntityInspection, SlotIndex, World } from "@takten/ecs";

/** What `diffWorlds` reads: a World, or a copy of what one contained. */
export type WorldView = Pick<World, "maxEntities" | "entityAtSlot" | "inspect">;

export interface FieldDifference {
  readonly component: string;
  /** Absent when one side lacks the whole component or tag. */
  readonly field?: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

export interface EntityDifference {
  readonly entity: EntityId;
  /** Which World has the entity. */
  readonly in: "both" | "expected" | "actual";
  /** Components, tags and relations that differ; empty unless `in` is `both`. */
  readonly fields: readonly FieldDifference[];
}

function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  }
  return Object.is(a, b);
}

function diffEntity(expected: EntityInspection, actual: EntityInspection): FieldDifference[] {
  const out: FieldDifference[] = [];
  const names = (a: object, b: object) => new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const component of names(expected.components, actual.components)) {
    const [a, b] = [expected.components[component], actual.components[component]];
    if (!a || !b) {
      out.push({ component, expected: a, actual: b });
      continue;
    }
    for (const field of names(a, b)) {
      if (same(a[field], b[field])) continue;
      out.push({ component, field, expected: a[field], actual: b[field] });
    }
  }
  for (const tag of new Set([...expected.tags, ...actual.tags])) {
    const [a, b] = [expected.tags.includes(tag), actual.tags.includes(tag)];
    if (a !== b) out.push({ component: tag, expected: a, actual: b });
  }
  for (const relation of names(expected.relations, actual.relations)) {
    const [a, b] = [expected.relations[relation] ?? [], actual.relations[relation] ?? []];
    if (!same(a, b)) out.push({ component: relation, expected: a, actual: b });
  }
  return out;
}

/**
 * Which entities and fields differ between two Worlds with the same layout, at most `limit` entities.
 * An empty result for Worlds with different hashes means the difference is in a resource, the RNG or
 * the bookkeeping of free entity slots.
 */
export function diffWorlds(expected: WorldView, actual: WorldView, limit = 20): EntityDifference[] {
  const out: EntityDifference[] = [];
  for (let slot = 1; slot <= expected.maxEntities && out.length < limit; slot++) {
    const a = expected.entityAtSlot(slot as SlotIndex);
    const b = actual.entityAtSlot(slot as SlotIndex);
    if (a !== b) {
      if (a) out.push({ entity: a, in: "expected", fields: [] });
      if (b) out.push({ entity: b, in: "actual", fields: [] });
      continue;
    }
    const [ia, ib] = [expected.inspect(a), actual.inspect(b)];
    if (!ia || !ib) continue;
    const fields = diffEntity(ia, ib);
    if (fields.length > 0) out.push({ entity: a, in: "both", fields });
  }
  return out;
}
