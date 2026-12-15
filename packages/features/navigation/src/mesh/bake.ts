import { closestOnSegment, detHypot, type Vec2 } from "@takten/math";

import { circleOutline } from "../surroundings";

/**
 * Walkable ground of an area, or a hole (area 0). A negative area makes that of the ground below it out of it, but no
 * ground where there is none. Outlines are x and y in turn; the shape is what an odd number of
 * them encloses.
 */
export interface MeshShape {
  readonly area: number;
  readonly outlines: readonly (readonly number[])[];
}

/** A shape with its outlines rounded and its bounds, ready to bake. */
export interface PreparedShape extends MeshShape, Box {}

export interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** Left and right sides of a convex cell between y0 (top) and y1 (bottom); y points down. */
export interface Trapezoid {
  readonly area: number;
  readonly y0: number;
  y1: number;
  readonly left0: number;
  left1: number;
  readonly right0: number;
  right1: number;
}

/** Sides of a trapezoid. */
export const TOP = 0;
export const RIGHT = 1;
export const BOTTOM = 2;
export const LEFT = 3;

/** A stretch of border that two trapezoids share: the bottom of `a` and top of `b`, or right of `a` and left of `b`. */
export interface Portal {
  readonly a: number;
  readonly b: number;
  /** Side of `a`: `BOTTOM` or `RIGHT`. */
  readonly side: number;
  readonly x0: number;
  readonly y0: number;
  x1: number;
  y1: number;
}

export interface Decomposition {
  readonly cells: Trapezoid[];
  readonly portals: Portal[];
}

interface Edge {
  readonly shape: number;
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** Part of a row between two sweep lines. */
interface Piece {
  readonly cell: number;
  readonly leftEdge: number;
  readonly rightEdge: number;
  readonly area: number;
  readonly left0: number;
  readonly right0: number;
  readonly left1: number;
  readonly right1: number;
}

/** Input is rounded to this many steps per unit, so shapes that almost touch do touch. */
const SNAP = 256;
/** Crossings this close to another sweep line share it. Flat edges move far within a small height. */
const SAME_HEIGHT = 1e-9;
/** Narrower gaps and overlaps are ignored. */
const THIN = 1e-5;
/** A corner this close to a slanted side is on it, as far as rounding can tell. */
const ON_SIDE = 2 / SNAP;

/** Never -0, which a file would turn into 0. */
const round = (v: number): number => Math.round(v * SNAP) / SNAP + 0;

const xAt = (e: Edge, y: number): number =>
  y === e.y0 ? e.x0 : y === e.y1 ? e.x1 : e.x0 + ((y - e.y0) * (e.x1 - e.x0)) / (e.y1 - e.y0);

export function prepareShape({ area, outlines }: MeshShape): PreparedShape {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  const rounded = outlines.map((points) => points.map(round));
  for (const points of rounded) {
    for (let i = 0; i < points.length; i += 2) {
      x0 = Math.min(x0, points[i] as number);
      x1 = Math.max(x1, points[i] as number);
      y0 = Math.min(y0, points[i + 1] as number);
      y1 = Math.max(y1, points[i + 1] as number);
    }
  }
  return { area, outlines: rounded, x0, y0, x1, y1 };
}

/** The shape of edges that cut off everything left and right of a window. */
const OUTSIDE = -1;

/**
 * Cuts the walkable ground inside a window into trapezoids, with a sweep from top to bottom. Shapes may be concave and
 * overlap: a spot belongs to the last walkable shape that covers it, unless a hole covers it as well. Sides keep their
 * original ends, so windows next to each other agree about where a side crosses their border.
 */
function decompose(
  shapes: readonly MeshShape[],
  sides: readonly Edge[],
  window: Box,
): Decomposition {
  const edges = [...sides];
  for (const x of [window.x0, window.x1]) {
    edges.push({ shape: OUTSIDE, x0: x, y0: window.y0, x1: x, y1: window.y1 });
  }
  // Array sort is stable, so equal edges keep the order of the input.
  edges.sort((a, b) => a.y0 - b.y0);
  const lines = sweepLines(edges, window);
  const cells: Trapezoid[] = [];
  const portals: Portal[] = [];
  /** Side portals that may still grow, by the pair of cells. */
  const open = new Map<string, Portal>();
  let active: number[] = [];
  let nextEdge = 0;
  let above: Piece[] = [];

  for (let i = 0; i + 1 < lines.length; i++) {
    const y0 = lines[i] as number;
    const y1 = lines[i + 1] as number;
    active = active.filter((e) => (edges[e] as Edge).y1 > y0);
    while (nextEdge < edges.length && (edges[nextEdge] as Edge).y0 <= y0) active.push(nextEdge++);
    const row: Piece[] = [];
    let touching = false;
    for (const piece of cutRow(shapes, edges, active, y0, y1)) {
      const { leftEdge, rightEdge, area } = piece;
      let cell = above.find(
        (p) => p.leftEdge === leftEdge && p.rightEdge === rightEdge && p.area === area,
      )?.cell;
      if (cell === undefined) {
        cell = cells.length;
        cells.push({ ...piece, y0, y1 });
      } else {
        const c = cells[cell] as Trapezoid;
        c.y1 = y1;
        c.left1 = piece.left1;
        c.right1 = piece.right1;
      }
      const before = row.at(-1);
      touching = before !== undefined && before.rightEdge === leftEdge;
      if (touching) {
        const a = (before as Piece).cell;
        const key = `${a}:${cell}`;
        const portal = open.get(key);
        if (portal !== undefined && portal.y1 === y0) {
          portal.x1 = piece.left1;
          portal.y1 = y1;
        } else {
          const p = {
            a,
            b: cell,
            side: RIGHT,
            x0: piece.left0,
            y0,
            x1: piece.left1,
            y1,
          };
          open.set(key, p);
          portals.push(p);
        }
      }
      row.push({ ...piece, cell });
    }
    joinRows(above, row, y0, portals);
    above = row;
  }
  return { cells, portals };
}

/**
 * Bends slanted sides through the corners of others that lie on them: rounding moves a corner off the side, which would
 * leave a gap between two shapes that share only a part of it. Looks at the sides that touch the window.
 */
function joinCorners(shapes: readonly PreparedShape[], w: Box): readonly MeshShape[] {
  // Sides between (ax, ay) and (bx, by) that are slanted and touch the window.
  const slanted = (ax: number, ay: number, bx: number, by: number) =>
    ax !== bx &&
    ay !== by &&
    Math.min(ax, bx) <= w.x1 &&
    Math.max(ax, bx) >= w.x0 &&
    Math.min(ay, by) <= w.y1 &&
    Math.max(ay, by) >= w.y0;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { outlines } of shapes) {
    for (const points of outlines) {
      for (let i = 0, j = points.length - 2; i < points.length; j = i, i += 2) {
        const ax = points[j] as number;
        const ay = points[j + 1] as number;
        const bx = points[i] as number;
        const by = points[i + 1] as number;
        if (!slanted(ax, ay, bx, by)) continue;
        x0 = Math.min(x0, ax, bx);
        x1 = Math.max(x1, ax, bx);
        y0 = Math.min(y0, ay, by);
        y1 = Math.max(y1, ay, by);
      }
    }
  }
  if (x0 > x1) return shapes;
  const corners: Vec2[] = [];
  for (const { outlines } of shapes) {
    for (const points of outlines) {
      for (let i = 0; i < points.length; i += 2) {
        const x = points[i] as number;
        const y = points[i + 1] as number;
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) corners.push({ x, y });
      }
    }
  }
  corners.sort((a, b) => a.y - b.y || a.x - b.x);
  const p: Vec2 = { x: 0, y: 0 };

  /** Corners on the side between a and b, from a to b. */
  const between = (ax: number, ay: number, bx: number, by: number): Vec2[] => {
    const minX = Math.min(ax, bx);
    const maxX = Math.max(ax, bx);
    const maxY = Math.max(ay, by);
    let from = 0;
    for (let to = corners.length; from < to;) {
      const mid = (from + to) >> 1;
      if ((corners[mid] as Vec2).y < Math.min(ay, by)) from = mid + 1;
      else to = mid;
    }
    const on: Vec2[] = [];
    for (let i = from; i < corners.length; i++) {
      const c = corners[i] as Vec2;
      if (c.y > maxY) break;
      if (c.x < minX || c.x > maxX) continue;
      if ((c.x === ax && c.y === ay) || (c.x === bx && c.y === by)) continue;
      const last = on.at(-1);
      if (last !== undefined && last.x === c.x && last.y === c.y) continue;
      if (closestOnSegment(p, c.x, c.y, ax, ay, bx, by) <= ON_SIDE) on.push(c);
    }
    const along = (c: Vec2) => (c.x - ax) * (bx - ax) + (c.y - ay) * (by - ay);
    return on.sort((c, d) => along(c) - along(d));
  };

  return shapes.map(({ area, outlines }) => ({
    area,
    outlines: outlines.map((points) => {
      const out: number[] = [];
      for (let i = 0; i < points.length; i += 2) {
        const ax = points[i] as number;
        const ay = points[i + 1] as number;
        const bx = points[(i + 2) % points.length] as number;
        const by = points[(i + 3) % points.length] as number;
        out.push(ax, ay);
        // Rounding keeps corners on level and upright sides.
        if (!slanted(ax, ay, bx, by)) continue;
        for (const c of between(ax, ay, bx, by)) out.push(c.x, c.y);
      }
      return out;
    }),
  }));
}

/** The sides of shapes that matter in a window. The shapes are numbered from `first` on. */
function collectEdges(shapes: readonly MeshShape[], w: Box, first = 0): Edge[] {
  const edges: Edge[] = [];
  const add = (shape: number, ax: number, ay: number, bx: number, by: number) => {
    if (ay === by || Math.max(ay, by) <= w.y0 || Math.min(ay, by) >= w.y1) return;
    edges.push(
      ay < by
        ? { shape, x0: ax, y0: ay, x1: bx, y1: by }
        : { shape, x0: bx, y0: by, x1: ax, y1: ay },
    );
  };
  shapes.forEach(({ outlines }, i) => {
    const shape = first + i;
    for (const points of outlines) {
      // Left of the window only counts how often one enters the shape, so a stretch of outline there is one side.
      let from = NaN;
      let to = NaN;
      for (let i = 0, j = points.length - 2; i < points.length; j = i, i += 2) {
        const ax = points[j] as number;
        const ay = points[j + 1] as number;
        const bx = points[i] as number;
        const by = points[i + 1] as number;
        if (ax <= w.x0 && bx <= w.x0) {
          if (Number.isNaN(from)) from = ay;
          to = by;
          continue;
        }
        if (!Number.isNaN(from)) {
          add(shape, w.x0 - 1, from, w.x0 - 1, to);
          from = NaN;
        }
        if (ax < w.x1 || bx < w.x1) add(shape, ax, ay, bx, by);
      }
      if (!Number.isNaN(from)) add(shape, w.x0 - 1, from, w.x0 - 1, to);
    }
  });
  return edges;
}

/** Heights where a shape has a corner or two edges cross: between two of them, edges keep their order. */
function sweepLines(edges: readonly Edge[], w: Box): number[] {
  const corners = new Set<number>([w.y0, w.y1]);
  const crossings: number[] = [];
  const inside = (y: number) => y > w.y0 && y < w.y1;
  for (let i = 0; i < edges.length; i++) {
    const a = edges[i] as Edge;
    if (inside(a.y0)) corners.add(a.y0);
    if (inside(a.y1)) corners.add(a.y1);
    const aMin = Math.min(a.x0, a.x1);
    const aMax = Math.max(a.x0, a.x1);
    for (let j = i + 1; j < edges.length; j++) {
      const b = edges[j] as Edge;
      if (b.y0 >= a.y1) break;
      if (Math.min(b.x0, b.x1) > aMax || Math.max(b.x0, b.x1) < aMin) continue;
      // Two upright sides never cross.
      if (aMin === aMax && b.x0 === b.x1) continue;
      const top = b.y0;
      const bottom = Math.min(a.y1, b.y1);
      const gap0 = xAt(a, top) - xAt(b, top);
      const gap1 = xAt(a, bottom) - xAt(b, bottom);
      if (gap0 * gap1 >= 0) continue;
      const y = top + ((bottom - top) * gap0) / (gap0 - gap1);
      if (inside(y)) crossings.push(y);
    }
  }
  const lines: number[] = [];
  for (const y of [...corners, ...crossings].sort((a, b) => a - b)) {
    const before = lines.at(-1);
    if (before === undefined || y - before > SAME_HEIGHT) lines.push(y);
    // Edges start and end exactly at corners, so a corner goes first.
    else if (corners.has(y)) lines[lines.length - 1] = y;
  }
  return lines;
}

/** The edges of a row from left to right, and where they cross its middle. Only used while a row is cut. */
const rowEdges: number[] = [];
const rowX: number[] = [];

/** Walkable pieces of the row between two sweep lines, from left to right. */
function cutRow(
  shapes: readonly MeshShape[],
  edges: readonly Edge[],
  active: readonly number[],
  y0: number,
  y1: number,
): Omit<Piece, "cell">[] {
  const mid = (y0 + y1) / 2;
  const count = active.length;
  // Few edges, and most are in order already.
  for (let n = 0; n < count; n++) {
    const edge = active[n] as number;
    const x = xAt(edges[edge] as Edge, mid);
    let i = n;
    for (; i > 0; i--) {
      const before = rowX[i - 1] as number;
      if (before < x || (before === x && (rowEdges[i - 1] as number) < edge)) break;
      rowX[i] = before;
      rowEdges[i] = rowEdges[i - 1] as number;
    }
    rowX[i] = x;
    rowEdges[i] = edge;
  }
  const pieces: Omit<Piece, "cell">[] = [];
  // Every row starts left of the window.
  const inside = [OUTSIDE];
  let area = 0;
  let from = -1;
  for (let i = 0; i < count;) {
    const edge = rowEdges[i] as number;
    const x = rowX[i] as number;
    // Edges on top of each other act as one.
    for (; i < count && (rowX[i] as number) - x < THIN; i++) {
      const { shape } = edges[rowEdges[i] as number] as Edge;
      const at = inside.indexOf(shape);
      if (at < 0) inside.push(shape);
      else inside.splice(at, 1);
    }
    const next = areaOf(shapes, inside);
    if (next === area) continue;
    if (area !== 0) {
      const l = edges[from] as Edge;
      const r = edges[edge] as Edge;
      const left0 = xAt(l, y0);
      const left1 = xAt(l, y1);
      pieces.push({
        leftEdge: from,
        rightEdge: edge,
        area,
        left0,
        right0: Math.max(left0, xAt(r, y0)),
        left1,
        right1: Math.max(left1, xAt(r, y1)),
      });
    }
    area = next;
    from = edge;
  }
  return pieces;
}

function areaOf(shapes: readonly MeshShape[], inside: readonly number[]): number {
  let ground = -1;
  let change = -1;
  for (const shape of inside) {
    const area = shape === OUTSIDE ? 0 : (shapes[shape] as MeshShape).area;
    if (area === 0) return 0;
    if (area > 0) ground = Math.max(ground, shape);
    else change = Math.max(change, shape);
  }
  if (ground < 0) return 0;
  return change < 0 ? (shapes[ground] as MeshShape).area : -(shapes[change] as MeshShape).area;
}

/** Connects cells that end at a sweep line with those that start there. */
function joinRows(
  above: readonly Piece[],
  below: readonly Piece[],
  y: number,
  portals: Portal[],
): void {
  let i = 0;
  let j = 0;
  while (i < above.length && j < below.length) {
    const a = above[i] as Piece;
    const b = below[j] as Piece;
    const x0 = Math.max(a.left1, b.left0);
    const x1 = Math.min(a.right1, b.right0);
    if (a.cell !== b.cell && x1 - x0 > THIN) {
      portals.push({
        a: a.cell,
        b: b.cell,
        side: BOTTOM,
        x0,
        y0: y,
        x1,
        y1: y,
      });
    }
    if (a.right1 < b.right0) i++;
    else j++;
  }
}

/** A stretch of the map's edge, with the walkable side on its right when looking from 0 to 1 (y down). */
interface Border {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function borders({ cells, portals }: Decomposition): Border[] {
  const used = cells.map((): [number, number][][] => [[], [], [], []]);
  for (const p of portals) {
    const along: [number, number] = p.side === BOTTOM ? [p.x0, p.x1] : [p.y0, p.y1];
    (used[p.a] as [number, number][][])[p.side]?.push(along);
    (used[p.b] as [number, number][][])[p.side === BOTTOM ? TOP : LEFT]?.push(along);
  }
  const out: Border[] = [];
  const gaps = (from: number, to: number, taken: [number, number][]): [number, number][] => {
    const free: [number, number][] = [];
    let at = from;
    for (const [a, b] of taken.sort((p, q) => p[0] - q[0])) {
      if (a - at > THIN) free.push([at, a]);
      at = Math.max(at, b);
    }
    if (to - at > THIN) free.push([at, to]);
    return free;
  };
  cells.forEach((c, i) => {
    const sides = used[i] as [number, number][][];
    const height = c.y1 - c.y0;
    const left = (y: number) => c.left0 + ((c.left1 - c.left0) * (y - c.y0)) / height;
    const right = (y: number) => c.right0 + ((c.right1 - c.right0) * (y - c.y0)) / height;
    for (const [a, b] of gaps(c.left0, c.right0, sides[TOP] ?? [])) {
      out.push({ x0: a, y0: c.y0, x1: b, y1: c.y0 });
    }
    for (const [a, b] of gaps(c.y0, c.y1, sides[RIGHT] ?? [])) {
      out.push({ x0: right(a), y0: a, x1: right(b), y1: b });
    }
    for (const [a, b] of gaps(c.left1, c.right1, sides[BOTTOM] ?? [])) {
      out.push({ x0: b, y0: c.y1, x1: a, y1: c.y1 });
    }
    for (const [a, b] of gaps(c.y0, c.y1, sides[LEFT] ?? [])) {
      out.push({ x0: left(b), y0: b, x1: left(a), y1: a });
    }
  });
  return out;
}

const CORNER_POINTS = 8;
/** Half the size of the hole that separates ground touching in a single point. */
const PINCH = 1 / 64;
/** Ground closer together than this touches. */
const CONTACT = 1e-3;

interface BorderEnd {
  readonly x: number;
  readonly y: number;
  readonly into: Border[];
  readonly outOf: Border[];
}

function borderEnds(all: readonly Border[]): Iterable<BorderEnd> {
  const ends = new Map<string, BorderEnd>();
  const endAt = (x: number, y: number) => {
    const key = `${Math.round(x * 1024)}:${Math.round(y * 1024)}`;
    let end = ends.get(key);
    if (end === undefined) ends.set(key, (end = { x, y, into: [], outOf: [] }));
    return end;
  };
  for (const s of all) {
    endAt(s.x0, s.y0).outOf.push(s);
    endAt(s.x1, s.y1).into.push(s);
  }
  return ends.values();
}

/** How far around a region its mesh depends on the ground. */
export const reachOf = (radius: number): number => 1.1 * radius + 1;

/** All that the mesh of a region is made from. */
export interface RegionGround {
  readonly region: Box;
  readonly radius: number;
  /** The region with what is within reach of it. */
  readonly around: Box;
  readonly shapes: readonly MeshShape[];
  /** Sides of the shapes that matter around the region and in it. `bake` looks at nothing else of them. */
  readonly outer: readonly Edge[];
  readonly inner: readonly Edge[];
}

/** `ground` must have every shape within `reachOf(radius)` of the region, in order. */
export function groundOf(
  ground: readonly PreparedShape[],
  radius: number,
  region: Box,
): RegionGround {
  const reach = reachOf(radius);
  const around: Box = {
    x0: region.x0 - reach,
    y0: region.y0 - reach,
    x1: region.x1 + reach,
    y1: region.y1 + reach,
  };
  const shapes = joinCorners(ground, around);
  const outer = collectEdges(shapes, around);
  const inner = collectEdges(shapes, region);
  return { region, radius, around, shapes, outer, inner };
}

/** The numbers that `bake` depends on. Shapes without a side that matters do not count. */
export function valuesOf({ region, radius, shapes, outer, inner }: RegionGround): Float64Array {
  const used = new Set<number>();
  for (const { shape } of outer) used.add(shape);
  for (const { shape } of inner) used.add(shape);
  const rank = new Map([...used].sort((a, b) => a - b).map((shape, i) => [shape, i]));
  const values = new Float64Array(5 + 6 * (outer.length + inner.length));
  values.set([radius, region.x0, region.y0, region.x1 - region.x0, outer.length]);
  let at = 5;
  for (const edges of [outer, inner]) {
    for (const { shape, x0, y0, x1, y1 } of edges) {
      values[at++] = rank.get(shape) as number;
      values[at++] = (shapes[shape] as MeshShape).area;
      values[at++] = x0;
      values[at++] = y0;
      values[at++] = x1;
      values[at++] = y1;
    }
  }
  return values;
}

/**
 * The walkable ground in a region, shrunk by `radius`: everything closer than that to its edge becomes a hole. Corners
 * that stick into the ground are rounded off by at most 8% more. Nothing passes where ground only touches in a point,
 * whatever the radius.
 */
export function bake(ground: RegionGround): Decomposition {
  const { region, radius, around, shapes, outer, inner } = ground;
  const all = borders(decompose(shapes, outer, around)).filter(
    (s) =>
      !(s.x0 === s.x1 && (s.x0 === around.x0 || s.x0 === around.x1)) &&
      !(s.y0 === s.y1 && (s.y0 === around.y0 || s.y0 === around.y1)),
  );
  const holes: MeshShape[] = [];
  const hole = (points: number[]) => void holes.push({ area: 0, outlines: [points.map(round)] });
  if (radius > 0) for (const s of all) hole(strip(s, radius));
  for (const { x, y, into, outOf } of borderEnds(all)) {
    const [a] = into;
    const [b] = outOf;
    const simple = into.length === 1 && outOf.length === 1;
    if (radius <= 0) {
      const touches = !simple || all.some((s) => passes(s, x, y));
      if (touches) hole(circleOutline(x, y, PINCH, 4));
      continue;
    }
    if (simple && a !== undefined && b !== undefined) {
      // Turning towards the ground: the strips along both borders already overlap there.
      const turn = (a.x1 - a.x0) * (b.y1 - b.y0) - (a.y1 - a.y0) * (b.x1 - b.x0);
      if (turn >= -THIN) continue;
    }
    hole(circleOutline(x, y, radius, CORNER_POINTS));
  }
  const sides = inner.concat(collectEdges(holes, region, shapes.length));
  return decompose([...shapes, ...holes], sides, region);
}

/** Whether a border leads through a point that is not one of its ends. */
function passes({ x0, y0, x1, y1 }: Border, x: number, y: number): boolean {
  if (x < Math.min(x0, x1) - CONTACT || x > Math.max(x0, x1) + CONTACT) return false;
  if (y < Math.min(y0, y1) - CONTACT || y > Math.max(y0, y1) + CONTACT) return false;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const length = detHypot(dx, dy);
  const along = ((x - x0) * dx + (y - y0) * dy) / length;
  if (along <= CONTACT || along >= length - CONTACT) return false;
  return Math.abs((x - x0) * dy - (y - y0) * dx) <= CONTACT * length;
}

/** Everything within `radius` beside a border. */
function strip({ x0, y0, x1, y1 }: Border, radius: number): number[] {
  const length = detHypot(x1 - x0, y1 - y0);
  const nx = (-(y1 - y0) / length) * radius;
  const ny = ((x1 - x0) / length) * radius;
  return [x0 + nx, y0 + ny, x1 + nx, y1 + ny, x1 - nx, y1 - ny, x0 - nx, y0 - ny];
}
