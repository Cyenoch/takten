import { NULL_ENTITY, type SlotIndex, type World } from "@takten/ecs";
import type { WorldView } from "@takten/replay";

/** What a World contained in an earlier state, for `diffWorlds`. The World is left in that state. */
export function copyOfState(world: World, bytes: Uint8Array): WorldView {
  world.restore(bytes);
  const ids = Array.from({ length: world.maxEntities }, (_, i) =>
    world.entityAtSlot((i + 1) as SlotIndex),
  );
  const contents = new Map(ids.map((id) => [id, world.inspect(id)]));
  return {
    maxEntities: world.maxEntities,
    entityAtSlot: (slot) => ids[slot - 1] ?? NULL_ENTITY,
    inspect: (id) => contents.get(id) ?? null,
  };
}
