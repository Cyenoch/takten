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
  private batches = 0;
  private instances = 0;
  private readonly admitted = new Map<ParticleRows3D, number>();
  get availableBatches() {
    return this.batches;
  }
  private triangles = 0;
  private points = 0;
  private lights = 0;
  private trailPoints = 0;
  private measure = false;

  begin(app: App, measure: boolean, scratch?: readonly ParticleBinding3D[]) {
    const { quality, effectUsage: live } = app.get(Render);
    const effectUsage = scratch ? { triangles: 0, batches: 0, instances: 0, trailPoints: 0 } : live;
    const limits = (this.limits = effectLimits[quality]);
    this.triangles = Math.max(0, limits.triangles - effectUsage.triangles);
    this.batches = Math.max(0, limits.batches - effectUsage.batches);
    this.instances = Math.max(0, limits.instances - effectUsage.instances);
    this.admitted.clear();
    this.points = Math.max(0, limits.trailPoints - effectUsage.trailPoints);
    this.lights = this.trailPoints = this.layers.length = 0;
    this.sources.clear();
    this.measure = measure;
    return Array.from(scratch ?? particleBindings3D(app)).sort((a, b) => rank(a) - rank(b));
  }

  light(binding: Light) {
    const remaining = this.limits.lights - this.lights;
    const count = Math.min(remaining, binding.limit, binding.particles.count);
    this.record(binding, count, binding.limit <= remaining ? "limit" : "lights");
    this.lights += count;
    return count;
  }

  /** The renderer supplies its real batching cost and reports absent beam endpoints. */
  geometry(
    binding: Solid,
    batched: boolean,
    cost: number,
    draw: (count: number) => number,
    sorted = false,
  ) {
    const rows = binding.particles;
    const used = this.admitted.get(rows) ?? 0;
    const copies = rows.reservedInstances ? Infinity : used + this.instances;
    const triangles = Math.floor(this.triangles / cost);
    const room = batched && this.batches ? rows.count : this.batches;
    const count = Math.min(room, rows.count, copies, triangles);
    const admitted = count ? draw(count) : 0;
    this.record(
      binding,
      admitted,
      admitted < count
        ? "endpoints"
        : count === copies
          ? "instances"
          : count === triangles
            ? "triangles"
            : "batches",
    );
    if (!rows.reservedInstances && admitted > used) {
      this.admitted.set(rows, admitted);
      this.instances -= admitted - used;
    }
    this.triangles -= cost * admitted;
    // A transparent run can merge across emitters, or split at a glass surface.
    if (!sorted) this.batches -= batched ? Number(admitted > 0) : admitted;
  }

  /** Return the newest suffix that fits. Broken runs can submit fewer triangles. */
  trail(binding: Trail, requested: number) {
    const maxPoints = Math.floor(this.triangles / 2) + 1;
    const cap = binding.kind === "ribbon" ? (binding.maxPoints ?? requested) : requested;
    const count = this.batches ? Math.min(cap, requested, this.points, maxPoints) : 0;
    this.record(
      binding,
      count < 2 ? 0 : count,
      requested < 2
        ? "endpoints"
        : !this.batches
          ? "batches"
          : count === cap
            ? "limit"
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
    if (triangles) this.batches--;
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
