import { expect, test } from "bun:test";
import { authoring as camera } from "@takten/camera/authoring";
import { affine3D, editHeightfield, heightfieldWorldY, type Heightfield3D } from "@takten/math";
import { buildScene, ComponentRegistry, decodeDocument } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";

import { authoring, brushTerrain } from "./authoring";
import { terrainAttachments3D, type SupportTerrain3D } from "./index";

function fixture() {
  const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
    transform,
    camera,
    authoring,
  );
  const file = "hill.scene";
  const model = { components: { Model3D: { source: "tree.glb" } } };
  const anchor = { Transform3D: {}, StaticTransform3D: {}, presentation: model };
  const document = decodeDocument(
    {
      entities: {
        carrier: anchor,
        group: { parent: "carrier" },
        bank: { parent: "group", Transform3D: {}, StaticTransform3D: {} },
        sheet: {
          parent: "bank",
          domain: "presentation",
          Transform3D: {},
          Terrain3D: { source: "hill.terrain.json" },
        },
        tree: { parent: "group", ...anchor },
        crown: {
          parent: "tree",
          domain: "presentation",
          Transform3D: { y: 1.8 },
          ...model.components,
        },
        post: anchor,
      },
    },
    file,
    registry,
  );
  return buildScene(file, { registry, documents: new Map([[file, document]]) });
}

const field = { width: 8, depth: 8, columns: 8, rows: 8, heights: Array<number>(81).fill(0) };

function surface(sheet: Heightfield3D, local = affine3D.identity()): SupportTerrain3D {
  return { id: "sheet", kind: "terrain", material: "earth", floor: 0, field: sheet, local };
}

test("a tilted common ancestor contributes once and authored feet follow the full linear basis", () => {
  const support = terrainAttachments3D(fixture(), "sheet", { tree: { x: 1, y: -0.25, z: 0 } });
  const carrier = { ...affine3D.identity(), m10: 0.5, m11: 2, m13: 3 };
  const inverse = affine3D.invert(affine3D.identity(), carrier);
  const pose = { ...carrier, m13: 3.1 };
  const lifted = editHeightfield(field, "heights", (set) => set(5 * 9 + 4, 1));
  const delta = support.offsets(surface(lifted, inverse), () => carrier);
  expect(support.carriers.get("sheet")?.id).toBe("bank");
  expect(support.anchors).toEqual(["post", "tree"]);
  expect(delta("carrier", carrier)).toBe(0);
  expect(delta("tree", pose)).toBe(2.5);
  expect(delta("post", pose)).toBe(3);
  expect(pose.m13).toBe(3.1);
  const moved = { ...pose, m03: 2 };
  expect(delta("tree", moved)).toBe(0.5);
});

test("a brush followed by paint, undo and replacement tracks only the changed feet", () => {
  const support = terrainAttachments3D(fixture(), "sheet");
  const near = { ...affine3D.identity(), m03: 3 };
  const far = { ...affine3D.identity(), m03: -3 };
  let reads = 0;
  const base = {
    ...field,
    get heights() {
      reads++;
      return field.heights;
    },
  };
  const raised = brushTerrain(base, {
    mode: "raise",
    points: [{ x: 3, z: 0 }],
    radius: 0.5,
    strength: 0.8,
  });
  const painted = brushTerrain(raised, {
    mode: "paint",
    points: [{ x: -3, z: 0 }],
    radius: 1,
    strength: 1,
    color: 0x333333,
  });
  const measure = (data: Heightfield3D) => support.offsets(surface(data), affine3D.identity);
  const first = measure(base);
  expect(first("post", near)).toBe(0);
  expect(first("tree", far)).toBe(0);
  const sculpt = measure(raised);
  expect(sculpt("post", near)).toBeCloseTo(0.8);
  expect(sculpt("tree", far)).toBe(0);
  expect(measure(painted)("post", near)).toBeCloseTo(0.8);
  measure(raised);
  const undo = measure(base);
  reads = 0;
  expect(undo("tree", far)).toBe(0);
  expect(reads).toBe(0);
  expect(undo("post", near)).toBe(0);
  expect(reads).toBeGreaterThan(0);
  expect(measure({ ...field, heights: field.heights.map(() => 2) })("tree", far)).toBe(2);
});

test("a deck lifts a foot until the edited bank overtops it or the deck moves", () => {
  const plan = terrainAttachments3D(fixture(), "sheet");
  const beam = {
    kind: "bridge" as const,
    material: "wood",
    floor: 0,
    height: 0.5,
    id: "deck",
    contains: (x: number) => x > 0,
  };
  const raised = editHeightfield(field, "heights", (set) => set(5 * 9 + 4, 1));
  const basis = { ...affine3D.identity(), m03: 1 };
  for (const [sheet, expected] of [
    [field, 0.5],
    [raised, 1],
    [field, 0.5],
  ] as const) {
    const delta = plan.offsets({ ...surface(sheet), planes: [beam] }, affine3D.identity);
    expect(delta("post", basis)).toBe(expected);
  }
  const removed = plan.offsets(surface(field), affine3D.identity);
  expect(removed("post", basis)).toBe(0);
});

test("a tilted edit can cover a remote foot in projection and restoring it reveals the old sheet", () => {
  const support = terrainAttachments3D(fixture(), "sheet");
  const local = { ...affine3D.identity(), m01: -1 };
  const foot = { ...affine3D.identity(), m03: 2 };
  const raised = editHeightfield(field, "heights", (set) => set(4 * 9 + 4, 3));
  for (const sheet of [field, raised, field]) {
    const delta = support.offsets(surface(sheet, local), affine3D.identity);
    expect(delta("post", foot)).toBe(heightfieldWorldY(sheet, local, 2, 0)!);
  }
});

test("a raised deck and sibling branch share a carrier even with an independent survey", () => {
  const plan = terrainAttachments3D(fixture(), undefined, {}, ["sheet"]);
  const frame = { ...affine3D.identity(), m13: 3, m11: 2, m10: 0.25 };
  const deck = {
    id: "wood",
    material: "wood",
    kind: "bridge" as const,
    floor: 0,
    height: 0.5,
    local: affine3D.invert(affine3D.identity(), frame),
    contains: () => true,
  };
  const tree = { ...frame, m03: 2, m13: 3.6 };
  const offset = plan.offsets({ ...surface(field), planes: [deck] }, () => frame);
  expect(offset("tree", tree)).toBe(1);
  expect(offset("post", tree)).toBe(4.5);
  expect(offset("carrier", frame)).toBe(0);
  const hill = editHeightfield(field, "heights", (set) => set(6 * 9 + 4, 5));
  const raised = plan.offsets({ ...surface(hill), planes: [deck] }, () => frame);
  expect(raised("tree", tree)).toBe(1.5);
});

test("the outermost edited vertex invalidates a foot rounded just past a transformed edge", () => {
  const plan = terrainAttachments3D(fixture(), "sheet");
  const foot = { ...affine3D.identity(), m03: 3.8 + 16 * Number.EPSILON };
  const local = { ...affine3D.identity(), m03: 0.2 };
  const raised = editHeightfield(field, "heights", (set) => set(8 * 9 + 4, 1));
  expect(plan.offsets(surface(field, local), affine3D.identity)("post", foot)).toBe(0);
  expect(heightfieldWorldY(raised, local, foot.m03, 0)).toBe(1);
  expect(plan.offsets(surface(raised, local), affine3D.identity)("post", foot)).toBe(1);
});
