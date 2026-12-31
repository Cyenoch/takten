import { effectLimits, type QualityTier } from "@takten/render";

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
  private trailLimit = effectLimits.high.trailPoints as number;
  trailPoints = 0;
  private rejectedParticles = 0;
  private rejectedTrails = 0;
  private programBytes = 0;
  private workPerTick = 0;

  constructor(
    private readonly budgets: ParticleBudgets,
    private readonly quality: () => QualityTier = () => "high",
    private readonly spatial: { instances: number } = { instances: 0 },
  ) {
    this.limit = budgets.high;
  }

  /** Shared by every scene, including plays that start before the first frame. */
  reserveProgram(id: string, bytes: number, work: number) {
    const tier = this.quality();
    const limits = effectLimits[tier];
    if (bytes && this.programBytes + bytes > limits.programBytes)
      throw new RangeError(id + ": " + tier + " program bytes exceed " + limits.programBytes);
    if (work && this.workPerTick + work > limits.workPerTick)
      throw new RangeError(
        id + ": " + tier + " pass work exceeds " + limits.workPerTick + " visits per tick",
      );
    this.programBytes += bytes;
    this.workPerTick += work;
    return () => {
      this.programBytes -= bytes;
      this.workPerTick -= work;
    };
  }

  /** At the start of a frame, with the particles alive now. */
  begin(tier: QualityTier, alive: number, trailPoints: number): void {
    this.trailLimit = effectLimits[tier].trailPoints;
    this.trailPoints = trailPoints;
    this.limit = this.budgets[tier];
    this.alive = alive;
  }

  get usedParticles(): number {
    return this.alive;
  }

  get particleCapacity(): number {
    return this.limit;
  }

  get particleRejections(): number {
    return this.rejectedParticles;
  }

  get trailCapacity(): number {
    return this.trailLimit;
  }

  get trailRejections(): number {
    return this.rejectedTrails;
  }

  /** Records particles shed before emission (e.g. a lower-priority burst refused by admission). */
  rejectParticles(count: number): void {
    if (count > 0) this.rejectedParticles += count;
  }

  takeTrail(priority: ParticlePriority, points: number) {
    if (this.trailPoints + points > this.trailLimit * CEILING[priority]) {
      this.rejectedTrails += points;
      return false;
    }
    this.trailPoints += points;
    return true;
  }

  remaining(priority: ParticlePriority): number {
    return Math.max(0, Math.floor(this.limit * CEILING[priority]) - this.alive);
  }

  reserve(priority: ParticlePriority, requested: number): number {
    const admitted = Math.min(requested, this.remaining(priority));
    const dropped = requested - admitted;
    if (dropped > 0) this.rejectedParticles += dropped;
    this.alive += admitted;
    return admitted;
  }

  /** Counts one particle, or says there is no room for it. */
  take(priority: ParticlePriority): boolean {
    return this.reserve(priority, 1) === 1;
  }

  get spatialRemaining() {
    return Math.max(0, effectLimits[this.quality()].instances - this.spatial.instances);
  }

  takeSpatial(priority: ParticlePriority) {
    if (!this.spatialRemaining || !this.take(priority)) return false;
    this.spatial.instances++;
    return true;
  }

  releaseSpatial(count: number) {
    this.spatial.instances -= count;
  }

  /** A death can fund its child or a later birth in the same frame. */
  readonly release = (count = 1): void => {
    this.alive -= count;
  };
}
