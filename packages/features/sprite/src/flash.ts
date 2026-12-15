import { defineComponent, f32, u32, type EntityId, type World } from "@takten/ecs";

import { nearestAbove } from "./above";

/**
 * Replaces the colours of the entity and of everything below it (`ChildOf`) by one colour. `Sprite.tint` cannot: it
 * multiplies, so red stays red. What is transparent stays transparent. The nearest one above an entity counts.
 */
export const Flash2D = defineComponent(
  "Flash2D",
  {
    /** 0xRRGGBB. */
    color: u32(0xffffff),
    /** 0 shows the picture, 1 only its silhouette in `color`. */
    amount: f32(1),
    /** Simulated seconds until the component removes itself, at full `amount` to the end. 0 stays. */
    seconds: f32(0),
  },
  { storage: "sparse", capacity: 1024 },
);

export interface FlashOptions {
  /** 0xRRGGBB. Default white. */
  readonly color?: number;
  readonly amount?: number;
  /** Default 0.05, three steps at 60 Hz. */
  readonly seconds?: number;
}

/** A hit flash, visible from this step on. Another one on the same entity replaces it. */
export function flash(
  world: World,
  e: EntityId,
  { color = 0xffffff, amount = 1, seconds = 0.05 }: FlashOptions = {},
): void {
  if (!world.has(e, Flash2D)) world.add(e, Flash2D, { color, amount, seconds });
  else {
    world.mutate(e, Flash2D, (f) => {
      f.color = color;
      f.amount = amount;
      f.seconds = seconds;
    });
  }
}

/** Runs before gameplay, so a flash started by a step is shown for that step and is not shortened by it. */
export function createFlashCountdown(world: World): (dt: number) => void {
  const q = world.query(Flash2D);
  const [f] = q.cursors;
  return (dt) => {
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      if (f.seconds === 0) continue;
      f.seconds -= dt;
      // Three steps of 1/60 are not exactly 0.05.
      if (f.seconds < dt / 2) world.commands.remove(e, Flash2D);
    }
  };
}

/** For renderers: the flash of an entity as 0xRRGGBBAA with the amount as alpha; 0 is none. Ask only if there is any. */
export function createFlashOf(world: World): (e: EntityId) => number {
  const color = world.field(Flash2D, "color");
  const amount = world.field(Flash2D, "amount");
  return (e) => {
    const owner = nearestAbove(world, e, color);
    if (owner === undefined) return 0;
    const shown = Math.round(Math.min(Math.max(amount.get(owner), 0), 1) * 0xff);
    return shown === 0 ? 0 : ((color.get(owner) << 8) | shown) >>> 0;
  };
}
