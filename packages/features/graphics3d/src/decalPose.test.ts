import { expect, test } from "bun:test";
import { affine3D, type Vec3 } from "@takten/math";
import { decalPose3D } from "./index";

const point = { x: 3, y: -2, z: 4 };
const up = { x: 0, y: 1, z: 0 };
const depth = 0.14;

function frame(normal: Vec3, roll = 0) {
  return affine3D.fromTRS(affine3D.identity(), decalPose3D({ point, normal }, depth, roll));
}

test("a projector straddles its contact on walls, slopes, floors and ceilings", () => {
  for (const normal of [
    up,
    { x: 0, y: -1, z: 0 },
    { x: -1, y: 0, z: 0 },
    { x: 0, y: 0, z: -1 },
    { x: 0, y: 0.8, z: 0.6 },
    { x: 0.6, y: 0, z: 0.8 },
  ]) {
    const basis = frame(normal, 0.74);
    expect(affine3D.determinant(basis)).toBeCloseTo(1, 12);
    expect(basis.m02).toBeCloseTo(normal.x, 12);
    expect(basis.m12).toBeCloseTo(normal.y, 12);
    expect(basis.m22).toBeCloseTo(normal.z, 12);
    const center = affine3D.transformPoint({ ...point }, basis, { x: 0, y: 0, z: -depth / 2 });
    for (const axis of ["x", "y", "z"] as const) {
      expect(center[axis]).toBeCloseTo(point[axis], 12);
    }
  }
});

test("the top of a ground mark points north and rolls about the outward normal", () => {
  const facing = frame({ x: 0, y: 4, z: 0 });
  expect(facing.m21).toBeCloseTo(-1, 12);
  expect(facing.m13).toBeCloseTo(point.y + depth / 2, 12);
  const turned = frame(up, Math.PI / 2);
  expect(turned.m01).toBeCloseTo(-1, 12);
  expect(turned.m13).toBe(facing.m13);
});

test("invalid projection inputs identify the offending value", () => {
  expect(() => frame({ x: 0, y: 0, z: 0 })).toThrow(/normal/);
  expect(() => frame({ ...up, z: Infinity })).toThrow(/normal/);
  expect(() => frame(up, NaN)).toThrow(/roll/);
  expect(() => decalPose3D({ point: { ...point, x: NaN }, normal: up }, depth)).toThrow(/point/);
  expect(() => decalPose3D({ point, normal: up }, 0)).toThrow(/depth/);
});
