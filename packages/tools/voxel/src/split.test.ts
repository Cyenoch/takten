import { expect, test } from "bun:test";
import {
  createVoxel,
  editVoxel,
  evaluateVoxel,
  readVoxel,
  voxelCell,
  voxelDiff,
  voxelGap,
  voxelCreases,
  voxelIndex,
  replayVoxel,
  type VoxelPoint,
  type VoxelDocument,
} from "./index";
import { meshVoxel } from "./mesh";

const block = editVoxel(createVoxel(), {
  changes: [
    {
      kind: "brush",
      part: "body",
      action: "add",
      color: "slate",
      shape: { kind: "box", min: [0, 0, 0], max: [10, 3, 8] },
    },
  ],
});
const split = {
  kind: "split",
  part: "body",
  axis: "z",
  cuts: [2, 4, 6],
  pieces: ["index", "middle", "ring", "little"],
} as const;

test("a split preserves paint and transfers only the selected cells, including on a rotated part", () => {
  const original = editVoxel(block, {
    changes: [
      { kind: "rotate", part: "body", axis: "y", turns: 1, pivot: [5, 0, 5] },
      { kind: "paint", select: { bounds: { min: [4, 0, 1], max: [7, 1, 4] } }, color: "gold" },
    ],
  });
  const before = evaluateVoxel(original);
  const next = editVoxel(original, {
    changes: [{ ...split, select: { bounds: { min: [3, 0, 0], max: [8, 3, 8] } } }],
  });
  const grid = evaluateVoxel(readVoxel(JSON.parse(JSON.stringify(next))));
  expect(voxelDiff(before, grid)).toMatchObject({
    added: 0,
    removed: 0,
    recolored: 0,
    ownershipChanged: 120,
  });
  expect(voxelGap(grid, "index", "middle").faces).toEqual(15);
  expect(voxelCell(grid, [5, 0, 1])).toMatchObject({ swatch: "gold", owner: { part: "index" } });
  const moved = evaluateVoxel(
    editVoxel(next, { changes: [{ kind: "move", part: "index", by: [0, 4, 0] }] }),
  );
  expect(voxelCell(moved, [5, 4, 1])).toMatchObject({ swatch: "gold", owner: { part: "index" } });
  expect(voxelCell(moved, [5, 0, 1])).toBeUndefined();
  expect(voxelCell(moved, [5, 0, 2])?.owner.part).toBe("middle");
  expect(voxelCell(moved, [2, 1, 2])?.owner.part).toBe("body");
});

test("three cuts have fine contact lines on both sides with no air, lost material or extra static geometry", () => {
  const splitBlock = editVoxel(block, { changes: [split] });
  const grid = evaluateVoxel(splitBlock);
  const mesh = meshVoxel(grid);
  expect(mesh.triangles).toBe(12);
  expect(mesh.contactFaces).toBe(0);
  for (const r of mesh.patches.filter((p) => p.axis === 1)) {
    const chart = mesh.charts[r.chart]!;
    const pixel = (z: number) => chart.data[4 * Math.floor((z * chart.width) / 8)]!;
    for (let z = 0; z < 8; z++) expect(pixel(z + 0.5)).toBe(0x56);
    for (const z of [2, 4, 6]) {
      expect(pixel(z - 0.05)).toBeLessThan(0x56);
      expect(pixel(z + 0.05)).toBeLessThan(0x56);
    }
    expect(pixel(1)).toBe(0x56);
  }
  const rigged = meshVoxel(grid, {
    partitions: new Map(split.pieces.map((part, i) => [part, i + 1])),
  });
  expect(rigged.contactFaces).toBe(180);
  expect(rigged.triangles).toBe(48);
  const moved = editVoxel(splitBlock, {
    changes: [{ kind: "move", part: "index", by: [0, 4, 0] }],
  });
  const separated = meshVoxel(evaluateVoxel(moved));
  const bottom = separated.patches.find((r) => r.axis === 1 && r.plane === 4)!;
  expect(separated.charts[bottom.chart]!.width).toBe(1);
});

test("a split with an invalid boundary, an empty band, protected cells or reused IDs fails atomically", () => {
  for (const cuts of [
    [1, 1, 3],
    [2, 7, 6],
    [1, 5, 8],
    [2, 4],
  ]) {
    expect(() => editVoxel(block, { changes: [{ ...split, cuts }] })).toThrow(/cut|band|piece/);
  }
  expect(() => editVoxel(block, { changes: [{ ...split, pieces: ["a", "b", "a", "c"] }] })).toThrow(
    /duplicate/,
  );
  expect(() => editVoxel(block, { changes: [split], guards: { protectParts: ["body"] } })).toThrow(
    /protected/,
  );
  expect(block.order).toEqual(["body"]);
});

function edges(doc: VoxelDocument, point: VoxelPoint) {
  return voxelCreases(evaluateVoxel(doc))?.[voxelIndex(doc.size, point)] ?? 0;
}

test("a neighboring edit cannot erase marks on a protected face or outside the edit box", () => {
  const panel = editVoxel(block, { changes: [{ ...split, cuts: [4], pieces: ["a", "b"] }] });
  const changes = [{ kind: "reflect", part: "b", axis: "z", plane: 6 }];
  const within = { min: [0, 0, 4], max: [10, 3, 8] } as const;
  const mirrored = editVoxel(panel, { changes });
  const diff = voxelDiff(evaluateVoxel(panel), evaluateVoxel(mirrored), {
    protectParts: ["a"],
    within,
  });
  // Only the perimeter of the 10 × 3 contact is visible on each side.
  expect(diff).toMatchObject({
    creaseChanged: 44,
    protectedChanges: 22,
    outsideAllowed: 22,
    changedBounds: { min: [0, 0, 3], max: [10, 3, 5] },
    added: 0,
    removed: 0,
    recolored: 0,
    ownershipChanged: 0,
    writerChanged: 0,
  });
  expect(() => editVoxel(panel, { changes, guards: { within } })).toThrow(/outside allowed/);
  expect(() => editVoxel(panel, { changes, guards: { protectParts: ["a"] } })).toThrow(/protected/);
  const locked = editVoxel(panel, { changes: [{ kind: "lock", part: "a", locked: true }] });
  expect(() => editVoxel(locked, { changes })).toThrow(/protected/);
});

test("cut surfaces follow the pieces without marking unrelated neighbors or copies", () => {
  const divided = editVoxel(block, { changes: [split] });
  const lifted = editVoxel(divided, { changes: [{ kind: "move", part: "index", by: [0, 3, 0] }] });
  const copy = editVoxel(lifted, {
    changes: [{ kind: "duplicate", part: "index", id: "spare", by: [0, -3, 0] }],
  });
  expect(edges(copy, [3, 0, 1])).toBe(0);
  expect(edges(copy, [3, 0, 2])).toBe(0);
  const repeated = editVoxel(divided, {
    changes: [{ kind: "duplicate", part: "body", id: "copy", by: [0, 0, 8] }],
  });
  expect(edges(repeated, [3, 0, 7])).toBe(0);
  expect(edges(repeated, [3, 0, 8])).toBe(0);
  expect(edges(repeated, [3, 0, 9])).toBe(16);
  const turn = editVoxel(divided, {
    changes: [
      { kind: "reflect", part: "body", axis: "z", plane: 4 },
      { kind: "rotate", part: "body", axis: "y", turns: 1, pivot: [5, 0, 5] },
    ],
  });
  expect(edges(turn, [1, 1, 3])).toBe(1);
  const back = replayVoxel(evaluateVoxel(lifted), divided);
  expect(voxelCreases(back)).toEqual(voxelCreases(evaluateVoxel(divided)));
});

test("reflecting one half of the same cut face onto its sibling does not create a new joint", () => {
  const folded = editVoxel(block, {
    changes: [
      split,
      {
        kind: "split",
        part: "index",
        axis: "x",
        cuts: [5],
        pieces: ["left", "right"],
        crease: false,
      },
      { kind: "move", part: "middle", by: [0, 4, 0] },
      { kind: "reflect", part: "right", axis: "z", plane: 2 },
      { kind: "move", part: "right", by: [-5, 0, 0] },
    ],
  });
  const grid = evaluateVoxel(folded);
  expect(voxelGap(grid, "left", "right").faces).toBe(15);
  expect(edges(folded, [3, 0, 1])).toBe(0);
  expect(edges(folded, [3, 0, 2])).toBe(0);
});

test("a nested split can omit a seam without losing the old boundaries", () => {
  const panel = editVoxel(block, {
    changes: [
      split,
      {
        kind: "split",
        part: "middle",
        axis: "z",
        cuts: [3],
        pieces: ["upper", "lower"],
        crease: false,
      },
      { kind: "split", part: "lower", axis: "x", cuts: [3], pieces: ["a", "b"] },
    ],
  });
  const next = readVoxel(JSON.parse(JSON.stringify(panel)));
  expect(edges(next, [2, 0, 2])).toBe(32);
  expect(edges(next, [2, 0, 3])).toBe(16 | 1);
  expect(edges(next, [3, 0, 3])).toBe(16 | 2);
  expect(edges(next, [5, 0, 3])).toBe(16);
  const separate = editVoxel(next, { changes: [{ kind: "move", part: "a", by: [0, 4, 0] }] });
  expect(edges(separate, [2, 0, 4])).toBe(0);
  expect(edges(separate, [3, 0, 4])).toBe(32);
});

test("a solid filling the grid can be divided across its short axis and reopened", () => {
  const size: VoxelPoint = [32, 256, 256];
  const filled = readVoxel({
    ...createVoxel(),
    size,
    parts: {
      body: {
        ops: [
          {
            id: "panel",
            action: "add",
            color: "slate",
            shape: { kind: "box", min: [0, 0, 0], max: size },
          },
        ],
      },
    },
  });
  const parts = editVoxel(filled, { changes: [{ ...split, axis: "x", cuts: [8, 16, 24] }] });
  const grid = evaluateVoxel(readVoxel(JSON.parse(JSON.stringify(parts))));
  expect(grid.cells.every((n) => n > 0)).toBe(true);
  expect(voxelCell(grid, [31, 255, 255])?.owner.part).toBe("little");
  expect(meshVoxel(grid).triangles).toBe(12);
});
