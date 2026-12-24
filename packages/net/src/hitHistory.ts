import { rayCapsuleDistance3D, v2, type Vec3 } from "@takten/math";
import type { ViewTime } from "./hitTime";

export interface CapsulePose {
  readonly id: number;
  /** Stable unsigned key within the actor. Omission means zero. */
  readonly shapeKey?: number;
  readonly life: number;
  readonly jump: number;
  readonly alive: boolean;
  readonly center: Readonly<Vec3>;
  readonly radius: number;
  readonly halfHeight: number;
}

export interface HitHistoryStats {
  readonly maxActors: number;
  readonly maxShapesPerActor: number;
  /** Retained boundaries, including empty commits. */
  readonly columns: number;
  /** Total shape slots across the committed columns. */
  readonly capacity: number;
  readonly shapes: number;
  /** Typed storage for all committed rows, including keys. */
  readonly storageBytes: number;
  /** Typed storage for staging and ordering. */
  readonly scratchBytes: number;
}

export interface LagCompensation {
  readonly stats: HitHistoryStats;
  /** Commit all shapes at a successful boundary, in increasing tick order. */
  record(tick: number, poses: readonly CapsulePose[]): void;
  /** An empty committed column is distinct from a gap during replay. */
  has(tick: number): boolean;
  /** Borrow each living pose during visit, in ascending network ID then shape key order. */
  sample(tick: number, fraction: number, visit: (pose: CapsulePose) => void): void;
  /** Borrow the nearest eligible hit until the next cast on this timeline. */
  firstHit(view: ViewTime, ray: HitRay): CapsuleHit | undefined;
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
  readonly shapeKey?: number;
  readonly life: number;
  readonly distance: number;
}

/** Use one approved view per action. The result is borrowed until the next cast. */
export function firstCapsuleHit(
  history: LagCompensation,
  view: ViewTime,
  ray: HitRay,
): CapsuleHit | undefined {
  return history.firstHit(view, ray);
}

const depth = 16;

function column(capacity: number, keyed: boolean) {
  return {
    tick: -1,
    count: 0,
    id: new Uint32Array(capacity),
    shapeKey: keyed ? new Uint32Array(capacity) : undefined,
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

function compare(id: number, key: number, otherId: number, otherKey: number) {
  return id - otherId || key - otherKey;
}

/** Omit the shape limit for one implicit capsule per actor without key storage. */
export function createHitHistory(maxActors: number, maxShapesPerActor?: number): LagCompensation {
  const keyed = maxShapesPerActor !== undefined;
  const limit = maxShapesPerActor ?? 1;
  const capacity = maxActors * limit;
  if (!uint32(maxActors) || !maxActors || !uint32(limit) || !limit || !uint32(capacity)) {
    throw new RangeError("[net] invalid hit history actor or shape capacity");
  }
  const columns = Array.from({ length: depth }, () => column(capacity, keyed));
  let staging = column(capacity, keyed);
  // One extra index identifies the offending actor even when the entire column is full.
  const order = new Uint32Array(capacity + 1);
  const columnBytes = Object.values(staging).reduce<number>(
    (sum, field) => sum + (ArrayBuffer.isView(field) ? field.byteLength : 0),
    0,
  );
  let next = 0;
  let active: "sample" | "record" | undefined;

  function requireIdle() {
    if (active) throw new Error(`[net] cannot reenter hit history during a ${active}`);
  }

  function find(tick: number) {
    if (tick < 0) return;
    for (let i = 0; i < depth; i++) {
      const entry = columns[i]!;
      if (entry.tick === tick) return entry;
    }
    return undefined;
  }

  function orderRows(tick: number, poses: readonly CapsulePose[]) {
    const length = Math.min(poses.length, order.length);
    for (let i = 0; i < length; i++) {
      const { id, shapeKey = 0 } = poses[i]!;
      if (!uint32(id)) throw new RangeError(`[net] tick ${tick}: invalid actor id ${id}`);
      if (!uint32(shapeKey) || (!keyed && shapeKey !== 0)) {
        throw new RangeError(`[net] tick ${tick}, actor ${id}: invalid shape key ${shapeKey}`);
      }
      let j = i;
      while (j > 0) {
        const prior = poses[order[j - 1]!]!;
        if (compare(prior.id, prior.shapeKey ?? 0, id, shapeKey) <= 0) break;
        order[j] = order[j - 1]!;
        j--;
      }
      order[j] = i;
    }
    return length;
  }

  function stage(tick: number, poses: readonly CapsulePose[]) {
    const length = orderRows(tick, poses);
    staging.count = 0;
    let actors = 0;
    let shapes = 0;
    let previous: CapsulePose | undefined;
    for (let i = 0; i < length; i++) {
      const actor = poses[order[i]!]!;
      const { id, shapeKey = 0, life, jump, center, radius, halfHeight } = actor;
      if (previous?.id !== id) {
        if (++actors > maxActors) {
          throw new RangeError(
            `[net] tick ${tick}, actor ${id}: actor capacity ${maxActors} exceeded`,
          );
        }
        shapes = 0;
        if (!uint32(life)) throw new RangeError(`[net] tick ${tick}, actor ${id}: invalid life`);
        if (!uint32(jump)) throw new RangeError(`[net] tick ${tick}, actor ${id}: invalid jump`);
      } else {
        if ((previous.shapeKey ?? 0) === shapeKey) {
          throw new Error(`[net] tick ${tick}, actor ${id}: duplicate shape key ${shapeKey}`);
        }
        if (life !== previous.life || jump !== previous.jump || actor.alive !== previous.alive) {
          throw new Error(
            `[net] tick ${tick}, actor ${id}: inconsistent life, jump or alive state`,
          );
        }
      }
      if (++shapes > limit) {
        throw new RangeError(`[net] tick ${tick}, actor ${id}: shape capacity ${limit} exceeded`);
      }
      previous = actor;
      if (!actor.alive) continue;
      const row = staging.count++;
      staging.id[row] = id;
      if (staging.shapeKey) staging.shapeKey[row] = shapeKey;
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
        throw new RangeError(`[net] tick ${tick}, actor ${id}, shape ${shapeKey}: invalid center`);
      }
      if (!(staging.radius[row]! > 0) || !Number.isFinite(staging.radius[row])) {
        throw new RangeError(`[net] tick ${tick}, actor ${id}, shape ${shapeKey}: invalid radius`);
      }
      if (
        halfHeight < 0 ||
        !Number.isFinite(staging.halfHeight[row]) ||
        (halfHeight > 0 && !staging.halfHeight[row])
      ) {
        throw new RangeError(
          `[net] tick ${tick}, actor ${id}, shape ${shapeKey}: invalid halfHeight`,
        );
      }
    }
    staging.tick = tick;
  }

  const center = { x: 0, y: 0, z: 0 };
  const pose = {
    id: 0,
    life: 0,
    jump: 0,
    alive: true,
    center,
    radius: 0,
    halfHeight: 0,
    ...(keyed && { shapeKey: 0 }),
  };
  const hit = { id: 0, life: 0, distance: 0, ...(keyed && { shapeKey: 0 }) };

  function sample(tick: number, fraction: number, target: HitRay | ((pose: CapsulePose) => void)) {
    requireIdle();
    active = "sample";
    try {
      return scan(tick, fraction, target);
    } finally {
      active = undefined;
    }
  }

  function scan(tick: number, fraction: number, target: HitRay | ((pose: CapsulePose) => void)) {
    if (!Number.isInteger(fraction) || fraction < 0 || fraction > 255) {
      throw new RangeError(`[net] expected an integer fraction from 0 to 255, got ${fraction}`);
    }
    const left = find(tick);
    const right = fraction === 0 ? left : find(tick + 1);
    if (!left || !right) return undefined;
    const alpha = fraction / 256;
    let best = Infinity;
    let j = 0;
    for (let i = 0; i < left.count; i++) {
      const id = left.id[i]!;
      const key = left.shapeKey?.[i] ?? 0;
      while (j < right.count && compare(right.id[j]!, right.shapeKey?.[j] ?? 0, id, key) < 0) j++;
      if (j === right.count) break;
      if (
        right.id[j] !== id ||
        left.shapeKey?.[i] !== right.shapeKey?.[j] ||
        left.life[i] !== right.life[j] ||
        left.jump[i] !== right.jump[j]
      )
        continue;
      pose.id = id;
      if (keyed) pose.shapeKey = key;
      pose.life = left.life[i]!;
      pose.jump = left.jump[i]!;
      center.x = v2.lerpScalar(left.x[i]!, right.x[j]!, alpha);
      center.y = v2.lerpScalar(left.y[i]!, right.y[j]!, alpha);
      center.z = v2.lerpScalar(left.z[i]!, right.z[j]!, alpha);
      pose.radius = v2.lerpScalar(left.radius[i]!, right.radius[j]!, alpha);
      pose.halfHeight = v2.lerpScalar(left.halfHeight[i]!, right.halfHeight[j]!, alpha);
      if (typeof target === "function") {
        target(pose);
        continue;
      }
      if (id === target.shooter) continue;
      const distance = rayCapsuleDistance3D(
        target.origin,
        target.direction,
        target.metres,
        center,
        pose.radius,
        pose.halfHeight,
      );
      // Ordered traversal gives equal distances to the lowest actor, then shape key.
      if (
        distance === undefined ||
        (target.coverDistance !== undefined && distance >= target.coverDistance) ||
        distance >= best ||
        !target.eligible(pose)
      )
        continue;
      best = distance;
      hit.id = id;
      if (keyed) hit.shapeKey = key;
      hit.life = pose.life;
      hit.distance = distance;
    }
    return best === Infinity ? undefined : hit;
  }

  return {
    get stats() {
      let retained = 0;
      let shapes = 0;
      for (const entry of columns) {
        if (entry.tick < 0) continue;
        retained++;
        shapes += entry.count;
      }
      return {
        maxActors,
        maxShapesPerActor: limit,
        columns: retained,
        capacity: capacity * depth,
        shapes,
        storageBytes: columnBytes * depth,
        scratchBytes: columnBytes + order.byteLength,
      };
    },
    record(tick, poses) {
      requireIdle();
      if (!Number.isSafeInteger(tick) || tick <= columns[(next + depth - 1) % depth]!.tick) {
        throw new RangeError(
          `[net] expected an increasing nonnegative hit history tick, got ${tick}`,
        );
      }
      active = "record";
      try {
        stage(tick, poses);
      } finally {
        active = undefined;
      }
      const retired = columns[next]!;
      columns[next] = staging;
      staging = retired;
      next = (next + 1) % depth;
    },
    has(tick) {
      return find(tick) !== undefined;
    },
    sample,
    firstHit(view, ray) {
      return sample(view.tick, view.fraction, ray);
    },
    reset() {
      requireIdle();
      for (let i = 0; i < depth; i++) columns[i]!.tick = -1;
      next = 0;
    },
  };
}
