import { expect, test } from "bun:test";
import {
  createVoxel,
  editVoxel,
  evaluateVoxel,
  inspectVoxelOperations,
  readVoxel,
  voxelBounds,
  voxelCell,
  voxelGap,
  voxelHand,
} from "./index";
import { meshVoxel } from "./mesh";

test("mirrored hands keep the thumb web, adjacent fingers and all joints in contact", () => {
  for (const side of ["left", "right"] as const) {
    const x = side === "left" ? 19 : 13;
    const { changes, joints } = voxelHand({
      side,
      wrist: [x, 5, 9],
      color: "sand",
      accent: "clay",
    });
    const doc = readVoxel(JSON.parse(JSON.stringify(editVoxel(createVoxel(), { changes }))));
    const grid = evaluateVoxel(doc);
    expect(inspectVoxelOperations(doc).filter((op) => op.overlaps !== 0)).toEqual([]);
    const palm = side + "Hand";
    expect(voxelBounds(doc.size, grid.cells)).toEqual({
      min: [side === "left" ? 0 : x, 2, 0],
      max: [side === "left" ? x : 32, 7, 14],
    });
    expect(joints).toHaveLength(15);
    for (const joint of joints) {
      expect(doc.parts[joint.part]!.parent).toBe(joint.parent);
      if (joint.parent) expect(voxelGap(grid, joint.parent, joint.part).faces).toBeGreaterThan(0);
    }
    const digits = ["index", "middle", "ring", "little"];
    for (let i = 1; i < digits.length; i++) {
      const a = palm + "." + digits[i - 1] + ".proximal";
      const b = palm + "." + digits[i] + ".proximal";
      expect(voxelGap(grid, a, b).faces).toBeGreaterThan(0);
    }
    expect(voxelCell(grid, [side === "left" ? 0 : 31, 4, 8])?.owner.part).toBe(
      palm + ".middle.distal",
    );
    expect(joints.find((joint) => joint.part === palm + ".index.distal")?.pivot).toEqual([
      side === "left" ? 3 : 29,
      4.5,
      5.5,
    ]);
    const partitions = new Map(joints.map((j, i) => [j.part, i + 1]));
    const mesh = meshVoxel(grid, { partitions });
    expect(mesh.nonManifoldVertices).toBe(0);
    for (const digit of digits) {
      const slot = partitions.get(palm + "." + digit + ".proximal");
      const sides = mesh.patches.filter((r) => r.partition === slot && r.axis === 2);
      expect(sides.some((s) => s.sign === -1)).toBe(true);
      expect(sides.some((s) => s.sign === 1)).toBe(true);
    }
  }
});

test("moving the index carries both segments and leaves the palm, thumb and middle finger in place", () => {
  const hand = voxelHand({
    side: "right",
    wrist: [0, 4, 9],
    color: "sand",
    accent: "clay",
    prefix: "glove",
  });
  const doc = readVoxel(
    JSON.parse(JSON.stringify(editVoxel(createVoxel(), { changes: hand.changes }))),
  );
  const next = evaluateVoxel(
    editVoxel(doc, {
      changes: [{ kind: "move", part: "glove.index.proximal", by: [0, 5, 0] }],
    }),
  );
  expect(voxelCell(next, [16, 3, 5])).toBeUndefined();
  expect(voxelCell(next, [16, 8, 5])).toMatchObject({
    swatch: "sand",
    owner: { part: "glove.index.distal" },
  });
  expect(voxelCell(next, [14, 8, 5])?.owner.part).toBe("glove.index.intermediate");
  expect(voxelCell(next, [5, 3, 5])?.owner.part).toBe("glove");
  expect(voxelCell(next, [9, 2, 0])?.owner.part).toBe("glove.thumb.distal");
  expect(voxelCell(next, [17, 3, 8])?.owner.part).toBe("glove.middle.distal");
});
