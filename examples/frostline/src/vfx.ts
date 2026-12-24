import { VisualEffects } from "@takten/animation/vfx";
import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import type { Vec3 } from "@takten/math";
import type { SceneContext } from "@takten/scene/runtime";

export function createEffects(app: App, context: SceneContext) {
  const assets = app.get(Assets);
  const effects = app.get(VisualEffects);
  const elimination = assets.asset("vfx", "fx/elimination.vfx.json");
  const pickup = assets.asset("vfx", "fx/pickup.vfx.json");
  const blast = assets.asset("vfx", "fx/blast.vfx.json");
  context.onCleanup(assets.retain([elimination, pickup, blast]));

  function play(handle: number, { x, y, z }: Vec3, seed: number) {
    return effects.play(handle, { x, y, z, seed, clock: "scaled" });
  }

  return {
    blast: (at: Vec3, seed: number) => play(blast, at, seed),
    eliminate: (at: Vec3, seed: number) => play(elimination, at, seed),
    pickup: (at: Vec3, seed: number) => play(pickup, at, seed),
  };
}
