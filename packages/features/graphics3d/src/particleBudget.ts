import type { App } from "@takten/core";
import { effectLimits, Render, type ParticleOutputDiagnostic } from "@takten/render";
import { particleBindings3D, type ParticleBinding3D, type ParticleRows3D } from "./particles";

type Light = Extract<ParticleBinding3D, { kind: "light" }>;
type Trail = Extract<ParticleBinding3D, { kind: "strip" | "ribbon" }>;
type Solid = Exclude<ParticleBinding3D, Light | Trail>;

const priorities = { impact: 0, secondary: 1, ambient: 2 };
function rank(binding: ParticleBinding3D) {
  return priorities[
    binding.kind === "strip" ? "secondary" : (binding.particles.priority ?? "secondary")
  ];
}

/** Cover the full age range when only part of an emitter fits. */
export function particleSourceRow(slot: number, count: number, total: number) {
  return count === total ? slot : Math.floor(((slot + 0.5) * total) / count);
}

/** Reserve resources per play, before any camera culls or sorts its own geometry. */
export class ParticleBudget3D {
  private readonly sources = new Set<ParticleRows3D>();
  private readonly layers: ParticleOutputDiagnostic[] = [];
  private limits: (typeof effectLimits)[keyof typeof effectLimits] = effectLimits.low;
  private drawables = 0;
  private triangles = 0;
  private points = 0;
  private lights = 0;
  private trailPoints = 0;
  private measure = false;

  begin(app: App, measure: boolean) {
    const { quality, effectUsage } = app.get(Render);
    const limits = (this.limits = effectLimits[quality]);
    this.triangles = Math.max(0, limits.triangles - effectUsage.triangles);
    this.drawables = Math.max(0, limits.drawables - effectUsage.drawables);
    this.points = Math.max(0, limits.trailPoints - effectUsage.trailPoints);
    this.lights = this.trailPoints = this.layers.length = 0;
    this.sources.clear();
    this.measure = measure;
    return Array.from(particleBindings3D(app)).sort((a, b) => rank(a) - rank(b));
  }

  light(binding: Light) {
    const remaining = this.limits.lights - this.lights;
    const count = Math.min(remaining, binding.limit, binding.particles.count);
    this.record(binding, count, binding.limit <= remaining ? "limit" : "lights");
    this.lights += count;
    return count;
  }

  /** The renderer supplies its real batching cost and reports absent beam endpoints. */
  geometry(binding: Solid, batched: boolean, cost: number, draw: (count: number) => number) {
    const requested = binding.particles.count;
    const room = batched && this.drawables ? requested : this.drawables;
    const cap =
      !batched && binding.kind !== "beam" && binding.drawableShare !== undefined
        ? Math.max(1, Math.floor(this.limits.drawables * binding.drawableShare))
        : requested;
    const count = Math.min(cap, requested, room, Math.floor(this.triangles / cost));
    const admitted = count ? draw(count) : 0;
    this.record(
      binding,
      admitted,
      admitted < count
        ? "endpoints"
        : count === cap
          ? "limit"
          : count < room
            ? "triangles"
            : "drawables",
    );
    this.triangles -= cost * admitted;
    this.drawables -= batched ? Number(admitted > 0) : admitted;
  }

  /** Return the newest suffix that fits. Broken runs can submit fewer triangles. */
  trail(binding: Trail, requested: number) {
    const maxPoints = Math.floor(this.triangles / 2) + 1;
    const count = this.drawables ? Math.min(requested, this.points, maxPoints) : 0;
    this.record(
      binding,
      count < 2 ? 0 : count,
      requested < 2
        ? "endpoints"
        : !this.drawables
          ? "drawables"
          : this.points <= maxPoints
            ? "trailPoints"
            : "triangles",
    );
    if (count < 2) return 0;
    this.points -= count;
    this.trailPoints += count;
    return count;
  }

  submitTrail(triangles: number) {
    if (triangles) this.drawables--;
    this.triangles -= triangles;
  }

  private record(
    binding: ParticleBinding3D,
    admitted: number,
    reason: NonNullable<ParticleOutputDiagnostic["reason"]>,
  ) {
    if (!this.measure) return;
    const rows = binding.kind === "strip" ? undefined : binding.particles;
    const requested = binding.kind === "strip" ? binding.points.length : binding.particles.count;
    if (rows) this.sources.add(rows);
    this.layers.push({
      layer: binding.layer ?? 0,
      ...(rows?.emitter && { emitter: rows.emitter }),
      kind: binding.kind,
      requested,
      admitted,
      ...(admitted < requested && { reason }),
    });
  }

  report() {
    let particles = 0;
    for (const rows of this.sources) particles += rows.count;
    return {
      particles,
      lights: this.lights,
      trailPoints: this.trailPoints,
      layers: this.layers.slice(),
    };
  }
}
