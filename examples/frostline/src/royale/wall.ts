import { RING_SHADER } from "@project/shaders.gen";
import type { App } from "@takten/core";
import { type EntityId } from "@takten/ecs";
import { bindParticles3D, type ParticleRows3D } from "@takten/graphics3d";
import { detCos, detSin } from "@takten/math";
import { trackRenderTimeline } from "@takten/render";
import type { SceneContext } from "@takten/scene/runtime";
import { Ring } from "./match";

/** A vertical strip closes back on its first edge. There are no top or bottom caps. */
export function stormWall(app: App, context: SceneContext, match: EntityId) {
  const sides = 128;
  const circle = Array.from({ length: sides + 1 }, (_, i) => {
    const theta = ((i % sides) * Math.PI * 2) / sides;
    return {
      x: detCos(theta),
      z: detSin(theta),
      base: { x: 0, y: -4, z: 0 },
      top: { x: 0, y: 220, z: 0 },
    };
  });
  const uniforms = { closing: 0, danger: 0, circumference: 1 };
  let visible = false;
  let time = 0;
  const rows: ParticleRows3D = {
    emitter: "storm-wall",
    priority: "impact",
    get count() {
      return visible ? circle.length : 0;
    },
    worldPosition: (i) => circle[i]!.base,
    value(name, i) {
      if (name === "edge") return circle[i]!.top;
      if (name === "clock") return time;
      throw Error("Unknown storm wall attribute " + name);
    },
  };
  const bind = () =>
    bindParticles3D(app, rows, [
      {
        kind: "ribbon",
        edge: "edge",
        material: { shader: RING_SHADER, sourceAlpha: "premultiplied", time: "clock", uniforms },
      },
    ]);
  let release = bind();
  let current = trackRenderTimeline(app);
  context.onCleanup(() => release());
  return function update(step: number) {
    if (!current()) {
      release();
      release = bind();
      current = trackRenderTimeline(app);
    }
    const { centerX, centerZ, radius, phase, round } = app.world.get(match, Ring);
    time = step / 60;
    visible = radius > 0 && (phase === "waiting" || phase === "closing");
    if (!visible) return;
    uniforms.closing = Number(phase === "closing");
    uniforms.danger = (round - 1) / 5;
    uniforms.circumference = Math.max(1, Math.round(radius * 2)) * Math.PI;
    for (const point of circle) {
      point.base.x = point.top.x = centerX + radius * point.x;
      point.base.z = point.top.z = centerZ + radius * point.z;
    }
  };
}
