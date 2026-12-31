import type { MotionDocument } from "@takten/animation/motion";
import {
  evaluateVoxel,
  voxelBounds,
  type VoxelDocument,
  type VoxelGrid,
  type VoxelProfile,
} from "@takten/voxel";
import {
  compareVoxel,
  constraintGates,
  fitVoxel,
  meshVoxel,
  thresholds,
  VoxelLimitError,
  type FaceSample,
  type VoxelQuality,
} from "@takten/voxel/mesh";
import { encodeVoxel } from "./voxelGlb";
import { bindVoxel, type VoxelBinding } from "./voxelRig";

export { measureVoxelGlb } from "./voxelCost";

type Encoded = Awaited<ReturnType<typeof encodeVoxel>>;
type Metrics = Encoded["cost"];
type Proposal = { width: number; threshold: "exact" | "half" | "any"; quality: VoxelQuality };
type Attempt = {
  status: "qualified" | "overBudget" | "rejected" | "skipped" | "resourceLimit";
  width: number;
  threshold: Proposal["threshold"];
  quality?: VoxelQuality;
  transposed?: boolean;
  cost?: Metrics;
  gates: readonly string[];
};
type Delivery = Encoded & Proposal & { grid: VoxelGrid; sample?: FaceSample; transposed: boolean };

export function voxelBudgetGates(
  profile: VoxelProfile,
  cost: Pick<Metrics, "triangles" | "geometryBytes" | "textureBytes">,
) {
  const gates: string[] = [];
  if (profile.maxTriangles && cost.triangles > profile.maxTriangles)
    gates.push(`maxTriangles: ${cost.triangles} > ${profile.maxTriangles}`);
  if (profile.maxGeometryBytes && cost.geometryBytes > profile.maxGeometryBytes)
    gates.push(`maxGeometryBytes: ${cost.geometryBytes} > ${profile.maxGeometryBytes}`);
  if (profile.maxTextureBytes && cost.textureBytes > profile.maxTextureBytes)
    gates.push(`maxTextureBytes: ${cost.textureBytes} > ${profile.maxTextureBytes}`);
  return gates;
}

function costs(cost: Metrics) {
  return [cost.triangles, cost.textureBytes, cost.geometryBytes];
}
function score(quality: VoxelQuality, cost: Metrics) {
  return [
    1 - quality.minIou,
    quality.maxDepthDelta,
    quality.maxColorMismatch,
    quality.volumeChange,
    ...costs(cost),
  ];
}
function cheaper(a: number[], b: number[]) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}
function frontier(attempts: Attempt[]) {
  const measured = attempts.flatMap((attempt) =>
    attempt.cost && attempt.quality
      ? [{ attempt, values: score(attempt.quality, attempt.cost) }]
      : [],
  );
  return measured
    .filter(
      ({ values }, i) =>
        !measured.some(
          ({ values: other }, j) =>
            other.every((v, k) => v <= values[k]!) &&
            (j < i || other.some((v, k) => v < values[k]!)),
        ),
    )
    .map((row) => row.attempt);
}

export class VoxelBudgetError extends Error {
  readonly code = "BUDGET_UNMET";
  constructor(
    message: string,
    readonly report: {
      profile: VoxelProfile;
      lowerBound: number;
      baseline?: Metrics;
      cheapest?: Metrics;
      attempts: Attempt[];
      alternatives: Attempt[];
    },
  ) {
    super("BUDGET_UNMET: " + message);
  }
}

/** Compile the validated rest pose. Motion channels are added by the model authoring pipeline. */
export async function compileVoxel(
  doc: VoxelDocument,
  motion?: MotionDocument,
  signal?: AbortSignal,
) {
  const attempts: Attempt[] = [];
  function checkCancellation() {
    if (signal?.aborted) {
      throw Object.assign(
        new Error("Voxel delivery interrupted before completing the search", {
          cause: signal.reason,
        }),
        {
          name: "AbortError",
          report: { complete: false, attempts },
        },
      );
    }
  }
  checkCancellation();
  const source = evaluateVoxel(doc);
  const profile = { ...thresholds, ...doc.delivery };
  const bounds = voxelBounds(doc.size, source.cells);
  if (!bounds) throw new Error("EMPTY_MODEL: no occupied voxel cells");
  const rig = motion ? bindVoxel(source, motion) : undefined;
  const failures = constraintGates(source);
  if (failures.length) throw new Error("delivery: " + failures.join(", "));
  const lowerBound = 12;
  if (profile.maxTriangles && profile.maxTriangles < lowerBound)
    throw new VoxelBudgetError(
      `maxTriangles ${profile.maxTriangles} below proven lower bound ${lowerBound}`,
      { profile, lowerBound, attempts, alternatives: [] },
    );
  const original = compareVoxel(source, source);
  let baseline: Metrics | undefined, cheapest: Metrics | undefined;
  let selected: Delivery | undefined;
  const seen = new Set<string>();
  async function sweep(
    grid: VoxelGrid,
    proposal: Proposal,
    binding?: VoxelBinding,
    sample?: FaceSample,
    reference = false,
  ) {
    let best: Metrics | undefined;
    let limit: VoxelLimitError | undefined;
    for (const transposed of [false, true]) {
      checkCancellation();
      try {
        const mesh = meshVoxel(grid, {
          transposed,
          partitions: binding?.partitions,
          sample,
          source: sample ? source : undefined,
        });
        if (sample && !transposed) {
          const hash = new Bun.CryptoHasher("sha256")
            .update(grid.cells)
            .update(grid.owners)
            .update(grid.writers);
          for (const chart of mesh.charts) {
            hash.update(new Uint16Array([chart.width, chart.height])).update(chart.data);
            if (chart.finishes) hash.update(chart.finishes);
          }
          hash.update(Uint16Array.from(mesh.patches, (patch) => patch.chart));
          const digest = hash.digest("hex");
          if (seen.has(digest)) {
            attempts.push({ ...proposal, status: "skipped", gates: ["duplicate"] });
            return;
          }
          seen.add(digest);
        }
        const result = await encodeVoxel(mesh, binding);
        checkCancellation();
        const { cost } = result;
        if (!best || cheaper(costs(cost), costs(best))) best = cost;
        if (reference) continue;
        const gates = voxelBudgetGates(profile, cost);
        attempts.push({
          ...proposal,
          transposed,
          cost,
          gates,
          status: gates.length ? "overBudget" : "qualified",
        });
        if (!cheapest || cheaper(costs(cost), costs(cheapest))) cheapest = cost;
        if (
          !gates.length &&
          (!selected ||
            cheaper(score(proposal.quality, cost), score(selected.quality, selected.cost)))
        ) {
          selected = { ...proposal, ...result, transposed, grid, sample };
        }
      } catch (error) {
        if (!(error instanceof VoxelLimitError)) throw error;
        limit = error;
        if (!reference)
          attempts.push({
            ...proposal,
            transposed,
            gates: [error.message],
            status: "resourceLimit",
          });
      }
    }
    if (!best && proposal.threshold === "exact") throw limit;
    return best;
  }
  const exact: Proposal = { width: 1, threshold: "exact", quality: original };
  baseline = await sweep(source, exact, rig);
  const staticCost = rig ? await sweep(source, exact, undefined, undefined, true) : baseline;
  if (!selected && profile.mode === "fit") {
    for (const candidate of fitVoxel(source, rig?.partitions)) {
      // Rejected and duplicate candidates may never reach the asynchronous encoder.
      // Give the host a turn to deliver cancellation before doing more geometry work.
      if (signal) await Bun.sleep(1);
      checkCancellation();
      const { width, threshold, quality, gates } = candidate;
      if (!quality || gates.length) {
        attempts.push({
          width,
          threshold,
          quality,
          gates,
          status: quality ? "rejected" : "skipped",
        });
        continue;
      }
      await sweep(candidate.grid, { width, threshold, quality }, rig, candidate.sample);
    }
  }
  const alternatives = frontier(attempts);
  if (!selected) {
    const reasons = [...new Set(attempts.flatMap((a) => a.gates))];
    throw new VoxelBudgetError(reasons.slice(0, 8).join(", "), {
      profile,
      lowerBound,
      baseline,
      cheapest,
      attempts,
      alternatives,
    });
  }
  const { grid, bytes, quality, owners, width, threshold, transposed, sample } = selected;
  const cost = {
    ...selected.cost,
    bounds,
    sourceCells: original.solids,
    cells: quality.solids,
    exactTriangles: baseline!.triangles,
    staticTriangles: staticCost!.triangles,
  };
  return {
    bytes,
    cost,
    grid,
    sample,
    quality,
    owners,
    baseline,
    staticCost,
    selected: { width, threshold, transposed },
    profile,
    complete: true,
    attempts,
    alternatives,
  };
}
