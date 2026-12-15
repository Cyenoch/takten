/** Decides light buffer size, shadow filtering, bloom size and which post effects run. */
export type QualityTier = "low" | "medium" | "high";

/** Same order as the `minQuality` fields of the post effects. */
export const Quality = { Low: 0, Medium: 1, High: 2 } as const;

export const qualityLevel = (tier: QualityTier): number =>
  tier === "low" ? Quality.Low : tier === "medium" ? Quality.Medium : Quality.High;

export interface GpuCaps {
  /** A phone or tablet: many pixels, little memory bandwidth. */
  readonly mobile: boolean;
  /** Can draw into and blend 16-bit float textures. */
  readonly halfFloatTargets: boolean;
}

/** Phones start low whatever they claim to support; a game that measured its frame time can raise it. */
export function pickQuality(caps: GpuCaps): QualityTier {
  if (caps.mobile) return "low";
  return caps.halfFloatTargets ? "high" : "medium";
}

/** Resolved color/precision profile for a quality tier given hardware half-float capability. */
export interface QualityRenderProfile {
  /** Target format for scene/post buffers (`rgba16float` only in Tier 2 with half-float support). */
  readonly hdrFormat: "rgba8unorm" | "rgba16float";
  /** Target format for Bloom mip chain (Tier 0 forces `rgba8unorm` even when half-float exists). */
  readonly bloomFormat: "rgba8unorm" | "rgba16float";
  /** Target format for 2D light buffer (Tier 0 forces `rgba8unorm` even when half-float exists). */
  readonly lightFormat: "rgba8unorm" | "rgba16float";
  /** True on Tier 2 (`high`) with half-float targets: runs linear HDR + single Linear->sRGB encode. */
  readonly linearHdr: boolean;
  /** True when 8-bit LDR targets need +-0.5/255 dithering to suppress banding. */
  readonly dither: boolean;
}

/** Returns the target precision, linear HDR, and dithering policy for `tier` and `halfFloatTargets`. */
export function qualityRenderProfile(
  tier: QualityTier,
  halfFloatTargets: boolean,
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
  if (tier === "medium") {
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
