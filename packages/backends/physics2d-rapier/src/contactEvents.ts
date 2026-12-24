import { NULL_ENTITY, entitySlot, type EntityId, type World } from "@takten/ecs";
import {
  Collider2D,
  ContactBegin2D,
  ContactEnd2D,
  SensorEnter2D,
  SensorExit2D,
} from "@takten/physics2d";

import type { Geometry } from "./geometry";
import { Role, type Contact, type Simulated } from "./simulated";
import { Has } from "./slots";

interface Side {
  readonly handle: number;
  readonly entity: EntityId;
  readonly owner: EntityId;
  readonly isGround: boolean;
  /** Of static ground, else 0. */
  readonly tag: number;
  /** Whether its body can. */
  readonly moves: boolean;
  readonly isGone: boolean;
}

interface Change {
  readonly a: Side;
  readonly b: Side;
  /** How many more pairs of their colliders touch than before. */
  by: number;
}

const NOWHERE: Contact = { nx: 0, ny: 0, x: 0, y: 0 };

const isSame = (a: Side, b: Side): boolean => a.entity === b.entity && a.tag === b.tag;

/**
 * Turns what Rapier says about pairs of its colliders into events about colliders of the contract: one of those can be
 * several of Rapier's, and can have been replaced by a new one while it touched something. Static ground is one collider for
 * each owner and tag. Its overlaps with sensors are in `GroundOverlaps`.
 */
export class ContactEvents {
  private readonly wasSensor: Uint8Array;

  constructor(
    private readonly world: World,
    private readonly simulated: Simulated,
    private readonly geometry: Geometry,
  ) {
    this.wasSensor = world.readColumns(Collider2D).isSensor;
  }

  /** The components still have the places from before the step. */
  emit(): void {
    const { simulated } = this;
    const changes = new Map<string, Change>();
    simulated.events.drainCollisionEvents((first: number, second: number, begun: boolean) => {
      const [p, q] = [this.side(first), this.side(second)];
      const swap = entitySlot(p.entity) > entitySlot(q.entity);
      const [a, b] = swap ? [q, p] : [p, q];
      if (!this.counts(a, b)) return;
      // A solid collider that became a sensor ends a contact and begins an overlap.
      const key = `${a.entity},${a.tag},${b.entity},${b.tag},${this.isOverlap(a, b)}`;
      const change = changes.get(key) ?? { a, b, by: 0 };
      change.by += begun ? 1 : -1;
      // Rather one that is still there: its other contacts can be asked for.
      changes.set(key, a.isGone || b.isGone ? { ...change } : { a, b, by: change.by });
    });
    const order = ({ a, b }: Change) => [entitySlot(a.entity), entitySlot(b.entity)] as const;
    const sorted = [...changes.values()]
      .filter(({ by }) => by !== 0)
      .sort((p, q) => {
        const [pa, pb] = order(p);
        const [qa, qb] = order(q);
        return (
          Math.sign(p.by) - Math.sign(q.by) ||
          pa - qa ||
          pb - qb ||
          p.a.tag - q.a.tag ||
          p.b.tag - q.b.tag
        );
      });
    for (const { a, b, by } of sorted) {
      const now = this.pairsNow(a, b, by);
      if (by > 0 ? now === by : now === 0) this.alloc(a, b, by > 0);
    }
    simulated.gone.clear();
  }

  private side(handle: number): Side {
    const { simulated } = this;
    const gone = simulated.gone.get(handle);
    if (gone) {
      const { entity, moves, owner, tag } = gone;
      const isGround = tag !== undefined;
      return { handle, entity, owner, isGround, tag: tag ?? 0, moves, isGone: true };
    }
    const ground = simulated.groundAt(handle);
    if (ground) {
      const { owner, tag } = ground;
      return { handle, entity: owner, owner, isGround: true, tag, moves: false, isGone: false };
    }
    const slot = simulated.slotOfCollider(handle);
    const { colliderEntity, owner } = simulated.slots;
    return {
      handle,
      entity: colliderEntity[slot]! as EntityId,
      owner: owner[slot]! as EntityId,
      isGround: false,
      tag: 0,
      moves: simulated.moves(slot),
      isGone: false,
    };
  }

  /** Of a static solid, sensors meet the solid shape and not its outline. */
  private counts(a: Side, b: Side): boolean {
    if (a.owner === b.owner) return false;
    // For Rapier a static collider whose surface moves is on a moving body.
    if (!a.moves && !b.moves) return false;
    const [sensorA, sensorB] = [this.isSensor(a), this.isSensor(b)];
    if (sensorA && sensorB) return false;
    if ((a.isGround || b.isGround) && (sensorA || sensorB)) return false;
    return this.isRightRole(a, sensorB) && this.isRightRole(b, sensorA);
  }

  private isRightRole(side: Side, forSensor: boolean): boolean {
    if (side.isGround) return true;
    const gone = this.simulated.gone.get(side.handle);
    const role = gone?.role ?? this.simulated.roleOf(side.handle);
    if (!forSensor) return role !== Role.Twin;
    const slot = entitySlot(side.entity);
    const hasTwin = gone ? gone.hasTwin : (this.simulated.slots.has[slot]! & Has.Twin) !== 0;
    return hasTwin ? role === Role.Twin : role === Role.Main;
  }

  private isSensor(side: Side): boolean {
    if (side.isGround) return false;
    const gone = this.simulated.gone.get(side.handle);
    return gone ? gone.isSensor : this.wasSensor[entitySlot(side.entity)] === 1;
  }

  private isOverlap(a: Side, b: Side): boolean {
    return this.isSensor(a) || this.isSensor(b);
  }

  /** How many of their colliders touch now; `by` is enough to tell if each is only one. */
  private pairsNow(a: Side, b: Side, by: number): number {
    const overlap = this.isOverlap(a, b);
    if (!overlap && a.moves !== b.moves) return this.touchingNow(a, b).length;
    const isOne = (side: Side) => this.handlesOf(side).length < 2;
    if (isOne(a) && isOne(b)) return Math.max(0, by);
    return this.handlesOf(a).reduce(
      (sum, handle) => sum + this.countTouching(handle, overlap, (side) => isSame(side, b)),
      0,
    );
  }

  /** What of the one that does not move touches the one that does. */
  private touchingNow(a: Side, b: Side): Side[] {
    const [still, mover] = a.moves ? [b, a] : [a, b];
    const found: Side[] = [];
    for (const handle of this.handlesOf(mover)) {
      const self = this.side(handle);
      this.simulated.eachTouching(handle, (other) => {
        const side = this.side(other);
        if (isSame(side, still) && this.counts(self, side)) found.push(side);
      });
    }
    return found;
  }

  private handlesOf({ entity, isGone, handle }: Side): number[] {
    const { slots } = this.simulated;
    const slot = entitySlot(entity);
    if (isGone && slots.colliderEntity[slot] !== entity) return [];
    const { collider, has, still, twin } = slots;
    const found = [
      has[slot]! & Has.Collider ? collider[slot]! : undefined,
      has[slot]! & Has.Twin ? twin[slot]! : undefined,
      has[slot]! & Has.Still ? still[slot]! : undefined,
    ].filter((each) => each !== undefined);
    return found.length > 0 ? found : isGone ? [] : [handle];
  }

  private countTouching(
    handle: number,
    overlap: boolean,
    isWanted: (side: Side) => boolean,
  ): number {
    const { simulated } = this;
    const { narrowPhase } = simulated.engine;
    const self = this.side(handle);
    let count = 0;
    const others: number[] = [];
    simulated.eachTouching(handle, (other) => void others.push(other));
    const near: number[] = [];
    narrowPhase.intersection_pairs_with(handle, (other: number) => void near.push(other));
    for (const other of near) if (narrowPhase.intersection_pair(handle, other)) others.push(other);
    for (const other of others) {
      const side = this.side(other);
      if (!isWanted(side) || !this.counts(self, side)) continue;
      if (this.isOverlap(self, side) === overlap) count++;
    }
    return count;
  }

  private alloc(a: Side, b: Side, begun: boolean): void {
    const { world } = this;
    const { nx, ny, x, y } = this.contactOf(a, b);
    const [sensorA, sensorB] = [this.isSensor(a), this.isSensor(b)];
    if (!sensorA && !sensorB) {
      const event = world.events.alloc(begun ? ContactBegin2D : ContactEnd2D);
      Object.assign(event, {
        nx,
        ny,
        x,
        y,
        a: a.entity,
        b: b.entity,
        bodyA: a.owner,
        bodyB: b.owner,
        tagA: a.tag,
        tagB: b.tag,
      });
      return;
    }
    const [sensor, other] = sensorA ? [a, b] : [b, a];
    const sign = sensorA ? 1 : -1;
    const event = world.events.alloc(begun ? SensorEnter2D : SensorExit2D);
    Object.assign(event, {
      nx: sign * nx,
      ny: sign * ny,
      x,
      y,
      sensor: sensor.entity,
      other: other.entity,
      sensorBody: sensor.owner,
      otherBody: other.owner,
      // Static ground is not here.
      sensorTag: 0,
      otherTag: 0,
    });
  }

  private contactOf(a: Side, b: Side): Contact {
    const { geometry, simulated, world } = this;
    if (a.isGone || b.isGone) {
      const known = simulated.gone.get(a.handle)?.contacts.get(b.handle);
      if (known) return known;
      const back = simulated.gone.get(b.handle)?.contacts.get(a.handle);
      if (back) return { ...back, nx: -back.nx, ny: -back.ny };
    }
    if (a.isGround || b.isGround) {
      const [ground, { entity }] = a.isGround ? [a, b] : [b, a];
      if (!world.isAlive(entity) || !world.has(entity, Collider2D)) return NOWHERE;
      const touching = [ground, ...this.touchingNow(a, b)];
      const hulls = touching.flatMap(({ handle }) => simulated.groundAt(handle)?.part?.hulls ?? []);
      const contact = geometry.nearestToGround(hulls, entitySlot(entity));
      return ground === a ? contact : { ...contact, nx: -contact.nx, ny: -contact.ny };
    }
    for (const { entity } of [a, b]) {
      if (entity === NULL_ENTITY) return NOWHERE;
      if (!world.isAlive(entity) || !world.has(entity, Collider2D)) return NOWHERE;
    }
    return geometry.nearest(entitySlot(a.entity), entitySlot(b.entity));
  }
}
