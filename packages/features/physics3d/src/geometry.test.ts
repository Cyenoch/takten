import { expect, test } from "bun:test";
import { createWorld } from "@takten/ecs";
import { Collider3D } from "./components";
import { geometryCatalog3D, geometryDifference3D, type CompoundPart3D } from "./geometry";
import { validateCollider3D } from "./validation";

const hull = {
  name: "crate",
  kind: "hull",
  vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
} as const;
const ramp = {
  name: "ramp",
  kind: "trimesh",
  vertices: [0, 0, 0, 1, 1, 0, 0, 0, 2],
  indices: [0, 2, 1],
} as const;
const terrain = {
  name: "ground",
  kind: "heightfield",
  rows: 4,
  columns: 8,
  width: 16,
  depth: 4,
  heights: Array.from({ length: 45 }, (_, i) => 10 * Math.floor(i / 5) + (i % 5)),
} as const;

test("canonical UTF-8 ordering preserves asymmetric samples and isolates caller and solver buffers", () => {
  const heights = Float32Array.from(terrain.heights);
  const indices = Uint32Array.from(ramp.indices);
  const vertices = Float32Array.from(hull.vertices);
  const catalog = geometryCatalog3D([
    { ...terrain, heights },
    { ...hull, vertices },
    { ...ramp, indices },
    { ...hull, name: "𐀀" },
    { ...hull, name: "\ue000" },
  ]);
  const names = catalog.shapes.map((shape) => shape.name);
  expect(names).toEqual(["crate", "ground", "ramp", "\ue000", "𐀀"]);
  heights.fill(5);
  vertices.fill(9);
  indices.fill(0);
  for (const shape of catalog.shapes) {
    expect(Object.isFrozen(shape)).toBe(true);
    if (shape.kind === "heightfield") {
      shape.heights.fill(2);
      expect(shape.heights[1 * (shape.rows + 1) + 2]).toBe(12);
      expect(shape.heights[2 * (shape.rows + 1) + 1]).toBe(21);
    } else if (shape.kind === "hull") {
      shape.vertices.fill(7);
      expect([...shape.vertices]).toEqual([...hull.vertices]);
    } else if (shape.kind === "trimesh") {
      shape.indices.fill(1);
      expect([...shape.indices]).toEqual([...ramp.indices]);
    }
  }
  expect(geometryCatalog3D([...catalog.shapes].reverse()).fingerprint).toBe(catalog.fingerprint);
  const a = { fingerprint: catalog.fingerprint, names };
  const changed = geometryCatalog3D(
    catalog.shapes.map((s) => (s.kind === "heightfield" ? { ...s, width: 12 } : s)),
  );
  expect(geometryDifference3D(a, { fingerprint: changed.fingerprint, names })).toBe(1);
});

test("float32-equivalent inputs share identity, changes to vertex order, winding and spans do not", () => {
  const base = geometryCatalog3D([terrain, ramp, hull]).fingerprint;
  const adjusted = { ...hull, vertices: [...hull.vertices.slice(0, 11), 1 + 1e-9] };
  expect(geometryCatalog3D([adjusted, ramp, terrain]).fingerprint).toBe(base);
  expect(geometryCatalog3D([hull, { ...ramp, indices: [0, 1, 2] }, terrain]).fingerprint).not.toBe(
    base,
  );
  expect(geometryCatalog3D([hull, ramp, { ...terrain, depth: 8 }]).fingerprint).not.toBe(base);
  expect(
    geometryCatalog3D([{ ...hull, vertices: [0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1] }, ramp, terrain])
      .fingerprint,
  ).not.toBe(base);
});

test("malformed geometry fails at the shape and offending coordinate, face or grid", () => {
  for (const [shape, reason] of [
    [{ ...terrain, rows: 1.5 }, /ground.*rows/],
    [{ ...terrain, columns: 0 }, /ground.*columns/],
    [{ ...terrain, depth: 1e-80 }, /ground.*depth/],
    [{ ...terrain, width: Infinity }, /ground.*width/],
    [{ ...terrain, heights: [1] }, /ground.*45 samples/],
    [{ ...terrain, heights: [NaN, ...terrain.heights.slice(1)] }, /ground.*heights\[0\]/],
    [{ ...hull, vertices: [1, 2, 3, 4] }, /crate.*XYZ/],
    [{ ...hull, vertices: [0, 1, 1e42] }, /crate.*vertices\[2\]/],
    [{ ...hull, vertices: [0, 0, 0, 1, 0, 1, 0, 1, 1, 1, 1, 2] }, /crate.*volume/],
    [{ ...hull, vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1e-60] }, /crate.*volume/],
    [{ ...ramp, indices: [0, 1] }, /ramp.*triangles/],
    [{ ...ramp, indices: [0, 1, 2, 1, 2, 3] }, /ramp.*triangle 1.*indices\[5\]/],
    [{ ...ramp, indices: [0, 1.5, 2] }, /ramp.*triangle 0.*indices\[1\]/],
    [{ ...ramp, indices: [0, 1, 0] }, /ramp.*triangle 0.*zero area/],
    [{ ...ramp, vertices: [0, 0, 0, 1, 1, 1, 2, 2, 2] }, /ramp.*triangle 0.*zero area/],
  ] as const)
    expect(() => geometryCatalog3D([shape])).toThrow(reason);
  expect(() => geometryCatalog3D([hull, hull])).toThrow(/crate.*duplicate/);
  expect(() => geometryCatalog3D([{ ...hull, name: "" }])).toThrow(/name/);
});

const wall = { shape: "box", x: 2, y: 1, z: 0, hx: 2, hy: 1, hz: 0.125 } as const;
const post = { shape: "cylinder", x: 7, y: 2, z: 1, radius: 0.25, halfHeight: 2 } as const;

function group(parts: readonly CompoundPart3D[]) {
  return geometryCatalog3D([{ name: "gate", kind: "compound", parts }]);
}

test("fixed groups retain ordered, immutable float32 poses and dimensions", () => {
  const input = { ...wall, x: 2 + 1e-9 };
  const parts = [input, post];
  const catalog = group(parts);
  input.x = 99;
  parts.reverse();
  const shape = catalog.shapes[0]!;
  if (shape.kind !== "compound") throw new Error("expected a compound");
  expect(Object.isFrozen(shape.parts)).toBe(true);
  expect(Object.isFrozen(shape.parts[0])).toBe(true);
  expect(shape.parts[0]).toEqual({ ...wall, qx: 0, qy: 0, qz: 0, qw: 1 });
  expect(geometryCatalog3D(catalog.shapes).fingerprint).toBe(catalog.fingerprint);
  expect(group([wall, post]).fingerprint).toBe(catalog.fingerprint);
  for (const changed of [
    [post, wall],
    [{ ...wall, x: 3 }, post],
    [{ ...wall, qy: 1, qw: 0 }, post],
    [wall, { ...post, radius: 0.3 }],
    [wall, { ...wall, x: 7, y: 2, z: 1 }],
  ] as const)
    expect(group(changed).fingerprint).not.toBe(catalog.fingerprint);

  const world = createWorld({ maxEntities: 2, components: [Collider3D] });
  const id = world.spawn();
  world.add(id, Collider3D, { shape: "compound", geometry: 0 });
  const collider = world.get(id, Collider3D);
  validateCollider3D(collider, "fixed", catalog, id);
  for (const kind of ["dynamic", "kinematic"] as const)
    expect(() => validateCollider3D(collider, kind, catalog, id)).toThrow(
      /compound requires a fixed body/,
    );
});

test("invalid compound parts identify the geometry and part before use", () => {
  expect(() => group([])).toThrow(/gate.*parts.*nonempty/);
  expect(() => group([wall, { ...post, x: 1e42 }])).toThrow(/gate.*parts\[1\].x/);
  expect(() => group([{ ...wall, qz: 0.5 }])).toThrow(/gate.*parts\[0\].*unit quaternion/);
  expect(() => group([{ ...wall, hx: 0 }])).toThrow(/gate.*parts\[0\].hx/);
  expect(() => group([wall, { ...post, radius: 1e-60 }])).toThrow(/gate.*parts\[1\].radius/);
  // @ts-expect-error Exercise malformed input from JavaScript.
  expect(() => group([{ shape: "compound", parts: [post] }])).toThrow(/gate.*parts\[0\].shape/);
});
