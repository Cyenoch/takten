import { SHIELD_SHADER } from "@project/shaders.gen";
import {
  VisualEffects,
  vfxMaterialValues,
  type VfxShader,
  type VfxSample,
} from "@takten/animation/vfx";
import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { Surface3D } from "@takten/graphics3d";
import { Render, surfaceHandle } from "@takten/render";
import type { PlatformInput } from "@takten/platform";
import { Guardian, Impact } from "./rules";

export const shieldFile = "shield.vfx.json";

export function shield(app: App, owner: EntityId, shell: EntityId, input: PlatformInput) {
  const { spatial } = app.get(Render);
  const map = app.get(Assets).texture("glow.png");
  const effects = app.get(VisualEffects);
  const handle = app.get(Assets).asset("vfx", shieldFile);
  const world = app.presentation;
  const start = () =>
    effects.start(handle, {
      seed: 42,
      clock: "scaled",
      anchor: { world, entity: shell },
      parameters: { radius: app.world.getField(owner, Guardian, "radius") },
    });
  let instance: ReturnType<typeof start> | undefined;
  function active() {
    if (!instance || instance.state === "retired") instance = start();
    return instance;
  }
  const unbind = input.onEvent((event) => {
    if (event.type !== "keydown") return;
    const layer = ["KeyL", "KeyI", "KeyO", "KeyG", "KeyC"].indexOf(event.code);
    if (layer < 0) return;
    active().setParameters({
      layers: [0, 1, 2, 3].map((index) => Number(layer === 4 || index === layer)),
    });
  });
  const listen = app.onceEvent(
    Impact,
    (e) => e.owner,
    (e, step, occurrence) => {
      if (e.owner !== owner) return;
      active().send({
        name: "impact",
        key: owner,
        step,
        occurrence,
        values: { direction: [e.localX, e.localY, e.localZ], strength: e.strength },
      });
    },
  );

  return {
    release() {
      unbind();
      listen();
      instance?.cancel();
      if (spatial.kind === "rendered" && world.isAlive(shell))
        world.setField(shell, Surface3D, "shader", 0);
    },
    draw() {
      const play = active();
      const radius = app.world.getField(owner, Guardian, "radius");
      if (play.sample.parameters.radius !== radius) play.setParameters({ radius });
      drawShield(app, shell, play.sample, SHIELD_SHADER, map);
    },
  };
}

export function drawShield(
  app: App,
  shell: EntityId,
  sample: VfxSample,
  shader: VfxShader,
  map: number,
) {
  const { spatial } = app.get(Render);
  if (spatial.kind !== "rendered") return;
  if (!shader.spatial) throw new Error(shieldFile + ": expected spatial shader shield");
  const world = app.presentation;
  const handle = surfaceHandle(shader);
  if (world.getField(shell, Surface3D, "shader") !== handle)
    world.set(shell, Surface3D, {
      shader: handle,
      color: 0xffffff,
      opacity: 1,
      sourceAlpha: "premultiplied",
      wrapU: "repeat",
      wrapV: "repeat",
    });
  spatial.bindUniforms({ world: "presentation", entity: shell }, shader).commit({
    ...vfxMaterialValues(shader, sample),
    ...(shader.spatial.map && { map }),
  });
}
