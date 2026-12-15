import { entitySlot, isNullEntity, type EntityId, type SlotIndex, type World } from "@takten/ecs";
import {
  BodyType,
  Physics2DSettings,
  RigidBody2D,
  Velocity2D,
  bodyOf,
  type Frames,
} from "@takten/physics2d";

import type { Bodies } from "./bodies";
import { AREA, SENSOR_A } from "./contactCache";
import { NO_CONSTRAINT, type Contacts } from "./contacts";
import type { Islands } from "./islands";
import type { Joints } from "./joints";
import { ASLEEP, type SlotState } from "./slotState";
import type { ContactSolver } from "./solver";

/** Metres per second below which a body counts as resting, at its fastest point. */
const REST_SPEED = 0.05;

/** Slot of the body that `entity` is below, 0 if none. */
export function parentBody(world: World, frames: Frames, entity: EntityId): number {
  const parent = frames.parentOf(entity);
  return isNullEntity(parent) ? 0 : entitySlot(bodyOf(world, parent));
}

/** After a step: puts the islands to sleep that have been at rest long enough. */
export class Resting {
  private readonly world: World;
  private readonly frames: Frames;
  private readonly state: SlotState;
  private readonly joints: Joints;
  private readonly islands: Islands;
  /** Per body slot: its type, and for a kinematic one whether it moves. */
  private readonly kindOfSlot: Uint8Array;
  private readonly moves: Uint8Array;
  private readonly rest: Float64Array;
  private readonly settings;
  private readonly body;
  private readonly velocity;

  constructor(
    world: World,
    frames: Frames,
    state: SlotState,
    joints: Joints,
    bodies: {
      readonly islands: Islands;
      readonly kindOfSlot: Uint8Array;
      readonly moves: Uint8Array;
    },
  ) {
    this.world = world;
    this.frames = frames;
    this.state = state;
    this.joints = joints;
    this.islands = bodies.islands;
    this.kindOfSlot = bodies.kindOfSlot;
    this.moves = bodies.moves;
    this.rest = new Float64Array(world.maxEntities + 1);
    this.settings = world.resource(Physics2DSettings);
    this.body = world.columns(RigidBody2D);
    this.velocity = world.columns(Velocity2D);
  }

  run(bodies: Bodies, contacts: Contacts, solver: ContactSolver, dt: number): void {
    this.measureRest(bodies, contacts, solver, dt);
    this.fallAsleep(bodies, this.settings.sleepTime);
  }

  private measureRest(bodies: Bodies, contacts: Contacts, solver: ContactSolver, dt: number): void {
    const { islands, rest, settings, state } = this;
    const limit = REST_SPEED * settings.unitsPerMeter;
    for (let i = 1; i < bodies.count; i++) {
      if (bodies.dynamic[i] === 0) continue;
      const slot = bodies.slots[i]!;
      islands.reset(slot);
      const vx = bodies.vx[i]!;
      const vy = bodies.vy[i]!;
      const speed = Math.sqrt(vx * vx + vy * vy) + Math.abs(bodies.w[i]!) * bodies.outer[i]!;
      const same = state.id[slot] === this.world.entityAtSlot(slot as SlotIndex);
      const before = same && state.still[slot]! > 0 ? state.still[slot]! : 0;
      const rests = speed < limit && this.body.canSleep[slot] === 1 && bodies.outer[i]! > 0;
      state.still[slot] = rests ? before + dt : 0;
    }
    for (let row = 0; row < contacts.count; row++) {
      if ((contacts.flags[row]! & AREA) !== 0) this.measureArea(row, contacts);
      const con = contacts.constraint[row]!;
      if (con === NO_CONSTRAINT || solver.points[con] === 0) continue;
      const moves = solver.drag[2 * con] !== 0 || solver.drag[2 * con + 1] !== 0;
      if (moves) {
        state.still[bodies.slots[solver.bodyA[con]!]!] = 0;
        state.still[bodies.slots[solver.bodyB[con]!]!] = 0;
      }
      const a = solver.bodyA[con]!;
      const b = solver.bodyB[con]!;
      const slotA = bodies.slots[a]!;
      const slotB = bodies.slots[b]!;
      if (bodies.dynamic[a] === 1 && bodies.dynamic[b] === 1) islands.join(slotA, slotB);
      else if (a !== 0 && this.moves[slotA] === 1) state.still[slotB] = 0;
      else if (b !== 0 && this.moves[slotB] === 1) state.still[slotA] = 0;
    }
    this.measureJoints();
    for (const { entity } of bodies.nested) {
      const slot = entitySlot(entity);
      const parent = parentBody(this.world, this.frames, entity);
      if (this.kindOfSlot[slot] !== BodyType.Dynamic) continue;
      if (this.kindOfSlot[parent] === BodyType.Dynamic) islands.join(slot, parent);
      else if (this.moves[parent] === 1) state.still[slot] = 0;
    }
    rest.fill(Infinity);
    for (let i = 1; i < bodies.count; i++) {
      if (bodies.dynamic[i] === 0) continue;
      const slot = bodies.slots[i]!;
      const island = islands.find(slot);
      rest[island] = Math.min(rest[island]!, state.still[slot]!);
    }
  }

  private measureArea(row: number, contacts: Contacts): void {
    const { body, kindOfSlot, state } = this;
    const sensorIsA = (contacts.flags[row]! & SENSOR_A) !== 0;
    const a = entitySlot(contacts.bodyA[row] as EntityId);
    const b = entitySlot(contacts.bodyB[row] as EntityId);
    const source = sensorIsA ? a : b;
    const inside = sensorIsA ? b : a;
    if (kindOfSlot[inside] !== BodyType.Dynamic || body.sleeping[inside] === 1) return;
    if (this.moves[source] === 1) state.still[inside] = 0;
    else if (kindOfSlot[source] === BodyType.Dynamic && body.sleeping[source] === 0) {
      this.islands.join(source, inside);
    }
  }

  private measureJoints(): void {
    const { islands, joints, kindOfSlot, moves, state } = this;
    for (let k = 0; k < joints.count; k++) {
      const a = joints.a[k]!.owner;
      const b = joints.b[k]!.owner;
      const aIsDynamic = kindOfSlot[a] === BodyType.Dynamic;
      const bIsDynamic = kindOfSlot[b] === BodyType.Dynamic;
      if (aIsDynamic && bIsDynamic) {
        if (this.body.sleeping[a] === 1) continue;
        islands.join(a, b);
      }
      if (moves[a] === 0 && moves[b] === 0 && !joints.keepsAwake(k)) continue;
      if (aIsDynamic) state.still[a] = 0;
      if (bIsDynamic) state.still[b] = 0;
    }
  }

  private fallAsleep(bodies: Bodies, sleepTime: number): void {
    const { body, islands, rest, state, velocity } = this;
    for (let i = 1; i < bodies.count; i++) {
      if (bodies.dynamic[i] === 0) continue;
      const slot = bodies.slots[i]!;
      if (rest[islands.find(slot)]! < sleepTime) continue;
      body.sleeping[slot] = 1;
      state.still[slot] = ASLEEP;
      velocity.vx[slot] = 0;
      velocity.vy[slot] = 0;
      velocity.angular[slot] = 0;
    }
  }
}
