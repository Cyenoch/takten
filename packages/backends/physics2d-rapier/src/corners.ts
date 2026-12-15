import { STRIDE } from "@takten/physics2d/queries";

import { outlineOf, type Outline } from "./blocks";
import { exposed, type HullAt, type Interval, type Side } from "./covers";

/** How much of the next side a line gets. */
const REACH = 1;
/** How far apart the same corner of two shapes can be. */
const SAME = 1e-3;
/** Up to this turn two sides are one straight surface. */
const FLAT = 0.01;

/** Something whose sides may go on where those of a line end. */
export interface Solid {
  readonly sides: readonly Side[];
  /** Where a side of it, or a part of one, is hidden. */
  coversOf(side: Side): readonly Interval[];
}

/** Of a polygon, clockwise on the screen. */
export const sidesOfCorners = (corners: ArrayLike<number>): Side[] =>
  Array.from({ length: corners.length / 2 }, (_, k) => {
    const next = (k + 1) % (corners.length / 2);
    const [x, y] = [corners[2 * k]!, corners[2 * k + 1]!];
    return sideOf(x, y, corners[2 * next]!, corners[2 * next + 1]!);
  });

export function sidesOfHull({ hulls, index }: HullAt): Side[] {
  const at = index * STRIDE;
  const count = hulls.count[index]!;
  return Array.from({ length: hulls.isEdge[index] === 1 ? 1 : count }, (_, k) => {
    const to = at + ((k + 1) % count);
    const [x, y] = [hulls.x[at + k]!, hulls.y[at + k]!];
    const [nx, ny] = [hulls.nx[at + k]!, hulls.ny[at + k]!];
    return { x, y, ex: hulls.x[to]! - x, ey: hulls.y[to]! - y, nx, ny };
  });
}

/** Segments as sides that nothing hides. */
export function openLine(segments: ArrayLike<number>): Solid {
  const sides: Side[] = [];
  for (let i = 0; i < segments.length; i += 4)
    sides.push(sideOf(segments[i]!, segments[i + 1]!, segments[i + 2]!, segments[i + 3]!));
  return { sides, coversOf: () => [] };
}

function sideOf(x: number, y: number, toX: number, toY: number): Side {
  const [ex, ey] = [toX - x, toY - y];
  const length = Math.sqrt(ex * ex + ey * ey);
  return { x, y, ex, ey, nx: ey / length, ny: -ex / length };
}

/**
 * Gives a line the beginning of what follows around its convex corners, if that belongs to others. Rapier has holes at the
 * ends of a line: a circle that is nearest to one, and not in front of the last side, falls through.
 */
export function aroundCorners(
  segments: readonly number[],
  solidsAt: (x: number, y: number) => readonly Solid[],
): number[] {
  const line = [...segments];
  const name = (at: number) => `${Math.fround(segments[at]!)},${Math.fround(segments[at + 1]!)}`;
  const starts = new Set<string>();
  const ends = new Set<string>();
  for (let i = 0; i < segments.length; i += 4) {
    starts.add(name(i));
    ends.add(name(i + 2));
  }
  openLine(segments).sides.forEach((side, i) => {
    const { x, y } = side;
    if (!starts.has(name(4 * i + 2))) {
      const [toX, toY] = [segments[4 * i + 2]!, segments[4 * i + 3]!];
      line.push(...beyond(solidsAt(toX, toY), toX, toY, side, 1));
    }
    if (!ends.has(name(4 * i))) line.push(...beyond(solidsAt(x, y), x, y, side, -1));
  });
  return line;
}

/** What begins where `last` ends (`order` 1), or ends where it begins (-1), if the surface turns away from its open side there. */
function beyond(
  solids: readonly Solid[],
  x: number,
  y: number,
  last: Side,
  order: 1 | -1,
): number[] {
  let least = Infinity;
  let found: number[] = [];
  for (const solid of solids) {
    for (const side of solid.sides) {
      const { ex, ey, nx, ny } = side;
      const [sx, sy] = order === 1 ? [side.x, side.y] : [side.x + ex, side.y + ey];
      if (Math.abs(sx - x) > SAME || Math.abs(sy - y) > SAME) continue;
      const sine = order * (last.nx * ny - last.ny * nx);
      const cosine = last.nx * nx + last.ny * ny;
      // Grows with the angle from -180 to 180 degrees.
      const turn = cosine >= 0 ? sine : (sine < 0 ? -2 : 2) - sine;
      if (turn >= least) continue;
      const t = Math.min(1, REACH / Math.sqrt(ex * ex + ey * ey));
      const part = { ...side, x, y, ex: t * ex, ey: t * ey };
      if (order === -1) {
        part.x -= part.ex;
        part.y -= part.ey;
      }
      const open = exposed(part, solid.coversOf(part)).find(([from, to]) =>
        order === 1 ? from === 0 : to === 1,
      );
      if (!open) continue;
      least = turn;
      const far = order === 1 ? open[1] : open[0];
      const [fx, fy] = [part.x + far * part.ex, part.y + far * part.ey];
      found = order === 1 ? [x, y, fx, fy] : [fx, fy, x, y];
    }
  }
  return least > FLAT ? found : [];
}

/** A side moves with its surface if its velocity goes along it, within about 6 degrees. */
const ALONG = 0.1;

/** Sides of a surface along which it moves, and the others. Each half goes around its corners with the other one. */
export function splitByVelocity(
  segments: ArrayLike<number>,
  vx: number,
  vy: number,
): [driven: Outline, still: Outline] {
  const speed = Math.sqrt(vx * vx + vy * vy);
  const driven: number[] = [];
  const still: number[] = [];
  for (let i = 0; i < segments.length; i += 4) {
    const side = [0, 1, 2, 3].map((k) => segments[i + k]!);
    const [ex, ey] = [side[2]! - side[0]!, side[3]! - side[1]!];
    const across = Math.abs(ex * vy - ey * vx) / Math.sqrt(ex * ex + ey * ey);
    (across <= ALONG * speed ? driven : still).push(...side);
  }
  const line = (own: readonly number[], other: readonly number[]) => {
    const solids = [openLine(other)];
    return outlineOf(aroundCorners(own, () => solids));
  };
  return [line(driven, still), line(still, driven)];
}
