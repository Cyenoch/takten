import { type MotionDocument, type MotionPose, type MotionVector } from "@takten/animation/motion";
import { affine3D, type Affine3D } from "@takten/math";
import { voxelPoint, type VoxelGrid } from "@takten/voxel";
import { bindVoxel } from "../voxelRig";
import type { Args } from "./requests";

type Vector = MotionVector;
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
function basis(matrix: Affine3D, half: number) {
  const x: Vector = [matrix.m00 * half, matrix.m10 * half, matrix.m20 * half];
  const y: Vector = [matrix.m01 * half, matrix.m11 * half, matrix.m21 * half];
  const z: Vector = [matrix.m02 * half, matrix.m12 * half, matrix.m22 * half];
  const radius = (i: number) => Math.abs(x[i]!) + Math.abs(y[i]!) + Math.abs(z[i]!);
  return {
    matrix,
    edges: [x, y, z],
    normals: [cross(x, y), cross(y, z), cross(z, x)],
    rx: radius(0),
    ry: radius(1),
    rz: radius(2),
  };
}
type Box = ReturnType<typeof basis> & {
  x: number;
  y: number;
  z: number;
  part: string;
  slot: number;
};

// With nonuniform scale in an ancestor, face normals may differ from the edge axes.
function overlap(a: Box, b: Box) {
  const separation: Vector = [a.x - b.x, a.y - b.y, a.z - b.z];
  const axes = [...a.normals, ...b.normals];
  for (const left of a.edges) for (const right of b.edges) axes.push(cross(left, right));
  let minimum = Infinity;
  for (const axis of axes) {
    const length = Math.sqrt(dot(axis, axis));
    if (!length) continue;
    let extent = 0;
    for (const edge of a.edges) extent += Math.abs(dot(axis, edge));
    for (const edge of b.edges) extent += Math.abs(dot(axis, edge));
    minimum = Math.min(minimum, (extent - Math.abs(dot(axis, separation))) / length);
    if (minimum < -1e-9) break;
  }
  return minimum;
}

export function overlapProbe(
  grid: VoxelGrid,
  doc: MotionDocument,
  allowed: Args<"motion.preview">["allowedOverlaps"],
  deliveredTargets?: Record<string, string>,
) {
  const { partitions, joints } = bindVoxel(grid, doc);
  const { pivot, cellSize, size } = grid.doc;
  const limits = { cells: 32768, broadPairs: 1000000, narrowPairs: 65536 };
  const coverage = { complete: true, frames: 0, broadPairs: 0, narrowPairs: 0, limits };
  let touching = 0,
    penetrating = 0,
    accepted = 0;
  const findings: { a: string; b: string; time: number; depth: number; allowed: boolean }[] = [];
  const cells: number[] = [];
  for (let i = 0; i < grid.cells.length; i++)
    if (grid.cells[i]) {
      if (cells.length === limits.cells) {
        coverage.complete = false;
        break;
      }
      cells.push(i);
    }
  function measure(time: number, pose: MotionPose) {
    if (!coverage.complete) return;
    const frames = [
      basis(affine3D.identity(), cellSize / 2),
      ...joints.map(({ id, inverse }) => {
        const target = deliveredTargets ? deliveredTargets[id]! : id;
        return basis(
          affine3D.multiply(affine3D.identity(), pose.world[target]!, inverse),
          cellSize / 2,
        );
      }),
    ];
    const boxes = cells
      .map((cell) => {
        const part = grid.operations[grid.owners[cell]! - 1]!.part;
        const slot = partitions.get(part) ?? 0;
        const frame = frames[slot]!;
        const [x, y, z] = voxelPoint(size, cell);
        const center = {
          x: (x + 0.5 - pivot[0]) * cellSize,
          y: (y + 0.5 - pivot[1]) * cellSize,
          z: (z + 0.5 - pivot[2]) * cellSize,
        };
        affine3D.transformPoint(center, frame.matrix, center);
        return { ...frame, ...center, part, slot };
      })
      .sort((a, b) => a.x - a.rx - (b.x - b.rx));
    for (const [i, a] of boxes.entries()) {
      for (let j = i + 1; j < boxes.length; j++) {
        const b = boxes[j]!;
        if (b.x - b.rx > a.x + a.rx + 1e-9) break;
        if (coverage.broadPairs === limits.broadPairs) {
          coverage.complete = false;
          return;
        }
        coverage.broadPairs++;
        if (
          a.slot === b.slot ||
          Math.abs(a.y - b.y) > a.ry + b.ry + 1e-9 ||
          Math.abs(a.z - b.z) > a.rz + b.rz + 1e-9
        )
          continue;
        if (coverage.narrowPairs === limits.narrowPairs) {
          coverage.complete = false;
          return;
        }
        coverage.narrowPairs++;
        const depth = overlap(a, b);
        if (depth < -1e-9) continue;
        if (depth <= 1e-9) {
          touching++;
          continue;
        }
        const permit =
          allowed?.some(
            (pair) =>
              depth <= pair.maxDepth &&
              ((pair.a === a.part && pair.b === b.part) ||
                (pair.a === b.part && pair.b === a.part)),
          ) ?? false;
        if (permit) accepted++;
        else penetrating++;
        if (
          findings.length < 8 &&
          !findings.some(
            (item) =>
              item.a === a.part &&
              item.b === b.part &&
              item.time === time &&
              item.allowed === permit,
          )
        ) {
          findings.push({ a: a.part, b: b.part, time, depth, allowed: permit });
        }
      }
    }
    coverage.frames++;
  }
  return {
    measure,
    report: () => ({
      stage: deliveredTargets ? "delivery" : "source",
      units: "m",
      coverage,
      touching,
      penetrating,
      accepted,
      findings,
    }),
  };
}
