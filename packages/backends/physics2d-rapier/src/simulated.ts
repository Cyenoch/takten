import { entitySlot, type EntityId } from "@takten/ecs";
import { BodyType } from "@takten/physics2d";

import { EngineWorld } from "./engineWorld";
import type { Image } from "./image";
import type { Rapier, Raw } from "./rapier";
import { Has, POSE, type Slots } from "./slots";
import type { GroundPart } from "./terrain";

/** Which of the colliders of a slot a handle is. */
export const Role = { Main: 0, Twin: 1, Still: 2 } as const;
const ROLES = 4;
/** Instead of slot and role. */
const GROUND = -1;
/** Block, id, source, owner, tag and whether there is a belt, nothing, then the two handles. */
const GROUND_WORDS = 10;

const COLLISION_EVENTS = 1;
const Combine = { multiply: 2, max: 3 } as const;
/** A moving body with a dynamic one; for sensors also with everything else that is not static. */
const WITH_DYNAMIC = 15;
const WITH_MOVING = 15 | 8704 | 52224;

const ORIGIN = { x: 0, y: 0, rotation: 0 };
const STILL = { vx: 0, vy: 0, angular: 0 };

export interface ColliderOptions {
  readonly shape: Raw<"RawShape">;
  readonly x?: number;
  readonly y?: number;
  readonly angle?: number;
  readonly friction: number;
  readonly isSensor?: boolean;
  readonly groups?: number;
  readonly hooks?: number;
  /** Handle of its body. Without one it never moves. */
  readonly body?: number;
}

export interface Contact {
  readonly nx: number;
  readonly ny: number;
  readonly x: number;
  readonly y: number;
}

/** `distance` is that at the start of the step. */
export interface ContactPoint extends Contact {
  readonly distance: number;
}

/** A part of the static ground that is in the simulated world. */
export interface PlacedGround {
  readonly block: number;
  readonly id: number;
  readonly source: number;
  readonly owner: EntityId;
  readonly tag: number;
  readonly handle: number;
  /** The body that gives a moving surface its velocity. */
  readonly belt: number | undefined;
  /** Not in the state. Once `Surroundings` has placed everything it is there. */
  part: GroundPart | undefined;
}

/** What a collider was that is not there any more: its contacts end in the next step. */
export interface Gone {
  readonly entity: EntityId;
  readonly owner: EntityId;
  /** Of static ground, else undefined. */
  readonly tag: number | undefined;
  readonly role: number;
  readonly isSensor: boolean;
  readonly hasTwin: boolean;
  readonly moves: boolean;
  /** Its contacts by the handle of the other one, the normal away from it. */
  readonly contacts: ReadonlyMap<number, Contact>;
}

/** The simulated world, and who is who in it. */
export class Simulated {
  engine: EngineWorld;
  events;
  readonly gone = new Map<number, Gone>();
  /** Static ground in the simulated world by block. In order of insertion, which is also in the image. */
  readonly ground = new Map<number, PlacedGround[]>();
  private readonly groundByHandle = new Map<number, PlacedGround>();
  /** Counts up when the state was replaced by another one. */
  loads = 0;
  private readonly colliders = new Map<number, number>();
  private readonly bodies = new Map<number, number>();
  private readonly scratch = new Float32Array(2);

  constructor(
    readonly rapier: Rapier,
    readonly slots: Slots,
    private readonly image: Image,
    private readonly fixedRotation: Uint8Array,
  ) {
    this.engine = EngineWorld.empty(rapier);
    this.events = new rapier.raw.RawEventQueue(false);
  }

  /** Takes over the state in the Arena, if that is not the one that is here. */
  loadIfRestored(): void {
    const { image, rapier, slots } = this;
    if (!image.restored.yes) return;
    const engine =
      image.size === 0 ? EngineWorld.empty(rapier) : EngineWorld.restore(rapier, image.world);
    this.engine.free();
    this.engine = engine;
    image.restored.yes = false;
    this.loads++;
    this.gone.clear();
    this.events.clear();
    this.colliders.clear();
    this.bodies.clear();
    this.ground.clear();
    this.groundByHandle.clear();
    const table = image.ground.slice();
    const words = new Uint32Array(table.buffer);
    const handles = new Float64Array(table.buffer);
    for (let i = 0; i < words.length; i += GROUND_WORDS) {
      this.rememberGround({
        block: words[i]!,
        id: words[i + 1]!,
        source: words[i + 2]!,
        owner: words[i + 3]! as EntityId,
        tag: words[i + 4]! & 0xff,
        handle: handles[i / 2 + 3]!,
        belt: words[i + 4]! > 0xff ? handles[i / 2 + 4]! : undefined,
        part: undefined,
      });
    }
    for (let slot = 0; slot < slots.count; slot++) {
      const has = slots.has[slot]!;
      if (has & Has.Body) this.bodies.set(slots.body[slot]!, slot);
      if (has & Has.Collider) this.colliders.set(slots.collider[slot]!, slot * ROLES);
      if (has & Has.Twin) this.colliders.set(slots.twin[slot]!, slot * ROLES + Role.Twin);
      if (has & Has.Still) this.colliders.set(slots.still[slot]!, slot * ROLES + Role.Still);
    }
  }

  /** The next step starts from the last state that was saved, and frees what is here now. */
  discard(): void {
    // What an error has left in the middle of a step belongs to it forever.
    if (this.engine.isStuck) {
      this.engine = EngineWorld.empty(this.rapier);
      this.events = new this.rapier.raw.RawEventQueue(false);
    }
    this.image.restored.yes = true;
  }

  /** `overlaps`: of sensors with static ground, in whatever form. */
  save(overlaps: Uint8Array): void {
    const table = new ArrayBuffer(this.groundByHandle.size * 4 * GROUND_WORDS);
    const words = new Uint32Array(table);
    const handles = new Float64Array(table);
    let i = 0;
    for (const placed of this.ground.values()) {
      for (const { belt, block, handle, id, owner, source, tag } of placed) {
        words[i] = block;
        words[i + 1] = id;
        words[i + 2] = source;
        words[i + 3] = owner;
        words[i + 4] = tag | (belt === undefined ? 0 : 0x100);
        handles[i / 2 + 3] = handle;
        handles[i / 2 + 4] = belt ?? 0;
        i += GROUND_WORDS;
      }
    }
    this.engine.save((bytes) => this.image.write(bytes, new Uint8Array(table), overlaps));
  }

  slotOfBody(handle: number): number {
    const slot = this.bodies.get(handle);
    if (slot === undefined) throw new Error("[physics2d-rapier] a body that nobody made");
    return slot;
  }

  /** Slot of a collider, -1 for static ground. */
  slotOfCollider(handle: number): number {
    const at = this.colliders.get(handle);
    if (at === undefined) throw new Error("[physics2d-rapier] a collider that nobody made");
    return at < 0 ? -1 : Math.floor(at / ROLES);
  }

  roleOf(handle: number): number {
    const at = this.colliders.get(handle) ?? GROUND;
    return at < 0 ? Role.Main : at % ROLES;
  }

  /** Undefined for a collider of an entity. */
  groundAt(handle: number): PlacedGround | undefined {
    return this.groundByHandle.get(handle);
  }

  get groundCount(): number {
    return this.groundByHandle.size;
  }

  eachGround(visit: (placed: PlacedGround) => void): void {
    // In the order of the image: that of the handles can be another one after a restore.
    for (const inBlock of this.ground.values()) inBlock.forEach(visit);
  }

  private rememberGround(placed: PlacedGround): void {
    const { block, handle } = placed;
    const inBlock = this.ground.get(block);
    if (inBlock) inBlock.push(placed);
    else this.ground.set(block, [placed]);
    this.groundByHandle.set(handle, placed);
    this.colliders.set(handle, GROUND);
  }

  addGround(part: GroundPart, options: ColliderOptions): void {
    const { block, id, owner, source, surface, velocity } = part;
    const belt = velocity && this.addBody(-1, BodyType.Kinematic, ORIGIN, STILL);
    const handle = this.addCollider(-1, Role.Main, {
      ...options,
      ...(belt !== undefined && { body: belt }),
    });
    this.rememberGround({ block, id, source, owner, tag: surface.tag, handle, belt, part });
  }

  removeGround(placed: PlacedGround): void {
    const { belt, block, handle, owner, tag } = placed;
    this.removeCollider(handle, owner, owner, tag);
    if (belt !== undefined) this.removeBody(belt);
    this.groundByHandle.delete(handle);
    const inBlock = this.ground.get(block)!;
    if (inBlock.length === 1) this.ground.delete(block);
    else inBlock.splice(inBlock.indexOf(placed), 1);
  }

  addBody(
    slot: number,
    type: number,
    pose: { readonly x: number; readonly y: number; readonly rotation: number },
    velocity: { readonly vx: number; readonly vy: number; readonly angular: number },
  ): number {
    const { raw } = this.rapier;
    const at = new raw.RawVector(pose.x, pose.y);
    const turn = raw.RawRotation.fromAngle(pose.rotation);
    const speed = new raw.RawVector(velocity.vx, velocity.vy);
    const zero = raw.RawVector.zero();
    const { Dynamic, Fixed, KinematicVelocityBased } = raw.RawRigidBodyType;
    const handle = this.engine.bodies.createRigidBody(
      true,
      at,
      turn,
      1,
      0,
      true,
      zero,
      speed,
      velocity.angular,
      0,
      true,
      true,
      true,
      0,
      0,
      type === BodyType.Dynamic
        ? Dynamic
        : type === BodyType.Static
          ? Fixed
          : KinematicVelocityBased,
      // Who sleeps is decided here: Rapier has no setting for the time, and needs other rules for moving surfaces.
      false,
      false,
      0,
      false,
      0,
      0,
      0,
    );
    for (const temporary of [at, turn, speed, zero]) temporary.free();
    if (slot >= 0) this.bodies.set(handle, slot);
    return handle;
  }

  removeBody(handle: number): void {
    const { bodies, colliders, islands, joints, multibodies, softBodies } = this.engine;
    bodies.remove(handle, islands, colliders, softBodies, joints, multibodies);
    this.bodies.delete(handle);
  }

  /** `slot` -1: static ground. */
  addCollider(slot: number, role: number, options: ColliderOptions): number {
    const { raw } = this.rapier;
    const { x = 0, y = 0, angle = 0, shape, friction, body } = options;
    const { isSensor = false, groups = 0xffffffff, hooks = 0 } = options;
    const at = new raw.RawVector(x, y);
    const zero = raw.RawVector.zero();
    const turn = raw.RawRotation.fromAngle(angle);
    const handle = this.engine.colliders.createCollider(
      true,
      shape,
      at,
      turn,
      0,
      0,
      zero,
      0,
      // The mass is that of the body.
      0,
      // Two roots multiplied are the root of the product. What bounces is decided in `Bounces`.
      Math.sqrt(friction),
      0,
      Combine.multiply,
      Combine.max,
      isSensor,
      groups,
      0xffffffff,
      isSensor ? WITH_MOVING : WITH_DYNAMIC,
      hooks,
      COLLISION_EVENTS,
      0,
      0,
      body !== undefined,
      body ?? 0,
      this.engine.bodies,
    );
    for (const temporary of [shape, at, zero, turn]) temporary.free();
    if (handle === undefined) throw new Error("[physics2d-rapier] a collider could not be made");
    this.colliders.set(handle, slot < 0 ? GROUND : slot * ROLES + role);
    return handle;
  }

  /** Remembers its contacts for the events that end them. `tag`: only of static ground. */
  removeCollider(handle: number, entity: EntityId, owner: EntityId, tag?: number): void {
    const contacts = new Map<number, Contact>();
    this.eachContact(handle, (other, contact) => contacts.set(other, contact));
    const { bodies, colliders, islands, softBodies } = this.engine;
    const slot = this.slotOfCollider(handle);
    this.gone.set(handle, {
      entity,
      owner,
      tag,
      role: this.roleOf(handle),
      // The twin of a solid collider is one only for Rapier.
      isSensor: this.roleOf(handle) !== Role.Twin && colliders.coIsSensor(handle),
      hasTwin: slot >= 0 && (this.slots.has[slot]! & Has.Twin) !== 0,
      moves: slot >= 0 && this.moves(slot),
      contacts,
    });
    colliders.remove(handle, islands, bodies, softBodies, false);
    this.colliders.delete(handle);
  }

  /** Visits the colliders that are in contact with this one, as of the last step. */
  eachTouching(handle: number, visit: (other: number) => void): void {
    const { narrowPhase } = this.engine;
    const others: number[] = [];
    narrowPhase.contact_pairs_with(handle, (other: number) => void others.push(other));
    for (const other of others) {
      // Rapier keeps the pairs of a removed collider until its next step.
      if (this.gone.has(other)) continue;
      const pair = narrowPhase.contact_pair(handle, other);
      if (!pair) continue;
      let touches = false;
      for (let m = 0; m < pair.numContactManifolds() && !touches; m++) {
        const manifold = pair.contactManifold(m)!;
        touches = manifold.num_solver_contacts() > 0;
        manifold.free();
      }
      pair.free();
      if (touches) visit(other);
    }
  }

  /** The same with the deepest point. */
  private eachContact(handle: number, visit: (other: number, contact: Contact) => void): void {
    let [last, deepest]: [number, ContactPoint | undefined] = [0, undefined];
    this.eachContactPoint(handle, (other, point) => {
      if (deepest && other !== last) visit(last, deepest);
      if (!deepest || other !== last || point.distance < deepest.distance) deepest = point;
      last = other;
    });
    if (deepest) visit(last, deepest);
  }

  /** Visits all points where others touch a collider, one of these after the other. The normals are away from it. */
  eachContactPoint(handle: number, visit: (other: number, point: ContactPoint) => void): void {
    const { engine, scratch } = this;
    const others: number[] = [];
    engine.narrowPhase.contact_pairs_with(handle, (other: number) => void others.push(other));
    for (const other of others) {
      const pair = engine.narrowPhase.contact_pair(handle, other);
      if (!pair) continue;
      const sign = pair.collider1() === handle ? 1 : -1;
      const points: ContactPoint[] = [];
      for (let m = 0; m < pair.numContactManifolds(); m++) {
        const manifold = pair.contactManifold(m)!;
        for (let i = 0; i < manifold.num_solver_contacts(); i++) {
          if (!manifold.solver_contact_point(engine.bodies, i, scratch)) continue;
          const [x, y] = [scratch[0]!, scratch[1]!];
          manifold.normal(scratch);
          const distance = manifold.solver_contact_dist(i);
          points.push({ x, y, nx: sign * scratch[0]!, ny: sign * scratch[1]!, distance });
        }
        manifold.free();
      }
      pair.free();
      for (const point of points) visit(other, point);
    }
  }

  /** Slots of the colliders of each body in the simulated world: the first of a body, and the next one of a collider. */
  readonly firstPart = new Uint16Array(0x10000);
  readonly nextPart = new Uint16Array(0x10000);

  /** Call before something wakes, when colliders came or went. */
  linkParts(): void {
    const { firstPart, nextPart, slots } = this;
    firstPart.fill(0, 0, slots.count);
    for (let slot = slots.count - 1; slot > 0; slot--) {
      if ((slots.has[slot]! & Has.Collider) === 0) continue;
      const owner = entitySlot(slots.owner[slot]! as EntityId);
      if ((slots.has[owner]! & Has.Body) === 0 || slots.owner[slot] !== slots.bodyEntity[owner])
        continue;
      nextPart[slot] = firstPart[owner]!;
      firstPart[owner] = slot;
    }
  }

  /** Visits the slots of the colliders of a body. */
  eachPart(body: number, visit: (slot: number) => void): void {
    for (let part = this.firstPart[body]!; part !== 0; part = this.nextPart[part]!) visit(part);
  }

  /** Visits the other bodies that touch one, or are joined to it. */
  eachNeighbour(body: number, visit: (slot: number) => void): void {
    const { slots } = this;
    this.eachPart(body, (part) => {
      // One that was taken out in this step is still a part of the body, but has neither.
      for (const [flag, column] of [
        [Has.Collider, slots.collider],
        [Has.Still, slots.still],
      ] as const) {
        if ((slots.has[part]! & flag) === 0) continue;
        this.eachTouching(column[part]!, (other) => {
          const slot = this.slotOfCollider(other);
          if (slot >= 0) visit(this.ownerSlot(slot));
        });
      }
    });
    for (let joint = 1; joint < slots.count; joint++) {
      if ((slots.has[joint]! & Has.Joint) === 0) continue;
      if (slots.jointA[joint] === body) visit(slots.jointB[joint]!);
      else if (slots.jointB[joint] === body) visit(slots.jointA[joint]!);
    }
  }

  ownerSlot(collider: number): number {
    return entitySlot(this.slots.owner[collider]! as EntityId);
  }

  /** Whether a collider belongs to a body that can move. */
  moves(collider: number): boolean {
    const body = this.ownerSlot(collider);
    return this.isDynamic(body) || this.isKinematic(body);
  }

  isDynamic(body: number): boolean {
    const { bodyType, has } = this.slots;
    return body > 0 && (has[body]! & Has.Body) !== 0 && bodyType[body] === BodyType.Dynamic;
  }

  isKinematic(body: number): boolean {
    const { bodyType, has } = this.slots;
    return body > 0 && (has[body]! & Has.Body) !== 0 && bodyType[body] === BodyType.Kinematic;
  }

  /** Kinematic bodies that the game has put somewhere else in this step. */
  readonly carried = new Set<number>();

  /** Whether a body moves without being pushed. */
  isDriven(body: number): boolean {
    if (!this.isKinematic(body)) return false;
    if (this.carried.has(body)) return true;
    const { pose } = this.slots;
    const at = POSE * body;
    return pose[at + 3] !== 0 || pose[at + 4] !== 0 || pose[at + 5] !== 0;
  }

  setVelocity(handle: number, vx: number, vy: number, angular: number): void {
    const { bodies } = this.engine;
    const velocity = new this.rapier.raw.RawVector(vx, vy);
    bodies.rbSetLinvel(handle, velocity, true);
    velocity.free();
    bodies.rbSetAngvel(handle, angular, true);
  }

  /**
   * Rapier lets bodies sleep only together with all that ever touched them, and until then goes on moving them. So a
   * sleeping body is also locked. It has to be awake before something hits it.
   */
  sleep(slot: number): void {
    const { engine, slots } = this;
    slots.asleep[slot] = 1;
    slots.rest[slot] = 0;
    this.lock(slot, true);
    engine.bodies.rbSleep(slots.body[slot]!);
  }

  private lock(slot: number, isLocked: boolean): void {
    const { bodies } = this.engine;
    const handle = this.slots.body[slot]!;
    bodies.rbLockTranslations(handle, isLocked, false);
    bodies.rbLockRotations(handle, isLocked || this.fixedRotation[slot] === 1, false);
  }

  /** After a step. Rapier wakes bodies for every new contact. */
  sleepOn(): void {
    const { engine, slots } = this;
    for (let slot = 1; slot < slots.count; slot++) {
      if (slots.asleep[slot] === 0 || engine.bodies.rbIsSleeping(slots.body[slot]!)) continue;
      engine.bodies.rbSleep(slots.body[slot]!);
    }
  }

  /** Wakes a sleeping dynamic body and all that it holds up or hangs on. */
  wake(body: number): void {
    const { slots } = this;
    const open = [body];
    while (open.length > 0) {
      const slot = open.pop()!;
      if (!this.isDynamic(slot) || slots.asleep[slot] === 0) continue;
      slots.asleep[slot] = 0;
      slots.rest[slot] = 0;
      this.lock(slot, false);
      this.engine.bodies.rbWakeUp(slots.body[slot]!);
      this.eachNeighbour(slot, (other) => void open.push(other));
    }
  }

  /** Wakes what touches a collider. */
  wakeTouching(handle: number): void {
    this.eachTouching(handle, (other) => {
      const slot = this.slotOfCollider(other);
      if (slot >= 0) this.wake(this.ownerSlot(slot));
    });
  }

  clearPose(slot: number): void {
    this.slots.pose.fill(0, POSE * slot, POSE * (slot + 1));
  }
}
