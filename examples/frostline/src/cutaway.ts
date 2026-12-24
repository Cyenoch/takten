import { Camera3D, CameraRig3D } from "@takten/camera";
import type { App } from "@takten/core";
import { Billboard3D, Environment3D, Surface3D } from "@takten/graphics3d";
import { readInput } from "@takten/input";
import { detCos } from "@takten/math";
import {
  defineShader,
  intersectPlane3D,
  PostShader,
  RenderTarget2D,
  shaderHandle,
  targetTexture,
  type ScreenRay3D,
} from "@takten/render";
import { Transform3D } from "@takten/transform";
import { controls } from "./input";
import { fieldMask, foregroundLayer } from "./layers";
import type { Models } from "./models";
import { canopyHeight, type Cover } from "./outpost";
import { type Fighter, foreshortening, pitch } from "./state";

// A small second orthographic view omits the foreground layer. Only actors
// already visible to the player exist in this view. Fog grades the composite.
const aperture = defineShader({
  name: "Canopy",
  uniforms: {},
  fragment: `
vec4 effect(vec2 uv) {
  float d = length(uv-.5);
  float window = 1.-smoothstep(.30,.49,d);
  return source(uv) * (.88 * window);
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
  world.add(camera, RenderTarget2D, { texture, width: 384, height: 384, clearAlpha: 0 });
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
  let active = false;
  let shownOpacity = -1;
  const aimRay: ScreenRay3D = {
    origin: { x: 0, y: 0, z: 0 },
    direction: { x: 0, y: 0, z: -1 },
    near: 0,
    far: 1,
  };
  const pivotPlaneOrigin = { x: 0, y: 1.06, z: 0 };
  const upNormal = { x: 0, y: 1, z: 0 };

  function setVisible(on: boolean) {
    if (active === on) return;
    active = on;
    world.setField(camera, Camera3D, "active", on);
    world.setField(lens, Billboard3D, "visible", on);
  }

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
      if (amount || active) {
        setVisible(false);
        amount = 0;
        shownOpacity = -1;
      }
      return;
    }
    const pointer = input.pointer;
    const hit =
      hero.pointerAim && pointer.ray3D(aimRay)
        ? intersectPlane3D(aimRay, pivotPlaneOrigin, upNormal)
        : undefined;
    let x: number;
    let z: number;
    if (hit) {
      x = hit.x;
      z = hit.z;
    } else {
      const distance = Math.min(width, height) * 0.21;
      const dx = distance * (c * hero.aimX + s * hero.aimZ);
      const dz = distance * (c * hero.aimZ - s * hero.aimX);
      x = eyeX + c * dx - s * dz;
      z = eyeZ + s * dx + c * dz;
    }
    // Only activate the second camera when a tall roof actually occludes the aim target.
    const blocked = objects.some((part) => {
      if (part.height <= 1.55) return false;
      const top = canopyHeight(part);
      const reach = Math.max(0, top - 1.06) * depth;
      const rx = part.x - x,
        rz = part.z - z;
      const right = Math.abs(c * rx + s * rz) - part.hx * Math.abs(c) - part.hz * Math.abs(s);
      const ahead = c * rz - s * rx;
      const halfDepth = part.hz * Math.abs(c) + part.hx * Math.abs(s);
      return right < 1.15 && ahead > -halfDepth - 0.35 && ahead < reach + halfDepth + 0.35;
    });
    const delta = reduced ? 1 : dt * 10;
    amount = blocked ? Math.min(1, amount + delta) : Math.max(0, amount - delta);
    setVisible(amount > 0);
    if (!amount) return;
    world.set(pivot, Transform3D, { x, z });
    world.setField(camera, CameraRig3D, "yaw", -heading);
    // Slide toward the eye on the same projection ray, above the tallest roof.
    world.set(lens, Transform3D, {
      x: x - s * rise * 20,
      y: 1.06 + foreshortening * 20,
      z: z + c * rise * 20,
    });
    const opacity = Math.round(amount * 16) / 16;
    if (opacity !== shownOpacity) {
      shownOpacity = opacity;
      world.setField(lens, Surface3D, "opacity", opacity);
    }
  };
}
