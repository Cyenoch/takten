import { detAtan2, detCos, detHypot, detSin, v2, WHITE, type Vec2 } from "@takten/math";
import { MeshWriter, type MeshData } from "@takten/render";

import { LineCap, LineJoint } from "./components";

export interface LineShape {
  /** x0, y0, x1, y1, ... */
  readonly points: ArrayLike<number>;
  readonly closed: boolean;
  readonly width: number;
  readonly joint: number;
  readonly beginCap: number;
  readonly endCap: number;
  readonly miterLimit: number;
  readonly roundPieces: number;
  /** Factor for the width at t = 0..1 along the line. */
  readonly widthAt?: (t: number) => number;
  /** 0xRRGGBBAA at t = 0..1 along the line. */
  readonly colorAt?: (t: number) => number;
  /** Where in 0..1 the line needs extra points to follow `widthAt` and `colorAt`. */
  readonly stops?: readonly number[];
  /** Length of one repeat of the texture; left out, it covers the whole line once. */
  readonly tileLength?: number;
  /** Use the path distance at each join for a continuous texture across the bend. */
  readonly continuousUV?: boolean;
}

interface LinePoint extends Vec2 {
  /** Distance from the start. */
  readonly at: number;
}

/** Vertices across the line at its left (v = 0) and right side (v = 1), looking along it. */
interface Edge {
  readonly left: number;
  readonly right: number;
  /** On the line itself, where something else of the mesh has a vertex there as well. */
  readonly middle?: number;
}

/** Turns below this (as a sine) count as going straight on. */
const STRAIGHT = 1e-6;
/** Points closer than this are one point; the direction between them would be noise. */
const SAME_POINT = 1e-6;

function measure(points: ArrayLike<number>, closed: boolean): { list: LinePoint[]; total: number } {
  const list: LinePoint[] = [];
  let at = 0;
  const count = points.length / 2;
  for (let i = 0; i < count + (closed ? 1 : 0); i++) {
    const k = i % count;
    const x = points[2 * k] as number;
    const y = points[2 * k + 1] as number;
    if (!Number.isFinite(x + y)) throw new Error(`point ${k} is (${x}, ${y})`);
    const last = list[list.length - 1];
    if (last) {
      const step = detHypot(x - last.x, y - last.y);
      if (step < SAME_POINT) continue;
      at += step;
    }
    list.push({ x, y, at });
  }
  return { list, total: at };
}

/** Adds points where the width or colour changes between two corners. */
function withStops(
  list: readonly LinePoint[],
  total: number,
  stops: readonly number[],
): LinePoint[] {
  const distances = [...new Set(stops.map((t) => t * total))].sort((a, b) => a - b);
  const out: LinePoint[] = [];
  let next = 0;
  list.forEach((b, i) => {
    const a = list[i - 1];
    for (; a && next < distances.length && (distances[next] as number) < b.at; next++) {
      const at = distances[next] as number;
      const t = (at - a.at) / (b.at - a.at);
      if (at > a.at) out.push({ x: v2.lerpScalar(a.x, b.x, t), y: v2.lerpScalar(a.y, b.y, t), at });
    }
    out.push(b);
  });
  return out;
}

/**
 * The line as triangles. Neighbouring pieces meet at the inside of every corner, so a transparent line has no
 * dark spots, except at corners too tight for their width.
 */
export function lineMesh(line: LineShape): MeshData {
  return buildStroke(line);
}

/** Follow both outer edges of an open stroke using the very same joins and caps as its mesh. */
export function strokeOutline(line: LineShape): { mesh: MeshData; points: number[] } {
  if (line.closed) throw new Error("strokeOutline needs an open line");
  const edges = {
    left: [] as number[],
    right: [] as number[],
    start: [] as number[],
    end: [] as number[],
  };
  const mesh = buildStroke(line, edges);
  const points: number[] = [];
  for (const index of [
    ...edges.left,
    ...edges.end,
    ...edges.right.reverse(),
    ...edges.start.reverse(),
  ]) {
    const x = mesh.positions[index * 2]!;
    const y = mesh.positions[index * 2 + 1]!;
    if (points.at(-2) !== x || points.at(-1) !== y) points.push(x, y);
  }
  return { mesh, points };
}

function buildStroke(
  line: LineShape,
  edges?: { left: number[]; right: number[]; start: number[]; end: number[] },
): MeshData {
  const mesh = new MeshWriter();
  const { closed, widthAt, colorAt, tileLength } = line;
  if (!(line.width >= 0)) throw new Error(`width must be >= 0, got ${line.width}`);
  const { list, total } = measure(line.points, closed);
  if (total === 0 || (closed && list.length < 4)) return mesh.build();
  const points = line.stops ? withStops(list, total, line.stops) : list;
  const last = points.length - 1;

  const directions = points.slice(1).map((b, i): Vec2 => {
    const a = points[i] as LinePoint;
    return v2.normalize({ x: 0, y: 0 }, { x: b.x - a.x, y: b.y - a.y });
  });
  const halfWidth = ({ at }: LinePoint) => (line.width * (widthAt?.(at / total) ?? 1)) / 2;
  const uPerUnit =
    line.continuousUV && closed && tileLength
      ? Math.max(1, Math.round(total / tileLength)) / total
      : 1 / (tileLength ?? total);

  /** Adds a vertex at `p` + (x, y); UVs follow from how far that is along and across direction `d`. */
  const add = (p: LinePoint, d: Vec2, half: number, x: number, y: number): number => {
    const join = closed || (p.at > 0 && p.at < total);
    const along = line.continuousUV && join ? 0 : x * d.x + y * d.y;
    const across = half === 0 ? 0 : (d.x * y - d.y * x) / half;
    const color = colorAt?.(p.at / total) ?? WHITE;
    return mesh.vertex(p.x + x, p.y + y, (p.at + along) * uPerUnit, (1 + across) / 2, color);
  };

  /** Fills the arc around `p` from offset (x, y), turning by `angle`, between two existing vertices. */
  const fan = (
    p: LinePoint,
    d: Vec2,
    half: number,
    center: number,
    from: number,
    to: number,
    x: number,
    y: number,
    angle: number,
    arc?: number[],
  ): void => {
    const pieces = Math.max(1, Math.ceil((Math.abs(angle) / Math.PI) * line.roundPieces));
    let previous = from;
    for (let i = 1; i <= pieces; i++) {
      const cos = detCos((angle * i) / pieces);
      const sin = detSin((angle * i) / pieces);
      const vertex = i === pieces ? to : add(p, d, half, x * cos - y * sin, x * sin + y * cos);
      if (i !== pieces) arc?.push(vertex);
      mesh.triangle(center, previous, vertex);
      previous = vertex;
    }
  };

  const cap = (p: LinePoint, d: Vec2, kind: number, end: 1 | -1): Edge => {
    const half = halfWidth(p);
    const reach = kind === LineCap.Square ? end * half : 0;
    const side = (s: 1 | -1) =>
      add(p, d, half, -d.y * half * s + d.x * reach, d.x * half * s + d.y * reach);
    const edge = { left: side(-1), right: side(1) };
    edges?.left.push(edge.left);
    edges?.right.push(edge.right);
    if (kind !== LineCap.Round || half === 0) return edge;
    const middle = add(p, d, half, 0, 0);
    fan(
      p,
      d,
      half,
      middle,
      edge.left,
      edge.right,
      d.y * half,
      -d.x * half,
      end * Math.PI,
      end === 1 ? edges?.end : edges?.start,
    );
    return { ...edge, middle };
  };

  /** The end of the piece before corner `p` and the start of the one after it, with the gap between them filled. */
  const corner = (
    p: LinePoint,
    d0: Vec2,
    d1: Vec2,
    room: number,
    fill: boolean,
  ): { before: Edge; after: Edge } => {
    const half = halfWidth(p);
    const sin = v2.cross(d0, d1);
    const cos = v2.dot(d0, d1);
    const right0 = { x: -d0.y * half, y: d0.x * half };
    const right1 = { x: -d1.y * half, y: d1.x * half };
    if (Math.abs(sin) < STRAIGHT && cos > 0) {
      const edge = {
        left: add(p, d1, half, -right1.x, -right1.y),
        right: add(p, d1, half, right1.x, right1.y),
      };
      edges?.left.push(edge.left);
      edges?.right.push(edge.right);
      return { before: edge, after: edge };
    }
    // Where both sides of a corner would meet, as an offset from `p` to the right; -miter is on the left.
    const spread = 1 + cos;
    const miter = {
      x: (right0.x + right1.x) / spread,
      y: (right0.y + right1.y) / spread,
    };
    // The line turns right when sin > 0, then its right side is the inside.
    const inside = sin >= 0 ? 1 : -1;
    const meets = spread > STRAIGHT && (half * Math.abs(sin)) / spread <= room;
    const inner0 = meets
      ? add(p, d0, half, inside * miter.x, inside * miter.y)
      : add(p, d0, half, inside * right0.x, inside * right0.y);
    // Each side keeps its own projection for ordinary lines. Terrain shares the station at the turn.
    const inner1 = meets
      ? add(p, d1, half, inside * miter.x, inside * miter.y)
      : add(p, d1, half, inside * right1.x, inside * right1.y);
    const middle0 = meets ? undefined : add(p, d0, half, 0, 0);
    const middle1 = meets ? undefined : add(p, d1, half, 0, 0);

    // The miter reaches sqrt(2 / (1 + cos)) half widths out.
    const sharp = line.joint === LineJoint.Miter && 2 <= spread * line.miterLimit * line.miterLimit;
    const outer = inside === 1 ? edges?.left : edges?.right;
    const inner = inside === 1 ? edges?.right : edges?.left;
    inner?.push(inner0, inner1);
    let outer0: number;
    let outer1: number;
    if (sharp) {
      outer0 = add(p, d0, half, -inside * miter.x, -inside * miter.y);
      outer1 = add(p, d1, half, -inside * miter.x, -inside * miter.y);
      outer?.push(outer0);
    } else {
      const x = -inside * right0.x;
      const y = -inside * right0.y;
      outer0 = add(p, d0, half, x, y);
      outer1 = add(p, d1, half, -inside * right1.x, -inside * right1.y);
      outer?.push(outer0);
      if (fill) {
        const center = middle0 ?? inner0;
        if (line.joint === LineJoint.Round) {
          fan(
            p,
            d0,
            half,
            center,
            outer0,
            outer1,
            x,
            y,
            inside * Math.abs(detAtan2(sin, cos)),
            outer,
          );
        } else {
          mesh.triangle(center, outer0, outer1);
        }
      }
      outer?.push(outer1);
    }
    const edge = (inner: number, outer: number, middle: number | undefined): Edge => ({
      left: inside === 1 ? outer : inner,
      right: inside === 1 ? inner : outer,
      ...(middle !== undefined && { middle }),
    });
    return { before: edge(inner0, outer0, middle0), after: edge(inner1, outer1, middle1) };
  };

  const direction = (i: number) => directions[i] as Vec2;
  const point = (i: number) => points[i] as LinePoint;
  const length = (i: number) => point(i + 1).at - point(i).at;

  const room = closed ? Math.min(length(0), length(last - 1)) : 0;
  // A closed line ends where it starts, but there the texture is at its end and not at its start.
  let start = closed
    ? corner(point(0), direction(last - 1), direction(0), room, false).after
    : cap(point(0), direction(0), line.beginCap, -1);
  for (let i = 1; i <= last; i++) {
    let end: Edge;
    let next: Edge | undefined;
    if (i < last) {
      const near = Math.min(length(i - 1), length(i));
      ({ before: end, after: next } = corner(point(i), direction(i - 1), direction(i), near, true));
    } else if (closed) {
      end = corner(point(last), direction(last - 1), direction(0), room, true).before;
    } else {
      end = cap(point(last), direction(last - 1), line.endCap, 1);
    }
    // Around the piece, starting at a middle if there is one: the whole piece is visible from there.
    const around =
      end.middle === undefined
        ? [start.middle, start.left, end.left, end.right, start.right]
        : [end.middle, end.right, start.right, start.middle, start.left, end.left];
    const [first, ...rest] = around.filter((v) => v !== undefined) as [number, ...number[]];
    for (let k = 1; k < rest.length; k++) {
      mesh.triangle(first, rest[k - 1] as number, rest[k] as number);
    }
    if (next) start = next;
  }
  return mesh.build();
}
