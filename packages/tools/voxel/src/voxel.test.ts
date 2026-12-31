import { expect, test } from "bun:test";
import { EditSession, parseData, projectCommands } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import { voxelKind } from "./authoring";
import {
  createVoxel,
  readVoxel,
  editVoxel,
  evaluateVoxel,
  voxelTopology,
  voxelDiff,
  voxelGap,
  voxelSlice,
  voxelCell,
  pickVoxel,
  voxelPlane,
  voxelLine,
  voxelStroke,
  maskCells,
  voxelBounds,
  voxelPoint,
  voxelIndex,
  voxelUsage,
  voxelColors,
  reduceVoxelColors,
  inspectVoxelOperations,
  voxelPalette,
  replayVoxel,
  voxelStamp,
  voxelExtrusion,
  selectVoxel,
  voxelSelectionDigest,
  combineVoxelSelections,
  voxelRuns,
  type VoxelDocument,
  type VoxelOperation,
  type VoxelPoint,
  type VoxelChange,
} from "./index";

const file = "assets/models/head.voxel";
const zero: VoxelPoint = [0, 0, 0];
function box(max: VoxelPoint, min: VoxelPoint = zero): VoxelOperation {
  return { id: "solid", action: "add", color: "shell", shape: { kind: "box", min, max } };
}
function prop(ops: VoxelOperation[], size: VoxelPoint = [12, 10, 6]): VoxelDocument {
  return readVoxel(
    {
      version: 1,
      size,
      cellSize: 0.05,
      pivot: [size[0] / 2, 0, size[2] / 2],
      palette: { shell: "#E0AE67", ink: "#182234" },
      order: ["head"],
      parts: { head: { ops } },
    },
    file,
  );
}
function change(doc: VoxelDocument, ...changes: VoxelChange[]) {
  return editVoxel(doc, { changes });
}
function head() {
  const base = prop([box([12, 10, 6])]);
  const eye = (offset: VoxelPoint) => ({
    parent: "head",
    offset,
    ops: [
      {
        id: "pupil",
        action: "paint",
        target: "head",
        color: "ink",
        shape: { kind: "box", min: zero, max: [2, 2, 1] },
      },
    ],
  });
  return readVoxel({
    ...base,
    parts: { ...base.parts, "eye.left": eye([8, 4, 5]), "eye.right": eye([2, 5, 5]) },
    order: ["head", "eye.left", "eye.right"],
    delivery: { mode: "exact", maxTriangles: 800 },
  });
}
const move = { kind: "move", part: "eye.left", by: [0, 1, 0] } as const;
const correction = {
  file,
  changes: [move],
  guards: {
    within: { min: [8, 4, 5], max: [10, 7, 6] },
    protectParts: ["eye.right"],
    preserveSilhouette: ["front", "side", "top"],
  },
};
function session() {
  const registry = new ComponentRegistry();
  const kinds = [voxelKind];
  return new EditSession({
    registry,
    documents: new Map(),
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds }),
  });
}
test("worked correction resolves paint provenance, one history entry and deterministic reopen", () => {
  const s = session(),
    source = "user:artist";
  const create = head();
  s.run("voxel.edit", { file, create }, source);
  expect(() => s.run("voxel.edit", { file, create }, source)).toThrow(/already exists/);
  const current = () => evaluateVoxel(readVoxel(s.data.get(file)));
  const initial = current();
  expect(voxelTopology(initial)).toMatchObject({
    solids: 720,
    faces: 504,
    componentCount: 1,
    cavityCount: 0,
  });
  expect(pickVoxel(initial, [8.5, 4.5, 10], [0, 0, -1])).toMatchObject({
    cell: [8, 4, 5],
    normal: [0, 0, 1],
    owner: { part: "head", id: "solid" },
    writer: { part: "eye.left", id: "pupil" },
    swatch: "ink",
  });
  s.dryRun("voxel.edit", correction, source);
  expect(s.history.length).toBe(1);
  expect(() =>
    s.run(
      "voxel.edit",
      { ...correction, expectedDependencies: { "assets/motif.voxel": null } },
      source,
    ),
  ).toThrow(/outside a project session/);
  s.run("voxel.edit", correction, source);
  expect(s.history.length).toBe(2);
  expect(voxelDiff(initial, current())).toMatchObject({
    added: 0,
    removed: 0,
    recolored: 4,
    ownershipChanged: 0,
    writerChanged: 4,
    changedBounds: correction.guards.within,
    silhouetteChangedPixels: { front: 0, side: 0, top: 0 },
  });
  const text = voxelKind.serialize(s.data.get(file)!);
  expect(voxelKind.serialize(parseData(voxelKind, text, file))).toBe(text);
  expect(voxelCell(current(), [8, 4, 5])?.swatch).toBe("shell");
  s.undo(source);
  expect(current()).toEqual(initial);
  s.redo(source);
  expect(voxelKind.serialize(s.data.get(file)!)).toBe(text);
});

test("generic writes and indirect edits observe locked recipes, support and appearance", () => {
  const s = session(),
    source = "user:a";
  const base = prop([box([3, 3, 3])]);
  const doc = change(base, {
    kind: "insertPart",
    part: "child",
    value: { parent: "head", offset: [4, 0, 0], locked: true, ops: [box([1, 1, 1])] },
  });
  s.run("document.write", { file, document: doc }, source);
  expect(() =>
    s.run("data.set", { file, path: ["palette", "shell"], value: "#FFFFFF" }, source),
  ).toThrow(/protected/);
  expect(() =>
    s.run("document.write", { file, document: { ...doc, pivot: zero } }, source),
  ).toThrow(/protection/);
  expect(() => change(doc, { kind: "move", part: "head", by: [1, 0, 0] })).toThrow(/child/);
  expect(() =>
    change(doc, {
      kind: "brush",
      part: "head",
      action: "add",
      shape: { kind: "point", at: [3, 0, 0] },
      color: "ink",
    }),
  ).toThrow(/protected/);
  expect(() =>
    change(
      doc,
      { kind: "lock", part: "child", locked: false },
      { kind: "rename", part: "child", label: "new" },
    ),
  ).toThrow(/separate/);
  s.run("voxel.edit", { file, changes: [{ kind: "lock", part: "child", locked: false }] }, source);
  s.run("data.set", { file, path: ["palette", "shell"], value: "#FFFFFF" }, source);
  expect(readVoxel(s.data.get(file)).palette.shell).toBe("#FFFFFF");
});

test("corner occlusion invalidates diagonal preview regions and refreshes after strength edits", () => {
  const base = prop([box([16, 16, 16], [15, 15, 15])], [32, 32, 32]);
  const lit = change(base, {
    kind: "delivery",
    delivery: { mode: "exact", ambientOcclusion: { enabled: true } },
  });
  const updated = replayVoxel(evaluateVoxel(base), lit);
  expect(updated.dirty).toHaveLength(8);
  const neighbor = change(lit, {
    kind: "insert",
    part: "head",
    op: { ...box([17, 17, 17], [16, 16, 16]), id: "neighbor" },
  });
  expect(replayVoxel(updated, neighbor).dirty).toContainEqual({ min: zero, max: [16, 16, 16] });
});

test("wide grids support full-span strokes and retain the total cell budget", () => {
  const size = [192, 100, 84] as const;
  const end = [191, 0, 0] as const;
  const runs = voxelStroke(size, [zero, end]);
  expect(runs).toEqual([[0, 0, 0, 192]]);
  const body = prop(
    [{ id: "arms", action: "add", color: "shell", shape: { kind: "runs", runs } }],
    size,
  );
  const reopened = evaluateVoxel(readVoxel(JSON.parse(JSON.stringify(body))));
  expect(voxelCell(reopened, zero)?.owner.id).toBe("arms");
  expect(voxelCell(reopened, end)?.owner.id).toBe("arms");
  const cleared = replayVoxel(reopened, change(body, { kind: "remove", part: "head", op: "arms" }));
  expect(voxelCell(cleared, end)).toBeUndefined();
  expect(cleared.dirty.some((box) => box.max[0] === 192)).toBeTrue();
  expect(() => change(body, { kind: "grid", size: [256, 128, 65] })).toThrow(/size/);
});

test("schema and expansion failures locate file and field and preserve the source", () => {
  const base = head();
  for (const [raw, pattern] of [
    [{ ...base, version: 2 }, /version/],
    [{ ...base, size: [257, 10, 10] }, /size/],
    [{ ...base, pivot: [1.1, 0, 0] }, /pivot/],
    [{ ...base, cellSize: 1e-52 }, /cellSize/],
    [{ ...base, parts: { ...base.parts, head: { parent: "eye.left" } } }, /parent/],
    [{ ...base, delivery: { mode: "fit" } }, /budget/],
    [{ ...base, order: ["head", "head", "eye.left"] }, /order/],
    [
      { ...base, parts: { ...base.parts, head: { ops: [box([1, 1, 1]), box([1, 1, 1])] } } },
      /duplicate/,
    ],
    [{ ...base, palette: { shell: "#ffffff" } }, /eye.left.*color.*ink/],
    [
      {
        ...base,
        parts: { ...base.parts, head: { ops: [{ ...box([1, 1, 1]), mirror: { x: 0 } }] } },
      },
      /shape/,
    ],
    [
      {
        ...base,
        parts: {
          ...base.parts,
          head: { ops: [{ ...box([8, 8, 1]), repeat: { count: [128, 128, 128], stride: zero } }] },
        },
      },
      /33554432/,
    ],
  ] as const)
    expect(() => readVoxel(raw, file)).toThrow(pattern);
  expect(() => parseData(voxelKind, " ".repeat(2097153), file)).toThrow(/head.voxel.*2 MiB/);
  expect(() =>
    editVoxel(base, { changes: [move, { kind: "move", part: "missing", by: zero }] }),
  ).toThrow(/missing/);
  expect(base).toEqual(head());
});

test("integer rasterization, canonical line ties and separated strokes agree with independent masks", () => {
  const size: VoxelPoint = [7, 6, 5];
  for (const kind of ["ellipsoid", "cylinder"] as const) {
    const mask = maskCells(size, {
      shape:
        kind === "ellipsoid"
          ? { kind, min: zero, max: size }
          : { kind, min: zero, max: size, axis: "y" },
    });
    const expected = mask.map((_, i) => {
      const p = voxelPoint(size, i);
      const squared = p.reduce(
        (sum, x, a) =>
          sum + (kind === "cylinder" && a === 1 ? 0 : ((2 * x + 1 - size[a]!) / size[a]!) ** 2),
        0,
      );
      return Number(squared <= 1);
    });
    expect(mask).toEqual(expected);
  }
  expect(voxelLine([1, 1, 1], zero)).toEqual([zero, [1, 0, 0], [1, 1, 0], [1, 1, 1]]);
  expect(voxelStroke(size, [zero, [1, 0, 0], null, [6, 0, 0]])).toEqual([
    [0, 0, 0, 2],
    [0, 0, 6, 7],
  ]);
  const repeated = prop([
    {
      ...box([1, 1, 1]),
      repeat: { count: [3, 1, 1], stride: [1, 0, 0] },
      mirror: { x: 2.5, y: 1 },
    },
  ]);
  expect(inspectVoxelOperations(repeated)[0]).toMatchObject({ affected: 10, overlaps: 0 });
  const moved = change(repeated, {
    kind: "detach",
    part: "head",
    op: "solid",
    index: [1, 0, 0],
    id: "piece",
  });
  expect(evaluateVoxel(moved).cells).toEqual(evaluateVoxel(repeated).cells);
  expect(moved.parts.head!.ops.map((op) => op.id)).toContain("piece");
});

test("ray ties skip edge-only cells, parallel slabs miss and an interior ray exits the whole solid", () => {
  const grid = evaluateVoxel(prop([box([2, 2, 2])]));
  expect(pickVoxel(grid, [0.5, 0.5, 0.5], [1, 0, 0])).toMatchObject({
    cell: [1, 0, 0],
    normal: [1, 0, 0],
    t: 1.5,
  });
  expect(pickVoxel(grid, [12, 0, 1], [0, 1, 0])).toBeUndefined();
  expect(pickVoxel(grid, [2, 2, 2], [-1, -1, -1])).toMatchObject({
    cell: [1, 1, 1],
    normal: [1, 0, 0],
  });
  expect(pickVoxel(grid, [1, 1, 1], [-1, -1, -1])).toMatchObject({
    cell: [0, 0, 0],
    normal: [-1, 0, 0],
    t: 1,
  });
  expect(pickVoxel(grid, [0, 0, 0], [1, 1, 1])).toMatchObject({
    cell: [0, 0, 0],
    normal: [-1, 0, 0],
    t: 0,
  });
  expect(pickVoxel(grid, [1.5, 3, 0.5], [0, -1, 0], { min: zero, max: [2, 1, 2] })).toMatchObject({
    cell: [1, 0, 0],
    normal: [0, 1, 0],
  });
  const edge = evaluateVoxel(prop([box([2, 1, 1], [1, 0, 0])]));
  expect(pickVoxel(edge, [-1, -1, 0.5], [1, 1, 0])).toBeUndefined();
  expect(voxelPlane([0.5, 4, 0.5], [0, -1, 0], "y", 0, { min: zero, max: grid.doc.size })).toEqual([
    0, 0, 0,
  ]);
});

test("region replay follows parent transforms, reordered cuts, swatches and undo across x=16", () => {
  const doc = prop([box([32, 1, 1])], [48, 1, 1]);
  const a = change(doc, {
    kind: "insertPart",
    part: "notch",
    value: {
      parent: "head",
      offset: [15, 0, 0],
      ops: [{ id: "hole", action: "cut", target: "head", shape: { kind: "point", at: zero } }],
    },
  });
  const b = change(a, { kind: "move", part: "head", by: [1, 0, 0] });
  const c = change(b, { kind: "swatch", id: "shell", color: "#050505" });
  const d = change(c, {
    kind: "insert",
    part: "head",
    before: "solid",
    op: { id: "left", action: "add", color: "ink", shape: { kind: "point", at: [-1, 0, 0] } },
  });
  let previous = evaluateVoxel(a);
  for (const next of [b, c, d, change(d, { kind: "reorder", part: "head", op: "left" }), a]) {
    const { dirty, ...grid } = replayVoxel(previous, next);
    expect(dirty.length).toBeGreaterThan(0);
    expect(grid).toEqual(evaluateVoxel(next));
    previous = grid;
  }
});
test("contact guards distinguish a corner gap and a supported attachment", () => {
  const a = change(prop([box([1, 1, 1])]), {
    kind: "insertPart",
    part: "other",
    value: { offset: [1, 1, 0], ops: [box([1, 1, 1])] },
  });
  const guards = { contacts: [{ a: "head", b: "other", minFaces: 1 }] };
  expect(voxelGap(evaluateVoxel(a), "head", "other")).toMatchObject({
    gap: 1,
    faces: 0,
    displacement: [1, 1, 0],
  });
  expect(() =>
    editVoxel(a, { changes: [{ kind: "rename", part: "other", label: "Handle" }], guards }),
  ).toThrow(/shared faces/);
  const changes = [{ kind: "move", part: "other", by: [0, -1, 0] }];
  const b = editVoxel(a, { changes, guards });
  expect(() => editVoxel(b, { changes: [{ kind: "scale", cellSize: 1 }], guards })).toThrow(
    /same grid, scale and pivot/,
  );
  expect(voxelTopology(evaluateVoxel(b)).contacts).toEqual([{ a: "head", b: "other", faces: 1 }]);
  expect(() =>
    editVoxel(a, { changes, guards: { clearances: [{ min: [1, 0, 0], max: [2, 1, 1] }] } }),
  ).toThrow(/empty/);
  expect(() => editVoxel(a, { changes, guards: { preserveSilhouette: ["front"] } })).toThrow(
    /silhouette/,
  );
  expect(() =>
    editVoxel(a, { changes, guards: { within: { min: zero, max: [2, 1, 1] } } }),
  ).toThrow(/outside/);
  expect(voxelSlice(evaluateVoxel(b), "z", 0).runs).toHaveLength(2);
});

test("shell, bounded void fill, growth, shrink and partial island cleanup use six neighbors", () => {
  const cube = prop([box([5, 5, 5])]);
  const select = { owners: ["head"] };
  const hollow = change(cube, { kind: "shell", select, thickness: 1 });
  expect(voxelTopology(evaluateVoxel(hollow))).toMatchObject({
    solids: 98,
    sealedAir: 27,
    cavityCount: 1,
    faces: 204,
  });
  const filled = change(hollow, { kind: "fill", part: "head", color: "shell", at: [2, 2, 2] });
  expect(evaluateVoxel(filled).cells).toEqual(evaluateVoxel(cube).cells);
  expect(() =>
    change(hollow, { kind: "fill", part: "head", color: "shell", at: [8, 2, 2] }),
  ).toThrow(/exterior/);
  const shrunk = change(cube, { kind: "shrink", select, thickness: 2 });
  const grown = change(shrunk, { kind: "grow", select, thickness: 1, part: "head", color: "ink" });
  expect(voxelTopology(evaluateVoxel(grown)).solids).toBe(7);
  const islands = change(cube, {
    kind: "brush",
    part: "head",
    action: "add",
    color: "ink",
    shape: { kind: "line", from: [8, 0, 0], to: [9, 0, 0] },
  });
  const partial = change(islands, { kind: "clean", select: { runs: [[0, 0, 8, 9]] }, below: 3 });
  expect(partial).toEqual(islands);
  expect(evaluateVoxel(change(partial, { kind: "clean", select, below: 3 })).cells).toEqual(
    evaluateVoxel(cube).cells,
  );
});

test("face selection, signed extrusion and anchored stamps retain holes and colors", () => {
  const ring = prop([
    box([3, 3, 1]),
    { id: "hole", action: "cut", shape: { kind: "point", at: [1, 1, 0] } },
  ]);
  const face = { at: zero, normal: [0, 0, 1] as VoxelPoint };
  const grid = evaluateVoxel(ring);
  const selected = selectVoxel(grid, { face });
  expect(voxelExtrusion(grid, face).depth).toBe(5);
  const raised = change(ring, { kind: "extrude", ...face, depth: 2 });
  expect(voxelTopology(evaluateVoxel(raised)).solids).toBe(24);
  expect(() => change(ring, { kind: "extrude", ...face, depth: 6 })).toThrow(/blocked/);
  const inset = change(raised, { kind: "extrude", ...face, at: [0, 0, 2], depth: -2 });
  expect(evaluateVoxel(inset).cells).toEqual(grid.cells);
  const stamp = voxelStamp(grid, selected, zero);
  const placed = change(ring, {
    kind: "stamp",
    part: "head",
    stamp,
    at: [6, 0, 0],
    basis: [-1, 2, 3],
  });
  expect(voxelTopology(evaluateVoxel(placed))).toMatchObject({ solids: 16, componentCount: 2 });
  expect(voxelCell(evaluateVoxel(placed), [5, 1, 0])).toBeUndefined();
  const subset = combineVoxelSelections(
    selected,
    selectVoxel(grid, { runs: [[0, 0, 0, 3]] }),
    "subtract",
  );
  expect(voxelRuns(grid.doc.size, subset)).toHaveLength(3);
  expect(voxelBounds(grid.doc.size, subset)).toEqual({ min: [0, 1, 0], max: [3, 3, 1] });
  expect(voxelIndex(grid.doc.size, [1, 1, 0])).toBe(13);
});

test("voxel material edits survive palette exchange, replay and locked swatch checks", () => {
  const original = prop([box([2, 1, 1])]);
  const metal = {
    color: "#e0ae67",
    roughness: 0.35,
    metalness: 1,
    emissive: "#ab0042",
    emissiveIntensity: 2,
  };
  const doc = change(
    original,
    { kind: "swatch", id: "shell", color: metal },
    {
      kind: "delivery",
      delivery: { mode: "exact", ambientOcclusion: { enabled: true, strength: 0.5 } },
    },
    { kind: "lockSwatch", id: "shell", locked: true },
  );
  const next = readVoxel(JSON.parse(JSON.stringify(doc)));
  expect(voxelPalette(next).palette.shell).toEqual({
    ...metal,
    color: "#E0AE67",
    emissive: "#AB0042",
  });
  expect(next.delivery.ambientOcclusion).toEqual({ enabled: true, strength: 0.5 });
  const grid = evaluateVoxel(doc);
  expect(voxelCell(grid, zero)?.color).toBe("#E0AE67");
  expect(voxelDiff(evaluateVoxel(original), grid, {}).recolored).toBe(2);
  expect(voxelDiff(grid, evaluateVoxel(next), {}).recolored).toBe(0);
  expect(change(next, { kind: "swatch", id: "ink", color: "#223344" }).palette.shell).toEqual(
    next.palette.shell,
  );
  expect(() =>
    change(next, { kind: "swatch", id: "shell", color: { ...metal, metalness: 0 } }),
  ).toThrow(/locked swatch/);
  for (const [key, bad] of Object.entries({
    roughness: -1,
    metalness: 1.1,
    emissive: "#abc",
    emissiveIntensity: -1,
  }))
    expect(() => readVoxel({ ...doc, palette: { shell: { ...metal, [key]: bad } } }, file)).toThrow(
      "/palette/shell/" + key,
    );
  expect(() =>
    readVoxel({
      ...doc,
      delivery: { mode: "exact", ambientOcclusion: { enabled: true, strength: 1.1 } },
    }),
  ).toThrow("/delivery/ambientOcclusion/strength");
});

test("palette ramps, checker phase, scoped colors, hidden usages and explicit replacement", () => {
  const base = prop([box([4, 1, 1])]);
  const ramp = change(base, {
    kind: "ramp",
    group: "ramp",
    from: "#000000",
    to: "#ffffff",
    ids: ["a", "b", "c"],
  });
  expect(ramp.palette.b).toBe("#808080");
  const checked = change(
    ramp,
    ...[0, 1].map((x) => ({
      kind: "checker" as const,
      colors: ["a", "b"] as const,
      origin: zero,
      select: { runs: [[0, 0, x, x + 1] as const] },
    })),
  );
  expect(voxelCell(evaluateVoxel(checked), [1, 0, 0])?.swatch).toBe("b");
  const painted = change(checked, {
    kind: "bands",
    select: {},
    axis: "x",
    colors: ["ink", "shell"],
  });
  expect(voxelUsage(evaluateVoxel(painted)).find((row) => row.id === "b")?.hidden).toBe(1);
  const merged = change(painted, { kind: "merge", mapping: { a: "ink", b: "ink" } });
  expect(voxelColors(merged)).toEqual(["ink", "c", "shell"]);
  expect(() => change(merged, { kind: "palette", value: voxelPalette(merged) })).toThrow(
    /duplicate/,
  );
  const locked = change(merged, { kind: "lockSwatch", id: "ink", locked: true });
  expect(() => change(locked, { kind: "swatch", id: "ink", color: "#ffffff" })).toThrow(/locked/);
  expect(() => change(merged, { kind: "removeSwatch", id: "shell" })).toThrow(/color/);
  const histogram = new Map(Array.from({ length: 256 }, (_, n) => [n * 65793, 1] as const));
  const reduced = reduceVoxelColors(histogram, 7);
  expect(reduced.colors).toHaveLength(7);
  expect(reduced.mapping.size).toBe(256);
  expect(reduced.colors.reduce((sum, [, count]) => sum + count, 0)).toBe(256);
  expect(reduceVoxelColors(new Map([...histogram].reverse()), 7)).toEqual(reduced);
});

test("part placement, distribution, trim and movement preserve the recipe coordinate system", () => {
  let doc = change(
    prop([box([1, 1, 1])]),
    { kind: "duplicate", part: "head", id: "mid", by: [2, 0, 0] },
    { kind: "duplicate", part: "head", id: "right", by: [9, 0, 0] },
  );
  doc = change(doc, { kind: "distribute", parts: ["head", "right", "mid"], axis: "x" });
  expect(doc.parts.mid!.offset).toEqual([5, 0, 0]);
  doc = change(doc, {
    kind: "align",
    part: "mid",
    axis: "x",
    anchor: "min",
    target: { part: "head", anchor: "max" },
    gap: 1,
  });
  expect(doc.parts.mid!.offset).toEqual([2, 0, 0]);
  const moved = change(doc, { kind: "moveSelection", select: { owners: ["mid"] }, by: [2, 0, 0] });
  expect(voxelCell(evaluateVoxel(moved), [4, 0, 0])?.owner.part).toBe("mid");
  expect(() =>
    change(doc, { kind: "moveSelection", select: { owners: ["mid"] }, by: [-2, 0, 0] }),
  ).toThrow(/occupied/);
  const trimmed = change(moved, { kind: "trim" });
  expect(trimmed.size).toEqual([10, 1, 3]);
  expect(trimmed.pivot).toEqual(doc.pivot);
  expect(() =>
    change(doc, { kind: "rotate", part: "head", axis: "z", turns: 1, pivot: [0.5, 0, 0] }),
  ).toThrow(/fractional/);
  expect(voxelTopology(evaluateVoxel(createVoxel())).solids).toBe(0);
});

test("a mirrored brush in a rotated parent retains the editable pattern and distinct cells", () => {
  const base = change(prop([]), { kind: "rotate", part: "head", turns: 1, axis: "z", pivot: zero });
  const brush = {
    kind: "brush",
    action: "add",
    part: "head",
    color: "shell",
    shape: { kind: "box", min: [1, 2, 0], max: [2, 4, 2] },
    mirror: { x: 5.5 },
    repeat: { count: [2, 1, 1], stride: [2, 0, 0] },
  } as const;
  const doc = change(base, brush);
  expect(doc.parts.head!.ops[0]).toMatchObject({
    shape: { kind: "box" },
    repeat: { count: [1, 2, 1] },
    mirror: { y: -5.5 },
  });
  const grid = evaluateVoxel(doc);
  for (const x of [1, 3, 7, 9]) expect(voxelCell(grid, [x, 2, 0])?.swatch).toBe("shell");
  expect(voxelTopology(grid).solids).toBe(16);
  const painted = change(doc, { kind: "paint", select: { owners: ["head"] }, color: "ink" });
  expect(voxelUsage(evaluateVoxel(painted)).find((row) => row.id === "ink")?.cells).toBe(16);
  const detached = change(doc, {
    kind: "detach",
    part: "head",
    op: doc.parts.head!.ops[0]!.id,
    index: zero,
    id: "fork",
  });
  expect(evaluateVoxel(detached).cells).toEqual(grid.cells);
});

test("a stale selection or a subsequent owner's cut rejects the whole stroke with evidence", () => {
  const base = prop([box([1, 1, 1])]);
  const grid = evaluateVoxel(base);
  const expectedDigest = voxelSelectionDigest(base.size, selectVoxel(grid, {}));
  const turned = change(base, {
    kind: "rotateSelection",
    select: { expectedDigest },
    axis: "z",
    turns: 1,
    pivot: [1, 1, 0],
  });
  expect(voxelCell(evaluateVoxel(turned), [1, 0, 0])?.swatch).toBe("shell");
  expect(() => change(turned, { kind: "cut", select: { expectedDigest } })).toThrow(
    /selection changed/,
  );
  const reflected = change(turned, { kind: "reflectSelection", select: {}, axis: "x", plane: 1 });
  expect(evaluateVoxel(reflected).cells).toEqual(grid.cells);
  const blocked = change(base, {
    kind: "insertPart",
    part: "panel",
    value: {
      ops: [
        { id: "opening", action: "cut", target: "head", shape: { kind: "point", at: [4, 0, 0] } },
      ],
    },
  });
  expect(() => change(blocked, { kind: "moveSelection", select: {}, by: [4, 0, 0] })).toThrow(
    /panel\/opening/,
  );
  expect(evaluateVoxel(blocked).cells).toEqual(grid.cells);
});

test("no-op gestures leave no history, and a later guard can require contact with a new owner", () => {
  const s = session();
  const source = "user:artist";
  s.run("voxel.edit", { file, create: prop([box([1, 1, 1])]) }, source);
  s.run(
    "voxel.edit",
    {
      file,
      changes: [
        { kind: "move", part: "head", by: zero },
        { kind: "paint", select: {}, color: "shell" },
        { kind: "lockSwatch", id: "ink", locked: false },
      ],
    },
    source,
  );
  expect(() =>
    s.run(
      "voxel.edit",
      { file, changes: [{ kind: "cut", select: { owners: ["missing"] } }] },
      source,
    ),
  ).toThrow(/head\.voxel#\/changes\/0\/select.*missing/);
  expect(s.history).toHaveLength(1);
  s.run(
    "voxel.edit",
    {
      file,
      changes: [{ kind: "duplicate", part: "head", id: "other", by: [1, 0, 0] }],
      guards: { contacts: [{ a: "head", b: "other", minFaces: 1 }] },
    },
    source,
  );
  expect(s.history).toHaveLength(2);
});

test("swatch locks can be released separately after a palette round-trip", () => {
  const base = prop([box([1, 1, 1])]);
  const locked = change(base, { kind: "lockSwatch", id: "ink", locked: true });
  expect(() =>
    change(
      locked,
      { kind: "lockSwatch", id: "ink", locked: false },
      { kind: "move", part: "head", by: [1, 0, 0] },
    ),
  ).toThrow(/separate/);
  expect(change(locked, { kind: "lockSwatch", id: "ink", locked: false })).toEqual(base);
});

test("detaching a reflected occurrence preserves line ties and lets one copy change alone", () => {
  const doc = prop([
    {
      id: "stroke",
      action: "add",
      color: "shell",
      shape: { kind: "line", from: zero, to: [1, 1, 0] },
      mirror: { x: 4 },
    },
  ]);
  const detached = change(doc, {
    kind: "detach",
    part: "head",
    op: "stroke",
    id: "other",
    index: [1, 0, 0],
  });
  expect(evaluateVoxel(detached).cells).toEqual(evaluateVoxel(doc).cells);
  const original = change(detached, { kind: "remove", part: "head", op: "other" });
  const grid = evaluateVoxel(original);
  expect(voxelTopology(grid).solids).toBe(3);
  expect(voxelCell(grid, [1, 0, 0])?.owner.id).toBe("stroke");
  expect(voxelCell(grid, [6, 0, 0])).toBeUndefined();
});
