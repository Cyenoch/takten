import type { EntityId, World } from "@takten/ecs";
import { Collider2D, Physics2DSettings, SurfaceVelocity2D } from "@takten/physics2d";

import { SOLID, type PairFilters } from "./engineWorld";
import type { Geometry } from "./geometry";
import { Role, type Simulated } from "./simulated";
import { Has } from "./slots";
import type { GroundPart } from "./terrain";

export const Hooks = { Contacts: 1, Sensors: 2 } as const;
/** Rapier has 16 layers, the contract 32. */
const LOW = 0xffff;
/** Metres that a body may sink into a one-way platform in a step and still stands on it. */
const SUNK = 0.01;

/** Decides which colliders meet, as far as Rapier cannot do it alone. */
export class Pairs implements PairFilters {
  private readonly c;
  private readonly settings;
  /** Contacts of the last step with sided colliders: who stands on one stays on it. Keys are `pairKey`. */
  private readonly held = new Set<number>();
  /** The same for static ground, by its handle. */
  private readonly heldByGround = new Map<number, Set<number>>();

  constructor(
    private readonly world: World,
    private readonly simulated: Simulated,
    private readonly geometry: Geometry,
  ) {
    this.c = world.readColumns(Collider2D);
    this.settings = world.resource(Physics2DSettings);
  }

  /** Layer and mask for Rapier. If 16 bits are not enough it lets everything through, and the filters decide. */
  groupsOf(slot: number): number {
    return groups(this.c.layer[slot]!, this.c.mask[slot]!);
  }

  hooksOf(slot: number): number {
    if (!isWide(this.c.layer[slot]!, this.c.mask[slot]!) && !this.geometry.isSided(slot)) return 0;
    return this.c.isSensor[slot] === 1 ? Hooks.Sensors : Hooks.Contacts | Hooks.Sensors;
  }

  /** What Rapier has to know about the pairs of static ground. */
  ofGround({ isSided, outline, surface, velocity }: GroundPart) {
    const { layer, mask } = surface;
    const isAsked = isSided || isWide(layer, mask) || (velocity && outline);
    return { groups: groups(layer, mask), hooks: isAsked ? Hooks.Contacts : 0 };
  }

  /** Before a step. */
  begin(): void {
    const { held, simulated } = this;
    const { collider, has } = simulated.slots;
    held.clear();
    for (let slot = 1; slot < simulated.slots.count; slot++) {
      if ((has[slot]! & Has.Collider) === 0 || !this.geometry.isSided(slot)) continue;
      simulated.eachTouching(collider[slot]!, (other) => {
        held.add(pairKey(slot, simulated.slotOfCollider(other)));
      });
    }
    this.heldByGround.clear();
    simulated.eachGround(({ handle, part }) => {
      if (!part!.isSided) return;
      const movers = new Set<number>();
      simulated.eachTouching(handle, (other) => movers.add(simulated.slotOfCollider(other)));
      if (movers.size > 0) this.heldByGround.set(handle, movers);
    });
  }

  contacts = (first: number, second: number): number | null => {
    const a = this.simulated.slotOfCollider(first);
    const b = this.simulated.slotOfCollider(second);
    if (a < 0) return this.meetsGround(first, b) ? SOLID : null;
    if (b < 0) return this.meetsGround(second, a) ? SOLID : null;
    if (!this.match(a, b)) return null;
    if (this.isAtEnd(first, a, b) || this.isAtEnd(second, b, a)) return null;
    const { geometry } = this;
    for (const [sided, mover] of [
      [a, b],
      [b, a],
    ] as const) {
      if (!geometry.isSided(sided) || this.held.has(pairKey(sided, mover))) continue;
      if (!geometry.isOnSolidSide(sided, mover, this.depthOf(mover))) return null;
    }
    return SOLID;
  };

  private meetsGround(handle: number, mover: number): boolean {
    const { c, geometry } = this;
    const part = this.simulated.groundAt(handle)!.part!;
    const { isSided, outline, surface, velocity } = part;
    if ((surface.layer & c.mask[mover]!) === 0 || (c.layer[mover]! & surface.mask) === 0)
      return false;
    const touching = SUNK * this.settings.unitsPerMeter;
    if (velocity && outline && geometry.isBesideGround(part, mover, velocity, touching))
      return false;
    if (!isSided || this.heldByGround.get(handle)?.has(mover)) return true;
    return geometry.isOnSolidSideOfGround(part, mover, this.depthOf(mover));
  }

  /** Under a load it can have sunk in farther, and must not fall through the next platform. */
  private depthOf(mover: number): number {
    return SUNK * this.settings.unitsPerMeter + this.simulated.slots.sunk[mover]!;
  }

  /** After a step: remembers how deep everything is in what it stands on. */
  settle(): void {
    const { c, simulated } = this;
    const { collider, has, sunk } = simulated.slots;
    sunk.fill(0);
    const measure = (handle: number) => {
      simulated.eachContactPoint(handle, (other, { distance }) => {
        const slot = simulated.slotOfCollider(other);
        if (slot >= 0) sunk[slot] = Math.max(sunk[slot]!, -distance);
      });
    };
    for (let slot = 1; slot < simulated.slots.count; slot++)
      if ((has[slot]! & Has.Collider) !== 0 && c.oneWay[slot] === 1) measure(collider[slot]!);
    simulated.eachGround(({ handle, part }) => {
      if (part!.surface.oneWay) measure(handle);
    });
  }

  /** Whether `mover` is at an end of the moving surface `belt`. What pushes it there is the rest of the collider. */
  private isAtEnd(handle: number, belt: number, mover: number): boolean {
    const { colliderEntity, has } = this.simulated.slots;
    if ((has[belt]! & Has.Still) === 0 || this.simulated.roleOf(handle) !== Role.Main) return false;
    const { vx, vy } = this.world.get(colliderEntity[belt]! as EntityId, SurfaceVelocity2D);
    return this.geometry.isAhead(belt, mover, vx, vy);
  }

  sensors = (first: number, second: number): boolean => {
    const a = this.simulated.slotOfCollider(first);
    const b = this.simulated.slotOfCollider(second);
    // Their overlaps with static ground are found in `GroundOverlaps`.
    return a >= 0 && b >= 0 && this.match(a, b);
  };

  match(a: number, b: number): boolean {
    const { layer, mask } = this.c;
    return (layer[a]! & mask[b]!) !== 0 && (layer[b]! & mask[a]!) !== 0;
  }
}

/** Whether 16 bits are not enough to tell what it meets. */
const isWide = (layer: number, mask: number): boolean =>
  layer > LOW || (mask !== 0 && (mask & LOW) === 0);

const groups = (layer: number, mask: number): number =>
  isWide(layer, mask) ? 0xffffffff : (((layer & LOW) << 16) | (mask & LOW)) >>> 0;

const pairKey = (a: number, b: number): number => a * 0x10000 + b;
