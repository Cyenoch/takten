import { isNullEntity, type EntityId, type World } from "@takten/ecs";
import { detAtan2, mat2d, type Mat2d } from "@takten/math";

import { ChildOf, Inherit2D, Transform2D } from "./components";

export type Inheritance = Readonly<Record<"position" | "rotation" | "scale", boolean>>;

const inverse = mat2d.identity();

/**
 * The matrix that takes the place of the `parent` of an entity with `Inherit2D`, whose local position is `x`, `y`.
 * `within` is the matrix of that entity, null for the world.
 */
export function inheritedMatrix(
  out: Mat2d,
  parent: Readonly<Mat2d>,
  within: Readonly<Mat2d> | null,
  { position, rotation, scale }: Inheritance,
  x: number,
  y: number,
): Mat2d {
  // Scaled to nothing: whatever is inside has no size either.
  if (within && mat2d.isFlat(within)) return Object.assign(out, parent);
  if (within) mat2d.multiply(out, mat2d.invert(inverse, within), parent);
  else Object.assign(out, parent);
  const placeX = position ? out.a * x + out.c * y + out.tx : x;
  const placeY = position ? out.b * x + out.d * y + out.ty : y;
  if (!rotation || !scale) {
    const angle = detAtan2(out.b, out.a);
    const mirror = out.a * out.d < out.b * out.c ? -1 : 1;
    if (scale) mat2d.multiply(out, out, mat2d.fromTRS(inverse, 0, 0, -angle * mirror, 1, 1));
    else if (rotation) mat2d.fromTRS(out, 0, 0, angle, 1, mirror);
    else mat2d.fromTRS(out, 0, 0, 0, 1, 1);
  }
  out.tx = placeX - out.a * x - out.c * y;
  out.ty = placeY - out.b * x - out.d * y;
  return within ? mat2d.multiply(out, within, out) : out;
}

/**
 * The matrix to multiply the local one of `e` by: `parent`, or what `Inherit2D` leaves of it, in `out`. `matrixOf` gives
 * the matrix of `Inherit2D.within`, in the space of `parent`; it gets the null entity for the world.
 */
export function parentSeenBy(
  world: World,
  e: EntityId,
  parent: Readonly<Mat2d>,
  matrixOf: (within: EntityId) => Readonly<Mat2d> | null,
  out: Mat2d,
): Readonly<Mat2d> {
  if (!world.has(e, Inherit2D)) return parent;
  const inherit = world.get(e, Inherit2D);
  let above = world.getTarget(e, ChildOf);
  while (above !== inherit.within && !isNullEntity(above)) above = world.getTarget(above, ChildOf);
  if (above !== inherit.within) {
    throw new Error(
      `[transform] entity ${e}: Inherit2D.within is ${inherit.within}, which is not above it`,
    );
  }
  const { x, y } = world.get(e, Transform2D);
  return inheritedMatrix(out, parent, matrixOf(inherit.within), inherit, x, y);
}
