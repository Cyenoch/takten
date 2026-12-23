import type { MotionDocument } from "@takten/animation/motion";
import { parseData } from "@takten/commands";
import type { VoxelDocument } from "@takten/voxel";
import { voxelKind } from "@takten/voxel/authoring";

import { applyMotion } from "./motion";
import { compileVoxel, measureVoxelGlb, voxelBudgetGates } from "./voxel";

/** Parse through the same size, ID and range checks as an editor document. */
export function voxelSource(path: string, source: Uint8Array): VoxelDocument {
  return parseData(
    voxelKind,
    new TextDecoder("utf-8", { fatal: true }).decode(source),
    path,
  ) as VoxelDocument;
}

/** One portable GLB for previews, exports and the game's existing model importer. */
export async function deliverModel(
  path: string,
  source: Uint8Array | VoxelDocument,
  motion?: MotionDocument,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (motion && motion.model !== path) {
    throw new Error(`${path}: motion belongs to ${motion.model}`);
  }
  if (path.endsWith(".voxel")) {
    const doc = source instanceof Uint8Array ? voxelSource(path, source) : source;
    const compiled = await compileVoxel(doc, motion, signal);
    signal?.throwIfAborted();
    if (!motion) return compiled;
    const { bytes, targets } = await applyMotion(compiled.bytes, motion);
    const cost = { ...compiled.cost, ...(await measureVoxelGlb(bytes)) };
    const failures = voxelBudgetGates(compiled.profile, cost);
    if (failures.length) throw new Error(`${path}: BUDGET_UNMET: ${failures.join(", ")}`);
    return { ...compiled, bytes, targets, cost };
  }
  if (!/\.glb$/i.test(path) || !(source instanceof Uint8Array))
    throw new Error(`${path}: expected a .voxel or .glb model`);
  if (!motion) return { bytes: source };
  if (motion.rig.kind !== "imported") throw new Error(`${path}: GLB requires an imported rig`);
  return applyMotion(source, motion);
}
