import { defineComponent, f32, u32, type EntityId, type World } from "@takten/ecs";

import { nearestAbove } from "./above";

/**
 * Draws a line around the entity and everything below it (`ChildOf`). With a `SortGroup` on the entity it goes around
 * the whole group, without lines between its parts. It is made of silhouettes behind the picture, so the texture needs
 * no empty border, and see-through parts of the picture show it.
 */
export const SpriteOutline = defineComponent(
  "SpriteOutline",
  {
    /** 0xRRGGBB. */
    color: u32(0xffffff),
    alpha: f32(1),
    /** Logical pixels on the screen, the same at every zoom of the main camera. */
    width: f32(2),
  },
  { storage: "sparse", capacity: 256 },
);

export interface Outline {
  /** 0xRRGGBB. */
  color: number;
  alpha: number;
  width: number;
}

/** For renderers: writes the outline of an entity to `out`; false is none. Ask only if there is any. */
export function createOutlineOf(world: World): (e: EntityId, out: Outline) => boolean {
  const color = world.field(SpriteOutline, "color");
  const alpha = world.field(SpriteOutline, "alpha");
  const width = world.field(SpriteOutline, "width");
  return (e, out) => {
    const owner = nearestAbove(world, e, color);
    if (owner === undefined) return false;
    out.color = color.get(owner);
    out.alpha = alpha.get(owner);
    out.width = width.get(owner);
    return out.alpha > 0 && out.width > 0;
  };
}
