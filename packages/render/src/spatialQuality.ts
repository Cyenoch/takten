import { bool, defineComponent, f32, isNullEntity, u8, type World } from "@takten/ecs";
import {
  hasColorAdjustment,
  isIdle,
  postChain,
  postEffects,
  Tonemap,
  type PostKind,
  type PostPass,
} from "./post";
import { Quality, qualityLevel, type QualityTier } from "./quality";
import { worldOfCamera, type View3D } from "./view";
import { projectionSpan3D } from "./view3D";

export type ResolutionPolicy = {
  readonly maxDpr: number;
  readonly maxPixels: number;
} & (
  | { readonly mode: "fixed"; readonly scale: number }
  | {
      readonly mode: "adaptive";
      readonly minScale: number;
      readonly maxScale: number;
      readonly targetMs: number;
    }
);

/** A single-frame display filter for one spatial camera, before UI composition. */
export type SpatialAA = "off" | "auto" | "fxaa" | "smaa";

/** A selector must agree across preparation, drawing and capture of the same view. */
export type SpatialAAPolicy = SpatialAA | ((view: View3D, destination?: number) => SpatialAA);

export function resolveSpatialAA(mode: SpatialAA, tier: QualityTier, samples: number) {
  if (mode === "off" || (mode === "auto" && samples > 1)) return;
  if (mode === "auto") return tier === "low" ? "fxaa" : "smaa";
  return mode;
}

/** A per-view selector can use either implementation during the lifetime of a build. */
export function spatialAACapabilities(policy: SpatialAAPolicy | undefined) {
  const both = policy === "auto" || typeof policy === "function";
  return { fxaa: both || policy === "fxaa", smaa: both || policy === "smaa" };
}

/** First level scale and maximum length of each camera's Bloom pyramid. */
export const bloomLevels = {
  low: { scale: 1 / 4, levels: 3 },
  medium: { scale: 1 / 4, levels: 4 },
  high: { scale: 1 / 2, levels: 6 },
} as const;

/** Attach to a perspective Camera3D to blur objects nearer or farther than its focus plane. */
export const DepthOfField = defineComponent(
  "DepthOfField",
  {
    enabled: bool(true),
    minQuality: u8(Quality.Medium),
    /** Metres along the camera's forward axis, beyond the lens focal length. */
    focusDistance: f32(5),
    /** F-number. A smaller value produces a shallower depth of field. */
    aperture: f32(2.8),
    /** Millimetres across the vertical field of view. */
    sensorHeight: f32(24),
    /** Limit in physical pixels of this view. Zero bypasses the effect. */
    maxBlurRadius: f32(8),
  },
  { storage: "sparse", capacity: 16 },
);

interface SpatialLens {
  readonly near: number;
  readonly far: number;
  readonly focusDistance: number;
  /** Signed radius at forward depth z is cocScale * (1 - focusDistance / z). */
  readonly cocScale: number;
  readonly maxBlurRadius: number;
}

export interface SpatialCameraPost {
  readonly scene?: readonly PostPass<"shader">[];
  readonly dof?: SpatialLens;
  readonly bloom?: PostPass<"bloom">;
  readonly color?: PostPass<"color">;
  readonly vignette?: PostPass<"vignette">;
  readonly vignetteFirst: boolean;
}

function lensFor(
  world: World,
  { camera, projection }: View3D,
  tier: QualityTier,
  pixelHeight: number,
): SpatialLens | "tier" | "orthographic" | undefined {
  if (
    isNullEntity(camera) ||
    !world.componentCount(DepthOfField) ||
    !world.has(camera, DepthOfField)
  )
    return;
  const lens = world.get(camera, DepthOfField);
  if (!lens.enabled || lens.maxBlurRadius === 0) return;
  if (qualityLevel(tier) < lens.minQuality) return "tier";
  if (projection.kind === "orthographic") return "orthographic";
  const { focusDistance, aperture, sensorHeight, maxBlurRadius } = lens;
  const invalid = (field: string, expected: string) => {
    throw new Error(`[render] camera ${camera}: DepthOfField.${field} must be ${expected}`);
  };
  if (!(aperture > 0 && Number.isFinite(aperture))) invalid("aperture", "finite and positive");
  if (!(sensorHeight > 0 && Number.isFinite(sensorHeight)))
    invalid("sensorHeight", "finite and positive");
  if (!(maxBlurRadius > 0 && Number.isFinite(maxBlurRadius)))
    invalid("maxBlurRadius", "finite and nonnegative");
  const sensor = sensorHeight / 1000;
  const focal = sensor / projectionSpan3D(projection, 1);
  if (!(focusDistance > focal && Number.isFinite(focusDistance)))
    invalid("focusDistance", "finite and beyond the lens focal length");
  const cocScale =
    (pixelHeight * focal * focal) / (2 * sensor * aperture * (focusDistance - focal));
  return { near: projection.near, far: projection.far, focusDistance, cocScale, maxBlurRadius };
}

function spatialBloom(pass: PostPass<"bloom"> | undefined, hdr: boolean, camera: number) {
  if (!pass || hdr) return pass;
  if (pass.requireHdr)
    throw new Error(
      `[render] camera ${camera}: Bloom.requireHdr cannot run on a linear RGBA8 profile (hdrUnavailable)`,
    );
  if (pass.threshold < 1) return pass;
  if (pass.ldrThreshold === -1) return;
  if (!(pass.ldrThreshold >= 0 && pass.ldrThreshold < 1))
    throw new Error(`[render] camera ${camera}: Bloom.ldrThreshold must be -1 or in [0, 1)`);
  return { ...pass, threshold: pass.ldrThreshold };
}

/** Resolve the same camera settings for a screen view or a physical texture destination. */
export function spatialCameraPost(
  world: World,
  view: View3D,
  tier: QualityTier,
  pixelHeight: number,
  hdr: boolean,
  activePasses?: readonly PostPass[],
): SpatialCameraPost {
  const owner = worldOfCamera(view, world);
  const passes = activePasses ?? postChain(owner, view.camera, tier);
  const lens = lensFor(owner, view, tier, pixelHeight);
  const color = passes.find((pass) => pass.kind === "color");
  const vignette = passes.find((pass) => pass.kind === "vignette");
  const bloom = passes.find((pass) => pass.kind === "bloom");
  return {
    scene: passes.some((pass) => pass.kind === "shader" && pass.stage === "scene")
      ? passes.filter(
          (pass): pass is PostPass<"shader"> => pass.kind === "shader" && pass.stage === "scene",
        )
      : undefined,
    dof: typeof lens === "object" ? lens : undefined,
    bloom: spatialBloom(bloom, hdr, view.camera),
    color,
    vignette,
    vignetteFirst: !!vignette && !!color && vignette.order < color.order,
  };
}

/** Environment exposure is a multiplier and color adjustment is measured in stops. */
export function spatialExposure(
  view: View3D,
  color: PostPass<"color"> | undefined,
  exposure: number,
  hasEnvironmentCurve: boolean,
): number {
  if (!color) return exposure;
  if (hasEnvironmentCurve && color.tonemap !== Tonemap.None)
    throw new Error(
      `[render] camera ${view.camera}: Environment3D.toneMapping conflicts with ColorAdjust.tonemap`,
    );
  return exposure * 2 ** color.exposure;
}

type EffectKind = PostKind | "dof" | "lut";
type SkipReason = "tier" | "orthographic" | "depth" | "hdr" | "loading" | "backend";
type EffectDiagnostic =
  | { readonly kind: EffectKind; readonly status: "applied" }
  | { readonly kind: EffectKind; readonly status: "skipped"; readonly reason: SkipReason };

interface SpatialQuality {
  readonly tier: QualityTier;
  readonly hdr: boolean;
  readonly samples: number;
  readonly requestedAA: SpatialAA;
}

export interface SpatialQualityDiagnostic extends SpatialQuality {
  readonly hdrUnavailable?: true;
  readonly aa: "off" | "msaa" | "fxaa" | "smaa";
  readonly effects: readonly EffectDiagnostic[];
}

interface SpatialAdmission extends SpatialQuality {
  readonly depth: boolean;
  readonly lutReady: boolean;
  readonly skips?: Partial<Record<PostKind, "loading" | "backend">>;
}

/** Capture a refreshed view using the backend's actual attachment and binding decisions. */
export function spatialQualityDiagnostic(
  world: World,
  view: View3D,
  { tier, hdr, samples, requestedAA, depth, lutReady, skips }: SpatialAdmission,
): SpatialQualityDiagnostic {
  const owner = worldOfCamera(view, world);
  const effects: EffectDiagnostic[] = [];
  function record(kind: EffectKind, reason?: SkipReason) {
    effects.push(reason ? { kind, status: "skipped", reason } : { kind, status: "applied" });
  }
  const lens = lensFor(owner, view, tier, view.viewport.height);
  if (lens) record("dof", typeof lens === "string" ? lens : depth ? undefined : "depth");
  const level = qualityLevel(tier);
  const passes = postEffects(owner, view.camera);
  const bloom = passes.find((pass) => pass.kind === "bloom");
  if (bloom?.enabled && !isIdle(bloom)) {
    const reason =
      level < bloom.minQuality
        ? "tier"
        : !spatialBloom(bloom, hdr, view.camera)
          ? "hdr"
          : skips?.bloom;
    record("bloom", reason);
  }
  for (const pass of passes) {
    if (pass.kind === "bloom" || !pass.enabled || isIdle(pass)) continue;
    const reason = level < pass.minQuality ? "tier" : skips?.[pass.kind];
    if (pass.kind === "color") {
      if (hasColorAdjustment(pass)) record("color", reason);
      if (pass.lut && pass.lutStrength > 0)
        record("lut", reason ?? (lutReady ? undefined : "loading"));
    } else {
      record(pass.kind, reason);
    }
  }
  const aa = resolveSpatialAA(requestedAA, tier, samples) ?? (samples > 1 ? "msaa" : "off");
  return {
    tier,
    hdr,
    ...(!hdr && { hdrUnavailable: true as const }),
    samples,
    requestedAA,
    aa,
    effects,
  };
}
