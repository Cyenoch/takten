import { VisualEffects, type VfxPreview } from "@takten/animation/vfx";
import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import { detCos, type Vec3 } from "@takten/math";
import { Render } from "@takten/render";

export const plumeFile = "defeat.vfx.json";
const minimumFacing = detCos(Math.PI / 12);

export function plume(app: App) {
  const render = app.get(Render);
  const effects = app.get(VisualEffects);
  const handle = app.get(Assets).asset("vfx", plumeFile);
  let active: { play: VfxPreview; origin: Vec3 } | undefined;

  function release() {
    active?.play.cancel();
    active = undefined;
  }

  return {
    release,
    sample(defeat: number, origin: Vec3, orbit: number) {
      if (
        defeat <= 0 ||
        defeat > 60 ||
        render.spatial.kind !== "rendered" ||
        detCos(orbit % (2 * Math.PI)) < minimumFacing
      ) {
        return release();
      }
      const { x, y, z } = origin;
      if (!active || active.origin.x !== x || active.origin.y !== y || active.origin.z !== z) {
        release();
        const play = effects.preview(handle, { seed: 42, x, y, z });
        active = { play, origin: { x, y, z } };
      }
      active.play.sample((defeat - 1) / 60);
    },
  };
}
