import { Physics2DSettings, RigidBody2D } from "@takten/physics2d";
import type { World } from "@takten/ecs";

import type { Geometry } from "./geometry";
import type { Simulated } from "./simulated";
import { POSE } from "./slots";

/** Metres within which bodies touch already. */
const TOUCHING = 0.02;
/** `QueryFilterFlags.ONLY_FIXED | EXCLUDE_SENSORS`. */
const SOLID_GROUND = 14;

/**
 * Along whose way Rapier looks in a step, so that it jumps over nothing. It does that for all bodies because of static
 * colliders. But then it does not do it between two of them, and a bullet must not jump over another body, nor that over
 * the bullet: of those two only the faster one may be looked after.
 */
export class Sweeps {
  private readonly isBullet;
  private readonly settings;
  /** Dynamic bodies that are not looked after in this step, although they are fast. */
  private readonly unguarded: number[] = [];

  constructor(
    world: World,
    private readonly simulated: Simulated,
    private readonly geometry: Geometry,
  ) {
    this.isBullet = world.readColumns(RigidBody2D).bullet;
    this.settings = world.resource(Physics2DSettings);
  }

  /** Before a step. With `onlyGround` bullets can jump over others. */
  prepare(dt: number, onlyGround: boolean): void {
    const { simulated, unguarded } = this;
    const { body: handles, count } = simulated.slots;
    const { bodies } = simulated.engine;
    const dynamic: number[] = [];
    for (let slot = 1; slot < count; slot++) if (simulated.isDynamic(slot)) dynamic.push(slot);
    const off = onlyGround ? new Set<number>() : this.slower(dynamic, dt);
    unguarded.length = 0;
    for (const slot of dynamic) {
      const handle = handles[slot]!;
      if (off.has(slot) === bodies.rbIsCcdEnabled(handle))
        bodies.rbEnableCcd(handle, !off.has(slot));
      if (off.has(slot) && this.isFast(slot, dt)) unguarded.push(slot);
    }
  }

  /** The slower ones of all pairs that may meet in this step and of which one is a bullet. */
  private slower(dynamic: readonly number[], dt: number): ReadonlySet<number> {
    const slower = new Set<number>();
    const fast = new Set(dynamic.filter((slot) => this.isFast(slot, dt)));
    if (fast.size === 0) return slower;
    for (const bullet of dynamic) {
      if (this.isBullet[bullet] === 0) continue;
      for (const other of fast.has(bullet) ? dynamic : fast) {
        if (other === bullet || !this.mayMeet(other, bullet, dt)) continue;
        // Their contact is enough. And who pushes a bullet from behind would be in its way: Rapier looks for where
        // others are after the step.
        if (this.touch(other, bullet)) continue;
        slower.add(this.way(other, dt) > this.way(bullet, dt) ? bullet : other);
      }
    }
    return slower;
  }

  /** After a step: whether a body that was not looked after has jumped through static ground. `poses` are the new ones. */
  hasTunnelled(poses: Float32Array): boolean {
    const { simulated } = this;
    const { engine, rapier, slots } = simulated;
    return this.unguarded.some((slot) => {
      const at = POSE * slot;
      const [x, y] = [slots.pose[at]!, slots.pose[at + 1]!];
      const from = new rapier.raw.RawVector(x, y);
      const way = new rapier.raw.RawVector(poses[at]! - x, poses[at + 1]! - y);
      const hit = engine.broadPhase.castRay(
        engine.narrowPhase,
        engine.bodies,
        engine.colliders,
        from,
        way,
        1,
        false,
        SOLID_GROUND,
        null,
        null,
        null,
        () => true,
      );
      from.free();
      way.free();
      hit?.free();
      return hit !== undefined;
    });
  }

  private way(slot: number, dt: number): number {
    const { pose } = this.simulated.slots;
    const [vx, vy] = [pose[POSE * slot + 3]!, pose[POSE * slot + 4]!];
    return Math.sqrt(vx * vx + vy * vy) * dt;
  }

  /** Whether a body gets farther than half its width where it is thinnest. Below that it cannot jump over anything. */
  private isFast(body: number, dt: number): boolean {
    const way = this.way(body, dt);
    const { thickness } = this.simulated.slots;
    let isFast = false;
    if (way > 0) this.simulated.eachPart(body, (part) => void (isFast ||= way >= thickness[part]!));
    return isFast;
  }

  private mayMeet(a: number, b: number, dt: number): boolean {
    const { pose, radius } = this.simulated.slots;
    const distance = radius[a]! + radius[b]! + this.way(b, dt);
    return [0, 1].every((axis) => {
      const from = pose[POSE * a + axis]!;
      const way = pose[POSE * a + 3 + axis]! * dt;
      const to = pose[POSE * b + axis]!;
      return to > from + Math.min(0, way) - distance && to < from + Math.max(0, way) + distance;
    });
  }

  private touch(a: number, b: number): boolean {
    const { geometry, simulated } = this;
    let gap = Infinity;
    simulated.eachPart(a, (p) =>
      simulated.eachPart(b, (q) => void (gap = Math.min(gap, geometry.gap(p, q)))),
    );
    return gap <= TOUCHING * this.settings.unitsPerMeter;
  }
}
