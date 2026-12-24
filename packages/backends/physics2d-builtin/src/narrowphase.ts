import type { World } from "@takten/ecs";
import { BodyType, Collider2D } from "@takten/physics2d";
import { type Colliders, OPEN_SIDE_COS, sep, separateSurfaces } from "@takten/physics2d/queries";

import type { Activity } from "./activity";
import type { Bodies } from "./bodies";
import {
  AREA,
  PASSING,
  SENSOR_A,
  SENSOR_B,
  TOUCHING,
  contactKey,
  type ContactCache,
} from "./contactCache";
import { NO_CONSTRAINT, type Contacts } from "./contacts";
import type { Effects } from "./effects";
import type { GroundPlanes } from "./groundPlanes";
import { collide, manifold } from "./manifold";
import type { ContactSolver } from "./solver";

/** Finds the contacts of a step, matches them with those of the previous one and hands them to the solver. */
export class Narrowphase {
  private readonly colliders: Colliders;
  private readonly cache: ContactCache;
  private readonly contacts: Contacts;
  private readonly bodies: Bodies;
  private readonly solver: ContactSolver;
  private readonly planes: GroundPlanes;
  private readonly c;
  private readonly activity: Activity;
  private readonly effects: Effects;
  /** The plane a contact added, 0 if it is not with a face of a static collider. */
  private readonly facePlane: Uint32Array;
  private dt = 0;
  private reach = 0;

  constructor(
    world: World,
    colliders: Colliders,
    cache: ContactCache,
    contacts: Contacts,
    bodies: Bodies,
    solver: ContactSolver,
    planes: GroundPlanes,
    activity: Activity,
    effects: Effects,
  ) {
    this.effects = effects;
    this.activity = activity;
    this.colliders = colliders;
    this.cache = cache;
    this.contacts = contacts;
    this.bodies = bodies;
    this.solver = solver;
    this.planes = planes;
    this.c = world.readColumns(Collider2D);
    this.facePlane = new Uint32Array(contacts.capacity);
  }

  run(dt: number, reach: number): void {
    this.dt = dt;
    this.reach = reach;
    const { cache, contacts } = this;
    const { grid, parts, slots } = this.colliders;
    contacts.clear();
    // Pairs and cache are in the same order, so one walk over the two matches them.
    let old = 0;
    const oldCount = cache.count;
    for (let k = 0; k < grid.pairCount; k++) {
      const pair = grid.pairs[k]!;
      const i = pair >>> 16;
      const j = pair & 0xffff;
      const key = contactKey(slots[i]!, parts[i]!, slots[j]!, parts[j]!);
      while (old < oldCount && cache.key(old) < key) this.unpaired(old++);
      const known = old < oldCount && cache.key(old) === key ? old++ : -1;
      if (!this.updatePair(i, j, known) && known >= 0) contacts.ended.push(known);
    }
    while (old < oldCount) this.unpaired(old++);
    this.ignoreHiddenEdges();
  }

  /** Row `old` of the cache is not among the pairs: they parted, or nothing about them changed. */
  private unpaired(old: number): void {
    const { activity, cache, contacts } = this;
    if (activity.isQuiet(cache.entityA(old)) && activity.isQuiet(cache.entityB(old))) {
      contacts.carry(cache, old);
    } else {
      contacts.ended.push(old);
    }
  }

  /** Adds the contact between hulls `i` and `j` if there is one. False: row `known` of the cache, if any, has ended. */
  private updatePair(i: number, j: number, known: number): boolean {
    const { activity, bodies, cache, colliders, contacts, c, reach } = this;
    if (!activity.interact(i, j)) return false;
    const { hulls, parts, slots } = colliders;
    const si = slots[i]!;
    const sj = slots[j]!;
    const sensors = (c.isSensor[si]! === 1 ? SENSOR_A : 0) | (c.isSensor[sj]! === 1 ? SENSOR_B : 0);
    if (sensors === (SENSOR_A | SENSOR_B)) return false;
    const kinds = Math.max(activity.kind[i]!, activity.kind[j]!);
    if (kinds === BodyType.Static || (sensors === 0 && kinds !== BodyType.Dynamic)) return false;
    const bodyI = bodies.ofSlot[activity.ownerSlot[i]!]!;
    const bodyJ = bodies.ofSlot[activity.ownerSlot[j]!]!;

    if (sensors !== 0) {
      if (!separateSurfaces(hulls, i, j) || sep.distance > 0) return false;
    } else {
      collide(hulls, i, j, reach);
      if (manifold.count === 0) return false;
    }

    const a = colliders.entityOf(i);
    const b = colliders.entityOf(j);
    // Same slots but other entities, or a collider that became a sensor: the old contact ended, this one is new.
    const same =
      known >= 0 &&
      cache.a[known] === a &&
      cache.b[known] === b &&
      (cache.flags[known]! & (SENSOR_A | SENSOR_B)) === sensors;
    const before = same ? cache.flags[known]! : 0;

    const row = contacts.add();
    contacts.a[row] = a;
    contacts.b[row] = b;
    contacts.bodyA[row] = activity.owner[i]!;
    contacts.bodyB[row] = activity.owner[j]!;
    contacts.parts[row] = parts[i]! | (parts[j]! << 4);
    contacts.hullA[row] = i;
    contacts.hullB[row] = j;
    contacts.before[row] = before;

    if (sensors !== 0) {
      const isArea = this.effects.isArea[sensors === SENSOR_A ? si : sj] === 1;
      contacts.flags[row] = sensors | TOUCHING | (isArea ? AREA : 0);
      contacts.nx[row] = sep.nx;
      contacts.ny[row] = sep.ny;
      const middle = hulls.radius[i]! - hulls.radius[j]!;
      contacts.x[row] = 0.5 * (sep.ax + sep.bx + sep.nx * middle);
      contacts.y[row] = 0.5 * (sep.ay + sep.by + sep.ny * middle);
      return same;
    }

    const deepest =
      manifold.count === 2 && manifold.separation[1]! < manifold.separation[0]! ? 1 : 0;
    contacts.nx[row] = manifold.nx;
    contacts.ny[row] = manifold.ny;
    contacts.x[row] = manifold.x[deepest]!;
    contacts.y[row] = manifold.y[deepest]!;
    contacts.separation[row] = manifold.separation[deepest]!;
    contacts.flags[row] = this.isPassing(i, j, before, manifold.separation[deepest]!) ? PASSING : 0;
    if (contacts.flags[row] === PASSING) return same;
    // Nothing to solve between things at rest.
    if (bodies.dynamic[bodyI]! + bodies.dynamic[bodyJ]! === 0) {
      contacts.flags[row] = contacts.separation[row]! <= 0 ? TOUCHING : before & TOUCHING;
      return same;
    }

    this.facePlane[row] = 0;
    if (sep.edge >= 0 && bodyI === 0) {
      this.facePlane[row] = this.planes.add(bodyJ, i, manifold.nx, manifold.ny);
    } else if (sep.edge >= 0 && bodyJ === 0) {
      this.facePlane[row] = this.planes.add(bodyI, j, -manifold.nx, -manifold.ny);
    }
    this.constrain(row, same ? known : -1, si, sj, bodyI, bodyJ);
    return same;
  }

  /** Adds the manifold to the solver, with the impulses of row `known` of the cache. */
  private constrain(
    row: number,
    known: number,
    si: number,
    sj: number,
    bodyI: number,
    bodyJ: number,
  ): void {
    const { bodies, cache, contacts, c, solver } = this;
    const friction = Math.sqrt(c.friction[si]! * c.friction[sj]!);
    const restitution = Math.max(c.restitution[si]!, c.restitution[sj]!);
    const con = solver.add(bodies, bodyI, bodyJ, friction, restitution);
    contacts.constraint[row] = con;
    if (this.effects.hasBelt(si, sj)) {
      const { nx, ny } = manifold;
      for (let p = 0; p < manifold.count; p++) {
        const drag = this.effects.drag(si, sj, manifold.x[p]!, manifold.y[p]!, ny, -nx);
        solver.drag[2 * con + p] = drag;
      }
    }
    for (let p = 0; p < manifold.count; p++) {
      const id = manifold.id[p]!;
      contacts.ids[2 * row + p] = id;
      if (known < 0) continue;
      const points = cache.points[known]!;
      for (let q = 0; q < (points & 0xff); q++) {
        if (((points >>> (8 + 8 * q)) & 0xff) !== id) continue;
        solver.normalImpulse[2 * con + p] = cache.normalImpulse[2 * known + q]!;
        solver.tangentImpulse[2 * con + p] = cache.tangentImpulse[2 * known + q]!;
        break;
      }
    }
  }

  /** Switches off contacts with static colliders that are hidden behind a face the body is on. */
  private ignoreHiddenEdges(): void {
    const { contacts, planes, solver } = this;
    for (let row = 0; row < contacts.count; row++) {
      const con = contacts.constraint[row]!;
      if (con === NO_CONSTRAINT) continue;
      const a = solver.bodyA[con]!;
      const b = solver.bodyB[con]!;
      if (a !== 0 && b !== 0) continue;
      const hull = a === 0 ? contacts.hullA[row]! : contacts.hullB[row]!;
      if (planes.hides(a === 0 ? b : a, hull, 0, 0, this.facePlane[row]!)) solver.points[con] = 0;
    }
  }

  /** Whether the current manifold belongs to a one-way platform that the other body is passing through. */
  private isPassing(i: number, j: number, before: number, separation: number): boolean {
    const { activity, bodies, c, colliders, reach } = this;
    const platformIsI = c.oneWay[colliders.slots[i]!] === 1;
    if (!platformIsI && c.oneWay[colliders.slots[j]!] === 0) return false;
    // Once it carries the body it stays solid until they part.
    if ((before & TOUCHING) !== 0) return false;
    const platform = platformIsI ? i : j;
    const margin = c.oneWayMargin[colliders.slots[platform]!]!;
    const sign = platformIsI ? 1 : -1;
    const upX = colliders.hulls.upX[platform]!;
    const upY = colliders.hulls.upY[platform]!;
    if (sign * (manifold.nx * upX + manifold.ny * upY) < OPEN_SIDE_COS) return true;
    const bodyI = bodies.ofSlot[activity.ownerSlot[i]!]!;
    const bodyJ = bodies.ofSlot[activity.ownerSlot[j]!]!;
    const vx = bodies.vx[bodyJ]! - bodies.vx[bodyI]!;
    const vy = bodies.vy[bodyJ]! - bodies.vy[bodyI]!;
    const rise = sign * (vx * upX + vy * upY);
    if (rise > 1e-3 * reach) return true;
    // A body that was still above the platform a step ago may have sunk in by one step of falling.
    const sunk = (before & PASSING) !== 0 ? 0 : -rise * this.dt;
    return separation < -0.25 * reach - sunk - margin;
  }
}
