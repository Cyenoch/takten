import type { Outline } from "./types";

const DASH = 6;
const GAP = 4;
/** A long shape seen from close gets longer dashes instead of thousands of them. */
const MAX_DASHES = 300;

/** The line cut into dashes, for `debug.path` / `debug.line`. */
export function dashes(
  { points, closed }: Pick<Outline, "points" | "closed">,
  pixel: number,
): readonly (readonly [number, number, number, number])[] {
  const count = points.length / 2;
  if (count < 2) return [];
  const at = (i: number) =>
    [points[2 * (i % count)], points[2 * (i % count) + 1]] as [number, number];
  const edges = Array.from({ length: closed ? count : count - 1 }, (_, i) => {
    const [from, to] = [at(i), at(i + 1)];
    return { from, to, length: Math.hypot(to[0] - from[0], to[1] - from[1]) };
  });
  const total = edges.reduce((sum, { length }) => sum + length, 0);
  if (total === 0) return [];
  const period = Math.max((DASH + GAP) * pixel, total / MAX_DASHES);
  const dash = (period * DASH) / (DASH + GAP);
  const found: [number, number, number, number][] = [];
  /** How far into a dash and its gap the edge starts. */
  let offset = 0;
  for (const { from, to, length } of edges) {
    if (length === 0) continue;
    const place = (d: number): [number, number] => [
      from[0] + ((to[0] - from[0]) * d) / length,
      from[1] + ((to[1] - from[1]) * d) / length,
    ];
    for (let start = -offset; start < length; start += period) {
      const [begin, end] = [Math.max(0, start), Math.min(length, start + dash)];
      if (end > begin) found.push([...place(begin), ...place(end)]);
    }
    offset = (offset + length) % period;
  }
  return found;
}
