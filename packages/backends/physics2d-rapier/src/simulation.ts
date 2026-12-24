import {
  NULL_ENTITY,
  With,
  entitySlot,
  type EntityId,
  type SlotIndex,
  type World,
} from "@takten/ecs";
import { detCos, detSin, wrapAngle, xxHash32Words } from "@takten/math";
import {
  BodyType,
  Collider2D,
  Physics2DSettings,
  RigidBody2D,
  Velocity2D,
  bodyOf,
  frame,
  validatePhysics2DSettings,
} from "@takten/physics2d";
import type { BodyMass, Colliders, StaticGround } from "@takten/physics2d/queries";
import { Transform2D } from "@takten/transform";

import { Bounces } from "./bounces";
import { ColliderShapes, type PlacedShape } from "./colliderShapes";
import { ContactEvents } from "./contactEvents";
import { Effects, type Belt } from "./effects";
import { Geometry } from "./geometry";
import type { Image } from "./image";
import { Joints, isMoving, localPlace } from "./joints";
import { outlineOf, type Outline } from "./blocks";
import { splitByVelocity } from "./corners";
import { GroundOverlaps } from "./groundOverlaps";
import { Hooks, Pairs } from "./pairs";
import { Prints } from "./prints";
import type { Rapier } from "./rapier";
import { Resting } from "./resting";
import { Role, Simulated } from "./simulated";
import { Has, POSE, type Slots } from "./slots";
import { Sweeps } from "./sweeps";
import type { Bounds } from "./outlines";
import { Surroundings, isOutside, type Placement } from "./surroundings";
import type { GroundPart } from "./terrain";

/** How often a step is tried with more and more of the surroundings. */
const MAX_REACH = 512;
/** Metres within which a new static collider touches a body. */
const REACH = 0.02;
const OF_BODY = 0x5bd1e995;

const floats = new Float64Array(8);
const words = new Uint32Array(floats.buffer);

/** How a step is tried. The first time in the way that is right for nearly all. */
interface Attempt {
  /** How far around the bodies the static colliders are there, as a multiple. */
  reach: number;
  /** Sleeping bodies that are awake in this step, because something reaches them. */
  readonly awake: number[];
  /** Fast bodies are kept from jumping over static colliders, even where bullets jump over them then. */
  onlyGround: boolean;
}

/** Brings the simulated world up to date with the components, steps it and writes the results back. */
export class Simulation {
  /** Attempts beyond the first. */
  repeated = 0;
  private readonly slots: Slots;
  private readonly simulated: Simulated;
  private readonly surroundings: Surroundings;
  private readonly shapes: ColliderShapes;
  private readonly geometry: Geometry;
  private readonly joints: Joints;
  private readonly effects: Effects;
  private readonly pairs: Pairs;
  private readonly bounces: Bounces;
  private readonly sweeps: Sweeps;
  private readonly resting: Resting;
  private readonly events: ContactEvents;
  private readonly overlaps: GroundOverlaps;
  private readonly prints: Prints;
  private readonly settings;
  private readonly bodyQuery;
  private readonly colliderQuery;
  private readonly body;
  private readonly velocity;
  private readonly transform;
  private readonly c;
  private readonly poses: Float32Array;
  private readonly place = frame();
  private readonly scratch = new Float32Array(2);
  private loads = -1;
  /** The slots at the start of the step. */
  private readonly before: Uint8Array;
  /** Of the running step. */
  private belts = new Map<number, Belt>();
  private holders = new Set<number>();
  /** Whether static colliders need a twin. */
  private hasMovingSensor = false;
  /** Dynamic bodies in an area that moves. */
  private readonly stirred = new Set<number>();
  /** Static colliders that are new or changed. */
  private readonly changed = new Set<number>();
  /** Static ground that came into the simulated world. */
  private readonly newGround: GroundPart[] = [];
  /** 1 for the bodies that slept after the last step, and for those that did not wake in this one. */
  private readonly slept: Uint8Array;
  private readonly sleeps: Uint8Array;
  /** Bodies whose colliders or own values changed. */
  private readonly reweigh = new Set<number>();

  constructor(
    private readonly world: World,
    private readonly rapier: Rapier,
    private readonly image: Image,
    slots: Slots,
    private readonly colliders: Colliders,
    private readonly masses: BodyMass,
    ground: StaticGround,
  ) {
    this.slots = slots;
    this.before = new Uint8Array(slots.bytes.length);
    this.poses = new Float32Array(slots.count * POSE);
    this.slept = new Uint8Array(slots.count);
    this.sleeps = new Uint8Array(slots.count);
    this.simulated = new Simulated(
      rapier,
      slots,
      image,
      world.readColumns(RigidBody2D).fixedRotation,
    );
    this.surroundings = new Surroundings(this.simulated, ground);
    this.shapes = new ColliderShapes(world, colliders, rapier);
    this.geometry = new Geometry(world, colliders, slots);
    this.joints = new Joints(world, this.simulated, colliders.frames);
    this.effects = new Effects(world, colliders);
    this.pairs = new Pairs(world, this.simulated, this.geometry);
    this.bounces = new Bounces(world, this.simulated);
    this.sweeps = new Sweeps(world, this.simulated, this.geometry);
    this.resting = new Resting(world, this.simulated, this.joints);
    this.events = new ContactEvents(world, this.simulated, this.geometry);
    this.overlaps = new GroundOverlaps(world, this.simulated, colliders, ground, image);
    this.prints = new Prints(world);
    this.settings = world.resource(Physics2DSettings);
    this.bodyQuery = world.query(With(RigidBody2D));
    this.colliderQuery = world.query(With(Collider2D), With(Transform2D));
    this.body = world.columns(RigidBody2D);
    this.velocity = world.columns(Velocity2D);
    this.transform = world.columns(Transform2D);
    this.c = world.readColumns(Collider2D);
  }

  step(dt: number): void {
    const { settings, slots } = this;
    validatePhysics2DSettings(settings);
    this.before.set(slots.bytes);
    const rewind = () => {
      slots.bytes.set(this.before);
      this.simulated.discard();
    };
    try {
      const how: Attempt = { reach: 1, onlyGround: false, awake: [] };
      for (;;) {
        this.attempt(dt, how);
        const reached = this.resting.reached();
        const lost = this.findOutside(dt, how.reach);
        if (reached.length > 0) how.awake.push(...reached);
        else if (!how.onlyGround && this.sweeps.hasTunnelled(this.poses)) how.onlyGround = true;
        else if (lost === 0) break;
        else if (how.reach === MAX_REACH) this.throwLost(lost);
        else how.reach *= 2;
        this.repeated++;
        rewind();
      }
      this.settle(dt);
    } catch (error) {
      rewind();
      throw error;
    }
    // Until this point every failed attempt restores the slot bytes. Commit them
    // before publishing body and joint columns or calling event handlers.
    this.world.markMutated();
    this.publish(dt);
  }

  loadIfRestored(): void {
    this.simulated.loadIfRestored();
    if (this.loads === this.simulated.loads) return;
    this.loads = this.simulated.loads;
    this.surroundings.forget();
  }

  /** Writes back what was loaded. */
  save(): void {
    this.simulated.save(this.image.overlaps.slice());
  }

  counts() {
    const { asleep, has } = this.slots;
    let [bodies, awake, joints, statics] = [0, 0, 0, 0];
    for (let slot = 1; slot < this.slots.count; slot++) {
      if (this.simulated.isDynamic(slot)) {
        bodies++;
        if (asleep[slot] === 0) awake++;
      }
      if (has[slot]! & Has.Joint) joints++;
      if (this.slots.form[slot] !== 0) statics++;
    }
    return {
      awake,
      bodies,
      joints,
      statics,
      blocks: this.simulated.groundCount,
      repeated: this.repeated,
    };
  }

  /** Simulates the step without writing to a component, so that it can be repeated. */
  private attempt(dt: number, { awake, onlyGround, reach }: Readonly<Attempt>): void {
    const { settings } = this;
    const { gravityX, gravityY, substeps, unitsPerMeter } = settings;
    this.loadIfRestored();
    const { engine, events } = this.simulated;
    this.changed.clear();
    this.newGround.length = 0;
    this.simulated.carried.clear();
    this.slept.set(this.slots.asleep);
    this.reweigh.clear();
    this.stirred.clear();
    this.belts = this.effects.belts();
    this.holders = this.joints.holders();
    this.simulated.linkParts();
    this.wakeForSettings();
    this.joints.removeGone();
    this.removeGone();
    const { parameters } = engine;
    const units = Math.fround(unitsPerMeter);
    if (parameters.lengthUnit !== units) {
      if (this.hasLiveBodies()) {
        throw new Error(
          "[physics2d-rapier] Physics2DSettings.unitsPerMeter cannot change while there are bodies",
        );
      }
      parameters.lengthUnit = units;
    }
    this.updateHolders();
    this.updateBodies();
    this.updateColliders();
    this.weigh();
    this.joints.update();
    this.simulated.linkParts();
    this.surroundings.place(dt, reach, this.placement);
    this.placeTwins();
    this.simulated.linkParts();
    this.wakeForMoves();
    this.wakeForChanges();
    for (const slot of awake) this.simulated.wake(slot);
    this.applyAreas();
    this.driveBelts();
    this.sweeps.prepare(dt, onlyGround);
    this.pairs.begin();
    this.joints.begin();
    // What a joint held can only be read after a step, and a hit that breaks one is over after a substep.
    const steps = this.joints.canBreak() ? substeps : 1;
    parameters.dt = dt / steps;
    parameters.numSolverIterations = substeps / steps;
    for (let i = 0; i < steps; i++) {
      engine.step(gravityX, gravityY, events, this.pairs);
      this.bounces.apply(dt / steps);
      this.joints.measure();
    }
    this.readPoses();
  }

  private hasLiveBodies(): boolean {
    const { colliderEntity, count, has } = this.slots;
    for (let slot = 1; slot < count; slot++) {
      if ((has[slot]! & Has.Body) !== 0 || colliderEntity[slot] !== 0) return true;
    }
    return false;
  }

  private wakeForSettings(): void {
    const { settings, slots } = this;
    const { gravity } = slots;
    const isSame = gravity[0] === settings.gravityX && gravity[1] === settings.gravityY;
    gravity[0] = settings.gravityX;
    gravity[1] = settings.gravityY;
    if (isSame && settings.sleepTime > 0) return;
    for (let slot = 1; slot < slots.count; slot++) this.simulated.wake(slot);
  }

  private removeGone(): void {
    const { slots, world } = this;
    for (let slot = 1; slot < slots.count; slot++) {
      const entity = slots.colliderEntity[slot]! as EntityId;
      if (entity === NULL_ENTITY) continue;
      const isThere =
        world.isAlive(entity) && world.has(entity, Collider2D) && world.has(entity, Transform2D);
      if (isThere && bodyOf(world, entity) === slots.owner[slot]) continue;
      this.forgetCollider(slot);
    }
    for (let slot = 1; slot < slots.count; slot++) {
      if ((slots.has[slot]! & Has.Body) === 0) continue;
      const entity = slots.bodyEntity[slot]! as EntityId;
      const isBody =
        world.isAlive(entity) && world.has(entity, RigidBody2D) && isMoving(world, entity);
      const isWanted = isBody
        ? slots.bodyType[slot] !== BodyType.Static
        : slots.bodyType[slot] === BodyType.Static &&
          this.holders.has(slot) &&
          world.isAlive(entity);
      if (!isWanted) this.removeBody(slot);
    }
    // Those of another history, after a restore.
    const { outlines } = this.surroundings;
    for (const slot of outlines.slots())
      if (slots.colliderEntity[slot] === 0) outlines.remove(slot);
  }

  /** What holds a joint and does not move needs a body for it: one for the world, one for each such entity. */
  private updateHolders(): void {
    const { holders, simulated, slots, world } = this;
    const origin = { x: 0, y: 0, rotation: 0 };
    const still = { vx: 0, vy: 0, angular: 0 };
    for (const slot of [0, ...[...holders].sort((a, b) => a - b)]) {
      if (slots.has[slot]! & Has.Body) continue;
      slots.body[slot] = simulated.addBody(slot, BodyType.Static, origin, still);
      slots.has[slot]! |= Has.Body;
      slots.bodyType[slot] = BodyType.Static;
      slots.bodyEntity[slot] = slot === 0 ? NULL_ENTITY : world.entityAtSlot(slot as SlotIndex);
    }
  }

  private removeBody(slot: number): void {
    const { simulated, slots } = this;
    simulated.wake(slot);
    for (let joint = 1; joint < slots.count; joint++) {
      if ((slots.has[joint]! & Has.Joint) === 0) continue;
      if (slots.jointA[joint] === slot || slots.jointB[joint] === slot) this.joints.remove(joint);
    }
    for (let part = 1; part < slots.count; part++) {
      if (slots.colliderEntity[part] !== 0 && simulated.ownerSlot(part) === slot)
        this.forgetCollider(part);
    }
    simulated.removeBody(slots.body[slot]!);
    slots.has[slot]! &= ~Has.Body;
    slots.body[slot] = slots.bodyEntity[slot] = slots.bodyType[slot] = slots.bodyPrint[slot] = 0;
    slots.asleep[slot] = slots.areas[slot] = slots.radius[slot] = slots.rest[slot] = 0;
    simulated.clearPose(slot);
  }

  private forgetCollider(slot: number): void {
    const { slots } = this;
    const owner = this.simulated.ownerSlot(slot);
    // It may have stood on it.
    this.simulated.wake(owner);
    this.takeOut(slot);
    if (this.simulated.isDynamic(owner)) this.reweigh.add(owner);
    slots.colliderEntity[slot] = slots.owner[slot] = slots.colliderPrint[slot] = 0;
    this.surroundings.outlines.remove(slot);
  }

  /** Removes what there is of a collider in the simulated world, and wakes what touches it. */
  private takeOut(slot: number, wakes = true): void {
    const { simulated, slots } = this;
    const entity = slots.colliderEntity[slot]! as EntityId;
    const owner = slots.owner[slot]! as EntityId;
    for (const [flag, column] of [
      [Has.Collider, slots.collider],
      [Has.Twin, slots.twin],
      [Has.Still, slots.still],
    ] as const) {
      if ((slots.has[slot]! & flag) === 0) continue;
      const handle = column[slot]!;
      if (wakes && !simulated.engine.colliders.coIsSensor(handle)) simulated.wakeTouching(handle);
      simulated.removeCollider(handle, entity, owner);
      column[slot] = 0;
    }
    if (slots.has[slot]! & Has.Belt) {
      simulated.removeBody(slots.belt[slot]!);
      slots.belt[slot] = 0;
    }
    slots.has[slot]! &= ~(Has.Collider | Has.Twin | Has.Still | Has.Belt);
    slots.form[slot] = 0;
  }

  private updateBodies(): void {
    const { colliders, place, simulated, slots, velocity: v, world } = this;
    const { pose } = slots;
    for (const slot of this.bodyQuery.slots()) {
      const entity = world.entityAtSlot(slot as SlotIndex);
      for (const def of [Transform2D, Velocity2D]) {
        if (!world.has(entity, def)) {
          throw new Error(`[physics2d] entity ${entity} has RigidBody2D but no ${def.name}`);
        }
      }
      const type = this.body.type[slot]!;
      if (type === BodyType.Static) continue;
      if (!colliders.frames.canMove(entity)) {
        throw new Error(`[physics2d] entity ${entity}: cannot move it inside a parent of scale 0`);
      }
      colliders.frames.of(entity, place);
      const now = [place.x, place.y, place.rotation, v.vx[slot]!, v.vy[slot]!, v.angular[slot]!];
      if (!now.every(Number.isFinite)) {
        const name = now.slice(0, 3).every(Number.isFinite) ? "Velocity2D" : "Transform2D";
        throw new Error(`[physics2d] entity ${entity}: ${name} is not finite`);
      }
      // Rapier's rotation lock prevents torque but retains any prescribed spin.
      if (type === BodyType.Dynamic && this.body.fixedRotation[slot] === 1) now[5] = 0;
      const at = POSE * slot;
      const isNew = (slots.has[slot]! & Has.Body) === 0;
      if (isNew) {
        const [vx, vy, angular] = [now[3]!, now[4]!, now[5]!];
        slots.body[slot] = simulated.addBody(slot, type, place, { vx, vy, angular });
        slots.has[slot]! |= Has.Body;
        slots.bodyEntity[slot] = entity;
        slots.bodyType[slot] = type;
        pose.set(now, at);
      }
      this.updateBodyValues(slot, type);
      const body = slots.body[slot]!;
      const differs = (i: number) => Math.fround(now[i]!) !== pose[at + i];
      const isMoved = differs(0) || differs(1) || differs(2);
      const isPushed = differs(3) || differs(4) || differs(5);
      const moves = now[3] !== 0 || now[4] !== 0 || now[5] !== 0;
      const wantsSleep =
        type === BodyType.Dynamic && this.body.sleeping[slot] === 1 && this.settings.sleepTime > 0;
      const canSleep = this.body.canSleep[slot] === 1;
      if (slots.asleep[slot] === 1 && (isMoved || isPushed || !wantsSleep || !canSleep))
        simulated.wake(slot);
      if (isMoved && type === BodyType.Kinematic) {
        simulated.carried.add(slot);
        this.wakeNeighbours(slot);
      }
      if (isMoved || simulated.isDriven(slot)) {
        const { bodies } = simulated.engine;
        bodies.rbSetTranslation(body, now[0]!, now[1]!, true);
        bodies.rbSetRotation(body, now[2]!, true);
      }
      if (isPushed) simulated.setVelocity(body, now[3]!, now[4]!, now[5]!);
      if (isMoved || isPushed) pose.set(now, at);
      // Who slept before and does not now was woken by something in this step.
      if (wantsSleep && canSleep && !moves && slots.asleep[slot] === 0 && this.slept[slot] === 0) {
        simulated.sleep(slot);
      }
    }
  }

  private wakeNeighbours(slot: number): void {
    this.simulated.eachNeighbour(slot, (other) => this.simulated.wake(other));
  }

  private updateBodyValues(slot: number, type: number): void {
    const { body, simulated, slots } = this;
    floats.fill(0);
    floats[0] = type;
    floats[1] = body.mass[slot]!;
    floats[2] = body.linearDamping[slot]!;
    floats[3] = body.angularDamping[slot]!;
    floats[4] = body.gravityScale[slot]!;
    floats[5] = body.fixedRotation[slot]!;
    const print = xxHash32Words(words) || 1;
    if (slots.bodyPrint[slot] === print) return;
    if (slots.bodyPrint[slot] !== 0) simulated.wake(slot);
    slots.bodyPrint[slot] = print;
    const { bodies } = simulated.engine;
    const handle = slots.body[slot]!;
    if (slots.bodyType[slot] !== type) {
      const { Dynamic, KinematicVelocityBased } = this.rapier.raw.RawRigidBodyType;
      bodies.rbSetBodyType(
        handle,
        type === BodyType.Dynamic ? Dynamic : KinematicVelocityBased,
        true,
      );
      slots.bodyType[slot] = type;
    }
    bodies.rbLockRotations(handle, body.fixedRotation[slot] === 1, false);
    this.setField(
      slot,
      body.gravityScale[slot]!,
      body.linearDamping[slot]!,
      body.angularDamping[slot]!,
    );
    if (type === BodyType.Dynamic) this.reweigh.add(slot);
  }

  private setField(slot: number, gravityScale: number, linear: number, angular: number): void {
    const { bodies } = this.simulated.engine;
    const handle = this.slots.body[slot]!;
    bodies.rbSetGravityScale(handle, gravityScale, false);
    bodies.rbSetLinearDamping(handle, linear);
    bodies.rbSetAngularDamping(handle, angular);
  }

  private updateColliders(): void {
    const { colliders, place, slots, world } = this;
    const { outlines } = this.surroundings;
    this.hasMovingSensor = false;
    const radii = new Map<number, number>();
    for (const slot of this.colliderQuery.slots()) {
      const entity = world.entityAtSlot(slot as SlotIndex);
      const owner = bodyOf(world, entity);
      const body = entitySlot(owner);
      slots.colliderEntity[slot] = entity;
      slots.owner[slot] = owner;
      const belt = this.belts.get(slot);
      if (isMoving(world, owner)) {
        if (this.c.isSensor[slot] === 1) this.hasMovingSensor = true;
        // One from before this was part of a moving body, or from another history that a restore has ended.
        outlines.remove(slot);
        this.updatePart(slot, entity, owner, belt);
        radii.set(body, Math.max(radii.get(body) ?? 0, slots.partRadius[slot]!));
        continue;
      }
      colliders.frames.of(entity, place);
      const print = this.prints.of(slot, place.x, place.y, place.rotation);
      if (this.outlinePrints[slot] !== print || !outlines.get(slot)) {
        this.outlinePrints[slot] = print;
        const corners =
          this.c.isSensor[slot] === 0 && this.c.oneWay[slot] === 0
            ? this.shapes.cornersOf(slot, entity, place)
            : undefined;
        const { minX, minY, maxX, maxY } = this.shapes.bounds(slot, entity, place);
        const group = `${this.c.layer[slot]},${this.c.mask[slot]}`;
        outlines.set({ slot, minX, minY, maxX, maxY, group, ...(corners && { corners }) });
      }
      const whole = this.withEffects(print, slot, belt);
      if (slots.colliderPrint[slot] !== whole) {
        slots.colliderPrint[slot] = whole;
        this.changed.add(slot);
        outlines.changed.add(slot);
      }
    }
    for (const slot of this.bodyQuery.slots()) {
      if (slots.has[slot]! & Has.Body) slots.radius[slot] = radii.get(slot) ?? 0;
    }
  }

  /** What the outlines were made from. Not in the Arena: they are derived. */
  private readonly outlinePrints = new Uint32Array(0x10000);

  private withEffects(print: number, slot: number, belt: Belt | undefined): number {
    if (!belt && !this.holders.has(slot)) return print;
    floats.fill(0);
    floats[0] = print;
    floats[1] = belt?.vx ?? 0;
    floats[2] = belt?.vy ?? 0;
    floats[3] = belt?.angular ?? 0;
    floats[4] = this.holders.has(slot) ? 1 : 0;
    return xxHash32Words(words) || 1;
  }

  /** A collider of a moving body. Leaves its place relative to the body in `this.place`. */
  private updatePart(
    slot: number,
    entity: EntityId,
    owner: EntityId,
    belt: Belt | undefined,
  ): void {
    const { c, place, shapes, simulated, slots } = this;
    const body = entitySlot(owner);
    localPlace(this.colliders.frames, entity, owner, place);
    // Never that of the same collider without a body.
    const print = this.withEffects(
      (this.prints.of(slot, place.x, place.y, place.rotation) ^ OF_BODY) >>> 0,
      slot,
      belt,
    );
    if (belt && slots.bodyType[body] === BodyType.Dynamic) {
      throw new Error(
        `[physics2d-rapier] entity ${entity}: SurfaceVelocity2D on a dynamic body is not supported`,
      );
    }
    if (slots.colliderPrint[slot] === print) return;
    if (slots.colliderPrint[slot] !== 0) {
      simulated.wake(body);
      this.takeOut(slot);
    }
    slots.partRadius[slot] = shapes.bounds(slot, entity, place).radius;
    slots.thickness[slot] = shapes.thickness(slot, entity, place);
    const corners =
      belt && c.isSensor[slot] === 0 ? shapes.cornersOf(slot, entity, place) : undefined;
    this.put(slot, entity, corners && sidesOf(corners), slots.body[body]!, belt);
    slots.colliderPrint[slot] = print;
    if (simulated.isDynamic(body)) this.reweigh.add(body);
  }

  /**
   * Adds the collider in `slot` at `this.place`, which is relative to `body` if there is one. With an outline that is what
   * bodies touch.
   */
  private put(
    slot: number,
    entity: EntityId,
    outline: Outline | undefined,
    body: number | undefined,
    belt: Belt | undefined,
  ): void {
    const { place, shapes, simulated, slots } = this;
    const [driven, still] =
      belt && outline ? sidesWith(belt, outline, place.rotation) : [outline, undefined];
    const isSplit = still !== undefined && still.segments.length > 0;
    const add = (shape: PlacedShape, role: number, on = body) =>
      simulated.addCollider(slot, role, {
        ...shape,
        ...this.surfaceOf(slot),
        // Who may touch the moving sides has to be asked for when there are others.
        ...(isSplit && { hooks: this.pairs.hooksOf(slot) | Hooks.Contacts }),
        isSensor: role === Role.Twin || this.c.isSensor[slot] === 1,
        ...(on !== undefined && { body: on }),
      });
    if (belt) {
      const still = { vx: 0, vy: 0, angular: 0 };
      slots.belt[slot] = simulated.addBody(-1, BodyType.Kinematic, frame(), still);
      slots.has[slot]! |= Has.Belt;
    }
    const shape = driven
      ? driven.segments.length > 0 && shapes.outline(driven)
      : shapes.solid(slot, entity, place);
    if (shape) {
      slots.collider[slot] = belt
        ? add(
            { ...shape, x: shape.x - place.x, y: shape.y - place.y },
            Role.Main,
            slots.belt[slot]!,
          )
        : add(shape, Role.Main);
      slots.has[slot]! |= Has.Collider;
    }
    if (!isSplit) return;
    slots.still[slot] = add(shapes.outline(still), Role.Still);
    slots.has[slot]! |= Has.Still;
  }

  private surfaceOf(slot: number) {
    return {
      friction: this.c.friction[slot]!,
      groups: this.pairs.groupsOf(slot),
      hooks: this.pairs.hooksOf(slot),
    };
  }

  private weigh(): void {
    const { masses, simulated, slots } = this;
    for (const slot of [...this.reweigh].sort((a, b) => a - b)) {
      if (!simulated.isDynamic(slot)) continue;
      masses.of(slot);
      const center = new this.rapier.raw.RawVector(masses.cx, masses.cy);
      const inertia = masses.invInertia > 0 ? 1 / masses.invInertia : 0;
      const { bodies, colliders } = simulated.engine;
      bodies.rbSetAdditionalMassProperties(slots.body[slot]!, masses.mass, center, inertia, false);
      bodies.rbRecomputeMassPropertiesFromColliders(slots.body[slot]!, colliders);
      center.free();
      // Rapier keeps the points of a contact relative to the centre of mass, until something about the collider is set.
      simulated.eachPart(slot, (part) => {
        if ((slots.has[part]! & Has.Collider) === 0) return;
        const handle = slots.collider[part]!;
        colliders.coTranslationWrtParent(handle, this.scratch);
        colliders.coSetTranslationWrtParent(handle, this.scratch[0]!, this.scratch[1]!);
      });
    }
  }

  private readonly placement: Placement = {
    formOf: (slot) => this.formOf(slot),
    add: (slot, form) => this.putStatic(slot, form),
    // The print of a static collider tells whether bodies have to wake, not what is near.
    remove: (slot) => this.takeOut(slot, this.changed.has(slot)),
    addGround: (part, isNew) => {
      if (isNew) this.newGround.push(part);
      this.simulated.addGround(part, {
        ...(part.outline ? this.shapes.outline(part.outline) : this.shapes.round(part.hulls[0]!)),
        ...this.pairs.ofGround(part),
        friction: part.surface.friction,
      });
    },
    removeGround: (placed, isGone) => {
      if (isGone) this.simulated.wakeTouching(placed.handle);
      this.simulated.removeGround(placed);
    },
  };

  private formOf(slot: number): number {
    const { outlines } = this.surroundings;
    const hasOutline = outlines.get(slot)!.corners !== undefined;
    floats.fill(0);
    floats[0] = this.slots.colliderPrint[slot]!;
    floats[1] = hasOutline ? outlines.outline(slot).version : 0;
    return xxHash32Words(words) || 1;
  }

  private putStatic(slot: number, form: number): void {
    const { slots } = this;
    const { outlines } = this.surroundings;
    const entity = this.world.entityAtSlot(slot as SlotIndex);
    this.colliders.frames.of(entity, this.place);
    slots.form[slot] = form;
    const outline = outlines.get(slot)!.corners && outlines.outline(slot);
    this.put(slot, entity, outline, this.holderOf(slot), this.belts.get(slot));
  }

  /** The fixed body of a static collider that holds a joint: what a joint connects does not collide. */
  private holderOf(slot: number): number | undefined {
    const { slots } = this;
    const holder = entitySlot(slots.owner[slot]! as EntityId);
    return slots.has[holder]! & Has.Body ? slots.body[holder]! : undefined;
  }

  /** A moving sensor has to meet the inside of static colliders too, not only their outline. */
  private placeTwins(): void {
    const { place, simulated, slots, world } = this;
    const { outlines } = this.surroundings;
    for (let slot = 1; slot < slots.count; slot++) {
      const isPlaced = slots.form[slot] !== 0 && outlines.get(slot)!.corners !== undefined;
      const has = (slots.has[slot]! & Has.Twin) !== 0;
      const needs = isPlaced && this.hasMovingSensor;
      if (has === needs) continue;
      const entity = world.entityAtSlot(slot as SlotIndex);
      if (has) {
        simulated.removeCollider(slots.twin[slot]!, entity, slots.owner[slot]! as EntityId);
        slots.twin[slot] = 0;
        slots.has[slot]! &= ~Has.Twin;
        continue;
      }
      this.colliders.frames.of(entity, place);
      const body = this.holderOf(slot);
      slots.twin[slot] = simulated.addCollider(slot, Role.Twin, {
        ...this.shapes.solid(slot, entity, place)!,
        ...this.surfaceOf(slot),
        isSensor: true,
        ...(body !== undefined && { body }),
      });
      slots.has[slot]! |= Has.Twin;
    }
  }

  /** A moving surface only passes its velocity on: in each step it starts again where its collider is. */
  private driveBelts(): void {
    const { belts, place, simulated, slots } = this;
    const { bodies } = simulated.engine;
    simulated.eachGround(({ belt, part }) => {
      if (belt === undefined) return;
      const [vx, vy] = part!.velocity!;
      bodies.rbSetTranslation(belt, 0, 0, true);
      simulated.setVelocity(belt, vx, vy, 0);
    });
    for (const [slot, { angular, vx, vy }] of belts) {
      if ((slots.has[slot]! & Has.Belt) === 0) continue;
      const owner = simulated.ownerSlot(slot);
      const at = POSE * owner;
      const isPart = simulated.isKinematic(owner);
      this.colliders.frames.of(slots.colliderEntity[slot]! as EntityId, place);
      const [c, s] = [detCos(place.rotation), detSin(place.rotation)];
      const turn = isPart ? slots.pose[at + 5]! : 0;
      const [ax, ay] = isPart ? [place.x - slots.pose[at]!, place.y - slots.pose[at + 1]!] : [0, 0];
      const [bx, by] = isPart ? [slots.pose[at + 3]!, slots.pose[at + 4]!] : [0, 0];
      const handle = slots.belt[slot]!;
      bodies.rbSetTranslation(handle, place.x, place.y, true);
      bodies.rbSetRotation(handle, isPart ? slots.pose[at + 2]! : 0, true);
      simulated.setVelocity(
        handle,
        bx - turn * ay + c * vx - s * vy,
        by + turn * ax + s * vx + c * vy,
        turn + angular,
      );
    }
  }

  /** Who touches a body that moves on its own, or hangs on it, cannot sleep. */
  private wakeForMoves(): void {
    const { slots } = this;
    for (let slot = 1; slot < slots.count; slot++)
      if (this.simulated.isDriven(slot)) this.wakeNeighbours(slot);
  }

  /** Static ground or a static collider that came or changed wakes who is in it, but not who is as new as it is. */
  private wakeForChanges(): void {
    const { c, changed, geometry, newGround, simulated, slots } = this;
    const reach = REACH * this.settings.unitsPerMeter;
    const solid = [...changed].filter((slot) => c.isSensor[slot] === 0);
    if (solid.length === 0 && newGround.length === 0) return;
    for (let body = 1; body < slots.count; body++) {
      if (this.slept[body] === 0) continue;
      const at = POSE * body;
      const [x, y, far] = [slots.pose[at]!, slots.pose[at + 1]!, slots.radius[body]! + reach];
      const isNear = ({ maxX, maxY, minX, minY }: Bounds) =>
        x + far >= minX && x - far <= maxX && y + far >= minY && y - far <= maxY;
      for (const part of newGround) {
        if (slots.asleep[body] === 0) break;
        if (!isNear(part)) continue;
        const { layer, mask } = part.surface;
        simulated.eachPart(body, (slot) => {
          if (c.isSensor[slot] === 1) return;
          if ((layer & c.mask[slot]!) === 0 || (c.layer[slot]! & mask) === 0) return;
          if (geometry.gapToGround(part, slot) <= reach) simulated.wake(body);
        });
      }
      for (const slot of solid) {
        if (slots.asleep[body] === 0) break;
        if (!isNear(this.surroundings.outlines.get(slot)!)) continue;
        simulated.eachPart(body, (part) => {
          if (c.isSensor[part] === 1 || !this.pairs.match(slot, part)) return;
          if (geometry.gap(slot, part) <= reach) simulated.wake(body);
        });
      }
    }
  }

  private applyAreas(): void {
    const { body, rapier, settings, simulated, slots } = this;
    const inside = new Set<number>();
    this.effects.eachInside(
      (slot) => simulated.isDynamic(slot),
      (slot, out) => void simulated.engine.bodies.rbWorldCom(slots.body[slot]!, out),
      (slot, effect, print, areas) => {
        inside.add(slot);
        if (slots.areas[slot] !== print && this.slept[slot] === 1) simulated.wake(slot);
        slots.areas[slot] = print;
        if (areas.some((area) => this.isCarried(area))) this.stirred.add(slot);
        if (slots.asleep[slot] === 1) return;
        const { engine } = simulated;
        const mass = engine.bodies.rbMass(slots.body[slot]!);
        const scale = body.gravityScale[slot]! * mass;
        const extra = new rapier.raw.RawVector(
          (effect.gravityX - settings.gravityX) * scale,
          (effect.gravityY - settings.gravityY) * scale,
        );
        engine.bodies.rbResetForces(slots.body[slot]!, false);
        engine.bodies.rbAddForce(slots.body[slot]!, extra, false);
        extra.free();
        this.setField(
          slot,
          body.gravityScale[slot]!,
          body.linearDamping[slot]! + effect.linearDamping,
          body.angularDamping[slot]! + effect.angularDamping,
        );
      },
    );
    for (let slot = 1; slot < slots.count; slot++) {
      if (slots.areas[slot] === 0 || inside.has(slot)) continue;
      slots.areas[slot] = 0;
      simulated.wake(slot);
      simulated.engine.bodies.rbResetForces(slots.body[slot]!, false);
      this.setField(
        slot,
        body.gravityScale[slot]!,
        body.linearDamping[slot]!,
        body.angularDamping[slot]!,
      );
    }
  }

  private isCarried(area: EntityId): boolean {
    const slot = entitySlot(bodyOf(this.world, area));
    if ((this.slots.has[slot]! & Has.Body) === 0) return false;
    const at = POSE * slot;
    return [3, 4, 5].some((i) => this.slots.pose[at + i] !== 0);
  }

  private readPoses(): void {
    const { poses, scratch, simulated, slots } = this;
    const { bodies } = simulated.engine;
    for (let slot = 1; slot < slots.count; slot++) {
      if ((slots.has[slot]! & Has.Body) === 0 || slots.bodyType[slot] === BodyType.Static) continue;
      const body = slots.body[slot]!;
      const at = POSE * slot;
      this.sleeps[slot] = slots.asleep[slot]!;
      if (this.sleeps[slot] === 1) {
        poses.set(slots.pose.subarray(at, at + POSE), at);
        continue;
      }
      bodies.rbTranslation(body, scratch);
      poses[at] = scratch[0]!;
      poses[at + 1] = scratch[1]!;
      poses[at + 2] = bodies.rbRotation(body);
      if (slots.bodyType[slot] === BodyType.Kinematic) {
        // Its velocity is what the game says.
        poses.set(slots.pose.subarray(at + 3, at + POSE), at + 3);
        continue;
      }
      bodies.rbLinvel(body, scratch);
      poses[at + 3] = scratch[0]!;
      poses[at + 4] = scratch[1]!;
      poses[at + 5] = bodies.rbAngvel(body);
    }
  }

  /** Slot of a body that got to where static colliders may be missing, 0 if none. */
  private findOutside(dt: number, reach: number): number {
    const { poses, simulated, slots } = this;
    for (let slot = 1; slot < slots.count; slot++) {
      if (!simulated.isDynamic(slot) || slots.asleep[slot] === 1 || slots.radius[slot] === 0)
        continue;
      const at = POSE * slot;
      if (isOutside(slots, slot, poses[at]!, poses[at + 1]!, dt, reach)) return slot;
    }
    return 0;
  }

  private throwLost(slot: number): never {
    const { poses, slots } = this;
    const at = POSE * slot;
    const dx = poses[at]! - slots.pose[at]!;
    const dy = poses[at + 1]! - slots.pose[at + 1]!;
    const vx = poses[at + 3]!;
    const vy = poses[at + 4]!;
    const speed = Math.sqrt(vx * vx + vy * vy);
    throw new Error(
      `[physics2d-rapier] entity ${slots.bodyEntity[slot]} moved ${Math.sqrt(dx * dx + dy * dy)} units in one step, at ${speed} units per second`,
    );
  }

  /** What still changes the simulated world after the step. */
  private settle(dt: number): void {
    this.resting.run(dt, this.poses, this.stirred, (collider) => this.belts.has(collider));
    this.simulated.sleepOn();
    this.pairs.settle();
    this.simulated.save(this.overlaps.update());
  }

  /** Writes the components and sends the events. */
  private publish(dt: number): void {
    const { body, colliders, poses, slots, transform: t, velocity: v } = this;
    const { frames } = colliders;
    this.events.emit();
    this.overlaps.emit();
    const nested: { readonly entity: EntityId; readonly depth: number }[] = [];
    for (let slot = 1; slot < slots.count; slot++) {
      if ((slots.has[slot]! & Has.Body) === 0 || slots.bodyType[slot] === BodyType.Static) continue;
      const entity = slots.bodyEntity[slot]! as EntityId;
      if (slots.bodyType[slot] === BodyType.Dynamic) body.sleeping[slot] = slots.asleep[slot]!;
      const at = POSE * slot;
      let depth = 0;
      for (let e = frames.parentOf(entity); e !== NULL_ENTITY; e = frames.parentOf(e)) depth++;
      if (depth > 0) nested.push({ entity, depth });
      if (slots.bodyType[slot] === BodyType.Dynamic) {
        v.vx[slot] = slots.pose[at + 3] = poses[at + 3]!;
        v.vy[slot] = slots.pose[at + 4] = poses[at + 4]!;
        v.angular[slot] = slots.pose[at + 5] = poses[at + 5]!;
      }
      if (depth > 0 || this.sleeps[slot] === 1) continue;
      if (slots.bodyType[slot] === BodyType.Kinematic) {
        // Exactly, and not as Rapier rounds it: the character controller asks how far it came.
        t.x[slot]! += v.vx[slot]! * dt;
        t.y[slot]! += v.vy[slot]! * dt;
        t.rotation[slot]! += v.angular[slot]! * dt;
        slots.pose[at] = t.x[slot]!;
        slots.pose[at + 1] = t.y[slot]!;
        slots.pose[at + 2] = t.rotation[slot]!;
        continue;
      }
      t.x[slot] = slots.pose[at] = poses[at]!;
      t.y[slot] = slots.pose[at + 1] = poses[at + 1]!;
      t.rotation[slot]! += wrapAngle(poses[at + 2]! - t.rotation[slot]!);
      slots.pose[at + 2] = t.rotation[slot]!;
    }
    nested.sort((a, b) => a.depth - b.depth || entitySlot(a.entity) - entitySlot(b.entity));
    for (const { entity } of nested) this.writeNested(entity);
    this.joints.finish(dt / this.settings.substeps);
  }

  /** The parents have their new places already. */
  private writeNested(entity: EntityId): void {
    const { colliders, place, poses, slots } = this;
    const slot = entitySlot(entity);
    const at = POSE * slot;
    colliders.frames.of(entity, place);
    const rotation = place.rotation + wrapAngle(poses[at + 2]! - place.rotation);
    colliders.frames.moveTo(entity, poses[at]!, poses[at + 1]!, rotation);
    // Rounding on the way to the parent's coordinates is no move by the game.
    colliders.frames.of(entity, place);
    slots.pose[at] = place.x;
    slots.pose[at + 1] = place.y;
    slots.pose[at + 2] = place.rotation;
  }
}

function sidesOf(corners: readonly number[]): Outline {
  const n = corners.length;
  return outlineOf(
    corners.flatMap((_, i) => (i % 2 ? [] : [0, 1, 2, 3].map((k) => corners[(i + k) % n]!))),
  );
}

/** `rotation` is that of the collider in the coordinates of the outline. */
function sidesWith({ vx, vy }: Belt, { segments }: Outline, rotation: number): [Outline, Outline] {
  const [c, s] = [detCos(rotation), detSin(rotation)];
  return splitByVelocity(segments, c * vx - s * vy, s * vx + c * vy);
}
