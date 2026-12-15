import { defineComponent, f32, u32, u8, type EntityId, type World } from "@takten/ecs";

import { nearestAbove } from "./above";

/**
 * Leaves silhouettes behind a moving entity and the sprites below it (`ChildOf`), e.g. during a dash. Remove it to
 * stop; the ones that are there still fade. Only pictures: they are not in the World.
 */
export const AfterImage2D = defineComponent(
  "AfterImage2D",
  {
    /** 0xRRGGBB. */
    color: u32(0xffffff),
    /** Of a new one. It fades to 0. */
    alpha: f32(0.5),
    /** Simulated seconds until one is gone. */
    seconds: f32(0.25),
    /** How many there are at the same time, spread evenly over `seconds`. */
    count: u8(5),
  },
  { storage: "sparse", capacity: 256 },
);

export interface AfterImageLook {
  color: number;
  alpha: number;
  seconds: number;
  count: number;
}

/** For renderers: writes the `AfterImage2D` of an entity, its own or the nearest above, and returns whether it has one. Ask only if there is any. */
export function createAfterImageOf(world: World): (e: EntityId, out: AfterImageLook) => boolean {
  const color = world.field(AfterImage2D, "color");
  const alpha = world.field(AfterImage2D, "alpha");
  const seconds = world.field(AfterImage2D, "seconds");
  const count = world.field(AfterImage2D, "count");
  return (e, out) => {
    const owner = nearestAbove(world, e, color);
    if (owner === undefined) return false;
    out.color = color.get(owner);
    out.alpha = alpha.get(owner);
    out.seconds = seconds.get(owner);
    out.count = count.get(owner);
    return out.alpha > 0 && out.seconds > 0 && out.count > 0;
  };
}
