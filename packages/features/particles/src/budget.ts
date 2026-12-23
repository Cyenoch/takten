import type { QualityTier } from "@takten/render";

/** What gives way first when there are too many particles: `ambient`, then `secondary`. */
export type ParticlePriority = "impact" | "secondary" | "ambient";

/** Share of the budget a priority may fill; the rest stays free for the ones above it. */
const CEILING: Readonly<Record<ParticlePriority, number>> = {
  ambient: 0.6,
  secondary: 0.85,
  impact: 1,
};

/** Most presentation particles alive at once on each quality tier. */
export type ParticleBudgets = Readonly<Record<QualityTier, number>>;

export const DEFAULT_BUDGETS: ParticleBudgets = { low: 600, medium: 1200, high: 2500 };

/**
 * Counts the presentation particles of a frame against the budget of the quality tier. It never removes living
 * particles: what does not fit is not emitted.
 */
export class ParticleBudget {
  private alive = 0;
  private limit: number;

  constructor(private readonly budgets: ParticleBudgets) {
    this.limit = budgets.high;
  }

  /** At the start of a frame, with the particles alive now. */
  begin(tier: QualityTier, alive: number): void {
    this.limit = this.budgets[tier];
    this.alive = alive;
  }

  remaining(priority: ParticlePriority): number {
    return Math.max(0, Math.floor(this.limit * CEILING[priority]) - this.alive);
  }

  /** Counts one particle, or says there is no room for it. */
  take(priority: ParticlePriority): boolean {
    if (this.remaining(priority) < 1) return false;
    this.alive++;
    return true;
  }

  /** A death can fund its child or a later birth in the same frame. */
  readonly release = (count = 1): void => {
    this.alive -= count;
  };
}
