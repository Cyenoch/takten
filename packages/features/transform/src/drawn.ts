import { defineRuntimeResource, isNullEntity, type EntityId, type World } from "@takten/ecs";
import { mat2d, v2, type Mat2d, type Vec2 } from "@takten/math";

import { ChildOf, GlobalTransform2D, Inherit2D, PrevGlobalTransform2D } from "./components";
import { inheritedMatrix } from "./inherit";

/** How far from its place an entity is drawn, with everything below it. World units and radians. */
export interface DrawnOffset {
  x: number;
  y: number;
  angle: number;
}

/**
 * PRESENTATION ONLY. Not in the Arena: no step, hash or snapshot knows them, and a restore leaves them alone. They have one
 * owner, who sets them and takes them away again: in a network game `smoothCorrectionsPlugin` of `@takten/net`.
 */
export const DrawnOffsets = defineRuntimeResource("DrawnOffsets", {
  create: () => new Map<EntityId, DrawnOffset>(),
});

/** @internal Runtime presentation mode hook allowing `transformPlugin` to bypass `DrawnOffsets` outside live play. */
export const DrawnTransformMode = defineRuntimeResource("DrawnTransformMode", {
  create: (): { bypassOffsets: () => boolean } => ({ bypassOffsets: () => false }),
});

/**
 * PRESENTATION ONLY. Where entities are drawn: `alpha` of the way from the previous step to the current one, plus an
 * offset for those that have one. Everything that shows, follows or lights an entity asks here, so that all of it agrees.
 */
export class DrawnTransforms {
  private readonly offsets: ReadonlyMap<EntityId, Readonly<DrawnOffset>>;
  private readonly mode: { readonly bypassOffsets: () => boolean };
  private readonly nowX;
  private readonly nowY;
  private readonly lastX;
  private readonly lastY;
  private readonly prev = mat2d.identity();
  private readonly global = mat2d.identity();
  // Kept, so that a call allocates nothing.
  private readonly readPrev = (m: Readonly<Mat2d>): void => copy(this.prev, m);
  private readonly readGlobal = (m: Readonly<Mat2d>): void => copy(this.global, m);

  constructor(private readonly world: World) {
    this.offsets = world.getResource(DrawnOffsets);
    this.mode = world.hasResource(DrawnTransformMode)
      ? world.getResource(DrawnTransformMode)
      : { bypassOffsets: () => false };
    this.nowX = world.field(GlobalTransform2D, "tx");
    this.nowY = world.field(GlobalTransform2D, "ty");
    this.lastX = world.field(PrevGlobalTransform2D, "tx");
    this.lastY = world.field(PrevGlobalTransform2D, "ty");
  }

  private applyOffsets(): boolean {
    return this.offsets.size > 0 && !this.mode.bypassOffsets();
  }

  /** For loops over a query that has both matrices at hand. */
  between(
    out: Mat2d,
    e: EntityId,
    prev: Readonly<Mat2d>,
    global: Readonly<Mat2d>,
    alpha: number,
  ): Mat2d {
    mat2d.interpolate(out, prev, global, alpha);
    const shift = this.applyOffsets() ? this.shiftOf(e, alpha) : undefined;
    if (shift) mat2d.multiply(out, shift, out);
    return out;
  }

  /** False, and `out` unchanged, for an entity that is gone or has no transform. */
  at(out: Mat2d, e: EntityId, alpha: number): boolean {
    if (!this.matrixOf(out, e, alpha)) return false;
    const shift = this.applyOffsets() ? this.shiftOf(e, alpha) : undefined;
    if (shift) mat2d.multiply(out, shift, out);
    return true;
  }

  /** Like `at`, for who needs only the place. */
  positionAt(out: Vec2, e: EntityId, alpha: number): boolean {
    if (!this.placeOf(out, e, alpha)) return false;
    const shift = this.applyOffsets() ? this.shiftOf(e, alpha) : undefined;
    if (shift) mat2d.transformPoint(out, shift, out.x, out.y);
    return true;
  }

  /** Without offsets. */
  private matrixOf(out: Mat2d, e: EntityId, alpha: number): boolean {
    const { world, nowX, lastX } = this;
    if (!nowX.has(e) || !lastX.has(e)) return false;
    if (alpha === 1) {
      world.read(e, GlobalTransform2D, (m) => copy(out, m));
      return true;
    }
    if (alpha === 0) {
      world.read(e, PrevGlobalTransform2D, (m) => copy(out, m));
      return true;
    }
    world.read(e, PrevGlobalTransform2D, this.readPrev);
    world.read(e, GlobalTransform2D, this.readGlobal);
    mat2d.interpolate(out, this.prev, this.global, alpha);
    return true;
  }

  /** Without offsets. */
  private placeOf(out: Vec2, e: EntityId, alpha: number): boolean {
    const { nowX, nowY, lastX, lastY } = this;
    if (!nowX.has(e) || !lastX.has(e)) return false;
    if (alpha === 1) {
      out.x = nowX.get(e);
      out.y = nowY.get(e);
      return true;
    }
    if (alpha === 0) {
      out.x = lastX.get(e);
      out.y = lastY.get(e);
      return true;
    }
    out.x = v2.lerpScalar(lastX.get(e), nowX.get(e), alpha);
    out.y = v2.lerpScalar(lastY.get(e), nowY.get(e), alpha);
    return true;
  }

  /** From where `e` would be to where it is drawn; undefined if neither it nor anything above it has an offset. */
  private shiftOf(e: EntityId, alpha: number): Mat2d | undefined {
    const { world, offsets } = this;
    const parent = world.getTarget(e, ChildOf);
    let shift = isNullEntity(parent) ? undefined : this.shiftOf(parent, alpha);
    const offset = offsets.get(e);
    if (!shift && !offset) return undefined;
    const place = v2.vec2();
    if (!this.placeOf(place, e, alpha)) return shift;
    if (shift && world.has(e, Inherit2D))
      shift = this.inheritedShift(e, parent, shift, place, alpha);
    if (!offset) return shift;
    const own = turnedAround(place, offset);
    return shift ? mat2d.multiply(own, shift, own) : own;
  }

  /** What `Inherit2D` of `e` leaves of the shift of its parent. With an uneven scale that depends on the parent too. */
  private inheritedShift(
    e: EntityId,
    parent: EntityId,
    shift: Mat2d,
    place: Readonly<Vec2>,
    alpha: number,
  ): Mat2d {
    const inherit = this.world.get(e, Inherit2D);
    const above = mat2d.identity();
    if (!this.matrixOf(above, parent, alpha)) return shift;
    const isInWorld = isNullEntity(inherit.within);
    const within = mat2d.identity();
    if (!isInWorld) this.matrixOf(within, inherit.within, alpha);
    const withinShift =
      (isInWorld ? undefined : this.shiftOf(inherit.within, alpha)) ?? mat2d.identity();
    const seen = (parentMatrix: Mat2d, withinMatrix: Mat2d) =>
      inheritedMatrix(
        mat2d.identity(),
        parentMatrix,
        isInWorld ? null : withinMatrix,
        inherit,
        0,
        0,
      );
    const before = seen(above, within);
    const moved = inherit.position ? shift : withinShift;
    // Scaled to nothing, so there is no picture to turn.
    if (mat2d.isFlat(before)) return moved;
    const after = seen(
      mat2d.multiply(mat2d.identity(), shift, above),
      mat2d.multiply(mat2d.identity(), withinShift, within),
    );
    const out = mat2d.multiply(after, after, mat2d.invert(before, before));
    const to = v2.vec2();
    mat2d.transformPoint(to, moved, place.x, place.y);
    out.tx = to.x - out.a * place.x - out.c * place.y;
    out.ty = to.y - out.b * place.x - out.d * place.y;
    return out;
  }
}

function copy(out: Mat2d, m: Readonly<Mat2d>): void {
  out.a = m.a;
  out.b = m.b;
  out.c = m.c;
  out.d = m.d;
  out.tx = m.tx;
  out.ty = m.ty;
}

function turnedAround({ x, y }: Readonly<Vec2>, offset: Readonly<DrawnOffset>): Mat2d {
  const m = mat2d.fromTRS(mat2d.identity(), 0, 0, offset.angle, 1, 1);
  m.tx = x + offset.x - m.a * x - m.c * y;
  m.ty = y + offset.y - m.b * x - m.d * y;
  return m;
}
