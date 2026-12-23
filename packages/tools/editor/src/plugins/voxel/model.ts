import {
  createVoxel,
  readVoxel,
  type VoxelDocument,
  type VoxelPart,
  type VoxelPoint,
} from "@takten/voxel";
export function uniqueId(ids: readonly string[], base: string) {
  const used = new Set(ids);
  let n = 1;
  while (used.has(base + n)) n++;
  return base + n;
}
export const axes = ["x", "y", "z"] as const;
export const zero: VoxelPoint = [0, 0, 0];
export function point(value: (i: 0 | 1 | 2) => number): VoxelPoint {
  return [value(0), value(1), value(2)];
}

export function dimensions(size: VoxelPoint, scale: number) {
  return size.map((side) => Number((side * scale).toPrecision(5))).join(" × ") + " m";
}

export const recipes = ["blank", "solid", "mirrored", "character"] as const;
export type Recipe = (typeof recipes)[number];

export function recipeDocument(
  recipe: Recipe,
  size: VoxelPoint,
  pivot: VoxelPoint,
  cellSize: number,
): VoxelDocument {
  const base = { ...createVoxel(), size, pivot, cellSize };
  if (recipe === "blank") return readVoxel(base);
  const [width, height, depth] = size;
  const parts: Record<string, VoxelPart> = {};
  const add = (id: string, color: string, min: VoxelPoint, max: VoxelPoint, mirror = false) => {
    parts[id] = {
      ops: [
        {
          id: "solid",
          action: "add",
          color,
          shape: { kind: "box", min, max },
          ...(mirror && { mirror: { x: width / 2 } }),
        },
      ],
    };
  };
  if (recipe === "solid") add("body", "sand", [0, 0, 0], size);
  else if (recipe === "mirrored")
    add("body", "sea", [0, 0, 0], [Math.max(1, Math.floor(width / 3)), height, depth], true);
  else {
    if (width < 8 || height < 8)
      throw new Error("Character requires a grid of at least 8 × 8 × 1.");
    const x = (i: number) => Math.round((width * i) / 8);
    const y = (i: number) => Math.round((height * i) / 8);
    const front = Math.floor(depth / 3),
      back = depth - front;
    add("torso", "sea", [x(2), y(3), front], [x(6), y(6), back]);
    add("head", "sand", [x(3), y(6), front], [x(5), height, back]);
    for (const [side, arm, leg] of [
      ["left", 6, 4],
      ["right", 1, 3],
    ] as const) {
      add("upperArm." + side, "sky", [x(arm), y(5), front], [x(arm + 1), y(6), back]);
      add("forearm." + side, "sand", [x(arm), y(3), front], [x(arm + 1), y(5), back]);
      add("leg." + side, "slate", [x(leg), 0, front], [x(leg + 1), y(3), back]);
    }
  }
  return readVoxel({ ...base, parts, order: Object.keys(parts) });
}
