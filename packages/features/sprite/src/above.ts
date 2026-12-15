import { isNullEntity, type EntityId, type World } from "@takten/ecs";
import { ChildOf } from "@takten/transform";

/** `e` itself or the nearest entity above it (`ChildOf`) that has something. */
export function nearestAbove(
  world: World,
  e: EntityId,
  owner: { has(e: EntityId): boolean },
): EntityId | undefined {
  for (let at = e; !isNullEntity(at); at = world.getTarget(at, ChildOf)) {
    if (owner.has(at)) return at;
  }
  return undefined;
}
