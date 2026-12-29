import { expect, test } from "bun:test";
import { affine3D, type Vec3 } from "@takten/math";
import { resolveSpatialHit3D, type HitVolume3D } from "./index";

const start = { x: 0, y: 0, z: 0 };
const end = { x: 6, y: 0, z: 0 };
const door = {
  part: "panel",
  material: "wood",
  shape: "box",
  hx: 0.25,
  hy: 1,
  hz: 0.6,
  center: { x: 5, y: 0, z: 0 },
} as const;

test("a translated decimal boundary remains inclusive as either endpoint", () => {
  const post = { ...door, center: { x: 9, y: 1.6, z: -5 }, hx: 0.11, hy: 1.6, hz: 0.11 };
  const hand = { x: 9, y: 1.13, z: -4.35 };
  const face = { x: 9, y: 0.83, z: post.center.z + post.hz };
  for (const [from, to] of [
    [hand, face],
    [face, hand],
  ] as const) {
    const result = resolveSpatialHit3D(from, to, [post]);
    expect(result).toMatchObject({
      initialOverlap: false,
      point: face,
      normal: { x: 0, y: 0, z: 1 },
    });
  }
  expect(resolveSpatialHit3D(hand, { ...face, z: face.z + 1e-12 }, [post])).toBeUndefined();
});

test("translated round ends retain their surface witness without admitting shorter segments", () => {
  const center = { x: 9, y: 1.6, z: -5 };
  for (const volume of [
    { shape: "capsule", halfHeight: 0.4, radius: 0.11 },
    { shape: "sphere", radius: 0.11 },
  ] as const) {
    const region = { ...volume, center, part: "arm", material: "cloth" };
    const hand = { ...center, z: -4.35 };
    const face = { ...center, z: center.z + region.radius };
    for (const [from, to] of [
      [hand, face],
      [face, hand],
    ] as const) {
      expect(resolveSpatialHit3D(from, to, [region])).toMatchObject({
        initialOverlap: false,
        point: face,
        normal: { x: 0, y: 0, z: 1 },
      });
    }
    expect(resolveSpatialHit3D(face, center, [region])).toMatchObject({
      distance: 0,
      initialOverlap: false,
      point: face,
    });
    const tip = {
      ...center,
      y: center.y + (volume.shape === "capsule" ? volume.halfHeight : 0) + region.radius,
    };
    expect(resolveSpatialHit3D(tip, center, [region])).toMatchObject({
      distance: 0,
      initialOverlap: false,
      point: tip,
      normal: { x: 0, y: 1, z: 0 },
    });
    expect(resolveSpatialHit3D(hand, { ...face, z: face.z + 1e-12 }, [region])).toBeUndefined();
    expect(
      resolveSpatialHit3D({ ...face, z: face.z - 1e-12 }, hand, [region])?.initialOverlap,
    ).toBe(true);
  }
});

function hit(to: Vec3, parts: readonly HitVolume3D[]) {
  const entry = resolveSpatialHit3D(start, to, parts);
  if (!entry || entry.initialOverlap) throw new Error("Expected a surface entry");
  return entry;
}

test("the first of several local regions wins in world metres, including mirrored scale and shear", () => {
  // Local x = 2 - 0.5 * world x + 0.25 * world y.
  const local = { ...affine3D.identity(), m00: -0.5, m01: 0.25, m03: 2 };
  const arm = {
    part: "forearm",
    material: "cloth",
    shape: "capsule",
    radius: 0.5,
    halfHeight: 1,
    center: start,
    local,
  } as const;
  for (const shape of [arm, { ...door, hx: 0.5, center: start, local }] as const) {
    const contact = hit(end, [door, shape]);
    expect(contact).toMatchObject({ part: shape.part, material: shape.material, distance: 3 });
    expect(contact.point).toEqual({ x: 3, y: 0, z: 0 });
    expect(contact.normal.x).toBeCloseTo(-2 / Math.sqrt(5), 11);
    expect(contact.normal.y).toBeCloseTo(1 / Math.sqrt(5), 11);
    expect(contact.normal.z).toBe(0);
  }
  const jambs = [-1, 1].map((z) => ({ ...door, center: { ...door.center, z } }));
  expect(resolveSpatialHit3D(start, end, jambs)).toBeUndefined();
});

test("rotated caps and box faces include the last point and break ties in authored order", () => {
  const local = { ...affine3D.identity(), m00: 0, m02: -1, m20: 1, m22: 0 };
  const wall = { ...door, local, center: { x: 0, y: 0, z: 5.6 } };
  const cap = {
    part: "shield",
    material: "glass",
    shape: "capsule",
    radius: 1,
    halfHeight: 1,
    center: end,
  } as const;
  const at = { ...start, x: 5 };
  expect(hit(at, [cap, wall]).part).toBe("shield");
  expect(hit(at, [wall, cap]).part).toBe("panel");
  expect(resolveSpatialHit3D(start, { ...at, x: 4.9999 }, [wall, cap])).toBeUndefined();
  const tip = resolveSpatialHit3D({ ...end, y: 4 }, end, [cap]);
  expect(tip).toMatchObject({
    distance: 2,
    point: { x: 6, y: 2, z: 0 },
    normal: { x: 0, y: 1, z: 0 },
  });
  expect(resolveSpatialHit3D(end, start, [cap])).toEqual({
    initialOverlap: true,
    part: "shield",
    material: "glass",
    distance: 0,
  });
  expect(resolveSpatialHit3D(door.center, start, [door])).toEqual({
    initialOverlap: true,
    part: "panel",
    material: "wood",
    distance: 0,
  });
});

test("a malformed part or segment identifies the bad input", () => {
  expect(() => resolveSpatialHit3D(start, { ...end, x: NaN }, [door])).toThrow(/segment/);
  expect(() => resolveSpatialHit3D(start, end, [{ ...door, hz: -1 }])).toThrow(/panel/);
  const local = { ...affine3D.identity(), m00: 0 };
  expect(() => resolveSpatialHit3D(start, end, [{ ...door, local }])).toThrow(/panel/);
});

test("a segment starting on a face has a witness even when leaving the solid", () => {
  const from = { ...start, x: 4.75 };
  for (const to of [start, end, { ...from, y: 1 }]) {
    expect(resolveSpatialHit3D(from, to, [door])).toEqual({
      initialOverlap: false,
      part: "panel",
      material: "wood",
      distance: 0,
      point: from,
      normal: { x: -1, y: 0, z: 0 },
    });
  }
});
