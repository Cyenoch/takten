import type { Rect, Vec2 } from "@takten/math";

/** Where an entity is, for others to line up with. */
export interface Box {
  readonly rect: Rect;
  readonly origin: Vec2;
}

export interface Guide {
  readonly from: Vec2;
  readonly to: Vec2;
}

export interface Alignment {
  /** How far to move to be in line; null if nothing is near enough. */
  readonly x: number | null;
  readonly y: number | null;
  readonly guides: readonly Guide[];
}

type Axis = "x" | "y";

const otherOf = (axis: Axis): Axis => (axis === "x" ? "y" : "x");

const extent = ({ rect }: Box, axis: Axis): readonly [number, number] =>
  axis === "x" ? [rect.x, rect.x + rect.width] : [rect.y, rect.y + rect.height];

/** Edges line up with edges, middles with middles and origins with origins: anything else would be a coincidence. */
function pairs(a: Box, b: Box, axis: Axis): readonly (readonly [number, number])[] {
  const [a0, a1] = extent(a, axis);
  const [b0, b1] = extent(b, axis);
  return [
    [a.origin[axis], b.origin[axis]],
    [(a0 + a1) / 2, (b0 + b1) / 2],
    [a0, b0],
    [a1, b1],
    [a0, b1],
    [a1, b0],
  ];
}

function nearest(moving: Box, others: readonly Box[], axis: Axis, reach: number): number | null {
  let best: number | null = null;
  for (const other of others) {
    for (const [from, to] of pairs(moving, other, axis)) {
      const by = to - from;
      if (Math.abs(by) <= reach && (best === null || Math.abs(by) < Math.abs(best))) best = by;
    }
  }
  return best;
}

function guidesAlong(moved: Box, others: readonly Box[], axis: Axis): Guide[] {
  const across = otherOf(axis);
  const lines = new Map<string, { readonly at: number; from: number; to: number }>();
  for (const other of others) {
    for (const [from, at] of pairs(moved, other, axis)) {
      if (Math.abs(at - from) > 1e-3) continue;
      const key = at.toFixed(2);
      const ends = [...extent(moved, across), ...extent(other, across)];
      const line = lines.get(key) ?? { at, from: Infinity, to: -Infinity };
      line.from = Math.min(line.from, ...ends);
      line.to = Math.max(line.to, ...ends);
      lines.set(key, line);
    }
  }
  const point = (at: number, end: number): Vec2 =>
    axis === "x" ? { x: at, y: end } : { x: end, y: at };
  return [...lines.values()].map(({ at, from, to }) => ({
    from: point(at, from),
    to: point(at, to),
  }));
}

export const moved = ({ rect, origin }: Box, x: number, y: number): Box => ({
  rect: { ...rect, x: rect.x + x, y: rect.y + y },
  origin: { x: origin.x + x, y: origin.y + y },
});

/** What is within `reach` of a line of another one goes there, each axis for itself. */
export function align(moving: Box, others: readonly Box[], reach: number): Alignment {
  const x = nearest(moving, others, "x", reach);
  const y = nearest(moving, others, "y", reach);
  const there = moved(moving, x ?? 0, y ?? 0);
  return {
    x,
    y,
    guides: [
      ...(x === null ? [] : guidesAlong(there, others, "x")),
      ...(y === null ? [] : guidesAlong(there, others, "y")),
    ],
  };
}
