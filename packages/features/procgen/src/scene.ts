import type { EntityId, World } from "@takten/ecs";
import type { Vec2 } from "@takten/math";
import { spawnPrefab, type CompiledPrefab, type PrefabOverrides } from "@takten/scene/runtime";
import { Transform2D } from "@takten/transform";

/**
 * Spawns a prefab at each place, such as the points of `poissonDisk`, and returns the roots in the same order. `prefab` may
 * choose one per place, or none. Like `spawnPrefab` it takes effect at the next flush.
 */
export function spawnPrefabsAt<P extends Readonly<Vec2>>(
  app: { readonly world: World },
  places: Iterable<P>,
  prefab: CompiledPrefab | ((place: P, index: number) => CompiledPrefab | undefined),
  parent?: EntityId,
): EntityId[] {
  const out: EntityId[] = [];
  let index = 0;
  for (const place of places) {
    const chosen = typeof prefab === "function" ? prefab(place, index) : prefab;
    index++;
    if (!chosen) continue;
    const root = chosen.entities[chosen.root]?.id as string;
    const overrides: PrefabOverrides = {
      [root]: { [Transform2D.name]: { x: place.x, y: place.y } },
    };
    out.push(spawnPrefab(app, chosen, overrides, parent).root);
  }
  return out;
}
