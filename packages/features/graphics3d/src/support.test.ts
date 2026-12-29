import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";

import {
  supportAt3D,
  supportHeight3D,
  supportPlaneY,
  supportRay3D,
  type SupportPlane3D,
  type SupportTerrain3D,
} from "./index";

const deck: SupportPlane3D = {
  id: "span",
  kind: "bridge",
  material: "wood",
  floor: 0,
  height: 2,
  contains: (x, z) => Math.abs(x) <= 2 && Math.abs(z) <= 1,
};

test("a support plane measures local rise through its inverse and excludes openings and vertical faces", () => {
  const local = { ...affine3D.identity(), m10: 0.25, m11: 0.5, m12: -0.5, m13: -1 };
  expect(supportPlaneY({ ...deck, local }, 1, -0.5)).toBe(5);
  expect(supportHeight3D(local, deck.height, 1, -0.5)).toBe(5);
  expect(supportHeight3D({ ...local, m11: 1e-17 }, deck.height, 1, -0.5)).toBeUndefined();
  expect(supportPlaneY(deck, 2, -1)).toBe(2);
  expect(supportPlaneY(deck, 3, 0)).toBeUndefined();
  expect(supportPlaneY({ ...deck, local: { ...local, m11: 0 } }, 0, 0)).toBeUndefined();
});

const bank: SupportTerrain3D = {
  id: "shore",
  floor: 0,
  kind: "terrain",
  material: "earth",
  field: { width: 4, depth: 2, columns: 2, rows: 1, heights: [0, 0, 3, 3, 0, 0] },
  local: affine3D.identity(),
};

test("a ceiling reveals the next tread, then a board and the bank beneath it", () => {
  const board = { ...deck, id: "landing", kind: "board" as const, floor: 1, building: "inn" };
  const stairs = { ...board, id: "tread", kind: "stairs" as const, height: 2.2 };
  const supports = [stairs, board, bank];
  expect(supportAt3D(supports, -1, 0)?.id).toBe("tread");
  expect(supportAt3D(supports, -1, 0, { maxY: 2 })).toEqual({
    id: "landing",
    kind: "board",
    floor: 1,
    building: "inn",
    material: "wood",
    point: { x: -1, y: 2, z: 0 },
    normal: { x: 0, y: 1, z: 0 },
  });
  expect(supportAt3D(supports, -1, 0, { maxY: 1.99 })?.id).toBe("shore");
  expect(supportAt3D(supports, -1, 0, { floor: 0 })?.id).toBe("shore");
  expect(supportAt3D(supports, -1, 0, { floor: 1, maxY: 1.99 })).toBeUndefined();
  expect(supportAt3D(supports, 0, 0)?.point.y).toBe(3);
  supports.shift();
  expect(supportAt3D(supports, -1, 0)?.id).toBe("landing");
});

test("the nearest visible bank or water through a gap wins before the clipped deck", () => {
  const pier = { ...deck, contains: (x: number) => x > 0 };
  const river = { ...deck, height: 1, kind: "water" as const, material: "water", id: "river" };
  const supports = [pier, river, bank];
  const ray = {
    origin: { x: -1.8, y: 5, z: 0 },
    direction: { x: 0, y: -2, z: 0 },
    near: 0,
    far: 3,
  };
  expect(supportAt3D(supports, -1.8, 0, { water: true })?.id).toBe("river");
  expect(supportAt3D(supports, -1.8, 0)?.id).toBe("shore");
  expect(supportRay3D(supports, ray)?.id).toBe("shore");
  expect(supportRay3D(supports, { ...ray, near: 2, far: 2 }, { water: true })?.id).toBe("river");
  expect(supportRay3D(supports, { ...ray, far: 1.999 }, { water: true })).toBeUndefined();
  expect(supportRay3D(supports, { ...ray, near: 2.1 }, { water: true })?.id).toBe("shore");
  const across = { ...ray, direction: { x: 1.2, y: -2, z: 0 } };
  const hit = supportRay3D(supports, across);
  expect(hit?.id).toBe("shore");
  expect(hit?.point.y).toBeGreaterThan(2);
  expect(hit?.normal.x).toBeCloseTo(-3 / Math.sqrt(13), 12);
  const island = { ...bank, contains: (x: number) => x < -1 };
  expect(supportRay3D([deck, island], across)?.id).toBe("span");
  expect(supportAt3D([island], 0, 0)).toBeUndefined();
});

test("ties are stable and a tilted floor returns the same world contact by point and ray", () => {
  const local = { ...affine3D.identity(), m10: 0.25, m11: 0.5, m12: -0.5, m13: -1 };
  const surface = { ...deck, local };
  const above = {
    origin: { x: 1, y: 11, z: -0.5 },
    direction: { x: 0, y: -1, z: 0 },
    near: 6,
    far: 6,
  };
  const contact = supportAt3D([surface], 1, -0.5);
  expect(supportRay3D([surface], above)).toEqual(contact);
  expect(contact?.normal).toEqual({ x: 1 / 3, y: 2 / 3, z: -2 / 3 });
  const same = { ...surface, id: "second" };
  expect(supportAt3D([same, surface], 1, -0.5)?.id).toBe("second");
  expect(supportRay3D([surface, same], above)?.id).toBe("span");
  expect(supportRay3D([same, surface], { ...above, near: 7 })).toBeUndefined();
});

test("a board and a level terrain face tie in input order across ray clip intervals", () => {
  const field = { width: 80, depth: 80, columns: 1, rows: 1, heights: [0, 0, 0, 0] };
  const earth = { ...bank, field };
  const board: SupportPlane3D = { ...deck, kind: "board", height: 0, contains: () => true };
  const ray = {
    origin: { x: 0, y: 8, z: 0 },
    direction: { x: 0.6, y: -0.8, z: 0 },
    near: 0,
    far: 40,
  };
  for (const clip of [ray, { ...ray, far: 12 }, { ...ray, near: 0.1 }, { ...ray, near: 1 }]) {
    expect(supportRay3D([earth, board], clip)?.id).toBe(earth.id);
    expect(supportRay3D([board, earth], clip)?.id).toBe(board.id);
  }
  const rise = 8 * Number.EPSILON;
  expect(supportRay3D([earth, { ...board, height: rise }], ray)?.id).toBe(board.id);
  expect(supportRay3D([{ ...board, height: -rise }, earth], ray)?.id).toBe(earth.id);
  const translated = {
    ...earth,
    local: { ...earth.local, m13: 2 },
    field: { ...field, heights: [2, 2, 2, 2] },
  };
  expect(supportRay3D([board, translated], { ...ray, near: 10 - rise })?.id).toBe(board.id);
  expect(supportRay3D([translated, board], { ...ray, far: 10 + rise })?.id).toBe(earth.id);
});

test("a ray rejected beneath a solid continues to the next front face of the same terrain", () => {
  const field = {
    width: 4,
    depth: 2,
    columns: 4,
    rows: 1,
    heights: [0, 0, 1, 1, 0, 0, 3, 3, 0, 0],
  };
  const ray = {
    origin: { x: -2, y: 0.25, z: 0 },
    direction: { x: 1, y: 0.25, z: 0 },
    near: 0,
    far: 4,
  };
  const surfaces = [{ ...bank, field }, deck];
  const first = supportRay3D(surfaces, ray)!;
  expect(first.point.x).toBeCloseTo(-5 / 3, 12);
  const next = supportRay3D(surfaces, ray, {
    accept: (part, x, y) => part.kind !== "terrain" || (x > 0 && y > 0.75),
  });
  expect(next?.point.x).toBeCloseTo(3 / 11, 12);
  expect(next?.normal.x).toBeCloseTo(-3 / Math.sqrt(10), 12);
  expect(
    supportRay3D([deck], { ...ray, direction: { x: 1, y: 0.5, z: 0 } }, { accept: () => false }),
  ).toBeUndefined();
});
