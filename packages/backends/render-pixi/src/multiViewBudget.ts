import type { QualityTier } from "@takten/render";

/** Policy controlling dynamic GPU budget clamping across multi-view split-screen frames. */
export type MultiViewBudgetMode = "auto" | "enabled" | "disabled";

export interface MultiViewBudgetInput {
  readonly activeViewCount: number;
  readonly requestedPixelRatio: number;
  readonly quality: QualityTier;
  readonly mobile: boolean;
  readonly mode?: MultiViewBudgetMode;
}

export interface MultiViewBudget {
  readonly clamped: boolean;
  readonly effectivePixelRatio: number;
  readonly maxPixelRatio: number | undefined;
  readonly suppressBackdropBlur: boolean;
}

/**
 * Computes effective DPR and fullscreen backdrop-blur suppression for multi-view frames.
 * Single-view (`activeViewCount <= 1`) and high-tier desktop / `"disabled"` paths remain unclamped.
 */
export function resolveMultiViewBudget(input: MultiViewBudgetInput): MultiViewBudget {
  const { activeViewCount, requestedPixelRatio, quality, mobile, mode = "auto" } = input;
  if (!Number.isInteger(activeViewCount) || activeViewCount < 0) {
    throw new Error(
      `[render-pixi] multiViewBudget activeViewCount must be a non-negative integer, got ${String(activeViewCount)}`,
    );
  }
  if (!Number.isFinite(requestedPixelRatio) || !(requestedPixelRatio > 0)) {
    throw new Error(
      `[render-pixi] multiViewBudget requestedPixelRatio must be finite and > 0, got ${String(requestedPixelRatio)}`,
    );
  }
  if (mode !== "auto" && mode !== "enabled" && mode !== "disabled") {
    throw new Error(
      `[render-pixi] multiViewBudget mode must be "auto", "enabled", or "disabled", got ${String(mode)}`,
    );
  }

  if (activeViewCount <= 1 || mode === "disabled") {
    return {
      clamped: false,
      effectivePixelRatio: requestedPixelRatio,
      maxPixelRatio: undefined,
      suppressBackdropBlur: false,
    };
  }

  const shouldClamp = mode === "enabled" || mobile || quality !== "high";
  if (!shouldClamp) {
    return {
      clamped: false,
      effectivePixelRatio: requestedPixelRatio,
      maxPixelRatio: undefined,
      suppressBackdropBlur: false,
    };
  }

  const maxPixelRatio = activeViewCount >= 4 ? 1.25 : 1.5;
  return {
    clamped: true,
    effectivePixelRatio: Math.min(requestedPixelRatio, maxPixelRatio),
    maxPixelRatio,
    suppressBackdropBlur: true,
  };
}
