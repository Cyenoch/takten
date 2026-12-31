import { expect, test } from "bun:test";
import { authoring as camera } from "@takten/camera/authoring";
import { affine3D } from "@takten/math";
import { buildScene, ComponentRegistry, parseDocument } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring } from "./authoring";
import {
  buildingInteriors3D,
  buildingPlane3D,
  buildingSpaces3D,
  openingBasis3D,
  sectionPart3D,
  slabBasis3D,
  supportAt3D,
  type BuildingOpening3D,
  type BuildingRoom3D,
  type BuildingSlab3D,
} from "./index";

const basis = affine3D.identity();
const rect = { x: 0, z: 0, w: 8, d: 6 };
const hole = { x: 0, z: 0, w: 2, d: 2 };
const building = "hall";
const room = (id: string, floor: number, x = 0): BuildingRoom3D => ({
  building,
  id,
  floor,
  skyVisibility: 0.5,
  basis: { ...slabBasis3D(basis, { ...rect, x }, floor * 3 + 1.5), m11: 3 },
});
const ground = room("ground", 0),
  upper = room("upper", 1);
const roof: BuildingSlab3D = {
  id: "roof",
  building,
  floor: 2,
  kind: "roof",
  basis: slabBasis3D(basis, rect, 6),
};
const stairs = {
  id: "steps",
  building,
  from: ground.id,
  to: upper.id,
  passable: true,
  transmission: 0.8,
  bottom: { x: -2, z: 0, floor: 0 },
  top: { x: 2, z: 0, floor: 1 },
};

test("authored interior faces share the scene anchor, placement and local axis order", () => {
  const registry = new ComponentRegistry({ names: { layer: ["actors"] } }).use(
    transform,
    camera,
    authoring,
  );
  const file = "loft.scene";
  const entities = {
    root: { Transform3D: { x: 9, y: 2, scaleX: 2, scaleY: 3, scaleZ: 4 } },
    loft: {
      domain: "presentation",
      parent: "root",
      Transform3D: { y: 1 },
      Interior3D: { skyVisibility: 0.25 },
    },
    attic: { domain: "presentation", parent: "root", Transform3D: { y: 2 }, Interior3D: {} },
    trap: {
      domain: "presentation",
      Opening3D: { from: "loft", to: "attic", face: "top", width: 0.5 },
    },
    side: {
      domain: "presentation",
      Opening3D: { from: "loft", face: "left", u: 0.25, width: 0.5, height: 0.25 },
    },
  };
  const doc = parseDocument(JSON.stringify({ entities }), file, registry);
  const scene = buildScene(file, { registry, documents: new Map([[file, doc]]) });
  const result = buildingInteriors3D(scene);
  expect(result.rooms.find((r) => r.id === "loft")).toMatchObject({
    skyVisibility: 0.25,
    basis: { m03: 9, m13: 5 },
  });
  expect(result.openings).toMatchObject([
    {
      id: "side",
      from: "loft",
      to: undefined,
      basis: { m03: 8, m13: 5.75, m10: 1.5, m21: 1, m02: -2 },
    },
    { id: "trap", from: "loft", to: "attic", basis: { m13: 6.5, m00: 1, m21: 4, m12: 3 } },
  ]);
});

test("rotated and tilted supports expose the second storey landing through a real stairwell", () => {
  const parent = {
    ...basis,
    m00: 0,
    m02: 2,
    m20: -1.5,
    m22: 0,
    m10: 0.25,
    m01: 0.125,
    m03: 9,
    m13: 2,
  };
  const plane = buildingPlane3D({ ...upper, material: "oak", kind: "floor" }, parent, rect, 3, [
    hole,
  ]);
  const tread = buildingPlane3D(
    { ...ground, id: "tread", material: "steel", kind: "stairs" },
    parent,
    hole,
    1.5,
  );
  const balcony = { ...room("balcony", 1, 15), outdoor: true };
  const neighbour = { ...room("shop", 1, 23), building: "shop" };
  const spaces = buildingSpaces3D({
    rooms: [neighbour, balcony, ground, { ...upper, bounds: plane }],
    supports: [tread, plane],
    slabs: plane.slabs,
    stairs: [stairs],
  });
  const inside = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, parent, { x: 2, y: 3, z: 0 });
  expect(spaces.roomAt(inside.x, inside.z, 1)?.id).toBe("upper");
  expect(spaces.cover(inside.x, 0, inside.z)?.y).toBeCloseTo(inside.y);
  expect(spaces.cover(9.25, 0, 0)).toBeUndefined();
  expect(supportAt3D(spaces.supports, 9.25, 0)?.id).toBe("tread");
  expect(spaces.roomAt(18.999, 0, 1)?.outdoor).toBe(true);
  expect(spaces.roomAt(19.001, 0, 1)?.building).toBe("shop");
  const section = { ...stairs.top, building };
  expect(sectionPart3D(section, upper, true)).toBe("cut");
  expect(sectionPart3D(section, ground, true)).toBe("full");
  expect(sectionPart3D(section, neighbour, true)).toBe("full");
  expect(sectionPart3D({ ...stairs.bottom, building }, upper)).toBe("hidden");
});

test("demolition opens only aligned shafts, including overlapping and edge-clipped cuts", () => {
  const lower = buildingPlane3D(
    { id: "lower", building, floor: 1, kind: "floor", material: "wood" },
    basis,
    rect,
    3,
    [hole, { ...hole, x: 1 }, { ...hole, z: 3 }],
  );
  const cap = { ...roof, id: "cap", floor: 3, basis: slabBasis3D(basis, rect, 9) };
  const old = buildingSpaces3D({ slabs: [cap, roof, ...lower.slabs] });
  expect(old.cover(0, 1, 0)?.id).toBe("roof");
  expect(old.rooftop(0, 0)?.id).toBe("cap");
  const changed = buildingSpaces3D({ slabs: [cap, ...lower.slabs] });
  expect(changed.openAbove(0, 0, 0, 2)).toBeTrue();
  expect(changed.openAbove(1.5, 0, 0, 2)).toBeTrue();
  expect(changed.openAbove(0, 2.6, 0, 2)).toBeTrue();
  expect(changed.openAbove(-1.5, 0, 0, 2)).toBeFalse();
  expect(changed.cover(0, 1, 0)?.y).toBe(9);
  expect(changed.cover(0, 9, 0)).toBeUndefined();
  expect(changed.cover(-1.5, 1, 0)?.y).toBe(3);
  expect(old.openAbove(0, 0, 0, 2)).toBeFalse();
});

test("a section clips weather in screen projection without changing physical cover", () => {
  const camera = { ...basis, m12: 0.8, m22: 0.6 };
  const spaces = buildingSpaces3D({ slabs: [roof] });
  const section = { ...stairs.bottom, building };
  expect(spaces.clips(undefined, 0, 5, 0, 0, camera, 0)).toBeTrue();
  expect(spaces.clips(undefined, 0, 7, 0, 0, camera, 0)).toBeFalse();
  expect(spaces.clips(section, 0, 7, 0, 0, camera, 0)).toBeTrue();
  expect(spaces.clips(section, 0, 4, 5, 0, camera, 0)).toBeTrue();
  const perspective = { m02: -1, m12: 2, m22: 0 };
  expect(spaces.clips(section, -5, 3, 0, 0, perspective, 0)).toBeTrue();
  expect(spaces.clips(section, 5, 3, 0, 0, perspective, 0)).toBeFalse();
  expect(spaces.clips(section, 4.1, 4, 5, 0.15, camera, 0)).toBeTrue();
  expect(spaces.clips(section, 4.1, 4, 5, 0.05, camera, 0)).toBeFalse();
  expect(spaces.clips({ ...section, floor: 2 }, 0, 7, 0, 0, camera, 6)).toBeFalse();
  expect(spaces.cover(0, 1, 0)?.id).toBe("roof");
  const plan = { ...section, building: new Set(["shop", building]) };
  expect(spaces.clips(plan, 0, 7, 0, 0, camera, 0)).toBeTrue();
  expect(sectionPart3D(plan, { building: "shop", floor: 2 })).toBe("hidden");
  expect(sectionPart3D(plan, { building: "barn", floor: 2 })).toBe("full");
});

test("doors and stairs admit walkers independently of the best acoustic path", () => {
  const side = room("side", 0, 8);
  const rect = { face: "right", width: 0.6, height: 0.2, u: 0, v: 0, skyReach: 2 } as const;
  const door: BuildingOpening3D = {
    ...rect,
    from: ground.id,
    to: side.id,
    id: "door",
    kind: "door",
    basis: openingBasis3D(ground.basis, rect),
    open: false,
    passable: false,
    transmission: 0.1,
  };
  const window = { ...door, id: "glass", kind: "window" as const, transmission: 0.3 };
  const layout = { rooms: [ground, upper, side], stairs: [stairs] };
  const closed = buildingSpaces3D({ ...layout, openings: [window, door] });
  expect(closed.passable("upper", "side")).toBeFalse();
  expect(closed.passable("upper", "ground")).toBeTrue();
  expect(closed.transmission("upper", "side")).toBeCloseTo(0.24);
  expect(closed.transmission(undefined, "upper")).toBe(0);
  const open = buildingSpaces3D({
    ...layout,
    openings: [window, { ...door, open: true, passable: true, transmission: 1 }],
  });
  expect(open.passable("side", "upper")).toBeTrue();
  expect(open.transmission("side", "upper")).toBeCloseTo(0.8);
});

test("a malformed replacement identifies its bad placement or stale endpoint", () => {
  expect(() => buildingSpaces3D({ slabs: [{ ...roof, basis: { ...basis, m22: 0 } }] })).toThrow(
    /roof.*basis/,
  );
  expect(() => buildingSpaces3D({ stairs: [stairs], rooms: [ground] })).toThrow(/steps.*upper/);
  expect(() => buildingSpaces3D({ rooms: [ground, ground] })).toThrow(/repeated.*ground/);
  expect(() =>
    buildingSpaces3D({ rooms: [ground, upper], stairs: [{ ...stairs, top: stairs.bottom }] }),
  ).toThrow(/steps.*landings/);
});
