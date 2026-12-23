import type { EntityId, World } from "@takten/ecs";
import type { GpuBackend } from "./contract";
import type { QualityTier } from "./quality";
import type { RenderStats } from "./stats";

export type BatchBreakReason =
  | "initial"
  | "pipeline_switch"
  | "shader_change"
  | "blend_mode"
  | "texture_limit"
  | "non_opaque_additive"
  | "material_over_16_floats"
  | "fading_group_filter"
  | "mask_switch"
  | "render_target_switch";

export interface RenderPassRecord {
  readonly id: string;
  readonly targetName: string;
  readonly targetFormat: string;
  readonly width: number;
  readonly height: number;
  readonly draws: number;
  readonly vertices: number;
  readonly cpuMs: number;
  readonly gpuMs: number | undefined;
  readonly aliasedFrom?: string;
  readonly targetBytes?: number;
}

export interface BatchBreakRecord {
  readonly passId: string;
  readonly drawIndex: number;
  readonly reason: BatchBreakReason;
  readonly detail: string;
}

export interface UiFrameDiagnostic {
  readonly sdfDraws: number;
  readonly textDraws: number;
  readonly stencilMasks: number;
  readonly canvasGroups: number;
  readonly backdropBlurs: number;
  readonly backdropBlurPasses: number;
  readonly placements: number;
  readonly syncMs: number;
}

export interface ParticleOutputDiagnostic {
  readonly emitter?: string;
  readonly layer: number;
  readonly kind: string;
  readonly requested: number;
  readonly admitted: number;
  readonly reason?: "limit" | "lights" | "triangles" | "trailPoints" | "drawables" | "endpoints";
}

/** Optional, frame-local attribution. Keep live identities out of serialized diagnostics. */
export class FrameSubmissions {
  readonly entities = new Set<EntityId>();
  /** Controlled effect views, CPU program rows and resident compute plays. */
  readonly particles = new Set<object>();

  constructor(readonly world: World) {}
}

export interface RenderFrameDiagnostic {
  /** Named camera textures remain resident between refreshes, even without a pass. */
  readonly outputs?: readonly { readonly targetName: string; readonly targetBytes: number }[];
  readonly planar?: {
    /** Live particles across all layers, counted once before camera selection. */
    readonly particles: number;
    /** Live quads in meshes rejected by the renderer's whole-mesh visibility test. */
    readonly culledParticles: number;
    readonly trailPoints?: number;
    /** Shader or blend changes within recorded Pixi passes, including screen layers. */
    readonly materialSwitches: number;
    readonly views: readonly {
      readonly camera: number;
      readonly world: "game" | "presentation";
      readonly target?: number;
      readonly refreshed: boolean;
      /** Backend calls and vertices or indices (including instances) for the camera's compositor passes. */
      readonly draws: number;
      readonly vertices: number;
      /** Shader or blend changes between consecutive Pixi draws within a pass. */
      readonly materialSwitches: number;
      /** Projected bounds of live quads in eligible world meshes, independent of batch size. */
      readonly particlesInView: number;
      readonly particlesOutsideView: number;
      readonly estimatedParticleCoveragePx?: number;
    }[];
  };
  /** Spatial draws for this frame and resident scene resources counted once across cameras. */
  readonly spatial?: {
    readonly instances: number;
    readonly geometryBytes: number;
    readonly particleOutputs?: {
      readonly particles: number;
      readonly lights: number;
      readonly trailPoints: number;
      readonly layers: readonly ParticleOutputDiagnostic[];
    };
    readonly skeletons?: number;
    readonly skeletonBytes?: number;
    readonly skinnedVertices?: number;
    readonly posedModels?: number;
    readonly paletteUploads?: number;
    readonly paletteUploadBytes?: number;
    readonly sampledChannels?: number;
    readonly textureBytes: number;
    /** Estimated storage for spatial targets outside the compositor's pass graph. */
    readonly targetBytes: number;
    readonly views: readonly {
      readonly camera: number;
      readonly world: "game" | "presentation";
      readonly target?: number;
      readonly instances: number;
      readonly draws: number;
      readonly indirectDraws?: number;
      /** Unavailable when a draw's arguments are resident on the GPU. */
      readonly triangles?: number;
      /** Completed opaque spatial inputs shared by all consumers of this view. */
      readonly captures?: number;
      /** Shader sources omitted because the tier exhausted its shared scene captures. */
      readonly skippedSceneInputs?: readonly string[];
      readonly estimatedParticleCoveragePx?: number;
      readonly refreshed: boolean;
    }[];
  };
  readonly backend: GpuBackend | "none";
  readonly tier: QualityTier;
  readonly stats: RenderStats;
  readonly passes: readonly RenderPassRecord[];
  readonly batchBreaks: readonly BatchBreakRecord[];
  readonly ui?: UiFrameDiagnostic;
}

export interface BatchBreakSummaryEntry {
  readonly reason: BatchBreakReason;
  readonly count: number;
}

export interface RenderDiagnosticSummary {
  readonly backend: GpuBackend | "none";
  readonly tier: QualityTier;
  readonly draws: number;
  readonly vertices: number;
  readonly passes: number;
  readonly totalCpuMs: number;
  readonly totalGpuMs: number | undefined;
  readonly timing: {
    readonly scope: "shared-passes";
    readonly cpu: "measured" | "partial" | "unavailable";
    readonly gpu: "measured" | "partial" | "unavailable";
  };
  readonly topBatchBreaks: readonly BatchBreakSummaryEntry[];
  readonly over16FloatFallbacks: readonly string[];
  readonly totalTargetBytes: number;
  readonly aliasedTargetBytes: number;
}

function estimateBytesPerPixel(format: string): number {
  const [, channels = "rgba", bits = "8"] = /^(rgba|bgra|rg|r)(8|16|32)/.exec(format) ?? [];
  return (channels.length * Number(bits)) / 8;
}

function finiteNonNegative(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function passTargetBytes(pass: RenderPassRecord): number {
  if (pass.targetBytes !== undefined) return finiteNonNegative(pass.targetBytes);
  if (pass.targetName === "canvas" || pass.targetFormat === "none") return 0;
  return (
    finiteNonNegative(pass.width) *
    finiteNonNegative(pass.height) *
    estimateBytesPerPixel(pass.targetFormat)
  );
}

/**
 * Produces a compact, JSON-serializable diagnostic summary for editor UI and AI agent audits.
 */
export function summarizeRenderDiagnostic(diag: RenderFrameDiagnostic): RenderDiagnosticSummary {
  const breakCounts = new Map<BatchBreakReason, number>();
  const over16FloatFallbacks = new Set<string>();

  for (let i = 0; i < diag.batchBreaks.length; i++) {
    const entry = diag.batchBreaks[i]!;
    breakCounts.set(entry.reason, (breakCounts.get(entry.reason) ?? 0) + 1);
    if (entry.reason === "material_over_16_floats") {
      over16FloatFallbacks.add(entry.detail);
    }
  }

  const topBatchBreaks: BatchBreakSummaryEntry[] = [];
  for (const [reason, count] of breakCounts) {
    topBatchBreaks.push({ reason, count });
  }
  topBatchBreaks.sort(
    (a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0),
  );

  let totalCpuMs = 0;
  let gpuSum = 0;
  let gpuSamples = 0;
  let cpuSamples = 0;
  const provenance = (count: number) =>
    diag.backend === "none" || count === 0
      ? "unavailable"
      : count === diag.passes.length
        ? "measured"
        : "partial";
  const targetStats = new Map<string, { bytes: number; aliased: boolean }>();
  for (const output of diag.outputs ?? []) {
    targetStats.set(output.targetName, {
      bytes: finiteNonNegative(output.targetBytes),
      aliased: false,
    });
  }

  for (let i = 0; i < diag.passes.length; i++) {
    const pass = diag.passes[i]!;
    totalCpuMs += finiteNonNegative(pass.cpuMs);
    if (Number.isFinite(pass.cpuMs) && pass.cpuMs >= 0) cpuSamples++;
    if (pass.gpuMs !== undefined && Number.isFinite(pass.gpuMs) && pass.gpuMs >= 0) {
      gpuSum += finiteNonNegative(pass.gpuMs);
      gpuSamples++;
    }
    const bytes = passTargetBytes(pass);
    const existing = targetStats.get(pass.targetName);
    if (!existing) {
      targetStats.set(pass.targetName, { bytes, aliased: pass.aliasedFrom !== undefined });
    } else {
      if (bytes > existing.bytes) existing.bytes = bytes;
      if (pass.aliasedFrom !== undefined) existing.aliased = true;
    }
  }

  let totalTargetBytes = finiteNonNegative(diag.spatial?.targetBytes ?? 0);
  let aliasedTargetBytes = 0;
  for (const entry of targetStats.values()) {
    totalTargetBytes += entry.bytes;
    if (entry.aliased) aliasedTargetBytes += entry.bytes;
  }

  return {
    backend: diag.backend,
    tier: diag.tier,
    draws: finiteNonNegative(diag.stats.draws),
    vertices: finiteNonNegative(diag.stats.vertices),
    passes: diag.passes.length,
    totalCpuMs,
    totalGpuMs: provenance(gpuSamples) === "unavailable" ? undefined : gpuSum,
    timing: { scope: "shared-passes", cpu: provenance(cpuSamples), gpu: provenance(gpuSamples) },
    topBatchBreaks,
    over16FloatFallbacks: [...over16FloatFallbacks],
    totalTargetBytes,
    aliasedTargetBytes,
  };
}
