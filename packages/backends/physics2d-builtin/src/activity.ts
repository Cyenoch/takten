import { With, entitySlot, type EntityId, type SlotIndex, type World } from "@takten/ecs";
import { xxHash32Words } from "@takten/math";
import {
  BodyType,
  Collider2D,
  Physics2DSettings,
  RigidBody2D,
  Velocity2D,
  bodyOf,
} from "@takten/physics2d";
import { type Colliders, sep, separateSurfaces } from "@takten/physics2d/queries";

import type { Bodies } from "./bodies";
import { AREA, PASSING, SENSOR_A, SENSOR_B, type ContactCache } from "./contactCache";
import type { Contacts } from "./contacts";
import type { Effects } from "./effects";
import { Islands } from "./islands";
import type { Joints } from "./joints";
import { Resting, parentBody } from "./resting";
import { ASLEEP, type SlotState } from "./slotState";
import type { ContactSolver } from "./solver";

/**
 * Who belongs to which body, and what has to be looked at in a step: awake bodies and colliders that changed since the
 * previous one. Contacts between two others are kept as they are. Wakes sleeping bodies, always whole islands.
 */
export class Activity {
  private readonly world: World;
  private readonly colliders: Colliders;
  private readonly cache: ContactCache;
  private readonly state: SlotState;
  readonly islands: Islands;
  private readonly joints: Joints;
  private readonly effects: Effects;
  private readonly settings;
  private readonly query;
  private readonly body;
  private readonly velocity;
  private readonly c;

  /** Per hull: the entity of its body (itself if it has none), that entity's slot, and the `BodyType`. */
  owner = new Uint32Array(0);
  ownerSlot = new Uint16Array(0);
  kind = new Uint8Array(0);
  private movable = new Uint8Array(0);

  /** Per collider slot: the entity, whether it has to be looked at, and whether it may wake what it touches. */
  private readonly present: Uint32Array;
  private readonly quiet: Uint8Array;
  private readonly disturbs: Uint8Array;
  private readonly ownerOfSlot: Uint16Array;
  /** Per body slot: its type, and for a kinematic one whether it moves. */
  readonly kindOfSlot: Uint8Array;
  readonly moves: Uint8Array;
  /** Per body slot: slept through since the previous step; has to wake; the same for a whole island. */
  private readonly slept: Uint8Array;
  private readonly wakes: Uint8Array;
  private readonly islandWakes: Uint8Array;
  private readonly rest: Float64Array;
  private readonly resting: Resting;
  private asleep = 0;

  constructor(
    world: World,
    colliders: Colliders,
    cache: ContactCache,
    state: SlotState,
    joints: Joints,
    effects: Effects,
  ) {
    this.effects = effects;
    this.world = world;
    this.colliders = colliders;
    this.cache = cache;
    this.state = state;
    this.joints = joints;
    this.islands = new Islands(world.maxEntities);
    this.settings = world.resource(Physics2DSettings);
    this.query = world.query(With(RigidBody2D));
    this.body = world.columns(RigidBody2D);
    this.velocity = world.readColumns(Velocity2D);
    this.c = world.readColumns(Collider2D);
    const n = world.maxEntities + 1;
    this.present = new Uint32Array(n);
    this.quiet = new Uint8Array(n);
    this.disturbs = new Uint8Array(n);
    this.ownerOfSlot = new Uint16Array(n);
    this.kindOfSlot = new Uint8Array(n);
    this.moves = new Uint8Array(n);
    this.slept = new Uint8Array(n);
    this.wakes = new Uint8Array(n);
    this.islandWakes = new Uint8Array(n);
    this.rest = new Float64Array(n);
    this.resting = new Resting(world, colliders.frames, state, joints, this);
  }

  /** Whether hulls `i` and `j` can meet at all: their masks match and they are neither the same body nor kept apart by a joint. */
  interact(i: number, j: number): boolean {
    const { c, owner, ownerSlot } = this;
    const si = this.colliders.slots[i]!;
    const sj = this.colliders.slots[j]!;
    return (
      (c.layer[si]! & c.mask[sj]!) !== 0 &&
      (c.layer[sj]! & c.mask[si]!) !== 0 &&
      owner[i] !== owner[j] &&
      !this.joints.ignores(ownerSlot[i]!, ownerSlot[j]!)
    );
  }

  /** Whether a collider is still there and nothing about it has to be looked at. */
  isQuiet(collider: EntityId): boolean {
    const slot = entitySlot(collider);
    return this.present[slot] === collider && this.quiet[slot] === 1;
  }

  /** Wakes what has to wake and finds the pairs of hulls to look at. The hulls must be up to date. */
  prepare(reach: number): void {
    const { grid } = this.colliders;
    this.gatherBodies();
    this.gatherColliders();
    if (this.asleep > 0) {
      this.followParents();
      this.followContacts();
      this.followJoints();
      this.wakeIslands();
    }
    this.findMovable();
    grid.findPairs(this.movable);
    if (this.asleep === 0 || !this.wakeTouched(reach)) return;
    this.wakeIslands();
    this.findMovable();
    grid.findPairs(this.movable);
  }

  private gatherBodies(): void {
    const { body, settings, state, velocity } = this;
    settingsFloats[0] = settings.gravityX;
    settingsFloats[1] = settings.gravityY;
    const hash = xxHash32Words(settingsWords) || 1;
    const wakeAll = hash !== state.settings[0] || settings.sleepTime === 0;
    // The solver writes SlotState and sleeping flags directly from here through finish().
    this.world.markMutated();
    state.settings[0] = hash;
    this.asleep = 0;
    this.kindOfSlot.fill(0);
    this.moves.fill(0);
    const slots = this.query.slots();
    for (let k = 0; k < slots.length; k++) {
      const slot = slots[k]!;
      const type = body.type[slot]!;
      this.kindOfSlot[slot] = type;
      if (type === BodyType.Static) continue;
      const moves =
        velocity.vx[slot] !== 0 || velocity.vy[slot] !== 0 || velocity.angular[slot] !== 0;
      if (type === BodyType.Kinematic) {
        this.moves[slot] = moves ? 1 : 0;
        continue;
      }
      this.islands.reset(slot);
      this.slept[slot] = 0;
      this.wakes[slot] = 1;
      if (body.sleeping[slot] === 0) continue;
      this.asleep++;
      const same = state.id[slot] === this.world.entityAtSlot(slot as SlotIndex);
      this.slept[slot] = same && state.still[slot] === ASLEEP ? 1 : 0;
      this.wakes[slot] =
        moves || body.canSleep[slot] === 0 || (wakeAll && this.slept[slot] === 1) ? 1 : 0;
      if (settings.sleepTime === 0) this.wakes[slot] = 1;
    }
  }

  private gatherColliders(): void {
    const { colliders, state, world } = this;
    const { entitySlots, firstHull } = colliders;
    if (this.owner.length < colliders.count) {
      const size = colliders.hulls.capacity;
      this.owner = new Uint32Array(size);
      this.ownerSlot = new Uint16Array(size);
      this.kind = new Uint8Array(size);
      this.movable = new Uint8Array(size);
    }
    this.present.fill(0);
    for (let e = 0; e < colliders.entities; e++) {
      const slot = entitySlots[e]!;
      const entity = world.entityAtSlot(slot as SlotIndex);
      const owner = bodyOf(world, entity);
      const ownerSlot = entitySlot(owner);
      const kind = this.kindOfSlot[ownerSlot]!;
      this.present[slot] = entity;
      this.ownerOfSlot[slot] = ownerSlot;
      for (let i = firstHull[e]!; i < firstHull[e + 1]!; i++) {
        this.owner[i] = owner;
        this.ownerSlot[i] = ownerSlot;
        this.kind[i] = kind;
      }
      this.disturbs[slot] = 0;
      if (kind === BodyType.Dynamic && this.body.sleeping[ownerSlot] === 0) {
        this.quiet[slot] = 0;
        continue;
      }
      const same = state.id[slot] === entity && state.print[slot] === this.print(e, kind);
      if (kind === BodyType.Dynamic) {
        const slept = this.slept[ownerSlot] === 1;
        this.quiet[slot] = slept && same ? 1 : 0;
        if (slept && !same) this.wakes[ownerSlot] = 1;
      } else {
        this.quiet[slot] = same && this.moves[ownerSlot] === 0 ? 1 : 0;
        this.disturbs[slot] = 1 - this.quiet[slot]!;
      }
    }
  }

  private print(e: number, kind: number): number {
    return this.mark(this.colliders.printOf(e), this.colliders.entitySlots[e]!, kind);
  }

  private mark(print: number, slot: number, kind: number): number {
    return (print ^ this.effects.prints[slot]! ^ kind) >>> 0;
  }

  /** A body below another one in the hierarchy can only rest when that one does. */
  private followParents(): void {
    const { body, world } = this;
    const { frames } = this.colliders;
    const slots = this.query.slots();
    for (let k = 0; k < slots.length; k++) {
      const slot = slots[k]!;
      if (this.kindOfSlot[slot] !== BodyType.Dynamic || body.sleeping[slot] === 0) continue;
      const parent = parentBody(world, frames, world.entityAtSlot(slot as SlotIndex));
      if (this.kindOfSlot[parent] === BodyType.Dynamic) this.islands.join(slot, parent);
      else if (this.moves[parent] === 1) this.wakes[slot] = 1;
    }
  }

  /** Joins the bodies that were in contact, and wakes those whose support changed or is gone. */
  private followContacts(): void {
    const { cache, islands } = this;
    for (let row = 0; row < cache.count; row++) {
      const flags = cache.flags[row]!;
      if ((flags & PASSING) !== 0) continue;
      if ((flags & (SENSOR_A | SENSOR_B)) !== 0) {
        this.followSensor(row, (flags & SENSOR_A) !== 0);
        continue;
      }
      const a = this.bodyInContact(cache.entityA(row), cache.bodyA[row]!);
      const b = this.bodyInContact(cache.entityB(row), cache.bodyB[row]!);
      const aIsDynamic = a > 0 && this.kindOfSlot[a] === BodyType.Dynamic;
      const bIsDynamic = b > 0 && this.kindOfSlot[b] === BodyType.Dynamic;
      if (aIsDynamic && bIsDynamic) islands.join(a, b);
      else if (aIsDynamic && this.isDisturbed(cache.entityB(row), b)) this.wakes[a] = 1;
      else if (bIsDynamic && this.isDisturbed(cache.entityA(row), a)) this.wakes[b] = 1;
    }
  }

  /** A sleeping body in an area has to wake up when the area changes, moves or is gone. */
  private followSensor(row: number, sensorIsA: boolean): void {
    const { cache, kindOfSlot } = this;
    const a = this.bodyInContact(cache.entityA(row), cache.bodyA[row]!);
    const b = this.bodyInContact(cache.entityB(row), cache.bodyB[row]!);
    const sensor = sensorIsA ? cache.entityA(row) : cache.entityB(row);
    const source = sensorIsA ? a : b;
    const body = sensorIsA ? b : a;
    if (body <= 0 || kindOfSlot[body] !== BodyType.Dynamic) return;
    const wasArea = (cache.flags[row]! & AREA) !== 0;
    if (!wasArea && (source < 0 || this.effects.isArea[entitySlot(sensor)] === 0)) return;
    if (source > 0 && kindOfSlot[source] === BodyType.Dynamic) this.islands.join(source, body);
    else if (!wasArea || this.isDisturbed(sensor, source)) this.wakes[body] = 1;
  }

  /** Slot of the body that `collider` belongs to; -1 if the collider is gone or belongs to another body now. */
  private bodyInContact(collider: EntityId, body: number): number {
    const slot = entitySlot(collider);
    if (this.present[slot] !== collider) return -1;
    const ownerSlot = this.ownerOfSlot[slot]!;
    return entitySlot(body as EntityId) === ownerSlot ? ownerSlot : -1;
  }

  private isDisturbed(collider: EntityId, body: number): boolean {
    return body < 0 || this.disturbs[entitySlot(collider)] === 1;
  }

  /** Joins the bodies that a joint connects, and wakes those whose joints changed. */
  private followJoints(): void {
    const { islands, joints, kindOfSlot, moves, state, wakes } = this;
    joints.sumPrints();
    for (let k = 0; k < joints.count; k++) {
      const a = joints.a[k]!.owner;
      const b = joints.b[k]!.owner;
      const aIsDynamic = kindOfSlot[a] === BodyType.Dynamic;
      const bIsDynamic = kindOfSlot[b] === BodyType.Dynamic;
      if (aIsDynamic && bIsDynamic) islands.join(a, b);
      else if (aIsDynamic && moves[b] === 1) wakes[a] = 1;
      else if (bIsDynamic && moves[a] === 1) wakes[b] = 1;
    }
    const slots = this.query.slots();
    for (let k = 0; k < slots.length; k++) {
      const slot = slots[k]!;
      if (this.slept[slot] === 1 && joints.sums[slot] !== state.joints[slot]) wakes[slot] = 1;
    }
  }

  private wakeIslands(): void {
    const { body, islands, islandWakes, state } = this;
    const slots = this.query.slots();
    islandWakes.fill(0);
    for (let k = 0; k < slots.length; k++) {
      const slot = slots[k]!;
      if (this.kindOfSlot[slot] === BodyType.Dynamic && this.wakes[slot] === 1) {
        islandWakes[islands.find(slot)] = 1;
      }
    }
    for (let k = 0; k < slots.length; k++) {
      const slot = slots[k]!;
      if (this.kindOfSlot[slot] !== BodyType.Dynamic || body.sleeping[slot] === 0) continue;
      if (islandWakes[islands.find(slot)] === 0) continue;
      body.sleeping[slot] = 0;
      state.still[slot] = 0;
      this.wakes[slot] = 1;
      this.asleep--;
    }
  }

  private findMovable(): void {
    const { body, colliders, kind, ownerSlot, quiet } = this;
    for (let i = 0; i < colliders.count; i++) {
      const slot = colliders.slots[i]!;
      if (kind[i] === BodyType.Dynamic && body.sleeping[ownerSlot[i]!] === 0) quiet[slot] = 0;
      this.movable[i] = 1 - quiet[slot]!;
    }
  }

  /** Marks the sleeping bodies that an awake body or a changed collider has come to; false if there are none. */
  private wakeTouched(reach: number): boolean {
    const { body, c, colliders, kind, ownerSlot } = this;
    const { grid, hulls, slots } = colliders;
    let found = false;
    const isAsleep = (i: number) =>
      kind[i] === BodyType.Dynamic && body.sleeping[ownerSlot[i]!] === 1;
    for (let k = 0; k < grid.pairCount; k++) {
      const i = grid.pairs[k]! >>> 16;
      const j = grid.pairs[k]! & 0xffff;
      const sleeper = isAsleep(i) ? i : j;
      const other = sleeper === i ? j : i;
      if (!isAsleep(sleeper) || isAsleep(other)) continue;
      const slot = ownerSlot[sleeper]!;
      if (this.wakes[slot] === 1) continue;
      // A body that starts asleep stays so beside static colliders that are just as new.
      if (kind[other] !== BodyType.Dynamic && this.slept[slot] === 0) continue;
      if (c.isSensor[slots[sleeper]!] === 1) continue;
      const isSensor = c.isSensor[slots[other]!] === 1;
      if (isSensor && this.effects.isArea[slots[other]!] === 0) continue;
      if (!this.interact(i, j) || !separateSurfaces(hulls, i, j)) continue;
      if (sep.distance > (isSensor ? 0 : reach)) continue;
      this.wakes[slot] = 1;
      found = true;
    }
    return found;
  }

  /** After the step: puts islands to sleep that have been at rest long enough, and remembers what everything looks like. */
  finish(bodies: Bodies, contacts: Contacts, solver: ContactSolver, dt: number): void {
    const { colliders, settings, state } = this;
    if (settings.sleepTime > 0) {
      this.resting.run(bodies, contacts, solver, dt);
    }
    const { entitySlots } = colliders;
    const { rest } = this;
    rest.fill(0);
    state.id.fill(0);
    state.print.fill(0);
    const slots = this.query.slots();
    for (let k = 0; k < slots.length; k++) {
      const slot = slots[k]!;
      state.id[slot] = this.world.entityAtSlot(slot as SlotIndex);
      if (this.kindOfSlot[slot] !== BodyType.Dynamic) continue;
      rest[slot] = this.body.sleeping[slot] === 1 ? ASLEEP : Math.max(0, state.still[slot]!);
    }
    state.still.set(rest);
    this.joints.sumPrints();
    state.joints.set(this.joints.sums);
    for (let e = 0; e < colliders.entities; e++) {
      const slot = entitySlots[e]!;
      state.id[slot] = this.present[slot]!;
      const ownerSlot = this.ownerOfSlot[slot]!;
      const kind = this.kindOfSlot[ownerSlot]!;
      if (kind !== BodyType.Dynamic) state.print[slot] = this.print(e, kind);
      else if (this.body.sleeping[ownerSlot] === 1) {
        // One that fell asleep just now has moved since the hulls were built.
        const print =
          this.wakes[ownerSlot] === 0 ? colliders.printOf(e) : colliders.nextPrint(slot);
        state.print[slot] = this.mark(print, slot, kind);
      }
    }
  }
}

const settingsFloats = new Float64Array(2);
const settingsWords = new Uint32Array(settingsFloats.buffer);
