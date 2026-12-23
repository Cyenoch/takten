import type { VoxelBox, VoxelGrid } from "../index";
import { rectangles, triangulate } from "./surface";
import { paint } from "./paint";

export interface VoxelMeshOptions {
  /** Positive IDs for moving groups. Missing parts stay in the fixed group (0). */
  readonly partitions?: ReadonlyMap<string, number>;
  readonly transposed?: boolean;
  /** Preview only. Read neighbors outside the region, but emit faces only for its interior. */
  readonly region?: VoxelBox;
  readonly sample?: (index: number, axis: number, sign: number) => number;
  /** Original lattice for distinguishing retained and inferred face samples. */
  readonly source?: VoxelGrid;
}

export { VoxelLimitError } from "./surface";
export { fitVoxel } from "./fit";
export {
  compareVoxel,
  constraintGates,
  thresholds,
  type VoxelQuality,
  type FaceSample,
} from "./quality";

/** Browser-safe, indexed geometry in pivot-relative meters. UVs are local to each chart. */
export function meshVoxelSurface(grid: VoxelGrid, options: VoxelMeshOptions = {}) {
  const { rects, faces, contactFaces } = rectangles(grid, options);
  return { ...triangulate(grid, rects, options), patches: rects, faces, contactFaces };
}

export function meshVoxel(grid: VoxelGrid, options: VoxelMeshOptions = {}) {
  const surface = meshVoxelSurface(grid, options);
  return { ...surface, ...paint(grid, surface.patches, options) };
}

export type VoxelMesh = ReturnType<typeof meshVoxel>;
