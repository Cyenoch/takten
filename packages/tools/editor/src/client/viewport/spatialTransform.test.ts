import { expect, test } from "bun:test";
import { affine3D, type Pose3D } from "@takten/math";
import { view3D } from "@takten/render";
import { Object3D } from "three";

import { placeProxy, poseFromProxy, snapPosition } from "./spatialTransform";

const original: Pose3D = {
  x: 1,
  y: 0,
  z: 0,
  qx: 0,
  qy: 0,
  qz: 0,
  qw: 1,
  scaleX: 1,
  scaleY: 1,
  scaleZ: 1,
};
const parent = affine3D.fromTRS(affine3D.identity(), {
  ...original,
  x: 0,
  qz: Math.sin(Math.PI / 8),
  qw: Math.cos(Math.PI / 8),
  scaleX: 2,
});

test("moving a child along world X converts the drag through the rotated parent", () => {
  const proxy = new Object3D();
  const start = placeProxy(proxy, original, parent, "world");
  proxy.position.x += Math.SQRT2;
  const moved = poseFromProxy(start, proxy, "translate");
  expect(moved.x).toBeCloseTo(1.5);
  expect(moved.y).toBeCloseTo(-1);
  expect(moved.scaleX).toBe(1);
});

test("world-axis stretch that shears the child is rejected, local stretch is representable", () => {
  const proxy = new Object3D();
  const world = placeProxy(proxy, original, parent, "world");
  proxy.scale.x = 2;
  expect(() => poseFromProxy(world, proxy, "scale")).toThrow(/shear/);
  const local = placeProxy(proxy, original, parent, "local");
  proxy.scale.x = 2;
  expect(poseFromProxy(local, proxy, "scale")).toEqual({ ...original, scaleX: 2 });
});

test("snap reach is measured in logical pixels for both projections", () => {
  for (const height of [4, 16]) {
    for (const projection of [
      { kind: "orthographic" as const, height },
      { kind: "perspective" as const, fovY: Math.PI / 2 },
    ]) {
      const view = view3D({
        viewport: { x: 0, y: 0, width: 600, height: 400 },
        clearColor: 0,
        pose: { ...affine3D.identity(), m23: height / 2 },
        projection: { ...projection, near: 0.1, far: 100 },
      });
      const at = (pixels: number) => ({ x: (pixels * height) / 400, y: 0, z: 0 });
      expect(snapPosition(view, at(4), { x: 0, y: 0, z: 0 })).toEqual(at(0));
      expect(snapPosition(view, at(6), { x: 0, y: 0, z: 0 })).toEqual(at(6));
    }
  }
});
