import type { QualityTier, ResolutionPolicy } from "@takten/render";

const defaults: Record<QualityTier, ResolutionPolicy> = {
  low: { mode: "fixed", scale: 1, maxDpr: 1, maxPixels: 1_000_000 },
  medium: { mode: "fixed", scale: 1, maxDpr: 1.5, maxPixels: 2_100_000 },
  high: { mode: "fixed", scale: 1, maxDpr: 2, maxPixels: 4_200_000 },
};

export function worldRatio(
  width: number,
  height: number,
  dpr: number,
  edge: number,
  tier: QualityTier,
  controller?: ViewResolution,
) {
  const limits = controller?.policy ?? defaults[tier];
  return (
    Math.min(
      dpr,
      limits.maxDpr,
      edge / Math.max(width, height),
      Math.sqrt(limits.maxPixels / (width * height)),
    ) * (controller?.scale ?? 1)
  );
}

/** Adapt only from completed display samples. Apply a change on the next refresh. */
export class ViewResolution {
  scale: number;
  private streak = 0;
  private cooldown = 0;
  private last?: number;
  constructor(readonly policy: ResolutionPolicy) {
    const { maxDpr, maxPixels } = policy;
    if (!(
      Number.isFinite(maxDpr) &&
      maxDpr > 0 &&
      Number.isSafeInteger(maxPixels) &&
      maxPixels > 0
    ))
      throw new Error(
        "[render] resolution requires a positive maxDpr and an integer maxPixels > 0",
      );
    const min = policy.mode === "fixed" ? policy.scale : policy.minScale;
    const max = policy.mode === "fixed" ? policy.scale : policy.maxScale;
    if (!(min > 0 && min <= max && max <= 1))
      throw new Error("[render] resolution scales must be ordered in (0, 1]");
    if (policy.mode === "adaptive" && !(policy.targetMs > 0 && Number.isFinite(policy.targetMs)))
      throw new Error("[render] resolution.targetMs must be finite and positive");
    this.scale = max;
  }
  samples(phase: import("@takten/core").AppExecutionPhase, hidden: boolean, focused: boolean) {
    return this.policy.mode === "adaptive" && phase === "playing" && !hidden && focused;
  }
  complete(ms: number) {
    this.last = ms;
  }
  advance() {
    const ms = this.last;
    this.last = undefined;
    const policy = this.policy;
    if (ms === undefined || policy.mode !== "adaptive") return;
    if (this.cooldown) {
      this.cooldown--;
      return;
    }
    if (ms > 1.1 * policy.targetMs) this.streak = Math.max(this.streak, 0) + 1;
    else if (ms < 0.8 * policy.targetMs) this.streak = Math.min(this.streak, 0) - 1;
    else this.streak = 0;
    if (this.streak !== 8 && this.streak !== -60) return;
    const next = Math.max(
      policy.minScale,
      Math.min(policy.maxScale, this.scale - Math.sign(this.streak) / 16),
    );
    this.streak = 0;
    if (this.scale !== next) this.cooldown = 30;
    this.scale = next;
  }
}
