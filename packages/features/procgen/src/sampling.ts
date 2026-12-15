import { createRng, type Rect, type Vec2 } from "@takten/math";

import { check, failure, type Failure } from "./result";
import { cellRandom } from "./seed";
import { createPace, finish, type Steps } from "./steps";

export interface PoissonOptions {
  readonly seed: number;
  readonly width: number;
  readonly height: number;
  /** No two points are closer than this. */
  readonly radius: number;
  /** Places tried around each point before it counts as surrounded. Default 30. */
  readonly attempts?: number;
  /** Default 100000. */
  readonly maxPoints?: number;
  /** Where points may be. Areas cut off from each other may stay empty. */
  readonly accept?: (x: number, y: number) => boolean;
}

export type Points = readonly Readonly<Vec2>[];
export type Poisson = { readonly ok: true; readonly points: Points } | Failure<"too-many-points">;

/** Points that are evenly spread without a pattern: trees, rocks, spawn places (Bridson's Poisson-disk sampling). */
export const poissonDisk = (options: PoissonOptions): Poisson => finish(poissonDiskSteps(options));

export function* poissonDiskSteps(options: PoissonOptions): Steps<Poisson> {
  const { seed, width, height, radius, attempts = 30, maxPoints = 100_000, accept } = options;
  check("width", width, 1e-9, 1e9, false);
  check("height", height, 1e-9, 1e9, false);
  check("radius", radius, 1e-9, 1e9, false);
  check("attempts", attempts, 1, 1000);
  check("maxPoints", maxPoints, 1, 1e7);
  const rng = createRng(seed);
  // At most one point fits into a cell.
  const size = radius / Math.SQRT2;
  const cols = Math.ceil(width / size);
  const taken = new Map<number, Readonly<Vec2>>();
  const points: Readonly<Vec2>[] = [];
  const active: Readonly<Vec2>[] = [];

  const place = (x: number, y: number): boolean => {
    if (!(x >= 0 && y >= 0 && x < width && y < height)) return false;
    const cx = Math.floor(x / size);
    const cy = Math.floor(y / size);
    for (let j = Math.max(0, cy - 2); j <= cy + 2; j++) {
      for (let i = Math.max(0, cx - 2); i <= Math.min(cols - 1, cx + 2); i++) {
        const other = taken.get(j * cols + i);
        if (!other) continue;
        const dx = other.x - x;
        const dy = other.y - y;
        if (dx * dx + dy * dy < radius * radius) return false;
      }
    }
    if (accept && !accept(x, y)) return false;
    const point = { x, y };
    taken.set(cy * cols + cx, point);
    points.push(point);
    active.push(point);
    return true;
  };
  const grow = () => {
    const at = Math.floor(rng() * active.length);
    const { x, y } = active[at] as Readonly<Vec2>;
    for (let i = 0; i < attempts; i++) {
      // A place in the ring between one and two radii, without trigonometry.
      const dx = (rng() * 4 - 2) * radius;
      const dy = (rng() * 4 - 2) * radius;
      const d = dx * dx + dy * dy;
      if (d >= radius * radius && d <= 4 * radius * radius && place(x + dx, y + dy)) return;
    }
    active[at] = active[active.length - 1] as Readonly<Vec2>;
    active.pop();
  };

  // One start is enough for an open area; with `accept` several reach more parts of it.
  for (let i = 0; i < attempts; i++) {
    if (place(rng() * width, rng() * height) && !accept) break;
  }
  const pace = createPace(64);
  while (active.length > 0) {
    if (points.length > maxPoints) {
      return failure(
        "too-many-points",
        seed,
        `poissonDisk: more than ${maxPoints} points fit; raise the radius`,
      );
    }
    grow();
    if (pace(1)) yield;
  }
  return { ok: true, points };
}

export interface ScatterOptions {
  readonly seed: number;
  /** One candidate per square of this size. */
  readonly spacing: number;
  /** How far points are from the middle of their squares, 0 to 1. Default 1: anywhere in the square. */
  readonly jitter?: number;
  /** Of two candidates closer than this one is left out. At most 4 times `spacing`. Default 0. */
  readonly minDistance?: number;
  /** Chance that a point stays, 0 to 1, for example from noise. */
  readonly density?: (x: number, y: number) => number;
}

/**
 * Points of an endless plane (a jittered grid), in any rectangle. Whether a point exists depends only on the seed and its
 * surroundings, so rectangles next to each other fit, in whatever order they are asked for. Less even than
 * `poissonDisk`, which needs to know the whole area.
 */
export function scatterPoints(options: ScatterOptions): (area: Rect) => Points {
  const { seed, spacing, jitter = 1, minDistance = 0, density } = options;
  check("spacing", spacing, 1e-9, 1e9, false);
  check("jitter", jitter, 0, 1, false);
  check("minDistance", minDistance, 0, 4 * spacing, false);
  const at = (cell: number, random: number) => (cell + 0.5 + (random - 0.5) * jitter) * spacing;
  const candidate = (cx: number, cy: number) => ({
    x: at(cx, cellRandom(seed, cx, cy, 0)),
    y: at(cy, cellRandom(seed, cx, cy, 1)),
  });
  const around = Math.ceil(minDistance / spacing);
  const stays = (cx: number, cy: number, x: number, y: number): boolean => {
    const rank = cellRandom(seed, cx, cy, 2);
    for (let j = cy - around; j <= cy + around; j++) {
      for (let i = cx - around; i <= cx + around; i++) {
        if (i === cx && j === cy) continue;
        const other = cellRandom(seed, i, j, 2);
        if (other < rank || (other === rank && (j < cy || (j === cy && i < cx)))) continue;
        const p = candidate(i, j);
        if ((p.x - x) * (p.x - x) + (p.y - y) * (p.y - y) < minDistance * minDistance) return false;
      }
    }
    return true;
  };
  return ({ x: left, y: top, width, height }) => {
    const points: Readonly<Vec2>[] = [];
    for (let cy = Math.floor(top / spacing); cy * spacing < top + height; cy++) {
      for (let cx = Math.floor(left / spacing); cx * spacing < left + width; cx++) {
        const { x, y } = candidate(cx, cy);
        if (x < left || y < top || x >= left + width || y >= top + height) continue;
        if (density && cellRandom(seed, cx, cy, 3) >= density(x, y)) continue;
        if (minDistance === 0 || stays(cx, cy, x, y)) points.push({ x, y });
      }
    }
    return points;
  };
}
