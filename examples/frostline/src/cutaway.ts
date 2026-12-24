import { Camera3D, CameraRig3D } from "@takten/camera";
import type { App } from "@takten/core";
import { Billboard3D, Environment3D, Surface3D } from "@takten/graphics3d";
import { readInput } from "@takten/input";
import { detCos } from "@takten/math";
import {
  defineShader,
  PostShader,
  RenderTarget2D,
  shaderHandle,
  targetTexture,
} from "@takten/render";
import { Transform3D } from "@takten/transform";
import { controls } from "./input";
import { fieldMask, foregroundLayer } from "./layers";
import type { Models } from "./models";
import type { Cover } from "./outpost";
import { type Fighter, foreshortening, pitch } from "./state";

// A small second orthographic view omits the foreground layer. Only actors
// already visible to the player exist in this view. Fog grades the composite.
const aperture = defineShader({
  name: "Canopy",
  uniforms: {},
  fragment: `
vec4 effect(vec2 uv) {
  float d = length(uv-.5);
  float window = 1.-smoothstep(.25,.495,d);
  return source(uv) * (.83 * window);
}`,
});
const span = 4.1;
const rise = detCos(pitch);
const depth = rise / foreshortening;

export function cutaway(app: App, { world, assets, node }: Models, objects: readonly Cover[]) {
  const input = readInput(app, controls);
  const texture = targetTexture(assets, "through-canopy");
  const pivot = node({ y: 1.06 });
  const camera = node({});
  world.add(camera, Camera3D, {
    active: false,
    projection: "orthographic",
    height: span,
    layerMask: fieldMask,
    near: 0.1,
    far: 80,
  });
  world.add(camera, CameraRig3D, { subject: pivot, mode: "orbit", distance: 32, pitch });
  world.add(camera, Environment3D, { toneMapping: "neutral", shadows: false });
  world.add(camera, RenderTarget2D, { texture, width: 256, height: 256, clearAlpha: 0 });
  world.add(camera, PostShader, { shader: shaderHandle(assets, aperture) });
  const lens = node({});
  world.add(lens, Billboard3D, {
    layer: foregroundLayer,
    texture,
    width: span,
    height: span,
    visible: false,
  });
  world.add(lens, Surface3D, { kind: "basic", alphaMode: "blend" });
  let amount = 0;

  return (
    eyeX: number,
    eyeZ: number,
    width: number,
    height: number,
    hero: Fighter,
    heading: number,
    c: number,
    s: number,
    dt: number,
    reduced: boolean,
    playing: boolean,
  ) => {
    if (!playing) {
      if (amount) {
        world.setField(camera, Camera3D, "active", false);
        world.setField(lens, Billboard3D, "visible", false);
        amount = 0;
      }
      return;
    }
    const pointer = input.pointer;
    const mouse = hero.pointerAim && pointer.seen && pointer.canvasWidth && pointer.canvasHeight;
    const distance = Math.min(width, height) * 0.21;
    const dx = mouse
      ? (pointer.x / pointer.canvasWidth - 0.5) * width
      : distance * (c * hero.aimX + s * hero.aimZ);
    const dz = mouse
      ? ((pointer.y / pointer.canvasHeight - 0.5) * height) / foreshortening
      : distance * (c * hero.aimZ - s * hero.aimX);
    const x = eyeX + c * dx - s * dz;
    const z = eyeZ + s * dx + c * dz;
    const blocked = objects.some((part) => {
      if (part.height <= 1.55) return false;
      const reach = (part.type === "relay" ? 7.3 : part.height) * depth;
      const rx = part.x - x,
        rz = part.z - z;
      const right = Math.abs(c * rx + s * rz) - part.hx * Math.abs(c) - part.hz * Math.abs(s);
      const down =
        Math.abs(c * rz - s * rx - reach * 0.5 + 1.06 * depth) -
        part.hz * Math.abs(c) -
        part.hx * Math.abs(s) -
        reach * 0.5;
      return right < span * 0.5 && down * foreshortening < span * 0.5;
    });
    const delta = reduced ? 1 : dt * 10;
    amount = blocked ? Math.min(1, amount + delta) : Math.max(0, amount - delta);
    world.setField(camera, Camera3D, "active", amount > 0);
    world.setField(lens, Billboard3D, "visible", amount > 0);
    if (!amount) return;
    world.set(pivot, Transform3D, { x, z });
    world.setField(camera, CameraRig3D, "yaw", -heading);
    // Slide toward the eye on the same projection ray, above the tallest roof.
    world.set(lens, Transform3D, {
      x: x - s * rise * 20,
      y: 1.06 + foreshortening * 20,
      z: z + c * rise * 20,
    });
    world.setField(lens, Surface3D, "opacity", amount);
  };
}
