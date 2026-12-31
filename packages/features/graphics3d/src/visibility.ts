import type { ComponentSnapshot, EntityId } from "@takten/ecs";
import { smoothstep } from "@takten/tween";
import type { VisibilityRange3D } from "./components";

type Range = ComponentSnapshot<typeof VisibilityRange3D.schema>;

/** Direct ECS writes bypass document validation. Both renderers accept the same ranges. */
export function validateVisibilityRange3D(entity: EntityId, range: Range) {
  if (!(
    Number.isFinite(range.near) &&
    Number.isFinite(range.far) &&
    Number.isFinite(range.deviation) &&
    Number.isFinite(range.tolerance) &&
    Number.isFinite(range.minimumDistance) &&
    Number.isFinite(range.shadowFar) &&
    Number.isFinite(range.shadowTolerance) &&
    range.near >= 0 &&
    (range.far === 0 || range.far > range.near) &&
    range.hysteresis >= 0 &&
    range.hysteresis < 1 &&
    range.transition >= 0 &&
    range.transition <= 1 &&
    range.deviation >= 0 &&
    range.tolerance > 0 &&
    range.minimumDistance >= 0 &&
    range.shadowFar >= 0 &&
    range.shadowFade >= 0 &&
    range.shadowFade <= range.shadowFar &&
    range.shadowTolerance >= 0 &&
    (range.shadowTolerance === 0 || range.base > 0)
  ))
    throw new Error("[graphics3D] entity " + entity + " invalid VisibilityRange3D");
}

/** Positive bands reach full detail before the coarse model exceeds either bound. */
export function detailBlend3D(
  {
    transition,
    minimumDistance,
    tolerance,
  }: Pick<Range, "transition" | "minimumDistance" | "tolerance">,
  distance: number,
  pixels: number,
) {
  if (distance === 0) return 1;
  const demand = Math.max(pixels / tolerance, minimumDistance ? 2 - distance / minimumDistance : 0);
  return smoothstep(1 - transition, 1, demand);
}

/** Fraction of shadow texels retained at the nearest point of a placement's bounds. */
export function casterFade3D(
  { shadowFar, shadowFade }: Pick<Range, "shadowFar" | "shadowFade">,
  distance: number,
) {
  if (!shadowFar) return 1;
  if (distance >= shadowFar) return 0;
  return shadowFade ? 1 - smoothstep(shadowFar - shadowFade, shadowFar, distance) : 1;
}

/** Shrink the fine and coarse masks from opposite ends of the same ordered texel ranks. */
export function casterCoverage3D(fade: number, detail = 0) {
  if (detail < 0) return (1 + detail) * fade - 1;
  return detail ? detail * fade : fade;
}
