import { bandCreases } from "./creases";
import { inside, invalid, root, visitMask } from "./geometry";
import { voxelCell } from "./pick";
import type { VoxelGrid, VoxelOperation, VoxelPart, VoxelPoint } from "./schema";

export interface VoxelHandOptions {
  readonly side: "left" | "right";
  readonly wrist: VoxelPoint;
  readonly color: string;
  readonly accent: string;
  readonly prefix?: string;
}

export interface VoxelHandJoint {
  readonly part: string;
  readonly parent?: string;
  readonly pivot: VoxelPoint;
  readonly digit?: "thumb" | "index" | "middle" | "ring" | "little";
  readonly segment?: "proximal" | "intermediate" | "distal";
}

/** Reach from the wrist and bounds of the open hand in whole cells. */
export const handExtent = { reach: 19, below: 3, above: 2, front: 9, back: 5 } as const;

/** Grid corners in model space, with +Y up, palms down and thumbs toward -Z. */
export function voxelHand({
  side,
  wrist,
  color,
  accent,
  prefix = side + "Hand",
}: VoxelHandOptions) {
  if (!wrist.every(Number.isSafeInteger))
    invalid("voxel", "/wrist", `expected an integer grid corner, received ${wrist}`);
  const direction = side === "right" ? 1 : -1;
  const point = (u: number, y: number, z: number): VoxelPoint => [
    wrist[0] + direction * u,
    wrist[1] + y,
    wrist[2] + z,
  ];
  function box(
    id: string,
    swatch: string,
    [u, y, z]: VoxelPoint,
    [end, top, back]: VoxelPoint,
  ): VoxelOperation {
    const min = point(direction === 1 ? u : end, y, z);
    const max = point(direction === 1 ? end : u, top, back);
    return { id, action: "add", color: swatch, shape: { kind: "box", min, max } };
  }
  const changes: { kind: "insertPart"; part: string; value: VoxelPart }[] = [];
  const joints: VoxelHandJoint[] = [];
  const digits = [
    ["index", -5, -2, 10, 14, 16, 18],
    ["middle", -2, 1, 10, 14, 17, handExtent.reach],
    ["ring", 1, 3, 9, 13, 16, 18],
    ["little", 3, 5, 8, 11, 13, 15],
  ] as const;
  const creases = bandCreases(
    "z",
    digits.slice(1).map(([, inner]) => wrist[2] + inner),
    (i) => prefix + "." + digits[i]![0],
  );
  function add(joint: VoxelHandJoint, ...ops: VoxelOperation[]) {
    joints.push(joint);
    const { part, parent } = joint;
    const band = digits.findIndex(([digit]) => digit === joint.digit);
    changes.push({
      kind: "insertPart",
      part,
      value: { ...(parent && { parent }), ...(band >= 0 && { creases: creases[band]! }), ops },
    });
  }
  // The arch is thickest at the heel of the thumb. Step the outside
  // of the palm back toward the wrist on the little finger side.
  add(
    { part: prefix, pivot: wrist },
    box("wrist", accent, [0, -2, -3], [2, 1, 3]),
    box("heel", color, [2, -2, -4], [4, 1, 4]),
    box("palm", color, [4, -2, -5], [8, 1, 5]),
    box("arch", color, [2, 1, -3], [8, 2, 3]),
    box("thenar", color, [2, -3, -4], [7, -2, -1]),
    box("hypothenar", color, [4, -3, 2], [7, -2, 4]),
    box("bridge", color, [8, -2, -5], [10, 1, 1]),
    box("outer", color, [8, -2, 1], [9, 1, 3]),
    box("web", color, [6, -2, -6], [8, 0, -5]),
  );

  // Widths add up to the palm width. Only the terminal pads narrow.
  for (const [digit, inner, outer, base, middle, tip, end] of digits) {
    const part = prefix + "." + digit;
    const z = (inner + outer) / 2;
    const proximal = part + ".proximal";
    const intermediate = part + ".intermediate";
    const ridge = outer - 1;
    add(
      { part: proximal, parent: prefix, digit, segment: "proximal", pivot: point(base, 0, z) },
      box("base", color, [base, -2, inner], [middle, 1, outer]),
      box("knuckle", color, [base - 1, 1, inner], [base + 1, 2, ridge]),
    );
    add(
      {
        part: intermediate,
        parent: proximal,
        digit,
        segment: "intermediate",
        pivot: point(middle, 0, z),
      },
      box("pad", color, [middle, -2, inner], [tip, 1, outer]),
    );
    add(
      {
        part: part + ".distal",
        parent: intermediate,
        digit,
        segment: "distal",
        pivot: point(tip, -0.5, z),
      },
      box("pad", color, [tip, -2, inner], [end - 1, 1, outer]),
      box("tip", color, [end - 1, -2, inner], [end, 0, outer - Number(outer - inner > 2)]),
    );
  }
  const thumb = prefix + ".thumb.proximal";
  add(
    { part: thumb, parent: prefix, digit: "thumb", segment: "proximal", pivot: point(3, -1, -4) },
    box("saddle", color, [2, -3, -6], [4, 1, -4]),
    box("base", color, [4, -2, -7], [6, 1, -5]),
    box("pad", color, [4, -3, -7], [6, -2, -4]),
    box("joint", color, [6, -3, -8], [7, 0, -6]),
  );
  add(
    {
      part: prefix + ".thumb.distal",
      parent: thumb,
      digit: "thumb",
      segment: "distal",
      pivot: point(7, -1.5, -7),
    },
    box("pad", color, [7, -3, -9], [11, -1, -6]),
    box("back", color, [7, -1, -9], [11, 0, -6]),
    box("tip", color, [11, -3, -9], [12, -1, -7]),
  );
  return { changes, joints };
}

/** Check only the hand's actual cells. Ordinary additive operations skip occupied cells. */
export function voxelHandConflict(grid: VoxelGrid, hand: ReturnType<typeof voxelHand>) {
  for (const { part } of hand.changes) {
    if (Object.hasOwn(grid.doc.parts, part)) return { kind: "duplicate", part } as const;
  }
  for (const { value } of hand.changes) {
    for (const op of value.ops) {
      let conflict:
        | { kind: "outside"; cell: VoxelPoint }
        | { kind: "occupied"; cell: VoxelPoint; owner: string }
        | undefined;
      visitMask(op, root, (x, y, z) => {
        if (conflict) return;
        const cell: VoxelPoint = [x, y, z];
        if (!inside(cell, grid.doc.size)) conflict = { kind: "outside", cell };
        else {
          const hit = voxelCell(grid, cell);
          if (hit) conflict = { kind: "occupied", cell, owner: hit.owner.part };
        }
      });
      if (conflict) return conflict;
    }
  }
  return undefined;
}
