import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import { view3D } from "@takten/render";
import { Precipitation3D, windField3D, buildingPlane3D, buildingSpaces3D } from "./index";

const style = {
  emitter: "rain",
  seed: 4123,
  rain: { frame: 2, color: 0xcce4ef },
  snow: { frame: 0, color: 0xe9f3f6 },
  ring: { frame: 1, color: 0xc3e7e8 },
  splash: { frame: 3, color: 0xe2f4f7 },
};
const base = {
  id: "yard",
  floor: 0,
  material: "stone",
  kind: "floor" as const,
  height: 0,
  contains: () => true,
};
const view = (x: number) =>
  view3D({
    clearColor: 0,
    viewport: { x: 0, y: 0, width: 800, height: 600 },
    projection: { kind: "orthographic", height: 16, near: 0.01, far: 50 },
    pose: { ...affine3D.identity(), m03: x, m11: 0, m12: 1, m13: 20, m21: -1, m22: 0 },
  });
const storm = {
  wind: windField3D(2, { x: 1, z: -1 }),
  rain: 1,
  snow: 0,
  wetness: 1,
  snowCover: 0,
};
function points(rows: Precipitation3D, frame: number) {
  const result = [];
  for (let i = 0; i < rows.count; i++) {
    if (rows.value("frame", i) === frame) result.push({ ...rows.worldPosition(i) });
  }
  return result;
}

test("rain contacts stay on the same world point as the camera moves and follow a replaced deck", () => {
  const drops = new Precipitation3D(style);
  const receiver = (y: number) => ({
    supports: [{ ...base, height: y, kind: "bridge" as const }],
  });
  const deck = receiver(3);
  drops.sample(view(0), storm, deck);
  const inside = (p: { x: number; z: number }) => Math.abs(p.x) < 7 && Math.abs(p.z) < 6;
  const landed = points(drops, style.ring.frame).filter(inside);
  expect(landed.length).toBeGreaterThan(2);
  expect(landed.every((p) => p.y > 3 && p.y < 3.04)).toBeTrue();
  drops.sample(view(0.9), storm, deck);
  expect(points(drops, style.ring.frame).filter(inside)).toEqual(landed);
  drops.sample(view(0), storm, receiver(1));
  const low = points(drops, style.ring.frame).filter(inside);
  expect(low).toHaveLength(landed.length);
  expect(low.every((p) => p.y > 1 && p.y < 1.04)).toBeTrue();
});

test("a culled landing never reuses a deck from a previous scene revision", () => {
  const rows = new Precipitation3D(style);
  const before = {
    supports: [{ ...base, height: 3 }],
  };
  const water: { x: number; z: number; age: number; strength: number }[] = [];
  const after = {
    supports: [{ ...base, height: -1, kind: "water" as const }],
    ripple: (x: number, z: number, age: number, strength: number) =>
      water.push({ x, z, age, strength }),
  };
  rows.sample(view(0), storm, before);
  rows.sample(view(24), storm, after);
  water.length = 0;
  rows.sample(view(0), storm, after);
  expect(points(rows, style.ring.frame)).toHaveLength(0);
  expect(points(rows, style.splash.frame).some((p) => p.y > -1 && p.y < -0.7)).toBeTrue();
  expect(water.some((p) => p.x < -4 && p.age >= 0 && p.age < 0.36 && p.strength > 0)).toBeTrue();
});

test("snow reaches only the exposed upper surface, never a cutaway or a lower room", () => {
  const rows = new Precipitation3D(style);
  const ground = {
    supports: [base],
    spaces: buildingSpaces3D({
      slabs: [
        {
          id: "terrace",
          floor: 1,
          building: "deck",
          kind: "floor",
          basis: { ...affine3D.identity(), m03: -10, m00: 20, m22: 24, m13: 3 },
        },
        {
          id: "roof",
          floor: 1,
          building: "house",
          kind: "roof",
          basis: { ...affine3D.identity(), m23: 10, m00: 30, m22: 20, m13: 4 },
        },
      ],
    }),
    section: { building: "house", floor: 0, x: 4, z: 6 },
  };
  rows.sample(view(0), { ...storm, snow: 1, rain: 0 }, ground);
  const snow = points(rows, style.snow.frame);
  expect(snow.length).toBeGreaterThan(10);
  expect(rows.count).toBe(snow.length);
  expect(snow.every((p) => p.z <= 0 && (p.x >= 0 || p.y >= 3))).toBeTrue();
  expect(snow.some((p) => p.x < -2 && p.y > 6)).toBeTrue();
  expect(snow.some((p) => p.x > 2 && p.y < 1)).toBeTrue();
  rows.sample(view(0), { ...storm, rain: 0 }, ground);
  expect(rows.count).toBe(0);
});

test("drips fall from exposed roof edges and retire when a roof is removed", () => {
  const rows = new Precipitation3D({ ...style, drip: { frame: 4, color: 0xeeffff } });
  const slabs = [-2, 2].map((x) => ({
    id: "roof" + x,
    floor: 1,
    building: "house",
    kind: "roof" as const,
    basis: { ...affine3D.identity(), m00: 4, m22: 4, m13: 3, m03: x },
  }));
  const roof = {
    spaces: buildingSpaces3D({ slabs }),
    supports: [base],
  };
  const drips = [];
  for (let i = 0; i < 10; i++) {
    rows.sample(view(0), { ...storm, wind: { ...storm.wind, time: i / 10 } }, roof);
    drips.push(...points(rows, 4));
  }
  expect(drips.length).toBeGreaterThan(8);
  expect(
    drips.every((p) => p.y > 0 && p.y <= 3 && (Math.abs(p.x) > 4 || Math.abs(p.z) > 2)),
  ).toBeTrue();
  expect(drips.some((p) => p.y < 1)).toBeTrue();
  rows.sample(view(0), storm, { supports: roof.supports });
  expect(points(rows, 4)).toHaveLength(0);
});

test("a section hides the roof over an occupied floor while its open shaft keeps receiving rain", () => {
  const platform = buildingPlane3D(
    { id: "top", building: "house", floor: 1, kind: "board", material: "wood" },
    affine3D.identity(),
    { x: 0, z: 0, w: 14, d: 12 },
    3,
    [{ x: 0, z: 0, w: 6, d: 6 }],
  );
  const spaces = buildingSpaces3D({ slabs: platform.slabs, supports: [platform] });
  const floor = { spaces, supports: [platform, base], floorY: 0 };
  const section = { x: -4, z: 0, building: "house", floor: 0 };
  const rows = new Precipitation3D(style);
  rows.sample(view(0), storm, { ...floor, section });
  const visible = points(rows, style.rain.frame);
  expect(visible.some((p) => Math.abs(p.x) < 2 && Math.abs(p.z) < 2)).toBeTrue();
  expect(
    visible.some((p) => Math.abs(p.x) > 3 && Math.abs(p.x) < 7 && Math.abs(p.z) < 5),
  ).toBeFalse();
  rows.sample(view(0), storm, floor);
  expect(
    points(rows, style.ring.frame).some((p) => Math.abs(p.x) > 3 && Math.abs(p.x) < 7 && p.y > 3),
  ).toBeTrue();
});

test("a contact splashes on a dry day only inside the active view and lifetime", () => {
  const rows = new Precipitation3D(style);
  const camera = view(0);
  const ground = { supports: [base] };
  const point = { x: 2, y: 0, z: 0 };
  const sun = { ...storm, rain: 0 };
  rows.sample(camera, sun, ground);
  rows.splash(camera, ground, point, 0.04, 0.9, false);
  expect(points(rows, style.splash.frame)).toHaveLength(1);
  expect(points(rows, style.ring.frame)).toEqual([{ ...point, y: 0.026 }]);
  rows.sample(camera, sun, ground);
  rows.splash(camera, ground, point, 0.4, 0.9, false);
  rows.splash(camera, ground, point, 0.04, 0, false);
  rows.splash(camera, ground, { ...point, x: 300 }, 0.04, 0.9, false);
  expect(rows.count).toBe(0);
  const water: number[] = [];
  rows.splash(
    camera,
    { ...ground, ripple: (_x, _z, age) => water.push(age) },
    point,
    0.03,
    1,
    true,
  );
  expect(water).toEqual([0.03]);
  expect(points(rows, style.ring.frame)).toHaveLength(0);
  expect(points(rows, style.splash.frame)).toHaveLength(1);
});

test("a visible eave landing cannot throw spray across a cutaway", () => {
  const rows = new Precipitation3D(style);
  const spaces = buildingSpaces3D({
    slabs: [
      {
        id: "roof",
        building: "house",
        floor: 1,
        kind: "roof",
        basis: { ...affine3D.identity(), m00: 5, m22: 4, m13: 3 },
      },
    ],
  });
  const camera = view3D({
    clearColor: 0,
    viewport: { x: 0, y: 0, width: 800, height: 600 },
    projection: { kind: "orthographic", height: 16, near: 0.01, far: 50 },
    pose: { ...affine3D.identity(), m11: 0.6, m12: 0.8, m13: 16, m21: -0.8, m22: 0.6, m23: 12 },
  });
  const ground = { supports: [base], spaces, section: { building: "house", floor: 0, x: 0, z: 0 } };
  const spray = [];
  for (let i = 0; i < 90; i++) {
    rows.sample(camera, { ...storm, wind: { ...storm.wind, time: i / 30 } }, ground);
    spray.push(...points(rows, style.splash.frame));
  }
  expect(spray.length).toBeGreaterThan(0);
  expect(spray.every((p) => Math.abs(p.x) > 2.5 || Math.abs(p.z - 0.75 * p.y) > 2)).toBeTrue();
});

test("a pitched roof drains along its low eave and leaves the gables dry", () => {
  const rows = new Precipitation3D({ ...style, drip: { frame: 4, color: 0xeeffff } });
  const spaces = buildingSpaces3D({
    slabs: [
      {
        id: "awning",
        building: "house",
        floor: 1,
        kind: "roof",
        basis: { ...affine3D.identity(), m00: 6, m22: 4, m12: -1, m13: 3 },
      },
    ],
  });
  const drips = [];
  for (let i = 0; i < 12; i++) {
    rows.sample(
      view(0),
      { ...storm, wind: { ...storm.wind, time: i / 10 } },
      { spaces, supports: [base] },
    );
    drips.push(...points(rows, 4));
  }
  expect(drips.length).toBeGreaterThan(4);
  expect(drips.every((p) => p.z > 2 && Math.abs(p.x) < 3 && p.y <= 2.5)).toBeTrue();
});

test("a perspective section clips along the ray through the actual off-axis streak", () => {
  const rows = new Precipitation3D(style);
  const camera = view3D({
    clearColor: 0,
    viewport: { x: 0, y: 0, width: 960, height: 540 },
    projection: { kind: "perspective", fovY: 1.1, near: 0.01, far: 45 },
    pose: { ...affine3D.identity(), m11: 0.6, m12: 0.8, m13: 8, m21: -0.8, m22: 0.6, m23: 6 },
  });
  const spaces = buildingSpaces3D({
    slabs: [
      {
        id: "roof",
        building: "house",
        floor: 1,
        kind: "roof",
        basis: { ...affine3D.identity(), m00: 4, m22: 6, m03: 5, m13: 3 },
      },
    ],
  });
  const ground = { supports: [base], spaces, section: { building: "house", floor: 0, x: 5, z: 0 } };
  const streaks = [];
  for (let i = 0; i < 12; i++) {
    rows.sample(camera, { ...storm, wind: { ...storm.wind, time: i / 10 } }, ground);
    streaks.push(...points(rows, style.rain.frame));
  }
  expect(streaks.length).toBeGreaterThan(100);
  expect(
    streaks.some((p) => {
      if (p.y >= 8) return false;
      const scale = 8 / (8 - p.y);
      return Math.abs(p.x * scale - 5) < 2 && Math.abs((p.z - 6) * scale + 6) < 3;
    }),
  ).toBeFalse();
});
