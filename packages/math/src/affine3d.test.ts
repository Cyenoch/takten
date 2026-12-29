import { expect, test } from "bun:test";
import { affine3D as matrix, type Pose3D } from "./index";

const pose: Pose3D = {
  x: 5,
  y: -7,
  z: 2,
  qx: 0,
  qy: 0,
  qz: 0,
  qw: 1,
  scaleX: 1,
  scaleY: 1,
  scaleZ: 1,
};
const from = (init: Partial<Pose3D>) => matrix.fromTRS(matrix.identity(), { ...pose, ...init });

test("a reflected quarter turn preserves points through composition and in-place inversion", () => {
  const m = from({ qz: Math.SQRT1_2, qw: Math.SQRT1_2, scaleY: -3 });
  const point = { x: 2, y: 1, z: 5 };
  matrix.transformPoint(point, m, point);
  expect(point.x).toBeCloseTo(8, 12);
  expect(point.y).toBeCloseTo(-5, 12);
  expect(point.z).toBe(7);
  const result = matrix.decompose(m);
  expect(result.scaleX).toBeCloseTo(-1, 12);
  expect(result.scaleY).toBeCloseTo(3, 12);
  matrix.invert(m, m);
  matrix.transformPoint(point, m, point);
  expect(point.x).toBeCloseTo(2, 12);
  expect(point.y).toBeCloseTo(1, 12);
  expect(point.z).toBeCloseTo(5, 12);
  matrix.multiply(m, m, from(result));
  for (const [key, value] of Object.entries(matrix.identity())) {
    expect(m[key as keyof typeof m]).toBeCloseTo(value, 12);
  }
});

test("shear survives inversion but fails TRS decomposition even for a tiny axis", () => {
  const m = from({ scaleY: 1e-9 });
  m.m01 = 1e-11;
  expect(() => matrix.decompose(m)).toThrow(/shear/);
  const inverse = matrix.invert(matrix.identity(), m);
  const copy = { ...m };
  expect(matrix.tryInvert(copy, copy)).toEqual(inverse);
  matrix.multiply(m, inverse, m);
  expect(m.m01).toBeCloseTo(0, 12);
  expect(m.m11).toBeCloseTo(1, 12);
  for (const basis of [from({ scaleX: 0 }), { ...matrix.identity(), m00: 1e-15, m10: 1 }]) {
    const previous = { ...basis };
    expect(matrix.tryInvert(basis, basis)).toBeUndefined();
    expect(basis).toEqual(previous);
    expect(() => matrix.determinant(basis)).toThrow(/degenerate/);
    expect(() => matrix.invert(matrix.identity(), basis)).toThrow(/degenerate/);
    expect(() => matrix.decompose(basis)).toThrow(/degenerate/);
  }
  expect(() => matrix.normalizeRotation({ ...pose, qw: 0 })).toThrow(/quaternion/);
});

test("the shortest quaternion arc has constant angular speed and opposite signs keep the pose", () => {
  const turn = { ...pose, qy: 1, qw: 0, scaleX: 5, y: 1 };
  const quarter = matrix.interpolate({ ...pose }, pose, turn, 0.25);
  expect(quarter.qy).toBeCloseTo(0.3826834323650898, 10);
  expect(quarter.y).toBe(-5);
  expect(quarter.scaleX).toBe(2);
  const same = matrix.interpolate({ ...pose }, turn, { ...turn, qy: -1 }, 0.5);
  expect(same.qy).toBe(1);
  expect(same.qw).toBe(0);
  for (const axis of ["qx", "qy", "qz"]) {
    const turned = from({ [axis]: 1, qw: 0 });
    expect(from(matrix.decompose(turned))).toEqual(turned);
  }
});
