import type { EntityId } from "@takten/ecs";
import type { Rect } from "@takten/math";
import { ParticleEmitter, Particles, type EmissionShape } from "@takten/particles";

import type { EntityBounds, Viewport, ViewportInteraction } from "../../client/api";
import { PAUSE } from "./preview";

function around(shape: EmissionShape): Rect {
  switch (shape.kind) {
    case "point":
      return { x: 0, y: 0, width: 0, height: 0 };
    case "circle":
      return rectOf([-shape.radius, shape.radius], [-shape.radius, shape.radius]);
    case "rect":
      return rectOf([-shape.width / 2, shape.width / 2], [-shape.height / 2, shape.height / 2]);
    default:
      return rectOf(
        shape.points.filter((_, i) => i % 2 === 0),
        shape.points.filter((_, i) => i % 2 === 1),
      );
  }
}

function rectOf(xs: readonly number[], ys: readonly number[]): Rect {
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Where its particles start: a frame around the flying ones would never stand still. */
export const emitterBounds: EntityBounds = {
  component: "ParticleEmitter",
  rect({ app }, entity) {
    const sprite = app.components.get("Sprite");
    if (sprite && app.world.has(entity, sprite)) return null;
    const { effects } = app.get(Particles);
    const effect = effects.get(app.world.getField(entity, ParticleEmitter, "effect"));
    return effect ? around(effect.shape) : null;
  },
};

/** Plays the effects of the selected emitters in the edit view, where no time passes for anything else. */
export function playSelected(viewport: Viewport): ViewportInteraction {
  const { world } = viewport.app;
  const particles = viewport.app.get(Particles);
  /** Seconds until an effect that has ended starts again. */
  const waits = new Map<EntityId, number>();
  let shown = "";
  let last = performance.now();
  return {
    draw() {
      const now = performance.now();
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const emitters = viewport.selection.map((id) => viewport.entity(id) as EntityId);
      const next = emitters
        .map((e) => `${e}:${world.getField(e, ParticleEmitter, "effect")}`)
        .join();
      if (next !== shown) {
        // What is left of another effect would stand still.
        particles.clear();
        waits.clear();
        shown = next;
      }
      for (const e of emitters) {
        const wait = waits.get(e);
        if (wait === undefined) {
          if (!particles.play(e, dt)) waits.set(e, PAUSE);
        } else if (wait > dt) waits.set(e, wait - dt);
        else {
          waits.delete(e);
          particles.clear(e);
        }
      }
    },
    dispose: () => particles.clear(),
  };
}
