import {
  affine3D,
  createRng,
  detCos,
  detSin,
  heightfieldWorldY,
  type Heightfield3D,
  type Pose3D,
  type Rect,
  type Vec2,
  type Vec3,
} from "@takten/math";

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

/** A sampler writes the upward unit normal and returns Y, or undefined outside the surface. */
export type ScatterSurface =
  Heightfield3D | ((x: number, z: number, normal: Vec3) => number | undefined);

export interface SurfaceScatterOptions extends Omit<ScatterOptions, "density"> {
  readonly surface: ScatterSurface;
  /** Acceptance probability in [0, 1]. Inclination is 0 on flat ground and 1 on a wall. */
  readonly density?: (x: number, y: number, z: number, inclination: number) => number;
  /** Inclusive bounds for the uniform scale. */
  readonly scale?: readonly [number, number];
}

/**
 * Plant one instance per surviving world cell. Rect.y is Z. The same projected point keeps
 * its size and orientation when a brush changes density or the caller splits a chunk.
 */
export function scatterSurface({
  surface,
  density,
  scale = [1, 1],
  ...grid
}: SurfaceScatterOptions) {
  const { spacing, seed } = grid;
  const [small, large] = scale;
  check("minimum scale", small, 1e-9, 1e9, false);
  check("maximum scale", large, small, 1e9, false);
  const scatter = scatterPoints(grid);
  const identity = affine3D.identity();
  return (area: Rect): readonly Pose3D[] => {
    const result: Pose3D[] = [];
    const normal = { x: 0, y: 1, z: 0 };
    for (const { x, y: z } of scatter(area)) {
      const y =
        typeof surface === "function"
          ? surface(x, z, normal)
          : heightfieldWorldY(surface, identity, x, z, Infinity, normal);
      if (y === undefined) continue;
      const column = Math.floor(x / spacing);
      const row = Math.floor(z / spacing);
      const chance = density?.(x, y, z, 1 - normal.y) ?? 1;
      check("density", chance, 0, 1, false);
      if (cellRandom(seed, column, row, 3) >= chance) continue;
      const halfYaw = cellRandom(seed, column, row, 4) * Math.PI;
      const size = small + cellRandom(seed, column, row, 5) * (large - small);
      const sin = detSin(halfYaw);
      const cos = detCos(halfYaw);
      // Shortest rotation from +Y to the face normal, followed in local space by the yaw.
      const lift = 1 + normal.y;
      result.push(
        affine3D.normalizeRotation({
          x,
          y,
          z,
          qx: normal.z * cos + normal.x * sin,
          qy: lift * sin,
          qz: normal.z * sin - normal.x * cos,
          qw: lift * cos,
          scaleX: size,
          scaleY: size,
          scaleZ: size,
        }),
      );
    }
    return result;
  };
}
