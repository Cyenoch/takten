import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import {
  ShoreRipples3D,
  supportAt3D,
  supportRay3D,
  waterPlane3D,
  type SupportPlane3D,
} from "./index";

test("a bridge, the water below it and an island resolve at their own elevations", () => {
  const inlet = waterPlane3D({
    id: "inlet",
    height: -0.48,
    edges: [
      -9, -8, 9, -8, 9, -8, 9, 8, 9, 8, -9, 8, -9, 8, -9, -8, -2, 0, 0, -2, 0, -2, 2, 0, 2, 0, 0, 2,
      0, 2, -2, 0,
    ],
  });
  const bridge: SupportPlane3D = {
    id: "bridge",
    kind: "bridge",
    material: "wood",
    height: 0.25,
    floor: 0,
    contains: (x, z) => x < -3 && Math.abs(z) < 1,
  };
  const surfaces = [inlet, bridge];
  const wet = { water: true };
  expect(supportAt3D(surfaces, 0, 0, wet)).toBeUndefined();
  expect(supportAt3D(surfaces, 2.1, 0)).toBeUndefined();
  expect(supportAt3D(surfaces, 2.1, 0, wet)?.kind).toBe("water");
  expect(supportAt3D(surfaces, -5, 0, wet)?.point.y).toBe(0.25);
  expect(supportAt3D(surfaces, -5, 0, { ...wet, maxY: 0 })?.point.y).toBe(-0.48);
  const ray = { origin: { x: -5, y: 0, z: 0 }, direction: { x: 0, y: -1, z: 0 }, near: 0, far: 10 };
  expect(supportRay3D(surfaces, ray, wet)?.id).toBe("inlet");
  expect(inlet.contains(-9.01, 0)).toBeFalse();
  expect(inlet.contains(4, 8.01)).toBeFalse();
  expect(inlet.contains(4, 8)).toBeTrue();
  expect(inlet.contains(-9, -8)).toBeTrue();
});

test("moving a shoreline or editing the bed changes the available water, including below a height ceiling", () => {
  const survey = {
    id: "lake",
    height: 0,
    edges: [-1, -2, 1, -2, 1, -2, 1, 2, 1, 2, -1, 2, -1, 2, -1, -2],
  };
  const pose = { ...affine3D.identity(), m03: 5, m10: 0.5, m13: 2 };
  const field = { width: 16, depth: 16, columns: 1, rows: 1, heights: [2, 2, 2, 2] };
  const bed = {
    id: "bed",
    floor: 0,
    material: "stone",
    kind: "terrain" as const,
    field,
    local: affine3D.identity(),
  };
  const lake = waterPlane3D(survey, pose, bed);
  expect(lake.contains(0, 0)).toBeFalse();
  expect(lake.contains(4.5, 0)).toBeFalse();
  expect(lake.contains(5.5, 0)).toBeTrue();
  expect(supportAt3D([lake], 5.5, 0, { water: true })?.point.y).toBe(2.25);
  const raised = waterPlane3D(survey, pose, { ...bed, field: { ...field, heights: [3, 3, 3, 3] } });
  expect(supportAt3D([raised], 5.5, 0, { water: true, maxY: 2.5 })).toBeUndefined();
});

test("rain and interactions share a bounded sample, and rewinding a held wake reproduces it", () => {
  const input = new ShoreRipples3D();
  const pose = { ...affine3D.identity(), m03: 240, m23: -600 };
  const wind = { time: 70, directionX: 1, directionZ: 0, speed: 1.5, gust: 0.25 };
  function render(age: number) {
    input.begin();
    for (let i = 0; i < 1000; i++) input.add(i, 23, 0.1, 0.5);
    input.add(241, -598, age, 1, 1.2);
    return input.uniforms(pose, wind);
  }
  const start = render(0.1);
  const strong = (sample: typeof start) => Object.values(sample).find((v) => v[0] === 241);
  const spread = strong(start)!;
  expect(spread[1]).toBe(-598);
  expect(strong(render(0.3))![2]).toBeGreaterThan(spread[2]);
  expect(strong(render(1.2))).toBeUndefined();
  expect(render(0.1)).toEqual(start);
  expect(Object.keys(start).length).toBeLessThan(20);
  expect(start.shoreWind[0]).toBe(1);
  expect(start.shoreZ[3]).toBe(-600);
});
