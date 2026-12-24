import {
  NULL_ENTITY,
  entitySlot,
  isNullEntity,
  type EntityId,
  type SlotIndex,
  type World,
} from "@takten/ecs";
import { DET_TRIG_MAX, detCos, detSin } from "@takten/math";
import { ChildOf, Inherit2D, Transform2D, type Inheritance } from "@takten/transform";

import { RigidBody2D } from "./components";

/**
 * The body that the collider on `entity` belongs to: the nearest entity with a `RigidBody2D`, from itself up its `ChildOf`
 * parents; `entity` itself if there is none.
 */
export function bodyOf(world: World, entity: EntityId): EntityId {
  let e = entity;
  while (!world.has(e, RigidBody2D)) {
    e = world.getTarget(e, ChildOf);
    if (isNullEntity(e) || !world.has(e, Transform2D)) return entity;
  }
  return e;
}

/** Position, rotation and scale, without skew. */
export interface Frame2D {
  x: number;
  y: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
}

export const frame = (): Frame2D => ({ x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 });

/** Compose a local transform without skew. `out` may alias the parent. */
export function composeFrame(
  out: Frame2D,
  parent: Readonly<Frame2D>,
  x: number,
  y: number,
  rotation: number,
  scaleX: number,
  scaleY: number,
  turn: Readonly<Frame2D> = parent,
): void {
  const c = parent.rotation === 0 ? 1 : detCos(parent.rotation);
  const s = parent.rotation === 0 ? 0 : detSin(parent.rotation);
  const sx = x * parent.scaleX;
  const sy = y * parent.scaleY;
  out.x = parent.x + c * sx - s * sy;
  out.y = parent.y + s * sx + c * sy;
  out.rotation = turn.rotation + sideOf(turn) * rotation;
  out.scaleX = turn.scaleX * scaleX;
  out.scaleY = turn.scaleY * scaleY;
}

/** -1 for a mirrored frame: it turns its children the other way round. */
const sideOf = (f: Readonly<Frame2D>) => (f.scaleX * f.scaleY < 0 ? -1 : 1);

/** The frame that `entity` has its place in, and the one that turns and scales it. Two only with `Inherit2D`. */
interface Parents {
  readonly place: Readonly<Frame2D>;
  readonly turn: Readonly<Frame2D>;
}

/** Apply Inherit2D relative to its chosen ancestor, or the identity frame for the world. */
export function inheritedFrames(
  parent: Readonly<Frame2D>,
  base: Readonly<Frame2D>,
  { position, rotation, scale }: Inheritance,
): Parents {
  if (base.scaleX === 0 || base.scaleY === 0) return { place: parent, turn: parent };
  const turn = { ...parent };
  // Relative to `base`.
  let scaleX = parent.scaleX / base.scaleX;
  let scaleY = parent.scaleY / base.scaleY;
  if (!rotation) {
    turn.rotation = base.rotation;
    scaleY = scaleX * scaleY < 0 ? -Math.abs(scaleY) : Math.abs(scaleY);
    scaleX = Math.abs(scaleX);
  }
  if (!scale) {
    scaleX = rotation && scaleX < 0 ? -1 : 1;
    scaleY = rotation && scaleY < 0 ? -1 : 1;
  }
  turn.scaleX = base.scaleX * scaleX;
  turn.scaleY = base.scaleY * scaleY;
  return { place: position ? parent : base, turn };
}

/**
 * World frames from the transforms as they are now. Physics has shapes that only move and turn, so unlike
 * `worldMatrixNow` a scale moves the children but never skews them.
 */
export class Frames {
  private readonly world: World;
  private readonly t;
  private readonly chain: number[] = [];
  private readonly local = frame();

  constructor(world: World) {
    this.world = world;
    this.t = world.readColumns(Transform2D);
  }

  /** The parent that `entity` moves with, or `NULL_ENTITY`. */
  parentOf(entity: EntityId): EntityId {
    const parent = this.world.getTarget(entity, ChildOf);
    return isNullEntity(parent) || this.world.has(parent, Transform2D) ? parent : NULL_ENTITY;
  }

  /** `out` becomes the frame of `entity`, which has a `Transform2D`. */
  of(entity: EntityId, out: Frame2D): void {
    const { chain, world } = this;
    chain.length = 0;
    for (let e = entity; !isNullEntity(e); e = this.parentOf(e)) {
      if (world.has(e, Inherit2D)) {
        Object.assign(out, this.inherited(entity));
        return;
      }
      chain.push(entitySlot(e));
    }
    out.x = 0;
    out.y = 0;
    out.rotation = 0;
    out.scaleX = 1;
    out.scaleY = 1;
    for (let k = chain.length - 1; k >= 0; k--) this.enter(out, chain[k]!);
  }

  /** The same one entity at a time, for those with `Inherit2D` in between. */
  private inherited(entity: EntityId): Frame2D {
    const { t } = this;
    const slot = entitySlot(entity);
    const { place: at, turn } = this.parentsOf(entity);
    const out = frame();
    composeFrame(
      out,
      at,
      t.x[slot]!,
      t.y[slot]!,
      t.rotation[slot]!,
      t.scaleX[slot]!,
      t.scaleY[slot]!,
      turn,
    );
    return out;
  }

  /** As `inheritedMatrix` of the transform package, for frames. */
  private parentsOf(entity: EntityId): Parents {
    const { world } = this;
    const above = this.parentOf(entity);
    const parent = frame();
    if (!isNullEntity(above)) this.of(above, parent);
    if (!world.has(entity, Inherit2D)) return { place: parent, turn: parent };

    const inherit = world.get(entity, Inherit2D);
    const { within } = inherit;
    const base = frame();
    if (!isNullEntity(within)) {
      let e = above;
      while (e !== within && !isNullEntity(e)) e = this.parentOf(e);
      if (e !== within) {
        throw new Error(
          `[physics2d] entity ${entity}: Inherit2D.within is ${within}, which is not above it`,
        );
      }
      this.of(within, base);
    }
    return inheritedFrames(parent, base, inherit);
  }

  /** `out` becomes the frame of `entity` relative to `ancestor`, or to itself, with the scale of both. */
  relative(ancestor: EntityId, entity: EntityId, out: Frame2D): void {
    const slots: number[] = [];
    for (let e = entity; e !== ancestor; e = this.parentOf(e)) slots.push(entitySlot(e));
    this.of(ancestor, out);
    out.x = 0;
    out.y = 0;
    out.rotation = 0;
    for (let k = slots.length - 1; k >= 0; k--) this.enter(out, slots[k]!);
  }

  /** Goes from the frame of a parent to that of its child in `slot`. */
  enter(out: Frame2D, slot: number): void {
    const { t } = this;
    const entity = this.world.entityAtSlot(slot as SlotIndex);
    if (this.world.has(entity, Inherit2D)) {
      throw new Error(
        `[physics2d] entity ${entity}: Inherit2D works on a body and above it, not between a body and its colliders or joints`,
      );
    }
    composeFrame(
      out,
      out,
      t.x[slot]!,
      t.y[slot]!,
      t.rotation[slot]!,
      t.scaleX[slot]!,
      t.scaleY[slot]!,
    );
    if (!(Math.abs(out.rotation) <= DET_TRIG_MAX)) {
      throw new Error(`[physics2d] entity ${entity}: rotation ${out.rotation} is out of range`);
    }
  }

  /** False inside of a parent of scale 0: every place is the same there. */
  canMove(entity: EntityId): boolean {
    if (isNullEntity(this.parentOf(entity))) return true;
    const { scaleX, scaleY } = this.parentsOf(entity).place;
    return scaleX !== 0 && scaleY !== 0;
  }

  /** Inverse of `of` for a proposed world pose, without writing the entity. */
  localPose(
    entity: EntityId,
    x: number,
    y: number,
    rotation: number,
    out: Pick<Frame2D, "x" | "y" | "rotation">,
  ): boolean {
    if (isNullEntity(this.parentOf(entity))) {
      out.x = x;
      out.y = y;
      out.rotation = rotation;
      return true;
    }
    const { place: p, turn } = this.parentsOf(entity);
    if (p.scaleX === 0 || p.scaleY === 0) return false;
    const c = detCos(p.rotation);
    const s = detSin(p.rotation);
    const dx = x - p.x;
    const dy = y - p.y;
    out.x = (c * dx + s * dy) / p.scaleX;
    out.y = (c * dy - s * dx) / p.scaleY;
    out.rotation = sideOf(turn) * (rotation - turn.rotation);
    return true;
  }

  /** Writes the `Transform2D` of `entity` so that its world position and rotation are these. */
  moveTo(entity: EntityId, x: number, y: number, rotation: number): void {
    const { local } = this;
    if (!this.localPose(entity, x, y, rotation, local)) {
      throw new Error(`[physics2d] entity ${entity}: cannot move it inside a parent of scale 0`);
    }
    const slot = entitySlot(entity);
    const t = this.world.columns(Transform2D);
    t.x[slot] = local.x;
    t.y[slot] = local.y;
    t.rotation[slot] = local.rotation;
  }
}
