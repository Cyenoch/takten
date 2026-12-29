import { Read, type ComponentSnapshot, type EntityId, type World } from "@takten/ecs";
import { ChildOf } from "@takten/transform";
import { maxOutlineWidth, Outline3D } from "./components";

export type OutlineStyle3D = ComponentSnapshot<typeof Outline3D.schema> & {
  readonly owner: EntityId;
};

/** Refresh once per World before filtering its selected drawables for individual views. */
export class OutlineSelection3D {
  private readonly requests;
  private readonly active = new Map<EntityId, OutlineStyle3D>();
  private readonly subtrees: OutlineStyle3D[] = [];
  private readonly pending: EntityId[] = [];

  constructor(private readonly world: World) {
    this.requests = world.query(Read(Outline3D));
  }

  /** The returned map is valid until the next sync. */
  sync(): ReadonlyMap<EntityId, OutlineStyle3D> {
    const { active, subtrees, pending, world } = this;
    active.clear();
    subtrees.length = 0;
    this.requests.each((owner, data) => {
      const { widthPixels, opacity, occludedOpacity } = data;
      if (!(widthPixels >= 0 && widthPixels <= maxOutlineWidth))
        throw new Error(
          `[graphics3D] entity ${owner} Outline3D.widthPixels must be in [0, ${maxOutlineWidth}]`,
        );
      if (!(opacity >= 0 && opacity <= 1))
        throw new Error(`[graphics3D] entity ${owner} Outline3D.opacity must be in [0, 1]`);
      if (!(occludedOpacity >= 0 && occludedOpacity <= 1))
        throw new Error(`[graphics3D] entity ${owner} Outline3D.occludedOpacity must be in [0, 1]`);
      if (!widthPixels || (!opacity && !occludedOpacity)) return;
      const style = { owner, ...world.get(owner, Outline3D) };
      active.set(owner, style);
      if (style.scope === "subtree") subtrees.push(style);
    });
    for (const style of subtrees) {
      // A nested subtree takes over the whole branch. A self rule replaces one node.
      const visit = (child: EntityId) => {
        const own = active.get(child);
        if (own?.scope === "subtree") return;
        if (!own) active.set(child, style);
        pending.push(child);
      };
      pending.push(style.owner);
      while (pending.length) world.eachSource(pending.pop()!, ChildOf, visit);
    }
    return active;
  }
}
