import { expect, test } from "bun:test";
import { Document, NodeIO } from "@gltf-transform/core";
import { EXTMeshGPUInstancing } from "@gltf-transform/extensions";
import sharp from "sharp";
import { authoring as physics2D } from "@takten/physics2d/authoring";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import { authoring as transforms } from "@takten/transform/authoring";
import { EditSession } from "@takten/commands";
import { collisionKind } from "@takten/build/collision";
import { planPlacements } from "./placement";
import { polygonArea } from "@takten/math";
import { bake } from "./bake";
import { hulls } from "./hulls";

const source = "arch.glb";
const recipe = { source, name: "arch", kind: "trimesh" } as const;
const file = "arch.collision.json";
async function model(kind: "ordinary" | "singular" | "morph" | "ambiguous" = "ordinary") {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const xyz = (values: number[]) =>
    doc.createAccessor().setBuffer(buffer).setType("VEC3").setArray(new Float32Array(values));
  const tri = doc.createPrimitive().setAttribute("POSITION", xyz([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const mesh = doc.createMesh().addPrimitive(tri);
  const node = doc.createNode("wall").setMesh(mesh);
  if (kind === "morph")
    tri.addTarget(
      doc.createPrimitiveTarget().setAttribute("POSITION", xyz([0, 0, 0, 1, 0, 0, 0, 1, 0])),
    );
  else {
    const instances = doc.createExtension(EXTMeshGPUInstancing).setRequired(true);
    node.setExtension(
      "EXT_mesh_gpu_instancing",
      instances.createInstancedMesh().setAttribute("TRANSLATION", xyz([1, 0, 0, 3, 0, 0])),
    );
  }
  const parent = doc
    .createNode("parent")
    .setTranslation([10, 2, 0])
    .setScale([kind === "singular" ? 0 : -2, 1, 1])
    .addChild(node);
  const scene = doc.createScene("harbor").addChild(parent);
  if (kind === "ambiguous") scene.addChild(doc.createNode("wall").setMesh(mesh));
  return new NodeIO().registerExtensions([EXTMeshGPUInstancing]).writeBinary(doc);
}
test("mirrored unindexed GLB occurrences are wound in the rigid proxy frame", async () => {
  const result = await bake(file, { ...recipe, nodes: ["parent/wall"] }, await model());
  expect(result.mesh?.vertices).toEqual([8, 2, 0, 6, 2, 0, 8, 3, 0, 4, 2, 0, 2, 2, 0, 4, 3, 0]);
  expect(result.mesh?.indices).toEqual([0, 2, 1, 3, 5, 4]);
  for (const [kind, error] of [
    ["ambiguous", /wall.*matched 2/],
    ["morph", /morphed/],
    ["singular", /Singular/],
  ] as const)
    await expect(bake(file, { ...recipe, nodes: ["wall"] }, await model(kind))).rejects.toThrow(
      error,
    );
  await expect(bake(file, { ...recipe, kind: "hull" }, await model())).rejects.toThrow(
    /nonzero volume/,
  );
  await expect(
    bake(file, { ...recipe, transform: [1, 0, 0, 1e12, 0, 1, 0, 0, 0, 0, 1, 0] }, await model()),
  ).rejects.toThrow(/triangle 0 has zero area/);
});

test("indexed proxies exclude decoration sharing the same POSITION accessor", async () => {
  async function glb(x: number) {
    const doc = new Document();
    const buffer = doc.createBuffer();
    const positions = doc
      .createAccessor()
      .setBuffer(buffer)
      .setType("VEC3")
      .setArray(new Float32Array([x, 0, 0, 0, 0, 0, x, 1, 0, 1, 0, 0, 0, 1, 0, x, 0, 1, 0, 0, 1]));
    const scene = doc.createScene();
    function add(name: string, indices: number[]) {
      const primitive = doc
        .createPrimitive()
        .setAttribute("POSITION", positions)
        .setIndices(
          doc
            .createAccessor()
            .setBuffer(buffer)
            .setType("SCALAR")
            .setArray(new Uint16Array(indices)),
        );
      scene.addChild(doc.createNode(name).setMesh(doc.createMesh().addPrimitive(primitive)));
    }
    add("proxy", [1, 4, 3, 1, 3, 6, 1, 6, 4, 3, 4, 6]);
    add("decor", [0, 2, 5]);
    return new NodeIO().writeBinary(doc);
  }
  const first = await glb(10);
  const second = await glb(20);
  for (const kind of ["trimesh", "hull"] as const) {
    const input = { ...recipe, kind, nodes: ["proxy"] } as const;
    const result = await bake(file, input, first);
    expect(result.costs[0]).toMatchObject({ vertices: 4, max: [1, 1, 1] });
    expect(
      result.mesh!.indices.map((i) => result.mesh!.vertices.slice(i * 3, i * 3 + 3)).slice(0, 3),
    ).toEqual([
      [0, 0, 0],
      [0, 1, 0],
      [1, 0, 0],
    ]);
    expect((await bake(file, { ...input, limits: { inputVertices: 4 } }, second)).fingerprint).toBe(
      result.fingerprint,
    );
  }
});

const mask = {
  kind: "mask",
  source: "ring.png",
  name: "ring",
  threshold: 120,
  pivot: [2, 2],
  unitsPerPixel: 2,
} as const;
async function pixels(rows: string[]) {
  const width = rows[0]!.length,
    height = rows.length;
  const data = Buffer.from(
    rows
      .join("")
      .split("")
      .flatMap((c) => [255, 255, 255, c === "#" ? 121 : 120]),
  );
  return sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
}
test("trim, repacking, diagonal contact and nested islands preserve exact planar coverage", async () => {
  const ring = ["###.", "#.#.", "###.", "...#"];
  const frame = {
    x: 0,
    y: 0,
    width: 4,
    height: 4,
    sourceWidth: 7,
    sourceHeight: 7,
    trimX: 1,
    trimY: 2,
  };
  const before = await bake(file, { ...mask, frame }, await pixels(ring));
  const after = await bake(
    file,
    { ...mask, frame: { ...frame, x: 2, y: 1 } },
    await pixels(["......", ...ring.map((row) => ".." + row)]),
  );
  expect(after.parts).toEqual(before.parts);
  expect(after.fingerprint).toEqual(before.fingerprint);
  const moved = await bake(file, { ...mask, frame, pivot: [0.5, 1] }, await pixels(ring));
  expect(moved.parts.map((p) => p.key)).toEqual(before.parts.map((p) => p.key));
  expect(moved.fingerprint).not.toBe(before.fingerprint);
  expect(after.mask).toMatchObject({ area: 9, holes: 1 });
  expect(after.parts.reduce((area, part) => area + polygonArea(part.vertices), 0)).toBe(36);
  expect(after.costs.some((p) => p.min[0] === -2 && p.min[1] === 0)).toBe(true);
  const nested = await bake(
    file,
    mask,
    await pixels(["#####", "#...#", "#.#.#", "#...#", "#####"]),
  );
  expect(nested.mask).toMatchObject({ area: 17, holes: 1 });
  await expect(bake(file, mask, await pixels(["."]))).rejects.toThrow(
    /0 pixels above threshold 120/,
  );
  await expect(bake(file, { ...mask, limits: { corners: 4 } }, await pixels(ring))).rejects.toThrow(
    /corners: 12 exceeds limit 4/,
  );
});

test("mask pieces keep source identities through fractional pivot and unit edits", async () => {
  const bytes = await pixels(["#####", "#.#.#", "#####", "...##", "..###"]);
  const recipe = { ...mask, pivot: [0, 0], unitsPerPixel: 1 } as const;
  const original = await bake(file, recipe, bytes);
  const registry = new ComponentRegistry({ names: { physics: ["world"] } }).use(
    transforms,
    physics2D,
  );
  const scene = "wall.scene";
  const documents = new Map([
    [scene, parseDocument('{"entities":{"wall":{"Transform2D":{}}}}', scene, registry)],
  ]);
  const session = new EditSession({
    registry,
    documents,
    kinds: [collisionKind],
    data: new Map([[file, recipe]]),
  });
  const actor = "user:artist";
  const initial = planPlacements(
    [{ file, recipe, result: original, destination: { file: scene, body: "wall" } }],
    documents,
    registry,
    session.data,
  );
  session.runBatch(initial.commands, actor);
  const placement = initial.placements.get(file)!;
  const child = placement.children[0]!.id;
  session.run(
    "component.set",
    { file: scene, entity: child, component: "Collider2D", fields: { friction: 0.3 } },
    actor,
  );
  for (const [x, y, unitsPerPixel] of [
    [1.3, 2.2, 1],
    [0.5, 0.5, 0.1],
  ] as const) {
    const next = { ...mask, pivot: [x, y], unitsPerPixel, placement } as const;
    const moved = await bake(file, next, bytes);
    const plan = planPlacements(
      [{ file, recipe: next, result: moved }],
      session.documents,
      registry,
      session.data,
    );
    session.runBatch(plan.commands, actor);
    expect(session.resolve(scene).entities.get(child)?.components.Collider2D).toMatchObject({
      friction: 0.3,
      vertices: { p0x: moved.parts[0]!.vertices[0], p0y: moved.parts[0]!.vertices[1] },
    });
    session.undo(actor);
    expect(moved.parts.map((p) => p.key)).toEqual(original.parts.map((p) => p.key));
    expect(moved.parts.map((p) => p.vertices)).toEqual(
      original.parts.map((p) =>
        p.vertices.map((v, i) => Math.fround((v - (i % 2 ? y : x)) * unitsPerPixel)),
      ),
    );
    expect(moved.fingerprint).not.toBe(original.fingerprint);
  }
  await expect(bake(file, { ...mask, pivot: [1e12, 0] }, bytes)).rejects.toThrow(/precision/);
});

test("voxel contact ignores paint and delivery, bounded decomposition never truncates", async () => {
  const head = await Bun.file(new URL("../../tests/fixtures/head.voxel", import.meta.url)).json();
  const encode = () => new TextEncoder().encode(JSON.stringify(head));
  const voxel = { ...recipe, source: "head.voxel" };
  const initial = await bake(file, voxel, encode());
  expect(initial.totals.triangles).toBe(12);
  head.palette.crown = "#112233";
  expect((await bake(file, voxel, encode())).fingerprint).toBe(initial.fingerprint);
  const input = {
    vertices: new Float32Array([
      0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1,
    ]),
    indices: new Uint32Array([
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 0, 4, 7, 0, 7, 3, 1,
      2, 6, 1, 6, 5,
    ]),
    decompose: 4,
  };
  const signal = new AbortController();
  const cancelled = hulls(input, signal.signal);
  signal.abort();
  await expect(cancelled).rejects.toThrow();
  const pieces = await hulls(input);
  expect(pieces.length).toBe(7);
  expect(
    pieces.every((piece) => piece.vertices.every((value) => value >= -0.1 && value <= 1.1)),
  ).toBe(true);
  const doc = new Document();
  const buffer = doc.createBuffer();
  const primitive = doc
    .createPrimitive()
    .setAttribute(
      "POSITION",
      doc.createAccessor().setBuffer(buffer).setType("VEC3").setArray(input.vertices),
    )
    .setIndices(doc.createAccessor().setBuffer(buffer).setType("SCALAR").setArray(input.indices));
  doc.createScene().addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(primitive)));
  const cube = await new NodeIO().writeBinary(doc);
  const decompose = {
    ...recipe,
    kind: "decompose",
    requestedParts: 4,
    limits: { parts: 4 },
  } as const;
  const candidate = await bake(file, decompose, cube);
  expect(candidate.totals.parts).toBe(7);
  expect(candidate.issues).toEqual([file + ": arch parts: 7 exceeds limit 4"]);
  expect((await bake(file, decompose, cube)).parts).toEqual(candidate.parts);
});
