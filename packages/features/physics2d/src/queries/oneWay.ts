import type { Hulls } from "./hulls";
import { sep, separate, swept } from "./separation";

/** A one-way platform stops what meets a surface within about 45 degrees of its up side. */
export const OPEN_SIDE_COS = 0.7;

/** Whether the last `sweep` of hull `a` against the one-way platform `b` landed on its up side, starting at most `margin` deep. */
export function landsOnPlatform(h: Hulls, a: number, b: number, margin: number): boolean {
  if (swept.nx * h.upX[b]! + swept.ny * h.upY[b]! < OPEN_SIDE_COS) return false;
  if (swept.fraction > 0) return true;
  separate(h, a, 0, 0, b);
  return sep.distance >= -margin;
}
