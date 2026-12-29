import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { affine3D } from "@takten/math";
import { view3D } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, Transform3D, transformPlugin } from "@takten/transform";
import {
  detailBlend3D,
  FoliageBender3D,
  graphics3D,
  sampleFoliage3D,
  setFoliageWind3D,
  type FoliageSample3D,
} from "./index";

test("continuous detail follows the stricter distance or physical error limit", () => {
  const policy = { transition: 0.5, minimumDistance: 10, tolerance: 4 };
  expect(detailBlend3D(policy, 15, 2)).toBe(0);
  expect(detailBlend3D(policy, 12.5, 0)).toBe(0.5);
  expect(detailBlend3D(policy, 25, 3)).toBe(0.5);
  expect(detailBlend3D(policy, 7, 0)).toBe(1);
  expect(detailBlend3D(policy, 70, 4)).toBe(1);
  expect(detailBlend3D(policy, 0, Infinity)).toBe(1);
});

test("a moving actor leaves a world-anchored wake per camera and a restore clears it", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16, presentationEntities: 16, stepRate: 60, seed: 7, rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D({ storage: "presentation" })),
  );
  const world = app.presentation;
  const actor = world.spawn();
  addTransform3D(world, actor);
  world.add(actor, FoliageBender3D, { radius: 1 });
  const camera = world.spawn();
  const view = (x: number, seat = 0) =>
    view3D({
      camera,
      cameraWorld: world,
      seat,
      pose: { ...affine3D.identity(), m03: x },
      projection: { kind: "orthographic", height: 16, near: 0.1, far: 50 },
      viewport: { x: 0, y: 0, width: 160, height: 90 },
      clearColor: 0,
    });
  const wind = (time: number) =>
    setFoliageWind3D(app, { time, directionX: 1, directionZ: 0, speed: 2, gust: 0.5 });
  function push(sample: FoliageSample3D, x: number) {
    const col = Math.floor(((x - sample.originX) * 256) / 48);
    const row = Math.floor((-sample.originZ * 256) / 48);
    return (sample.bend?.[(row * 256 + col) * 2] ?? 128) - 128;
  }
  app.step();
  app.frame(0);
  expect(sampleFoliage3D(app, view(0), 1)).toBeUndefined();
  wind(1);
  const first = sampleFoliage3D(app, view(0), 1)!;
  expect(first.wind).toEqual(new Float32Array([1, 0, 2.5, 1]));
  const initial = push(first, 0.3);
  expect(initial).toBeGreaterThan(50);
  expect(push(first, -0.3)).toBe(-initial);
  const { firstRow, endRow } = first.bounds!;
  expect(firstRow).toBeGreaterThan(0);
  expect(endRow).toBeLessThan(256);
  expect(first.bend!.subarray(0, (firstRow + 1) * 512).every((value) => value === 128)).toBe(true);
  expect(first.bend!.subarray((endRow - 1) * 512).every((value) => value === 128)).toBe(true);
  expect(sampleFoliage3D(app, view(0), 1)!.revision).toBe(first.revision);
  expect(sampleFoliage3D(app, view(80, 1), 1)!.bend).toBeUndefined();
  const high = view(30, 2);
  const downward = { ...high, pose: { ...high.pose, m02: 0.6, m12: 0.8, m22: 0, m13: 40 } };
  expect(push(sampleFoliage3D(app, downward, 1)!, 0.3)).toBe(initial);
  world.setField(actor, Transform3D, "x", 4);
  app.frame(0);
  wind(1.1);
  const moved = sampleFoliage3D(app, view(1), 1)!;
  expect(push(moved, 0.3)).toBeGreaterThan(0);
  expect(push(moved, 0.3)).toBeLessThan(initial);
  expect(push(moved, 4.3)).toBeGreaterThan(50);
  expect(moved.revision).toBeGreaterThan(first.revision);
  world.remove(actor, FoliageBender3D);
  wind(3);
  expect(sampleFoliage3D(app, view(1), 1)!.bend).toBeUndefined();
  world.add(actor, FoliageBender3D);
  wind(4);
  expect(sampleFoliage3D(app, view(1), 1)!.bend).toBeDefined();
  app.advanceTimelineEpoch();
  world.remove(actor, FoliageBender3D);
  expect(sampleFoliage3D(app, view(1), 1)).toBeUndefined();
  wind(1);
  expect(sampleFoliage3D(app, view(1), 1)!.bend).toBeUndefined();
  setFoliageWind3D(app, undefined);
  expect(sampleFoliage3D(app, view(1), 1)).toBeUndefined();
});
