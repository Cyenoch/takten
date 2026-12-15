import { entityGeneration, entitySlot, isNullEntity, type EntityId, type World } from "@takten/ecs";

import { formatEntityRef, resolveEntityByKey, resolveEntityRefOf } from "./entityRef";

/**
 * Stable runtime name for a spawned entity: `(spawnerSceneId, spawnStep, spawnOrdinal)` when
 * `world` is provided (`R-14`), falling back to `#slot.gen` only for worldless synthetic calls.
 */
export function spawnedName(entity: EntityId, world?: World): string {
  if (world !== undefined) {
    const ref = resolveEntityRefOf(world, entity);
    if (ref) return formatEntityRef(ref);
  }
  const generation = entityGeneration(entity);
  return `#${entitySlot(entity)}${generation > 1 ? `.${generation}` : ""}`;
}

/** Resolves a spawned or scene entity key to a live `EntityId`, or undefined if gone. */
export function spawnedEntity(world: World, name: string): EntityId | undefined {
  const found = resolveEntityByKey(world, name);
  return found !== undefined && !isNullEntity(found) && world.isAlive(found) ? found : undefined;
}
