import { Physics2DSettings, RigidBody2D } from "@takten/physics2d";
import type { World } from "@takten/ecs";

import type { Joints } from "./joints";
import { Role, type Simulated } from "./simulated";
import { Has, POSE } from "./slots";

/** Metres per second below which a body counts as resting, at its fastest point. */
const REST_SPEED = 0.05;

/** Puts groups of bodies to sleep that have been at rest long enough. */
export class Resting {
  private readonly settings;
  private readonly body;

  constructor(
    world: World,
    private readonly simulated: Simulated,
    private readonly joints: Joints,
  ) {
    this.settings = world.resource(Physics2DSettings);
    this.body = world.readColumns(RigidBody2D);
  }

  /** `poses` are those after the step. `isDriven` tells of colliders and bodies that do not let others rest. */
  run(
    dt: number,
    poses: Float32Array,
    stirred: ReadonlySet<number>,
    isMovingSurface: (collider: number) => boolean,
  ): void {
    const { body, settings, simulated } = this;
    const { slots } = simulated;
    const limit = REST_SPEED * settings.unitsPerMeter;
    const ready: number[] = [];
    for (let slot = 1; slot < slots.count; slot++) {
      if (!simulated.isDynamic(slot) || slots.asleep[slot] === 1) continue;
      const at = POSE * slot;
      const [vx, vy, angular] = [poses[at + 3]!, poses[at + 4]!, poses[at + 5]!];
      const speed = Math.sqrt(vx * vx + vy * vy) + Math.abs(angular) * slots.radius[slot]!;
      const rests =
        speed < limit && body.canSleep[slot] === 1 && slots.radius[slot]! > 0 && !stirred.has(slot);
      slots.rest[slot] = rests ? slots.rest[slot]! + dt : 0;
      if (settings.sleepTime > 0 && this.isReady(slot)) ready.push(slot);
    }
    const seen = new Set<number>();
    for (const slot of ready) {
      if (seen.has(slot)) continue;
      const { group, rests } = this.groupOf(slot, isMovingSurface);
      for (const member of group) {
        seen.add(member);
        if (!rests) continue;
        poses.fill(0, POSE * member + 3, POSE * member + 6);
        this.simulated.sleep(member);
      }
    }
  }

  /** After a step: the sleeping bodies that something moving has reached. */
  reached(): number[] {
    const { simulated } = this;
    const { slots } = simulated;
    const asleep: number[] = [];
    const moving: number[] = [];
    for (let slot = 1; slot < slots.count; slot++) {
      if (slots.asleep[slot] === 1) asleep.push(slot);
      else if (simulated.isDynamic(slot) || simulated.isDriven(slot)) moving.push(slot);
    }
    const found = new Set<number>();
    const isFewer = asleep.length < moving.length;
    const [from, to] = [isFewer ? asleep : moving, new Set(isFewer ? moving : asleep)];
    for (const slot of from) {
      simulated.eachNeighbour(slot, (other) => {
        if (to.has(other)) found.add(isFewer ? slot : other);
      });
    }
    return [...found].sort((a, b) => a - b);
  }

  private isReady(slot: number): boolean {
    // A step more or less because of rounding is no difference.
    return this.simulated.slots.rest[slot]! >= this.settings.sleepTime - 1e-4;
  }

  /** The bodies that can only sleep together with this one. Not all of them if one does not rest. */
  private groupOf(
    first: number,
    isMovingSurface: (collider: number) => boolean,
  ): { readonly group: ReadonlySet<number>; readonly rests: boolean } {
    const { simulated } = this;
    const { slots } = simulated;
    const group = new Set([first]);
    for (const slot of group) {
      let rests = true;
      const meet = (other: number) => {
        if (simulated.isDynamic(other)) {
          if (slots.asleep[other] === 1 || group.has(other)) return;
          if (this.isReady(other)) group.add(other);
          else rests = false;
        } else if (simulated.isDriven(other)) rests = false;
      };
      for (
        let part = simulated.firstPart[slot]!;
        part !== 0 && rests;
        part = simulated.nextPart[part]!
      ) {
        simulated.eachTouching(slots.collider[part]!, (handle) => {
          const other = simulated.slotOfCollider(handle);
          if (other < 0) {
            if (simulated.groundAt(handle)!.belt !== undefined) rests = false;
            return;
          }
          if (isMovingSurface(other) && simulated.roleOf(handle) === Role.Main) rests = false;
          meet(simulated.ownerSlot(other));
        });
      }
      for (let joint = 1; joint < slots.count && rests; joint++) {
        if ((slots.has[joint]! & Has.Joint) === 0) continue;
        const [a, b] = [slots.jointA[joint]!, slots.jointB[joint]!];
        if (a !== slot && b !== slot) continue;
        if (this.joints.drives(joint)) rests = false;
        meet(a === slot ? b : a);
      }
      if (!rests) return { group, rests };
    }
    return { group, rests: true };
  }
}
