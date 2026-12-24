import { expect, test } from "bun:test";
import { EditSession, parseData, projectCommands } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import {
  evaluateVoxel,
  readVoxel,
  pickVoxel,
  voxelCell,
  voxelIndex,
  voxelStamp,
  selectVoxel,
  type VoxelGrid,
  type VoxelPoint,
} from "@takten/voxel";
import { voxelKind } from "@takten/voxel/authoring";
import { recipeDocument } from "./model";
import {
  handPlacement,
  initialBrush,
  propose,
  strokeIntent,
  targetCell,
  type Brush,
} from "./tools";

const size: VoxelPoint = [9, 9, 9];
const pivot: VoxelPoint = [4.5, 0, 4.5];
const blank = () => evaluateVoxel(recipeDocument("blank", size, pivot, 0.05));
const plane = { axis: "y", layer: 0, slice: false, lock: false, grid: true } as const;

test("a hand preview commits as one reversible edit and its thumb tip can be repainted after reopening", () => {
  const file = "assets/glove.voxel";
  const registry = new ComponentRegistry();
  const kinds = [voxelKind];
  const session = new EditSession({
    registry,
    documents: new Map(),
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds }),
  });
  const create = recipeDocument("blank", [32, 8, 16], [0, 0, 0], 0.01);
  const author = "user:artist";
  session.run("voxel.edit", { file, create }, author);
  const grid = evaluateVoxel(readVoxel(session.data.get(file)));
  const placement = handPlacement(grid, {
    side: "right",
    wrist: [8, 4, 10],
    color: "gold",
    accent: "ink",
    prefix: "glove",
  });
  if ("error" in placement) throw new Error(placement.error);
  const preview = propose(grid, placement.changes);
  expect(session.history.length).toBe(1);
  session.run("voxel.edit", { file, changes: preview.changes }, author);
  expect(session.history.length).toBe(2);
  session.undo(author);
  expect(session.data.get(file)).toEqual(create);
  session.redo(author);
  const saved = voxelKind.serialize(session.data.get(file)!);
  const reopened = evaluateVoxel(readVoxel(parseData(voxelKind, saved, file)));
  expect(reopened.doc).toEqual(preview.next.doc);
  const { next } = propose(reopened, [
    { kind: "paint", select: { owners: ["glove.thumb.distal"] }, color: "sea" },
  ]);
  expect(voxelCell(next, [17, 2, 2])?.swatch).toBe("sea");
  expect(voxelCell(next, [12, 3, 4])?.swatch).toBe("gold");
  expect(voxelCell(next, [8, 4, 10])?.swatch).toBe("ink");
});

test("hand preview rejects partial placement and leaves every segment individually selectable", () => {
  const grid = evaluateVoxel(recipeDocument("blank", [19, 5, 14], [0, 0, 0], 0.01));
  const options = { side: "left", wrist: [19, 3, 9], color: "gold", accent: "ink" } as const;
  const outside = handPlacement(grid, { ...options, wrist: [18, 3, 9] });
  expect(outside).toMatchObject({ error: expect.stringContaining("-1") });
  const occupied = draw(grid, [0, 2, 8], [0, 2, 8]).next;
  expect(handPlacement(occupied, options)).toMatchObject({
    error: expect.stringContaining("body"),
  });
  const corner = draw(grid, [0, 0, 0], [0, 0, 0]).next;
  const hand = handPlacement(corner, options);
  if ("error" in hand) throw new Error(hand.error);
  const { next } = propose(corner, hand.changes);
  expect(corner.doc.order).toEqual(["body"]);
  expect(voxelCell(next, [0, 0, 0])?.owner.part).toBe("body");
  expect(handPlacement(next, options)).toMatchObject({
    error: expect.stringContaining("leftHand"),
  });
  for (const digit of ["thumb", "index", "middle", "ring", "little"]) {
    const segments =
      digit === "thumb" ? ["proximal", "distal"] : ["proximal", "intermediate", "distal"];
    for (const segment of segments) {
      const part = "leftHand." + digit + "." + segment;
      expect(selectVoxel(next, { owners: [part] }).some(Boolean)).toBe(true);
    }
  }
});

function draw(grid: VoxelGrid, from: VoxelPoint, to: VoxelPoint, patch: Partial<Brush> = {}) {
  const intent = strokeIntent(
    grid,
    grid,
    { ...initialBrush, ...patch },
    "body",
    "gold",
    new Uint8Array(grid.cells.length),
    { first: { cell: from }, from, to, samples: [from, to] },
  );
  if (!intent.changes) throw new Error("Expected a drawing gesture");
  return propose(grid, intent.changes);
}

test("a global color preview identifies covered paint even when the visible grid is unchanged", () => {
  const doc = recipeDocument("blank", size, pivot, 0.05);
  const shape = { kind: "point", at: [1, 1, 1] };
  const grid = evaluateVoxel(
    readVoxel(
      {
        ...doc,
        parts: {
          body: {
            ops: [
              { id: "base", action: "add", color: "gold", shape },
              { id: "coat", action: "paint", color: "ink", shape },
            ],
          },
        },
      },
      "covered.voxel",
    ),
  );
  const merge = propose(grid, [{ kind: "merge", mapping: { gold: "ink" } }]);
  expect(merge.diff.recolored).toBe(0);
  expect(merge.summary).toContain("1 hidden operation");
  const tint = propose(grid, [{ kind: "swatch", id: "gold", color: "#FA1A4E" }]);
  expect(tint.summary).toContain("1 hidden operation");
});

test("a mirrored fast drag on the initial plane is continuous and leaves its base untouched", () => {
  const grid = blank();
  const { next, diff, changes } = draw(grid, [0, 0, 3], [4, 0, 3], { mirror: { x: 4.5 } });
  expect(changes).toHaveLength(1);
  expect(diff.added).toBe(9);
  expect(grid.cells.some(Boolean)).toBe(false);
  for (let x = 0; x < size[0]; x++) expect(voxelCell(next, [x, 0, 3])?.swatch).toBe("gold");
});

test("the first hit attaches outside, while a cut addresses the exposed cell and preserves the box recipe", () => {
  const { next } = draw(blank(), [2, 2, 2], [6, 6, 6], { shape: "box" });
  const hit = pickVoxel(next, [4.5, 4.5, 12], [0, 0, -1])!;
  expect(hit.cell).toEqual([4, 4, 6]);
  expect(targetCell({ cell: hit.cell, hit }, initialBrush, plane)).toEqual([4, 4, 7]);
  expect(targetCell({ cell: hit.cell, hit }, { ...initialBrush, action: "cut" }, plane)).toEqual(
    hit.cell,
  );
  const cut = draw(next, hit.cell, hit.cell, { action: "cut" });
  expect(voxelCell(cut.next, hit.cell)).toBeUndefined();
  expect(voxelCell(cut.next, [4, 4, 5])?.swatch).toBe("gold");
  expect(cut.next.doc.parts.body!.ops[0]!.shape.kind).toBe("box");
});

test("a slice selects the covered paint writer and a one-cell edit preserves the outer layer", () => {
  const full = evaluateVoxel(recipeDocument("solid", size, pivot, 0.05));
  const hit = pickVoxel(full, [4.5, 4.5, 12], [0, 0, -1], { min: [0, 0, 3], max: [9, 9, 4] })!;
  const slice = { ...full, cells: full.cells.map((id, i) => (Math.floor(i / 81) === 3 ? id : 0)) };
  const selected = new Uint8Array(full.cells.length);
  selected[voxelIndex(size, hit.cell)] = 1;
  const result = strokeIntent(
    full,
    slice,
    { ...initialBrush, action: "paint" },
    "body",
    "ink",
    selected,
    {
      first: { cell: hit.cell, hit },
      from: hit.cell,
      to: [7, 4, 3],
      samples: [hit.cell, [7, 4, 3]],
    },
  );
  const proposal = propose(full, result.changes!);
  expect(proposal.diff.recolored).toBe(1);
  expect(voxelCell(proposal.next, [4, 4, 3])?.swatch).toBe("ink");
  expect(voxelCell(proposal.next, [4, 4, 4])?.swatch).toBe("sand");
});

test("character parts stay individually editable and trim is reversible from its preview", () => {
  const doc = recipeDocument("character", [32, 32, 32], [16, 0, 16], 0.05);
  expect(doc.order).toContain("forearm.left");
  const grid = evaluateVoxel(doc);
  const { next } = propose(grid, [{ kind: "trim", margin: 0 }]);
  expect(next.doc.size[0]).toBeLessThan(32);
  expect(doc.pivot).toEqual([16, 0, 16]);
});

test("through selection reaches the chosen slab without selecting deeper or neighboring cells", () => {
  const full = evaluateVoxel(recipeDocument("solid", size, pivot, 0.05));
  const shape: Brush = {
    ...initialBrush,
    action: "select",
    shape: "box",
    through: true,
    slab: { axis: "z", min: 2, max: 5 },
  };
  const from: VoxelPoint = [3, 5, 8],
    to: VoxelPoint = [4, 5, 8];
  const result = strokeIntent(
    full,
    full,
    shape,
    "body",
    "gold",
    new Uint8Array(full.cells.length),
    { first: { cell: from }, from, to, samples: [from, to] },
  );
  const cells = result.selection!;
  expect(cells.reduce((n, c) => n + c, 0)).toBe(8);
  expect(cells[voxelIndex(size, [3, 5, 2])]).toBe(1);
  expect(cells[voxelIndex(size, [4, 5, 5])]).toBe(1);
  expect(cells[voxelIndex(size, [3, 5, 6])]).toBe(0);
});

test("placing a mapped stamp creates independent geometry and rejects unresolved colors", () => {
  const donor = draw(blank(), [1, 2, 3], [3, 2, 3]).next;
  const stamp = voxelStamp(donor, selectVoxel(donor, {}), [1, 2, 3]);
  const motif = {
    file: "assets/foo.voxel",
    digest: "example",
    palette: donor.doc.palette,
    mapping: { gold: "trim" },
  };
  const at: VoxelPoint = [4, 1, 4];
  const target = blank();
  const { next } = draw(target, at, at, { action: "stamp", stamp, motif });
  expect(voxelCell(next, at)?.swatch).toBe("trim");
  expect(voxelCell(next, [6, 1, 4])?.owner.part).toBe("motif1");
  expect(next.doc.parts.body!.ops).toHaveLength(0);
  expect(next.doc.palette.trim).toBe(donor.doc.palette.gold);
  expect(() =>
    draw(target, at, at, { action: "stamp", stamp, motif: { ...motif, mapping: { gold: "" } } }),
  ).toThrow("gold");
});

test("a three-cell stripe stamp merges interleaved runs after the artist resolves a conflicting role", () => {
  const anchor = [0, 0, 0] as const;
  const donor = evaluateVoxel(
    readVoxel({
      version: 1,
      size: [3, 1, 1],
      cellSize: 1,
      pivot: anchor,
      palette: { red: "#0000FF", blue: "#00FFFF" },
      order: ["body"],
      parts: {
        body: {
          ops: ["red", "blue", "red"].map((color, x) => ({
            id: "pixel" + x,
            action: "add",
            color,
            shape: { kind: "point", at: [x, 0, 0] },
          })),
        },
      },
    }),
  );
  const target = evaluateVoxel(
    readVoxel({
      version: 1,
      size,
      cellSize: 1,
      pivot: anchor,
      palette: { red: "#FF0000" },
      order: ["body"],
      parts: { body: {} },
    }),
  );
  const stamp = voxelStamp(donor, selectVoxel(donor, {}), anchor);
  const at = [4, 1, 4] as const;
  const place = (mapping: Record<string, string>) =>
    draw(target, at, at, {
      action: "stamp",
      stamp,
      motif: { file: "assets/strip.voxel", digest: "example", palette: donor.doc.palette, mapping },
    });
  const { next } = place({ red: "red", blue: "red" });
  expect(next.doc.parts.body!.ops).toHaveLength(0);
  for (const x of [4, 5, 6])
    expect(voxelCell(next, [x, 1, 4])).toMatchObject({
      owner: { part: "motif1" },
      swatch: "red",
      color: "#FF0000",
    });
  expect(() => place({})).toThrow(/red/);
});
