import { expect, test } from "bun:test";
import { createModelSurface3D, type ModelSurfacePart3D } from "./index";

const generation = Symbol();
const blade: ModelSurfacePart3D = {
  primitive: 2,
  instance: 0,
  triangles: 3,
  area: (triangle) => [1, 3, 0][triangle]!,
  point: (triangle, u, v) => ({
    position: { x: u, y: v, z: triangle },
    normal: { x: 0, y: 0, z: 1 },
  }),
};

test("area and mask select half-open triangle intervals across instances", () => {
  const parts = [blade, { ...blade, instance: 1 }];
  const all = createModelSurface3D("blade", generation, parts);
  expect(all.attach(0.124, 0, 0).triangle).toBe(0);
  expect(all.attach(0.125, 0, 0).triangle).toBe(1);
  expect(all.attach(0.5, 0, 0)).toMatchObject({ instance: 1, triangle: 0 });
  const mask = createModelSurface3D("blade", generation, parts, [0, 1, 1, 3, 0, 0]);
  expect(mask.attach(0, 0, 0)).toMatchObject({ instance: 0, triangle: 1 });
  expect(mask.attach(0.499, 0, 0).instance).toBe(0);
  expect(mask.attach(0.5, 0, 0)).toMatchObject({ instance: 1, triangle: 0 });
  expect(mask.attach(0.999, 0, 0)).toMatchObject({ instance: 1, triangle: 0 });
  const location = mask.attach(0, 0.75, 0.625);
  expect(all.at(location).position).toEqual({ x: 0.25, y: 0.375, z: 1 });
  expect(() => all.at({ ...location, triangle: 2 })).toThrow("zero area");
  expect(() => all.at({ ...location, u: 1 })).toThrow("invalid location");
});

test("empty selections and malformed masks identify the binding before emission", () => {
  const select = (weights: number[]) => createModelSurface3D("blade", generation, [blade], weights);
  expect(() => select([0, 0, 1])).toThrow(/blade.*positive weighted area/);
  expect(() => select([0, 0, 0])).toThrow(/blade.*positive weighted area/);
  expect(() => select([1])).toThrow(/blade.*3 triangle weights/);
  expect(() => select([1, -1, 0])).toThrow(/blade.*triangle 1/);
  expect(() => select([Infinity, 1, 0])).toThrow(/blade.*triangle 0/);
});
