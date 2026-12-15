import { Read } from "@takten/ecs";
import { mat2d } from "@takten/math";
import type { DebugLayer } from "@takten/render";
import { GlobalTransform2D } from "@takten/transform";

import { LightOccluder2D, PointLight2D } from "./index";

const OCCLUDER = 0xb48cff;

/** Ranges of point lights in their colour, and outlines of occluders. */
export const lightsDebug: DebugLayer = {
  name: "lights",
  create(app) {
    if (!app.plugins.includes("light2d")) return undefined;
    const { world } = app;
    const lights = world.query(Read(PointLight2D), Read(GlobalTransform2D));
    const [light, at] = lights.cursors;
    const occluders = world.query(Read(LightOccluder2D), Read(GlobalTransform2D));
    const [occluder, matrix] = occluders.cursors;
    const point = { x: 0, y: 0 };
    return {
      draw(out) {
        for (let i = 0, n = lights.count(); i < n; i++) {
          lights.seek(i);
          if (light.enabled) out.circle(at.tx, at.ty, light.range, { color: light.color });
        }
        for (let i = 0, n = occluders.count(); i < n; i++) {
          occluders.seek(i);
          if (!occluder.enabled || occluder.pointCount < 2) continue;
          const points: number[] = [];
          for (let p = 0; p < occluder.pointCount; p++) {
            const x = occluder.points.get(2 * p);
            mat2d.transformPoint(point, matrix, x, occluder.points.get(2 * p + 1));
            points.push(point.x, point.y);
          }
          out.path(points, occluder.closed, { color: OCCLUDER });
        }
      },
    };
  },
};
