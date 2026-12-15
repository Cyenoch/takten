import { detHypot } from "./detMath";
import { clamp, type Vec2 } from "./vec2";

/** Writes the point of the segment a-b that is closest to (x, y) and returns how far away it is. */
export function closestOnSegment(
  out: Vec2,
  x: number,
  y: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : clamp(((x - ax) * dx + (y - ay) * dy) / l2, 0, 1);
  out.x = ax + dx * t;
  out.y = ay + dy * t;
  return detHypot(out.x - x, out.y - y);
}
