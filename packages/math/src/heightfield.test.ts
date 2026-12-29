import { expect, test } from "bun:test";
import {
  affine3D,
  editHeightfield,
  heightfieldAt,
  heightfieldChangeBounds,
  heightfieldMesh,
  heightfieldPeak,
  heightfieldRayDistance,
  heightfieldWorldY,
  updateHeightfieldMesh,
} from "./index";

test("height queries follow each side of the source diagonal through the outer edges", () => {
  const field = { width: 8, depth: 2, columns: 2, rows: 1, heights: [0, 8, 4, 0, 6, 10] };
  expect(heightfieldAt(field, -3, -0.5)).toBe(3);
  expect(heightfieldAt(field, -2, 0)).toBe(6);
  expect(heightfieldAt(field, -1, 0.5)).toBe(3);
  expect(heightfieldAt(field, 0, 0)).toBe(2);
  expect(heightfieldAt(field, 4, 0)).toBe(8);
  expect(heightfieldAt(field, 2, 1)).toBe(5);
  expect(heightfieldAt(field, -4, -1)).toBe(0);
  expect(heightfieldAt(field, 4, 1)).toBe(10);
  expect(heightfieldAt(field, 4.000000000000001, 0)).toBeUndefined();
  expect(heightfieldAt(field, 0, -1.01)).toBeUndefined();
});

test("the two ends of the diagonal retain the exact authored perimeter samples", () => {
  const field = { width: 2, depth: 2, columns: 1, rows: 1, heights: [30, 0.1, 0.2, 1] };
  expect(heightfieldAt(field, -1, 1)).toBe(0.1);
  expect(heightfieldAt(field, 1, -1)).toBe(0.2);
});

test("world grounding includes transformed edges and uses the tilted plane at the hit", () => {
  const level = { width: 4, depth: 2, columns: 1, rows: 1, heights: [1, 1, 1, 1] };
  const upright = { ...affine3D.identity(), m00: 0.5, m11: -2, m13: 5 };
  expect(heightfieldWorldY(level, upright, 4, -1)).toBe(2);
  expect(heightfieldWorldY(level, upright, 4.000000000000001, -1)).toBeUndefined();
  expect(heightfieldWorldY(level, upright, 4.01, -1)).toBeUndefined();
  const translated = { ...affine3D.identity(), m00: 0.7, m03: 4.1 };
  const inverse = affine3D.invert(affine3D.identity(), translated);
  expect(heightfieldWorldY(level, inverse, 5.5, 0)).toBe(1);
  expect(heightfieldWorldY(level, inverse, 5.50001, 0)).toBeUndefined();

  // Inverse X rotation. Local z depends on the height being solved for.
  const tilted = { ...affine3D.identity(), m11: 0.8, m12: 0.6, m21: -0.6, m22: 0.8 };
  expect(heightfieldWorldY(level, tilted, 0, 0)).toBeCloseTo(1.25, 12);
  expect(heightfieldWorldY(level, tilted, 0, 1.4)).toBeCloseTo(0.2, 12);
  expect(heightfieldWorldY(level, tilted, 0, -0.21)).toBeUndefined();
  expect(heightfieldWorldY(level, tilted, 2.01, 0)).toBeUndefined();
  const shear = { ...affine3D.identity(), m01: -0.5, m13: 3 };
  expect(heightfieldWorldY(level, shear, -3, 1)).toBe(-2);
  expect(heightfieldWorldY(level, shear, -3.01, 1)).toBeUndefined();
  expect(heightfieldWorldY(level, { ...shear, m01: 1e-18 }, 0, 0)).toBe(-2);
});

test("axis-aligned scaling keeps the perimeter when the inverse rounds past the last cell", () => {
  const field = { width: 27, depth: 19, columns: 1, rows: 1, heights: [0, 1, 2, 3] };
  const pose = { ...affine3D.identity(), m00: 0.45, m22: -0.45 };
  const local = affine3D.invert(affine3D.identity(), pose);
  for (const x of [-13.5, 13.5]) {
    for (const z of [-9.5, 9.5]) {
      const y = heightfieldAt(field, x, z)!;
      const point = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, pose, { x, y, z });
      const ray = {
        origin: { ...point, y: y + 1 },
        direction: { x: 0, y: -1, z: 0 },
        near: 1,
        far: 1,
      };
      expect(heightfieldWorldY(field, local, point.x, point.z)).toBe(y);
      expect(heightfieldRayDistance(field, local, ray)).toBe(1);
      const origin = { ...ray.origin, x: point.x * 1.000001 };
      expect(heightfieldRayDistance(field, local, { ...ray, origin })).toBeUndefined();
    }
  }
});

test("a vertical line can meet both faces, touch the diagonal or cross several cells", () => {
  const field = { width: 2, depth: 2, columns: 1, rows: 1, heights: [1, -1, -1, 1] };
  // At world (x, z) = (0, 0), local (X, Y, Z) = (y, 0, y).
  const across = { ...affine3D.identity(), m00: 0, m01: 1, m10: 1, m11: 0, m21: 1 };
  expect(heightfieldWorldY(field, across, 0, 0)).toBe(0.5);
  expect(heightfieldWorldY(field, across, -1, 0)).toBe(0);
  expect(heightfieldWorldY(field, across, 1, 0)).toBe(1);
  expect(heightfieldWorldY(field, across, 1.01, 0)).toBeUndefined();
  const ridge = { ...field, width: 3, columns: 3, heights: [1, 1, -1, -1, -1, -1, -1, -1] };
  const alongX = { ...across, m21: 0 };
  expect(heightfieldWorldY(ridge, alongX, 0, 0)).toBe(-1);
  expect(heightfieldWorldY(ridge, { ...alongX, m01: -1 }, 0, 0)).toBe(1);
});

test("a height ceiling can select a second triangle of the same folded sheet", () => {
  const field = { width: 2, depth: 2, columns: 1, rows: 1, heights: [1, -1, -1, 1] };
  const across = { ...affine3D.identity(), m00: 0, m01: 1, m10: 1, m11: 0, m21: 1 };
  const normal = { x: 0, y: 0, z: 0 };
  expect(heightfieldWorldY(field, across, 0, 0, 0.5, normal)).toBe(0.5);
  expect(normal.x).toBeCloseTo(-1 / Math.sqrt(6), 12);
  expect(normal.y).toBeCloseTo(2 / Math.sqrt(6), 12);
  expect(normal.z).toBeCloseTo(1 / Math.sqrt(6), 12);
  expect(heightfieldWorldY(field, across, 0, 0, 0.49, normal)).toBe(-0.5);
  expect(normal.x).toBeCloseTo(1 / Math.sqrt(6), 12);
  expect(normal.y).toBeCloseTo(2 / Math.sqrt(6), 12);
  expect(heightfieldWorldY(field, across, 0, 0, -0.51)).toBeUndefined();
  expect(heightfieldWorldY(field, affine3D.identity(), 1, 1, 0.99)).toBeUndefined();
});

test("contact normals match the incident triangles including the seam and mirrored perimeter", () => {
  const field = { width: 4, depth: 2, columns: 1, rows: 1, heights: [0, 4, 4, 0] };
  const local = { ...affine3D.identity(), m00: -2, m11: 0.5, m12: 1 };
  const normal = { x: 0, y: 0, z: 0 };
  expect(heightfieldWorldY(field, local, 1, -1, Infinity, normal)).toBe(2);
  expect(normal.x).toBeCloseTo(2 / Math.sqrt(5.25), 12);
  expect(normal.y).toBeCloseTo(0.5 / Math.sqrt(5.25), 12);
  expect(normal.z).toBeCloseTo(-1 / Math.sqrt(5.25), 12);
  for (const x of [1, -1]) {
    const ray = { origin: { x, y: 8, z: 0 }, direction: { x: -x, y: 0, z: 0 }, near: 1, far: 1 };
    expect(heightfieldRayDistance(field, local, ray, undefined, normal)).toBe(1);
    expect(Math.sign(normal.x)).toBe(x);
    expect(normal.x ** 2 + normal.y ** 2 + normal.z ** 2).toBeCloseTo(1, 12);
  }
});

test("inverse roundoff keeps a vertical contact at a transformed corner or sharp crest", () => {
  const heights = [1, 0, -1, -1, 3, -2, 0, 1, 2];
  const field = { width: 2, depth: 4, columns: 2, rows: 2, heights };
  const pose = {
    m00: 0.7,
    m01: -1.3,
    m02: 0.3,
    m03: 4.1,
    m10: 0.6,
    m11: 0.4,
    m12: 0.2,
    m13: 1.9,
    m20: 0.9,
    m21: -0.2,
    m22: 1.2,
    m23: -3.5,
  };
  const local = affine3D.invert(affine3D.identity(), pose);
  for (const [index, y] of heights.entries()) {
    const point = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, pose, {
      x: Math.floor(index / 3) - 1,
      y,
      z: (index % 3) * 2 - 2,
    });
    // A folded sheet can intersect the line again above this vertex.
    expect(heightfieldWorldY(field, local, point.x, point.z)).toBeGreaterThanOrEqual(
      point.y - 1e-12,
    );
  }
});

test("terrain rays visit the nearest front face, including a thin ridge before a second hit", () => {
  const field = {
    width: 0.004,
    depth: 8,
    columns: 4,
    rows: 1,
    heights: [0, 0, 2, 2, 0, 0, 2, 2, 0, 0],
  };
  const local = affine3D.identity();
  const ray = {
    origin: { x: -0.003, y: 1, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    near: 0,
    far: 1,
  };
  expect(heightfieldRayDistance(field, local, ray)).toBeCloseTo(0.0015, 14);
  expect(heightfieldRayDistance(field, local, { ...ray, near: 0.002 })).toBeCloseTo(0.0035, 14);
  expect(heightfieldRayDistance(field, local, ray, (t) => t > 0.002)).toBeCloseTo(0.0035, 14);
  expect(heightfieldRayDistance(field, local, { ...ray, near: 0.002, far: 0.003 })).toBeUndefined();
  expect(heightfieldRayDistance(field, local, { ...ray, far: 0.0014 })).toBeUndefined();
  expect(
    heightfieldRayDistance(field, local, { ...ray, origin: { x: 0, y: 2, z: 0 } }),
  ).toBeCloseTo(0.001, 14);
});

test("level and sloping triangles keep the plane distance at and next to each clip endpoint", () => {
  const local = affine3D.identity();
  const step = 8 * Number.EPSILON;
  // At t = 10 the ray reaches x = 5 on the second triangle, at y = 0 or y = x / 2.
  for (const [heights, y] of [
    [[0.1, 0, 0, 0], 8],
    [[0.1, -20, 20, 20], 10.5],
  ] as const) {
    const field = { width: 80, depth: 80, columns: 1, rows: 1, heights };
    const ray = {
      origin: { x: -1, y, z: 0 },
      direction: { x: 0.6, y: -0.8, z: 0 },
      near: 0,
      far: 12,
    };
    expect(heightfieldRayDistance(field, local, ray, (t) => t === 10)).toBe(10);
    expect(heightfieldRayDistance(field, local, { ...ray, near: 10, far: 10 })).toBe(10);
    expect(heightfieldRayDistance(field, local, { ...ray, near: 10 - step })).toBe(10);
    expect(heightfieldRayDistance(field, local, { ...ray, far: 10 + step })).toBe(10);
    expect(heightfieldRayDistance(field, local, { ...ray, near: 10 + step })).toBeUndefined();
    expect(heightfieldRayDistance(field, local, { ...ray, far: 10 - step })).toBeUndefined();
  }
});

test("a horizontal ray preserves the shared distance to a lifted sloping plane", () => {
  const local = affine3D.identity();
  const direction = { x: 1, y: 0, z: 0 };
  // The plane y = 1 + x/2 coincides with the board across internal grid and diagonal seams.
  for (const [x, distance] of [
    [0.1, 0.8999999999999999],
    [0.3, 0.7000000000000002],
  ] as const) {
    for (const [width, columns, heights, z] of [
      [32, 1, [-7, -7, 9, 9], 0],
      [32, 1, [-7, -7, 9, 9], -1],
      [4, 4, [0, 0, 0.5, 0.5, 1, 1, 1.5, 1.5, 2, 2], 0],
    ] as const) {
      const field = { width, depth: 32, columns, rows: 1, heights };
      const origin = { x, y: 1.5, z };
      const ray = { origin, direction, near: 0.1, far: 8 };
      expect(heightfieldRayDistance(field, local, ray)).toBe(distance);
      expect(heightfieldRayDistance(field, local, { ...ray, near: distance, far: distance })).toBe(
        distance,
      );
    }
  }
});

test("a horizontal ray meets a finite boundary or a change of slope at the edge time", () => {
  const local = affine3D.identity();
  const direction = { x: 1, y: 0, z: 0 };
  // Both sides of the interior edge rise toward +X, at different rates.
  for (const [width, columns, heights, x, y, distance] of [
    [3, 1, [0, 0, 1, 1], -0.5, 1, 2],
    [5, 1, [0, 0, 1, 1], 2.25, 1, 0.25],
    [2, 1, [0.5, 0.5, 1.5, 1.5], 0.1, 1.5, 0.9],
    [2, 1, [0.5, 0.5, 1.5, 1.5], 0.3, 1.5, 0.7],
    [2, 1, [0, 0, 1, 3], 0, 2, 1],
    [3, 2, [0, 0, 1, 1, 3, 3], -1, 1, 1],
  ] as const) {
    const field = { width, depth: 2, columns, rows: 1, heights };
    const origin = { x, y, z: 0 };
    const hit = (near: number, far: number) =>
      heightfieldRayDistance(field, local, { origin, direction, near, far });
    const step = distance * Number.EPSILON;
    expect(hit(0, 4)).toBe(distance);
    expect(hit(0, distance)).toBe(distance);
    expect(hit(distance, 4)).toBe(distance);
    expect(hit(distance, distance)).toBe(distance);
    expect(hit(0, distance - step / 2)).toBeUndefined();
    expect(hit(distance + step, 4)).toBeUndefined();
    if (columns === 1) {
      origin.y += y * Number.EPSILON;
      expect(hit(0, 4)).toBeUndefined();
    }
  }
});

test("sloping edges keep the exact height and reject the next higher ray", () => {
  const local = affine3D.identity();
  const direction = { x: 1, y: 0, z: 0 };
  // Both edges rise from 0 to 9. The contact is five sixths of the way along each.
  for (const [width, heights, x, z] of [
    [6, [-5, 0, 9, -5], 1, -1],
    [2, [-5, -5, 0, 9], 0, 1],
  ] as const) {
    const field = { width, depth: 3, columns: 1, rows: 1, heights };
    const origin = { x, y: 7.5, z };
    const hit = (near: number, far: number) =>
      heightfieldRayDistance(field, local, { origin, direction, near, far });
    expect(heightfieldAt(field, x + 1, z)).toBe(7.5);
    expect(hit(0.1, 4)).toBe(1);
    expect(hit(0.1, 1)).toBe(1);
    expect(hit(1, 4)).toBe(1);
    expect(hit(1, 1)).toBe(1);
    expect(hit(1 + Number.EPSILON, 4)).toBeUndefined();
    expect(hit(0, 1 - Number.EPSILON / 2)).toBeUndefined();
    origin.y += 4 * Number.EPSILON;
    expect(hit(0.1, 4)).toBeUndefined();
  }
});

test("a rounded ray distance keeps the exact contact on diagonal and grid crests", () => {
  const local = affine3D.identity();
  // The first crest is at x = 0.9. The others are one third along their edges.
  for (const [field, origin, direction, distance] of [
    [
      { width: 3, depth: 5, columns: 1, rows: 1, heights: [0, 7, 2, 0] },
      { x: -4, y: 3, z: -1.5 },
      { x: 1, y: 0, z: 0 },
      4.9,
    ],
    [
      { width: 1, depth: 1, columns: 1, rows: 1, heights: [0, 0, 9, 0] },
      { x: -0.5, y: 3, z: -0.5 },
      { x: 3, y: 0, z: 6 },
      1 / 9,
    ],
    [
      { width: 4, depth: 2, columns: 2, rows: 1, heights: [-6, -6, 0, 3, -6, -6] },
      { x: -8, y: 1, z: -3 },
      { x: 3, y: 0, z: 1 },
      8 / 3,
    ],
    [
      { width: 2, depth: 4, columns: 1, rows: 2, heights: [-6, 0, -6, -6, 3, -6] },
      { x: -3, y: 1, z: -8 },
      { x: 1, y: 0, z: 3 },
      8 / 3,
    ],
  ] as const) {
    const hit = (near: number, far: number) =>
      heightfieldRayDistance(field, local, { origin, direction, near, far });
    const step = distance * Number.EPSILON;
    expect(hit(0.1, 10)).toBe(distance);
    expect(hit(0.1, distance)).toBe(distance);
    expect(hit(distance, 10)).toBe(distance);
    expect(hit(distance, distance)).toBe(distance);
    expect(hit(0.1, distance - step)).toBeUndefined();
    expect(hit(distance + step, 10)).toBeUndefined();
  }
});

test("a rotated crest keeps exact contacts along its length and only within the clip", () => {
  const rotation = { ...affine3D.identity(), m00: 0.6, m02: -0.8, m20: 0.8, m22: 0.6 };
  const direction = { x: 1, y: 0, z: 0 };
  // The world origin projects onto each of these points on the 01–10 edge.
  for (const [offset, heights, y, width] of [
    [0, [0, 3, 1, 0], 2, 1],
    [0, [0, 0, 4, 0], 2, 1],
    [-0.25, [0, 1, 5, 0], 2, 1],
    [0.375, [0, 4, 0, 0], 0.5, 1],
    [-0.25, [0, 0, 1, 0], 0.25, 2],
    [-0.375, [0, 0, 3, 0], 0.375, 1],
  ] as const) {
    const local = { ...rotation, m03: offset * width, m23: -offset };
    const origin = { x: -1, y, z: 0 };
    const field = { width, depth: 1, columns: 1, rows: 1, heights };
    const hit = (near: number, far: number) =>
      heightfieldRayDistance(field, local, { origin, direction, near, far });
    expect(hit(0.1, 3)).toBe(1);
    expect(hit(0.1, 1)).toBe(1);
    expect(hit(1, 3)).toBe(1);
    expect(hit(1, 1)).toBe(1);
    expect(hit(0.1, 1 - Number.EPSILON / 2)).toBeUndefined();
    expect(hit(1 + Number.EPSILON, 3)).toBeUndefined();
    origin.y += y * Number.EPSILON;
    expect(hit(0.1, 3)).toBeUndefined();
  }
});

test("a translated diagonal crest keeps its midpoint and rejects the next higher ray", () => {
  const rotation = { ...affine3D.identity(), m00: 0.6, m02: -0.8, m20: 0.8, m22: 0.6 };
  const local = { ...rotation, m03: -0.6, m23: -0.8 };
  const direction = { x: 1, y: 0, z: 0 };
  for (const heights of [
    [0, 1, 0, 0],
    [0, 0, 1, 0],
  ]) {
    const field = { width: 2, depth: 3, columns: 1, rows: 1, heights };
    const origin = { x: 0, y: 0.5, z: 0 };
    const hit = (near: number, far: number) =>
      heightfieldRayDistance(field, local, { origin, direction, near, far });
    expect(hit(0.1, 3)).toBe(1);
    expect(hit(1, 1)).toBe(1);
    expect(hit(0.1, 1 - Number.EPSILON / 2)).toBeUndefined();
    expect(hit(1 + Number.EPSILON, 3)).toBeUndefined();
    origin.y += Number.EPSILON / 2;
    expect(hit(0.1, 3)).toBeUndefined();
  }
});

test("a rotated grid crest keeps the midpoint shared by two columns", () => {
  const field = { width: 2, depth: 6, columns: 2, rows: 1, heights: [0, 0, 3, 1, 0, 0] };
  const local = { ...affine3D.identity(), m00: 0.6, m02: -0.8, m20: 0.8, m22: 0.6 };
  const origin = { x: -1, y: 2, z: 0 };
  const direction = { x: 1, y: 0, z: 0 };
  const hit = (near: number, far: number) =>
    heightfieldRayDistance(field, local, { origin, direction, near, far });
  expect(hit(0.1, 3)).toBe(1);
  expect(hit(1, 1)).toBe(1);
});

test("a transformed perimeter contact respects both clip endpoints to the last bit", () => {
  const direction = { x: 1, y: 0, z: 0 };
  for (const [heights, m00, m20, y, z, distance] of [
    [[2, 2, 14, 5], 3, 1, 6, 1, 7 / 6],
    [[-5, -5, 0, 6], 2, 3, 0.5, -2, 1.25],
  ] as const) {
    const local = { ...affine3D.identity(), m00, m20 };
    const field = { width: 1, depth: 3, columns: 1, rows: 1, heights };
    const origin = { x: -1, y, z };
    const hit = (near: number, far: number) =>
      heightfieldRayDistance(field, local, { origin, direction, near, far });
    expect(hit(0.1, 10)).toBe(distance);
    expect(hit(0.1, distance)).toBe(distance);
    expect(hit(distance, 10)).toBe(distance);
    expect(hit(0.1, distance - Number.EPSILON)).toBeUndefined();
    expect(hit(distance + Number.EPSILON, 10)).toBeUndefined();
  }
});

test("a ray just above an uphill seam hits the outgoing face at either clip endpoint", () => {
  const local = affine3D.identity();
  const field = { width: 4, depth: 2, columns: 2, rows: 1, heights: [0, 0, 1, 1, 3, 3] };
  const distance = 1 + 2 * Number.EPSILON;
  const origin = { x: -1, y: distance, z: 0 };
  const direction = { x: 1, y: 0, z: 0 };
  const normal = { x: 0, y: 0, z: 0 };
  const hit = (near: number, far: number) =>
    heightfieldRayDistance(field, local, { origin, direction, near, far }, undefined, normal);
  expect(hit(0.1, 2)).toBe(distance);
  expect(hit(0.1, distance)).toBe(distance);
  expect(hit(distance, 2)).toBe(distance);
  expect(hit(distance, distance)).toBe(distance);
  expect(normal.x).toBe(-normal.y);
  expect(hit(0.1, distance - Number.EPSILON)).toBeUndefined();
  expect(hit(distance + Number.EPSILON, 2)).toBeUndefined();
  const contacts: number[] = [];
  heightfieldRayDistance(field, local, { origin, direction, near: 0.1, far: distance }, (t) => {
    contacts.push(t);
    return false;
  });
  expect(contacts).toEqual([distance]);
});

test("a coplanar grid seam uses the board distance even when the slope rounds", () => {
  const field = { width: 3, depth: 2, columns: 2, rows: 1, heights: [0, 0, 2, 2, 4, 4] };
  const local = affine3D.identity();
  const origin = { x: -1, y: 2, z: 0 };
  const direction = { x: 1, y: 0, z: 0 };
  const hit = (near: number, far: number) =>
    heightfieldRayDistance(field, local, { origin, direction, near, far });
  // A board on y = 2 + 4x/3 reaches this seam just below the exact grid time.
  const distance = 0.9999999999999998;
  expect(hit(0, 2)).toBe(distance);
  expect(hit(distance, distance)).toBe(distance);
  expect(hit(1, 2)).toBeUndefined();
});

test("a ray along a grid line keeps its distance when clipped just before the contact", () => {
  const field = { width: 3, depth: 3, columns: 1, rows: 2, heights: [-1, -1, -1, 1, 1, 1] };
  const local = affine3D.identity();
  const ray = {
    origin: { x: 0.1, y: 2, z: 0 },
    direction: { x: 0.6, y: -0.8, z: 0 },
    near: 0,
    far: 2,
  };
  const distance = 29 / 18;
  const before = distance - Number.EPSILON;
  expect(heightfieldRayDistance(field, local, { ...ray, near: before })).toBe(distance);
  expect(heightfieldRayDistance(field, local, { ...ray, far: before })).toBeUndefined();
  const origin = { ...ray.origin, y: heightfieldAt(field, ray.origin.x, ray.origin.z)! };
  expect(heightfieldRayDistance(field, local, { ...ray, origin })).toBe(0);
});

test("a vertical ray reaches an authored vertex even when its slope rounds", () => {
  const field = { width: 7, depth: 2, columns: 1, rows: 1, heights: [-2, -2, 27, 27] };
  const local = affine3D.identity();
  const ray = {
    origin: { x: 3.5, y: 28, z: 1 },
    direction: { x: 0, y: -1, z: 0 },
    near: 1,
    far: 1,
  };
  expect(heightfieldRayDistance(field, local, ray)).toBe(1);
  expect(
    heightfieldRayDistance(field, local, { ...ray, near: 0, far: 1 - Number.EPSILON }),
  ).toBeUndefined();
});

test("a grazing ray retains the incoming face at a clipped ridge with nonbinary slopes", () => {
  const field = { width: 3, depth: 3, columns: 1, rows: 1, heights: [0, 5, 5, 0] };
  const local = affine3D.identity();
  const ray = {
    origin: { x: -1, y: 5, z: -1 },
    direction: { x: 1, y: 0, z: 1 },
    near: 0,
    far: 2,
  };
  const normal = { x: 0, y: 0, z: 0 };
  expect(heightfieldRayDistance(field, local, ray, undefined, normal)).toBe(1);
  expect(normal.x).toBeCloseTo(-5 / Math.sqrt(59), 12);
  expect(heightfieldRayDistance(field, local, { ...ray, near: 1, far: 1 })).toBe(1);
  expect(
    heightfieldRayDistance(field, local, { ...ray, near: 1 + Number.EPSILON }),
  ).toBeUndefined();
  expect(heightfieldRayDistance(field, local, { ...ray, far: 1 - Number.EPSILON })).toBeUndefined();
});

test("the same ridge hit stays inside a closed ray interval on rectangular cells", () => {
  const local = affine3D.identity();
  for (const depth of [3, 5, 6, 10]) {
    const field = { width: 2, depth, columns: 1, rows: 1, heights: [0, 1, 1, 0] };
    for (const z of [-1, 1]) {
      const origin = { x: 0, y: 1, z };
      const direction = { x: 0, y: 0, z: -z };
      const hit = (near: number, far: number) =>
        heightfieldRayDistance(field, local, { origin, direction, near, far });
      expect(hit(0, 2)).toBe(1);
      expect(hit(1, 2)).toBe(1);
      expect(hit(1, 1)).toBe(1);
      expect(hit(0, 1 - Number.EPSILON)).toBeUndefined();
      expect(hit(1 + Number.EPSILON, 2)).toBeUndefined();
    }
  }
});

test("a horizontal ray keeps the exact crossing of diagonal and grid ridges", () => {
  const local = affine3D.identity();
  // The diagonal z = -3x and the grid edge z = -1.5 both pass through (0.5, 1, -1.5).
  for (const [rows, heights] of [
    [1, [0, 1, 1, 0]],
    [4, [0, 1, 0, 0, 0, 0, 1, 0, 0, 0]],
  ] as const) {
    const field = { width: 2, depth: 6, columns: 1, rows, heights };
    for (const dz of [1, -1]) {
      const origin = { x: 0.5, y: 1, z: -1.5 - dz };
      const direction = { x: 0, y: 0, z: dz };
      const normal = { x: 0, y: 0, z: 0 };
      const hit = (near: number, far: number) =>
        heightfieldRayDistance(field, local, { origin, direction, near, far }, undefined, normal);
      expect(hit(1, 2)).toBe(1);
      expect(Math.sign(normal.z)).toBe(-dz);
      expect(hit(0, 2)).toBe(1);
      expect(hit(1 - Number.EPSILON / 2, 2)).toBe(1);
      expect(hit(0, 1)).toBe(1);
      expect(hit(1, 1)).toBe(1);
      expect(hit(1 + Number.EPSILON, 2)).toBeUndefined();
      expect(hit(0, 1 - Number.EPSILON / 2)).toBeUndefined();
      origin.y += Number.EPSILON;
      expect(hit(0, 2)).toBeUndefined();
      origin.y = 1 - Number.EPSILON / 2;
      expect(hit(0, 2)).toBeLessThan(1);
    }
  }
});

test("a saddle uses the same diagonal from either direction, even at the clip endpoints", () => {
  const field = { width: 2, depth: 2, columns: 1, rows: 1, heights: [0, 1, 1, 0] };
  const local = affine3D.identity();
  const ray = {
    origin: { x: -2, y: 0.75, z: -2 },
    direction: { x: 1, y: 0, z: 1 },
    near: 0,
    far: 3,
  };
  expect(heightfieldRayDistance(field, local, ray)).toBe(1.75);
  expect(heightfieldRayDistance(field, local, { ...ray, near: 1.75 })).toBe(1.75);
  expect(heightfieldRayDistance(field, local, { ...ray, far: 1.75 })).toBe(1.75);
  expect(heightfieldRayDistance(field, local, { ...ray, near: 1.75, far: 1.75 })).toBe(1.75);
  expect(heightfieldRayDistance(field, local, { ...ray, near: 1.8 })).toBeUndefined();
  const backwards = { ...ray, origin: { x: 2, y: 1, z: 2 }, direction: { x: -1, y: 0, z: -1 } };
  expect(heightfieldRayDistance(field, local, { ...backwards, near: 2 })).toBe(2);
  expect(heightfieldRayDistance(field, local, { ...backwards, far: 2 })).toBe(2);
});

test("a ray can just touch a sloping diagonal at world zero", () => {
  const field = { width: 1, depth: 1, columns: 1, rows: 1, heights: [-10, 2, -3, -10] };
  const ray = {
    origin: { x: -1.1, y: 0, z: -0.9 },
    direction: { x: 1, y: 0, z: 1 },
    near: 0,
    far: 2,
  };
  expect(heightfieldRayDistance(field, affine3D.identity(), ray)).toBeCloseTo(1, 12);
  const local = {
    ...affine3D.identity(),
    m00: 0,
    m01: -1,
    m10: 1,
    m11: 0,
    m21: -1,
    m03: -1.1,
    m23: -0.9,
  };
  expect(heightfieldWorldY(field, local, 0, 0)).toBeCloseTo(-1, 12);
});

test("terrain rays preserve their world parameter through shear, reflection and uneven scale", () => {
  const field = { width: 4, depth: 2, columns: 1, rows: 1, heights: [1, 1, 1, 1] };
  const pose = {
    m00: -2,
    m01: 0.25,
    m02: -0.125,
    m03: 1,
    m10: 0.75,
    m11: 4,
    m12: 0.25,
    m13: -7,
    m20: 0.2,
    m21: 0.6,
    m22: 1,
    m23: 2,
  };
  const local = affine3D.invert(affine3D.identity(), pose);
  for (const [x, z] of [
    [-2, 1],
    [0, 1],
    [2, 1],
    [-2, -0.5],
    [0, -1],
    [-0.5, -0.25],
  ] as const) {
    const point = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, pose, { x, y: 1, z });
    const origin = { x: point.x + 3, y: point.y + 8, z: point.z - 4 };
    const ray = { origin, direction: { x: -0.375, y: -1, z: 0.5 }, near: 0, far: 8 };
    expect(heightfieldRayDistance(field, local, ray)).toBeCloseTo(8, 12);
    expect(heightfieldRayDistance(field, local, { ...ray, near: 8, far: 10 })).toBeCloseTo(8, 12);
    expect(heightfieldRayDistance(field, local, { ...ray, far: 7.99 })).toBeUndefined();
  }
});

test("a terrain ray stays on the clipped sheet and rejects back faces and coplanar travel", () => {
  const field = { width: 2, depth: 2, columns: 1, rows: 1, heights: [0, 0, 0, 0] };
  const local = affine3D.identity();
  const ray = { origin: { x: 1, y: 4, z: 1 }, direction: { x: 0, y: -2, z: 0 }, near: 2, far: 2 };
  expect(heightfieldRayDistance(field, local, ray)).toBe(2);
  const outside = { x: 1 + Number.EPSILON, y: 4, z: 1 };
  expect(heightfieldRayDistance(field, local, { ...ray, origin: outside })).toBeUndefined();
  expect(heightfieldRayDistance(field, local, ray, () => false)).toBeUndefined();
  expect(heightfieldRayDistance(field, local, { ...ray, near: 2.1 })).toBeUndefined();
  const base = { origin: { x: 0, y: 0, z: 0 }, near: 0, far: 5 };
  for (const direction of [
    { x: 0, y: 0, z: 0 },
    { x: 1, y: 0, z: 0 },
    { x: 0, y: 1, z: 0 },
  ]) {
    expect(heightfieldRayDistance(field, local, { ...base, direction })).toBeUndefined();
  }
  expect(heightfieldRayDistance(field, local, { ...base, direction: ray.direction })).toBe(0);
  const ramp = { ...field, heights: [1.3, 1.3, -0.7, -0.7] };
  const parallel = { origin: { x: -0.2, y: 0.5, z: 0 }, direction: { x: 0.3, y: -0.3, z: 0 } };
  expect(heightfieldRayDistance(ramp, local, { ...base, ...parallel })).toBeUndefined();
  const sheared = { ...local, m10: 0.3, m11: 0.6, m12: -0.9 };
  const along = { ...base, direction: { x: 1, y: 1, z: 1 } };
  expect(heightfieldRayDistance(field, sheared, along)).toBeUndefined();
  const grazing = {
    ...base,
    origin: { x: 0, y: 1e-17, z: 0 },
    direction: { x: 1, y: -2e-17, z: 0 },
  };
  expect(heightfieldRayDistance(field, local, grazing)).toBeCloseTo(0.5, 12);
  const corner = { ...base, origin: { x: -2, y: 1, z: 0 }, direction: { x: 1, y: -1, z: 1 } };
  expect(heightfieldRayDistance(field, local, corner)).toBeCloseTo(1, 12);
  expect(
    heightfieldRayDistance(field, local, { ...corner, origin: { x: -2, y: 1, z: 0.01 } }),
  ).toBeUndefined();
});

test("the terrain tangent follows increasing X and its signed bitangent follows +Z", () => {
  const mesh = heightfieldMesh({ width: 2, depth: 4, columns: 1, rows: 1, heights: [0, 2, 2, 4] });
  expect(mesh.colors).toBeUndefined();
  expect(mesh.indices).toEqual([0, 1, 2, 1, 3, 2]);
  for (let i = 0; i < 4; i++) {
    const [nx, ny] = mesh.normals.subarray(3 * i, 3 * i + 2);
    const [x, y, z, sign] = mesh.tangents.subarray(4 * i, 4 * i + 4);
    expect(x).toBeCloseTo(Math.SQRT1_2);
    expect(y).toBeCloseTo(Math.SQRT1_2);
    expect(z).toBe(0);
    expect(x! * nx! + y! * ny!).toBeCloseTo(0);
    expect(sign! * (nx! * y! - ny! * x!)).toBeGreaterThan(0);
  }
});

test("a level base rests on the clipped diagonal of a sheared triangle, above all its corners", () => {
  const field = { width: 2, depth: 2, columns: 1, rows: 1, heights: [0, 1, 1, 0] };
  const pose = { ...affine3D.identity(), m00: 2, m02: 1, m11: 6, m12: 1 };
  const local = affine3D.invert(affine3D.identity(), pose);
  const sheet = { field, pose, local };
  const top = heightfieldPeak(sheet, 0, 0.05, 0.9, 1.3);
  expect(top).toBeCloseTo(6.45, 12);
  for (const x of [-0.45, 0.45]) {
    for (const z of [-0.6, 0.7]) expect(heightfieldWorldY(field, local, x, z)!).toBeLessThan(top!);
  }
  expect(heightfieldPeak(sheet, 0, 0, 20, 20)).toBe(7);
  expect(heightfieldPeak(sheet, 5, 5, 2, 1)).toBeUndefined();
  const unit = affine3D.identity();
  expect(heightfieldPeak({ field, pose: unit, local: unit }, 2, 0, 2, 4)).toBe(1);
  const tilted = { ...pose, m01: 2 };
  const inverse = affine3D.invert(affine3D.identity(), tilted);
  expect(heightfieldPeak({ field, pose: tilted, local: inverse }, 1, 1, 0.2, 0.2)).toBe(7);
});

test("a masked base can rest on the other end of a clipped ridge", () => {
  const field = { width: 2, depth: 2, columns: 1, rows: 1, heights: [0, 1, 1, 0] };
  const pose = affine3D.identity();
  const sheet = { field, pose, local: pose };
  // The diagonal crosses the base at (0.5, -0.5) and (0.25, -0.25).
  const include = (x: number) => x < 0.5;
  expect(heightfieldPeak(sheet, 0, -0.375, 1.5, 0.25, include)).toBe(1);
  const slope = { ...sheet, field: { ...field, heights: [0, 1, 2, 0] } };
  expect(heightfieldPeak(slope, 0, -0.375, 1.5, 0.25, include)).toBe(1.625);
  expect(heightfieldPeak(slope, 0, -0.375, 1.5, 0.25, () => false)).toBeUndefined();
});

test("height change bounds track the footprint of modified triangles in either history direction", () => {
  const field = { width: 8, depth: 3, columns: 4, rows: 3, heights: Array<number>(20).fill(0) };
  const raised = editHeightfield(field, "heights", (set) => set(9, 1));
  const painted = editHeightfield(raised, "colors", (set) => set(12, 0x778899));
  const bounds = { x0: 1, z0: 0, x1: 3, z1: 2 };
  expect(heightfieldChangeBounds(field, raised)).toEqual(bounds);
  expect(heightfieldChangeBounds(raised, field)).toEqual(bounds);
  expect(heightfieldChangeBounds(raised, painted)).toBeUndefined();
  expect(heightfieldChangeBounds(raised, raised)).toBeUndefined();
  expect(heightfieldChangeBounds(field, painted)).toBe("all");
  expect(heightfieldChangeBounds(raised, { ...raised, depth: 4 })).toBe("all");
});

test("paint follows the original samples through tiled, strided and reduced meshes", () => {
  const field = {
    width: 20,
    depth: 18,
    columns: 20,
    rows: 18,
    heights: new Float32Array(21 * 19),
    colors: Uint32Array.from({ length: 21 * 19 }, (_, i) => 0x352100 + i),
  };
  let level = heightfieldMesh(field, 1, 2, 19, 17, 2, true);
  expect(level.morph).toBeDefined();
  for (;;) {
    expect(level.colors).toBeInstanceOf(Uint32Array);
    expect(level.colors?.length).toBe(level.positions.length / 3);
    for (let i = 0; i < level.positions.length / 3; i++) {
      const x = level.positions[i * 3]! + 10;
      const z = level.positions[i * 3 + 2]! + 9;
      expect(level.colors?.[i]).toBe(field.colors[x * 19 + z]);
    }
    if (!level.morph) break;
    level = level.morph.next;
  }
  expect(() => heightfieldMesh({ ...field, colors: [0] })).toThrow(/color/i);
});

test("updates match a fresh strided morph at every level and preserve the held mesh", () => {
  const field = {
    width: 10.6,
    depth: 19,
    columns: 47,
    rows: 40,
    heights: Array.from({ length: 48 * 41 }, (_, i) => ((i * 11) % 71) / 9),
  };
  const tile = [1, 2, 46, 39, 2, true, true] as const;
  const original = heightfieldMesh(field, ...tile);
  expect(original.indices).toBeInstanceOf(Uint16Array);
  const paint = { ...field, colors: new Uint32Array(field.heights.length).fill(0xffffff) };
  paint.colors[19 * 41 + 14] = 0x12467a;
  const painted = updateHeightfieldMesh(original, field, paint);
  expect(painted).toEqual(heightfieldMesh(paint, ...tile));
  const edited = { ...paint, heights: field.heights.slice() };
  edited.heights[19 * 41 + 14] = 18.5;
  edited.heights[20 * 41 + 14] = 5.5;
  edited.heights[1 * 41 + 11] = 15;
  const raised = updateHeightfieldMesh(painted, paint, edited);
  expect(raised).toEqual(heightfieldMesh(edited, ...tile));
  expect(updateHeightfieldMesh(raised, edited, field)).toEqual(original);
  expect(original).toEqual(heightfieldMesh(field, ...tile));
  expect(painted).toEqual(heightfieldMesh(paint, ...tile));
  let a = original,
    b = painted,
    c = raised;
  for (;;) {
    expect(b.positions).toBe(a.positions);
    expect(b.normals).toBe(a.normals);
    expect(b.tangents).toBe(a.tangents);
    expect(b.morph?.positionDeltas).toBe(a.morph?.positionDeltas);
    expect(b.morph?.normalDeltas).toBe(a.morph?.normalDeltas);
    expect(c.colors).toBe(b.colors);
    expect(c.indices).toBe(a.indices);
    expect(c.uv).toBe(a.uv);
    if (!a.morph) break;
    a = a.morph.next;
    b = b.morph!.next;
    c = c.morph!.next;
  }
});

test("only affected tiles change, including normals across an edge and the first tint", () => {
  const field = { width: 16, depth: 8, columns: 16, rows: 8, heights: new Float32Array(17 * 9) };
  const left = heightfieldMesh(field, 0, 0, 8, 8, 1, true);
  const right = heightfieldMesh(field, 8, 0, 16, 8, 1, true);
  const paint = { ...field, colors: new Uint32Array(field.heights.length).fill(0xffffff) };
  paint.colors[7 * 9 + 3] = 0;
  expect(updateHeightfieldMesh(right, field, paint)).toBe(right);
  expect(updateHeightfieldMesh(right, paint, field)).toBe(right);
  const painted = updateHeightfieldMesh(left, field, paint);
  expect(painted.colors?.[7 * 9 + 3]).toBe(0);
  expect(updateHeightfieldMesh(painted, paint, field)).toEqual(left);
  const repainted = { ...paint, colors: paint.colors.slice() };
  repainted.colors[13 * 9 + 1] = 0x041220;
  expect(updateHeightfieldMesh(painted, paint, repainted)).toBe(painted);
  const raised = { ...field, heights: field.heights.slice() };
  raised.heights[12 * 9 + 3] = 2;
  expect(updateHeightfieldMesh(left, field, raised)).toBe(left);
  raised.heights[9 * 9 + 4] = 3;
  const edge = updateHeightfieldMesh(left, field, raised);
  expect(edge.normals).not.toEqual(left.normals);
  expect(edge).toEqual(heightfieldMesh(raised, 0, 0, 8, 8, 1, true));
  expect(updateHeightfieldMesh(edge, raised, { ...raised, heights: raised.heights.slice() })).toBe(
    edge,
  );
});

test("packed indices reserve the fixed restart index on a 256 by 256 vertex grid", () => {
  const field = {
    columns: 255,
    rows: 255,
    width: 1,
    depth: 1,
    heights: new Float32Array(256 ** 2),
  };
  const mesh = heightfieldMesh(field, 0, 0, 255, 255, 1, false, true);
  expect(mesh.indices).toBeInstanceOf(Uint32Array);
  expect(mesh.indices.includes(0xffff)).toBeTrue();
});

test("a skipped revision still updates both tiles and an adjacent normal", () => {
  const field = { width: 16, depth: 8, columns: 16, rows: 8, heights: new Float32Array(17 * 9) };
  const left = heightfieldMesh(field, 0, 0, 8, 8, 1, true);
  const right = heightfieldMesh(field, 8, 0, 16, 8, 1, true);
  const first = editHeightfield(field, "heights", (set) => set(4 * 9 + 4, 2));
  const hill = updateHeightfieldMesh(left, field, first);
  expect(hill.positions[3 * (4 * 9 + 4) + 1]).toBe(2);
  expect(updateHeightfieldMesh(right, field, first)).toBe(right);
  const second = editHeightfield(first, "heights", (set) => set(12 * 9 + 4, 3));
  expect(updateHeightfieldMesh(hill, first, second)).toBe(hill);
  expect(updateHeightfieldMesh(left, field, second)).toEqual(hill);
  expect(updateHeightfieldMesh(right, field, second)).toEqual(
    heightfieldMesh(second, 8, 0, 16, 8, 1, true),
  );
  const edge = editHeightfield(second, "heights", (set) => set(9 * 9 + 4, 1));
  expect(updateHeightfieldMesh(hill, second, edge)).toEqual(
    heightfieldMesh(edge, 0, 0, 8, 8, 1, true),
  );
  const paint = editHeightfield(first, "colors", (set) => set(8 * 9, 0));
  expect(updateHeightfieldMesh(hill, first, paint).colors?.[8 * 9]).toBe(0);
  expect(updateHeightfieldMesh(right, first, paint).colors?.[0]).toBe(0);
  expect(editHeightfield(first, "colors", (set) => set(8 * 9, 0xffffff))).toBe(first);
});

test("a published heightfield edit cannot be extended through a retained writer", () => {
  const field = { columns: 1, rows: 1, width: 1, depth: 1, heights: [0, 0, 0, 0] };
  let write: (key: number, value: number) => void;
  const next = editHeightfield(field, "heights", (set) => {
    set(0, 1);
    write = set;
  });
  expect(() => write(3, 2)).toThrow(/closed/);
  expect(next.heights).toEqual([1, 0, 0, 0]);
  expect(() => editHeightfield(field, "colors", (set) => set(4, 1))).toThrow(/index 4/);
});

test("bad updates report the source sample and keep the previous mesh usable", () => {
  const field = { columns: 1, rows: 1, width: 1, depth: 1, heights: [0, 1, 2, 3] };
  const mesh = heightfieldMesh(field);
  const update = (patch: Partial<typeof field> & { colors?: number[] }) =>
    updateHeightfieldMesh(mesh, field, { ...field, ...patch });
  expect(() => update({ width: 2 })).toThrow(/dimensions/);
  expect(() => update({ heights: [0, 1, 2] })).toThrow(/dimensions/);
  expect(() => update({ heights: [0, 2, 3, Infinity] })).toThrow(/sample 3/);
  expect(() => update({ colors: [0, 0, -1, 0] })).toThrow(/color 2/);
  expect(mesh).toEqual(heightfieldMesh(field));
});

test("the final morph lies on the coarser triangles, including partial tiles and stitched fans", () => {
  const field = {
    width: 64,
    depth: 40,
    columns: 32,
    rows: 40,
    heights: Array.from({ length: 33 * 41 }, (_, i) => ((i * 17) % 31) + (i % 7) ** 2),
  };
  const exact = heightfieldMesh(field, 2, 3, 31, 35, 2);
  let level = heightfieldMesh(field, 2, 3, 31, 35, 2, true);
  expect(level.positions).toEqual(exact.positions);
  expect(level.indices).toEqual(exact.indices);
  expect(level.morph).toBeDefined();
  while (level.morph) {
    const { positionDeltas, normalDeltas, next } = level.morph;
    const positions = level.positions.map((p, i) => p + positionDeltas[i]!);
    expect(next.indices.length).toBeLessThan(level.indices.length);
    const point = (i: number) =>
      [positions[3 * i]!, positions[3 * i + 1]!, positions[3 * i + 2]!] as const;
    for (let i = 0; i < positions.length / 3; i++) {
      const [x, y, z] = point(i);
      if (x === -28 || x === 30 || z === -17 || z === 15) {
        expect(y).toBe(level.positions[3 * i + 1]!);
        expect(normalDeltas.slice(3 * i, 3 * i + 3)).toEqual(new Float32Array(3));
      }
    }
    // A height query inside each finer triangle catches incompatible diagonals
    // even if every shared vertex agrees with the coarser tile.
    const p = next.positions;
    for (let i = 0; i < level.indices.length; i += 3) {
      const a = point(level.indices[i]!),
        b = point(level.indices[i + 1]!),
        c = point(level.indices[i + 2]!);
      const x = (a[0] + b[0] + c[0]) / 3,
        z = (a[2] + b[2] + c[2]) / 3;
      let height: number | undefined;
      for (let j = 0; j < next.indices.length; j += 3) {
        const u = 3 * next.indices[j]!,
          v = 3 * next.indices[j + 1]!,
          w = 3 * next.indices[j + 2]!;
        const dx = p[v]! - p[u]!,
          dz = p[v + 2]! - p[u + 2]!;
        const ex = p[w]! - p[u]!,
          ez = p[w + 2]! - p[u + 2]!;
        const area = dx * ez - dz * ex;
        const t = ((x - p[u]!) * ez - (z - p[u + 2]!) * ex) / area;
        const s = ((z - p[u + 2]!) * dx - (x - p[u]!) * dz) / area;
        if (t >= -1e-7 && s >= -1e-7 && s + t <= 1 + 1e-7) {
          height = (1 - s - t) * p[u + 1]! + t * p[v + 1]! + s * p[w + 1]!;
          break;
        }
      }
      expect(height).toBeCloseTo((a[1] + b[1] + c[1]) / 3, 4);
    }
    level = next;
  }
});
