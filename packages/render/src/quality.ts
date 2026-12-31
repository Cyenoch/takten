/** Decides light buffer size, shadow filtering, bloom size and which post effects run. */
export type QualityTier = "low" | "medium" | "high";

/** Per spatial view. Each point light uses six faces and one local shadow slot. */
export const spatialLightLimits = {
  low: { lights: 4, areaLights: 0, localShadows: 0, spotSize: 0, pointSize: 0, cascades: 1 },
  medium: { lights: 8, areaLights: 4, localShadows: 2, spotSize: 512, pointSize: 0, cascades: 2 },
  high: { lights: 16, areaLights: 8, localShadows: 4, spotSize: 1024, pointSize: 512, cascades: 4 },
} as const;

/** Local light capacity for both clustered shading and its all-lights reference. */
export const clusteredLightLimits = { low: 4, medium: 64, high: 256 } as const;

/** Required occluders have first claim on the same local shadow slots. */
export const requiredShadowLimits = {
  low: { localShadows: 1, spotSize: 256, pointSize: 128 },
  medium: { localShadows: 2, spotSize: 512, pointSize: 256 },
  high: { localShadows: 4, spotSize: 1024, pointSize: 512 },
} as const;

/** Contact taps per ray and GTAO steps per side of each half-resolution slice. */
export const spatialOcclusionLimits = {
  low: { taps: 0, slices: 0, steps: 0 },
  medium: { taps: 6, slices: 1, steps: 4 },
  high: { taps: 8, slices: 2, steps: 6 },
} as const;

/** Per renderer, except for rolling history which is allocated once per controlled play. */
export const effectLimits = {
  low: {
    instances: 256,
    batches: 32,
    triangles: 16_384,
    lights: 2,
    trailPoints: 16_384,
    scenePasses: 2,
    programBytes: 8 * 1024 * 1024,
    workPerTick: 262_144,
    history: { seconds: 2, bytes: 256 * 1024, samples: 256 },
  },
  medium: {
    instances: 512,
    batches: 64,
    triangles: 65_536,
    lights: 4,
    trailPoints: 65_536,
    scenePasses: 4,
    programBytes: 24 * 1024 * 1024,
    workPerTick: 1_048_576,
    history: { seconds: 4, bytes: 512 * 1024, samples: 512 },
  },
  high: {
    instances: 1024,
    batches: 128,
    triangles: 262_144,
    lights: 8,
    trailPoints: 262_144,
    scenePasses: 8,
    programBytes: 64 * 1024 * 1024,
    workPerTick: 4_194_304,
    history: { seconds: 8, bytes: 1024 * 1024, samples: 1024 },
  },
} as const;

/** Same order as the `minQuality` fields of the post effects. */
export const Quality = { Low: 0, Medium: 1, High: 2 } as const;

export const qualityLevel = (tier: QualityTier): number =>
  tier === "low" ? Quality.Low : tier === "medium" ? Quality.Medium : Quality.High;

export interface GpuCaps {
  /** The active spatial device stores the near plane at one in floating-point depth. */
  readonly reversedZ: boolean;
  readonly maxTextureImageUnits: number;
  readonly maxTextureSize: number;
  readonly float32Filterable: boolean;
  readonly parallelShaderCompile: boolean;
  readonly timestampQuery: boolean;
  readonly drawBuffersIndexed: boolean;
  readonly multiDraw: boolean;
  readonly depthStencilTexture: boolean;
  /** A phone or tablet: many pixels, little memory bandwidth. */
  readonly mobile: boolean;
  /** Can draw into and blend 16-bit float textures. */
  readonly halfFloatTargets: boolean;
  /** Maximum sampler request. WebGPU can clamp this further in the driver. */
  readonly maxAnisotropy: number;
}

export const spatialShading = {
  low: { deblock: false, specularAaVariance: 0, specularAaThreshold: 0 },
  medium: { deblock: true, specularAaVariance: 0.15, specularAaThreshold: 0.18 },
  high: { deblock: true, specularAaVariance: 0.2, specularAaThreshold: 0.2 },
} as const;

const anisotropyLimits = { low: 1, medium: 4, high: 8 } as const;

/** Zero uses the tier default. A surface may lower the limit, including disabling it at one. */
export function spatialAnisotropy(
  tier: QualityTier,
  caps: Pick<GpuCaps, "maxAnisotropy">,
  requested = 0,
): number {
  const limit = anisotropyLimits[tier];
  return Math.min(limit, caps.maxAnisotropy, requested || limit);
}

/** Phones start low whatever they claim to support; a game that measured its frame time can raise it. */
export function pickQuality(caps: Pick<GpuCaps, "mobile" | "halfFloatTargets">): QualityTier {
  if (caps.mobile) return "low";
  return caps.halfFloatTargets ? "high" : "medium";
}

/** Resolved color/precision profile for a quality tier given hardware half-float capability. */
export interface QualityRenderProfile {
  /** Precision of scene and post buffers, including linear spatial highlights before grading. */
  readonly hdrFormat: "rgba8unorm" | "rgba16float";
  /** Target format for Bloom mip chain (Tier 0 forces `rgba8unorm` even when half-float exists). */
  readonly bloomFormat: "rgba8unorm" | "rgba16float";
  /** Target format for 2D light buffer (Tier 0 forces `rgba8unorm` even when half-float exists). */
  readonly lightFormat: "rgba8unorm" | "rgba16float";
  /** True when the full scene can retain linear HDR until the display transfer. */
  readonly linearHdr: boolean;
  /** True when 8-bit LDR targets need +-0.5/255 dithering to suppress banding. */
  readonly dither: boolean;
}

/** Returns the target precision, linear HDR, and dithering policy for `tier` and `halfFloatTargets`. */
export function qualityRenderProfile(
  tier: QualityTier,
  halfFloatTargets: boolean,
  view: "2d" | "3d" = "2d",
): QualityRenderProfile {
  if (tier === "low" || !halfFloatTargets) {
    return {
      hdrFormat: "rgba8unorm",
      bloomFormat: "rgba8unorm",
      lightFormat: "rgba8unorm",
      linearHdr: false,
      dither: true,
    };
  }
  // Spatial lighting and Bloom add radiance before the camera applies exposure.
  // An 8-bit intermediate would clamp highlights even with a half-float Bloom chain.
  if (tier === "medium" && view === "2d") {
    return {
      hdrFormat: "rgba8unorm",
      bloomFormat: "rgba16float",
      lightFormat: "rgba16float",
      linearHdr: false,
      dither: false,
    };
  }
  return {
    hdrFormat: "rgba16float",
    bloomFormat: "rgba16float",
    lightFormat: "rgba16float",
    linearHdr: true,
    dither: false,
  };
}
