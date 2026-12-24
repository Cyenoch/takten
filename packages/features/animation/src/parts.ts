import { defineComponent, u32, type EntityId, type World } from "@takten/ecs";
import { hashString } from "@takten/math";
import { ChildOf } from "@takten/transform";

/**
 * Names an entity for the clips, skins and scripts of the animated entity above it: a track `arm:Transform2D.x`
 * moves the descendant whose `AnimationPart.id` is `partId("arm")`.
 */
export const AnimationPart = defineComponent(
  "AnimationPart",
  { id: u32(0) },
  { storage: "sparse", capacity: 4096 },
);

/** Number stored for a part name; 0 for "", the animated entity itself. */
export const partId = (name: string): number => (name === "" ? 0 : hashString(name) || 1);

/**
 * Finds the parts of one entity at a time by walking its `ChildOf` descendants. Searched again for every entity
 * and step, so it holds no state a rollback would have to restore. It does not look below a descendant for which
 * `isAnimated` holds: that one has parts of its own.
 */
export class PartFinder {
  private readonly found = new Map<number, EntityId>();
  private readonly stack: EntityId[] = [];
  private searched = false;
  private root: EntityId = 0 as EntityId;

  constructor(
    private readonly world: World,
    private readonly isAnimated: (e: EntityId) => boolean,
  ) {
    this.partIds = world.readColumns(AnimationPart).id;
  }
  private readonly partIds;
  private readonly push = (e: EntityId) => void this.stack.push(e);

  /** Forgets the parts of the previous entity. */
  begin(root: EntityId): void {
    this.root = root;
    this.searched = false;
  }

  /** The entity of a part id, or undefined if there is none (lost arm, unequipped sword). */
  find(id: number): EntityId | undefined {
    if (id === 0) return this.root;
    if (!this.searched) this.search();
    return this.found.get(id);
  }

  /** Every part by its id, without the entity itself. */
  all(): ReadonlyMap<number, EntityId> {
    if (!this.searched) this.search();
    return this.found;
  }

  private search(): void {
    const { world, found, stack, partIds } = this;
    this.searched = true;
    found.clear();
    stack.length = 0;
    world.eachSource(this.root, ChildOf, this.push);
    while (stack.length > 0) {
      const e = stack.pop() as EntityId;
      const row = world.indexOf(e, AnimationPart);
      if (row >= 0) {
        const id = partIds[row]!;
        const other = found.get(id);
        if (other !== undefined) {
          throw new Error(
            `[animation] entities ${other} and ${e} below ${this.root} have the same AnimationPart id`,
          );
        }
        found.set(id, e);
      }
      if (!this.isAnimated(e)) world.eachSource(e, ChildOf, this.push);
    }
  }
}
