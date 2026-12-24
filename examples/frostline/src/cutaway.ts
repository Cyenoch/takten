import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { readInput } from "@takten/input";
import { Render, intersectPlane3D, type ScreenRay3D } from "@takten/render";
import { controls } from "./input";
import type { Fighter } from "./state";

export function cutaway(app: App, camera: EntityId) {
  const input = readInput(app, controls);
  const render = app.get(Render);
  const view = { world: "presentation" as const, entity: camera, seat: 0 };
  const aimRay: ScreenRay3D = {
    origin: { x: 0, y: 0, z: 0 },
    direction: { x: 0, y: 0, z: -1 },
    near: 0,
    far: 1,
  };
  const pivotPlaneOrigin = { x: 0, y: 1.06, z: 0 };
  const upNormal = { x: 0, y: 1, z: 0 };

  return (
    eyeX: number,
    eyeZ: number,
    width: number,
    height: number,
    hero: Fighter,
    c: number,
    s: number,
    reduced: boolean,
    playing: boolean,
  ) => {
    const { spatial } = render;
    if (spatial.kind !== "rendered") return;
    if (!playing) return spatial.setCutaway(view, undefined);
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
    spatial.setCutaway(view, {
      at: { x, y: 1.06, z },
      groups: 1,
      radiusPixels: (render.size.height * 2.05) / height,
      fadeSeconds: reduced ? 0 : 0.1,
    });
  };
}
