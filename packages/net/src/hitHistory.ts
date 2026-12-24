import { rayCapsuleDistance3D, v2, type Vec3 } from "@takten/math";
import type { ViewTime } from "./hitTime";

export interface CapsulePose {
  readonly id: number;
  readonly life: number;
  readonly jump: number;
  readonly alive: boolean;
  readonly center: Readonly<Vec3>;
  readonly radius: number;
  readonly halfHeight: number;
}

export interface LagCompensation {
  /** Commit all actors at a successful boundary, in increasing tick order. */
  record(tick: number, actors: readonly CapsulePose[]): void;
  /** An empty committed column is distinct from a gap during replay. */
  has(tick: number): boolean;
  /** Borrow each living pose only for the duration of visit, in ascending network ID order. */
  sample(tick: number, fraction: number, visit: (pose: CapsulePose) => void): void;
  reset(): void;
}

export interface HitRay {
  readonly origin: Readonly<Vec3>;
  readonly direction: Readonly<Vec3>;
  readonly metres: number;
  readonly shooter: number;
  readonly coverDistance: number | undefined;
  /** Recheck current identity, life and game rules independently of replication. */
  readonly eligible: (pose: CapsulePose) => boolean;
}

export interface CapsuleHit {
  readonly id: number;
  readonly life: number;
  readonly distance: number;
}

/** Use one approved view per action and the actual committed cover distance per ray. */
export function firstCapsuleHit(
  history: LagCompensation,
  view: ViewTime,
  ray: HitRay,
): CapsuleHit | undefined {
  let best: CapsuleHit | undefined;
  history.sample(view.tick, view.fraction, (pose) => {
    if (pose.id === ray.shooter) return;
    const distance = rayCapsuleDistance3D(
      ray.origin,
      ray.direction,
      ray.metres,
      pose.center,
      pose.radius,
      pose.halfHeight,
    );
    if (
      distance === undefined ||
      (ray.coverDistance !== undefined && distance >= ray.coverDistance) ||
      !ray.eligible(pose)
    )
      return;
    if (!best || distance < best.distance || (distance === best.distance && pose.id < best.id)) {
      best = { id: pose.id, life: pose.life, distance };
    }
  });
  return best;
}

const depth = 16;

function column(capacity: number) {
  return {
    tick: -1,
    count: 0,
    id: new Uint32Array(capacity),
    life: new Uint32Array(capacity),
    jump: new Uint32Array(capacity),
    x: new Float32Array(capacity),
    y: new Float32Array(capacity),
    z: new Float32Array(capacity),
    radius: new Float32Array(capacity),
    halfHeight: new Float32Array(capacity),
  };
}

function uint32(value: number) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function byId(a: CapsulePose, b: CapsulePose) {
  return a.id - b.id;
}

/** One room timeline. Store living rows densely so life and jump retain all 32 bits. */
export function createHitHistory(maxActors: number): LagCompensation {
  if (!Number.isSafeInteger(maxActors) || maxActors <= 0) {
    throw new RangeError("[net] hit history capacity must be a positive integer");
  }
  const columns = Array.from({ length: depth }, () => column(maxActors));
  let staging = column(maxActors);
  const ordered: CapsulePose[] = [];
  let next = 0;

  function find(tick: number) {
    if (tick < 0) return;
    for (const entry of columns) if (entry.tick === tick) return entry;
    return undefined;
  }

  function stage(tick: number, actors: readonly CapsulePose[]) {
    for (const actor of actors) ordered.push(actor);
    ordered.sort(byId);
    staging.count = 0;
    let previous = -1;
    for (const actor of ordered) {
      const { id, life, jump, center, radius, halfHeight } = actor;
      if (!uint32(id)) throw new RangeError(`[net] tick ${tick}: invalid actor id ${id}`);
      if (previous === id) throw new Error(`[net] tick ${tick}: duplicate actor ${id}`);
      previous = id;
      if (!uint32(life)) throw new RangeError(`[net] tick ${tick}, actor ${id}: invalid life`);
      if (!uint32(jump)) throw new RangeError(`[net] tick ${tick}, actor ${id}: invalid jump`);
      if (!actor.alive) continue;
      const row = staging.count++;
      staging.id[row] = id;
      staging.life[row] = life;
      staging.jump[row] = jump;
      staging.x[row] = center.x;
      staging.y[row] = center.y;
      staging.z[row] = center.z;
      staging.radius[row] = radius;
      staging.halfHeight[row] = halfHeight;
      if (
        !Number.isFinite(staging.x[row]) ||
        !Number.isFinite(staging.y[row]) ||
        !Number.isFinite(staging.z[row])
      ) {
        throw new RangeError(`[net] tick ${tick}, actor ${id}: invalid center`);
      }
      if (!(staging.radius[row]! > 0) || !Number.isFinite(staging.radius[row])) {
        throw new RangeError(`[net] tick ${tick}, actor ${id}: invalid radius`);
      }
      if (
        halfHeight < 0 ||
        !Number.isFinite(staging.halfHeight[row]) ||
        (halfHeight > 0 && !staging.halfHeight[row])
      ) {
        throw new RangeError(`[net] tick ${tick}, actor ${id}: invalid halfHeight`);
      }
    }
    staging.tick = tick;
  }

  return {
    record(tick, actors) {
      if (!Number.isSafeInteger(tick) || tick <= columns[(next + depth - 1) % depth]!.tick) {
        throw new RangeError(
          `[net] expected an increasing nonnegative hit history tick, got ${tick}`,
        );
      }
      if (actors.length > maxActors) {
        throw new RangeError(
          `[net] tick ${tick}: ${actors.length} actors exceed history capacity ${maxActors}`,
        );
      }
      try {
        stage(tick, actors);
      } finally {
        ordered.length = 0;
      }
      const retired = columns[next]!;
      columns[next] = staging;
      staging = retired;
      next = (next + 1) % depth;
    },
    has(tick) {
      return find(tick) !== undefined;
    },
    sample(tick, fraction, visit) {
      if (!Number.isInteger(fraction) || fraction < 0 || fraction > 255) {
        throw new RangeError(`[net] expected an integer fraction from 0 to 255, got ${fraction}`);
      }
      const left = find(tick);
      const right = fraction === 0 ? left : find(tick + 1);
      if (!left || !right) return;
      const alpha = fraction / 256;
      const center = { x: 0, y: 0, z: 0 };
      const pose = { id: 0, life: 0, jump: 0, alive: true, center, radius: 0, halfHeight: 0 };
      // Merge the two sorted columns. Reusing a row never joins two identities.
      let j = 0;
      for (let i = 0; i < left.count; i++) {
        const id = left.id[i]!;
        while (j < right.count && right.id[j]! < id) j++;
        if (j === right.count) break;
        if (right.id[j] !== id || left.life[i] !== right.life[j] || left.jump[i] !== right.jump[j])
          continue;
        pose.id = id;
        pose.life = left.life[i]!;
        pose.jump = left.jump[i]!;
        center.x = v2.lerpScalar(left.x[i]!, right.x[j]!, alpha);
        center.y = v2.lerpScalar(left.y[i]!, right.y[j]!, alpha);
        center.z = v2.lerpScalar(left.z[i]!, right.z[j]!, alpha);
        pose.radius = v2.lerpScalar(left.radius[i]!, right.radius[j]!, alpha);
        pose.halfHeight = v2.lerpScalar(left.halfHeight[i]!, right.halfHeight[j]!, alpha);
        visit(pose);
      }
    },
    reset() {
      for (const entry of columns) entry.tick = -1;
      next = 0;
    },
  };
}
